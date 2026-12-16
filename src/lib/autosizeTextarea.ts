import { useEffect, useLayoutEffect, type RefObject } from 'react';

// Auto-growing composer textarea — ONE implementation for every chat surface's input
// (Code, Chat, Kanban, Models, Connect). Each used to carry its own copy of
//
//     element.style.height = 'auto';
//     element.style.height = `${Math.min(element.scrollHeight, 200)}px`;   // on [value]
//
// and that snippet had three real bugs, all reported by the owner (v1.31.4):
//
// 1. 🔴 THE TRANSCRIPT JUMPED WHILE YOU TYPED. Setting `height = 'auto'` collapses the
//    box to one row, and reading `scrollHeight` forces layout WITH it collapsed. The
//    composer sits under the transcript in a flex column, so for that instant the
//    transcript's scroller GREW by up to ~175px and the browser clamped its `scrollTop`
//    to the new, smaller maximum. Setting the final height then shrank the scroller back —
//    but nothing restored the scroll position, so the bottom of the reply ended up hidden
//    behind the input. Worse, `useStickToBottom` read that clamp as "the user scrolled up",
//    RELEASED its stick and surfaced the jump-to-bottom button. It only showed when the
//    transcript was scrolled to the bottom and the composer was tall (a short composer
//    collapses by too little to notice). Fixed three ways: (a) a box whose text already
//    overflows it never needs a measurement collapse — growing is just `scrollHeight`, and
//    at the cap it is a no-op, so typing in a maxed-out composer touches no layout at all;
//    (b) when a collapse IS needed (the text shrank) the wrapper's height is pinned for the
//    duration so the composer's footprint — and so the transcript — never changes mid-measure;
//    (c) the wrapper is released only after the final height is set, so the page sees one
//    honest resize (old → new), never old → tiny → new.
//
// 2. 🔴 A COMPOSER COULD START MAXED OUT. The effect only re-ran when the TEXT changed, so a
//    measurement taken while the textarea had no real width stuck. The Kanban chat column
//    collapses to `0px` (⌘B / the toggle; the state persists) while the pane stays mounted,
//    and a near-zero-width box wraps its PLACEHOLDER (which counts toward `scrollHeight`) one
//    character per line — measured: 949px at 0 wide, 184px at 60 — clamped to the 200px cap,
//    and it stayed there until the next keystroke. Now: a box too narrow to hold text is never
//    measured (and note `clientWidth` includes padding — a collapsed box still reads 8, never 0),
//    an EMPTY box is capped at two rows (room for a placeholder that genuinely wraps in a narrow
//    pane, never a giant box), and a ResizeObserver re-measures when the WIDTH changes (a pane
//    expanding, a window resize, a section becoming visible) — once the width has SETTLED, so a
//    column mid-animation is never measured (that showed a one-frame 56px composer). Text that
//    now OVERFLOWS the box is the exception: it grows at once, so a drag never clips a draft.
//
// 3. Typing in a maxed-out composer collapsed and re-expanded the textarea on every
//    keystroke, which also reset its own internal scroll — the caret could jump. Fixed by (a).
//
// Pure DOM + a tiny hook, so a surface gets all of it by calling `useAutosizeTextarea`.

// The cap before the textarea scrolls internally. Matches `.composer-input { max-height }`
// in App.css (and the Kanban override) — keep them equal or the box clips/overshoots.
export const COMPOSER_MAX_HEIGHT = 200;

// Below this `clientWidth` (which INCLUDES the textarea's horizontal padding) there is no room
// for text: measuring just reports the character-per-line wrap of a collapsed column.
export const MIN_MEASURABLE_WIDTH = 48;

// An EMPTY composer shows only its placeholder, so it never needs more than a couple of rows —
// room for one that genuinely wraps in a narrow pane (a 47-character placeholder wraps to two
// lines at ~330px), never the full cap.
export const EMPTY_MAX_HEIGHT = 56;

// Frames the textarea's width must hold still before a resize-triggered re-measure (see the hook).
export const SETTLE_FRAMES = 2;

const setHeight = (element: HTMLElement, value: string): void => {
    // Skip a no-op write: assigning the same inline height still invalidates style.
    if (element.style.height !== value) element.style.height = value;
};

/** Size `element` to its content, capped at `maxHeight`, without disturbing the page's layout. */
export function autosizeTextarea(
    element: HTMLTextAreaElement | null | undefined,
    maxHeight: number = COMPOSER_MAX_HEIGHT,
): void {
    if (!element) return;

    // Not laid out (a `display:none` ancestor, or a column collapsed to ~0 width): there is
    // nothing worth measuring and a box this narrow lies — its text (and placeholder) wraps one
    // character per line. Fall back to the CSS one-row height; the ResizeObserver re-runs this
    // once the box has a real width.
    if (element.clientWidth < MIN_MEASURABLE_WIDTH) {
        setHeight(element, '');
        return;
    }

    const cap = element.value === '' ? Math.min(maxHeight, EMPTY_MAX_HEIGHT) : maxHeight;

    // The text already overflows the current box → it can only GROW (to `scrollHeight`, capped).
    // No collapse needed, and at the cap this resolves to the height it already has — typing in
    // a maxed-out composer changes nothing, so nothing can jump.
    if (element.scrollHeight > element.clientHeight + 1) {
        setHeight(element, `${Math.min(element.scrollHeight, cap)}px`);
        return;
    }

    // The text fits, so it may have shrunk — the only way to learn the natural height is to let
    // the box collapse and measure. Pin the wrapper's height meanwhile so the composer's footprint
    // (and therefore the transcript's scroller above it) does not change during the measurement,
    // set the final height, and only THEN release the pin.
    const wrap = element.parentElement;
    if (wrap) wrap.style.minHeight = `${wrap.offsetHeight}px`;
    try {
        element.style.height = 'auto';
        const natural = Math.min(element.scrollHeight, cap);
        element.style.height = `${natural}px`;
    } finally {
        // Always released — a pin that outlived a throw would freeze the composer's height.
        if (wrap) wrap.style.minHeight = '';
    }
}

/**
 * Keep `ref`'s textarea sized to `value`. Re-measures when the text changes (before paint, so
 * there is no one-frame jump) and when the textarea's width changes (see the header — a pane
 * that expands, a window that resizes, a section that becomes visible).
 */
export function useAutosizeTextarea(
    ref: RefObject<HTMLTextAreaElement | null>,
    value: string,
    maxHeight: number = COMPOSER_MAX_HEIGHT,
): void {
    useLayoutEffect(() => {
        autosizeTextarea(ref.current, maxHeight);
    }, [ref, value, maxHeight]);

    useEffect(() => {
        const element = ref.current;
        if (!element || typeof ResizeObserver === 'undefined') return;
        let lastWidth = element.clientWidth;
        let frame = 0;
        // Measure once the width has HELD STILL for SETTLE_FRAMES frames, not on every change. A column
        // animating open reports a new width every frame, and a measurement taken mid-animation just sees a
        // transient wrap of the placeholder — the e2e's per-frame sampler caught a one-frame 56px composer in
        // the Kanban column opening. Waiting it out costs two frames after the resize has finished.
        //
        // EXCEPT for text: a non-empty box whose text now OVERFLOWS it is clipping what the user typed right
        // now, so it grows THIS frame (the overflow path never collapses — it is one cheap write). Only an
        // EMPTY box, whose wrapped placeholder is the transient, waits. Without this a window or splitter drag
        // with a multi-line draft left the text clipped until the drag paused (measured: 59 of 70 frames,
        // up to 135px hidden, vs 19 frames / 52px with the per-frame behaviour this replaced).
        const settle = (seen: number, stable: number): void => {
            if (element.value !== '' && element.scrollHeight > element.clientHeight + 1) {
                autosizeTextarea(element, maxHeight);
            }
            const width = element.clientWidth;
            if (width !== seen) {
                frame = requestAnimationFrame(() => settle(width, 0));
                return;
            }
            if (stable + 1 >= SETTLE_FRAMES) {
                autosizeTextarea(element, maxHeight);
                return;
            }
            frame = requestAnimationFrame(() => settle(seen, stable + 1));
        };
        const observer = new ResizeObserver(() => {
            const width = element.clientWidth;
            if (width === lastWidth) return; // our own height change fires this too — width only
            lastWidth = width;
            // Deferred a frame: resizing the element being observed from inside its own
            // callback is what raises "ResizeObserver loop completed with undelivered
            // notifications", which the app's global error handler would report.
            cancelAnimationFrame(frame);
            frame = requestAnimationFrame(() => settle(width, 0));
        });
        observer.observe(element);
        return () => {
            observer.disconnect();
            cancelAnimationFrame(frame);
        };
    }, [ref, maxHeight]);
}
