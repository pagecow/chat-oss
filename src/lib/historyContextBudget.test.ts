// Unit tests for the per-message replay budget and aging threshold in history.ts.
//
// Run: npx tsx src/lib/historyContextBudget.test.ts
//
// Added 2026-08 alongside two context reductions:
//   • REPLAY_TOOL_BUDGET_CHARS 30k → 15k (a "recent" message's oldest verbatim
//     tool results are now elided once the total exceeds 15k, not 30k).
//   • AGE_DEFAULTS.minChars 1200 → 600 (results over 600 chars in OLD messages
//     are elided to keepChars=240, down from 1200).
//
// These exercise buildHistoryTurns — the real function every engine's request
// build AND gauge call — so they prove the reductions actually take effect on
// the request we send, not just on a private constant.

import { AGE_DEFAULTS, buildHistoryTurns, type HistoryMessage } from './history';
import type { ChatTurn } from './ollama';

let failures = 0;
const assert = (cond: boolean, label: string) => {
    if (cond) {
        console.log(`  \u2713 ${label}`);
    } else {
        failures += 1;
        console.error(`  \u2717 ${label}`);
    }
};

const toolTurn = (content: string, name = 'read_file'): ChatTurn => ({ role: 'tool', content, tool_name: name });

console.log('AGE_DEFAULTS — the aging threshold is 600, not the old 1200');
{
    assert(AGE_DEFAULTS.minChars === 600, `minChars is 600 (got ${AGE_DEFAULTS.minChars})`);
    assert(AGE_DEFAULTS.keepChars === 240, 'keepChars is still 240 (unchanged)');
    assert(AGE_DEFAULTS.keepRecentMessages === 6, 'keepRecentMessages is still 6 (unchanged)');
}

console.log('aging — a result over 600 chars in an OLD message is elided, one under 600 is not');
{
    // A history with more than keepRecentMessages (6) entries, so the first
    // assistant turn is "old" and aged. Put two tool results in it: one just
    // under 600 and one just over.
    const shortResult = 'S'.repeat(500); // under 600 → kept verbatim
    const longResult = 'L'.repeat(900); // over 600 → elided to keepChars
    const oldTurn: HistoryMessage = {
        role: 'assistant',
        content: 'done',
        replayTurns: [toolTurn(shortResult), toolTurn(longResult)],
    };
    // Pad with 6 user turns so oldTurn is older than keepRecentMessages.
    const recent: HistoryMessage[] = Array.from({ length: 7 }, () => ({ role: 'user' as const, content: 'next' }));
    const turns = buildHistoryTurns([oldTurn, ...recent], AGE_DEFAULTS);
    const toolResults = turns.filter((t) => t.role === 'tool');
    const shortKept = toolResults.find((t) => t.content?.startsWith('S'.repeat(100)));
    const longElided = toolResults.find((t) => t.content?.includes('stale tool result elided'));
    assert(!!shortKept, 'the sub-600 result is kept verbatim (not aged)');
    assert(!!longElided, 'the over-600 result is elided (aged) — the 600 threshold took effect');
}

console.log('per-message replay budget — a recent message with >15k of tool results elides the oldest');
{
    // One "recent" assistant turn (within keepRecentMessages) with several large
    // tool results totaling well over 15k. The OLDEST verbatim results are
    // elided first; the newest stay full (the model's active working set).
    const results = [
        toolTurn('A'.repeat(8_000), 'read_file'), // oldest
        toolTurn('B'.repeat(8_000), 'search'), // middle
        toolTurn('C'.repeat(8_000), 'run_command'), // newest
    ];
    const recent: HistoryMessage = {
        role: 'assistant',
        content: 'explored a lot',
        replayTurns: results,
    };
    const turns = buildHistoryTurns([recent], AGE_DEFAULTS);
    const toolResults = turns.filter((t) => t.role === 'tool');
    // Total is 24k > 15k budget, so at least the oldest must be elided.
    const elided = toolResults.filter((t) => t.content?.includes('stale tool result elided'));
    const verbatim = toolResults.filter((t) => !t.content?.includes('stale tool result elided'));
    assert(elided.length >= 1, `at least the oldest result is elided (got ${elided.length} elided of ${toolResults.length})`);
    assert(verbatim.length >= 1, 'at least the newest result stays verbatim');
    // The newest (C) must be the one that survives verbatim.
    const newestVerbatim = verbatim.some((t) => t.content?.startsWith('C'.repeat(100)));
    assert(newestVerbatim, 'the NEWEST result (C) stays verbatim, the oldest is elided first');
}

console.log('per-message replay budget — under 15k total, nothing is elided');
{
    // Three modest results totaling under 15k stay verbatim even in a recent turn.
    const results = [toolTurn('A'.repeat(4_000)), toolTurn('B'.repeat(4_000)), toolTurn('C'.repeat(4_000))];
    const recent: HistoryMessage = {
        role: 'assistant',
        content: 'small batch',
        replayTurns: results,
    };
    const turns = buildHistoryTurns([recent], AGE_DEFAULTS);
    const toolResults = turns.filter((t) => t.role === 'tool');
    const elided = toolResults.filter((t) => t.content?.includes('stale tool result elided'));
    assert(elided.length === 0, `under the 15k budget, nothing is elided (got ${elided.length})`);
    assert(toolResults.length === 3, 'all three results are present');
}

if (failures > 0) {
    console.error(`\n${failures} assertion(s) failed`);
    process.exit(1);
} else {
    console.log('\nAll historyContextBudget tests passed.');
}