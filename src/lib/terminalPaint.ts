// "Is the terminal CARD actually showing what the terminal KNOWS?" — and if not,
// what to do about it.
//
// Pure and dependency-free, like launchSubmit.ts and launchStatus.ts, so
// terminalPaint.test.ts can run it under bare `npx tsx`. The DOM reads and the
// repairs live in code/useLaunchTerminals.ts; the decision lives here.
//
// 🔴 THE PROBLEM THIS SOLVES. An xterm has TWO states that can disagree: the
// buffer (what the escape stream put there) and the painted DOM (what the user
// sees). Writes update the buffer SYNCHRONOUSLY, but painting is scheduled, and
// xterm's RenderService drops the request on the floor in three separate cases,
// none of which is ever retried:
//
//   1. `_isPaused` — set by an IntersectionObserver whenever the terminal is
//      outside the viewport. Launch parks every agent's xterm in an off-screen
//      holder. Launch and the built-in terminal now park that holder INSIDE the
//      viewport at `opacity:0` precisely so this gate stays shut (see the note on
//      the holder in createXterm) — but a card scrolled out of its panel, or a
//      collapsed pane, can still trip it. Writes while paused only set
//      `_needsFullRefresh`, and the un-pause recovery is a single refresh that
//      gate 2 below can swallow, after which it is never retried.
//   2. `decPrivateModes.synchronizedOutput` — DEC mode 2026. While a CLI is
//      inside a `?2026h`/`?2026l` frame, `refreshRows` BUFFERS the row range
//      instead of rendering it; those rows paint only when some LATER call to
//      `refreshRows` happens to land outside a sync block.
//   3. `_renderDebouncer._animationFrame` — one rAF in flight makes every
//      further refresh request a no-op. If that callback never runs (a hidden or
//      occluded WKWebView suspends rAF), the renderer is dead permanently, and
//      `term.refresh()` CANNOT revive it — verified by replaying a real capture.
//
// Worse, the un-pause recovery is lossy: `_handleIntersectionChange` calls
// `refreshRows(0, rows-1)` and then clears `_needsFullRefresh` unconditionally,
// so if that one refresh is swallowed by gate 2 the recovery is spent and never
// retried.
//
// 🔴 WHY THIS ONLY EVER BIT OPENCODE. Of the three coding CLIs Launch drives,
// measured across five real captures:
//   • claude       — normal buffer, never uses DEC 2026 at all.
//   • codex        — normal buffer, uses DEC 2026 constantly (115 frames in one
//                    capture) but also writes constantly, so a swallowed paint is
//                    flushed by the very next frame, milliseconds later.
//   • opencode     — the ALTERNATE buffer (`?1049h`, and it never leaves), every
//                    frame wrapped in DEC 2026, and then MINUTES of silence while
//                    it waits on the model.
// A swallowed paint is invisible for the first two and permanent for the third:
// there is no next write to flush it. The card froze on the last frame that did
// paint — the `chatoss: launching …` banner, which lives in the NORMAL buffer,
// written before OpenCode ever switched to the alternate one. That is exactly
// what the user saw: one banner line, then black, for twenty minutes, while
// OpenCode's own log showed it running a 94-step investigation to completion.
//
// So the card cannot be a fire-and-forget mirror. It needs a watchdog that reads
// what is painted, compares it with what the buffer holds, and repairs.

/** Rows as the renderer painted them, and rows the terminal's own buffer holds.
 *  Same viewport, same order, both straight off the SAME xterm — this is a
 *  self-consistency check, not a comparison against some other source. */
export interface PaintSample {
    /** textContent of each rendered row element, top to bottom. */
    painted: string[];
    /** The viewport's buffer lines, top to bottom. */
    buffer: string[];
}

/**
 * 🔴 ONE normalisation, applied to BOTH sides — the same rule launchSubmit.ts
 * learned the hard way. The renderer and the buffer describe the same cells in
 * different alphabets: xterm's DOM renderer emits NO-BREAK SPACE (U+00A0) for
 * blank cells so they survive HTML collapsing, and it stops emitting at the last
 * non-blank cell, whereas `translateToString(true)` already trims. Normalising
 * only one side turns every healthy terminal into a false "stale" report, and a
 * watchdog that fires on healthy terminals is worse than no watchdog.
 */
export const normalizePaintRow = (row: string): string =>
    row.replace(/ /g, ' ').replace(/\s+$/, '');

/** Normalised rows with trailing blank rows dropped: a half-empty screen is the
 *  normal shape for both sides, and they must not disagree merely about how many
 *  empty rows they bothered to describe. */
export const normalizePaintRows = (rows: string[]): string[] => {
    const normalized = rows.map(normalizePaintRow);
    let end = normalized.length;
    while (end > 0 && normalized[end - 1] === '') end -= 1;
    return normalized.slice(0, end);
};

/**
 * Does the painted DOM disagree with the buffer it is supposed to be showing?
 *
 * 🔴 An empty buffer is never stale, however little is painted. A terminal with
 * nothing in it is correctly showing nothing, and a spawn that has not produced
 * output yet must not be "repaired" on its first tick.
 */
export const paintIsStale = (sample: PaintSample): boolean => {
    const buffer = normalizePaintRows(sample.buffer);
    if (buffer.length === 0) return false;
    const painted = normalizePaintRows(sample.painted);
    if (painted.length !== buffer.length) return true;
    return painted.some((row, index) => row !== buffer[index]);
};

/**
 * The repair ladder, cheapest first. Each rung is tried once; a rung that does
 * not fix it escalates on the next check rather than being retried forever.
 *
 * • `refresh` — ask the renderer to repaint. Fixes gates 1 and 2 (a refresh that
 *   was swallowed while paused or mid-frame), and costs nothing.
 * • `ungate`  — clear the three gates by hand, then repaint. This is the only
 *   thing that can fix a stuck rAF: with `_animationFrame` still set, every
 *   `refresh()` is a no-op, so no amount of asking politely works.
 * • `rebuild` — throw the xterm away and build a new one from the session's own
 *   output. Cannot fail for any reason internal to the old terminal, because
 *   none of it survives. The same "rebuild from truth" move HeadlessTerminal
 *   already makes for the screen mirror.
 */
export const PAINT_REPAIR_LADDER = ['refresh', 'ungate', 'rebuild'] as const;

export type PaintRepairStep = (typeof PAINT_REPAIR_LADDER)[number];

/** The next rung to try, or null once the ladder is exhausted (a terminal that a
 *  full rebuild could not fix is not one more `refresh()` away from working, and
 *  a rebuild loop would throw away the user's scrollback every second). */
export const nextRepairStep = (previous: PaintRepairStep | null): PaintRepairStep | null => {
    if (previous === null) return PAINT_REPAIR_LADDER[0];
    const index = PAINT_REPAIR_LADDER.indexOf(previous);
    if (index < 0 || index >= PAINT_REPAIR_LADDER.length - 1) return null;
    return PAINT_REPAIR_LADDER[index + 1];
};

/**
 * 🔴 Two consecutive stale reads before repairing, never one. A single read can
 * land in the microseconds between a write and its scheduled paint, which is a
 * healthy terminal caught mid-blink. The real failure does not clear on its own
 * — that is its defining property — so waiting one more tick costs a second and
 * removes the entire false-positive class.
 */
export const PAINT_STALE_STREAK = 2;

/** Watchdog bookkeeping for one card. Kept as data so the decision below stays
 *  pure and the runtime only has to store it. */
export interface PaintWatchState {
    /** Consecutive stale reads so far. */
    streak: number;
    /** The last rung tried, so a repair that did not take escalates. */
    lastRepair: PaintRepairStep | null;
}

export const freshPaintWatch = (): PaintWatchState => ({ streak: 0, lastRepair: null });

/**
 * 🔴 Would a `rebuild` replace a card that has content with a BLANK one?
 *
 * The last rung disposes the terminal first and rebuilds from the session's
 * retained output, so an empty backlog swaps a working card for an empty one —
 * and that state is permanent: `paintIsStale` answers false on an empty buffer,
 * so the watchdog never fires again, and the ladder is exhausted anyway. The
 * observed symptom is a card that was painting its TUI, went black while the
 * user resized and switched views, and stayed black while its siblings kept
 * painting.
 *
 * A stale frame is bad. A blank card that can never recover is worse — so when
 * this answers true the caller keeps the terminal it has.
 */
export const rebuildWouldBlank = (backlog: string, oldBufferRows: string[]): boolean =>
    !backlog.trim() && oldBufferRows.some((row) => row.trim().length > 0);

/** What one watchdog tick should do, given what it just read. */
export interface PaintWatchDecision {
    state: PaintWatchState;
    /** The rung to apply now, or null to do nothing this tick. */
    repair: PaintRepairStep | null;
}

/**
 * Advance the watchdog by one reading.
 *
 * A healthy read resets everything — including the ladder, so a terminal that
 * recovers and later breaks again starts back at the cheap rung instead of going
 * straight to a rebuild.
 */
export const advancePaintWatch = (state: PaintWatchState, sample: PaintSample): PaintWatchDecision => {
    if (!paintIsStale(sample)) return { state: freshPaintWatch(), repair: null };
    const streak = state.streak + 1;
    if (streak < PAINT_STALE_STREAK) return { state: { streak, lastRepair: state.lastRepair }, repair: null };
    const repair = nextRepairStep(state.lastRepair);
    // Ladder exhausted: keep watching (so a recovery still resets it) but stop
    // acting — repeating a rebuild that did not work only destroys scrollback.
    if (repair === null) return { state: { streak, lastRepair: state.lastRepair }, repair: null };
    return { state: { streak: 0, lastRepair: repair }, repair };
};
