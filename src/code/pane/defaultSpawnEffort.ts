import type { ThinkLevel } from '../../lib/ollama';

// ── Sub-agent spawn card: default effort selection ───────────────────────────────
//
// When the user picks a model in the Orchestrate sub-agent spawn card (or when the
// card first opens), we must preselect an effort level. The user's Settings
// "Default effort level" (`settingsDefault`, wired from AppSettings.defaultEffort
// and passed to the card as `chat.defaultEffort`) is the PREFERRED default — that
// is the whole point of the setting, and it is what every other chat section's
// effort selector falls back to (Kanban/Code/Models/Connect/Auto all do
// `activeConversation?.thinkLevel ?? chat.defaultEffort ?? modelInfo?.thinkDefault`).
//
// `modelThinkDefault` is the model's own derived default. For Ollama thinking
// models this is ALWAYS `'medium'` (see src/lib/ollama.ts getModelInfo:
// `thinkDefault: 'medium' as ThinkLevel`), so it must NOT take precedence over the
// user's Settings preference — otherwise switching models in the spawn card always
// snaps the effort back to "Medium" regardless of what the user configured.
// It only wins when the user has no Settings default, or when the Settings default
// isn't offered by the chosen model.
//
// Each preference is validated against `levels` (the model's supported effort
// ladder) in priority order: the first preference the model offers wins. If
// neither is offered, we fall back to the first available level, and finally to
// undefined (no effort control shown).

/**
 * Compute the effort to preselect for a model in the sub-agent spawn card.
 *
 * @param settingsDefault  The user's Settings "Default effort level"
 *                         (`chat.defaultEffort`). Wins over the model's own default.
 * @param modelThinkDefault The model's own derived think default (e.g. 'medium'
 *                         for Ollama thinking models). Used only when the user has
 *                         no Settings default.
 * @param levels           The effort levels the selected model supports.
 * @returns                The level to preselect, or undefined when the model
 *                         offers no effort control.
 */
export function defaultSpawnEffort(
    settingsDefault: ThinkLevel | undefined,
    modelThinkDefault: ThinkLevel | undefined,
    levels: ThinkLevel[] | undefined,
): ThinkLevel | undefined {
    const ladder = levels ?? [];
    // Try each preference in priority order against the model's supported ladder:
    // the user's Settings default first, then the model's own thinkDefault. The
    // first preference the model actually offers wins. If neither is offered (or
    // neither is set), fall back to the first available level, then undefined.
    for (const pref of [settingsDefault, modelThinkDefault]) {
        if (pref && ladder.includes(pref)) return pref;
    }
    return ladder.length ? ladder[0] : undefined;
}