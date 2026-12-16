// Run: npx tsx src/lib/prReviewDiff.test.ts
//
// The anchor math. A review comment lands on (path, line, side); a miscount hangs
// it on code the author never wrote. These tests pin the line numbering against
// hand-computed diffs — including the shapes that break naive parsers: several
// hunks, deleted-only changes, a new file, a patch with `\ No newline` markers,
// CRLF, a deleted line whose text starts with `--`, and a hunk header with an
// omitted count.

import assert from 'node:assert/strict';
import {
    MIN_QUOTE_CHARS,
    annotatePatch,
    commentableLines,
    normalizeQuote,
    parsePatch,
    toRanges,
    verifyAnchor,
} from './prReviewDiff';

let n = 0;
const eq = <T,>(actual: T, expected: T, msg: string): void => {
    assert.deepEqual(actual, expected, msg);
    n += 1;
};
const ok = (cond: unknown, msg: string): void => {
    assert.ok(cond, msg);
    n += 1;
};

// ── A modified file, two hunks ──────────────────────────────────────────────
//  old file:  1 import a      new file:  1 import a
//             2 import b                 2 import b
//             3 const x = 1              3 const x = 2        (changed)
//             4 const y = 2              4 const z = 3        (added)
//             5 export {x}               5 const y = 2
//             …                          6 export {x}
//   second hunk starts at old 40 / new 41
const TWO_HUNKS = [
    '@@ -1,5 +1,6 @@ header one',
    ' import a',
    ' import b',
    '-const x = 1',
    '+const x = 2',
    '+const z = 3',
    ' const y = 2',
    ' export {x}',
    '@@ -40,3 +41,3 @@ function tail() {',
    '   return 1;',
    '-  return old;',
    '+  return next;',
    ' }',
].join('\n');

{
    const p = parsePatch(TWO_HUNKS);
    eq(p.hunks.length, 2, 'two hunks');
    eq(p.lines.length, 11, 'eleven diff lines');
    eq(
        p.lines.map((l) => [l.kind, l.oldLine, l.newLine]),
        [
            ['ctx', 1, 1],
            ['ctx', 2, 2],
            ['del', 3, null],
            ['add', null, 3],
            ['add', null, 4],
            ['ctx', 4, 5],
            ['ctx', 5, 6],
            ['ctx', 40, 41],
            ['del', 41, null],
            ['add', null, 42],
            ['ctx', 42, 43],
        ],
        'every line gets the right OLD and NEW number',
    );
    eq(p.lines[0].hunk, 0, 'first hunk index');
    eq(p.lines[10].hunk, 1, 'second hunk index');
    const c = commentableLines(p);
    eq(c.added, [3, 4, 42], 'added lines are the default anchors');
    eq(c.context, [1, 2, 5, 6, 41, 43], 'context lines are listed separately');
    eq(c.deleted, [3, 41], 'deleted lines anchor by OLD number');
    eq(toRanges(c.added), '3–4, 42', 'ranges for the dossier');
}

// ── A new file (no old side) ────────────────────────────────────────────────
{
    const p = parsePatch('@@ -0,0 +1,3 @@\n+one\n+two\n+three');
    eq(
        p.lines.map((l) => [l.kind, l.oldLine, l.newLine]),
        [['add', null, 1], ['add', null, 2], ['add', null, 3]],
        'a new file numbers from 1',
    );
}

// ── A deletion-only change ──────────────────────────────────────────────────
{
    const p = parsePatch('@@ -10,4 +10,2 @@\n keep\n-gone one\n-gone two\n keep too');
    const c = commentableLines(p);
    eq(c.added, [], 'a pure deletion has no added line');
    eq(c.deleted, [11, 12], 'the deleted lines are LEFT anchors');
    eq(c.context, [10, 11], 'context numbers skip the deletions on the new side');
}

// ── "\ No newline at end of file", CRLF, an omitted hunk count ──────────────
{
    const p = parsePatch('@@ -1 +1 @@\n-old\n\\ No newline at end of file\n+new\n\\ No newline at end of file');
    eq(p.lines.map((l) => [l.kind, l.text]), [['del', 'old'], ['add', 'new']], 'no-newline markers are not lines; an omitted count means 1');
}
{
    const p = parsePatch('@@ -1,2 +1,2 @@\r\n keep\r\n-a\r\n+b\r\n');
    eq(p.lines.map((l) => l.text), ['keep', 'a', 'b'], 'CRLF patches parse and the CR does not leak into the text');
}
{
    // A deleted line whose CONTENT starts with "--" renders as "---…" — it must
    // not be mistaken for a file header.
    const p = parsePatch('@@ -1,2 +1,1 @@\n keep\n--- a/not-a-header');
    eq(p.lines.map((l) => [l.kind, l.text]), [['ctx', 'keep'], ['del', '-- a/not-a-header']], 'a "---" line inside a hunk is a deletion');
}
{
    // A full `git diff` with headers: anything before the first hunk is ignored.
    const p = parsePatch('diff --git a/x b/x\nindex 1..2 100644\n--- a/x\n+++ b/x\n@@ -1 +1 @@\n-a\n+b\n');
    eq(p.lines.length, 2, 'file headers before the first hunk are skipped');
    eq(parsePatch(null).lines.length + parsePatch('').lines.length + parsePatch(undefined).lines.length, 0, 'no patch → nothing');
}
{
    // A trailing blank line after a COMPLETE hunk is not a phantom context line,
    // but an empty row INSIDE a hunk is a context line whose space was trimmed.
    const p = parsePatch('@@ -1,3 +1,3 @@\n a\n\n-b\n+c\n');
    eq(p.lines.map((l) => [l.kind, l.text]), [['ctx', 'a'], ['ctx', ''], ['del', 'b'], ['add', 'c']], 'trimmed blank context line kept');
}

// ── annotatePatch ───────────────────────────────────────────────────────────
{
    const p = parsePatch(TWO_HUNKS);
    const text = annotatePatch(p);
    ok(text.includes('@@ -1,5 +1,6 @@ header one'), 'hunk headers are printed');
    ok(text.includes('+ L3: const x = 2'), 'an added line shows its NEW number');
    ok(text.includes('- O3: const x = 1'), 'a deleted line shows its OLD number');
    ok(text.includes('  L5: const y = 2'), 'a context line shows its NEW number');
    const window = annotatePatch(p, { startLine: 41, endLine: 43 });
    ok(!window.includes('const x = 2') && window.includes('+ L42:   return next;'), 'start_line/end_line windows the output');
    ok(window.includes('- O41:   return old;'), 'a deletion stays with the code it sat next to');
    const capped = annotatePatch(p, { maxLines: 3 });
    ok(/stopped after 3 lines — call again with start_line 3/.test(capped), 'a capped print says where to continue');
}

// ── verifyAnchor: the miscount guard ────────────────────────────────────────
{
    const p = parsePatch(TWO_HUNKS);
    const good = verifyAnchor(p, { side: 'RIGHT', line: 3, quote: 'const x = 2' });
    ok(good.ok && good.kind === 'added', 'an added line with its quote verifies');
    ok(good.ok && good.lineText === 'const x = 2', 'the anchored text is returned for the sheet');

    const spaced = verifyAnchor(p, { side: 'RIGHT', line: 42, quote: '  return   next;' });
    ok(spaced.ok, 'a quote survives whitespace differences');

    // The off-by-one that the quote exists to catch: the model says 4, means 3.
    const off = verifyAnchor(p, { side: 'RIGHT', line: 4, quote: 'const x = 2' });
    ok(!off.ok, 'a miscounted anchor FAILS even though line 4 is a real added line');
    ok(!off.ok && /line 4 reads: "const z = 3"/.test(off.error), 'the error shows what is actually on the line');
    ok(!off.ok && off.suggestions.includes(3) && /appears on line 3/.test(off.error), 'and names the line the quote really sits on');

    const gone = verifyAnchor(p, { side: 'RIGHT', line: 20, quote: 'whatever it said' });
    ok(!gone.ok && /not part of this file's diff/.test(gone.error), 'a line outside every hunk is refused');
    const nowhere = verifyAnchor(p, { side: 'RIGHT', line: 20, quote: 'import a' });
    ok(!nowhere.ok && nowhere.suggestions.join() === '1', 'a line outside the diff still suggests where the quote is');
    ok(!verifyAnchor(p, { side: 'RIGHT', line: 3, quote: 'nope nope nope' }).ok, 'a quote that is nowhere is refused');

    const ctx = verifyAnchor(p, { side: 'RIGHT', line: 5, quote: 'const y = 2' });
    ok(ctx.ok && ctx.kind === 'context', 'a context line is allowed but labelled so the card can say so');

    const del = verifyAnchor(p, { side: 'LEFT', line: 3, quote: 'const x = 1' });
    ok(del.ok && del.kind === 'deleted', 'LEFT anchors deleted lines by OLD number');
    ok(!verifyAnchor(p, { side: 'LEFT', line: 1, quote: 'import a' }).ok, 'LEFT does not take context lines');
    ok(!verifyAnchor(p, { side: 'RIGHT', line: 1, quote: 'x' }).ok, `a quote shorter than ${MIN_QUOTE_CHARS} characters is refused`);
    ok(!verifyAnchor(p, { side: 'RIGHT', line: 0, quote: 'import a' }).ok, 'line 0 is refused');
    ok(!verifyAnchor(p, { side: 'RIGHT', line: 2.5, quote: 'import a' }).ok, 'a fractional line is refused');

    // Multi-line ranges.
    const range = verifyAnchor(p, { side: 'RIGHT', startLine: 3, line: 4, quote: 'const z = 3' });
    ok(range.ok && range.lines.length === 2, 'a range verifies when the quote is on any line of it');
    const spans = verifyAnchor(p, { side: 'RIGHT', startLine: 6, line: 41, quote: 'export' });
    ok(!spans.ok, 'a range across two hunks is refused');
    const backwards = verifyAnchor(p, { side: 'RIGHT', startLine: 4, line: 3, quote: 'const' });
    ok(!backwards.ok && /start_line/.test(backwards.error), 'start_line after line is refused');
    const gap = verifyAnchor(p, { side: 'RIGHT', startLine: 6, line: 43, quote: 'export' });
    ok(!gap.ok, 'a range with a gap is refused');
}

// ── helpers ─────────────────────────────────────────────────────────────────
eq(toRanges([]), '', 'no numbers → empty');
eq(toRanges([5]), '5', 'one number');
eq(toRanges([3, 1, 2, 2, 7, 9, 8]), '1–3, 7–9', 'unsorted, duplicated input');
eq(normalizeQuote('  a \t b\n c  '), 'a b c', 'whitespace collapses');

console.log(`prReviewDiff: ${n} assertions passed.`);
