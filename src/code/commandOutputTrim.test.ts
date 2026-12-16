// Unit tests for the run_command head+tail output trimmer.
//
// Run: npx tsx src/code/commandOutputTrim.test.ts
//
// Added 2026-08 after a real session measured run_command output at 21% of the
// context window. The trimmer (trimCommandOutput in codeTurnHelpers.ts) keeps the
// first ~1k chars (what ran) and the last ~3k chars (the pass/fail/error tail),
// eliding the repetitive progress noise in the middle. It is a pure function so
// it can be unit-tested in isolation — the shell handler used to inline a
// head-only slice that tsc could not exercise for correctness.

import { trimCommandOutput, MAX_COMMAND_OUTPUT } from './codeTurnHelpers';

let failures = 0;
const assert = (cond: boolean, label: string) => {
    if (cond) {
        console.log(`  \u2713 ${label}`);
    } else {
        failures += 1;
        console.error(`  \u2717 ${label}`);
    }
};
const eq = (actual: unknown, expected: unknown, label: string) =>
    assert(
        actual === expected,
        `${label} (got ${JSON.stringify(actual)?.slice(0, 80)}, want ${JSON.stringify(expected)?.slice(0, 80)})`,
    );
const includes = (haystack: string, needle: string, label: string) =>
    assert(haystack.includes(needle), `${label} (not found in ${JSON.stringify(haystack.slice(0, 100))})`);

console.log('trimCommandOutput — short output passes through untouched');
{
    eq(trimCommandOutput('ok'), 'ok', 'tiny output is returned as-is');
    eq(trimCommandOutput('x'.repeat(MAX_COMMAND_OUTPUT)), 'x'.repeat(MAX_COMMAND_OUTPUT), 'output at the cap boundary is not trimmed');
}

console.log('trimCommandOutput — a long output keeps the head and tail, elides the middle');
{
    // A realistic test run: head says what ran, tail has the result summary.
    // Head is exactly 1k and tail is exactly 3k so the elision boundaries land
    // cleanly and the middle (repetitive tap progress) is fully elided.
    const head = 'H'.repeat(1_000); // ~1k of setup
    const middle = 'tap 1 > 2 > ok\n'.repeat(2_000); // ~30k of repetitive progress
    const tail = 'T'.repeat(2_970) + '\n# fail 2\nnot ok 41 parser bug'; // exactly 3k tail
    const out = trimCommandOutput(head + middle + tail);
    // The head and tail survive.
    includes(out, 'H'.repeat(100), 'the head (what ran) is kept');
    includes(out, '# fail 2', 'the tail (pass/fail summary) is kept');
    includes(out, 'not ok 41 parser bug', 'the specific failure line at the end is kept');
    // The middle noise is gone, replaced by an elision marker.
    includes(out, 'elided', 'the middle is elided with a clear marker');
    assert(!out.includes('tap 1 > 2 > ok\n'), 'the repetitive progress noise is gone');
    // Total bounded: ~1k head + ~3k tail + marker, well under the 8k cap.
    assert(out.length < MAX_COMMAND_OUTPUT, `the result is bounded under the cap (got ${out.length})`);
}

console.log('trimCommandOutput — the elision marker reports how many chars were dropped');
{
    const big = 'H'.repeat(1_000) + 'M'.repeat(20_000) + 'T'.repeat(3_000);
    const out = trimCommandOutput(big);
    includes(out, 'elided 20000', 'the marker names the exact chars elided');
}

console.log('trimCommandOutput — idempotent (a second pass is a no-op)');
{
    const big = 'H'.repeat(1_000) + 'M'.repeat(20_000) + 'T'.repeat(3_000);
    const once = trimCommandOutput(big);
    const twice = trimCommandOutput(once);
    eq(once, twice, 'running the trim twice does not double-elide');
}

console.log('trimCommandOutput — never throws on edge cases');
{
    eq(trimCommandOutput(''), '', 'empty string is safe');
    // One char over the cap still trims cleanly.
    const justOver = 'a'.repeat(MAX_COMMAND_OUTPUT + 1);
    assert(trimCommandOutput(justOver).length < MAX_COMMAND_OUTPUT, 'one char over the cap still trims cleanly');
}

if (failures > 0) {
    console.error(`\n${failures} assertion(s) failed`);
    process.exit(1);
} else {
    console.log('\nAll commandOutputTrim tests passed.');
}