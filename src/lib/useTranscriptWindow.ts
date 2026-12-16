import { useCallback, useEffect, useLayoutEffect, useReducer, useRef, type RefObject } from 'react';
import {
    anchoredScrollTop,
    expandedWindowStart,
    initialWindowStart,
    resolveWindowStart,
    wantsEarlier,
    type WindowPolicy,
} from './transcriptWindow';

// The React half of the transcript's rendering window (the arithmetic is in
// transcriptWindow.ts — read its header for WHY). A long transcript mounts only its TAIL;
// this hook decides which units to mount, mounts earlier ones as the user nears the top,
// and keeps what they are looking at exactly where it was when it does.
//
// 🔴 RENDERING ONLY. It reads `units` (the panes' turns / messages) and returns a suffix of
// them to draw. It never touches `conversation.messages`, so the history sent to the model,
// the gauge, persistence, copy-chat and edit/regenerate all still see the whole transcript.
//
// 🔴 SCROLL ANCHORING IS DONE HERE, ON PURPOSE. Mounting units ABOVE the viewport grows the
// content above it; without a correction the visible message jumps down by that height.
// WebKit (the macOS webview) has no native scroll anchoring at all and Chromium
// (Windows/Linux) has its own. So before a step we note where the FIRST mounted unit sits in
// the scroller's content (every pane stamps its units with `data-unit-key`), and after it
// commits we move scrollTop by exactly how far that unit was pushed down — the height that was
// mounted above it, and nothing else (a reply streaming in below is not our business). Only
// when the browser did not already land there: in Chromium its own anchor has usually done it,
// and the answers agree, so the two cannot fight. If the marker cannot be found we fall back to
// keeping the distance from the bottom.
//
// What each step costs is bounded by the policy (≈ 30k chars ≈ 8–25 turns ≈ ~100ms), and a
// step is only ever taken from a scroll handler / the frame after a commit, never
// synchronously in a loop, so the browser paints and handles input between steps.

export interface UseTranscriptWindowOptions<U> {
    /** The ordered things the pane lays out: turns (Chat, Code) or messages (Kanban). */
    units: readonly U[];
    /** A stable key per unit (its first message's id). */
    keyOf: (unit: U) => string;
    /** Every message id inside a unit, so the window survives a regrouping (optional). */
    memberKeysOf?: (unit: U) => readonly string[];
    /** O(1)-ish mount cost of a unit — see messageWeight / turnWeight. */
    weightOf: (unit: U) => number;
    /** The conversation id. A different one re-seeds the window at the tail. */
    resetKey: string | null | undefined;
    /** The scroll container (the one useStickToBottom drives). */
    scrollRef: RefObject<HTMLElement | null>;
    policy: WindowPolicy;
}

export interface TranscriptWindow<U> {
    /** The units to draw: a suffix of `units`, always including the newest. */
    visible: readonly U[];
    /** How many units sit above the window, not mounted. */
    hiddenCount: number;
    /** Mount another step above (the "Show earlier messages" button). */
    showEarlier: () => void;
}

/** The attribute every pane stamps on the root element of each unit it renders (its key). */
export const UNIT_KEY_ATTR = 'data-unit-key';

interface UnitAnchor {
    key: string;
    /** The unit's top inside the scroller's CONTENT (independent of the scroll position). */
    top: number;
}

/** Where the first MOUNTED unit sits in the scroller's content right now, or null. */
const readFirstUnit = (scroller: HTMLElement): UnitAnchor | null => {
    const element = scroller.querySelector<HTMLElement>(`[${UNIT_KEY_ATTR}]`);
    const key = element?.getAttribute(UNIT_KEY_ATTR);
    if (!element || key === null || key === undefined) return null;
    return { key, top: element.getBoundingClientRect().top - scroller.getBoundingClientRect().top + scroller.scrollTop };
};

/** The same unit's top in the scroller's content now (null when it is gone). */
const findUnitTop = (scroller: HTMLElement, key: string): number | null => {
    const element = scroller.querySelector<HTMLElement>(`[${UNIT_KEY_ATTR}="${CSS.escape(key)}"]`);
    if (!element) return null;
    return element.getBoundingClientRect().top - scroller.getBoundingClientRect().top + scroller.scrollTop;
};

export function useTranscriptWindow<U>({
    units,
    keyOf,
    memberKeysOf,
    weightOf,
    resetKey,
    scrollRef,
    policy,
}: UseTranscriptWindowOptions<U>): TranscriptWindow<U> {
    const [, rerender] = useReducer((tick: number) => tick + 1, 0);

    // Where the window starts is remembered as the KEY of its first unit, not an index:
    // appending to the transcript (every streamed turn) and regrouping must not move it.
    const placed = useRef<{ resetKey: string | null; anchorKey: string | null }>({ resetKey: null, anchorKey: null });
    // The scroll geometry captured just before a step is mounted, applied after it commits.
    const pendingScroll = useRef<{ scrollTop: number; scrollHeight: number; first: UnitAnchor | null } | null>(null);

    const keys = units.map(keyOf);
    const weights = units.map(weightOf);

    const resetId = resetKey ?? null;
    if (placed.current.resetKey !== resetId) placed.current = { resetKey: resetId, anchorKey: null };

    let start = 0;
    if (units.length > 0) {
        const anchorKey = placed.current.anchorKey;
        const resolved =
            anchorKey === null
                ? -1
                : resolveWindowStart(keys, anchorKey, memberKeysOf ? (index) => memberKeysOf(units[index]) : undefined);
        // No anchor yet (first paint of this conversation) or it is gone (a rollback removed
        // it): seed the window from the tail.
        start = resolved >= 0 ? resolved : initialWindowStart(weights, policy);
    }

    // Everything the handlers below need, read at CALL time (they run long after the render
    // that created them — a scroll listener closing over `start` would be a stale window).
    const latest = useRef({ keys, weights, start });
    latest.current = { keys, weights, start };

    // Commit the seed/refresh: from now on the window is pinned to this unit.
    const startKey = units.length > 0 ? keys[start] : null;
    useLayoutEffect(() => {
        if (startKey !== null) placed.current.anchorKey = startKey;
    });

    const showEarlier = useCallback(() => {
        const { keys: currentKeys, weights: currentWeights, start: currentStart } = latest.current;
        if (currentStart <= 0) return;
        const scroller = scrollRef.current;
        if (scroller) {
            pendingScroll.current = {
                scrollTop: scroller.scrollTop,
                scrollHeight: scroller.scrollHeight,
                first: readFirstUnit(scroller),
            };
        }
        const next = expandedWindowStart(currentWeights, currentStart, policy);
        placed.current.anchorKey = currentKeys[next];
        rerender();
    }, [policy, scrollRef]);

    // After the step commits: put the user back on the content they were reading.
    useLayoutEffect(() => {
        const scroller = scrollRef.current;
        const before = pendingScroll.current;
        if (!scroller || !before) return;
        pendingScroll.current = null;
        // Where did the unit that was first before the step go? That distance is exactly the height
        // that was mounted above the user — so the same content stays under their eyes.
        const movedTo = before.first ? findUnitTop(scroller, before.first.key) : null;
        const target =
            before.first && movedTo !== null
                ? before.scrollTop + (movedTo - before.first.top)
                : anchoredScrollTop(before, scroller.scrollHeight);
        // Chromium may already have anchored (measuring forced the layout that does it); WebKit
        // never does. Only correct what is actually off.
        if (Math.abs(scroller.scrollTop - target) > 1) scroller.scrollTop = target;
    });

    // Mount the next step when the user nears the top: on scroll, after every commit (a
    // step may leave them still near the top; a short transcript may not fill the pane yet)
    // and when the pane is resized. All deferred to a frame so a burst of events is ONE step
    // and the browser gets to paint between steps.
    const frame = useRef<number | null>(null);
    const check = useCallback(() => {
        if (frame.current !== null) return;
        frame.current = requestAnimationFrame(() => {
            frame.current = null;
            const scroller = scrollRef.current;
            if (!scroller) return;
            if (
                wantsEarlier({
                    start: latest.current.start,
                    scrollTop: scroller.scrollTop,
                    clientHeight: scroller.clientHeight,
                    policy,
                })
            ) {
                showEarlier();
            }
        });
    }, [policy, scrollRef, showEarlier]);

    useEffect(() => {
        const scroller = scrollRef.current;
        if (!scroller) return;
        scroller.addEventListener('scroll', check, { passive: true });
        let observer: ResizeObserver | null = null;
        if (typeof ResizeObserver !== 'undefined') {
            observer = new ResizeObserver(check);
            observer.observe(scroller);
        }
        return () => {
            scroller.removeEventListener('scroll', check);
            observer?.disconnect();
        };
    }, [scrollRef, check]);

    // After every commit that still has units above: is the user already near the top?
    useEffect(() => {
        if (latest.current.start > 0) check();
    });

    useEffect(
        () => () => {
            if (frame.current !== null) cancelAnimationFrame(frame.current);
        },
        [],
    );

    return { visible: start > 0 ? units.slice(start) : units, hiddenCount: start, showEarlier };
}
