// Pure reduction of an OpenAI/OpenRouter chat-completions SSE stream into the
// ChatChunk shape the chat engines consume. Kept in its OWN module — importing
// only TYPES from ./ollama (erased at compile time) and nothing from ./cloud —
// so it has no Vite/Tauri module-graph dependency and is unit-testable with
// `npx tsx` (see cloudStreamReducer.test.ts), the same pattern as statusPoll.ts.

import type { ChatChunk, ToolCall } from './ollama';

// One parsed OpenAI/OpenRouter SSE `data:` payload.
export interface CloudStreamEvent {
    choices?: Array<{
        delta?: {
            content?: string;
            reasoning?: string;
            reasoning_content?: string;
            tool_calls?: Array<{
                index?: number;
                id?: string;
                function?: { name?: string; arguments?: string | Record<string, unknown> };
            }>;
        };
        finish_reason?: string | null;
    }>;
    usage?: { prompt_tokens?: number; completion_tokens?: number };
}

// Turns the fragmented SSE deltas into the same ChatChunk shape streamChat()
// yields for local Ollama. Tool calls stream as fragments across many deltas
// ({ index, id?, function: { name?, arguments? } }); we merge them and emit ONE
// complete list, matching Ollama's "tool calls arrive complete" contract.
//
// 🔴 The key invariant (this is the bug the reducer exists to prevent): emit the
// merged tool calls as soon as ANY finish_reason arrives with fragments buffered
// — NOT only when finish_reason === 'tool_calls'. GLM and several other
// OpenRouter providers end a tool-call turn with finish_reason 'stop' (or send
// the finish on a separate choices:[] usage chunk). Gating on 'tool_calls' alone
// silently dropped the calls, so the engine saw only the model's prose and no
// tool ever ran — the "narrates but never acts / repeats itself" regression from
// the Ollama-cloud → OpenRouter switch. flush() is the end-of-stream backstop for
// a provider that closes without any finish_reason chunk at all.
export function createCloudStreamReducer(): {
    push(event: CloudStreamEvent): ChatChunk;
    flush(): ChatChunk | undefined;
} {
    const acc = new Map<string | number, { id?: string; name: string; args: string }>();
    let emitted = false;
    let autoIndex = 0;

    const drain = (): ToolCall[] => {
        const entries = [...acc.entries()].sort((a, b) => {
            const an = typeof a[0] === 'number' ? a[0] : 0;
            const bn = typeof b[0] === 'number' ? b[0] : 0;
            return an - bn;
        });
        const calls: ToolCall[] = [];
        for (const [, frag] of entries) {
            if (!frag.name) continue; // args without a name is unusable
            let args: Record<string, unknown> = {};
            try { args = frag.args ? JSON.parse(frag.args) : {}; } catch { /* leave empty */ }
            calls.push({
                ...(frag.id ? { id: frag.id, type: 'function' as const } : {}),
                function: { name: frag.name, arguments: args },
            });
        }
        acc.clear();
        return calls;
    };

    return {
        push(event: CloudStreamEvent): ChatChunk {
            const choice = event.choices?.[0];
            const delta = choice?.delta;

            // Accumulate tool-call fragments. Key by index when present (normal),
            // else by id, else by a running counter — so single-call providers
            // that omit index don't collapse multiple calls into one bucket.
            if (delta?.tool_calls) {
                for (const tc of delta.tool_calls) {
                    const key = tc.index ?? tc.id ?? autoIndex++;
                    const existing = acc.get(key) ?? { id: tc.id, name: '', args: '' };
                    if (tc.id) existing.id = tc.id;
                    if (tc.function?.name) existing.name += tc.function.name;
                    if (tc.function?.arguments) {
                        // The OpenAI spec streams `function.arguments` as a JSON
                        // STRING built up fragment-by-fragment. Some servers
                        // (llama.cpp post-autoparser, vLLM, and some Moonshot/
                        // Kimi deployments) instead emit a PARSED JSON OBJECT (or
                        // array) — often the whole args in one delta. String-
                        // concatenating an object yields "[object Object]", which
                        // then fails JSON.parse and silently drops every argument
                        // (the tool runs with empty args, or the turn stalls).
                        // Normalize: append strings verbatim; stringify objects.
                        const a = tc.function.arguments as unknown;
                        existing.args += typeof a === 'string' ? a : JSON.stringify(a);
                    }
                    acc.set(key, existing);
                }
            }

            // OpenRouter exposes reasoning under `reasoning`; DeepSeek-style
            // servers use `reasoning_content`.
            const thinking = delta?.reasoning ?? delta?.reasoning_content;
            const content = delta?.content;
            const finish = choice?.finish_reason;

            let toolCalls: ToolCall[] | undefined;
            if (finish != null && !emitted && acc.size > 0) {
                toolCalls = drain();
                emitted = toolCalls.length > 0;
            }

            const usage = event.usage;
            return {
                content,
                thinking,
                toolCalls,
                done: finish != null || event.usage != null,
                ...(usage && (usage.prompt_tokens || usage.completion_tokens)
                    ? { usage: { promptTokens: usage.prompt_tokens ?? 0, completionTokens: usage.completion_tokens ?? 0 } }
                    : {}),
            };
        },
        flush(): ChatChunk | undefined {
            if (emitted || acc.size === 0) return undefined;
            const calls = drain();
            return calls.length > 0 ? { toolCalls: calls, done: true } : undefined;
        },
    };
}
