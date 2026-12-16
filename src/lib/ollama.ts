// Client for the local Ollama daemon. Every chat turn and model-management
// action goes through Ollama's HTTP API (default port 11434), mirroring the way
// the Ollama desktop app talks to the same backend.
//
// Cloud models (OpenRouter via the web app proxy) are routed through
// streamCloudChat in ./cloud — see the branch in streamChat(). cloud.ts imports
// only TYPES from this module (erased at compile time), so there's no runtime
// circular dependency.
import { streamCloudChat, isCloudModel, isBannedModel, getCloudModelGate, CloudProxyError } from './cloud';
// The user's own API-key models (Settings → API Keys) route to their provider's
// endpoint via Rust, NOT the local daemon or the cloud proxy. Type-only + a
// runtime branch below; apiKeys/customChat import only TYPES from here, so no cycle.
import { streamCustomChat } from './customChat';
import { isCustomModelName } from './apiKeys';
// Ollama Cloud (`:cloud` tags) routes NATIVELY — either the signed-in local daemon
// or, when a manual Ollama key is set, straight to ollama.com (Rust byte-pipe).
// ollamaCloud imports only TYPES from here, so no runtime cycle.
import { isOllamaCloudModel, getOllamaCloudKeySync, streamOllamaCloudChat } from './ollamaCloud';
// Degenerate-output detection (repeated-token loop abort). A dependency-free
// module (type-only ChatChunk import) wrapped around every streaming path below
// so a model stuck repeating "thr thr thr…" is aborted instead of streaming
// until the usage limit burns the user's quota. Re-exported below for consumers
// (the Code engine's catch) and for unit tests.
import { StreamDegeneratedError, withDegenerateDetection, isModelOverloadedMessage } from './degenerateDetect';
// Pure probe-result → status decision (see ollamaDetection.ts). Dependency-free;
// parseOllamaVersion verifies a /api/version body is really Ollama's.
import { parseOllamaVersion } from './ollamaDetection';

const DEFAULT_HOST = 'http://localhost:11434';
let ollamaHost = DEFAULT_HOST;

// Accepts "localhost:11434", "http://host:port", etc. and normalizes to a URL
// with a scheme and no trailing slash.
export const normalizeHost = (value: string): string => {
    const trimmed = (value || '').trim().replace(/\/+$/, '');
    if (!trimmed) return DEFAULT_HOST;
    return /^https?:\/\//i.test(trimmed) ? trimmed : `http://${trimmed}`;
};

export const getOllamaHost = (): string => ollamaHost;

export const setOllamaHost = (value: string): void => {
    ollamaHost = normalizeHost(value);
};

// Probe a host's /api/version endpoint and verify the response is ACTUALLY
// Ollama's (its JSON carries a `version` string). Returns the version string,
// or null when the host is unreachable, times out, or answers with anything
// that isn't Ollama's version payload — a 2xx from some other service on the
// port must never count as "Ollama is running".
export const probeOllamaVersion = async (value: string, timeoutMs = 1500): Promise<string | null> => {
    const host = normalizeHost(value);
    try {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), timeoutMs);
        const response = await fetch(`${host}/api/version`, { signal: controller.signal });
        clearTimeout(timer);
        if (!response.ok) return null;
        const body = await response.text();
        return parseOllamaVersion(body);
    } catch {
        return null;
    }
};

// Quick reachability probe for a candidate host. Hits /api/version (cheap) with
// a short timeout and verifies the responder is Ollama; does not change the
// active host.
export const pingHost = async (value: string, timeoutMs = 1500): Promise<boolean> => {
    return (await probeOllamaVersion(value, timeoutMs)) !== null;
};

export interface OllamaModel {
    name: string;
    size?: number;
    capabilities?: string[];
    quantization?: string;
    parameterSize?: string;
    modifiedAt?: string;
    format?: string; // "gguf" (llama.cpp) or "safetensors" (MLX, on Apple Silicon)
    contextLength?: number | null; // trained context window (tokens), from /api/show
    // Reasoning effort levels this thinking model accepts, plus the UI default —
    // derived from the model's family via /api/show (see getModelInfo). Absent on
    // non-thinking models.
    thinkLevels?: ThinkLevel[];
    thinkDefault?: ThinkLevel;
    // The GGUF basename with original casing (e.g. "GLM-5.2") from
    // general.basename — the best user-facing name Ollama exposes. Used for the
    // trigger label; absent when the model didn't carry one.
    basename?: string;
    // Runs in Ollama's cloud (for a signed-in account) rather than on this
    // machine. Set for entries from fetchCloudModels and for pulled cloud
    // manifests ("glm-5.2:cloud") found in /api/tags.
    isCloud?: boolean;
}

// A model name is "cloud" if it's EITHER:
//   - An Ollama cloud tag/suffix: "glm-5.2:cloud", "gpt-oss:120b-cloud" (the
//     legacy Ollama-cloud path, still flagged in /api/tags for pulled manifests).
//   - An OpenRouter model id from the web app's cloud catalog: it contains a "/"
//     (e.g. "anthropic/claude-3.5-sonnet") and no ":" — Ollama tags use "family:tag",
//     so a "/" with no ":" is a strong OpenRouter-id signal. (The curated catalog
//     in lib/cloud.ts also matches these via isCloudModel().)
// Cloud models route through the web app's /api/chat proxy (see streamChat);
// local Ollama models (family:tag, no cloud suffix) always use the daemon.
export const isCloudModelName = (name: string): boolean => {
    const trimmed = (name || '').trim();
    if (!trimmed) return false;
    if (/[:-]cloud$/i.test(trimmed)) return true;
    // OpenRouter id: has a "/" and no ":" (Ollama tags are "a:b", never "a/b").
    return trimmed.includes('/') && !trimmed.includes(':');
};

// A friendly, model-aware suffix appended to a server-reported error so the user
// knows a cloud model is having issues (overloaded / unavailable / rate-limited)
// and is nudged toward another model. Cloud models are reached through the daemon
// proxy and can fail independently of the local daemon or any local model, so a
// generic "Ollama is down" message is misleading here.
export const cloudModelErrorHint = (modelName: string): string => {
    if (!isCloudModelName(modelName)) return '';
    return (
        '\n\n_This cloud model is having trouble right now. ' +
        'Try sending again, or pick a different model from the model picker (cloud or local) and retry._'
    );
};

// Ollama serves "-mlx" models from safetensors weights via its MLX runner on
// Apple Silicon. That runner does not currently process images, so vision may
// not work on these models even when they advertise the "vision" capability
// (e.g. qwen3.6:35b-mlx). Detect them so the UI can show a warning note
// (MLX_IMAGE_WARNING) — the app still allows image attach and sends the pixels
// anyway, since Ollama may fix this in the future.
export const isMlxModel = (model?: Pick<OllamaModel, 'name' | 'format'> | null): boolean => {
    if (!model) return false;
    return model.name.toLowerCase().includes('mlx') || model.format === 'safetensors';
};

export interface PullState {
    status: string;
    percent: number | null;
    completed?: number;
    total?: number;
    error?: string;
}

// A tool call the model emitted, in Ollama's /api/chat shape: a named function
// with already-parsed JSON arguments (Ollama parses them server-side, unlike the
// raw-string arguments some other chat APIs return).
export interface ToolCall {
    // OpenAI/OpenRouter assign each call an id; tool results must reference it.
    // Ollama does not always provide one, so cloud preserves it when present and
    // the conversion boundary synthesizes a stable fallback when absent.
    id?: string;
    type?: 'function';
    function: {
        name: string;
        arguments: Record<string, unknown>;
    };
}

// A tool we advertise to the model, in Ollama's (OpenAI-compatible) function
// format. Callers build these and hand them to streamChat via `tools`.
export interface ToolDefinition {
    type: 'function';
    function: {
        name: string;
        description: string;
        parameters: {
            type: 'object';
            properties: Record<string, unknown>;
            required?: string[];
        };
    };
}

export interface ChatTurn {
    role: 'system' | 'user' | 'assistant' | 'tool';
    content: string;
    images?: string[]; // base64-encoded (no data-URL prefix), for vision models
    // Set on assistant turns that requested tools; echoed back into the next
    // request so the model sees the calls it made.
    tool_calls?: ToolCall[];
    // Set on tool-result turns (role: 'tool') to name the tool that produced the
    // content, per Ollama's tool schema.
    tool_name?: string;
    // Reasoning trace produced by a thinking-mode model in this turn. Replayed
    // as `reasoning_content` on the wire for DeepSeek/OpenRouter (see
    // cloudMessages.ts); ignored by local Ollama. DeepSeek thinking-mode rejects
    // multi-turn tool-calling requests unless every assistant turn that carries
    // tool_calls also includes reasoning_content — omitting it causes a 400
    // "Server tool request failed" from OpenRouter.
    thinking?: string;
}

export interface ChatChunk {
    content?: string;
    thinking?: string;
    // Tool calls arrive complete in a single chunk (Ollama doesn't stream their
    // arguments token-by-token); absent on plain content chunks.
    toolCalls?: ToolCall[];
    done?: boolean;
    // Present on the final chunk when Ollama reports eval counts (prompt + completion,
    // including reasoning tokens on thinking models).
    usage?: { promptTokens: number; completionTokens: number };
}

interface RawTag {
    name: string;
    size?: number;
    capabilities?: string[];
    modified_at?: string;
    details?: {
        quantization_level?: string;
        parameter_size?: string;
        format?: string;
    };
}

const jsonHeaders = { 'Content-Type': 'application/json' };

// Stream newline-delimited JSON from a fetch Response body, yielding one parsed
// object per line. Ollama uses NDJSON for every streaming endpoint.
async function* streamNdjson(body: ReadableStream<Uint8Array>): AsyncGenerator<Record<string, unknown>> {
    const reader = body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';

    try {
        while (true) {
            const { done, value } = await reader.read();
            if (done) break;

            buffer += decoder.decode(value, { stream: true });
            const lines = buffer.split('\n');
            buffer = lines.pop() ?? '';

            for (const line of lines) {
                if (!line.trim()) continue;
                yield JSON.parse(line) as Record<string, unknown>;
            }
        }

        if (buffer.trim()) {
            yield JSON.parse(buffer) as Record<string, unknown>;
        }
    } finally {
        reader.releaseLock();
    }
}

export async function listModels(signal?: AbortSignal): Promise<OllamaModel[]> {
    const response = await fetch(`${ollamaHost}/api/tags`, { signal });
    if (!response.ok) throw new Error(`Ollama returned ${response.status}`);

    const data = (await response.json()) as { models?: RawTag[] };
    return (data.models ?? [])
        .filter((model) => Boolean(model.name))
        .map((model) => ({
            name: model.name,
            size: model.size,
            capabilities: model.capabilities,
            quantization: model.details?.quantization_level || undefined,
            parameterSize: model.details?.parameter_size || undefined,
            modifiedAt: model.modified_at,
            format: model.details?.format || undefined,
            // A pulled Ollama Cloud manifest ("glm-5.2:cloud") is flagged so the
            // picker groups + gates it like any other cloud model. Previously these
            // were filtered out entirely (they'd have hit the OpenRouter proxy and
            // errored); now `:cloud` routes natively, so surfacing them is correct.
            ...(isOllamaCloudModel(model.name) ? { isCloud: true } : {}),
        }));
}

export async function deleteModel(name: string): Promise<void> {
    const response = await fetch(`${ollamaHost}/api/delete`, {
        method: 'DELETE',
        headers: jsonHeaders,
        // Newer Ollama uses "model"; older builds expect "name". Send both.
        body: JSON.stringify({ model: name, name }),
    });
    if (!response.ok) {
        const detail = await response.text().catch(() => '');
        throw new Error(`Ollama returned ${response.status}${detail ? `: ${detail}` : ''}`);
    }
}

// Delete via Ollama's registry. Cloud models that only live in the recommendations
// catalog have no manifest yet — pull creates the tiny stub, then delete removes it
// (same as `ollama rm` in the Ollama app).
export async function deleteModelIncludingCloud(name: string, signal?: AbortSignal): Promise<void> {
    try {
        await deleteModel(name);
        return;
    } catch (err) {
        if (!isCloudModelName(name) || !/not found/i.test((err as Error).message)) throw err;
    }

    const response = await fetch(`${ollamaHost}/api/pull`, {
        method: 'POST',
        headers: jsonHeaders,
        signal,
        body: JSON.stringify({ model: name, stream: false }),
    });
    if (!response.ok) {
        const detail = await response.text().catch(() => '');
        throw new Error(`Ollama returned ${response.status}${detail ? `: ${detail}` : ''}`);
    }

    await deleteModel(name);
}

// Pull a model, yielding download progress as it streams. The generator
// finishes when Ollama reports success or an error.
export async function* pullModel(name: string, signal?: AbortSignal): AsyncGenerator<PullState> {
    const response = await fetch(`${ollamaHost}/api/pull`, {
        method: 'POST',
        headers: jsonHeaders,
        signal,
        body: JSON.stringify({ model: name, stream: true }),
    });
    if (!response.ok || !response.body) throw new Error(`Ollama returned ${response.status}`);

    for await (const event of streamNdjson(response.body)) {
        // Check if a Cancel was clicked while data flowed through the body
        if (signal?.aborted) break;

        if (typeof event.error === 'string') {
            yield { status: event.error, percent: null, error: event.error };
            return;
        }

        const total = typeof event.total === 'number' ? event.total : undefined;
        const completed = typeof event.completed === 'number' ? event.completed : undefined;
        const percent = total && completed !== undefined ? Math.min(100, Math.round((completed / total) * 100)) : null;
        const status = typeof event.status === 'string' ? event.status : 'pulling';

        yield { status, percent, completed, total };
    }
}

// Per-model metadata from /api/show. /api/tags is the cheap way to list models,
// but its `capabilities` field is unreliable — it can omit ones the model really
// has (e.g. gemma4:31b reports vision via /api/show but not /api/tags). So we
// treat /api/show as the source of truth for both capabilities and the context
// window. Neither changes for a given tag, so we fetch once per model and cache.
//
// Reasoning effort levels: Ollama's /api/show exposes the binary "thinking"
// capability but NOT which effort levels a model accepts or its default — that
// is family-dependent and undocumented in the response. So we derive the set
// from the model's architecture (general.architecture): gpt-oss accepts only
// low/medium/high (thinking can't be disabled), while other thinking models
// (qwen3, deepseek, …) accept low/medium/high/max. `thinkDefault` is our chosen
// sensible default to preselect in the UI ("medium"). Empty when the model
// can't think.
export type ThinkLevel = 'low' | 'medium' | 'high' | 'max';
export interface ModelShowInfo {
    capabilities?: string[];
    contextLength: number | null;
    thinkLevels?: ThinkLevel[];
    thinkDefault?: ThinkLevel;
    // The GGUF basename with the model's original casing (e.g. "GLM-5.2",
    // "Llama-3.1") from model_info["general.basename"]. The best user-facing
    // name Ollama exposes (the API has no dedicated display-name field;
    // general.name is the verbose full title). Empty when unavailable, in
    // which case callers fall back to a capitalized family name.
    basename?: string;
}
const modelInfoCache = new Map<string, ModelShowInfo>();

// Map a model's architecture/family to the effort levels Ollama accepts for it.
// gpt-oss is the known special case (no "max", thinking always on); everything
// else with the thinking capability gets the full low/medium/high/max ladder.
function thinkLevelsFor(architecture: string, canThink: boolean): ThinkLevel[] | undefined {
    if (!canThink) return undefined;
    if (architecture === 'gptoss') return ['low', 'medium', 'high'];
    return ['low', 'medium', 'high', 'max'];
}

export async function getModelInfo(name: string, signal?: AbortSignal): Promise<ModelShowInfo> {
    const cached = modelInfoCache.get(name);
    if (cached) return cached;

    try {
        const response = await fetch(`${ollamaHost}/api/show`, {
            method: 'POST',
            headers: jsonHeaders,
            signal,
            body: JSON.stringify({ model: name }),
        });
        // Don't cache transient failures — let the next call retry.
        if (!response.ok) return { capabilities: undefined, contextLength: null };

        const data = (await response.json()) as {
            capabilities?: string[];
            model_info?: Record<string, unknown>;
            details?: { family?: string; families?: string[] };
        };
        const info = data.model_info ?? {};

        // Context window lives under "<architecture>.context_length" inside
        // model_info (e.g. "gemma4.context_length"); prefer the arch-specific key,
        // then fall back to any *.context_length.
        const arch = typeof info['general.architecture'] === 'string' ? (info['general.architecture'] as string) : '';
        const key =
            (arch && `${arch}.context_length` in info ? `${arch}.context_length` : undefined) ??
            Object.keys(info).find((entry) => entry.endsWith('.context_length'));
        const value = key ? info[key] : undefined;
        const contextLength = typeof value === 'number' && value > 0 ? value : null;

        const capabilities = Array.isArray(data.capabilities) ? data.capabilities : undefined;
        const canThink = capabilities?.includes('thinking') ?? false;
        // The family also appears as details.family/families; the model_info
        // general.architecture key is the most reliable single source and matches
        // the <arch>.context_length prefix used above.
        const thinkLevels = thinkLevelsFor(arch, canThink);
        // general.basename is the GGUF basename with original casing (GLM-5.2,
        // Llama-3.1, Qwen3, …). Some custom/imported models omit it.
        const basename = typeof info['general.basename'] === 'string' ? (info['general.basename'] as string) : undefined;

        const result: ModelShowInfo = {
            capabilities,
            contextLength,
            ...(thinkLevels ? { thinkLevels, thinkDefault: 'medium' as ThinkLevel } : {}),
            ...(basename ? { basename } : {}),
        };
        modelInfoCache.set(name, result);
        return result;
    } catch {
        return { capabilities: undefined, contextLength: null };
    }
}

// Thin wrapper kept for callers that only need the context window.
export async function getModelContextLength(name: string, signal?: AbortSignal): Promise<number | null> {
    return (await getModelInfo(name, signal)).contextLength;
}

// Overlay the authoritative /api/show capabilities + context window onto a model
// list from /api/tags. Runs one (cached) /api/show per model in parallel; falls
// back to the tags-reported capabilities if /api/show can't be reached.
export async function enrichModels(models: OllamaModel[], signal?: AbortSignal): Promise<OllamaModel[]> {
    return Promise.all(
        models.map(async (model) => {
            const info = await getModelInfo(model.name, signal);
            return {
                ...model,
                capabilities: info.capabilities ?? model.capabilities,
                // Keep a value the caller already had (e.g. the cloud catalog's
                // context_length) when /api/show can't be reached.
                contextLength: info.contextLength ?? model.contextLength ?? null,
                ...(info.thinkLevels ? { thinkLevels: info.thinkLevels } : {}),
                ...(info.thinkDefault ? { thinkDefault: info.thinkDefault } : {}),
                ...(info.basename ? { basename: info.basename } : {}),
            };
        }),
    );
}

// ---------------------------------------------------------------------------
// Ollama account (cloud) support. Signing in to Ollama (`ollama signin` or the
// Ollama app) unlocks cloud models and web search. Everything below goes
// through the LOCAL daemon, which forwards requests with the signed-in
// account's credentials — ChatOSS never talks to ollama.com itself and never
// sees an API key.
// ---------------------------------------------------------------------------

export interface OllamaUser {
    name?: string;
    email?: string;
    plan?: string; // "free" | "pro" | "max", as reported by /api/me
}

// Who is signed in to the local daemon. null → not signed in, the endpoint is
// missing (older Ollama), or the daemon is unreachable — all mean "no cloud
// features", so callers need only a truthiness check.
export async function fetchOllamaUser(signal?: AbortSignal): Promise<OllamaUser | null> {
    try {
        const response = await fetch(`${ollamaHost}/api/me`, { method: 'POST', headers: jsonHeaders, signal });
        if (!response.ok) return null;
        const data = (await response.json()) as { name?: string; email?: string; plan?: string };
        return { name: data.name, email: data.email, plan: data.plan };
    } catch {
        return null;
    }
}

// Cloud models the signed-in account can run, from the same endpoint the
// Ollama app's own picker uses. They need no pull: /api/show and /api/chat
// both proxy an unpulled cloud model transparently. The catalog also carries
// local-model suggestions (with vram_bytes); only the cloud entries matter
// here. Returns [] when signed out, offline, or on older Ollama builds.
export async function fetchCloudModels(signal?: AbortSignal): Promise<OllamaModel[]> {
    try {
        const response = await fetch(`${ollamaHost}/api/experimental/model-recommendations`, { signal });
        if (!response.ok) return [];
        const data = (await response.json()) as {
            recommendations?: { model?: string; context_length?: number }[];
        };
        return (data.recommendations ?? [])
            .filter((entry): entry is { model: string; context_length?: number } =>
                typeof entry.model === 'string' && isCloudModelName(entry.model),
            )
            .map((entry) => ({
                name: entry.model,
                isCloud: true,
                contextLength:
                    typeof entry.context_length === 'number' && entry.context_length > 0
                        ? entry.context_length
                        : null,
            }));
    } catch {
        return [];
    }
}

export interface WebSearchResult {
    title?: string;
    url?: string;
    content?: string;
}

export interface WebFetchResult {
    title?: string;
    content?: string;
    links?: string[];
}

// Live web search via the local daemon's proxy (requires a signed-in account).
// Failures throw with Ollama's message so the tool loop can report them.
export async function webSearch(query: string, maxResults = 5, signal?: AbortSignal): Promise<WebSearchResult[]> {
    const response = await fetch(`${ollamaHost}/api/experimental/web_search`, {
        method: 'POST',
        headers: jsonHeaders,
        signal,
        body: JSON.stringify({ query, max_results: maxResults }),
    });
    if (!response.ok) {
        const detail = await response.text().catch(() => '');
        throw new Error(`Web search failed (${response.status})${detail ? `: ${detail.slice(0, 200)}` : ''}`);
    }
    const data = (await response.json()) as { results?: WebSearchResult[] };
    return data.results ?? [];
}

// Fetch one page's readable text via the same proxy.
export async function webFetch(url: string, signal?: AbortSignal): Promise<WebFetchResult> {
    const response = await fetch(`${ollamaHost}/api/experimental/web_fetch`, {
        method: 'POST',
        headers: jsonHeaders,
        signal,
        body: JSON.stringify({ url }),
    });
    if (!response.ok) {
        const detail = await response.text().catch(() => '');
        throw new Error(`Web fetch failed (${response.status})${detail ? `: ${detail.slice(0, 200)}` : ''}`);
    }
    return (await response.json()) as WebFetchResult;
}

// Thrown when a streaming chat request fails. `preStream` tells the two cases apart:
// true  → it failed before any bytes arrived (Ollama unreachable or a bad request) —
//         safe to retry, and the right time to suggest `ollama serve`.
// false → it dropped mid-stream (the connection died while the model was already
//         responding; in WKWebView this surfaces as "Load failed"). Ollama is up —
//         the long request merely dropped — so retrying usually just works.
export class StreamInterruptedError extends Error {
    constructor(
        message: string,
        public readonly preStream: boolean,
        // True when Ollama itself answered (an HTTP error status or an in-stream
        // {"error": …} event) — the daemon is UP and the message is its own
        // (e.g. a cloud model reporting "temporarily overloaded"). Callers should
        // show that message verbatim and NOT advise starting `ollama serve` or
        // mark the connection offline.
        public readonly serverResponded: boolean = false,
    ) {
        super(message);
        this.name = 'StreamInterruptedError';
    }
}

// Thrown when the model reports it is OVERLOADED — an HTTP 503, or an in-stream
// {"error":"…temporarily overloaded…"} event. Distinct from a plain
// StreamInterruptedError so the streaming layer can treat it as a HARD failure:
// the engine's mid-stream retry path only re-streams StreamInterruptedError with
// `preStream === false`, and this class sets `preStream = true` so a 503 is
// NEVER retried — retrying hits the same overloaded model (or lets it stream
// incoherent tokens) and burns the user's quota for nothing. `serverResponded =
// true` keeps every engine on the "show verbatim, the daemon is up" branch, so
// the user sees the real reason with no misleading `ollama serve` advice.
//
// Subclasses StreamInterruptedError (not Error) on purpose so every engine's
// existing `err instanceof StreamInterruptedError` branches still catch it —
// both the retry gate (which skips it, because preStream is true) and the
// outer catch (which shows it verbatim because serverResponded is true). No
// engine edits are needed to surface it correctly.
export class ModelOverloadedError extends StreamInterruptedError {
    constructor(detail: string) {
        super(
            `Model overloaded (503) — sub-agent stopped to preserve quota.${detail ? ` Server message: "${detail}"` : ''}`,
            true, // preStream → NOT retried by the engine's mid-stream retry path.
            true, // serverResponded → daemon answered; show verbatim, no `ollama serve`.
        );
        this.name = 'ModelOverloadedError';
    }
}

// Re-exported so consumers import stream errors from this module (./ollama) the
// way they already import StreamInterruptedError, and so unit tests can reach
// detectDegenerateOutput without loading the cloud/custom-chat graph.
export { StreamDegeneratedError, detectDegenerateOutput, detectIncoherentOutput, isModelOverloadedMessage } from './degenerateDetect';

// Stream a chat completion. Reasoning tokens (for models that support thinking)
// arrive separately from answer tokens, so they are yielded as distinct fields.
export async function* streamChat(
    options: {
        model: string;
        messages: ChatTurn[];
        think?: boolean | ThinkLevel;
        numCtx?: number;
        tools?: ToolDefinition[];
        keepAlive?: string;
        // ── Cloud (OpenRouter via the web app proxy) ──────────────────────────
        // When the model is a CLOUD model (isCloudModelName → true), streamChat
        // delegates to streamCloudChat() in ./cloud, which posts to {webUrl}/api/chat
        // instead of the local daemon. These two options are only read on that path:
        //   appTag    — which section made the request (sent as x-chatoss-app)
        //   webSearch — whether server-side web search is on (x-chatoss-web-search)
        //   toolChoice — optionally force a real tool call on corrective retries
        // Local Ollama models ignore both and never touch the proxy.
        appTag?: 'chat' | 'kanban' | 'code' | 'desktop';
        webSearch?: boolean;
        toolChoice?: 'auto' | 'required' | 'none';
    },
    signal?: AbortSignal,
): AsyncGenerator<ChatChunk> {
    // 🔴 Banned models (xAI and any other creator on the denylist) can never run
    // in ChatOSS — by owner decision they are refused at the runtime choke point
    // too, not just hidden from the UI. This catches a banned id that slipped
    // through (a stale saved model, a hand-edited conversation, …) and surfaces a
    // clear error instead of silently calling the provider. Thrown so every
    // engine's existing stream-catch handler renders the message verbatim.
    if (isBannedModel(options.model)) {
        throw new Error(`Model "${options.model}" is not available on ChatOSS.`);
    }
    // The user's OWN API-key models (Settings → API Keys) route straight to their
    // provider's OpenAI-compatible endpoint (proxied through Rust), with the user's
    // key — never the local daemon or the cloud proxy. Checked FIRST since a custom
    // id is neither a cloud id nor an Ollama tag. Tools are forwarded so agentic
    // sections work if the endpoint supports OpenAI tool-calling.
    if (isCustomModelName(options.model)) {
        yield* withDegenerateDetection(
            streamCustomChat({
                model: options.model,
                messages: options.messages,
                tools: options.tools,
                think: options.think,
                signal,
            }),
        );
        return;
    }

    // OpenRouter cloud models (vendor/model ids) route through the web app's
    // /api/chat proxy, which enforces the paid gate server-side. NARROWED from
    // isCloudModelName to isCloudModel so Ollama `:cloud` tags no longer land here
    // — they take the native path just below.
    if (isCloudModel(options.model)) {
        yield* withDegenerateDetection(
            streamCloudChat({
                model: options.model,
                messages: options.messages,
                tools: options.tools,
                think: options.think,
                toolChoice: options.toolChoice,
                webSearch: options.webSearch,
                appTag: options.appTag ?? 'desktop',
                signal,
            }),
        );
        return;
    }

    // Ollama Cloud tags ("glm-5.2:cloud", "gpt-oss:120b-cloud") route NATIVELY,
    // gated on a paid ChatOSS plan. Unlike the OpenRouter proxy there's no server
    // to reject a free user, so enforce the gate CLIENT-side here before any
    // request fires — thrown as a CloudProxyError so the chat engines render the
    // same upgrade prompt they already show for OpenRouter.
    if (isOllamaCloudModel(options.model)) {
        if (getCloudModelGate() === 'none') {
            throw new CloudProxyError({
                status: 402,
                message: 'Ollama Cloud models need a paid ChatOSS plan. Upgrade to run them.',
                upgrade: true,
            });
        }
        // With a manual Ollama API key, talk to ollama.com directly (works even
        // when the desktop app isn't signed in). Without one, fall through to the
        // local daemon path below, which proxies `:cloud` for the signed-in account.
        if (getOllamaCloudKeySync()) {
            yield* withDegenerateDetection(
                streamOllamaCloudChat({
                    model: options.model,
                    messages: options.messages,
                    tools: options.tools,
                    think: options.think,
                    numCtx: options.numCtx,
                    keepAlive: options.keepAlive,
                    signal,
                }),
            );
            return;
        }
    }

    let response: Response;
    try {
        response = await fetch(`${ollamaHost}/api/chat`, {
            method: 'POST',
            headers: jsonHeaders,
            signal,
            body: JSON.stringify({
                model: options.model,
                messages: options.messages,
                stream: true,
                // Send think explicitly when provided — a boolean (true/false) for
                // models that only toggle, or an effort level ("low"/"medium"/
                // "high"/"max") for models that accept it. Omit for non-thinking
                // models so older Ollama builds don't error.
                ...(options.think !== undefined ? { think: options.think } : {}),
                // Advertise tools only when the caller passes some; omitting the key
                // keeps plain-chat requests identical to before tools existed.
                ...(options.tools && options.tools.length ? { tools: options.tools } : {}),
                // Hold the model in memory between turns so a big model that reasons
                // for minutes isn't unloaded (and reloaded cold) mid-conversation.
                ...(options.keepAlive ? { keep_alive: options.keepAlive } : {}),
                // Tell Ollama how large a context window to allocate. Without this it
                // uses a small default (~4k) and silently drops older tokens; we size
                // it to what we trimmed the conversation to fit.
                ...(options.numCtx ? { options: { num_ctx: options.numCtx } } : {}),
            }),
        });
    } catch (err) {
        // A user Stop surfaces as AbortError — pass it through untouched so callers
        // can tell a deliberate stop from a connection failure.
        if ((err as Error).name === 'AbortError') throw err;
        throw new StreamInterruptedError((err as Error).message, true);
    }
    if (!response.ok || !response.body) {
        // Ollama answered with an error — pull its own message out of the body
        // (e.g. a cloud model's "temporarily overloaded, please retry") so the
        // user sees the real reason, not a generic connection hint.
        let detail = '';
        try {
            const body = await response.text();
            const parsed = JSON.parse(body) as { error?: unknown };
            detail = typeof parsed.error === 'string' ? parsed.error : '';
        } catch {
            // unreadable/non-JSON body — fall through to the status line
        }
        // A 503 / "temporarily overloaded" is a HARD failure, not a retryable
        // hiccup: the model is overloaded, and re-streaming would hit the same
        // 503 (or let the overloaded model emit incoherent tokens). Surface it
        // as a ModelOverloadedError (preStream=true → never retried) instead of
        // a generic StreamInterruptedError. The HTTP status OR the body's own
        // "overloaded" wording triggers it.
        if (response.status === 503 || isModelOverloadedMessage(detail)) {
            throw new ModelOverloadedError(detail || `HTTP ${response.status}`);
        }
        throw new StreamInterruptedError(detail || `Ollama returned ${response.status}`, true, true);
    }

    try {
        // Parse Ollama's NDJSON events into ChatChunks inside a local generator,
        // then wrap it with degenerate-output detection so a model stuck repeating
        // the same short token ("thr thr thr…") is aborted instead of streaming
        // until the usage limit burns the user's quota. The wrapper yields every
        // chunk through unchanged; it only adds the StreamDegeneratedError abort.
        // `body` is captured (narrowed to non-null by the guard above) before the
        // IIFE so the closure keeps the non-null type — `response` is `let`, so
        // `response.body` would widen back to `… | null` inside the arrow.
        const body = response.body;
        const events = (async function* (): AsyncGenerator<ChatChunk> {
            for await (const event of streamNdjson(body)) {
                // Mid-stream {"error": …} events (cloud hiccups arrive this way too).
                if (typeof event.error === 'string' && event.error) {
                    // A mid-stream "temporarily overloaded" (503) is a HARD
                    // failure — the overloaded model must NOT be retried. Without
                    // this guard a 503 arriving mid-stream as a plain
                    // StreamInterruptedError(preStream=false) gets the engine's
                    // backoff retry, re-streaming into the same overloaded model
                    // (or its incoherent tokens) and burning quota. Throw the
                    // non-retryable ModelOverloadedError instead.
                    if (isModelOverloadedMessage(event.error)) {
                        throw new ModelOverloadedError(event.error);
                    }
                    throw new StreamInterruptedError(event.error, false, true);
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
        })();
        yield* withDegenerateDetection(events);
    } catch (err) {
        // Stop during streaming → AbortError, pass through. An in-stream Ollama
        // error (thrown above) and a degenerate-output abort pass through
        // untouched too. Anything else is a mid-stream drop (the connection died
        // while the model was responding).
        if ((err as Error).name === 'AbortError') throw err;
        if (err instanceof StreamInterruptedError) throw err;
        if (err instanceof StreamDegeneratedError) throw err;
        throw new StreamInterruptedError((err as Error).message, false);
    }
}

export function formatBytes(bytes?: number): string {
    if (!bytes || bytes <= 0) return '';

    const units = ['B', 'KB', 'MB', 'GB', 'TB'];
    let value = bytes;
    let unit = 0;
    while (value >= 1024 && unit < units.length - 1) {
        value /= 1024;
        unit += 1;
    }

    const rounded = value >= 10 || unit === 0 ? Math.round(value) : Math.round(value * 10) / 10;
    return `${rounded} ${units[unit]}`;
}
