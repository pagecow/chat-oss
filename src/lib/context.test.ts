// Unit tests for the get_board tool-result cap in lib/context.ts.
//
// Run: npx tsx src/lib/context.test.ts
//
// Why this exists: a real session showed the orchestrator planning against a
// HEAD-TRIMMED Kanban board — the board JSON was ~30k+ chars and capToolResult
// raw-cut it at 12k mid-column, so the orchestrator never saw most of the board.
// get_board now has its own 200k HEAD+TAIL cap (GET_BOARD_RESULT_CAP): boards up
// to 200k pass through WHOLE, larger ones keep the first 190k and last 10k chars
// with the same elided marker the search/check_subagent branches use (which is
// idempotent — a second cap pass is a no-op).

import assert from 'node:assert/strict';
import { capToolResult, GET_BOARD_RESULT_CAP } from './context';

let passed = 0;
const ok = (cond: unknown, label: string): void => {
    assert.ok(cond, label);
    passed += 1;
};
const eq = (actual: unknown, expected: unknown, label: string): void => {
    assert.deepStrictEqual(actual, expected, label);
    passed += 1;
};

console.log('capToolResult(get_board) — a board under 200k passes through WHOLE');
{
    const board = '# Kanban board: Sprint 4\n'.repeat(6_000); // ~150k chars
    ok(board.length > 12_000, 'fixture is well past the old 12k cap');
    ok(board.length < GET_BOARD_RESULT_CAP, 'fixture is under the 200k get_board cap');
    const out = capToolResult(board, 'get_board');
    eq(out, board, 'a 150k board comes back untouched — the orchestrator sees the WHOLE board');
}

console.log('capToolResult(get_board) — a board at the 200k boundary passes through');
{
    const board = 'x'.repeat(GET_BOARD_RESULT_CAP);
    eq(capToolResult(board, 'get_board'), board, 'exactly 200k chars is not trimmed');
}

console.log('capToolResult(get_board) — a board over 200k gets a HEAD+TAIL trim with the elided marker');
{
    // 250k chars: the first 190k (head) and last 10k (tail) survive; the middle
    // is elided with the marker naming the tool, like search/check_subagent.
    const board = 'H'.repeat(190_000) + 'M'.repeat(50_000) + 'T'.repeat(10_000);
    ok(board.length === 250_000, 'fixture is 250k chars');
    const out = capToolResult(board, 'get_board');
    ok(out.startsWith('H'.repeat(190_000)), 'keeps the first ~190k chars (head — the board start)');
    ok(out.endsWith('T'.repeat(10_000)), 'keeps the last ~10k chars (tail — the final column)');
    ok(out.includes('elided'), 'the trim carries the elided marker');
    ok(out.includes('by get_board'), 'the marker names the tool');
    ok(!out.includes('M'.repeat(100)), 'the middle is gone');
    ok(out.length < GET_BOARD_RESULT_CAP + 500, `result is bounded near the cap (got ${out.length})`);
}

console.log('capToolResult(get_board) — already-trimmed content is idempotent');
{
    const board = 'H'.repeat(190_000) + 'M'.repeat(50_000) + 'T'.repeat(10_000);
    const once = capToolResult(board, 'get_board');
    const twice = capToolResult(once, 'get_board');
    eq(once, twice, 'a second get_board cap pass is a no-op (no double elision)');
    // A board under the cap that already carries the get_board marker is left
    // alone even by a second pass with a lower head/tail (marker → early return).
    const marked = capToolResult('x'.repeat(190_000) + 'y'.repeat(9_999) + 'zz', 'get_board');
    ok(marked.includes('elided'), 'the 200k-trimmed result carries the marker');
    eq(capToolResult(marked, 'get_board'), marked, 'the marker makes a second trim a no-op');
}

console.log('capToolResult(get_board) — other tools are unaffected');
{
    const big = 'H'.repeat(13_000) + 'TAIL';
    const out = capToolResult(big, 'read_file');
    ok(out.includes('truncated at 12000'), 'read_file still gets the 12k head trim');
    ok(!out.includes('elided'), 'read_file has no head+tail elision');
    const searchOut = capToolResult('H'.repeat(1_500) + 'M'.repeat(20_000) + 'T'.repeat(2_500), 'search');
    ok(searchOut.includes('by search'), 'search keeps its own 4k cap');
}

console.log(`context.test.ts: ${passed} assertions passed`);
