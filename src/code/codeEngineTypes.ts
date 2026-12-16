// Public types + mode predicates for the Code agent engine (useChat).
//
// Split out of useChat.ts so the engine's CONTRACT can be read (and imported)
// without paging through the 2,000-line turn loop, and so a consumer that only
// needs `CodeMode` doesn't pull the whole engine module into its import graph.
// Pure types + two one-line predicates — no React, no side effects.

import type { ChatMessage } from '../components/ChatPanel';
import type { OllamaModel, ThinkLevel } from '../lib/ollama';
import type { CloudModel, CloudModelGate } from '../lib/cloud';
import type { ContextCategory } from '../lib/context';
import type { TailSnapshot } from '../lib/tailPreview';
import type { SubagentRef } from '../lib/orchestratorTools';
import type { LaunchCliOption } from '../lib/launchTools';
import type { KanbanBoard } from '../kanban/types';
import type { AttachedFile } from '../lib/files';
import type { CodeConversation, SurfaceConversationFields } from './types';
import type { ResumePhase } from './turn/resumePhase';
import type { BackgroundTask } from './backgroundTasks';
import type { MonitorSpec } from './monitor';

export type CodeAutonomy = 'full-auto' | 'auto-edit-ask-commands' | 'ask-everything';

export type CodeMode = 'agent' | 'auto' | 'plan' | 'ask' | 'pr-review' | 'orchestrate' | 'launch';

/** The Code section's top-left view: the plain coding agent ('code'), the .aip
 *  builder ('create'), or the remix workspace ('remix'). Create and Remix each
 *  run their own engine/session bundle at the app root; the section just
 *  re-points its shell at the active one (see CodeSection / App.tsx). This is
 *  the per-window persisted value too — Rust's WindowStateRecord carries it as
 *  `viewMode` (falling back to the legacy `createMode` boolean). */
export type CodeView = 'code' | 'create' | 'remix';

/** The modes a Remix chat offers. A remix edits ONE app workspace, so the two
 *  delegating modes don't apply — Orchestrate's sub-agents and Launch's
 *  terminal CLIs aren't wired into the remix engine at all. The composer hides
 *  them and the engine coerces a stored one (an older chat, or Settings →
 *  Default Code mode) back to Agent. */
export const REMIX_MODES: readonly CodeMode[] = ['agent', 'auto', 'plan', 'ask'];
export const coerceRemixMode = (mode: CodeMode): CodeMode => (REMIX_MODES.includes(mode) ? mode : 'agent');

// Plan/Ask investigate without touching anything; Agent and Auto both get the full
// toolset (they differ only in COMMAND APPROVAL — Auto auto-runs commands that
// lib/commandSafety judges non-destructive). Orchestrate and Launch ALSO get the
// full toolset (they're full-tools modes like Agent/Auto) PLUS their own delegation
// tools — Orchestrate spawns in-app sub-agent CONVERSATIONS, Launch spawns real
// coding-CLI agents in TERMINALS. Every read-only gate must go through this, never
// `mode !== 'agent'`, or a new full-tools mode silently loses its tools.
export const isReadOnlyMode = (mode: CodeMode): boolean => mode === 'plan' || mode === 'ask';

// 🔎 PR Review is a REVIEW-ONLY mode: it never changes the user's project, but it
// is deliberately NOT `isReadOnlyMode`. Plan/Ask advertise no shell at all; a PR
// review needs one (`git`, `gh`, a targeted test run in the review checkout), so
// it keeps `run_command` behind its own policy (lib/prReviewPolicy.ts — GitHub and
// repo WRITES are refused outright, everything else follows Agent's approval
// rules) and adds the `pr_*` tools (lib/prReviewTools.ts). Everything that must
// cover "this turn cannot write to the project" — the file/board/publish/MCP
// handler gates — goes through `blocksProjectWrites`; everything that means "no
// shell, request_agent_mode only" stays on `isReadOnlyMode`. Picking the wrong one
// either hands a review a `write_file` or strips it of the shell it needs.
export const isPrReviewMode = (mode: CodeMode): boolean => mode === 'pr-review';

/** True when a turn in this mode must not write to the user's project: Plan/Ask
 *  (no shell at all) and PR Review (a policy-gated shell, writes only through
 *  `pr_post_review` after the user approves the exact text). */
export const blocksProjectWrites = (mode: CodeMode): boolean => isReadOnlyMode(mode) || isPrReviewMode(mode);

// Orchestrate is a full-tools mode (same toolset as Agent/Auto), distinguished by
// the extra orchestration tools it advertises (spawn_subagent, check_subagent, …).
// Use this anywhere a behavior is shared by Agent/Auto but must also include
// Orchestrate — e.g. the non-read-only branches of assembleCodeTools / prompts.
export const isOrchestrateMode = (mode: CodeMode): boolean => mode === 'orchestrate';

// 🚀 Launch is Orchestrate's sibling: also a full-tools mode, but its sub-agents are
// REAL coding CLIs (OpenCode / Claude Code / Codex) running in live terminals, each
// in its own git worktree, driven through the terminal-agent tools
// (spawn_terminal_agent, send_to_terminal_agent, …). It is deliberately NOT
// isOrchestrateMode: the in-app sub-agent machinery (the orchestrator guard, the
// pendingSubagents park/auto-resume loop, the OrchestratorBar) keys off that
// predicate and knows nothing about terminals. Anything that must cover BOTH
// delegating modes uses isDelegateMode.
export const isLaunchMode = (mode: CodeMode): boolean => mode === 'launch';

// True for the two modes whose whole job is DELEGATION — the shared prompt/UI
// concerns (the "you delegate, you don't do the work yourself" doctrine, the
// composer's worktree affordances) belong here rather than in either mode alone.
export const isDelegateMode = (mode: CodeMode): boolean => isOrchestrateMode(mode) || isLaunchMode(mode);

// ── Manual compaction ────────────────────────────────────────────────────────
// The whole-input composer command that runs a compaction WITHOUT sending a
// message (typed alone + Enter, intercepted by the pane's handleSend exactly
// like SLASH_MODE_COMMANDS) and the token gauge's Compact button both call the
// SAME engine entry point (compactNow). One constant, two entry points — a
// hand-listed command string would eventually disagree with the slash palette.
export const COMPACT_SLASH_COMMAND = '/compact';

/** What a manual compaction attempt resolved to.
 *  - 'compacted': the older history was summarized (a model call was made);
 *  - 'nothing':   nothing worth compacting — pickCompactionTarget said no, so
 *                 NO model call was made;
 *  - 'running':   a live turn is streaming this conversation — wait for it to
 *                 settle (the automatic pass only ever runs around turn end);
 *  - 'busy':      a compaction is already in flight for this chat;
 *  - 'failed':    the summarization call/stream failed; history is untouched. */
export type ManualCompactionOutcome = 'compacted' | 'nothing' | 'running' | 'busy' | 'failed';

/**
 * 🔴 EXACTLY WHAT THE ENGINE READS OFF ITS `chat` BUNDLE — nothing more.
 *
 * `useChat` used to declare `chat: KanbanChatProps`, the whole ~40-field
 * composer bundle. It reads twelve of those fields plus the Orchestrate/Launch
 * model-tier settings; the rest are the COMPOSER'S (pull a model, delete a model,
 * open settings, toggle web search) and the engine never touches them.
 *
 * Declaring the wide type was not merely untidy, it was a real coupling: the
 * bundle is assembled ~3800 lines into App.tsx behind a dozen model-management
 * handlers, so an engine that claims to need it can only be mounted after all of
 * them — which is precisely what blocked the Chat section from being migrated
 * onto this engine at all. Narrowing the declaration to what is actually read
 * makes the engine mountable wherever these twelve values exist.
 *
 * `KanbanChatProps` and `CodeChatProps` satisfy this structurally, so every
 * existing caller passes its bundle unchanged.
 */
export interface EngineChatProps {
    models: OllamaModel[];
    modelName: string;
    /** Called to update the APP-WIDE default model; per-conversation model lives
     *  on the conversation. */
    onModelChange: (value: string) => void;
    ollamaState: 'checking' | 'online' | 'offline';
    systemPrompt: string;
    defaultEffort: ThinkLevel;
    webSearchAvailable: boolean;
    webSearchEnabled: boolean;
    cloudModels?: CloudModel[];
    cloudCapabilityModels?: CloudModel[];
    cloudGate?: CloudModelGate;
    cloudSignedIn?: boolean;
    // Orchestrate + Launch model tiers. Read only in those modes, which only the
    // coding surfaces have — optional so a non-coding surface need not invent them.
    orchestratorAlwaysDefaultModel?: boolean;
    orchestratorAutoSelectModels?: boolean;
    /** One fixed model for EVERY sub-agent (the "orchestrate on one model,
     *  delegate to another" mode). Off → the other two modes apply. */
    orchestratorFixedSubagentModel?: boolean;
    /** The model every sub-agent runs on while the switch above is ON (null = unset
     *  → the picker card still asks). */
    subagentFixedModel?: string | null;
    subagentModelLow?: string | null;
    subagentModelMedium?: string | null;
    subagentModelHigh?: string | null;
    subagentEffortLow?: string | null;
    subagentEffortMedium?: string | null;
    subagentEffortHigh?: string | null;
    launchAlwaysDefaultModel?: boolean;
    launchAutoSelectModels?: boolean;
    launchModelLow?: string | null;
    launchModelMedium?: string | null;
    launchModelHigh?: string | null;
    launchEffortLow?: string | null;
    launchEffortMedium?: string | null;
    launchEffortHigh?: string | null;
    launchDefaultCli?: LaunchCliOption | 'ask';
    /** Settings → Launch → "Auto-approve everything terminal agents ask" — the
     *  Launch prompt's permission rule follows it (launchPermissionPhrases). */
    launchAutoApproveAll?: boolean;
    /** The modes the user hid from the selector (lib/modeVisibility.ts). */
    hiddenCodeModes?: readonly CodeMode[];
    /** The user's own PR Review rules — appended to the constitution in the prompt. */
    prReviewExtraRules?: string;
}

export interface CodeChatEngine {
    conversations: CodeConversation[];
    activeConversationId: string | null;
    activeConversation: CodeConversation | null;
    /** 🔴 DISPLAY ONLY. While the active conversation is still a lazy stub
     *  (`messagesLoaded === false`) its newest few messages, read straight from SQLite
     *  so a long chat paints at once — see lib/tailPreview.ts. `null` when the
     *  conversation is loaded (render `activeConversation.messages`), when there is no
     *  preview, or off-desktop. It is NEVER the conversation: it is not in `messages`,
     *  not persisted, not priced by the gauge, and not what a request is built from — a
     *  pane may PAINT it and must do nothing else with it (no copy, no edit, no
     *  history). The stub invariants in AGENTS.md ("Lazy loading") are unchanged. */
    activeTailPreview: TailSnapshot<ChatMessage> | null;
    isStreaming: boolean;
    isActiveAwaiting: boolean;
    // 🔴 A LIVE turn is actually running on the active conversation (runsRef
    // holds its controller). Distinct from isStreaming: the wait-for-background
    // hold keeps the status 'running' after a turn ends while its tasks/monitors
    // finish, so isStreaming alone cannot tell "working" from "waiting". The
    // pane uses this to swap the bare Working… spinner for the named wait rows
    // (BackgroundTasksWait / MonitorWait) the moment the turn settles.
    hasLiveTurn: boolean;
    runStatusById: Record<string, 'running' | 'awaiting'>;
    // 🚀 Launch mode: conversations that have at least one terminal agent not yet
    // settled (starting/working/needs-input/…). The agents live in the Launch
    // runtime — NOT in runStatusById, which tracks Code sub-agent conversations
    // only — so without this mirror a Launch chat with three CLIs streaming in
    // the terminals panel showed the sidebar's idle dot. Reactive: derived from
    // the runtime's agentsByConversation state, so it re-renders the sidebar
    // exactly when an agent's status changes.
    launchWorkingByConversation: Record<string, true>;
    // 🚀 Background-command activity per conversation: at least one task in the
    // 'running' state (run_command's run_in_background, monitors, CI waits…).
    // A turn that ENDS while its task keeps running leaves the turn state idle —
    // the Background work chip showed the RUNNING badge while the sidebar dot
    // went idle, with no signal the session was still live. Reactive: derived
    // from the same registry snapshot the BackgroundTasksBar renders from.
    backgroundWorkingByConversation: Record<string, true>;
    // Estimated size of the NEXT request (system + compaction summary + aged
    // history + tool schemas) vs the model window, with a per-category breakdown
    // for the clickable gauge popover.
    tokenUsage: { used: number; limit: number; breakdown: ContextCategory[] };
    // True while a background compaction is summarizing this chat's older history.
    isCompacting: boolean;
    /** MANUAL compaction — the token gauge's Compact button and the composer's
     *  '/compact' command. Runs the SAME pass as the automatic path
     *  (compactConversation in useChat: same target, same request builder, same
     *  persistence), and resolves with what happened so the caller never has to
     *  guess. 'nothing' is decided BEFORE any model call. */
    compactNow: () => Promise<ManualCompactionOutcome>;
    modelName: string;
    setModelName: (model: string) => void;
    thinkingEnabled: boolean;
    thinkingSupported: boolean;
    // Reasoning effort control for thinking models: the levels the active model
    // accepts (family-dependent), the current selection, and a setter. The
    // selector is only shown when thinkingSupported && effortLevels is non-empty.
    effortLevels: ThinkLevel[];
    thinkLevel: ThinkLevel | undefined;
    setThinkLevel: (level: ThinkLevel) => void;
    setActiveConversationId: (id: string | null) => void;
    /** `seed` carries the calling surface's own grouping fields (Kanban's
     *  boardId, Chat's folderId) so a fresh chat lands in the right group in one
     *  step — see useChat for why a follow-up patch is not equivalent. */
    newChat: (projectRoot?: string | null, seed?: SurfaceConversationFields) => void;
    /** Append a system NOTICE to a conversation (an assistant card with no prose)
     *  — for something the app decided before a turn could start, where refusing
     *  silently would look like a message that vanished. */
    noticeInConversation: (conversationId: string, notice: string, model?: string) => void;
    /** Re-file a chat into another of this surface's groups. Deliberately narrow:
     *  a surface may move its own chat and nothing else. `touch` bumps recency,
     *  so the moved chat surfaces at the top of its new group. */
    patchConversation: (id: string, patch: SurfaceConversationFields, opts?: { touch?: boolean }) => void;
    /** Delete a chat and tear down its worktree (folder + branch) if it had one.
     *  Returns a Promise so a caller that can await gets cleanup before the chat
     *  vanishes; call sites that fire-and-forget still work (the cleanup runs in
     *  the background and the conversation is removed from state once it lands). */
    deleteConversation: (id: string) => Promise<void>;
    renameConversation: (id: string, name: string) => void;
    togglePin: (id: string) => void;
    /** Manually mark a conversation unread (lights the green sidebar dot). */
    markUnread: (id: string) => void;
    /** 🔴 Hydrate a conversation's messages from SQLite if it is still a lazy
     *  sidebar stub, and resolve with them. Only the ACTIVE conversation is
     *  hydrated automatically, so any view that renders a NON-active conversation's
     *  transcript must call this or it will render an empty thread. That is exactly
     *  what made a selected sub-agent show "This sub-agent hasn't produced anything
     *  yet." after a relaunch: a sub-agent is never the active conversation, and
     *  nothing else loaded it. (Boot used to hydrate each section's newest chat
     *  before first render; it no longer does — it reads only that chat's tail, and
     *  the open effect hydrates the rest after first paint.) Safe to call
     *  repeatedly — it no-ops once the conversation is loaded. */
    ensureConversationLoaded: (id: string) => Promise<ChatMessage[]>;
    send: (content: string, images?: string[]) => Promise<void>;
    /** Start one to three independent PR reviewers under the visible parent chat, each on
     *  its own model at its own reasoning effort. The optional fourth model runs the
     *  automatic unified/final review after every reviewer has finished, at
     *  `synthesisThinkLevel` when given (absent = the default effort, then the model's own). */
    startPrReview: (
        url: string,
        reviewers: readonly (string | import('./prReviewBatch').PrReviewReviewer)[],
        synthesisModel?: string,
        synthesisThinkLevel?: ThinkLevel,
    ) => { ok: true } | { ok: false; error: string };
    /** Start ANOTHER round of a parallel review from the follow-up box on `offerMessageId`
     *  (offer_follow_up_review). Refused while any reviewer or the parent's own turn is
     *  live, and for a box that already started a round or that a newer round superseded. */
    startPrReviewFollowUp: (
        parentId: string,
        offerMessageId: string,
        reviewers: readonly import('./prReviewBatch').PrReviewReviewer[],
        focus: string,
    ) => { ok: true } | { ok: false; error: string };
    /** Start ONE lane of a parallel review again, in its own column slot — only a lane that is
     *  gone or never wrote a message (see canRestartPrReviewAgent). False when refused. */
    restartPrReviewAgent: (parentId: string, agentConversationId: string) => boolean;
    /** Resume ONE interrupted or stopped lane in place (its transcript is kept). False when refused. */
    continuePrReviewAgent: (agentConversationId: string) => boolean;
    /** Retry a failed/interrupted unified pass without rerunning any reviewer. */
    retryPrReviewSynthesis: (parentId: string, roundStartedAt: number) => boolean;
    editMessage: (messageId: string, content: string, options?: TurnOptions, images?: string[]) => Promise<void>;
    // 🎼 Orchestrate: preview which sub-agents + worktrees would be deleted if the
    // user restarts the orchestrator conversation from `messageId`. Used by the pane
    // to show a confirmation modal before destructive rollback.
    getSubagentRollbackPreview: (messageId: string) => Promise<{ subagents: { id: string; task: string; worktree: boolean; branch: string | null }[]; hasWorktree: boolean }>;
    /** Start a DETACHED agent run for the Auto app: creates a fresh conversation
     *  bound to the automation's project and runs the instructions in the
     *  background — without changing the on-screen chat/section. Returns the new
     *  conversation id so the caller can track it in runStatusById. */
    /** Run ANOTHER turn on an existing DETACHED conversation (the follow-up half
     *  of startAutomationRun). This is what lets com.chatoss.engine be served by
     *  this engine: an .aip caller's second runTurn on the same conversationId
     *  lands on the SAME conversation, so its history and compaction accumulate
     *  instead of being thrown away each turn. Awaits hydration first — running
     *  against an unhydrated sidebar stub would wipe the stored transcript. */
    continueDetachedRun: (
        conversationId: string,
        content: string,
        opts?: { model?: string; mode?: CodeMode },
    ) => Promise<void>;
    startAutomationRun: (opts: {
        projectRoot: string | null;
        instructions: string;
        title: string;
        model?: string;
        mode?: CodeMode;
    }) => string;
    mode: CodeMode;
    setMode: (mode: CodeMode) => void;
    attachedBoardIds: string[];
    attachedFilePaths: string[];
    attachedContextFiles: AttachedFile[];
    attachBoard: (id: string) => void;
    detachBoard: (id: string) => void;
    attachFile: (path: string) => void;
    detachFile: (path: string) => void;
    attachContextFiles: (files: AttachedFile[]) => void;
    detachContextFile: (id: string) => void;
    attachProject: (path: string) => void;
    detachProject: (path: string) => void;
    attachedProjectRoots: string[];
    startBoardRun: () => Promise<void>;
    // Plan card + read-only mode actions.
    approvePlan: (messageId: string) => void;
    // Approve the plan and build it in Auto mode (autonomous — no per-command
    // approval pauses), the Auto counterpart to `approvePlan` (Agent mode).
    approvePlanAuto: (messageId: string) => void;
    dismissPlan: (messageId: string) => void;
    retryInAgentMode: (assistantMessageId: string) => void;
    // Retry the refused user message in a chosen mode (Agent or Auto) — the banner
    // offers "Run" (Agent) and "Run + Auto On" (Auto) instead of a single switch.
    retryInMode: (assistantMessageId: string, mode: CodeMode) => void;
    // Dismiss the read-only "switch to Agent" banner (the × on it) — stay in this mode.
    dismissModeBlock: (assistantMessageId: string) => void;
    // All Kanban boards (for the composer's @-mention / + picker).
    boards: KanbanBoard[];
    answerActive: (answer: string) => void;
    /** Answer a SPECIFIC conversation's pending ask_question. answerActive is
     *  this with the id taken from the active conversation; a DETACHED run (an
     *  .aip caller's hidden conversation, served via com.chatoss.engine) is
     *  never active, so it needs the id supplied. */
    answerConversation: (conversationId: string, answer: string, opts?: { fromApp?: boolean }) => void;
    // 🎼 Orchestrate: resolve a paused spawn_subagent picker card with the user's
    // chosen model + effort.
    answerSubagentSpawn: (conversationId: string | null, choice: { model: string; thinkLevel?: ThinkLevel; useDefault: boolean }) => void;
    // 🚀 Launch: resolve a paused terminal-agent setup card with this agent's
    // CLI + model + effort (null = cancelled / Stop). `useForRest` answers every
    // remaining agent in the batch and every later spawn in this chat.
    answerTerminalSpawn: (
        conversationId: string | null,
        choice: {
            index: number;
            cli: LaunchCliOption;
            model: string | null;
            effort: string | null;
            useForRest?: boolean;
        } | null,
    ) => void;
    stop: (id?: string) => void;
    /** Clear any `runStatusById` entry that has no live `runsRef` entry — an
     *  orphaned run status (the run ended but its 'running'/'awaiting' flag was
     *  never cleared). Such a leak permanently disables the composer (isStreaming
     *  stays true) and makes Stop a no-op (runsRef.get returns undefined); only a
     *  reload otherwise clears it. Called when the chat pane re-mounts after a view
     *  switch (see CodeSection) so a status stuck from a mid-run unmount self-heals
     *  instead of bricking the conversation. A legitimate orchestrator "waiting for
     *  sub-agents" state (status 'awaiting' with no runsRef, by design) is excluded. */
    reconcileRunStatus: () => void;
    // Messages the user submitted while a turn was still running, waiting to be sent
    // in order once it finishes (for the chat on screen). Stop clears them.
    queuedMessages: QueuedMessage[];
    /** The FULL per-conversation queued-message map (keyed by conversation id),
     *  including sub-agents. `queuedMessages` above is just the active
     *  conversation's slice (`queuedById[activeConversationId]`); this map lets a
     *  NON-active view — specifically the sub-agent transcript — read a sub-agent's
     *  queued messages so it can render them as "pending" before the sub-agent's
     *  current turn drains them into a real user turn. */
    queuedById: Record<string, QueuedMessage[]>;
    cancelQueued: (queuedId: string) => void;
    /** Jump a queued message to the front: abort the current AI response (same as
     *  Stop) and immediately send THIS queued message as the next user turn. The
     *  ENTIRE queue for that conversation is cleared (the jumped message and
     *  everything else queued), since this is a deliberate redirect rather than a
     *  natural turn finish — and so the aborted turn's finally drains an empty
     *  queue instead of racing a third concurrent turn. */
    sendQueuedNow: (queuedId: string) => void;
    // Follow-up tasks the agent proposed (via propose_task) — rendered as top-right
    // chips. Session-only (in-memory); Start spins one off into a new chat.
    proposedTasks: ProposedTask[];
    startProposedTask: (id: string) => void;
    dismissProposedTask: (id: string) => void;
    /** Update a proposed task's model/effort/worktree selection from the chip's inline
     *  controls. Must stay in sync with the implementation AND CodeSection's chip —
     *  this declared 'model' | 'thinkLevel' only while both sides also passed
     *  'worktree', and it type-checked purely because the caller hands over a
     *  variable (no excess-property check), so tsc could not protect the wiring. */
    updateProposedTask: (
        id: string,
        patch: Partial<Pick<ProposedTask, 'model' | 'thinkLevel' | 'worktree'>>,
    ) => void;
    // User-facing equivalent of propose_task (the "+ New task" affordance) — adds
    // a chip the user can Start in any project, without the agent's involvement.
    proposeTask: (
        title: string,
        description: string,
        projectRoot: string | null,
        boardId?: string | null,
        worktree?: boolean,
        navigate?: boolean,
    ) => void;
    // Git worktrees: give this chat its own isolated working directory (its own
    // branch) so concurrent chats on the same project never conflict, or leave
    // isolation and return to the main checkout. Both re-root the on-screen session.
    createWorktree: (conversationId: string, branchName?: string) => Promise<{ ok: boolean; error?: string }>;
    // 🎼 Orchestrate mode: the in-memory sub-agent registry, keyed by the
    // orchestrator conversation's id. The OrchestratorBar reads this to render
    // its node-link diagram. Re-derived from persisted conversations (linked by
    // orchestratorId) on load, then kept live by spawn/check/stop above.
    orchestratorSubagents: Record<string, SubagentRef[]>;
    /** The sub-agent conversation currently selected for the right-side live
     *  transcript view (its conversation id), or null when no node is selected.
     *  Set by clicking an OrchestratorBar node; the drawer renders that
     *  sub-agent's live transcript. */
    selectedSubagentId: string | null;
    setSelectedSubagentId: (id: string | null) => void;
    /** Stop a running sub-agent mid-turn (the user-facing equivalent of the
     *  orchestrator's stop_subagent tool). Halts the sub-agent's run + marks it
     *  stopped in the OrchestratorBar. */
    stopSubagent: (orchestratorId: string, subId: string) => boolean;
    /** 🎼 The Resume button on the "N sub-agents were interrupted" card (the message's
     *  `interruptedBatch`): continue the sub-agents whose turns were cut off by a
     *  web-view restart / app close, and re-park the orchestrator on them so the
     *  normal auto-resume (merge → verify → finished signal) completes the batch.
     *  Never a respawn — same conversation, same worktree. See turn/reloadRecovery.ts. */
    resumeInterruptedBatch: (orchestratorId: string, messageId: string) => Promise<void>;
    /** 🎼 "Not now" on that card: mark it dismissed (the sub-agents stay stopped). */
    dismissInterruptedBatch: (orchestratorId: string, messageId: string) => void;
    /** When non-null, the orchestrator is paused waiting for its sub-agents to
     *  finish — the UI shows this label as the working indicator. Only shows in
     *  the orchestrator's own conversation (matched by orchestratorId). */
    waitingForSubagents: { orchestratorId: string; label: string } | null;
    /** 🎼 What the engine is doing in the previously-SILENT window AFTER the
     *  sub-agents finish and BEFORE the orchestrator answers — the stuck-index
     *  recovery, the sub-agent probes, the serialized worktree merges, the
     *  post-merge verification gate (and its wait for a free verify slot), then the
     *  orchestrator's own review round. That stretch is minutes long for a
     *  multi-agent batch and used to show only the generic "Working…", which reads
     *  as a hang. Owned exclusively by the auto-resume effect — deliberately NOT
     *  `waitingForSubagents`, which a separate effect re-derives and would clobber.
     *  Renders through the SAME WorkingIndicator, and `pickWorkingLabel`
     *  (turn/resumePhase.ts) guarantees only one of the two ever paints. Only shows
     *  in the orchestrator's own conversation (matched by orchestratorId). */
    resumePhase: ResumePhase | null;
    /** ⏳ In-flight background commands (`run_command` with `run_in_background`),
     *  as a REACTIVE snapshot of the engine's registry — the top-right
     *  "Background work" container renders from this. The registry itself lives
     *  in a ref and mutates in place, so this mirror (fed by the registry's own
     *  subscription) is the only thing any UI can react to; without it a
     *  multi-minute background command left the chat looking dead. Do not confuse
     *  it with the turn context's `backgroundTasks()` accessor, which hands tool
     *  handlers the live mutable registry. */
    backgroundTasks: BackgroundTask[];
    /** ⏳ In-flight `monitor` watches, as a REACTIVE snapshot of the engine's
     *  monitor registry — the exact twin of `backgroundTasks` above (fed by the
     *  registry's own subscription). The pane's "Waiting on monitor…" row
     *  renders from this: without it a monitor-only wait held the run status
     *  (runTurn's wait-for-background hold) but painted ONLY the bare
     *  "Working…" spinner — nothing on screen named the condition or the time
     *  left, and the wait was uncancellable for up to the monitor's timeout
     *  (default 10 minutes, cap 2 hours). */
    monitors: MonitorSpec[];
    /** Cancel a background command (shares `agent_kill`'s registry with
     *  foreground commands). Rust marks it cancelled and emits the done event, so
     *  the agent is woken too rather than waiting on a dead process. */
    stopBackgroundTask: (taskId: string) => Promise<void>;
    /** Re-read a background command's live status/output from the Rust registry
     *  (the same authority `check_background_task` uses) and reconcile the JS
     *  mirror — the recovery for a lost done event. Deliberately does NOT consume
     *  the wake notification: the agent has not been told yet. */
    refreshBackgroundTask: (taskId: string) => Promise<void>;
    /** Open (or resume) a Code conversation scoped to an EXISTING worktree, used by
     *  the Worktrees management page's "Open" action. If a chat already claims the
     *  worktree (by worktreePath), switch to it; otherwise adopt the existing
     *  folder+branch into a new conversation (no `git worktree add` — the folder is
     *  already on disk). Returns the conversation id. */
    openWorktreeInChat: (worktreePath: string, branch: string | null, projectRoot: string) => Promise<string | null>;
    removeWorktree: (conversationId: string, opts?: { force?: boolean }) => Promise<{ ok: boolean; error?: string }>;
    // Merge the worktree's branch into its parent branch, then remove the worktree
    // and switch the chat back to the main checkout. A "Merge agent" runs in a NEW
    // conversation on the parent branch to resolve any conflicts automatically.
    // `stashNote` (success or handoff) is a user-facing note about any destination
    // uncommitted work that was stashed+restored (or stashed and pending) across
    // the merge, so the caller can surface it to the user.
    mergeWorktree: (conversationId: string) => Promise<{ ok: boolean; error?: string; handoff?: boolean; stashNote?: string; mergedFileCount?: number; mergedFiles?: string[] }>;
    // Delete the worktree folder AND its branch (with confirmation in the UI). The
    // chat returns to the main checkout. The branch's commits are lost.
    deleteWorktree: (conversationId: string) => Promise<{ ok: boolean; error?: string }>;
    // Delete just a branch ref (used when creating a new worktree over a left one
    // — the old left branch is deleted before the new worktree is created).
    deleteWorktreeBranch: (conversationId: string, branch: string) => Promise<void>;
    /** Clear a conversation's worktree state without touching disk (used by the
     *  Worktrees management page after it removes a worktree via low-level git). */
    clearWorktreeState: (conversationId: string) => void;
    // Worktree conflict detection: when a chat starts a turn in the main checkout
    // and other agent worktrees exist on the same repo, this is set with the list
    // of conflicting worktree branches. The UI shows a prompt offering to create
    // a worktree, wait, or continue. resolveWorktreeConflict handles the choice.
    worktreeConflict: { branches: string[] } | null;
    resolveWorktreeConflict: (choice: 'worktree' | 'wait' | 'continue') => Promise<void>;
    /** Shell patterns that skip the run_command approval card (also editable in Settings). */
    allowedCommands: readonly string[];
}

// A message the user queued while a turn was running (sent automatically, in order,
// when the active turn for that conversation finishes).
export interface QueuedMessage {
    id: string;
    content: string;
    images?: string[];
    /**
     * 🔇 Engine plumbing, not a message the user typed: the queued strip must
     * NOT render it (the user must never have to press send on the engine's
     * own signal — the "finished signal sat in my queue" incident), and the
     * drain fires it as a hidden follow-up turn (TurnOptions.hiddenUserMessage).
     */
    hidden?: boolean;
}

// A follow-up task the agent suggested via the propose_task tool. Kept in memory only
// (session-scoped) — a proposal is an ephemeral nudge, not durable content; persisting
// stale suggestions across restarts would just clutter the corner.
export interface ProposedTask {
    id: string;
    title: string;
    description: string;
    // The project the proposal was made in; "Start" opens it + seeds a new chat there.
    projectRoot: string | null;
    // An optional Kanban board to attach to the new chat on Start (by id). Lets the
    // agent hand a board off with a cross-repo task so the fresh chat can act on it.
    boardId?: string | null;
    // User-selected model + reasoning effort to run the task with (defaults to the
    // app-wide active model when unset). Set from the chip's inline selectors.
    model?: string;
    thinkLevel?: ThinkLevel;
    // Whether "Start" should spin the task up in its OWN git worktree (an
    // isolated branch/working directory) instead of the main checkout. Defaults
    // to true (per the propose_task worktree option) so concurrent work doesn't
    // clash on the same repo. The user can toggle it on the chip before Start.
    worktree?: boolean;
    // Whether "Start" should SWITCH to the new chat (open its project + select it).
    // Defaults to false for propose_task chips: the task runs as a background
    // conversation (visible as a running chat under the project in the sidebar)
    // WITHOUT hijacking what the user is looking at — so you can Start several
    // tasks and keep working in the current chat. The user-authored "+ New task"
    // path sets this true so starting there DOES jump you into the new chat.
    navigate?: boolean;
}

export interface TurnOptions {
    model?: string;
    /** Internal: run this turn on another model WITHOUT changing the conversation's
     *  stored model or reasoning effort. Used by PR Review's automatic final reviewer
     *  so its model choice never replaces the user's composer/input model. */
    transientModel?: string;
    think?: boolean;
    /**
     * Reasoning EFFORT for this one turn, overriding the conversation's stored
     * `thinkLevel` and the app-wide default.
     *
     * 🔴 Added for the migrated surfaces. Connect's, Models' and Kanban's panes
     * all offer an effort selector on the message-edit form and pass the chosen
     * level with the edit — a per-edit override their own engines honoured
     * (`options?.think ?? activeEffort`). Code's pane has no such selector and
     * passes nothing, so this is inert there. Without it, re-running an edited
     * message at a different effort silently ran at the old one.
     */
    thinkLevel?: ThinkLevel;
    // Set by the "Work through board" runner: lets the turn auto-continue past the
    // tool-round cap so it can complete a multi-task board in one go.
    autoRun?: boolean;
    // Force the agent mode for this turn regardless of the conversation's stored mode.
    // Used by "Approve & build" (run the plan in Agent mode) and the read-only
    // "Switch to Agent & run" retry, where state may not have flushed yet.
    mode?: CodeMode;
    // Fixed conversation title (the Auto app names run chats "Auto: <name>");
    // without it, a first turn titles the chat from the message content.
    title?: string;
    // Internal: set when re-invoking a deferred turn after the user resolves a
    // worktree-conflict prompt, so the conflict check is skipped on re-entry.
    __conflictResolved?: boolean;
    // 🔇 Internal: the durable-wake path (a background task finished / a monitor
    // matched) stamps the injected user turn `hidden` so the transcript does not
    // render it as a user bubble — the wake is engine plumbing, not a message
    // the user sent. The model still receives it as a normal user turn.
    hiddenUserMessage?: boolean;
    /** Internal: this hidden parent turn merges and verifies one PR Review round. */
    prReviewSynthesisRound?: number;
}
