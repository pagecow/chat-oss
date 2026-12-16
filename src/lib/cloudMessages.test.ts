// Run: npx tsx src/lib/cloudMessages.test.ts

import { ollamaTurnsToOpenAI } from './cloudMessages';
import type { ChatTurn } from './ollama';

let failures = 0;
const assert = (condition: boolean, message: string) => {
    if (condition) console.log(`  ✓ ${message}`);
    else {
        failures += 1;
        console.error(`  ✗ ${message}`);
    }
};

console.log('provider call id + tool result pairing');
{
    const turns: ChatTurn[] = [
        {
            role: 'assistant',
            content: '',
            tool_calls: [
                {
                    id: 'call_from_openrouter',
                    type: 'function',
                    function: { name: 'read_file', arguments: { path: 'src/a.ts' } },
                },
            ],
        },
        { role: 'tool', tool_name: 'read_file', content: 'file contents' },
    ];
    const messages = ollamaTurnsToOpenAI(turns);
    const assistant = messages[0] as {
        tool_calls?: Array<{ id?: string; type?: string; function?: { arguments?: string } }>;
    };
    const result = messages[1] as { tool_call_id?: string; content?: string };
    assert(assistant.tool_calls?.[0]?.id === 'call_from_openrouter', 'preserves OpenRouter call id');
    assert(assistant.tool_calls?.[0]?.type === 'function', 'uses OpenAI function-call type');
    assert(
        assistant.tool_calls?.[0]?.function?.arguments === '{"path":"src/a.ts"}',
        'stringifies function arguments',
    );
    assert(result.tool_call_id === 'call_from_openrouter', 'tool result references the same call id');
    assert(result.content === 'file contents', 'tool result content is preserved');
}

console.log('Ollama call without id');
{
    const messages = ollamaTurnsToOpenAI([
        {
            role: 'assistant',
            content: '',
            tool_calls: [{ function: { name: 'list_dir', arguments: { path: '.' } } }],
        },
        { role: 'tool', tool_name: 'list_dir', content: 'src/' },
    ]);
    const assistant = messages[0] as { tool_calls?: Array<{ id?: string }> };
    const result = messages[1] as { tool_call_id?: string };
    const fallback = assistant.tool_calls?.[0]?.id;
    assert(Boolean(fallback), 'synthesizes a fallback id for Ollama calls');
    assert(result.tool_call_id === fallback, 'pairs the result with the synthesized id');
}

console.log('parallel tool call ordering');
{
    const messages = ollamaTurnsToOpenAI([
        {
            role: 'assistant',
            content: '',
            tool_calls: [
                { id: 'a', type: 'function', function: { name: 'read_file', arguments: { path: 'a' } } },
                { id: 'b', type: 'function', function: { name: 'read_file', arguments: { path: 'b' } } },
            ],
        },
        { role: 'tool', tool_name: 'read_file', content: 'A' },
        { role: 'tool', tool_name: 'read_file', content: 'B' },
    ]);
    assert((messages[1] as { tool_call_id?: string }).tool_call_id === 'a', 'first result pairs to first call');
    assert((messages[2] as { tool_call_id?: string }).tool_call_id === 'b', 'second result pairs to second call');
}

console.log('vision input conversion');
{
    const messages = ollamaTurnsToOpenAI([
        { role: 'user', content: 'What is in this image?', images: ['base64-image-bytes'] },
    ]);
    const user = messages[0] as {
        content?: Array<{ type?: string; text?: string; image_url?: { url?: string } }>;
    };
    assert(user.content?.[0]?.type === 'text', 'keeps the user text part');
    assert(user.content?.[1]?.type === 'image_url', 'converts the image to an OpenAI image_url part');
    assert(
        user.content?.[1]?.image_url?.url === 'data:image/jpeg;base64,base64-image-bytes',
        'preserves the image bytes in a data URL',
    );
}

console.log('dangling tool calls are padded (protocol validity)');
{
    // A stored turn stopped mid-batch: two calls, only one result, then the
    // user speaks. Strict providers reject unpaired calls — the converter must
    // pad the missing result before the next non-tool turn.
    const messages = ollamaTurnsToOpenAI([
        {
            role: 'assistant',
            content: '',
            tool_calls: [
                { id: 'a', type: 'function', function: { name: 'read_file', arguments: { path: 'a' } } },
                { id: 'b', type: 'function', function: { name: 'read_file', arguments: { path: 'b' } } },
            ],
        },
        { role: 'tool', tool_name: 'read_file', content: 'A' },
        { role: 'user', content: 'never mind, do something else' },
    ]);
    assert(messages.length === 4, 'a padding tool result is inserted');
    const pad = messages[2] as { role?: string; tool_call_id?: string };
    assert(pad.role === 'tool' && pad.tool_call_id === 'b', 'padding pairs to the unanswered call');
    assert((messages[3] as { role?: string }).role === 'user', 'user turn follows the padding');
}

console.log('dangling trailing tool calls are padded');
{
    const messages = ollamaTurnsToOpenAI([
        {
            role: 'assistant',
            content: '',
            tool_calls: [{ id: 'x', type: 'function', function: { name: 'run_command', arguments: { command: 'ls' } } }],
        },
    ]);
    assert(messages.length === 2, 'a trailing padding tool result is appended');
    assert((messages[1] as { tool_call_id?: string }).tool_call_id === 'x', 'trailing padding pairs to the call');
}

console.log('reasoning_content replay (DeepSeek thinking-mode fix)');
{
    // DeepSeek thinking-mode rejects multi-turn tool-calling requests unless every
    // assistant turn that carries tool_calls also includes reasoning_content.
    const turns: ChatTurn[] = [
        {
            role: 'assistant',
            content: '',
            thinking: 'Let me read the file first.',
            tool_calls: [
                { id: 'call_1', type: 'function', function: { name: 'read_file', arguments: { path: 'a.ts' } } },
            ],
        },
        { role: 'tool', tool_name: 'read_file', content: 'file contents' },
    ];
    const messages = ollamaTurnsToOpenAI(turns);
    const assistant = messages[0] as { reasoning_content?: string; tool_calls?: unknown[] };
    assert(
        assistant.reasoning_content === 'Let me read the file first.',
        'assistant tool-call turn includes reasoning_content',
    );
    assert(Boolean(assistant.tool_calls), 'still has tool_calls');
}

console.log('reasoning_content omitted when no thinking (not empty string)');
{
    // An empty reasoning_content string ALSO triggers a 400/500 on some providers
    // (OpenClaw #82150) — the field must be absent entirely, not present-but-empty.
    const turns: ChatTurn[] = [
        {
            role: 'assistant',
            content: '',
            tool_calls: [
                { id: 'call_1', type: 'function', function: { name: 'read_file', arguments: { path: 'a.ts' } } },
            ],
        },
        { role: 'tool', tool_name: 'read_file', content: 'file contents' },
    ];
    const messages = ollamaTurnsToOpenAI(turns);
    const assistant = messages[0] as { reasoning_content?: string };
    assert(
        !('reasoning_content' in assistant),
        'reasoning_content key is absent when no thinking (not empty string)',
    );
}

console.log('multi-turn: each assistant turn carries its own reasoning_content');
{
    // Second round: the model produced more thinking before its second tool call.
    // Each replayed assistant turn must carry its own reasoning_content.
    const turns: ChatTurn[] = [
        {
            role: 'assistant',
            content: '',
            thinking: 'First, I need to check the file.',
            tool_calls: [
                { id: 'call_1', type: 'function', function: { name: 'read_file', arguments: { path: 'a.ts' } } },
            ],
        },
        { role: 'tool', tool_name: 'read_file', content: 'file contents' },
        {
            role: 'assistant',
            content: '',
            thinking: 'Now I can edit the file based on what I read.',
            tool_calls: [
                { id: 'call_2', type: 'function', function: { name: 'edit_file', arguments: { path: 'a.ts' } } },
            ],
        },
        { role: 'tool', tool_name: 'edit_file', content: 'edited' },
    ];
    const messages = ollamaTurnsToOpenAI(turns);
    const first = messages[0] as { reasoning_content?: string };
    const second = messages[2] as { reasoning_content?: string };
    assert(first.reasoning_content === 'First, I need to check the file.', 'first assistant turn has its reasoning');
    assert(
        second.reasoning_content === 'Now I can edit the file based on what I read.',
        'second assistant turn has its own reasoning',
    );
}

if (failures > 0) throw new Error(`${failures} cloud-message assertion(s) failed.`);
console.log('\nAll cloud message tests passed.');
