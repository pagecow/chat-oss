// Run: npx tsx src/code/rightSideContainers.test.ts
//
// 🔴 THE DEFECT THIS GUARDS (reported 2026-12-11, shipped as v1.34.1).
//
// The "Background work" card lives in the shell's top-right corner and caps itself
// to the window: `.bgtasks-bar` gets an inline `max-height: calc(100% - top - 14px)`,
// the card clips, and `.bgtasks-list` is the scroll box. That cap was in place — but
// the ROWS were flex items of a column flex container with the default
// `flex-shrink: 1`, and `.bgtasks-row` also sets `overflow: hidden` (which makes a
// flex item's automatic minimum size resolve to 0). So once the container hit its
// cap the browser COMPRESSED the rows instead of overflowing the list: with 40
// finished tasks every row measured 11px instead of its natural 27px,
// `scrollHeight` equalled `clientHeight` (no scrollbar was possible), and the
// label/status of each row was clipped by the row's own `overflow: hidden`.
//
// Measured against the shipped CSS in Chromium (playwright, 700px shell, 40 rows):
//   before → rows 11px each, list client 601 / scroll 601, scrollable=false
//   after  → rows 27px each, list client 601 / scroll 1230, scrollable=true
// (`flex: 0 0 auto` on the rows is the whole fix.)
//
// Invariants pinned here — the "right-side containers cap themselves and scroll
// internally, and never shrink their contents to fit" rule:
//   1. A scroll box in a right-corner stack owns `overflow-y: auto` + `min-height: 0`
//      + a flexible height, so it is the thing that scrolls.
//   2. Every row class rendered inside one of those scroll boxes is
//      `flex-shrink: 0` / `flex: 0 0 auto`, so it keeps its natural height.
//   3. The card above the scroll box clips (`overflow: hidden` + `min-height: 0`)
//      so the stack can never bleed past its own cap.
//   4. The bar itself is a bounded flex column, and its cap is applied inline by the
//      component (it depends on the measured corner-stack `top`).

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import postcss from 'postcss';

const ROOT = process.cwd();

let passed = 0;
const check = (name: string, fn: () => void) => {
    fn();
    passed += 1;
    console.log(`  ✓ ${name}`);
};

interface Sheet {
    readonly name: string;
    readonly parsed: postcss.Root;
}

function load(relPath: string): Sheet {
    const full = join(ROOT, relPath);
    const css = readFileSync(full, 'utf8');
    let parsed: postcss.Root;
    try {
        parsed = postcss.parse(css, { from: full });
    } catch (error) {
        assert.fail(`${relPath} does not parse: ${(error as Error).message}`);
    }
    return { name: relPath, parsed };
}

const normalize = (selector: string) => selector.replace(/\s+/g, ' ').trim();

/** Every parsed rule whose selector list matches `selector` exactly, in file order. */
function rulesFor(sheet: Sheet, selector: string): postcss.Rule[] {
    const target = normalize(selector);
    const hits: postcss.Rule[] = [];
    sheet.parsed.walkRules((candidate) => {
        if (normalize(candidate.selector) === target) hits.push(candidate);
    });
    assert.ok(hits.length > 0, `no parsed rule for \`${selector}\` in ${sheet.name}`);
    return hits;
}

/**
 * The winning value of `prop` for `selector`. A selector can be declared more than
 * once (the @supports fallback blocks re-declare `.bgtasks-card`), so this returns
 * the LAST declaration — the one the cascade would use — instead of only looking at
 * the last matching rule.
 */
function decl(sheet: Sheet, selector: string, prop: string): string | undefined {
    let value: string | undefined;
    for (const candidate of rulesFor(sheet, selector)) {
        for (const node of candidate.nodes ?? []) {
            if (node.type === 'decl' && node.prop === prop) value = node.value.trim();
        }
    }
    return value;
}

/** Every declared value of `prop` for `selector` (base rule + media variants). */
function declValues(sheet: Sheet, selector: string, prop: string): string[] {
    const values: string[] = [];
    for (const candidate of rulesFor(sheet, selector)) {
        for (const node of candidate.nodes ?? []) {
            if (node.type === 'decl' && node.prop === prop) values.push(node.value.trim());
        }
    }
    return values;
}

function mustDecl(sheet: Sheet, selector: string, prop: string): string {
    const value = decl(sheet, selector, prop);
    assert.ok(value, `\`${selector}\` has no \`${prop}\` in ${sheet.name}`);
    return value!;
}

/**
 * The flex shorthand's shrink factor (`flex: <grow> <shrink> <basis>`). Returns
 * undefined when the rule sets no flex at all — the browser default is then
 * `flex-shrink: 1`, i.e. the row CAN be squashed, which is the bug.
 */
function flexShrinkOf(sheet: Sheet, selector: string): string | undefined {
    const shorthand = decl(sheet, selector, 'flex');
    if (shorthand !== undefined) {
        const parts = shorthand.split(/\s+/);
        // `flex: <number>` is grow only; `flex: auto`/`none`/`initial` are keywords.
        if (parts.length === 1) {
            const single = parts[0];
            if (single === 'none') return '0';
            if (/^\d+(\.\d+)?$/.test(single)) return '1';
            return '1'; // auto / initial
        }
        return parts[1];
    }
    return decl(sheet, selector, 'flex-shrink');
}

const bg = load('src/code/BackgroundTasksBar.css');
const orch = load('src/code/OrchestratorBar.css');

console.log('rightSideContainers');

// ── The fix itself ──────────────────────────────────────────────────────────
check('.bgtasks-row never shrinks (flex: 0 0 auto — the actual defect)', () => {
    const shrink = flexShrinkOf(bg, '.bgtasks-row');
    assert.equal(
        shrink,
        '0',
        '`.bgtasks-row` must not shrink. It is a flex item of the scrolling column ' +
            '`.bgtasks-list`, and it also sets `overflow: hidden` — which makes its automatic ' +
            'minimum size resolve to 0 — so with the default `flex-shrink: 1` every row gets ' +
            'compressed to a sliver once the card hits its max-height, `scrollHeight` equals ' +
            '`clientHeight`, no scrollbar can appear, and each row is clipped. Measured: 40 ' +
            'rows at 11px instead of 27px.',
    );
});

check('.bgtasks-list is the scroll box (overflow-y auto + min-height 0 + flexible)', () => {
    assert.equal(mustDecl(bg, '.bgtasks-list', 'overflow-y'), 'auto');
    assert.equal(mustDecl(bg, '.bgtasks-list', 'min-height'), '0');
    assert.match(mustDecl(bg, '.bgtasks-list', 'flex'), /^1 1 auto$/);
    assert.equal(mustDecl(bg, '.bgtasks-list', 'overscroll-behavior'), 'contain');
});

check('.bgtasks-card clips its scroll box instead of bleeding past the cap', () => {
    assert.equal(mustDecl(bg, '.bgtasks-card', 'overflow'), 'hidden');
    assert.equal(mustDecl(bg, '.bgtasks-card', 'min-height'), '0');
    assert.equal(mustDecl(bg, '.bgtasks-card', 'display'), 'flex');
    assert.equal(mustDecl(bg, '.bgtasks-card', 'flex-direction'), 'column');
});

check('.bgtasks-bar is a bounded flex column (never a content-sized block)', () => {
    assert.equal(mustDecl(bg, '.bgtasks-bar', 'display'), 'flex');
    assert.equal(mustDecl(bg, '.bgtasks-bar', 'flex-direction'), 'column');
    assert.equal(mustDecl(bg, '.bgtasks-bar', 'min-height'), '0');
});

check('the bar cap is applied inline, from the measured corner-stack top', () => {
    const component = readFileSync(join(ROOT, 'src/code/BackgroundTasksBar.tsx'), 'utf8');
    assert.match(
        component,
        /maxHeight:\s*`calc\(100% - \$\{top\}px - 14px\)`/,
        '`.bgtasks-bar` must keep its inline `maxHeight: calc(100% - ${top}px - 14px)`: the cap ' +
            'is what turns "many background tasks" into a scroll box, and it depends on the ' +
            'measured corner-stack `top` that CodeSection passes in.',
    );
});

// ── The same invariant in the sibling right-corner stack ────────────────────
check('.orch-subs is the sub-agent scroll box', () => {
    assert.equal(mustDecl(orch, '.orch-subs', 'overflow-y'), 'auto');
    assert.equal(mustDecl(orch, '.orch-subs', 'min-height'), '0');
});

check('.orch-sub-wrap does not shrink its row (or keeps its content-based floor)', () => {
    const shrink = flexShrinkOf(orch, '.orch-sub-wrap');
    // The row may simply declare no flex (its automatic minimum size is content
    // based because nothing here clips it — measured: 58px rows, list scrollable),
    // but if a flex shorthand IS added it must not introduce shrinking.
    assert.ok(
        shrink === undefined || shrink === '0',
        '`.orch-sub-wrap` must not shrink: it is a row of the scrolling `.orch-subs` column. ' +
            `Found \`flex-shrink: ${shrink}\`.`,
    );
    // And it must never gain the clipping that made the background rows collapsible.
    assert.notEqual(
        decl(orch, '.orch-sub-wrap', 'overflow'),
        'hidden',
        '`.orch-sub-wrap` must not clip: `overflow: hidden` on a flex item drops its automatic ' +
            'minimum size to 0, which is exactly how `.bgtasks-row` became squishable.',
    );
});

check('.orch-card clips its scroll boxes instead of bleeding past the cap', () => {
    assert.equal(mustDecl(orch, '.orchestrator-bar > .orch-card', 'overflow'), 'hidden');
    assert.equal(mustDecl(orch, '.orchestrator-bar > .orch-card', 'min-height'), '0');
    const caps = declValues(orch, '.orchestrator-bar', 'max-height');
    assert.ok(
        caps.includes('calc(100% - 44px - 14px)'),
        `\`.orchestrator-bar\` must keep its shell-relative cap \`calc(100% - 44px - 14px)\` ` +
            `(phone variants may tighten it). Found: ${caps.join(' | ') || 'none'}`,
    );
    // The old `46vh` transcript cap is exactly what bled past the window; every cap
    // must stay relative to the shell (100%), never to the viewport.
    for (const cap of caps) {
        assert.ok(!/\d(vh|vw)\b/.test(cap), `\`.orchestrator-bar\` max-height uses a vh/vw cap: ${cap}`);
    }
});

console.log(`\n${passed} checks passed`);
