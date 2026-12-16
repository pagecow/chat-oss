// Unit tests for the Code turn's display-accumulator rules.
//
// Run: npx tsx src/code/turn/accumulator.test.ts
//
// The separator guard these lock down is a documented bug source: a missing one
// produced the "— exit 1AWS credentials aren't configured…" run-on line in a real
// transcript. It was previously re-typed inline at ~29 dispatch sites, where it
// could not be tested at all.

import { appendBlock, gearLine } from './accumulator';

let failures = 0;
const assert = (cond: boolean, label: string) => {
    if (cond) {
        console.log(`  ✓ ${label}`);
    } else {
        failures += 1;
        console.error(`  ✗ ${label}`);
    }
};
const eq = (actual: unknown, expected: unknown, label: string) =>
    assert(
        actual === expected,
        `${label} (got ${JSON.stringify(actual)}, want ${JSON.stringify(expected)})`,
    );

console.log('appendBlock — a blank line before every block except the first');
{
    eq(appendBlock('', 'first'), 'first', 'empty accumulator gets no leading separator');
    eq(appendBlock('prose', 'next'), 'prose\n\nnext', 'a blank line separates blocks');
    // The exact regression: an annotation followed by the next round's prose.
    eq(
        appendBlock('⚙ `run_command` — exit 1', "AWS credentials aren't configured"),
        "⚙ `run_command` — exit 1\n\nAWS credentials aren't configured",
        'annotation then prose does not run on',
    );
    eq(appendBlock('a', ''), 'a\n\n', 'an empty block still gets its separator');
    // Truthiness, not trim(): a whitespace-only accumulator is not "empty".
    eq(appendBlock(' ', 'x'), ' \n\nx', 'whitespace-only accumulator still gets a separator');
    eq(appendBlock('', ''), '', 'both empty stays empty');
    // Repeated appends compose without doubling separators.
    eq(
        appendBlock(appendBlock(appendBlock('', 'a'), 'b'), 'c'),
        'a\n\nb\n\nc',
        'three appends give exactly two separators',
    );
}

console.log('gearLine — the ⚙ annotation format the transcript renders');
{
    eq(gearLine('read_file', 'read `src/App.tsx`'), '⚙ `read_file` — read `src/App.tsx`', 'tool + detail');
    eq(gearLine('list_projects'), '⚙ `list_projects`', 'no detail → no dash');
    eq(
        gearLine('run_command', 'exit 0', 'git status'),
        '⚙ `run_command` `git status` — exit 0',
        'subject renders as a second code span before the dash',
    );
    eq(gearLine('run_command', 'failed'), '⚙ `run_command` — failed', 'subject is optional');
    // An empty detail is NOT the same as an absent one — a tool whose summary
    // came back blank kept its dash before this was centralised, and callers
    // pass executor output straight through, so preserve that shape exactly.
    eq(gearLine('add_card', ''), '⚙ `add_card` — ', 'empty detail keeps the dash');
    eq(gearLine('run_command', 'exit 0', ''), '⚙ `run_command` `` — exit 0', 'empty subject keeps its span');
}

console.log('gearLine + appendBlock — how the dispatch chain actually calls them');
{
    let acc = '';
    acc = appendBlock(acc, 'Let me check the tests.');
    acc = appendBlock(acc, gearLine('search', 'searched `describe(`'));
    acc = appendBlock(acc, gearLine('run_command', 'exit 1', 'npm test'));
    eq(
        acc,
        'Let me check the tests.\n\n⚙ `search` — searched `describe(`\n\n⚙ `run_command` `npm test` — exit 1',
        'a three-step turn renders as three separated lines',
    );
}

if (failures > 0) {
    console.error(`\n${failures} assertion(s) failed`);
    process.exit(1);
}
console.log('\nAll accumulator tests passed.');
