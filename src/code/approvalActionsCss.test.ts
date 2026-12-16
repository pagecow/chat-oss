// Run: npx tsx src/code/approvalActionsCss.test.ts
//
// 🔴 THIS TEST LOADS THE REAL src/code/code.css and PARSES IT with the real
// postcss parser (already a dependency). It must never re-implement what it
// checks.
//
// It guards the defect behind v1.20.1: the "Run command" approval card's
// action row (`.code-approval-actions`) vanished from every Code chat —
// Run/Decline/always-allow buttons rendered as plain inline buttons flush
// against the card's bottom-left edge (no flex, no 10px 12px padding, no gap,
// Decline not pushed right), because commit d7f9243 (direct CLI launches)
// inserted the new `.terminal-spawn-direct-note` rule MID-BLOCK inside
// `.terminal-spawn-prompt`. That left an orphaned declaration block
// (`color: …; line-height: …; }` with NO selector) in the stylesheet, and per
// CSS Syntax a stray `}` + bare declarations at stylesheet level become part
// of the PRELUDE of the next qualified rule — the parser then swallows
// `.code-approval-actions` into that garbage prelude and DROPS the whole rule.
// One misplaced brace silently unstyled a shipped component, and nothing
// failed: `tsc` doesn't read CSS, `vite build` minifies it, and the browser
// just renders the unstyled row.
//
// Invariants:
//   1. code.css must parse cleanly (no syntax error, no orphaned block).
//   2. Every class token written in a selector position must survive parsing
//      under a selector that names it (the "swallowed into a garbage prelude"
//      signature).
//   3. The shipped approval-card rules keep their layout-critical
//      declarations (the user-visible symptom of the drop).

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import postcss from 'postcss';

const ROOT = process.cwd();
const cssPath = join(ROOT, 'src/code/code.css');
const css = readFileSync(cssPath, 'utf8');

let passed = 0;
const check = (name: string, fn: () => void) => {
    fn();
    passed += 1;
    console.log(`  ✓ ${name}`);
};

const parse = (): postcss.Root => {
    try {
        return postcss.parse(css, { from: cssPath });
    } catch (err) {
        assert.fail(
            `code.css does not parse: ${(err as Error).message}. A stray brace or an ` +
                'orphaned declaration block silently unstyles the rules after it (see the ' +
                'header comment: one misplaced } dropped .code-approval-actions entirely).',
        );
    }
};

const parsed = parse();

const selText = (rule: postcss.Rule) => rule.selector.replace(/\s+/g, ' ').trim();

/** The LAST rule in the file whose selector list matches `selector` exactly. */
function findRule(selector: string): postcss.Rule {
    const target = selector.replace(/\s+/g, ' ').trim();
    let hit: postcss.Rule | undefined;
    parsed.walkRules((rule) => {
        if (selText(rule) === target) hit = rule;
    });
    assert.ok(hit, `no parsed rule for selector \`${selector}\``);
    return hit!;
}

function declaration(selector: string, prop: string): string {
    const rule = findRule(selector);
    const decl = rule.nodes
        ?.filter((n): n is postcss.Declaration => n.type === 'decl')
        .find((d) => d.prop === prop);
    assert.ok(decl, `\`${selector}\` has no \`${prop}\` declaration after parsing`);
    return decl.value.trim();
}

console.log('approvalActionsCss');

// ── 1. The file parses and no rule was swallowed ─────────────────────────────
check('code.css parses cleanly (no orphaned declaration blocks / stray braces)', () => {
    parse();
});

check('no parsed selector is a garbage prelude (a real selector never contains `;`)', () => {
    // The browser's lenient parser swallows a stray `}` + bare declarations
    // into the PRELUDE of the next rule (dropping it); postcss throws on
    // that shape, but this invariant also catches it under any lenient
    // parser: a selector containing `;` is a swallowed declaration block.
    parsed.walkRules((rule) => {
        assert.ok(
            !rule.selector.includes(';'),
            `parsed selector \`${selText(rule)}\` contains \`;\` — a stray brace above it ` +
                'swallowed declaration text into its prelude and the rule was dropped',
        );
    });
});

check('every class written in a selector position survives parsing', () => {
    const parsedSelectorText = Array.from(parsed.nodes ?? [], (n) =>
        n.type === 'rule' ? ` ${selText(n)} ` : '',
    ).join('\n');

    // Walk the SOURCE for class tokens in selector position and demand each
    // one survives into a parsed selector. Selector-vs-prose disambiguation
    // (comments legitimately mention `.plan-spinner`, `WorktreesPage.css`,
    // `.setup-*`) uses the tokens around the dot:
    //   • the char before (comment-stripped) must not be a word char (never
    //     `file.css`; a selector's `.` never follows an identifier) and must
    //     not end a block/declaration or open a string/function arg — a `,`
    //     is allowed (comma-separated selector lists are everywhere);
    //   • the char after must not start prose: no bare word (`file css`), no
    //     tight `+`/`-`/`=` with no following space. A real selector
    //     continues with whitespace, another selector char, or a block.
    const isSelectorish = (before: string, after: string): boolean => {
        const last = before.trimEnd().slice(-1);
        if ('{;}*(`"\''.includes(last)) return false; // block/decl boundary or string/arg context
        if (/[\w-]/.test(last)) return false; // `WorktreesPage.css` / `.tsx files` prose
        return !/^(?![\s{])[#\w-]*[\w-]/.test(after) || /^[\s{]/.test(after);
    };

    const re = /\.(-?[A-Za-z_][\w-]*)/g;
    let m: RegExpExecArray | null;
    let seen = 0;
    while ((m = re.exec(css)) !== null) {
        // Skip hits inside comments: only occurrences OUTSIDE comment blocks
        // are code, and only code can be swallowed by the parser.
        const open = css.lastIndexOf('/*', m.index);
        const close = css.lastIndexOf('*/', m.index);
        if (open > close) continue;
        const after = css.slice(m.index + m[0].length);
        const before = css.slice(Math.max(0, m.index - 200), m.index).replace(/\/\*[\s\S]*?\*\//g, '');
        if (!isSelectorish(before, after)) continue;
        seen += 1;
        assert.ok(
            parsedSelectorText.includes(`.${m[1]}`),
            `class \`.${m[1]}\` appears in code.css in selector position, but after parsing no ` +
                'rule names it — a stray brace above it swallowed it into a garbage prelude and ' +
                'the whole rule was dropped (find the orphaned block / misplaced } near it)',
        );
    }
    assert.ok(seen > 100, `expected to sweep a real stylesheet's selectors, saw ${seen}`);
});

// ── 2. The shipped approval-card layout keeps its declarations ───────────────
check('.code-approval-actions keeps flex + padding + gap (the row that vanished)', () => {
    findRule('.code-approval-actions');
    assert.equal(declaration('.code-approval-actions', 'display'), 'flex');
    assert.match(declaration('.code-approval-actions', 'padding'), /^10px 12px$/);
    assert.ok(declaration('.code-approval-actions', 'gap'), 'the row must keep its gap');
});

check('.code-approval-actions is still followed by the shared button rule', () => {
    // The parser swallows FORWARD — a stray block before .code-approval-actions
    // drops it but leaves .code-approval-btn intact. Assert the whole sibling
    // chain parsed, so a regression fails at the right place.
    assert.ok(findRule('.code-approval-btn, .code-plan-btn, .code-modeblock-btn'));
});

check('the decline button still rides the flex margin to the right edge', () => {
    assert.equal(declaration('.code-approval-btn.decline', 'margin-left'), 'auto');
});

check('the terminal-spawn prompt block holds its own text declarations', () => {
    // Where the orphan used to live: these declarations belong INSIDE
    // .terminal-spawn-prompt (they were left dangling outside it by the same
    // bad edit that dropped .code-approval-actions).
    const body = findRule('.terminal-spawn-prompt');
    for (const prop of ['color', 'line-height', 'white-space', 'overflow-wrap']) {
        assert.ok(
            body.nodes?.some((n) => n.type === 'decl' && n.prop === prop),
            `.terminal-spawn-prompt lost its \`${prop}\` declaration — it was likely left as ` +
                'an orphaned block outside the rule again',
        );
    }
    assert.equal(declaration('.terminal-spawn-direct-note', 'margin'), '6px 13px 0');
});

console.log(`\n${passed} checks passed`);