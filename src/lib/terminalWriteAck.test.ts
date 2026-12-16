// Run: npx tsx src/lib/terminalWriteAck.test.ts
//
// 🔴 The write-ack watchdog (postmortem card 5): the decision function that
// turns "xterm write callbacks stopped firing while chunks keep arriving"
// into a visible "input bridge wedged" verdict instead of a silent freeze.
//
// The postmortem's root cause — a ReferenceError thrown on the first statement
// of a DECRQM handler — escaped xterm's write loop, so the write callback never
// fired and every later byte queued behind it for the life of the terminal.
// Nothing surfaced it for two days. This test locks the decision that makes it
// surface, INCLUDING the false-positive classes the paint watchdog learned the
// hard way (v1.15.0's "the repair was the bug"):
//
//   • a healthy-but-BACKGROUNDED window (macOS suspends rAF while
//     document.hidden stays false) must NEVER read as wedged — framesAlive is
//     the quiescence proof;
//   • a quiet terminal with a pending ack is idle, not wedged;
//   • the stand-down and the master kill switch silence the watchdog;
//   • two consecutive reads before judging (a single read can land between a
//     write and its callback);
//   • surfaced once, then silent until a recovery — no per-tick spam.

import assert from 'node:assert/strict';
import {
    advanceWriteAckWatch,
    freshWriteAckWatch,
    isWriteAckWatchdogEnabled,
    setWriteAckWatchdogEnabled,
    WRITE_ACK_STREAK,
    WRITE_ACK_WEDGE_MS,
} from './terminalWriteAck';

// A healthy sample: acks fire promptly, frames run.
const healthy = {
    chunksSinceOldestPending: 0,
    pendingAcks: 0,
    oldestPendingAgeMs: 0,
    framesAlive: true,
    stoodDown: false,
};

// The wedged shape from the postmortem: chunks keep arriving, the callback
// never fires, and the webview is demonstrably alive (frames run).
const wedged = {
    chunksSinceOldestPending: 5,
    pendingAcks: 3,
    oldestPendingAgeMs: WRITE_ACK_WEDGE_MS + 1_000,
    framesAlive: true,
    stoodDown: false,
};

// ── the healthy path ──────────────────────────────────────────────────────────
{
    const decision = advanceWriteAckWatch(freshWriteAckWatch(), healthy);
    assert.equal(decision.wedged, null, 'a healthy terminal is never judged');
    assert.deepEqual(decision.state, freshWriteAckWatch(), 'healthy reads reset the state');
}

// ── the wedged path: streak, then surface ONCE ────────────────────────────────
{
    let state = freshWriteAckWatch();
    // First read: below the streak bar — no verdict yet (a single read can land
    // between a write and its callback).
    let decision = advanceWriteAckWatch(state, wedged);
    assert.equal(decision.wedged, null, 'one read is never enough');
    assert.equal(decision.state.streak, 1, 'the streak counts up');
    state = decision.state;

    // Second read: the verdict fires, with a reason that names the evidence.
    decision = advanceWriteAckWatch(state, wedged);
    assert.ok(decision.wedged, 'two consecutive wedged reads must surface');
    assert.ok(
        decision.wedged?.reason.includes('input bridge wedged'),
        `the reason must name the verdict, got: ${decision.wedged?.reason}`,
    );
    assert.ok(decision.wedged?.reason.includes('3 xterm write callbacks'), 'the reason names the pending acks');
    assert.ok(decision.wedged?.reason.includes('5 chunks'), 'the reason names the arriving chunks');
    assert.equal(decision.state.surfaced, true, 'the verdict is marked surfaced');
    state = decision.state;

    // Third read: still wedged, but NOT re-emitted — the card already says it
    // and the error log does not need one row per tick.
    decision = advanceWriteAckWatch(state, wedged);
    assert.equal(decision.wedged, null, 'a surfaced verdict is not re-emitted until recovery');
    assert.equal(decision.state.surfaced, true, 'surfaced stays set while wedged');
    state = decision.state;

    // Recovery: the acks fire. Everything resets, so a FUTURE wedge surfaces again.
    decision = advanceWriteAckWatch(state, healthy);
    assert.equal(decision.wedged, null, 'recovery is not a verdict');
    assert.deepEqual(decision.state, freshWriteAckWatch(), 'recovery resets streak AND surfaced');
    state = decision.state;

    // A second wedge after recovery must surface again (streak of two).
    decision = advanceWriteAckWatch(state, wedged);
    assert.equal(decision.wedged, null);
    decision = advanceWriteAckWatch(decision.state, wedged);
    assert.ok(decision.wedged, 'a wedge after a recovery surfaces again');
}

// ── 🔴 the healthy-backgrounded false-positive class ──────────────────────────
// macOS suspends rAF for non-frontmost windows while document.hidden stays
// FALSE. A healthy terminal there has pending acks and arriving chunks but NO
// running frames — and must never be judged (v1.15.0's paint watchdog rebuilt
// healthy terminals in a loop on exactly this; "the repair was the bug").
{
    const backgrounded = { ...wedged, framesAlive: false };
    let state = freshWriteAckWatch();
    for (let i = 0; i < 10; i += 1) {
        const decision = advanceWriteAckWatch(state, backgrounded);
        assert.equal(decision.wedged, null, 'a suspended webview is never wedged, however long it lasts');
        assert.equal(decision.state.streak, 0, 'the streak must not accumulate while frames are dead');
        state = decision.state;
    }
}

// ── a quiet terminal is idle, not wedged ──────────────────────────────────────
{
    const quiet = { ...wedged, chunksSinceOldestPending: 0 };
    let state = freshWriteAckWatch();
    for (let i = 0; i < 10; i += 1) {
        const decision = advanceWriteAckWatch(state, quiet);
        assert.equal(decision.wedged, null, 'no arriving chunks = idle, not wedged');
        state = decision.state;
    }
}

// ── not old enough yet ────────────────────────────────────────────────────────
{
    const fresh = { ...wedged, oldestPendingAgeMs: WRITE_ACK_WEDGE_MS - 1 };
    let state = freshWriteAckWatch();
    for (let i = 0; i < 10; i += 1) {
        const decision = advanceWriteAckWatch(state, fresh);
        assert.equal(decision.wedged, null, 'a young pending write is not wedged');
        state = decision.state;
    }
}

// ── the stand-down ────────────────────────────────────────────────────────────
// Teardown/disposal stands the watchdog down: its pending acks die with the
// xterm and must never be judged.
{
    const stoodDown = { ...wedged, stoodDown: true };
    let state = freshWriteAckWatch();
    for (let i = 0; i < 10; i += 1) {
        const decision = advanceWriteAckWatch(state, stoodDown);
        assert.equal(decision.wedged, null, 'a stood-down watchdog never fires');
        state = decision.state;
    }
}

// ── the master kill switch ────────────────────────────────────────────────────
{
    const previous = isWriteAckWatchdogEnabled();
    try {
        setWriteAckWatchdogEnabled(false);
        assert.equal(isWriteAckWatchdogEnabled(), false, 'the kill switch flips');
        let state = freshWriteAckWatch();
        for (let i = 0; i < 10; i += 1) {
            const decision = advanceWriteAckWatch(state, wedged);
            assert.equal(decision.wedged, null, 'the kill switch silences the watchdog entirely');
            state = decision.state;
        }
    } finally {
        setWriteAckWatchdogEnabled(previous);
    }
}

// ── constants are what the runtime wires to ───────────────────────────────────
{
    assert.equal(WRITE_ACK_STREAK, 2, 'two consecutive reads, mirroring PAINT_STALE_STREAK');
    assert.ok(WRITE_ACK_WEDGE_MS >= 5_000, 'generous on purpose: a false wedge is worse than a slow one');
}

console.log('terminalWriteAck — watchdog decision, backgrounded false-positives, stand-down, kill switch, recovery');
