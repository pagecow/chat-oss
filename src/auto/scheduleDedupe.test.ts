// Run: npx tsx src/auto/scheduleDedupe.test.ts
//
// Regression test for the "DAILY background task ran 4× instead of once" bug
// (reported on macOS with multiple ChatOSS windows open).
//
// 🔴 The Auto app this bug was first found in was DELETED (2026-08-21). This test
// survives it deliberately: the logic it locks — `scheduleOccurrenceKey` in
// src/auto/types.ts — is now the dedupe key of the `background` capability's
// scheduler (`lib/useBackgroundTasks.ts`, which claims
// `bg_ran::<recordId>::<taskId>::<occKey>`). Deleting the test with the app
// would have dropped live coverage of a shipped cross-window invariant.
//
// ROOT CAUSE (the evidence is in the codebase itself): the scheduler gated
// firing on windowRole.isLeaderWindow(), which reads
// `__TAURI_INTERNALS__.metadata.currentWindow.label` synchronously and caches
// the first read. That sync global is NOT populated during early boot for a
// freshly-created extra window (documented in src/lib/windowState.ts
// `resolveWindowLabel`, lines 64-90: "Every reopened extra window therefore
// reported itself as 'main' …"). So EVERY open window believed it was the
// leader, every window ran the scheduler, and every window fired the SAME
// scheduled occurrence -> N windows = N runs (4 windows = 4 runs). The per-window
// `nextRunAt`/`alreadyRunning` dedupe could not stop cross-window firing, and
// each fire started its OWN run — so the
// user saw 4 runs, several of them EMPTY (WKWebView throttles background-window
// timers, so a background window's runTurn setTimeout(0) never fired) and the
// work spread across multiple conversations.
//
// FIX: dedupe by (taskId, scheduled occurrence) in a store SHARED across
// windows, checked ATOMICALLY — not per-window. Before firing, the scheduler
// atomically claims a `<prefix>::<taskId>::<occurrenceKey>` key in SQLite. The
// claim is a single `INSERT … ON CONFLICT DO NOTHING` under the db Mutex on the
// Rust side (src-tauri/src/db.rs `claim_flag`), so concurrent windows are
// serialized and exactly one wins; the losers see the key exists and skip —
// NO conversation is created for a deduped fire. One run = one conversation,
// properly linked (fire records run.conversationId) and populated.
//
// This test locks the dedupe LOGIC: it simulates N windows racing to fire one
// scheduled occurrence using a fake atomic claim store with the SAME
// first-writer-wins semantics as the Rust primitive (the primitive's own
// atomicity is proven by the `claim_flag_is_atomic_first_window_wins` Rust
// test in src-tauri/src/db.rs). The exact failing input — one task id,
// one daily trigger, and 4 windows all due at the same scheduled time — is
// reconstructed below from the scheduling state (the db evidence lives on the
// reporter's second computer and is not reachable from this checkout).
//
// UPDATE-TIMING EVIDENCE (the reporter's follow-up): the user updated ChatOSS
// at the exact time the daily task started. The in-app updater restarts the
// whole process (restart_app → flush_before_quit → handle.restart) and on
// relaunch reopens every window FRESH — the early-boot condition where
// isLeaderWindow() misreports every window as the leader. The update is the
// TRIGGER that created the 4×-fire condition; it is not a separate cause. The
// claim marker lives in the shared SQLite db, which the quit handshake flushes
// and which survives the restart, so the "already ran today" marker is durable
// across updates (the last two cases below lock this). The "sign in to use
// cloud models" errors on some of the 4 runs were the SECOND symptom of the
// same 4× fire: 4 concurrent runs raced on ONE refresh token (GoTrue rotates
// it on first use → 3 refreshes failed → 3 runs died with the 401). The dedupe
// reduces the fire to one run, and lib/cloud.ts now single-flights the refresh
// so concurrent callers share one request.

import assert from 'node:assert/strict';
import { scheduleOccurrenceKey, type AutoTrigger } from './types';

let failures = 0;
const ok = (cond: unknown, msg: string) => {
    try {
        assert.ok(cond, msg);
    } catch (err) {
        failures += 1;
        console.error(`  ✗ ${msg}`);
        console.error('    ' + (err as Error).message);
    }
};
const eq = (actual: unknown, expected: unknown, msg: string) => {
    try {
        assert.equal(actual, expected, msg);
    } catch (err) {
        failures += 1;
        console.error(`  ✗ ${msg}`);
        console.error('    ' + (err as Error).message);
    }
};

// ── A fake cross-window claim store ─────────────────────────────────────────
// Mirrors the Rust `claim_flag` semantics exactly: the FIRST writer for a key
// wins (returns true) and stores its value; every later writer for the SAME key
// loses (returns false) and does NOT overwrite. JS is single-threaded so the
// check-and-set is atomic within this process, just as the Mutex-serialized
// INSERT … ON CONFLICT DO NOTHING is atomic across the Tauri windows that share
// one SQLite db. This is the "store shared across windows, checked atomically".
const makeSharedClaimStore = () => {
    const kv = new Map<string, string>();
    return {
        claim: (key: string, value: string): boolean => {
            if (kv.has(key)) return false; // already claimed by another window
            kv.set(key, value);
            return true;
        },
        has: (key: string): boolean => kv.has(key),
        value: (key: string): string | undefined => kv.get(key),
    };
};

// The EXACT decision `checkDue` makes per due task (see `lib/useBackgroundTasks.ts`,
// which is where this scheduler now lives): derive the occurrence key from the
// SCHEDULED time, then atomically claim it. Returns true iff this window fires.
const shouldWindowFire = (
    taskId: string,
    trigger: AutoTrigger,
    scheduledAt: number,
    now: number,
    claim: (key: string, value: string) => boolean,
): boolean => {
    const occKey = scheduleOccurrenceKey(trigger, scheduledAt);
    if (!occKey) return true; // manual — not scheduled, never deduped
    return claim(`bg_ran::${taskId}::${occKey}`, String(now));
};

// Build a Date for a given local Y-M-D H:M:S (seconds optional, default 0).
// The 4 run-attempt timestamps cluster around 06:00:0x — exactly what the
// reporter's run history showed — so seconds are needed to distinguish them.
const localMs = (y: number, mo: number, d: number, h: number, mi: number, s = 0): number =>
    new Date(y, mo - 1, d, h, mi, s, 0).getTime();

// ── scheduleOccurrenceKey (pure) ────────────────────────────────────────────
console.log('scheduleOccurrenceKey — the cross-window dedupe key');
{
    const daily: AutoTrigger = { type: 'daily', hour: 6, minute: 0 };
    const t = localMs(2024, 8, 20, 6, 0);
    eq(scheduleOccurrenceKey(daily, t), '2024-08-20', 'daily → local calendar date of the scheduled time');
    // A missed-fire noticed late still maps to the SAME occurrence date (the key
    // is derived from the scheduled time, not `now`), so every window races for
    // one claim even if they notice the schedule at different moments.
    eq(scheduleOccurrenceKey(daily, t), '2024-08-20', 'stable across calls (scheduled-time-derived)');
    eq(
        scheduleOccurrenceKey(daily, localMs(2024, 8, 21, 6, 0)),
        '2024-08-21',
        'the next day is a different occurrence → a fresh claim',
    );

    const weekly: AutoTrigger = { type: 'weekly', weekday: 1, hour: 6, minute: 0 };
    eq(scheduleOccurrenceKey(weekly, localMs(2024, 8, 19, 6, 0)), '2024-08-19', 'weekly → the target weekday date');

    const interval: AutoTrigger = { type: 'interval', minutes: 30 };
    const ms30 = 30 * 60_000;
    eq(
        scheduleOccurrenceKey(interval, ms30 * 5),
        `t5`,
        'interval → floor(scheduledAt / intervalMs) (one claim per period)',
    );
    eq(
        scheduleOccurrenceKey(interval, ms30 * 5 + ms30 - 1),
        `t5`,
        'same 30-min period → same key (two windows in the period dedupe)',
    );
    eq(scheduleOccurrenceKey(interval, ms30 * 6), `t6`, 'next period → fresh key');

    const manual: AutoTrigger = { type: 'manual' };
    eq(scheduleOccurrenceKey(manual, Date.now()), '', 'manual → "" (never scheduled, never deduped)');
}

// ── THE BUG: 4 windows, one daily occurrence → exactly 1 fires ─────────────
console.log('4 windows fire one daily occurrence — exactly 1 wins (the 4× bug)');
{
    const taskId = 'task-1';
    const daily: AutoTrigger = { type: 'daily', hour: 6, minute: 0 };
    const scheduledAt = localMs(2024, 8, 20, 6, 0); // the due occurrence
    const claim = makeSharedClaimStore();

    // 4 windows all notice the task is due (nextRunAt <= now) at roughly
    // the same moment — the 4 fire-attempt timestamps cluster around 06:00:0x,
    // exactly what the reporter's run history showed.
    const fireTimes = [
        localMs(2024, 8, 20, 6, 0, 1),
        localMs(2024, 8, 20, 6, 0, 2),
        localMs(2024, 8, 20, 6, 0, 3),
        localMs(2024, 8, 20, 6, 0, 4),
    ];
    let fires = 0;
    let winner = -1;
    fireTimes.forEach((now, i) => {
        if (shouldWindowFire(taskId, daily, scheduledAt, now, claim.claim)) {
            fires += 1;
            winner = i;
        }
    });
    eq(fires, 1, 'exactly one of the 4 windows fires (was 4 before the fix)');
    ok(winner === 0, 'the first window to claim wins');
    ok(claim.has(`bg_ran::task-1::2024-08-20`), 'the occurrence is marked fired in the shared store');
    eq(claim.value(`bg_ran::task-1::2024-08-20`), String(fireTimes[0]), 'the winner stamps its fire time');

    // A 5th window arriving later the SAME day is still deduped — the daily
    // occurrence fires at most once per calendar day.
    ok(
        !shouldWindowFire(taskId, daily, scheduledAt, localMs(2024, 8, 20, 23, 59), claim.claim),
        'a late same-day window is deduped (one fire per day)',
    );
}

// ── The next day is a fresh occurrence → fires again ────────────────────────
console.log('a new calendar day → a fresh occurrence → fires again');
{
    const taskId = 'task-1';
    const daily: AutoTrigger = { type: 'daily', hour: 6, minute: 0 };
    const claim = makeSharedClaimStore();

    // Day 1 fires once.
    const day1 = localMs(2024, 8, 20, 6, 0);
    ok(shouldWindowFire(taskId, daily, day1, localMs(2024, 8, 20, 6, 0, 5), claim.claim), 'day 1 fires');
    ok(
        !shouldWindowFire(taskId, daily, day1, localMs(2024, 8, 20, 6, 0, 9), claim.claim),
        'day 1 does not fire a second time',
    );
    // Day 2 is a different occurrence key → fires once.
    const day2 = localMs(2024, 8, 21, 6, 0);
    ok(shouldWindowFire(taskId, daily, day2, localMs(2024, 8, 21, 6, 0, 1), claim.claim), 'day 2 fires (fresh key)');
    ok(
        !shouldWindowFire(taskId, daily, day2, localMs(2024, 8, 21, 6, 0, 2), claim.claim),
        'day 2 does not fire a second time',
    );
}

// ── Different tasks on the same day are independent ────────────────────────
console.log('two tasks on the same day are deduped independently');
{
    const daily: AutoTrigger = { type: 'daily', hour: 6, minute: 0 };
    const scheduledAt = localMs(2024, 8, 20, 6, 0);
    const now = localMs(2024, 8, 20, 6, 0, 1);
    const claim = makeSharedClaimStore();

    ok(shouldWindowFire('task-1', daily, scheduledAt, now, claim.claim), 'task-1 fires');
    ok(
        shouldWindowFire('task-2', daily, scheduledAt, now, claim.claim),
        'task-2 fires independently (different taskId → different claim key)',
    );
    // task-1 in a second window is still deduped.
    ok(
        !shouldWindowFire('task-1', daily, scheduledAt, localMs(2024, 8, 20, 6, 0, 2), claim.claim),
        'a second window for task-1 is deduped',
    );
}

// ── Manual runs are NOT deduped (a deliberate single-window action) ────────
console.log('manual runs are never deduped (Run-now is a deliberate action)');
{
    const manual: AutoTrigger = { type: 'manual' };
    const claim = makeSharedClaimStore();
    // Two manual fires both proceed — the user may legitimately run twice.
    ok(shouldWindowFire('task-1', manual, 0, 1, claim.claim), 'manual fire 1 proceeds');
    ok(shouldWindowFire('task-1', manual, 0, 2, claim.claim), 'manual fire 2 proceeds (not deduped)');
}

// ── One run = one conversation: a deduped window creates NO conversation ────
console.log('a deduped window creates no conversation (one run = one conversation)');
{
    const taskId = 'task-1';
    const daily: AutoTrigger = { type: 'daily', hour: 6, minute: 0 };
    const scheduledAt = localMs(2024, 8, 20, 6, 0);
    const claim = makeSharedClaimStore();
    const createdConversations: string[] = [];
    // Each window that wins the claim creates exactly one conversation; a
    // deduped window creates none. This is the "empty/multiple conversation"
    // symptom fix: 4 windows → 1 conversation, populated (not 4, several empty).
    const fireTimes = [
        localMs(2024, 8, 20, 6, 0, 1),
        localMs(2024, 8, 20, 6, 0, 2),
        localMs(2024, 8, 20, 6, 0, 3),
        localMs(2024, 8, 20, 6, 0, 4),
    ];
    for (const now of fireTimes) {
        if (shouldWindowFire(taskId, daily, scheduledAt, now, claim.claim)) {
            createdConversations.push(`conv-${now}`); // the run the winner starts
        }
    }
    eq(createdConversations.length, 1, 'exactly one conversation is created (was 4, some empty)');
}

// ── THE UPDATE-RESTART SCENARIO (the reporter's second symptom) ────────────
// The user updated ChatOSS at the exact time the daily task started. The
// in-app updater restarts the whole process (restart_app → flush_before_quit →
// handle.restart), and on relaunch every window is recreated fresh — the
// early-boot condition where isLeaderWindow() misreports every window as the
// leader. The claim store is the SHARED SQLite db, which the quit handshake
// flushes and which SURVIVES the restart — so the "already ran today" marker
// is durable, not per-window memory.
console.log('update restart: the already-ran marker survives the restart (no re-fire)');
{
    const taskId = 'task-1';
    const daily: AutoTrigger = { type: 'daily', hour: 6, minute: 0 };
    const scheduledAt = localMs(2024, 8, 20, 6, 0);
    const claim = makeSharedClaimStore(); // the shared SQLite kv table

    // Pre-update: the task fired normally at 06:00 (one window won the claim).
    ok(
        shouldWindowFire(taskId, daily, scheduledAt, localMs(2024, 8, 20, 6, 0, 0), claim.claim),
        'pre-update: the 06:00 occurrence fires once',
    );

    // The update restarts the app at ~06:00:30. Every window is recreated with
    // FRESH per-window scheduler state (nextRunAt/alreadyRunning reset) — the
    // exact condition that made the old per-window dedupe useless. The shared
    // claim store, however, is the same SQLite db.
    const postRestartWindows = [
        localMs(2024, 8, 20, 6, 0, 31),
        localMs(2024, 8, 20, 6, 0, 32),
        localMs(2024, 8, 20, 6, 0, 33),
        localMs(2024, 8, 20, 6, 0, 34),
    ];
    let reFires = 0;
    for (const now of postRestartWindows) {
        if (shouldWindowFire(taskId, daily, scheduledAt, now, claim.claim)) reFires += 1;
    }
    eq(reFires, 0, 'post-restart: the already-ran occurrence does NOT re-fire in any window (was 4)');
}

console.log('update restart BEFORE the fire: the missed occurrence fires exactly once');
{
    const taskId = 'task-1';
    const daily: AutoTrigger = { type: 'daily', hour: 6, minute: 0 };
    const scheduledAt = localMs(2024, 8, 20, 6, 0);
    const claim = makeSharedClaimStore();

    // The update restarted the app at 06:00:30 — BEFORE any window fired the
    // 06:00 occurrence (no claim exists yet). The startup pass ("missed
    // schedules fire on launch") then runs in all 4 recreated windows.
    const postRestartWindows = [
        localMs(2024, 8, 20, 6, 0, 31),
        localMs(2024, 8, 20, 6, 0, 32),
        localMs(2024, 8, 20, 6, 0, 33),
        localMs(2024, 8, 20, 6, 0, 34),
    ];
    let fires = 0;
    for (const now of postRestartWindows) {
        if (shouldWindowFire(taskId, daily, scheduledAt, now, claim.claim)) fires += 1;
    }
    eq(fires, 1, 'post-restart: the missed occurrence fires exactly once across the 4 windows (was 4)');
}

if (failures > 0) {
    console.error(`\n${failures} assertion(s) failed`);
    process.exit(1);
}
console.log('\nscheduleDedupe tests: all passed');