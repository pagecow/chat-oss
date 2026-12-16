// Client for the user's OWN API providers ("bring your own key"). When a custom
// model (userkey::…) is the active model, streamChat() delegates here instead of
// to the local daemon or the cloud proxy.
//
// The actual HTTP request is proxied through Rust (custom_chat_stream) to dodge
// webview CORS — Rust re-emits the raw SSE bytes as `custom-chat://…` events. This
// module reassembles those bytes, parses the OpenAI chat-completions SSE stream,
// and yields the same ChatChunk shape streamChat() yields for every other path.
// The SSE/delta parsing mirrors streamCloudChat() in ./cloud (kept separate on
// purpose — cloud.ts is owned by the concurrent Models work).

import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { resolveCustomModel, endpointUrl, isPrivateHostUrl } from './apiKeys';
import { ollamaTurnsToOpenAI } from './cloudMessages';
import { createCloudStreamReducer } from './cloudStreamReducer';
import type { ChatChunk, ChatTurn, ThinkLevel, ToolDefinition } from './ollama';

// Thrown when a custom-provider request fails (misconfigured model, bad key,
// unreachable endpoint, HTTP error). The chat engines surface `.message`.
export class CustomChatError extends Error {
    constructor(message: string) {
        super(message);
        this.name = 'CustomChatError';
    }
}

export interface StreamCustomChatOptions {
    model: string; // the namespaced userkey:: id
    messages: ChatTurn[];
    tools?: ToolDefinition[];
    temperature?: number;
    // The reasoning-effort choice from the conversation/app default. BYOK
    // providers are OpenAI-compatible but differ in HOW they accept it: Kimi K3
    // uses the top-level `reasoning_effort` field ("low"/"high"/"max"), OpenAI
    // uses `reasoning.effort`, DeepSeek uses `thinking`, etc. We forward the
    // common Kimi/Moonshot form (`reasoning_effort`) since that's the flagship
    // BYOK use case; providers that don't recognize it ignore unknown fields
    // per the OpenAI spec. `false`/`undefined` → omit (let the provider default).
    think?: boolean | ThinkLevel;
    signal?: AbortSignal;
}

// Map a ChatOSS ThinkLevel (or `false`) to the `reasoning_effort` value Kimi/
// Moonshot accepts. Kimi K3 supports "low"/"high"/"max" (no "medium"); map the
// in-between "medium" to "high" (closest real level) so the user's default
// effort still reaches the model. `false` → undefined (omit; can't disable K3
// reasoning, so let the provider default apply rather than erroring).
const reasoningEffortFromThink = (think: boolean | ThinkLevel | undefined): string | undefined => {
    if (think === false || think === undefined) return undefined;
    if (think === true) return 'high'; // a bare boolean "on" → a sane mid effort
    if (think === 'medium') return 'high'; // Kimi has no "medium"; "high" is closest
    return think; // 'low' | 'high' | 'max' pass through
};

const genReqId = (): string => {
    const uuid = globalThis.crypto?.randomUUID?.();
    return uuid ?? `req-${Date.now().toString(36)}-${Math.floor(Math.random() * 1e9).toString(36)}`;
};

const base64ToBytes = (b64: string): Uint8Array => {
    const binary = atob(b64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
    return bytes;
};

export async function* streamCustomChat(options: StreamCustomChatOptions): AsyncGenerator<ChatChunk> {
    const resolved = await resolveCustomModel(options.model);
    if (!resolved) {
        throw new CustomChatError(
            'This model’s provider is no longer configured. Open Settings → Local Servers (local) or Settings → API Keys, or pick another model.',
        );
    }
    const { provider, model } = resolved;
    const settingsSection = provider.local ? 'Settings → Local Servers' : 'Settings → API Keys';
    // Local servers (KoboldCPP, LM Studio, …) are typically keyless — only
    // non-local providers require an API key.
    if (!provider.baseUrl || (!provider.apiKey && !provider.local)) {
        throw new CustomChatError(
            `“${provider.label || (provider.local ? 'Your local server' : 'Your API key')}” is missing a ${
                provider.baseUrl ? 'key' : 'base URL'
            }. Fix it in ${settingsSection}.`,
        );
    }
    // A free local provider must STAY local: re-validate the host at request
    // time so a hand-edited store file can't turn the free path into a proxy
    // for arbitrary cloud endpoints (Settings enforces the same rule on entry).
    if (provider.local && !isPrivateHostUrl(provider.baseUrl)) {
        throw new CustomChatError(
            `“${provider.label || 'Your local server'}” points at a non-local address. Local servers must be on localhost or your private network; use Settings → API Keys for remote providers.`,
        );
    }

    const reqId = genReqId();
    const url = endpointUrl(provider.baseUrl);
    // The engines build history in Ollama's /api/chat shape, where a tool call's
    // `function.arguments` is a PARSED object and tool results carry `tool_name`.
    // OpenAI-compatible providers (Kimi/Moonshot, OpenAI, …) require
    // `arguments` as a JSON STRING and tool results as {role:'tool',
    // tool_call_id}. Run every request through ollamaTurnsToOpenAI — the exact
    // boundary the cloud path (lib/cloud.ts) already uses — so the history we
    // send matches the OpenAI chat-completions protocol the endpoint implements.
    const reasoningEffort = reasoningEffortFromThink(options.think);
    const body: Record<string, unknown> = {
        model,
        messages: ollamaTurnsToOpenAI(options.messages),
        stream: true,
        ...(options.tools && options.tools.length ? { tools: options.tools } : {}),
        ...(options.temperature !== undefined ? { temperature: options.temperature } : {}),
        // Forward the user's effort choice as Kimi/Moonshot's native
        // `reasoning_effort` ("low"/"high"/"max"). Without this Kimi K3 always
        // reasons at its default "max" — very long — and the effort the user
        // picked was silently ignored because this field was never sent.
        // Providers that don't recognize the field ignore it per the OpenAI spec.
        ...(reasoningEffort ? { reasoning_effort: reasoningEffort } : {}),
    };

    // ── Event → async-generator bridge ────────────────────────────────────────
    // Rust emits base64 body chunks (data), then exactly one end OR err. We buffer
    // decoded text and wake the generator loop as events arrive.
    const decoder = new TextDecoder();
    const pending: string[] = []; // decoded text pieces waiting to be parsed
    let ended = false;
    let errorMessage: string | null = null;
    let wake: (() => void) | null = null;
    const signalReady = () => {
        if (wake) {
            const fn = wake;
            wake = null;
            fn();
        }
    };

    const unlistenData = await listen<string>(`custom-chat://data/${reqId}`, (event) => {
        pending.push(decoder.decode(base64ToBytes(event.payload), { stream: true }));
        signalReady();
    });
    const unlistenEnd = await listen(`custom-chat://end/${reqId}`, () => {
        ended = true;
        signalReady();
    });
    const unlistenErr = await listen<string>(`custom-chat://err/${reqId}`, (event) => {
        errorMessage = event.payload || 'The request failed.';
        ended = true;
        signalReady();
    });

    let aborted = false;
    const onAbort = () => {
        aborted = true;
        void invoke('custom_chat_cancel', { reqId }).catch(() => {});
        signalReady();
    };
    if (options.signal) {
        if (options.signal.aborted) onAbort();
        else options.signal.addEventListener('abort', onAbort);
    }

    // Kick off the streaming request. Completion/failure arrives via events; a
    // rejected invoke (command threw before emitting) is folded in as an error.
    void invoke('custom_chat_stream', { req: { reqId, url, apiKey: provider.apiKey, body } }).catch((err) => {
        if (errorMessage == null) errorMessage = err instanceof Error ? err.message : String(err);
        ended = true;
        signalReady();
    });

    // ── SSE parse state ────────────────────────────────────────────────────────
    // Tool calls stream as FRAGMENTS across many deltas ({index, id?,
    // function:{name?, arguments?}}). Merge them with the SAME shared reducer
    // the cloud path uses (createCloudStreamReducer): it emits the merged list
    // on ANY finish_reason — not just 'tool_calls'. GLM-family servers (Kimi/
    // Moonshot among them) end a tool-call turn with finish_reason 'stop' (or on
    // a separate choices:[] usage chunk); gating on 'tool_calls' alone silently
    // drops the calls → the model "narrates but never acts." flush() is the
    // end-of-stream backstop for a provider that closes with no finish chunk.
    let buffer = '';
    const reducer = createCloudStreamReducer();

    const parseLines = function* (flush: boolean): Generator<ChatChunk> {
        const segments = buffer.split('\n');
        buffer = flush ? '' : segments.pop() ?? '';
        for (const raw of segments) {
            const line = raw.trim();
            if (!line.startsWith('data:')) continue;
            const payload = line.slice(5).trim();
            if (!payload || payload === '[DONE]') continue;
            let event: Record<string, unknown>;
            try {
                event = JSON.parse(payload) as Record<string, unknown>;
            } catch {
                continue; // partial JSON across a chunk boundary — next read completes it
            }
            yield reducer.push(event as unknown as Parameters<typeof reducer.push>[0]);
        }
    };

    try {
        while (true) {
            if (aborted) {
                const abortError = new Error('Aborted');
                abortError.name = 'AbortError';
                throw abortError;
            }
            if (pending.length === 0 && !ended) {
                await new Promise<void>((resolve) => {
                    wake = resolve;
                });
                continue;
            }
            while (pending.length) buffer += pending.shift();
            yield* parseLines(false);
            if (ended) {
                if (errorMessage != null) throw new CustomChatError(errorMessage);
                // Flush any trailing buffered line at clean EOF.
                yield* parseLines(true);
                // Emit any tool calls a provider finished by simply closing the
                // connection (no finish_reason chunk) — the reducer's backstop.
                const flushed = reducer.flush();
                if (flushed) yield flushed;
                return;
            }
        }
    } finally {
        unlistenData();
        unlistenEnd();
        unlistenErr();
        options.signal?.removeEventListener('abort', onAbort);
    }
}
