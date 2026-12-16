// 🚀 Terminal-agent tool definitions for LAUNCH mode in the Code agent.
//
// Launch is Orchestrate's sibling. Both are full-tools modes whose job is
// DELEGATION; they differ only in WHAT they delegate to:
//
//   Orchestrate  → in-app sub-agent CONVERSATIONS (the Code engine again, in Auto
//                  mode, driven by ChatOSS's own tool loop).
//   Launch       → REAL coding CLIs in live terminals: OpenCode, Claude Code, or
//                  Codex, started through `chatoss launch <tool>` so they run
//                  against the user's own ChatOSS models.
//
// Everything else is deliberately the same shape as Orchestrate: one agent per
// git worktree, the orchestrator stays on the parent branch, the ENGINE merges a
// finished agent's work, and the orchestrator reviews the merged result. That
// symmetry is the point — a user who knows Orchestrate should not have to learn a
// second mental model — and it is now real rather than aspirational: Launch spent
// a release merging by hand and paying a model round-trip per agent for it (see
// AUTO_MERGE_NOTE in useLaunchTerminals.ts for what that cost).
//
// 🔴 THE ONE RULE BEHIND MOST OF THESE DESCRIPTIONS: the orchestrator DELEGATES,
// it does not supervise. Sub-agents run in auto mode so they never stop to ask a
// human, their work merges itself, and the orchestrator's job is to scope, answer
// real questions, resolve conflicts and test the merged batch. Every tool
// description here is worded to push that way, because the failure mode is a
// model that "checks on" its agents — in one measured session that supervision
// was 46% of the orchestrator's tool calls and it burned the user's whole cloud
// quota in 51 minutes.
//
// 🔴 WHY THESE TOOLS AND NOT `run_command`. A coding CLI is an interactive TUI, not
// a command that returns output. It stays alive at a prompt for the whole session,
// redraws its screen with ANSI escapes, and reads keystrokes. `run_command` blocks
// until a command exits, so it cannot drive one at all. These tools sit on the
// host's PTY primitives (lib/terminalApi.ts) that exist precisely for this:
// `paste()` for content, `key()` for a keypress delivered as its OWN read (the
// swallowed-Enter bug — see AGENTS.md's terminal_key section), `getScreen()` for
// the REAL rendered screen rather than raw escape bytes, and `isWaitingForInput()`
// for "is this agent's turn actually over" observed from the PTY's foreground
// process group instead of guessed from silence.
//
// 🔴 Tool schemas follow the repo invariant: every key in `required` also exists in
// `properties` (Gemini rejects the whole request otherwise). launchTools.test.ts
// locks that recursively.

import type { ToolDefinition } from './ollama';

// ── The CLIs Launch can start ────────────────────────────────────────────────
// ONE source of truth for the set: the tool schema's `enum`, the spawn handler's
// validation, and the UI's picker all read this, so they can never drift into
// advertising a CLI the launcher can't actually start (term-coder shipped that
// bug — a dropdown listing tools the launch path didn't know).
//
// 🔴 id == BINARY (postmortem card 14): every id IS the name of the binary on
// PATH. An id that drifts from its binary silently breaks availability checks —
// `claude-code` used to be the id while the binary is `claude`, so a probe for
// "is claude-code installed?" always answered no. launchCliIdInvariant.test.ts
// pins the invariant against both this catalog and Rust's target_binary.

export type LaunchCli = 'opencode' | 'claude' | 'codex';

/**
 * A selectable launch flavor. The three base ids run through `chatoss launch`
 * (the user's own ChatOSS models); the `-direct` ids run the CLI ITSELF with its
 * own sign-in and models — e.g. a Claude membership instead of a ChatOSS model.
 * Direct ids are distinct values (not a separate boolean) so a stored Settings
 * choice names the flavor, a spawn card can offer both in one list, and the
 * spawn path branches on the value without string sniffing.
 */
export type LaunchCliOption = LaunchCli | 'opencode-direct' | 'claude-direct' | 'codex-direct';

export interface LaunchCliInfo {
    id: LaunchCliOption;
    /** Display label for the terminal card + the picker. */
    label: string;
    /** The `chatoss launch <target>` sub-command that starts it. Always the id. */
    launchTarget: string;
    /** The CLI's own install hint, shown when the binary is missing. */
    install: string;
    /** For a DIRECT flavor: the base CLI this runs unbundled. Undefined on the
     *  chatoss-wrapped entries themselves. */
    directOf?: LaunchCli;
}

export const LAUNCH_CLIS: readonly LaunchCliInfo[] = [
    {
        id: 'opencode',
        label: 'OpenCode',
        launchTarget: 'opencode',
        install: 'Install the opencode CLI from opencode.ai.',
    },
    {
        id: 'claude',
        label: 'Claude Code',
        launchTarget: 'claude',
        install: 'Install the claude CLI: npm install -g @anthropic-ai/claude-code',
    },
    {
        id: 'codex',
        label: 'Codex',
        launchTarget: 'codex',
        install: 'Install the codex CLI: npm install -g @openai/codex',
    },
];

/**
 * The DIRECT flavors — the same three CLIs run WITHOUT the `chatoss launch`
 * wrapper: no model redirect, no local server, the CLI's own sign-in and model
 * picker (a Claude membership, a ChatGPT plan, an OpenCode subscription…).
 *
 * 🔴 Deliberately a SEPARATE catalog from LAUNCH_CLIS, which is pinned by
 * launchCliIdInvariant.test.ts against Rust's `target_binary` ("every canonical
 * target resolves to ITSELF"). Direct ids never reach Rust — the spawn path
 * runs the base binary straight off PATH and skips the wrapper entirely — so
 * the Rust side stays untouched and the invariant stays exactly as pinned.
 * They also always render AFTER the chatoss flavors in every picker, at the
 * owner's request.
 */
export const LAUNCH_DIRECT_CLIS: readonly LaunchCliInfo[] = [
    {
        id: 'opencode-direct',
        label: 'OpenCode (direct)',
        launchTarget: 'opencode',
        install: 'Install the opencode CLI from opencode.ai.',
        directOf: 'opencode',
    },
    {
        id: 'claude-direct',
        label: 'Claude Code (direct)',
        launchTarget: 'claude',
        install: 'Install the claude CLI: npm install -g @anthropic-ai/claude-code',
        directOf: 'claude',
    },
    {
        id: 'codex-direct',
        label: 'Codex (direct)',
        launchTarget: 'codex',
        install: 'Install the codex CLI: npm install -g @openai/codex',
        directOf: 'codex',
    },
];

/** Every selectable flavor, chatoss-wrapped FIRST and direct LAST — the order
 *  every picker in the app renders. */
export const LAUNCH_CLI_OPTIONS: readonly LaunchCliInfo[] = [...LAUNCH_CLIS, ...LAUNCH_DIRECT_CLIS];

/// Legacy spellings that still resolve (postmortem card 14): the id was renamed
/// from `claude-code` to the binary name `claude`, and anything a user or an
/// older build saved under the old id must keep working. Never remove an entry
/// without a stored-settings migration.
export const LAUNCH_CLI_ALIASES: Readonly<Record<string, LaunchCli>> = {
    'claude-code': 'claude',
};

/** Resolve an id — canonical, legacy alias, or direct flavor — onto its catalog
 *  entry. */
export const launchCliInfo = (id: string): LaunchCliInfo | undefined => {
    const alias = LAUNCH_CLI_ALIASES[id];
    return LAUNCH_CLI_OPTIONS.find((cli) => cli.id === id || cli.id === alias);
};

/** The base CLI a flavor runs, and whether it skips the `chatoss` wrapper. A
 *  direct flavor's binary is its BASE id (the id == binary invariant), so
 *  'claude-direct' spawns `claude` straight off PATH. */
export const launchCliFlavor = (
    option: LaunchCliOption,
): { base: LaunchCli; direct: boolean } => {
    const info = LAUNCH_CLI_OPTIONS.find((cli) => cli.id === option);
    if (info?.directOf) return { base: info.directOf, direct: true };
    return { base: (option as LaunchCli) ?? 'codex', direct: false };
};

/** Normalize the loose names a model is likely to emit ("claude", "claude_code",
 *  "Claude Code", the legacy id "claude-code") onto a real selectable flavor.
 *  Returns undefined for a genuine miss so the handler can answer with the
 *  allowed list instead of guessing. */
export const normalizeLaunchCli = (raw: unknown): LaunchCliOption | undefined => {
    const key = String(raw ?? '')
        .trim()
        .toLowerCase()
        .replace(/[\s_]+/g, '-');
    if (!key) return undefined;
    // The picker labels contain parentheses — "Claude Code (direct)" — so strip
    // everything that is not a letter, a digit or the dash the slugifier made.
    const slug = key.replace(/[^a-z0-9-]/g, '');
    if (slug === 'claude' || slug === 'claude-code' || slug === 'claudecode') return 'claude';
    if (slug === 'codex' || slug === 'openai-codex') return 'codex';
    if (slug === 'opencode' || slug === 'open-code') return 'opencode';
    if (slug === 'claude-direct' || slug === 'direct-claude' || slug === 'direct-claude-code' || slug === 'claude-code-direct')
        return 'claude-direct';
    if (slug === 'codex-direct' || slug === 'direct-codex') return 'codex-direct';
    if (slug === 'opencode-direct' || slug === 'direct-opencode') return 'opencode-direct';
    return undefined;
};

/** Resolve a STORED launch-CLI choice (Settings → Launch: the default coding
 *  CLI, including a direct flavor). 'ask' and every recognized id — including
 *  the legacy `claude-code` spelling — pass through; anything unreadable falls
 *  back to 'ask' (the picker), never a guess: a corrupted value must not
 *  silently launch a CLI the user never chose. Used at Settings read time so a
 *  preference saved before card 14's rename keeps meaning the same CLI. */
export const normalizeLaunchCliSetting = (raw: unknown): LaunchCliOption | 'ask' =>
    raw === 'ask' ? 'ask' : (normalizeLaunchCli(raw) ?? 'ask');

// ── Tool names ───────────────────────────────────────────────────────────────

export const SPAWN_TERMINAL_AGENT_NAME = 'spawn_terminal_agent';
export const SPAWN_TERMINAL_AGENTS_NAME = 'spawn_terminal_agents';
export const SEND_TO_TERMINAL_AGENT_NAME = 'send_to_terminal_agent';
export const READ_TERMINAL_AGENT_NAME = 'read_terminal_agent';
export const WAIT_FOR_TERMINAL_AGENT_NAME = 'wait_for_terminal_agent';
export const LIST_TERMINAL_AGENTS_NAME = 'list_terminal_agents';
export const ANSWER_TERMINAL_PROMPT_NAME = 'answer_terminal_prompt';
export const CLOSE_TERMINAL_AGENT_NAME = 'close_terminal_agent';
export const MERGE_TERMINAL_AGENT_NAME = 'merge_terminal_agent';
export const DIAGNOSE_TERMINAL_NAME = 'diagnose_terminal';

// ── The status vocabulary ────────────────────────────────────────────────────
//
// 🔴 The distinction that makes or breaks a terminal orchestrator: a coding CLI is
// a REPL. Claude Code and Codex do NOT exit when they finish a task — they sit at
// their input prompt. So "the process is still running" says NOTHING about whether
// the agent is still working, and an orchestrator that equates the two either waits
// forever or declares victory early. term-coder learned this the hard way; the
// vocabulary below is the fix, and every tool result speaks it.
//
//   starting    — launched, the task hasn't visibly begun yet
//   working     — actively producing output
//   idle        — quiet at its prompt: ITS TURN IS COMPLETE (the CLI stays alive)
//   needs-input — blocked on a question/picker that must be answered
//   error-loop  — repeating the same failure; it will never reach idle on its own
//   degenerate  — output collapsed into a repeated-token / gibberish loop
//   exited      — the process actually terminated

export type TerminalAgentStatus =
    | 'starting'
    | 'working'
    | 'idle'
    | 'needs-input'
    | 'error-loop'
    | 'degenerate'
    | 'exited';

/** Human-facing one-liner for each status, reused by the tool results, the
 *  terminal cards and the live snapshot in the system prompt so the orchestrator
 *  and the user are never reading two different vocabularies. */
export const TERMINAL_STATUS_BLURB: Record<TerminalAgentStatus, string> = {
    starting: 'launched, task not yet under way',
    working: 'actively producing output',
    idle: 'turn complete — quiet at its prompt (the CLI stays running; that is normal)',
    'needs-input': 'blocked — waiting for an answer',
    'error-loop': 'repeating the same failure — it will not recover on its own',
    degenerate: 'output collapsed into a repeated-token loop — it is not making progress',
    exited: 'the process has terminated',
};

/** A terminal agent as the orchestrator + the UI see it. Lives in the engine's
 *  in-memory registry (useLaunchTerminals), keyed by the Launch conversation id.
 *  NOT persisted as-is — a PTY cannot survive a restart — but the worktree
 *  bookkeeping it points at is (see LaunchWorktreeRecord). */
export interface TerminalAgentRef {
    /** The Rust-minted PTY session id. */
    id: string;
    /** Short kebab-case name the orchestrator gave this agent; also the worktree
     *  branch name when it got a worktree. */
    name: string;
    /** Which CLI is running in it (a chatoss-wrapped id or a `-direct` flavor). */
    cli: LaunchCliOption;
    /** The ChatOSS model the CLI was launched against (`--model`), when pinned.
     *  null for a direct flavor — the CLI's own account/model picker decides. */
    model: string | null;
    /** Card 11: the reasoning effort THIS agent was launched with
     *  (`chatoss launch --effort`), when it chose one; null = the model→effort
     *  map applies. Shown beside the model so the depth it thinks at is visible. */
    effort?: string | null;
    /** The task brief the orchestrator handed it (shown on the card). */
    task: string;
    /** The directory it is working in — its worktree folder, or the project root. */
    cwd: string;
    /** The worktree branch it is on, or null when it runs in the main checkout. */
    branch: string | null;
    /** The branch the worktree was created FROM, for the merge back. */
    baseBranch: string | null;
    status: TerminalAgentStatus;
    /** The last line(s) the orchestrator/UI should show — a short screen excerpt. */
    summary: string | null;
    /** An APP-level annotation, distinct from the screen-derived `summary`: why
     *  the agent was closed, that it merged (and into what), a merge conflict, a
     *  spawn that could not deliver its task, the exit code. The card renders it
     *  as a footer once the agent is no longer plainly working, and the snapshot
     *  hands it to the orchestrator. Null while nothing noteworthy has happened. */
    note: string | null;
    /** A genuine question the agent asked that needs a human/orchestrator answer
     *  (as opposed to a permission prompt the CLI's own auto-approve flags
     *  handle). Set when status is 'needs-input'. */
    question: string | null;
    /** The live multiple-choice options detected on screen, when the agent is
     *  blocked on a picker rather than a free-text question. */
    questionOptions: string[] | null;
    /** Exit code once it has exited (null = killed / unknown). */
    exitCode: number | null;
    startedAt: number;
    endedAt: number | null;
    /** Set once the agent's branch has been merged back, so the card can read
     *  "merged" instead of vanishing the moment its worktree is removed. */
    merged: boolean;
    /** How many rounds of input this agent has been given since it started — a
     *  send, an answered picker, or the user typing into its terminal. A settle
     *  in a NEW round is news even when it looks identical to the last one (a
     *  second idle, the same unparsed-approval text asked again), which is what
     *  the wake key needs; see launchWakeKey. */
    round?: number;
    /** A merge of this agent's branch is in flight (the engine's auto-merge or a
     *  manual one). The wake waits for it rather than reporting an idle agent
     *  whose merge outcome has not been written yet. */
    merging?: boolean;
}

/**
 * The identity of one settle, for the Launch wake's "tell the orchestrator at
 * most once" rule: agent, input round, status, and the question it is blocked
 * on. The ROUND is what the key used to lack — keyed on status + question
 * alone, a second idle after a follow-up, or a second approval showing the same
 * unparsed-dialog text, produced the SAME key and never woke anyone, so an
 * agent blocked on its second approval sat there until someone looked at its
 * card. One function, so the wake and the wait that marks a settle as already
 * reported can never compute two different keys for the same settle.
 */
export const launchWakeKey = (agent: Pick<TerminalAgentRef, 'id' | 'status' | 'question' | 'round'>): string =>
    `${agent.id}:${agent.round ?? 0}:${agent.status}:${agent.question ?? ''}`;

// ── Tool definitions ─────────────────────────────────────────────────────────

export const SPAWN_TERMINAL_AGENT_TOOL: ToolDefinition = {
    type: 'function',
    function: {
        name: SPAWN_TERMINAL_AGENT_NAME,
        description:
            'Start ONE coding-agent CLI (OpenCode, Claude Code, or Codex) in a live terminal, in its own git worktree, and hand it a task. The base CLIs are launched through `chatoss launch`, so they run against the user\'s own ChatOSS models; the `-direct` flavors run the CLI ITSELF with its own sign-in and models (e.g. a Claude membership) — no wrapper, no ChatOSS model. The agent is a real interactive CLI, not an in-app sub-agent: it sees ONLY the prompt you give it, it edits files on disk in its worktree, and it stays alive at its prompt after finishing a task so you can send it follow-ups. It runs in AUTO MODE — it approves its own file edits, and its commands too only if the user turned on Settings → Launch → "Auto-approve everything terminal agents ask" (your system prompt says which) — and when it finishes its turn the ENGINE MERGES its branch into yours and reports the outcome, so you neither review-to-merge nor read its transcript. Use this for well-defined, self-contained CODE tasks. NEVER delegate git plumbing — `git pull`, `git checkout -b`, `git commit`, `git push`, `gh repo create`, version bumps and release tooling are YOUR job, done directly with run_command before you spawn. 🔴 If you have 2 or more tasks, use spawn_terminal_agents instead — ONE call that launches them all — rather than calling this repeatedly, because stopping after the first call leaves the rest unstarted. 🔴 Two agents must never share a working directory: they clobber each other\'s edits. That is what the per-agent worktree is for; leave `worktree` at its default.',
        parameters: {
            type: 'object',
            properties: {
                name: {
                    type: 'string',
                    description:
                        'Short kebab-case name for this agent, e.g. "fix-idle-detection". Becomes its git worktree branch name and its label on the terminal card. Must be unique among your live agents.',
                },
                prompt: {
                    type: 'string',
                    description:
                        'The full, self-contained task brief typed into the CLI. The agent sees NOTHING of this conversation, so include everything it needs: the goal, the files to touch, the conventions to follow, what "done" looks like, and to run the project\'s tests. Multi-line is fine — it is pasted as one message and submitted for you.',
                },
                cli: {
                    type: 'string',
                    enum: ['opencode', 'claude', 'codex', 'opencode-direct', 'claude-direct', 'codex-direct'],
                    description:
                        'Which coding CLI to run. Omit to use the user\'s default agent from Settings. Only pick a specific one when the task genuinely calls for it or the user asked for it by name. The base ids run through the `chatoss launch` wrapper on the user\'s ChatOSS models; the `-direct` ids run the CLI ITSELF with its own sign-in and models (e.g. a Claude membership) — no wrapper, no ChatOSS model. 🔴 A bare name like "claude" means the CLI FAMILY: when the user\'s default is a flavor of that same CLI (e.g. "Claude Code (direct)"), the default\'s flavor wins. Name a `-direct` id only when you deliberately want the CLI\'s own account.',
                },
                model: {
                    type: 'string',
                    description:
                        'A ChatOSS model id to pin this agent to (passed as `--model`). Omit to let the launcher pick, which is almost always right. 🔴 Pinning a model FORCES the `chatoss launch` wrapper — a direct CLI cannot be pinned, and pinning overrides a direct-CLI default. If the user asked for a model the CLI itself provides (like "Opus 5" on their own Claude membership), do NOT pin it: omit `model` and let the CLI\'s own settings pick it. Only pin a model you know is one of the user\'s ChatOSS models.',
                },
                complexity: {
                    type: 'string',
                    enum: ['low', 'medium', 'high'],
                    description:
                        'How complex this task is. LOW: a one-file tweak, a small bug fix, a tiny refactor, a simple test, a read-only investigation of one area. MEDIUM: a multi-file feature, a new screen, a moderate refactor, an investigation spanning several subsystems. HIGH: a large architectural change, a complex algorithm, a cross-cutting refactor, anything with subtle correctness requirements. Pick the LEAST complex level that fits — do NOT default everything to high. Used to pick this agent\'s model when "auto-select by complexity" is ON in Settings → Launch; ignored when it is OFF.',
                },
                worktree: {
                    type: 'boolean',
                    description:
                        'Whether to give this agent its OWN git worktree (an isolated branch + folder). Defaults to true and should stay true — parallel agents in one directory overwrite each other. Set false ONLY for a task that must act on the main checkout itself. Ignored when the project is not a git repo.',
                },
                cwd: {
                    type: 'string',
                    description:
                        'Working directory for the agent, when it must differ from the project root (and worktree is false). Rarely needed — omit it.',
                },
            },
            required: ['name', 'prompt'],
        },
    },
};

export const SPAWN_TERMINAL_AGENTS_TOOL: ToolDefinition = {
    type: 'function',
    function: {
        name: SPAWN_TERMINAL_AGENTS_NAME,
        description:
            'Start MULTIPLE coding-agent CLIs in ONE call — the primary way to begin work in Launch mode. Pass an `agents` array with one object per task; this single call creates a git worktree for each, launches each CLI in its own terminal, submits each prompt, and returns every session id + branch. 🔴 ALWAYS use this ONE call for 2 or more tasks — never spawn them one at a time across separate calls, because stopping after the first leaves the rest unstarted. The agents in a batch must be INDEPENDENT: no two may need to edit the same file. Hold a dependent task back and spawn it with spawn_terminal_agent once its prerequisite has been merged. Then monitor with wait_for_terminal_agent (one call per agent) — each agent\'s work is merged into your branch by the engine as it finishes, so there is nothing for you to merge and no transcript for you to review. 🔴 SIZE THE BATCH HONESTLY: every agent is a full model session billed to the USER\'s own quota, so prefer two or three well-scoped agents over eight thin ones, and give ONE agent a list of related questions rather than one agent per question.',
        parameters: {
            type: 'object',
            properties: {
                agents: {
                    type: 'array',
                    description:
                        'EVERY agent to start this turn — one object per task, each with `name` + `prompt`, plus `complexity` whenever you can judge it (that is what picks each agent\'s model when auto-select is on — rate each task honestly rather than defaulting them all to high), and optionally `cli` / `model` / `worktree` / `cwd`. 1–8 agents.',
                    items: {
                        type: 'object',
                        properties: {
                            name: {
                                type: 'string',
                                description:
                                    'Short kebab-case name for this agent, e.g. "fix-idle-detection". Becomes its worktree branch name and its terminal card label. Must be unique.',
                            },
                            prompt: {
                                type: 'string',
                                description:
                                    'The full, self-contained task brief for this agent. It sees NOTHING of this conversation — include the goal, the files, the conventions, what "done" looks like, and to run the tests.',
                            },
                            cli: {
                                type: 'string',
                                enum: ['opencode', 'claude', 'codex', 'opencode-direct', 'claude-direct', 'codex-direct'],
                                description:
                                    'Which coding CLI runs this task. Omit to use the user\'s default agent from Settings. The base ids run through the `chatoss launch` wrapper on the user\'s ChatOSS models; the `-direct` ids run the CLI ITSELF with its own sign-in and models. 🔴 A bare name like "claude" means the CLI FAMILY: when the user\'s default is a flavor of that same CLI (e.g. "Claude Code (direct)"), the default\'s flavor wins. Name a `-direct` id only when you deliberately want the CLI\'s own account.',
                            },
                            model: {
                                type: 'string',
                                description:
                                    'A ChatOSS model id to pin this agent to (`--model`). Omit to let the launcher pick. 🔴 Pinning a model FORCES the `chatoss launch` wrapper — a direct CLI cannot be pinned, and pinning overrides a direct-CLI default. If the user asked for a model the CLI itself provides (like "Opus 5" on their own Claude membership), do NOT pin it: omit `model` and let the CLI\'s own settings pick it.',
                            },
                            complexity: {
                                type: 'string',
                                enum: ['low', 'medium', 'high'],
                                description:
                                    'How complex THIS task is. LOW: a one-file tweak, a small bug fix, a tiny refactor, a simple test, a read-only investigation of one area. MEDIUM: a multi-file feature, a new screen, a moderate refactor, an investigation spanning several subsystems. HIGH: a large architectural change, a complex algorithm, a cross-cutting refactor, anything with subtle correctness requirements. Pick the LEAST complex level that fits — do NOT rate every task high. Used to pick this agent\'s model when "auto-select by complexity" is ON in Settings → Launch.',
                            },
                            worktree: {
                                type: 'boolean',
                                description:
                                    'Whether this agent gets its own git worktree. Defaults to true and should stay true — parallel agents in one directory overwrite each other.',
                            },
                            // The handler reads `cwd` for both spawn tools; only the
                            // single-agent schema offered it, which made it dead
                            // input on the batch path (a field the model cannot see).
                            cwd: {
                                type: 'string',
                                description:
                                    'Working directory for this agent, when it must differ from the project root (and worktree is false). Rarely needed — omit it.',
                            },
                        },
                        required: ['name', 'prompt'],
                    },
                },
            },
            required: ['agents'],
        },
    },
};

export const SEND_TO_TERMINAL_AGENT_TOOL: ToolDefinition = {
    type: 'function',
    function: {
        name: SEND_TO_TERMINAL_AGENT_NAME,
        description:
            'Type into a running terminal agent. `text` is CONTENT and `key` is a KEYPRESS — they are separate things, and you usually want both: { id, text: "do X instead", key: "enter" } is the normal way to talk to an agent. 🔴 Never put escape codes or "\\r" in `text` — it is typed literally; use `key` for Enter and for arrows. Multi-line text is fine (it arrives as one message). Use this to answer a question the agent asked, correct one heading down the wrong path, give it follow-up work after it went idle, or interrupt a runaway operation with { id, key: "ctrl+c" }. The initial prompt is submitted for you at spawn — this is for everything after. 🔴 YOU HAVE FULL CONTROL OF THE TERMINAL, not just its chat box: anything a person sitting at that keyboard could do, you can do. That includes the CLI\'s OWN slash commands and menus — switch its model, compact its context, change its mode — by typing the command and then driving the menu it opens with `key` (up/down/enter). If you do not know a CLI\'s command for something, type "/" or "/help" and READ THE SCREEN instead of assuming it cannot be done.',
        parameters: {
            type: 'object',
            properties: {
                id: {
                    type: 'string',
                    description: 'The terminal agent id returned by spawn_terminal_agent(s). Omit to address the most recently started agent.',
                },
                text: {
                    type: 'string',
                    description: 'Content to type. Sent as literal text — newlines stay newlines. Omit if you only want a keypress.',
                },
                key: {
                    type: 'string',
                    description:
                        'ONE keypress, sent after any text as its own keystroke: enter, escape, tab, shift+tab, space, backspace, delete, up, down, left, right, home, end, pageup, pagedown, ctrl+c, ctrl+d, ctrl+u. Use "enter" to submit what you typed, "ctrl+c" to interrupt.',
                },
            },
        },
    },
};

export const READ_TERMINAL_AGENT_TOOL: ToolDefinition = {
    type: 'function',
    function: {
        name: READ_TERMINAL_AGENT_NAME,
        description:
            'Read a terminal agent\'s screen. Returns a status header (starting / working / idle — turn complete / needs-input / error-loop / exited, plus its working directory and branch) followed by the visible screen text. 🔴 EXPENSIVE AND RARELY NEEDED — do not reach for this by reflex. A live snapshot of EVERY terminal is already in your context each turn, wait_for_terminal_agent hands you the verdict plus the merge outcome, and a finished agent\'s work is merged for you, so re-reading its transcript pays for work you delegated precisely so you would not have to read it. Use it in exactly three cases: the USER asked you to check on a specific agent, an agent is blocked and you must see the question, or an agent looks broken and you are diagnosing it. Never call it in a loop, and never call it on an agent that has already merged.',
        parameters: {
            type: 'object',
            properties: {
                id: {
                    type: 'string',
                    description: 'The terminal agent id. Omit to read the most recently started agent.',
                },
                max_chars: {
                    type: 'number',
                    description: 'How much of the output tail to return. Default 4000.',
                },
                full: {
                    type: 'boolean',
                    description: 'Return the whole retained scrollback (up to ~64KB) instead of the tail. Use sparingly — it is large.',
                },
            },
        },
    },
};

export const WAIT_FOR_TERMINAL_AGENT_TOOL: ToolDefinition = {
    type: 'function',
    function: {
        name: WAIT_FOR_TERMINAL_AGENT_NAME,
        description:
            'Wait until a terminal agent FINISHES ITS CURRENT TURN, then return its status, the outcome of the engine\'s automatic merge of its branch, and a short screen excerpt. This is the ONLY way you should monitor an agent — call it once per agent instead of polling read_terminal_agent. 🔴 Coding CLIs are REPLs: Claude Code and Codex do NOT exit when they finish a task, they sit at their input prompt, so "still running" does NOT mean "still working". This returns as soon as the agent goes quiet at its prompt (turn complete — and its work is merged by then), gets blocked needing input, degenerates, or actually exits. Use generous timeouts (5–10 minutes) for substantial tasks — it returns early the moment the agent stops, so a large value costs nothing.',
        parameters: {
            type: 'object',
            properties: {
                id: {
                    type: 'string',
                    description: 'The terminal agent id to wait for. Omit to wait for the most recently started agent.',
                },
                timeout_ms: {
                    type: 'number',
                    description: 'Maximum wait in milliseconds. Default 300000 (5 min), capped at 1800000 (30 min). Returns early as soon as the agent stops.',
                },
                wait_for: {
                    type: 'string',
                    enum: ['idle', 'exit'],
                    description:
                        '"idle" (default) returns when the agent finishes its turn — what you almost always want. "exit" waits for the process to actually terminate, which for an interactive CLI usually only happens on a crash or a close.',
                },
            },
        },
    },
};

export const LIST_TERMINAL_AGENTS_TOOL: ToolDefinition = {
    type: 'function',
    function: {
        name: LIST_TERMINAL_AGENTS_NAME,
        description:
            'List every terminal agent in this session with its id, name, CLI, model, working directory, branch, and status — plus which ones are blocked needing input. Use this to take stock before deciding what to do next: which agents are still working, which have finished a turn, which are waiting on an answer, and which branches are ready to merge.',
        parameters: {
            type: 'object',
            properties: {},
            required: [],
        },
    },
};

export const ANSWER_TERMINAL_PROMPT_TOOL: ToolDefinition = {
    type: 'function',
    function: {
        name: ANSWER_TERMINAL_PROMPT_NAME,
        description:
            'Answer a multiple-choice prompt a terminal agent is showing on screen (a "1) yes / 2) no" style picker, a trust-this-folder dialog, a tool-permission question) by choosing an option by its NUMBER. Prefer this over send_to_terminal_agent for pickers: it reads the live screen, works out which keys select that option, and sends them — which is not the same as typing the number. Use send_to_terminal_agent for free-text answers. The available options are shown in the terminal snapshot and by read_terminal_agent whenever a picker is detected.',
        parameters: {
            type: 'object',
            properties: {
                id: {
                    type: 'string',
                    description: 'The terminal agent id. Omit to address the most recently started agent.',
                },
                option: {
                    type: 'number',
                    description: 'Which option to choose, 1-based, as numbered in the detected prompt.',
                },
            },
            required: ['option'],
        },
    },
};

export const CLOSE_TERMINAL_AGENT_TOOL: ToolDefinition = {
    type: 'function',
    function: {
        name: CLOSE_TERMINAL_AGENT_NAME,
        description:
            'Kill a terminal agent and close its terminal. This is a LAST RESORT for an agent that is genuinely unusable — it destroys the CLI\'s context. Its uncommitted work is committed to its worktree branch first, so nothing on disk is lost, and the branch is left for you to inspect or merge. Before using this, try correcting the agent with send_to_terminal_agent ({ id, text: "<instruction>", key: "enter" }), and interrupting a mid-operation one with { id, key: "ctrl+c" }. Never close an agent merely because it hit one error.',
        parameters: {
            type: 'object',
            properties: {
                id: {
                    type: 'string',
                    description: 'The terminal agent to close.',
                },
                reason: {
                    type: 'string',
                    description: 'Briefly, why this agent could not be recovered. Shown to the user on the card.',
                },
            },
            required: ['id'],
        },
    },
};

export const MERGE_TERMINAL_AGENT_TOOL: ToolDefinition = {
    type: 'function',
    function: {
        name: MERGE_TERMINAL_AGENT_NAME,
        description:
            '🔴 YOU NORMALLY DO NOT NEED THIS — the engine merges every agent\'s branch into yours automatically the moment that agent finishes its turn, and tells you the outcome. This is the manual path, for the cases the engine leaves you: finishing a merge you resolved after a conflict, merging an agent whose auto-merge failed, or merging an agent that EXITED without ever going idle. It merges the branch, commits any uncommitted worktree changes first so nothing is stranded, and then cleans up the worktree folder and branch. If it conflicts, it reports the conflicting paths and leaves the worktree in place so you can resolve it or send the agent back in. Do not call it on an agent whose card already says it auto-merged.',
        parameters: {
            type: 'object',
            properties: {
                id: {
                    type: 'string',
                    description: 'The terminal agent whose branch to merge.',
                },
                keep_worktree: {
                    type: 'boolean',
                    description:
                        'Keep the worktree folder + branch after a successful merge instead of deleting them. Defaults to false — cleanup is the normal case, and leftover worktrees pile up fast.',
                },
            },
            required: ['id'],
        },
    },
};

export const DIAGNOSE_TERMINAL_TOOL: ToolDefinition = {
    type: 'function',
    function: {
        name: DIAGNOSE_TERMINAL_NAME,
        description:
            'Diagnose a terminal session: get its live stats (chunks received, total bytes, last-chunk age, pending xterm write-acks, painted-vs-buffer rows, active DEC modes, and WHO killed it and why if it was killed) plus the app\'s recent captured webview errors. Use this when a terminal agent looks frozen, blank, or wedged — the stats tell you whether the PTY is streaming, whether the renderer is painting, and whether the input bridge is wedged, instead of guessing from the screen. Pass the terminal agent id (from list_terminal_agents) or any terminal session id.',
        parameters: {
            type: 'object',
            properties: {
                id: {
                    type: 'string',
                    description: 'The terminal session id to diagnose. Omit to diagnose the most recently started terminal agent.',
                },
            },
        },
    },
};

export const LAUNCH_TOOL_NAMES = new Set<string>([
    SPAWN_TERMINAL_AGENT_NAME,
    SPAWN_TERMINAL_AGENTS_NAME,
    SEND_TO_TERMINAL_AGENT_NAME,
    READ_TERMINAL_AGENT_NAME,
    WAIT_FOR_TERMINAL_AGENT_NAME,
    LIST_TERMINAL_AGENTS_NAME,
    ANSWER_TERMINAL_PROMPT_NAME,
    CLOSE_TERMINAL_AGENT_NAME,
    MERGE_TERMINAL_AGENT_NAME,
    DIAGNOSE_TERMINAL_NAME,
]);

// Batch spawn FIRST, mirroring ORCHESTRATION_TOOL_DEFINITIONS: models reach for
// the first plausible tool in the list, and "spawn them all in one call" is the
// behavior we want by default.
export const LAUNCH_TOOL_DEFINITIONS: ToolDefinition[] = [
    SPAWN_TERMINAL_AGENTS_TOOL,
    SPAWN_TERMINAL_AGENT_TOOL,
    SEND_TO_TERMINAL_AGENT_TOOL,
    READ_TERMINAL_AGENT_TOOL,
    WAIT_FOR_TERMINAL_AGENT_TOOL,
    LIST_TERMINAL_AGENTS_TOOL,
    ANSWER_TERMINAL_PROMPT_TOOL,
    CLOSE_TERMINAL_AGENT_TOOL,
    MERGE_TERMINAL_AGENT_TOOL,
    DIAGNOSE_TERMINAL_TOOL,
];

/** The statuses that mean "this agent has stopped doing work and something should
 *  happen next" — the wake condition for the orchestrator's auto-resume, and what
 *  wait_for_terminal_agent returns on. `working`/`starting` are the only two that
 *  mean "leave it alone". */
export const TERMINAL_SETTLED_STATUSES: ReadonlySet<TerminalAgentStatus> = new Set<TerminalAgentStatus>([
    'idle',
    'needs-input',
    'error-loop',
    'degenerate',
    'exited',
]);

export const isTerminalAgentSettled = (status: TerminalAgentStatus): boolean =>
    TERMINAL_SETTLED_STATUSES.has(status);
