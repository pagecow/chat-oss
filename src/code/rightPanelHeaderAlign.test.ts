// Run: npx tsx src/code/rightPanelHeaderAlign.test.ts
//
// 🔴 THIS TEST LOADS THE REAL src/code/code.css, src/code/WorkArea.tsx AND
// src/code/CodeSection.tsx. It must never re-implement what it checks.
//
// Reported bug (owner, 2026-09-16): "the full screen editor button in the top
// right corner needs to be moved down to be level with the close button that is
// to the right of that in the right sidebar in the Code app".
//
// The two controls are neighbours in the panel's top-right corner:
//   • .code-fullscreen-toggle — the "Full screen editor" toggle, the LAST child
//     of the work-area tabstrip (WorkArea.tsx) and so the topmost-right control
//     INSIDE the drawer;
//   • the shell's floating .code-window-controls-right cluster
//     (CodeSection.tsx) immediately to its right. That control used to be a
//     single "Hide editor panel" button; since the Claude-desktop toolbar
//     redesign it is the row of view icons (.code-tool-btn), which occupies the
//     SAME box (28×26, top: 5px) — so the alignment this file guards is
//     unchanged, only the control on the right got re-identified.
//
// WHY they were not level: .code-tabstrip is `align-items: stretch`, and
// `stretch` does NOT apply to an item with a definite height — flexbox falls
// back to flex-start for it. So `.code-fullscreen-toggle { height: 28px }` was
// pinned to the STRIP's top edge (y 0-28, centre y 14) while the corner button's
// 26px box sat at y 5-31 (the cluster is `top: 5px`, centre y 18): the toggle
// rendered ~4px too high.
//
// THE FIX mirrors the cluster's geometry instead of the strip's — both controls
// must stay in the SAME vertical band. Both the CSS band and the JSX anchors are
// pinned here so neither half can drift.
//
// (The sibling guard for the same corner is src/code/fullscreenEscape.test.ts,
// which covers escapability + the horizontal gutter between these two
// controls. This file owns the vertical band only — don't duplicate it there.)

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const ROOT = process.cwd();
// Comments are stripped before parsing: the rules under test carry long
// explanatory comments INSIDE the declaration block, and a `:` or `;` in prose
// would otherwise read as a declaration boundary.
const css = readFileSync(join(ROOT, 'src/code/code.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
const section = readFileSync(join(ROOT, 'src/code/CodeSection.tsx'), 'utf8');
const workArea = readFileSync(join(ROOT, 'src/code/WorkArea.tsx'), 'utf8');
const toolbar = readFileSync(join(ROOT, 'src/code/CodeToolbar.tsx'), 'utf8');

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

/** Vertical band (in shell px) covered by a control: top edge → bottom edge. */
const band = (top: number, height: number) => ({ top, bottom: top + height, centre: top + height / 2 });

// The reference control: a view icon in the shell's floating top-right cluster —
// 26px tall at the cluster's own `top: 5px`. `.code-tool-btn` shares its box with
// `.code-rightpanel-toggle` (Create mode's preview buttons) via one CSS rule.
const iconBand = () =>
    band(px(declaration('.code-window-controls-right', 'top')), px(declaration('.code-tool-btn', 'height')));

// The toggle under test: its own `margin-top` inside the tabstrip, whose content
// box starts at the panel's top edge (checked below), so both tops share one origin.
const toggleBand = () =>
    band(px(declaration('.code-fullscreen-toggle', 'margin-top')), px(declaration('.code-fullscreen-toggle', 'height')));

console.log('rightPanelHeaderAlign');

// ── 1. The two controls the report is about are the rendered ones ─────────────
check("the toggle is the work-area tabstrip's control, the icons its neighbours", () => {
    const stripAt = workArea.indexOf('code-tabstrip');
    const toggleAt = workArea.indexOf('code-fullscreen-toggle');
    assert.ok(
        stripAt > 0 && toggleAt > stripAt,
        'the full-screen toggle must render inside the work-area tabstrip (WorkArea.tsx)',
    );

    const clusterAt = section.indexOf('code-window-controls-right');
    assert.ok(clusterAt > 0, 'the shell must still render .code-window-controls-right');
    const toolbarAt = section.indexOf('<CodeToolbar');
    assert.ok(
        toolbarAt > clusterAt,
        'the control to the toggle\'s right must still live inside the shell\'s top-right cluster — the ' +
            'toolbar whose geometry the full-screen toggle mirrors',
    );
    assert.match(
        toolbar,
        /className=\{`code-tool-btn/,
        'the toolbar buttons must carry .code-tool-btn — the class whose geometry the full-screen toggle mirrors',
    );
    assert.match(toolbar, /aria-pressed=\{active\}/, 'the icons must stay real toggle buttons');
});

// ── 2. The toggle must not hug the strip's top (the reported misalignment) ────
check('the strip stretches, so the toggle needs an explicit alignment', () => {
    assert.equal(
        declaration('.code-tabstrip', 'align-items'),
        'stretch',
        '.code-tabstrip stopped stretching — re-derive how its children are positioned before relaxing this',
    );
    assert.equal(
        declaration('.code-fullscreen-toggle', 'align-self'),
        'flex-start',
        'a definite height makes `stretch` fall back to flex-start, so the toggle must SAY flex-start: ' +
            'without it the offset above is implicit and the button silently snaps back to the strip\'s top',
    );
});

check('the toggle is moved DOWN off the strip\'s top edge, not flush with it', () => {
    const toggle = toggleBand();
    assert.ok(
        toggle.top > 0,
        `the full-screen toggle is still flush with the tabstrip's top (top: ${toggle.top}px) — ` +
            'that is the exact "button sits too high" regression this test exists for',
    );
});

// ── 3. The fix: identical vertical band as the corner icons ──────────────────
check('the toggle and the corner icons occupy the SAME vertical band', () => {
    const toggle = toggleBand();
    const icon = iconBand();
    assert.deepEqual(
        toggle,
        icon,
        `the full-screen toggle spans y ${toggle.top}-${toggle.bottom} but the top-right icons span ` +
            `y ${icon.top}-${icon.bottom} — the toggle is ${Math.abs(toggle.centre - icon.centre)}px off ` +
            'its neighbour\'s vertical centre, which is the reported bug',
    );
});

check('the band matches the reference button, not the strip track', () => {
    const toggle = toggleBand();
    const stripTrack = px(declaration('.code-workarea', 'grid-template-rows').split(/\s+/)[0]);
    // Mirrored geometry: same top as the cluster, same height as the icon button.
    assert.equal(px(declaration('.code-fullscreen-toggle', 'margin-top')), px(declaration('.code-window-controls-right', 'top')));
    assert.equal(px(declaration('.code-fullscreen-toggle', 'height')), px(declaration('.code-tool-btn', 'height')));
    assert.ok(
        toggle.bottom <= stripTrack,
        `the toggle ends at y ${toggle.bottom} but the tabstrip's track is only ${stripTrack}px tall — ` +
            'the button would overflow the strip it is clipped by',
    );
});

// ── 4. The shared origin the band maths depends on ───────────────────────────
check('nothing above the strip offsets it, so both tops measure from the shell\'s top', () => {
    const shell = ruleBody('.code-shell');
    assert.match(shell, /position:\s*relative/, '.code-shell is the absolute cluster\'s containing block');
    assert.equal(
        /\s*grid-template-rows\s*:\s*([^;]+)/.exec(shell)?.[1].trim(),
        'minmax(0, 1fr)',
        'the shell must keep its single bounded row: a titlebar row above the drawer would move the strip down ' +
            'while the floating cluster stayed at top:5px, re-breaking the alignment',
    );
    const tabstripPad = declaration('.code-tabstrip', 'padding').split(/\s+/);
    assert.ok(
        tabstripPad[0] === '0' || tabstripPad[0] === '0px',
        `the tabstrip must keep zero top padding (got \`${tabstripPad[0]}\`), or its children shift down`,
    );
});

// ── 5. Level vertically — but still a whole gutter apart horizontally ─────────
check('the level pair is still horizontally separated (no shared pixels)', () => {
    // Now that both bands coincide, the reserved right gutter is the ONLY thing
    // between "enter full screen" and a click aimed at the view icons.
    const inset = px(declaration('.code-window-controls-right', 'right'));
    const iconsWidth = px(declaration('.code-shell', '--code-toolbar-icons-w'));
    const toggleWidth = px(declaration('.code-fullscreen-toggle', 'width'));
    const marginLeft = px(declaration('.code-fullscreen-toggle', 'margin-left'));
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
        `the tabstrip reserves ${gutter}px on the right but the view icons reach ${inset + iconsWidth}px ` +
            'in from the edge — the full-screen toggle would sit under a click aimed at them',
    );
    assert.ok(
        toggleWidth + marginLeft <= gutter,
        `the ${toggleWidth}px toggle (+${marginLeft}px margin) overflows the ${gutter}px gutter it must stay inside`,
    );
    // And the icon width must actually be the four 28px buttons + their 4px gaps.
    const btn = px(declaration('.code-tool-btn', 'width'));
    const iconGap = px(declaration('.code-toolbar', 'gap'));
    assert.equal(
        iconsWidth,
        4 * btn + 3 * iconGap,
        `--code-toolbar-icons-w (${iconsWidth}px) no longer matches four ${btn}px icons with ${iconGap}px gaps — ` +
            'the drawer gutter would let the last icon overlap the tab strip',
    );
});

console.log(`\n${passed} checks passed`);
