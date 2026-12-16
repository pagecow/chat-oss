// 🚀 Launch-mode column geometry — the pure arithmetic behind the three-column
// shell [ in-screen sidebar | AI chat | terminal section ].
//
// Split out of CodeSection.tsx for the same reason codeAgentTools.ts was split
// out of useChat.ts: CodeSection.tsx is a React component module, so
// importing it in a bare `npx tsx` test would pull in React, Monaco, and the
// Tauri bridge. The clamp that decides how far the user may drag the chat's
// right edge had no test at all while it lived there.
//
// 🔴 THE INVARIANT THE USER ASKED FOR: the terminal section's minimum width IS
// the chat's minimum width. They are the same number by construction here
// (LAUNCH_MIN_TERM_W = LAUNCH_MIN_CHAT_W), not two constants that happen to
// match — so "the chat can be dragged right until the terminal is as narrow as
// the chat is allowed to be" stays true if either number is ever retuned.
//
// 🔴 AND IT IS MIRRORED IN CSS. The terminal column's floor also exists as
// `--code-launch-terminals-min` in code.css, because the grid track needs it to
// decide when to scroll horizontally instead of crushing the panel. If the two
// disagree, the shell starts scrolling at a width this module still considers
// legal (or refuses room this module already promised). launchLayout.test.ts
// reads code.css and asserts they are equal — do not change one alone.

/** Chat column: never narrower than this. Mirrors --code-launch-chat-min. */
export const LAUNCH_MIN_CHAT_W = 320;

/**
 * Terminal section: never narrower than this.
 *
 * 🔴 Deliberately DERIVED from the chat's minimum rather than written as its
 * own literal — the user's rule was "whatever is the min width for the ai chat
 * section is what i want the min width of the right terminal section to be".
 * Was an independent 420px in CSS, which is what capped how far right the chat
 * could be dragged.
 */
export const LAUNCH_MIN_TERM_W = LAUNCH_MIN_CHAT_W;

/** Chat column's width on a fresh install / after a double-click reset. */
export const LAUNCH_DEFAULT_CHAT_W = 380;

/** The in-screen sidebar's width when expanded. Mirrors --code-launch-sidebar-w. */
export const LAUNCH_SIDEBAR_W = 300;

/**
 * How wide the chat column may get, given the shell's width and whether the
 * in-screen sidebar is showing.
 *
 * The chat may grow until the terminal section hits its floor — there is NO
 * fixed upper bound any more. (There used to be: LAUNCH_MAX_CHAT_W = 680, a
 * flat cap that stopped the drag long before the terminals were actually
 * short of room. On a 1512px window it left the terminals 532px and refused to
 * give the chat another pixel.)
 *
 * Degradation on a narrow window: when the shell is too small for
 * min-chat + min-term, the returned max floors at LAUNCH_MIN_CHAT_W so the
 * clamp stays well defined (min wins) and the chat keeps its minimum while the
 * grid scrolls horizontally — the same trade-off the CSS makes.
 */
export const launchMaxChatW = (shellWidth: number, sidebarVisible: boolean): number => {
    const sidebar = sidebarVisible ? LAUNCH_SIDEBAR_W : 0;
    const room = Math.floor(shellWidth) - sidebar - LAUNCH_MIN_TERM_W;
    return Math.max(LAUNCH_MIN_CHAT_W, room);
};

/**
 * Clamp a candidate chat width into the legal range for this shell.
 *
 * `shellWidth` is the shell's own width; in Launch mode the shell fills the
 * window, so CodeSection passes its `windowWidth` state (kept current by a
 * resize listener) — the same substitution effectiveRightWidth already makes.
 */
export const clampLaunchChatW = (
    value: number,
    shellWidth: number,
    sidebarVisible: boolean,
): number =>
    Math.max(
        LAUNCH_MIN_CHAT_W,
        Math.min(launchMaxChatW(shellWidth, sidebarVisible), Math.round(value)),
    );

/**
 * The width the terminal section actually gets, once the chat is clamped.
 * Exported for the test (and any future readout) so the promise "the terminals
 * never go below their floor unless the window itself is too small" is
 * checkable rather than implied.
 */
export const launchTermWidth = (
    chatWidth: number,
    shellWidth: number,
    sidebarVisible: boolean,
): number => {
    const sidebar = sidebarVisible ? LAUNCH_SIDEBAR_W : 0;
    const chat = clampLaunchChatW(chatWidth, shellWidth, sidebarVisible);
    return Math.floor(shellWidth) - sidebar - chat;
};
