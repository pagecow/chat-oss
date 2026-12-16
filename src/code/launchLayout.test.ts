// 🚀 Launch-mode column geometry.
//
// The behaviour under test is the one the user asked for: in Launch mode the AI
// chat column must be draggable further right than the old flat 680px cap
// allowed — all the way until the terminal section reaches a floor EQUAL to the
// chat's own minimum width.
//
// The two assertions that actually carry weight:
//   • the chat's max width is derived from the window, not a constant, so on a
//     wide display the chat can take everything except the terminal floor; and
//   • the TS floor and the CSS `--code-launch-terminals-min` grid floor are the
//     SAME number. That pair is invisible coupling: if CSS keeps 420 while TS
//     says 320, the drag succeeds and the shell then scrolls horizontally,
//     which reads as a layout bug with no obvious cause.
//
// Run: npx tsx src/code/launchLayout.test.ts

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
    LAUNCH_MIN_CHAT_W,
    LAUNCH_MIN_TERM_W,
    LAUNCH_DEFAULT_CHAT_W,
    LAUNCH_SIDEBAR_W,
    launchMaxChatW,
    clampLaunchChatW,
    launchTermWidth,
} from './launchLayout';

const HERE = dirname(fileURLToPath(import.meta.url));
const CODE_CSS = readFileSync(join(HERE, 'code.css'), 'utf8');

let n = 0;
const ok = (cond: unknown, msg: string): void => {
    assert.ok(cond, msg);
    n += 1;
};
const eq = <T,>(actual: T, expected: T, msg: string): void => {
    assert.equal(actual, expected, msg);
    n += 1;
};

// ── 1. 🔴 The user's rule: terminal floor === chat floor ───────────────────
eq(
    LAUNCH_MIN_TERM_W,
    LAUNCH_MIN_CHAT_W,
    'The terminal section\'s minimum width must EQUAL the chat\'s minimum width — ' +
        'that was the explicit request ("whatever is the min width for the ai chat ' +
        'section is what i want the min width of the right terminal section to be").',
);

// ── 2. 🔴 CSS mirrors the TS floor ─────────────────────────────────────────
// The grid track's floor lives in code.css; if it drifts above the TS floor the
// shell scrolls horizontally at widths this module calls legal.
{
    const match = /--code-launch-terminals-min:\s*(\d+)px/.exec(CODE_CSS);
    ok(match, 'code.css must still define --code-launch-terminals-min (the grid floor)');
    eq(
        Number(match![1]),
        LAUNCH_MIN_TERM_W,
        `code.css --code-launch-terminals-min (${match![1]}px) must equal LAUNCH_MIN_TERM_W ` +
            `(${LAUNCH_MIN_TERM_W}px). They are the same floor expressed twice: when CSS is ` +
            'larger the drag is allowed but the shell scrolls; when smaller the terminals get ' +
            'crushed below the promised minimum.',
    );
}

// The sidebar width is also duplicated in CSS — same coupling, same check.
{
    const match = /--code-launch-sidebar-w:\s*(\d+)px/.exec(CODE_CSS);
    ok(match, 'code.css must still define --code-launch-sidebar-w');
    eq(
        Number(match![1]),
        LAUNCH_SIDEBAR_W,
        `code.css --code-launch-sidebar-w must equal LAUNCH_SIDEBAR_W (${LAUNCH_SIDEBAR_W}px) — ` +
            'the drag geometry subtracts this to turn a pointer x into a chat width.',
    );
}

// ── 2b. 🔴 The squares grid must be able to shrink TO the terminal floor ───
// Lowering the section floor to 320px put the default (squares) card grid in a
// 296px content box (320 − 2×12px padding) while its track still demanded a
// flat 320px. `.launch-grid--squares` has overflow-x: hidden, so that 24px was
// CLIPPED off the card, not scrollable — measured in a browser against the real
// stylesheet before the fix. `min(320px, 100%)` lets the track shrink to the
// container. Identical at 344px and above, so it only affects the narrow end.
{
    const panelCss = readFileSync(join(HERE, 'LaunchPanel.css'), 'utf8');
    const rule = /\.launch-grid--squares\s*\{[^}]*\}/.exec(panelCss);
    ok(rule, '.launch-grid--squares rule must still exist in LaunchPanel.css');
    const tracks = /grid-template-columns:\s*([^;]+);/.exec(rule![0]);
    ok(tracks, '.launch-grid--squares must still set grid-template-columns');
    ok(
        /minmax\(\s*min\(/.test(tracks![1]),
        'The squares grid\'s track minimum must be wrapped in min(…, 100%) so it can shrink to ' +
            `the ${LAUNCH_MIN_TERM_W}px terminal floor. Got "${tracks![1].trim()}". A bare ` +
            'minmax(<px>, 1fr) overflows the 12px-padded content box at the floor, and ' +
            'overflow-x: hidden CLIPS the card instead of scrolling it.',
    );
    // The declared minimum must not exceed the floor's content box, or the clip
    // comes back even with min() (min() only helps once it is the smaller term).
    const px = /min\(\s*(\d+)px/.exec(tracks![1]);
    ok(px, 'expected a px minimum inside min() for the squares track');
    ok(
        Number(px![1]) >= LAUNCH_MIN_TERM_W,
        `squares track min (${px![1]}px) should be at least the terminal floor ` +
            `(${LAUNCH_MIN_TERM_W}px) — a smaller value would needlessly shrink cards at ` +
            'normal widths, where there is room for the full card.',
    );
}

// ── 3. The max is window-derived, and beats the old flat 680 cap ───────────
// 🔴 This is the regression the change exists to prevent: a 1512px laptop.
{
    const shell = 1512;
    const max = launchMaxChatW(shell, true);
    eq(max, 1512 - 300 - 320, 'max chat = shell − sidebar − terminal floor');
    ok(
        max > 680,
        `on a ${shell}px window the chat must be draggable past the old 680px cap — got ${max}px. ` +
            'A flat cap here is exactly the bug being fixed.',
    );
    eq(
        launchTermWidth(max, shell, true),
        LAUNCH_MIN_TERM_W,
        'dragging to the max leaves the terminal section exactly at its floor',
    );
}

// Wider display → proportionally more room, still window-derived.
{
    const max = launchMaxChatW(2560, true);
    eq(max, 2560 - 300 - 320, 'a 2560px display gives the chat correspondingly more room');
    ok(max > launchMaxChatW(1512, true), 'a wider window must allow a wider chat');
}

// Collapsing the sidebar hands its 300px to the chat's ceiling.
eq(
    launchMaxChatW(1512, false) - launchMaxChatW(1512, true),
    LAUNCH_SIDEBAR_W,
    'hiding the in-screen sidebar frees exactly its width for the chat',
);

// ── 4. The terminal floor is never breached at any legal chat width ────────
// The whole point of the clamp: no reachable width starves the terminals.
for (const shell of [1180, 1440, 1512, 1920, 2560, 3440]) {
    for (const sidebarVisible of [true, false]) {
        for (const attempt of [0, 100, 320, 680, 1200, 5000, 99999]) {
            const chat = clampLaunchChatW(attempt, shell, sidebarVisible);
            ok(
                chat >= LAUNCH_MIN_CHAT_W,
                `chat width ${chat} fell below the ${LAUNCH_MIN_CHAT_W}px floor ` +
                    `(shell ${shell}, attempt ${attempt})`,
            );
            ok(
                launchTermWidth(attempt, shell, sidebarVisible) >= LAUNCH_MIN_TERM_W,
                `terminal section fell below its ${LAUNCH_MIN_TERM_W}px floor ` +
                    `(shell ${shell}, sidebar ${sidebarVisible}, attempt ${attempt})`,
            );
        }
    }
}

// ── 5. Narrow-window degradation stays well defined ───────────────────────
// When the shell cannot hold min-chat + min-term, the chat keeps its minimum
// (and the grid scrolls). The clamp must not invert into a max below the min.
{
    const shell = 500; // narrower than 320 + 320 even with no sidebar
    eq(launchMaxChatW(shell, false), LAUNCH_MIN_CHAT_W, 'max floors at the min, never below it');
    eq(clampLaunchChatW(9999, shell, false), LAUNCH_MIN_CHAT_W, 'clamp yields the min, not a negative');
    eq(clampLaunchChatW(0, shell, false), LAUNCH_MIN_CHAT_W, 'clamp yields the min from below too');
}

// ── 6. Housekeeping: the default is legal, and values are integers ────────
ok(
    LAUNCH_DEFAULT_CHAT_W >= LAUNCH_MIN_CHAT_W,
    'the default chat width must itself be a legal width',
);
eq(
    clampLaunchChatW(LAUNCH_DEFAULT_CHAT_W, 1512, true),
    LAUNCH_DEFAULT_CHAT_W,
    'the default survives the clamp untouched on a normal window',
);
eq(clampLaunchChatW(380.6, 1512, true), 381, 'fractional pointer positions round to whole pixels');
ok(
    Number.isInteger(clampLaunchChatW(500.5, 1512, true)),
    'a CSS pixel value must be an integer — subpixel column widths blur terminal glyphs',
);

// 🔴 The Launch layout is CODE's: it must never apply while Create or Remix is
// the fronted tab. `engine` in CodeSection is the Code engine, whose active chat
// can be in Launch mode while another tab shows — which once put Remix's panel
// inside Launch's grid (and the terminals panel in Remix's drawer).
{
    const section = readFileSync(join(HERE, 'CodeSection.tsx'), 'utf8');
    const decl = section.split('\n').find((line) => line.includes('const launchMode ='));
    ok(Boolean(decl), 'CodeSection declares launchMode');
    ok(Boolean(decl?.includes('!effectiveCreateMode')), 'the Launch layout is off on the Create tab');
    ok(Boolean(decl?.includes('!effectiveRemixMode')), 'the Launch layout is off on the Remix tab');
}

console.log(`launchLayout: ${n} assertions passed.`);
