// ── Code-mode column math ────────────────────────────────────────────────────
//
// The Code shell is a 4-column grid:
//
//   [ sidebar ] [ chat (1fr) ] [ right drawer ] [ balance ]
//
// The owner's rules that this file encodes:
//   • the project sidebar is part of the LAYOUT — it must never float over the
//     chat;
//   • the chat must stay centered over the bottom dock even with the right side
//     closed, "as if something is to the right of it" — hence the empty BALANCE
//     column, which mirrors the sidebar on the right whenever the drawer is
//     closed. The chat column is then symmetric about the window's center, so its
//     centered content (--code-content-w) lands on the dock;
//   • everything stays responsive: at narrow widths the sidebar and its mirror
//     SHRINK TOGETHER rather than letting the chat drop below its minimum, so the
//     centering stays exact instead of breaking.
//
// Kept out of CodeSection.tsx so the arithmetic is unit-testable without loading
// React or the stylesheet — see src/code/codeToolbar.test.ts.

/** The chat pane's floor (mirrors --code-chat-min in code.css). Below this the
 *  composer's +/mode/reasoning pills and its model picker + send collide. */
export const CHAT_MIN = 440;

/** The sidebar's preferred width (mirrors the sidebar track's design width). */
export const SIDEBAR_W = 300;

/** Floor for the right drawer so its editor column keeps room for Save/Revert. */
export const MIN_RIGHT_PANEL = 380;
export const MAX_RIGHT_PANEL = 760;

/**
 * The sidebar's in-flow width at a given window width, or 0 when it isn't part
 * of the layout (collapsed / fullscreen / worktrees / Create / Launch).
 *
 * Two caps, both keeping the chat at CHAT_MIN:
 *   • drawer CLOSED — half the free space, because the sidebar is mirrored by
 *     the balance column on the right (so the chat stays centered);
 *   • drawer OPEN — whatever is left after the chat's minimum and the drawer's
 *     floor, so opening a panel narrows the sidebar instead of crushing the chat.
 */
export const sidebarWidthFor = (winWidth: number, drawerOpen: boolean): number => {
    const cap = Math.max(
        0,
        drawerOpen ? winWidth - CHAT_MIN - MIN_RIGHT_PANEL : Math.floor((winWidth - CHAT_MIN) / 2),
    );
    return Math.min(SIDEBAR_W, cap);
};

/**
 * The empty mirror of the sidebar. Equal to the sidebar's width while the drawer
 * is CLOSED, which is what centers the chat column over the window; 0 when the
 * drawer is open (it takes the right-hand side itself).
 */
export const balanceWidthFor = (sidebarWidth: number, drawerOpen: boolean): number =>
    drawerOpen ? 0 : sidebarWidth;

/** Room left for the drawer once the chat and the in-flow sidebar keep their minimums. */
export const rightRoomFor = (winWidth: number, sidebarW: number): number =>
    Math.max(0, winWidth - sidebarW - CHAT_MIN);
