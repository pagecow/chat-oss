// Forced-tool-choice ("tool_choice: required") support.
//
// 🔴 THE BUG THIS EXISTS TO PREVENT — verified live against OpenRouter on
// 2026-08-13 with deepseek/deepseek-v4-pro-0813:
//
//     tools: [...client fns, {type:"openrouter:web_search"},
//                            {type:"openrouter:web_fetch"}]
//     tool_choice: "required"
//   → HTTP 400 {"message":"Server tool request failed","code":400}
//
// The engines send `tool_choice: 'required'` to make a cloud model actually CALL
// a tool instead of narrating (requireInitialTool / the corrective retry — see
// useChat.ts). Independently, the proxy injects OpenRouter's SERVER-side web
// tools on every paid-cloud request (x-chatoss-web-search → chat-oss-web-app
// lib/web-search.ts). Those two features are individually fine and were shipped
// separately; TOGETHER they are a hard 400. Because the forcing is triggered by
// the wording of the user's message (requestsToolAction), the same conversation
// works on one turn and dies on the next — which is exactly how it was reported:
// "focus just on improving the sidebar" (no force → 200) succeeded, and then
// "if the user clicks on a file, i want the code to appear…" (force → 400) failed
// every time.
//
// A SECOND, independent rejection of the same field, same model, same day:
//     tools: [...client fns]        (no server tools at all)
//     tool_choice: "required"
//   → HTTP 400 "Thinking mode does not support this tool_choice"
// so DeepSeek's thinking mode refuses the forcing outright. Both are handled
// here by the same mechanism.
//
// The forcing is only ever a NUDGE — an anti-narration guard. Losing it degrades
// a turn slightly; a 400 kills the turn outright. So the rule is: when a provider
// rejects the forced choice, drop it and retry, and remember the model so we stop
// paying for the rejection on every later turn.
//
// Mirrors ./reasoningSupport (same shape, same localStorage-learned registry) and
// is kept dependency-free (no Vite/Tauri imports; localStorage is feature-checked)
// so it unit-tests with a bare `npx tsx`.

// Provider rejections of a forced tool_choice. Matched against the RAW upstream
// error body, which reaches us through the proxy's normalizer verbatim (see
// chat-oss-web-app lib/openrouter.ts upstreamErrorMessage — it preserves both
// `error.message` and `error.metadata.raw`).
const TOOL_CHOICE_REJECTION_PATTERNS = [
    // OpenRouter, when a forced tool_choice is combined with its server tools.
    // The string names the SERVER tool, not tool_choice, so it must be matched
    // literally — nothing else in the body hints at the real cause.
    /server tool request failed/i,
    // DeepSeek thinking mode: "Thinking mode does not support this tool_choice".
    /(?:does not|doesn't|cannot) support this tool_choice/i,
    // Generic shapes seen across OpenAI-compatible providers.
    /tool_choice[^.]*(?:not supported|unsupported|invalid|not allowed)/i,
    /(?:not supported|unsupported|invalid|not allowed)[^.]*tool_choice/i,
];

export const isToolChoiceRejection = (errorBody: string): boolean =>
    TOOL_CHOICE_REJECTION_PATTERNS.some((pattern) => pattern.test(errorBody));

// Models known up front to reject a forced tool_choice. Keep this list narrow —
// the learned registry below picks up anything missed after one degraded turn.
// DeepSeek's thinking-mode refusal is model-wide, so seed the family.
const FORCED_TOOL_CHOICE_LOCKED_SEEDS = [
    /deepseek/i, // "Thinking mode does not support this tool_choice", verified live 2026-08-13
];

// Models discovered at runtime via a forced-tool-choice rejection.
const LOCKED_MODELS_KEY = 'chatoss.forcedToolChoiceLockedModels.v1';

const loadLearned = (): string[] => {
    if (typeof localStorage === 'undefined') return [];
    try {
        const parsed = JSON.parse(localStorage.getItem(LOCKED_MODELS_KEY) ?? '[]') as unknown;
        return Array.isArray(parsed) ? parsed.filter((entry): entry is string => typeof entry === 'string') : [];
    } catch {
        return [];
    }
};

export const markForcedToolChoiceLocked = (model: string): void => {
    if (typeof localStorage === 'undefined') return;
    const learned = loadLearned();
    if (learned.includes(model)) return;
    try {
        localStorage.setItem(LOCKED_MODELS_KEY, JSON.stringify([...learned, model]));
    } catch {
        // quota — the seed patterns and the in-request retry still cover it
    }
};

export const isForcedToolChoiceLocked = (model: string): boolean =>
    FORCED_TOOL_CHOICE_LOCKED_SEEDS.some((pattern) => pattern.test(model)) || loadLearned().includes(model);

// Whether a tool_choice value actually FORCES a call. 'auto'/'none' are accepted
// everywhere we've seen; only the forcing value triggers the rejections above,
// so only it is ever dropped.
export const isForcingToolChoice = (toolChoice: string | undefined): boolean => toolChoice === 'required';
