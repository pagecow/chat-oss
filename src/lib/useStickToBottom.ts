import { useEffect, useLayoutEffect, useRef, useState, type DependencyList, type RefObject } from 'react';

// How far from the bottom a scrollTop DECREASE must END to count as the user scrolling away. `scrollHeight`
// and `clientHeight` are each ROUNDED to integers while `scrollTop` is fractional (high-DPI, and any webview
// zoom), so the distance from the true bottom can read up to ±1px (0.5 + 0.5) without the user having moved.
// The clamp guard in handleScroll therefore needs a margin past that — measured at 0.8px under 1.25 zoom — or a
// clamp reads as a scroll-up and the stick is lost again.
const AT_BOTTOM_EPSILON = 1.5;

// Keep a scrolling transcript pinned to the bottom while it streams, but hand
// control back to the user the instant they scroll up — even a small nudge —
// instead of fighting them until they clear a fixed distance from the bottom.
//
// The old per-pane logic compared `scrollHeight - scrollTop - clientHeight` to a
// 96px threshold on the 'scroll' event. That raced the streaming re-renders: a
// gentle scroll-up moves `scrollTop` by only a few pixels per tick, so the next
// streamed-token re-render's forced `scrollTop = scrollHeight` (still armed,
// since the small move hadn't cleared 96px yet) snapped it right back — the user
// had to scroll far/fast enough in one tick to clear the threshold before the
// next re-render undid it. Comparing against the position THIS hook last set
// (`lastScrollTop`) instead of a fixed distance means ANY upward movement is
// unambiguous user intent and releases the stick immediately, on the first tick.
//
// `resetKey` (the conversation id) re-arms the stick when it CHANGES: a different
// conversation always opens at its END — where its latest message is — whatever the
// user was doing in the last one. Without it a user who had scrolled up in chat A
// (stick released) opened chat B wherever A's numeric scrollTop happened to land.
//
// `jumpVisible` reports whether the view is far enough from the bottom that a
// "scroll to bottom" affordance is useful (and `jumpToBottom` snaps to it).
// `jumpVisible` becomes true once the user has released the stick by scrolling up
// AND is more than a small distance from the bottom; it clears as soon as the
// stick re-arms near the bottom or `jumpToBottom` is invoked. It deliberately does
// NOT depend on streaming — the affordance is just as useful in a finished, long
// thread you've scrolled up in.
//
// THE VIEWPORT CAN RESIZE UNDER A PINNED TRANSCRIPT (v1.31.4). The scroller sits above
// the composer in a flex column, so every time the composer grows (a new line typed, a
// paste) the scroller SHRINKS and — with scrollTop unchanged — the end of the reply slides
// under the input; when the composer shrinks the scroller grows and the browser clamps
// scrollTop down, which `handleScroll` below used to read as "the user scrolled up". Two
// fixes: (1) a ResizeObserver on the scroller re-pins to the bottom when the viewport's
// height changes while we are following (it runs after layout and before paint, so there is
// no visible step); (2) a scrollTop DECREASE that lands at the very bottom is a clamp
// (the box got taller), never a user scrolling away from the bottom, so it no longer
// releases the stick. Anyone scrolled up is untouched by both.
//
// THE CONTENT CAN GROW WITHOUT A NEW DEP (v1.36.0, opt-in). `options.content` is an element
// INSIDE the scroller that wraps everything it shows; a ResizeObserver on it re-pins while
// following whenever the content's height changes for a reason the caller's deps never saw —
// a code block that highlights after mount, an image that loads, a card that expands. Without
// it a finished transcript (no more deps changing) could rest a few lines above its end. A
// PR Review lane column passes it; callers that don't are unchanged.
export function useStickToBottom<T extends HTMLElement>(
    deps: DependencyList,
    resetKey?: string | null,
    options?: { content?: RefObject<HTMLElement | null> },
) {
    const ref = useRef<T>(null);
    const stickToBottom = useRef(true);
    const lastScrollTop = useRef(0);
    const lastResetKey = useRef(resetKey);
    const [jumpVisible, setJumpVisible] = useState(false);
    // The scroller currently being watched for height changes. The scroller can mount after
    // the hook does (a pane that shows a welcome screen first), so it is attached lazily from
    // the layout effect below, once per element, rather than from a mount-only effect.
    const watched = useRef<{ element: T; observer: ResizeObserver } | null>(null);
    const watchedContent = useRef<{ element: HTMLElement; observer: ResizeObserver } | null>(null);

    useLayoutEffect(() => {
        const element = ref.current;
        if (!element) {
            // The scroller unmounted (a pane that swaps it out): stop watching a detached node.
            watched.current?.observer.disconnect();
            watched.current = null;
            watchedContent.current?.observer.disconnect();
            watchedContent.current = null;
            return;
        }
        if (lastResetKey.current !== resetKey) {
            lastResetKey.current = resetKey;
            stickToBottom.current = true;
        }
        if (stickToBottom.current) {
            element.scrollTop = element.scrollHeight;
            setJumpVisible(false);
        }
        lastScrollTop.current = element.scrollTop;
        if (watched.current?.element !== element) {
            watched.current?.observer.disconnect();
            watched.current = null;
            if (typeof ResizeObserver !== 'undefined') {
                let lastHeight = element.clientHeight;
                const observer = new ResizeObserver(() => {
                    const height = element.clientHeight;
                    if (height === lastHeight) return;
                    lastHeight = height;
                    if (!stickToBottom.current) return; // the user is reading above — leave them where they are
                    element.scrollTop = element.scrollHeight;
                    lastScrollTop.current = element.scrollTop;
                });
                observer.observe(element);
                watched.current = { element, observer };
            }
        }
        const content = options?.content?.current ?? null;
        if (watchedContent.current?.element !== content) {
            watchedContent.current?.observer.disconnect();
            watchedContent.current = null;
            if (content && typeof ResizeObserver !== 'undefined') {
                const observer = new ResizeObserver(() => {
                    const scroller = ref.current;
                    if (!scroller || !stickToBottom.current) return; // reading above — leave them be
                    scroller.scrollTop = scroller.scrollHeight;
                    lastScrollTop.current = scroller.scrollTop;
                });
                observer.observe(content);
                watchedContent.current = { element: content, observer };
            }
        }
        // `deps` is caller-provided (message list + streaming flag) — this hook
        // intentionally re-runs on whatever the caller passes, not a fixed list.
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [...deps, resetKey]);

    useEffect(
        () => () => {
            watched.current?.observer.disconnect();
            watched.current = null;
            watchedContent.current?.observer.disconnect();
            watchedContent.current = null;
        },
        [],
    );

    const handleScroll = () => {
        const element = ref.current;
        if (!element) return;
        const distanceFromBottom = element.scrollHeight - element.scrollTop - element.clientHeight;
        if (element.scrollTop < lastScrollTop.current - 1 && distanceFromBottom > AT_BOTTOM_EPSILON) {
            // Moved up from where auto-scroll last left it — the user took over. (A decrease
            // that ends AT the bottom is the browser clamping after the box grew — not them.)
            stickToBottom.current = false;
        } else if (distanceFromBottom < 24) {
            // Back near the true bottom — resume following the stream live.
            stickToBottom.current = true;
        }
        lastScrollTop.current = element.scrollTop;
        // Show the jump-to-bottom button only when not stuck and scrolled a
        // meaningful distance up (a stray 30px nudge shouldn't surface it; a
        // long thread the user is reading should).
        setJumpVisible(!stickToBottom.current && distanceFromBottom > 120);
    };

    // Imperative re-arm for "the user just sent/resent a message" — the caller
    // wants the view to snap down to it (and the reply that follows) regardless
    // of whatever scroll state was in effect beforehand.
    const stick = () => {
        stickToBottom.current = true;
    };

    // Snap to the bottom and hide the affordance. Used by the scroll-down button.
    const jumpToBottom = () => {
        const element = ref.current;
        if (!element) return;
        stickToBottom.current = true;
        element.scrollTop = element.scrollHeight;
        lastScrollTop.current = element.scrollTop;
        setJumpVisible(false);
    };

    return { ref, handleScroll, stick, jumpVisible, jumpToBottom };
}