// The user's OWN API providers ("bring your own key"), configured in
// Settings → API Keys. Each provider is an OpenAI-SDK-compatible endpoint:
//   { label, baseUrl, apiKey, models[] }
// e.g. an "Anthropic" provider (base_url https://api.anthropic.com/v1, one key)
// exposing fable-5 + sonnet-5, plus a separate "OpenAI" provider with its own key.
//
// A model the user adds here shows up in the model picker on every screen with a
// "your key" indicator, and — when selected — the chat routes straight to THAT
// provider's endpoint with THAT key (see lib/customChat.ts + the branch in
// streamChat), never through the chatoss.ai cloud proxy.
//
// Secrets, so this persists to the same app-data file mechanism the cloud session
// uses (Rust bridge → app-data dir), NOT localStorage (which any webview script
// could read). Off-desktop (browser preview) we fall back to localStorage so the
// Settings UI is still testable.

import { readAppData, writeAppData, hasDesktopBridge } from './desktop';

export interface CustomProvider {
    id: string; // stable local id (never sent anywhere) — used to namespace models
    label: string; // display name, e.g. "Anthropic" or "My OpenAI"
    baseUrl: string; // OpenAI-compatible base, e.g. "https://api.openai.com/v1"
    apiKey: string; // secret — sent as `Authorization: Bearer <apiKey>`
    models: string[]; // model_names, e.g. ["gpt-4o", "gpt-4o-mini"]
    // Optional context-window override (tokens) for this provider's models. There
    // is no reliable OpenAI-compatible API for a model's window, so the token
    // gauge + history trimming use this when set, else a 128k default — see
    // customModelContextLength(). null/absent = use the default.
    contextLength?: number | null;
    // True for entries created in Settings → Local Servers: an OpenAI-compatible
    // server on THIS machine or private network (KoboldCPP, LM Studio, llama.cpp,
    // vLLM, …). Local providers are FREE (no paid gate), may omit the API key,
    // and their baseUrl must resolve to a loopback/private host — enforced in
    // the Settings UI and re-checked at request time (streamCustomChat) so the
    // free path can never proxy arbitrary cloud APIs.
    local?: boolean;
}

const FILE = 'custom-providers.json';
const LOCAL_STORAGE_KEY = 'chatoss.customProviders.v1';

// ── Persistence (app-data file on desktop, localStorage in the browser) ───────

const readRaw = async (): Promise<string | null> =>
    hasDesktopBridge() ? readAppData(FILE) : localStorage.getItem(LOCAL_STORAGE_KEY);

const writeRaw = async (content: string): Promise<void> => {
    if (hasDesktopBridge()) await writeAppData(FILE, content);
    else localStorage.setItem(LOCAL_STORAGE_KEY, content);
};

// In-memory cache so callers that need providers synchronously (the picker, the
// chat router resolving an active model) don't await a file read on every use.
// Loaded once on first loadProviders(); every mutation updates it + persists.
let cache: CustomProvider[] | null = null;

const isValidProvider = (entry: unknown): entry is CustomProvider =>
    !!entry &&
    typeof (entry as CustomProvider).id === 'string' &&
    (entry as CustomProvider).id.length > 0 &&
    Array.isArray((entry as CustomProvider).models);

// Coerce a stored/edited context length to a positive integer or null (= unset,
// use the default). Guards against NaN/negatives/floats from hand-edited files.
const normalizeContextLength = (value: unknown): number | null => {
    const num = typeof value === 'string' ? Number(value) : value;
    if (typeof num !== 'number' || !Number.isFinite(num)) return null;
    const int = Math.floor(num);
    return int > 0 ? int : null;
};

const normalize = (entry: CustomProvider): CustomProvider => ({
    id: entry.id,
    label: (entry.label || '').trim(),
    baseUrl: (entry.baseUrl || '').trim(),
    apiKey: (entry.apiKey || '').trim(),
    models: entry.models.map((m) => (m || '').trim()).filter(Boolean),
    contextLength: normalizeContextLength(entry.contextLength),
    local: entry.local === true ? true : undefined,
});

// True when the URL targets THIS machine or the private LAN — what separates a
// Local Server (Settings → Local Servers, no key needed) from a remote provider
// (Settings → API Keys). Both are free; this only keeps each in the right tab.
// Loopback, RFC-1918 ranges, *.localhost, and Docker's host alias qualify;
// public DNS names and public IPs do not.
export const isPrivateHostUrl = (raw: string): boolean => {
    try {
        const url = new URL((raw || '').trim());
        if (url.protocol !== 'http:' && url.protocol !== 'https:') return false;
        const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '');
        if (host === 'localhost' || host.endsWith('.localhost') || host === '::1' || host === 'host.docker.internal') {
            return true;
        }
        if (/^127\.\d+\.\d+\.\d+$/.test(host)) return true;
        if (/^10\.\d+\.\d+\.\d+$/.test(host)) return true;
        if (/^192\.168\.\d+\.\d+$/.test(host)) return true;
        if (/^172\.(1[6-9]|2\d|3[01])\.\d+\.\d+$/.test(host)) return true;
        return false;
    } catch {
        return false;
    }
};

export const loadProviders = async (): Promise<CustomProvider[]> => {
    if (cache) return cache;
    try {
        const raw = await readRaw();
        const parsed = raw ? (JSON.parse(raw) as unknown) : [];
        cache = Array.isArray(parsed) ? parsed.filter(isValidProvider).map(normalize) : [];
    } catch {
        cache = [];
    }
    return cache;
};

// Synchronous snapshot of the last-loaded providers (empty until loadProviders()
// has resolved once). Warmed eagerly at module load below.
export const getProvidersSync = (): CustomProvider[] => cache ?? [];

// A change signal so the picker (which self-reads the store, no prop threading)
// and any other listener re-render after an add/edit/delete in Settings.
const CHANGE_EVENT = 'chatoss:custom-providers-changed';

const notifyChange = (): void => {
    try {
        window.dispatchEvent(new Event(CHANGE_EVENT));
    } catch {
        // no window (SSR/test) — nothing to notify
    }
};

export const onProvidersChanged = (cb: () => void): (() => void) => {
    window.addEventListener(CHANGE_EVENT, cb);
    return () => window.removeEventListener(CHANGE_EVENT, cb);
};

// Persist the full provider list (Settings edits the whole list as a draft and
// commits it). Updates the cache + fires the change event. Returns the saved list.
export const saveProviders = async (list: CustomProvider[]): Promise<CustomProvider[]> => {
    const cleaned = list.filter(isValidProvider).map(normalize);
    cache = cleaned;
    await writeRaw(JSON.stringify(cleaned));
    notifyChange();
    return cleaned;
};

// ── ids ───────────────────────────────────────────────────────────────────

const genId = (): string => {
    const uuid = globalThis.crypto?.randomUUID?.();
    if (uuid) return `p-${uuid}`;
    return `p-${Date.now().toString(36)}-${Math.floor(Math.random() * 1e9).toString(36)}`;
};

export const newProvider = (local = false): CustomProvider => ({
    id: genId(),
    label: '',
    baseUrl: '',
    apiKey: '',
    models: [],
    ...(local ? { local: true } : {}),
});

// ── Model-id scheme ──────────────────────────────────────────────────────
//
// A custom model is identified in the picker / as the active model by a
// namespaced id: `userkey::<providerId>::<modelName>`. The "userkey::" prefix is
// what streamChat() keys on to route to the user's own endpoint (checked BEFORE
// the cloud/local branches). It contains a ":" so isCloudModelName() ignores it,
// and the double-colon can't collide with an Ollama tag ("family:tag") or an
// OpenRouter id ("vendor/model"). Provider ids never contain "::"; the model name
// (everything after the second "::") may contain anything.

const PREFIX = 'userkey::';

export const customModelId = (providerId: string, model: string): string => `${PREFIX}${providerId}::${model}`;

export const isCustomModelName = (id: string): boolean => (id || '').startsWith(PREFIX);

export const parseCustomModelId = (id: string): { providerId: string; model: string } | null => {
    if (!isCustomModelName(id)) return null;
    const rest = id.slice(PREFIX.length);
    const sep = rest.indexOf('::');
    if (sep < 0) return null;
    const providerId = rest.slice(0, sep);
    const model = rest.slice(sep + 2);
    if (!providerId || !model) return null;
    return { providerId, model };
};

// Friendly label for a model id shown in a transcript (the `msg-role` line above
// each assistant message). A custom model's stored id is the internal
// `userkey::<providerId>::<model_name>` — showing that raw is the "funny name" bug;
// strip it to the bare model_name the user typed (e.g. "glm-5.2:cloud"), matching
// the composer's trigger label. Non-custom ids (locals, cloud) pass through; a
// missing id falls back to "assistant".
export const modelDisplayName = (id: string | null | undefined): string => {
    if (!id) return 'assistant';
    return parseCustomModelId(id)?.model ?? id;
};

// The endpoint a provider posts to: its base_url + "/chat/completions" (unless the
// user already included that path). Trailing slashes trimmed.
export const endpointUrl = (baseUrl: string): string => {
    const base = (baseUrl || '').trim().replace(/\/+$/, '');
    if (/\/chat\/completions$/i.test(base)) return base;
    return `${base}/chat/completions`;
};

// ── Picker rows ─────────────────────────────────────────────────────────────

export interface CustomModelRow {
    id: string; // the namespaced userkey:: id (what onSelect receives)
    model: string; // the bare model_name shown to the user
    providerId: string;
    providerLabel: string; // the provider's label, shown as the "your key" indicator
    // The provider's explicit context-window override (tokens), when set. When
    // absent the provider exposes no reliable window (OpenAI-compatible APIs have
    // none), so we render nothing rather than a fabricated default — matching the
    // other rows' "omit rather than show a wrong number" rule. The chat runtime
    // still falls back to CUSTOM_MODEL_DEFAULT_CONTEXT for gauge/trimming.
    contextLength?: number | null;
}

// Flatten every provider's models into picker rows. Used by ModelSelector (which
// self-reads this store) to render the "Your API keys" group.
export const customModelRows = (list: CustomProvider[] = getProvidersSync()): CustomModelRow[] =>
    list.flatMap((provider) => {
        // Only the provider's EXPLICIT override is a known, displayable window.
        // normalizeContextLength guards against NaN/negatives/floats from
        // hand-edited store files (returns null for unset/invalid). We deliberately
        // do NOT surface the CUSTOM_MODEL_DEFAULT_CONTEXT fallback here — it's a
        // runtime estimate for history trimming, not a real limit, so showing it
        // in the picker would be a wrong number.
        const ctx = normalizeContextLength(provider.contextLength);
        return provider.models.map((model) => ({
            id: customModelId(provider.id, model),
            model,
            providerId: provider.id,
            providerLabel: provider.label.trim() || 'API key',
            contextLength: ctx,
        }));
    });

// Resolve an active custom-model id back to its provider (for routing). Async so a
// cold cache still loads before the first custom-model request.
export const resolveCustomModel = async (
    id: string,
): Promise<{ provider: CustomProvider; model: string } | null> => {
    const parsed = parseCustomModelId(id);
    if (!parsed) return null;
    const providers = await loadProviders();
    const provider = providers.find((p) => p.id === parsed.providerId);
    if (!provider) return null;
    return { provider, model: parsed.model };
};

// ── Context window ──────────────────────────────────────────────────────────
//
// OpenAI-compatible APIs expose no reliable "context window" for a model, so a
// custom model's window can't be discovered the way Ollama (/api/show) or the
// cloud catalog provide it. Before this existed, custom models resolved to null
// → DEFAULT_CONTEXT (4096), which made the token gauge read ~99% on the first
// message AND made fitToContext trim real history down to ~4k tokens. Instead:
// the provider's optional contextLength (Settings → API Keys) wins, else a
// modern 128k default — conservative for big-window models (trims a bit early)
// and overridable for small ones.
export const CUSTOM_MODEL_DEFAULT_CONTEXT = 131072;

// The context window for a userkey:: model id (null for non-custom ids). Async
// so a cold provider cache loads before the first resolution (matches
// resolveCustomModel); an unknown provider still gets the default rather than
// collapsing back to 4096.
export const customModelContextLength = async (id: string): Promise<number | null> => {
    const parsed = parseCustomModelId(id);
    if (!parsed) return null;
    const providers = await loadProviders();
    const provider = providers.find((p) => p.id === parsed.providerId);
    const override = provider ? normalizeContextLength(provider.contextLength) : null;
    return override ?? CUSTOM_MODEL_DEFAULT_CONTEXT;
};

// Warm the cache at startup so getProvidersSync()/the picker have data without an
// explicit await. Fire-and-forget; failures leave the cache empty ([]).
void loadProviders();
