// The model list `chatoss launch` shows.
//
// Rust cannot read localStorage (where the saved-cloud shortlist and the
// recents order live), so the frontend flattens the SAME three sources the
// ModelSelector intermixes — local/Ollama-cloud tags, saved ChatOSS cloud
// models, and Settings → API keys provider models — into one recent-first list
// and exports it to launch-models.json. The Rust launch server reads that file
// and serves it at GET /launch/models; the `chatoss` CLI renders it as the
// picker you get when you run `chatoss launch <cli>` without --model.
//
// Pure and dependency-free on purpose: this is the one place the CLI's model
// list is defined, so it is unit-tested directly (launchCatalog.test.ts).

export interface LaunchCatalogModel {
    // The real ChatOSS model id — an Ollama tag ("gemma4:12b", "glm-5.3:cloud"),
    // an OpenRouter id ("anthropic/claude-sonnet-4-5"), or a namespaced
    // "userkey::<providerId>::<model>". The CLI sends this back verbatim.
    id: string;
    // What the coding CLI displays. Ollama-style tags show as-is (so the CLI
    // reads like `ollama launch` does); cloud/custom models show their name.
    label: string;
    // Short origin hint, shown next to the label in the picker.
    provider: string;
}

export interface LaunchCatalogInput {
    // Ollama models from the daemon (local + `:cloud` tags), picker order.
    local: { name: string; isCloud?: boolean }[];
    // The user's SAVED cloud models (from the Models app).
    cloud: { id: string; name?: string }[];
    // Settings → API keys provider models.
    custom: { id: string; model: string; providerLabel: string }[];
    // chatoss.modelRecents.v1 — most-recently-used first.
    recents: string[];
    // The model currently selected in the app; sorted to the top so the picker
    // opens on what the user is already using.
    activeModel?: string;
}

const OLLAMA_CLOUD_SUFFIX = ':cloud';

// An Ollama ":cloud" tag runs on Ollama's servers rather than the local daemon;
// worth distinguishing in the picker since one needs the daemon and one doesn't.
const localProvider = (model: { name: string; isCloud?: boolean }): string =>
    model.isCloud || model.name.endsWith(OLLAMA_CLOUD_SUFFIX) ? 'Ollama Cloud' : 'Ollama';

export const buildLaunchCatalog = (input: LaunchCatalogInput): LaunchCatalogModel[] => {
    const rows: LaunchCatalogModel[] = [];
    const seen = new Set<string>();
    const push = (id: string, label: string, provider: string) => {
        const trimmed = (id || '').trim();
        if (!trimmed || seen.has(trimmed)) return;
        seen.add(trimmed);
        rows.push({ id: trimmed, label: (label || '').trim() || trimmed, provider });
    };

    for (const model of input.local ?? []) push(model.name, model.name, localProvider(model));
    for (const model of input.cloud ?? []) push(model.id, model.name ?? model.id, 'ChatOSS cloud');
    for (const model of input.custom ?? []) push(model.id, model.model, model.providerLabel || 'Your API key');

    // Rank: the active model first, then real recency, then everything else
    // alphabetically. Matches the picker's "Recent" sort so the CLI list is in
    // the order the user already expects.
    const recentRank = new Map<string, number>();
    (input.recents ?? []).forEach((id, index) => {
        if (!recentRank.has(id)) recentRank.set(id, index);
    });
    const active = (input.activeModel ?? '').trim();
    const rank = (row: LaunchCatalogModel): number => {
        if (active && row.id === active) return -1;
        const found = recentRank.get(row.id);
        return found === undefined ? Number.MAX_SAFE_INTEGER : found;
    };

    return rows
        .map((row, index) => ({ row, index }))
        .sort((a, b) => {
            const byRank = rank(a.row) - rank(b.row);
            if (byRank !== 0) return byRank;
            const byLabel = a.row.label.toLowerCase().localeCompare(b.row.label.toLowerCase());
            // Stable: fall back to original source order for exact ties.
            return byLabel !== 0 ? byLabel : a.index - b.index;
        })
        .map(({ row }) => row);
};

/**
 * Fail-fast validation for a model pin on a `chatoss launch` spawn.
 *
 * 🔴 The launch server can only serve models in ITS catalog — a pin outside it
 * never reaches a provider: the CLI boots, sends the request to the local
 * redirect server, and gets a local 404 (`model_not_found`) that the CLI
 * dresses up as "the model may not exist or you may not have access". The
 * 2026-09-06 Opus-5 session looped on exactly that for minutes because the
 * orchestrator pinned `claude-opus-5`, which was never in the catalog. Better
 * to refuse the spawn BEFORE the worktree and the PTY exist, with a message
 * that names the pin and the models that WOULD work.
 *
 * Returns null when the pin is fine, or a message naming the pin and the
 * available models. An EMPTY catalog means "unknown" (the model sources have
 * not loaded yet), not "reject everything" — validation is skipped so a fresh
 * app start cannot fail a legitimate spawn.
 */
export const validateLaunchModelPin = (model: string | null | undefined, catalogIds: readonly string[]): string | null => {
    const pin = (model ?? '').trim();
    if (!pin) return null;
    if (catalogIds.length === 0) return null;
    if (catalogIds.includes(pin)) return null;
    const shown = catalogIds.slice(0, 8).join(', ');
    return `model "${pin}" is not in the launch catalog — the models \`chatoss launch\` can serve. Available: ${shown}${
        catalogIds.length > 8 ? ', …' : ''
    }. Pick one of these, or omit the model pin.`;
};
