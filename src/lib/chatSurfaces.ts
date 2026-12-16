// 🔴 SURFACE PROFILES — which tools each chat app opts into from the ONE engine.
//
// The unification design, in the owner's words: "there is one useChat, then each
// app that subscribes to it lists the tools it needs access to from useChat, or
// all if it needs all". This module is that list.
//
// WHY THIS EXISTS AS ITS OWN THING, and why it is the FIRST piece of the
// migration rather than an afterthought:
//
// ChatOSS has (had) six separate agent loops — `code/useChat.ts` (Code +
// Create), `kanban/useKanbanChat.ts`, `models/useModelsChat.ts`,
// `connect/useConnectChat.ts`, Chat's inline `runTurn` in `App.tsx`, and the
// `.aip` service's `engineService/engine.js`. They are forks of ONE loop
// (AGENTS.md records that `useChat` began as a clone of `useKanbanChat`),
// so collapsing them onto one engine is right. But they are NOT one product:
// Chat is a general assistant, Kanban CRUDs a board, Models curates the picker,
// Connect drives MCP servers, Code edits a repo.
//
// 🔴 SO "ONE ENGINE" MUST NOT MEAN "ONE TOOLSET". The Code engine advertises up
// to 79 tool schemas plus a project-context block. Handing that to Chat would
// put several KB of irrelevant JSON in front of every casual message — the
// exact cost the context architecture exists to control (see AGENTS.md's
// context section: tool definitions were once uncounted KB per request, and the
// footer gauge had to be taught to price them). A surface therefore declares
// FAMILIES, and the assembler unions only those.
//
// Keep this module PURE (no React, no bridge): it is the one place that answers
// "what can this app's agent do?", so it has to be readable by the assembler,
// by the token gauge, and by a bare `npx tsx` test.

import type { ToolDefinition } from './ollama';

/**
 * Every chat surface in the app. `aip` is the app-to-app engine service
 * (`com.chatoss.engine`): a third-party caller declares its own tool list, so
 * its profile is whatever it advertises, not a fixed set.
 */
export type ChatSurface = 'chat' | 'kanban' | 'models' | 'connect' | 'code' | 'create' | 'aip';

export const CHAT_SURFACES: readonly ChatSurface[] = [
    'chat',
    'kanban',
    'models',
    'connect',
    'code',
    'create',
    'aip',
] as const;

/**
 * A tool FAMILY — the unit a surface opts into. Families are coarse on purpose:
 * a surface should not be able to cherry-pick half of the file tools, because
 * the engine's read-cache, edit-retry breaker and verify gate all assume the
 * set moves together.
 */
export type ToolFamily =
    /** ask_question + end_conversation. EVERY surface gets these — end_conversation
     *  is the safety valve (lib/safety.ts) and must never be opt-out. */
    | 'core'
    /** read_file / write_file / edit_file / file_info / list_dir / search. */
    | 'files'
    /** run_command (+ its approval port). */
    | 'shell'
    /** repo_outline / find_files / search_files — read-only structural search. */
    | 'repoSearch'
    /** agents_index / read_agents_section — the repo's own AGENTS.md. */
    | 'agentsDoc'
    /** get_board only: read a board that has been @-attached. */
    | 'kanbanRead'
    /** The full board CRUD surface (golden rule #6). */
    | 'kanbanFull'
    /** The model picker's CRUD (Models' "Model scout"). */
    | 'models'
    /** MCP server management (the Connect app's own tools). */
    | 'connect'
    /** web_search / web_fetch — client-side only; cloud does this server-side. */
    | 'web'
    /** Live tools from the user's connected MCP servers. */
    | 'mcp'
    /** Tools published by installed .aip apps. */
    | 'apps'
    /** spawn_subagents & friends (Orchestrate mode). */
    | 'orchestration'
    /** The terminal-agent tools (Launch mode). */
    | 'launch'
    /** pr_open / pr_diff / pr_stage_comment / pr_post_review & friends (PR Review mode). */
    | 'prReview'
    /** merge_worktree / leave_worktree. */
    | 'worktrees'
    /** check_background_task / monitor. */
    | 'background'
    /** append_memory. */
    | 'memory'
    /** publish_app. */
    | 'publish'
    /** preview_check — Create's "eyes" on its live preview. */
    | 'previewCheck'
    /** agent_http_request. */
    | 'http'
    /** search_docs — the in-app documentation index. */
    | 'docs'
    /** update_plan. */
    | 'plan'
    /** propose_task. */
    | 'proposeTask';

/**
 * 🔴 WHAT EACH SURFACE ASKS FOR.
 *
 * These sets are derived from what each engine advertises TODAY — the migration
 * is meant to be behaviour-preserving, so this table is a transcription, not a
 * redesign. Verified against the live definition modules at the time of
 * writing:
 *   • Chat        — read-only Kanban by default, full board CRUD once a board is
 *                   attached, plus web/MCP/.aip tools and ask_question.
 *   • Kanban      — the full board CRUD, web, MCP, .aip tools.
 *   • Models      — modelsToolDefinitions (6), ask_question, end_conversation,
 *                   MCP, web.
 *   • Connect     — connectToolDefinitions (9), MCP, ask_question,
 *                   end_conversation, web.
 *   • Code        — everything. Its extra MODES (Plan/Ask read-only,
 *                   Orchestrate, Launch) are a second, orthogonal filter applied
 *                   on top; see assembleCodeTools.
 *   • Create      — Code's set plus preview_check.
 *
 * 🔴 `kanbanFull` on `chat` is conditional in a way a static table cannot
 * express (it depends on whether a board is @-attached at send time). The
 * family is listed, and the ATTACHMENT gate stays where it already lives, in
 * the assembler. Listing it here means "Chat may use these"; the assembler
 * decides "right now". Do not read this table as "always advertised".
 */
export const SURFACE_FAMILIES: Record<ChatSurface, readonly ToolFamily[]> = {
    chat: ['core', 'kanbanRead', 'kanbanFull', 'web', 'mcp', 'apps'],
    kanban: ['core', 'kanbanRead', 'kanbanFull', 'web', 'mcp', 'apps'],
    models: ['core', 'models', 'web', 'mcp'],
    connect: ['core', 'connect', 'web', 'mcp'],
    code: [
        'core',
        'files',
        'shell',
        'repoSearch',
        'agentsDoc',
        'kanbanRead',
        'kanbanFull',
        'web',
        'mcp',
        'apps',
        'orchestration',
        'launch',
        'prReview',
        'worktrees',
        'background',
        'memory',
        'publish',
        'http',
        'docs',
        'plan',
        'proposeTask',
    ],
    create: [
        'core',
        'files',
        'shell',
        'repoSearch',
        'agentsDoc',
        'kanbanRead',
        'kanbanFull',
        'web',
        'mcp',
        'apps',
        'orchestration',
        'launch',
        'prReview',
        'worktrees',
        'background',
        'memory',
        'publish',
        'previewCheck',
        'http',
        'docs',
        'plan',
        'proposeTask',
    ],
    // The app-to-app service: the CALLER advertises its tools, and the engine
    // adds the engine-owned ones it must execute itself. Nothing fixed here.
    aip: ['core'],
};

/** Families that let an agent change something outside the conversation. Used
 *  by the read-only (Plan/Ask) filter and by the surface-cost test. */
export const MUTATING_FAMILIES: ReadonlySet<ToolFamily> = new Set<ToolFamily>([
    'files',
    'shell',
    'kanbanFull',
    'models',
    'connect',
    'orchestration',
    'launch',
    'prReview',
    'worktrees',
    'memory',
    'publish',
]);

/**
 * 🔴 The families that make a surface a CODING agent. A surface outside
 * Code/Create picking any of these up is the regression this whole module
 * exists to prevent — it is how Chat would silently start paying for a repo
 * agent's payload. `chatSurfaces.test.ts` asserts this.
 */
export const CODING_FAMILIES: ReadonlySet<ToolFamily> = new Set<ToolFamily>([
    'files',
    'shell',
    'repoSearch',
    'agentsDoc',
    'orchestration',
    'launch',
    'prReview',
    'worktrees',
    'background',
    'publish',
    'previewCheck',
]);

/**
 * 🔴 A NON-CODING SURFACE'S OWN SYSTEM PROMPT + LIVE CONTEXT BLOCK.
 *
 * The surface FAMILIES above answer "what can this app's agent do?". This
 * answers the other half — "what is this app's agent, and what is it looking
 * at?" — and it is the piece that makes one engine serve genuinely different
 * products rather than one product with different tools.
 *
 * Every migrated surface has both: Connect has the MCP preamble plus the live
 * connections list, Models has the picker preamble plus the saved-models list,
 * Kanban has the board. The Code engine's equivalents are
 * `buildCodeSystemContent` + `serializeProject`, and they are exactly what this
 * replaces — a Connect agent handed the Code agent's "edit the files, run the
 * tests, commit" instruction and a project-context block for whatever folder
 * Code happens to have open would be worse than misconfigured, it would be
 * confidently wrong about what it is.
 *
 * 🔴 `context` IS LIVE and is re-read every turn. Build this object fresh
 * whenever the block changes (a `useMemo` over the server list, not a value
 * captured at mount) — the engine holds it in a ref precisely so a long-running
 * turn loop sees the current one.
 */
export interface SurfacePrompt {
    /** The surface's live context block, folded into the system message the way
     *  the Code engine folds in `serializeProject`. */
    context: string;
    /** Gauge-popover category for `context`. Connect's has always read
     *  "Connections"; calling it "Project context" would be a visible
     *  regression, so a surface names its own. */
    contextKey: string;
    contextLabel: string;
    /**
     * Extra context this surface contributes to the engine's own attachment
     * preamble, appended after it.
     *
     * 🔴 Needed because a surface can attach things the ENGINE has no concept
     * of. Kanban lets the user "@" other code projects for read-only context and
     * folds their FILE TREES into the preamble — trees it builds asynchronously
     * on attach and caches. The engine stores `attachedProjectRoots` too, but
     * renders them as a hint that NAMES the paths (the Code agent has file tools
     * and can go look); the Kanban agent has none, so the tree is the whole
     * point. Without this the trees would silently vanish from its context.
     */
    extraPreamble?: string;
    /**
     * 🔴 FETCH ANY URL IN THE USER'S MESSAGE and fold the page into this turn's
     * context (with a "fetched" chip on the assistant message).
     *
     * Every engine this migration replaces did this — Chat, Kanban, Models and
     * Connect all called `extractUrls` / `fetchUrls` / `buildUrlPreamble` at the
     * top of their turn. The Code engine does NOT, deliberately: a coding agent
     * has `web_fetch` and its own doctrine about when to reach the network, and
     * a repo path containing a URL-shaped string should not silently trigger a
     * fetch. So this is opt-in per surface rather than an engine default —
     * turning it on everywhere would change Code's behaviour, and leaving it off
     * everywhere would silently drop a feature the other four shipped.
     */
    fetchMessageUrls?: boolean;
    /** Assemble the full system message. Takes `context` as an argument rather
     *  than closing over it so a test can build the prompt for an arbitrary
     *  block without reconstructing the surface. */
    build: (input: {
        systemPrompt: string;
        context: string;
        toolsEnabled: boolean;
        contextPreamble: string;
        webSearch: boolean;
        webBackground: boolean;
    }) => string;
}

/**
 * 🔴 EVERYTHING A SURFACE NEEDS FOR ONE TURN.
 *
 * The engine calls the `surfaceTurn` factory EXACTLY ONCE at turn start, which
 * is what makes per-turn state natural instead of leaking. That matters for
 * `mutated`: each of the forked engines this replaces created a fresh executor
 * per turn and asked it, at the end, "did anything actually change?" — an
 * executor built once per component would answer "yes" forever after the first
 * successful call, silently disabling the self-verification pass for the rest
 * of the session.
 */
export interface SurfaceTurn {
    /** Execute one of this surface's own tools. Returns the result string, or
     *  `null` when the name is not one of its own — the engine turns that into
     *  an explicit "unknown tool" error rather than a silent empty result (the
     *  no-ghost-tools rule; see code/turn/surfaceHandler.ts). */
    execute: (toolName: string, argsJson: string) => Promise<string | null>;
    /** Did any of THIS SURFACE'S OWN tool calls change something this turn? The
     *  engine ORs this with its own mutation signals (files written, board
     *  changed), so a surface whose tools ARE the engine's — Kanban uses the
     *  shared board tools rather than bringing its own — can simply say `false`
     *  and still get a correct verify pass. */
    mutated: () => boolean;
    /** Does this prose CLAIM a change? Half of the honesty invariant every one
     *  of these surfaces shipped: prose that claims a change while nothing
     *  mutated gets confronted with the real state, once per turn. */
    makesClaims: (text: string) => boolean;
    /**
     * The reconciliation system message, or `null` to skip the pass (a surface
     * whose live state could not be read has nothing to reconcile against, and
     * must not invent one).
     *
     * `engineState` exposes the engine's own live turn state for a surface whose
     * tools are the engine's. Kanban needs it: its board is edited through the
     * engine's shared board executor, which holds the turn's own writes, and a
     * fresh executor built here would show PRE-turn state and contradict work
     * that actually happened.
     */
    buildVerifyPrompt: (claims: string, engineState: EngineTurnState) => string | null;
    /** Stand-in for the claims when the prose was nothing but tool annotations. */
    claimsFallback: string;
    /**
     * Called once when the turn's stream has finished, however it ended.
     *
     * Kanban is the reason this exists: if the model created a PROJECT this turn
     * (`create_project`), the chat has to be filed — into the new project if the
     * chat began empty (it existed only to create it), otherwise a fresh chat
     * opens there. That decision is Kanban's, but the evidence is the engine's,
     * since the board tools are the engine's.
     */
    finish?: (report: EngineTurnReport) => void;
}

/** The engine's own live turn state, for a surface whose tools are the
 *  engine's. Read-only by construction — a surface reports and reconciles, it
 *  does not reach into the turn. */
export interface EngineTurnState {
    /** The board as the ENGINE'S executor sees it right now, including this
     *  turn's own writes. Null when no board tools ran this turn. */
    readBoard: () => string | null;
}

/** What the engine's shared executors recorded during one turn. */
export interface EngineTurnReport {
    /** Kanban projects created this turn, in call order. */
    createdBoardIds: readonly string[];
}

/** Does this surface opt into this family at all? */
export const surfaceWants = (surface: ChatSurface, family: ToolFamily): boolean =>
    SURFACE_FAMILIES[surface].includes(family);

/** True for the two surfaces that get the whole repo-agent toolset. */
export const isCodingSurface = (surface: ChatSurface): boolean =>
    surface === 'code' || surface === 'create';

/**
 * Filter an already-assembled tool list down to a surface's families, given a
 * name→family map. Used by the migration to prove a surface's advertised set is
 * unchanged: assemble the old way, assemble the new way, compare names.
 */
export const namesForFamilies = (
    defs: readonly ToolDefinition[],
    familyOf: (name: string) => ToolFamily | null,
    families: readonly ToolFamily[],
): string[] => {
    const wanted = new Set(families);
    return defs
        .map((def) => def.function.name)
        .filter((name) => {
            const family = familyOf(name);
            return family !== null && wanted.has(family);
        })
        .sort();
};
