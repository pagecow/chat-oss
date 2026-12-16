// Cloud backend integration for ChatOSS.
//
// The desktop app talks to the ChatOSS web app (a sibling Next.js app) for:
//   - auth (Supabase PKCE; the web app owns the Supabase project)
//   - cloud AI proxy (/api/chat, /api/embeddings → OpenRouter)
//   - tier + usage status (/api/me/status)
//
// Local Ollama models NEVER go through this path — they stay free, run against
// the local daemon, and are never proxied. This module is only consulted when
// the selected model is a CLOUD model (one the web app's tier gate allows).
//
// The web app handles ALL billing, usage tracking, and cap enforcement. The
// desktop just sends the right headers (Bearer token, x-chatoss-app, optional
// x-chatoss-web-search) and handles error responses (402/403/429). It does NOT
// track usage itself.

import { readAppData, writeAppData, hasDesktopBridge, openExternal } from './desktop';
import { windowLabel } from './windowRole';
import { pollUntil } from './statusPoll';
import { getDeviceId } from './deviceId';

// ── Config ──────────────────────────────────────────────────────────────────

// The web app's base URL. Hardcoded to the production ChatOSS domain — cloud AI
// requests (/api/chat, /api/embeddings), auth (/api/me/status, /api/desktop/*),
// and OAuth redirects all go here. This is NOT user-configurable: the desktop
// always talks to the real ChatOSS cloud, never a local dev server.
const WEB_URL = 'https://chatoss.ai';

export const getWebUrl = (): string => WEB_URL;

// Supabase project URL + public client key. The desktop establishes its OWN auth
// session (email/password, OAuth, token refresh) directly against Supabase's
// REST API, so it needs the same public key the web app's browser client uses.
// These are PUBLIC values (safe to ship in the client — they only identify the
// project; RLS protects the data), so the production pair is HARDCODED below,
// exactly like WEB_URL above. 🔴 Do NOT go back to env-only: `.env.local` is
// gitignored, so any build made outside the main working tree (a clean git
// worktree, CI's Windows/Linux runners) silently compiled a cloudless app —
// "Cloud sign-in isn't available in this build" — which shipped as the original
// v0.5.3 DMG and every CI Windows/Linux build before it.
//
// 🔴 The value below is the project's PUBLISHABLE key, NOT a legacy anon JWT.
// Supabase disabled this project's legacy anon / service_role API keys ONE-WAY
// on 2026-11-17: every `/auth/v1` call carrying the old anon JWT returns
// `401 Legacy API keys are disabled`, which broke sign-in, sign-up, the PKCE
// exchange, and the hourly `grant_type=refresh_token` call — so signed-in users
// were bounced to login at the access-token boundary. GoTrue accepts the
// publishable key on BOTH `apikey` and `Authorization: Bearer` (the exact shape
// of every auth call below), so only this value needed to change; no headers.
//
// The constant keeps its historical name on purpose. 🔴 Do NOT point it at
// PROD_SUPABASE_PUBLISHABLE_KEY — that constant is declared BELOW this line, so
// the reference throws in the temporal dead zone at module load. It is also a
// value-identical duplicate, kept because the store path reads its own constant.
//
// VITE_SUPABASE_URL / VITE_SUPABASE_ANON_KEY in .env.local still OVERRIDE the
// production pair (both must be set) for dev against a different Supabase
// project. 🔴 A stale override there is compiled into ANY build made from that
// working tree, so keep it on the publishable key too. Vite exposes only
// VITE_-prefixed vars; read once at module load.
const PROD_SUPABASE_URL = 'https://wljvzhilmxoavlxjuhaw.supabase.co';
const PROD_SUPABASE_ANON_KEY = 'sb_publishable_tVTd7fsKcYkIo4amZWQ2XQ_TnR0s9-S';

// 🔴 The two reads below MUST keep the literal text `import.meta.env.VITE_…`:
// that exact member expression is what Vite substitutes with the build-time
// value. Do NOT rewrite them to go through a variable (`const e =
// import.meta.env; e.VITE_…`) or optional chaining on `.env` — that defeats the
// static substitution and silently drops the dev override.
//
// They are wrapped in a closure + try/catch because `import.meta.env` only
// exists inside a Vite build/dev server. In a bare node/tsx process it is
// undefined, and an unguarded read THROWS AT MODULE LOAD — which made cloud.ts
// (and every module that value-imports it: ollama.ts, webTools.ts, kanbanTools.ts)
// impossible to load under the repo's `npx tsx src/…test.ts` convention. The
// closure keeps the substituted text intact while making the read import-safe.
const viteEnvVar = (read: () => string | undefined): string => {
    try {
        return read()?.trim() || '';
    } catch {
        return ''; // not running under Vite — fall back to the production pair
    }
};

const envSupabaseUrl = viteEnvVar(() => import.meta.env.VITE_SUPABASE_URL as string | undefined);
const envSupabaseAnonKey = viteEnvVar(() => import.meta.env.VITE_SUPABASE_ANON_KEY as string | undefined);
const useEnvSupabase = envSupabaseUrl.length > 0 && envSupabaseAnonKey.length > 0;

const SUPABASE_URL = useEnvSupabase ? envSupabaseUrl : PROD_SUPABASE_URL;
const SUPABASE_ANON_KEY = useEnvSupabase ? envSupabaseAnonKey : PROD_SUPABASE_ANON_KEY;

export const getSupabaseUrl = (): string => SUPABASE_URL;
export const getSupabaseAnonKey = (): string => SUPABASE_ANON_KEY;

// 🔴 The App Store cloud catalog (lib/storeCloud.ts → public.store_apps) needs
// the project's PUBLISHABLE key, NOT the legacy anon JWT. Supabase's PostgREST
// gateway started rejecting the legacy anon JWT with 401 "Invalid API key" on
// 2026-08-17 (verified live: anon JWT → 401; sb_publishable_ key → 200), and
// the project's legacy anon / service_role keys were then DISABLED one-way on
// 2026-11-17. The publishable key is the public client key (same exposure as
// anon: public value, RLS protects the data), and since that shutdown auth
// (/auth/v1) uses it too — PROD_SUPABASE_ANON_KEY above holds the SAME value.
// Used ONLY for the store's REST data calls. Env override
// (VITE_SUPABASE_PUBLISHABLE_KEY) for dev.
const PROD_SUPABASE_PUBLISHABLE_KEY = 'sb_publishable_tVTd7fsKcYkIo4amZWQ2XQ_TnR0s9-S';
const envSupabasePublishableKey = viteEnvVar(
    () => import.meta.env.VITE_SUPABASE_PUBLISHABLE_KEY as string | undefined,
);
const SUPABASE_PUBLISHABLE_KEY =
    envSupabasePublishableKey.length > 0 ? envSupabasePublishableKey : PROD_SUPABASE_PUBLISHABLE_KEY;
export const getSupabasePublishableKey = (): string => SUPABASE_PUBLISHABLE_KEY;

// Cloud is always configured now that the production pair is baked in; kept as
// a function because callers gate UI on it (and a future community build could
// legitimately blank it again).
export const isCloudConfigured = (): boolean => SUPABASE_URL.length > 0 && SUPABASE_ANON_KEY.length > 0;

// ── Types ───────────────────────────────────────────────────────────────────

export type TierId = 'free' | 'plus' | 'max';
// Mirrors the web app's lib/tiers.ts gate vocabulary:
//   "none"     (Free)   → no ChatOSS Cloud models (local, Ollama Cloud and the user's own API keys are free)
//   "low"      (legacy Starter) → cheapest third of cloud models (low-usage open source)
//   "mid"      (legacy)  → cheapest two-thirds (unused since Plus moved to "all")
//   "frontier"           → most expensive third (top-tier closed models)
//   "all"      (Plus/Max) → the entire catalog (open source + closed)
// NOTE: Plus and Max share gate "all" — Plus gets every model (including closed
// frontier). The gate alone therefore CAN'T tell those tiers apart; they differ
// only in their monthly usage cap (tier.usageCapUsd), not in model access.
// Legacy plan ids (starter/pro/ultra) are archived in Stripe but still resolvable;
// normalizeAccountStatus maps them (starter→plus, pro→max, ultra→max) so legacy
// subscribers don't get locked out. The BYOK plan was RETIRED in v1.38.0 (bring-
// your-own-key is free in the open-source app); the web app still reports 'byok'
// for its few legacy holders (older desktop builds depend on that), so
// normalizeAccountStatus maps it to a plain Free account.
export type CloudModelGate = 'none' | 'low' | 'mid' | 'frontier' | 'all';

export interface CloudTier {
    id: TierId;
    name: string;
    monthlyUsd: number;
    usageCapUsd: number | null;
    cloudModelGate: CloudModelGate;
}

export interface CloudAccountStatus {
    email: string | null;
    plan: TierId;
    tier: CloudTier;
    isPro: boolean;
    currentPeriodEnd: string | null;
    cancelAtPeriodEnd: boolean;
    status: string | null;
    usageSpendUsd: number;
    usageCapUsd: number | null;
    usageRemainingUsd: number | null;
}

// The desktop's view of the signed-in user + their tier. `accessToken` is the
// Supabase access token used as the Bearer for /api/chat and /api/me/status.
export interface CloudSession {
    userId: string;
    email: string | null;
    accessToken: string;
    refreshToken: string;
    expiresAt: number; // epoch ms
}

// A cloud model entry shown in the picker. Cloud models are identified by their
// OpenRouter id (e.g. "anthropic/claude-3.5-sonnet"), NOT an Ollama tag. They
// never hit the local daemon.
export interface CloudModel {
    id: string; // OpenRouter model id
    name: string; // display name
    contextLength?: number | null;
    tier: TierId; // the lowest tier that unlocks it
    // Capability tags shown as badges in the picker, same vocabulary as local
    // Ollama models: 'thinking' | 'tools' | 'vision'. Optional; absent = none shown.
    capabilities?: string[];
    pricing?: { prompt?: string; completion?: string };
}

// ── Cloud model catalog ────────────────────────────────────────────────────
//
// The list of available cloud (OpenRouter) models is fetched live from the web
// app's /api/models endpoint, which now returns a TIER-SPECIFIC catalog: the
// server slices the OpenRouter catalog by the caller's cloudModelGate (low for
// Starter, mid for Plus, all for Pro/Ultra). So /api/models already excludes
// models the user can't run — the desktop mostly needs to handle the
// unavailable/upgrade states for models a user has SAVED that later fell out of
// their gate (e.g. a saved closed-frontier model on a Plus plan), and to guide
// upgrades with the right wording.
//
// A tiny fallback list (FALLBACK_MODELS) is kept for the rare case the fetch
// fails (network error, the web app is down, etc.) so the picker isn't empty.
// The `tier` field on each model is the lowest tier that unlocks it; /api/models
// doesn't include per-model tier info, so entries default to 'max'. Client-side
// gating now keys off the user's gate (low/mid/all), not the per-model tier.
//
// Model ids are real OpenRouter slugs ("anthropic/claude-3.5-sonnet").

// ── Banned models ──────────────────────────────────────────────────────────
// Certain creators are banned platform-wide by owner decision (2026-07-24):
// they must never appear, be browsed, be saved, or run in ChatOSS — anywhere.
// OpenRouter model ids are `author/slug`; each banned creator ships every model
// under its own author prefix (e.g. `x-ai/grok-4.5`, `openai/gpt-5.5`,
// `meta/llama-4.1`, `meta-llama/llama-4-scout`, `bytedance-seed/uie-1.5`). Matching
// that prefix is the authoritative signal — it keys off the creator, not a
// model name that could be reused by another publisher. OpenRouter also marks
// alias/redirect models with a leading `~` (e.g. `~openai/gpt-5.5`); we strip it
// before matching so alias variants are banned too. This predicate is the
// single choke point: every model entry point (catalog fetches, fallback list,
// saved models, picker, runtime) filters through it.
const BANNED_AUTHOR_PREFIXES = ['x-ai/', 'openai/', 'meta/', 'meta-llama/', 'bytedance-seed/'];

export const isBannedModel = (id: string): boolean => {
    const trimmed = (id || '').trim().toLowerCase();
    if (!trimmed) return false;
    // OpenRouter prefixes alias/redirect model ids with `~`; strip it so the
    // alias variant of a banned creator is caught too (e.g. `~openai/gpt-5.5`).
    const normalized = trimmed.startsWith('~') ? trimmed.slice(1) : trimmed;
    return BANNED_AUTHOR_PREFIXES.some((prefix) => normalized.startsWith(prefix));
};

// A small fallback catalog used only if the live /api/models fetch doesn't
// return a list (e.g. a free/signed-out user, whom /api/models 401s, or a
// network error). Just enough current, well-known models so the picker isn't
// empty. Paid users see the live, tier-gated OpenRouter catalog instead of this.
const FALLBACK_MODELS: CloudModel[] = [
    // Context + capabilities are real, current specs (verified 2026-07). All five
    // ship a 1M-class context except Kimi's 256K. The `tier` field is a coarse
    // lowest-unlock hint (not surfaced in the picker); the gate does the work.
    { id: 'z-ai/glm-5.2', name: 'GLM-5.2', tier: 'plus', contextLength: 1000000, capabilities: ['thinking', 'tools'] },
    { id: 'moonshotai/kimi-k2.7-code', name: 'Kimi K2.7 Code', tier: 'plus', contextLength: 262144, capabilities: ['thinking', 'tools', 'vision'] },
    { id: 'anthropic/claude-fable-5', name: 'Fable 5', tier: 'max', contextLength: 1000000, capabilities: ['thinking', 'tools', 'vision'] },
    { id: 'google/gemini-3.5-flash', name: 'Gemini 3.5 Flash', tier: 'plus', contextLength: 1048576, capabilities: ['thinking', 'tools', 'vision'] },
];

// The fallback catalog is also the legacy exported constant for callers that
// still import CLOUD_MODELS (kept for back-compat; App.tsx now uses the fetched
// list instead). Banned models (e.g. xAI) are stripped so a hardcoded entry can
// never resurrect a banned creator even if someone edits FALLBACK_MODELS above.
export const CLOUD_MODELS: CloudModel[] = FALLBACK_MODELS.filter((model) => !isBannedModel(model.id));

// The set of fallback cloud model ids (for fast membership checks).
const FALLBACK_MODEL_IDS = new Set(CLOUD_MODELS.map((model) => model.id));

// The shape of one entry in the /api/models response (snake_case from the web
// app). Mapped to our CamelCase CloudModel below.
interface ApiModelEntry {
    id?: string;
    name?: string;
    context_length?: number | null;
    // Optional capability tags from /api/models (see deriveCapabilities in the
    // web app's lib/openrouter.ts). Mapped straight onto CloudModel.capabilities.
    capabilities?: string[];
    pricing?: { prompt?: string; completion?: string };
}

// Fetch the live cloud model catalog from the web app's /api/models endpoint.
// Requires the user's Supabase access token (Bearer). The server returns a
// TIER-SPECIFIC slice (low/mid/all per the caller's cloudModelGate), so the
// result is already gated — no client-side per-model filtering needed. Entries
// default tier to 'max' (the response carries no per-model tier). On any
// failure (non-OK, parse error, network error) returns FALLBACK_MODELS so the
// picker is never empty.
export const fetchCloudModels = async (token: string): Promise<CloudModel[]> => {
    if (!token) return FALLBACK_MODELS;
    try {
        const response = await fetch(`${WEB_URL}/api/models`, {
            headers: { Authorization: `Bearer ${token}` },
        });
        if (!response.ok) return FALLBACK_MODELS;
        const data = (await response.json()) as ApiModelEntry[];
        if (!Array.isArray(data) || data.length === 0) return FALLBACK_MODELS;
        return data
            .filter((entry) => typeof entry.id === 'string' && entry.id.length > 0)
            .filter((entry) => !isBannedModel(entry.id as string))
            .map(cloudModelFromEntry);
    } catch {
        return FALLBACK_MODELS;
    }
};

// Map one /api/models entry to a CloudModel. Shared by the gated fetch above and
// the public browse fetch below.
const cloudModelFromEntry = (entry: ApiModelEntry): CloudModel => ({
    id: entry.id as string,
    name: entry.name?.trim() || (entry.id as string),
    contextLength: entry.context_length ?? null,
    // /api/models carries no per-model tier gating (the server already sliced
    // the list by the caller's gate), so default to the highest tier.
    tier: 'max',
    capabilities: Array.isArray(entry.capabilities) ? entry.capabilities : undefined,
    pricing: entry.pricing ? { prompt: entry.pricing.prompt, completion: entry.pricing.completion } : undefined,
});

// Fetch the cloud catalog for BROWSING — the Models app's discovery surface.
// Unlike fetchCloudModels (which sends the user's token and 401s free/signed-out
// users), this hits the PUBLIC browse path (`/api/models?browse=1`) with no auth,
// so anyone can browse the catalog to discover + save models. Running a saved
// cloud model is still gated by the /api/chat proxy — browsing ≠ access.
//
// Returns [] on any failure (network, or an older web deploy without the browse
// path) so the Models app degrades to "no cloud models to browse" rather than
// erroring. Deliberately does NOT fall back to FALLBACK_MODELS: the browse list
// should be the real catalog or nothing, not a stale hardcoded set.
export const fetchBrowsableCloudModels = async (): Promise<CloudModel[]> => {
    try {
        const response = await fetch(`${WEB_URL}/api/models?browse=1`);
        if (!response.ok) return [];
        const data = (await response.json()) as ApiModelEntry[];
        if (!Array.isArray(data)) return [];
        return data
            .filter((entry) => typeof entry.id === 'string' && entry.id.length > 0)
            .filter((entry) => !isBannedModel(entry.id as string))
            .map(cloudModelFromEntry);
    } catch {
        return [];
    }
};

// Is `name` a cloud (OpenRouter) model id rather than a local Ollama tag?
// Cloud ids contain a "/" (e.g. "anthropic/claude-3.5-sonnet"); Ollama tags use
// "family:tag". A "/" with no ":" is a strong OpenRouter-id signal.
export const isCloudModel = (name: string): boolean => {
    const trimmed = (name || '').trim();
    if (!trimmed) return false;
    if (FALLBACK_MODEL_IDS.has(trimmed)) return true;
    // A "/" with no ":" is a strong OpenRouter-id signal; Ollama tags are "a:b".
    return trimmed.includes('/') && !trimmed.includes(':');
};

// The cloud model a cloud-only user (paid plan, no local models) should default
// to, or null to keep the current model. The current default may already be a
// cloud model (a saved pick from a prior session or a conversation's own
// choice) — only a LOCAL Ollama tag needs replacing. BYOK (userkey::) defaults
// run through the custom-chat path without Ollama, so they are an explicit pick
// too and are never overridden. We prefer the user's own SAVED shortlist (their
// explicit picks), then fall back to the live tier-gated catalog — so a
// BRAND-NEW cloud user, who has saved nothing yet, still gets a runnable cloud
// default instead of the unpullable local `gemma4:12b`. Banned models are
// skipped in either source. The caller owns persistence + the one-shot guard;
// this is the pure decision.
export const cloudDefaultModel = (
    currentModel: string,
    savedCloud: CloudModel[],
    catalogCloud: CloudModel[],
    hasLocalModels: boolean,
): string | null => {
    const current = (currentModel || '').trim();
    if (!current) return null;
    if (hasLocalModels) return null; // an Ollama user — never override
    if (isCloudModel(current)) return null; // already a cloud default
    if (current.startsWith('userkey::')) return null; // BYOK — explicit pick
    const candidate =
        savedCloud.find((model) => !isBannedModel(model.id))?.id ??
        catalogCloud.find((model) => !isBannedModel(model.id))?.id;
    if (!candidate) return null;
    return candidate;
};

// Cloud models the user's gate allows, given a catalog and the gate from
// /api/me/status (tier.cloudModelGate). The web app now gates per tier:
//   "none"     (Free/BYOK) → no cloud models
//   "low"      (legacy Starter) → the catalog as-is (server already sliced to the
//                          cheapest third — low-usage open source models)
//   "all"      (Plus/Max) → the full catalog (open source + closed
//                          frontier; Plus gets every model, just fewer slots)
// /api/models returns the already-sliced list, so for any non-none gate the
// whole fetched catalog is allowed. The per-model `tier` field is a coarse hint
// kept for forward-compat / fallback; it is NOT the gate of record.
export const cloudModelsForGate = (gate: CloudModelGate, catalog: CloudModel[] = FALLBACK_MODELS): CloudModel[] => {
    if (gate === 'none') return [];
    // low / mid / all: the server-sliced catalog is what the user can run.
    return catalog;
};

// The lowest tier that unlocks a given cloud model id, or null if unknown.
// Looks up the model in the provided catalog (defaults to the fallback list).
export const tierForCloudModel = (modelId: string, catalog: CloudModel[] = FALLBACK_MODELS): TierId | null => {
    const model = catalog.find((entry) => entry.id === modelId);
    return model ? model.tier : null;
};

// ── Tier-aware model gating (legacy Starter/Plus/Pro/Ultra vocabulary) ──────────
//
// The web app now slices the OpenRouter catalog into thirds by cost and assigns
// each tier a gate: Starter → "low" (cheapest third), Plus → "mid" (cheapest
// two-thirds, open source only — closed frontier excluded), Pro/Ultra → "all"
// (closed frontier unlocked). /api/models returns the already-sliced list for
// the caller's tier, so the PICKER never offers a model the user can't run.
//
// The gating MESSAGES below are for the cases the picker can't pre-filter:
//   • The Models app's BROWSE surface (?browse=1) returns the FULL catalog, so a
//     Starter/Plus user sees closed-frontier models they can't run. Selecting one
//     needs a specific, tier-aware explanation (not a generic "upgrade").
//   • A SAVED model can fall out of a user's gate after a downgrade, or a Plus
//     user may have saved a closed-frontier model before the gate tightened.
//
// To classify WHY a model is blocked, we reproduce the web app's third-slicing
// heuristic on the full browse catalog (sort by completion-token price, split
// into thirds). "Closed frontier" = the most-expensive third (the "frontier"
// slice). "Above the low-usage allowance" = anything NOT in the cheapest third
// (i.e. a Starter user reaching past "low"). We NEVER name dollar amounts —
// per product direction the UI speaks in "low-usage", "higher-draw", and
// "closed frontier" terms only.

// Sort a catalog cheapest → most expensive by completion-token price (fallback
// to prompt, then 0), matching the web app's getModelsForTier heuristic.
const sortByCost = (catalog: CloudModel[]): CloudModel[] =>
    [...catalog].sort((a, b) => {
        const cost = (m: CloudModel) =>
            Number.parseFloat(m.pricing?.completion ?? m.pricing?.prompt ?? '0') || 0;
        return cost(a) - cost(b);
    });

// Is `modelId` a closed-frontier model — i.e. in the most-expensive third of the
// full catalog (the "frontier" slice that only Pro/Ultra unlock)? Returns false
// when the model isn't in the catalog (we can't classify it, so we don't claim
// it's closed-frontier — the caller falls back to a generic upgrade message).
export const isClosedFrontierModel = (modelId: string, fullCatalog: CloudModel[]): boolean => {
    const ranked = sortByCost(fullCatalog);
    const idx = ranked.findIndex((m) => m.id === modelId);
    if (idx < 0) return false;
    const third = Math.ceil(ranked.length / 3);
    return idx >= ranked.length - third;
};

// Is `modelId` above the Starter low-usage allowance — i.e. NOT in the cheapest
// third of the full catalog? Used to give a Starter user the specific "above
// your low-usage allowance" message instead of the generic closed-frontier one.
// Returns false when the model isn't classifiable.
export const isAboveLowUsageAllowance = (modelId: string, fullCatalog: CloudModel[]): boolean => {
    const ranked = sortByCost(fullCatalog);
    const idx = ranked.findIndex((m) => m.id === modelId);
    if (idx < 0) return false;
    const third = Math.ceil(ranked.length / 3);
    return idx >= third; // outside the cheapest third
};

// Does the user's gate allow running `modelId`? The allowed catalog is the
// tier-sliced list from /api/models (passed in by the caller); a model present
// in it is runnable. Free (gate 'none') allows nothing.
export const gateAllowsModel = (gate: CloudModelGate, modelId: string, allowedCatalog: CloudModel[]): boolean => {
    if (gate === 'none') return false;
    return allowedCatalog.some((m) => m.id === modelId);
};

// The tier-aware upgrade message for a model the user can't run, or null when no
// specific message applies (caller should use a generic upgrade nudge). Uses the
// full browse catalog to classify the model. NEVER mentions dollar amounts.
export const cloudModelUpgradeMessage = (
    gate: CloudModelGate,
    modelId: string,
    fullCatalog: CloudModel[],
): string | null => {
    if (gate === 'all') return null; // Plus/Max can run everything
    if (gateAllowsModel(gate, modelId, fullCatalog)) return null; // actually allowed
    if (gate === 'none') {
        return 'Cloud models need a paid ChatOSS plan. Upgrade to use them.';
    }
    // Closed frontier = the most-expensive third, unlocked on Plus and above.
    if (isClosedFrontierModel(modelId, fullCatalog)) {
        return 'Closed frontier models are available on Plus and higher. Upgrade to unlock them.';
    }
    // Starter's low-usage allowance = the cheapest third. Anything above it that
    // isn't closed-frontier (the mid slice) needs the low-usage message.
    if (gate === 'low' && isAboveLowUsageAllowance(modelId, fullCatalog)) {
        return "This model uses more than your Starter plan's low-usage allowance. Upgrade to Plus or higher to use higher-draw models.";
    }
    // Plus reaching into a frontier model that didn't classify as closed-frontier
    // (e.g. a model missing from the browse catalog) — keep it generic but on-vocab.
    return 'This model isn’t included in your plan. Upgrade to unlock more models.';
};

// The upgrade URL for gating messages. Prefer the in-app upgrade flow (the
// account page, which lists plans and handles the desktop handoff); the pricing
// page is the public fallback.
export const CLOUD_UPGRADE_URL = `${WEB_URL}/account?tab=billing`;
export const CLOUD_PRICING_URL = `${WEB_URL}/pricing`;

// ── Client-side gate mirror ───────────────────────────────────────────────────
// The paid-plan gate (cloudStatus.tier.cloudModelGate) lives in App.tsx React
// state, but the OpenRouter proxy enforces it server-side (it rejects free users
// with 402/403). The NATIVE Ollama Cloud path has NO proxy to reject — a signed-in
// local daemon would happily serve `:cloud` models for free — so ChatOSS must gate
// it CLIENT-side, inside streamChat (a non-React module). This module-level mirror
// is kept in sync by App.tsx's cloudStatus effect (see setCloudModelGate) so
// streamChat can read the current gate synchronously, the same way getCachedSession
// exposes the session. Defaults to 'none' (free) until the first status resolves.
let cachedGate: CloudModelGate = 'none';
export const setCloudModelGate = (gate: CloudModelGate): void => {
    cachedGate = gate;
};
export const getCloudModelGate = (): CloudModelGate => cachedGate;

// ── Secure token storage ────────────────────────────────────────────────────
//
// The Supabase session (access + refresh tokens) is persisted to the app's
// application-data directory (~/Library/Application Support/<bundle>/ChatOSS on
// macOS) via the Rust bridge — the same secure, no-TCC-prompt location the
// content store uses. localStorage would expose it to any script in the
// webview; the app-data file is owned by the app. Off-desktop (browser preview)
// we fall back to localStorage so the auth flow is still testable.

const SESSION_FILE = 'cloud-session.json';
const LOCAL_STORAGE_SESSION_KEY = 'chatoss.cloudSession.v1';

const readSessionFile = async (): Promise<string | null> => {
    if (hasDesktopBridge()) return readAppData(SESSION_FILE);
    return localStorage.getItem(LOCAL_STORAGE_SESSION_KEY);
};

const writeSessionFile = async (content: string): Promise<void> => {
    if (hasDesktopBridge()) {
        await writeAppData(SESSION_FILE, content);
    } else {
        localStorage.setItem(LOCAL_STORAGE_SESSION_KEY, content);
    }
};

const clearSessionFile = async (): Promise<void> => {
    if (hasDesktopBridge()) {
        // writeAppData can't delete; overwrite with empty and let loadSession
        // treat an unparseable/empty file as "no session".
        await writeAppData(SESSION_FILE, '');
    } else {
        localStorage.removeItem(LOCAL_STORAGE_SESSION_KEY);
    }
};

// In-memory cache of the current session, so callers don't re-read the file on
// every request. Loaded once at startup (see App.tsx) and updated on
// login/refresh/logout.
let cachedSession: CloudSession | null = null;

export const loadSession = async (force = false): Promise<CloudSession | null> => {
    if (cachedSession && !force) return cachedSession;
    try {
        const raw = await readSessionFile();
        if (!raw) return null;
        const parsed = JSON.parse(raw) as Partial<CloudSession>;
        if (!parsed.accessToken || !parsed.refreshToken || !parsed.userId) return null;
        cachedSession = {
            userId: parsed.userId,
            email: parsed.email ?? null,
            accessToken: parsed.accessToken,
            refreshToken: parsed.refreshToken,
            expiresAt: parsed.expiresAt ?? 0,
        };
        return cachedSession;
    } catch {
        return null;
    }
};

export const saveSession = async (session: CloudSession): Promise<void> => {
    cachedSession = session;
    await writeSessionFile(JSON.stringify(session));
    broadcastSessionChanged();
};

export const clearSession = async (): Promise<void> => {
    cachedSession = null;
    await clearSessionFile();
    broadcastSessionChanged();
};

export const getCachedSession = (): CloudSession | null => cachedSession;

// ── Cross-window session sync ──────────────────────────────────────────────
// The session file (cloud-session.json) lives in the shared app-data dir, so
// every window of the app reads the SAME tokens. But the auth flow is
// leader-only (the one-time handoff/PKCE code can only be exchanged once), and
// a token refresh runs in whichever window happens to need it — without a
// broadcast, the OTHER windows keep a stale cachedSession and their UI stays
// "signed out" even though the shared file was just updated. So after every
// saveSession/clearSession we broadcast 'cloud-session-changed' (skipping our
// own emit by label, like setting-changed), and every window re-reads the file
// + drops its cachedSession so the fresh tokens propagate.
//
// Off-desktop (browser preview) everything no-ops: no emits, no listener.

const SESSION_EVENT = 'cloud-session-changed';
const sessionHandlers = new Set<() => void>();
let sessionListenerStarted = false;

const ensureSessionListener = (): void => {
    if (sessionListenerStarted || !hasDesktopBridge()) return;
    sessionListenerStarted = true;
    void import('@tauri-apps/api/event')
        .then(({ listen }) =>
            listen<{ source: string }>(SESSION_EVENT, (event) => {
                const payload = event.payload;
                if (!payload || payload.source === windowLabel()) return; // our own write
                // Drop the cache so the re-read picks up the freshly saved tokens
                // (a stale cachedSession would shadow the file for the rest of the
                // session — the exact bug that left secondary windows signed out).
                cachedSession = null;
                for (const handler of sessionHandlers) handler();
            }),
        )
        .catch(() => {});
};

/** Register a handler fired when ANOTHER window saves/clears the session.
 *  Returns an unsubscribe. The handler should re-read the session (loadSession)
 *  and refresh its cloud status. */
export const onSessionChanged = (handler: () => void): (() => void) => {
    ensureSessionListener();
    sessionHandlers.add(handler);
    return () => {
        sessionHandlers.delete(handler);
    };
};

const broadcastSessionChanged = (): void => {
    if (!hasDesktopBridge()) return;
    void import('@tauri-apps/api/event')
        .then(({ emit }) => emit(SESSION_EVENT, { source: windowLabel() }))
        .catch(() => {
            // best-effort; a missed emit only delays a cross-window refresh
        });
};

// Is the cached access token still valid (with a 60s margin so we refresh
// before it expires mid-request)?
export const isSessionValid = (session: CloudSession | null): boolean => {
    if (!session) return false;
    return session.expiresAt > Date.now() + 60_000;
};

// ── Auth: Supabase PKCE + /api/me/status + token refresh ─────────────────────

// The Supabase token endpoint (OAuth2 standard). Used to refresh the access
// token with the refresh token, without re-opening the browser.
//
// 🔴 SINGLE-FLIGHT, keyed by the refresh token. All ChatOSS windows share ONE
// process (and therefore this module instance), so concurrent callers — e.g.
// several windows firing the same scheduled Auto run right after an update
// restart — must share ONE refresh request. GoTrue ROTATES the refresh token
// on first use: N simultaneous refreshes with the same token mean 1 succeeds
// and N-1 fail with invalid_grant, and those runs die with "Your cloud session
// has expired. Sign in again to use cloud models." even though the user is
// signed in (the second symptom of the 4×-run bug). Sharing the in-flight
// promise makes every concurrent caller receive the SAME refreshed session.
let refreshInFlight: { token: string; promise: Promise<CloudSession | null> } | null = null;

async function refreshAccessToken(refreshToken: string): Promise<CloudSession | null> {
    if (!isCloudConfigured()) return null;
    if (refreshInFlight && refreshInFlight.token === refreshToken) return refreshInFlight.promise;
    const promise = (async (): Promise<CloudSession | null> => {
        try {
            const response = await fetch(`${SUPABASE_URL}/auth/v1/token?grant_type=refresh_token`, {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    apikey: SUPABASE_ANON_KEY,
                    Authorization: `Bearer ${SUPABASE_ANON_KEY}`,
                },
                body: JSON.stringify({ refresh_token: refreshToken }),
            });
            if (!response.ok) return null;
            const data = (await response.json()) as {
                access_token?: string;
                refresh_token?: string;
                expires_in?: number;
                user?: { id?: string; email?: string };
            };
            if (!data.access_token || !data.refresh_token) return null;
            const session: CloudSession = {
                userId: data.user?.id ?? cachedSession?.userId ?? '',
                email: data.user?.email ?? cachedSession?.email ?? null,
                accessToken: data.access_token,
                refreshToken: data.refresh_token,
                expiresAt: Date.now() + (data.expires_in ?? 3600) * 1000,
            };
            await saveSession(session);
            return session;
        } catch {
            return null;
        }
    })();
    refreshInFlight = { token: refreshToken, promise };
    try {
        return await promise;
    } finally {
        if (refreshInFlight?.promise === promise) refreshInFlight = null;
    }
}

// Resolve a usable access token, refreshing if the cached one is near expiry.
// Returns null if the session can't be recovered (caller should prompt
// re-login).
export const ensureAccessToken = async (): Promise<string | null> => {
    let session = cachedSession;
    if (!session) session = await loadSession();
    if (!session) return null;
    if (isSessionValid(session)) return session.accessToken;
    const refreshed = await refreshAccessToken(session.refreshToken);
    if (refreshed) return refreshed.accessToken;
    // The refresh failed. One cause is a LOST RACE: another window refreshed
    // with the same token first (GoTrue rotates refresh tokens, so our token
    // was already spent) and saved NEWER tokens to the shared session file.
    // Re-read the file (bypassing the in-memory cache) and use the newer
    // session if it is valid — the user is still signed in, so the turn should
    // proceed instead of dying with a bogus "sign in again" error.
    const latest = await loadSession(true);
    if (latest && latest.refreshToken !== session.refreshToken && isSessionValid(latest)) {
        return latest.accessToken;
    }
    return null;
};

// Open the browser to the web app's login page to start the PKCE flow. The web
// app's Supabase client redirects back to chatoss://auth/callback?code=…, which
// the Tauri deep-link handler captures (see main.rs + handleAuthCallback).
export const startCloudLogin = async (): Promise<void> => {
    // ?desktop=1 tells the web app this sign-in came from the desktop, so after
    // the user signs in (and picks a plan — there are no free cloud plans), the
    // account page hands the session back to the app via chatoss://auth?code=…
    // automatically. See app/account/desktop-handoff.tsx in the web app.
    const url = `${getWebUrl()}/login?desktop=1`;
    if (hasDesktopBridge()) {
        await openExternal(url);
    } else {
        window.open(url, '_blank');
    }
};

// Open the browser to the web app's SIGN-UP page for a brand-new user. The
// ?desktop=1 intent makes the web app set the chatoss_desktop cookie, so the
// exact same funnel as startCloudLogin applies after account creation: /account
// hands the session back via chatoss://auth?code=… once the user signs in and
// picks a plan — the web app lands every new account on the Billing tab.
// Used by the model picker's "Create account" push (ModelSelector: cloud models
// are greyed out until the user has a paid plan) and the cloud login sheet.
export const startCloudSignup = async (): Promise<void> => {
    const url = `${getWebUrl()}/signup?desktop=1`;
    if (hasDesktopBridge()) {
        await openExternal(url);
    } else {
        window.open(url, '_blank');
    }
};

// Open the browser to the web app's account/billing page — every "Choose a
// plan" / "Upgrade" action (App.tsx handleCloudUpgrade → the picker's greyed
// cloud rows, the login sheet, upgrade prompts) for a user who is signed in but
// can't run cloud models yet: a free account can't (cloud models require a PAID
// plan), and a BYOK plan runs only the user's own keys. Opens the billing tab
// directly (?tab=billing) so the user lands on the plan picker (cloud plans +
// BYOK) instead of the account overview. (After checkout the account page hands
// the paid session back via chatoss://auth?code=… automatically.)
export const openCloudAccountPage = async (): Promise<void> => {
    const url = `${getWebUrl()}/account?tab=billing`;
    if (hasDesktopBridge()) {
        await openExternal(url);
    } else {
        window.open(url, '_blank');
    }
};

// ── PKCE verifier (OAuth) ─────────────────────────────────────────────────────
//
// The desktop drives its OWN PKCE OAuth flow (Google/GitHub). PKCE requires a
// random `code_verifier` minted when we build the authorize URL, plus the
// SHA-256 `code_challenge` derived from it that we hand to Supabase's
// /auth/v1/authorize. When the provider redirects back to
// chatoss://auth/callback?code=…, we exchange the code together with the
// ORIGINAL verifier. Because that browser round-trip can even relaunch the app,
// the verifier is PERSISTED (same secure app-data file the session uses;
// localStorage in the browser preview) — an in-memory value wouldn't survive a
// cold start. The encoding matches @supabase/auth-js exactly (base64url of the
// raw SHA-256 bytes, method 's256'), so GoTrue verifies our challenge the same
// way it verifies the web app's.
const PKCE_VERIFIER_FILE = 'pkce-verifier.txt';
const LOCAL_STORAGE_VERIFIER_KEY = 'chatoss.pkceVerifier.v1';

const savePkceVerifier = async (verifier: string): Promise<void> => {
    if (hasDesktopBridge()) await writeAppData(PKCE_VERIFIER_FILE, verifier);
    else localStorage.setItem(LOCAL_STORAGE_VERIFIER_KEY, verifier);
};

const loadPkceVerifier = async (): Promise<string | null> => {
    if (hasDesktopBridge()) {
        const raw = await readAppData(PKCE_VERIFIER_FILE);
        return raw && raw.trim() ? raw.trim() : null;
    }
    return localStorage.getItem(LOCAL_STORAGE_VERIFIER_KEY);
};

const clearPkceVerifier = async (): Promise<void> => {
    // writeAppData can't delete; overwrite empty and treat that as "no verifier".
    if (hasDesktopBridge()) await writeAppData(PKCE_VERIFIER_FILE, '');
    else localStorage.removeItem(LOCAL_STORAGE_VERIFIER_KEY);
};

// base64url (no padding) of raw bytes — the encoding PKCE uses for the challenge.
const base64UrlEncode = (bytes: Uint8Array): string => {
    let binary = '';
    for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
    return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
};

// A fresh, high-entropy code_verifier: 32 random bytes → 43-char base64url string
// (within RFC 7636's 43–128 range, all from the unreserved set A–Za–z0–9-_).
const generateCodeVerifier = (): string => {
    const bytes = new Uint8Array(32);
    crypto.getRandomValues(bytes);
    return base64UrlEncode(bytes);
};

// Derive the code_challenge from the verifier. Prefer s256 (SHA-256, what
// Supabase's PKCE flow expects); fall back to "plain" only if SubtleCrypto is
// unavailable (it isn't in the packaged app's secure context — this mirrors
// auth-js's own guard).
const deriveCodeChallenge = async (
    verifier: string,
): Promise<{ challenge: string; method: 's256' | 'plain' }> => {
    if (typeof crypto !== 'undefined' && crypto.subtle && typeof crypto.subtle.digest === 'function') {
        const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier));
        return { challenge: base64UrlEncode(new Uint8Array(digest)), method: 's256' };
    }
    return { challenge: verifier, method: 'plain' };
};

// Exchange a Supabase PKCE `code` (from the chatoss://auth/callback deep link)
// for a session. This is the desktop's own PKCE completion — it calls Supabase's
// token endpoint directly with the anon key AND the original code_verifier that
// signInWithOAuth persisted (PKCE fails server-side without it). The verifier is
// single-use, so we clear it after the attempt whether or not it succeeded.
export const exchangePkceCode = async (code: string): Promise<CloudSession | null> => {
    if (!isCloudConfigured()) return null;
    const codeVerifier = await loadPkceVerifier();
    // No stored verifier → this code didn't originate from our authorize call
    // (stale/unknown link), so a PKCE exchange can't complete. Bail out.
    if (!codeVerifier) return null;
    try {
        const response = await fetch(`${SUPABASE_URL}/auth/v1/token?grant_type=pkce`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                apikey: SUPABASE_ANON_KEY,
                Authorization: `Bearer ${SUPABASE_ANON_KEY}`,
            },
            body: JSON.stringify({ auth_code: code, code_verifier: codeVerifier }),
        });
        if (!response.ok) return null;
        const data = (await response.json()) as {
            access_token?: string;
            refresh_token?: string;
            expires_in?: number;
            user?: { id?: string; email?: string };
        };
        if (!data.access_token || !data.refresh_token) return null;
        const session: CloudSession = {
            userId: data.user?.id ?? '',
            email: data.user?.email ?? null,
            accessToken: data.access_token,
            refreshToken: data.refresh_token,
            expiresAt: Date.now() + (data.expires_in ?? 3600) * 1000,
        };
        await saveSession(session);
        return session;
    } catch {
        return null;
    } finally {
        await clearPkceVerifier();
    }
};

// ── Desktop-native sign-in (email/password + OAuth) ───────────────────────────
//
// The web app's /login page is a plain email/password form that redirects to
// /account (a web route) — it does NOT redirect back to chatoss://, so the
// "open browser to {webUrl}/login → Supabase redirects to chatoss://auth/callback"
// flow described in the spec can't work without modifying the web app (out of
// scope). Instead the desktop establishes its OWN Supabase session directly,
// using the same public anon key the web app's browser client uses, via the
// standard Supabase Auth REST endpoints (/auth/v1/token). No
// @supabase/supabase-js dependency is needed — these are plain fetch calls.
//
// Two flows:
//   - Email/password: signInWithPassword() below. Works immediately, zero
//     dashboard config. This is the primary desktop login path.
//   - OAuth (Google/GitHub): signInWithOAuth() opens the browser to Supabase's
//     /auth/v1/authorize endpoint with redirectTo=chatoss://auth/callback. The
//     provider signs the user in in the browser, then Supabase redirects back
//     to chatoss://auth/callback?code=…, which the Tauri deep-link handler
//     captures and we exchange via exchangePkceCode(). NOTE: the chatoss://
//     callback URL must be registered as an allowed redirect URL in the
//     Supabase dashboard (Auth → URL Configuration → Redirect URLs) — a one-time
//     dashboard step, not a code change. Until that's done, email/password is
//     the working path.

// The result of a sign-in attempt. `error` is a user-facing string (Supabase
// returns machine codes like "Invalid login credentials"); `notConfirmed` is
// set when the account exists but the email isn't verified yet.
export interface SignInResult {
    session: CloudSession | null;
    error?: string;
    notConfirmed?: boolean;
}

// Map a Supabase error response body to a user-facing message.
const supabaseErrorMessage = (body: unknown): { message: string; notConfirmed: boolean } => {
    const e = body as { error_code?: string; msg?: string; message?: string; code?: string };
    const code = e.error_code ?? e.code;
    if (code === 'invalid_credentials' || code === 'invalid login credentials')
        return { message: 'Wrong email or password.', notConfirmed: false };
    if (code === 'email_not_confirmed' || code === 'email_not_verified')
        return { message: 'Please confirm your email first, then try again.', notConfirmed: true };
    if (code === 'user_not_found')
        return { message: 'No account found with that email.', notConfirmed: false };
    if (code === 'user_already_exists' || code === 'email_exists')
        return { message: 'An account with that email already exists. Try signing in instead.', notConfirmed: false };
    if (code === 'weak_password')
        return { message: 'That password is too weak — use at least 6 characters.', notConfirmed: false };
    return { message: e.msg ?? e.message ?? 'Something went wrong. Please try again.', notConfirmed: false };
};

// Sign in with email/password directly against Supabase's token endpoint. This
// is the primary desktop login path — no browser redirect needed.
export const signInWithPassword = async (email: string, password: string): Promise<SignInResult> => {
    if (!isCloudConfigured())
        return { session: null, error: 'Cloud isn’t configured. Add your Supabase URL and anon key in Settings.' };
    try {
        const response = await fetch(`${SUPABASE_URL}/auth/v1/token?grant_type=password`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                apikey: SUPABASE_ANON_KEY,
                Authorization: `Bearer ${SUPABASE_ANON_KEY}`,
            },
            body: JSON.stringify({ email, password }),
        });
        if (!response.ok) {
            let body: unknown = {};
            try { body = await response.json(); } catch { /* non-JSON */ }
            const { message, notConfirmed } = supabaseErrorMessage(body);
            return { session: null, error: message, notConfirmed };
        }
        const data = (await response.json()) as {
            access_token?: string;
            refresh_token?: string;
            expires_in?: number;
            user?: { id?: string; email?: string };
        };
        if (!data.access_token || !data.refresh_token)
            return { session: null, error: 'Sign in failed. Please try again.' };
        const session: CloudSession = {
            userId: data.user?.id ?? '',
            email: data.user?.email ?? email,
            accessToken: data.access_token,
            refreshToken: data.refresh_token,
            expiresAt: Date.now() + (data.expires_in ?? 3600) * 1000,
        };
        await saveSession(session);
        return { session };
    } catch {
        return { session: null, error: 'Could not reach the cloud service. Check your connection.' };
    }
};

// The result of a sign-up attempt. When `needsConfirmation` is true the account
// was created but Supabase requires the user to confirm their email before a
// session exists (no tokens are returned yet).
export interface SignUpResult {
    session: CloudSession | null;
    error?: string;
    needsConfirmation?: boolean;
}

// Create an account with email/password directly against Supabase's signup
// endpoint (same public anon key as sign-in). If the project has email
// confirmation enabled, signup returns a user but no tokens → needsConfirmation;
// otherwise it returns a session and the user is signed in immediately.
export const signUpWithPassword = async (email: string, password: string): Promise<SignUpResult> => {
    if (!isCloudConfigured())
        return { session: null, error: 'Cloud isn’t configured in this build.' };
    try {
        const response = await fetch(`${SUPABASE_URL}/auth/v1/signup`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                apikey: SUPABASE_ANON_KEY,
                Authorization: `Bearer ${SUPABASE_ANON_KEY}`,
            },
            body: JSON.stringify({ email, password }),
        });
        if (!response.ok) {
            let body: unknown = {};
            try { body = await response.json(); } catch { /* non-JSON */ }
            const { message } = supabaseErrorMessage(body);
            return { session: null, error: message };
        }
        const data = (await response.json()) as {
            access_token?: string;
            refresh_token?: string;
            expires_in?: number;
            user?: { id?: string; email?: string };
            id?: string;
            email?: string;
        };
        // Email confirmation ON: a user is created but no tokens are issued until
        // the user clicks the confirmation link.
        if (!data.access_token || !data.refresh_token) {
            return { session: null, needsConfirmation: true };
        }
        const session: CloudSession = {
            userId: data.user?.id ?? data.id ?? '',
            email: data.user?.email ?? data.email ?? email,
            accessToken: data.access_token,
            refreshToken: data.refresh_token,
            expiresAt: Date.now() + (data.expires_in ?? 3600) * 1000,
        };
        await saveSession(session);
        return { session };
    } catch {
        return { session: null, error: 'Could not reach the cloud service. Check your connection.' };
    }
};

// Begin an OAuth (Google/GitHub) sign-in via PKCE. We mint a code_verifier,
// persist it, and send the derived code_challenge on the authorize URL so
// Supabase runs the PKCE flow and redirects back with ?code=… (NOT the implicit
// flow's #access_token fragment). After the user authenticates in the browser,
// Supabase redirects to chatoss://auth/callback?code=… which the deep-link
// handler captures and completes via exchangePkceCode() (using the persisted
// verifier). Requires the chatoss:// callback URL registered as an allowed
// Redirect URL in the Supabase dashboard (Auth → URL Configuration).
//
// 🔴 The code_challenge is REQUIRED. Without it Supabase falls back to the
// implicit flow and returns tokens in the URL *fragment* (#access_token=…),
// which a custom-scheme deep link cannot carry to a query-param parser — the
// callback then looks empty and the sign-in silently stalls.
export const signInWithOAuth = async (provider: 'google' | 'github'): Promise<void> => {
    if (!isCloudConfigured()) return;
    const redirect = 'chatoss://auth/callback';
    const verifier = generateCodeVerifier();
    await savePkceVerifier(verifier);
    const { challenge, method } = await deriveCodeChallenge(verifier);
    const url =
        `${SUPABASE_URL}/auth/v1/authorize?provider=${provider}` +
        `&redirect_to=${encodeURIComponent(redirect)}` +
        `&code_challenge=${encodeURIComponent(challenge)}` +
        `&code_challenge_method=${method}`;
    if (hasDesktopBridge()) {
        await openExternal(url);
    } else {
        window.open(url, '_blank');
    }
};

// Web → desktop session handoff (the primary sign-in path now that auth is
// web-centric). The browser — signed into chatoss.ai and on a chosen plan —
// mints a single-use code via /api/desktop/link and redirects to
// chatoss://auth?code=<code>; the deep-link handler passes that code here. We
// POST it to /api/desktop/exchange, which verifies the code and returns a REAL
// Supabase session (access + refresh tokens) minted server-side. We save it as
// our own session — identical in effect to signing in — so the app is fully
// authenticated and its plan reflects whatever the user just purchased.
export const exchangeDesktopCode = async (code: string): Promise<CloudSession | null> => {
    try {
        const response = await fetch(`${getWebUrl()}/api/desktop/exchange`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ code }),
        });
        if (!response.ok) return null;
        const data = (await response.json()) as {
            user?: { id?: string; email?: string };
            session?: { access_token?: string; refresh_token?: string; expires_in?: number } | null;
        };
        const tokens = data.session;
        if (!tokens?.access_token || !tokens?.refresh_token) return null;
        const session: CloudSession = {
            userId: data.user?.id ?? '',
            email: data.user?.email ?? null,
            accessToken: tokens.access_token,
            refreshToken: tokens.refresh_token,
            expiresAt: Date.now() + (tokens.expires_in ?? 3600) * 1000,
        };
        await saveSession(session);
        return session;
    } catch {
        return null;
    }
};

// Poll the web app for the current tier + usage, distinguishing a genuine auth
// failure (401 — the token is invalid; a re-login is needed) from a TRANSIENT
// failure (network error / 5xx — the server hiccuped; the session is still good).
// 🔴 Conflating the two was a bug: a transient blip on a background poll would
// clear the session and disable the cloud model rows for a paid, signed-in user.
type AccountStatusResult =
    | { ok: true; status: CloudAccountStatus }
    | { ok: false; reason: 'unauthorized' | 'transient' };

// Normalize a raw /api/me/status payload into a complete CloudAccountStatus.
// The per-tier concurrent-cloud-model limit was removed product-wide (2026-09):
// the server no longer sends `tier.concurrentModels` and the desktop enforces
// NO per-plan limit on how many cloud models run at once — the monthly usage
// cap (usageCapUsd) is the only remaining plan limit.
//
// Plan ids: the current tiers are free/plus/max. Legacy ids (starter/pro/ultra)
// are archived in Stripe but still resolvable, so they're MAPPED onto their
// successors (starter→plus, pro→max, ultra→max) instead of being dropped — a
// legacy subscriber must not be locked out. 'byok' (retired in v1.38.0: bring-
// your-own-key is free for everyone) becomes a plain Free account, and the
// BYOK device-registry payload (`byok`) is dropped — nothing is locked behind it
// any more. A genuinely unknown id defaults to 'free' (the safe, locked state).
export const normalizeAccountStatus = (raw: CloudAccountStatus): CloudAccountStatus => {
    const knownPlans: string[] = ['free', 'plus', 'max'];
    const legacyPlanMap: Record<string, TierId> = { starter: 'plus', pro: 'max', ultra: 'max', byok: 'free' };
    // The wire value is whatever the web app sends — not necessarily a current TierId.
    const rawPlan = raw.plan as string;
    // Strip the retired BYOK device-registry field before spreading.
    const { byok: _retiredByok, ...rest } = raw as CloudAccountStatus & { byok?: unknown };
    if (rawPlan === 'byok') {
        return {
            ...rest,
            plan: 'free',
            isPro: false,
            currentPeriodEnd: null,
            cancelAtPeriodEnd: false,
            tier: { id: 'free', name: 'Free', monthlyUsd: 0, usageCapUsd: null, cloudModelGate: 'none' },
        };
    }
    const plan: TierId = knownPlans.includes(rawPlan) ? (rawPlan as TierId) : (legacyPlanMap[rawPlan] ?? 'free');
    const gate: CloudModelGate = raw.tier?.cloudModelGate ?? 'none';
    return {
        ...rest,
        plan,
        tier: { ...raw.tier, id: plan, cloudModelGate: gate },
    };
};

const fetchAccountStatusResult = async (accessToken: string): Promise<AccountStatusResult> => {
    try {
        // 🔴 cache: 'no-store' is REQUIRED. This endpoint returns the live cloud
        // usage spend (usageSpendUsd / usageCapUsd), and the usage percentage shown
        // in the conversation gauge popover AND Settings → Usage is derived from it.
        // Without no-store, WKWebView serves a cached response for every refresh
        // (5-min poll, focus backstop, turn-end re-fetch) as long as the Bearer
        // token is unchanged — so the percentage FROZE while the user coded and only
        // corrected a day later when the access token rotated and busted the cache
        // (the "says 97% but should say 93%" bug). The turn-end refresh in App.tsx
        // re-fetches on completion, but it was fetching cached data, so it never
        // moved. Matches the model-catalog fetch in lib/modelMeta.ts. A query-string
        // cache-buster is also added (belt-and-suspenders for the aip:// proxy and
        // any intermediate) so identical URLs can't be served from any cache layer.
        // The `device` param is the anonymous per-device id (lib/deviceId.ts): the
        // web app uses it for desktop-device analytics (it also used to register
        // this device against the retired BYOK lifetime unlock). A device-id
        // failure must not block the status fetch, so it degrades to omitting
        // the param.
        const deviceId = await getDeviceId().catch(() => '');
        const bust = `?_t=${Date.now()}${deviceId ? `&device=${encodeURIComponent(deviceId)}` : ''}`;
        const response = await fetch(`${getWebUrl()}/api/me/status${bust}`, {
            headers: { Authorization: `Bearer ${accessToken}` },
            cache: 'no-store',
        });
        if (response.status === 401) return { ok: false, reason: 'unauthorized' };
        if (!response.ok) return { ok: false, reason: 'transient' };
        const data = (await response.json()) as CloudAccountStatus;
        return { ok: true, status: normalizeAccountStatus(data) };
    } catch {
        return { ok: false, reason: 'transient' };
    }
};

// Back-compat wrapper: the current tier + usage, or null on ANY failure (401 or
// transient). Prefer getAccountStatus for callers that need to tell them apart.
export const fetchAccountStatus = async (accessToken: string): Promise<CloudAccountStatus | null> => {
    const result = await fetchAccountStatusResult(accessToken);
    return result.ok ? result.status : null;
};

// Convenience: get a usable access token AND the current account status in one
// call. Distinguishes three failure modes so callers react correctly:
//   'no-session' — never signed in.
//   'expired'    — the token is invalid (401) and refresh failed; the session is
//                  cleared here so a re-login is prompted.
//   'transient'  — a network/5xx blip; the session is LEFT INTACT and the caller
//                  should keep its last-known-good status and retry later, NOT
//                  sign the user out.
export const getAccountStatus = async (): Promise<
    { status: CloudAccountStatus; token: string } | { status: null; reason: 'no-session' | 'expired' | 'transient' }
> => {
    const token = await ensureAccessToken();
    if (!token) {
        const session = await loadSession();
        return { status: null, reason: session ? 'expired' : 'no-session' };
    }
    const result = await fetchAccountStatusResult(token);
    if (result.ok) return { status: result.status, token };
    if (result.reason === 'unauthorized') {
        // 401 — the token is expired and refresh failed. Clear the session so a
        // re-login is prompted.
        await clearSession();
        return { status: null, reason: 'expired' };
    }
    // Transient failure — don't touch the session; the caller keeps its state.
    return { status: null, reason: 'transient' };
};

// A paid (non-free) plan is what unlocks cloud models — there are no free cloud
// plans. Used as the stop-condition for the post-upgrade re-poll below.
export const isPaidPlan = (status: CloudAccountStatus): boolean => status.plan !== 'free';

// Whether the user is a PAID cloud user — signed in AND with a non-`none` gate.
// This is the "paying user" predicate for app-wide web-search-always-on: a paid
// user gets background web search in every chat input regardless of the globe
// toggle, with the conservative-use system-prompt hint. A signed-in-but-free
// Ollama account does NOT count here (its web search still rides the local
// daemon's experimental endpoints, gated on the globe toggle + sign-in).
export const isPaidCloudUser = (
    cloudSignedIn: boolean | undefined,
    cloudGate: CloudModelGate | undefined,
): boolean => !!cloudSignedIn && cloudGate !== undefined && cloudGate !== 'none';

export type AccountStatusPollOutcome =
    | 'paid' // the plan became non-free
    | 'timeout' // still free when the budget ran out
    | 'signed-out' // no recoverable session (never signed in / expired)
    | 'cancelled'; // a newer poll superseded this one

// Re-poll /api/me/status until the plan turns paid (or we time out).
//
// WHY: the web app mirrors Stripe into its `subscriptions` DB asynchronously
// (the webhook lands seconds-to-minutes after checkout), and /api/me/status
// reads that mirror. Right after the web→desktop handoff the mirror can still
// say `free`, so a single refresh reflects the OLD plan and the desktop would
// otherwise wait out the 5-minute status interval before flipping to Plus.
// Instead we re-check every `intervalMs` (default 5s) for up to `timeoutMs`
// (default 90s), calling `onStatus` with each snapshot so the UI updates the
// instant the plan flips. The first check is immediate.
//
// The loop stops early on a paid plan, on a lost session, or when superseded
// (pass a shared `isCancelled` so a newer handoff/focus poll can cancel this
// one). `getStatus`/`delay`/`now` are injectable so the control flow is unit
// tested via the dependency-free pollUntil in statusPoll.ts.
export const pollAccountStatusUntilPaid = async (
    onStatus: (status: CloudAccountStatus) => void,
    options: {
        intervalMs?: number;
        timeoutMs?: number;
        isCancelled?: () => boolean;
        getStatus?: typeof getAccountStatus;
        delay?: (ms: number) => Promise<void>;
        now?: () => number;
    } = {},
): Promise<AccountStatusPollOutcome> => {
    const getStatus = options.getStatus ?? getAccountStatus;
    const outcome = await pollUntil<CloudAccountStatus>({
        fetch: async () => {
            const result = await getStatus();
            if (result.status) return result.status;
            // Transient blip → undefined: keep polling (don't end as 'signed-out').
            // No recoverable session ('no-session'/'expired') → null: stop.
            return result.reason === 'transient' ? undefined : null;
        },
        isDone: isPaidPlan,
        onValue: onStatus,
        intervalMs: options.intervalMs ?? 5_000,
        timeoutMs: options.timeoutMs ?? 90_000,
        isCancelled: options.isCancelled,
        delay: options.delay,
        now: options.now,
    });
    return outcome === 'done' ? 'paid' : outcome === 'stop' ? 'signed-out' : outcome;
};

// ── Cloud proxy error handling ───────────────────────────────────────────────
//
// Lives in the dependency-free cloudErrors.ts (unit-testable with npx tsx);
// re-exported here so existing importers keep working.
export {
    extractCloudErrorMessage,
    parseCloudProxyError,
    cloudProxyErrorMarkdown,
    CloudProxyError,
    type CloudProxyErrorInfo,
} from './cloudErrors';
import { extractCloudErrorMessage, parseCloudProxyError, CloudProxyError } from './cloudErrors';

// ── Cloud chat streaming (the /api/chat proxy branch) ────────────────────────
//
// The web app's /api/chat proxies to OpenRouter and streams the response back
// as OpenAI-compatible SSE: `data: {…}\n\n` lines, terminated by `data: [DONE]`.
// Each chunk is a chat-completion delta:
//   { choices: [{ delta: { content?, tool_calls?, reasoning? }, finish_reason? }], usage? }
//
// The desktop's existing streamChat() parses Ollama NDJSON, so the cloud branch
// needs its OWN parser here that yields the same ChatChunk shape the chat
// engines already consume. This avoids touching every caller — streamChat()
// just delegates here when the model is a cloud model.
//
// Cloud models send `x-chatoss-app` (which section) and optionally
// `x-chatoss-web-search: true` (server-side web search). The proxy records
// usage itself; the desktop does NOT track usage.

import type { ChatChunk, ChatTurn, ThinkLevel, ToolDefinition } from './ollama';
import { createCloudStreamReducer, type CloudStreamEvent } from './cloudStreamReducer';
import { ollamaTurnsToOpenAI } from './cloudMessages';
import { isReasoningMandatoryError, markReasoningLocked } from './reasoningSupport';
import {
    isForcedToolChoiceLocked,
    isForcingToolChoice,
    isToolChoiceRejection,
    markForcedToolChoiceLocked,
} from './toolChoiceSupport';

export interface StreamCloudChatOptions {
    model: string;
    messages: ChatTurn[];
    tools?: ToolDefinition[];
    think?: boolean | ThinkLevel;
    toolChoice?: 'auto' | 'required' | 'none';
    temperature?: number;
    webSearch?: boolean;
    appTag: 'chat' | 'kanban' | 'code' | 'desktop';
    signal?: AbortSignal;
}

// Parse OpenAI SSE `data:` lines from a response body, yielding the parsed JSON
// payload of each event. Handles chunk boundaries (a `data:` line split across
// reads) by buffering partial text. Ignores empty lines, comments, and the
// terminal `data: [DONE]`.
async function* streamSse(body: ReadableStream<Uint8Array>): AsyncGenerator<Record<string, unknown>> {
    const reader = body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    try {
        while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            buffer += decoder.decode(value, { stream: true });
            const lines = buffer.split('\n');
            // Keep the last (possibly partial) line in the buffer.
            buffer = lines.pop() ?? '';
            for (const line of lines) {
                const trimmed = line.trim();
                if (!trimmed.startsWith('data:')) continue;
                const payload = trimmed.slice(5).trim();
                if (!payload || payload === '[DONE]') continue;
                try {
                    yield JSON.parse(payload) as Record<string, unknown>;
                } catch {
                    // Partial JSON across a chunk boundary — skip; the next
                    // read completes it. (The proxy's own usage scanner has the
                    // same tolerance, per its comments.)
                }
            }
        }
        // Flush any trailing line.
        const trimmed = buffer.trim();
        if (trimmed.startsWith('data:')) {
            const payload = trimmed.slice(5).trim();
            if (payload && payload !== '[DONE]') {
                try { yield JSON.parse(payload) as Record<string, unknown>; } catch { /* ignore */ }
            }
        }
    } finally {
        reader.releaseLock();
    }
}

// Stream a chat completion from the cloud proxy, yielding ChatChunks in the
// same shape streamChat() yields for local Ollama models. Throws
// CloudProxyError on 401/402/403/429 so the engine can show an upgrade prompt.
export async function* streamCloudChat(options: StreamCloudChatOptions): AsyncGenerator<ChatChunk> {
    const token = await ensureAccessToken();
    if (!token) {
        throw new CloudProxyError({
            status: 401,
            message: 'Your cloud session has expired. Sign in again to use cloud models.',
            upgrade: false,
        });
    }

    const headers: Record<string, string> = {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
        'x-chatoss-app': options.appTag,
    };
    if (options.webSearch) headers['x-chatoss-web-search'] = 'true';

    // 🔴 A forced tool_choice is a NUDGE, not a requirement — and some providers
    // reject it outright (see ./toolChoiceSupport for the two verified 400s).
    // Never send the forcing value to a model already known to refuse it; the
    // retry below teaches us about the rest, once each.
    const forcingToolChoice = isForcingToolChoice(options.toolChoice);
    const dropForcedToolChoiceUpFront = forcingToolChoice && isForcedToolChoiceLocked(options.model);

    const buildBody = (opts: { includeReasoning: boolean; includeToolChoice: boolean }): Record<string, unknown> => ({
        model: options.model,
        messages: ollamaTurnsToOpenAI(options.messages),
        stream: true,
        stream_options: { include_usage: true },
        ...(options.temperature !== undefined ? { temperature: options.temperature } : {}),
        // Ollama's `think` setting used to be silently dropped on the OpenRouter
        // branch. Preserve the user's effort choice using OpenRouter's reasoning
        // object (boolean true = provider default; false = explicitly disabled).
        ...(opts.includeReasoning && options.think !== undefined
            ? {
                  reasoning:
                      typeof options.think === 'string'
                          ? { effort: options.think }
                          : options.think
                            ? { enabled: true }
                            : { effort: 'none' },
              }
            : {}),
        // Forward the agent tool schemas the engines assembled (read_file, board
        // CRUD, ask_question, …). Client-side web_search/web_fetch are omitted
        // upstream — cloud models use x-chatoss-web-search for server-side search.
        ...(options.tools && options.tools.length ? { tools: options.tools } : {}),
        // Recovery from a narration/repetition failure can require the next
        // response to be a real tool call. Omit for ordinary auto-selection, and
        // omit the FORCING value entirely when the provider rejects it (a 400
        // would cost the whole turn; auto-selection only costs the nudge).
        ...(options.toolChoice && (opts.includeToolChoice || !forcingToolChoice)
            ? { tool_choice: options.toolChoice }
            : {}),
    });

    const post = async (body: Record<string, unknown>): Promise<Response> => {
        try {
            return await fetch(`${getWebUrl()}/api/chat`, {
                method: 'POST',
                headers,
                signal: options.signal,
                body: JSON.stringify(body),
            });
        } catch (err) {
            if ((err as Error).name === 'AbortError') throw err;
            throw new CloudProxyError({
                status: 0,
                message: `Could not reach the cloud service: ${(err as Error).message}`,
                upgrade: false,
            });
        }
    };

    // Chat shows this text: prefer the JSON body's message string over dumping
    // raw JSON in the transcript. The rejection sniffs below stay on the RAW
    // text (the regexes must see the provider's exact words).
    const readable = (raw: string): string => {
        try {
            return extractCloudErrorMessage(JSON.parse(raw)) || raw;
        } catch {
            return raw;
        }
    };

    // ── Degrade-and-retry ladder ────────────────────────────────────────────
    // Two request fields are rejected outright by SOME providers. Neither is
    // load-bearing: dropping one costs a nudge, while the 400 costs the whole
    // turn. Each is dropped at most once, and the model is remembered so later
    // turns skip the rejected field up front.
    //   • reasoning — Gemini Flash: "Reasoning is mandatory … cannot be disabled"
    //   • tool_choice: 'required' — OpenRouter server tools: "Server tool request
    //     failed"; DeepSeek thinking: "does not support this tool_choice"
    let includeReasoning = true;
    let includeToolChoice = !dropForcedToolChoiceUpFront;
    let response = await post(buildBody({ includeReasoning, includeToolChoice }));
    let firstDetail = '';

    // At most one retry per degradable field, so this loop is bounded at 2.
    for (let attempt = 0; (!response.ok || !response.body) && attempt < 2; attempt++) {
        // Structured rejection (402/403/429/401) → CloudProxyError with the
        // upgrade prompt. Never retried — the plan gate won't change mid-turn.
        const parsed = await parseCloudProxyError(response);
        if (parsed) {
            throw new CloudProxyError({
                status: parsed.status,
                message: parsed.message,
                upgrade: parsed.upgrade,
                spent: parsed.spent,
                cap: parsed.cap,
            });
        }
        let detail = '';
        try { detail = await response.text(); } catch { /* ignore */ }
        if (!firstDetail) firstDetail = detail;

        if (includeReasoning && options.think !== undefined && isReasoningMandatoryError(detail)) {
            // Remember that this model can't have reasoning disabled, so the
            // Fast/Thinking pills disable Fast for it from now on.
            markReasoningLocked(options.model);
            includeReasoning = false;
        } else if (includeToolChoice && forcingToolChoice && isToolChoiceRejection(detail)) {
            // Remember that this model refuses a forced tool_choice, so every
            // later turn sends plain auto-selection instead of paying for a 400.
            markForcedToolChoiceLocked(options.model);
            includeToolChoice = false;
        } else {
            break; // not a rejection we can degrade past
        }
        response = await post(buildBody({ includeReasoning, includeToolChoice }));
    }

    if (!response.ok || !response.body) {
        const parsed = await parseCloudProxyError(response);
        if (parsed) {
            throw new CloudProxyError({
                status: parsed.status,
                message: parsed.message,
                upgrade: parsed.upgrade,
                spent: parsed.spent,
                cap: parsed.cap,
            });
        }
        let detail = '';
        try { detail = await response.text(); } catch { /* ignore */ }
        throw new CloudProxyError({
            status: response.status,
            message:
                readable(detail) ||
                readable(firstDetail) ||
                `Cloud service returned ${response.status}.`,
            upgrade: false,
        });
    }

    // The per-event reduction lives in a pure, testable reducer
    // (createCloudStreamReducer in ./cloudStreamReducer) so the tool-call-emission
    // logic — the part that regressed when we moved off Ollama cloud — can be
    // unit-tested without the network/Tauri module graph. This loop just feeds
    // SSE events in.
    const reducer = createCloudStreamReducer();
    for await (const event of streamSse(response.body)) {
        yield reducer.push(event as CloudStreamEvent);
    }
    const tail = reducer.flush();
    if (tail) yield tail;
}