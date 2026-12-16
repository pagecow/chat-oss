import { useLayoutEffect, useRef } from 'react';

// Jumps taller than this snap instantly instead of animating — a whole project
// group reordering reads better as an instant move than as rows gliding across
// other groups' boxes (and a huge dy is usually a cross-section move anyway).
export const MAX_FLIP_DY = 400;

/** Below this, a "move" is sub-pixel noise and is not worth a transform. */
export const MIN_FLIP_DY = 1;

/**
 * 🔴 SCROLL-INVARIANT position for a row — the whole point of this module.
 *
 * FLIP compares a row's position across two renders. It MUST compare LAYOUT
 * positions, not viewport positions. `getBoundingClientRect().top` is
 * viewport-relative, so scrolling the list changes it for every row without
 * anything having moved in the layout.
 *
 * THE BUG THIS FIXES (owner-reported, twice): "conversations still flash up and
 * down while an ai agent is working if i scroll up or down in that section."
 * The hook used raw `rect.top`. Scrolling shifted every row's rect by the scroll
 * delta; the next re-render — and while an agent works there is a re-render
 * every few hundred ms for status dots and token counts — measured that delta as
 * `dy` and animated all ~150 rows back from `translateY(delta)` over 200ms. A
 * normal wheel notch is 50-150px, i.e. squarely inside the 1..400px animating
 * window, so every scroll during a run produced a full-list flash. Scrolling
 * while idle looked fine purely because nothing re-rendered to trigger a
 * measurement — which is exactly why this read as "only happens while an agent
 * is working."
 *
 * Subtracting the scroll container's own rect and adding its `scrollTop` yields
 * the row's offset within the container's scrollable CONTENT, which is immune to
 * both scrolling and the container itself moving on screen.
 */
export function layoutTopOf(rowTop: number, containerTop: number, scrollTop: number): number {
    return rowTop - containerTop + scrollTop;
}

/**
 * Which rows actually moved, and by how much. Pure, so the "a pure scroll must
 * animate NOTHING" rule is testable without a DOM (see useFlipReorder.test.ts).
 *
 * `dy` is the OLD position minus the NEW one: the offset a row must start at to
 * appear where it used to be, before being animated back to 0.
 */
export function flipMoves(
    prev: Map<string, number>,
    next: Map<string, number>,
): Array<{ id: string; dy: number }> {
    const moves: Array<{ id: string; dy: number }> = [];
    next.forEach((newTop, id) => {
        const oldTop = prev.get(id);
        if (oldTop === undefined) return; // first sighting — nothing to animate from
        const dy = oldTop - newTop;
        if (Math.abs(dy) < MIN_FLIP_DY || Math.abs(dy) > MAX_FLIP_DY) return;
        moves.push({ id, dy });
    });
    return moves;
}

/**
 * Nearest scrollable ancestor of `start`, or null. `overflowOf` is an injected
 * accessor so the walk is testable without a DOM (useFlipReorder.test.ts) and
 * so the hook can cache `getComputedStyle` per element — a 150-row loop of raw
 * getComputedStyle is a reflow per row.
 *
 * 🔴 PER-ROW RESOLUTION. The Code sidebar renders rows in TWO scroll contexts:
 * the Pinned section sits OUTSIDE nav.code-projects (the scroller), project
 * rows sit INSIDE it. Resolving ONE container from the first row — a pinned
 * row whenever any chat is pinned — made every project row measure against the
 * window fallback, so scrolling the nav read as a reorder of the whole list
 * and FLIP animated all ~150 rows back: the "flashes while I scroll" bug that
 * survived the layoutTopOf fix. Each row must be measured against ITS OWN
 * container.
 */
export function findScrollContainer(
    start: HTMLElement | null,
    overflowOf: (el: HTMLElement) => string,
): HTMLElement | null {
    let node: HTMLElement | null = start?.parentElement ?? null;
    while (node) {
        // `overlay` is a legacy WebKit value that still behaves as a scroller;
        // WKWebView is the shipping runtime, so accept it (golden rule #9: the
        // three platforms run three different engines — Chromium on Windows and
        // WebKitGTK on Linux both report auto/scroll here).
        const overflowY = overflowOf(node);
        if (overflowY === 'auto' || overflowY === 'scroll' || overflowY === 'overlay') return node;
        node = node.parentElement;
    }
    return null;
}

/**
 * FLIP animation when list item order changes (sidebar conversation rows).
 *
 * Hardened against rapid successive reorders (the "sections flash and
 * conversations momentarily disappear" bug when multiple agents ran at once):
 * - Positions are measured in the scroll container's LAYOUT space, so scrolling
 *   is never mistaken for a reorder (see `layoutTopOf` — this is the fix for the
 *   "flashes while an agent works if I scroll" report).
 * - The previous run's pending rAF is cancelled and any transform still in
 *   flight is CLEARED before measuring. Re-measuring mid-animation used to store
 *   transformed rects as the new baseline, so each successive reorder compounded
 *   the offset until rows sat hundreds of px away from their layout slots —
 *   invisible, leaving the empty gaps users saw.
 * - An id rendered by MORE THAN ONE element is skipped (a pinned chat renders in
 *   the "Pinned" section AND inside its project group): one stored rect can't
 *   represent two rows, and animating both from it flings one of them.
 * - Moves taller than MAX_FLIP_DY snap instead of flying.
 */
export function useFlipReorder<T extends { id: string }>(items: T[], rowSelector = '.conversation-row'): void {
    const positionsRef = useRef<Map<string, number>>(new Map());
    const rafRef = useRef<number | null>(null);
    const animatedRef = useRef<HTMLElement[]>([]);

    useLayoutEffect(() => {
        // Neutralize any animation still in flight BEFORE measuring, or the rects
        // below are transformed garbage. (Interrupting a glide snaps it to its
        // final spot for a frame — correct positions beat a corrupted animation.)
        if (rafRef.current !== null) cancelAnimationFrame(rafRef.current);
        rafRef.current = null;
        for (const row of animatedRef.current) {
            row.style.transition = '';
            row.style.transform = '';
        }
        animatedRef.current = [];

        const ids = new Set(items.map((i) => i.id));
        const prev = positionsRef.current;
        const rows = document.querySelectorAll<HTMLElement>(rowSelector);

        const elementById = new Map<string, HTMLElement>();
        const duplicated = new Set<string>();
        rows.forEach((row) => {
            const id = row.dataset.conversationId;
            if (!id || !ids.has(id)) return;
            if (elementById.has(id)) duplicated.add(id);
            else elementById.set(id, row);
        });

        // Resolve each row's scroll container PER ROW (see findScrollContainer —
        // the pinned section lives outside the scroller, so a single container
        // resolved from the first row poisons every measurement). getComputedStyle
        // is cached per element: the walk from each row to its container visits
        // the same few ancestors, so the cache keeps this at ~one computed-style
        // read per unique element, never per row.
        const overflowCache = new Map<HTMLElement, string>();
        const overflowOf = (el: HTMLElement): string => {
            let value = overflowCache.get(el);
            if (value === undefined) {
                value = el.ownerDocument.defaultView?.getComputedStyle(el).overflowY ?? '';
                overflowCache.set(el, value);
            }
            return value;
        };

        const nextPositions = new Map<string, number>();
        elementById.forEach((row, id) => {
            if (duplicated.has(id)) return;
            const container = findScrollContainer(row, overflowOf);
            const containerTop = container ? container.getBoundingClientRect().top : 0;
            const scrollTop = container ? container.scrollTop : window.scrollY;
            nextPositions.set(id, layoutTopOf(row.getBoundingClientRect().top, containerTop, scrollTop));
        });

        const moved: HTMLElement[] = [];
        for (const { id, dy } of flipMoves(prev, nextPositions)) {
            const row = elementById.get(id);
            if (!row) continue;
            row.style.transform = `translateY(${dy}px)`;
            row.style.transition = 'transform 0s';
            moved.push(row);
        }

        positionsRef.current = nextPositions;
        if (moved.length === 0) return;
        animatedRef.current = moved;
        rafRef.current = requestAnimationFrame(() => {
            rafRef.current = null;
            for (const row of moved) {
                row.style.transition = 'transform 200ms ease';
                row.style.transform = '';
            }
            // Leave `moved` registered so the NEXT run clears the lingering
            // transition property (and any not-yet-finished glide) pre-measure.
        });
    }, [items, rowSelector]);
}
