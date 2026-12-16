// Run: npx tsx src/code/fullscreenEscape.test.ts
//
// 🔴 THIS TEST LOADS THE REAL src/code/code.css, src/code/CodeSection.tsx AND
// src/code/useCodeSession.ts. It must never re-implement what it checks.
//
// It guards the two defects that shipped together and trapped users in the Code
// section's full-screen work area with no way out:
//
//   1. ESCAPABILITY. .code-fullscreen-exit-corner is the ONLY control offered in
//      full screen (the in-tabstrip .code-fullscreen-toggle is display:none
//      there). Both it and .code-rightpanel--fullscreen are position:fixed
//      children of the same stacking context, and the panel is rendered AFTER
//      the button in CodeSection's JSX — so at an equal z-index the panel wins
//      on DOM order and covers the button. Shipped with both at 26:
//      elementFromPoint on the button's own centre returned .code-tabstrip.
//      Because isFullScreen persists, every later visit to Code reopened the
//      trap. The exit control's z-index must therefore be STRICTLY greater.
//
//   2. ACCIDENTAL ENTRY. With the drawer merely open, the tabstrip's right edge
//      is the window's right edge, so .code-fullscreen-toggle sat underneath the
//      shell's own .code-window-controls-right cluster ("Hide editor panel").
//      A click aimed at "close the panel" hit "enter full screen" instead. The
//      non-full-screen tabstrip must reserve a right gutter wide enough that
//      the two controls cannot share pixels.
//
//   3. ONE PERSISTED KEY. CodeSection and useCodeSession both write the
//      full-screen flag; two literals that drift apart would split the state.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const ROOT = process.cwd();
// Comments are stripped before parsing: the rules under test carry long
// explanatory comments INSIDE the declaration block, and a `:` or `;` in prose
// would otherwise read as a declaration boundary.
const css = readFileSync(join(ROOT, 'src/code/code.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
const section = readFileSync(join(ROOT, 'src/code/CodeSection.tsx'), 'utf8');
const sessionSrc = readFileSync(join(ROOT, 'src/code/useCodeSession.ts'), 'utf8');
const workArea = readFileSync(join(ROOT, 'src/code/WorkArea.tsx'), 'utf8');
const errorBoundary = readFileSync(join(ROOT, 'src/RootErrorBoundary.tsx'), 'utf8');

let passed = 0;
const check = (name: string, fn: () => void) => {
    fn();
    passed += 1;
    console.log(`  ✓ ${name}`);
};

/** Body of the LAST rule whose selector list matches `selector` exactly. */
function ruleBody(selector: string): string {
    const blocks: string[] = [];
    const re = /([^{}]+)\{([^{}]*)\}/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(css)) !== null) {
        const selectors = m[1].split('\n').pop()!.trim();
        if (selectors === selector) blocks.push(m[2]);
    }
    assert.ok(blocks.length > 0, `no CSS rule found for selector \`${selector}\``);
    return blocks[blocks.length - 1];
}

function declaration(selector: string, prop: string): string {
    const body = ruleBody(selector);
    const m = new RegExp(`(?:^|;)\\s*${prop}\\s*:\\s*([^;]+)`).exec(body);
    assert.ok(m, `\`${selector}\` has no \`${prop}\` declaration`);
    return m![1].trim();
}

const px = (value: string): number => {
    const m = /^(-?[\d.]+)px$/.exec(value);
    assert.ok(m, `expected a px length, got \`${value}\``);
    return Number(m![1]);
};

console.log('fullscreenEscape');

// ── 1. The full-screen exit control must be reachable ────────────────────────
check('the exit-corner button outranks the full-screen panel it sits over', () => {
    const exitZ = Number(declaration('.code-fullscreen-exit-corner', 'z-index'));
    const panelZ = Number(declaration('.code-rightpanel--fullscreen', 'z-index'));
    assert.ok(Number.isFinite(exitZ) && Number.isFinite(panelZ), 'both z-indexes must be numeric');
    assert.ok(
        exitZ > panelZ,
        `.code-fullscreen-exit-corner (z-index ${exitZ}) must be STRICTLY above ` +
            `.code-rightpanel--fullscreen (z-index ${panelZ}); at an equal value the panel ` +
            'wins on DOM order and the only exit from full screen becomes unclickable',
    );
});

check('both are position:fixed, so z-index is what decides the overlap', () => {
    assert.equal(declaration('.code-fullscreen-exit-corner', 'position'), 'fixed');
    assert.equal(declaration('.code-rightpanel--fullscreen', 'position'), 'fixed');
});

check('the panel is still rendered after the exit button (why DOM order loses)', () => {
    const buttonAt = section.indexOf('code-fullscreen-exit-corner');
    const panelAt = section.indexOf('<WorkArea');
    assert.ok(buttonAt > 0 && panelAt > 0, 'both the exit button and <WorkArea> must render in CodeSection');
    assert.ok(
        panelAt > buttonAt,
        'the exit button now renders after <WorkArea>; if that is intentional, DOM order ' +
            'already favours the button — update this test rather than deleting it',
    );
});

check('the shell provides no stacking context of its own to separate the two', () => {
    const body = ruleBody('.code-shell');
    assert.match(body, /position:\s*relative/, '.code-shell must stay position:relative');
    assert.ok(
        !/(?:^|;)\s*z-index\s*:/.test(body),
        '.code-shell gained a z-index — it now forms a stacking context, so re-derive ' +
            'the exit button vs full-screen panel layering before relaxing this test',
    );
});

check('full screen still hides the in-tabstrip toggle (so the corner is the only exit)', () => {
    assert.equal(declaration('.code-shell--fullscreen .code-fullscreen-toggle', 'display'), 'none');
});

check('the exit button is wired to exitFullScreen, not to a toggle', () => {
    const at = section.indexOf('code-fullscreen-exit-corner');
    assert.match(section.slice(at, at + 400), /onClick=\{code\.exitFullScreen\}/);
});

// ── 2. Entering full screen must not be a mis-aimed click on the view icons ──
check('the open (non-full-screen) tabstrip clears the shell top-right cluster', () => {
    // .code-window-controls-right is `right: <inset>` and, while the drawer is
    // open, holds only the four 28px view icons (the "+ New task" trigger hides
    // then) — so it occupies up to (inset + --code-toolbar-icons-w).
    const inset = px(declaration('.code-window-controls-right', 'right'));
    const iconsWidth = px(declaration('.code-shell', '--code-toolbar-icons-w'));
    const gutterRule = declaration('.code-rightpanel:not(.code-rightpanel--fullscreen) .code-tabstrip', 'padding-right');
    const parsed = /^calc\(var\(--code-toolbar-icons-w\) \+ (\d+)px\)$/.exec(gutterRule);
    assert.ok(
        parsed,
        `the open tabstrip's right padding must stay expressed as calc(var(--code-toolbar-icons-w) + Npx) — ` +
            `got \`${gutterRule}\`, which this test cannot relate to the icons' width`,
    );
    const gutter = iconsWidth + Number(parsed![1]);
    assert.ok(
        gutter >= inset + iconsWidth,
        `the open tabstrip reserves ${gutter}px on the right but the shell's view icons reach ` +
            `${inset + iconsWidth}px in from the edge — the full-screen toggle would sit under a click ` +
            'aimed at them',
    );
});

check('the full-screen toggle is still the last item in the tabstrip', () => {
    const dragAt = workArea.indexOf('code-tabstrip-drag');
    const toggleAt = workArea.indexOf('code-fullscreen-toggle');
    assert.ok(dragAt > 0 && toggleAt > dragAt, 'the toggle must follow the drag filler at the strip end');
});

// ── 3. One persisted key, written from one literal ───────────────────────────
check('the persisted full-screen key lives in exactly one place', () => {
    assert.match(sessionSrc, /export const CODE_FULLSCREEN_KEY = '([^']+)'/);
    assert.ok(
        !/const\s+FULLSCREEN_KEY\s*=\s*'chatoss\.code\.isFullScreen/.test(section),
        'CodeSection re-declares the Code full-screen key; import CODE_FULLSCREEN_KEY instead ' +
            'so the two writers cannot drift apart',
    );
    assert.match(section, /import \{ CODE_FULLSCREEN_KEY \} from '\.\/useCodeSession'/);
    assert.match(section, /localStorage\.setItem\(CODE_FULLSCREEN_KEY,/);
});

check('the key is past v1 — v1 can hold an inescapable full screen', () => {
    const key = /export const CODE_FULLSCREEN_KEY = '([^']+)'/.exec(sessionSrc)![1];
    const version = Number(/\.v(\d+)$/.exec(key)?.[1] ?? 0);
    assert.ok(
        version >= 2,
        `CODE_FULLSCREEN_KEY is \`${key}\`; v1 installs may have persisted the trapped ` +
            'full-screen state, so the key must stay bumped past it',
    );
});

check("the crash-recovery reset clears the CURRENT key, not a dead one", () => {
    // RootErrorBoundary's "Reset view & reload" is the recovery for state that
    // bricks the app on every launch — a persisted fullscreen flag is exactly
    // that. It holds the key as a LITERAL by design (importing useCodeSession
    // would drag Tauri/PTY imports into a render path that must survive when
    // everything else is broken), so nothing but this test stops the two from
    // drifting. v1.18.3 bumped the key and left the boundary on v1.
    const key = /export const CODE_FULLSCREEN_KEY = '([^']+)'/.exec(sessionSrc)![1];
    const list = /const VIEW_STATE_KEYS = \[([\s\S]*?)\];/.exec(errorBoundary);
    assert.ok(list, 'RootErrorBoundary must still declare VIEW_STATE_KEYS');
    assert.ok(
        list![1].includes(`'${key}'`),
        `RootErrorBoundary's VIEW_STATE_KEYS does not list \`${key}\` — "Reset view & reload" ` +
            'would clear a stale key and leave the live full-screen flag set, so a ' +
            'fullscreen-driven crash loop could not be recovered from',
    );
    assert.ok(
        !/isFullScreen\.v(?!2\b)\d/.test(list![1]),
        "RootErrorBoundary still lists a superseded isFullScreen key; drop it so the list " +
            'names exactly the live key',
    );
});

console.log(`\n${passed} checks passed`);
