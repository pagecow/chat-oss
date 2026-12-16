// The DOM half of the paint watchdog: reading what an xterm has actually put on
// screen, and un-sticking its renderer when it has stopped.
//
// Split out of code/useLaunchTerminals.ts so the two functions that touch xterm's
// PRIVATE internals live in one small, replaceable place — and so a browser
// harness can drive the real code against a real captured stream instead of a
// re-implementation of it. The decisions live in terminalPaint.ts; the runtime
// (which terminal, when to check, how to rebuild) stays in the hook.

import type { Terminal as XtermTerminal } from '@xterm/xterm';
import type { PaintSample } from './terminalPaint';

/**
 * What the renderer has put on screen: the textContent of each row element.
 *
 * Returns null when there is nothing to read — a renderer whose row elements are
 * not where we expect them (a future xterm, or the canvas/WebGL renderer, where
 * `.xterm-rows` is empty by design). A watchdog that cannot read the paint must
 * do nothing rather than guess: reporting "stale" there would rebuild a perfectly
 * healthy terminal every couple of seconds.
 */
export function readPaintedRows(mount: Element): string[] | null {
    const rows = mount.querySelector('.xterm-rows');
    if (!rows || rows.children.length === 0) return null;
    return Array.from(rows.children, (row) => row.textContent ?? '');
}

/** What the buffer says the viewport should be showing, same rows, same order. */
export function readBufferRows(term: XtermTerminal): string[] {
    const active = term.buffer.active;
    const out: string[] = [];
    for (let row = 0; row < term.rows; row += 1) {
        out.push(active.getLine(active.viewportY + row)?.translateToString(true) ?? '');
    }
    return out;
}

/**
 * The two views of the SAME viewport of the SAME terminal. This is a
 * self-consistency check, not a comparison against another source.
 *
 * 🔴 A row-count mismatch is deliberately NOT treated as unreadable. The renderer
 * keeps one element per row, so a count that has drifted from `term.rows` means
 * it is still describing the grid from before a resize — a stale paint, not a
 * reason to skip. Trailing blank rows normalise away on both sides (see
 * normalizePaintRows), so an ordinary half-empty screen does not read as a
 * mismatch.
 */
export function readPaintSample(term: XtermTerminal, mount: Element): PaintSample | null {
    const painted = readPaintedRows(mount);
    if (!painted) return null;
    return { painted, buffer: readBufferRows(term) };
}

/**
 * Clear xterm's three render gates by hand.
 *
 * 🔴 This reaches into private internals ON PURPOSE, and it is the only thing
 * that can fix a stuck animation frame: with `_animationFrame` still set,
 * `RenderDebouncer.refresh()` returns immediately, so `term.refresh()` — the
 * public API for exactly this — is a no-op. Verified by replaying a real OpenCode
 * capture through a real xterm: buffer full of the TUI, DOM rows blank, and
 * refresh() powerless to fix it.
 *
 * Every access is optional and the whole thing is wrapped: on an xterm whose
 * internals have moved this simply does nothing, the paint stays stale, and the
 * caller escalates to a rebuild, which needs no internals at all.
 */
export function ungateRenderer(term: XtermTerminal): void {
    try {
        const core = (term as unknown as { _core?: Record<string, unknown> })._core;
        // Gate: parked inside a DEC 2026 (synchronized output) frame whose closing
        // `?2026l` was lost or is minutes away — while it is set, refreshRows only
        // BUFFERS the row range. xterm has a 1s safety timeout for this, which a
        // suspended webview timer queue does not run.
        const modes = (core?.coreService as { decPrivateModes?: { synchronizedOutput?: boolean } } | undefined)
            ?.decPrivateModes;
        if (modes?.synchronizedOutput) modes.synchronizedOutput = false;
        const render = core?._renderService as
            | { _isPaused?: boolean; _needsFullRefresh?: boolean; _renderDebouncer?: { _animationFrame?: number } }
            | undefined;
        // Gate: paused by the IntersectionObserver (every parked, off-screen
        // terminal) and either never un-paused or un-paused into a refresh that
        // the synchronized-output gate above swallowed — xterm clears
        // `_needsFullRefresh` either way, so that recovery is spent, not retried.
        if (render?._isPaused) render._isPaused = false;
        // Gate: an animation frame in flight that will never run.
        const debouncer = render?._renderDebouncer;
        if (debouncer?._animationFrame) {
            try {
                cancelAnimationFrame(debouncer._animationFrame);
            } catch {
                /* an id from a suspended queue may no longer be cancellable */
            }
            debouncer._animationFrame = undefined;
        }
    } catch {
        /* internals moved — the caller escalates to a rebuild, which needs none */
    }
}

/**
 * Is the webview actually painting right now?
 *
 * 🔴 THE GUARD THE WATCHDOG WAS MISSING, and without it the watchdog does real
 * damage. xterm's renderer paints only from `requestAnimationFrame`, and macOS
 * suspends animation frames for a window that is not frontmost — while
 * `document.hidden` stays FALSE, because the window is merely occluded, not
 * hidden. So a perfectly healthy terminal in a backgrounded window reads as
 * `painted=0, buffer=N`: measured live inside the app, on a terminal that then
 * painted correctly the moment the window came forward, with no repair at all.
 *
 * The watchdog cannot tell "the renderer is stuck" from "no frame has run yet"
 * by looking at rows alone, and getting it wrong is not harmless — it escalates
 * to disposing and rebuilding the terminal, on a loop, for as long as the window
 * stays in the background. Every rebuild resets the card to its replayed
 * backlog, which is why a Launch card could sit on its `chatoss: launching …`
 * banner forever while the CLI behind it worked perfectly.
 *
 * So: only ever judge the paint when a frame has actually run. `alive()`
 * schedules one frame per call and reports whether the PREVIOUS one ran, which
 * makes a suspended queue self-evident on the very next tick.
 */
export interface FrameLiveness {
    /** True when animation frames are running, so the paint can be trusted. */
    alive: () => boolean;
}

export function makeFrameLiveness(): FrameLiveness {
    let pending = false;
    let ran = true;
    return {
        alive: () => {
            // The frame scheduled last tick never ran — the queue is suspended,
            // so nothing has had the chance to paint and nothing is "stale".
            if (pending) {
                ran = false;
                return false;
            }
            pending = true;
            try {
                requestAnimationFrame(() => {
                    pending = false;
                    ran = true;
                });
            } catch {
                // No rAF at all (a non-browser host): never claim staleness.
                pending = false;
                return false;
            }
            return ran;
        },
    };
}
