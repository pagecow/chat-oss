// Ollama Cloud — NATIVE access to ollama.com's cloud models (the `:cloud` tags
// like "glm-5.2:cloud", "gpt-oss:120b-cloud"), as distinct from the ChatOSS
// OpenRouter proxy (lib/cloud.ts) and the user's OpenAI-compatible BYO keys
// (lib/apiKeys.ts + lib/customChat.ts).
//
// There are TWO ways a cloud `:cloud` model reaches Ollama's cloud. Both are FREE
// in ChatOSS (open source since v1.38.0): no ChatOSS account or plan is checked
// — only the user's own Ollama account matters. (The ChatOSS Cloud / OpenRouter
// proxy in lib/cloud.ts is the one remaining paid path.)
//   1. AUTOMATIC — the user is signed into the Ollama desktop app (`ollama signin`).
//      The LOCAL daemon (http://localhost:11434) then proxies `:cloud` models to
//      the signed-in account transparently. No key here; ChatOSS just talks to the
//      daemon (the normal local /api/chat path). Nothing in THIS file is needed.
//   2. MANUAL KEY — the user pastes an Ollama API key (Settings → API Keys →
//      Ollama Cloud). ChatOSS then talks to ollama.com DIRECTLY with that key,
//      which works even when the desktop app isn't signed in / not running. The
//      request is proxied through Rust (custom_chat_stream — a format-agnostic
//      byte-pipe) to dodge webview CORS, and the NATIVE Ollama NDJSON response is
//      parsed here into the same ChatChunk shape streamChat() yields for locals.
//
// The manual-key path deliberately reuses the existing `custom_chat_stream` /
// `custom_chat_cancel` Rust commands (they POST to an arbitrary URL with a Bearer
// key and re-emit raw bytes — they don't care whether the body/stream is OpenAI
// SSE or Ollama NDJSON). Listing the account's cloud models with the key uses the
// small `ollama_cloud_list` Rust command (an authenticated GET of /api/tags).

import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { readAppData, writeAppData, hasDesktopBridge } from './desktop';
import type { ChatChunk, ChatTurn, OllamaModel, ThinkLevel, ToolCall, ToolDefinition } from './ollama';

// Native Ollama cloud API root. The daemon path uses localhost; the manual-key
// path talks to this host directly (through Rust).
export const OLLAMA_CLOUD_BASE = 'https://ollama.com';

// A model name is an Ollama CLOUD tag if it ends in ":cloud" / "-cloud"
// ("glm-5.2:cloud", "gpt-oss:120b-cloud"). This is the OLD isCloudModelName
// semantics MINUS the OpenRouter "vendor/model" form — used to split routing so
// `:cloud` models go native (daemon or key) while OpenRouter ids go to the proxy.
export const isOllamaCloudModel = (name: string): boolean => /[:-]cloud$/i.test((name || '').trim());

// ── Manual API key storage ───────────────────────────────────────────────────
// A secret, so it persists to the app-data file (Rust bridge), NOT localStorage
// (any webview script could read that) — mirrors lib/apiKeys.ts. Browser preview
// falls back to localStorage so the Settings UI is still testable.

const FILE = 'ollama-cloud.json';
const LOCAL_STORAGE_KEY = 'chatoss.ollamaCloudKey.v1';

interface OllamaCloudConfig {
    apiKey: string;
}

let cachedKey = '';

const readRaw = async (): Promise<string | null> =>
    hasDesktopBridge() ? readAppData(FILE) : localStorage.getItem(LOCAL_STORAGE_KEY);

const writeRaw = async (content: string): Promise<void> => {
    if (hasDesktopBridge()) await writeAppData(FILE, content);
    else localStorage.setItem(LOCAL_STORAGE_KEY, content);
};

export const loadOllamaCloudKey = async (): Promise<string> => {
    try {
        const raw = await readRaw();
        if (!raw) {
            cachedKey = '';
            return '';
        }
        const parsed = JSON.parse(raw) as Partial<OllamaCloudConfig>;
        cachedKey = typeof parsed.apiKey === 'string' ? parsed.apiKey.trim() : '';
    } catch {
        cachedKey = '';
    }
    return cachedKey;
};

// Synchronous snapshot for callers that can't await (streamChat's routing branch).
// Empty until loadOllamaCloudKey() has resolved once (warmed at module load below).
export const getOllamaCloudKeySync = (): string => cachedKey;

const CHANGE_EVENT = 'chatoss:ollama-cloud-key-changed';

const notifyChange = (): void => {
    try {
        window.dispatchEvent(new Event(CHANGE_EVENT));
    } catch {
        // no window (SSR/test) — nothing to notify
    }
};

export const onOllamaCloudKeyChanged = (cb: () => void): (() => void) => {
    window.addEventListener(CHANGE_EVENT, cb);
    return () => window.removeEventListener(CHANGE_EVENT, cb);
};

export const saveOllamaCloudKey = async (key: string): Promise<void> => {
    cachedKey = (key || '').trim();
    await writeRaw(JSON.stringify({ apiKey: cachedKey } satisfies OllamaCloudConfig));
    notifyChange();
};

// Warm the cache at startup so getOllamaCloudKeySync() has data without an await.
void loadOllamaCloudKey();

// ── Listing the account's cloud models via the manual key ─────────────────────
// GET {OLLAMA_CLOUD_BASE}/api/tags with the Bearer key (through Rust, for CORS).
// Returns the account's cloud (`:cloud`) models flagged isCloud so the picker and
// context resolver treat them like the daemon-served ones. [] when no key / error.
// Context length isn't in /api/tags; modelContext.ts resolves it lazily elsewhere.
export async function listOllamaCloudModels(): Promise<OllamaModel[]> {
    const key = getOllamaCloudKeySync();
    if (!key || !hasDesktopBridge()) return [];
    try {
        const raw = await invoke<string>('ollama_cloud_list', { baseUrl: OLLAMA_CLOUD_BASE, apiKey: key });
        const data = JSON.parse(raw) as { models?: { name?: string; model?: string }[] };
        const seen = new Set<string>();
        const out: OllamaModel[] = [];
        for (const entry of data.models ?? []) {
            const name = (entry.name || entry.model || '').trim();
            if (!name || seen.has(name) || !isOllamaCloudModel(name)) continue;
            seen.add(name);
            out.push({ name, isCloud: true });
        }
        return out;
    } catch {
        return [];
    }
}

// ── Native chat streaming via the manual key ──────────────────────────────────
// POST {OLLAMA_CLOUD_BASE}/api/chat with the Bearer key (through custom_chat_stream)
// and parse the NATIVE Ollama NDJSON stream into ChatChunks — the exact shape
// streamChat() yields for local daemon models (message.content/thinking/tool_calls,
// done, prompt_eval_count/eval_count). Cancellation reuses custom_chat_cancel.

export class OllamaCloudError extends Error {
    constructor(message: string) {
        super(message);
        this.name = 'OllamaCloudError';
    }
}

export interface StreamOllamaCloudOptions {
    model: string;
    messages: ChatTurn[];
    tools?: ToolDefinition[];
    think?: boolean | ThinkLevel;
    numCtx?: number;
    keepAlive?: string;
    signal?: AbortSignal;
}

const genReqId = (): string => {
    const uuid = globalThis.crypto?.randomUUID?.();
    return uuid ?? `oc-${Date.now().toString(36)}-${Math.floor(Math.random() * 1e9).toString(36)}`;
};

const base64ToBytes = (b64: string): Uint8Array => {
    const binary = atob(b64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
    return bytes;
};

export async function* streamOllamaCloudChat(options: StreamOllamaCloudOptions): AsyncGenerator<ChatChunk> {
    const key = getOllamaCloudKeySync();
    if (!key) {
        throw new OllamaCloudError('No Ollama API key is configured. Add one in Settings → API Keys → Ollama Cloud.');
    }

    const reqId = genReqId();
    const url = `${OLLAMA_CLOUD_BASE}/api/chat`;
    const body: Record<string, unknown> = {
        model: options.model,
        messages: options.messages,
        stream: true,
        ...(options.think !== undefined ? { think: options.think } : {}),
        ...(options.tools && options.tools.length ? { tools: options.tools } : {}),
        ...(options.keepAlive ? { keep_alive: options.keepAlive } : {}),
        ...(options.numCtx ? { options: { num_ctx: options.numCtx } } : {}),
    };

    // Event → async-generator bridge (mirrors lib/customChat.ts). Rust emits base64
    // body chunks, then exactly one end OR err.
    const decoder = new TextDecoder();
    const pending: string[] = [];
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

    void invoke('custom_chat_stream', { req: { reqId, url, apiKey: key, body } }).catch((err) => {
        if (errorMessage == null) errorMessage = err instanceof Error ? err.message : String(err);
        ended = true;
        signalReady();
    });

    // NDJSON parse: each complete line is one Ollama chat event. A line split
    // across byte chunks stays buffered until the newline arrives.
    let buffer = '';
    const parseLines = function* (flush: boolean): Generator<ChatChunk> {
        const segments = buffer.split('\n');
        buffer = flush ? '' : segments.pop() ?? '';
        for (const raw of segments) {
            const line = raw.trim();
            if (!line) continue;
            let event: Record<string, unknown>;
            try {
                event = JSON.parse(line) as Record<string, unknown>;
            } catch {
                continue; // partial/garbled line — skip
            }
            // Mid-stream {"error": …} events (Ollama surfaces failures this way).
            if (typeof event.error === 'string' && event.error) {
                throw new OllamaCloudError(event.error);
            }
            const message = event.message as
                | { content?: string; thinking?: string; tool_calls?: ToolCall[] }
                | undefined;
            const promptTokens = typeof event.prompt_eval_count === 'number' ? event.prompt_eval_count : 0;
            const completionTokens = typeof event.eval_count === 'number' ? event.eval_count : 0;
            yield {
                content: message?.content,
                thinking: message?.thinking,
                toolCalls: message?.tool_calls,
                done: event.done === true,
                ...(event.done === true && (promptTokens > 0 || completionTokens > 0)
                    ? { usage: { promptTokens, completionTokens } }
                    : {}),
            };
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
                if (errorMessage != null) throw new OllamaCloudError(errorMessage);
                yield* parseLines(true);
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
