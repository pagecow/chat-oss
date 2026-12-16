import type { ThinkLevel } from '../../lib/ollama';
import type { KanbanChatProps } from '../../kanban/KanbanSection';

// ── The model ladder the spawn cards offer ───────────────────────────────────
//
// ONE source of truth for "which models can a delegated agent run on, and what
// effort levels does each support" — shared by the Orchestrate sub-agent card
// (in-app sub-agents) and the Launch terminal-agent card (real coding CLIs), so
// the two pickers can never drift into offering different catalogs.
//
// 🔴 Non-thinking models must resolve to an EMPTY ladder, not `undefined`. The
// cards fall back to the card-level default ladder when a model's levels are
// undefined, so returning undefined for a model that cannot think would show
// the previous model's effort buttons and launch an agent with an effort the
// model does not support.
//
// 🔴 `extraIds` keeps a pre-selected model VISIBLE. A card's default model can
// come from a Settings complexity tier or the chat itself and need not be in
// either catalog (an unsaved cloud id, a `userkey::…` id, a model pulled since
// the catalog was read). A <select> whose value matches no <option> renders as
// blank and silently submits the FIRST option instead — the model nobody chose.

export interface SpawnModelOption {
    id: string;
    label: string;
    /** The effort ladder this model offers; empty = it cannot think. */
    thinkLevels: ThinkLevel[];
    /** The model's own default effort, when it has one. */
    thinkDefault?: ThinkLevel;
}

/** Every effort level a thinking cloud model accepts. */
export const CLOUD_EFFORT_LEVELS: ThinkLevel[] = ['low', 'medium', 'high', 'max'];

/**
 * Build the picker's model list: the user's local Ollama models followed by
 * their saved cloud models, plus a synthetic entry for any `extraIds` value
 * that neither catalog knows about (see the note above).
 */
export function buildSpawnModelOptions(
    chat: Pick<KanbanChatProps, 'models' | 'cloudModels'>,
    extraIds: readonly string[] = [],
): SpawnModelOption[] {
    const local: SpawnModelOption[] = chat.models.map((m) => ({
        id: m.name,
        label: m.basename ?? m.name,
        thinkLevels: m.thinkLevels ?? (m.capabilities?.includes('thinking') ? CLOUD_EFFORT_LEVELS : []),
        thinkDefault: m.thinkDefault,
    }));
    const cloud: SpawnModelOption[] = (chat.cloudModels ?? []).map((m) => ({
        id: m.id,
        label: m.name,
        thinkLevels: (m.capabilities?.includes('thinking') ?? false) ? CLOUD_EFFORT_LEVELS : [],
    }));
    const options = [...local, ...cloud];
    for (const id of extraIds) {
        const trimmed = (id ?? '').trim();
        if (!trimmed || options.some((option) => option.id === trimmed)) continue;
        // Unknown to both catalogs: offer it anyway, with the full ladder — a
        // model we cannot introspect is likelier to think than not, and an
        // effort a model ignores is far cheaper than a silently swapped model.
        options.push({ id: trimmed, label: trimmed, thinkLevels: CLOUD_EFFORT_LEVELS });
    }
    return options;
}
