// Cloud-aware resolution of a model's context-window length.
//
// 🔴 THE BUG THIS FIXES: a model's window is source-dependent, but every engine
// used to read it from ONE place — Ollama's /api/show (getModelContextLength).
// For a CLOUD (OpenRouter) model id like "z-ai/glm-5.2" the daemon knows nothing,
// so /api/show returns null → contextWindow(null) collapses to DEFAULT_CONTEXT
// (4096). That's not just a wrong gauge: fitToContext then trims a 1M-context
// cloud conversation down to ~4k tokens. Cloud models carry their real
// contextLength in the cloud catalogs instead (the live /api/models list, the
// user's saved shortlist, and the hardcoded fallback), so resolve from there.
//
// Sources by model kind:
//   • Local Ollama models  → /api/show (getModelContextLength).
//   • Cloud OpenRouter ids → the cloud catalog (this module). NEVER Ollama.
//   • Custom "bring your own key" models → the provider's optional contextLength
//     (Settings → API Keys), else a 128k default (customModelContextLength in
//     lib/apiKeys.ts). Never Ollama — /api/show can't answer for a userkey:: id.
//     (Before: null → DEFAULT_CONTEXT 4096, which pegged the gauge at ~99% and
//     trimmed real history to ~4k for every custom model.)
//   • ":cloud"-suffixed Ollama-cloud models → treated as LOCAL: isCloudModelName
//     matches them, but /api/show (via the daemon proxy) DOES answer, so they
//     stay on the Ollama path (isCloudModel is false for them — it wants a "/").
//
// Used by all three chat engines (Chat/App.tsx, Kanban, Code) for both the token
// gauge and the fitToContext trim, so a cloud conversation is priced and trimmed
// against its actual window.

import { getModelContextLength } from './ollama';
import { isCloudModel, CLOUD_MODELS, type CloudModel } from './cloud';
import { savedCloudModels } from './savedModels';
import { isCustomModelName, customModelContextLength } from './apiKeys';

const isPositive = (value: number | null | undefined): value is number =>
    typeof value === 'number' && value > 0;

// The positive contextLength for a cloud (OpenRouter) model id, looked up across
// the known catalogs in priority order: the caller-supplied live catalog (most
// current), then the user's saved shortlist (what the picker actually shows —
// the active cloud model is always here), then the hardcoded fallback. null when
// no catalog knows the model or none records a positive window.
export const cloudCatalogContextLength = (modelId: string, catalog: CloudModel[] = []): number | null => {
    for (const list of [catalog, savedCloudModels(), CLOUD_MODELS]) {
        const found = list.find((model) => model.id === modelId)?.contextLength;
        if (isPositive(found)) return found;
    }
    return null;
};

// True for models whose context length does NOT come from the local Ollama
// daemon — OpenRouter cloud ids and custom bring-your-own-key models. Callers
// gate the "Ollama must be online" check on this so a cloud model still resolves
// its real window (and gauge) while the daemon is offline.
export const contextIndependentOfOllama = (name: string): boolean =>
    isCloudModel(name) || isCustomModelName(name);

// Resolve a model's context-window length, cloud-aware. `catalog` (optional) is
// the live /api/models list when a caller has it handy; the saved + fallback
// catalogs are always consulted too, so the active cloud model resolves even
// without it.
export const resolveModelContextLength = async (
    model: string,
    catalog: CloudModel[] = [],
    signal?: AbortSignal,
): Promise<number | null> => {
    // OpenRouter cloud ids ("vendor/model") — never known to Ollama.
    if (isCloudModel(model)) return cloudCatalogContextLength(model, catalog);
    // Custom bring-your-own-key models — provider override or the 128k default;
    // don't hit Ollama.
    if (isCustomModelName(model)) return customModelContextLength(model);
    // Local Ollama models (incl. ":cloud"-suffixed Ollama-cloud models).
    return getModelContextLength(model, signal);
};
