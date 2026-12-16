// The models the user "saved" to their picker shortlist from the Models app.
//
// Local Ollama models installed on this machine ALWAYS appear in the picker
// (see ModelSelector) — they're already on disk, so there's nothing to opt into.
// This list is therefore primarily the CLOUD (OpenRouter) models the user
// browsed and chose to surface in the selector, plus any model they explicitly
// saved. The picker shows: installed locals ∪ these saved entries.
//
// Small localStorage UI state (mirrors modelRecents.ts / hiddenCloudModels.ts) —
// NOT the SQLite content store, which is for conversations/boards. We keep a
// display snapshot (name/context/capabilities/tier) so a saved cloud row renders
// in the picker without a live catalog fetch; the id is the only field that
// matters for routing (isCloudModel → the /api/chat proxy).

import { CLOUD_MODELS, isCloudModel, isBannedModel, type CloudModel, type TierId } from './cloud';

export interface SavedModel {
    id: string; // local Ollama name ("qwen3.6:35b") or cloud id ("anthropic/claude-fable-5")
    kind: 'local' | 'cloud';
    // Display snapshot (cloud rows render from this before the catalog loads).
    name?: string;
    contextLength?: number | null;
    capabilities?: string[];
    tier?: TierId;
}

const KEY = 'chatoss.savedModels.v1';
const FALLBACK_CLOUD_BY_ID = new Map(CLOUD_MODELS.map((model) => [model.id, model]));

export const loadSavedModels = (): SavedModel[] => {
    try {
        const stored = localStorage.getItem(KEY);
        const parsed = stored ? (JSON.parse(stored) as unknown) : [];
        if (!Array.isArray(parsed)) return [];
        return parsed.filter(
            (entry): entry is SavedModel =>
                !!entry && typeof (entry as SavedModel).id === 'string' && (entry as SavedModel).id.length > 0,
        );
    } catch {
        return [];
    }
};

// The saved list with banned models (e.g. xAI) stripped out. Banned models are
// never surfaced in the picker even if a user saved one before the ban — they
// vanish from the UI but stay in localStorage (harmless) until the user un-saves
// or re-saves something. Callers that RENDER or EXECUTE models should read this.
export const visibleSavedModels = (): SavedModel[] => loadSavedModels().filter((entry) => !isBannedModel(entry.id));

const persist = (list: SavedModel[]): void => {
    try {
        localStorage.setItem(KEY, JSON.stringify(list));
    } catch {
        // picker nicety — never break the UI over a quota/serialization failure
    }
};

export const isModelSaved = (id: string, list: SavedModel[] = loadSavedModels()): boolean => {
    const trimmed = (id || '').trim();
    return trimmed.length > 0 && list.some((entry) => entry.id === trimmed);
};

// Save (or update the snapshot of) a model. Returns the new list so a caller
// holding React state can setState with it. Deduped by id; a re-save replaces
// the stored snapshot (so stale name/context refreshes). Banned models (e.g.
// xAI) are refused — they can never be saved to the picker.
export const saveModel = (model: SavedModel): SavedModel[] => {
    const trimmed = (model.id || '').trim();
    if (!trimmed) return loadSavedModels();
    if (isBannedModel(trimmed)) return loadSavedModels();
    const entry: SavedModel = { ...model, id: trimmed };
    const next = [entry, ...loadSavedModels().filter((existing) => existing.id !== trimmed)];
    persist(next);
    return next;
};

// Remove a model from the saved list ("un-save" — distinct from uninstalling a
// local model from disk). Returns the new list.
export const unsaveModel = (id: string): SavedModel[] => {
    const trimmed = (id || '').trim();
    const next = loadSavedModels().filter((entry) => entry.id !== trimmed);
    persist(next);
    return next;
};

// Build a CloudModel snapshot from a browse-catalog entry, for saving.
export const savedModelFromCloud = (model: CloudModel): SavedModel => ({
    id: model.id,
    kind: 'cloud',
    name: model.name,
    contextLength: model.contextLength ?? null,
    capabilities: model.capabilities,
    tier: model.tier,
});

// The saved CLOUD models as CloudModel[], for the picker (which renders cloud
// rows from this instead of the full catalog). Defaults tier to 'max' — every
// paid tier sees every model today, so the gate is effectively paid-vs-free.
// Banned models (e.g. xAI) are stripped so a previously-saved banned row never
// surfaces in the picker.
export const savedCloudModels = (list: SavedModel[] = loadSavedModels()): CloudModel[] =>
    list
        .filter((entry) => !isBannedModel(entry.id))
        .filter((entry) => entry.kind === 'cloud' || isCloudModel(entry.id))
        .map((entry) => {
            // Saved before capability snapshots were added? Enrich well-known cloud
            // models from the built-in fallback so vision/tools don't silently turn
            // off until the user removes and re-saves the row.
            const fallback = FALLBACK_CLOUD_BY_ID.get(entry.id);
            return {
                id: entry.id,
                name: entry.name?.trim() || fallback?.name || entry.id,
                contextLength: entry.contextLength ?? fallback?.contextLength ?? null,
                capabilities: entry.capabilities ?? fallback?.capabilities,
                tier: entry.tier ?? fallback?.tier ?? 'max',
            };
        });
