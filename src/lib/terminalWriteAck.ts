// ── The write-ack watchdog (postmortem card 5) ──────────────────────────────
//
// "Is the terminal's INPUT BRIDGE still alive?" — and if not, say so on the
// card instead of freezing silently.
//
// THE FAILURE THIS WATCHES FOR. xterm's `write(data, callback)` invokes the
// callback when the data has been processed. The postmortem's root cause — a
// ReferenceError thrown on the first statement of a DECRQM handler — escaped
// xterm's write loop, so the callback NEVER fired and every later byte queued
// behind it: the terminal was wedged for the life of the session while the
// PTY kept streaming chunks into it. Nothing surfaced that for two days.
// This watchdog makes it visible: if a write callback has not fired within
// WRITE_ACK_WEDGE_MS while chunks are STILL ARRIVING, the card shows
// "input bridge wedged" and the error-capture path records it.
//
// 🔴 THE LESSONS FROM THE PAINT WATCHDOG, APPLIED UP FRONT (terminalPaint.ts /
// terminalPaintDom.ts):
//   1. PROVE QUIESCENCE. macOS suspends requestAnimationFrame for
//      non-frontmost windows while document.hidden stays FALSE — a healthy
//      backgrounded terminal must never be judged. The sample therefore
//      carries `framesAlive` from makeFrameLiveness(): if no animation frame
//      has actually run, the webview is suspended and NOTHING is "wedged".
//   2. TWO CONSECUTIVE READS, never one — a single read can land in the
//      microseconds between a write and its callback.
//   3. A STAND-DOWN / KILL SWITCH. The runtime can stand the watchdog down
//      (teardown, card disposal) and the module-level flag can kill it
//      entirely. A stood-down watchdog never fires.
//   4. NEVER REPAIR SILENTLY. The verdict is surfaced on the card with a
//      reason and recorded through the error-capture path; the watchdog
//      itself performs NO repair — the paint watchdog's ladder owns repairs.
//
// Pure and dependency-free, like terminalPaint.ts, so
// terminalWriteAck.test.ts runs it under bare `npx tsx`. The runtime half
// (which xterm, when to check, how to surface) lives in
// code/useLaunchTerminals.ts.

/** How long a write callback may stay unfired while chunks keep arriving
 *  before the bridge is judged wedged. Generous on purpose: a healthy write
 *  of a few KB is processed in milliseconds, and a false "wedged" verdict on
 *  a busy terminal is worse than a slow one. */
export const WRITE_ACK_WEDGE_MS = 10_000;

/** Two consecutive reads before judging, mirroring PAINT_STALE_STREAK. */
export const WRITE_ACK_STREAK = 2;

/**
 * 🔴 THE KILL SWITCH. Flip to false to disable the watchdog entirely (a
 * runtime that must never judge — e.g. a future xterm whose write callback
 * semantics changed). The per-runtime stand-down below is the finer-grained
 * switch; this one is the master. Exposed through functions (not a mutable
 * export) so the decision module stays the only writer.
 */
let WRITE_ACK_WATCHDOG_ENABLED = true;

/** Read the master kill switch. */
export const isWriteAckWatchdogEnabled = (): boolean => WRITE_ACK_WATCHDOG_ENABLED;

/** Flip the master kill switch (true = on). */
export const setWriteAckWatchdogEnabled = (enabled: boolean): void => {
    WRITE_ACK_WATCHDOG_ENABLED = enabled;
};

/** What one watchdog tick reads about a session's input bridge. */
export interface WriteAckSample {
    /** Chunks received since the oldest pending write was issued. The
     *  watchdog only fires while chunks are STILL ARRIVING — a quiet
     *  terminal with a pending ack is just idle, not wedged. */
    chunksSinceOldestPending: number;
    /** xterm write callbacks issued but not yet fired. */
    pendingAcks: number;
    /** Age in ms of the oldest pending write. */
    oldestPendingAgeMs: number;
    /** Are animation frames actually running (makeFrameLiveness)? False
     *  means the webview is suspended (backgrounded window) and nothing may
     *  be judged — the healthy-backgrounded false-positive class. */
    framesAlive: boolean;
    /** Has the runtime stood this watchdog down (teardown / disposal)? */
    stoodDown: boolean;
}

/** Watchdog bookkeeping for one card, kept as data so the decision stays
 *  pure and the runtime only has to store it. */
export interface WriteAckWatchState {
    /** Consecutive wedged-looking reads so far. */
    streak: number;
    /** The verdict has been surfaced once and the bridge has NOT recovered
     *  since — do not spam the card or the error log. */
    surfaced: boolean;
}

export const freshWriteAckWatch = (): WriteAckWatchState => ({ streak: 0, surfaced: false });

/** What one watchdog tick should do, given what it just read. */
export interface WriteAckWatchDecision {
    state: WriteAckWatchState;
    /** The verdict to surface on the card + record via the error-capture
     *  path, or null to do nothing this tick. */
    wedged: { reason: string } | null;
}

/**
 * Advance the watchdog by one reading.
 *
 * The bridge is judged wedged only when ALL of these hold:
 *   • the master kill switch is on and the runtime has not stood down;
 *   • at least one write callback is pending;
 *   • chunks are STILL ARRIVING (a quiet terminal is idle, not wedged);
 *   • the oldest pending write is older than WRITE_ACK_WEDGE_MS;
 *   • animation frames are actually running (quiescence proof — a
 *     backgrounded window's suspended rAF must never read as a wedge);
 *   • the same picture has held for WRITE_ACK_STREAK consecutive reads.
 *
 * A recovery (all acks fired) resets everything, so a bridge that recovers
 * and later wedges again is surfaced again. Once surfaced, the verdict is
 * NOT re-emitted until a recovery — the card already says it, and the error
 * log does not need one row per tick.
 */
export const advanceWriteAckWatch = (
    state: WriteAckWatchState,
    sample: WriteAckSample,
): WriteAckWatchDecision => {
    // Recovery: every write callback fired. Reset the streak and re-arm the
    // surface so a FUTURE wedge is reported again.
    if (sample.pendingAcks === 0) {
        return { state: freshWriteAckWatch(), wedged: null };
    }
    // Stand-down and the master kill switch: never judge, and a stood-down
    // watchdog stays silent until the acks recover.
    if (sample.stoodDown || !WRITE_ACK_WATCHDOG_ENABLED) {
        return { state: { streak: 0, surfaced: state.surfaced }, wedged: null };
    }
    // Quiescence proof: no animation frame has run, so nothing has had the
    // chance to process anything — a suspended webview is not a wedged
    // bridge (the healthy-backgrounded false-positive class).
    if (!sample.framesAlive) {
        return { state: { streak: 0, surfaced: state.surfaced }, wedged: null };
    }
    // Chunks must still be arriving: a quiet terminal with a pending ack is
    // idle, not wedged.
    if (sample.chunksSinceOldestPending === 0) {
        return { state: { streak: 0, surfaced: state.surfaced }, wedged: null };
    }
    // Not old enough yet.
    if (sample.oldestPendingAgeMs < WRITE_ACK_WEDGE_MS) {
        return { state: { streak: 0, surfaced: state.surfaced }, wedged: null };
    }
    const streak = state.streak + 1;
    if (streak < WRITE_ACK_STREAK) {
        return { state: { streak, surfaced: state.surfaced }, wedged: null };
    }
    // Already surfaced and not recovered: keep watching (a recovery still
    // resets it) but do not re-emit.
    if (state.surfaced) {
        return { state: { streak, surfaced: true }, wedged: null };
    }
    const reason =
        `input bridge wedged: ${sample.pendingAcks} xterm write callback${sample.pendingAcks === 1 ? '' : 's'} ` +
        `unfired for ${Math.round(sample.oldestPendingAgeMs / 1000)}s while ${sample.chunksSinceOldestPending} ` +
        `chunk${sample.chunksSinceOldestPending === 1 ? '' : 's'} kept arriving — the terminal is not processing input.`;
    return { state: { streak, surfaced: true }, wedged: { reason } };
};
