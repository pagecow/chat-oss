// The greyed-out cloud rows the model picker (ModelSelector) shows to a user who
// can't run cloud models yet — signed out, on a free account, or on a BYOK plan
// (which runs only the user's own keys). They sit in a "Cloud models" group
// BELOW the user's runnable models, with the "Create account" / "Choose a plan"
// push, so the upsell stays a quiet, discoverable part of the picker rather
// than part of onboarding (which is Ollama-only).
//
// Paid users never see this group: their picker keeps the saved-only,
// intermixed cloud rows (see ModelSelector's unifiedRows).

import { isBannedModel, type CloudModel } from './cloud';

// Curated flagship ids, in display order — a small, recognizable taste of what a
// plan unlocks. Ids missing from the live public catalog (/api/models?browse=1)
// are skipped, so a stale entry degrades silently (the same convention as
// POPULAR_MODEL_IDS in modelMeta.ts). Snapshot 2026-09-24 — refresh from the
// catalog's newest flagships occasionally. (openai/, x-ai/, meta/… are banned
// platform-wide; isBannedModel filters them regardless.)
export const LOCKED_CLOUD_PREVIEW_IDS: string[] = [
    'anthropic/claude-fable-5.1',
    'moonshotai/kimi-k3',
    'z-ai/glm-5.3',
    'deepseek/deepseek-v4.1-flash',
    'google/gemini-3.8-flash',
    'anthropic/claude-opus-5.5',
    'qwen/qwen3.7-max',
];

// How many rows the curated fill tops the group up to.
export const LOCKED_CLOUD_PREVIEW_MAX = 5;

// The locked rows, in order: the user's own SAVED cloud models first (their
// explicit picks — e.g. from a plan that lapsed — always all shown), then the
// curated flagships found in the live catalog until the group holds `max`
// rows. De-duplicated; banned creators never appear.
export const lockedCloudPreview = (
    saved: CloudModel[],
    catalog: CloudModel[],
    max: number = LOCKED_CLOUD_PREVIEW_MAX,
): CloudModel[] => {
    const rows: CloudModel[] = [];
    const seen = new Set<string>();
    const add = (model: CloudModel | undefined) => {
        if (!model || seen.has(model.id) || isBannedModel(model.id)) return;
        seen.add(model.id);
        rows.push(model);
    };
    for (const model of saved) add(model);
    const byId = new Map(catalog.map((model) => [model.id, model]));
    for (const id of LOCKED_CLOUD_PREVIEW_IDS) {
        if (rows.length >= max) break;
        add(byId.get(id));
    }
    return rows;
};
