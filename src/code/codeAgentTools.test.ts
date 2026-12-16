// assembleCodeTools is the SINGLE gatekeeper for the Code agent's advertised
// tool surface: whatever it returns is what the model is told it may call. A
// regression here doesn't throw — it silently hands a read-only Plan/Ask turn a
// write_file, or leaks Kanban tools into a chat with no board attached. So the
// invariants below are locked by name, not by count.
//
// Run: npx tsx src/code/codeAgentTools.test.ts

import assert from 'node:assert/strict';
import {
    assembleCodeTools,
    HANDLED_CODE_TOOL_NAMES,
    validateCodeToolRegistry,
    type AssembleCodeToolsOptions,
} from './codeAgentTools';
import { HYBRID_PROJECT_TOOLS, kanbanToolDefinitions } from '../lib/kanbanTools';
import { ORCHESTRATION_TOOL_DEFINITIONS } from '../lib/orchestratorTools';
import { LAUNCH_TOOL_DEFINITIONS } from '../lib/launchTools';
import { PR_REVIEW_TOOL_DEFINITIONS } from '../lib/prReviewTools';
import { REPO_OUTLINE_NAME, FIND_FILES_NAME, SEARCH_FILES_NAME } from './turn/searchHandlers';

const BASE: AssembleCodeToolsOptions = {
    readOnly: false,
    kanbanEnabled: false,
    boardAttached: false,
    webSearch: false,
    isCloud: false,
    isOpenRouter: false,
};

const namesOf = (opts: Partial<AssembleCodeToolsOptions>): string[] =>
    assembleCodeTools({ ...BASE, ...opts }).map((def) => def.function.name);
const setOf = (opts: Partial<AssembleCodeToolsOptions>): Set<string> => new Set(namesOf(opts));

const ALL_KANBAN_NAMES = kanbanToolDefinitions.map((def) => def.function.name);
const ORCHESTRATION_NAMES = ORCHESTRATION_TOOL_DEFINITIONS.map((def) => def.function.name);
const LAUNCH_NAMES = LAUNCH_TOOL_DEFINITIONS.map((def) => def.function.name);
const PR_REVIEW_NAMES = PR_REVIEW_TOOL_DEFINITIONS.map((def) => def.function.name);

// Every boolean combination of the assembler's flags — used by the duplicate
// check and the read-only sweeps so a new flag can't open a hole in one corner.
const ALL_COMBOS: AssembleCodeToolsOptions[] = [];
for (const readOnly of [false, true])
    for (const kanbanEnabled of [false, true])
        for (const boardAttached of [false, true])
            for (const webSearch of [false, true])
                for (const isCloud of [false, true])
                    for (const isOpenRouter of [false, true])
                        for (const isCreate of [false, true])
                            for (const orchestrate of [false, true])
                                for (const launch of [false, true])
                                    for (const prReview of [false, true])
                                        ALL_COMBOS.push({
                                            readOnly,
                                            kanbanEnabled,
                                            boardAttached,
                                            webSearch,
                                            isCloud,
                                            isOpenRouter,
                                            isCreate,
                                            orchestrate,
                                            launch,
                                            prReview,
                                        });

// ── 1. Read-only Plan/Ask never advertises a mutating tool ──────────────────
// The loop has a hard backstop too, but a tool that is never ADVERTISED is one
// the model never tries — this is the first line of defence.
const READ_ONLY_FORBIDDEN = [
    'write_file',
    'edit_file',
    'run_command',
    'publish_app',
    'publish_to_store',
    'merge_worktree',
    'leave_worktree',
];
// …while these must survive read-only: request_agent_mode is the escape hatch
// that surfaces the "Switch to Agent & run" banner (without it a read-only turn
// dead-ends in prose), end_conversation is the safety exit, and
// agent_http_request is a READ when used as a plain GET (the mutating variants
// are blocked by the handler, mirroring the web tools).
const READ_ONLY_REQUIRED = ['request_agent_mode', 'end_conversation', 'ask_question', 'agent_http_request'];

for (const opts of ALL_COMBOS.filter((o) => o.readOnly)) {
    const tools = setOf(opts);
    const label = JSON.stringify(opts);
    for (const forbidden of READ_ONLY_FORBIDDEN) {
        assert.ok(!tools.has(forbidden), `read-only must NOT advertise ${forbidden} — ${label}`);
    }
    for (const required of READ_ONLY_REQUIRED) {
        assert.ok(tools.has(required), `read-only must still advertise ${required} — ${label}`);
    }
}

// Read-only offers nothing the full Agent surface lacks, apart from the
// request_agent_mode escape hatch itself.
for (const opts of ALL_COMBOS.filter((o) => o.readOnly)) {
    // prReview is switched OFF in the comparison: the Agent surface is the baseline, and
    // (readOnly + prReview) lands on the Plan/Ask surface because readOnly dominates.
    const agentEquivalent = setOf({ ...opts, readOnly: false, prReview: false });
    for (const name of setOf(opts)) {
        if (name === 'request_agent_mode') continue;
        assert.ok(agentEquivalent.has(name), `read-only tool ${name} is absent from the Agent surface`);
    }
}

// Agent mode DOES get the mutating tools (otherwise the check above passes
// vacuously — e.g. if a rename made every name miss).
const agentTools = setOf({});
for (const name of READ_ONLY_FORBIDDEN) {
    assert.ok(agentTools.has(name), `Agent mode must advertise ${name}`);
}

// ── 2. Code stays off Kanban entirely until a board is @-attached ───────────
// Not even the read-only trio: with no board there is nothing to read, and
// advertising get_board invites the model to call it and get an error.
for (const readOnly of [false, true]) {
    const noBoard = setOf({ readOnly, kanbanEnabled: true, boardAttached: false });
    for (const kanbanName of ALL_KANBAN_NAMES) {
        assert.ok(
            !noBoard.has(kanbanName),
            `no Kanban tool may be advertised without an attached board (leaked ${kanbanName}, readOnly=${readOnly})`,
        );
    }
    // kanbanEnabled=false + a board attached is also nothing.
    const disabled = setOf({ readOnly, kanbanEnabled: false, boardAttached: true });
    for (const kanbanName of ALL_KANBAN_NAMES) {
        assert.ok(!disabled.has(kanbanName), `kanbanEnabled=false must advertise no Kanban tools (leaked ${kanbanName})`);
    }
}

// Project-level Kanban tools are board-scoped-out even WITH a board attached:
// the Code agent works inside the attached board, it does not create, rename, or
// delete whole projects.
const attachedAgent = setOf({ kanbanEnabled: true, boardAttached: true });
for (const projectTool of HYBRID_PROJECT_TOOLS) {
    assert.ok(
        !attachedAgent.has(projectTool),
        `project-level Kanban tool ${projectTool} must stay off even with a board attached`,
    );
}
// The board-scoped tools ARE there, so the assertion above isn't vacuous.
assert.ok(attachedAgent.has('get_board'), 'attached board advertises get_board');
assert.ok(attachedAgent.has('add_card'), 'attached board advertises add_card in Agent mode');
assert.ok(attachedAgent.has('set_card_status'), 'attached board advertises set_card_status in Agent mode');

// ── 3. Read-only + attached board narrows to get_board alone ────────────────
const attachedReadOnly = namesOf({ readOnly: true, kanbanEnabled: true, boardAttached: true });
const kanbanInReadOnly = attachedReadOnly.filter((name) => ALL_KANBAN_NAMES.includes(name));
assert.deepEqual(
    kanbanInReadOnly,
    ['get_board'],
    'read-only with an attached board advertises get_board and nothing else from Kanban',
);

// ── 4. Orchestrate adds exactly the sub-agent tools ────────────────────────
// Locked by NAME, per this file's header — a bare count went stale the moment
// view_subagent_conversation was added and failed with "6 !== 5", which names
// nothing. Growing the orchestration surface is fine; it just has to be a
// deliberate edit to this list, and the failure tells you which tool moved.
assert.deepEqual(
    [...ORCHESTRATION_NAMES].sort(),
    ['check_subagent', 'list_subagents', 'message_subagent', 'spawn_subagent', 'spawn_subagents', 'stop_subagent', 'view_subagent_conversation'],
    'the orchestration tool set is exactly these sub-agent tools',
);

const orchestrateTools = setOf({ orchestrate: true });
const added = [...orchestrateTools].filter((name) => !agentTools.has(name));
assert.deepEqual(
    added.sort(),
    [...ORCHESTRATION_NAMES].sort(),
    'Orchestrate adds exactly the sub-agent tools over Agent mode',
);
// …and removes nothing: it is a full-tools mode, not a restricted one.
for (const name of agentTools) {
    assert.ok(orchestrateTools.has(name), `Orchestrate must keep the full Agent tool ${name}`);
}

// Read-only suppresses the orchestration tools — a Plan/Ask turn must not spawn
// sub-agents that would go write code.
const orchestrateReadOnly = setOf({ orchestrate: true, readOnly: true });
for (const name of ORCHESTRATION_NAMES) {
    assert.ok(!orchestrateReadOnly.has(name), `read-only must suppress orchestration tool ${name}`);
}

// ── 4b. 🚀 Launch adds exactly the terminal-agent tools, and removes nothing ──
// Same shape as the Orchestrate block above, and for the same reason: Launch is a
// FULL-tools mode, so a regression here doesn't throw — it silently narrows what
// the terminal orchestrator can do, or widens a read-only turn into one that can
// start a real CLI that edits files on disk.
assert.deepEqual(
    [...LAUNCH_NAMES].sort(),
    [
        'answer_terminal_prompt',
        'close_terminal_agent',
        'diagnose_terminal',
        'list_terminal_agents',
        'merge_terminal_agent',
        'read_terminal_agent',
        'send_to_terminal_agent',
        'spawn_terminal_agent',
        'spawn_terminal_agents',
        'wait_for_terminal_agent',
    ],
    'the Launch tool set is exactly these terminal-agent tools',
);

const launchTools = setOf({ launch: true });
const launchAdded = [...launchTools].filter((name) => !agentTools.has(name));
assert.deepEqual(
    launchAdded.sort(),
    [...LAUNCH_NAMES].sort(),
    'Launch adds exactly the terminal-agent tools over Agent mode',
);
for (const name of agentTools) {
    assert.ok(launchTools.has(name), `Launch must keep the full Agent tool ${name}`);
}

// Read-only suppresses them — a Plan/Ask turn must not start a coding CLI.
const launchReadOnly = setOf({ launch: true, readOnly: true });
for (const name of LAUNCH_NAMES) {
    assert.ok(!launchReadOnly.has(name), `read-only must suppress terminal-agent tool ${name}`);
}

// 🔴 The two delegating modes are INDEPENDENT: turning one on must not advertise
// the other's tools. A conversation only ever has one mode, but the assembler
// takes two separate flags, and a mis-wired call site (orchestrate where launch
// was meant) would otherwise hand the model a toolset it cannot drive.
for (const name of LAUNCH_NAMES) {
    assert.ok(!orchestrateTools.has(name), `Orchestrate must NOT advertise the Launch tool ${name}`);
}
for (const name of ORCHESTRATION_NAMES) {
    assert.ok(!launchTools.has(name), `Launch must NOT advertise the orchestration tool ${name}`);
}

// ── 4c. 🔎 PR Review: the pr_* tools, a policed shell, and NOTHING that writes ──
// PR Review is neither a read-only mode (Plan/Ask advertise no shell at all; a
// review needs git/gh and a targeted test run) nor a full-tools one (it must not
// hand a review a write_file, a publish tool, or a way to post that skips the
// approval card). So this block locks BOTH directions by name: what it adds, what
// it keeps, and the exact set it takes away from Agent.
assert.deepEqual(
    [...PR_REVIEW_NAMES].sort(),
    ['pr_checkout', 'pr_checks', 'pr_diff', 'pr_open', 'pr_post_review', 'pr_read_file', 'pr_stage_comment', 'pr_unstage_comment'],
    'the PR Review tool set is exactly these eight tools',
);

const prReviewTools = setOf({ prReview: true });
for (const name of PR_REVIEW_NAMES) {
    assert.ok(prReviewTools.has(name), `PR Review must advertise ${name}`);
    assert.ok(!agentTools.has(name), `Agent mode must NOT advertise the PR Review tool ${name}`);
}

// It adds the review tools and the one-click switch to Agent, and nothing else.
assert.deepEqual(
    [...prReviewTools].filter((name) => !agentTools.has(name)).sort(),
    [...PR_REVIEW_NAMES, 'request_agent_mode'].sort(),
    'PR Review adds exactly the pr_* tools and request_agent_mode over Agent mode',
);
// …and takes away exactly the tools that change the project, publish, or merge —
// locked by name so a tool that quietly moves in or out of the review surface
// fails here, saying which one.
assert.deepEqual(
    [...agentTools].filter((name) => !prReviewTools.has(name)).sort(),
    ['agent_http_request', 'append_memory', 'edit_file', 'leave_worktree', 'merge_worktree', 'propose_task', 'publish_app', 'publish_to_store', 'write_file'],
    'PR Review withholds exactly the writing, publishing and merging tools Agent has — and raw HTTP (an unapproved GET is an egress channel in a mode fed stranger-written text)',
);
// It keeps the shell (policed by lib/prReviewPolicy.ts — GitHub and repo writes are
// refused outright) and everything it needs to read code and run one targeted test.
for (const name of [
    'run_command', 'check_background_task', 'cancel_background_task', 'monitor', 'cancel_monitor',
    'read_file', 'list_dir', 'file_info', 'search', 'repo_outline', 'find_files', 'search_files', 'read_agents_section',
    'ask_question', 'update_plan', 'end_conversation',
]) {
    assert.ok(prReviewTools.has(name), `PR Review keeps ${name}`);
}

for (const opts of ALL_COMBOS) {
    const tools = setOf(opts);
    const label = JSON.stringify(opts);
    if (!opts.prReview || opts.readOnly) {
        // The review tools exist ONLY in PR Review mode: no other mode, flag
        // combination or surface can post a review — and readOnly dominates, exactly as
        // it already suppresses orchestrate and launch (a mis-wired call site that sent
        // both flags must land on the STRICTER reading, never the shell).
        for (const name of PR_REVIEW_NAMES) assert.ok(!tools.has(name), `${name} leaked without prReview — ${label}`);
        if (opts.prReview && opts.readOnly) {
            assert.ok(!tools.has('run_command'), `readOnly + prReview must not advertise a shell — ${label}`);
        }
        continue;
    }
    for (const name of PR_REVIEW_NAMES) assert.ok(tools.has(name), `PR Review must advertise ${name} — ${label}`);
    assert.ok(tools.has('run_command'), `PR Review keeps the shell — ${label}`);
    // Nothing that writes, whatever else is switched on beside it.
    for (const name of [
        'write_file', 'edit_file', 'append_memory', 'publish_app', 'publish_to_store', 'merge_worktree', 'leave_worktree',
        'propose_task', 'preview_check', ...ORCHESTRATION_NAMES, ...LAUNCH_NAMES,
    ]) {
        assert.ok(!tools.has(name), `PR Review must NOT advertise ${name} — ${label}`);
    }
    // Board access narrows to the read-only trio, like Plan/Ask: a review never edits a board.
    for (const name of ALL_KANBAN_NAMES) {
        if (name === 'get_board') continue;
        assert.ok(!tools.has(name), `PR Review must NOT advertise the board-editing tool ${name} — ${label}`);
    }
    // And it offers nothing Agent lacks, beyond its own tools and the escape hatch.
    if (!opts.orchestrate && !opts.launch) {
        const agentEquivalent = setOf({ ...opts, prReview: false });
        for (const name of tools) {
            if (PR_REVIEW_NAMES.includes(name) || name === 'request_agent_mode') continue;
            assert.ok(agentEquivalent.has(name), `PR Review tool ${name} is absent from the Agent surface — ${label}`);
        }
    }
}

// The pr_* tools are a CODE-surface family: the engine unification's other chat apps
// must never be handed them, even with the flag on.
for (const surface of ['chat', 'kanban', 'models', 'connect'] as const) {
    const names = setOf({ surface, prReview: true });
    for (const name of PR_REVIEW_NAMES) assert.ok(!names.has(name), `surface "${surface}" must not advertise ${name}`);
}

// ── 5. Create-only tools: search_docs everywhere, preview_check only in Agent ──
// search_docs is a pure read of the local docs corpus, so it is safe read-only;
// preview_check BOOTS the app, so it is Agent-mode only.
assert.ok(!agentTools.has('search_docs'), 'search_docs is not advertised outside Create');
assert.ok(!agentTools.has('preview_check'), 'preview_check is not advertised outside Create');
for (const readOnly of [false, true]) {
    const create = setOf({ isCreate: true, readOnly });
    assert.ok(create.has('search_docs'), `Create advertises search_docs (readOnly=${readOnly})`);
    assert.equal(
        create.has('preview_check'),
        !readOnly,
        `Create advertises preview_check only when not read-only (readOnly=${readOnly})`,
    );
}

// ── 6. Client-side web tools are for LOCAL models only ─────────────────────
// OpenRouter runs web search server-side via the x-chatoss-web-search header, so
// advertising web_search/web_fetch there would double up and burn tokens.
const WEB_TOOLS = ['web_search', 'web_fetch'];
for (const name of WEB_TOOLS) {
    assert.ok(setOf({ webSearch: true, isOpenRouter: false }).has(name), `local model with webSearch advertises ${name}`);
    assert.ok(!setOf({ webSearch: true, isOpenRouter: true }).has(name), `OpenRouter must NOT advertise ${name}`);
    assert.ok(!setOf({ webSearch: false, isOpenRouter: false }).has(name), `webSearch off must NOT advertise ${name}`);
}

// isOpenRouter — not isCloud — is the gate. isCloud alone changes nothing about
// the advertised surface; locking that keeps a future edit from switching the
// web-tool condition to the broader "any cloud model" flag by mistake.
for (const webSearch of [false, true]) {
    assert.deepEqual(
        namesOf({ webSearch, isCloud: true }),
        namesOf({ webSearch, isCloud: false }),
        `isCloud must not change the advertised surface (webSearch=${webSearch})`,
    );
}

// ── 7. No duplicate tool names in any flag combination ─────────────────────
// A duplicated name is a hard 400 from several providers, and the overlap-prone
// pairs are real: run_command vs the code tools, get_board via two Kanban paths.
for (const opts of ALL_COMBOS) {
    const names = namesOf(opts);
    const unique = new Set(names);
    if (unique.size !== names.length) {
        const seen = new Set<string>();
        const dupes = names.filter((name) => (seen.has(name) ? true : (seen.add(name), false)));
        assert.fail(`duplicate tool name(s) ${[...new Set(dupes)].join(', ')} for ${JSON.stringify(opts)}`);
    }
}

// ── 8. The 🎼 orchestrator guard's allowed set ──────────────────────────────
// useChat.ts builds ORCHESTRATOR_ALLOWED_TOOLS (the only tools an
// orchestrator may call while a sub-agent runs) by spreading KANBAN_TOOL_NAMES,
// which is `new Set(kanbanToolDefinitions.map(d => d.function.name))`. So the
// contract "board tools are allowed while sub-agents run" reduces to: every
// board tool name the model can call is present in kanbanToolDefinitions, and
// the file/system tools the guard must KEEP blocking are NOT. This locks that
// invariant by name so a future edit that drops the spread (or re-points
// KANBAN_TOOL_NAMES at a filtered list) fails here instead of silently
// re-blocking add_card / move_card / etc. mid-orchestration.
const KANBAN_NAMES = new Set(kanbanToolDefinitions.map((def) => def.function.name));

// Every board operation the orchestrator must be able to run while a sub-agent
// works — the exact set from the bug report. All must resolve to a Kanban
// definition (i.e. land in ORCHESTRATOR_ALLOWED_TOOLS via the spread).
const REQUIRED_BOARD_TOOLS = [
    'add_card', 'create_card', 'move_card', 'update_card', 'delete_card',
    'add_column', 'create_column', 'rename_column', 'delete_column', 'get_board',
    'set_card_status', 'add_comment', 'edit_comment', 'delete_comment',
    'add_subtask', 'rename_subtask', 'set_subtask_status', 'delete_subtask',
    'create_label', 'rename_label', 'delete_label',
    'add_label_option', 'edit_label_option', 'delete_label_option',
    'set_card_label', 'clear_card_label', 'remove_attachment',
];
for (const name of REQUIRED_BOARD_TOOLS) {
    assert.ok(
        KANBAN_NAMES.has(name),
        `orchestrator guard: board tool "${name}" must be in kanbanToolDefinitions (so it is allowed while sub-agents run)`,
    );
}

// File/system tools must stay BLOCKED while sub-agents run — they touch the
// filesystem a sub-agent may be editing, so they must NOT appear in the Kanban
// set (the only board-derived allowance). These are the code-tool names the
// guard is supposed to refuse.
const MUST_STAY_BLOCKED = ['edit_file', 'write_file', 'run_command', 'read_file', 'search', 'list_dir', 'file_info'];
for (const name of MUST_STAY_BLOCKED) {
    // Sanity-check against the ADVERTISED Agent surface, not codeToolDefinitions:
    // run_command's schema lives in codeAgentTools.ts itself, not in lib/codeTools,
    // so the old `codeToolDefinitions` check asserted something that was never true.
    // The assembled surface is also the right contract here — the guard is about
    // names the model can actually call, not names that merely exist somewhere.
    assert.ok(
        agentTools.has(name),
        `sanity: file tool "${name}" is really advertised to the Code agent`,
    );
    assert.ok(
        !KANBAN_NAMES.has(name),
        `orchestrator guard: file tool "${name}" must NOT be in kanbanToolDefinitions (it must stay blocked while sub-agents run)`,
    );
}

// ── 9. Kanban card 7 — repo_outline / find_files / search_files ─────────────
// Read-only structural search computed fresh every call (never a cached/AI
// summary — see turn/searchHandlers.ts). Unlike the file/shell tools, these
// need no read-only gate, so — like agents_index — they must be advertised in
// EVERY mode, across every flag combination, not just the default.
const SEARCH_TOOL_NAME_LIST = [REPO_OUTLINE_NAME, FIND_FILES_NAME, SEARCH_FILES_NAME];
for (const opts of ALL_COMBOS) {
    const tools = setOf(opts);
    for (const name of SEARCH_TOOL_NAME_LIST) {
        assert.ok(tools.has(name), `${name} is advertised in every mode — ${JSON.stringify(opts)}`);
    }
}

// The registry mirror: useChat.ts's dispatch chain must actually claim
// these names, or a call falls through to the file-tool branch and comes back
// "Error: unknown tool <name>" with no hint (the create_card trap this set
// exists to catch).
for (const name of SEARCH_TOOL_NAME_LIST) {
    assert.ok(HANDLED_CODE_TOOL_NAMES.has(name), `${name} is in HANDLED_CODE_TOOL_NAMES`);
}

// 🔴 validateCodeToolRegistry exists precisely to catch a schema/handler
// mismatch, but nothing in this suite called it before this — so this is also
// the function's FIRST exercise, across a representative sweep of flag
// combinations (not just the default), so a mismatch anywhere in the advertised
// surface (not just the tools this card added) fails here.
for (const opts of ALL_COMBOS) {
    const missing = validateCodeToolRegistry(assembleCodeTools(opts));
    assert.deepEqual(missing, [], `validateCodeToolRegistry finds nothing missing — ${JSON.stringify(opts)}`);
}

// 🔴 Schema/handler parameter parity — "a handler reading a field no schema
// advertises is DEAD CODE, and tsc cannot see the gap" (this repo shipped
// exactly that bug once: a complexity→model mapping no schema offered, so it
// never ran). Every argument name turn/searchHandlers.ts actually reads via
// ctx.args must be a key of that tool's advertised `properties` — checked
// against the fullest assembled surface so every tool is present to check.
const HANDLER_ARGS: Record<string, string[]> = {
    [REPO_OUTLINE_NAME]: ['path', 'project'],
    [FIND_FILES_NAME]: ['glob', 'path', 'project'],
    [SEARCH_FILES_NAME]: ['query', 'path', 'glob', 'case_sensitive', 'project'],
};
const fullestSurface = assembleCodeTools({
    ...BASE,
    kanbanEnabled: true,
    boardAttached: true,
    webSearch: true,
    isCreate: true,
    orchestrate: true,
});
for (const [name, argNames] of Object.entries(HANDLER_ARGS)) {
    const def = fullestSurface.find((t) => t.function.name === name);
    assert.ok(def, `${name} tool definition exists in the assembled surface`);
    const properties = (def?.function.parameters as { properties?: Record<string, unknown> } | undefined)?.properties ?? {};
    for (const argName of argNames) {
        assert.ok(argName in properties, `${name}'s schema advertises "${argName}" (the handler reads ctx.args.${argName})`);
    }
}

// And the reverse-direction schema hygiene rule (the Gemini-400s lesson from
// AGENTS.md: a `required` key missing from `properties` makes some providers
// reject the whole request): every required key these three tools declare
// must also be a defined property.
type JsonSchema = { properties?: Record<string, JsonSchema>; required?: string[]; items?: JsonSchema };
const assertRequiredPropertiesExist = (schema: JsonSchema, path: string): void => {
    const properties = schema.properties ?? {};
    for (const required of schema.required ?? []) {
        assert.ok(required in properties, `${path}: required property "${required}" is not defined`);
    }
    for (const [propName, property] of Object.entries(properties)) {
        assertRequiredPropertiesExist(property, `${path}.properties.${propName}`);
    }
    if (schema.items) assertRequiredPropertiesExist(schema.items, `${path}.items`);
};
for (const name of SEARCH_TOOL_NAME_LIST) {
    const def = fullestSurface.find((t) => t.function.name === name);
    assert.ok(def, `${name} definition present for the schema-hygiene check`);
    if (def) assertRequiredPropertiesExist(def.function.parameters as JsonSchema, name);
}

// ══════════════════════════════════════════════════════════════════════════
// 🔴 SURFACE GATING — one LOOP, not one toolset.
//
// The engine unification routes Chat / Kanban / Models / Connect through this
// same assembler. The failure that would make that a downgrade is a non-coding
// surface inheriting the repo-agent toolset: Chat is a general assistant, and
// 79 tool schemas in front of every casual message is several KB of irrelevant
// JSON on every request — the exact cost the context architecture exists to
// control. So the assertions below are mostly NEGATIVE, and they are the ones a
// future edit can plausibly break.
// ══════════════════════════════════════════════════════════════════════════
{
    const CODING_ONLY = [
        'read_file',
        'write_file',
        'edit_file',
        'file_info',
        'list_dir',
        'search',
        'run_command',
        'agents_index',
        'read_agents_section',
        'repo_outline',
        'find_files',
        'search_files',
        'merge_worktree',
        'leave_worktree',
        'check_background_task',
        'monitor',
        'append_memory',
        'publish_app',
        'publish_to_store',
        'update_plan',
        'propose_task',
        ...ORCHESTRATION_NAMES,
        ...LAUNCH_NAMES,
        ...PR_REVIEW_NAMES,
    ];

    for (const surface of ['chat', 'kanban', 'models', 'connect'] as const) {
        // Every flag ON, so nothing is hidden by a flag rather than by the gate.
        const names = setOf({
            surface,
            readOnly: false,
            kanbanEnabled: true,
            boardAttached: true,
            webSearch: true,
            orchestrate: true,
            launch: true,
            isCreate: true,
            prReview: true,
        });
        const leaked = CODING_ONLY.filter((name) => names.has(name));
        assert.deepEqual(
            leaked,
            [],
            `🔴 surface "${surface}" was advertised coding tools [${leaked.join(', ')}] even with ` +
                'every flag on. A non-coding chat must never pay for repo tooling — that is the ' +
                'whole point of surface gating.',
        );
        // It still gets the safety valve and the question tool.
        assert.ok(names.has('end_conversation'), `${surface} keeps end_conversation (the safety valve)`);
        assert.ok(names.has('ask_question'), `${surface} keeps ask_question`);
    }

    // 🔴 And Code is UNCHANGED — the gate must be a pure addition. Default
    // surface and explicit 'code' must produce identical sets, or every
    // existing Code assertion above is describing something that no longer runs.
    for (const opts of ALL_COMBOS) {
        const dflt = namesOf(opts).join(',');
        const explicit = namesOf({ ...opts, surface: 'code' }).join(',');
        assert.deepEqual(dflt, explicit, 'the DEFAULT surface must equal an explicit "code" surface');
    }
    assert.ok(
        setOf({ surface: 'code' }).has('read_file'),
        'the code surface still gets file tools (the gate is not inverted)',
    );
    assert.ok(
        setOf({ surface: 'create', isCreate: true }).has('preview_check'),
        'the create surface still gets preview_check',
    );

    // A surface's OWN tools are advertised, and they are NOT reported as ghost
    // tools by the registry validator.
    {
        const own = [
            {
                type: 'function' as const,
                function: {
                    name: 'list_servers',
                    description: 'x',
                    parameters: { type: 'object' as const, properties: {} as Record<string, unknown> },
                },
            },
        ];
        const names = setOf({ surface: 'connect', surfaceTools: own });
        assert.ok(names.has('list_servers'), "a surface's own tool is advertised");
        const defs = assembleCodeTools({ ...BASE, surface: 'connect', surfaceTools: own });
        assert.deepEqual(
            validateCodeToolRegistry(defs, new Set(['list_servers'])),
            [],
            "🔴 a surface's own tools must not be reported as ghost tools once declared handled",
        );
        assert.ok(
            validateCodeToolRegistry(defs).includes('list_servers'),
            'and WITHOUT declaring them handled the validator still catches them (the check works)',
        );
    }
}

console.log(
    `Validated assembleCodeTools across ${ALL_COMBOS.length} flag combinations ` +
        `(${agentTools.size} Agent tools, ${orchestrateTools.size} Orchestrate, ${launchTools.size} Launch, ${prReviewTools.size} PR Review, ${setOf({ readOnly: true }).size} read-only) ` +
        `+ orchestrator guard: ${REQUIRED_BOARD_TOOLS.length} board tools allowed, ${MUST_STAY_BLOCKED.length} file tools blocked`,
);
