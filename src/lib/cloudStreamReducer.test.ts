// Run: npx tsx src/lib/cloudStreamReducer.test.ts
//
// Unit test for the OpenRouter/OpenAI SSE stream reducer. Covers the regression
// that made cloud (OpenRouter) agents "narrate but never call tools": tool calls
// arrive as fragments and were only emitted on finish_reason === 'tool_calls',
// so providers (e.g. GLM) that finish with 'stop' had their calls dropped.

import { createCloudStreamReducer, type CloudStreamEvent } from './cloudStreamReducer';
import type { ChatChunk } from './ollama';

let failures = 0;
const assert = (cond: boolean, msg: string) => {
    if (!cond) {
        failures += 1;
        console.error(`  ✗ ${msg}`);
    } else {
        console.log(`  ✓ ${msg}`);
    }
};

// Feed a list of SSE events through the reducer, collecting every ChatChunk
// (per-event pushes + the final flush), exactly like streamCloudChat does.
const run = (events: CloudStreamEvent[]): ChatChunk[] => {
    const reducer = createCloudStreamReducer();
    const chunks: ChatChunk[] = [];
    for (const event of events) chunks.push(reducer.push(event));
    const tail = reducer.flush();
    if (tail) chunks.push(tail);
    return chunks;
};

const allToolCalls = (chunks: ChatChunk[]) => chunks.flatMap((c) => c.toolCalls ?? []);
const allContent = (chunks: ChatChunk[]) => chunks.map((c) => c.content ?? '').join('');

console.log('finish_reason: tool_calls (baseline — always worked)');
{
    const chunks = run([
        { choices: [{ delta: { tool_calls: [{ index: 0, id: 'c1', function: { name: 'read_file', arguments: '' } }] } }] },
        { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '{"path":' } }] } }] },
        { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '"a.ts"}' } }] } }] },
        { choices: [{ delta: {}, finish_reason: 'tool_calls' }] },
    ]);
    const calls = allToolCalls(chunks);
    assert(calls.length === 1, 'emits exactly one tool call');
    assert(calls[0]?.id === 'c1', 'preserves the provider tool-call id');
    assert(calls[0]?.function.name === 'read_file', 'name assembled across deltas');
    assert((calls[0]?.function.arguments as { path?: string }).path === 'a.ts', 'arguments JSON parsed');
}

console.log("finish_reason: stop WITH buffered tool calls (the GLM regression)");
{
    const chunks = run([
        { choices: [{ delta: { tool_calls: [{ index: 0, id: 'c1', function: { name: 'list_dir', arguments: '{"path":"."}' } }] } }] },
        // GLM/others end the tool-call turn with 'stop', not 'tool_calls':
        { choices: [{ delta: {}, finish_reason: 'stop' }] },
    ]);
    const calls = allToolCalls(chunks);
    assert(calls.length === 1, 'tool call is STILL emitted on finish_reason stop');
    assert(calls[0]?.function.name === 'list_dir', 'correct tool name');
}

console.log('finish on a separate choices:[] usage chunk (include_usage)');
{
    const chunks = run([
        { choices: [{ delta: { tool_calls: [{ index: 0, id: 'c1', function: { name: 'search', arguments: '{"query":"foo"}' } }] } }] },
        { choices: [{ delta: {}, finish_reason: 'stop' }] },
        // OpenRouter's include_usage tail: no choices, only usage.
        { choices: [], usage: { prompt_tokens: 100, completion_tokens: 20 } },
    ]);
    const calls = allToolCalls(chunks);
    assert(calls.length === 1, 'tool call emitted before the usage-only tail');
    const usage = chunks.find((c) => c.usage)?.usage;
    assert(usage?.promptTokens === 100 && usage?.completionTokens === 20, 'usage captured from tail chunk');
}

console.log('stream closes with NO finish_reason at all (flush backstop)');
{
    const chunks = run([
        { choices: [{ delta: { tool_calls: [{ index: 0, id: 'c1', function: { name: 'get_board', arguments: '{}' } }] } }] },
        // ...connection just ends. No finish chunk.
    ]);
    const calls = allToolCalls(chunks);
    assert(calls.length === 1, 'flush() emits the buffered tool call at stream end');
    assert(calls[0]?.function.name === 'get_board', 'correct tool name from flush');
}

console.log('two parallel tool calls in one turn');
{
    const chunks = run([
        { choices: [{ delta: { tool_calls: [{ index: 0, id: 'a', function: { name: 'read_file', arguments: '{"path":"a"}' } }] } }] },
        { choices: [{ delta: { tool_calls: [{ index: 1, id: 'b', function: { name: 'read_file', arguments: '{"path":"b"}' } }] } }] },
        { choices: [{ delta: {}, finish_reason: 'tool_calls' }] },
    ]);
    const calls = allToolCalls(chunks);
    assert(calls.length === 2, 'both tool calls emitted');
    assert((calls[0]?.function.arguments as { path?: string }).path === 'a', 'first kept in index order');
    assert((calls[1]?.function.arguments as { path?: string }).path === 'b', 'second kept in index order');
}

console.log('plain text turn (no tool calls) is untouched');
{
    const chunks = run([
        { choices: [{ delta: { content: 'Hello ' } }] },
        { choices: [{ delta: { content: 'world.' } }] },
        { choices: [{ delta: {}, finish_reason: 'stop' }] },
    ]);
    assert(allToolCalls(chunks).length === 0, 'no phantom tool calls');
    assert(allContent(chunks) === 'Hello world.', 'content passes through verbatim');
}

console.log('reasoning + reasoning_content both surface as thinking');
{
    const a = run([{ choices: [{ delta: { reasoning: 'step 1' } }] }]);
    const b = run([{ choices: [{ delta: { reasoning_content: 'step 2' } }] }]);
    assert(a[0]?.thinking === 'step 1', 'reasoning → thinking');
    assert(b[0]?.thinking === 'step 2', 'reasoning_content → thinking');
}

console.log('single tool call with NO index (keyed by id)');
{
    const chunks = run([
        { choices: [{ delta: { tool_calls: [{ id: 'x', function: { name: 'file_info', arguments: '{"path":"z"}' } }] } }] },
        { choices: [{ delta: {}, finish_reason: 'stop' }] },
    ]);
    const calls = allToolCalls(chunks);
    assert(calls.length === 1 && calls[0]?.function.name === 'file_info', 'index-less tool call still emitted');
}

console.log('tool call with OBJECT-typed arguments (llama.cpp / Kimi / vLLM regression)');
{
    // Some OpenAI-compatible servers stream function.arguments as a PARSED JSON
    // object instead of a JSON string. String-concatenating it used to yield
    // "[object Object]", which then failed JSON.parse and silently dropped every
    // argument — the tool ran with empty args or the turn stalled.
    const chunks = run([
        { choices: [{ delta: { tool_calls: [{ index: 0, id: 'c1', function: { name: 'list_dir', arguments: { path: '.' } } }] } }] },
        { choices: [{ delta: {}, finish_reason: 'tool_calls' }] },
    ]);
    const calls = allToolCalls(chunks);
    assert(calls.length === 1, 'object-args tool call is emitted');
    assert(calls[0]?.function.name === 'list_dir', 'correct tool name');
    assert((calls[0]?.function.arguments as { path?: string }).path === '.', 'object arguments parsed back to {path:"."}');
}

console.log('object-typed arguments arriving on finish_reason: stop (GLM/Kimi family)');
{
    const chunks = run([
        { choices: [{ delta: { tool_calls: [{ index: 0, id: 'c1', function: { name: 'read_file', arguments: { path: 'a.ts', start_line: 1 } } }] } }] },
        { choices: [{ delta: {}, finish_reason: 'stop' }] },
    ]);
    const calls = allToolCalls(chunks);
    assert(calls.length === 1, 'object-args call still emitted on finish_reason stop');
    const args = calls[0]?.function.arguments as { path?: string; start_line?: number };
    assert(args.path === 'a.ts' && args.start_line === 1, 'multi-field object arguments preserved');
}

console.log('object-typed arguments flushed at stream end (no finish chunk)');
{
    const chunks = run([
        { choices: [{ delta: { tool_calls: [{ index: 0, id: 'c1', function: { name: 'get_board', arguments: {} } }] } }] },
        // connection closes with no finish_reason
    ]);
    const calls = allToolCalls(chunks);
    assert(calls.length === 1, 'empty-object args flushed');
    assert(calls[0]?.function.name === 'get_board', 'correct name from flush');
    assert(Object.keys(calls[0]?.function.arguments ?? {}).length === 0, 'empty object args → empty {} arguments');
}

if (failures > 0) {
    console.error(`\n${failures} assertion(s) failed.`);
    process.exit(1);
}
console.log('\nAll cloud stream reducer tests passed.');
