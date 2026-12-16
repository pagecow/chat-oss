// Convert the engines' Ollama-shaped conversation turns to the OpenAI message
// protocol used by OpenRouter. This boundary is cloud-only; local Ollama keeps
// receiving the original ChatTurn[] unchanged.

import type { ChatTurn } from './ollama';

export type OpenAIChatMessage = Record<string, unknown>;

export const ollamaTurnsToOpenAI = (turns: ChatTurn[]): OpenAIChatMessage[] => {
    const out: OpenAIChatMessage[] = [];
    // Tool results are emitted by the engines in the same order as the preceding
    // assistant calls. Prefer OpenRouter's original call ids; synthesize only for
    // Ollama-originated/stored calls that legitimately have none.
    let pendingCallIds: string[] = [];
    let pendingIdx = 0;

    const resetPending = () => {
        // Protocol guard: strict providers reject a request whose history has an
        // assistant tool_calls entry without a paired tool result for EVERY call.
        // A stored turn can legitimately end mid-batch (the user stopped at an
        // ask_question, a read-only block ended the turn, the edit circuit
        // breaker broke a batch) — pad the dangling calls so the whole request
        // isn't rejected for one truncated turn.
        while (pendingIdx < pendingCallIds.length) {
            out.push({
                role: 'tool',
                tool_call_id: pendingCallIds[pendingIdx],
                content: '(no result — the turn ended before this tool ran)',
            });
            pendingIdx += 1;
        }
        pendingCallIds = [];
        pendingIdx = 0;
    };

    for (const turn of turns) {
        if (turn.role === 'assistant' && turn.tool_calls?.length) {
            resetPending();
            pendingCallIds = turn.tool_calls.map((tc, j) => tc.id ?? `call_${out.length}_${j}`);
            pendingIdx = 0;
            out.push({
                role: 'assistant',
                content: turn.content || null,
                tool_calls: turn.tool_calls.map((tc, j) => ({
                    id: pendingCallIds[j],
                    type: tc.type ?? 'function',
                    function: {
                        name: tc.function.name,
                        arguments:
                            typeof tc.function.arguments === 'string'
                                ? tc.function.arguments
                                : JSON.stringify(tc.function.arguments ?? {}),
                    },
                })),
                // DeepSeek thinking-mode rejects multi-turn tool-calling requests
                // unless every assistant turn that carries tool_calls also includes
                // reasoning_content. Omit entirely when absent — an empty string
                // also triggers a 400/500 on some providers.
                ...(turn.thinking ? { reasoning_content: turn.thinking } : {}),
            });
            continue;
        }

        if (turn.role === 'tool') {
            const toolCallId = pendingCallIds[pendingIdx] ?? `call_orphan_${out.length}_${pendingIdx}`;
            pendingIdx += 1;
            out.push({
                role: 'tool',
                tool_call_id: toolCallId,
                content: turn.content ?? '',
            });
            continue;
        }

        resetPending();

        if (turn.role === 'user' && turn.images?.length) {
            const parts: unknown[] = [];
            if (turn.content) parts.push({ type: 'text', text: turn.content });
            for (const img of turn.images) {
                const b64 = img.includes(',') && img.startsWith('data:') ? (img.split(',')[1] ?? img) : img;
                parts.push({
                    type: 'image_url',
                    image_url: { url: `data:image/jpeg;base64,${b64}` },
                });
            }
            out.push({ role: 'user', content: parts });
            continue;
        }

        out.push({ role: turn.role, content: turn.content ?? '' });
    }

    // Pad a trailing batch too (a stored turn that was stopped mid-tools can be
    // the last thing in the replayed history).
    resetPending();

    return out;
};
