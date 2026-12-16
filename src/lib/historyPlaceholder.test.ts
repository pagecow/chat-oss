// The history-aging placeholder and its detector (v1.28.5).
//
// Run: npx tsx src/lib/historyPlaceholder.test.ts
//
// 🔴 The bug: aging used to replay an old call's long argument as "<first 240 chars>…[elided
// stale content]", and models copied that shape into NEW calls — real text cut off at 220–400
// characters, then the marker — which the tools saved as-is. 33 such calls sat in one user's
// stored history, across write_file, edit_file, append_memory, run_command, add_card,
// add_comment, update_card and spawn_subagent. These checks pin both halves of the fix: aging
// no longer replays a head of real text, and the detector recognises what aging emits (the
// round trip below derives it from buildHistoryTurns, not from a hand-typed copy) plus the
// legacy shape, at the END of an argument only.

import assert from 'node:assert/strict';
import { buildHistoryTurns, type HistoryMessage } from './history';
import { agedArgPlaceholder, findHistoryPlaceholder } from './historyPlaceholder';
import type { ChatTurn, ToolCall } from './ollama';

let failures = 0;
let count = 0;
const check = (name: string, fn: () => void): void => {
    count += 1;
    try {
        fn();
        console.log(`  ✓ ${name}`);
    } catch (err) {
        failures += 1;
        console.error(`  ✗ ${name}\n      ${err instanceof Error ? err.message : String(err)}`);
    }
};

const LEGACY = '…[elided stale content]';
/** Code-ish filler of an exact length — the "real text" a model wrote before it cut off. */
const text = (length: number): string => {
    const unit = 'const value = compute(input, options);\n';
    return unit.repeat(Math.ceil(length / unit.length)).slice(0, length);
};

console.log('historyPlaceholder — what aging writes, and what the dispatch guard catches');

// ── The placeholder ──────────────────────────────────────────────────────────
check('the placeholder names the length and keeps no head of the real text', () => {
    assert.equal(
        agedArgPlaceholder(5120),
        '⟨omitted from history replay: 5,120 chars — the original call sent the full text⟩',
    );
});

// ── The legacy shape, as the models actually sent it ─────────────────────────
// One per tool that was hit, at head lengths spread across the observed 222–400 range.
const corrupted: Array<[string, string, number]> = [
    ['write_file', 'content', 262],
    ['edit_file', 'new_string', 400],
    ['append_memory', 'content', 233],
    ['run_command', 'command', 246],
    ['add_card', 'description', 214],
    ['add_comment', 'text', 240],
    ['update_card', 'description', 253],
    ['spawn_subagent', 'instructions', 222],
];
for (const [tool, key, head] of corrupted) {
    check(`legacy: ${tool}.${key} ending "${LEGACY}" after ${head} chars is caught`, () => {
        const hit = findHistoryPlaceholder({ path: 'x', [key]: `${text(head)}${LEGACY}` });
        assert.deepEqual(hit, { path: key, found: '[elided stale content]' });
    });
}

check('legacy: trailing whitespace or a newline after the marker is still the end', () => {
    assert.ok(findHistoryPlaceholder({ content: `${text(250)}${LEGACY}\n` }));
    assert.ok(findHistoryPlaceholder({ content: `${text(250)}${LEGACY}  \n\n` }));
});

check('legacy: the marker without its ellipsis is caught too', () => {
    assert.ok(findHistoryPlaceholder({ content: `${text(250)}[elided stale content]` }));
});

// ── Legitimate mentions — every one in the data sat mid-text ────────────────
check('legit: editing the aging code itself (marker inside a template literal) is NOT caught', () => {
    const source = '            aged[key] = `${value.slice(0, keepChars)}…[elided stale content]`;\n            changed = true;';
    assert.equal(findHistoryPlaceholder({ old_string: source, new_string: source.replace('aged', 'shortened') }), null);
});

check('legit: a note or commit message ABOUT the marker is NOT caught', () => {
    assert.equal(
        findHistoryPlaceholder({
            content: '- ⚠️ long write_file args got CLIPPED with a literal "[elided stale content]" baked in; grep after edits.',
        }),
        null,
    );
    assert.equal(
        findHistoryPlaceholder({ command: 'git commit -m "fix: instructions were replaced with …[elided stale content] when aged"' }),
        null,
    );
});

check('legit: a mid-text mention of the NEW placeholder is NOT caught', () => {
    assert.equal(
        findHistoryPlaceholder({ content: 'Aging now writes "⟨omitted from history replay: 12 chars — …⟩" instead of a head.' }),
        null,
    );
});

// ── The new placeholder, imitated ────────────────────────────────────────────
check('imitation: an argument that IS the new placeholder is caught', () => {
    const hit = findHistoryPlaceholder({ content: agedArgPlaceholder(3000) });
    assert.equal(hit?.path, 'content');
    assert.equal(hit?.found, agedArgPlaceholder(3000));
});

check('imitation: real text that ENDS with a (reworded) new placeholder is caught', () => {
    assert.ok(findHistoryPlaceholder({ content: `${text(300)}\n⟨omitted from history replay: 3,000 chars⟩` }));
});

// ── Shapes ───────────────────────────────────────────────────────────────────
check('nested arguments are walked and the path names the exact field', () => {
    const args = {
        columns: [
            { name: 'Todo', cards: [{ title: 'ok', description: 'fine' }] },
            { name: 'Doing', cards: [{ title: 'a' }, { title: 'b', description: `${text(230)}${LEGACY}` }] },
        ],
    };
    assert.equal(findHistoryPlaceholder(args)?.path, 'columns[1].cards[1].description');
});

check('non-strings, empty objects and deep nesting are safe', () => {
    assert.equal(findHistoryPlaceholder(null), null);
    assert.equal(findHistoryPlaceholder(42), null);
    assert.equal(findHistoryPlaceholder({}), null);
    assert.equal(findHistoryPlaceholder({ count: 3, ok: true, list: [1, 2] }), null);
    let deep: unknown = `${text(10)}${LEGACY}`;
    for (let i = 0; i < 50; i += 1) deep = { next: deep };
    assert.doesNotThrow(() => findHistoryPlaceholder(deep));
});

// ── Round trip through the real aging ────────────────────────────────────────
const call = (name: string, args: Record<string, unknown>): ToolCall => ({ function: { name, arguments: args } });
const exchange = (tc: ToolCall, result: string): ChatTurn[] => [
    { role: 'assistant', content: '', tool_calls: [tc] },
    { role: 'tool', content: result, tool_name: tc.function.name },
];
// One old tool exchange, then enough later messages that it falls outside keepRecentMessages.
const agedHistory = (tc: ToolCall): HistoryMessage[] => [
    { role: 'assistant', content: 'done', replayTurns: exchange(tc, 'Created a.js (5000 characters).') },
    ...Array.from({ length: 8 }, (_, i): HistoryMessage => ({ role: i % 2 ? 'assistant' : 'user', content: `m${i}` })),
];
const firstCallArgs = (turns: ChatTurn[]): Record<string, unknown> => {
    const withCall = turns.find((turn) => turn.tool_calls?.length);
    assert.ok(withCall, 'the replay kept the tool call');
    return withCall.tool_calls![0].function.arguments;
};

check('round trip: an aged write_file body replays as the placeholder, with none of its text', () => {
    const body = text(5000);
    const args = firstCallArgs(buildHistoryTurns(agedHistory(call('write_file', { path: 'a.js', content: body })), {}));
    assert.equal(args.path, 'a.js', 'short arguments stay verbatim');
    assert.equal(args.content, agedArgPlaceholder(5000));
    assert.ok(!String(args.content).includes(body.slice(0, 20)), 'no head of the real text survives');
});

check('round trip: the detector recognises exactly what aging produced', () => {
    const args = firstCallArgs(
        buildHistoryTurns(agedHistory(call('edit_file', { path: 'a.js', old_string: text(900), new_string: text(1200) })), {}),
    );
    assert.equal(findHistoryPlaceholder(args)?.path, 'old_string');
    assert.equal(findHistoryPlaceholder({ new_string: args.new_string })?.found, agedArgPlaceholder(1200));
});

check('round trip: a recent call stays verbatim and carries no placeholder', () => {
    const body = text(5000);
    const turns = buildHistoryTurns([{ role: 'assistant', content: 'done', replayTurns: exchange(call('write_file', { path: 'a.js', content: body }), 'ok') }], {});
    const args = firstCallArgs(turns);
    assert.equal(args.content, body);
    assert.equal(findHistoryPlaceholder(args), null);
});

check('round trip: semantic arguments (spawn_subagent instructions) are still never aged', () => {
    const spec = text(5000);
    const args = firstCallArgs(buildHistoryTurns(agedHistory(call('spawn_subagent', { task: 't', instructions: spec })), {}));
    assert.equal(args.instructions, spec);
});

check('round trip: arguments at or under the threshold stay verbatim', () => {
    const short = text(480);
    const args = firstCallArgs(buildHistoryTurns(agedHistory(call('write_file', { path: 'a.js', content: short })), {}));
    assert.equal(args.content, short);
});

if (failures > 0) {
    console.error(`\n${failures} of ${count} historyPlaceholder check(s) failed`);
    process.exit(1);
}
console.log(`\nall ${count} historyPlaceholder checks passed`);
