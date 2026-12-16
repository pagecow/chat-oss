// Model metadata for the Models app's discovery surface: usage-draw buckets,
// the curated "popular this week" ranking, curated benchmark scores, and a
// public enrichment fetch (descriptions + release dates + modality + open-source
// signal) so cloud cards read like ollama.com's search results instead of bare ids.
//
// DESIGN RULE (owner decision, 2026-07-14): the app never shows a dollar
// amount anywhere. Model cost is communicated ONLY as a relative "usage draw"
// bucket (very low → very high) — how fast a model draws down the monthly
// plan — computed here from the catalog's per-token pricing and rendered as a
// 5-step meter. Keep new UI on this vocabulary; don't reintroduce $ figures.

import type { CloudModel } from './cloud';

// ── Usage draw ───────────────────────────────────────────────────────────────

export type UsageDraw = 'very-low' | 'low' | 'medium' | 'high' | 'very-high';

export const USAGE_DRAW_LABEL: Record<UsageDraw, string> = {
    'very-low': 'Very low',
    low: 'Low',
    medium: 'Medium',
    high: 'High',
    'very-high': 'Very high',
};

// 1..5, for the meter (how many of the 5 segments light up).
export const USAGE_DRAW_LEVEL: Record<UsageDraw, number> = {
    'very-low': 1,
    low: 2,
    medium: 3,
    high: 4,
    'very-high': 5,
};

export const USAGE_DRAW_ORDER: UsageDraw[] = ['very-low', 'low', 'medium', 'high', 'very-high'];

// Bucket a model's per-token pricing into a usage-draw level. The blend leans
// on the prompt price (75/25) because agentic/chat requests are dominated by
// input tokens (history is re-sent every round). Thresholds were picked from
// the live catalog's distribution (2026-07: p25 ≈ $0.26/M, p50 ≈ $0.77/M,
// p75 ≈ $3.4/M, p90 ≈ $6/M blended) so the five buckets split it sensibly.
// Returns null when pricing is absent or negative (the catalog uses -1 as a
// "variable pricing" sentinel, e.g. auto-router rows) — render nothing then.
export const usageDrawFromPricing = (pricing?: { prompt?: string; completion?: string }): UsageDraw | null => {
    if (!pricing) return null;
    const prompt = Number.parseFloat(pricing.prompt ?? '');
    const completion = Number.parseFloat(pricing.completion ?? '');
    if (!Number.isFinite(prompt) && !Number.isFinite(completion)) return null;
    const promptPerM = (Number.isFinite(prompt) ? prompt : 0) * 1_000_000;
    const completionPerM = (Number.isFinite(completion) ? completion : 0) * 1_000_000;
    if (promptPerM < 0 || completionPerM < 0) return null; // variable-pricing sentinel
    const blended = promptPerM * 0.75 + completionPerM * 0.25;
    if (blended < 0.25) return 'very-low';
    if (blended < 1.25) return 'low';
    if (blended < 4) return 'medium';
    if (blended < 10) return 'high';
    return 'very-high';
};

// ── Supplemental model facts + popularity scoring ────────────────────────────
//
// The web app's /models page is the reference discovery surface. Its ranking is
// NOT a stale hardcoded "popular" list: it blends a curated popularity boost
// (the models real users actually reach for) with live benchmark presence,
// Artificial Analysis intelligence, SWE-bench, and a variant penalty, over the
// live catalog order. This is the same supplemental table, transcribed from
// chat-oss-web-app/lib/models-catalog.ts so desktop and web agree on what
// "popular" means. Refresh both together when the catalog moves on.
//
// Snapshot: 2026-12-10. Rows absent from the live catalog are simply unused.
export interface SupplementalModel {
    ids: string[];
    boost?: number;
    open?: boolean;
    summary?: string;
    swe?: number;
    /** ChatOSS Agentic Coding Leaderboard id, when this row has audited scores. */
    agenticId?: string;
    /** ChatOSS SWE-Bench Verified leaderboard id for a published SWE figure. */
    sweId?: string;
}

export const SUPPLEMENTAL_MODELS: SupplementalModel[] = [
    { ids: ["deepseek/deepseek-v4.1-flash-1017","deepseek/deepseek-v4.1-flash","~deepseek/deepseek-flash-latest","~deepseek/deepseek-v4-flash-latest"], boost: 1000, open: true, summary: "552B total · 32B active MoE", agenticId: "deepseek-v4-1-flash" },
    { ids: ["moonshotai/kimi-k3.1-pro","~moonshotai/kimi-latest"], boost: 980, open: true, summary: "1T+ MoE · 1M context", swe: 94.8, agenticId: "kimi-k3", sweId: "kimi-k3" },
    { ids: ["moonshotai/kimi-k3","moonshotai/kimi-k3:batch"], boost: 860, open: true, summary: "1T MoE · 1M context", agenticId: "kimi-k3", sweId: "kimi-k3" },
    { ids: ["z-ai/glm-5.3","z-ai/glm-5.3:batch","z-ai/glm-5.3-prime","~z-ai/glm-latest"], boost: 950, open: true, summary: "753B total MoE", swe: 95.4, agenticId: "glm-5-3", sweId: "glm-5-3" },
    { ids: ["z-ai/glm-5.3-flash","z-ai/glm-5.3-flash:batch","z-ai/glm-5.3-flashx","~z-ai/glm-flash-latest"], boost: 930, open: true, summary: "18B active MoE · 1M context", swe: 92, agenticId: "glm-5-3-flash", sweId: "glm-5-3-flash" },
    { ids: ["minimax/minimax-m3.1-flash"], boost: 920, open: true, summary: "428B total · 23B active MoE" },
    { ids: ["minimax/minimax-m3"], boost: 740, open: true, agenticId: "minimax-m3" },
    { ids: ["deepseek/deepseek-v4-pro-0813","~deepseek/deepseek-pro-latest"], boost: 910, open: true, summary: "671B total · 37B active MoE", swe: 96.4, agenticId: "deepseek-v4-pro-0813", sweId: "deepseek-v4-pro-0813" },
    { ids: ["deepseek/deepseek-v4-pro"], boost: 780, open: true, agenticId: "deepseek-v4-pro", sweId: "deepseek-v4-pro" },
    { ids: ["deepseek/deepseek-v4-flash-0731","deepseek/deepseek-v4-flash"], boost: 800, open: true, agenticId: "deepseek-v4-flash-0731", sweId: "deepseek-v4-flash-0731" },
    { ids: ["anthropic/claude-opus-5.5","anthropic/claude-opus-5.5:batch"], boost: 990, open: false, swe: 97, agenticId: "claude-opus-5-5", sweId: "claude-opus-5" },
    { ids: ["anthropic/claude-sonnet-5.5","anthropic/claude-sonnet-5.5:batch"], boost: 960, open: false, agenticId: "claude-sonnet-5-5" },
    { ids: ["anthropic/claude-fable-5.1","anthropic/claude-fable-5.1:batch"], boost: 890, open: false, agenticId: "claude-fable-5-1", sweId: "claude-fable-5" },
    { ids: ["anthropic/claude-opus-5","anthropic/claude-opus-5:batch"], boost: 900, open: false, agenticId: "claude-opus-5", sweId: "claude-opus-5" },
    { ids: ["anthropic/claude-fable-5","anthropic/claude-fable-5:batch"], boost: 850, open: false, agenticId: "claude-fable-5", sweId: "claude-fable-5" },
    { ids: ["anthropic/claude-sonnet-5","anthropic/claude-sonnet-5:batch"], boost: 830, open: false, agenticId: "claude-sonnet-5", sweId: "claude-sonnet-5" },
    { ids: ["anthropic/claude-haiku-5.5","anthropic/claude-haiku-5.5:batch"], boost: 840, open: false },
    { ids: ["anthropic/claude-opus-4.8","anthropic/claude-opus-4.8:batch"], boost: 790, open: false, agenticId: "claude-opus-4-8", sweId: "claude-opus-4-8" },
    { ids: ["anthropic/claude-sonnet-4.6","anthropic/claude-sonnet-4.6:batch"], boost: 750, open: false, agenticId: "claude-sonnet-4-6", sweId: "claude-sonnet-4-6" },
    { ids: ["google/gemini-4-argon","google/gemini-4-argon:batch"], boost: 940, open: false, agenticId: "gemini-4-argon" },
    { ids: ["google/gemini-3.8-flash","google/gemini-3.8-flash:batch"], boost: 860, open: false, agenticId: "gemini-3-8-flash", sweId: "gemini-3-8-flash" },
    { ids: ["google/gemini-3.7-flash","google/gemini-3.7-flash:batch"], boost: 810, open: false, agenticId: "gemini-3-7-flash", sweId: "gemini-3-7-flash" },
    { ids: ["google/gemini-3.6-flash","google/gemini-3.6-flash:batch"], boost: 770, open: false, agenticId: "gemini-3-6-flash", sweId: "gemini-3-6-flash" },
    { ids: ["google/gemini-3.5-flash","google/gemini-3.5-flash:batch"], boost: 740, open: false, agenticId: "gemini-3-5-flash", sweId: "gemini-3-5-flash" },
    { ids: ["qwen/qwen3.8-max-0902","qwen/qwen3.8-max-prime"], boost: 880, open: true, agenticId: "qwen3-8-max-0902", sweId: "qwen3-8-max" },
    { ids: ["qwen/qwen3.8-27b"], boost: 840, open: true, summary: "27B dense", agenticId: "qwen3-8-27b", sweId: "qwen3-8-27b" },
    { ids: ["xiaomi/mimo-v2.6-pro","xiaomi/mimo-v2.6-pro-ultraspeed"], boost: 870, open: true, agenticId: "mimo-v2-6-pro" },
    { ids: ["xiaomi/mimo-v2.6-flash"], boost: 850, open: true, agenticId: "mimo-v2-6-flash" },
    { ids: ["z-ai/glm-5.2"], boost: 780, open: true, agenticId: "glm-5-2", sweId: "glm-5-2" },
    { ids: ["moonshotai/kimi-k2.7-code"], boost: 760, open: true, agenticId: "kimi-k2-7-code", sweId: "kimi-k2-7-code" },
    { ids: ["stepfun/step-5-preview"], boost: 820, open: true },
    { ids: ["tencent/hy4-preview"], boost: 815, open: true, summary: "770B MoE" },
    { ids: ["nvidia/nemotron-3.5-super-vl","nvidia/nemotron-3-ultra-550b-a55b"], boost: 800, open: true },
];

const SUPPLEMENTAL_BY_ID = new Map<string, SupplementalModel>();
for (const entry of SUPPLEMENTAL_MODELS) {
    for (const id of entry.ids) SUPPLEMENTAL_BY_ID.set(id, entry);
}

export const supplementalModelFor = (id: string): SupplementalModel | null =>
    SUPPLEMENTAL_BY_ID.get(id) ??
    SUPPLEMENTAL_BY_ID.get(id.endsWith(':batch') ? id.slice(0, -':batch'.length) : id) ??
    null;

// A model's display rank among the curated popularity boosts (1-based), or
// null. This is a PRIOR, not a live usage chart — use popularityScoreFor() for
// ordering and "popularity score" wording in the UI.
export const POPULAR_MODEL_IDS: string[] = SUPPLEMENTAL_MODELS
    .filter((entry) => entry.boost !== undefined)
    .slice()
    .sort((a, b) => (b.boost ?? 0) - (a.boost ?? 0))
    .flatMap((entry) => entry.ids);
const POPULAR_RANK = new Map(POPULAR_MODEL_IDS.map((id, index) => [id, index + 1]));
export const popularRank = (id: string): number | null => POPULAR_RANK.get(id) ?? null;

// Routing aliases / batch variants duplicate a primary model. They stay in the
// catalog (and are filterable) but take the same -400 penalty the web app uses
// so they never crowd the top of a popularity list.
export const isVariantModel = (id: string): boolean =>
    id.startsWith('~') || id.endsWith(':batch');

// Provider/family helpers shared by the browse list, filters, and table. IDs are
// `author/slug`, with an optional leading `~` on routing aliases.
// Providers whose catalog is open-weight by default. Matches the web app's
// fallback for rows the upstream metadata hasn't classified yet.
const OPEN_WEIGHT_PROVIDERS = new Set([
    'deepseek',
    'z-ai',
    'qwen',
    'moonshotai',
    'minimax',
    'xiaomi',
    'nvidia',
    'mistralai',
    'tencent',
    'stepfun',
    'liquid',
    'reflection',
    'moondream',
    'prism-ml',
    'inclusionai',
    'allenai',
    'nousresearch',
]);

const PROVIDER_LABELS: Record<string, string> = {
    'z-ai': 'Z.ai (GLM)',
    deepseek: 'DeepSeek',
    moonshotai: 'Moonshot (Kimi)',
    qwen: 'Qwen',
    minimax: 'MiniMax',
    anthropic: 'Anthropic',
    google: 'Google',
    xiaomi: 'Xiaomi',
    mistralai: 'Mistral',
    nvidia: 'NVIDIA',
    tencent: 'Tencent',
    stepfun: 'StepFun',
    inclusionai: 'inclusionAI',
    amazon: 'Amazon',
    baidu: 'Baidu',
    liquid: 'LiquidAI',
    upstage: 'Upstage',
};

export const providerKeyFor = (id: string): string => {
    const clean = id.startsWith('~') ? id.slice(1) : id;
    const slash = clean.indexOf('/');
    return (slash > 0 ? clean.slice(0, slash) : 'other').toLowerCase();
};

export const providerLabelFor = (id: string): string => {
    const key = providerKeyFor(id);
    if (PROVIDER_LABELS[key]) return PROVIDER_LABELS[key];
    return key
        .split(/[-_]/)
        .filter(Boolean)
        .map((part) => part[0]?.toUpperCase() + part.slice(1))
        .join(' ');
};

// "Anthropic: Claude Opus 5.5" → "Claude Opus 5.5". The raw id stays visible
// beside it, so this never hides which catalog row a model is.
export const shortModelName = (name: string): string => {
    const colon = name.indexOf(': ');
    return colon > 0 ? name.slice(colon + 2).trim() : name;
};

const withoutVariantSuffix = (id: string): string =>
    id.endsWith(':batch') ? id.slice(0, -':batch'.length) : id;

// ── Benchmarks (curated) ─────────────────────────────────────────────────────
//
// Published scores on the two agentic-coding benchmarks the owner cares about:
//   swe      — SWE-bench Verified (% resolved)
//   terminal — Terminal-Bench 2.1 (% tasks completed)
//
// Sources (collected 2026-07-14): llm-stats.com leaderboards primarily; vendor
// announcements / press where a lab stopped reporting a benchmark (OpenAI
// publishes no SWE-bench Verified figures since Feb 2026, so GPT-5.6 rows carry
// only Terminal-Bench). Scores mix harnesses and self-reports — treat as
// directional, which is why the UI shows them as plain "reported" chips, not a
// ranking we vouch for. Only ids present in the ChatOSS catalog are listed.
export interface ModelBenchmarks {
    swe?: number;
    terminal?: number;
}

export const MODEL_BENCHMARKS: Record<string, ModelBenchmarks> = {
    'anthropic/claude-fable-5': { swe: 95.0, terminal: 84.3 },
    'anthropic/claude-opus-4.8': { swe: 88.6, terminal: 82.9 },
    'anthropic/claude-opus-4.7': { swe: 87.6 },
    'anthropic/claude-sonnet-5': { swe: 85.2, terminal: 80.4 },
    'anthropic/claude-sonnet-4.6': { swe: 79.6 },
    'anthropic/claude-haiku-4.5': { swe: 73.3 },
    'z-ai/glm-5.2': { swe: 88.0, terminal: 82.7 },
    'moonshotai/kimi-k2.7-code': { swe: 89.0 },
    'moonshotai/kimi-k2.6': { swe: 80.2 },
    'tencent/hy3': { terminal: 71.7 },
    'deepseek/deepseek-v4-pro': { swe: 80.6 },
    'deepseek/deepseek-v4-flash': { swe: 79.0 },
    'minimax/minimax-m3': { swe: 80.5, terminal: 66.0 },
    'minimax/minimax-m2.5': { swe: 80.2 },
    'xiaomi/mimo-v2.5-pro': { swe: 78.9 },
    'google/gemini-3.5-flash': { swe: 78.8, terminal: 76.2 },
    'google/gemini-3.1-pro-preview': { swe: 80.6, terminal: 70.3 },
    'google/gemini-3-flash-preview': { swe: 78.0 },
    'stepfun/step-3.7-flash': { swe: 74.4 },
    'nvidia/nemotron-3-ultra-550b-a55b': { terminal: 56.4 },
    'qwen/qwen3.7-max': { swe: 80.4 },
    'qwen/qwen3.6-plus': { swe: 78.8 },
    'mistralai/mistral-medium-3.5': { swe: 77.6 },
};

export const benchmarksFor = (id: string): ModelBenchmarks | null => MODEL_BENCHMARKS[id] ?? null;

// ── Public enrichment (descriptions + release dates + modality + source) ────
//
// The ChatOSS browse catalog carries id/name/context/capabilities/pricing but
// no description, release date, modality, or open-source signal. The upstream
// public model index (openrouter.ai/api/v1/models — no auth, CORS `*`, safe from
// the WKWebView) has all of these for every catalog id, so the Models app fetches
// it ONCE per launch and joins on id. Everything degrades if this fetch fails:
// cards just have no blurb, the "Newest" section hides, source/modality chips
// hide — usage draw and Popular don't depend on it. "OpenRouter" stays out of
// the UI copy — internal detail only.

export interface ModelMeta {
    description?: string;
    // The FULL upstream description (only lightly scrubbed of markdown + bare
    // URLs + $ sentences), shown when a card is expanded via "Read more". The
    // clipped `description` is the always-shown blurb; this is the longer form.
    // NB: OpenRouter's public /api/v1/models `description` field is ITSELF a
    // ~225-char blurb that ends in "…" when the vendor wrote a longer one — the
    // complete write-up only exists on the website HTML (no CORS), not the API.
    // So fullDescription is only MORE than the blurb when the upstream did NOT
    // already truncate (no trailing ellipsis); when it did, we keep the full API
    // blurb as the description and set descriptionTruncated so the UI links to
    // the model's page instead of offering a "Read more" that reveals nothing.
    fullDescription?: string;
    // True when the upstream `description` ended in an ellipsis (… or ...) — the
    // API gave us a truncated blurb and the full text isn't available without
    // scraping the (CORS-blocked) website. The UI uses this to show a "View full
    // on openrouter.ai ↗" link instead of a misleading "Read more".
    descriptionTruncated?: boolean;
    created?: number; // unix seconds
    // Output modalities from architecture.output_modalities (e.g. ["text"]).
    // Used to HIDE image/video generation models (ChatOSS is for developers,
    // not for creating images or videos) and to drive the "Open/Closed" + the
    // text-only filter. Absent = unknown → treated as a text model.
    outputModalities?: string[];
    // OpenRouter's explicit open-weight flag (`is_open_weight`), when present.
    // Preferred over the older Hugging Face heuristic below; the supplemental
    // table can still override a known upstream mismatch.
    isOpenWeight?: boolean;
    // A Hugging Face model id (architecture.hugging_face_id / hugging_face_id).
    // The historical open-source signal OpenRouter exposes: open-weights models
    // are published on HF; proprietary models (GPT, Claude, Gemini, Grok) are
    // not. Absent → proprietary/closed when no explicit flag exists.
    huggingFaceId?: string;

    // ── "Richer model details" (2026-07-23) — the REST of the same /api/v1/models
    // payload above, previously fetched and discarded. All optional: upstream
    // omits whole objects rather than sending nulls for most of these, so every
    // consumer must degrade gracefully (no field here is guaranteed present).
    //
    // The author/slug OpenRouter treats as canonical for this model — differs
    // from `id` for routing variants (e.g. a ":free" suffix folds to the paid
    // slug). Used as the Providers-tab endpoint-lookup fallback and shown as a
    // Specs footnote when it differs from the catalog id.
    canonicalSlug?: string;
    // ISO date string (e.g. "2025-06-30") — the model's training-data cutoff.
    knowledgeCutoff?: string;
    // Upstream ISO date, present on a handful of models — signals the provider
    // has scheduled this model for retirement. Drives the amber deprecation
    // banner at the top of the detail view.
    expirationDate?: string;
    // Raw OpenRouter parameter names this model accepts (e.g. "temperature",
    // "reasoning", "tools"). Rendered as a capped chip row in Specs.
    supportedParameters?: string[];
    // The provider's default sampling parameters (temperature, top_p, ...) when
    // a caller doesn't set them explicitly. Shape varies by model; rendered as a
    // small key/value table in Specs.
    defaultParameters?: Record<string, unknown>;
    topProvider?: {
        contextLength?: number;
        maxCompletionTokens?: number;
        isModerated?: boolean;
    };
    reasoning?: {
        mandatory?: boolean;
        defaultEnabled?: boolean;
        defaultEffort?: string;
        supportedEfforts?: string[];
        supportsMaxTokens?: boolean;
    };
    // The model's own rich pricing (cache read/write, request, image, web
    // search, ...) — NEVER rendered as a dollar figure (owner rule, top of this
    // file). Only used to derive non-$ capability FACTS via pricingFacts().
    pricing?: ModelPricing;
    // Third-party benchmark indices OpenRouter surfaces on the model page. Kept
    // STRICTLY separate from ChatOSS's own curated MODEL_BENCHMARKS (SWE-bench /
    // Terminal-Bench below) — different sources, never conflated in the UI.
    reportedBenchmarks?: ReportedBenchmarks;
    // ChatOSS's audited Agentic Coding Index, computed from the published
    // benchmark feed (only models with all four core evaluations get a score).
    // This is the same value the website uses in its Popularity formula.
    agenticCodingIndex?: number;
}

// Non-dollar pricing shape (see the owner rule at the top of this file): every
// value is a per-token/per-request RATE STRING, like the existing
// CloudModel.pricing, just with the fuller cache/request/image/etc. key set the
// browse-catalog endpoint doesn't carry. Never rendered directly — only tested
// for "is this key present with a real (>0) rate" to derive capability chips
// (pricingFacts below). The index signature keeps this forward-compatible with
// new pricing tiers OpenRouter adds (e.g. another cache-TTL bracket) without a
// code change.
export interface ModelPricing {
    prompt?: string;
    completion?: string;
    request?: string;
    image?: string;
    web_search?: string;
    internal_reasoning?: string;
    input_cache_read?: string;
    input_cache_write?: string;
    [key: string]: string | undefined;
}

export interface ReportedBenchmarks {
    designArena?: { rank?: number; elo?: number };
    artificialAnalysis?: { intelligenceIndex?: number; codingIndex?: number; agenticIndex?: number };
}

const META_URL = 'https://openrouter.ai/api/v1/models';

interface MetaApiEntry {
    id?: string;
    canonical_slug?: string;
    description?: string;
    created?: number;
    architecture?: {
        output_modalities?: string[];
        modality?: string;
    };
    hugging_face_id?: string;
    huggingFaceId?: string;
    is_open_weight?: boolean;
    knowledge_cutoff?: string;
    expiration_date?: string;
    supported_parameters?: string[];
    default_parameters?: Record<string, unknown>;
    top_provider?: {
        context_length?: number;
        max_completion_tokens?: number;
        is_moderated?: boolean;
    };
    reasoning?: {
        mandatory?: boolean;
        default_enabled?: boolean;
        default_effort?: string;
        supported_efforts?: string[];
        supports_max_tokens?: boolean;
    };
    pricing?: ModelPricing;
    benchmarks?: {
        design_arena?: { rank?: number; elo?: number };
        artificial_analysis?: { intelligence_index?: number; coding_index?: number; agentic_index?: number };
    };
}

// First sentence-ish clip of a (sometimes multi-paragraph, markdown-flavored)
// upstream description, sized for a two-line card blurb. Scrubs bare URLs and
// — owner rule — anything priced in dollars: a sentence mentioning $ is
// dropped whole (upstream blurbs love "at $0.87/M output"), so no dollar
// amount ever reaches the UI.
const clipDescription = (raw: string): string => {
    let text = raw
        .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1') // markdown links → text
        .replace(/https?:\/\/\S+/g, '') // bare URLs read as noise in a blurb
        .replace(/[*_`#>]/g, '')
        .replace(/\s+/g, ' ')
        .trim();
    if (text.includes('$')) {
        text = text
            .split(/(?<=[.!?])\s+/)
            .filter((sentence) => !sentence.includes('$'))
            .join(' ')
            .trim();
    }
    if (text.length > 220) {
        const cut = text.slice(0, 220);
        const stop = Math.max(cut.lastIndexOf('. '), cut.lastIndexOf('! '), cut.lastIndexOf('? '));
        text = stop > 80 ? cut.slice(0, stop + 1) : `${cut.replace(/\s+\S*$/, '')}…`;
    }
    return text;
};

// The full-length version of an upstream description for the "Read more"
// expand: same scrub as the blurb (markdown links → text, bare URLs out, $-
// sentences dropped per the owner rule) but NOT length-clipped, so the expanded
// card shows the whole thing. Returns '' for an empty/raw description.
const scrubFullDescription = (raw: string): string => {
    let text = raw
        .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
        .replace(/https?:\/\/\S+/g, '')
        .replace(/[*_`#>]/g, '')
        .replace(/\s+/g, ' ')
        .trim();
    if (text.includes('$')) {
        text = text
            .split(/(?<=[.!?])\s+/)
            .filter((sentence) => !sentence.includes('$'))
            .join(' ')
            .trim();
    }
    return text;
};

// Module cache: fetched once per app launch (same lifetime policy as the
// Models app's catalog cache). null = not yet fetched / failed (retry next call).
let cachedMeta: Map<string, ModelMeta> | null = null;
let inflight: Promise<Map<string, ModelMeta>> | null = null;

// The same public benchmark feed the website's /models page reads. It carries
// the audited per-benchmark ranks/cohorts/percentiles behind the ChatOSS
// Agentic Coding Index, so desktop "Popular" can use the same score as web
// instead of an invented approximation.
const BENCHMARKS_URL = 'https://chatoss.ai/api/benchmarks';
const AGENTIC_CORE_KEYS = ['deepSwe', 'terminalBench4', 'codeMigration', 'vibeCodeBench11'] as const;

interface PublishedEvaluation {
    benchmarkKey?: string;
    percentile?: number;
    rank?: number;
    cohortSize?: number;
}
interface PublishedAgenticModel {
    id?: string;
    evaluations?: PublishedEvaluation[];
}
interface PublishedBoard {
    slug?: string;
    boardType?: string;
    content?: { models?: PublishedAgenticModel[] };
}

const evaluationPercentile = (evaluation: PublishedEvaluation): number | null => {
    if (typeof evaluation.percentile === 'number' && Number.isFinite(evaluation.percentile)) {
        return evaluation.percentile;
    }
    const { rank, cohortSize } = evaluation;
    if (
        typeof rank !== 'number' ||
        typeof cohortSize !== 'number' ||
        !Number.isFinite(rank) ||
        !Number.isInteger(cohortSize) ||
        cohortSize <= 1 ||
        rank < 1 ||
        rank > cohortSize
    ) {
        return null;
    }
    return (100 * (cohortSize - rank)) / (cohortSize - 1);
};

const agenticIndexFromPublished = (model: PublishedAgenticModel): number | null => {
    const evaluations = model.evaluations ?? [];
    const percentiles = AGENTIC_CORE_KEYS.map((key) => {
        const evaluation = evaluations.find((entry) => entry.benchmarkKey === key);
        return evaluation ? evaluationPercentile(evaluation) : null;
    });
    // Same rule as the website: an exact composite requires all four audited
    // evaluations. Provisional 3/4 rows do not get a made-up score.
    if (percentiles.some((value) => value === null)) return null;
    const values = percentiles as number[];
    return values.reduce((sum, value) => sum + value, 0) / values.length;
};

const fetchPublishedAgenticIndices = async (): Promise<Map<string, number>> => {
    const map = new Map<string, number>();
    try {
        const response = await fetch(BENCHMARKS_URL);
        if (!response.ok) return map;
        const feed = (await response.json()) as PublishedBoard[];
        const board = Array.isArray(feed)
            ? feed.find((entry) => entry.slug === 'top-40-ai-agentic-coding' && entry.boardType === 'agentic')
            : undefined;
        for (const model of board?.content?.models ?? []) {
            if (!model.id) continue;
            const score = agenticIndexFromPublished(model);
            if (score !== null) map.set(model.id, score);
        }
    } catch {
        // Offline / endpoint down: popularity still works from the curated
        // prior + live Artificial Analysis indices.
    }
    return map;
};

export const fetchModelMeta = async (): Promise<Map<string, ModelMeta>> => {
    if (cachedMeta) return cachedMeta;
    if (inflight) return inflight;
    inflight = (async () => {
        try {
            const [response, agenticIndices] = await Promise.all([
                fetch(META_URL),
                fetchPublishedAgenticIndices(),
            ]);
            if (!response.ok) return new Map<string, ModelMeta>();
            const payload = (await response.json()) as { data?: MetaApiEntry[] };
            const entries = Array.isArray(payload.data) ? payload.data : [];
            const map = new Map<string, ModelMeta>();
            for (const entry of entries) {
                if (!entry.id) continue;
                const agenticId = supplementalModelFor(entry.id)?.agenticId;
                const agenticCodingIndex = agenticId ? agenticIndices.get(agenticId) : undefined;
                const modalities = entry.architecture?.output_modalities ?? entry.architecture?.modality?.split('->')[1]?.split('+');
                // The raw upstream description. OpenRouter's /api/v1/models field is a
                // ~225-char blurb that ends in "…" when the vendor wrote more — the
                // full write-up only lives on the (CORS-blocked) website, so when the
                // raw ends in an ellipsis we know the API already truncated it and
                // there's nothing longer to reveal. We keep the full API blurb (the
                // most we have) as the description and flag it truncated so the UI
                // links to the model page instead of a no-op "Read more".
                const rawDesc = entry.description ?? '';
                const upstreamTruncated = /\s*(?:\u2026|\.\.\.)\s*$/.test(rawDesc.trim());
                const scrubbedFull = rawDesc ? scrubFullDescription(rawDesc) : '';
                const clipped = rawDesc ? clipDescription(rawDesc) : '';
                map.set(entry.id, {
                    // When OpenRouter's API already truncated the blurb (ends in "…"),
                    // show the WHOLE API blurb un-clipped — it's only ~225 chars and
                    // the trailing "…" is OpenRouter's own, so hiding the last
                    // sentence-fragment by re-clipping would just lose the little we
                    // DO have. When NOT truncated, the clipped two-line blurb is the
                    // always-shown form (the longer form is fullDescription below).
                    description: rawDesc ? (upstreamTruncated ? scrubbedFull : clipped) : undefined,
                    // Only offer a longer form when the upstream did NOT already
                    // truncate AND scrubbing yields more than the clipped blurb.
                    fullDescription:
                        rawDesc && !upstreamTruncated && scrubbedFull.length > clipped.length + 1
                            ? scrubbedFull
                            : undefined,
                    descriptionTruncated: upstreamTruncated || undefined,
                    created: typeof entry.created === 'number' ? entry.created : undefined,
                    outputModalities: Array.isArray(modalities) ? modalities.map((m) => m.trim().toLowerCase()).filter(Boolean) : undefined,
                    huggingFaceId: entry.hugging_face_id ?? entry.huggingFaceId,
                    isOpenWeight: typeof entry.is_open_weight === 'boolean' ? entry.is_open_weight : undefined,
                    canonicalSlug: entry.canonical_slug,
                    knowledgeCutoff: entry.knowledge_cutoff,
                    expirationDate: entry.expiration_date,
                    supportedParameters: Array.isArray(entry.supported_parameters) ? entry.supported_parameters : undefined,
                    defaultParameters:
                        entry.default_parameters && Object.keys(entry.default_parameters).length > 0
                            ? entry.default_parameters
                            : undefined,
                    topProvider: entry.top_provider
                        ? {
                              contextLength: entry.top_provider.context_length,
                              maxCompletionTokens: entry.top_provider.max_completion_tokens,
                              isModerated: entry.top_provider.is_moderated,
                          }
                        : undefined,
                    reasoning: entry.reasoning
                        ? {
                              mandatory: entry.reasoning.mandatory,
                              defaultEnabled: entry.reasoning.default_enabled,
                              defaultEffort: entry.reasoning.default_effort,
                              supportedEfforts: entry.reasoning.supported_efforts,
                              supportsMaxTokens: entry.reasoning.supports_max_tokens,
                          }
                        : undefined,
                    pricing: entry.pricing,
                    reportedBenchmarks: entry.benchmarks
                        ? {
                              designArena: entry.benchmarks.design_arena
                                  ? { rank: entry.benchmarks.design_arena.rank, elo: entry.benchmarks.design_arena.elo }
                                  : undefined,
                              artificialAnalysis: entry.benchmarks.artificial_analysis
                                  ? {
                                        intelligenceIndex: entry.benchmarks.artificial_analysis.intelligence_index,
                                        codingIndex: entry.benchmarks.artificial_analysis.coding_index,
                                        agenticIndex: entry.benchmarks.artificial_analysis.agentic_index,
                                    }
                                  : undefined,
                          }
                        : undefined,
                    agenticCodingIndex,
                });
            }
            if (map.size > 0) cachedMeta = map; // only cache success — a blip retries next visit
            return map;
        } catch {
            return new Map<string, ModelMeta>();
        } finally {
            inflight = null;
        }
    })();
    return inflight;
};

// ── "New" badge ──────────────────────────────────────────────────────────────

// A model released within this window wears a "New" chip wherever it renders.
const NEW_WINDOW_DAYS = 30;

export const isNewModel = (created?: number): boolean => {
    if (!created) return false;
    return Date.now() / 1000 - created < NEW_WINDOW_DAYS * 86_400;
};

// Sort helper for the "Newest" section + the Newest sort order: created desc,
// unknown-created rows last (stable for equal keys).
export const byNewest = (meta: Map<string, ModelMeta>) => (a: CloudModel, b: CloudModel): number =>
    (meta.get(b.id)?.created ?? 0) - (meta.get(a.id)?.created ?? 0);

// ── Open source vs closed/proprietary ─────────────────────────────────────────
//
// OpenRouter now exposes an explicit `is_open_weight` flag; older payloads only
// had a Hugging Face id. The web app's supplemental table wins where it
// overrides an upstream mismatch, then the explicit flag, then the HF
// heuristic. A model whose enrichment hasn't loaded yet returns null so the UI
// can hide the chip rather than mislabel.
export const isOpenSourceModel = (id: string, meta: Map<string, ModelMeta>): boolean | null => {
    // The supplemental table is a synchronous known-answer override, so it can
    // classify a model even before the public enrichment request lands.
    const supplemental = supplementalModelFor(id);
    if (supplemental?.open !== undefined) return supplemental.open;
    const entry = meta.get(id);
    if (!entry) {
        // Same fallback the web uses for unclassified rows: known open-weight
        // labs are Open, unknown labs stay unknown until enrichment arrives.
        return OPEN_WEIGHT_PROVIDERS.has(providerKeyFor(id)) ? true : null;
    }
    if (typeof entry.isOpenWeight === 'boolean') return entry.isOpenWeight;
    return Boolean(entry.huggingFaceId) || OPEN_WEIGHT_PROVIDERS.has(providerKeyFor(id));
};

// ── Live + curated score accessors ─────────────────────────────────────────────
//
// The desktop reads the same Artificial Analysis indices the web page uses
// from OpenRouter's public model payload. These accessors are the ONE place the
// UI and the Models agent look up a score, so sorting, spotlight cards, detail
// specs, and chat recommendations cannot drift apart.

// Published SWE-Bench Verified figures, keyed by the web leaderboard id.
// The same table feeds the web's /models enrichment; kept in sync so the
// desktop's Popular score does not drift from the website.
export const SWE_VERIFIED_BY_ID: Record<string, number> = {
    "claude-opus-5": 97,
    "deepseek-v4-pro-0813": 96.4,
    "gpt-5-6-sol": 96.2,
    "grok-4-6": 95.6,
    "gpt-5-6-terra": 95.4,
    "glm-5-3": 95.4,
    "claude-fable-5": 95,
    "kimi-k3": 93.4,
    "gpt-5-6-luna": 93,
    "glm-5-3-flash": 92,
    "deepseek-v4-flash-0731": 88.8,
    "claude-opus-4-8": 88.6,
    "grok-4-5": 86.6,
    "muse-spark-1-2": 86.6,
    "qwen3-8-27b": 86,
    "claude-opus-4-8-claude-code": 85.8,
    "qwen3-8-max": 85.6,
    "glm-5-2": 82.8,
    "gpt-5-5": 82.6,
    "inkling-small": 82.2,
    "muse-spark-1-1": 82,
    "claude-opus-4-7": 82,
    "gemini-3-7-flash": 80.8,
    "gemini-3-8-flash": 80,
    "composer-2-5": 79.6,
    "gemini-3-6-flash": 79.6,
    "claude-sonnet-5": 79.6,
    "gemini-3-5-flash": 78.8,
    "gemini-3-1-pro-preview": 78.8,
    "gpt-5-4": 78.2,
    "claude-opus-4-6-thinking": 78.2,
    "kimi-k2-7-code": 78.2,
    "gpt-5-3-codex": 78,
    "inkling": 77.6,
    "claude-sonnet-4-6": 77.4,
    "deepseek-v4-pro": 77.4,
    "gpt-5-5-codex": 76.4,
    "claude-opus-4-5-thinking": 76.4,
};

export const parameterSummaryFor = (id: string): string | null =>
    supplementalModelFor(id)?.summary ?? null;

export const sweScoreFor = (id: string): number | null => {
    const supplemental = supplementalModelFor(id);
    return (
        supplemental?.swe ??
        (supplemental?.sweId ? SWE_VERIFIED_BY_ID[supplemental.sweId] : undefined) ??
        benchmarksFor(id)?.swe ??
        (withoutVariantSuffix(id) !== id ? benchmarksFor(withoutVariantSuffix(id))?.swe : undefined) ??
        null
    );
};

export const intelligenceIndexFor = (
    id: string,
    meta: Map<string, ModelMeta>,
): number | null => {
    const base = withoutVariantSuffix(id);
    const value =
        meta.get(id)?.reportedBenchmarks?.artificialAnalysis?.intelligenceIndex ??
        (base !== id ? meta.get(base)?.reportedBenchmarks?.artificialAnalysis?.intelligenceIndex : undefined);
    return typeof value === 'number' && Number.isFinite(value) ? value : null;
};

// "Coding" = the best available agentic-coding signal: ChatOSS's audited
// Agentic Coding Index (same as web), then Artificial Analysis' agentic/coding
// indices, then published SWE-bench Verified.
export const codingIndexFor = (
    id: string,
    meta: Map<string, ModelMeta>,
): number | null => {
    const base = withoutVariantSuffix(id);
    const entry =
        meta.get(id) ??
        (base !== id ? meta.get(base) : undefined);
    if (typeof entry?.agenticCodingIndex === 'number' && Number.isFinite(entry.agenticCodingIndex)) {
        return entry.agenticCodingIndex;
    }
    const aa = entry?.reportedBenchmarks?.artificialAnalysis;
    if (typeof aa?.agenticIndex === 'number' && Number.isFinite(aa.agenticIndex)) return aa.agenticIndex;
    if (typeof aa?.codingIndex === 'number' && Number.isFinite(aa.codingIndex)) return aa.codingIndex;
    return sweScoreFor(id);
};

// The web app's popularity formula, over the desktop's live catalog:
//   curated boost (or a catalog-order baseline) + coding*3 + intelligence*4
//   + SWE*1.5 - variant penalty.
// `catalogIndex` is the model's position in the live /api/models catalog, so a
// new model with no curated boost still lands sensibly instead of alphabetically
// after 18 hand-picked rows (the old "popular" bug).
export const popularityScoreFor = (
    model: CloudModel,
    meta: Map<string, ModelMeta>,
    catalogIndex: number,
): number => {
    const base = supplementalModelFor(model.id)?.boost ?? Math.max(0, 500 - catalogIndex * 2);
    const baseId = withoutVariantSuffix(model.id);
    const metaEntry = meta.get(model.id) ?? (baseId !== model.id ? meta.get(baseId) : undefined);
    const aa = metaEntry?.reportedBenchmarks?.artificialAnalysis;
    // Web's formula uses the audited ChatOSS Agentic Coding Index. When a
    // model isn't fully evidenced there, fall back to Artificial Analysis'
    // agentic index (a genuine agentic score) rather than a generic coding one.
    const coding =
        typeof metaEntry?.agenticCodingIndex === 'number'
            ? metaEntry.agenticCodingIndex
            : typeof aa?.agenticIndex === 'number'
              ? aa.agenticIndex
              : 0;
    const intelligence = intelligenceIndexFor(model.id, meta) ?? 0;
    const swe = sweScoreFor(model.id) ?? 0;
    return Math.round(
        base + coding * 3 + intelligence * 4 + swe * 1.5 + (isVariantModel(model.id) ? -400 : 0),
    );
};

// ── Modality / image-video filtering ──────────────────────────────────────────
//
// ChatOSS is for developers, not for creating images or videos. So the Models
// app HIDES models whose only/primary output is image or audio (image-gen,
// video-gen, audio-gen). A multimodal text+image model (e.g. a vision model that
// can ALSO emit an image) is NOT a generation model — it stays. The filter keys
// off output_modalities: a row is hidden when its outputs include "image" or
// "audio" but NOT "text" (i.e. it's a generation-only model). Unknown modalities
// (enrichment not loaded) are kept — never hide a model we don't have data for.
export const isGenerationOnlyModel = (id: string, meta: Map<string, ModelMeta>): boolean => {
    const entry = meta.get(id);
    const outs = entry?.outputModalities;
    if (!outs || outs.length === 0) return false; // unknown → keep
    const hasText = outs.includes('text');
    const hasGen = outs.some((m) => m === 'image' || m === 'audio' || m === 'video');
    return hasGen && !hasText;
};

// ── Release date formatting ───────────────────────────────────────────────────
//
// Renders a model's release date as a short "Released <Mon YYYY>" string from
// its `created` unix timestamp. Returns '' when there's no date (enrichment not
// loaded or the upstream has no created date for this id).
export const releaseDateLabel = (created?: number): string => {
    if (!created) return '';
    try {
        const date = new Date(created * 1000);
        const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
        return `Released ${months[date.getUTCMonth()] ?? ''} ${date.getUTCFullYear()}`.trim();
    } catch {
        return '';
    }
};

// ── Top-N by coding benchmark within a usage-draw bucket ──────────────────────
//
// For "best at coding in each usage level" (very low → very high): within a
// usage-draw bucket, rank by the best available agentic-coding benchmark
// (SWE-bench Verified first, then Terminal-Bench 2.1). Returns the top N ids
// sorted by score desc; unknown-score rows sink to the bottom (stable).
export const topByCodingInBucket = (
    catalog: CloudModel[],
    bucket: UsageDraw,
    n: number,
): CloudModel[] => {
    const inBucket = catalog.filter((m) => usageDrawFromPricing(m.pricing) === bucket);
    return inBucket
        .map((m) => {
            const bench = benchmarksFor(m.id);
            const score = bench ? (bench.swe ?? bench.terminal ?? -1) : -1;
            return { model: m, score };
        })
        .sort((a, b) => b.score - a.score)
        .slice(0, n)
        .map((entry) => entry.model);
};

// Top N Open Source models and top N Closed models, ranked by coding benchmark
// (SWE-bench Verified first, then Terminal-Bench 2.1). Requires enrichment to
// classify open/closed; returns empty arrays until meta loads.
export const topBySource = (
    catalog: CloudModel[],
    meta: Map<string, ModelMeta>,
    n: number,
): { open: CloudModel[]; closed: CloudModel[] } => {
    if (meta.size === 0) return { open: [], closed: [] };
    const ranked = (models: CloudModel[]) =>
        models
            .map((m) => ({ model: m, score: benchmarksFor(m.id)?.swe ?? benchmarksFor(m.id)?.terminal ?? -1 }))
            .sort((a, b) => b.score - a.score)
            .slice(0, n)
            .map((entry) => entry.model);
    const open = catalog.filter((m) => isOpenSourceModel(m.id, meta) === true);
    const closed = catalog.filter((m) => isOpenSourceModel(m.id, meta) === false);
    return { open: ranked(open), closed: ranked(closed) };
};

// ── ISO date formatting (knowledge cutoff / deprecation) ─────────────────────

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

// "Jan 2025" — short month/year, matching releaseDateLabel's idiom. Used for the
// model's training-data knowledge cutoff (Specs tab + the closed-model overview
// fact line). Returns '' for an absent/unparseable date.
export const knowledgeCutoffLabel = (iso?: string): string => {
    if (!iso) return '';
    const date = new Date(iso);
    if (Number.isNaN(date.getTime())) return '';
    return `${MONTHS[date.getUTCMonth()] ?? ''} ${date.getUTCFullYear()}`.trim();
};

// "Jul 15, 2026" — a fuller date than knowledgeCutoffLabel, for the deprecation
// banner where the exact retirement date matters more than the month/year.
export const expirationDateLabel = (iso?: string): string => {
    if (!iso) return '';
    const date = new Date(iso);
    if (Number.isNaN(date.getTime())) return '';
    return `${MONTHS[date.getUTCMonth()] ?? ''} ${date.getUTCDate()}, ${date.getUTCFullYear()}`.trim();
};

// ── Non-$ pricing facts (owner rule: never a dollar amount anywhere) ─────────
//
// Turns "which pricing keys exist, with a real (>0) rate" into short capability
// chips like "Prompt caching" — never the rate itself. Forward-compatible with
// pricing keys this file doesn't know the label for yet (e.g. a future cache-TTL
// tier): an unrecognized-but-present "*cache*" key still renders as a sensible
// chip instead of silently vanishing, so a schema addition upstream doesn't
// require a code change here to surface SOMETHING honest.
const PRICING_FACT_LABELS: Record<string, string> = {
    input_cache_read: 'Prompt caching',
    input_cache_write: 'Prompt caching',
    web_search: 'Web search',
    internal_reasoning: 'Reasoning tokens billed',
};

export const pricingFacts = (pricing?: ModelPricing): string[] => {
    if (!pricing) return [];
    const facts = new Set<string>();
    for (const [key, value] of Object.entries(pricing)) {
        if (key === 'prompt' || key === 'completion') continue; // base rates, not a "fact"
        if (!value) continue;
        const rate = Number.parseFloat(value);
        if (!Number.isFinite(rate) || rate <= 0) continue; // only keys with a real, non-zero rate
        const known = PRICING_FACT_LABELS[key];
        if (known) {
            facts.add(known);
            continue;
        }
        if (/cache/i.test(key)) {
            const ttl = key.match(/(\d+)\s*h(?:our)?/i);
            facts.add(ttl ? `${ttl[1]}h cache TTL` : 'Prompt caching');
            continue;
        }
        facts.add(key.replace(/_/g, ' '));
    }
    return Array.from(facts);
};

// ── Hugging Face model card (open-weight models only) ────────────────────────
//
// Open-weight models carry a Hugging Face id; HF serves the FULL model card
// (README.md) publicly and CORS-safely, unlike OpenRouter's upstream-truncated
// API blurb. Fetched ON DEMAND (only when the user clicks "Show more" in the
// Overview tab, never for the whole catalog) and cached in-memory for the app
// session — reopening the same model's card within this launch is instant and
// makes no network request. A fresh app launch starts with an empty cache.
const hfReadmeCache = new Map<string, string>();
const hfReadmeInflight = new Map<string, Promise<string>>();

// Strips a leading YAML frontmatter block (--- ... ---) from a Hugging Face
// README. Line-anchored and bounded (searches at most 500 lines for the closing
// delimiter) so a README that merely CONTAINS a "---" horizontal rule further
// down (common in longer model cards) can't be mistaken for an unclosed
// frontmatter block and have its whole body eaten.
export const stripYamlFrontmatter = (markdown: string): string => {
    const text = markdown.replace(/^﻿/, ''); // drop a leading BOM if present
    const lines = text.split(/\r?\n/);
    if ((lines[0] ?? '').trim() !== '---') return markdown;
    for (let i = 1; i < lines.length && i < 500; i += 1) {
        if (lines[i].trim() === '---') {
            let bodyStart = i + 1;
            if (lines[bodyStart] === '') bodyStart += 1; // swallow one blank separator line
            return lines.slice(bodyStart).join('\n');
        }
    }
    return markdown; // no closing delimiter found in a sane window — leave as-is
};

// Fetch + cache a Hugging Face model card, frontmatter stripped, trimmed. Throws
// on any failure (network, non-2xx, empty body) so callers can show an honest
// error + fall back to a plain link to the HF page — never a blank panel.
export const fetchHuggingFaceReadme = async (hfId: string): Promise<string> => {
    const cached = hfReadmeCache.get(hfId);
    if (cached !== undefined) return cached;
    const existingInflight = hfReadmeInflight.get(hfId);
    if (existingInflight) return existingInflight;
    const promise = (async () => {
        const path = hfId.split('/').map(encodeURIComponent).join('/');
        const response = await fetch(`https://huggingface.co/${path}/raw/main/README.md`);
        if (!response.ok) throw new Error(`Hugging Face returned ${response.status}`);
        const raw = await response.text();
        const stripped = stripYamlFrontmatter(raw).trim();
        if (!stripped) throw new Error('Empty model card');
        hfReadmeCache.set(hfId, stripped);
        return stripped;
    })();
    hfReadmeInflight.set(hfId, promise);
    try {
        return await promise;
    } finally {
        hfReadmeInflight.delete(hfId);
    }
};

// Synchronous cache peek — lets the UI re-expand a card instantly (no loading
// flash) after the user has collapsed then re-opened it in the same session.
export const getCachedHuggingFaceReadme = (hfId: string): string | undefined => hfReadmeCache.get(hfId);

// ── Per-provider endpoints (the Providers tab) ────────────────────────────────
//
// GET /api/v1/models/{author}/{slug}/endpoints is a SEPARATE public endpoint
// from the catalog-wide /api/v1/models fetch above — fetched ON DEMAND (only
// when the Providers tab is opened for a given model), never for the whole
// catalog. Upstream sends Cache-Control: no-store, so we keep our own session
// (in-memory, non-persisted) cache per model id to avoid re-fetching every time
// the same model's tab is reopened within the app's lifetime.
export interface ProviderEndpoint {
    providerName: string;
    contextLength?: number;
    maxCompletionTokens?: number;
    quantization?: string;
    status?: number;
    // status !== 0 (and reported at all) — the Providers table marks these rows
    // with a subtle "degraded" tag instead of hiding them.
    isDegraded: boolean;
    // A single compact 0-100 percentage from uptime_last_1d, falling back to
    // uptime_last_30m then uptime_last_5m — whichever the endpoint reports.
    // latency_last_30m / throughput_last_30m are always null in practice (per
    // the research pass) so no latency/throughput column is built.
    uptimePct?: number;
    // Non-$ capability chips derived from this endpoint's OWN pricing object
    // (see pricingFacts) — e.g. "Prompt caching". Never a dollar figure.
    capabilityFacts: string[];
}

interface EndpointApiEntry {
    provider_name?: string;
    context_length?: number;
    max_completion_tokens?: number | null;
    pricing?: ModelPricing;
    quantization?: string | null;
    status?: number;
    uptime_last_30m?: number | null;
    uptime_last_5m?: number | null;
    uptime_last_1d?: number | null;
    supported_parameters?: string[];
}

const ENDPOINTS_BASE = 'https://openrouter.ai/api/v1/models';

// Uptime is reported as a 0..1 fraction in practice; tolerate an already-0..100
// value defensively either way so a schema nuance can't render "0.998%".
const uptimePercent = (entry: EndpointApiEntry): number | undefined => {
    const raw = entry.uptime_last_1d ?? entry.uptime_last_30m ?? entry.uptime_last_5m;
    if (typeof raw !== 'number' || !Number.isFinite(raw)) return undefined;
    const pct = raw <= 1 ? raw * 100 : raw;
    return Math.max(0, Math.min(100, Math.round(pct * 10) / 10));
};

const fetchEndpointsForPath = async (path: string): Promise<ProviderEndpoint[] | null> => {
    const slash = path.indexOf('/');
    if (slash === -1) return null;
    const author = path.slice(0, slash);
    const slug = path.slice(slash + 1);
    if (!author || !slug) return null;
    const url = `${ENDPOINTS_BASE}/${encodeURIComponent(author)}/${encodeURIComponent(slug)}/endpoints`;
    const response = await fetch(url, { cache: 'no-store' });
    if (!response.ok) return null;
    const payload = (await response.json()) as { data?: { endpoints?: EndpointApiEntry[] } };
    const endpoints = payload.data?.endpoints;
    if (!Array.isArray(endpoints) || endpoints.length === 0) return null;
    return endpoints.map((entry) => ({
        providerName: entry.provider_name ?? 'Unknown provider',
        contextLength: entry.context_length ?? undefined,
        maxCompletionTokens: entry.max_completion_tokens ?? undefined,
        quantization: entry.quantization ?? undefined,
        status: entry.status,
        isDegraded: typeof entry.status === 'number' && entry.status !== 0,
        uptimePct: uptimePercent(entry),
        capabilityFacts: pricingFacts(entry.pricing),
    }));
};

const endpointsCache = new Map<string, ProviderEndpoint[]>();
const endpointsInflight = new Map<string, Promise<ProviderEndpoint[]>>();

// Fetch (or reuse the session cache for) a model's per-provider endpoints. Tries
// `id` first (as given, ":free"-style suffix included); if that path 404s or
// reports no endpoints AND a distinct `canonicalSlug` is known, retries with it
// — a routing variant's own slug sometimes has no endpoints of its own. Throws
// only when every candidate comes back empty, so the UI can show one honest
// error state instead of a silent blank table.
export const fetchModelEndpoints = async (id: string, canonicalSlug?: string): Promise<ProviderEndpoint[]> => {
    const cached = endpointsCache.get(id);
    if (cached) return cached;
    const existingInflight = endpointsInflight.get(id);
    if (existingInflight) return existingInflight;
    const promise = (async () => {
        const candidates = [id];
        if (canonicalSlug && canonicalSlug !== id) candidates.push(canonicalSlug);
        for (const candidate of candidates) {
            try {
                const result = await fetchEndpointsForPath(candidate);
                if (result && result.length > 0) {
                    endpointsCache.set(id, result);
                    return result;
                }
            } catch {
                // try the next candidate (or fall through to the throw below)
            }
        }
        throw new Error('No providers reported for this model');
    })();
    endpointsInflight.set(id, promise);
    try {
        return await promise;
    } finally {
        endpointsInflight.delete(id);
    }
};