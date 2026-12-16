// Reasoning-locked ("thinking-only") model support.
//
// Some models cannot have reasoning turned off — e.g. Gemini 3.5 Flash returns
// 400 "Reasoning is mandatory for this endpoint and cannot be disabled" when a
// request carries a reasoning-disable, and Ollama's gpt-oss family always
// thinks. Two mechanisms here:
//   - isReasoningMandatoryError: recognizes that provider rejection so
//     streamCloudChat can retry once without the `reasoning` field.
//   - isReasoningLocked / markReasoningLocked: a per-model "always thinks"
//     registry (seed patterns + models learned from live rejections, persisted
//     in localStorage) that the Fast/Thinking pills consult to DISABLE the Fast
//     option, and the engines consult to never send a reasoning-disable.
//
// Kept dependency-free (no Vite/Tauri imports; localStorage is feature-checked)
// so it is unit-testable with `npx tsx`, like statusPoll.ts / cloudStreamReducer.ts.

const REASONING_MANDATORY_PATTERNS = [
    /reasoning[^.]*\b(?:is\s+)?mandatory/i,
    /reasoning[^.]*cannot be disabled/i,
    /reasoning[^.]*must be enabled/i,
    /(?:disable|disabling)[^.]*reasoning[^.]*not (?:supported|allowed)/i,
    /thinking[^.]*cannot be disabled/i,
];

export const isReasoningMandatoryError = (errorBody: string): boolean =>
    REASONING_MANDATORY_PATTERNS.some((pattern) => pattern.test(errorBody));

// Models known up front to be thinking-only. Matched against the full model id
// (cloud: "google/gemini-3.5-flash"; local: "gpt-oss:20b"). Keep this list
// narrow — the learned registry below picks up anything missed, after one
// gracefully-degraded turn.
const REASONING_LOCKED_SEEDS = [
    /gemini-3\.5/i, // mandatory reasoning, verified live 2026-07-14
    /^gpt-oss\b/i, // Ollama gpt-oss: thinking always on (see thinkLevelsFor)
];

// Models discovered at runtime via a reasoning-mandatory rejection.
const LOCKED_MODELS_KEY = 'chatoss.reasoningLockedModels.v1';

const loadLearned = (): string[] => {
    if (typeof localStorage === 'undefined') return [];
    try {
        const parsed = JSON.parse(localStorage.getItem(LOCKED_MODELS_KEY) ?? '[]') as unknown;
        return Array.isArray(parsed) ? parsed.filter((entry): entry is string => typeof entry === 'string') : [];
    } catch {
        return [];
    }
};

export const markReasoningLocked = (model: string): void => {
    if (typeof localStorage === 'undefined') return;
    const learned = loadLearned();
    if (learned.includes(model)) return;
    try {
        localStorage.setItem(LOCKED_MODELS_KEY, JSON.stringify([...learned, model]));
    } catch {
        // quota — the seed patterns and the in-request retry still cover it
    }
};

export const isReasoningLocked = (model: string): boolean =>
    REASONING_LOCKED_SEEDS.some((pattern) => pattern.test(model)) || loadLearned().includes(model);
