// Run: npx tsx src/lib/conversationRecency.test.ts
//
// Verifies the pure order math behind the Code sidebar freeze
// (useFrozenOrderWhileRunning): while agents run the list must NOT reorder, a
// new chat created mid-run appears at the top of its group, a deleted chat
// drops out without disturbing the rest, and the recency key is driven SOLELY
// by user clicks (lastClickedAt), falling back to createdAt — agent activity is
// ignored entirely, which is what makes the sidebar stay still during runs. The
// updatedAt fallback was deliberately dropped: updatedAt churns on every stream
// chunk, so a never-clicked chat keyed off it still moved mid-run. The hook
// itself is a thin React wrapper around replayFrozenOrder, so testing the pure
// function covers the order behavior the bug report is about.

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
    IDLE_FREEZE_GATE,
    ORDER_HOLD_MS,
    compareByRecency,
    nextFreezeGate,
    recencyKey,
    replayFrozenOrder,
    type FreezeGateState,
    type RecencyConversation,
} from './conversationRecency';

let failures = 0;
const assert = (condition: boolean, message: string) => {
    if (condition) console.log(`  ✓ ${message}`);
    else {
        failures += 1;
        console.error(`  ✗ ${message}`);
    }
};

interface Chat extends RecencyConversation {
    id: string;
}
const key = (c: Chat) => c.id;

// Most blocks below only exercise the order math (identity + position), so
// `createdAt` — required by RecencyConversation — defaults to `updatedAt` and is
// only spelled out where the distinction between the two is the point.
const chat = (id: string, updatedAt: number, extra: Partial<Chat> = {}): Chat => ({
    id,
    updatedAt,
    createdAt: updatedAt,
    ...extra,
});

console.log('recencyKey — uses lastClickedAt (user clicks), falling back to createdAt');
{
    // Recent sorting is driven ONLY by user clicks. Agent activity is ignored.
    const clicked = chat('a', 100, { lastClickedAt: 500 });
    assert(recencyKey(clicked, true) === 500, 'clicked chat sorts by lastClickedAt even while running');
    // Never clicked (or created before lastClickedAt existed): fall back to
    // createdAt, NOT updatedAt. createdAt never changes after creation, so a
    // legacy row holds its slot while an agent churns updatedAt underneath it.
    const neverClicked = chat('b', 300, { createdAt: 42 });
    assert(recencyKey(neverClicked, false) === 42, 'never-clicked chat falls back to createdAt, ignoring updatedAt');
    // A running chat sorts by lastClickedAt, NOT lastToolRunAt — agent activity
    // no longer affects Recent order at all.
    const runningWithToolStamp = chat('c', 200, { lastToolRunAt: 999, lastClickedAt: 50 });
    assert(recencyKey(runningWithToolStamp, true) === 50, 'running chat ignores lastToolRunAt, uses lastClickedAt');
}

console.log('compareByRecency — stable during runs (agent activity never reorders)');
{
    // Recent sorting keys off lastClickedAt only. Agent activity (lastToolRunAt
    // / updatedAt churn) is ignored, so two running chats keep their relative
    // click order for the whole run even as updatedAt churns underneath.
    const a = chat('a', 999, { lastToolRunAt: 100, lastClickedAt: 100 });
    const b = chat('b', 1, { lastToolRunAt: 200, lastClickedAt: 200 });
    assert(compareByRecency(a, b, true, true) > 0, 'a (older lastClickedAt) sorts after b');
    // Even if a's updatedAt jumps far ahead mid-run, the sort ignores it.
    const aChurned = chat('a', 999999, { lastToolRunAt: 100, lastClickedAt: 100 });
    assert(compareByRecency(aChurned, b, true, true) > 0, 'updatedAt churn on a running chat does not reorder it');
    // Same guarantee for never-clicked (legacy) chats: they compare by createdAt,
    // so a running chat streaming chunks into updatedAt can't leapfrog an older
    // sibling. This is what the updatedAt→createdAt fallback change bought.
    const legacyOlder = chat('x', 10, { createdAt: 10 });
    const legacyNewer = chat('y', 20, { createdAt: 20 });
    assert(compareByRecency(legacyOlder, legacyNewer, true, false) > 0, 'older createdAt sorts after newer createdAt');
    const legacyOlderChurned = chat('x', 999999, { createdAt: 10 });
    assert(
        compareByRecency(legacyOlderChurned, legacyNewer, true, false) > 0,
        'updatedAt churn on a never-clicked running chat does not reorder it',
    );
}

console.log('replayFrozenOrder — frozen order holds while agents run (no jitter)');
{
    // The snapshot is taken at run start: [a, b, c]. While agents run, the live
    // `items` array can be reshuffled by content sync / recency churn, but the
    // replay must keep the snapshot order so rows don't flash back and forth.
    const snapshot: Chat[] = [chat('a', 30), chat('b', 20), chat('c', 10)];
    // Live order got reshuffled (sync prepended c) — must NOT win.
    const live: Chat[] = [chat('c', 10), chat('a', 30), chat('b', 20)];
    const out = replayFrozenOrder(live, snapshot, key, false).map((c) => c.id);
    assert(JSON.stringify(out) === JSON.stringify(['a', 'b', 'c']), 'frozen order survives a reshuffled live array');
}

console.log('replayFrozenOrder — uses CURRENT item references (fresh status/content)');
{
    const snapshot: Chat[] = [chat('a', 10)];
    // The live array carries an updated object for the same id (e.g. a status
    // patch). The replay should surface the fresh object, in the frozen slot.
    const live: Chat[] = [chat('a', 999)];
    const out = replayFrozenOrder(live, snapshot, key, false);
    assert(out.length === 1 && out[0].updatedAt === 999, 'replay uses the current item reference, not the stale snapshot object');
}

console.log('replayFrozenOrder — prependNew puts a brand-new chat at the top');
{
    const snapshot: Chat[] = [chat('a', 30), chat('b', 20)];
    // A new chat `n` appears in the live list (engine prepends new chats).
    const live: Chat[] = [chat('n', 40), chat('a', 30), chat('b', 20)];
    const out = replayFrozenOrder(live, snapshot, key, true).map((c) => c.id);
    assert(JSON.stringify(out) === JSON.stringify(['n', 'a', 'b']), 'new chat is prepended; existing chats keep their frozen order');
}

console.log('replayFrozenOrder — a deleted chat drops out without disturbing the rest');
{
    const snapshot: Chat[] = [chat('a', 30), chat('b', 20), chat('c', 10)];
    // `b` was deleted — it's absent from the live list.
    const live: Chat[] = [chat('a', 30), chat('c', 10)];
    const out = replayFrozenOrder(live, snapshot, key, true).map((c) => c.id);
    assert(JSON.stringify(out) === JSON.stringify(['a', 'c']), 'deleted chat is dropped; survivors keep relative order');
}

console.log('replayFrozenOrder — ~10 agents, constant new conversations, nothing existing moves');
{
    // Ten running chats frozen in their start order. New chats keep arriving
    // (prependNew), but every chat that existed at freeze time STAYS in its
    // frozen slot across many replays — the "jumping up and down continuously"
    // symptom the bug report describes must not recur.
    const frozen: Chat[] = Array.from({ length: 10 }, (_, i) => chat(`r${i}`, 100 - i));
    const snapshot = [...frozen];
    let lastOrder = frozen.map((c) => c.id);
    let stable = true;
    // Simulate a stream of updates: each step shuffles the live array AND adds a
    // new chat, mimicking constant agent activity + new-conversation creation.
    for (let step = 0; step < 50; step++) {
        const live: Chat[] = [...frozen];
        if (step % 3 === 0) live.push(chat(`new${step}`, 1000 + step));
        // Shuffle the live array to simulate content-sync prepend churn.
        live.reverse();
        const out = replayFrozenOrder(live, snapshot, key, true).map((c) => c.id);
        // The frozen chats must appear in the SAME relative order every step.
        const frozenIds = out.filter((id) => id.startsWith('r'));
        if (JSON.stringify(frozenIds) !== JSON.stringify(lastOrder.filter((id) => id.startsWith('r')))) {
            stable = false;
            break;
        }
        lastOrder = out;
    }
    assert(stable, '10 running chats keep their frozen relative order across 50 churned+new-chat replays');
}

console.log('replayFrozenOrder — null snapshot falls back to live order');
{
    const live: Chat[] = [chat('a', 30), chat('b', 20)];
    const out = replayFrozenOrder(live, null, key, true).map((c) => c.id);
    assert(JSON.stringify(out) === JSON.stringify(['a', 'b']), 'null snapshot returns the live order (defensive fallback)');
}

// ── The 3-minute position gate ──────────────────────────────────────────────
// Owner-dictated rule: "Conversation and/or project position is only allowed to
// change position if there has been no AI agents running for at least 3
// minutes." `nextFreezeGate` is the pure state machine behind that rule; the
// React hook only feeds it Date.now() and a real timer, so these tests cover
// the whole rule with no React environment.

console.log('ORDER_HOLD_MS — the dictated hold is exactly 3 minutes');
{
    assert(ORDER_HOLD_MS === 180_000, 'ORDER_HOLD_MS is 180000 ms (3 minutes)');
}

console.log('nextFreezeGate — positions are pinned while an agent runs');
{
    const T0 = 1_000_000;
    // The FIRST frame an agent is running must already be gated — a single
    // live-order frame is a visible flash.
    const armed = nextFreezeGate(IDLE_FREEZE_GATE, true, T0, ORDER_HOLD_MS);
    assert(armed.active, 'gate shuts on the very first frame an agent is running');
    assert(armed.releaseAt === 0, 'no countdown is armed while work is live');
    // Still shut however long the run lasts.
    const stillRunning = nextFreezeGate(armed, true, T0 + 10 * 60_000, ORDER_HOLD_MS);
    assert(stillRunning.active, 'gate stays shut for the whole run (10 minutes in)');
}

console.log('nextFreezeGate — the gate stays shut for 3 minutes AFTER the last agent stops');
{
    const T0 = 1_000_000;
    let gate = nextFreezeGate(IDLE_FREEZE_GATE, true, T0, ORDER_HOLD_MS);
    // Work stops at T1.
    const T1 = T0 + 5_000;
    gate = nextFreezeGate(gate, false, T1, ORDER_HOLD_MS);
    assert(gate.active, 'gate is still shut the instant work stops (no snap-to-new-order)');
    assert(gate.releaseAt === T1 + 180_000, 'a 3-minute countdown is armed from the moment work stopped');
    // 2 minutes 59 seconds later: STILL shut. This is the assertion every past
    // "fix" failed — the hold was armed but released on the next re-render.
    gate = nextFreezeGate(gate, false, T1 + 179_000, ORDER_HOLD_MS);
    assert(gate.active, 'gate STILL shut 2m59s after the last agent stopped');
    assert(gate.releaseAt === T1 + 180_000, 'the deadline is not pushed out by idle re-renders');
    // Idle re-renders during the wait must not disturb the deadline either.
    for (let i = 0; i < 25; i++) gate = nextFreezeGate(gate, false, T1 + 179_500, ORDER_HOLD_MS);
    assert(gate.active && gate.releaseAt === T1 + 180_000, '25 idle re-renders mid-hold neither release nor extend it');
    // 3 minutes: positions are free again.
    gate = nextFreezeGate(gate, false, T1 + 180_000, ORDER_HOLD_MS);
    assert(!gate.active, 'gate opens once a full 3 minutes of inactivity have passed');
    assert(gate.releaseAt === 0, 'the countdown is cleared when the gate opens');
}

console.log('nextFreezeGate — the 3 minutes RE-ARM from the LAST agent, not the first');
{
    const T0 = 1_000_000;
    let gate = nextFreezeGate(IDLE_FREEZE_GATE, true, T0, ORDER_HOLD_MS);
    const T1 = T0 + 1_000;
    gate = nextFreezeGate(gate, false, T1, ORDER_HOLD_MS); // countdown armed at T1
    assert(gate.releaseAt === T1 + 180_000, 'first countdown armed at T1');
    // A NEW agent starts 2 minutes into the wait.
    const T2 = T1 + 120_000;
    gate = nextFreezeGate(gate, true, T2, ORDER_HOLD_MS);
    assert(gate.active && gate.releaseAt === 0, 'a new agent mid-wait throws the old deadline away');
    // It stops at T3 → a FRESH 3 minutes, measured from T3.
    const T3 = T2 + 4_000;
    gate = nextFreezeGate(gate, false, T3, ORDER_HOLD_MS);
    assert(gate.releaseAt === T3 + 180_000, 'the countdown re-arms from the LAST agent (T3), not the first (T1)');
    // The moment the ORIGINAL deadline would have fired, the gate is still shut.
    gate = nextFreezeGate(gate, false, T1 + 180_000, ORDER_HOLD_MS);
    assert(gate.active, 'gate still shut at the ORIGINAL T1+3min deadline, because a later agent re-armed it');
    // And it only opens 3 minutes after T3.
    gate = nextFreezeGate(gate, false, T3 + 179_999, ORDER_HOLD_MS);
    assert(gate.active, 'gate still shut 1ms before the re-armed deadline');
    gate = nextFreezeGate(gate, false, T3 + 180_000, ORDER_HOLD_MS);
    assert(!gate.active, 'gate opens 3 minutes after the LAST agent stopped');
}

console.log('nextFreezeGate + replayFrozenOrder — end-to-end: no row moves until 3 min of quiet');
{
    // Drive the gate over a simulated timeline while the LIVE order is churned
    // every step (cross-window sync prepends, recency reflow). Positions must
    // not move until 3 minutes after the last run, and must reflow after.
    const frozenOrder = ['a', 'b', 'c', 'd'];
    const live: Chat[] = frozenOrder.map((id, i) => chat(id, 100 - i));
    let gate: FreezeGateState = IDLE_FREEZE_GATE;
    let snapshot: Chat[] | null = null;
    const step = (isWorking: boolean, now: number, liveNow: Chat[]): string[] => {
        gate = nextFreezeGate(gate, isWorking, now, ORDER_HOLD_MS);
        if (gate.active) snapshot = snapshot ?? liveNow;
        else snapshot = null;
        return replayFrozenOrder(liveNow, gate.active ? snapshot : null, key, true).map((c) => c.id);
    };

    const T0 = 500_000;
    assert(JSON.stringify(step(true, T0, live)) === JSON.stringify(frozenOrder), 'snapshot taken on the first working frame');
    // Live order reversed by sync churn mid-run — nothing may move.
    const reversed = [...live].reverse();
    assert(JSON.stringify(step(true, T0 + 1_000, reversed)) === JSON.stringify(frozenOrder), 'reversed live order does not move rows mid-run');
    // Work stops; the churned order must still not win, for a full 3 minutes.
    assert(JSON.stringify(step(false, T0 + 2_000, reversed)) === JSON.stringify(frozenOrder), 'order held the instant work stopped');
    assert(
        JSON.stringify(step(false, T0 + 2_000 + 179_000, reversed)) === JSON.stringify(frozenOrder),
        'order STILL held 2m59s after work stopped',
    );
    // 3 minutes of quiet: the live (recency) order finally wins.
    assert(
        JSON.stringify(step(false, T0 + 2_000 + 180_000, reversed)) === JSON.stringify([...frozenOrder].reverse()),
        'order reflows to the live order after 3 minutes of inactivity',
    );
}

// ── Regression lock: no sidebar may re-introduce the array-order shortcut ────
// `if (isWorking) return 0` reads like "don't reorder while agents run" but a
// stable sort turns it into "use the RAW ARRAY ORDER", which cross-window sync
// churns — that shortcut IS the reported flash. It has been reintroduced
// repeatedly, so scan the sidebar sources for it. Each file also gets a
// KEPT-STRING control assertion: a scan that cannot fail is not a scan, so if
// the control string is missing the path is wrong and the test says so instead
// of silently passing.
console.log('sidebar sources — no `if (isWorking) return 0` shortcut, and the position gate is wired in');
{
    const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
    const shortcut = /if\s*\(\s*isWorking\s*\)\s*return\s+0/;
    // Scan CODE, not prose: these files carry long comments explaining exactly
    // why the shortcut is wrong, and those must not trip the guard. (Crude but
    // sufficient — this only ever strips too much, which the kept-string control
    // below would catch.)
    const stripComments = (source: string) =>
        source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
    const sidebars = [
        join('src', 'App.tsx'),
        join('src', 'kanban', 'KanbanLibrarySidebar.tsx'),
        join('src', 'code', 'CodeSidebar.tsx'),
        join('src', 'models', 'ModelsChatPane.tsx'),
        join('src', 'connect', 'ConnectChatPane.tsx'),
    ];
    for (const relative of sidebars) {
        const code = stripComments(readFileSync(join(repoRoot, relative), 'utf8'));
        // CONTROL: proves the file was actually read, is the file we mean, and
        // survived comment-stripping. A scan that cannot fail is not a scan.
        assert(code.includes('useFrozenOrderWhileRunning('), `${relative} calls the position gate (control: file was read)`);
        assert(code.includes('ORDER_HOLD_MS'), `${relative} uses the shared 3-minute hold (control)`);
        assert(!shortcut.test(code), `${relative} has no \`if (isWorking) return 0\` array-order shortcut`);
    }
}

if (failures > 0) {
    console.error(`\n${failures} test(s) FAILED`);
    process.exit(1);
} else {
    console.log('\nAll conversationRecency tests passed.');
}