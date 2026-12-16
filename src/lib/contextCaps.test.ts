// Unit tests for the tool-specific result caps in lib/context.ts.
//
// Run: npx tsx src/lib/contextCaps.test.ts
//
// Added 2026-08 after a real session measured 396k chars of tool results (search
// 55%, run_command 21%, read_file 9%, …). capToolResult is now tool-aware:
//   • search        → 4k HEAD+TAIL (head ~1.5k, tail ~2.5k)
//   • check_subagent → 6k HEAD+TAIL (head ~2k, tail ~4k — the final report is at the end)
//   • everything else → 12k head trim (unchanged)
//
// These exercise the real capToolResult export directly — including the
// head+tail elision marker and the invariant that short results pass through
// untouched (idempotent, never throws).

import { capToolResult, MAX_TOOL_RESULT_CHARS } from './context';

let failures = 0;
const check = (condition: boolean, message: string): void => {
    if (condition) {
        console.log(`  \u2713 ${message}`);
    } else {
        failures += 1;
        console.error(`  \u2717 ${message}`);
    }
};

console.log('capToolResult — short results pass through untouched (idempotent)');
{
    check(capToolResult('short result', 'search') === 'short result', 'search short result untouched');
    check(
        capToolResult('short result', 'check_subagent') === 'short result',
        'check_subagent short result untouched',
    );
    check(capToolResult('short result', 'read_file') === 'short result', 'read_file short result untouched');
    check(capToolResult('short result') === 'short result', 'unnamed tool short result untouched');
    // Exactly at the cap boundary stays intact.
    const atSearchCap = 'a'.repeat(4_000);
    check(capToolResult(atSearchCap, 'search') === atSearchCap, 'search result at the 4k boundary is not trimmed');
}

console.log('capToolResult — search uses a 4k HEAD+TAIL cap');
{
    const big = 'H'.repeat(1_500) + 'M'.repeat(20_000) + 'T'.repeat(2_500);
    const out = capToolResult(big, 'search');
    // Head and tail survive.
    check(out.startsWith('H'.repeat(1_500)), 'search keeps the first ~1.5k chars (head)');
    check(out.endsWith('T'.repeat(2_500)), 'search keeps the last ~2.5k chars (tail)');
    // Middle is elided with a clear marker naming the tool.
    check(out.includes('elided'), 'search elision carries an "elided" marker');
    check(out.includes('by search'), 'the marker names the tool');
    check(!out.includes('M'.repeat(100)), 'the middle noise is gone');
    // Total bounded well under the old 12k.
    check(out.length < 6_000, `search result is bounded (got ${out.length})`);
}

console.log('capToolResult — check_subagent uses a 6k HEAD+TAIL cap');
{
    const big = 'H'.repeat(2_000) + 'M'.repeat(50_000) + 'T'.repeat(4_000);
    const out = capToolResult(big, 'check_subagent');
    check(out.startsWith('H'.repeat(2_000)), 'check_subagent keeps the first ~2k chars (head)');
    check(out.endsWith('T'.repeat(4_000)), 'check_subagent keeps the last ~4k chars (the final report, tail)');
    check(out.includes('elided'), 'check_subagent elision carries an "elided" marker');
    check(out.includes('by check_subagent'), 'the marker names the tool');
    check(!out.includes('M'.repeat(100)), 'the middle noise is gone');
    check(out.length < 8_000, `check_subagent result is bounded (got ${out.length})`);
}

console.log('capToolResult — other tools keep the 12k HEAD-only trim');
{
    const big = 'H'.repeat(13_000) + 'TAIL';
    const out = capToolResult(big, 'read_file');
    check(out.startsWith('H'.repeat(1_000)), 'read_file keeps the head');
    check(!out.includes('TAIL'), 'read_file head trim drops the tail (unchanged behavior)');
    check(out.includes(`truncated at ${MAX_TOOL_RESULT_CHARS}`), 'read_file uses the 12k head marker');
    check(out.length < MAX_TOOL_RESULT_CHARS + 200, `read_file result bounded at ~12k (got ${out.length})`);
}

console.log('capToolResult — already-trimmed content is idempotent');
{
    // Running the cap twice must not double-trim or grow the result.
    const big = 'H'.repeat(1_500) + 'M'.repeat(20_000) + 'T'.repeat(2_500);
    const once = capToolResult(big, 'search');
    const twice = capToolResult(once, 'search');
    check(once === twice, 'search cap is idempotent (a second pass is a no-op)');

    const bigReport = 'H'.repeat(2_000) + 'M'.repeat(50_000) + 'T'.repeat(4_000);
    const onceReport = capToolResult(bigReport, 'check_subagent');
    const twiceReport = capToolResult(onceReport, 'check_subagent');
    check(onceReport === twiceReport, 'check_subagent cap is idempotent (a second pass is a no-op)');
}

console.log('capToolResult — never throws on edge cases');
{
    check(capToolResult('', 'search') === '', 'empty string is safe');
    check(capToolResult('ok', undefined) === 'ok', 'undefined tool name is safe');
    // A result exactly one char over the search cap still trims cleanly.
    const justOver = 'a'.repeat(4_001);
    check(capToolResult(justOver, 'search').length < 6_000, 'one char over the cap still trims cleanly');
}

if (failures > 0) {
    console.error(`\n${failures} test(s) FAILED`);
    process.exit(1);
} else {
    console.log('\nAll contextCaps tests passed.');
}