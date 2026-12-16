// Run: npx tsx src/lib/sleepBlocker.test.ts
//
// The keep-awake gate. `nextSleepGate` answers "should the OS sleep assertion
// be held right now?" as a pure function of (anything running, the user's
// toggle, linger deadline) — no React, no Tauri bridge, no clock — so the whole
// decision is drivable from a plain object.
//
// 🔴 v1.20.0 model: the toggle ARMS the automatic hold. `hold = armed && (working
// || lingering)`. With the toggle OFF the assertion is NEVER engaged — the
// machine may sleep even mid-run (the owner removed activity-driven holding).
// The old manual pin + its auto-off timers are gone.
//
// The OS call itself is not testable here (it's FFI); its refcount + edge logic
// is covered on the Rust side (src-tauri/src/power.rs `mod tests`).

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
    __resetSleepBlockerForTests,
    __applyGlobalStatusForTests,
    reportSleepActivity,
    setKeepAwakeArmed,
    sleepBlockerSnapshot,
    IDLE_SLEEP_GATE,
    SLEEP_LINGER_MS,
    nextSleepGate,
    sleepReasonLabel,
    effectiveSleepReason,
    parseHoldReason,
    type SleepGate,
    type SleepHoldReason,
} from './sleepBlocker';

let checks = 0;
const ok = (cond: boolean, msg: string): void => {
    checks += 1;
    assert.ok(cond, msg);
};
const eq = <T>(actual: T, expected: T, msg: string): void => {
    checks += 1;
    assert.deepEqual(actual, expected, msg);
};

/** Advance the gate with an explicit clock + a short linger. */
const tick = (
    prev: SleepGate,
    working: boolean,
    armed: boolean,
    now: number,
    lingerMs = 1000,
): SleepGate => nextSleepGate(prev, { working, armed, now, lingerMs });

// ── 1. 🔴 THE RULE ITSELF: nothing is held unless the toggle is armed ───────

{
    // Toggle off, nothing running ⇒ the machine may sleep.
    const off = tick(IDLE_SLEEP_GATE, false, false, 1_000);
    ok(!off.hold, 'off + idle ⇒ no hold');
    eq(off.reason, 'idle' as SleepHoldReason, 'off reason');

    // 🔴 THE v1.20.0 CHANGE, pinned: toggle OFF + agents WORKING ⇒ still no
    // hold. Activity alone must never engage the assertion.
    const offWhileWorking = tick(IDLE_SLEEP_GATE, true, false, 2_000);
    ok(!offWhileWorking.hold, '🔴 toggle OFF + working ⇒ NO hold (no automatic engagement)');
    eq(offWhileWorking.reason, 'idle' as SleepHoldReason, 'off while working still reads idle');

    // Toggle ON + work ⇒ held, because work.
    const working = tick(IDLE_SLEEP_GATE, true, true, 2_000);
    ok(working.hold, 'armed + working ⇒ hold');
    eq(working.reason, 'working' as SleepHoldReason, 'working reason');

    // Toggle ON, nothing running ⇒ released, with the honest "armed" reason.
    const armedIdle = tick(IDLE_SLEEP_GATE, false, true, 1_000);
    ok(!armedIdle.hold, 'armed + idle ⇒ no hold (sleep is allowed between runs)');
    eq(armedIdle.reason, 'armed' as SleepHoldReason, 'armed reason names the pending mode');
}

// ── 2. The linger (only while armed) arms on the FALLING edge and releases ──

{
    let g = tick(IDLE_SLEEP_GATE, true, true, 1_000);
    ok(g.hold && g.reason === 'working', 'setup: armed + working');

    // Work stops at t=2000 with a 1000ms linger ⇒ deadline 3000, still held.
    g = tick(g, false, true, 2_000);
    ok(g.hold, 'still held immediately after work stops (debounce)');
    eq(g.reason, 'linger' as SleepHoldReason, 'reason is linger');
    eq(g.lingerUntil, 3_000, 'deadline is now + lingerMs');

    // Mid-linger: still held, deadline unchanged.
    g = tick(g, false, true, 2_500);
    ok(g.hold, 'held mid-linger');
    eq(g.lingerUntil, 3_000, 'deadline is not pushed by an idle tick');

    // Exactly at the deadline ⇒ released (the deadline is exclusive).
    g = tick(g, false, true, 3_000);
    ok(!g.hold, 'released at the deadline');
    eq(g.reason, 'armed' as SleepHoldReason, 'back to armed (toggle still on)');
    eq(g.lingerUntil, 0, 'expired deadline is cleared, not left stale');

    // And it stays released.
    g = tick(g, false, true, 9_999);
    ok(!g.hold, 'stays released');
    eq(g.lingerUntil, 0, 'no deadline resurrected');
}

// ── 3. 🔴 The linger re-arms from the LAST piece of work, not the first ─────

{
    // A burst of turns: work → stop → work again before the countdown expires.
    // The second stop must restart the full linger, otherwise the deadline set
    // by the FIRST turn expires mid-burst and the Mac can idle-sleep between
    // two back-to-back agent turns.
    let g = tick(IDLE_SLEEP_GATE, true, true, 1_000);
    g = tick(g, false, true, 2_000);
    eq(g.lingerUntil, 3_000, 'first stop arms 3000');

    g = tick(g, true, true, 2_100); // next turn starts
    eq(g.lingerUntil, 0, 'a working tick CLEARS the pending countdown');
    ok(g.hold && g.reason === 'working', 'held because working again');

    g = tick(g, false, true, 2_900); // second stop
    eq(g.lingerUntil, 3_900, 'second stop re-arms from the LAST work, not the first');
    ok(g.hold, 'still held');

    // Past the FIRST deadline but inside the SECOND ⇒ must still be held.
    g = tick(g, false, true, 3_500);
    ok(g.hold, 'held past the first stop’s deadline because work re-armed it');
    g = tick(g, false, true, 3_900);
    ok(!g.hold, 'released at the re-armed deadline');
}

// ── 4. Disarming mid-linger releases immediately ────────────────────────────

{
    // The linger is part of the HOLD, and the hold requires the toggle. Turning
    // the toggle off mid-settle releases at once — no assertion may outlive the
    // switch that armed it.
    let g = tick(IDLE_SLEEP_GATE, true, true, 1_000);
    g = tick(g, false, true, 2_000); // work stopped, settling
    ok(g.hold, 'setup: lingering');

    g = tick(g, false, false, 2_500); // user flips the toggle off mid-settle
    ok(!g.hold, '🔴 disarming mid-linger releases immediately');
    eq(g.reason, 'idle' as SleepHoldReason, 'reason back to idle');
    // The deadline itself is bookkeeping (it would be discarded if work resumed
    // while disarmed, and re-armed fresh from the next falling edge) — the
    // ASSERTION is what must be gone, and `hold: false` is that guarantee.
    eq(g.working, false, 'no work in flight');
}

// ── 5. Idempotence: repeated identical ticks never flap ────────────────────

{
    let g = tick(IDLE_SLEEP_GATE, true, true, 1_000);
    for (let i = 0; i < 10; i += 1) {
        const next = tick(g, true, true, 1_000 + i);
        ok(next.hold, `tick ${i} still held`);
        eq(next.reason, 'working' as SleepHoldReason, `tick ${i} reason stable`);
        g = next;
    }
    // A held gate driven by identical inputs is a fixed point apart from `now`.
    const a = tick(g, false, true, 20_000);
    const b = tick(a, false, true, 20_000);
    eq(b, a, 'identical inputs at the same instant are a fixed point');

    // Same for the released side.
    const off = tick(IDLE_SLEEP_GATE, true, false, 1_000);
    const off2 = tick(off, true, false, 1_000);
    eq(off2, off, 'the unheld working state is also a fixed point');
}

// ── 6. Degenerate linger values ────────────────────────────────────────────

{
    // lingerMs = 0 ⇒ release the instant work stops (no debounce).
    let g = tick(IDLE_SLEEP_GATE, true, true, 1_000, 0);
    g = tick(g, false, true, 2_000, 0);
    ok(!g.hold, 'lingerMs 0 releases immediately');
    eq(g.lingerUntil, 0, 'a zero-length deadline is not "pending"');

    // A negative linger is clamped to 0, never to a past deadline that could
    // read as "pending" through a sign mistake.
    let n = tick(IDLE_SLEEP_GATE, true, true, 1_000, -5_000);
    n = tick(n, false, true, 2_000, -5_000);
    ok(!n.hold, 'a negative lingerMs is clamped, not honoured');

    // The shipped default is a real, positive debounce.
    ok(SLEEP_LINGER_MS > 0, 'the shipped linger is positive');
    let d = nextSleepGate(IDLE_SLEEP_GATE, { working: true, armed: true, now: 1_000 });
    d = nextSleepGate(d, { working: false, armed: true, now: 2_000 });
    eq(d.lingerUntil, 2_000 + SLEEP_LINGER_MS, 'the default linger is used when none is passed');
}

// ── 7. Every reason has a distinct, non-empty label ────────────────────────

{
    const reasons: SleepHoldReason[] = ['working', 'linger', 'armed', 'idle'];
    const labels = reasons.map(sleepReasonLabel);
    for (const [i, label] of labels.entries()) {
        ok(label.length > 0, `reason ${reasons[i]} has a label`);
    }
    eq(new Set(labels).size, reasons.length, 'every reason reads differently to the user');
    // 🔴 The toggle must never claim the machine is awake when it isn't: the
    // only labels with "Awake" are the two holding ones.
    eq(
        labels.filter((l) => l.toLowerCase().includes('awake')).length,
        2,
        'exactly the two holding reasons say "Awake"',
    );
    ok(!sleepReasonLabel('idle').toLowerCase().includes('awake'), 'the idle label never says Awake');
    ok(!sleepReasonLabel('armed').toLowerCase().includes('awake'), 'the armed label never says Awake');
    // And the released labels must say sleep IS allowed — that's the honest line.
    ok(sleepReasonLabel('idle').toLowerCase().includes('sleep'), 'idle says sleep allowed');
    ok(sleepReasonLabel('armed').toLowerCase().includes('sleep'), 'armed says sleep allowed');
}

// ── 8. IDLE_SLEEP_GATE is a real zero value ────────────────────────────────

eq(IDLE_SLEEP_GATE, { working: false, lingerUntil: 0, hold: false, reason: 'idle' }, 'IDLE_SLEEP_GATE shape');

// ── 9. 🔴 THE WIRING, not just the reducer ─────────────────────────────────
//
// The helpers above are pure; this drives the real SINGLETON through its public
// entry points (reportSleepActivity / setKeepAwakeArmed) and reads the snapshot
// the UI actually renders. Without this, `armed` could be computed correctly
// and never reach the row — the switch and the view are wired together in
// `recompute`/`rebuildSnapshot`, and nothing else covers that seam.
//
// NOTE: in a bare node process there is no Tauri bridge, so `probeSupport` sets
// `supported: false` and `rebuildSnapshot` deliberately reports hold:false /
// reason:'idle' ("never claim a hold the platform can't take"). That is why the
// assertions below read `armed`, which describes the SWITCH and is not
// platform-gated. The hold/reason mapping is covered by sections 1-8 against
// the pure gate.
{
    __resetSleepBlockerForTests();
    // `localStorage` does not exist in bare node — the module guards every use,
    // so the tests below drive the toggle through the public API only.
    const armed = () => sleepBlockerSnapshot().armed;
    const hold = () => sleepBlockerSnapshot().hold;

    ok(!armed() && !hold(), 'starts un-armed with nothing held');

    // The toggle reaches the view.
    setKeepAwakeArmed(true);
    ok(armed(), 'arming reaches the view');
    ok(!hold(), 'armed with nothing running: still nothing held (no bridge here anyway)');

    // 🔴 THE ASYMMETRY, at the singleton level: with the toggle OFF, a full
    // work session never engages anything. (In the bridgeless test env the
    // snapshot flattens hold to false regardless, so this is pinned on the pure
    // gate in section 1; here we pin that REPORTING activity alone doesn't
    // resurrect a hold or flip the toggle.)
    setKeepAwakeArmed(false);
    reportSleepActivity('code', true);
    reportSleepActivity('code', false);
    ok(!armed(), '🔴 work never arms the toggle by itself');
    ok(!hold(), 'and never holds');

    // Toggling off mid-work (the real click path) clears cleanly.
    setKeepAwakeArmed(true);
    reportSleepActivity('launch', true);
    setKeepAwakeArmed(false);
    ok(!armed(), 'disarming reaches the view while work is active');
    reportSleepActivity('launch', false);
    ok(!armed() && !hold(), 'and the module settles released');

    __resetSleepBlockerForTests();
}

// ── The row's label + hover card (source-pinned: the owner relabeled it twice) ──
{
    const src = readFileSync(join(process.cwd(), 'src/code/KeepAwakeToggle.tsx'), 'utf8');
    const includes = (haystack: string, needle: string, msg: string): void =>
        ok(haystack.includes(needle), `${msg} (in ${JSON.stringify(haystack.slice(0, 80))}…)`);
    includes(src, '>Computer on during work<', 'the label is exactly "Computer on during work" (v1.20.1 relabel)');
    ok(
        !/Keep computer on during work/.test(src),
        '🔴 the old "Keep computer on during work" label must be gone — the owner asked for the shorter title',
    );
    includes(src, "'Stops your computer from sleeping while agents work.'", 'the card opens with the one-sentence consequence');
    includes(src, "'Your screen can still turn off.'", 'the card keeps the display-sleep limit');
    ok(
        !/so agents can finish long jobs/.test(src) && !/only sleep is blocked/.test(src),
        '🔴 the wordy v1.20.0 card text must be gone — the owner called it too wordy and confusing',
    );
    ok(
        !/Click to (stop )?keeping? the computer on during work/.test(src),
        'the card no longer carries a "Click to …" instruction line (a toggle is self-evident)',
    );
    includes(src, "'Working now: another ChatOSS window'", 'v1.22.1: the card names a foreign window when the hold is not local');
}

// ── 10. 🔴 CROSS-WINDOW TRUTH (v1.22.1): the row reports the PROCESS-GLOBAL hold ──
//
// The assertion is one per process — any window holding it keeps the whole
// machine awake — so a row that renders only its own gate lies whenever another
// window is the holder. That was the owner's report: "i am running an agent in
// the other window but when i come back here it says sleep allowed." The row is
// now the composite of (this window's gate, the Rust-side global mirror).
{
    // The composite, pure. LOCAL hold wins first — a turn starting in THIS
    // window must paint "working" instantly, not flash "sleep allowed" for the
    // IPC round-trip that confirms it.
    eq(effectiveSleepReason(true, 'working', false, 'working'), 'working', 'local hold renders instantly');
    eq(effectiveSleepReason(true, 'linger', true, 'working'), 'linger', 'local linger wins while a foreign window works');
    // 🔴 THE FIX, pinned: a foreign hold must override this window's honest
    // "sleep allowed" — the machine is NOT free to sleep and the row may not
    // claim it is.
    eq(effectiveSleepReason(false, 'armed', true, 'working'), 'working' as SleepHoldReason, '🔴 foreign hold overrides "sleep allowed"');
    eq(effectiveSleepReason(false, 'idle', true, 'linger'), 'linger' as SleepHoldReason, 'a foreign settle reads as settling here too');
    // Nothing held anywhere ⇒ this window's own armed/idle reason.
    eq(effectiveSleepReason(false, 'armed', false, 'working'), 'armed' as SleepHoldReason, 'local armed idle stands');
    eq(effectiveSleepReason(false, 'idle', false, 'working'), 'idle' as SleepHoldReason, 'local idle stands');

    // Rust's reason crosses IPC as an arbitrary optional string — it must be
    // sanitized into the closed union before it can render.
    eq(parseHoldReason('working'), 'working' as SleepHoldReason, 'working passes through');
    eq(parseHoldReason('linger'), 'linger' as SleepHoldReason, 'linger passes through');
    eq(parseHoldReason('bogus'), 'working' as SleepHoldReason, 'unknown collapses to working (never a new label)');
    eq(parseHoldReason(undefined), 'working' as SleepHoldReason, 'missing collapses to working');
    eq(parseHoldReason(null), 'working' as SleepHoldReason, 'null collapses to working');

    // The wiring, singleton level: a foreign holder flips the row with NO
    // local activity — exactly the reported bug, driven through the same
    // entry the Rust broadcast uses.
    __resetSleepBlockerForTests();
    __applyGlobalStatusForTests({ supported: true, held: true, holders: ['main-2'], primitive: 'fake', reason: 'working' });
    eq(sleepBlockerSnapshot().hold, true, '🔴 a foreign window\'s hold shows in this window\'s row');
    eq(sleepBlockerSnapshot().reason, 'working' as SleepHoldReason, 'with the foreign reason');
    eq(sleepBlockerSnapshot().foreignHolders, ['main-2'], 'the foreign holder is named for the tooltip');
    eq(sleepBlockerSnapshot().sources, [], 'no local sources — the work is elsewhere');

    // And the release broadcasts back: the row must settle released when the
    // other window's work ends, not stick on "working".
    __applyGlobalStatusForTests({ supported: true, held: false, holders: [], primitive: 'fake', reason: 'working' });
    eq(sleepBlockerSnapshot().hold, false, 'the foreign release reaches this row too');
    eq(sleepBlockerSnapshot().foreignHolders, [], 'the foreign holder list empties');
    eq(sleepBlockerSnapshot().reason, 'idle' as SleepHoldReason, 'back to this window\'s own reason');

    // 🔴 The platform gate still wins over any mirror: on an unsupported
    // platform the row must never claim a hold — not even a foreign one.
    reportSleepActivity('code', true); // probeSupport: no bridge in bare node ⇒ unsupported
    ok(!sleepBlockerSnapshot().supported, 'no bridge ⇒ unsupported');
    __applyGlobalStatusForTests({ supported: true, held: true, holders: ['main-2'], primitive: 'fake', reason: 'working' });
    eq(sleepBlockerSnapshot().hold, false, '🔴 an unsupported platform never claims a hold, even a foreign one');
    eq(sleepBlockerSnapshot().reason, 'idle' as SleepHoldReason, 'and its reason stays idle');

    __resetSleepBlockerForTests();
}

console.log(`All sleepBlocker tests passed (${checks} assertions).`);