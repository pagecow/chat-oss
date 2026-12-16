import type { ChatMessage } from '../components/ChatPanel';
import type { ConversationCompaction } from '../lib/compaction';
import type { AttachedFile } from '../lib/files';
import type { ThinkLevel } from '../lib/ollama';
import type { CodeMode } from './codeEngineTypes';
import type { SubagentWait } from './turn/reloadRecovery';
import type { PrReviewBatch } from './prReviewBatch';

/**
 * 🔴 GROUPING FIELDS OWNED BY A MIGRATED SURFACE, not by the Code agent.
 *
 * Card 6 puts every chat app on one engine, and the non-coding surfaces group
 * their chats by something other than a project folder: Kanban by the BOARD the
 * chat is about, Chat by a user-made FOLDER. Those are real, persisted product
 * state — a Kanban chat with no boardId is orphaned out of its project in the
 * sidebar — so they are typed here rather than smuggled through as untyped extra
 * keys that survive only because every updater happens to spread.
 *
 * They are inert for Code and Create, which group by `projectRoot`. The engine
 * never reads them; it only carries them, stamps them at creation from
 * `newChat`'s seed, and lets a surface patch them via `patchConversation`.
 */
export interface SurfaceConversationFields {
    /** Kanban: the board this chat belongs to (null = "No project"). */
    boardId?: string | null;
    /** Chat: the user-made folder this chat is filed under. */
    folderId?: string | null;
}

// A coding chat. Mirrors KanbanConversation, but grouped by the project FOLDER it
// is about (projectRoot) rather than a board. Reuses the shared ChatMessage shape
// (with its replayTurns honesty record) so the engine and transcript match the
// other sections.
export interface CodeConversation extends SurfaceConversationFields {
    id: string;
    title: string;
    // Absolute path of the project this chat acts on, or null if none was open
    // when it started. Stamped on first send.
    projectRoot: string | null;
    // 🔴 WORKTREE ISOLATION: when set, this chat's agent works in its OWN git
    // worktree (a separate working directory sharing the project's object store)
    // instead of the main checkout. worktreePath is the worktree folder; the
    // agent's file ops, run_command cwd, and branch picker all aim THERE, so two
    // chats on the same project can be on different branches at once without
    // touching each other's files. worktreeBranch is the branch checked out in
    // that worktree. Both null/undefined = the chat works in the main checkout.
    // projectRoot stays the MAIN repo root (so the chat is still grouped with /
    // attached to its project); the worktree is the working directory within it.
    // worktreeBaseBranch is the branch the worktree was created FROM (e.g. "main"),
    // shown in the footer hierarchy as Project > baseBranch > worktreeName.
    worktreePath?: string | null;
    worktreeBranch?: string | null;
    worktreeBaseBranch?: string | null;
    worktreeName?: string | null;
    // The branch name from the LAST worktree the chat left. When set and the chat
    // is NOT currently in a worktree (worktreePath is null), the toggle shows
    // "Resume worktree" instead of "New worktree" — re-entering the same branch
    // (which still exists in git) instead of creating a fresh one.
    lastWorktreeBranch?: string | null;
    // How many files this chat's worktree branch contributed, recorded by
    // mergeWorktree AT MERGE TIME. This is ground truth that OUTLIVES the
    // worktree: merging removes the folder and nulls worktreePath, after which
    // nothing can ask git what the branch changed. Without it, a sub-agent whose
    // edits went through run_command (so nothing was recorded on its messages)
    // and which then merged itself left NO evidence it had done anything — and
    // the orchestrator's "reported done but changed nothing" check would treat a
    // finished task as a failure and respawn it. Absent = never merged.
    mergedFileCount?: number;
    messages: ChatMessage[];
    model?: string;
    think?: boolean;
    // Reasoning effort level the user picked for this thinking model
    // ("low"/"medium"/"high"/"max"). Code chats always think when the model
    // supports it; this tunes HOW HARD. Falls back to the model's default.
    thinkLevel?: ThinkLevel;
    // Agent behavior mode. 'agent' = full tools + edits, approval asked for every
    // command not on the allowlist; 'auto' = same tools, but non-destructive
    // commands run without asking (only risky ones pause — see lib/commandSafety);
    // 'plan' = read-only tools, produces a plan; 'ask' = read-only Q&A;
    // 'orchestrate' = full tools PLUS sub-agent orchestration tools (spawn/check/
    // message/stop/list), so the model can delegate well-defined tasks to parallel
    // sub-agent conversations, each in its own worktree;
    // 'launch' = full tools PLUS the terminal-agent tools, so the model delegates to
    // real coding CLIs (OpenCode / Claude Code / Codex) running in live terminals,
    // each in its own worktree (see lib/launchTools.ts);
    // 'pr-review' = review-only: reads everything, never edits the project, and
    // posts to GitHub only through pr_post_review after the user approves the
    // exact text (see lib/prReviewTools.ts).
    // Defaults to 'agent' when absent. The union lives in codeEngineTypes.ts so
    // this file can never drift from the mode list.
    mode?: CodeMode;
    /** The dedicated PR Review workspace. The visible parent owns the batch;
     *  each selected model runs in its own persisted child conversation. */
    prReviewBatch?: PrReviewBatch;
    /** Later rounds of the same review, oldest first: each one started from a follow-up
     *  box (offer_follow_up_review) and renders under the message that offered it. Every
     *  reader that means "all of this review's lanes" goes through prReviewRounds(). */
    prReviewFollowUps?: PrReviewBatch[];
    /** Set on a parallel PR reviewer child. Hidden from the sidebar and linked
     *  back to the visible parent whose follow-up thread receives its findings. */
    prReviewParentId?: string | null;
    // Kanban boards attached to this chat, by id. Resolved live from the store at
    // send time (so edits elsewhere show up without re-attaching) — this also lets
    // the "work through board" runner act on the board.
    attachedBoardIds?: string[];
    // Project files attached as context, by path. Read FRESH at send time (not a
    // captured snapshot) so the agent always sees current contents. (Legacy: the
    // composer no longer pins repo files, but stored chats keep working.)
    attachedFilePaths?: string[];
    // Files picked from the user's computer via the composer's "Add a file" action.
    // Captured (name + text content) at attach time and folded into the system
    // preamble at send time, mirroring the Chat section's file attachments.
    attachedContextFiles?: AttachedFile[];
    // OTHER code project folders attached to this chat for context (absolute paths).
    // Distinct from `projectRoot` (the chat's own writable project): these are
    // read-only references surfaced in the system prompt so the agent can peek at
    // sibling repos via the read_file/list_dir/search `project` arg. The write
    // tools take no `project` arg — attached projects are never writable here.
    attachedProjectRoots?: string[];
    // Sidebar recency while running — stamped ONCE at turn start alongside
    // updatedAt (see runTurn), never per tool call (leapfrog churn) or stream
    // chunk (per-token flicker). recencyKey() prefers it for running chats.
    lastToolRunAt?: number;
    // Stamps the last time the USER clicked this conversation in the sidebar —
    // the ONLY input to Recent sorting (never bumped by agent activity). When the
    // user clicks a chat in the sidebar, this is set to Date.now(); recencyKey()
    // sorts by it, falling back to updatedAt for never-clicked/legacy chats.
    lastClickedAt?: number;
    // Lit green in the sidebar when a background turn finishes off-screen.
    unread?: boolean;
    // Pinned to the top of the sidebar (a dedicated "Pinned" section), mirroring the
    // Chat section. Independent of recency — pinning doesn't bump updatedAt.
    pinned?: boolean;
    // Cumulative API tokens consumed in this chat (sum of every Ollama request's
    // prompt + completion counts). Distinct from the context-window gauge, which
    // estimates the NEXT request size — this tracks total cloud/local inference cost.
    sessionTokensUsed?: number;
    // Durable summary of older messages (lib/compaction.ts): requests replace the
    // messages it covers with the summary block so long chats never overflow the
    // context window. The stored transcript itself is never mutated. Resolved by
    // anchor-message id at request build — an edit/rewind that discards the anchor
    // makes it inert until a background pass rebuilds it.
    compaction?: ConversationCompaction;
    // Lazy-loading runtime flags (never persisted — Rust strips them): false marks
    // a sidebar stub whose messages live in SQLite until the chat is opened;
    // messageCount is the stub's real message count from the row's meta.
    messagesLoaded?: boolean;
    messageCount?: number;
    // 🎼 ORCHESTRATOR LINKAGE: when set, this conversation is a SUB-AGENT spawned by
    // the orchestrator conversation whose id is orchestratorId. The sub-agent sees
    // NONE of the orchestrator's turns — only the `instructions` string it was
    // spawned with (startAutomationRun seeds a fresh conversation with just that).
    // The orchestrator keeps an in-memory SubagentRef list (orchestratorSubagents on
    // the engine, not persisted) to render the OrchestratorBar nodes. This field is
    // persisted so the link survives a reload (the bar can re-link on load).
    orchestratorId?: string | null;
    // The short task title the orchestrator gave this sub-agent at spawn time —
    // shown on the OrchestratorBar node ("qwen3:30b · add jest tests").
    orchestratorTask?: string | null;
    // The model the orchestrator chose for this sub-agent (may differ from the
    // orchestrator's own). Shown on the node + used for the sub-agent's turns.
    orchestratorModel?: string | null;
    // 🔴 CROSS-SESSION REGISTRY: the exact persisted-registry key this spawn was
    // written under (subagentRegistryKey at spawn time). Stamped at creation so
    // the settle path (checkSubagent / stopSubagent) clears the SAME row the
    // spawn wrote — a settle-time recomputation can drift (a card_id passed
    // without an @-attached board, or an orchestrator in a worktree) and leave
    // the real entry blocking re-spawns until it goes stale. See
    // lib/subagentNameKey.ts inflightSettleKey.
    inflightRegistryKey?: string | null;
    // 🎼 ORCHESTRATOR PARK RECORD: which sub-agents this orchestrator is parked on, and
    // which page owns the wait. `pendingSubagentsRef` (who the auto-resume watches) is
    // in memory only, so a web-view restart or an app relaunch used to strand a parked
    // orchestrator: its sub-agents' turns died with the page and nothing remembered
    // they were being waited on. Written when the orchestrator parks, erased when the
    // wait ends (the finished signal is delivered, the user stops it, a recovery
    // completes). On boot the engine finds a record whose owner is provably dead and
    // recovers the batch — see turn/reloadRecovery.ts for the rules.
    subagentWait?: SubagentWait | null;
    // 🔁 Repair lineage: when this sub-agent was spawned with repair_of, this is
    // the ROOT sub-agent id the repair chain descends from (the original spawn).
    // The engine counts repair rounds per root so a task lineage can be repaired
    // at most MAX_REPAIR_ROUNDS times before the orchestrator must surface it to
    // the user. Absent = this sub-agent is a root (not a repair).
    repairRootId?: string | null;
    createdAt: number;
    updatedAt: number;
}

// A file the agent created or modified during a turn. Drives the Diff tab + the
// "what actually changed" self-verification, and lets the work area reflect edits.
export interface FileChange {
    path: string;
    kind: 'add' | 'modify';
    before: string;
    after: string;
}

// The directory a chat's agent should actually WORK in: its own git worktree
// when the chat has one, else the main project root. Everything that roots the
// agent — the tool executor, run_command's cwd, the system prompt's Root, the
// branch picker — uses this so a worktree chat is fully isolated from other
// chats on the same project. projectRoot stays the main checkout for grouping.
export const workingRootOf = (conversation: Pick<CodeConversation, 'projectRoot' | 'worktreePath'> | null | undefined): string | null =>
    conversation?.worktreePath ?? conversation?.projectRoot ?? null;

// Short display name for a worktree path (its folder name), for the footer.
export const worktreeNameOf = (worktreePath: string | null | undefined): string | null =>
    worktreePath ? worktreePath.split(/[\\/]/).filter(Boolean).pop() ?? null : null;
