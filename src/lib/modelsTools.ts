// The Models agent's TOOLS: everything the Models-app chat can read (the cloud
// catalog + enrichment, installed locals, API-key models, the picker's saved
// set) and mutate (save/remove a cloud model in the picker, switch the active
// model). Mirrors lib/kanbanTools.ts' conventions — the lessons that made the
// Kanban agent reliable apply verbatim here:
//   • a complete, orthogonal toolset (every action the UI offers has a verb)
//   • addressing by NAME or id, case-insensitive, with substring fallback and
//     helpful error strings on miss/ambiguity that the model can read and retry
//   • the executor works on a local snapshot of the picker state and mirrors
//     every mutation onto it, so a multi-step turn stays self-consistent before
//     React re-renders
//   • short result strings; errors prefixed "Error:" so the model treats them
//     as failures
//
// The catalog itself is read-only reference data — the agent can't pull or
// uninstall local models (weights on disk; destructive → the UI's confirm
// flow) and can't edit API-key providers (Settings owns those). Those limits
// are stated in the tool descriptions so the model explains rather than
// confabulates.

import type { ToolCall, ToolDefinition, OllamaModel } from './ollama';
import type { CloudModel } from './cloud';
import type { CustomModelRow } from './apiKeys';
import type { SavedModel } from './savedModels';
import { savedModelFromCloud } from './savedModels';
import { formatContextLength } from './formatContext';
import {
    benchmarksFor,
    codingIndexFor,
    intelligenceIndexFor,
    isNewModel,
    isGenerationOnlyModel,
    isVariantModel,
    popularityScoreFor,
    sweScoreFor,
    usageDrawFromPricing,
    USAGE_DRAW_LABEL,
    USAGE_DRAW_ORDER,
    type ModelMeta,
    type UsageDraw,
} from './modelMeta';

// ── Prompts ──────────────────────────────────────────────────────────────────

export const MODELS_AGENT_PREAMBLE =
    'You are the Models assistant inside ChatOSS. You help the user discover, compare, and choose AI models, and you manage which models appear in their model picker. Ground every recommendation in the catalog data your tools return — capabilities, context window, usage draw (very low → very high; how fast a model consumes the monthly plan; local models are free), Artificial Analysis intelligence index, agentic coding / SWE-bench scores, popularity score, and release recency. When the user describes a use case, ask at most one clarifying question if truly needed, then recommend 1–3 models with a one-line reason each, and offer to save them to the picker. Never invent scores or prices — and never state costs in dollars; use the usage-draw levels.';

export const MODELS_TOOLS_HINT =
    'Model tools: search_models (filter/sort the cloud catalog), get_model (full details for one model), list_picker (what is in the model picker right now), save_model / remove_model (add/drop a CLOUD model in the picker), use_model (switch the active model). Local models are managed on disk (pull/uninstall) in the Models page itself, and API-key models in Settings → API Keys — you cannot do those; say so and point the user there. Prefer tools over memory: search or read before you claim.';

// Detects prose that CLAIMS a picker change (for the once-per-turn
// self-verification pass — same confabulation net as the Kanban agent's
// makesBoardClaims, tuned to this domain's verbs).
export const makesPickerClaims = (text: string): boolean =>
    /\b(saved|added|removed|dropped|unsaved|switched|selected|set)\b[^.\n]{0,80}\b(picker|selector|model)/i.test(text) ||
    /\b(picker|selector)\b[^.\n]{0,40}\b(now|updated)\b/i.test(text);

export const buildPickerVerifyPrompt = (claims: string, picker: string): string =>
    `Self-check: your last reply claimed a picker change, but no successful tool call is on record for it. The ACTUAL picker state is below. If something you claimed is missing, perform it now with tools (save_model / remove_model / use_model). If everything is already correct, give the user the same summary of what you did, reworded — never end your response with just a bare confirmation word like "Verified".\n\n${picker}\n\nClaims to reconcile: ${claims}`;

// ── Tool definitions ─────────────────────────────────────────────────────────

const USAGE_VALUES = USAGE_DRAW_ORDER.join(' | ');

export const modelsToolDefinitions: ToolDefinition[] = [
    {
        type: 'function',
        function: {
            name: 'search_models',
            description:
                'Search and filter the cloud model catalog. Returns up to `limit` compact rows (id, name, context, capabilities, usage draw, intelligence/coding scores, popularity score, release recency) plus the total match count. Use this to find candidates before recommending.',
            parameters: {
                type: 'object',
                properties: {
                    query: { type: 'string', description: 'Match against model id, name, and description. Omit to match all.' },
                    capabilities: {
                        type: 'array',
                        items: { type: 'string', enum: ['thinking', 'tools', 'vision', 'audio'] },
                        description: 'Only models that have EVERY listed capability.',
                    },
                    max_usage: {
                        type: 'string',
                        enum: [...USAGE_DRAW_ORDER],
                        description: `Only models at or below this usage-draw level (${USAGE_VALUES}).`,
                    },
                    min_context: {
                        type: 'number',
                        description: 'Only models with a context window of at least this many tokens (e.g. 262144).',
                    },
                    sort: {
                        type: 'string',
                        enum: ['popular', 'newest', 'intelligence', 'agentic', 'swe', 'terminal', 'context', 'cheapest'],
                        description:
                            'Row order: popular (popularity score), newest (release date), intelligence (Artificial Analysis Intelligence Index), agentic (best agentic-coding signal), swe / terminal (best reported benchmark first), context (largest window), cheapest (lowest usage draw). Default popular.',
                    },
                    limit: { type: 'number', description: 'Max rows to return, 1–25. Default 10.' },
                },
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'get_model',
            description:
                'Full details for ONE model by id or name: description, capabilities, context window, usage draw, intelligence/coding indices, reported benchmarks, popularity score, release date, and whether it is local/cloud/API-key, saved in the picker, or currently active.',
            parameters: {
                type: 'object',
                properties: {
                    model: { type: 'string', description: 'The model id (e.g. "z-ai/glm-5.2") or display name.' },
                },
                required: ['model'],
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'list_picker',
            description:
                'List exactly what is in the model picker right now: installed local models, saved cloud models, and API-key models — with the active model marked. Read this before saving/removing so you know the current state.',
            parameters: { type: 'object', properties: {} },
        },
    },
    {
        type: 'function',
        function: {
            name: 'save_model',
            description:
                'Add a CLOUD catalog model to the model picker (the user’s saved shortlist). Local models are always in the picker and cannot be "saved"; API-key models are managed in Settings.',
            parameters: {
                type: 'object',
                properties: {
                    model: { type: 'string', description: 'The cloud model id or display name to save.' },
                },
                required: ['model'],
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'remove_model',
            description:
                'Remove a saved CLOUD model from the model picker. Cannot uninstall local models (that deletes weights from disk — the user does it in the Models page) or remove API-key models (Settings → API Keys).',
            parameters: {
                type: 'object',
                properties: {
                    model: { type: 'string', description: 'The saved cloud model id or display name to remove.' },
                },
                required: ['model'],
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'use_model',
            description:
                'Switch the app’s active model (what new chats use) to a local model, a saved/catalog cloud model, or an API-key model. Cloud models need a paid plan to run — if the user has none, this errors and you should say so.',
            parameters: {
                type: 'object',
                properties: {
                    model: { type: 'string', description: 'The model id or name to make active.' },
                },
                required: ['model'],
            },
        },
    },
];

// ── Executor ─────────────────────────────────────────────────────────────────

export interface ModelsToolContext {
    catalog: CloudModel[];
    meta: Map<string, ModelMeta>;
    locals: OllamaModel[];
    customRows: CustomModelRow[];
    savedModels: SavedModel[];
    activeModel: string;
    // Signed in with a paid plan — running cloud models is allowed.
    canRunCloud: boolean;
    onSaveModel: (entry: SavedModel) => void;
    onUnsaveModel: (id: string) => void;
    // Select a local/API-key model (Ollama name or userkey:: id) / a cloud id.
    onSelectModel: (name: string) => void;
    onCloudSelect: (id: string) => void;
}

export interface ModelsToolExecutor {
    execute: (call: ToolCall) => string;
    // True once any tool call actually changed picker state this turn.
    readonly mutated: boolean;
}

const clampInt = (value: unknown, fallback: number, min: number, max: number): number => {
    const n = typeof value === 'number' ? Math.round(value) : Number.parseInt(String(value ?? ''), 10);
    if (!Number.isFinite(n)) return fallback;
    return Math.max(min, Math.min(max, n));
};

const usageIndex = (draw: UsageDraw | null): number => (draw ? USAGE_DRAW_ORDER.indexOf(draw) : USAGE_DRAW_ORDER.length);

export function createModelsToolExecutor(ctx: ModelsToolContext): ModelsToolExecutor {
    // Local snapshot of the mutable picker state, so a multi-step turn reads its
    // own writes before React re-renders. Cloud saves/removes + the active model
    // mirror here AND go through the real handlers.
    const savedIds = new Set(ctx.savedModels.map((entry) => entry.id));
    let activeModel = ctx.activeModel;
    let mutatedFlag = false;

    const catalogById = new Map(ctx.catalog.map((model) => [model.id, model]));
    const catalogIndexById = new Map(ctx.catalog.map((model, index) => [model.id, index]));

    // One compact catalog row: everything the model needs to compare at a glance.
    const catalogRow = (model: CloudModel): string => {
        const parts: string[] = [];
        const ctxLabel = formatContextLength(model.contextLength);
        parts.push(`${model.id} — "${model.name}"`);
        if (ctxLabel) parts.push(`${ctxLabel} ctx`);
        if (model.capabilities?.length) parts.push(model.capabilities.join('/'));
        const draw = usageDrawFromPricing(model.pricing);
        parts.push(draw ? `usage ${USAGE_DRAW_LABEL[draw].toLowerCase()}` : 'usage unknown');
        const intelligence = intelligenceIndexFor(model.id, ctx.meta);
        if (intelligence !== null) parts.push(`intelligence ${intelligence}`);
        const coding = codingIndexFor(model.id, ctx.meta);
        if (coding !== null) parts.push(`coding ${coding}`);
        const bench = benchmarksFor(model.id);
        if (bench?.swe !== undefined) parts.push(`SWE-bench ${bench.swe}`);
        if (bench?.terminal !== undefined) parts.push(`Terminal-Bench ${bench.terminal}`);
        parts.push(`popularity ${popularityScoreFor(model, ctx.meta, catalogIndexById.get(model.id) ?? 9999)}`);
        if (isVariantModel(model.id)) parts.push('variant');
        if (isNewModel(ctx.meta.get(model.id)?.created)) parts.push('NEW');
        if (savedIds.has(model.id)) parts.push('in picker');
        if (model.id === activeModel) parts.push('ACTIVE');
        return `- ${parts.join(' · ')}`;
    };

    const localRow = (model: OllamaModel): string => {
        const parts: string[] = [`${model.name} (local`];
        const ctxLabel = formatContextLength(model.contextLength);
        parts[0] += ctxLabel ? `, ${ctxLabel} ctx)` : ')';
        if (model.capabilities?.length) parts.push(model.capabilities.filter((c) => c !== 'completion').join('/'));
        parts.push('free · no plan usage');
        if (model.name === activeModel) parts.push('ACTIVE');
        return `- ${parts.join(' · ')}`;
    };

    const customRow = (row: CustomModelRow): string =>
        `- ${row.model} (your ${row.providerLabel} API key; id ${row.id})${row.id === activeModel ? ' · ACTIVE' : ''}`;

    const pickerListing = (): string => {
        const lines: string[] = ['# Model picker (current)'];
        lines.push(`Active model: ${activeModel || '(none)'}`);
        lines.push('', `## Local models — always in the picker (${ctx.locals.length})`);
        lines.push(...(ctx.locals.length ? ctx.locals.map(localRow) : ['(none installed)']));
        const savedCloud = ctx.catalog.filter((model) => savedIds.has(model.id));
        // Saved entries missing from the live catalog still exist (snapshot rows).
        const savedOffCatalog = [...savedIds].filter((id) => !catalogById.has(id));
        lines.push('', `## Saved cloud models (${savedIds.size})`);
        lines.push(...(savedIds.size ? [...savedCloud.map(catalogRow), ...savedOffCatalog.map((id) => `- ${id} (not in the current catalog)`)] : ['(none saved)']));
        lines.push('', `## API-key models — managed in Settings (${ctx.customRows.length})`);
        lines.push(...(ctx.customRows.length ? ctx.customRows.map(customRow) : ['(none configured)']));
        return lines.join('\n');
    };

    // Resolve a model reference against a candidate list (id/name, exact →
    // case-insensitive → substring), with Kanban-style helpful errors.
    interface Candidate {
        id: string;
        name: string;
    }
    const resolveAgainst = (
        raw: unknown,
        candidates: Candidate[],
        what: string,
    ): { ok: true; id: string } | { ok: false; error: string } => {
        const needle = String(raw ?? '').trim();
        if (!needle) return { ok: false, error: `Error: pass the ${what} id or name.` };
        const lower = needle.toLowerCase();
        const exact = candidates.find((c) => c.id === needle || c.name === needle);
        if (exact) return { ok: true, id: exact.id };
        const ciMatches = candidates.filter((c) => c.id.toLowerCase() === lower || c.name.toLowerCase() === lower);
        if (ciMatches.length === 1) return { ok: true, id: ciMatches[0].id };
        const subMatches = candidates.filter(
            (c) => c.id.toLowerCase().includes(lower) || c.name.toLowerCase().includes(lower),
        );
        if (subMatches.length === 1) return { ok: true, id: subMatches[0].id };
        if (subMatches.length > 1) {
            const shown = subMatches.slice(0, 6).map((c) => `"${c.id}"`).join(', ');
            return {
                ok: false,
                error: `Error: "${needle}" matches ${subMatches.length} ${what}s — be specific. Candidates: ${shown}${subMatches.length > 6 ? ', …' : ''}.`,
            };
        }
        return { ok: false, error: `Error: no ${what} matches "${needle}". Use search_models or list_picker to find the right id.` };
    };

    const cloudCandidates: Candidate[] = ctx.catalog.map((model) => ({ id: model.id, name: model.name }));
    const allCandidates: Candidate[] = [
        ...ctx.locals.map((model) => ({ id: model.name, name: model.name })),
        ...cloudCandidates,
        ...ctx.customRows.map((row) => ({ id: row.id, name: row.model })),
    ];

    const execute = (call: ToolCall): string => {
        const name = call.function?.name ?? '';
        const args = (call.function?.arguments ?? {}) as Record<string, unknown>;

        switch (name) {
            case 'list_picker':
                return pickerListing();

            case 'search_models': {
                const query = String(args.query ?? '').trim().toLowerCase();
                const caps = Array.isArray(args.capabilities) ? args.capabilities.map(String) : [];
                const maxUsage = USAGE_DRAW_ORDER.includes(args.max_usage as UsageDraw)
                    ? (args.max_usage as UsageDraw)
                    : null;
                const minContext = typeof args.min_context === 'number' ? args.min_context : null;
                const sort = String(args.sort ?? 'popular');
                const limit = clampInt(args.limit, 10, 1, 25);

                let rows = ctx.catalog.filter((model) => {
                    if (isGenerationOnlyModel(model.id, ctx.meta)) return false;
                    if (query) {
                        const description = ctx.meta.get(model.id)?.description ?? '';
                        const haystack = `${model.id}\n${model.name}\n${description}`.toLowerCase();
                        if (!haystack.includes(query)) return false;
                    }
                    if (caps.length) {
                        const have = new Set(model.capabilities ?? []);
                        if (!caps.every((cap) => have.has(cap))) return false;
                    }
                    if (maxUsage) {
                        const draw = usageDrawFromPricing(model.pricing);
                        if (!draw || usageIndex(draw) > usageIndex(maxUsage)) return false;
                    }
                    if (minContext !== null && (model.contextLength ?? 0) < minContext) return false;
                    return true;
                });

                const total = rows.length;
                switch (sort) {
                    case 'newest':
                        rows = rows.sort(
                            (a, b) => (ctx.meta.get(b.id)?.created ?? 0) - (ctx.meta.get(a.id)?.created ?? 0),
                        );
                        break;
                    case 'intelligence':
                        rows = rows.sort(
                            (a, b) =>
                                (intelligenceIndexFor(b.id, ctx.meta) ?? -1) -
                                    (intelligenceIndexFor(a.id, ctx.meta) ?? -1) ||
                                popularityScoreFor(b, ctx.meta, catalogIndexById.get(b.id) ?? 9999) -
                                    popularityScoreFor(a, ctx.meta, catalogIndexById.get(a.id) ?? 9999),
                        );
                        break;
                    case 'agentic':
                        rows = rows.sort(
                            (a, b) =>
                                (codingIndexFor(b.id, ctx.meta) ?? -1) -
                                    (codingIndexFor(a.id, ctx.meta) ?? -1) ||
                                popularityScoreFor(b, ctx.meta, catalogIndexById.get(b.id) ?? 9999) -
                                    popularityScoreFor(a, ctx.meta, catalogIndexById.get(a.id) ?? 9999),
                        );
                        break;
                    case 'swe':
                        rows = rows.sort((a, b) => (sweScoreFor(b.id) ?? -1) - (sweScoreFor(a.id) ?? -1));
                        break;
                    case 'terminal':
                        rows = rows.sort((a, b) => (benchmarksFor(b.id)?.terminal ?? -1) - (benchmarksFor(a.id)?.terminal ?? -1));
                        break;
                    case 'context':
                        rows = rows.sort((a, b) => (b.contextLength ?? 0) - (a.contextLength ?? 0));
                        break;
                    case 'cheapest':
                        rows = rows.sort(
                            (a, b) =>
                                usageIndex(usageDrawFromPricing(a.pricing)) - usageIndex(usageDrawFromPricing(b.pricing)),
                        );
                        break;
                    default:
                        rows = rows.sort(
                            (a, b) =>
                                popularityScoreFor(b, ctx.meta, catalogIndexById.get(b.id) ?? 9999) -
                                    popularityScoreFor(a, ctx.meta, catalogIndexById.get(a.id) ?? 9999) ||
                                a.name.localeCompare(b.name),
                        );
                }
                if (total === 0) {
                    return 'No cloud models match those filters. Loosen the filters (or check list_picker for local models — they are not part of this catalog search).';
                }
                const shown = rows.slice(0, limit);
                return [`${total} match${total === 1 ? '' : 'es'} (showing ${shown.length}):`, ...shown.map(catalogRow)].join('\n');
            }

            case 'get_model': {
                const resolved = resolveAgainst(args.model, allCandidates, 'model');
                if (!resolved.ok) return resolved.error;
                const id = resolved.id;
                const local = ctx.locals.find((model) => model.name === id);
                if (local) {
                    return [
                        `${local.name} — installed LOCAL model`,
                        localRow(local).replace(/^- /, ''),
                        'Runs on this machine via Ollama: private, free, never draws on the plan. Uninstalling frees disk space (user action in the Models page).',
                    ].join('\n');
                }
                const custom = ctx.customRows.find((row) => row.id === id);
                if (custom) {
                    return `${custom.model} — runs on the user's own ${custom.providerLabel} API key (id ${custom.id}). Always in the picker; add/remove providers in Settings → API Keys.${custom.id === activeModel ? ' Currently ACTIVE.' : ''}`;
                }
                const cloud = catalogById.get(id);
                if (!cloud) return `Error: "${id}" resolved but has no catalog entry — try search_models.`;
                const meta = ctx.meta.get(id);
                const lines = [catalogRow(cloud).replace(/^- /, '')];
                if (meta?.description) lines.push(meta.description);
                if (meta?.created) lines.push(`Released ${new Date(meta.created * 1000).toISOString().slice(0, 10)}.`);
                const bench = benchmarksFor(id);
                const intelligence = intelligenceIndexFor(id, ctx.meta);
                const coding = codingIndexFor(id, ctx.meta);
                const swe = sweScoreFor(id);
                const facts = [
                    intelligence !== null ? `Artificial Analysis Intelligence Index ${intelligence}` : null,
                    coding !== null ? `agentic coding / coding index ${coding}` : null,
                    swe !== null ? `SWE-bench Verified ${swe}%` : null,
                    bench?.terminal !== undefined ? `Terminal-Bench 2.1 ${bench.terminal}%` : null,
                ].filter(Boolean);
                if (facts.length > 0) {
                    lines.push(`Scores (published figures; harnesses vary): ${facts.join(', ')}.`);
                }
                lines.push(
                    savedIds.has(id) ? 'Already in the picker (saved).' : 'Not in the picker — save_model adds it.',
                    ctx.canRunCloud
                        ? 'Cloud models run on the user’s paid plan.'
                        : 'NOTE: the user has no active paid plan, so cloud models can be saved/browsed but not run yet.',
                );
                return lines.join('\n');
            }

            case 'save_model': {
                const resolved = resolveAgainst(args.model, cloudCandidates, 'cloud model');
                if (!resolved.ok) {
                    // A local/API-key reference lands here with a "no cloud model matches"
                    // error — make that case actionable.
                    const alt = resolveAgainst(args.model, allCandidates, 'model');
                    if (alt.ok) {
                        const local = ctx.locals.find((model) => model.name === alt.id);
                        if (local) return `Error: "${alt.id}" is a LOCAL model — locals are always in the picker; nothing to save.`;
                        const custom = ctx.customRows.find((row) => row.id === alt.id);
                        if (custom) return `Error: "${custom.model}" is an API-key model — it is always in the picker; manage it in Settings → API Keys.`;
                    }
                    return resolved.error;
                }
                const id = resolved.id;
                if (savedIds.has(id)) return `"${id}" is already saved in the picker.`;
                const cloud = catalogById.get(id);
                if (!cloud) return `Error: "${id}" has no catalog entry to save.`;
                ctx.onSaveModel(savedModelFromCloud(cloud));
                savedIds.add(id);
                mutatedFlag = true;
                return `Saved "${cloud.name}" (${id}) to the picker.`;
            }

            case 'remove_model': {
                // Resolve against what's actually saved (id or the catalog name).
                const savedCandidates: Candidate[] = [...savedIds].map((id) => ({
                    id,
                    name: catalogById.get(id)?.name ?? id,
                }));
                if (savedCandidates.length === 0) return 'Error: no cloud models are saved, so there is nothing to remove.';
                const resolved = resolveAgainst(args.model, savedCandidates, 'saved cloud model');
                if (!resolved.ok) {
                    const alt = resolveAgainst(args.model, allCandidates, 'model');
                    if (alt.ok) {
                        const local = ctx.locals.find((model) => model.name === alt.id);
                        if (local)
                            return `Error: "${alt.id}" is a LOCAL model — removing it means uninstalling weights from disk, which the user does in the Models page (Uninstall button).`;
                        const custom = ctx.customRows.find((row) => row.id === alt.id);
                        if (custom) return `Error: "${custom.model}" is an API-key model — remove its provider in Settings → API Keys.`;
                        if (catalogById.has(alt.id)) return `Error: "${alt.id}" is not saved in the picker, so there is nothing to remove.`;
                    }
                    return resolved.error;
                }
                const id = resolved.id;
                ctx.onUnsaveModel(id);
                savedIds.delete(id);
                mutatedFlag = true;
                return `Removed "${catalogById.get(id)?.name ?? id}" (${id}) from the picker.`;
            }

            case 'use_model': {
                const resolved = resolveAgainst(args.model, allCandidates, 'model');
                if (!resolved.ok) return resolved.error;
                const id = resolved.id;
                if (id === activeModel) return `"${id}" is already the active model.`;
                const isLocal = ctx.locals.some((model) => model.name === id);
                const isCustom = ctx.customRows.some((row) => row.id === id);
                if (isLocal || isCustom) {
                    ctx.onSelectModel(id);
                } else {
                    if (!ctx.canRunCloud) {
                        return 'Error: cloud models need a paid ChatOSS plan to run, and the user has none active. Suggest a local model instead, or the user can pick a plan (Sign in / Upgrade).';
                    }
                    ctx.onCloudSelect(id);
                    // Switching to an unsaved cloud model implicitly saves it so the
                    // picker (saved-only) actually shows what is now active.
                    if (!savedIds.has(id)) {
                        const cloud = catalogById.get(id);
                        if (cloud) {
                            ctx.onSaveModel(savedModelFromCloud(cloud));
                            savedIds.add(id);
                        }
                    }
                }
                activeModel = id;
                mutatedFlag = true;
                return `Switched the active model to "${id}".${!isLocal && !isCustom ? ' (Saved it to the picker too.)' : ''}`;
            }

            default:
                return `Error: unknown tool "${name}".`;
        }
    };

    return {
        execute,
        get mutated() {
            return mutatedFlag;
        },
    };
}
