// Orchestration tool definitions for Orchestrate mode in the Code agent.
//
// Orchestrate is a full-tools mode (same Code toolset as Agent/Auto) PLUS these
// tools, which let the orchestrator model spawn and supervise SUB-AGENTS. A
// sub-agent is a real detached Code-app conversation (created via the engine's
// startAutomationRun + createWorktree machinery) that runs in the background in
// its own git worktree — it sees ONLY the `instructions` string the orchestrator
// hands it (none of the orchestrator's prior turns), plus the standard system
// prompts + tool definitions, in mode 'auto' so it keeps full capabilities + the
// auto-guards. The orchestrator stays on the parent branch.
//
// The parent↔child link lives on the conversation (orchestratorId on the
// sub-agent; an in-memory SubagentRef list on the engine keyed by the
// orchestrator's conversation id). Completion / awaiting status is observed from
// the engine's existing runStatusById map — no new tracking system.
//
// Tool schemas follow the 🔴 invariant: every key in `required` also exists in
// `properties` (Gemini rejects the request otherwise).

import type { ToolDefinition } from './ollama';

export const SPAWN_SUBAGENT_NAME = 'spawn_subagent';
export const SPAWN_SUBAGENTS_NAME = 'spawn_subagents';
export const CHECK_SUBAGENT_NAME = 'check_subagent';
export const MESSAGE_SUBAGENT_NAME = 'message_subagent';
export const STOP_SUBAGENT_NAME = 'stop_subagent';
export const LIST_SUBAGENTS_NAME = 'list_subagents';
export const VIEW_SUBAGENT_CONVERSATION_NAME = 'view_subagent_conversation';

// A sub-agent node the orchestrator has spawned. Kept in-memory on the engine,
// keyed by the orchestrator conversation's id (orchestratorSubagents). Not
// persisted directly — re-derived on load from conversations that carry an
// orchestratorId pointing at this conversation. status is mirrored from
// runStatusById at read time by the UI, but also tracked here so a sub-agent
// that finished while the orchestrator wasn't looking still shows a settled node
// (done / failed / awaiting) instead of vanishing.
export type SubagentStatus = 'running' | 'awaiting' | 'done' | 'failed' | 'stopped';

export interface SubagentRef {
    // The sub-agent's conversation id (matches CodeConversation.id + the id
    // returned by startAutomationRun).
    id: string;
    // The short task title the orchestrator assigned — shown on the node.
    task: string;
    // The model the orchestrator chose for this sub-agent.
    model: string;
    // The branch the sub-agent's worktree is on (if it got one), so the bar can
    // offer a one-click Merge. null = running in the main checkout (not a git
    // repo, or worktree:false was requested).
    branch: string | null;
    // Whether the sub-agent was given its own worktree.
    worktree: boolean;
    // Settled status — updated from runStatusById by the engine and on turn end.
    status: SubagentStatus;
    // 🔴 Set (with `status: 'stopped'`) when this sub-agent's turn was CUT OFF by the
    // web view restarting or the app closing — it did not finish and it did not
    // fail. Lets the bar, the transcript and the orchestrator's finished-signal say
    // "interrupted" instead of the generic "stopped" (a user Stop). Cleared the moment
    // a new turn starts on it (subagentRevive.ts). See turn/reloadRecovery.ts.
    interrupted?: boolean;
    // The sub-agent's last one-line summary (its final assistant message, or a
    // short excerpt) — surfaced in check_subagent's tool result and on the node
    // tooltip. Kept short on purpose.
    summary: string | null;
    // Timestamps for the node's live timer + ordering.
    startedAt: number;
    endedAt: number | null;
}

export const SPAWN_SUBAGENT_TOOL: ToolDefinition = {
    type: 'function',
    function: {
        name: SPAWN_SUBAGENT_NAME,
        description:
            'Spawn a sub-agent to work on a well-defined task in its own git worktree (an isolated branch), in the background. The sub-agent is a fresh Code-agent conversation that sees ONLY the instructions you give it (not this conversation\'s history) plus the standard system prompts and full toolset, in Auto mode so it can act autonomously with the usual safety guards. It runs concurrently with you and other sub-agents — you stay on the parent branch. Use this for well-defined, self-contained CODE tasks (a focused refactor, adding tests, fixing a specific bug, implementing a feature), NOT for tiny things you can just do yourself, and NEVER for git plumbing — git operations (git pull, git checkout -b, git init, git add, git commit, git push, creating branches) are YOUR job as the orchestrator, done directly with run_command, not delegated. If the user asked you to "git pull main, then create a new branch", do that yourself with run_command BEFORE spawning sub-agents, so they land on the branch you created. You can spawn multiple independent sub-agents in parallel when their tasks don\'t overlap — each gets its own worktree so concurrent work never clashes. When tasks have dependencies (one needs another\'s output), wait for the prerequisite to finish first. Check in on running sub-agents periodically to see their progress, and use your judgment about when to wait vs. start new work.',
        parameters: {
            type: 'object',
            properties: {
                task: {
                    type: 'string',
                    description:
                        'A short imperative title for the sub-agent\'s task, e.g. "Add jest tests for parser.ts". Shown on the orchestration bar node.',
                },
                instructions: {
                    type: 'string',
                    description:
                        'Full, self-contained instructions for the sub-agent. It will not see this conversation, so include every detail it needs: the goal, the files to touch, relevant conventions, what done looks like, and to work on its own branch / not commit to main. Write it the same way you would write a propose_task description for a fresh chat.',
                },
                model: {
                    type: 'string',
                    description:
                        'The model id to run the sub-agent on (e.g. "qwen3:30b", "gpt-oss:120b"). Must be one of the models the user allowed as sub-agents in the Orchestrate bar. Omit to use the orchestrator\'s own model.',
                },
                worktree: {
                    type: 'boolean',
                    description:
                        'Whether to run the sub-agent in its OWN git worktree (isolated branch). Defaults to true — each sub-agent gets its own worktree so concurrent work never clashes. Set false only if isolation is undesirable. Ignored when the project is not a git repo (the sub-agent runs in the main checkout).',
                },
                card_id: {
                    type: 'string',
                    description:
                        'The Kanban card id this task came from — REQUIRED for any task that originated as a card on the attached board. Call get_board first; each card line begins with its id in square brackets, e.g. `[card-abc123] 1. [ ] **Title**: …`. Pass that bracketed id verbatim (the `card-abc123` part, with or without the brackets). When passed, the system automatically moves the card to "In Progress" when the sub-agent starts and to "In Review" when it finishes. If you omit this, the card will not move and the user sees no progress.',
                },
                complexity: {
                    type: 'string',
                    enum: ['low', 'medium', 'high'],
                    description:
                        'How complex the task is. LOW: a one-file tweak, a small bug fix, a tiny refactor, a simple test. MEDIUM: a multi-file feature, a new screen, a moderate refactor. HIGH: a large architectural change, a complex algorithm, a cross-cutting refactor, anything with subtle correctness requirements. Pick the LEAST complex level that fits. Used to auto-select the sub-agent model when "auto-select by complexity" is ON in Settings.',
                },
                repair_of: {
                    type: 'string',
                    description:
                        'The conversation id of a PREVIOUS sub-agent whose task this spawn is repairing or retrying (e.g. its work was judged weak, its test was missing, or post-merge verification failed). When passed, the new sub-agent automatically receives a summary of the previous attempt — its last report and the files it changed — so it can see what was already done instead of starting blind. Each task lineage may be repaired at most 2 times; after that the system refuses and you must surface the task to the user instead.',
                },
                resume_of: {
                    type: 'string',
                    description:
                        'The conversation id of a PREVIOUS sub-agent that FAILED MID-WORK (model overload, crash, usage limit, an Ollama 503 — NOT work that finished but was judged weak; use repair_of for that). When passed, the new sub-agent receives the previous attempt\'s FULL recent transcript (the task, the files it had changed, and what it was doing when it died) so it CONTINUES where the previous one left off instead of starting over — its work-in-progress is never lost. This is the stronger variant of repair_of: if both are passed, resume_of wins. Use this whenever a sub-agent died with work still in progress; use repair_of only when a sub-agent FINISHED but its output was judged inadequate.',
                },
            },
            required: ['task', 'instructions'],
        },
    },
};

export const SPAWN_SUBAGENTS_TOOL: ToolDefinition = {
    type: 'function',
    function: {
        name: SPAWN_SUBAGENTS_NAME,
        description:
            'Spawn MULTIPLE sub-agents in ONE call — the primary way to start work in Orchestrate mode. Pass a `tasks` array with ONE object per task (each with `task` + `instructions`, plus optional `complexity`, `card_id`, `model`, `worktree`, `repair_of`), and this single call launches ALL of them at once, each in its own git worktree, and returns the list of spawned sub-agent ids. 🔴 ALWAYS use this ONE call whenever you have 2 or more tasks to spawn — never spawn them one at a time across separate spawn_subagent calls, because stopping after the first call leaves the rest unstarted. Use single spawn_subagent only for a lone task or a later repair/retry. The batch never pauses for the model picker: each task runs on its explicit `model` if given, else your remembered choice, else the auto-select-by-complexity mapping, else your own model. Tasks in the batch must be independent (no two editing the same file); hold a dependent task back and spawn it later with spawn_subagent once its prerequisite lands.',
        parameters: {
            type: 'object',
            properties: {
                tasks: {
                    type: 'array',
                    description:
                        'EVERY task to spawn this turn — one object per task. Each object needs `task` (a short imperative title) and `instructions` (full, self-contained instructions — the sub-agent sees ONLY these, so include the goal, the files to touch, conventions, what done looks like, and to work on its own branch / not commit to main). Optional per task: `complexity` ("low"|"medium"|"high" — used when auto-select by complexity is ON), `card_id` (the Kanban card id this task came from, REQUIRED for any task that originated as a card on the attached board — the system then moves the card to In Progress / In Review automatically), `model` (a specific model id for this task), `worktree` (defaults to true), `repair_of` (the conversation id of a previous sub-agent this task repairs — a finished-but-weak retry that gets a SUMMARY), `resume_of` (the conversation id of a previous sub-agent that FAILED MID-WORK — gets the FULL recent transcript so it continues where it left off; resume_of wins over repair_of if both are passed).',
                    items: {
                        type: 'object',
                        properties: {
                            task: {
                                type: 'string',
                                description:
                                    'A short imperative title for this sub-agent\'s task, e.g. "Add jest tests for parser.ts". Shown on the orchestration bar node.',
                            },
                            instructions: {
                                type: 'string',
                                description:
                                    'Full, self-contained instructions for this sub-agent. It will not see this conversation, so include every detail it needs: the goal, the files to touch, relevant conventions, what done looks like, and to work on its own branch / not commit to main. Write it the same way you would write a propose_task description for a fresh chat.',
                            },
                            complexity: {
                                type: 'string',
                                enum: ['low', 'medium', 'high'],
                                description:
                                    'How complex this task is. LOW: a one-file tweak, a small bug fix, a tiny refactor, a simple test. MEDIUM: a multi-file feature, a new screen, a moderate refactor. HIGH: a large architectural change, a complex algorithm, a cross-cutting refactor, anything with subtle correctness requirements. Pick the LEAST complex level that fits. Used to auto-select the sub-agent model when "auto-select by complexity" is ON in Settings.',
                            },
                            card_id: {
                                type: 'string',
                                description:
                                    'The Kanban card id this task came from — REQUIRED for any task that originated as a card on the attached board. Call get_board first; each card line begins with its id in square brackets, e.g. `[card-abc123] 1. [ ] **Title**: …`. Pass that bracketed id verbatim (the `card-abc123` part, with or without the brackets). When passed, the system automatically moves the card to "In Progress" when the sub-agent starts and to "In Review" when it finishes. If you omit this, the card will not move and the user sees no progress.',
                            },
                            model: {
                                type: 'string',
                                description:
                                    'The model id to run THIS sub-agent on (e.g. "qwen3:30b", "gpt-oss:120b"). Must be one of the models the user allowed as sub-agents in the Orchestrate bar. Omit to use the default resolution (remembered choice → auto-select by complexity → the orchestrator\'s own model).',
                            },
                            worktree: {
                                type: 'boolean',
                                description:
                                    'Whether to run this sub-agent in its OWN git worktree (isolated branch). Defaults to true — each sub-agent gets its own worktree so concurrent work never clashes. Set false only if isolation is undesirable. Ignored when the project is not a git repo (the sub-agent runs in the main checkout).',
                            },
                            repair_of: {
                                type: 'string',
                                description:
                                    'The conversation id of a PREVIOUS sub-agent whose task this spawn is repairing or retrying (e.g. its work was judged weak, its test was missing, or post-merge verification failed). When passed, the new sub-agent automatically receives a summary of the previous attempt — its last report and the files it changed — so it can see what was already done instead of starting blind. Each task lineage may be repaired at most 2 times; after that the system refuses and you must surface the task to the user instead.',
                            },
                            resume_of: {
                                type: 'string',
                                description:
                                    'The conversation id of a PREVIOUS sub-agent that FAILED MID-WORK (model overload, crash, usage limit, an Ollama 503 — NOT work that finished but was judged weak; use repair_of for that). When passed, the new sub-agent receives the previous attempt\'s FULL recent transcript (the task, the files it had changed, and what it was doing when it died) so it CONTINUES where the previous one left off instead of starting over — its work-in-progress is never lost. This is the stronger variant of repair_of: if both are passed, resume_of wins. Use this whenever a sub-agent died with work still in progress; use repair_of only when a sub-agent FINISHED but its output was judged inadequate.',
                            },
                        },
                        required: ['task', 'instructions'],
                    },
                },
            },
            required: ['tasks'],
        },
    },
};

export const CHECK_SUBAGENT_NAME_DEF = CHECK_SUBAGENT_NAME;
export const CHECK_SUBAGENT_TOOL: ToolDefinition = {
    type: 'function',
    function: {
        name: CHECK_SUBAGENT_NAME,
        description:
            'Check on a running (or finished) sub-agent: returns its current status (running / awaiting your decision / done / failed / stopped), its last assistant message (the full report, up to a large cap), and a short recent transcript excerpt. Use this to see what a sub-agent is doing before spawning more work, or to decide whether to message or stop it. IMPORTANT: when all your sub-agents finish, the system resumes your turn with only a lightweight "finished" signal (their conversation ids + statuses, NOT their reports) — you MUST call check_subagent on EACH finished sub-agent to read its full report and review its work before deciding what to do next. Do NOT call this in a tight loop — a sub-agent works at its own pace; check in periodically. The files-changed list is ground truth — it reflects the sub-agent\'s own worktree branch. Do NOT run git diff/status/log on the parent branch to check sub-agent work; sub-agents work in isolated worktrees so the parent branch will show none of their changes.',
        parameters: {
            type: 'object',
            properties: {
                id: {
                    type: 'string',
                    description: 'The sub-agent conversation id returned by spawn_subagent.',
                },
            },
            required: ['id'],
        },
    },
};

export const MESSAGE_SUBAGENT_TOOL: ToolDefinition = {
    type: 'function',
    function: {
        name: MESSAGE_SUBAGENT_NAME,
        description:
            'Send a follow-up message to a sub-agent and run a new turn on it — to give it more direction, answer a question it asked (its ask_question surfaces to you as an awaiting status), or redirect it. The message is delivered as a user turn in the sub-agent\'s conversation. Use this when check_subagent shows the sub-agent needs input or you want to adjust its course.',
        parameters: {
            type: 'object',
            properties: {
                id: {
                    type: 'string',
                    description: 'The sub-agent conversation id returned by spawn_subagent.',
                },
                message: {
                    type: 'string',
                    description: 'The message to send to the sub-agent, as its next user turn.',
                },
            },
            required: ['id', 'message'],
        },
    },
};

export const STOP_SUBAGENT_TOOL: ToolDefinition = {
    type: 'function',
    function: {
        name: STOP_SUBAGENT_NAME,
        description:
            'Stop a running sub-agent mid-turn (the equivalent of the Stop button on a chat). Use this when a sub-agent is going down the wrong path and you want to halt it before it does more. The sub-agent\'s conversation + any worktree are kept; only the active turn is aborted.',
        parameters: {
            type: 'object',
            properties: {
                id: {
                    type: 'string',
                    description: 'The sub-agent conversation id returned by spawn_subagent.',
                },
            },
            required: ['id'],
        },
    },
};

export const LIST_SUBAGENTS_TOOL: ToolDefinition = {
    type: 'function',
    function: {
        name: LIST_SUBAGENTS_NAME,
        description:
            'List every sub-agent you have spawned for this orchestration, with each one\'s id, task, model, status, and last summary. Use this to take stock before deciding what to do next.',
        parameters: {
            type: 'object',
            properties: {},
            required: [],
        },
    },
};

export const VIEW_SUBAGENT_CONVERSATION_TOOL: ToolDefinition = {
    type: 'function',
    function: {
        name: VIEW_SUBAGENT_CONVERSATION_NAME,
        description:
            'View the FULL live conversation transcript of a running (or finished) sub-agent — every user, assistant, and tool message in order, as they currently are. Use this when a sub-agent seems stuck, is taking too long, or you need to understand exactly what it has done so far (check_subagent only returns the LAST message and a short excerpt). This is read-only: viewing does not affect the sub-agent. The transcript can be large, so it is capped; if truncated, the most recent messages are preserved.',
        parameters: {
            type: 'object',
            properties: {
                id: {
                    type: 'string',
                    description: 'The sub-agent conversation id returned by spawn_subagent.',
                },
            },
            required: ['id'],
        },
    },
};

export const ORCHESTRATION_TOOL_NAMES = new Set([
    SPAWN_SUBAGENT_NAME,
    SPAWN_SUBAGENTS_NAME,
    CHECK_SUBAGENT_NAME,
    MESSAGE_SUBAGENT_NAME,
    STOP_SUBAGENT_NAME,
    LIST_SUBAGENTS_NAME,
    VIEW_SUBAGENT_CONVERSATION_NAME,
]);

export const ORCHESTRATION_TOOL_DEFINITIONS: ToolDefinition[] = [
    SPAWN_SUBAGENTS_TOOL,
    SPAWN_SUBAGENT_TOOL,
    CHECK_SUBAGENT_TOOL,
    MESSAGE_SUBAGENT_TOOL,
    STOP_SUBAGENT_TOOL,
    LIST_SUBAGENTS_TOOL,
    VIEW_SUBAGENT_CONVERSATION_TOOL,
];