import React, { useLayoutEffect, useState } from 'react';
import { createPortal } from 'react-dom';

export interface EditPopoverStyle {
    position: 'fixed';
    bottom?: number | 'auto';
    top?: number | 'auto';
    left?: number | 'auto';
    right?: number | 'auto';
    /** Set only for a `[data-popover-portal]` form: the room actually left on screen. */
    maxHeight?: number;
    maxWidth?: number;
}

/** Put `data-popover-portal` on a container whose popovers must escape a clipping
 *  scroll container — the PR Review setup form, whose model pickers sat inside the
 *  chat thread (overflow:auto) and were cut off where the composer begins. */
export const POPOVER_PORTAL_ATTR = 'data-popover-portal';

function findScrollAncestor(el: Element): Element | null {
    let cur: Element | null = el.parentElement;
    while (cur) {
        const style = window.getComputedStyle(cur);
        if (style.overflowY === 'auto' || style.overflowY === 'scroll') return cur;
        cur = cur.parentElement;
    }
    return null;
}

function useEditPopoverStyle(
    ref: React.RefObject<HTMLElement | null>,
    align: 'left' | 'right',
    open: boolean,
    estimatedHeight = 420,
    maxWidthCap?: number,
): EditPopoverStyle | undefined {
    const [style, setStyle] = useState<EditPopoverStyle | undefined>(undefined);

    useLayoutEffect(() => {
        if (!open) {
            setStyle(undefined);
            return;
        }
        const root = ref.current;
        if (!root) return;
        // Activate for ANY inline edit-and-resend composer, not just Code's. Every
        // section (Chat, Kanban, Code, Models, Connect, Auto) wraps its edit
        // composer in <article class="msg user editing">, so .msg.editing is the
        // shared marker. Without this, only Code's popover escaped the scrolling
        // thread and flipped out of the top edge; the other sections' effort/model
        // popovers opened straight up and clipped at the top of the screen when
        // editing a message near the top.
        const inEditComposer = !!root.closest('.msg.editing');
        const inPortalForm = !inEditComposer && !!root.closest(`[${POPOVER_PORTAL_ATTR}]`);
        if (!inEditComposer && !inPortalForm) {
            setStyle(undefined);
            return;
        }

        const update = () => {
            const rect = root.getBoundingClientRect();
            const margin = 8;
            const gap = 10;
            const spaceAbove = rect.top - margin;
            const spaceBelow = window.innerHeight - rect.bottom - margin;
            // An edit composer prefers UP (it sits at the bottom of a message). A form field
            // prefers DOWN, the way a select opens, and flips up only when that is roomier.
            const openUpward = inPortalForm
                ? spaceBelow - gap < estimatedHeight && spaceAbove > spaceBelow
                : spaceAbove >= estimatedHeight;

            const base: EditPopoverStyle = { position: 'fixed' };
            if (openUpward) {
                base.bottom = window.innerHeight - rect.top + 10;
                // Explicitly clear the opposite edge so the popover's base CSS
                // (e.g. .reasoning-popover { bottom: calc(100% + 8px) } or
                // .model-popover { bottom: calc(100% + 10px) }) doesn't keep BOTH
                // top + bottom set, which would stretch the box to a fixed (too-
                // short) height and let the option rows bleed out of the
                // background. 'auto' overrides the class value inline.
                base.top = 'auto';
            } else {
                base.top = rect.bottom + 10;
                base.bottom = 'auto';
            }

            if (align === 'right') {
                base.right = window.innerWidth - rect.right;
                base.left = 'auto';
            } else {
                base.left = rect.left;
                base.right = 'auto';
            }
            if (inPortalForm) {
                // Never taller than the room in the chosen direction (the list inside
                // scrolls), never wider than the room toward the free edge.
                base.maxHeight = Math.max(160, Math.floor((openUpward ? spaceAbove : spaceBelow) - gap));
                // The inline max-width replaces the popover's own CSS cap, so a popover that sizes to its
                // content (the model picker, v1.36.0) passes that cap here too.
                base.maxWidth = Math.min(
                    maxWidthCap ?? Number.POSITIVE_INFINITY,
                    Math.max(220, Math.floor(align === 'right' ? rect.right - margin : window.innerWidth - rect.left - margin)),
                );
            }

            setStyle(base);
        };

        update();
        const scrollAncestor = findScrollAncestor(root);
        window.addEventListener('resize', update);
        if (scrollAncestor) scrollAncestor.addEventListener('scroll', update, { passive: true });
        return () => {
            window.removeEventListener('resize', update);
            if (scrollAncestor) scrollAncestor.removeEventListener('scroll', update);
        };
    }, [ref, align, open, estimatedHeight, maxWidthCap]);

    return style;
}

/** True when `target` sits inside a popover this portal moved to document.body
 *  (an edit composer's model picker or effort selector) — or inside the pane's
 *  full-screen image `.lightbox`, which an edit composer's attachment thumbnail
 *  opens and which, being a sibling of the transcript, is equally "outside" the
 *  edit by DOM containment. The pane-level "mousedown outside editWrapRef
 *  cancels the edit" handlers MUST treat these as inside — the portal breaks the
 *  DOM-containment check they rely on, and without this guard clicking any option
 *  (or closing the lightbox) cancels the edit and discards the user's text before
 *  the click's own handler can run. */
export const isInEditComposerPopover = (target: EventTarget | null): boolean =>
    target instanceof Element && !!target.closest('.model-popover, .reasoning-popover, .lightbox');

interface EditComposerPopoverPortalProps {
    rootRef: React.RefObject<HTMLElement | null>;
    align: 'left' | 'right';
    open: boolean;
    estimatedHeight?: number;
    /** The popover's own width cap, in px — kept when the portal sets an inline max-width. */
    maxWidthCap?: number;
    children: React.ReactElement;
}

/**
 * Portals a popover to document.body with fixed positioning only when the trigger
 * is inside an inline edit-and-resend composer (every section wraps its edit
 * composer in <article class="msg user editing">, so .msg.editing is the marker)
 * or inside a `[data-popover-portal]` container (see POPOVER_PORTAL_ATTR).
 * This lets the popover escape the scrolling transcript's clipping AND flips it
 * downward when there isn't room above (editing a message near the top of the
 * screen). Outside an edit composer, the child is returned unchanged.
 */
export const EditComposerPopoverPortal: React.FC<EditComposerPopoverPortalProps> = ({
    rootRef,
    align,
    open,
    estimatedHeight,
    maxWidthCap,
    children,
}) => {
    const style = useEditPopoverStyle(rootRef, align, open, estimatedHeight, maxWidthCap);
    if (!style) return children;
    // The portal's placement wins, but the child keeps the rest of its own style (the model picker's
    // frozen width) — the portal used to drop the child's style wholesale.
    const own = (children.props as { style?: React.CSSProperties }).style;
    return createPortal(
        React.cloneElement(children, { style: { ...own, ...style } } as React.HTMLAttributes<HTMLElement>),
        document.body,
    );
};
