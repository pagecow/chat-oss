// 🔴 THE CHATOSS ENGINE — the ONE agent loop every chat app in this app runs.
//
// Conversation state, persistence, and the streaming tool-calling turn loop, with
// the honesty machinery (replayTurns + a per-turn self-verification pass) and the
// compaction, retry and mid-turn-queue behaviour that go with it.
//
// It was `useCodeChat`, the Code section's own engine, and one of SIX forks of the
// same loop — Kanban, Models, Connect and Chat each had their own, plus a plain-JS
// reimplementation for `.aip` apps. Card 6 collapsed them onto this one, so an
// improvement here reaches every surface instead of needing five more edits.
// AGENTS.md's engine-unification section has the full story; the short version:
//
//   • A SURFACE declares which tool FAMILIES it wants (lib/chatSurfaces.ts), its
//     own system prompt + live context block (`surfacePrompt`), and its own
//     per-turn ports (`surfaceTurn`). "One engine" must NOT mean "one toolset":
//     79 tool schemas in front of a casual Chat message is several KB of
//     irrelevant JSON per request.
//   • Code and Create are the CODING surfaces — the full repo toolset against a
//     project folder. Everything else is gated off that by `isCodingSurface`,
//     including the project root itself (see the gate below).
//   • The `.aip` service `com.chatoss.engine` is served by this engine host-side
//     (lib/engineHostApi.ts), so third-party apps run on it too.
//
// The name is deliberately generic now. If you are about to add something here
// that only makes sense for ONE surface, it belongs in that surface's ports, not
// in this file.

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { ChatMessage, MessagePlan } from '../components/ChatPanel';
import type { AppSection } from '../components/SectionSwitcher';
import type { EngineChatProps } from './codeEngineTypes';
import type { CodeConversation, FileChange, SurfaceConversationFields } from './types';
import { workingRootOf } from './types';
import { agentEditOwnsEditor, freshAgentEdits } from './ideModel';
import { samePath } from '../lib/paths';
import type { CodeSession } from './useCodeSession';
import { codeStorage as defaultCodeStorage, type CodeStorage } from './storage';
import { useWorktreeOps, recoverStuckGitIndex } from './useWorktreeOps';
import { defaultSpawnEffort } from './pane/defaultSpawnEffort';
import {
    blocksProjectWrites,
    coerceRemixMode,
    isLaunchMode,
    isOrchestrateMode,
    isPrReviewMode,
    isReadOnlyMode,
    type CodeAutonomy,
    type CodeChatEngine,
    type CodeMode,
    type ManualCompactionOutcome,
    type ProposedTask,
    type QueuedMessage,
    type TurnOptions,
} from './codeEngineTypes';
import {
    CONTINUE_BOARD_RUN,
    createId,
    createTitle,
    endsWithOpenQuestion,
    execTimeoutMs,
    MAX_BOARD_CONTINUATIONS,
    readCallArgs,
    resolveProjectRoot,
} from './codeTurnHelpers';
import { getPreloadedTail, loadFullItem, loadTailItem, rebaseHydratedEntry } from '../lib/db';
import type { TailSnapshot } from '../lib/tailPreview';
import { stripRunState } from './storage';
import { trackAppUsed } from '../lib/analytics';
import { redactSecrets } from '../lib/redact';
import { StreamInterruptedError, StreamDegeneratedError, streamChat, cloudModelErrorHint, isCloudModelName, type ChatTurn, type ToolCall, type ThinkLevel } from '../lib/ollama';
import { resolveModelContextLength, contextIndependentOfOllama } from '../lib/modelContext';
import { stableContextLimit, type ResolvedContext } from '../lib/contextGauge';
import {
    contextWindow,
    estimateConversationTokens,
    estimateRoundTokens,
    estimateText,
    estimateToolDefTokens,
    estimateTurnTokens,
    fitToContext,
    requestBudget,
    splitHistoryTokens,
    type ContextCategory,
} from '../lib/context';
import {
    buildCompactionRequest,
    COMPACT_SOFT_FRACTION,
    compactionSummaryBlock,
    estimateCompactionTokens,
    OVERSIZE_MESSAGE_TOKENS,
    pickCompactionTarget,
    resolveCompaction,
} from '../lib/compaction';
import {
    createCodeToolExecutor,
    mergeWorktreeToolName as MERGE_WORKTREE_NAME,
    leaveWorktreeToolName as LEAVE_WORKTREE_NAME,
    resolveRecentProject,
} from '../lib/codeTools';
// Shared with the run_command approval gate (turn/shellHandler) on purpose: the
// un-delegated-orchestrator gate must classify a command the same way approval
// does, or the two policies drift.

import {
    assembleCodeTools,
    AGENT_HTTP_REQUEST_NAME,
    APPEND_MEMORY_NAME,
    CANCEL_BACKGROUND_TASK_NAME,
    CANCEL_MONITOR_NAME,
    CHECK_BACKGROUND_TASK_NAME,
    MONITOR_NAME,
    MUTATING_CODE_TOOLS,
    PREVIEW_CHECK_NAME,
    PROPOSE_TASK_NAME,
    PUBLISH_APP_NAME,
    PUBLISH_TO_STORE_NAME,
    READONLY_KANBAN_TOOLS,
    REQUEST_AGENT_MODE_NAME,
    SEARCH_DOCS_NAME,
    validateCodeToolRegistry,
} from './codeAgentTools';
import { createKanbanToolExecutor, HYBRID_PROJECT_TOOLS, kanbanToolDefinitions } from '../lib/kanbanTools';
import { ASK_QUESTION_NAME } from '../lib/askQuestion';
import { END_CONVERSATION_NAME, scheduleEndConversation, isNsfwCreationRefusal, isNsfwDistributionRequest } from '../lib/safety';
import { executeWebTool, WEB_TOOL_NAMES } from '../lib/webTools';
import { executeMcpToolCall, isMcpToolName, useMcpTools } from '../lib/mcpRuntime';
import { executeAppToolCall, isAppToolName } from '../lib/globalToolsStore';
import { CloudProxyError, cloudProxyErrorMarkdown, isCloudModel, isPaidCloudUser } from '../lib/cloud';
import { CustomChatError } from '../lib/customChat';
import { isCustomModelName } from '../lib/apiKeys';
import { noteModelUsed } from '../lib/modelRecents';
import { UPDATE_PLAN_NAME } from '../lib/updatePlan';
import { searchDocs } from '../docs/docsIndex';
import {
    SPAWN_SUBAGENT_NAME,
    SPAWN_SUBAGENTS_NAME,
    CHECK_SUBAGENT_NAME,
    MESSAGE_SUBAGENT_NAME,
    STOP_SUBAGENT_NAME,
    LIST_SUBAGENTS_NAME,
    VIEW_SUBAGENT_CONVERSATION_NAME,
    type SubagentRef,
    type SubagentStatus,
} from '../lib/orchestratorTools';
import { AGE_DEFAULTS, buildHistoryTurns, stripToolAnnotations, requestHasImages, stripImagesFromTurns, TEXT_MODEL_IMAGE_NOTICE } from '../lib/history';
import { modelSupportsCapability } from '../lib/modelCapabilities';
import { useDbPersist } from '../lib/useDbPersist';
import { useDomainSync } from '../lib/useDomainSync';
import { agentExec, agentKill, agentExecBackground, agentExecBackgroundStatus, terminalSessionStats, type BackgroundExecDone } from '../lib/pty';
import { raceTimeout, TIMED_OUT, ABORTED } from '../lib/launchSubmit';
import { isSelfTestSessionId } from '../lib/selfTestIdentity';
import { formatTerminalDiagnostics } from '../lib/terminalDiagnostics';
import { acquireVerifySlot } from '../lib/verifyQueue';
import { AUTO_RUNNER_PROMPT, buildCodeSystemContent, buildVerifyPrompt, makesCodeClaims, serializeProject } from './projectContext';
import {
    BackgroundTaskRegistry,
    backgroundTaskWakeContext,
    backgroundTaskWakeMessage,
    findDuplicateBackgroundTask,
    formatBackgroundElapsed,
    type BackgroundTask,
} from './backgroundTasks';
import { MonitorRegistry, monitorTick, monitorWakeMessage, type MonitorCheckResult, type MonitorCondition, type MonitorSpec } from './monitor';
import { MEMORY_FILE_NAME } from './memoryNotes';
import { ensureScratchDir } from './scratchpad';
import { pruneScratchForProject } from './scratchpadApp';
import { listen } from '@tauri-apps/api/event';
import {
    AGENTS_INDEX_NAME,
    executeAgentsTool,
    READ_AGENTS_SECTION_NAME,
} from '../lib/agentsIndex';
import {
    handleSearchTool,
    REPO_OUTLINE_NAME,
    FIND_FILES_NAME,
    SEARCH_FILES_NAME,
    SEARCH_TOOLS_FILE_LIMIT,
    type SearchToolContext,
} from './turn/searchHandlers';
import { FileReadCache } from '../lib/fileReadCache';
import { EditRetryTracker } from '../lib/editRetryTracker';
import { cachedGitListBranches } from '../lib/gitCache';
import { foldReadResults, type FoldableRead } from '../lib/toolFold';
import type { KanbanStore } from '../kanban/useKanbanStore';
import type { KanbanBoard } from '../kanban/types';
import { buildMentionPreamble } from '../lib/mentions';
import { buildFilePreamble, readAttachedFiles, type AttachedFile } from '../lib/files';
import {
    deleteFile,
    deleteFileInProject,
    createDirInProject,
    detectPlatform,
    execCommand,
    agentHttpRequest,
    gitListWorktrees,
    gitWorktreeRemove,
    gitDeleteBranch,
    hasDesktopBridge,
    listProjectFiles,
    readFileInProject,
    setProjectRoot as setDesktopProjectRoot,
    writeFile,
    writeFileInProject,
} from '../lib/desktop';
import {
    cutTrailingStub,
    guardRunawayOutput,
    hasPriorAnswerRepetition,
    isDegenerateStubReply,
    isVerifyStubReply,
    promisesToolAction,
    requestsToolAction,
    RunawayOutputError,
    stubCleanContent,
    PROMISED_ACTION_NUDGE,
    RUNAWAY_OUTPUT_GIVEUP,
    RUNAWAY_OUTPUT_NOTICE,
    RUNAWAY_OUTPUT_NUDGE,
    RUNAWAY_RESTATEMENT_NUDGE,
    STUB_REPLY_NUDGE,
    STUB_REPLY_NOTICE,
    STUB_REPLY_TRIMMED_NOTICE,
} from '../lib/outputGuard';
import { dataUrlToBase64 } from '../lib/images';
import { appFolderFromPath, packageAndInstallApp } from '../lib/appPackage';
import {
    addStoreApp,
    buildStoreApp,
    checkGitHubRepo,
    loadStoreApps,
    publishStoreApp,
    runStoreReview,
    validatePublishInput,
} from '../apps/appStoreData';
import { probeApp, formatProbeReport } from '../lib/previewProbe';
import { emitQuestionAnswered, useQuestionAnswerListener, useRemoteRunStatus } from '../lib/runStatusSync';
import { appendBlock, gearLine } from './turn/accumulator';
import { planNextTurn } from './turn/nextTurnGate';
import { QUIET_ACK, isInvisibleMessage } from './quietTurns';
import { reportEngineThinking, reportEngineToken } from '../lib/engineProgress';
import { isCodingSurface, type ChatSurface, type SurfacePrompt, type SurfaceTurn } from '../lib/chatSurfaces';
import { buildUrlPreamble, extractUrls, fetchUrls } from '../lib/web';
import type { ToolDefinition } from '../lib/ollama';
import { handleSurfaceTool, type SurfaceToolContext } from './turn/surfaceHandler';
import { scanSubagents, waitingLabel, parkingAcknowledgement } from './turn/pendingSubagents';
import {
    computeSubagentProgressFromMessages,
    subagentHasProgress,
    type SubagentProgressSnapshot,
} from './turn/stuckLoop';
import { SUBAGENT_DIRECTIVE } from './turn/subagentDirective';
import { looksLikeTestFile } from './turn/testEvidence';
import { buildRepairContext } from './turn/repairContext';
import { buildResumeContext } from './turn/resumeContext';
import { RepeatedToolTracker } from './turn/repeatedToolTracker';
import { BackgroundPollGuard } from './turn/backgroundPollGuard';
import { BriefingOwed, ReviewBudget } from './turn/reviewBudget';
import { briefingNudge, lintBriefing } from '../lib/prReviewBriefing';
import { isReusableBlankChat } from './blankChat';
import {
    MAX_PR_REVIEW_EARLIER_ROUNDS,
    PR_REVIEW_CONTINUE_TEXT,
    buildPrReviewFollowUpContext,
    canContinuePrReviewAgent,
    canRestartPrReviewAgent,
    isThinkLevel,
    normalizePrReviewFocus,
    ownsPrReview,
    prReviewAgentStatus,
    prReviewLaneIds,
    prReviewLaneInstructions,
    prReviewOfferState,
    prReviewRoundOf,
    prReviewRounds,
    prReviewSynthesisReadiness,
    validatePrReviewSetup,
    withPrReviewRoundSynthesis,
    withStartedPrReviewBatch,
    type PrReviewBatch,
    type PrReviewReviewer,
} from './prReviewBatch';
import { newPrReviewSynthesis, type PrReviewSynthesis } from '../lib/prReviewFindings';
import { completedPrReviewSynthesis, prReviewFollowUpBaseline, prReviewSynthesisInstructions } from './prReviewSynthesis';
import {
    historyPlaceholderRefusal,
    HISTORY_PLACEHOLDER_ESCALATE_AT,
    HISTORY_PLACEHOLDER_STOP_NOTICE,
} from './turn/historyPlaceholderGuard';
import { approvePlanInMode } from './turn/planApproval';
import { spawnGuardDecision, SPAWN_GUARD_MAX_CONTINUATIONS } from './turn/spawnGuard';
import { gateShellCommand } from './turn/verifyGate';
import {
    planOrchestratorResume,
    planSignalDelivery,
    runVerifyGate,
    formatVerifyReport,
    effectiveStatus,
    composeFinishedSignalHeader,
    composeFinishedStatusLine,
    interruptedDetail,
    type TimedVerifyOutcome,
} from './turn/resumeSettle';
import { mergeLandedWork, planVerifyGate, type ResumePhase } from './turn/resumePhase';
import {
    isOrchestratorMutatingCall,
    isScopingCall,
    orchestratorCallAllowedWhilePending,
    scopingBudgetSpent,
} from './turn/orchestratorGuard';
import { shouldContinueSubagent, estimateTokenCount, type ContinueCandidate } from './turn/continueSubagent';
import { reviveSubagentRegistry } from './subagentRevive';
// 🎼 A parked orchestrator survives a web-view restart (the rules live in the pure
// module; the effect further down only gathers inputs and applies the verdict).
import {
    RECOVERY_BACKEND_DEADLINE_MS,
    backendStateFor,
    buildInterruptedBatch,
    finalizeInterruptedMessages,
    isInterruptedText,
    isOwnerDead,
    makeSubagentWait,
    markRegistryInterrupted,
    markRegistryRunning,
    orchestratorRecoveryNote,
    planRecovery,
    recoveryMessageId,
    subagentResumeMessage,
    type InterruptedBatch,
    type RecoveryCause,
    type RecoveryConversation,
    type RunOwner,
} from './turn/reloadRecovery';
import { currentRunOwner, liveWindowLabels, resolveRunOwner } from '../lib/runOwner';
import { whenWebviewRestartKnown } from '../lib/webviewRestart';
// ── The sub-agent spawn dedupe key + the persisted cross-session registry ─────
// normalizeSubagentTaskTitle is the shared identity of a task title (arrows /
// emoji stripped, whitespace collapsed); subagentRegistryKey builds the
// persisted-registry key (card id when present, else normalized title + project
// root). The registry itself (subagentSpawnRegistry.ts) lives in the SQLite kv
// table so ANY session can see what another session has in flight.
import { inflightEntryBlocksSpawn, inflightSettleKey, isActiveSpawnStatus, normalizeSubagentTaskTitle, subagentRegistryKey } from './lib/subagentNameKey';
import { clearInflightSpawn, readInflightSpawn, writeInflightSpawn } from './lib/subagentSpawnRegistry';
// ── The tool-dispatch handler groups (src/code/turn/) ────────────────────────
// The chain used to be one flat ~1,100-line if/else reaching straight into ~30
// enclosing closure variables, which is why it had no coverage: it could only run
// inside a live hook. Each group now takes an explicit context object, so it is
// drivable from a plain object in a `npx tsx` test — see turn/toolContext.ts.
import { readOnlyBanner, readOnlyBlockedMode, type ToolOutcome } from './turn/toolContext';
import { needsUiAnswer } from './turn/answerGuard';
import { mergeStaysInBackground } from './turn/mergeFocus';
import {
    handleAskQuestion,
    handleEndConversation,
    handleProposeTask,
    handleRequestAgentMode,
    handleUpdatePlan,
    type InteractionToolContext,
} from './turn/interactionHandlers';
import {
    handleCheckSubagent,
    handleListSubagents,
    handleMessageSubagent,
    handleSpawnSubagent,
    handleSpawnSubagents,
    handleStopSubagent,
    handleViewSubagentConversation,
    type OrchestrationToolContext,
    type SubagentSpawnChoice,
} from './turn/orchestrationHandlers';
import { shouldNudgeSubagent, SUBAGENT_TIMEBOX_NUDGE } from './turn/subagentNudge';
import {
    handleAnswerTerminalPrompt,
    handleCloseTerminalAgent,
    handleDiagnoseTerminal,
    handleListTerminalAgents,
    handleMergeTerminalAgent,
    handleReadTerminalAgent,
    handleSendToTerminalAgent,
    handleSpawnTerminalAgent,
    handleSpawnTerminalAgents,
    handleWaitForTerminalAgent,
    type LaunchToolContext,
    type TerminalSpawnCardAgent,
    type TerminalSpawnChoice,
    type TerminalSpawnSetup,
} from './turn/launchHandlers';
import {
    isTerminalAgentSettled,
    TERMINAL_STATUS_BLURB,
    ANSWER_TERMINAL_PROMPT_NAME,
    CLOSE_TERMINAL_AGENT_NAME,
    DIAGNOSE_TERMINAL_NAME,
    LAUNCH_TOOL_NAMES,
    LIST_TERMINAL_AGENTS_NAME,
    MERGE_TERMINAL_AGENT_NAME,
    READ_TERMINAL_AGENT_NAME,
    SEND_TO_TERMINAL_AGENT_NAME,
    SPAWN_TERMINAL_AGENT_NAME,
    SPAWN_TERMINAL_AGENTS_NAME,
    WAIT_FOR_TERMINAL_AGENT_NAME,
    launchWakeKey,
    type LaunchCliOption,
} from '../lib/launchTools';
import type { LaunchTerminals } from './useLaunchTerminals';
import {
    handlePreviewCheck,
    handlePublishApp,
    handlePublishToStore,
    handleSearchDocs,
    type CreateToolContext,
} from './turn/createHandlers';
import { handleWorktreeTool, type WorktreeToolContext } from './turn/worktreeHandlers';
import { handlePrReviewTool, type PrReviewToolContext } from './turn/prReviewHandlers';
import { makePrReviewPorts } from './prReviewPorts';
import { OFFER_FOLLOW_UP_REVIEW_NAME, isPrReviewToolName } from '../lib/prReviewTools';
import { handleOfferFollowUpReview } from './turn/prReviewFollowUp';
import { mentionsPrLink } from '../lib/prReviewRef';
import type { PrReviewSession } from '../lib/prReviewData';
import { handleRunCommand, type ShellToolContext } from './turn/shellHandler';
import { handleAgentHttpRequest, type HttpToolContext } from './turn/httpHandler';
import {
    handleAppendMemory,
    handleCancelBackgroundTask,
    handleCancelMonitor,
    handleCheckBackgroundTask,
    handleMonitor,
    type BackgroundToolContext,
} from './turn/backgroundHandlers';
import type { AgentHttpTransport } from '../lib/agentHttp';
import {
    handleAgentsTool,
    handleAppTool,
    handleMcpTool,
    handleWebTool,
    type ExternalToolContext,
} from './turn/externalHandlers';
import { handleBoardTool, type BoardToolContext } from './turn/boardHandler';
import { handleFileTool, type FileToolContext } from './turn/fileHandlers';

// 🎼 Sub-agent spawn preamble — the minimal, natural guidance prepended to EVERY
// sub-agent's instructions. See src/code/turn/subagentDirective.ts for the
// full text, its history (it replaced the old "🔴 MANDATORY — READ THIS FIRST"
// block), and the invariants subagentDirective.test.ts pins down.

// Stable empty arrays so the engine's return object doesn't mint a new `[]` on
// every render for the "no active conversation / nothing attached" case. A fresh
// array each render defeats React.memo on downstream consumers (the Composer),
// which was a leading cause of input lag while sub-agents stream: the pane
// re-renders on every token, and a new `attachedBoardIds: []` reference forced
// the memoized composer to re-render too. These constants keep the identity
// stable so shallow-prop comparison can short-circuit.
// Log a diagnostic ONCE per key for the process's lifetime. The writes that self-heal
// or drop below (updateConversation / patchMessage) are called per streamed token, so
// an unguarded console.error would emit hundreds of identical lines per turn and bury
// the very signal it exists to surface — and a flooded console is its own bug report.
// One line per (conversation, message) is enough to name what happened and when.
const warnedOnce = new Set<string>();
const warnOnce = (key: string, message: string): void => {
    if (warnedOnce.has(key)) return;
    warnedOnce.add(key);
    console.error(message);
};

// ⏱️ Stuck-loop detection. Every SUBAGENT_STUCK_CHECK_INTERVAL_MS while sub-agents
// are running, the engine checks each one for forward progress. A sub-agent that is
// actively making edits / running commands / advancing its last message is LEFT
// ALONE — long execution time is fine and is never, by itself, a reason to
// interrupt. A sub-agent whose progress snapshot is UNCHANGED since the last check
// (same file-change paths, same last assistant message, no new tool calls) is stuck
// in an infinite reasoning loop it can't escape, so the engine stops it and surfaces
// it to the orchestrator (which can read the transcript and re-delegate with full
// context — the ONLY legitimate respawn path). This catches the "read the same files,
// reason, read them again, never make an edit" failure mode without ever
// interrupting real long-running work. The decision logic itself is the pure pair in
// ./turn/stuckLoop (unit-tested via `npx tsx src/code/turn/stuckLoop.test.ts`).
const SUBAGENT_STUCK_CHECK_INTERVAL_MS = 7 * 60 * 1000; // 7 minutes
/** The Launch wake hands over the screen of an agent blocked on a question the
 *  app could not parse into options — the same budget wait_for_terminal_agent
 *  gives a blocked agent, so answering never starts with a read round-trip. */
const WAKE_SCREEN_CHARS = 1200;
/** A screen read inside the wake is bounded: the wake must never hang on a
 *  wedged terminal bridge — it falls back to the question line alone. */
const WAKE_SCREEN_READ_TIMEOUT_MS = 3_000;

// 🔁 Repair budget: the ceiling on repair rounds per task lineage. A repair is a
// spawn_subagent with repair_of set (the orchestrator re-delegating a task whose
// previous attempt was judged weak). Two rounds is enough for a better-scoped
// retry to land; beyond that the orchestrator must surface the task to the user
// instead of looping — the same reasoning that retired the old engine-level
// respawn loop (a blind retry chain re-runs work that already exists).
const MAX_REPAIR_ROUNDS = 2;

const EMPTY_STRING_ARRAY: string[] = [];
// A tail is rows read straight from SQLite — the same shape loadFullItem hands ensureLoaded —
// so it gets the same treatment: strip the run-state of a turn that died with the previous
// process (an approval card that can no longer resolve). Painting a live-looking card that
// the full read then removes would be worse than painting nothing.
const sanitizeTail = (tail: TailSnapshot): TailSnapshot<ChatMessage> => ({
    total: tail.total,
    messages: stripRunState(tail.messages as unknown as ChatMessage[]),
});
// How long the tail read may delay the full read. The tail goes FIRST (the db is one
// connection behind one lock, so a full read issued first would make the "instant" paint
// wait for it), but it must never be able to STALL the transcript: past this, the full read
// goes ahead anyway and a late tail is simply ignored (it checks the stub is still a stub).
const TAIL_WAIT_MS = 1_500;
// A failed full read is retried this many times (delays: 1×, 2× OPEN_READ_RETRY_MS, …).
const OPEN_READ_ATTEMPTS = 3;
const OPEN_READ_RETRY_MS = 1_000;
const EMPTY_FILE_ARRAY: AttachedFile[] = [];

// The engine's public contract lives in ./codeEngineTypes. Re-exported here so the
// ~15 existing `from './useChat'` import sites keep working — useChat stays
// the front door for the engine, the types just no longer sit inside the same file.
export type {
    CodeAutonomy,
    CodeMode,
    CodeChatEngine,
    QueuedMessage,
    ProposedTask,
    TurnOptions,
} from './codeEngineTypes';
export { isReadOnlyMode, isOrchestrateMode, isLaunchMode } from './codeEngineTypes';
// The pure turn helpers moved to ./codeTurnHelpers; endsWithOpenQuestion and
// resolveProjectRoot are re-exported because CodeChatPane and the unit tests
// import them from here.
export { endsWithOpenQuestion, resolveProjectRoot } from './codeTurnHelpers';

// Tool-name routing sets. Derived from imported definition lists rather than
// re-exported from codeAgentTools, so they stay next to the dispatch that uses
// them. KANBAN_TOOL_NAMES is also spread into ORCHESTRATOR_ALLOWED_TOOLS below
// so an orchestrator can manage its @-attached board while sub-agents run.
const KANBAN_TOOL_NAMES = new Set(kanbanToolDefinitions.map((def) => def.function.name));
const AGENTS_TOOL_NAMES = new Set([AGENTS_INDEX_NAME, READ_AGENTS_SECTION_NAME]);
// Kanban card 7 — repo_outline / find_files / search_files (turn/searchHandlers.ts):
// read-only structural search computed fresh every call, dispatched the same
// way as the agents_index pair above.
const SEARCH_TOOL_NAMES = new Set([REPO_OUTLINE_NAME, FIND_FILES_NAME, SEARCH_FILES_NAME]);
// 🎼 The only tools an orchestrator may call while a sub-agent of its own is
// still running — everything else is work a sub-agent should be doing. This
// includes message_subagent so the orchestrator can relay answers to a
// sub-agent that asked a question (ask_question) while its siblings keep
// working — without that it would have to wait for ALL of them to finish.
//
// Board (Kanban) tools are allowed too: an orchestrator should be able to
// queue up the next batch of work while sub-agents run — creating cards,
// moving them, setting labels/subtasks/comments — without blocking on the
// current sub-agent. Board mutations touch the in-memory Kanban store, never
// the filesystem, so they cannot clash with a sub-agent's file edits, and the
// board handler (turn/boardHandler) still applies its own gates (project-level
// tools blocked in Code, no-attached-board guard, read-only guard) on top.
// File-editing tools (edit_file, write_file, run_command, read_file, search)
// stay blocked until the sub-agent finishes — that's the point of the guard.
const ORCHESTRATOR_ALLOWED_TOOLS = new Set<string>([
    SPAWN_SUBAGENT_NAME,
    SPAWN_SUBAGENTS_NAME,
    CHECK_SUBAGENT_NAME,
    MESSAGE_SUBAGENT_NAME,
    LIST_SUBAGENTS_NAME,
    STOP_SUBAGENT_NAME,
    VIEW_SUBAGENT_CONVERSATION_NAME,
    UPDATE_PLAN_NAME,
    ...KANBAN_TOOL_NAMES,
    // Safe while sub-agents run — none touch the filesystem, so they can't
    // clash with a sub-agent's edits. ask_question lets the orchestrator ask
    // the user a clarifying question without waiting for every sub-agent;
    // propose_task queues follow-up work as a Start chip (never runs now);
    // end_conversation is the safety reset (non-mutating); web_search /
    // web_fetch are read-only network reads the orchestrator may need to scope
    // sub-agent instructions.
    ASK_QUESTION_NAME,
    PROPOSE_TASK_NAME,
    END_CONVERSATION_NAME,
    ...WEB_TOOL_NAMES,
]);

/**
 * 🚀 The same set for LAUNCH mode, whose workers are real coding CLIs in
 * terminals rather than in-app sub-agent conversations.
 *
 * 🔴 Launch had NO gate at all: the pending-work guard below was keyed on
 * `isOrchestrateMode`, so a Launch orchestrator could do whatever it liked while
 * its agents worked — and it did. In the owner's 2026-09-03 session it spent 112
 * tool calls, 46% of them supervising terminals, and burned an entire cloud quota
 * on work it had already delegated. The mode is a DELEGATOR; the gate is what
 * makes that true rather than aspirational. Same shape as Orchestrate's so a
 * reader learns one rule, with the terminal tools swapped in.
 */
const LAUNCH_ALLOWED_TOOLS = new Set<string>([
    ...LAUNCH_TOOL_NAMES,
    UPDATE_PLAN_NAME,
    ...KANBAN_TOOL_NAMES,
    ASK_QUESTION_NAME,
    PROPOSE_TASK_NAME,
    END_CONVERSATION_NAME,
    ...WEB_TOOL_NAMES,
]);

// Tools an orchestrator may not use until it has delegated something (see the
// first-action gate in the dispatch loop) live in turn/orchestratorGuard.ts,
// alongside orchestratorCallAllowedWhilePending — the "keep working while
// sub-agents run" decision. Extracted there so both are unit-testable under
// npx tsx (this hook cannot load outside the desktop bridge).

// What the turn loop hands a handler: the shared base (turn/toolContext.ts) plus
// every group's own dependencies. Each group declares only what IT needs, so this
// intersection is the one place that has to satisfy all of them — miss a member and
// the dispatch site fails to compile, which is exactly where you want to find out.
type CodeTurnToolContext = SurfaceToolContext &
    InteractionToolContext &
    OrchestrationToolContext &
    LaunchToolContext &
    CreateToolContext &
    WorktreeToolContext &
    ShellToolContext &
    HttpToolContext &
    ExternalToolContext &
    BoardToolContext &
    BackgroundToolContext &
    FileToolContext &
    SearchToolContext &
    PrReviewToolContext;

/** Shared empty "conversation ⇒ working" mirror so engines with nothing live (a
 *  Create chat, a Code chat with no agents/tasks) return a stable identity and
 *  never dirty consumers that compare objects. */
const EMPTY_WORKING_MAP: Record<string, true> = {};

// What a MANUAL compaction tells the user when it doesn't run (or fails). Both
// entry points — the gauge's Compact button and the composer's '/compact' —
// report through these, so the two can never say different things. 'compacted'
// is absent because success needs no card (the gauge's summary row moves).
const MANUAL_COMPACT_NOTICE: Record<Exclude<ManualCompactionOutcome, 'compacted'>, string> = {
    nothing: `Nothing to compact yet — this chat is too short for a summary; the newest messages are always replayed in full (the exception is a single message over ${Math.round(OVERSIZE_MESSAGE_TOKENS / 1000)}k tokens, which can be compacted on its own).`,
    running:
        'Can’t compact while this turn is running — wait for it to finish (or Stop it), then run /compact again.',
    busy: 'A compaction is already running for this conversation — its summary will land shortly.',
    failed: 'Compaction didn’t finish — the summarization request failed and the conversation is unchanged. Try again.',
};

export function useChat({
    chat,
    code,
    kanban,
    section,
    autonomy = 'auto-edit-ask-commands',
    allowedCommands = [],
    onAddAllowedCommand,
    defaultMode = 'agent',
    storage = defaultCodeStorage,
    viewingSection = 'code',
    isCreate = false,
    isRemix = false,
    launch,
    surface = 'code',
    surfaceTools,
    surfaceTurn,
    surfacePrompt,
    surfaceBoardId,
}: {
    /** 🔴 Narrowed to what the engine actually READS — see EngineChatProps. The
     *  callers' full composer bundles (KanbanChatProps / CodeChatProps) satisfy
     *  it structurally and pass unchanged. */
    chat: EngineChatProps;
    code: CodeSession;
    kanban: KanbanStore;
    /** 🚀 The Launch-mode terminal-agent runtime (useLaunchTerminals, owned at the
     *  app root). Optional: only the Code engine gets one — Create has no Launch
     *  mode, and without it the launch tools' context methods answer "Launch mode
     *  is not available here" instead of throwing. */
    launch?: LaunchTerminals;
    section?: AppSection;
    autonomy?: CodeAutonomy;
    allowedCommands?: readonly string[];
    onAddAllowedCommand?: (pattern: string) => void;
    defaultMode?: CodeMode;
    /** Persistence domain + lsKey. Code uses code_chats; Create reuses the engine
     *  with create_chats so its conversations stay separate. Defaults to Code's. */
    storage?: CodeStorage;
    /** The AppSection id this engine instance belongs to, for the "is the user
     *  looking at this chat?" unread-dot check. Code passes 'code', Create 'apps'. */
    viewingSection?: AppSection;
    /** True when this engine instance drives the Apps > Create tab (swaps the base
     *  instruction for the .aip builder variant). */
    isCreate?: boolean;
    /** True when this engine instance drives the Code section's Remix tab / the
     *  per-app remix drawer (swaps the base instruction for the .aip REMIX
     *  variant: edit a cloned app workspace, pull upstream, resolve conflicts,
     *  submit a PR). Remix conversations get search_docs + preview_check like
     *  Create — they are still .aip work — but never the Create publish pitch. */
    isRemix?: boolean;
    /**
     * 🔴 WHICH CHAT APP THIS INSTANCE IS. The engine unification collapses the
     * app's separate agent loops onto this one, and a surface declares the tool
     * FAMILIES it wants (src/lib/chatSurfaces.ts) rather than inheriting the
     * whole coding toolset. Chat is a general assistant; handing it 79 tool
     * schemas would tax every casual message with several KB of irrelevant
     * JSON. Defaults to 'code' so Code/Create are unchanged.
     */
    surface?: ChatSurface;
    /**
     * This surface's OWN tools, advertised alongside whatever its families
     * allow — Connect's MCP-server verbs, Models' picker CRUD, Kanban's board
     * verbs. The owner's design: "each app that subscribes to it lists the
     * tools it needs access to from useChat."
     */
    surfaceTools?: readonly ToolDefinition[];
    /**
     * Opens ONE turn for this surface: its tool executor plus the two halves of
     * its honesty invariant (did anything mutate, and does the prose claim it
     * did). Called exactly once per turn — see SurfaceTurn for why per-turn
     * state is the whole point.
     *
     * 🔴 Kept in a ref internally: the turn loop is long-lived, and reading this
     * from a closure captured at mount would freeze it at its first value
     * (defect class #1).
     */
    surfaceTurn?: (turn: { conversationId: string }) => SurfaceTurn;
    /**
     * This surface's OWN system prompt + live context block, replacing the Code
     * agent's (buildCodeSystemContent + serializeProject). A non-coding surface
     * is not a repo agent: Connect's agent needs the MCP-server preamble and the
     * live connections list, and would be actively misled by the Code agent's
     * "edit the files, run the tests, commit" instruction plus a project-context
     * block for whatever folder Code happens to have open.
     *
     * Omitted (Code / Create) -> the Code system prompt is built exactly as
     * before. This is a pure addition, not a branch Code can fall into.
     *
     * 🔴 Kept in a ref internally. A surface's context block is LIVE - Connect's
     * server list changes as connections come and go - and the turn loop is
     * built once per engine, so reading it from a mount-time closure would ship
     * the server list as it looked when the app started, forever (defect class
     * #1: the mount-only closure that freezes props).
     */
    surfacePrompt?: SurfacePrompt;
    /**
     * The Kanban board THIS surface's turns act on, overriding the engine's own
     * @-attachment resolution.
     *
     * 🔴 Needed because "which board is this turn about?" is a product question,
     * not an engine one. Code and Create answer it with golden rule #6 — only a
     * board the user @-attached to THIS conversation, never whatever board is
     * globally active. Kanban's answer is the board the user is looking at (its
     * chats ARE about a project). Chat's is its first live @-attachment, held at
     * hook level rather than on the conversation.
     *
     * `undefined` (Code / Create) keeps the engine's own resolution. `null` is a
     * real answer meaning "no board", not "work it out yourself".
     */
    surfaceBoardId?: string | null;
}): CodeChatEngine {
    const { load: loadConversations, saveLocal: saveConversationsLocal, domain: STORAGE_DOMAIN } = storage;
    const [conversations, setConversations] = useState<CodeConversation[]>(loadConversations);
    const [activeConversationId, setActiveConversationId] = useState<string | null>(
        () => loadConversations()[0]?.id ?? null,
    );
    // 🔴 DISPLAY-ONLY first paint of a long chat (lib/tailPreview.ts): the newest few
    // messages of a lazy STUB, read straight from SQLite so the pane can paint at once
    // while the full read is still in flight. It lives BESIDE `conversations`, never in
    // it — a stub stays `messages: []` / `messagesLoaded: false` until `ensureLoaded`
    // lands, so every stub invariant (the saver patches meta only, every turn builds its
    // history from LOADED messages, the gauge prices the whole transcript, the request
    // is assembled from `messages`) is exactly what it was. Seeded from the tail boot
    // already read for each section's newest chat, so a long chat is on the very first
    // frame; dropped the moment its conversation hydrates (see ensureLoaded).
    const [tailPreviews, setTailPreviews] = useState<Record<string, TailSnapshot<ChatMessage>>>(() => {
        const seeded: Record<string, TailSnapshot<ChatMessage>> = {};
        for (const conversation of conversations) {
            if (conversation.messagesLoaded !== false) continue;
            const tail = getPreloadedTail(STORAGE_DOMAIN, conversation.id);
            if (tail) seeded[conversation.id] = sanitizeTail(tail);
        }
        return seeded;
    });
    const tailPreviewsRef = useRef(tailPreviews);
    tailPreviewsRef.current = tailPreviews;
    // What each stub's hydration just READ from disk (id → the exact messages) — see the layout
    // effect that hands the saver its baseline, right after the open effect below.
    const hydratedFromDiskRef = useRef<Map<string, ChatMessage[]>>(new Map());
    // One full read per conversation at a time: a send (or any other caller) that arrives while the
    // open flow is still reading JOINS it instead of starting a second read — two reads parse two
    // copies of every message, and a turn built from the second copy swaps every message reference
    // out from under the saver (a 20MB re-upload for data that did not change).
    const loadsInFlightRef = useRef<Map<string, Promise<ChatMessage[]>>>(new Map());
    // Conversations whose last full read FAILED while the row is known to hold messages. They stay
    // lazy stubs (see ensureLoaded) and the open flow retries them.
    const loadFailedRef = useRef<Set<string>>(new Set());
    // ⏳ Durable execution state — background commands (run_in_background) and
    // monitors. Both registries are pure (src/code/backgroundTasks.ts,
    // src/code/monitor.ts) and live in refs; `durableWakeTick` is the state
    // counter the wake effect and the monitor poller bump so React re-runs
    // them when a task/monitor changes (the registries themselves are mutated
    // in place, so nothing else would ever re-render). Declared at the TOP of
    // the hook: the token gauge below reads memoryCacheRef, and a ref declared
    // after its first reader is a TDZ crash.
    // 🔴 The surface's own tools + executor, held in refs. The turn loop is
    // long-lived, so reading either from a closure captured at mount would
    // freeze it at its first value (defect class #1). `surface` itself is a
    // plain string and safe to read directly.
    const surfaceToolsRef = useRef(surfaceTools);
    surfaceToolsRef.current = surfaceTools;
    const surfaceTurnRef = useRef(surfaceTurn);
    surfaceTurnRef.current = surfaceTurn;
    const surfacePromptRef = useRef(surfacePrompt);
    surfacePromptRef.current = surfacePrompt;
    const surfaceBoardIdRef = useRef(surfaceBoardId);
    surfaceBoardIdRef.current = surfaceBoardId;
    /**
     * 🔴 THE PROJECT-ROOT GATE. Only Code and Create act on a repo. Every other
     * surface has NO project, so its conversations must carry `projectRoot:
     * null` and must never fall back to "whatever folder Code has open" — a
     * Connect chat about MCP servers would otherwise be stamped with the user's
     * current repo, be handed that repo's project-context block, and change
     * meaning when the user opened a different folder.
     *
     * This gate is why one engine can serve both without a second code path:
     * `null` already means "no project" everywhere downstream (the MEMORY.md
     * read, the scratch dir, the git-branch probe and the worktree scan are all
     * guarded on a truthy root), so a non-coding surface simply takes the
     * existing no-project branch at every one of them.
     */
    const codingSurface = isCodingSurface(surface);
    /** This surface's tool names, for the dispatch branch. Recomputed only when
     *  the tool list identity changes — never per call (O(1) at dispatch). */
    const surfaceToolNames = useMemo(
        () => new Set((surfaceTools ?? []).map((def) => def.function.name)),
        [surfaceTools],
    );

    const backgroundTasksRef = useRef(new BackgroundTaskRegistry());
    const monitorsRef = useRef(new MonitorRegistry());
    // Done events for background tasks this window has not registered YET (the
    // Rust done event can beat execCommandBackground's registration for an
    // instant-exit command). Reconciled at registration; bounded at 64.
    const pendingDoneRef = useRef<Map<string, BackgroundExecDone>>(new Map());
    const memoryCacheRef = useRef<Map<string, string | null>>(new Map());
    const [durableWakeTick, setDurableWakeTick] = useState(0);
    // ⏳🔴 STOP-SUPPRESSION SET — conversation ids the user has stopped while
    // they were waiting on background work. The durable-wake effect and the
    // wait-for-background hold both read it; `stop()` writes it; a
    // USER-initiated runTurn lifts it (see the top of runTurn). Session-
    // scoped like the registries: a reload forgets it, which is fine — a
    // reload also forgets the registries, so there is nothing left to wake.
    const stoppedWakesRef = useRef<Set<string>>(new Set());
    // ⏳🔴 WAKE-IN-FLIGHT SET — conversation ids whose durable wake turn has
    // been CLAIMED by the wake effect but has not finished yet. Guards the
    // registration window: the effect calls setRunStatus('running') BEFORE
    // runTurn registers its controller in runsRef (ensureLoaded is async), so
    // a second effect run in that window used to inject a SECOND racing turn
    // on the same conversation. Claimed at injection, released the moment the
    // wake turn registers in runsRef (runTurn's release line — from then on
    // runsRef is the guard), and again (no-op) with a tick re-bump, so a
    // completion that arrived meanwhile is delivered after, in the injected
    // turn's .finally. Also read by the queued-message drain and the send path
    // (see drainInFlightRef below), so NO start can race an injection.
    const wakeInFlightRef = useRef<Set<string>>(new Set());
    // ⏳🔴 DRAIN-IN-FLIGHT SET — the mirror of the wake claim above, for the
    // queued-message starters. TWO of them share this one claim (they are the
    // same decision: "the queue's message goes next"):
    //   • the drain in runTurn's finally. It fires AFTER this turn's runsRef
    //     entry is deleted, so a background completion injected in that same
    //     window (the task finishing exactly as the turn ends) used to start a
    //     wake turn AND let the drain start its own — two turns on one
    //     conversation, each writing `[...history, user, assistant]` from its
    //     own snapshot, and the later write ERASED the queued user turn (real
    //     incident, 2026-10-15: the owner's queued "remove the beta text…"
    //     message vanished and the stored transcript held only the wake — see
    //     the nextTurnGate module doc);
    //   • the REDIRECT — `sendQueuedNow`, the ↑ on a queued message ("Send now
    //     — interrupt the current response"). Same erasure one month later
    //     (2026-11-19): the redirect aborts the live turn, so runsRef is empty
    //     while it hydrates, and a completion landing in that window injected a
    //     wake turn from the PRE-redirect transcript — the interrupting message
    //     vanished and the agent continued the old task. sendQueuedNow claims
    //     this ref synchronously BEFORE its abort/await; the wake then waits
    //     and is delivered when the redirect turn ends.
    // Claimed synchronously right before the turn start; released by the same
    // runTurn release line as the wake claim. The wake effect's guards read it,
    // and the send path queues behind it, so exactly one starter can ever own
    // the next turn.
    const drainInFlightRef = useRef<Set<string>>(new Set());
    // 🔴 REACTIVE MIRROR of the background-task registry above. The registry is
    // a ref and mutates IN PLACE, so nothing on screen could ever react to it —
    // a multi-minute `run_command` in the background left the user staring at an
    // apparently-dead chat (the reported bug). This state mirror is what the
    // top-right "Background work" container renders from.
    //
    // It is fed by the registry's OWN subscription rather than by a snapshot
    // call at each of the engine's five mutation sites, because that per-site
    // discipline is exactly what fails: miss one and a task never appears, or
    // never clears. Every mutator funnels through the registry's private bump(),
    // so this cannot miss a site (backgroundTasks.test.ts locks both halves).
    //
    // Mount-only by design and SAFE to be: the effect closes over nothing but
    // `backgroundTasksRef` (a ref whose registry instance is created once) and a
    // stable setState — no prop or state value is captured, so there is nothing
    // to go stale. The snapshot copies each task so a re-render sees fresh
    // object identities; it runs on mutation only (start / done event / notify /
    // remove), never on a per-chunk or per-poll path.
    const [backgroundTaskList, setBackgroundTaskList] = useState<BackgroundTask[]>([]);
    // The registry's revision — the stalled-completion sweep's dep. See the
    // sweep below for why it re-checks RUNNING rows against Rust.
    const [registryRevision, setRegistryRevision] = useState(0);
    useEffect(() => {
        const registry = backgroundTasksRef.current;
        const sync = () => {
            setBackgroundTaskList(registry.list().map((task) => ({ ...task })));
            setRegistryRevision(registry.revision);
        };
        sync();
        return registry.subscribe(sync);
    }, []);
    // ⏳ REACTIVE MIRROR of the monitor registry — the exact twin of the
    // background-task mirror above, for the same reason: MonitorRegistry is a
    // ref that mutates in place, so nothing on screen could react to it. This
    // is the gap behind the "bare Working… spinner for 10+ minutes" report: a
    // monitor-only wait held the run status (runTurn's wait-for-background
    // hold) but had NO surface at all — BackgroundTasksWait renders from the
    // task mirror only, so the transcript showed the generic spinner while an
    // (uncancellable) monitor ticked toward its timeout. The pane now renders
    // a "Waiting on monitor…" row from this snapshot, naming the condition
    // and the time left. Mount-only and safe for the same reasons as the
    // task mirror: it closes over the ref and a stable setState only, and the
    // registry's bump() funnel guarantees no mutation site is missed
    // (monitor.test.ts locks this in).
    const [monitorList, setMonitorList] = useState<MonitorSpec[]>([]);
    useEffect(() => {
        const registry = monitorsRef.current;
        const sync = () => setMonitorList(registry.list().map((monitor) => ({ ...monitor })));
        sync();
        return registry.subscribe(sync);
    }, []);
    /**
     * "Check on it" from the background container — the USER-side equivalent of
     * the agent's `check_background_task`, reusing that tool's exact authority:
     * Rust's own registry (`agent_exec_background_status`). No new IPC path.
     *
     * This is also the recovery for a LOST done event: if the webview never got
     * `agent-exec-background://done`, the row would say "running" forever. A
     * refresh that finds a terminal status reconciles the JS registry and bumps
     * the durable wake tick, so the wake effect delivers the completion to the
     * agent — deliberately WITHOUT markNotified, since the agent has not been
     * told yet. The registry's own subscription re-renders the container.
     */
    const refreshBackgroundTask = useCallback(async (taskId: string): Promise<void> => {
        if (!hasDesktopBridge()) return;
        const registry = backgroundTasksRef.current;
        const known = registry.get(taskId);
        // Raced like every other bridge await here: a wedged bridge must not
        // park the button in its spinning state forever.
        const rust = await raceTimeout(agentExecBackgroundStatus(taskId), 10_000).catch(() => null);
        if (rust === TIMED_OUT || rust === ABORTED || !rust) return;
        registry.update(taskId, {
            status: rust.status,
            output: rust.output,
            exitCode: rust.exitCode,
            finishedAtMs: rust.status === 'running' ? null : (known?.finishedAtMs ?? Date.now()),
            stalled: rust.stalled,
            lastOutputAtMs: rust.lastOutputAtMs,
        });
        if (rust.status !== 'running') setDurableWakeTick((tick) => tick + 1);
    }, []);
    /**
     * ⏳🔴 STALLED-COMPLETION RECONCILIATION SWEEP — the fast-finish stall
     * (gh run watch finishing quickly, 2026-09-09): a done event whose entry
     * was never registered (or never reconciled) leaves the task "running"
     * forever with no wake. The registry's own subscription and the done
     * listener both deliver, but a webview that reloaded mid-finish — or a
     * done event the Tauri channel dropped — stranded the row. Rust is the
     * authority: every RUNNING row is re-checked from the registry, a
     * terminal status reconciles the JS entry and bumps the durable wake
     * tick (the wake fires without markNotified — the agent has not been
     * told yet). Same authority and the same no-markNotified rule as
     * refreshBackgroundTask, but AUTOMATIC — the user must not have to
     * click "Check on it" to un-stick a task that already finished.
     */
    useEffect(() => {
        if (!hasDesktopBridge()) return;
        const running = backgroundTasksRef.current.list().filter((task) => task.status === 'running');
        if (running.length === 0) return;
        let cancelled = false;
        void (async () => {
            for (const task of running) {
                if (cancelled) return;
                const rust = await raceTimeout(agentExecBackgroundStatus(task.taskId), 10_000).catch(() => null);
                if (cancelled || rust === TIMED_OUT || rust === ABORTED || !rust) continue;
                if (rust.status === 'running') continue;
                backgroundTasksRef.current.update(task.taskId, {
                    status: rust.status,
                    output: rust.output,
                    exitCode: rust.exitCode,
                    finishedAtMs: Date.now(),
                    stalled: rust.stalled,
                    lastOutputAtMs: rust.lastOutputAtMs,
                });
                setDurableWakeTick((tick) => tick + 1);
            }
        })();
        return () => {
            cancelled = true;
        };
        // The registry subscription re-runs this on every mutation, so a task
        // that finishes between sweeps is picked up by the next one — the
        // registry's revision is the dep.
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [registryRevision]);
    /**
     * Cancel a background command from the container. `agent_kill` shares the
     * cancellation registry with foreground `agent_exec`, so this is the same
     * mechanism the timeout path uses: Rust kills the process group, marks the
     * task `cancelled`, and emits the done event — which flows through the
     * normal wake, so the agent finds out too instead of waiting for a command
     * that will never finish.
     *
     * 🔴 FIRE-AND-FORGET, never awaited (check-unraced-invokes enforces this).
     * An unraced await of a PTY-bridge call is the v1.14.3 hang class: if the
     * kill IPC's promise never delivers, the caller waits forever and only
     * quitting the app clears it. Awaiting buys nothing here anyway — as the
     * paragraph above says, the outcome arrives on the done EVENT, not on this
     * promise, so resolving immediately is both safer and more honest. Same
     * shape as every other agentKill call site (`void agentKill(execId)`).
     */
    const stopBackgroundTask = useCallback(async (taskId: string): Promise<void> => {
        if (!hasDesktopBridge()) return;
        void agentKill(taskId);
    }, []);
    const [runStatusById, setRunStatusById] = useState<Record<string, 'running' | 'awaiting'>>({});
    // 🔴 Reactive mirror of runsRef for the ACTIVE conversation: a live turn is
    // actually running (runsRef holds its controller). Distinct from isStreaming,
    // which the wait-for-background hold keeps 'running' after a turn ends while
    // its tasks/monitors finish — the pane needs this to tell "working" from
    // "waiting" (the named wait rows render only when the turn is settled; the
    // bare Working… spinner only while a turn is live). Added/removed in runTurn
    // with the SAME ownership guard as runsRef, so an older turn's finally can
    // never clear a newer turn's entry.
    const [liveTurnIds, setLiveTurnIds] = useState<ReadonlySet<string>>(() => new Set());
    // Ref mirror of runStatusById so the long-running orchestrator turn closure
    // can read the CURRENT status of sub-agents (the state it captured at closure
    // creation is stale by the time check_subagent fires). Kept in sync by an
    // effect below.
    const runStatusByIdRef = useRef(runStatusById);
    const [activeContextLength, setActiveContextLength] = useState<number | null>(null);
    // The last (model, length) pair the resolve effect below successfully
    // resolved. Lets the token gauge ride out a TRANSIENT null — when a settings
    // save that did NOT change the model re-probes Ollama (checkOllama →
    // ollamaState 'checking'), the resolve effect briefly sets
    // activeContextLength to null; without this, contextWindow(null) collapses
    // the gauge's max to DEFAULT_CONTEXT (4096) for one frame, flashing a
    // different number and going red when used > 4096. Recorded ONLY on a
    // successful resolve (with the model that was resolved), so it never holds a
    // length orphaned by a mid-flight model switch — a model change falls
    // through to the default instead of showing the prior model's window.
    const lastResolvedContextRef = useRef<ResolvedContext>({ model: null, length: null });
    // Serialized attached-file context for the gauge (the turn reads files fresh again).
    const [attachedFilePreamble, setAttachedFilePreamble] = useState('');
    // Messages submitted while a turn was running, keyed by conversation id — sent in
    // order once that conversation's turn finishes. The ref mirror is read/updated
    // synchronously in send/stop/the turn's finally so rapid submits don't race the
    // async state update; the state drives the composer's "queued" UI.
    const [queuedById, setQueuedById] = useState<Record<string, QueuedMessage[]>>({});
    // Agent-proposed follow-up tasks (propose_task) → top-right chips. Session-only.
    const [proposedTasks, setProposedTasks] = useState<ProposedTask[]>([]);
    // 🎼 Orchestrator → sub-agent registry. Maps an orchestrator conversation id
    // to its spawned SubagentRef list. Session-scoped (in-memory) like
    // proposedTasks — the parent↔child LINK itself is persisted on the
    // conversations (orchestratorId), so the bar re-links on load; this registry
    // holds the live status / summary / timing the bar nodes render. Re-derived
    // from conversations on mount (see the effect below) so a reload restores the
    // nodes for a persisted orchestrator with sub-agents.
    const [orchestratorSubagents, setOrchestratorSubagents] = useState<Record<string, SubagentRef[]>>({});
    const orchestratorSubagentsRef = useRef(orchestratorSubagents);
    // 🎼 Sub-agents the engine already sent its time-box nudge to (one per
    // sub-agent per session — see turn/subagentNudge.ts).
    const nudgedSubagentsRef = useRef<Set<string>>(new Set());
    // 🔼 Keep the ref in sync with the registry state. spawnSubagent ALSO stamps a
    // new sub-agent's node onto the ref SYNCHRONOUSLY (before the
    // setOrchestratorSubagents state update is processed by React), so the next
    // back-to-back spawn in the SAME tool-call batch reads it from the ref
    // immediately — the registry lags a render (it's React state mirrored into
    // the ref by this effect). A blind overwrite (ref = state) is SAFE here, not a
    // lost-update risk, because every synchronous stamp is ALWAYS paired with a
    // matching setOrchestratorSubagents state update, so the stamped entry is in
    // state by the time this effect runs and the overwrite preserves it. (This is
    // unlike conversationsRef / runStatusByIdRef, whose direct ref writes are NOT
    // always paired with a state update of the same content — those MERGE.)
    useEffect(() => {
        orchestratorSubagentsRef.current = orchestratorSubagents;
    }, [orchestratorSubagents]);
    // The sub-agent whose live transcript is shown in the right-side drawer view
    // (set by clicking an OrchestratorBar node). null = no sub-agent selected.
    const [selectedSubagentId, setSelectedSubagentId] = useState<string | null>(null);
    // 🎼 Per-orchestrator sub-agent model preference. When the user answers the
    // spawn prompt with "use this for the rest of the conversation", we stash the
    // choice here keyed by orchestrator id so subsequent spawn_subagent calls in
    // that chat skip the prompt and reuse it. Session-scoped.
    const subagentModelPrefRef = useRef<Record<string, { model: string; thinkLevel?: ThinkLevel }>>({});
    // 🚀 The Launch twin of the above: the terminal-agent setup card's "use this
    // CLI + model + effort for the rest of this conversation's terminal agents",
    // keyed by conversation. It is what makes ONE card per agent tolerable for a
    // batch of eight — tick it on the first card and the rest never appear.
    // Session-scoped, same as the sub-agent preference.
    const terminalSetupPrefRef = useRef<Record<string, TerminalSpawnSetup>>({});
    // 🚀 Launch wake: the settles already reported to the orchestrator, keyed by
    // launchWakeKey. Written by the wake effect AND by wait_for_terminal_agent —
    // a settle the orchestrator was handed by its own wait must not come back as
    // a wake after its turn ends (a whole model turn spent learning nothing new).
    const launchWakeSeenRef = useRef<Set<string>>(new Set());
    // 🎼 Orchestrate: when the orchestrator spawns sub-agents and they're still
    // running, we END the orchestrator's turn (instead of letting it barrel ahead)
    // and set it to 'awaiting' with a "Waiting for sub-agents…" indicator. This
    // ref records the sub-agent ids being waited on per orchestrator; an effect
    // (below) watches runStatusById and auto-resumes the orchestrator's turn with
    // their results once every one of them has finished (done/failed/stopped).
    const pendingSubagentsRef = useRef<Record<string, string[]>>({});
    // 🎼 WHO is running this engine's parks: this window + this page's epoch. Written
    // onto the orchestrator's durable `subagentWait` record when it parks, so a LATER
    // page (after a web-view restart / relaunch) can tell a park its dead predecessor
    // owned from one a live window owns. Starts as the sync best guess and is replaced
    // by the authoritative async window label at mount (the recovery effect below) —
    // long before any user turn can park. Read by the park (a mount-only closure, which
    // is exactly why it is a ref).
    const runOwnerRef = useRef<RunOwner>(currentRunOwner());
    // 🎼 Auto-restart: sub-agent conversation ids that have ALREADY been retried
    // once after a "failed to launch" (turn ended with no assistant output — no
    // tool calls, no file changes, only an empty/error/stopped placeholder). We
    // retry a fresh sub-agent's turn exactly ONCE; a second failure is left
    // 'failed' and surfaced to the orchestrator normally. Session-scoped (a retry
    // never survives a reload, and a re-spawned conversation has a NEW id anyway).
    const retriedSubagentsRef = useRef<Set<string>>(new Set());
    // 🎼 Per-orchestrator-turn spawn tracker: maps an orchestrator conversation
    // id to the set of sub-agent TASK TITLES spawned during that orchestrator's
    // CURRENT turn. Reset to empty at the START of each orchestrator turn (see
    // runTurn, gated on orchestrate mode + the conversation being the orchestrator
    // itself, not a sub-agent). Used by spawnSubagent's dedupe so a card-less
    // title match is only treated as a duplicate when the existing sub-agent was
    // spawned in THIS turn (a genuine re-issue the model made in a later tool
    // round). A still-running sub-agent from a PREVIOUS turn that merely shares a
    // title is different work — spawning fresh for the new task must NOT be
    // blocked by it. This is the fix for Bug 2: the orchestrator created a new
    // bug card, called spawn_subagent for it (often without card_id), and the
    // dedupe handed back a DIFFERENT already-running sub-agent whose title
    // happened to match — so no new sub-agent was ever launched.
    const orchestratorTurnSpawnsRef = useRef<Record<string, Set<string>>>({});
    // 🎼 Kanban card ↔ sub-agent link, so the BOARD tracks delegated work by itself.
    // The orchestrator prompt has always told the model to move a card to
    // "In Progress" before spawning and to "In Review" after reviewing, and models
    // routinely ignore it — the work lands but the board still reads as untouched,
    // which is worse than no board at all because it looks like nothing happened.
    // Prompt compliance is not a mechanism, so the engine does the moves: spawning
    // with a card_id moves that card to In Progress immediately, and the settle path
    // (the auto-resume effect) moves it to In Review when its sub-agent finishes
    // cleanly. The prompt instructions stay as a backstop for boards where the model
    // moves cards on its own. Session-scoped — the link only matters while the
    // orchestration is live.
    const subagentCardsRef = useRef<Record<string, { boardId: string; cardId: string }>>({});
    // 🧹 Worktree cleanup: sub-agent worktree paths that have finished and should
    // be cleaned up once the orchestrator's turn ends. Accumulated by the
    // auto-resume effect as each sub-agent settles; drained by the cleanup effect
    // when the orchestrator's run transitions running → done. Cleanup is SILENT
    // and automatic — no popup, no asking the user. Session-scoped.
    const completedWorktreePathsRef = useRef<Record<string, string[]>>({});
    // Snapshot of the last-seen run status of every watched sub-agent, so the
    // auto-resume effect can detect an ACTUAL transition (running/awaiting →
    // terminal) instead of re-iterating all pending sub-agents on every
    // runStatusById change — most of which are for unrelated conversations and
    // don't affect any watched sub-agent. Without this, a status flip on chat X
    // re-ran the full pending-sub-agent scan while 3 sub-agents streamed.
    const watchedSubagentStatusRef = useRef<Record<string, 'running' | 'awaiting' | 'done' | 'failed' | 'stopped'>>({});
    // ⏱️ Stuck-loop detection: per-sub-agent progress snapshots, captured every
    // SUBAGENT_STUCK_CHECK_INTERVAL_MS while sub-agents run. Keyed by the sub-agent's
    // conversation id. The detector compares each running sub-agent's CURRENT
    // snapshot to the one stored here; if they're identical the sub-agent made no
    // forward progress and is stuck in an infinite reasoning loop. Session-scoped —
    // cleared when all sub-agents finish. A re-spawned sub-agent gets a fresh id, so
    // its old snapshot is inert.
    const subagentProgressRef = useRef<Record<string, SubagentProgressSnapshot>>({});
    // ⏱️ Stuck-loop detection: the set of sub-agent ids currently being checked by the
    // detector, so two overlapping ticks never double-stop the same
    // sub-agent. An id is added when its check starts and removed when it finishes.
    const subagentStuckCheckInFlightRef = useRef<Set<string>>(new Set());
    // ⏱️ Stuck-loop detection: the set of sub-agent ids the detector is CURRENTLY
    // respawning (stop + spawnSubagent in flight). The auto-resume effect reads this
    // so it does NOT treat a stuck-respawned sub-agent's old id as "done" and resume
    // the orchestrator before the respawn lands — the respawn puts the orchestrator
    // back to 'awaiting' with the NEW id, exactly like the failed-launch auto-restart
    // path. An id is added when the respawn starts and removed once it resolves.
    // 🔴 RESPONSIBILITY FIX: the engine-level stuck respawn is retired — the
    // detector only STOPS and SURFACES now, so nothing adds to this set anymore.
    // The auto-resume gate (below) still reads it so the invariant stays safe if a
    // future engine path ever re-introduces an in-flight respawn.
    const subagentStuckRespawningRef = useRef<Set<string>>(new Set());
    // 🔁 Repair budget: how many repair rounds each task lineage has used. Keyed by
    // the ROOT sub-agent id (the original spawn a repair chain descends from), so a
    // repair_of spawn counts against the same budget as its parent. The engine
    // refuses a spawn_subagent whose repair chain has already used MAX_REPAIR_ROUNDS
    // — the orchestrator's review loop needs a ceiling, or a weak sub-agent gets
    // respawned forever. Session-scoped.
    const subagentRepairRoundsRef = useRef<Record<string, number>>({});
    // The message to show while waiting (rendered as the WorkingIndicator label).
    // Carries the orchestrator conversation id so the indicator only shows in THAT
    // conversation's transcript — not in every conversation the user views.
    const [waitingForSubagents, setWaitingForSubagents] = useState<{ orchestratorId: string; label: string } | null>(null);
    // 🎼 WHAT THE ORCHESTRATOR IS DOING AFTER THE WAIT ENDS — the fix for
    // "it takes what seems like 5 minutes and looks broken".
    //
    // The auto-resume effect below clears `waitingForSubagents` the INSTANT it
    // decides to resume, then runs MINUTES of async work in the same IIFE
    // (stuck-index recovery → checkSubagent probes → the serialized worktree
    // merges → the post-merge verify gate, which can additionally block on the
    // shared verify slot) before the orchestrator's LLM round even starts. All of
    // that used to show only the generic "Working…".
    //
    // 🔴 THIS CANNOT LIVE IN `waitingForSubagents`. The effect below (the one
    // commented "the AUTHORITATIVE source of the 'Waiting for N…' indicator")
    // DERIVES that state from runStatusById + the registry and CLEARS it whenever
    // no pending orchestrator has a running sub-agent. By the time the merges run
    // `pendingSubagentsRef.current[orchId]` is `[]`, so anything stored there is
    // clobbered on the very next render. Hence a SEPARATE state, written ONLY by
    // the resume IIFE (and always cleared by its `finally`). The labels and the
    // "exactly one indicator" precedence rule are pure helpers in
    // turn/resumePhase.ts so they are unit-tested rather than eyeballed.
    const [resumePhase, setResumePhaseState] = useState<ResumePhase | null>(null);
    // Mirror for the synchronous readers (reconcileRunStatus) that must not gain a
    // dependency on the state — see the exclusion it applies below.
    const resumePhaseRef = useRef<ResumePhase | null>(null);
    const setResumePhase = useCallback((next: ResumePhase | null) => {
        resumePhaseRef.current = next;
        setResumePhaseState(next);
    }, []);
    // Clear the phase ONLY if it still belongs to `orchestratorId`. Two
    // orchestrators can resume in overlapping IIFEs; a blind `null` would wipe the
    // other one's live phase and strand its transcript back on "Working…".
    const clearResumePhase = useCallback((orchestratorId: string) => {
        if (resumePhaseRef.current && resumePhaseRef.current.orchestratorId !== orchestratorId) return;
        resumePhaseRef.current = null;
        setResumePhaseState(null);
    }, []);
    // Normalize an orchestratorSubagents record so there is never more than ONE entry
    // per sub-agent id. If duplicate ids collide, keep the one with the most recent
    // activity (highest updatedAt/endedAt preference) and prefer 'running' over
    // 'awaiting' over terminal statuses. This prevents React batching races where
    // spawnSubagent and the re-derive effect both append the same sub-agent in one
    // tick, leaving the UI showing two nodes for the same conversation (one stopped,
    // one running).
    const dedupeSubagentRegistry = useCallback(
        (record: Record<string, SubagentRef[]>): Record<string, SubagentRef[]> => {
            const next: Record<string, SubagentRef[]> = {};
            for (const [orchId, list] of Object.entries(record)) {
                const byId = new Map<string, SubagentRef>();
                for (const entry of list) {
                    const existing = byId.get(entry.id);
                    if (!existing) {
                        byId.set(entry.id, entry);
                        continue;
                    }
                    // Prefer the entry that represents more recent / active state.
                    const rank = (s: SubagentStatus) =>
                        s === 'running' ? 4 : s === 'awaiting' ? 3 : s === 'done' ? 2 : s === 'failed' ? 1 : 0;
                    const existingRank = rank(existing.status);
                    const entryRank = rank(entry.status);
                    if (
                        entryRank > existingRank ||
                        (entryRank === existingRank && (entry.endedAt ?? entry.startedAt) > (existing.endedAt ?? existing.startedAt))
                    ) {
                        byId.set(entry.id, { ...existing, ...entry });
                    }
                }
                const deduped = Array.from(byId.values());
                if (deduped.length > 0) next[orchId] = deduped;
            }
            return next;
        },
        [],
    );
    // Worktree conflict detection: when a chat starts a turn in the main checkout
    // and other agent worktrees exist on the same repo, this is set so the UI can
    // prompt the user (create a worktree / wait / continue). The pending turn is
    // held in a deferred ref until the user resolves it.
    const queuedRef = useRef(queuedById);
    useEffect(() => {
        queuedRef.current = queuedById;
    }, [queuedById]);
    // A ref holding the engine's "delete this conversation and start a fresh
    // one" reset fn, so streamAssistantReply (declared above newChat/
    // deleteConversation) can trigger the safety reset without a temporal-dead-
    // zone reference or a dependency-array churn. Updated each render below.
    const resetConversationRef = useRef<(id: string) => void>(() => {});
    // deleteConversation is declared far below; restartPrReviewAgent (above it) reaches it here.
    const deleteConversationRef = useRef<(id: string) => Promise<void>>(async () => {});
    // 🔴 NSFW-creation ban: pending 15s delete timers, keyed by conversation id.
    // When the agent emits the NSFW-creation refusal (lib/safety.ts detectors),
    // the turn schedules a setTimeout that deletes THAT conversation from the
    // store after a 15s read window — long enough for the user to see the
    // refusal, short enough that no thread survives to be steered. The timer is
    // held in a ref (not captured state) so it survives re-renders and is
    // cleared on unmount (the cleanup effect below). Per-conversation keys mean
    // starting a NEW conversation after the refusal does NOT cancel the old
    // one's pending delete — the old conversation is still removed on schedule,
    // the new one is untouched (the task's edge-case requirement).
    const nsfwDeleteTimersRef = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map());
    // 🔴 Latest proposeTask, for the propose_task tool inside the (mount-only) loop
    // closure. proposeTask's own deps are [chat.models, activeModel, effortLevels,
    // chat.defaultEffort], so it IS recreated as those change — but the loop captured
    // the mount-time copy, which
    // stamped every agent-proposed chip with whatever model was active at APP LAUNCH
    // and derived thinkLevel from an empty model list. The user-facing "+ New task"
    // path reads the fresh callback off the returned engine object, so agent chips
    // and user chips silently disagreed. Assigned right after proposeTask is defined.
    const proposeTaskRef = useRef<(
        title: string,
        description: string,
        projectRoot: string | null,
        boardId?: string | null,
        worktree?: boolean,
        navigate?: boolean,
    ) => void>(() => {});

    const runsRef = useRef<
        Map<
            string,
            {
                abort: AbortController;
                answer?: (answer: string | null) => void;
                // 🎼 Orchestrate: resolves a paused spawn_subagent with the user's
                // chosen model + effort (or null = cancelled). Set while a
                // pendingSubagentSpawn card is up; null = use the default model.
                answerSpawn?: (choice: { model: string; thinkLevel?: ThinkLevel; useDefault: boolean } | null) => void;
                // 🚀 Launch: resolves a paused terminal-agent setup card with the
                // user's per-agent CLI + model + effort (or null = cancelled). Set
                // while a pendingTerminalSpawn card is up.
                answerTerminalSpawn?: (choice: TerminalSpawnChoice | null) => void;
            }
        >
    >(new Map());
    // 🔴 Redirect-in-flight marker for `sendQueuedNow` (the up-arrow on a queued
    // message). When the user jumps a queued message to the front, sendQueuedNow
    // aborts the current turn and immediately starts a new one on the SAME
    // conversation. The aborted turn's `finally` runs once control yields after
    // abort() and would normally clear the run status to null — which makes the
    // "Working…" indicator vanish and flips the composer's send button from Stop
    // back to idle for the gap before the new turn claims 'running'. While a
    // redirect is in flight, the old turn's finally MUST NOT clear the status:
    // the new turn owns it. sendQueuedNow adds the conversation id here (and
    // pre-sets 'running'); runTurn deletes it once it has set its OWN controller,
    // so the marker only spans the handoff. See the `ownedEntry` + redirect guard
    // in runTurn's `finally`.
    const redirectingRef = useRef<Set<string>>(new Set());
    // Cross-window run overlay for this window's DISPLAY + the remote-answer
    // emit decision: `answerActive` resolves a local run directly, but forwards a
    // REMOTE run's answer over the `question-answered` bus to its owning window.
    // Kept in a ref so the stable `answerActive` callback reads the CURRENT overlay.
    const remoteRun = useRemoteRunStatus();
    const remoteRunRef = useRef(remoteRun);
    useEffect(() => {
        remoteRunRef.current = remoteRun;
    }, [remoteRun]);
    // Resolve a cross-window `question-answered` event against our local runsRef
    // (only this window owns runs it started, so only it has the live handler).
    useQuestionAnswerListener((conversationId) => runsRef.current.get(conversationId));
    const sectionRef = useRef(section);
    const activeIdRef = useRef(activeConversationId);
    // Latest workspace state (open project/file) + autonomy, read inside in-flight
    // turns without re-creating the loop.
    const codeRef = useRef(code);
    const autonomyRef = useRef(autonomy);
    const allowedCommandsRef = useRef(allowedCommands);
    const onAddAllowedCommandRef = useRef(onAddAllowedCommand);
    const defaultModeRef = useRef(defaultMode);
    // 🔎 PR Review: the PR each chat has loaded (head SHA, commentable lines, staged
    // comments), and the real shell/worktree ports. In-memory by design: a restart
    // mid-review means re-opening the PR, which re-derives everything from GitHub.
    const prSessionsRef = useRef<Map<string, PrReviewSession>>(new Map());
    // 🔎 PR Review: chats whose review the lookup budget cut off with no briefing. The next turn ("brief me") loads
    // no PR of its own, so it is marked as a review turn from here and its report is format-checked like any other.
    const briefingOwedRef = useRef(new BriefingOwed());
    const prReviewPortsRef = useRef<ReturnType<typeof makePrReviewPorts> | null>(null);
    // Latest Kanban store + conversations, read inside in-flight turns (which resolve
    // attached boards live and act on the board) without re-creating the loop.
    const kanbanRef = useRef(kanban);
    const conversationsRef = useRef(conversations);
    // 🔴 Latest `chat` props, for the SAME reason as every ref above — and this one
    // is load-bearing, not a nicety. streamAssistantReply is memoized on
    // [patchMessage, setRunStatus, updateConversation], all three of which are
    // `useCallback(…, [])`-stable, so the loop closure is created ONCE on mount and
    // never again. Reading `chat.*` directly from that closure therefore pins the
    // MOUNT-TIME props forever, and `chat.models` is `[]` at mount (App.tsx loads
    // models asynchronously). That silently broke:
    //   • the spawn_subagent picker card, whose effort levels come from
    //     chat.models.find(...) — always undefined, so a LOCAL thinking model got
    //     `orchThinking: false` and the card rendered NO effort selector at all;
    //   • Settings → "always use the orchestrator model", which a live engine never
    //     observed being toggled;
    //   • chat.defaultEffort, frozen at whatever it was on launch.
    // Do NOT "fix" this by adding `chat` to the loop's dep array: that would rebuild
    // streamAssistantReply every time the model list refreshes, mid-stream. A ref is
    // both correct and cheaper.
    const chatRef = useRef(chat);
    useEffect(() => {
        chatRef.current = chat;
    }, [chat]);
    // 🚀 The Launch runtime, read live for exactly the same reason: its identity
    // changes on every terminal-status tick (the hook returns a memo keyed on a
    // revision counter), and the turn loop is built once. A captured value would
    // freeze the agent registry at mount, when it is always empty.
    const launchRef = useRef(launch);
    useEffect(() => {
        launchRef.current = launch;
    }, [launch]);
    // 🚀 Reactive mirror for the sidebar's running dot: which conversations have
    // at least one terminal agent not yet settled. The agents live in the Launch
    // runtime (owned at the app root) — NOT in runStatusById, which tracks Code
    // sub-agent conversations only — so a Launch chat with three CLIs streaming
    // in the terminals panel showed the sidebar's idle dot. Derived from
    // agentsByConversation (React state the runtime publishes after every status
    // change), so the sidebar re-renders exactly when an agent's status changes.
    const launchWorkingByConversation = useMemo(() => {
        if (!launch) return EMPTY_WORKING_MAP;
        const next: Record<string, true> = {};
        for (const [conversationId, agents] of Object.entries(launch.agentsByConversation)) {
            if (agents.some((agent) => !isTerminalAgentSettled(agent.status))) next[conversationId] = true;
        }
        return next;
    }, [launch]);
    // 🚀 The other half of the sidebar's running dot: background commands. A turn
    // that ends while its background task keeps running (a CI wait, a monitor, a
    // long build) parks the conversation in the engine's idle state — the
    // "Background work" chip still shows the RUNNING badge, but the sidebar dot
    // went dark and nothing said the session was alive. The registry stamps each
    // task with its owning conversationId, so mirror "any RUNNING task" per
    // conversation, derived from the SAME render-safe snapshot the
    // BackgroundTasksBar renders from — one subscription, no new wake paths.
    const backgroundWorkingByConversation = useMemo(() => {
        if (backgroundTaskList.length === 0) return EMPTY_WORKING_MAP;
        const next: Record<string, true> = {};
        for (const task of backgroundTaskList) {
            if (task.status === 'running') next[task.conversationId] = true;
        }
        return next;
    }, [backgroundTaskList]);
    useEffect(() => {
        sectionRef.current = section;
    }, [section]);
    useEffect(() => {
        activeIdRef.current = activeConversationId;
    }, [activeConversationId]);
    useEffect(() => {
        codeRef.current = code;
    }, [code]);
    useEffect(() => {
        autonomyRef.current = autonomy;
    }, [autonomy]);
    useEffect(() => {
        allowedCommandsRef.current = allowedCommands;
    }, [allowedCommands]);
    useEffect(() => {
        onAddAllowedCommandRef.current = onAddAllowedCommand;
    }, [onAddAllowedCommand]);
    useEffect(() => {
        defaultModeRef.current = defaultMode;
    }, [defaultMode]);
    useEffect(() => {
        kanbanRef.current = kanban;
    }, [kanban]);
    // Keep conversationsRef in sync with the conversations state. Direct ref-seeds
    // (startAutomationRun, createWorktree) add conversations or stamp worktree paths
    // synchronously, BEFORE the setConversations state update is processed by React.
    // A blind overwrite (ref = state) can lose those seeded entries if the effect
    // fires before the state catches up — causing runTurn to not find the sub-agent's
    // conversation or to see a pre-worktree version. Merge instead: start from the
    // ref (preserving seeded-only entries), then overlay state versions (which are
    // authoritative for conversations React has already processed). If a conversation
    // is in BOTH, the state version wins (it's the committed, re-rendered object).
    useEffect(() => {
        const stateById = new Map(conversations.map((c) => [c.id, c]));
        const merged: CodeConversation[] = conversationsRef.current
            .filter((c) => !stateById.has(c.id)) // ref-only — keep the seeded version
            .concat(conversations); // state versions (authoritative)
        // Preserve state ordering (newest-first) for conversations in state, with
        // ref-only entries appended at the end (they'll be ordered once they flush).
        conversationsRef.current = merged;
    }, [conversations]);

    const setRunStatus = useCallback((id: string, status: 'running' | 'awaiting' | null) => {
        // 🔼 Update the ref SYNCHRONOUSLY (before the state updater), not inside it.
        // React 18 does not guarantee that functional updaters run immediately — they
        // are deferred to the next render / microtask. The orchestrator's long-running
        // turn closure reads runStatusByIdRef.current (not the state) to check whether
        // sub-agents are running, and the spawnSubagent → runTurn path can call
        // setRunStatus and then read the ref without an intervening yield (when
        // worktree creation is skipped). If the ref update is deferred inside the
        // updater, the ref is stale at read time — the orchestrator doesn't see the
        // just-spawned sub-agent as 'running', the post-tool-round pendingIds check
        // misses it, and the orchestrator ends its turn without waiting for it. The
        // sub-agent's runTurn was launched (fire-and-forget) but no one is waiting for
        // it, so it may run and finish without the orchestrator ever collecting its
        // results — or the sub-agent's conversation is pruned before it produces
        // anything. Reading the CURRENT ref (not stale state) and writing it directly
        // here ensures the ref is always current the instant setRunStatus is called.
        if (status === null) {
            if (!(id in runStatusByIdRef.current)) {
                // No change — still queue the state update for UI consistency, but
                // don't touch the ref (it's already correct).
                setRunStatusById((prev) => (id in prev ? Object.fromEntries(Object.entries(prev).filter(([k]) => k !== id)) : prev));
                return;
            }
            const next = { ...runStatusByIdRef.current };
            delete next[id];
            runStatusByIdRef.current = next;
            setRunStatusById(next);
            return;
        }
        if (runStatusByIdRef.current[id] === status) {
            // No change — skip the state update entirely (React would bail out too).
            return;
        }
        const next = { ...runStatusByIdRef.current, [id]: status };
        runStatusByIdRef.current = next;
        setRunStatusById(next);
    }, []);

    // Keep runStatusByIdRef in sync with runStatusById state. setRunStatus already
    // updates the ref synchronously, so this effect is a backstop that catches any
    // state changes from other paths. It MERGES state into the ref (state is the
    // source of truth for keys that were cleared) rather than blindly overwriting,
    // so a synchronous ref update that hasn't flushed to state yet is not lost.
    useEffect(() => {
        runStatusByIdRef.current = { ...runStatusByIdRef.current, ...runStatusById };
    }, [runStatusById]);

    // 🎼 Live-update the "Waiting for N sub-agents…" count as each sub-agent
    // finishes. The count is set once when the orchestrator enters waiting mode,
    // but without this effect it never drops as sub-agents complete one by one.
    // Iterate EVERY pending orchestrator (not just the first) and recompute the
    // still-running count from runStatusById on each status change.
    //
    // A sub-agent in 'awaiting' state is treated as DONE — sub-agents run in the
    // background with no user to answer a question or approve a command, so an
    // 'awaiting' sub-agent is stuck and should not block the count (or the
    // auto-resume). The ask_question / approveCommand dispatchers auto-answer /
    // auto-deny for sub-agents, but this is a defensive backstop in case a new
    // pause path is added later.
    //
    // 🔴 This effect is the AUTHORITATIVE source of the "Waiting for N…" indicator.
    // It derives the label purely from runStatusById (the live per-conversation
    // status map), counting only sub-agents whose status is 'running'. When NO
    // pending orchestrator has any running sub-agent, it CLEARS
    // waitingForSubagents — it does NOT defer that to the auto-resume effect. The
    // auto-resume effect (below) has several gates (anyWatchedChanged, allDone, an
    // intermission guard) that can prevent it from running on a given cycle, and
    // if every gate fails the old code left waitingForSubagents stale forever:
    // the orchestrator had already been resumed (its turn fired with the
    // "All N sub-agents have finished…" signal and the worktree auto-merged) but
    // the UI still showed "Waiting for N sub-agents…" because nothing ever set
    // the state back to null. Clearing it here — from the same runStatusById the
    // auto-resume effect watches, in the same render cycle — makes the indicator
    // always match the number of sub-agents that are actually still running.
    useEffect(() => {
        const pending = pendingSubagentsRef.current;
        let nextOrchId: string | null = null;
        let nextLabel: string | null = null;
        for (const [orchId, subIds] of Object.entries(pending)) {
            if (!subIds || subIds.length === 0) continue;
            // A sub-agent counts as "still running" only if its live run-status is
            // 'running' AND its registry entry is not already in a terminal state
            // (stopped / failed / done). The registry is updated SYNCHRONOUSLY by
            // stopSubagent (which stamps 'stopped' the instant the user clicks Stop)
            // and by checkSubagent (which stamps 'done'/'failed' when a sub-agent
            // settles), while runStatusById only flips when the aborted turn's finally
            // block runs — which is async and can lag by a full tool-round. Without
            // this registry check, the count stayed stuck at the old value between
            // the stopSubagent call and the finally's setRunStatus(null), so the UI
            // kept showing "Waiting for N sub-agents…" for a sub-agent that was
            // already stopped. Treating any registry-terminal sub-agent as not
            // running makes the indicator reflect the stop the instant it happens.
            const registry = orchestratorSubagents[orchId] ?? [];
            const stillRunning = subIds.filter((id) => {
                if (runStatusById[id] !== 'running') return false;
                const regEntry = registry.find((entry) => entry.id === id);
                if (regEntry && (regEntry.status === 'stopped' || regEntry.status === 'failed' || regEntry.status === 'done')) {
                    return false;
                }
                return true;
            });
            if (stillRunning.length === 0) {
                // All of this orchestrator's sub-agents are done. The auto-resume
                // effect will (or already did) fire the resume turn + merges; but
                // it may be gated out this cycle (anyWatchedChanged / intermission),
                // so don't rely on it to clear the indicator. Just don't surface a
                // label for this orchestrator — if no other orchestrator has
                // running sub-agents either, we clear waitingForSubagents below.
                continue;
            }
            const label = `Waiting for ${stillRunning.length} sub-agent${stillRunning.length > 1 ? 's' : ''}…`;
            // Track the label for the (common) single-orchestrator case. If there
            // are multiple waiting orchestrators, the last one wins for the shared
            // indicator — an acceptable approximation (the bar shows per-orchestrator
            // nodes anyway).
            nextOrchId = orchId;
            nextLabel = label;
        }
        if (nextOrchId !== null && nextLabel !== null) {
            // At least one orchestrator still has running sub-agents — show its
            // count. This may UPDATE an existing label (e.g. 3 → 2 → 1) as
            // sub-agents finish one by one.
            setWaitingForSubagents({ orchestratorId: nextOrchId, label: nextLabel });
        } else {
            // No pending orchestrator has any running sub-agent. Clear the
            // indicator so the UI stops showing "Waiting for N sub-agents…". The
            // auto-resume effect handles the actual resume (firing the
            // orchestrator's turn with the results + merges); this only fixes the
            // indicator, which must not outlive the wait it describes. Without this
            // clear, a gated-out auto-resume cycle left the indicator stuck on the
            // old count even after every sub-agent was done and merged.
            setWaitingForSubagents(null);
        }
        // 🔴 Also depend on orchestratorSubagents (the registry state). The
        // auto-resume effect settles each sub-agent's status via checkSubagent,
        // which calls setOrchestratorSubagents — a registry state change, NOT a
        // runStatusById change. If the orchestrator was already 'running' (parked),
        // the resume's setRunStatus(orchId,'running') is a no-op, so runStatusById
        // never changes and this effect would NOT re-run to clear the indicator
        // after pendingSubagentsRef was emptied. Watching the registry too makes the
        // indicator re-derive the instant the auto-resume settles a sub-agent as
        // done/failed/stopped — guaranteeing the "Waiting for N…" count always
        // reflects sub-agents that are genuinely still running, even when the
        // authoritative run-status map itself doesn't tick.
    }, [runStatusById, orchestratorSubagents]);

    // True while ANY conversation is actively streaming (not just the one on screen —
    // Code runs turns in the background). Gates the throttled localStorage write below.
    const anyRunning = useMemo(
        () => Object.values(runStatusById).some((status) => status === 'running'),
        [runStatusById],
    );
    // SQLite is the durable authority. The domain saver diffs by object identity and
    // upserts ONLY changed conversations (a streamed token re-writes one row, never the
    // store), coalesced to ~1/sec while a turn streams and immediate the moment none is.
    // A crash mid-stream loses at most the in-progress partial message, never a
    // completed turn. Unloaded sidebar stubs are meta-patched, never upserted whole.
    useDbPersist(STORAGE_DOMAIN, conversations, anyRunning, saveConversationsLocal);
    // Receive cross-window writes (Phase 4 ②): fold in another window's changes,
    // skipping any conversation this window is actively streaming.
    // 🔴 isLocallyHot reads the REF, not runStatusById state. A reconcile replaces this
    // window's copy of a conversation with the row from SQLite, and the row for a chat
    // whose turn is mid-flight is stale by definition (its writes are still coalescing
    // in the throttle) — so a reconcile that lands on a running turn wipes the live
    // transcript. `runStatusById` state lags the spawn by a render, which is precisely
    // the window a just-spawned sub-agent lives in, so the state read left brand-new
    // sub-agents unprotected. setRunStatus writes the ref synchronously, so the ref is
    // hot from the instant the sub-agent is marked running.
    useDomainSync(STORAGE_DOMAIN, setConversations, {
        lazy: true,
        isLocallyHot: (id) => Boolean(runStatusByIdRef.current[id]),
    });

    const activeConversation = useMemo(
        () => conversations.find((conversation) => conversation.id === activeConversationId) ?? null,
        [conversations, activeConversationId],
    );

    const activeModel = activeConversation?.model ?? chat.modelName;

    const activeModelInfo = useMemo(
        () => chat.models.find((model) => model.name === activeModel),
        [chat.models, activeModel],
    );
    const thinkingSupported = (activeModelInfo?.capabilities?.includes('thinking') ?? false) || isCloudModelName(activeModel) || isCustomModelName(activeModel);
    const toolsSupported = (activeModelInfo?.capabilities?.includes('tools') ?? false) || isCloudModelName(activeModel) || isCustomModelName(activeModel);
    // Effort levels the active thinking model accepts — derived from its family
    // via /api/show (see getModelInfo / thinkLevelsFor). Empty for non-thinking
    // models, so the composer hides the effort selector.
    const effortLevels = useMemo<ThinkLevel[]>(
        () => (thinkingSupported ? (activeModelInfo?.thinkLevels ?? ['low', 'medium', 'high', 'max']) : []),
        [thinkingSupported, activeModelInfo],
    );
    // The per-conversation effort choice, falling back to the app-wide default
    // effort setting (and finally the model's derived default) so there is always a
    // selection when the model can think. The Settings default wins over the
    // model's default so a newly selected model uses the user's preference.
    const activeThinkLevel = activeConversation?.thinkLevel
        ?? chat.defaultEffort
        ?? activeModelInfo?.thinkDefault;

    useEffect(() => {
        if (activeConversationId && conversations.some((conversation) => conversation.id === activeConversationId)) {
            return;
        }
        setActiveConversationId(conversations[0]?.id ?? null);
    }, [activeConversationId, conversations]);

    // Keep at most one empty chat — the active one. Lazy sidebar STUBS are exempt:
    // their messages array is empty because it lives in SQLite, not because the
    // chat is blank — pruning them would mass-delete every unopened conversation.
    // 🔼 Sub-agent conversations (orchestratorId set) are ALSO exempt: a freshly
    // spawned sub-agent has messages: [] until its runTurn adds the user + assistant
    // messages, and it is never the active conversation (the orchestrator is). Without
    // this exemption, if activeConversationId changes between the spawn and the turn
    // (e.g. the user clicks another chat, or the activation effect fires), this effect
    // prunes the sub-agent from state — then runTurn's updateConversation is a no-op
    // (the conversation no longer exists in state), messages are never added, and the
    // sub-agent shows "hasn't produced anything yet" forever. This was the root cause
    // of the parallel-spawn silent-failure bug.
    useEffect(() => {
        setConversations((prev) => {
            const pruned = prev.filter(
                (conversation) =>
                    conversation.messages.length > 0 ||
                    conversation.messagesLoaded === false ||
                    conversation.id === activeConversationId ||
                    // Orchestrate children and parallel PR reviewers belong to
                    // their parent workspace, not the blank-chat lifecycle.
                    !!conversation.orchestratorId ||
                    !!conversation.prReviewParentId ||
                    !!conversation.prReviewBatch,
            );
            return pruned.length === prev.length ? prev : pruned;
        });
    }, [activeConversationId]);

    // ── Lazy loading ─────────────────────────────────────────────────────────
    // Hydrate a stub conversation: fetch its messages from SQLite and merge them
    // into state. Returns the loaded messages so a caller about to run a turn can
    // use them WITHOUT waiting for the re-render (the setState is async). The
    // in-updater merge keeps any message that raced in while the fetch was in
    // flight ([...db, ...local]); a stub's local messages are normally [].
    // Concurrent callers share ONE read (loadsInFlightRef) and one returned array.
    const ensureLoaded = useCallback((conversationId: string): Promise<ChatMessage[]> => {
        const current = conversationsRef.current.find((conversation) => conversation.id === conversationId);
        if (!current || current.messagesLoaded !== false) {
            loadsInFlightRef.current.delete(conversationId);
            return Promise.resolve(current?.messages ?? []);
        }
        const inFlight = loadsInFlightRef.current.get(conversationId);
        if (inFlight) return inFlight;
        const load = (async (): Promise<ChatMessage[]> => {
            const full = await loadFullItem<CodeConversation>(STORAGE_DOMAIN, conversationId);
            if (!full) {
                // 🔴 A FAILED READ MUST NEVER LOOK LIKE AN EMPTY CHAT. If the row is known to hold
                // messages (the stub's `messageCount` comes from its meta), flipping it to "loaded"
                // with `messages: []` would make the saver's very next diff read as "this chat now
                // has zero messages" — `db_upsert_messages(total: 0)` — and Rust would DELETE every
                // stored row, with no user action at all. So leave it a stub (the saver patches
                // stubs by meta only; nothing on disk is touched) and let the open flow retry.
                loadsInFlightRef.current.delete(conversationId); // a failed read is retryable: never replay it to a later caller
                if ((current.messageCount ?? 0) > 0) {
                    loadFailedRef.current.add(conversationId);
                    console.error(
                        `[chatoss] could not read the ${current.messageCount} messages of ${STORAGE_DOMAIN}/${conversationId} — ` +
                            `leaving the chat unloaded so nothing on disk is touched; it will be retried.`,
                    );
                    return current.messages;
                }
                // Row missing / genuinely empty (or off-desktop): treat the stub as loaded-empty so
                // we don't refetch forever. An earlier failed read may have flagged this chat (its
                // `messageCount` was > 0 back then, e.g. before another window emptied it): clear the
                // flag, or `send` would refuse a healthy empty chat for good.
                loadFailedRef.current.delete(conversationId);
                setConversations((prev) =>
                    prev.map((conversation) =>
                        conversation.id === conversationId && conversation.messagesLoaded === false
                            ? { ...conversation, messagesLoaded: true }
                            : conversation,
                    ),
                );
                return current.messages;
            }
            loadFailedRef.current.delete(conversationId);
            // Strip dead run-state (interrupted approvals/questions) from the hydrated
            // messages — the awaiting turn died with the previous process, so its cards
            // would be unclickable (same reason storage.load() sanitizes the preload).
            const loadedMessages = stripRunState(full.messages);
            setConversations((prev) =>
                prev.map((conversation) => {
                    if (conversation.id !== conversationId || conversation.messagesLoaded !== false) return conversation;
                    // Remember exactly what was read: the layout effect below hands the saver this as its
                    // baseline ONLY if the conversation in state still holds precisely these messages.
                    // Recorded HERE, by the call whose hydration is actually applied (this is idempotent,
                    // so a StrictMode double-run of the updater is harmless).
                    hydratedFromDiskRef.current.set(conversationId, loadedMessages);
                    return { ...conversation, messages: [...loadedMessages, ...conversation.messages], messagesLoaded: true };
                }),
            );
            // The real transcript has landed — the display-only tail has done its job.
            setTailPreviews((prev) => {
                if (!(conversationId in prev)) return prev;
                const { [conversationId]: _dropped, ...rest } = prev;
                return rest;
            });
            return [...loadedMessages, ...current.messages];
        })();
        // The settled promise is KEPT until the hydration has committed (the layout effect below
        // removes it): `conversationsRef` only catches up after React commits, so a caller that
        // arrives between "the read resolved" and "the ref shows the chat loaded" would see the
        // stale stub and start a SECOND read. A rejection must not be replayed to later callers.
        load.catch(() => loadsInFlightRef.current.delete(conversationId));
        loadsInFlightRef.current.set(conversationId, load);
        return load;
    }, []);
    const ensureLoadedRef = useRef(ensureLoaded);
    ensureLoadedRef.current = ensureLoaded;

    // 🔴 OPENING a conversation = its TAIL first, then the whole transcript.
    //
    // The tail (the newest few messages, a handful of rows) goes into `tailPreviews` and
    // the pane paints it at once; THEN the full read runs as it always did, in the
    // background, and swaps the real transcript in. A long chat used to show nothing until
    // every message had been read, parsed and mounted — seconds, with the window frozen —
    // so the user waited for history they had not asked to see yet. `send`, edit, compaction
    // and every other path that needs the HISTORY still `await ensureLoaded(...)` and so
    // still see all of it: the tail is for the eyes only (see `tailPreviews`).
    const openConversation = useCallback(async (conversationId: string): Promise<void> => {
        const stubbed = () =>
            conversationsRef.current.some(
                (conversation) => conversation.id === conversationId && conversation.messagesLoaded === false,
            );
        if (!stubbed()) return;
        if (!tailPreviewsRef.current[conversationId]) {
            const tailRead = loadTailItem(STORAGE_DOMAIN, conversationId).then((tail) => {
                // Only a conversation that is STILL a stub may be previewed: if the full read
                // beat this (or the chat was deleted), the real messages already own the pane.
                if (!tail || !stubbed()) return;
                setTailPreviews((prev) => (prev[conversationId] ? prev : { ...prev, [conversationId]: sanitizeTail(tail) }));
            });
            await Promise.race([tailRead, new Promise<void>((resolve) => window.setTimeout(resolve, TAIL_WAIT_MS))]);
        }
        // The full read — retried when it FAILS (a transient IPC / db-lock hiccup): the chat stays a
        // stub meanwhile (see ensureLoaded), so a retry is the only way it ever opens.
        for (let attempt = 0; attempt < OPEN_READ_ATTEMPTS; attempt += 1) {
            await ensureLoadedRef.current(conversationId);
            if (!loadFailedRef.current.has(conversationId)) return;
            if (attempt === OPEN_READ_ATTEMPTS - 1) break;
            await new Promise<void>((resolve) => window.setTimeout(resolve, OPEN_READ_RETRY_MS * (attempt + 1)));
            if (activeIdRef.current !== conversationId) return; // the user moved on; a later open retries
        }
    }, []);
    const openConversationRef = useRef(openConversation);
    openConversationRef.current = openConversation;
    useEffect(() => {
        // Only the conversation on screen keeps a preview: switching away drops the rest
        // (the full read of the one left behind still lands and hydrates it as before).
        setTailPreviews((prev) => {
            const kept = Object.keys(prev).filter((id) => id === activeConversationId);
            return kept.length === Object.keys(prev).length ? prev : Object.fromEntries(kept.map((id) => [id, prev[id]]));
        });
        if (activeConversationId) void openConversationRef.current(activeConversationId);
    }, [activeConversationId]);
    // 🔴 A conversation that has just been READ from disk must not be WRITTEN straight back.
    // The saver diffs each conversation against the last object it persisted; for a stub that
    // is the stub itself (`messages: []`), so the first save after hydration saw "600 new
    // messages" and re-uploaded the ENTIRE transcript — a 20MB JSON.stringify on the main
    // thread, a 20MB invoke, and a re-parse + row-by-row compare in Rust — every time a long
    // chat was opened (and, once boot stopped hydrating the newest chat, on every launch).
    // The messages that were read ARE what is stored — so they belong in the baseline (see
    // rebaseHydratedEntry for why the META must stay "as last persisted"). But ONLY when the
    // conversation still holds precisely the messages that were read (same objects, same order): a
    // message that raced in beside the read, or an edit that landed before this commit, makes the
    // object differ from disk, and the saver must still see that difference. A layout effect: it
    // must land before the saver's passive effect of the SAME commit.
    useLayoutEffect(() => {
        // 🔴 A read that OUTLIVED its chat leaves nothing to commit, so nothing above would ever drop
        // its settled promise. A chat deleted (here, or in another window) while its read was in
        // flight and later re-inserted as a stub would then be handed that stale promise by every
        // `ensureLoaded`: no new read, no hydration applied, and the pane waiting on "Loading this
        // conversation…" until a reload. So an in-flight entry whose chat is gone — or is no longer a
        // stub — is dropped here. (Only while a read is in flight: the common commit does no work.)
        if (loadsInFlightRef.current.size > 0) {
            for (const id of [...loadsInFlightRef.current.keys()]) {
                const entry = conversations.find((conversation) => conversation.id === id);
                if (!entry || entry.messagesLoaded !== false) loadsInFlightRef.current.delete(id);
            }
        }
        const pending = hydratedFromDiskRef.current;
        if (pending.size === 0) return;
        for (const [id, read] of pending) {
            const conversation = conversations.find((entry) => entry.id === id);
            if (!conversation) {
                pending.delete(id); // deleted before it ever committed — nothing to rebase
                continue;
            }
            if (conversation.messagesLoaded === false) continue; // the hydration has not committed yet
            pending.delete(id);
            loadsInFlightRef.current.delete(id); // committed — `conversationsRef` will say "loaded" from here on
            const same =
                conversation.messages.length === read.length &&
                conversation.messages.every((message, index) => message === read[index]);
            if (same) rebaseHydratedEntry(STORAGE_DOMAIN, conversation);
        }
    }, [conversations, STORAGE_DOMAIN]);
    // Handed to the pane ONLY while the active conversation is still a stub — the moment it
    // is loaded the pane must render `activeConversation.messages` and nothing else.
    const activeTailPreview =
        activeConversation && activeConversation.messagesLoaded === false
            ? (tailPreviews[activeConversation.id] ?? null)
            : null;

    // 🔴 Keep the open workspace in LOCKSTEP with the active chat's project.
    // Selecting a chat that belongs to another project re-roots the whole session —
    // footer project selector, branch picker, file tree, terminal, and the Rust
    // confinement root all follow via openProject. Without this, the composer
    // footer shows one project while the chat (and its tools, per runTurn's
    // conversation-first root) acts on another — the split-brain behind the
    // "Access denied … resolves outside the open project folder" reports. A chat
    // with no project of its own (root null) leaves the open folder alone.
    //
    // Also keep the session's workingRoot in sync with the active chat's worktree:
    // when a chat is isolated in its own worktree, the file tree + editor must
    // show THAT folder (not the main checkout) so agent edits reflect live and
    // manual saves land in the right tree. projectRoot (grouping) is unchanged.
    useEffect(() => {
        // 🔴 A non-coding surface owns no project session and must not drive one.
        // Every engine in this app is mounted at the app root and stays mounted,
        // so the Connect engine is live while the user is looking at Code — and
        // without this guard, clicking a Connect chat (projectRoot null) would
        // call setWorkingRoot(null) and blank the Code section's file tree.
        if (!codingSurface) return;
        const root = activeConversation?.projectRoot;
        if (root && root !== codeRef.current.projectRoot) codeRef.current.openProject(root);
        codeRef.current.setWorkingRoot(activeConversation?.worktreePath ?? activeConversation?.projectRoot ?? null);
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [codingSurface, activeConversation?.id, activeConversation?.projectRoot, activeConversation?.worktreePath]);

    // Also re-resolve when the active model becomes INSTALLED: the no-models
    // screen's one-click download (and the picker's "Default model · not
    // installed · Pull" row) pulls the ACTIVE model, so neither activeModel nor
    // ollamaState changes — without this the gauge kept the pre-install null
    // (DEFAULT_CONTEXT 4096, red at 100%+) until the next model switch. (The turn
    // itself always re-resolves at send; this is the gauge.)
    const activeModelInstalled = !!activeModelInfo;
    useEffect(() => {
        if (!activeModel) {
            setActiveContextLength(null);
            return;
        }
        // Cloud/custom models resolve their window from the catalog and don't need
        // the daemon; only LOCAL models require Ollama online for /api/show.
        if (!contextIndependentOfOllama(activeModel) && chat.ollamaState !== 'online') {
            setActiveContextLength(null);
            return;
        }
        let cancelled = false;
        resolveModelContextLength(activeModel)
            .then((length) => {
                if (!cancelled) {
                    setActiveContextLength(length);
                    // Record the pair so the gauge can reuse this length during a
                    // later transient null for the SAME model (settings save that
                    // didn't change the model). Paired with the setActiveContextLength
                    // above, so the ref and state stay consistent.
                    lastResolvedContextRef.current = { model: activeModel, length };
                }
            })
            .catch(() => {
                if (!cancelled) setActiveContextLength(null);
            });
        return () => {
            cancelled = true;
        };
    }, [activeModel, chat.ollamaState, activeModelInstalled]);

    // Read attached project files for the gauge whenever the active chat's file set
    // changes. (The turn reads them fresh again at send — this only keeps the gauge honest.)
    useEffect(() => {
        const paths = activeConversation?.attachedFilePaths ?? [];
        if (paths.length === 0) {
            setAttachedFilePreamble('');
            return;
        }
        let cancelled = false;
        readAttachedFiles(paths)
            .then((files) => {
                if (!cancelled) setAttachedFilePreamble(buildFilePreamble(files));
            })
            .catch(() => {
                if (!cancelled) setAttachedFilePreamble('');
            });
        return () => {
            cancelled = true;
        };
    }, [activeConversation?.attachedFilePaths]);

    // Live MCP tool definitions (the Connect app). assembleCodeTools spreads
    // mcpToolDefinitions() into the advertised surface, and this subscription
    // makes the gauge memo below reprice the INSTANT a server is toggled on/off
    // in the gauge popover (setMcpEnabled) or connects/drops — the same pattern
    // as App.tsx / useKanbanChat / useModelsChat / useConnectChat. The value is
    // a reactivity trigger only: the memo still assembles through
    // assembleCodeTools(), so the request, the pre-send budget check, and the
    // gauge keep pricing the SAME schemas (the invariant in lib/context.ts).
    const mcpTools = useMcpTools();

    // Context-window gauge: prices the NEXT REQUEST exactly as runTurn will build
    // it — system prompt + project context + attachments + the compaction summary
    // in place of the messages it covers + the AGED replayTurns tool exchanges +
    // the advertised tool schemas. Never the display transcript (whose short "⚙"
    // lines wildly under-count the replayed file dumps — the "gauge said 50k, the
    // provider counted 270k" bug). Also computes the per-category breakdown for
    // the clickable gauge popover.
    const tokenUsage = useMemo(() => {
        // Mirror runTurn: the estimate must price the CONVERSATION's project (the
        // root the next request will actually carry), falling back to the open one.
        const gaugeRoot = codingSurface ? (activeConversation?.projectRoot ?? code.projectRoot) : null;
        const gaugeWorkingRoot = activeConversation?.worktreePath ?? gaugeRoot;
        // 🔧 Remix offers no Orchestrate/Launch (the remix engine has neither
        // runtime): a stored delegating mode runs — and is priced — as Agent.
        const storedMode = activeConversation?.mode ?? defaultMode;
        const mode = isRemix ? coerceRemixMode(storedMode) : storedMode;
        const projectContext = serializeProject(gaugeWorkingRoot, code.openFile, [], {
            gitBranch: activeConversation?.worktreePath ? (activeConversation.worktreeBranch ?? null) : code.gitBranch,
            readOnly: isReadOnlyMode(mode),
            reviewOnly: isPrReviewMode(mode),
            rightSidebarOpen: code.rightSidebarOpen,
            // The cached MEMORY.md (if read this session) so the gauge prices
            // the same context the next turn will actually carry.
            memory: gaugeWorkingRoot ? memoryCacheRef.current.get(gaugeWorkingRoot) : null,
        });
        const attachedBoards = (activeConversation?.attachedBoardIds ?? [])
            .map((id) => kanban.boards.find((board) => board.id === id))
            .filter((board): board is KanbanBoard => Boolean(board));
        const boardPreamble = buildMentionPreamble(
            attachedBoards.map((board) => ({ id: board.id, name: board.name })),
            kanban.boards,
        );
        // Mirror runTurn: the surface's own answer when it has one, else board CRUD
        // only for a board @-attached to this conversation.
        const attachedBoardId =
            surfaceBoardId !== undefined ? surfaceBoardId : (attachedBoards[0]?.id ?? null);
        const contextFilePreamble = buildFilePreamble(activeConversation?.attachedContextFiles ?? []);
        // A migrated surface can attach things this engine has no concept of —
        // see SurfacePrompt.extraPreamble. Appended, never substituted.
        const contextPreamble = [boardPreamble, attachedFilePreamble, contextFilePreamble, surfacePrompt?.extraPreamble]
            .filter(Boolean)
            .join('\n\n');
        // The web flags the next request will carry, computed HERE so a surface
        // prompt is priced with the same hints runTurn appends. (The Code branch
        // below has never passed them — its gauge under-counts WEB_SEARCH_HINT by
        // a few dozen tokens. Left alone deliberately: matching it is a separate
        // fix, and quietly changing Code's gauge is not this migration's business.)
        const gaugeIsCloud = isCloudModelName(activeModel);
        const gaugePaidCloud = isPaidCloudUser(chat.cloudSignedIn, chat.cloudGate);
        const gaugeWebToggle = chat.webSearchEnabled && (gaugeIsCloud || chat.webSearchAvailable);
        const gaugeWebOn = toolsSupported && (gaugePaidCloud || gaugeWebToggle);
        // A surface (Connect, Models, …) brings its OWN system prompt and its own
        // live context block; only Code/Create build the repo-agent prompt.
        const systemContent = surfacePrompt
            ? surfacePrompt.build({
                  systemPrompt: chat.systemPrompt,
                  context: surfacePrompt.context,
                  toolsEnabled: toolsSupported,
                  contextPreamble,
                  webSearch: gaugeWebOn,
                  webBackground: gaugePaidCloud && !gaugeWebToggle,
              })
            : buildCodeSystemContent(chat.systemPrompt, projectContext, toolsSupported, contextPreamble, {
            boardInFocus: attachedBoardId !== null,
            mode,
            otherProjects: code.recentProjects.filter((path) => path !== gaugeRoot),
            attachedProjects: (activeConversation?.attachedProjectRoots ?? []).filter(
                (path) => path !== gaugeRoot,
            ),
            isCreate,
            isRemix,
            subagent: Boolean(activeConversation?.orchestratorId),
            // 🔴 The gauge must price the SAME system content the request builds.
            // In Launch mode that includes the live terminal snapshot, which grows
            // with every agent — leaving it out is exactly the class of omission
            // that made the gauge under-report tool definitions (see lib/context.ts).
            launchSnapshot:
                mode === 'launch' && activeConversation ? launch?.snapshot(activeConversation.id) : undefined,
            launchAutoApproveAll: chat.launchAutoApproveAll === true,
            // The gauge prices the same prompt the request builds, user rules included.
            prReviewRules: chat.prReviewExtraRules,
              });

        // History exactly as the request replays it: compaction first, aging second.
        const messages = activeConversation?.messages ?? [];
        const compaction = activeConversation?.compaction;
        const resolved = resolveCompaction(messages, compaction);
        const replayed = resolved ? messages.slice(resolved.fromIndex) : messages;
        const historyTurns = buildHistoryTurns(replayed, { ...AGE_DEFAULTS, forEstimate: true });
        const summaryTokens = resolved ? estimateCompactionTokens(compaction) : 0;

        // The tool schemas the next turn will advertise (mirrors runTurn's assembly).
        const isCloud = isCloudModelName(activeModel);
        const isOpenRouter = isCloudModel(activeModel);
        const paidCloud = isPaidCloudUser(chat.cloudSignedIn, chat.cloudGate);
        const tools = toolsSupported
            ? assembleCodeTools({
                          surfaceTools: surfaceToolsRef.current,
                          surface,
                  readOnly: isReadOnlyMode(mode),
                  kanbanEnabled: toolsSupported,
                  boardAttached: attachedBoardId !== null,
                  webSearch: paidCloud || (chat.webSearchEnabled && (isOpenRouter || chat.webSearchAvailable)),
                  isCloud,
                  isOpenRouter,
                  isCreate,
                  isRemix,
                  orchestrate: isOrchestrateMode(mode),
                  launch: isLaunchMode(mode),
                  prReview: isPrReviewMode(mode),
                  prReviewParent: ownsPrReview(activeConversation),
              })
            : undefined;
        const toolTokens = estimateToolDefTokens(tools);

        // The context block actually folded into the system message above — the
        // surface's own (Connect's connections list) when it supplied one, else
        // the repo's project context.
        const contextBlock = surfacePrompt ? surfacePrompt.context : projectContext;
        const projectTokens = estimateText(contextBlock);
        const attachTokens = estimateText(contextPreamble);
        const systemTurnTokens = estimateTurnTokens({ content: systemContent }) + summaryTokens;
        const systemBaseTokens = Math.max(0, systemTurnTokens - projectTokens - attachTokens - summaryTokens);
        const { messages: messageTokens, toolResults: toolResultTokens } = splitHistoryTokens(historyTurns);

        const breakdown: ContextCategory[] = [
            { key: 'system', label: 'System prompt', tokens: systemBaseTokens },
            // 🔴 A surface names its own category. Connect's gauge popover has
            // always read "Connections", not "Project context" — the label is
            // user-visible, and calling a list of MCP servers a project would be a
            // straight regression in the popover.
            {
                key: surfacePrompt?.contextKey ?? 'project',
                label: surfacePrompt?.contextLabel ?? 'Project context',
                tokens: projectTokens,
            },
            { key: 'attachments', label: 'Attachments', tokens: attachTokens },
            { key: 'tools', label: 'Tool definitions', tokens: toolTokens },
            { key: 'summary', label: 'Compacted summary', tokens: summaryTokens },
            { key: 'messages', label: 'Messages', tokens: messageTokens },
            { key: 'toolResults', label: 'Tool results', tokens: toolResultTokens },
        ];
        return {
            used: systemTurnTokens + messageTokens + toolResultTokens + toolTokens,
            // stableContextLimit reuses the last resolved length for the SAME
            // model when activeContextLength is briefly null (a settings save →
            // checkOllama → ollamaState 'checking' transient), so the gauge's max
            // number doesn't flicker to DEFAULT_CONTEXT and go red for one frame.
            limit: stableContextLimit(activeContextLength, activeModel, lastResolvedContextRef.current),
            breakdown,
        };
    }, [
        chat.systemPrompt,
        chat.webSearchEnabled,
        chat.webSearchAvailable,
        chat.cloudSignedIn,
        chat.cloudGate,
        // 🔴 The surface's prompt AND its live context block are read above, so the
        // gauge must re-price when either moves. Connect rebuilds this object
        // whenever a server connects or drops — exactly the change the gauge has to
        // notice.
        surfacePrompt,
        codingSurface,
        code.projectRoot,
        code.gitBranch,
        code.openFile,
        code.recentProjects,
        code.rightSidebarOpen,
        toolsSupported,
        activeModel,
        defaultMode,
        activeConversation?.messages,
        activeConversation?.compaction,
        activeConversation?.attachedBoardIds,
        activeConversation?.attachedContextFiles,
        activeConversation?.attachedProjectRoots,
        activeConversation?.mode,
        activeConversation?.projectRoot,
        // 🔴 The gauge prices the WORKING root (worktree folder when this chat is
        // isolated) and shows the worktree's branch — both read above. Without these
        // two deps the estimate went stale the moment a chat created, merged, or left
        // a worktree: nothing else in this list changes on that transition, so the
        // gauge kept pricing the old root's project context.
        activeConversation?.worktreePath,
        activeConversation?.worktreeBranch,
        // 🚀 The Launch snapshot is part of the priced system content, and it changes
        // whenever a terminal agent is spawned or changes status. `revision` is the
        // runtime's own mutation counter — the one value that moves on every such
        // change (the agents themselves are mutated in place, in refs).
        launch?.revision,
        // The Launch prompt's permission rule follows this setting.
        chat.launchAutoApproveAll,
        // …and the PR Review prompt carries the user's own rules.
        chat.prReviewExtraRules,
        attachedFilePreamble,
        // 🔴 The MCP runtime's tool snapshot: toggling a server off/on in the
        // gauge popover rebuilds it (mcpRuntime.notify), and this dep is what
        // re-runs the memo so the Tool definitions count drops/rises instantly.
        // Without it the gauge kept pricing the pre-toggle tool list while the
        // request (assembled fresh at send) already used the new one.
        mcpTools,
        kanban.boards,
        // A surface that names its own board (Kanban's is the one on screen) must
        // re-price the gauge when it changes.
        surfaceBoardId,
        // NB: kanban.serializeBoardForContext was listed here but is never read by
        // this memo — it only forced needless recomputes. Removed deliberately.
        activeContextLength,
    ]);

    // 🔴🔴 Every write to a conversation goes through here, and a write whose target
    // is MISSING from state used to be a silent no-op (`prev.map` simply matched
    // nothing). That silence is how a sub-agent ends up with an EMPTY transcript and
    // no error text: runTurn adds [user, assistant] and stamps the turn, the stream
    // then errors and `patchMessage` tries to write the error INTO that assistant
    // message — and if the conversation slipped out of state in between, BOTH writes
    // vanish. The sub-agent shows "Working…", dies, and reports nothing: no output,
    // no report, no error. The orchestrator's check_subagent then reads an empty
    // transcript and classifies it `failed`. That is exactly the parallel-spawn
    // symptom, and it is unobservable because nothing logs.
    //
    // So: never drop a write. If the conversation is absent from state but LIVE in
    // conversationsRef (which startAutomationRun/createWorktree seed synchronously,
    // a full render ahead of state), re-insert it and apply the write there. The ref
    // is the same authority runTurn resolves the turn's project root from, so if a
    // turn is running against it the conversation is real and belongs in state. And
    // log loudly — a self-heal here means some other code path removed a live
    // conversation, which is worth seeing rather than silently papering over.
    const updateConversation = useCallback(
        (conversationId: string, updater: (conversation: CodeConversation) => CodeConversation) => {
            setConversations((prev) => {
                const index = prev.findIndex((conversation) => conversation.id === conversationId);
                if (index >= 0) {
                    const next = prev.slice();
                    next[index] = updater(prev[index]);
                    return next;
                }
                const seeded = conversationsRef.current.find((conversation) => conversation.id === conversationId);
                if (!seeded) return prev;
                warnOnce(
                    `lostwrite:${conversationId}`,
                    `[chatoss] updateConversation: ${conversationId} is live in conversationsRef but MISSING from ` +
                        `state — re-inserting so this write is not lost (a dropped write is the silent ` +
                        `"sub-agent produced nothing" failure).`,
                );
                return [updater(seeded), ...prev];
            });
        },
        [],
    );

    // Patch one message in place. Like updateConversation, a miss here is silent by
    // nature (`messages.map` matches nothing), and this is the writer the streaming
    // loop uses for EVERY token and for the final error text — so a miss means the
    // turn's whole visible output is discarded. Log it; the placeholder the turn
    // created is always present unless something replaced the transcript underneath
    // the running turn.
    const patchMessage = useCallback(
        (conversationId: string, messageId: string, patch: Partial<ChatMessage>) => {
            updateConversation(conversationId, (conversation) => {
                if (!conversation.messages.some((message) => message.id === messageId)) {
                    warnOnce(
                        `lostpatch:${conversationId}:${messageId}`,
                        `[chatoss] patchMessage: message ${messageId} is not in conversation ${conversationId} ` +
                            `(${conversation.messages.length} messages) — this turn's output is being dropped.`,
                    );
                    return conversation;
                }
                return {
                    ...conversation,
                    messages: conversation.messages.map((message) =>
                        message.id === messageId ? { ...message, ...patch } : message,
                    ),
                };
            });
        },
        [updateConversation],
    );

    // 🎼 End the orchestrator's DURABLE wait (`subagentWait`, see turn/reloadRecovery.ts).
    // Called wherever the engine ends the in-memory wait — the user stops the
    // orchestrator, a queued message jumps the line, the finished signal is delivered —
    // so a record never outlives the wait it describes (a stale one would be "recovered"
    // on the next boot and re-run a batch that already completed). Cheap when there is
    // nothing to clear: it reads the ref first and writes only when a record exists.
    const clearSubagentWait = useCallback(
        (orchestratorId: string) => {
            if (!conversationsRef.current.find((entry) => entry.id === orchestratorId)?.subagentWait) return;
            updateConversation(orchestratorId, (conversation) =>
                conversation.subagentWait ? { ...conversation, subagentWait: undefined } : conversation,
            );
        },
        [updateConversation],
    );

    const markUnread = useCallback((conversationId: string) => {
        setConversations((prev) =>
            prev.map((conversation) =>
                conversation.id === conversationId && !conversation.unread
                    ? { ...conversation, unread: true }
                    : conversation,
            ),
        );
    }, []);
    const clearUnread = useCallback((conversationId: string) => {
        setConversations((prev) =>
            prev.map((conversation) =>
                conversation.id === conversationId && conversation.unread
                    ? { ...conversation, unread: false }
                    : conversation,
            ),
        );
    }, []);


    const createConversation = useCallback(
        // projectRoot defaults to the open folder; pass an explicit value (e.g. when
        // starting a chat for a just-clicked project) to dodge the codeRef lag — the
        // ref updates a render after openProject, so a synchronous read sees the old one.
        (projectRoot?: string | null): CodeConversation => ({
            id: createId(),
            title: 'New chat',
            // The gate above: a non-coding surface's chats are never project-scoped,
            // whatever the caller passes or whatever folder Code has open.
            projectRoot: !codingSurface ? null : projectRoot === undefined ? codeRef.current.projectRoot : projectRoot,
            messages: [],
            createdAt: Date.now(),
            updatedAt: Date.now(),
            // Initialize lastClickedAt to creation time so new conversations sort by
            // creation order until the user clicks them. This prevents agent activity
            // (which bumps updatedAt) from affecting the Recent sort order.
            lastClickedAt: Date.now(),
        }),
        [codingSurface],
    );

    // ── Compaction (see lib/compaction.ts for the architecture) ─────────────────
    // In-flight guard per conversation — the background trigger and the pre-send
    // path share it so two summarizations never race for one chat.
    const compactingRef = useRef<Set<string>>(new Set());
    const [compactingById, setCompactingById] = useState<Record<string, boolean>>({});

    // Summarize the older part of a conversation into `conversation.compaction`.
    // `historyOverride` bounds what may be covered — the pre-send path passes the
    // turn's history so the in-flight user/assistant pair is never compacted; the
    // background path omits it and works off the stored transcript. Best-effort:
    // any failure returns false and leaves fitToContext's trimming as the backstop.
    // `signal` is the pre-send path's TURN signal: that call BLOCKS the send, and a
    // chat with one oversize paste now reaches it (it used to bail out with "nothing
    // to compact"), so Stop has to be able to cancel the summarization instead of
    // waiting it out. An abort lands in the catch below → false → the turn proceeds
    // to streamAssistantReply, which sees the same aborted signal and ends "Stopped".
    const compactConversation = useCallback(
        async (
            conversationId: string,
            model: string,
            historyOverride?: ChatMessage[],
            signal?: AbortSignal,
        ): Promise<boolean> => {
            if (compactingRef.current.has(conversationId)) return false;
            const convo = conversationsRef.current.find((entry) => entry.id === conversationId);
            if (!convo || convo.messagesLoaded === false) return false;
            const source = historyOverride ?? convo.messages;
            const target = pickCompactionTarget(source, convo.compaction);
            if (!target) return false;
            compactingRef.current.add(conversationId);
            setCompactingById((prev) => ({ ...prev, [conversationId]: true }));
            try {
                // Size the request to the summarizing model's window, and tell Ollama
                // to allocate that window (numCtx) — without it a local model gets the
                // ~4k default and silently truncates the transcript it's summarizing.
                const window = contextWindow(await resolveModelContextLength(model).catch(() => null));
                const fromIndex = resolveCompaction(source, convo.compaction)?.fromIndex ?? 0;
                const request = buildCompactionRequest(source, convo.compaction, fromIndex, target.upToIndex, window);
                let summary = '';
                for await (const chunk of streamChat(
                    { model, messages: request, numCtx: window, appTag: 'code', keepAlive: '30m' },
                    signal,
                )) {
                    if (chunk.content) summary += chunk.content;
                }
                summary = summary.trim();
                if (!summary) return false;
                const anchor = source[target.upToIndex];
                updateConversation(conversationId, (conversation) => ({
                    ...conversation,
                    compaction: {
                        summary,
                        upToMessageId: anchor.id,
                        messagesCompacted: target.upToIndex + 1,
                        createdAt: Date.now(),
                        model,
                    },
                }));
                return true;
            } catch {
                // Background best-effort — never surface a compaction error mid-turn.
                return false;
            } finally {
                compactingRef.current.delete(conversationId);
                setCompactingById((prev) => {
                    const { [conversationId]: _gone, ...rest } = prev;
                    void _gone;
                    return rest;
                });
            }
        },
        [updateConversation],
    );

    // 🔴 Declared HERE, above the turn loop, and assigned right after runTurn is
    // defined (further down). The loop, the worktree sub-hook, startProposedTask and
    // the orchestrator auto-resume all need to start a turn, but runTurn is defined
    // after all of them — and none of them may capture it directly anyway, since the
    // loop is memoized on mount-stable callbacks and would pin the first render's
    // copy. A ref declared early + assigned late is the one shape that satisfies both.
    const runTurnRef = useRef<
        | ((
              conversationId: string,
              history: ChatMessage[],
              content: string,
              options?: TurnOptions,
              images?: string[],
          ) => Promise<void>)
        | undefined
    >(undefined);

    // ── Git worktrees (per-chat branch isolation) ────────────────────────────────
    // The whole worktree lifecycle lives in ./useWorktreeOps. It reaches the engine
    // only through these explicit parameters, so it was already an island — it just
    // used to be an island in the middle of this file.
    const {
        createWorktree,
        openWorktreeInChat,
        removeWorktree,
        mergeWorktree,
        deleteWorktree,
        deleteWorktreeBranch,
        clearWorktreeState,
        worktreeConflict,
        setWorktreeConflict,
        resolveWorktreeConflict,
        pendingTurnRef,
        reconcileWorktreeRef,
        mergeWorktreeRef,
        removeWorktreeRef,
    } = useWorktreeOps({
        conversations,
        conversationsRef,
        updateConversation,
        createConversation,
        setConversations,
        setActiveConversationId,
        runTurnRef,
        activeConversationId,
        openProjectRoot: code.projectRoot,
    });

    // ── Tool-calling loop ────────────────────────────────────────────────────────
    const streamAssistantReply = useCallback(
        async (
            conversationId: string,
            assistantId: string,
            requestMessages: ChatTurn[],
            run: {
                model: string;
                think?: boolean | ThinkLevel;
                signal: AbortSignal;
                toolsEnabled: boolean;
                projectRoot: string | null;
                // Kanban: the attached board to act on (null = none), whether board
                // tools are offered, the agent mode, and whether this is an auto-run.
                boardId: string | null;
                kanbanEnabled: boolean;
                mode: CodeMode;
                autoRun: boolean;
                // Web search/fetch tools (read-only, so offered in every mode).
                webSearch: boolean;
                // Estimated tokens of the advertised tool schemas — priced into every
                // fitToContext trim so the budget reflects the real request.
                toolTokens: number;
                // OpenRouter Agent/Auto action requests start with a required tool
                // call, preventing "let me inspect…" prose from ending the turn.
                requireInitialTool: boolean;
                // 🔇 True when this turn is an engine-injected hidden wake
                // (background task finished / monitor matched): the reply's bare
                // acknowledgements are quiet acks (quietTurns.ts), not the
                // lost-answer stub the notice path exists for.
                hiddenWake: boolean;
                // Called when the turn ends with the conversation near the window
                // (COMPACT_SOFT_FRACTION) — the engine kicks off a background compaction.
                onContextPressure?: (estimatedTokens: number, window: number) => void;
            },
        ): Promise<void> => {
            let acc = '';
            let thinking = '';
            let thinkingStart: number | null = null;
            let thinkingMs: number | undefined;
            let recoveryNotice: string | undefined;
            let sawGear = false;
            let verified = false;
            // 🔴 Once the model has emitted a COMPLETE final assistant answer (non-empty
            // prose, no tool calls) in this turn, no corrective retry that re-streams
            // the turn (self-verification, promised-action) may fire — the answer
            // COMPLETED, so re-streaming it risks duplicating the full answer (the
            // model re-produces its just-finished reply) and is never the right fix
            // for a turn that already finished. Genuine mid-stream failures
            // (StreamInterruptedError, RunawayOutputError) are caught DURING the
            // stream by the inner for(;;) loop's catch and never reach this point,
            // so they are unaffected. This guards the post-completion retries only.
            let finalAnswerEmitted = false;
            // 🔴 The transcript the model had produced BEFORE the self-verification
            // pass discarded it. If the verify re-stream then ends in a degenerate
            // "Verified." stub (or empty), this saved transcript is restored instead
            // of shipping the stub — see the degenerate-stub guard. Captured VERBATIM
            // (tool trail included) so a restore looks exactly like the answer the
            // model originally gave.
            let discardedAcc: string | undefined;
            // 🔎 PR Review: a report that failed its format check was discarded for ONE rewrite. While that
            // rewrite is in flight the saved draft is the answer to fall back on — an empty or stub rewrite
            // restores it (the guards read `verified` + `discardedAcc`), and an error or Stop shows it
            // (the catch below) instead of leaving the user with nothing.
            let briefingRewritePending = false;
            // A board tool (other than a read) succeeded this turn. Self-verification
            // here is FILE-based, so a board-only edit ("added a card") must not be
            // mistaken for an unfulfilled claim just because no file changed.
            let boardMutated = false;
            let finalProse = '';
            // Set when a read-only turn was stopped because the model tried to act, so
            // the finalize step doesn't also dress the reply up as a "plan".
            let actionBlocked = false;
            // 🎼 Sub-agent ids spawned during this turn. Turn-scoped, not round-scoped,
            // so all three "are any sub-agents still working?" checks (the dispatch
            // guard, the model-stopped path, the end-of-round park) see the same set —
            // see ./turn/pendingSubagents.ts for why the union matters.
            const spawnedThisTurn = new Set<string>();
            // 🎼 Spawn guard (Bug B): per-turn state for the "planned N Task steps
            // but spawned K<N" guard at the turn-end path. `latestPlan` is the most
            // recent update_plan snapshot (recorded by the `patch` wrapper below —
            // update_plan paints message.plan, and the wrapper is the one place
            // every patch flows through); `spawnGuardContinuations` caps forced
            // continuations so a model that keeps refusing to spawn can't loop the
            // turn forever. The spawn count itself is `spawnedThisTurn.size` — the
            // number of DISTINCT sub-agents spawned this turn, because a dedupe
            // re-issue of the same task (same id) does not cover a second Task step.
            let latestPlan: MessagePlan | undefined;
            let spawnGuardContinuations = 0;
            // 🎼 Probe-reply allowance (the "you just stopped" incident): when the
            // orchestrator's last tool round was a READ-ONLY sub-agent probe
            // (check_subagent / list_subagents / view_subagent_conversation), the
            // end-of-round park must NOT preempt the model's reply to the probe
            // results — the user asked "is the sub-agent ok?" and the answer is
            // the whole point. Allow ONE extra streaming round after a probe
            // round so the reply renders, then park on the next round.
            let probeReplyGiven = false;
            // 🔴 Reset the per-orchestrator-turn spawn-task tracker at the START of
            // each ORCHESTRATOR turn (not a sub-agent turn — a sub-agent has its
            // own orchestratorId and never spawns sub-agents). This set is what lets
            // spawnSubagent's dedupe tell a genuine same-turn re-issue (the model
            // calling spawn_subagent for the same task in a later tool round) from a
            // NEW task whose title merely matches a still-running sub-agent spawned
            // in a PREVIOUS turn. Without the reset, a title collision with an older
            // running sub-agent would block the fresh spawn — Bug 2. A new orchestrator
            // turn (user message or auto-resume) starts with an empty set, so a task
            // matching an older running sub-agent's title is correctly treated as new
            // work and spawns independently. The parked-turn spawns are no longer
            // "current" once the turn ends, so re-spawns on the resume turn are fresh.
            if (isOrchestrateMode(run.mode) && !conversationsRef.current.find((c) => c.id === conversationId)?.orchestratorId) {
                orchestratorTurnSpawnsRef.current = { ...orchestratorTurnSpawnsRef.current, [conversationId]: new Set<string>() };
            }
            // The live inputs to that scan, bound once. Everything here is read at
            // CALL time (refs + a live status map), never captured, so the mount-only
            // closure invariant holds.
            const subagentScan = () =>
                scanSubagents({
                    orchestratorId: conversationId,
                    registry: orchestratorSubagentsRef.current[conversationId],
                    conversations: conversationsRef.current,
                    spawnedThisTurn,
                    runStatusById: runStatusByIdRef.current,
                });
            // Park the turn on its sub-agents: show the "Waiting for N…" indicator and
            // record who we're waiting on, so the auto-resume effect can hand back
            // their results. 'running' (not 'awaiting') keeps the sidebar on the
            // bouncing-dots "working" dot rather than the amber "needs you" one.
            const parkOnSubagents = (pendingIds: string[]) => {
                pendingSubagentsRef.current[conversationId] = pendingIds;
                // 🔴 WRITE THE WAIT DOWN. `pendingSubagentsRef` above is in memory only, so
                // a web-view restart (macOS reclaiming the window's web process — the
                // 2026-10-19 incident) or an app relaunch used to strand a parked
                // orchestrator: its sub-agents' turns died with the page and nothing
                // remembered they were being waited on. This record lives in SQLite with
                // the conversation; on the next boot the engine reads it back, finds the
                // sub-agents whose turns never ended, and recovers the batch. A re-park of
                // the SAME batch (an intermission turn re-parks on what is still pending)
                // carries the recovery count forward so the crash-loop bound survives it.
                // `updateConversation` and the owner ref are both stable, so this closure
                // being built once per engine instance cannot freeze them.
                updateConversation(conversationId, (conversation) => {
                    const prior = conversation.subagentWait;
                    const sameBatch = Boolean(prior) && pendingIds.every((id) => prior?.ids.includes(id));
                    return {
                        ...conversation,
                        subagentWait: makeSubagentWait({
                            ids: pendingIds,
                            at: Date.now(),
                            owner: runOwnerRef.current,
                            recoveries: sameBatch ? (prior?.recoveries ?? 0) : 0,
                        }),
                    };
                });
                // 🔴 Emit a visible acknowledgement so the wait is never silent.
                // parkOnSubagents ENDS the turn (the streaming loop breaks right
                // after this), so without a transcript note the only thing the user
                // sees is the spawn `⚙ gear` line plus the "Waiting for N…"
                // WorkingIndicator — the orchestrator looks like it is "thinking"
                // with no response until the sub-agents finish (or the user
                // re-prompts). This note makes the delegation + wait explicit and
                // tells the user the orchestrator is still available for interim
                // questions (a parked orchestrator's runsRef entry is gone, so a
                // new `send` starts an intermission turn — see the send path —
                // which may answer questions / use board tools without disturbing
                // the running sub-agents). `appendBlock` + `flush` mirror `note()`
                // (declared below); both `acc` and `flush` are in scope here and
                // this closure is only ever called after they are initialised.
                acc = appendBlock(acc, parkingAcknowledgement(pendingIds.length));
                setWaitingForSubagents({
                    orchestratorId: conversationId,
                    label: waitingLabel(pendingIds.length),
                });
                setRunStatus(conversationId, 'running');
                flush();
            };
            // Live-transparency bookkeeping: when this turn started, and how many tool
            // calls it made (of any kind) — feeds the end-of-turn summary line.
            const turnStartedAt = Date.now();
            let toolCallCount = 0;
            const priorSessionTokens =
                conversationsRef.current.find((conversation) => conversation.id === conversationId)
                    ?.sessionTokensUsed ?? 0;
            let sessionTokensUsed = priorSessionTokens;
            let turnTokensThisTurn = 0;
            let sessionTokensEstimated = false;
            const patchTurnLive = (
                tools = toolCallCount,
                tokens = sessionTokensUsed,
                tokensEstimated = sessionTokensEstimated,
            ) => {
                patchMessage(conversationId, assistantId, {
                    turnLive: { start: turnStartedAt, tools, tokens, tokensEstimated },
                });
            };
            patchTurnLive(0, priorSessionTokens, false);
            // The executor's recordedChanges (live array reference), hoisted so the
            // rollback record can be stamped even when the turn ends in the catch
            // (Stop/abort mid-turn) — an aborted turn's file changes must still be
            // undoable by edit-and-resend.
            let turnFileChanges: FileChange[] | null = null;
            // Kanban projects the model created this turn, hoisted out of the try
            // so the turn-end report below can read them however the turn ended.
            let turnCreatedBoardIds: readonly string[] = [];
            // 🔴 This surface's ports for THIS turn, hoisted for the same reason:
            // the turn-end report has to fire however the turn ended.
            let surfacePorts: SurfaceTurn | undefined;

            const recordRoundTokens = (
                promptMessages: ChatTurn[],
                completionText: string,
                thinkingText: string,
                usage?: { promptTokens: number; completionTokens: number },
            ) => {
                const roundTokens = usage
                    ? usage.promptTokens + usage.completionTokens
                    : estimateRoundTokens(promptMessages, completionText, thinkingText);
                sessionTokensUsed += roundTokens;
                turnTokensThisTurn += roundTokens;
                if (!usage) sessionTokensEstimated = true;
                updateConversation(conversationId, (conversation) => ({
                    ...conversation,
                    sessionTokensUsed,
                }));
                patchTurnLive(toolCallCount, sessionTokensUsed, sessionTokensEstimated);
            };

            // 🔴 Live token gauge, called on EVERY streamed chunk — so it must be O(1),
            // not O(history). It used to call estimateRoundTokens(roundMessages, …),
            // which re-walks the whole fitted request and JSON.stringify()s every
            // tool_call in it. `write_file` calls carry entire file bodies in their
            // arguments and tool results run to 12k chars each, so a long coding turn
            // re-serialized every file it had written ON EVERY TOKEN — pure waste, and
            // a direct contributor to composer input lag while agents stream (see the
            // stable-empty-array note at the top of this file for the other half).
            // The prompt half is CONSTANT for a whole round (roundMessages is fixed
            // once the `for await` starts; a corrective retry restarts the round and
            // re-primes it), so the caller hoists it out of the chunk loop and passes
            // it in. Only the two growing strings are measured per chunk.
            const patchLiveTokenEstimate = (
                promptTokens: number,
                completionText: string,
                thinkingText: string,
            ) => {
                // estimateTurnTokens (not bare estimateText) so the number stays
                // BIT-IDENTICAL to the old estimateRoundTokens call — it adds a fixed
                // per-message overhead, and both are O(1) for a content-only turn.
                const inFlight =
                    promptTokens +
                    estimateTurnTokens({ content: completionText }) +
                    estimateTurnTokens({ content: thinkingText });
                patchTurnLive(toolCallCount, sessionTokensUsed + inFlight, true);
            };

            const flush = () =>
                patchMessage(conversationId, assistantId, {
                    content: acc,
                    thinking: thinking || undefined,
                    thinkingMs,
                    notice: recoveryNotice,
                });

            // Patch this turn's assistant message. Every call in the dispatch chain
            // targets the same (conversationId, assistantId) pair, so bind them once.
            // The wrapper also records the latest update_plan snapshot for the 🎼
            // spawn guard (Bug B) — update_plan is the only caller that patches
            // `plan`, and this is the one place every patch flows through.
            const patch = (fields: Partial<ChatMessage>) => {
                if (fields.plan) latestPlan = fields.plan;
                patchMessage(conversationId, assistantId, fields);
            };

            // Append a block to the visible transcript and paint it. `note` takes
            // raw markdown (an italic status line, a `> **Question:**` quote);
            // `gear` builds the `⚙ \`tool\` — detail` annotation. Both go through
            // appendBlock so the blank-line separator is decided in ONE place —
            // it used to be re-typed as `${acc ? '\n\n' : ''}` at ~29 sites, and
            // the one site that forgot it produced the run-on
            // "— exit 1AWS credentials aren't configured…" line. See
            // ./turn/accumulator.ts (+ its tests) for the rules.
            const note = (block: string) => {
                acc = appendBlock(acc, block);
                flush();
            };
            const gear = (tool: string, detail?: string, subject?: string) => {
                note(gearLine(tool, detail, subject));
            };

            // Plan/Ask is read-only: when the model tries to act, stop the turn
            // cleanly and flag it so the UI offers a one-click switch to Agent —
            // rather than looping on rejected tool calls (which looked "stuck").
            // `actionBlocked` also suppresses the Plan card, which is why
            // request_agent_mode renders the same banner WITHOUT coming through
            // here (see readOnlyBanner).
            const blockReadOnly = (requested?: string) => {
                note(readOnlyBanner(run.mode, requested));
                patch({ modeBlocked: readOnlyBlockedMode(run.mode) });
                actionBlocked = true;
            };

            // 🔴 Run an awaited tool with the live "running tool" indicator, clearing it
            // in a `finally`. Four dispatch branches (web tools, agents_index, MCP, and
            // the code file tools) used to set `runningTool` and clear it on the happy
            // path ONLY — no try/finally — so a tool that THREW left a spinner stuck on
            // that message. The outer catch doesn't clear it either (it only resets
            // turnLive), so the stuck indicator survived until the next app launch, when
            // stripRunState finally dropped it. Routing every timed tool through here
            // makes that leak unrepresentable.
            // The tool currently showing a spinner, so `progress` can retarget its
            // detail without being able to resurrect one that has been cleared.
            let runningToolName: string | null = null;
            const withRunningTool = async <T,>(
                name: string,
                detail: string,
                fn: () => Promise<T>,
            ): Promise<T> => {
                runningToolName = name;
                patch({ runningTool: { name, detail } });
                try {
                    return await fn();
                } finally {
                    runningToolName = null;
                    patch({ runningTool: undefined });
                }
            };
            const progress = (detail: string): void => {
                if (!runningToolName) return;
                patch({ runningTool: { name: runningToolName, detail } });
            };

            const openFileAbs = () => codeRef.current.openFile?.path ?? null;
            // After a mutating file tool: refresh the open file (Agent view) and
            // hand the changed paths to the IDE (tabs + unviewed dots + follow).
            // `seenEdits` dedupes within a turn so one file edited five times
            // produces one "new" tab event, not five re-follows.
            const seenEdits = new Set<string>();
            // 🎯 WHOSE EDITOR IS THIS? THIS engine runs EVERY code chat — the one on
            // screen, every background chat, and every sub-agent of both — over ONE
            // shared session, so `reflectEdits` fires for all of them. Ungated, a
            // background chat's run opened ITS files as tabs in the strip the user was
            // reading and (Follow on) pulled the editor away mid-edit. The chat on
            // screen owns the column, and so do the sub-agents IT spawned (watching an
            // orchestrated run change files is the point of the strip); any other
            // chat's edits land on disk only. Re-read on EVERY batch — the user can
            // switch chats mid-turn — and always through refs: the turn loop is
            // memoized on mount-stable callbacks, so a captured value is frozen.
            const editorOwner = (): boolean =>
                agentEditOwnsEditor(
                    {
                        chatId: conversationId,
                        orchestratorId:
                            conversationsRef.current.find((entry) => entry.id === conversationId)?.orchestratorId ??
                            null,
                    },
                    activeIdRef.current,
                );
            const reflectEdits = (executor: ReturnType<typeof createCodeToolExecutor>) => {
                const open = openFileAbs();
                const changed = executor.recordedChanges.map((change) => change.path);
                // One verdict per batch, taken from the live rule each time. (The
                // open file is refreshed either way: disk truth beats a stale
                // buffer, and a clean buffer that silently overwrote another
                // chat's write on the next save would be worse than a reload.)
                const shown = editorOwner();
                if (open && changed.includes(open)) {
                    void codeRef.current.reloadOpenFile();
                }
                const fresh = freshAgentEdits(seenEdits, executor.recordedChanges);
                if (executor.recordedChanges.length > 0) {
                    // Highlight EVERY edit. Tab opening/follow remains deduped below;
                    // otherwise a second edit to the same file would never reveal.
                    const lastUser = [...requestMessages].reverse().find(
                        (message) =>
                            message.role === 'user' &&
                            !(message as unknown as { hidden?: boolean }).hidden,
                    );
                    const request =
                        typeof lastUser?.content === 'string' ? lastUser.content : null;
                    codeRef.current.noteAgentChanges(
                        executor.recordedChanges.map((change) => ({
                            path: change.path,
                            before: change.before,
                            content: change.after,
                        })),
                        { request, shown },
                    );
                }
                if (fresh.length > 0) {
                    for (const edit of fresh) seenEdits.add(edit.path);
                    // The executor already holds the post-edit content — hand it
                    // over so the IDE fills the tab without a second disk read.
                    void codeRef.current.noteAgentEdits(fresh, { shown });
                }
            };
            try {
                const modelContext = await resolveModelContextLength(run.model).catch(() => null);
                const useTools = run.toolsEnabled;
                const readOnly = isReadOnlyMode(run.mode);
                // Cloud models route through the web app proxy (see streamChat);
                // local Ollama models use the daemon. The web-search split keys off
                // this: cloud models use the x-chatoss-web-search header (server-
                // side search), local models use client-side web tools.
                const isCloud = isCloudModelName(run.model);
                const isOpenRouter = isCloudModel(run.model);
                // Unlike Chat's hybrid default, Code offers NO Kanban tools at all —
                // not even the read-only list_projects/get_board/open_project trio —
                // until the user @-attaches a board (see assembleCodeTools). One
                // assembly serves the request, the pre-send budget check, and the
                // gauge, so they always price the same schemas.
                const tools = useTools
                    ? assembleCodeTools({
                          surfaceTools: surfaceToolsRef.current,
                          surface,
                          readOnly,
                          kanbanEnabled: run.kanbanEnabled,
                          boardAttached: run.boardId !== null,
                          webSearch: run.webSearch,
                          isCloud,
                          isOpenRouter,
                          isCreate,
                          isRemix,
                          orchestrate: isOrchestrateMode(run.mode),
                          launch: isLaunchMode(run.mode),
                          prReview: isPrReviewMode(run.mode),
                          prReviewParent: ownsPrReview(
                              conversationsRef.current.find((entry) => entry.id === conversationId),
                          ),
                      })
                    : undefined;
                // recentProjects is read live (not from `run`) — it's just the
                // read-only whitelist for the "check a sibling/outside project" tool
                // args, so a slightly-fresher-than-turn-start list is harmless.
                const codeExecutor = createCodeToolExecutor(run.projectRoot, codeRef.current.recentProjects);
                // 🔴 This surface's ports for THIS turn — opened once, right here
                // beside the code executor, because both hold per-turn "what did
                // this turn actually change?" state that the self-verification
                // pass reads at the end. Read through the ref (defect class #1);
                // undefined for Code/Create, which use codeExecutor instead.
                surfacePorts = surfaceTurnRef.current?.({ conversationId });
                // A const alias so the per-call closures below narrow it — reading
                // the hoisted `let` inside a closure would defeat the narrowing.
                const turnSurfacePorts = surfacePorts;
                turnFileChanges = codeExecutor.recordedChanges;
                // Board executor whenever board tools are offered. boardId may be null
                // (no board in focus) — the executor then guides the model to
                // list_projects / open_project / create_project before acting.
                const kanbanExecutor =
                    useTools && run.kanbanEnabled ? createKanbanToolExecutor(kanbanRef.current, run.boardId) : null;

                // Pause the turn for the user (ask_question OR a command-approval), via
                // the same awaiting-Promise machinery: show it as the amber block, flip
                // to 'awaiting', and wait for the answer (composer Send / a chip / Stop).
                const askUser = (question: string, options?: string[]): Promise<string | null> => {
                    patchMessage(conversationId, assistantId, { pendingQuestion: question, questionOptions: options });
                    setRunStatus(conversationId, 'awaiting');
                    return new Promise<string | null>((resolve) => {
                        const handle = runsRef.current.get(conversationId);
                        if (!handle) {
                            resolve(null);
                            return;
                        }
                        handle.answer = (answer) => {
                            handle.answer = undefined;
                            resolve(answer);
                        };
                    });
                };

                // Build the current @-attached board/file context preamble from the LIVE
                // conversation state. The turn's system message was built once at turn
                // start, so a board/file the user attaches MID-turn (while an approval or
                // ask_question card is up) isn't in the already-sent prompt. When the user
                // answers with free text (a deny-with-instruction or a non-option reply),
                // we re-inject this preamble into the tool result so the model actually
                // "sees" the context the user just attached — instead of silently dropping
                // it until the next turn.
                const currentAttachedContext = async (): Promise<string> => {
                    const convo = conversationsRef.current.find((entry) => entry.id === conversationId);
                    if (!convo) return '';
                    const boards = (convo.attachedBoardIds ?? [])
                        .map((id) => kanbanRef.current.boards.find((board) => board.id === id))
                        .filter((board): board is KanbanBoard => Boolean(board));
                    const boardPreamble = buildMentionPreamble(
                        boards.map((board) => ({ id: board.id, name: board.name })),
                        kanbanRef.current.boards,
                    );
                    const filePreamble = buildFilePreamble([
                        ...(await readAttachedFiles(convo.attachedFilePaths ?? [])),
                        ...(convo.attachedContextFiles ?? []),
                    ]);
                    return [boardPreamble, filePreamble].filter(Boolean).join('\n\n');
                };


                const messages: ChatTurn[] = [...requestMessages];
                // Push the ONE tool result this call owes the model. Every branch of
                // the dispatch chain must emit exactly one (a dangling tool_call is
                // padded by lib/cloudMessages, but that loses the real result), so
                // the push is a named verb rather than a re-typed object literal at
                // ~72 sites. `name` is the tool the result is FOR — normally the call
                // being dispatched, but the circuit breaker also pads the tail of a
                // tool batch it refused to execute, one result per skipped call.
                //
                // 🔴 SECRET REDACTION (postmortem card 10): this verb is the single
                // choke point every Code-engine tool result flows through, so it is
                // where `redactSecrets` runs — BEFORE anything is persisted. A `ps
                // eww`-style env dump a run_command result once carried put the
                // Apple notarization password into the conversation DB, the model
                // replay, and the exported transcript. Redacting HERE means the
                // redacted text is what reaches all three (and the provider), and
                // tool-result text is the ONLY thing touched — PTY blob storage /
                // base64 terminal chunks never pass through this verb. The export
                // path ("Copy chat") runs the same redactor again over already-
                // stored conversations (defense in depth); the redactor is
                // idempotent, so double redaction is a no-op.
                const toolResult = (content: string, name: string) => {
                    messages.push({ role: 'tool', content: redactSecrets(content), tool_name: name });
                };
                // ── The dispatch context ─────────────────────────────────────────
                // Everything an extracted handler group needs that does NOT depend
                // on which call is being dispatched. Built once per turn; the
                // per-call builder below adds the call itself.
                //
                // 🔴 Every live read here is a FUNCTION, called when the handler
                // runs. streamAssistantReply is created once per engine instance
                // and never rebuilt, so a value snapshotted into this object would
                // be pinned to mount time — the 0.9.6 staleness bug. Refs and
                // getters only.
                const turnStart = messages.length;
                const fileReadCache = new FileReadCache();
                const editRetryTracker = new EditRetryTracker();
                const repeatedToolTracker = new RepeatedToolTracker();
                // ⏳ check_background_task polling, per turn (see turn/backgroundPollGuard.ts).
                const backgroundPollGuard = new BackgroundPollGuard();
                // 🔎 PR Review only: counts LOOKUPS beyond the diff and, past the budget, tells the
                // model to brief — then ends the turn. The prompt asks for the same; a cheap model
                // does not count (turn/reviewBudget.ts has the live run that proved it).
                const reviewBudget = isPrReviewMode(run.mode) ? new ReviewBudget() : null;
                // Bulky read results stay in context for the REST OF THE TURN, not
                // just one round. The model is stateless across requests — it does
                // not "remember" content it saw in an earlier round, so folding a
                // read after one inference erased the working set and caused an
                // endless re-read ping-pong (read half A → next round half B folds
                // → re-read B → A folds → …). A read is folded only when a newer
                // read of the same file covers it (the fresh copy supersedes the
                // stale one), and everything folds at end of turn to keep replay
                // compact. fitToContext remains the backstop for oversized turns.
                const unfoldedReads: FoldableRead[] = [];
                const foldReads = (folds: FoldableRead[]) => {
                    if (folds.length === 0) return;
                    const folded = foldReadResults(messages, folds);
                    messages.splice(0, messages.length, ...folded);
                    // Once the full result leaves active context, a later read must
                    // return the content again. Otherwise the cache and fold marker
                    // form a dead end: both tell the model only that a hash exists.
                    for (const fold of folds) fileReadCache.invalidate(fold.path);
                    const gone = new Set(folds);
                    for (let i = unfoldedReads.length - 1; i >= 0; i -= 1) {
                        if (gone.has(unfoldedReads[i])) unfoldedReads.splice(i, 1);
                    }
                };

                const turnContext = {
                    conversationId,
                    mode: run.mode,
                    // 🔎 "This turn cannot write to the project": Plan/Ask AND PR Review.
                    // (`readOnly` above — Plan/Ask only — still decides which tools are
                    // advertised; PR Review keeps run_command, behind its policy.)
                    readOnly: blocksProjectWrites(run.mode),
                    projectRoot: run.projectRoot,
                    signal: run.signal,
                    note,
                    gear,
                    flush,
                    patch,
                    withRunningTool,
                    progress,
                    askUser,
                    setRunning: () => setRunStatus(conversationId, 'running'),
                    blockReadOnly,
                    conversation: () => conversationsRef.current.find((c) => c.id === conversationId),
                    isSubagent: () =>
                        Boolean(conversationsRef.current.find((c) => c.id === conversationId)?.orchestratorId),
                    currentAttachedContext,
                    // — 🔎 PR Review group —
                    // The ports are created once per engine and the sessions live in a
                    // ref, so a review's loaded PR and staged comments survive every
                    // turn of the chat (the loop is built once; read through the ref).
                    prReview: (prReviewPortsRef.current ??= makePrReviewPorts()),
                    prSessions: () => prSessionsRef.current,
                    // — interaction group —
                    scheduleConversationReset: () => {
                        scheduleEndConversation(() => resetConversationRef.current(conversationId));
                    },
                    proposeTask: (
                        title: string,
                        description: string,
                        project: string | null,
                        boardId: string | null,
                        worktree: boolean,
                    ) => proposeTaskRef.current(title, description, project, boardId, worktree),
                    recentProjects: () => codeRef.current.recentProjects,
                    boards: () => kanbanRef.current.boards,
                    // — 🎼 orchestration group —
                    model: run.model,
                    spawnSubagent: (spec: {
                        task: string;
                        instructions: string;
                        model: string;
                        thinkLevel?: ThinkLevel;
                        worktree: boolean;
                        cardId?: string;
                        repairOf?: string;
                        resumeOf?: string;
                    }) => spawnSubagent(conversationId, spec),
                    checkSubagent: (subId: string) => checkSubagent(conversationId, subId),
                    getSubagentTranscript: (subId: string) => getSubagentTranscript(conversationId, subId),
                    messageSubagent: (subId: string, message: string) =>
                        messageSubagent(conversationId, subId, message),
                    stopSubagent: (subId: string) => stopSubagent(conversationId, subId),
                    listSubagents: () => listSubagents(conversationId),
                    trackSpawned: (subId: string) => {
                        spawnedThisTurn.add(subId);
                    },
                    spawnedTasks: () =>
                        (orchestratorSubagentsRef.current[conversationId] ?? []).map((entry) => entry.task),
                    alwaysUseOrchestratorModel: () => chatRef.current.orchestratorAlwaysDefaultModel === true,
                    orchestratorAutoSelectModels: () => chatRef.current.orchestratorAutoSelectModels === true,
                    orchestratorFixedSubagentModel: () => chatRef.current.orchestratorFixedSubagentModel === true,
                    subagentFixedModel: () => chatRef.current.subagentFixedModel ?? null,
                    subagentModelLow: () => chatRef.current.subagentModelLow ?? null,
                    subagentModelMedium: () => chatRef.current.subagentModelMedium ?? null,
                    subagentModelHigh: () => chatRef.current.subagentModelHigh ?? null,
                    subagentEffortLow: () => chatRef.current.subagentEffortLow ?? null,
                    subagentEffortMedium: () => chatRef.current.subagentEffortMedium ?? null,
                    subagentEffortHigh: () => chatRef.current.subagentEffortHigh ?? null,
                    rememberedSubagentModel: () => subagentModelPrefRef.current[conversationId],
                    rememberSubagentModel: (model: string, thinkLevel?: ThinkLevel) => {
                        subagentModelPrefRef.current[conversationId] = { model, thinkLevel };
                    },
                    // 🔴 Through chatRef, not `chat` — App.tsx loads models async, so a
                    // direct read here would be the empty array this closure saw at mount.
                    models: () => chatRef.current.models,
                    defaultEffort: () => chatRef.current.defaultEffort,
                    // The sub-agent model/effort picker: show the card, flip to
                    // 'awaiting', wait for the choice, then clear and resume — the same
                    // pause machinery as askUser, with its own resolver on the handle.
                    awaitSpawnChoice: async (card: {
                        task: string;
                        summary: string;
                        defaultModel: string;
                        effortLevels: ThinkLevel[];
                        defaultEffort?: ThinkLevel;
                    }) => {
                        patch({ pendingSubagentSpawn: card });
                        setRunStatus(conversationId, 'awaiting');
                        const picked = await new Promise<SubagentSpawnChoice | null>((resolve) => {
                            const handle = runsRef.current.get(conversationId);
                            if (!handle) {
                                resolve(null);
                                return;
                            }
                            handle.answerSpawn = (choice) => {
                                handle.answerSpawn = undefined;
                                resolve(choice);
                            };
                        });
                        patch({ pendingSubagentSpawn: undefined });
                        setRunStatus(conversationId, 'running');
                        return picked;
                    },
                    // — 🚀 Launch group (terminal agents) —
                    // Every method reads launchRef LIVE and degrades to a readable
                    // refusal when the runtime is absent (the Create engine gets no
                    // Launch runtime). Returning an error beats throwing: the handler
                    // still owes this call exactly one tool result.
                    spawnTerminalAgent: async (spec: {
                        name: string;
                        prompt: string;
                        cli: LaunchCliOption;
                        model: string | null;
                        effort: string | null;
                        worktree: boolean;
                        cwd?: string;
                    }) => {
                        const runtime = launchRef.current;
                        if (!runtime) {
                            return { ok: false, name: spec.name, message: 'Error: Launch mode is not available in this app.' };
                        }
                        if (!run.projectRoot) {
                            return {
                                ok: false,
                                name: spec.name,
                                message: 'Error: no project folder is open, so there is nowhere for a terminal agent to work. Open a project first.',
                            };
                        }
                        const result = await runtime.spawn({
                            signal: run.signal,
                            conversationId,
                            name: spec.name,
                            prompt: spec.prompt,
                            cli: spec.cli,
                            model: spec.model,
                            // Card 11: this agent's OWN reasoning effort, carried
                            // per-launch through `chatoss launch --effort`.
                            effort: spec.effort,
                            // 🔴 The MAIN checkout, not run.projectRoot's worktree
                            // override — worktrees are created relative to the repo
                            // root, and a worktree-of-a-worktree is not a thing.
                            projectRoot:
                                conversationsRef.current.find((c) => c.id === conversationId)?.projectRoot ??
                                run.projectRoot,
                            worktree: spec.worktree,
                            cwd: spec.cwd,
                        });
                        return {
                            ok: result.ok,
                            id: result.agent?.id,
                            name: spec.name,
                            branch: result.agent?.branch ?? null,
                            cli: result.agent?.cli,
                            model: result.agent?.model ?? null,
                            effort: spec.effort,
                            message: result.ok ? `Started ${spec.name}.` : `Error: ${result.error ?? 'the agent could not be started.'}`,
                        };
                    },
                    aborted: () => run.signal.aborted,
                    listTerminalAgents: () => launchRef.current?.agentsFor(conversationId) ?? [],
                    resolveTerminalAgent: (id?: string | null) =>
                        launchRef.current?.resolveAgentId(conversationId, id ?? null) ?? null,
                    sendToTerminalAgent: (id: string, input: { text?: string; key?: string }) =>
                        launchRef.current?.send(id, input) ?? Promise.resolve({ ok: false, error: 'Launch mode is not available here.' }),
                    readTerminalAgent: (id: string, opts: { maxChars?: number; full?: boolean }) =>
                        launchRef.current?.read(id, opts) ?? Promise.resolve('Error: Launch mode is not available here.'),
                    // Card 5: diagnose_terminal — session stats + kill
                    // attribution + recent captured webview errors, formatted
                    // for the model (lib/terminalDiagnostics.ts).
                    diagnoseTerminal: async (id: string) => {
                        try {
                            // Raced: this tool is reached for precisely when a terminal
                            // looks frozen — an unbounded await here IS the v1.14.3 hang.
                            // A bridge that does not answer is itself the diagnosis.
                            const stats = await raceTimeout(terminalSessionStats(id), 5_000);
                            if (stats === TIMED_OUT || stats === ABORTED) {
                                return `Error: terminal_session_stats for "${id}" did not answer within 5s — the terminal bridge itself is not responding (that is the diagnosis: the IPC path is wedged, not just this session).`;
                            }
                            const { listDebugErrors } = await import('../lib/errorCapture');
                            const errors = await listDebugErrors(20);
                            return formatTerminalDiagnostics(stats, errors);
                        } catch (error) {
                            return `Error: could not diagnose terminal session "${id}": ${
                                error instanceof Error ? error.message : String(error)
                            }`;
                        }
                    },
                    waitForTerminalAgent: async (id: string, opts: { timeoutMs?: number; waitFor?: 'idle' | 'exit' }) => {
                        const runtime = launchRef.current;
                        if (!runtime) return { status: 'exited' as const, timedOut: false };
                        const result = await runtime.waitFor(id, { ...opts, signal: run.signal });
                        // 🔴 An IDLE this wait handed back — with its merge outcome —
                        // has been REPORTED. Without marking it, the wake effect saw an
                        // unseen idle the moment this turn ended and started a whole
                        // new orchestrator turn to report the same finished agent.
                        // Only idle: a question or an error the orchestrator was shown
                        // but did not act on before its turn ended still wakes it,
                        // because that agent is stuck until someone does.
                        const agent = runtime.agent(id);
                        if (result.status === 'idle' && agent?.status === 'idle' && !agent.merging) {
                            launchWakeSeenRef.current.add(launchWakeKey(agent));
                        }
                        return result;
                    },
                    answerTerminalPrompt: (id: string, option: number) =>
                        launchRef.current?.answerPrompt(id, option) ??
                        Promise.resolve({ ok: false, error: 'Launch mode is not available here.' }),
                    closeTerminalAgent: (id: string, reason?: string) =>
                        launchRef.current?.close(id, reason) ??
                        Promise.resolve({ ok: false, error: 'Launch mode is not available here.' }),
                    mergeTerminalAgent: (id: string, opts: { keepWorktree?: boolean }) =>
                        launchRef.current?.merge(id, opts) ??
                        Promise.resolve({ ok: false, error: 'Launch mode is not available here.' }),
                    defaultLaunchCli: () => chatRef.current.launchDefaultCli ?? 'ask',
                    launchAlwaysDefaultModel: () => chatRef.current.launchAlwaysDefaultModel === true,
                    launchAutoSelectModels: () => chatRef.current.launchAutoSelectModels === true,
                    launchModelLow: () => chatRef.current.launchModelLow ?? null,
                    launchModelMedium: () => chatRef.current.launchModelMedium ?? null,
                    launchModelHigh: () => chatRef.current.launchModelHigh ?? null,
                    // Card 11: the tier efforts travel WITH the tier models,
                    // per launch (--effort), instead of only existing inside the
                    // model→effort map the launch server falls back to.
                    launchEffortLow: () => chatRef.current.launchEffortLow ?? null,
                    launchEffortMedium: () => chatRef.current.launchEffortMedium ?? null,
                    launchEffortHigh: () => chatRef.current.launchEffortHigh ?? null,
                    // Settings → Agents default effort: what every terminal agent
                    // runs at unless a tier or the setup card chose otherwise.
                    // Through chatRef so a Settings change applies to the next
                    // spawn without rebuilding the turn loop.
                    launchDefaultEffort: () => chatRef.current.defaultEffort ?? null,
                    launchAutoApproveAll: () => chatRef.current.launchAutoApproveAll === true,
                    // The terminal-agent setup card: show it, flip to 'awaiting',
                    // wait for the per-agent CLI + model + effort choices, then clear
                    // and resume — the same pause machinery as awaitSpawnChoice, with
                    // its own resolver on the handle.
                    //
                    // 🔴 This replaced an askUser pause whose answer was FREE TEXT
                    // ("OpenCode for a, Claude Code for the rest") that the handler
                    // parsed. The grammar was undiscoverable — a perfectly reasonable
                    // answer that named no agent ("OpenCode for whatever is the
                    // simplest") failed to parse and cancelled the batch — and it
                    // could only express a CLI, never a per-agent model or effort.
                    // The card returns DATA, so nothing is parsed and nothing is
                    // guessed.
                    askTerminalAgentSetup: async (agent: TerminalSpawnCardAgent) => {
                        patch({ pendingTerminalSpawn: agent });
                        setRunStatus(conversationId, 'awaiting');
                        const picked = await new Promise<TerminalSpawnChoice | null>((resolve) => {
                            const handle = runsRef.current.get(conversationId);
                            if (!handle) {
                                resolve(null);
                                return;
                            }
                            handle.answerTerminalSpawn = (choice) => {
                                handle.answerTerminalSpawn = undefined;
                                resolve(choice);
                            };
                        });
                        // 🔴 The CALLER clears the card. Every other pause site does
                        // this; the CLI ask did not, so after the user answered it the
                        // card stayed on screen for the rest of the turn, looking like
                        // it still wanted an answer.
                        patch({ pendingTerminalSpawn: undefined });
                        setRunStatus(conversationId, 'running');
                        return picked;
                    },
                    // "Use this CLI + model + effort for the rest of this
                    // conversation's terminal agents" — per conversation, in a
                    // ref for the same reason Orchestrate's is: the turn loop is
                    // built once at mount, so a state read here would be frozen.
                    rememberedTerminalSetup: () => terminalSetupPrefRef.current[conversationId] ?? null,
                    rememberTerminalSetup: (setup: TerminalSpawnSetup) => {
                        terminalSetupPrefRef.current[conversationId] = setup;
                    },
                    // — Create group —
                    searchDocs: (query: string, limit: number) => searchDocs(query, limit),
                    publishApp: async (folder: string) => {
                        // The handler guards this, but throwing a readable message beats a
                        // non-null assertion: handlePublishApp turns it into a tool result.
                        if (!run.projectRoot) throw new Error('no project folder is open');
                        const { install, fileName, sourceRepoUrl } = await packageAndInstallApp(
                            run.projectRoot,
                            folder,
                        );
                        return {
                            name: install.record.manifest.name,
                            id: install.record.manifest.id,
                            fresh: install.fresh,
                            fileName,
                            sourceRepoUrl,
                        };
                    },
                    // The App Store submission — the SAME pipeline the Store's
                    // publish wizard runs (validate → live GitHub check → AI review
                    // → save + push on approval). Throws a readable message on any
                    // failure so handlePublishToStore can hand the model a tool
                    // result instead of the turn dying.
                    storePublish: async (input: { name: string; description: string; category: string; repoUrl: string }) => {
                        // Field-level validation before spending the review: the exact
                        // same checks the wizard runs on submit.
                        const problem = validatePublishInput(input);
                        if (problem) throw new Error(problem);
                        // The local catalog seeds slug de-dup; a signed-out/failed cloud
                        // fetch just means the local file stands alone (never blocks).
                        const existing = await loadStoreApps().catch(() => []);
                        const repo = await checkGitHubRepo(input.repoUrl);
                        if (!repo.ok) throw new Error(repo.reason);
                        // No token streaming here — the review is shown to the user via
                        // the running-tool line, and the verdict lands in the tool result.
                        const review = await runStoreReview(input, repo, () => {});
                        if (review.decision !== 'approved') {
                            return { decision: review.decision, verdict: review.verdict, notes: review.notes };
                        }
                        const app = buildStoreApp(input, review);
                        const next = await addStoreApp(app, existing);
                        const cloud = await publishStoreApp(app);
                        return {
                            decision: review.decision,
                            verdict: review.verdict,
                            notes: review.notes,
                            appId: next[0]?.id ?? app.id,
                            cloudStatus: cloud.ok
                                ? ('published' as const)
                                : cloud.error === 'signed-out'
                                  ? ('signed-out' as const)
                                  : ('failed' as const),
                        };
                    },
                    // Never throws: a probe failure IS the report the model needs to
                    // see, so it comes back as one rather than aborting the turn.
                    previewCheck: async (folder: string) => {
                        const root = run.projectRoot ?? '';
                        const appAbs =
                            folder === '.' ? root : `${root.replace(/\/+$/, '')}/${folder.replace(/^\.?\/+/, '')}`;
                        try {
                            const probe = await probeApp(appAbs);
                            const problems =
                                probe.pageErrors.length + probe.consoleErrors.length + probe.failedResources.length;
                            return {
                                report: formatProbeReport(probe),
                                summary: !probe.ok
                                    ? 'build failed'
                                    : probe.blank
                                      ? 'blank frame'
                                      : problems > 0
                                        ? `${problems} issue${problems === 1 ? '' : 's'}`
                                        : 'rendered OK',
                            };
                        } catch (err) {
                            return {
                                report: `Error running the preview check: ${err instanceof Error ? err.message : String(err)}`,
                                summary: 'error',
                            };
                        }
                    },
                    // — worktree group —
                    // Through refs: the real mergeWorktree/removeWorktree useCallbacks
                    // are defined AFTER this loop, and the loop is never rebuilt.
                    // 🔴 A merge FOLLOWS THE USER only when the user is the one asking and is
                    // looking at this chat (turn/mergeFocus.ts has the why). Read at call
                    // time, from refs — this context is built once per turn, and a turn can
                    // outlive the user's navigation.
                    mergeWorktree: () =>
                        mergeWorktreeRef.current(conversationId, {
                            background: mergeStaysInBackground({
                                isSubagent: Boolean(
                                    conversationsRef.current.find((c) => c.id === conversationId)?.orchestratorId,
                                ),
                                isActiveChat: activeIdRef.current === conversationId,
                            }),
                        }),
                    leaveWorktree: () => removeWorktreeRef.current(conversationId),
                    notifyGitChanged: () => {
                        window.dispatchEvent(new Event('chatoss:git-refresh'));
                        window.dispatchEvent(new Event('chatoss:files-changed'));
                    },
                    // — shell group —
                    autonomy: () => autonomyRef.current,
                    allowedCommands: () => allowedCommandsRef.current,
                    addAllowedCommand: (pattern: string) => {
                        allowedCommandsRef.current = [...allowedCommandsRef.current, pattern];
                        onAddAllowedCommandRef.current?.(pattern);
                    },
                    // — http group —
                    // The real Tauri bridge (Rust carries the SSRF guard); the
                    // handler applies the approval gate and redaction.
                    httpTransport: {
                        request: (req: Parameters<typeof agentHttpRequest>[0]) => agentHttpRequest(req),
                        get: (url: string) => agentHttpRequest({ url }),
                    } as AgentHttpTransport,
                    // 🔴 The CURRENT mode, not run.mode: a user who switches Agent → Auto
                    // while an approval card is up has the next command judged by the new
                    // one.
                    currentMode: (): CodeMode => {
                        const current =
                            conversationsRef.current.find((c) => c.id === conversationId)?.mode ?? defaultModeRef.current;
                        return isRemix ? coerceRemixMode(current) : current;
                    },
                    // Commands run through agent_exec (Rust), not the interactive shell:
                    // captured, echoed into the agent's OWN hidden terminal, bounded by a
                    // COMMAND-AWARE timeout (execTimeoutMs — release builds and CI waits get
                    // 30 min, everything else 2), and cancellable. execId is minted here
                    // because agentExec blocks until the child finishes, so Rust can't hand
                    // us an id to cancel with first; tying it to the turn's signal is what
                    // makes Stop kill a slow build promptly instead of waiting out the cap.
                    execCommand: async (command: string, cwd: string | null) => {
                        const execId = createId();
                        const onAbort = () => void agentKill(execId);
                        if (run.signal.aborted) onAbort();
                        else run.signal.addEventListener('abort', onAbort, { once: true });
                        try {
                            // agentExec is bounded on the RUST side (timeoutMs kills
                            // the child and resolves the command with timedOut: true)
                            // and raced against abort via agentKill(execId) above; a
                            // JS-side raceTimeout would misreport a long-but-healthy
                            // release build (execTimeoutMs allows 30 minutes) as a
                            // timeout. See docs/lint-guards.md.
                            // unraced-invoke: exempt — bounded server-side, abort-raced.
                            return await agentExec({
                                command,
                                cwd: cwd ?? run.projectRoot,
                                echoToPtyId: codeRef.current.agentPtyIdRef.current,
                                timeoutMs: execTimeoutMs(command),
                                execId,
                            });
                        } finally {
                            run.signal.removeEventListener('abort', onAbort);
                        }
                    },
                    currentCwd: (rawCwd: unknown) => {
                        const needle = rawCwd === undefined || rawCwd === null ? '' : String(rawCwd).trim();
                        if (!needle) {
                            return { cwd: run.projectRoot, label: run.projectRoot ?? '.' };
                        }
                        // Only folders the user has themselves opened — the same
                        // whitelist the file tools' `project` arg resolves against.
                        const candidates = [
                            ...(run.projectRoot ? [run.projectRoot] : []),
                            ...codeRef.current.recentProjects.filter((p) => p !== run.projectRoot),
                        ];
                        const resolved = resolveRecentProject(needle, candidates);
                        if (!resolved.ok) return { error: resolved.error };
                        return { cwd: resolved.value, label: resolved.value };
                    },
                    // — ⏳ durable-execution group (background tasks, monitors, memory) —
                    // run_in_background: spawn through the Rust background command
                    // (returns a task id IMMEDIATELY — the turn is not blocked) and
                    // register the task so the done event + wake effect can deliver
                    // its completion to THIS conversation.
                    execCommandBackground: async (command: string, cwd: string | null) => {
                        // 🔴 DUPLICATE DETECTION — the 2026-09-08 release bug:
                        // the SAME `npm run tauri build` was started twice in
                        // one session (a hidden resumed turn re-ran it) and the
                        // two builds raced on the same target dir. Refuse a
                        // second spawn of an identical RUNNING command in the
                        // same cwd — the model must check the existing task
                        // instead of racing it.
                        const effectiveCwd = cwd ?? run.projectRoot;
                        const duplicate = findDuplicateBackgroundTask(backgroundTasksRef.current, command, effectiveCwd);
                        if (duplicate) {
                            throw new Error(
                                `An identical background task is already running (task id ${duplicate.taskId}, started ${formatBackgroundElapsed(Date.now() - duplicate.startedAtMs)} ago). Do NOT start a second one — two copies of the same command race on the same files. Check the existing task with check_background_task (task_id "${duplicate.taskId}") and wait for it to finish.`,
                            );
                        }
                        // Raced: the spawn is an async Rust command; a wedged bridge must
                        // surface as a tool error, never park the turn.
                        const started = await raceTimeout(
                            agentExecBackground({
                                command,
                                cwd: cwd ?? run.projectRoot,
                                echoToPtyId: codeRef.current.agentPtyIdRef.current,
                            }),
                            30_000,
                        );
                        if (started === TIMED_OUT || started === ABORTED) {
                            throw new Error('agent_exec_background did not answer within 30s — the terminal bridge is not responding');
                        }
                        const taskId = started;
                        backgroundTasksRef.current.start({
                            taskId,
                            conversationId,
                            command,
                            cwd: cwd ?? run.projectRoot,
                            startedAtMs: Date.now(),
                        });
                        // Rust schedules the worker BEFORE returning the id and emits the
                        // done event the moment the child exits — for an instant-exit
                        // command (bad cwd, missing binary, `true`) that event can beat
                        // this registration. The listener stashes done payloads it does
                        // not recognize; reconcile now so the task is never left
                        // "running" forever with no wake.
                        const early = pendingDoneRef.current.get(taskId);
                        if (early) {
                            pendingDoneRef.current.delete(taskId);
                            backgroundTasksRef.current.update(taskId, {
                                status: early.status,
                                output: early.output,
                                exitCode: early.exitCode,
                                finishedAtMs: Date.now(),
                            });
                            setDurableWakeTick((tick) => tick + 1);
                        }
                        return taskId;
                    },
                    backgroundTasks: () => backgroundTasksRef.current,
                    cancelBackgroundTask: (taskId: string) => {
                        // 🔴 FIRE-AND-FORGET by the same rule as
                        // stopBackgroundTask: the OUTCOME arrives on the done
                        // event (Rust marks the task cancelled), not on this
                        // promise — and an unraced await of a PTY-bridge call
                        // is the v1.14.3 hang class. The registry entry is
                        // already removed by the handler before this runs,
                        // which is what silences the wake.
                        if (hasDesktopBridge()) void agentKill(taskId);
                    },
                    backgroundTaskStatusFromRust: async (taskId: string) => {
                        // Raced like every other bridge await in a turn; a timeout reads
                        // as "unknown" to the handler, which says so to the model.
                        const status = await raceTimeout(agentExecBackgroundStatus(taskId), 10_000);
                        return status === TIMED_OUT || status === ABORTED ? null : status;
                    },
                    monitors: () => monitorsRef.current,
                    startMonitor: (spec: {
                        conversationId: string;
                        condition: MonitorCondition;
                        intervalMs: number;
                        timeoutMs: number;
                    }) => {
                        const monitor = monitorsRef.current.start({
                            id: createId(),
                            conversationId: spec.conversationId,
                            projectRoot: run.projectRoot,
                            condition: spec.condition,
                            intervalMs: spec.intervalMs,
                            timeoutMs: spec.timeoutMs,
                            startedAtMs: Date.now(),
                        });
                        // Bump the wake trigger so the poller effect re-arms with
                        // the new monitor (the registry is mutated in place).
                        setDurableWakeTick((tick) => tick + 1);
                        return monitor;
                    },
                    readMemory: () => readProjectMemory(run.projectRoot),
                    writeMemory: async (content: string) => {
                        if (!run.projectRoot) throw new Error('no project folder is open');
                        await writeFileInProject(run.projectRoot, MEMORY_FILE_NAME, content);
                        // The gauge's mirror of the last known content (turns re-read disk).
                        memoryCacheRef.current.set(run.projectRoot, content);
                    },
                    // — board group —
                    boardExecutor: kanbanExecutor,
                    boardId: run.boardId,
                    // 🔴 "Out of scope for THIS surface", not "exists". Kanban IS the
                    // projects app — create_project/open_project/rename_project/
                    // delete_project are its own verbs. Code refuses them (a coding
                    // chat has no business restructuring the user's boards), which is
                    // what this gate has always meant; naming the surface makes that
                    // explicit rather than assuming the only caller is Code.
                    isProjectLevelTool: (name: string) => surface !== 'kanban' && HYBRID_PROJECT_TOOLS.has(name),
                    isReadOnlyBoardTool: (name: string) => READONLY_KANBAN_TOOLS.has(name),
                    markBoardMutated: () => {
                        boardMutated = true;
                        // The executor appends to this list as create_project runs;
                        // re-read it here (the one place a board tool is known to have
                        // succeeded) so the turn-end report is current.
                        if (kanbanExecutor) turnCreatedBoardIds = kanbanExecutor.createdBoardIds;
                    },
                    // — file group —
                    isMutatingFileTool: (name: string) => MUTATING_CODE_TOOLS.has(name),
                    recordedChanges: () => codeExecutor.recordedChanges,
                    readCache: fileReadCache,
                    editRetries: editRetryTracker,
                    unfoldedReads,
                    foldReads,
                    reflectEdits: () => reflectEdits(codeExecutor),
                    notifyFilesChanged: (paths: string[]) => {
                        window.dispatchEvent(new CustomEvent('chatoss:files-changed', { detail: { paths } }));
                    },
                    notifyCommandRan: () => {
                        // A command may have changed the git state (checkout, new branch,
                        // commit) — re-read now rather than waiting for a window-focus event.
                        window.dispatchEvent(new Event('chatoss:git-refresh'));
                        // …and may have added or removed files (rm, touch, mkdir, git clean)
                        // — re-list so the change shows without a reopen.
                        window.dispatchEvent(new Event('chatoss:files-changed'));
                        // …and may even have removed this chat's worktree folder out of band
                        // (the agent running `git worktree remove` on its own cwd, which it
                        // shouldn't but might). Reconcile against disk so the footer falls
                        // back to the parent branch instead of hanging on a dead path.
                        void reconcileWorktreeRef.current(conversationId).catch(() => {});
                    },
                };

                // NO tool-round COUNT cap. A real coding turn (explore many files +
                // edit several + run/verify) legitimately calls dozens of tools and may
                // run for a long time, and a count cap cut investigations off mid-task.
                // The loop ends when the model stops calling tools or the user Stops.
                // fitToContext still bounds request size.
                // Cloud providers can stream a phrase loop forever while producing
                // neither a tool call nor a useful answer. Abort early and retry once
                // with tool_choice=required. A separate end-of-round check catches a
                // short "let me inspect…" promise that stops before it repeats.
                let runawayRetriesLeft = isCloud ? 1 : 0;
                let promisedActionRetriesLeft = isCloud ? 1 : 0;
                let forceCloudToolChoice = isCloud && run.requireInitialTool;
                const MAX_STREAM_RETRIES = 2;
                let streamRetriesLeft = MAX_STREAM_RETRIES;
                // Empty-reply guard: a cloud model under load (or any model at a context
                // limit) can return a stream that completes with `done: true` but emits
                // NO content and NO tool calls — a "successful" empty answer. Without this
                // guard the turn ended silently ("thinks for a moment then ends") with an
                // empty assistant message and no error. Retry once with a nudge, then if
                // it stays empty surface a user-visible message so the turn doesn't end
                // blank. (Cloud hiccups mid-stream throw StreamInterruptedError and take
                // the retry path above; this is for the error-free-but-empty case.)
                const MAX_EMPTY_REPLIES = 1;
                let emptyReplyRetriesLeft = MAX_EMPTY_REPLIES;
                // Degenerate-stub guard: after a dedup restart, a self-verification
                // pass, or an aborted re-stream, a model can end the turn with only a
                // bare confirmation token ("Verified.") instead of a real answer — the
                // real answer was reset out of `acc` before the corrective re-stream,
                // so the stub becomes the ENTIRE final reply (the reported "the reply
                // disappears, then it just says Verified" bug). Retry once with a
                // nudge; if the model still produces only a stub, cut the stub out of
                // the transcript so the user sees the tool record instead of a
                // one-word "answer".
                const MAX_STUB_REPLIES = 1;
                let stubReplyRetriesLeft = MAX_STUB_REPLIES;
                // Auto-runner ("Work through board"): when the model stops, re-prime it to
                // keep working the board, up to this many times.
                let continuationsLeft = run.autoRun ? MAX_BOARD_CONTINUATIONS : 0;
                // 🔴 The SCOPING BUDGET counter (Orchestrate + Launch). Spans the whole
                // TURN, not a round: the failure it exists to stop was 16 investigation
                // calls that each looked like "the next bounded step", spread across
                // rounds. Only counts while nothing has been delegated yet — see
                // scopingBudgetSpent in turn/orchestratorGuard.ts.
                let scopingCallsUsed = 0;
                // Calls refused this turn for ending with a history placeholder — see
                // turn/historyPlaceholderGuard.ts. Escalates once, on the Nth.
                let placeholderRefusals = 0;
                // 🔎 PR Review: the report to the user must be a short, structured list, not paragraphs
                // (lib/prReviewBriefing.ts). `reviewedPrThisTurn` flips when this turn loaded a PR (a
                // follow-up answer in prose is not a report), and the model gets ONE rewrite request.
                let reviewedPrThisTurn = false;
                // The turn after a budget stop IS the briefing the stopped review owed, though it loads no PR of its
                // own. Consumed by the first turn that is not a hidden wake, in whatever mode it runs.
                if (!run.hiddenWake && briefingOwedRef.current.take(conversationId) && isPrReviewMode(run.mode)) reviewedPrThisTurn = true;
                let briefingRetriesLeft = isPrReviewMode(run.mode) ? 1 : 0;

                for (let round = 0; ; round += 1) {
                    const fitted = fitToContext(messages, modelContext, { toolTokens: run.toolTokens });
                    const accAtRoundStart = acc;
                    const thinkingAtRoundStart = thinking;

                    let roundThink = run.think;
                    let roundMessages = fitted.messages;
                    let roundContent = '';
                    let toolCalls: ToolCall[] = [];
                    let gaveUp = false;

                    // The immediately-preceding assistant answer, for the
                    // context-salience repetition detector (hasPriorAnswerRepetition
                    // in guardRunawayOutput). Computed from the fitted conversation
                    // ONCE per round, before any corrective retry replaces
                    // roundMessages — so the detector always compares against the
                    // real prior answer, not a nudge. Skips assistant turns that were
                    // pure tool-call requests (no prose content).
                    let priorAssistantContent = '';
                    for (let i = fitted.messages.length - 1; i >= 0; i -= 1) {
                        const m = fitted.messages[i];
                        if (m.role === 'assistant' && m.content && m.content.trim()) {
                            priorAssistantContent = m.content;
                            break;
                        }
                    }

                    for (;;) {
                        // 🔴 Honor Stop BETWEEN tool rounds: without this, an abort that
                        // lands while tools execute (after streamChat already returned)
                        // is ignored — the loop finishes the tools and immediately starts
                        // a fresh inference round, so the agent "keeps working" after the
                        // user clicked Stop. Throwing an AbortError-shaped error here
                        // lands in the catch below, which finalizes the partial reply as
                        // "_Stopped._" exactly like a mid-stream abort. (streamChat itself
                        // already honors the signal; this closes the gap between rounds.)
                        if (run.signal.aborted) {
                            const stopped = new Error('Aborted');
                            stopped.name = 'AbortError';
                            throw stopped;
                        }
                        acc = accAtRoundStart;
                        thinking = thinkingAtRoundStart;
                        roundContent = '';
                        toolCalls = [];

                        const makeStream = (signal: AbortSignal) =>
                            streamChat(
                                {
                                    model: run.model,
                                    think: roundThink,
                                    numCtx: fitted.numCtx,
                                    messages: roundMessages,
                                    tools,
                                    keepAlive: '30m',
                                    // Cloud models: tag the section + forward the
                                    // web-search flag (becomes x-chatoss-app /
                                    // x-chatoss-web-search headers). Local models
                                    // ignore both.
                                    appTag: 'code',
                                    webSearch: run.webSearch && isOpenRouter,
                                    // Only the OpenRouter branch reads this. Require a
                                    // real call for clear action requests and corrective
                                    // retries; later tool rounds return to normal auto.
                                    toolChoice: forceCloudToolChoice ? 'required' : undefined,
                                },
                                signal,
                            );

                        let roundUsage: { promptTokens: number; completionTokens: number } | undefined;
                        // Prompt size for THIS round's live gauge — computed once here,
                        // never per chunk. roundMessages is fixed for the duration of the
                        // `for await` below (a corrective retry `continue`s and re-enters
                        // this block, re-pricing the replacement messages), so hoisting is
                        // exact, not an approximation. See patchLiveTokenEstimate.
                        const roundPromptTokens = estimateConversationTokens(roundMessages);

                        try {
                            // Always guard answer prose on cloud: a provider can stream
                            // a phrase loop forever. Reasoning itself is never time-capped —
                            // an agent may think and run tools for as long as it needs, and
                            // the user's Stop button is the only limit.
                            const stream = isCloud
                                ? guardRunawayOutput(makeStream, run.signal, priorAssistantContent)
                                : makeStream(run.signal);
                            for await (const chunk of stream) {
                                if (chunk.thinking) {
                                    if (thinkingStart === null) thinkingStart = Date.now();
                                    // Same fix as the content accumulator below: a fresh
                                    // round's thinking picks up right where the round-start
                                    // snapshot left off, with no separator from a prior
                                    // round's trace unless we add one here.
                                    thinking += `${thinking === thinkingAtRoundStart && thinking ? '\n\n' : ''}${chunk.thinking}`;
                                    // 🔴 O(1), and FREE when unobserved (one Map
                                    // lookup) — see lib/engineProgress.ts's two
                                    // invariants. This is how an .aip caller
                                    // watching `engine.progress` sees a real
                                    // engine run stream; almost no turn has a
                                    // watcher, so this must not cost them
                                    // anything. Never build an event here.
                                    reportEngineThinking(conversationId, chunk.thinking);
                                }
                                if (chunk.content) {
                                    if (thinkingStart !== null && thinkingMs === undefined) {
                                        thinkingMs = Date.now() - thinkingStart;
                                    }
                                    // A new round's first chunk lands right after a prior
                                    // "⚙ tool — result" annotation with no separator at all —
                                    // without this, the prose runs into that line instead of
                                    // starting on its own line.
                                    acc += `${!roundContent && acc ? '\n\n' : ''}${chunk.content}`;
                                    roundContent += chunk.content;
                                    // O(1) + free when unobserved (see above).
                                    reportEngineToken(conversationId, chunk.content);
                                }
                                if (chunk.toolCalls?.length) toolCalls.push(...chunk.toolCalls);
                                if (chunk.usage) roundUsage = chunk.usage;
                                if (chunk.thinking || chunk.content) {
                                    patchLiveTokenEstimate(
                                        roundPromptTokens,
                                        roundContent,
                                        thinking.slice(thinkingAtRoundStart.length),
                                    );
                                }
                                flush();
                            }
                            recordRoundTokens(
                                roundMessages,
                                roundContent,
                                thinking.slice(thinkingAtRoundStart.length),
                                roundUsage,
                            );
                            break;
                        } catch (err) {
                            if (err instanceof RunawayOutputError && runawayRetriesLeft > 0 && !run.signal.aborted) {
                                runawayRetriesLeft -= 1;
                                roundThink = false;
                                // Pick the nudge by failure mode. A phrase loop is
                                // "stop narrating, call a tool"; a restatement is
                                // "answer the new question, don't re-print the old
                                // answer" — and must NOT force a tool call, because
                                // the turn may be a conversational follow-up with no
                                // tool to call.
                                const isRestatement = err.kind === 'restatement';
                                roundMessages = [
                                    ...fitted.messages,
                                    { role: 'system', content: isRestatement ? RUNAWAY_RESTATEMENT_NUDGE : RUNAWAY_OUTPUT_NUDGE },
                                ];
                                forceCloudToolChoice = isRestatement ? false : useTools;
                                recoveryNotice = RUNAWAY_OUTPUT_NOTICE;
                                thinkingStart = null;
                                continue;
                            }
                            if (err instanceof RunawayOutputError) {
                                const giveUp = err.kind === 'restatement'
                                    ? '_The cloud model kept re-stating its previous answer instead of replying to your latest message. Try rephrasing your question, or choose a different model._'
                                    : RUNAWAY_OUTPUT_GIVEUP;
                                acc = appendBlock(accAtRoundStart, giveUp);
                                thinking = thinkingAtRoundStart;
                                recoveryNotice = RUNAWAY_OUTPUT_NOTICE;
                                flush();
                                gaveUp = true;
                                break;
                            }
                            if (
                                err instanceof StreamInterruptedError &&
                                !err.preStream &&
                                streamRetriesLeft > 0 &&
                                !run.signal.aborted
                            ) {
                                streamRetriesLeft -= 1;
                                await new Promise((resolve) =>
                                    setTimeout(resolve, 400 * (MAX_STREAM_RETRIES - streamRetriesLeft)),
                                );
                                if (run.signal.aborted) throw err;
                                continue;
                            }
                            throw err;
                        }
                    }

                    // Do NOT fold reads here just because the model "saw" them once —
                    // the model is stateless per request, so folding after one round
                    // destroys its working set (see unfoldedReads above). Reads fold
                    // only when superseded by a fresh read, or at end of turn.
                    // Duplicate suppression is deliberately scoped to ONE assistant
                    // tool-call batch. If the model asks again in a later round, that
                    // is a fresh read request and must return actual content.
                    fileReadCache.invalidateAll();

                    if (roundContent.includes('⚙')) sawGear = true;
                    if (gaveUp) break;

                    // Empty-reply guard (see MAX_EMPTY_REPLIES). The stream finished
                    // without error but produced no answer text and no tool calls. This
                    // happens with cloud models under load / near the context window on
                    // long conversations: the daemon returns a `done: true` stream with
                    // zero tokens. Nudge once and re-stream; if it stays empty, end the
                    // turn with a visible message (so the user knows it failed instead
                    // of the conversation ending blank) rather than silently finishing.
                    if (roundContent.trim().length === 0 && toolCalls.length === 0) {
                        // 🔴 If the self-verification pass discarded a REAL answer
                        // and the corrective re-stream came back empty, restore the
                        // verified answer instead of ending blank (the model checked
                        // it and had nothing to add — an empty verify response means
                        // the original answer stood).
                        if (verified && discardedAcc && discardedAcc.trim().length > 0) {
                            acc = discardedAcc;
                            thinking = thinkingAtRoundStart;
                            recoveryNotice = undefined;
                            finalProse = stripToolAnnotations(discardedAcc);
                            finalAnswerEmitted = true;
                            flush();
                            break;
                        }
                        if (emptyReplyRetriesLeft > 0 && !run.signal.aborted) {
                            emptyReplyRetriesLeft -= 1;
                            messages.push({
                                role: 'system',
                                content:
                                    'Your previous response was empty — you produced no text and made no tool calls. ' +
                                    'Respond now with your answer, or call a tool if you need to investigate first. ' +
                                    'Do not return an empty response.',
                            });
                            continue;
                        }
                        note(
                            `_The model returned an empty response${
                                isCloudModelName(run.model)
                                    ? ` — this cloud model may be overloaded or hitting a limit. Try sending again, or pick a different model from the model picker (cloud or local) and retry._`
                                    : ` — try sending again._`
                            }`,
                        );
                        break;
                    }

                    // 🔴 Within-stream duplication guard (BUG 2). A cloud model can
                    // emit its complete answer and then immediately re-emit the EXACT
                    // SAME answer in one stream — two full copies in `roundContent` /
                    // `acc`. The phrase-loop detector (4+ repeats of a 7-word phrase)
                    // doesn't catch a SINGLE doubling (each phrase count is only 2),
                    // and the context-salience detector compares against the PREVIOUS
                    // turn's answer, not the current stream's first half — so neither
                    // guard trips. Detect the doubling by comparing the second half of
                    // the answer against the first half via shingle overlap (the same
                    // Jaccard detector used for cross-turn restatement), and if it IS
                    // a restatement, truncate `acc` and `roundContent` to a single
                    // copy. This runs BEFORE the self-verification / promised-action
                    // retries so they see the de-duplicated content (and won't be
                    // confused by the doubled text). `finalAnswerEmitted` is set so no
                    // corrective retry re-streams the now-complete answer a third time.
                    if (toolCalls.length === 0 && roundContent.trim().length > 0) {
                        const words = roundContent.trim().split(/\s+/);
                        if (words.length >= 120) {
                            const mid = Math.floor(words.length / 2);
                            const firstHalf = words.slice(0, mid).join(' ');
                            const secondHalf = words.slice(mid).join(' ');
                            if (hasPriorAnswerRepetition(secondHalf, firstHalf)) {
                                // The second copy starts somewhere in roundContent.
                                // Find its beginning by locating the first few words of
                                // the second half WITHIN the second half of the text (the
                                // model may have minor whitespace differences between the
                                // copies). Search from the midpoint so we don't match
                                // the same phrase inside the first copy.
                                const probe = secondHalf.slice(0, 60);
                                const probeWords = probe.split(/\s+/).slice(0, 5).join(' ');
                                const searchFrom = Math.floor(roundContent.length / 2);
                                let splitIdx = roundContent.indexOf(probeWords, searchFrom);
                                if (splitIdx <= 0) splitIdx = firstHalf.length;
                                // Strip trailing whitespace/separator from the first copy.
                                const single = roundContent.slice(0, splitIdx).replace(/\s+$/, '');
                                const removed = roundContent.length - single.length;
                                acc = acc.slice(0, acc.length - removed).replace(/\s+$/, '');
                                roundContent = single;
                                finalAnswerEmitted = true;
                                flush();
                            }
                        }
                    }

                    if (toolCalls.length === 0) {
                        // 🔴 Degenerate-stub guard (the "Verified." bug). After a
                        // dedup/restart, a self-verification pass, or an aborted
                        // re-stream, the model can end the turn with ONLY a bare
                        // confirmation token ("Verified.") and no answer. The
                        // corrective paths above reset `acc` to the round start, so
                        // the real answer is no longer on screen — accepting the
                        // stub would leave the user with a one-word reply and
                        // nothing else. Retry once with a corrective nudge; if the
                        // model still only confirms, cut the stub OUT of the
                        // transcript (the user keeps the tool record instead of a
                        // bare "Verified.") rather than silently accepting it as
                        // the answer.
                        //
                        // Gated to turns that had ANY tool use — `useTools`
                        // advertises the schemas, or an earlier round actually
                        // called one (toolCallCount > 0) — or that went through a
                        // self-verification pass (`verified`), which can fire even
                        // for a non-tool-capable model. A plain conversational
                        // model may legitimately answer "Paris." to a question.
                        // `verified` also widens the match: after a self-verification
                        // pass, a bare "ok"/"done" is the same forbidden confirmation.
                        if ((useTools || toolCallCount > 0 || verified) && isDegenerateStubReply(roundContent, verified)) {
                            // The stub is this round's entire content, so it sits at
                            // the END of acc (acc = roundStart + separator + stub).
                            const accWithoutStub = cutTrailingStub(acc, roundContent);
                            // 🔇 QUIET-ACK ALIAS (the wake-turn "Verified." bug): the
                            // hidden wake prompt (background task finished / monitor
                            // matched) asks the model to reply with exactly ⏳ when
                            // there is nothing to add — but models routinely answer
                            // with a different bare acknowledgement instead
                            // ("Verified.", "done.", "ok"). Same meaning, wrong
                            // token: nudging it and painting "_The model's final
                            // reply was only a bare "Verified." … it has been
                            // dropped._" appended visible plumbing to a conversation
                            // that had ALREADY ended with the agent's summary. In a
                            // wake turn that ran no tools and has no other content,
                            // the bare ack IS the quiet acknowledgment — collapse it
                            // to QUIET_ACK, which quietTurns.ts hides (and the
                            // unread-dot quietAck check matches), so the
                            // conversation just ends with the summary. Wake turns
                            // that DID work (tools, accumulated content) fall
                            // through to the normal drop path below, as does any
                            // user-visible turn.
                            if (
                                run.hiddenWake &&
                                !run.autoRun &&
                                toolCalls.length === 0 &&
                                toolCallCount === 0 &&
                                stubCleanContent(accWithoutStub).length === 0 &&
                                isVerifyStubReply(roundContent, true)
                            ) {
                                acc = QUIET_ACK;
                                roundContent = QUIET_ACK;
                                finalProse = QUIET_ACK;
                                thinking = '';
                                thinkingMs = undefined;
                                recoveryNotice = undefined;
                                finalAnswerEmitted = true;
                                flush();
                                break;
                            }
                            // 🔴 A "Verified."-style confirmation right after the
                            // SELF-VERIFICATION pass means the model checked its
                            // claims and nothing changed: restore the verified
                            // answer it discarded — that IS the final answer, and
                            // losing it to a stub is exactly the reported bug. No
                            // retry: the model already did its check.
                            if (
                                verified &&
                                discardedAcc &&
                                discardedAcc.trim().length > 0 &&
                                isVerifyStubReply(roundContent, true)
                            ) {
                                acc = discardedAcc;
                                thinking = thinkingAtRoundStart;
                                recoveryNotice = undefined;
                                finalProse = stripToolAnnotations(discardedAcc);
                                finalAnswerEmitted = true;
                                flush();
                                break;
                            }
                            if (stubReplyRetriesLeft > 0 && !run.signal.aborted) {
                                stubReplyRetriesLeft -= 1;
                                acc = accWithoutStub;
                                thinking = thinkingAtRoundStart;
                                flush();
                                messages.push({ role: 'system', content: STUB_REPLY_NUDGE });
                                continue;
                            }
                            // Retry exhausted. A verification confirmation is never
                            // an answer — drop it so the transcript ends with the
                            // real tool record (or a clear notice), never a bare
                            // "Verified.". Any other single word (a factual terse
                            // reply) falls through and stays as the answer.
                            if (isVerifyStubReply(roundContent, verified)) {
                                // If the stub retry hit the 1-retry budget, roundContent
                                // still holds the last stub — reuse accWithoutStub so
                                // both are cleared by the same splice.
                                const without = !roundContent.trim() ? accWithoutStub : cutTrailingStub(acc, roundContent);
                                acc = without;
                                // The transcript must never end on a bare tool trail:
                                // if real work (a tool record) survives the splice,
                                // explain the cut; if nothing remains, state that the
                                // stub was dropped outright. The notice doubles as the
                                // turn's closing prose so replayTurns never records an
                                // empty final assistant turn. (Skip appending when a
                                // previous auto-run round already painted it.)
                                const droppedNotice = acc.trim() ? STUB_REPLY_TRIMMED_NOTICE : STUB_REPLY_NOTICE;
                                if (!acc.trim().endsWith(droppedNotice)) note(droppedNotice);
                                // 🔴 Auto-run ("Work through board"): don't END the
                                // run over a stub — trim it and fall through to the
                                // auto-run continuation below, which re-primes the
                                // model for the next card. roundContent carries the
                                // notice so the fall-through `finalProse = roundContent`
                                // keeps it as the closing prose (and the stub can
                                // never land in finalProse/replayTurns).
                                if (run.autoRun && continuationsLeft > 0) {
                                    roundContent = droppedNotice;
                                    flush();
                                } else {
                                    roundContent = '';
                                    finalProse = droppedNotice;
                                    break;
                                }
                            }
                        }
                        // A short version of the same failure may stop before the
                        // repetition watchdog trips: "Let me inspect the repo…" and
                        // then the turn simply ends. Discard that narration, confront
                        // the model with the protocol violation, and require a tool on
                        // the corrective OpenRouter request.
                        //
                        // 🔴 Gated on !finalAnswerEmitted: once the model produced a
                        // complete answer this turn (including a de-duplicated one),
                        // do NOT discard it for a promised-action retry — that would
                        // re-stream the just-completed answer (BUG 2).
                        if (
                            !finalAnswerEmitted &&
                            isCloud &&
                            useTools &&
                            !readOnly &&
                            promisedActionRetriesLeft > 0 &&
                            promisesToolAction(roundContent) &&
                            !run.signal.aborted
                        ) {
                            promisedActionRetriesLeft -= 1;
                            acc = accAtRoundStart;
                            thinking = thinkingAtRoundStart;
                            flush();
                            messages.push({ role: 'system', content: PROMISED_ACTION_NUDGE });
                            forceCloudToolChoice = true;
                            recoveryNotice = RUNAWAY_OUTPUT_NOTICE;
                            continue;
                        }
                        // 🔎 PR Review's report must keep its shape (title, verdict, sections of short
                        // bullets — never paragraphs). When the final answer of a review turn does not,
                        // the model gets ONE rewrite request: the visible draft is cut like every other
                        // corrective retry, the draft rides inside the system nudge (replay history drops
                        // system messages, so the paragraph version is never imitated next turn), and
                        // the second answer stands whatever it looks like.
                        if (
                            isPrReviewMode(run.mode) &&
                            reviewedPrThisTurn &&
                            !finalAnswerEmitted &&
                            briefingRetriesLeft > 0 &&
                            !run.signal.aborted
                        ) {
                            const briefingProblems = lintBriefing(roundContent);
                            if (briefingProblems.length > 0) {
                                briefingRetriesLeft -= 1;
                                // SAVE the draft (the same fallback the self-verification pass keeps) and mark the
                                // turn verified: no second verification pass over the rewrite, and a bare
                                // "Verified." / empty reply restores the draft instead of replacing it.
                                discardedAcc = acc;
                                verified = true;
                                briefingRewritePending = true;
                                acc = accAtRoundStart;
                                thinking = thinkingAtRoundStart;
                                flush();
                                messages.push({ role: 'system', content: briefingNudge(briefingProblems, roundContent) });
                                continue;
                            }
                        }
                        // Reaching here means no rewrite was requested this round: the answer stands.
                        briefingRewritePending = false;
                        finalProse = roundContent;
                        // Self-verification (at most once): if the model imitated a tool
                        // line (sawGear) or claimed a change while NO file was actually
                        // written, confront it with the real recorded changes.
                        //
                        // 🔴 Orchestrate mode is EXEMPT: the orchestrator DELEGATES — it
                        // never edits files itself, so fileMutated and boardMutated are
                        // always false for it, and its closing summary naturally mentions
                        // words like "fixed", "changed", "updated" while describing what
                        // its SUB-AGENTS did (not what it did). That makesCodeClaims match
                        // a permanent false positive that fires on EVERY orchestrator
                        // summary, discarding the final answer, confronting the model
                        // with "(no files were changed)", and telling it to call
                        // edit_file — which prolongs the turn (the orchestrator re-checks
                        // or re-streams instead of ending) and in the reported bug kept
                        // the run stuck on "Working…" because the verify re-stream looped
                        // back through the orchestrator model-stopped path. The
                        // orchestrator's honesty invariant is delegation + auto-merge, not
                        // file-level self-verification.
                        //
                        // 🔴 Also gated on !finalAnswerEmitted: the within-stream
                        // duplication guard may have already truncated the answer to a
                        // single copy and marked it complete — re-streaming it through
                        // self-verification would risk duplicating it again (BUG 2).
                        if (!verified && !finalAnswerEmitted && !isOrchestrateMode(run.mode)) {
                            // 🔴 A migrated surface reconciles against ITS OWN state.
                            // The check is the same shape in every engine this
                            // replaces — "the prose claims a change and nothing
                            // mutated, so confront it with the truth, once" — but
                            // the truth differs: Connect's is the live MCP
                            // connections, Code's is the files it actually wrote.
                            // Using Code's here would confront a Connect agent with
                            // "(no files were changed)", which is true and useless.
                            if (surfacePorts) {
                                // 🔴 OR the ENGINE's own mutation signals in. A surface
                                // whose tools ARE the engine's (Kanban edits through the
                                // shared board executor) mutates without its own executor
                                // ever running, and treating that as "nothing changed"
                                // would confront a model that genuinely did the work.
                                const anyMutated =
                                    surfacePorts.mutated() ||
                                    boardMutated ||
                                    codeExecutor.recordedChanges.length > 0;
                                const suspectSurface =
                                    sawGear || (!anyMutated && surfacePorts.makesClaims(roundContent));
                                if (suspectSurface) {
                                    const claims =
                                        stripToolAnnotations(roundContent) || surfacePorts.claimsFallback;
                                    const verifyPrompt = surfacePorts.buildVerifyPrompt(claims, {
                                        // The board as the ENGINE's executor sees it —
                                        // including this turn's writes. Null when no
                                        // board tools were offered this turn.
                                        readBoard: () =>
                                            kanbanExecutor
                                                ? kanbanExecutor.execute({
                                                      function: { name: 'get_board', arguments: {} },
                                                  })
                                                : null,
                                    });
                                    // null = this surface could not read its own live
                                    // state, so there is nothing to reconcile against.
                                    // Fall through and ship the answer rather than
                                    // inventing a comparison.
                                    if (verifyPrompt !== null) {
                                        verified = true;
                                        // Same accumulator reset as the Code branch
                                        // below — see its comment for why skipping it
                                        // shows the user the answer twice.
                                        discardedAcc = acc;
                                        acc = accAtRoundStart;
                                        thinking = thinkingAtRoundStart;
                                        flush();
                                        messages.push({ role: 'system', content: verifyPrompt });
                                        continue;
                                    }
                                }
                            }
                            const fileMutated = codeExecutor.recordedChanges.length > 0;
                            // 🔎 PR Review is exempt from the CLAIMS half, for the same reason
                            // Orchestrate is exempt above: its briefing describes what the PR's
                            // AUTHOR did ("adds a column", "removes the check", "renames the
                            // field"), so makesCodeClaims would match nearly every briefing —
                            // discarding the answer, confronting the model with "(no files were
                            // changed)" and telling it to call edit_file, a tool this mode does
                            // not have. The honesty it protects is held by the mode's tool set (no
                            // writer is advertised) and its doctrine; a tool-line imitation
                            // (sawGear) is still wrong in every mode, so that half stays.
                            const suspect =
                                !surfacePorts &&
                                (sawGear ||
                                    (!fileMutated && !boardMutated && !isPrReviewMode(run.mode) && makesCodeClaims(roundContent)));
                            if (suspect) {
                                verified = true;
                                const changedSummary = codeExecutor.recordedChanges.length
                                    ? codeExecutor.recordedChanges
                                          .map((change) => `- ${change.path} (${change.kind === 'add' ? 'created' : 'modified'})`)
                                          .join('\n')
                                    : '(no files were changed)';
                                const claims = stripToolAnnotations(roundContent) || 'that you changed the project';
                                // 🔴 Reset the visible accumulator BEFORE the round restart.
                                // The self-verification `continue` targets the OUTER round
                                // loop (it is after the inner for(;;) streaming loop), so the
                                // next iteration re-derives `accAtRoundStart = acc`. Without
                                // this reset, acc still holds the model's just-streamed
                                // answer, so accAtRoundStart includes it, the inner loop's
                                // `acc = accAtRoundStart` does NOT discard it, and the
                                // re-streamed (corrected) answer is APPENDED to the old one —
                                // the user sees the same answer twice. The promised-action
                                // retry above (line 2087) does the same reset for the same
                                // reason; the empty-reply path is safe because roundContent
                                // is blank so acc never grew.
                                // The discarded answer is SAVED (discardedAcc): if the
                                // verify pass ends in a bare "Verified." stub, the stub
                                // guard restores it instead of shipping the stub.
                                discardedAcc = acc;
                                acc = accAtRoundStart;
                                thinking = thinkingAtRoundStart;
                                flush();
                                messages.push({ role: 'system', content: buildVerifyPrompt(claims, changedSummary) });
                                continue;
                            }
                        }
                        // Auto-runner ("Work through board"): the model stopped — re-prime
                        // it (up to MAX_BOARD_CONTINUATIONS) so a multi-task board runs to
                        // completion instead of stopping after the first card.
                        if (run.autoRun && continuationsLeft > 0) {
                            continuationsLeft -= 1;
                            messages.push({ role: 'system', content: CONTINUE_BOARD_RUN });
                            continue;
                        }
                        // 🎼 Spawn guard (Bug B): the orchestrator planned N "Task …"
                        // steps via update_plan but only spawned K<N sub-agents this
                        // turn and is about to end the turn with a final message — the
                        // N-K tasks would silently never start. Force a continuation
                        // so the remaining spawns happen before stopping. This runs
                        // BEFORE the park check below (a model that stops while
                        // sub-agents are pending must still be told to spawn the rest
                        // of its plan first), and is capped at
                        // SPAWN_GUARD_MAX_CONTINUATIONS per turn: a model that keeps
                        // refusing to spawn can't loop the turn forever — the turn
                        // ends with a visible note instead.
                        if (isOrchestrateMode(run.mode) && !run.signal.aborted) {
                            const decision = spawnGuardDecision({
                                steps: latestPlan?.steps,
                                spawnCount: spawnedThisTurn.size,
                                forcedContinuations: spawnGuardContinuations,
                                maxContinuations: SPAWN_GUARD_MAX_CONTINUATIONS,
                            });
                            if (decision.forceContinue) {
                                spawnGuardContinuations += 1;
                                messages.push({ role: 'system', content: decision.message ?? '' });
                                continue;
                            }
                            if (decision.capReached) {
                                note(
                                    `_Spawn guard: ${decision.unsentTaskSteps} planned task${
                                        decision.unsentTaskSteps === 1 ? '' : 's'
                                    } never spawned this turn (forced-continuation cap reached) — the turn ends here._`,
                                );
                            }
                        }
                        // 🎼 Orchestrator: the model stopped calling tools, but if it
                        // still has sub-agents running, don't end the turn — wait for
                        // them. The auto-resume effect will hand back their results.
                        if (isOrchestrateMode(run.mode) && !run.signal.aborted) {
                            const { pending } = subagentScan();
                            if (pending.length > 0) {
                                parkOnSubagents(pending);
                                break;
                            }
                        }
                        // The model produced a complete final answer (non-empty, no
                        // tool calls) and no corrective retry fired — the turn ends here.
                        finalAnswerEmitted = true;
                        break;
                    }

                    // Once the provider produced a real call, later rounds return
                    // to normal auto tool selection so it can eventually answer.
                    forceCloudToolChoice = false;
                    messages.push({ role: 'assistant', content: roundContent, tool_calls: toolCalls, thinking: thinking.slice(thinkingAtRoundStart.length) || undefined });
                    let endTurn = false;
                    const editBreakMessages: string[] = [];
                    // 🎼 Was this round a sub-agent PROBE round? (see probeReplyGiven)
                    let probeRound = false;

                    // ── TOOL DISPATCH ────────────────────────────────────────────────
                    // Routing only. Every branch body lives in ./turn/*.ts, one module
                    // per handler GROUP, each taking the explicit `callContext` built
                    // below — which is what makes them unit-testable (this chain used to
                    // be ~1,100 lines inline, reaching into ~30 closure variables, and so
                    // could only run inside a live hook; see turn/toolContext.ts).
                    //
                    //   turn/interactionHandlers .. update_plan · end_conversation ·
                    //                               ask_question · request_agent_mode ·
                    //                               propose_task
                    //   turn/orchestrationHandlers  🎼 spawn / check / message / stop /
                    //                               list_subagents
                    //   turn/launchHandlers ....... 🚀 spawn / send / read / wait /
                    //                               list / answer / close / merge
                    //                               _terminal_agent(s)
                    //   turn/createHandlers ....... publish_app · publish_to_store ·
                    //                               search_docs · preview_check
                    //   turn/worktreeHandlers ..... merge_worktree · leave_worktree
                    //   turn/shellHandler ......... run_command + the approval gate
                    //   turn/externalHandlers ..... web · agents_index · MCP · app tools
                    //   turn/searchHandlers ....... repo_outline · find_files ·
                    //                               search_files (card 7's structural
                    //                               search, computed fresh every call)
                    //   turn/boardHandler ......... Kanban, incl. plan_board's bulk build
                    //   turn/fileHandlers ......... the fallthrough: read / file_info /
                    //                               list_dir / search / write / edit
                    //
                    // Still inline here, because they are about the BATCH rather than any
                    // one call: the 🎼 orchestrator guard and the edit_file/read_file
                    // circuit breakers.
                    //
                    // Contract for every handler: push EXACTLY ONE tool result per call
                    // (`ctx.toolResult` — a dangling call is padded by lib/cloudMessages,
                    // but that loses the real result), and return 'endTurn' rather than
                    // throwing, so the paired results stay contiguous. The only turn state
                    // a handler can reach is what the context exposes: the transcript
                    // (note/gear), the assistant message (patch), the request (toolResult),
                    // and `markBoardMutated` / `trackSpawned` / `queueSystemNotice`.
                    for (const [callIndex, call] of toolCalls.entries()) {
                        const toolName = call.function?.name ?? 'tool';
                        const args = readCallArgs(call);

                        // 🔴 History-placeholder guard — first, for every tool and mode. A
                        // call whose argument ENDS with the placeholder aging writes into old
                        // calls would save a truncated copy of it (files, edits, MEMORY.md,
                        // commands, cards — 33 such calls in one user's history). One result,
                        // paired with this call; the notice is queued, so pairing stays intact.
                        const placeholderRefused = historyPlaceholderRefusal(toolName, args);
                        if (placeholderRefused) {
                            gear(toolName, placeholderRefused.note);
                            toolResult(placeholderRefused.result, toolName);
                            placeholderRefusals += 1;
                            if (placeholderRefusals === HISTORY_PLACEHOLDER_ESCALATE_AT) {
                                editBreakMessages.push(HISTORY_PLACEHOLDER_STOP_NOTICE);
                            }
                            continue;
                        }

                        // 🎼 Orchestrator guard: while any sub-agent is running, the
                        // orchestrator may only spawn / check / message / list / stop
                        // sub-agents, update the plan, manage its @-attached Kanban
                        // board (create/move cards, columns, labels, subtasks, comments),
                        // and use the safe non-file tools (ask_question, propose_task,
                        // end_conversation, web_search, web_fetch) — it must NOT do the
                        // MUTATING file or system work that a sub-agent should be doing.
                        // This prevents the orchestrator from "taking over" the task
                        // while a sub-agent works on it. Board tools are allowed because
                        // they touch the Kanban store, never the filesystem, so they
                        // can't clash with a sub-agent's edits (the board handler still
                        // applies its own no-attached-board / project-level /
                        // read-only gates on top). ask_question / propose_task /
                        // end_conversation / web tools are allowed because none of them
                        // touch the filesystem either.
                        // 🔴 READ-ONLY WORK STAYS OPEN (the "stops doing work while
                        // sub-agents run" fix): read_file / list_dir / search /
                        // file_info / agents_index / read_agents_section and
                        // non-mutating run_command (grep, git status, …) are allowed
                        // while sub-agents run — a read cannot race a sub-agent's
                        // edits (each sub-agent works in its own worktree until the
                        // engine merges it), and an orchestrator bounced off every
                        // tool was exactly the "checked the list then went silent"
                        // incident turn. orchestratorCallAllowedWhilePending
                        // (turn/orchestratorGuard.ts) is the pure decision.
                        // 🚀 The Launch-mode half of the same rule. Its "pending"
                        // set is every live terminal agent that has not settled:
                        // one that is WORKING must not have its files edited from
                        // under it, and one that is NEEDS-INPUT is the
                        // orchestrator's most urgent job, not a reason to go do
                        // the work itself. An agent that has merged or exited is
                        // finished and gates nothing.
                        if (isLaunchMode(run.mode) && !LAUNCH_ALLOWED_TOOLS.has(toolName)) {
                            const live = launchRef.current?.agentsFor(conversationId) ?? [];
                            const busy = live.filter((a) => a.status === 'working' || a.status === 'starting' || a.status === 'needs-input');
                            if (busy.length > 0 && !orchestratorCallAllowedWhilePending(toolName, args, LAUNCH_ALLOWED_TOOLS)) {
                                toolResult(
                                    `You have ${busy.length} terminal agent${busy.length === 1 ? '' : 's'} still working, so ${toolName} is blocked. ` +
                                        'Their code changes are THEIR job — the engine merges each one into your branch the moment it finishes, and a mutating call from you now would race that merge. ' +
                                        'While they work you can: manage agents (spawn_terminal_agent(s), send_to_terminal_agent, answer_terminal_prompt, wait_for_terminal_agent, list_terminal_agents, diagnose_terminal, close_terminal_agent), update_plan, any Kanban board tool, ask_question, propose_task, web_search / web_fetch, AND read-only investigation — read_file, list_dir, search, file_info, agents_index, read_agents_section and read-only run_command (grep, git status, git log, npx tsc --noEmit, …). ' +
                                        'Only MUTATING work is held back (edit_file, write_file, git commit / git push, installs, builds) until they are done — then the batch is merged and you can run the tests against the merged result. ' +
                                        'Do NOT end your turn while agents are running: answer anything blocked, scope the next batch, and tell the user where things stand.',
                                    toolName,
                                );
                                continue;
                            }
                            // The first-action gate, same as Orchestrate's: a Launch
                            // orchestrator that never delegates would just do the
                            // whole job itself with file tools, which is the one
                            // thing this mode exists not to do. Git plumbing stays
                            // open — branch setup before spawning is its own job.
                            // 🔴 …and the SCOPING BUDGET, which is the gate that a
                            // read-only DELIVERABLE (review this PR, investigate this
                            // bug) slips past. Both gates above are about mutation on
                            // purpose, so a task with no mutation in it registers as no
                            // violation at all: the orchestrator ran `gh pr view`,
                            // `gh pr diff`, a dozen reads and `gh pr checks`, wrote the
                            // review itself, and spawned nothing. Its own postmortem:
                            // "each tool call felt like the next bounded step; the sum
                            // was the complete review."
                            if (isScopingCall(toolName, args) && scopingBudgetSpent(scopingCallsUsed, live.length > 0)) {
                                toolResult(
                                    `You have spent ${scopingCallsUsed} investigation calls and started NO terminal agents, so ${toolName} is blocked. Scoping is over — this is now you doing the task yourself. ` +
                                        'Scoping means finding WHICH files a task touches so you can name them in an agent\'s prompt. It does not mean reading them, working out the answer, or writing the deliverable — and a task with no code changes in it (review this PR, investigate this bug, answer this question about the code) is still an agent\'s task, not yours. ' +
                                        'Spawn now with what you already know: spawn_terminal_agents with a complete, self-contained prompt (the goal, the files you found, what "done" looks like, and that the agent must finish by committing its report). An imperfect prompt costs one round of the agent re-reading; doing the whole job here costs the user your entire context. ' +
                                        'After an agent is running, read-only investigation opens back up.',
                                    toolName,
                                );
                                continue;
                            }
                            if (live.length === 0 && isOrchestratorMutatingCall(toolName, args)) {
                                toolResult(
                                    `You are in Launch mode and have not started any terminal agents yet, so ${toolName} is not available: this mode DELEGATES code changes to real coding CLIs. ` +
                                        'Read-only investigation IS available and you should use it to scope — read_file, list_dir, search, file_info, agents_index and read-only run_command all work, and naming the right files in an agent\'s prompt is the highest-value thing you can do. ' +
                                        '🔴 Git commands are the exception: branch/repo setup is YOUR job, so `git pull`, `git checkout -b <branch>`, `git commit`, `git push`, `gh repo create` run fine — do that setup BEFORE spawning so every worktree branches off the right place. ' +
                                        'Then split the work into independent tasks and start them all with ONE spawn_terminal_agents call. ' +
                                        'If the user genuinely wants you to make this change yourself rather than delegate it, say so and ask them to switch to Agent or Auto mode — do not route around this.',
                                    toolName,
                                );
                                continue;
                            }
                        }
                        if (isOrchestrateMode(run.mode) && !ORCHESTRATOR_ALLOWED_TOOLS.has(toolName)) {
                            // The count is the PENDING count, not the total ever spawned:
                            // "you have 3 sub-agents still running" while two had already
                            // finished sent the orchestrator looking for work that wasn't
                            // there. `all` is the ever-spawned set, which is what the
                            // first-action gate below keys on.
                            const { all, pending } = subagentScan();
                            if (pending.length > 0 && !orchestratorCallAllowedWhilePending(toolName, args, ORCHESTRATOR_ALLOWED_TOOLS)) {
                                toolResult(
                                    `You have ${pending.length} sub-agent${pending.length === 1 ? '' : 's'} still running. ` +
                                        'While they work you can keep WORKING: manage sub-agents (spawn_subagent(s), check_subagent, view_subagent_conversation, message_subagent, list_subagents, stop_subagent), update_plan, any Kanban board tool, ask_question, propose_task, web_search, web_fetch, AND all READ-ONLY investigation — read_file, list_dir, search, file_info, agents_index, read_agents_section, and read-only run_command (grep, find, git status, git log, …). ' +
                                        'Only MUTATING work (edit_file, write_file, code-changing or repo-changing shell commands like git commit / git push / installs) is blocked until the sub-agent(s) finish — that work belongs to a sub-agent and would race the engine\'s auto-merge. ' +
                                        'Use list_subagents to see their status, check_subagent to read a running sub-agent’s progress, view_subagent_conversation to read a sub-agent’s FULL live transcript if it seems stuck or is taking too long, or message_subagent to relay an answer to a sub-agent that asked a question. ' +
                                        'Do NOT end your turn just because sub-agents are running — keep doing your own work (board, planning, scoping the next batch, answering the user) and the system will automatically resume your turn with their results when they finish.',
                                    toolName,
                                );
                                continue;
                            }
                            // 🔴 …and the FIRST-ACTION gate. The guard above only fires
                            // once a sub-agent is ALREADY running, so an orchestrator that
                            // never delegates was never blocked — it just did the whole job
                            // itself with file and shell tools. That was the owner's report:
                            // "i assumed it would use sub agents to do the tasks, but
                            // instead it started doing everything itself."
                            // Read-only work stays allowed (and is encouraged) — the
                            // orchestrator MUST be able to read AGENTS.md, list directories
                            // and search in order to write good sub-agent instructions. Only
                            // MUTATING tools are gated, and only while it has delegated
                            // nothing at all. Blocking rather than nudging is deliberate:
                            // Orchestrate's entire purpose is delegation, and a nudge the
                            // model can ignore leaves the mode meaningless. The escape hatch
                            // is naming the right tool for the job — Agent/Auto mode — which
                            // the message does.
                            // 🔴 Git plumbing is deliberately NOT gated: the orchestration
                            // prompts tell the orchestrator to pull main and create the
                            // working branch ITSELF with run_command BEFORE spawning any
                            // sub-agent (git branch setup is orchestrator work, never
                            // sub-agent work). isOrchestratorMutatingCall therefore lets
                            // git/gh commands through (only destructive ones — force-push,
                            // reset --hard, branch -D, clean — stay blocked), so the
                            // orchestrator can do its own branch/repo setup pre-spawn.
                            // 🔴 …and the SCOPING BUDGET — the gate a read-only
                            // DELIVERABLE slips past. Both gates above judge MUTATION on
                            // purpose, so a task with no mutation in it (review this PR,
                            // investigate this bug, answer this question about the code)
                            // trips neither, and the orchestrator can do the entire job
                            // on its own context without one call registering as a
                            // violation. See turn/orchestratorGuard.ts for the incident.
                            if (isScopingCall(toolName, args) && scopingBudgetSpent(scopingCallsUsed, all.length > 0)) {
                                toolResult(
                                    `You have spent ${scopingCallsUsed} investigation calls and spawned NO sub-agents, so ${toolName} is blocked. Scoping is over — this is now you doing the task yourself. ` +
                                        'Scoping means finding WHICH files a task touches so you can name them in a sub-agent\'s instructions. It does not mean reading them, working out the answer, or writing the deliverable — and a task with no code changes in it (a PR review, an investigation, a question about how something works) is still a sub-agent\'s task, not yours. ' +
                                        'Spawn now with what you already know: spawn_subagents with complete, self-contained instructions (the goal, the files you found, what "done" looks like). An imperfect brief costs one round of the sub-agent re-reading; doing the whole job here costs the user your entire context, twice. ' +
                                        'After a sub-agent is running, read-only investigation opens back up.',
                                    toolName,
                                );
                                continue;
                            }
                            if (all.length === 0 && isOrchestratorMutatingCall(toolName, args)) {
                                toolResult(
                                    `You are in Orchestrate mode and have not spawned any sub-agents yet, so ${toolName} is not available: this mode DELEGATES the work rather than doing it. ` +
                                        'Read-only investigation IS available and you should use it first — read_file, list_dir, search, file_info, agents_index and read-only run_command are all allowed, and scoping the work is exactly how you write good sub-agent instructions. ' +
                                        '🔴 Git commands are the ONE exception: git branch setup / repo setup is YOUR job as the orchestrator, so `git pull`, `git checkout -b <branch>`, `git init`, `git add`, `git commit`, `git push`, `gh repo create` etc. run fine — do your branch setup yourself BEFORE spawning sub-agents, then delegate the actual code changes to them. ' +
                                        'Then split the work into independent tasks and spawn_subagent for each (in parallel when they do not overlap). ' +
                                        'If the user genuinely wants you to make this change directly rather than delegate it, say so and ask them to switch to Agent or Auto mode — do not try to route around this.',
                                    toolName,
                                );
                                continue;
                            }
                        }

                        // 🔴 Charge the scoping budget AFTER both gates have passed, so a
                        // call that was refused is never billed. Counted only while the
                        // orchestrator has delegated NOTHING — once an agent is running,
                        // reading is how it reviews their evidence, and the pending-work
                        // gate above is what governs that.
                        if ((isLaunchMode(run.mode) || isOrchestrateMode(run.mode)) && isScopingCall(toolName, args)) {
                            const delegated = isLaunchMode(run.mode)
                                ? (launchRef.current?.agentsFor(conversationId) ?? []).length > 0
                                : subagentScan().all.length > 0;
                            if (!delegated) scopingCallsUsed += 1;
                        }

                        const toolPath = String(args.path ?? '');
                        backgroundPollGuard.noteCall(toolName);
                        if (repeatedToolTracker.record(toolName, args) === 'break') {
                            const stopped =
                                `Stopped repeating the same ${toolName} call with identical arguments — this looks like a stuck loop. ` +
                                'Report what you are looking for (or what is blocking you) instead of re-running the same call.';
                            toolResult(`Error: ${stopped}`, toolName);
                            // Every call in an assistant tool_calls list needs a paired
                            // tool result. Mark the unexecuted tail explicitly so a
                            // future OpenRouter replay stays protocol-valid.
                            for (const skipped of toolCalls.slice(callIndex + 1)) {
                                toolResult(
                                    'Error: skipped because the repeated-tool-call circuit breaker ended this tool batch.',
                                    skipped.function?.name ?? 'tool',
                                );
                            }
                            note(`_${stopped}_`);
                            endTurn = true;
                            break;
                        }
                        if (toolName === 'edit_file' && editRetryTracker.shouldBreak(toolPath)) {
                            const stopped =
                                `Stopped retrying edit_file for ${toolPath || 'this file'} after repeated invalid edits. ` +
                                'No further edit was attempted; read the exact target text before trying again.';
                            toolResult(`Error: ${stopped}`, toolName);
                            // Every call in an assistant tool_calls list needs a paired
                            // tool result. Mark the unexecuted tail explicitly so a
                            // future OpenRouter replay stays protocol-valid.
                            for (const skipped of toolCalls.slice(callIndex + 1)) {
                                toolResult(
                                    'Error: skipped because the repeated-edit circuit breaker ended this tool batch.',
                                    skipped.function?.name ?? 'tool',
                                );
                            }
                            note(`_${stopped}_`);
                            endTurn = true;
                            break;
                        }
                        if (toolName === 'read_file' && editRetryTracker.shouldBreak(toolPath)) {
                            // This is the recovery the circuit breaker requested. Let
                            // the read run and permit one fresh edit attempt afterward.
                            editRetryTracker.recordSuccess(toolPath);
                        }

                        // NB: there is deliberately NO turn-phase gate here anymore. The
                        // old recon/execute phase system dispatch-blocked run_command,
                        // ask_question, update_plan, and propose_task during a turn's
                        // first ~10 calls with "not available in recon phase" — an error
                        // the model can't act on. Models took it literally ("I have no
                        // shell tool", "only an execute phase allows propose_task"),
                        // leaked the jargon to the user, and never retried — so explicit
                        // instructions like "git pull main first" silently failed. Every
                        // advertised tool is callable at any point in the turn; mode
                        // read-only enforcement lives with each mutating handler below.
                        toolCallCount += 1;
                        patchTurnLive(toolCallCount, sessionTokensUsed, sessionTokensEstimated);

                        // This call's handler context. `toolResult` defaults to the
                        // tool being dispatched, so a handler can't accidentally pair
                        // its result with the wrong call.
                        const callContext: CodeTurnToolContext = {
                            ...turnContext,
                            toolName,
                            args,
                            call,
                            pollGuard: backgroundPollGuard,
                            toolResult: (content: string, name?: string) => toolResult(content, name ?? toolName),
                            // The executors that take THIS call, so unlike everything
                            // above they bind per call rather than per turn.
                            executeWebTool: () => executeWebTool(call, run.signal),
                            executeAgentsTool: () => executeAgentsTool(call, run.projectRoot),
                            executeMcpTool: () => executeMcpToolCall(call),
                            executeAppTool: () =>
                                executeAppToolCall(toolName, JSON.stringify(call.function.arguments ?? {})),
                            executeFileTool: () => codeExecutor.execute(call),
                            // This surface's own executor for this turn. Left
                            // UNDEFINED when the surface registered no ports, so
                            // handleSurfaceTool reports the missing executor loudly
                            // instead of returning a blank result.
                            executeSurfaceTool: turnSurfacePorts
                                ? () =>
                                      turnSurfacePorts.execute(
                                          toolName,
                                          JSON.stringify(call.function.arguments ?? {}),
                                      )
                                : undefined,
                            // Kanban card 7's search tools resolve their OWN root per
                            // call (the same "project" argument convention as
                            // read_file/list_dir/search), so — unlike executeFileTool,
                            // which is pinned to this turn's root — these take root as
                            // a parameter rather than closing over run.projectRoot.
                            listProjectFiles: (root: string) => listProjectFiles(root, SEARCH_TOOLS_FILE_LIMIT),
                            readProjectFile: (root: string, path: string) => readFileInProject(root, path),
                            queueSystemNotice: (notice: string) => {
                                editBreakMessages.push(notice);
                            },
                            // Where this call's result will land — the fold anchor, so it
                            // must be read BEFORE the result is pushed.
                            nextToolMessageIndex: () => messages.length,
                        };
                        // Extracted handlers return 'next' | 'endTurn' instead of using
                        // the loop's `continue` / `break`; the arms below assign it and
                        // the single check after the chain translates it back.
                        let outcome: ToolOutcome = 'next';

                        if (toolName === UPDATE_PLAN_NAME) {
                            outcome = handleUpdatePlan(callContext);
                        } else if (toolName === END_CONVERSATION_NAME) {
                            outcome = handleEndConversation(callContext);
                        } else if (toolName === ASK_QUESTION_NAME) {
                            outcome = await handleAskQuestion(callContext);
                        } else if (toolName === REQUEST_AGENT_MODE_NAME) {
                            outcome = handleRequestAgentMode(callContext);
                        } else if (isPrReviewToolName(toolName)) {
                            // 🔎 PR Review's eight GitHub tools + the parent-only local
                            // finding recorder — claimed before the file-tool fallthrough.
                            outcome = await handlePrReviewTool(callContext);
                        } else if (toolName === OFFER_FOLLOW_UP_REVIEW_NAME) {
                            // 🔎 The review parent's follow-up box (advertised to it alone).
                            outcome = handleOfferFollowUpReview(callContext);
                        } else if (toolName === PROPOSE_TASK_NAME) {
                            outcome = handleProposeTask(callContext);
                        } else if (toolName === SPAWN_SUBAGENT_NAME) {
                            outcome = await handleSpawnSubagent(callContext);
                        } else if (toolName === SPAWN_SUBAGENTS_NAME) {
                            outcome = await handleSpawnSubagents(callContext);
                        } else if (toolName === CHECK_SUBAGENT_NAME) {
                            probeRound = true;
                            outcome = await handleCheckSubagent(callContext);
                        } else if (toolName === MESSAGE_SUBAGENT_NAME) {
                            outcome = await handleMessageSubagent(callContext);
                        } else if (toolName === STOP_SUBAGENT_NAME) {
                            outcome = handleStopSubagent(callContext);
                        } else if (toolName === LIST_SUBAGENTS_NAME) {
                            probeRound = true;
                            outcome = handleListSubagents(callContext);
                        } else if (toolName === VIEW_SUBAGENT_CONVERSATION_NAME) {
                            probeRound = true;
                            outcome = await handleViewSubagentConversation(callContext);
                        } else if (toolName === SPAWN_TERMINAL_AGENTS_NAME) {
                            outcome = await handleSpawnTerminalAgents(callContext);
                        } else if (toolName === SPAWN_TERMINAL_AGENT_NAME) {
                            outcome = await handleSpawnTerminalAgent(callContext);
                        } else if (toolName === SEND_TO_TERMINAL_AGENT_NAME) {
                            outcome = await handleSendToTerminalAgent(callContext);
                        } else if (toolName === READ_TERMINAL_AGENT_NAME) {
                            outcome = await handleReadTerminalAgent(callContext);
                        } else if (toolName === WAIT_FOR_TERMINAL_AGENT_NAME) {
                            outcome = await handleWaitForTerminalAgent(callContext);
                        } else if (toolName === LIST_TERMINAL_AGENTS_NAME) {
                            outcome = handleListTerminalAgents(callContext);
                        } else if (toolName === ANSWER_TERMINAL_PROMPT_NAME) {
                            outcome = await handleAnswerTerminalPrompt(callContext);
                        } else if (toolName === CLOSE_TERMINAL_AGENT_NAME) {
                            outcome = await handleCloseTerminalAgent(callContext);
                        } else if (toolName === MERGE_TERMINAL_AGENT_NAME) {
                            outcome = await handleMergeTerminalAgent(callContext);
                        } else if (toolName === DIAGNOSE_TERMINAL_NAME) {
                            outcome = await handleDiagnoseTerminal(callContext);
                        } else if (toolName === PUBLISH_APP_NAME) {
                            outcome = await handlePublishApp(callContext);
                        } else if (toolName === PUBLISH_TO_STORE_NAME) {
                            outcome = await handlePublishToStore(callContext);
                        } else if (toolName === SEARCH_DOCS_NAME) {
                            outcome = await handleSearchDocs(callContext);
                        } else if (toolName === PREVIEW_CHECK_NAME) {
                            outcome = await handlePreviewCheck(callContext);
                        } else if (toolName === MERGE_WORKTREE_NAME || toolName === LEAVE_WORKTREE_NAME) {
                            outcome = await handleWorktreeTool(callContext);
                        } else if (toolName === 'run_command') {
                            outcome = await handleRunCommand(callContext);
                        } else if (toolName === CHECK_BACKGROUND_TASK_NAME) {
                            outcome = await handleCheckBackgroundTask(callContext);
                        } else if (toolName === CANCEL_BACKGROUND_TASK_NAME) {
                            outcome = handleCancelBackgroundTask(callContext);
                        } else if (toolName === MONITOR_NAME) {
                            outcome = handleMonitor(callContext);
                        } else if (toolName === CANCEL_MONITOR_NAME) {
                            outcome = handleCancelMonitor(callContext);
                        } else if (toolName === APPEND_MEMORY_NAME) {
                            outcome = await handleAppendMemory(callContext);
                        } else if (toolName === AGENT_HTTP_REQUEST_NAME) {
                            outcome = await handleAgentHttpRequest(callContext);
                        } else if (run.webSearch && !isOpenRouter && WEB_TOOL_NAMES.has(toolName)) {
                            outcome = await handleWebTool(callContext);
                        } else if (AGENTS_TOOL_NAMES.has(toolName)) {
                            outcome = await handleAgentsTool(callContext);
                        } else if (SEARCH_TOOL_NAMES.has(toolName)) {
                            outcome = await handleSearchTool(callContext);
                        } else if (isMcpToolName(toolName)) {
                            outcome = await handleMcpTool(callContext);
                        } else if (isAppToolName(toolName)) {
                            outcome = await handleAppTool(callContext);
                        } else if (surfaceToolNames.has(toolName)) {
                            // 🔴 The calling surface's own tool. Claimed BEFORE the
                            // file-tool fallthrough below, or a Connect/Models/Kanban
                            // verb would be handed to handleFileTool and come back
                            // "unknown tool" — the ghost-tool trap.
                            outcome = await handleSurfaceTool(callContext);
                        } else if (KANBAN_TOOL_NAMES.has(toolName)) {
                            outcome = handleBoardTool(callContext);
                        } else {
                            // Everything the earlier groups didn't claim is a code file
                            // tool (read / file_info / list_dir / search / write / edit).
                            outcome = await handleFileTool(callContext);
                        }
                        // Translate the handler's outcome back into the loop's control
                        // flow. The two circuit breakers above still `break` directly.
                        if (outcome === 'endTurn') {
                            // Pair the batch's unexecuted tail, as the circuit breakers do: every
                            // call in an assistant tool_calls list needs a result (the cloud
                            // boundary pads one too, but the stored turn should be valid as is).
                            for (const skipped of toolCalls.slice(callIndex + 1)) {
                                toolResult(
                                    'Error: skipped because an earlier call in this batch ended the turn.',
                                    skipped.function?.name ?? 'tool',
                                );
                            }
                            endTurn = true;
                            break;
                        }
                    }
                    // Keep OpenAI/OpenRouter tool protocol valid: all results for one
                    // assistant tool_calls list must be contiguous. Recovery system
                    // notices belong only after every call has a paired result.
                    for (const notice of editBreakMessages) {
                        messages.push({ role: 'system', content: notice });
                    }
                    // 🔎 PR Review's lookup budget — AFTER every result is paired, like the notices
                    // above (a system message between a tool_calls list and its results breaks the
                    // provider protocol).
                    if (reviewBudget && !endTurn) {
                        const batchNames = toolCalls.map((call) => call.function?.name ?? 'tool');
                        // A turn is a REVIEW once a PR actually loaded — a pr_open that errored ("Error: …")
                        // leaves the model explaining in prose, and that must not be forced into the report.
                        for (let i = messages.length - 1; i >= 0 && messages[i].role !== 'assistant'; i -= 1) {
                            const result = messages[i];
                            if (result.role === 'tool' && result.tool_name === 'pr_open' && !/^\s*Error/i.test(result.content)) {
                                reviewedPrThisTurn = true;
                            }
                        }
                        const budget = reviewBudget.record(batchNames);
                        if (budget.notice) messages.push({ role: 'system', content: budget.notice });
                        if (budget.stop) {
                            note(`_${budget.stop}_`);
                            briefingOwedRef.current.owe(conversationId);
                            endTurn = true;
                        }
                    }
                    if (endTurn) break;

                    // 🎼 Waiting for sub-agents. The orchestrator must NEVER continue
                    // to a new streaming round while any of its sub-agents are still
                    // running or awaiting. After every tool round, gather every sub-agent
                    // linked to this orchestrator that is not yet terminal and, if any
                    // remain, end the turn with a "Waiting for sub-agents…" indicator.
                    // An effect (below) watches runStatusById and auto-resumes the
                    // orchestrator's turn with a summary of each sub-agent's results
                    // once every one of them has finished (done/failed/stopped).
                    if (isOrchestrateMode(run.mode) && !run.signal.aborted) {
                        // 🎼 Spawn guard (Bug B) — the wiring fix. THIS park is where
                        // the "spawned 1 of N then stopped" turn actually ends: the
                        // orchestrator spawns its first sub-agent, the round ends, and
                        // the park below would end the turn with N-1 planned tasks
                        // never started. The model-stopped path's copy of the guard
                        // never sees that moment (the park preempts it), and on the
                        // resume turn the plan state is gone — so the guard must fire
                        // HERE, before parking, while `latestPlan` and
                        // `spawnedThisTurn` still describe this turn. Force a
                        // continuation (capped at SPAWN_GUARD_MAX_CONTINUATIONS) so
                        // the orchestrator spawns the rest of its plan — ideally in
                        // ONE spawn_subagents call — before the turn can park.
                        const decision = spawnGuardDecision({
                            steps: latestPlan?.steps,
                            spawnCount: spawnedThisTurn.size,
                            forcedContinuations: spawnGuardContinuations,
                            maxContinuations: SPAWN_GUARD_MAX_CONTINUATIONS,
                        });
                        if (decision.forceContinue) {
                            spawnGuardContinuations += 1;
                            messages.push({ role: 'system', content: decision.message ?? '' });
                            continue;
                        }
                        if (decision.capReached) {
                            note(
                                `_Spawn guard: ${decision.unsentTaskSteps} planned task${
                                    decision.unsentTaskSteps === 1 ? '' : 's'
                                } never spawned this turn (forced-continuation cap reached) — the turn ends here._`,
                            );
                        }
                        const { pending } = subagentScan();
                        if (pending.length > 0) {
                            // 🎼 Probe-reply allowance: a round that only PROBED its
                            // sub-agents (check_subagent / list_subagents /
                            // view_subagent_conversation) must let the model REPLY
                            // to the probe results before parking — parking here
                            // ended the turn with the user's "is the sub-agent ok?"
                            // question unanswered (the "you just stopped"
                            // incident). Allow ONE extra round; the next round
                            // parks normally.
                            if (probeRound && !probeReplyGiven) {
                                probeReplyGiven = true;
                                continue;
                            }
                            // Break out of the streaming loop — the effect will resume.
                            parkOnSubagents(pending);
                            break;
                        }
                    }
                }

                // The turn is over — fold every read that survived it so replay stays
                // compact. A later turn starts fresh and re-reads what it needs; the
                // marker truthfully tells that model to read the file again.
                foldReads([...unfoldedReads]);

                // Auto-verify when files changed (Agent mode only). What "verify"
                // MEANS depends on the project:
                //   • Create (.aip app): a type-check is meaningless — the app is
                //     plain HTML/CSS/JS with no tsconfig, so `tsc` failed on EVERY
                //     turn and taught the agent nothing. Instead validate the app
                //     the way publish does (manifest + entry + packaging). Runtime
                //     rendering is confirmed separately by the preview_check tool.
                //   • Code: `npx tsc --noEmit`, but ONLY when the project actually
                //     has a tsconfig.json — otherwise skip silently rather than emit
                //     a permanent misleading "Type-check failed" for a non-TS repo.
                if (
                    !readOnly &&
                    run.projectRoot &&
                    !run.signal.aborted &&
                    codeExecutor.recordedChanges.length > 0
                ) {
                    if (isCreate || isRemix) {
                        // Create AND Remix both operate on an .aip app folder:
                        // validate the manifest + entry instead of tsc, and lean
                        // on preview_check for the rendering confirmation.
                        try {
                            const folder = await appFolderFromPath(run.projectRoot);
                            gear(
                                'verify',
                                `app validates ("${folder.manifest.name}"): manifest + entry OK. Use preview_check to confirm it renders.`,
                            );
                        } catch (err) {
                            const msg = (err instanceof Error ? err.message : String(err)).split('\n')[0];
                            gear('verify', `app not valid yet: ${msg}`);
                        }
                    } else {
                        // Skip tsc only when we're CONFIDENT there's no tsconfig.json
                        // (a read that fails for any other reason defaults to running
                        // tsc, preserving the Code agent's existing behavior).
                        let runTsc = true;
                        try {
                            await readFileInProject(run.projectRoot, `${run.projectRoot}/tsconfig.json`);
                        } catch (err) {
                            const msg = err instanceof Error ? err.message : String(err);
                            if (/no such file|not found|cannot find|enoent|does not exist/i.test(msg)) runTsc = false;
                        }
                        if (runTsc) {
                            // Tie the verify exec to this turn's abort, same as run_command:
                            // Stop should kill `npx tsc` promptly instead of letting it run
                            // to the 2-minute timeout (which left the Stop button dead until
                            // tsc finished — the agent "kept running" after Stop).
                            const verifyId = createId();
                            const onVerifyAbort = () => void agentKill(verifyId);
                            if (run.signal.aborted) onVerifyAbort();
                            else run.signal.addEventListener('abort', onVerifyAbort, { once: true });
                            try {
                                // agentExec is bounded on the RUST side (timeoutMs
                                // kills the child and resolves with timedOut: true)
                                // and raced against abort via agentKill(verifyId)
                                // above, exactly like run_command.
                                // unraced-invoke: exempt — bounded server-side, abort-raced.
                                const verifyResult = await agentExec({
                                    command: 'npx tsc --noEmit',
                                    cwd: run.projectRoot,
                                    // Echo to the agent's hidden terminal, same as run_command.
                                    echoToPtyId: codeRef.current.agentPtyIdRef.current,
                                    timeoutMs: 120_000,
                                    execId: verifyId,
                                });
                                const out = verifyResult.output.trim();
                                const verifyLine =
                                    verifyResult.exitCode === 0
                                        ? 'Type-check passed (npx tsc --noEmit).'
                                        : `Type-check failed (exit ${verifyResult.exitCode}).\n${out.slice(0, 2000)}`;
                                gear('verify', verifyLine.split('\n')[0]);
                            } catch {
                                // Non-fatal — project may not use TypeScript.
                            } finally {
                                run.signal.removeEventListener('abort', onVerifyAbort);
                            }
                        }
                    }
                }

                // Plan mode produces a plan as its answer — render it inside a Plan card
                // with Approve / Revise / Dismiss actions (unless the turn was aborted or
                // stopped for trying to act, in which case it isn't a plan). An answer
                // whose tail asks the USER something is also not a finished plan — it
                // stays a normal reply so the questions get answered before any Approve
                // button appears (see endsWithOpenQuestion).
                if (
                    run.mode === 'plan' &&
                    !actionBlocked &&
                    !run.signal.aborted &&
                    acc.trim().length > 0 &&
                    !endsWithOpenQuestion(stripToolAnnotations(acc))
                ) {
                    // Mark this answer as the active plan and supersede any earlier pending
                    // plan, so only the latest shows Approve/Revise/Dismiss (no ambiguous
                    // "the plan above" when the user revised).
                    updateConversation(conversationId, (conversation) => ({
                        ...conversation,
                        messages: conversation.messages.map((message) =>
                            message.id === assistantId
                                ? { ...message, isPlan: true, planStatus: 'pending' as const }
                                : message.isPlan && message.planStatus === 'pending'
                                  ? { ...message, planStatus: 'superseded' as const }
                                  : message,
                        ),
                    }));
                }

                // Persist this turn's REAL exchange (tool_calls + tool results + closing
                // prose) as replayTurns so the next turn never re-reads the "⚙" display
                // lines and imitates them. Drop transient system turns; de-annotate prose.
                const turnTurns = messages
                    .slice(turnStart)
                    .filter((turn) => turn.role !== 'system')
                    .map((turn) =>
                        turn.role === 'assistant' ? { ...turn, content: stripToolAnnotations(turn.content) } : turn,
                    );
                if (turnTurns.length > 0) {
                    patchMessage(conversationId, assistantId, {
                        replayTurns: [...turnTurns, { role: 'assistant', content: stripToolAnnotations(finalProse) }],
                    });
                }
                // Live-transparency end-of-turn recap — gated on having called at least
                // one tool so a plain Q&A turn doesn't grow a "0 tool calls" chip.
                patchMessage(conversationId, assistantId, { turnLive: undefined });
                if (toolCallCount > 0 || turnTokensThisTurn > 0) {
                    patchMessage(conversationId, assistantId, {
                        turnSummary: {
                            durationMs: Date.now() - turnStartedAt,
                            toolCalls: toolCallCount,
                            filesChanged: codeExecutor.recordedChanges.length,
                            tokensUsed: turnTokensThisTurn,
                            tokensEstimated: sessionTokensEstimated,
                        },
                    });
                }
                // Context pressure: the request this turn ended with (plus its own
                // exchange) approximates the NEXT send. Past the soft threshold, let
                // the engine compact in the background so the next turn starts small
                // — this is what keeps "context length exceeded" unreachable.
                const pressureWindow = contextWindow(modelContext);
                const nextEstimate = estimateConversationTokens(messages) + run.toolTokens;
                if (nextEstimate > pressureWindow * COMPACT_SOFT_FRACTION) {
                    run.onContextPressure?.(nextEstimate, pressureWindow);
                }
                // 🔴 NSFW-creation ban — detect the refusal and schedule a 15s
                // delete of THIS conversation. The primary signal is the agent's
                // final answer matching the NSFW-creation refusal (the prompt
                // instructs the exact phrase); the backstop is the user's
                // request clearly asking to BUILD an NSFW-distribution product,
                // which catches a refusal phrased in the model's own words.
                // Only fires on a real final answer (finalAnswerEmitted), never
                // on a stopped/errored turn or a mid-stream partial. The user's
                // triggering text is the last user message in this turn's
                // request — read live so a compacted/compacted-history turn
                // still works (requestMessages is the post-compaction request).
                if (finalAnswerEmitted) {
                    const assistantText = stripToolAnnotations(finalProse || acc || '').trim();
                    const lastUserTurn = [...requestMessages].reverse().find((m) => m.role === 'user');
                    const userText =
                        typeof lastUserTurn?.content === 'string' ? lastUserTurn.content : '';
                    const refused = isNsfwCreationRefusal(assistantText);
                    const requestedNsfwProduct = isNsfwDistributionRequest(userText);
                    if (refused || requestedNsfwProduct) {
                        scheduleNsfwDeleteRef.current(conversationId);
                    }
                }
            } catch (err) {
                const error = err as Error;
                let message: string;
                // A PR Review rewrite was in flight: the complete (paragraph-style) report beats a partial
                // rewrite or an empty message, whatever stopped it.
                if (briefingRewritePending && discardedAcc && discardedAcc.trim()) acc = discardedAcc;
                if (error.name === 'AbortError') {
                    // 🔎 A stopped PR Review LANE says so in its transcript even when it had already
                    // written something: its column reads the marker to show "Stopped" + Continue
                    // instead of "Finished" over half a review. (Every other chat keeps its partial
                    // reply as-is.)
                    const reviewLane = Boolean(
                        conversationsRef.current.find((conversation) => conversation.id === conversationId)?.prReviewParentId,
                    );
                    message = acc ? (reviewLane ? appendBlock(acc, '_Stopped._') : acc) : '_Stopped._';
                } else if (err instanceof CloudProxyError) {
                    // Cloud proxy rejection (402/403/429/401) — surface the upgrade
                    // prompt instead of a generic Ollama error.
                    message = appendBlock(acc, cloudProxyErrorMarkdown(err));
                } else if (err instanceof CustomChatError) {
                    // The user's OWN API-key provider failed (bad key, wrong Base URL,
                    // unknown model, provider error). Its message is already user-facing,
                    // and this is NOT the local Ollama daemon — so no `ollama serve` advice.
                    message = appendBlock(acc, `_${error.message}_`);
                } else if (err instanceof StreamDegeneratedError) {
                    // The model degenerated into a repeated-token loop ("thr thr thr…")
                    // and the streaming layer aborted it to preserve quota. The partial
                    // reply is above. This is NOT a connection failure (Ollama is up) and
                    // must NOT be retried — the same model would degenerate again — so it
                    // is surfaced here, not in the StreamInterruptedError branches above.
                    // The message is already user-facing; show it verbatim.
                    message = appendBlock(acc, `_${error.message}_`);
                } else if (err instanceof StreamInterruptedError && err.serverResponded) {
                    // Ollama itself reported the failure (e.g. a cloud model
                    // "temporarily overloaded") — show its message verbatim; the
                    // daemon is up, so no `ollama serve` advice. Cloud models can
                    // fail on their own, so nudge the user toward another model.
                    message = appendBlock(acc, `_${error.message}_${cloudModelErrorHint(run.model)}`);
                } else if (err instanceof StreamInterruptedError && !err.preStream) {
                    message = appendBlock(
                        acc,
                        `_The connection to Ollama dropped mid-response. Your partial reply is above — try again; this is usually transient._\n\n_${error.message}_`,
                    );
                } else {
                    message = appendBlock(
                        acc,
                        `Could not reach Ollama. Start it with \`ollama serve\`, then try again.\n\n_${error.message}_`,
                    );
                }
                // 🔴 Also clear runningTool. A turn that dies mid-tool (abort, provider
                // error, a throwing executor) used to leave the "⚙ running…" spinner
                // painted on this message for the rest of the session — the catch reset
                // turnLive but not this. withRunningTool now clears it per tool; this is
                // the belt-and-braces for any path that sets it without going through
                // that helper.
                patchMessage(conversationId, assistantId, {
                    content: message,
                    turnLive: undefined,
                    runningTool: undefined,
                });
            }

            // Stamp the rollback record — the files this turn created/modified, each
            // with its FIRST pre-change content — regardless of how the turn ended
            // (finished, stopped, or errored after edits). editMessage reads these off
            // discarded turns to rewind the project on edit-and-resend. `before` is
            // dropped past a size cap so one huge file can't blow the localStorage
            // quota (revert then skips that file and the modal says so).
            // 🔴 The surface's turn-end report, BEFORE the file-change stamp's early
            // exit conditions and outside the try — Kanban files the chat into a
            // project the model created this turn, and a turn that errored after
            // creating one still created it.
            surfacePorts?.finish?.({ createdBoardIds: turnCreatedBoardIds });
            if (turnFileChanges && turnFileChanges.length > 0) {
                const MAX_SNAPSHOT_CHARS = 1_000_000;
                patchMessage(conversationId, assistantId, {
                    fileChanges: turnFileChanges.map((change) => ({
                        path: change.path,
                        kind: change.kind,
                        before:
                            change.kind === 'add'
                                ? null
                                : change.before.length > MAX_SNAPSHOT_CHARS
                                  ? null
                                  : change.before,
                    })),
                });
            }
        },
        [patchMessage, setRunStatus, updateConversation],
    );

    const runTurn = useCallback(
        async (conversationId: string, history: ChatMessage[], content: string, options?: TurnOptions, images?: string[]) => {
            // ⏳ A USER-initiated turn lifts Stop's wake suppression: the user is
            // actively driving this conversation again, so future background
            // completions may wake it. Engine plumbing does NOT lift it — the
            // durable wake passes hiddenUserMessage, and launch-mode turns pass
            // mode:'launch' (a stopped conversation must not resurrect itself via
            // its own wake machinery).
            if (!options?.hiddenUserMessage && options?.mode !== 'launch') {
                stoppedWakesRef.current.delete(conversationId);
                // ⏳ Stale-monitor sweep (the mirror of stop()'s markNotified
                // sweep): a monitor armed by an EARLIER turn is stale the moment
                // the user sends a new message — its late fire would interrupt
                // with a wake the user's new instruction has overtaken.
                // markNotified (not remove) so the wait stays VISIBLE in the
                // "Waiting on monitor…" row and the agent can still cancel it
                // with cancel_monitor; only the wake is suppressed. An agent
                // that still wants the watch re-arms it in this turn.
                for (const monitor of monitorsRef.current.listForConversation(conversationId)) {
                    if (monitor.status === 'running') monitorsRef.current.markNotified(monitor.id);
                }
            }
            // 🔴 The CONVERSATION's own model, never the on-screen chat's: a background
            // wake, a queued drain or a sub-agent follow-up passes no model, and
            // `activeModel` is whatever chat the user happens to be looking at — so a
            // build's wake in chat A ran on chat B's model (seen in real data: deepseek
            // chats woken on ergo and vice versa). A chat with no model of its own uses
            // the default model — exactly what it shows when it IS on screen
            // (`activeModel` = its model ?? the default), so a user's send is unchanged.
            const ownModel = conversationsRef.current.find((conversation) => conversation.id === conversationId)?.model;
            const hasTransientModel = typeof options?.transientModel === 'string' && options.transientModel.trim().length > 0;
            const model = options?.model ?? (hasTransientModel ? options?.transientModel : undefined) ?? ownModel ?? chat.modelName;
            noteModelUsed(model);
            const modelInfo = chat.models.find((entry) => entry.name === model);
            // Cloud (OpenRouter) models aren't in chat.models (they come from the
            // curated cloud catalog), so modelInfo is undefined for them. Treat
            // cloud models as tool- and thinking-capable — OpenRouter models
            // support function calling and reasoning. BYOK (userkey::) models hit
            // the same gap — they're keyed by their full id but stored under their
            // BARE name, so the lookup misses; treat them as tool/thinking-capable
            // too (OpenAI-compatible providers).
            const isCloud = isCloudModelName(model);
            const isCustom = isCustomModelName(model);
            const modelThinkingSupported = (modelInfo?.capabilities?.includes('thinking') ?? false) || isCloud || isCustom;
            const toolsEnabled = (modelInfo?.capabilities?.includes('tools') ?? false) || isCloud || isCustom;
            // Resolve this chat's project/attachments/mode live from the latest state.
            const convo = conversationsRef.current.find((conversation) => conversation.id === conversationId);
            // 🎼 Guard: if the conversation isn't in the ref yet, runTurn would
            // resolve the WRONG project root (the session's open folder) and stamp
            // that onto the conversation — the "sub-agent ran on main / wrong repo"
            // silent failure. This was the root cause of back-to-back sub-agent
            // spawns where the 2nd/3rd produced zero output: their runTurn fired
            // before startAutomationRun's synchronous ref-seed was visible (the ref
            // can be momentarily stale during a batch of spawns), so `convo` was
            // undefined and the turn silently used the session root, or failed an
            // invariant downstream. Log loudly and bail instead of corrupting state
            // — the caller (spawnSubagent) has a deferred-turn retry that re-fires
            // once the ref is populated.
            if (!convo) {
                console.error(
                    `[chatoss] runTurn: conversation ${conversationId} not found in conversationsRef — ` +
                        `the sub-agent turn cannot start (ref has ${conversationsRef.current.length} entries). ` +
                        `This is the parallel-spawn race; the spawn path should retry.`,
                );
                setRunStatus(conversationId, null);
                // ⏳🔴 This turn can never register, so release BOTH next-turn
                // claims (see wakeInFlightRef / drainInFlightRef): a claim that
                // outlives a turn that never starts would block every wake and
                // every queued drain for this conversation.
                wakeInFlightRef.current.delete(conversationId);
                drainInFlightRef.current.delete(conversationId);
                // A redirect marker (sendQueuedNow) would otherwise stay set with
                // no turn to clear it — drop it so a later finally doesn't skip
                // clearing on a stale redirect. No-op on the normal paths.
                redirectingRef.current.delete(conversationId);
                return;
            }
            // A parent follow-up must include every reviewer's saved findings even
            // immediately after a reload, when non-active children are still stubs.
            // Every round the context below includes (the latest, and the ones before it
            // that still bring their reports), not only the first.
            if (convo.prReviewBatch) {
                await Promise.all(
                    prReviewRounds(convo)
                        .slice(-(MAX_PR_REVIEW_EARLIER_ROUNDS + 1))
                        .flatMap((round) => round.agents)
                        .map((agent) => ensureLoadedRef.current(agent.conversationId).catch(() => [])),
                );
            }
            // Code chats always think when the model supports it. The effort level
            // comes from the conversation's stored choice (set via the effort
            // selector) or the app-wide default effort setting (Settings →
            // Default effort level), finally the model's derived default — never
            // a boolean toggle. The Settings default wins over the model's
            // default so a newly selected model uses the user's preference.
            // A per-turn override (options.thinkLevel) wins: the migrated surfaces'
            // panes offer an effort selector on the edit form, and the level the
            // user picked there is about THIS re-run, not the chat's standing
            // choice. Code passes none, so its resolution is unchanged.
            const useThinking = modelThinkingSupported
                ? (options?.thinkLevel ?? (hasTransientModel ? undefined : convo?.thinkLevel) ?? chat.defaultEffort ?? modelInfo?.thinkDefault)
                : undefined;
            // 🔴 The turn runs in the CONVERSATION's project, never just "whatever
            // folder happens to be open". The sidebar groups this chat under its
            // project and the user reads every tool call against it — a turn rooted
            // anywhere else resolves paths in the wrong repo (the "Access denied: …
            // resolves outside the open project folder" / wrong-repo ENOENT bug when
            // the open folder and the active chat disagreed). The session's open
            // folder is only the fallback for a chat with no project of its own (its
            // root is then backfilled below on first send). The activation effect
            // keeps the on-screen session in lockstep with the active chat, so the
            // two are normally equal anyway.
            //
            // WORKTREE: when this chat has its own worktree, the agent works THERE —
            // the worktree folder becomes the Root for the tool executor, run_command
            // cwd, and the system prompt. projectRoot stays the main checkout for
            // grouping/recent-projects. This is what lets two chats on the same
            // project be on different branches at once without touching each other.
            // The gate: a non-coding surface never inherits Code's open folder.
            const conversationRoot = codingSurface ? (convo?.projectRoot ?? codeRef.current.projectRoot) : null;
            const projectRoot = convo?.worktreePath ?? conversationRoot;
            // 🔴 Do NOT re-pin the single global Rust confinement root (set_project_root)
            // here. That root is a SHARED per-window resource — the open-folder session
            // effect owns it (useCodeSession pushes the folder the USER is looking at).
            // With Orchestrate's concurrent sub-agent turns each running this line, the
            // last turn to fire wins and every other turn's user-facing read/write tools
            // suddenly confine against the WRONG root — plus the user's own folder
            // browsing fights the agents for the same global. The agent's own tools never
            // read the global: every file op is root-explicit per turn (readFileInProject/
            // writeFileInProject with `run.projectRoot`, captured below) and run_command
            // passes an explicit `cwd: run.projectRoot`. So a turn is fully confined
            // WITHOUT touching the global, and concurrent sub-agents each stay in their
            // own worktree. (This global-pin was the "only one sub-agent runs / the parent
            // stalls" root cause.)
            const requestedMode: CodeMode = options?.mode ?? convo?.mode ?? defaultModeRef.current;
            // 🔧 Remix: never run a delegating mode (no Orchestrate/Launch runtime).
            const mode: CodeMode = isRemix ? coerceRemixMode(requestedMode) : requestedMode;
            // Resolve the branch the agent is ACTUALLY on. In a worktree it's the
            // conversation's recorded worktree branch; otherwise the session's live
            // branch. When that's still null — e.g. a brand-new chat whose session
            // gitBranch hasn't refreshed yet — read it directly from the repo so the
            // system prompt's "Git branch:" line ALWAYS shows the real branch rather
            // than "(not a git repo or unknown)" (the branch-always-shows fix). The
            // explicit projectRoot makes the call read exactly this turn's repo.
            let turnGitBranch = convo?.worktreePath ? (convo.worktreeBranch ?? null) : codeRef.current.gitBranch;
            if (!turnGitBranch && projectRoot && hasDesktopBridge()) {
                try {
                    // Cached + single-flight + concurrency-capped (gitCache):
                    // a launch-time storm of identical git calls was the
                    // v1.9.14 freeze.
                    const info = await cachedGitListBranches(projectRoot);
                    turnGitBranch = info.current ?? null;
                } catch {
                    turnGitBranch = null;
                }
            }
            // 🔴 Worktree conflict detection: if this chat is working in the MAIN
            // checkout (not its own worktree) and another worktree is checked out on
            // the SAME branch the main checkout is on, prompt the user before the
            // turn starts — two working trees on one branch is a genuine edit
            // collision. The user can create a worktree (isolating this chat), wait
            // for the other agent to finish, or continue knowing there may be
            // conflicts. The turn is deferred until the user resolves. Only fires on
            // the FIRST message of a conversation (history.length === 0) so it
            // doesn't re-prompt mid-conversation, and only on desktop. On re-entry
            // (after the user resolves), the __conflictResolved flag skips this
            // block.
            //
            // Keyed on BRANCH OVERLAP, not mere worktree coexistence. Worktrees exist
            // to let several agents work on SEPARATE branches off the same parent
            // (e.g. two chatoss/ branches off main) without interfering — that is the
            // whole point of them, and merging each one back into the parent
            // independently is a normal git operation that does NOT conflict with the
            // other worktrees' existence. So a main-checkout chat on `main` with two
            // chatoss/ worktrees on separate branches is NOT a conflict and must NOT
            // warn here. We only warn when a worktree shares the main checkout's
            // branch (a real same-branch collision), which is the only case the
            // guard can detect with certainty. (Note: clicking Merge calls
            // mergeWorktree directly, NOT runTurn, so this guard never blocks a
            // merge — it only gates a main-checkout chat's own editing turn.)
            // 🔎 Skipped for a turn that can never write to the project (Plan/Ask, PR Review):
            // there is no edit to collide, and the deferral keeps ONE pending turn — three
            // parallel review lanes starting together overwrote each other's continuation,
            // so only the last lane would ever run after the prompt.
            if (!convo?.worktreePath && projectRoot && hasDesktopBridge() && history.length === 0
                && !blocksProjectWrites(mode)
                && !(options as { __conflictResolved?: boolean })?.__conflictResolved) {
                try {
                    const worktrees = await gitListWorktrees(projectRoot);
                    // The main checkout's current branch (captured above as
                    // turnGitBranch). Only a worktree on THAT branch is a real
                    // collision; chatoss/ worktrees on their own branches are the
                    // intended isolated workflow and are not conflicts.
                    const conflicts = worktrees
                        .filter((wt) => !wt.isMain && wt.branch && wt.branch === turnGitBranch)
                        .map((wt) => wt.branch ?? wt.path);
                    if (conflicts.length > 0) {
                        // Defer the turn: stash a continuation that re-invokes
                        // runTurn with __conflictResolved=true so this block is
                        // skipped on re-entry. The resolver calls this continuation.
                        setWorktreeConflict({ branches: conflicts });
                        pendingTurnRef.current = async () => {
                            await runTurnRef.current?.(
                                conversationId, history, content,
                                { ...options, __conflictResolved: true } as TurnOptions,
                                images,
                            );
                        };
                        // The turn is DEFERRED, not started: release the start claims (send's, a wake's, a
                        // drain's) so a user who answers "wait" — which never resumes the turn — is not left
                        // with a chat whose every later message queues behind a turn that will never begin.
                        wakeInFlightRef.current.delete(conversationId);
                        drainInFlightRef.current.delete(conversationId);
                        return; // Exit — the turn resumes when the user resolves.
                    }
                } catch {
                    // Non-git or git error — no conflict check, just proceed.
                }
            }
            const attachedBoards = (convo?.attachedBoardIds ?? [])
                .map((id) => kanbanRef.current.boards.find((board) => board.id === id))
                .filter((board): board is KanbanBoard => Boolean(board));
            // Board CRUD only when a board is @-attached to this conversation.
            const attachedBoardId = attachedBoards[0]?.id ?? null;
            // 🔴 A migrated surface answers "which board is this turn about?" for
            // itself (see surfaceBoardId): Kanban's is the board on screen, Chat's
            // is its first live @-attachment. Code and Create fall through to the
            // engine's own resolution — golden rule #6, an @-attachment on THIS
            // conversation and never whatever board happens to be active.
            const boardId = surfaceBoardIdRef.current !== undefined ? surfaceBoardIdRef.current : attachedBoardId;
            const attachedFilePaths = convo?.attachedFilePaths ?? [];
            const attachedContextFiles = convo?.attachedContextFiles ?? [];

            const userMessage: ChatMessage = {
                id: createId(),
                role: 'user',
                content,
                images: images?.length ? images : undefined,
                timestamp: Date.now(),
                // 🔇 The durable-wake path (background task finished / monitor
                // matched) injects this turn as engine plumbing — the model
                // reads it, the transcript does not render it (quietTurns.ts).
                ...(options?.hiddenUserMessage ? { hidden: true } : {}),
            };
            const assistantMessage: ChatMessage = {
                id: createId(),
                role: 'assistant',
                content: '',
                model,
                timestamp: Date.now(),
                // 🔇 The wake-continuation flag: this reply is the agent acting
                // on an engine-injected wake (background task finished / monitor
                // matched), not answering a user message. The pane renders it
                // with a "Background work" badge + label so a resumed turn
                // reads as a continuation of THIS conversation — never as a
                // second conversation running above the user's input.
                ...(options?.hiddenUserMessage ? { wakeContinuation: true } : {}),
                ...(options?.prReviewSynthesisRound !== undefined ? { prReviewSynthesisRound: options.prReviewSynthesisRound } : {}),
            };

            updateConversation(conversationId, (conversation) => ({
                ...conversation,
                // 🔴 A PR Review chat is named for its pull request ("Review o/r#1") when the review
                // starts, and its own thread stays EMPTY until the user asks something under the
                // review — so "the first message names the chat" renamed every review at its first
                // question (a follow-up request included) and the PR left the sidebar (v1.29–v1.35).
                title:
                    history.length === 0 && !ownsPrReview(conversation)
                        ? (options?.title ?? createTitle(content))
                        : conversation.title,
                projectRoot: conversation.projectRoot ?? projectRoot,
                // A transient per-turn model (PR Review final reviewer) must not replace
                // the conversation's own composer/input model.
                ...(hasTransientModel ? {} : { model }),
                // `think` records that this turn is reasoning (true when the model
                // supports it); the effort LEVEL lives in thinkLevel, set separately.
                ...(useThinking !== undefined ? { think: true } : {}),
                updatedAt: Date.now(),
                // Recency is stamped ONCE per turn, here — never per tool call or
                // stream chunk. Per-call bumps made 2+ concurrently-running agents
                // leapfrog on every tool call, churning the sidebar order faster
                // than its FLIP animation could finish (the "sections flash and
                // conversations vanish" bug). A running chat holds its place for
                // the whole run.
                lastToolRunAt: Date.now(),
                // Sending a new message supersedes any pending "switch to Agent" banner on
                // an earlier reply — clear modeBlocked so the stale prompt disappears.
                // A new Plan-mode turn also supersedes any still-pending plan RIGHT AWAY
                // (not when the new plan eventually arrives), so its Approve buttons
                // disappear the moment the user sends a revision — paired with the
                // "Working on a revised plan…" indicator, the Revise round-trip reads as
                // deliberate re-planning instead of looking stuck or double-actionable.
                messages: [
                    ...history.map((message) => {
                        let next = message;
                        if (next.modeBlocked) next = { ...next, modeBlocked: undefined };
                        if (mode === 'plan' && next.isPlan && next.planStatus === 'pending') {
                            next = { ...next, planStatus: 'superseded' as const };
                        }
                        return next;
                    }),
                    userMessage,
                    assistantMessage,
                ],
                // Hygiene: an edit-and-resend hands runTurn a SLICED history — if the
                // compaction's anchor message was discarded with the tail, drop the
                // stale summary (it covers messages that no longer exist). Request
                // builds already ignore an unresolvable compaction; this just keeps
                // the stored state honest.
                compaction:
                    conversation.compaction &&
                    history.some((message) => message.id === conversation.compaction?.upToMessageId)
                        ? conversation.compaction
                        : undefined,
            }));
            setRunStatus(conversationId, 'running');
            // 🎼🔴 A RUNNING sub-agent is never registry-terminal. `stopSubagent`
            // stamps `status: 'stopped'` on the registry entry synchronously (so
            // the ⏹ marker appears before the aborted turn's finally clears
            // runStatusById) and NOTHING used to un-stamp it — so the moment the
            // orchestrator re-messaged or resumed that sub-agent, the transcript
            // still rendered "⏹ Stopped" and its `!stopped` gate suppressed the
            // "Working…" spinner for the entire new run. Every path that starts a
            // turn on an EXISTING sub-agent conversation (message_subagent, the
            // spawn_subagent continue path, a queued message draining in the
            // previous turn's finally) reaches this exact line, so the revive
            // belongs here rather than in each caller. The rule itself is pure +
            // unit-tested in subagentRevive.ts, and it returns the SAME record
            // when nothing was terminal, so a normal turn start costs one scan of
            // a handful of entries and no re-render.
            // 🔼 Stamp the ref synchronously too (the same reason spawnSubagent
            // does): orchestratorSubagentsRef lags a render, and the
            // "Waiting for N sub-agents…" count + listSubagents read the ref, so
            // a revived sub-agent must look running to them in THIS tick.
            orchestratorSubagentsRef.current = reviveSubagentRegistry(
                orchestratorSubagentsRef.current,
                conversationId,
            );
            setOrchestratorSubagents((prev) => reviveSubagentRegistry(prev, conversationId));

            const controller = new AbortController();
            runsRef.current.set(conversationId, { abort: controller });
            // The live-turn mirror (see its declaration): this turn is now live.
            setLiveTurnIds((prev) => (prev.has(conversationId) ? prev : new Set(prev).add(conversationId)));
            // ⏳🔴 NEXT-TURN CLAIMS RELEASED AT REGISTRATION. From here on
            // `runsRef` itself is the live-turn guard, so both start claims (the
            // wake effect's wakeInFlightRef and the queued drain's
            // drainInFlightRef) have done their job — they only cover the window
            // BEFORE this line, where a competing starter reading runsRef alone
            // sees "idle" and would start a second turn. Releasing at
            // registration (not in the .finally) is what lets the wake turn's
            // own finally drain the queue instead of deferring to a claim only
            // its own caller holds. Full story: turn/nextTurnGate.ts.
            wakeInFlightRef.current.delete(conversationId);
            drainInFlightRef.current.delete(conversationId);
            // The redirect (if any) is complete — THIS turn now owns the run
            // state. Clear the marker so this turn's OWN finally (when it
            // eventually ends) clears the status normally. sendQueuedNow sets the
            // marker before aborting the previous turn; this delete is a no-op on
            // the normal send / sub-agent / automation paths (the set is empty).
            redirectingRef.current.delete(conversationId);

            try {
                // ⏳ Durable execution state at turn start: surface MEMORY.md (the
                // per-project memory the previous sessions recorded) and make sure
                // the scratchpad exists. Both are best-effort — a failure must
                // never break a turn.
                const projectMemory = await readProjectMemory(projectRoot);
                // Never in a read-only mode: a Plan/Ask turn must not create
                // tmp/scratch/ in the user's project.
                if (!blocksProjectWrites(mode)) void ensureScratchDir(projectRoot, createDirInProject).catch(() => undefined);
                // Expiring old scratch entries DELETES — the same gate (a Plan / Ask / PR Review turn must not
                // touch the project). Throttled to once per project per 6 hours; never throws. See scratchpad.ts.
                if (!blocksProjectWrites(mode)) void pruneScratchForProject(projectRoot);
                const projectContext = serializeProject(projectRoot, codeRef.current.openFile, [], {
                    gitBranch: turnGitBranch,
                    readOnly: isReadOnlyMode(mode),
                    reviewOnly: isPrReviewMode(mode),
                    rightSidebarOpen: codeRef.current.rightSidebarOpen,
                    memory: projectMemory,
                    worktree:
                        convo?.worktreePath && conversationRoot
                            ? { path: convo.worktreePath, mainRoot: conversationRoot }
                            : null,
                });
                const boardPreamble = buildMentionPreamble(
                    attachedBoards.map((board) => ({ id: board.id, name: board.name })),
                    kanbanRef.current.boards,
                );
                const filePreamble = buildFilePreamble([
                    ...(await readAttachedFiles(attachedFilePaths)),
                    ...attachedContextFiles,
                ]);
                // 🔴 Any URL the user pasted, fetched and folded in — see
                // SurfacePrompt.fetchMessageUrls for why this is opt-in per surface
                // and off for Code. Failures are non-fatal: a page that will not
                // load leaves the turn to proceed without it, exactly as before.
                let urlPreamble = '';
                if (surfacePromptRef.current?.fetchMessageUrls) {
                    const urls = extractUrls(content);
                    if (urls.length) {
                        try {
                            const fetched = await fetchUrls(urls);
                            urlPreamble = buildUrlPreamble(fetched);
                            patchMessage(conversationId, assistantMessage.id, {
                                fetchedUrls: fetched.map((page) => ({ url: page.url, ok: page.ok })),
                            });
                        } catch {
                            // Offline / blocked: proceed without the page.
                        }
                    }
                }
                const contextPreamble = [
                    boardPreamble,
                    filePreamble,
                    convo?.prReviewBatch
                        ? (() => {
                              const rounds = prReviewRounds(convo);
                              return buildPrReviewFollowUpContext(
                                  rounds[rounds.length - 1],
                                  conversationsRef.current,
                                  rounds.slice(0, -1),
                              );
                          })()
                        : '',
                    surfacePromptRef.current?.extraPreamble,
                    urlPreamble,
                ]
                    .filter(Boolean)
                    .join('\n\n');
                // Web search SPLITS by model type:
                //   - Local Ollama models: globe toggle + signed-in ollama.com
                //     account (the daemon proxies web_search/web_fetch). Client-side
                //     web tools join the array; the desktop executes them.
                //   - Cloud models: globe toggle alone enables search. No client-side
                //     web tools — the x-chatoss-web-search header tells the proxy to
                //     inject OpenRouter's server-side search tools instead.
                const isCloud = isCloudModelName(model);
                const isOpenRouter = isCloudModel(model);
                const paidCloud = isPaidCloudUser(chat.cloudSignedIn, chat.cloudGate);
                const webToggleOn = chat.webSearchEnabled && (isOpenRouter || chat.webSearchAvailable);
                const webSearch = toolsEnabled && (paidCloud || webToggleOn);
                const webBackground = paidCloud && !webToggleOn;
                // Whether the model driving THIS turn can see images. A text-only
                // model must not be sent pixel data — Ollama errors on some runners —
                // so we strip images from the request and tell the model to proceed
                // from context. MLX models keep their images and are sent anyway:
                // Ollama's MLX runner may not process images (a reported bug), but it
                // may be fixed in the future, so we don't strip the pixels for MLX.
                const modelClaimsVision = modelSupportsCapability(
                    model,
                    'vision',
                    chat.models,
                    chat.cloudCapabilityModels ?? chat.cloudModels,
                );
                const turnVisionSupported = modelClaimsVision;
                // The tool schemas this turn will advertise — priced into the pre-send
                // budget check here and every per-round fitToContext trim (the provider
                // bills them as prompt tokens; skipping them was part of the gauge bug).
                const turnTools = toolsEnabled
                    ? assembleCodeTools({
                          surfaceTools: surfaceToolsRef.current,
                          surface,
                          readOnly: isReadOnlyMode(mode),
                          kanbanEnabled: toolsEnabled,
                          boardAttached: boardId !== null,
                          webSearch,
                          isCloud,
                          isOpenRouter,
                          isCreate,
                          isRemix,
                          orchestrate: isOrchestrateMode(mode),
                          launch: isLaunchMode(mode),
                          prReview: isPrReviewMode(mode),
                          prReviewParent: ownsPrReview(convo),
                      })
                    : undefined;
                // Dev-time tool-registry check: every advertised tool must have a
                // dispatch branch in the tool loop below, or a model call to it
                // falls through and returns "Error: unknown tool <name>" with no
                // hint. Warn loudly on drift (never throw). Mirrors the engine
                // service's validateToolRegistry (engineService/app.js).
                if (turnTools) {
                    const missingHandlers = validateCodeToolRegistry(turnTools);
                    if (missingHandlers.length > 0) {
                        console.warn(
                            '[chatoss] WARNING: these advertised Code tools have no dispatch handler: ' +
                                missingHandlers.join(', ') +
                                ' — calls to them will return "unknown tool"',
                        );
                    }
                }
                const toolTokens = estimateToolDefTokens(turnTools);
                const turnModelContext = await resolveModelContextLength(model).catch(() => null);

                // Build the request the way the gauge prices it: the compaction summary
                // (inside the system message, where trimming can't drop it) replaces
                // the messages it covers; older tool exchanges replay AGED (stale file
                // dumps elided — lib/history.ts). Rebuildable so a pre-send compaction
                // can shrink it before the first round.
                const buildRequest = (): ChatTurn[] => {
                    const compaction = conversationsRef.current.find((entry) => entry.id === conversationId)?.compaction;
                    const resolved = resolveCompaction(history, compaction);
                    const summaryBlock = resolved && compaction ? compactionSummaryBlock(compaction.summary) : '';
                    const replayed = resolved ? history.slice(resolved.fromIndex) : history;
                    // 🔴 The calling surface's OWN prompt, read through the ref —
                    // never the captured prop. buildRequest is created once per turn
                    // but the loop rebuilds the request across many rounds, and a
                    // surface's context block is live (Connect's connections change
                    // as servers connect and drop), so a closure read would pin it
                    // to the block as it looked when the turn started. Same
                    // invariant as launchRef just below.
                    const turnSurfacePrompt = surfacePromptRef.current;
                    const systemContent = turnSurfacePrompt
                        ? turnSurfacePrompt.build({
                              systemPrompt: chat.systemPrompt,
                              context: turnSurfacePrompt.context,
                              toolsEnabled,
                              contextPreamble,
                              webSearch,
                              webBackground,
                          })
                        : buildCodeSystemContent(chat.systemPrompt, projectContext, toolsEnabled, contextPreamble, {
                        boardInFocus: boardId !== null,
                        mode,
                        otherProjects: codeRef.current.recentProjects.filter((path) => path !== projectRoot),
                        attachedProjects: (convo?.attachedProjectRoots ?? []).filter(
                            (path) => path !== projectRoot,
                        ),
                        webSearch,
                        webBackground,
                        isCreate,
                        isRemix,
                        subagent: Boolean(convo?.orchestratorId),
                        // 🚀 Read through launchRef, never the captured prop: this
                        // closure is built once per engine and the registry is always
                        // EMPTY at mount, so a direct read would ship an empty
                        // snapshot forever (the mount-time-staleness invariant).
                        launchSnapshot:
                            mode === 'launch' ? launchRef.current?.snapshot(conversationId) : undefined,
                        // Through chatRef: the closure is built once, and the
                        // setting can change between turns.
                        launchAutoApproveAll: chatRef.current.launchAutoApproveAll === true,
                        // Through chatRef too: the user can edit their PR Review rules between turns.
                        prReviewRules: chatRef.current.prReviewExtraRules,
                          });
                    return [
                        {
                            role: 'system',
                            content: summaryBlock ? `${systemContent}\n\n${summaryBlock}` : systemContent,
                        },
                        ...buildHistoryTurns(replayed, AGE_DEFAULTS),
                        {
                            role: 'user',
                            content,
                            ...(images?.length ? { images: images.map(dataUrlToBase64) } : {}),
                        },
                    ];
                };
                let requestMessages: ChatTurn[] = buildRequest();

                // Pre-send guard: if even the compacted + aged request overflows the
                // budget, summarize the older history NOW (blocking, same model) and
                // rebuild — fitToContext would otherwise silently DROP whole turns.
                // Failure falls through to trimming; the send itself never fails here.
                if (
                    estimateConversationTokens(requestMessages) >
                    requestBudget(contextWindow(turnModelContext), toolTokens)
                ) {
                    // The TURN's signal: this blocks the send, so Stop must be able to cancel it.
                    const compacted = await compactConversation(conversationId, model, history, controller.signal);
                    if (compacted) requestMessages = buildRequest();
                }
                // Strip image data when the active model can't see it, and append a
                // system note so the model tells the user it can't view the images but
                // continues from the text context (instead of erroring or refusing).
                const finalRequestMessages: ChatTurn[] =
                    !turnVisionSupported && requestHasImages(requestMessages)
                        ? stripImagesFromTurns(requestMessages).map((message, index) =>
                              index === 0 && message.role === 'system'
                                  ? { ...message, content: `${message.content}\n\n${TEXT_MODEL_IMAGE_NOTICE}` }
                                  : message,
                          )
                        : requestMessages;
                await streamAssistantReply(conversationId, assistantMessage.id, finalRequestMessages, {
                    model,
                    think: useThinking,
                    signal: controller.signal,
                    toolsEnabled,
                    projectRoot,
                    boardId,
                    kanbanEnabled: toolsEnabled,
                    mode,
                    autoRun: options?.autoRun ?? false,
                    hiddenWake: options?.hiddenUserMessage === true,
                    webSearch,
                    toolTokens,
                    requireInitialTool:
                        isCloud &&
                        toolsEnabled &&
                        !isReadOnlyMode(mode) &&
                        // 🔎 A bare pasted PR link has no action verb in it, but in PR
                        // Review mode it IS the request — force the first call (pr_open).
                        (requestsToolAction(content) || (isPrReviewMode(mode) && mentionsPrLink(content))),
                    // Near the window at turn end → summarize older history in the
                    // background so the NEXT turn starts small. Fire-and-forget; the
                    // in-flight guard dedupes overlapping triggers.
                    onContextPressure: () => {
                        void compactConversation(conversationId, model);
                    },
                });
            } catch (err) {
                // 🔴🔴 This catch is load-bearing for Orchestrate. Everything between
                // the try and streamAssistantReply is UNGUARDED setup — serializeProject,
                // readAttachedFiles, the tool assembly, resolveModelContextLength, the
                // request build, the pre-send compaction. streamAssistantReply has its
                // own catch that renders provider failures into the message, but a throw
                // BEFORE it (or from the request build) used to propagate straight out of
                // runTurn — and every background caller invokes runTurn as
                // `void runTurn(...)`, so the rejection became an unhandled promise
                // rejection that nothing surfaced. The result: an assistant placeholder
                // that stays empty forever, a turn that "ran" for a moment and died, and
                // a sub-agent the orchestrator reads as `failed` with no output and no
                // reason. Render the error into the placeholder instead, so a failed
                // launch always says WHY — in the transcript, in check_subagent's report,
                // and in the console.
                const error = err as Error;
                if (error?.name !== 'AbortError') {
                    console.error(`[chatoss] runTurn(${conversationId}) failed before/around streaming:`, err);
                    patchMessage(conversationId, assistantMessage.id, {
                        content: `_The turn could not start: ${error?.message ?? String(err)}_`,
                        turnLive: undefined,
                        runningTool: undefined,
                    });
                }
            } finally {
                // 🔴 Only tear down OUR run entry. A newer turn may have already
                // started on this conversation and set its OWN controller (this
                // happens via sendQueuedNow: it aborts this turn, then starts a new
                // runTurn whose controller is set after our abort() but whose `finally`
                // can run before/after ours). A blind `delete` here would remove the
                // new turn's controller — breaking its Stop button and leaving a
                // leaked "running" status. Delete only if the entry is still ours.
                const currentEntry = runsRef.current.get(conversationId);
                const ownedEntry = currentEntry?.abort === controller;
                if (ownedEntry) {
                    runsRef.current.delete(conversationId);
                    setLiveTurnIds((prev) => {
                        if (!prev.has(conversationId)) return prev;
                        const next = new Set(prev);
                        next.delete(conversationId);
                        return next;
                    });
                }
                // 🎼 If this orchestrator is still waiting on sub-agents, DON'T clear
                // its run status to null when the streaming loop ends — we already set
                // it to 'awaiting' and the effect will resume. Setting null here would
                // make the UI think the orchestrator is idle and would let user-queued
                // messages auto-fire before the sub-agent wait resolves.
                const stillWaiting =
                    isOrchestrateMode(mode) &&
                    pendingSubagentsRef.current[conversationId]?.length > 0 &&
                    pendingSubagentsRef.current[conversationId]?.some((id) => {
                        if (runStatusByIdRef.current[id] !== 'running') return false;
                        // The registry is stamped 'stopped'/'failed'/'done'
                        // synchronously by stopSubagent / checkSubagent, while
                        // runStatusByIdRef only clears once the aborted turn's
                        // finally runs (async). A sub-agent already terminal in the
                        // registry is NOT still waiting, even if its run-status ref
                        // hasn't caught up yet — counting it would leave the
                        // orchestrator parked forever on a stopped sub-agent.
                        const registry = orchestratorSubagentsRef.current[conversationId] ?? [];
                        const regEntry = registry.find((entry) => entry.id === id);
                        if (regEntry && (regEntry.status === 'stopped' || regEntry.status === 'failed' || regEntry.status === 'done')) {
                            return false;
                        }
                        return true;
                    });
                // 🔴 Only clear the run status when this turn actually OWNS the
                // conversation's run state AND no redirect is mid-handoff. Two cases
                // where we must NOT clear:
                //   (1) ownedEntry is false — a NEWER turn already replaced our
                //       controller (its `.set` overwrote runsRef). That newer turn
                //       owns the status; clearing here would clobber its 'running'
                //       back to idle (the latent same-conversation-turn-overlap bug).
                //   (2) redirectingRef has this id — sendQueuedNow aborted this turn
                //       to jump a queued message to the front and has already pre-
                //       claimed 'running' for the handoff. The old turn's finally
                //       firing here is exactly the gap that used to flip the UI to
                //       idle ("Working…" vanished, Stop button reverted to send);
                //       the new runTurn owns the status and clears the marker once it
                //       sets its own controller. Without this guard the redirect's
                //       whole point — the conversation looking still-in-progress —
                //       is lost for the few renders between the abort and the new
                //       turn's first status set.
                // ⏳ WAIT-FOR-BACKGROUND: a turn that ends while its background
                // tasks (run_command's run_in_background) or monitors are still
                // running must NOT go idle — the wake effect resumes the turn
                // when they finish, so the agent's final summary is the LAST
                // message the user sees instead of a summary followed by a
                // pile of "Background task finished" follow-ups. Keeping the
                // status 'running' is the waiting indication (the Background
                // work container shows WHAT is being waited for), and it also
                // holds user-queued messages until the wake turn drains them.
                // 🔴 EXCEPT when the user stopped the conversation: Stop is
                // final (see stop()), so a stopped chat goes idle NOW even if
                // its work is still running — its late completions are
                // dropped by the wake effect, not delivered. Without this the
                // held status kept the sidebar dot spinning and the composer
                // on the Stop button after the user had stopped the chat.
                const waitingOnBackground =
                    !stoppedWakesRef.current.has(conversationId) &&
                    (backgroundTasksRef.current.hasRunningForConversation(conversationId) ||
                        monitorsRef.current.hasRunningForConversation(conversationId));
                if (!stillWaiting && ownedEntry && !redirectingRef.current.has(conversationId) && !waitingOnBackground) {
                    setRunStatus(conversationId, null);
                }
                // ⏳ Deliver completions that fired while THIS turn was live. The
                // wake effect skipped them (its runsRef guard saw this live turn),
                // and the wait-for-background hold above keeps runStatusById
                // unchanged when another task/monitor is still running — so the
                // effect's runStatusById dep would never re-fire on its own and
                // the result would sit stranded until the NEXT completion (or
                // forever, if the remaining monitor is cancelled). Bump the tick
                // so the effect re-runs NOW — runsRef is already cleared above,
                // so the guard passes and the owed results are delivered as the
                // designed "retried when the turn ends" wake.
                if (
                    backgroundTasksRef.current.pendingNotifications().some((task) => task.conversationId === conversationId) ||
                    monitorsRef.current.pendingNotifications().some((monitor) => monitor.conversationId === conversationId)
                ) {
                    setDurableWakeTick((tick) => tick + 1);
                }
                // 🎼 Intermission turn ended: if this orchestrator was parked waiting
                // on sub-agents and the user's mid-wait message started an intermission
                // turn, that turn has now finished. If the sub-agents ALL finished
                // while the intermission ran, the auto-resume effect skipped (its
                // intermission guard saw a live runsRef entry) — so the "inject the
                // results" resume that should fire now would otherwise be lost: the
                // effect's anyWatchedChanged gate won't re-trigger on its own (the
                // sub-agents' statuses changed while the effect skipped, and nothing
                // has moved since). Re-arm it by resetting the watched-status snapshot
                // for the waited-on sub-agents; the setRunStatus(null) above makes
                // runStatusById change, the effect re-runs, sees the reset as a change,
                // finds allDone, and fires the resume (merges + result injection)
                // exactly as if it had never been deferred. If the orchestrator IS
                // still waiting (stillWaiting above preserved 'running'), parkOnSubagents
                // already re-set the snapshot, so we only poke when the wait is truly
                // over. `resumingSubagents` is also reused below to keep the queue drain
                // from racing the resume turn (a queued user message must wait for the
                // resume turn to finish, not start a concurrent turn).
                const resumingSubagents =
                    isOrchestrateMode(mode) &&
                    !stillWaiting &&
                    (pendingSubagentsRef.current[conversationId]?.length ?? 0) > 0 &&
                    pendingSubagentsRef.current[conversationId].every((id) => {
                        if (runStatusByIdRef.current[id] !== 'running') return true;
                        // Registry-aware: a sub-agent terminal in the registry
                        // (stopped / failed / done) counts as not-running even
                        // if its run-status ref still says 'running'.
                        const registry = orchestratorSubagentsRef.current[conversationId] ?? [];
                        const regEntry = registry.find((entry) => entry.id === id);
                        if (regEntry && (regEntry.status === 'stopped' || regEntry.status === 'failed' || regEntry.status === 'done')) {
                            return true;
                        }
                        return false;
                    });
                if (resumingSubagents) {
                    for (const id of pendingSubagentsRef.current[conversationId]) {
                        delete watchedSubagentStatusRef.current[id];
                    }
                }
                // 🎼 Sub-agent auto-restart: if this turn belongs to a SUB-AGENT
                // (orchestratorId set) and it "failed to launch" — the turn ended
                // with NO real assistant output (no tool calls replayed and no files
                // changed) — re-fire the turn ONCE with the same instructions. This
                // covers the common case where a sub-agent shows "Working…" for a
                // minute then dies because the model API errored before producing
                // anything (a transient provider hiccup, Ollama restart, a bad first
                // round). The user prefers the sub-agent auto-restarting over the
                // orchestrator having to notice + respawn.
                //
                // Only ONE retry per sub-agent (retriedSubagentsRef guard) so a
                // genuinely broken sub-agent can't loop forever; a second failure
                // stays 'failed' and surfaces to the orchestrator normally. A
                // deliberate user stop (stop() aborts the fetch → the catch block
                // writes "_Stopped.") is NOT retried — it's an intentional cancel.
                // An empty placeholder, a "Could not reach Ollama" error, or a
                // mid-stream connection drop all count as launch failures and ARE
                // retried.
                // 🔴 Judge the transcript from a SETTLED read. Everything this turn wrote
                // went through setConversations (state); conversationsRef only catches up
                // in the [conversations] sync effect, which runs after React commits. A
                // turn that dies FAST — a throw in the pre-stream setup, i.e. exactly the
                // launch failure this branch exists to catch — reaches this finally in the
                // same microtask chain, so the ref still holds the PRE-turn conversation:
                // no messages, no output. That misreads a turn that DID write its
                // user+assistant pair as "never launched", and the retry then re-fires
                // runTurn with [] history, which REPLACES messages — discarding the real
                // transcript. Yielding one macrotask lets the commit + sync effect land so
                // this decision is made against what the turn actually produced.
                await new Promise<void>((resolve) => setTimeout(resolve, 0));
                const subConvo = conversationsRef.current.find((entry) => entry.id === conversationId);
                if (subConvo?.orchestratorId && !retriedSubagentsRef.current.has(conversationId)) {
                    const messages = subConvo.messages ?? [];
                    const userCount = messages.filter((m) => m.role === 'user').length;
                    const lastAssistant = [...messages].reverse().find((m) => m.role === 'assistant');
                    const text = (lastAssistant?.content ?? '').trim();
                    // "Never launched" = across the WHOLE conversation no assistant
                    // turn ever executed a tool call or changed a file. We check all
                    // messages (not just the last) so a follow-up turn that fails
                    // AFTER an earlier successful turn is NOT mistaken for a launch
                    // failure — that sub-agent already launched; retrying it with a
                    // fresh [] history would discard its prior context.
                    const everProduced = messages.some(
                        (m) => m.role === 'assistant' && ((m.replayTurns?.length ?? 0) > 0 || (m.fileChanges?.length ?? 0) > 0),
                    );
                    // 🔴 DURABLE-MERGE GUARD — a self-merged sub-agent is FINISHED,
                    // not a launch failure. Auto-mode sub-agents are told to call
                    // merge_worktree when they are done; a clean self-merge commits,
                    // merges, and removes the worktree, and the turn usually ends with
                    // a short closing sentence and NO tool calls or fileChanges on the
                    // last assistant message. That used to satisfy failedToLaunch
                    // ("no tool calls + no file changes" on the initial turn) — so a
                    // sub-agent that had just successfully merged its work got its
                    // turn RE-FIRED with [] history as if it had never started. The
                    // retry then re-ran the whole task. Only a sub-agent that has
                    // provably never delivered ANYTHING — no merged changes, no
                    // un-merged worktree work (the git-diff evidence the stuck-loop
                    // progress snapshot counts) — may be retried; the rest surface
                    // through the auto-resume, where the merge result is the
                    // authoritative work check. The transcript message counter is
                    // belt-and-suspenders for the truly-broken launch (placeholder
                    // only, no assistant output at all).
                    const hasDurableEvidence =
                        (subConvo.mergedFileCount ?? 0) > 0 ||
                        messages.some((m) => {
                            if (m.role !== 'assistant') return false;
                            return ((m.replayTurns?.length ?? 0) > 0 && (m.fileChanges?.length ?? 0) > 0);
                        });
                    const assistantCount = messages.filter((m) => m.role === 'assistant').length;
                    // Restrict to the INITIAL launch: exactly one user message (the
                    // spawn instructions). A follow-up turn (messageSubagent) adds a
                    // second user message, and re-firing it with [] history + the
                    // follow-up text would lose the sub-agent's accumulated context.
                    const isInitialLaunch = userCount <= 1;
                    // EXCLUDE a deliberate user stop: stop() aborts the fetch, which
                    // the catch block writes as "_Stopped." (when no partial reply
                    // accumulated). That is an intentional cancel, not a launch
                    // failure, so we don't retry it. Everything else with no tool
                    // calls / no file changes / no durable merge evidence / no
                    // assistant output at all — an empty placeholder (the turn threw
                    // before streaming started), a "Could not reach Ollama" error, a
                    // mid-stream connection drop — is a launch failure we retry.
                    const wasStopped = text === '_Stopped._' || text.startsWith('_Stopped._');
                    const failedToLaunch =
                        isInitialLaunch &&
                        !everProduced &&
                        !hasDurableEvidence &&
                        assistantCount === 0 &&
                        !wasStopped;
                    if (failedToLaunch) {
                        retriedSubagentsRef.current.add(conversationId);
                        // Re-fire the turn with the SAME instructions this turn was
                        // launched with (the `content` param), a fresh empty
                        // history (the sub-agent's first turn is always seeded from
                        // [] — see spawnSubagent / startAutomationRun), and the
                        // same options (model/mode/title). Drop __conflictResolved
                        // so the retry re-checks worktree conflicts from scratch.
                        const retryOptions = options
                            ? { ...options, __conflictResolved: undefined }
                            : undefined;
                        console.warn(
                            `[chatoss] sub-agent ${conversationId} failed to launch (no assistant output) — auto-restarting once.`,
                        );
                        // Fire-and-forget, but NEVER unobserved: an unhandled rejection
                        // here is invisible, and this retry is the last thing standing
                        // between a launch failure and a silent zero-output sub-agent.
                        void runTurnRef.current?.(conversationId, [], content, retryOptions)?.catch((retryErr) => {
                            console.error(`[chatoss] sub-agent ${conversationId} auto-restart threw:`, retryErr);
                        });
                        return;
                    }
                }
                // 🔇 Settle one macrotask so the ref sees THIS turn's final
                // message — the quiet-ack check below must read the real last
                // assistant content, not the pre-turn transcript. (The queue
                // drain below benefits from the settled read too.)
                await new Promise<void>((resolve) => setTimeout(resolve, 0));
                const prReviewParentId = conversationsRef.current.find((c) => c.id === conversationId)?.prReviewParentId ?? null;
                const prReviewParent = prReviewParentId
                    ? conversationsRef.current.find((c) => c.id === prReviewParentId)
                    : undefined;
                // Siblings = the lanes of THIS lane's round (a follow-up round notifies on its own).
                const reviewSiblingsRunning = prReviewRoundOf(prReviewParent, conversationId)?.agents.some((agent) =>
                    agent.conversationId !== conversationId && Boolean(runStatusByIdRef.current[agent.conversationId]),
                ) ?? false;
                const notificationId = prReviewParentId ?? conversationId;
                const viewing = sectionRef.current === viewingSection && activeIdRef.current === notificationId;
                // ⏳ While waiting on background tasks the conversation is NOT
                // done — the wake turn finishes it later and marks unread then.
                // 🔇 A hidden wake turn that answered with a quiet ⏳ ack changed
                // nothing the user can see — no unread dot for invisible work.
                const lastAssistant = [...(conversationsRef.current.find((c) => c.id === conversationId)?.messages ?? [])]
                    .reverse()
                    .find((m) => m.role === 'assistant');
                const quietAck =
                    options?.hiddenUserMessage &&
                    lastAssistant?.content.trim() === '⏳' &&
                    !(lastAssistant.replayTurns?.length ?? 0);
                if (!viewing && !waitingOnBackground && !quietAck && !reviewSiblingsRunning) markUnread(notificationId);
                // Auto-send the messages the user queued while this turn ran.
                // All queued messages are combined into a SINGLE turn (joined with
                // blank lines) and sent at once, so the agent sees them together as
                // one batch of instructions — not one at a time with a separate
                // agent run per message. Images from every queued message are merged.
                // Stop no longer clears the queue, so an aborted turn still honors
                // messages the user submitted.
                const queue = queuedRef.current[conversationId];
                // 🎼 Don't auto-send queued user messages if the orchestrator is still
                // waiting on sub-agents — wait for the auto-resume effect instead. ALSO
                // hold the queue when a sub-agent resume is about to fire (all done +
                // pending non-empty): the resume turn (merges + result injection) must
                // run first, and the queued message drains after IT ends — otherwise
                // both would start a turn on the same conversation at once.
                const waitingOnSubagents =
                    isOrchestrateMode(mode) &&
                    pendingSubagentsRef.current[conversationId]?.length > 0 &&
                    pendingSubagentsRef.current[conversationId]?.some((id) => {
                        if (runStatusByIdRef.current[id] !== 'running') return false;
                        // Same registry-aware guard as stillWaiting above: a
                        // sub-agent already terminal in the registry (stopped /
                        // failed / done) is not still running, even if its
                        // run-status ref hasn't caught up to the abort yet.
                        const registry = orchestratorSubagentsRef.current[conversationId] ?? [];
                        const regEntry = registry.find((entry) => entry.id === id);
                        if (regEntry && (regEntry.status === 'stopped' || regEntry.status === 'failed' || regEntry.status === 'done')) {
                            return false;
                        }
                        return true;
                    });
                // ⏳🔴 THE NEXT-TURN GATE (turn/nextTurnGate.ts — read its doc for
                // the 2026-10-15 incident this closes). The holds above cover the
                // orchestrator and still-RUNNING background work; they cannot see
                // the wake effect, which fires in THIS window: this turn's runsRef
                // entry was already deleted, the completed task bumped the wake
                // tick above, and the effect may have already claimed the
                // conversation and injected its hidden wake turn. Two turns on one
                // conversation each REPLACE `messages` from their own snapshot, so
                // the later write erases the other's user turn — the queued message
                // vanished while its work ran invisibly. The gate makes a start
                // legal ONLY when nothing is live and no start is claimed, and an
                // undelivered completion ALWAYS goes first: the queued message then
                // drains when that wake turn ends, with the interruption in its
                // context — the engine's designed wait-for-background order ("it
                // also holds user-queued messages until the wake turn drains them").
                const nextTurn = planNextTurn({
                    hasLiveRun: runsRef.current.has(conversationId),
                    wakeClaimed: wakeInFlightRef.current.has(conversationId),
                    drainClaimed: drainInFlightRef.current.has(conversationId),
                    wakePending:
                        backgroundTasksRef.current.pendingNotifications().some((task) => task.conversationId === conversationId) ||
                        monitorsRef.current.pendingNotifications().some((monitor) => monitor.conversationId === conversationId),
                    hasQueuedMessages: (queue?.length ?? 0) > 0,
                });
                if (queue && queue.length > 0 && nextTurn === 'drain' && !waitingOnSubagents && !resumingSubagents && !waitingOnBackground) {
                    // Claim the next-turn slot BEFORE the (async) turn start: the
                    // wake effect's guard reads runsRef + this claim, so a
                    // completion landing in the registration window can no longer
                    // inject a rival turn. Released at registration (runTurn).
                    drainInFlightRef.current.add(conversationId);
                    queuedRef.current = { ...queuedRef.current, [conversationId]: [] };
                    setQueuedById((prev) => ({ ...prev, [conversationId]: [] }));
                    const convo = conversationsRef.current.find((entry) => entry.id === conversationId);
                    const combinedContent = queue.map((msg) => msg.content).filter(Boolean).join('\n\n');
                    const combinedImages = queue.flatMap((msg) => msg.images ?? []);
                    // 🔇 A queue of ONLY engine-hidden signals drains as a hidden
                    // follow-up turn (no user bubble). Mixed with a real user
                    // message, the turn renders normally (the user's message is
                    // visible anyway).
                    const allHidden = queue.every((msg) => msg.hidden === true);
                    const drainTurn = runTurnRef.current?.(
                        conversationId,
                        convo?.messages ?? [],
                        combinedContent,
                        allHidden ? { hiddenUserMessage: true } : undefined,
                        combinedImages.length > 0 ? combinedImages : undefined,
                    );
                    if (drainTurn) {
                        // 🔴 Never leave the claim behind: a rejected drain turn may
                        // never have registered, and a stale claim would block the
                        // wake effect AND every later send (both queue behind it).
                        void drainTurn.catch((error: unknown) => {
                            drainInFlightRef.current.delete(conversationId);
                            console.error('[chatoss] queued-message drain turn failed', error);
                        });
                    } else {
                        drainInFlightRef.current.delete(conversationId);
                    }
                }
            }
        },
        [
            chat.modelName,
            chat.models,
            chat.cloudModels,
            chat.cloudCapabilityModels,
            chat.systemPrompt,
            chat.webSearchEnabled,
            chat.webSearchAvailable,
            compactConversation,
            streamAssistantReply,
            updateConversation,
            setRunStatus,
            markUnread,
        ],
    );
    // Publish the latest runTurn on the ref declared above the turn loop. Read by an
    // earlier turn's finally (to drain the queued-message queue), by the worktree
    // sub-hook's Merge agent, by startProposedTask, and by the orchestrator's
    // auto-resume — none of which may capture runTurn directly (stale closure).
    runTurnRef.current = runTurn;

    const send = useCallback(
        async (raw: string, images?: string[]) => {
            const content = raw.trim();
            if (!content && !images?.length) return;
            if (activeConversation && runStatusById[activeConversation.id] === 'awaiting') {
                const handle = runsRef.current.get(activeConversation.id);
                if (handle?.answer) {
                    // The user typed a free-text reply to an in-chat question — an
                    // ask_question pill prompt OR a publish_app Publish/Cancel card —
                    // instead of tapping a pill. Resolving the paused turn with the raw
                    // text used to cause two bugs at once: the typed text reached the
                    // model ONLY as the paused turn's tool result (so it never rendered
                    // as a user message in the transcript), and the paused turn kept
                    // going (the ask_question/publish_app non-null path returns 'next',
                    // not 'endTurn'), so the paused assistant message stayed live with
                    // its Plan checklist (update_plan) and question card stuck on it.
                    //
                    // Mirror how a brand-new send renders: end the paused turn cleanly
                    // (resolve its pending answer as null — the ask_question/publish_app
                    // null path returns endTurn and clears the card), then let THIS
                    // message fall through to the queue path below. runsRef still holds
                    // the entry until the turn's finally runs, so the message is queued
                    // and drained into a FRESH turn once the current one ends — that
                    // fresh turn appends a normal user bubble + a new assistant reply
                    // underneath, exactly like any other send. Before resolving, also
                    // wipe the pending card AND the live `plan` checklist on the paused
                    // assistant message: the handler's null path clears the card but does
                    // NOT touch `message.plan`, so the Plan section would otherwise
                    // linger on the now-finished message.
                    //
                    // A command-approval pause is EXCLUDED from this. Its decline path
                    // returns 'next' (not endTurn), and the user's typed text already
                    // shows in the transcript via the "⚙ run_command — declined by
                    // user" gear line + tool result, so resolving with the text is the
                    // correct behaviour there. Ending that turn would needlessly stall
                    // the queued message behind the model's reaction to a bare denial.
                    const lastAssistant = [...activeConversation.messages]
                        .reverse()
                        .find((m) => m.role === 'assistant');
                    const isCommandApproval = !!lastAssistant?.pendingCommand;
                    if (!isCommandApproval) {
                        if (lastAssistant) {
                            patchMessage(activeConversation.id, lastAssistant.id, {
                                pendingQuestion: undefined,
                                questionOptions: undefined,
                                pendingPublish: undefined,
                                pendingStorePublish: undefined,
                                pendingPrReview: undefined,
                                pendingCommand: undefined,
                                pendingCommandRisk: undefined,
                                plan: undefined,
                            });
                        }
                        // End the paused turn (the ask_question/publish_app null path
                        // returns endTurn). Do NOT return — fall through to the queue
                        // path below so this text becomes a fresh user turn once the
                        // paused turn's finally drains the queue.
                        handle.answer(null);
                    } else {
                        // Command approval: keep the existing behaviour (the typed text
                        // reaches the model as the denial's instruction and shows in the
                        // gear line).
                        handle.answer(content);
                        return;
                    }
                }
                // 🔴 A SPAWN PICKER CARD is up and the user typed instead of using
                // it (Orchestrate's sub-agent model picker, Launch's terminal-agent
                // setup). Those cards resolve `answerSpawn`/`answerTerminalSpawn`,
                // NOT `answer`, so the branch above does not fire — and the message
                // then queued behind a turn that was parked FOREVER on a card the
                // user had just decided not to answer. Treat it exactly like the
                // ask_question case: clear the card, cancel the paused spawn (both
                // cancel paths return 'endTurn', so the turn really does end), and
                // let the typed text fall through to the queue below, where the
                // turn's finally drains it into a fresh user turn.
                else if (handle?.answerSpawn || handle?.answerTerminalSpawn) {
                    const lastAssistant = [...activeConversation.messages]
                        .reverse()
                        .find((m) => m.role === 'assistant');
                    if (lastAssistant) {
                        patchMessage(activeConversation.id, lastAssistant.id, {
                            pendingSubagentSpawn: undefined,
                            pendingTerminalSpawn: undefined,
                            plan: undefined,
                        });
                    }
                    handle.answerSpawn?.(null);
                    handle.answerTerminalSpawn?.(null);
                }
                // 'awaiting' but no live answer handler (a stale status mid-teardown,
                // e.g. right after Stop resolved the pending question): fall through
                // to the normal send/queue paths below. The old unconditional return
                // swallowed the message entirely — composer cleared, nothing sent.
            }
            // Already running → queue it; the turn's finally drains the queue in order.
            // ⏳🔴 A CLAIMED START counts as running here (wakeInFlightRef /
            // drainInFlightRef — see their declarations): its runTurn is about to
            // begin from a history snapshot taken before this message, and runTurn
            // REPLACES the transcript — racing it is the exact "message replaced
            // by a background task response" incident. Queued, it drains the
            // moment that turn ends.
            if (
                activeConversation &&
                (runsRef.current.has(activeConversation.id) ||
                    wakeInFlightRef.current.has(activeConversation.id) ||
                    drainInFlightRef.current.has(activeConversation.id))
            ) {
                const entry: QueuedMessage = { id: createId(), content, images };
                const convoId = activeConversation.id;
                queuedRef.current = {
                    ...queuedRef.current,
                    [convoId]: [...(queuedRef.current[convoId] ?? []), entry],
                };
                setQueuedById((prev) => ({ ...prev, [convoId]: [...(prev[convoId] ?? []), entry] }));
                return;
            }

            let conversation = activeConversation;
            if (!conversation) {
                conversation = createConversation();
                setConversations((prev) => [conversation as CodeConversation, ...prev]);
                setActiveConversationId(conversation.id);
            }
            // 🔴 CLAIM THE START BEFORE WAITING FOR THE HISTORY. This await can now be LONG:
            // the chat on screen is a tail preview while its full read is still in flight, so a
            // send in that window used to sit here with nothing claimed — the queue check above
            // saw an idle chat, a SECOND send passed it too, and two runTurns started on one
            // conversation (each REPLACES the other's messages: the first prompt vanished from
            // the screen and from disk). The claim makes every other starter queue behind this
            // one, exactly like a wake or a queue drain; runTurn releases it the moment it
            // registers in runsRef (and every exit before that must release it too).
            drainInFlightRef.current.add(conversation.id);
            let history: ChatMessage[];
            try {
                // The active chat is normally hydrated by the activation effect; this
                // await is the backstop so a turn can never build history off a stub
                // (runTurn REPLACES messages with history + the new turn — an empty
                // stub history would wipe the stored transcript on the next save).
                history = await ensureLoaded(conversation.id);
            } catch (error) {
                drainInFlightRef.current.delete(conversation.id);
                throw error;
            }
            // The read FAILED and the chat is known to hold messages: it is still an unloaded stub,
            // and a turn built on its empty history would answer WITHOUT ANY CONTEXT. Don't start
            // one. (The panes already refuse to submit while a chat's history is pending, so this is
            // the backstop for a programmatic caller — nothing was written, nothing was lost.)
            if (loadFailedRef.current.has(conversation.id)) {
                drainInFlightRef.current.delete(conversation.id);
                console.error(`[chatoss] send: the history of ${conversation.id} could not be read — not starting a turn on an empty history.`);
                return;
            }
            // 🎼 If the orchestrator was PARKED waiting on sub-agents (its runTurn
            // finally deleted the runsRef entry but kept status 'running' so the
            // auto-resume effect could re-enter), this send starts an INTERMISSION
            // turn: a fresh turn on the same conversation while the sub-agents keep
            // running. Clear the "Waiting for sub-agents…" indicator now — the new
            // turn shows its own "Working…" indicator — but KEEP pendingSubagentsRef
            // so runTurn's finally can re-arm the auto-resume when the intermission
            // ends (sub-agents still running → re-park; all done → fire the resume).
            if (pendingSubagentsRef.current[conversation.id]?.length > 0) {
                setWaitingForSubagents(null);
            }
            // Product analytics: first user action of the day (once/day, silent).
            trackAppUsed('code_task_run');
            await runTurn(conversation.id, history, content, undefined, images);
        },
        [activeConversation, createConversation, ensureLoaded, patchMessage, runStatusById, runTurn],
    );

    // 🎼 ORCHESTRATE ROLLBACK: compute the sub-agents (and whether any have worktrees)
    // that belong to the timeline being discarded when restarting from `messageId`.
    // Used both by the pane's confirmation modal and by editMessage's actual cleanup.
    const getSubagentRollbackPreview = useCallback(
        async (messageId: string): Promise<{ subagents: { id: string; task: string; worktree: boolean; branch: string | null }[]; hasWorktree: boolean }> => {
            if (!activeConversation || activeConversation.mode !== 'orchestrate') {
                return { subagents: [], hasWorktree: false };
            }
            const messages = await ensureLoaded(activeConversation.id);
            const index = messages.findIndex((message) => message.id === messageId);
            if (index < 0) return { subagents: [], hasWorktree: false };
            const cutoff = messages[index]?.timestamp ?? 0;
            const orchId = activeConversation.id;
            const subs = conversationsRef.current.filter(
                (c) => c.orchestratorId === orchId && c.createdAt >= cutoff,
            );
            const subagents = subs.map((c) => ({
                id: c.id,
                task: c.orchestratorTask ?? c.title ?? 'sub-agent',
                worktree: Boolean(c.worktreePath),
                branch: c.worktreeBranch ?? null,
            }));
            return { subagents, hasWorktree: subagents.some((s) => s.worktree) };
        },
        [activeConversation, ensureLoaded],
    );

    const editMessage = useCallback(
        async (messageId: string, raw: string, options?: TurnOptions, images?: string[]) => {
            const content = raw.trim();
            if ((!content && !images?.length) || !activeConversation || runsRef.current.has(activeConversation.id))
                return;
            // Editing targets a rendered message, so the chat is hydrated — but the
            // await keeps the fileChanges rewind + history slice safe regardless.
            const messages = await ensureLoaded(activeConversation.id);
            const index = messages.findIndex((message) => message.id === messageId);
            if (index < 0) return;

            // Rewind the project to this point in time: undo every file change the
            // agent recorded on the turns being discarded (everything from the edited
            // message onward). Per file, the EARLIEST record wins — its `before` is the
            // content as of this message. Created files are deleted; edits restored.
            // The pane has already shown the confirmation modal before calling this
            // (see CodeChatPane.submitEdit) — by here the user has agreed.
            const earliest = new Map<string, { kind: 'add' | 'modify'; before: string | null }>();
            for (const message of messages.slice(index)) {
                for (const change of message.fileChanges ?? []) {
                    if (!earliest.has(change.path)) earliest.set(change.path, change);
                }
            }
            if (earliest.size > 0) {
                // The restores target the directory the agent ACTUALLY worked in:
                // the chat's own worktree when it has one, else the main project
                // root. This MUST mirror runTurn's root pick — the recorded change
                // paths are absolute, rooted at the worktree when the turn ran
                // there — so a rollback that re-points at the main checkout would
                // revert the wrong tree (or miss the worktree files entirely).
                // Root-explicit per call (like the executor's file ops) so a
                // different open folder or a mid-flight switch can't misroute them;
                // the managed-root push + legacy calls remain only for a chat with
                // no project of its own.
                const rollbackRoot = workingRootOf(activeConversation) ?? codeRef.current.projectRoot;
                await setDesktopProjectRoot(rollbackRoot).catch(() => {});
                for (const [path, change] of earliest) {
                    try {
                        if (change.kind === 'add') {
                            await (rollbackRoot ? deleteFileInProject(rollbackRoot, path) : deleteFile(path));
                        } else if (change.before !== null) {
                            await (rollbackRoot ? writeFileInProject(rollbackRoot, path, change.before) : writeFile(path, change.before));
                        }
                        // before === null → snapshot was too large to keep; skip.
                    } catch (err) {
                        // Best-effort: a file the user has since deleted/moved shouldn't
                        // block the resend. The turn's tools will see the real state.
                        console.error(`Edit rollback: could not revert ${path}`, err);
                    }
                }
                void codeRef.current.reloadOpenFile();
            }

            // 🎼 Orchestrate rollback: stop + tear down any sub-agents spawned by
            // the turns being discarded (everything from `index` onward). Just like
            // the file-changes rewind above undoes the agent's code edits, this
            // undoes its sub-agent spawns — so starting over from an earlier message
            // leaves NO leftover sub-agents. A sub-agent belongs to a discarded turn
            // when its orchestratorId is this chat AND it was created at/after the
            // first discarded message's timestamp. We stop a running sub-agent's
            // turn (abort its run), remove its worktree, delete its conversation, and
            // drop it from the orchestratorSubagents registry.
            if (activeConversation.mode === 'orchestrate') {
                const orchId = activeConversation.id;
                const { subagents: discardedPreview } = await getSubagentRollbackPreview(messageId);
                const discardedIds = new Set(discardedPreview.map((s) => s.id));
                const discardedSubs = conversationsRef.current.filter((c) => discardedIds.has(c.id));
                if (discardedSubs.length > 0 || (orchestratorSubagentsRef.current[orchId]?.length ?? 0) > 0) {
                    // Abort any still-running sub-agent turns (same primitive as stop()).
                    for (const subId of discardedIds) {
                        const run = runsRef.current.get(subId);
                        run?.answer?.(null);
                        run?.abort.abort();
                        // Ensure the run status is cleared immediately so the UI stops
                        // showing the orchestrator/sub-agent as running.
                        setRunStatus(subId, null);
                    }
                    // Remove each sub-agent's worktree (force — we're discarding it)
                    // and its git branch, then drop the conversation. Best-effort: a
                    // dirty worktree that refuses removal is left on disk.
                    for (const sub of discardedSubs) {
                        if (sub.worktreePath && sub.projectRoot && hasDesktopBridge()) {
                            try {
                                await gitWorktreeRemove(sub.worktreePath, true, sub.projectRoot);
                            } catch {
                                /* dirty tree / git error — leave on disk, non-fatal */
                            }
                            if (sub.worktreeBranch) {
                                try {
                                    await gitDeleteBranch(sub.worktreeBranch, sub.projectRoot);
                                } catch {
                                    /* branch checked out elsewhere or gone — non-fatal */
                                }
                            }
                        }
                    }
                    // Drop the discarded sub-agent conversations.
                    setConversations((prev) => prev.filter((c) => !discardedIds.has(c.id)));
                    // Rebuild the orchestratorSubagents registry for this orchestrator so
                    // it only contains sub-agents whose conversations still exist AND
                    // were created before the cutoff. This clears finished sub-agents
                    // that otherwise persist in the bar after a restart, plus any stale
                    // registry-only orphan nodes.
                    setOrchestratorSubagents((prev) => {
                        const list = prev[orchId] ?? [];
                        const kept = list.filter(
                            (entry) =>
                                !discardedIds.has(entry.id) &&
                                conversationsRef.current.some((c) => c.id === entry.id && c.orchestratorId === orchId),
                        );
                        return kept.length === list.length ? prev : { ...prev, [orchId]: kept };
                    });
                    // Clear the selection if the viewed sub-agent was rolled back.
                    if (selectedSubagentId && discardedIds.has(selectedSubagentId)) {
                        setSelectedSubagentId(null);
                    }
                }
            }

            const history = messages.slice(0, index);
            await runTurn(activeConversation.id, history, content, options, images);
        },
        [activeConversation, ensureLoaded, getSubagentRollbackPreview, runTurn, setOrchestratorSubagents, setRunStatus, setSelectedSubagentId, selectedSubagentId],
    );

    const stop = useCallback((id?: string) => {
        const target = (typeof id === 'string' ? id : undefined) ?? activeIdRef.current;
        if (!target) return;
        // Stop ends the current turn but PRESERVES any messages the user queued while
        // it ran — the turn's finally drains them all at once as a single combined
        // turn, so a message the user typed and submitted isn't silently dropped just
        // because they also hit Stop. (Clearing the queue here used to make queued
        // messages vanish on Stop instead of showing in the conversation.)
        const run = runsRef.current.get(target);
        run?.answer?.(null);
        run?.answerSpawn?.(null);
        run?.answerTerminalSpawn?.(null);
        run?.abort.abort();
        // ⏳🔴 STOP MUST BE FINAL — the wake-suppression set (2026-09-09 fix).
        // Two confirmed bugs made Stop non-final for a conversation that was
        // waiting on background work:
        //   (1) The live-run branch only aborted the turn. runTurn's finally
        //       then hit the WAIT-FOR-BACKGROUND hold (background tasks or
        //       monitors still running ⇒ status stays 'running'), so the
        //       sidebar kept the working dot and the composer kept the Stop
        //       button — and when the task finished, the wake effect injected
        //       a fresh turn, RE-OPENING a conversation the user had stopped
        //       ("it looks like you automatically started again after i
        //       stopped you").
        //   (2) The no-live-run branch consumed notifications for FINISHED
        //       tasks only — a still-running task completing later re-opened
        //       the chat the same way, and could also fire INTO the
        //       registration window (a wake turn mid-ensureLoaded has no
        //       runsRef entry yet, so Stop looked idle while a turn was
        //       already incoming).
        // The fix: Stop suppresses EVERY future durable wake for this
        // conversation until the user sends again (runTurn lifts the
        // suppression on a user-initiated turn). Pending notifications are
        // consumed NOW so they can never fire, the held status is cleared so
        // the dot/composer go idle, and the wake effect drops late
        // completions the same way. The work itself keeps running by design —
        // its row stays in the Background work container (where the user can
        // still kill it) and the agent can pick the result up with
        // check_background_task on the next user-initiated turn.
        stoppedWakesRef.current.add(target);
        for (const task of backgroundTasksRef.current.listForConversation(target)) {
            backgroundTasksRef.current.markNotified(task.taskId);
        }
        for (const monitor of monitorsRef.current.listForConversation(target)) {
            monitorsRef.current.markNotified(monitor.id);
        }
        if (!run) {
            setRunStatus(target, null);
        }
        // The live-run case: the turn's finally will see the suppression and
        // skip the wait-for-background hold (see the waitingOnBackground
        // computation), so the status clears when the aborted turn lands. If
        // the abort races a turn that never lands (the registration window),
        // clear it here too — idempotent either way.
        else if (!runStatusByIdRef.current[target]) {
            setRunStatus(target, null);
        }
        // 🎼 Clear any "Waiting for sub-agents…" state so the indicator disappears
        // when the user stops the orchestrator mid-wait.
        if (pendingSubagentsRef.current[target]) {
            pendingSubagentsRef.current = { ...pendingSubagentsRef.current, [target]: [] };
            setWaitingForSubagents(null);
        }
        // …and end the DURABLE wait with it. Stop is final: a record left behind would
        // have the next boot "recover" a batch the user deliberately abandoned.
        clearSubagentWait(target);
    }, [clearSubagentWait]);

    // Self-heal orphaned run status. A live run always has a `runsRef` entry (set
    // in runTurn before the first await, deleted in its finally). The ONE legitimate
    // "status with no runsRef" is an orchestrator paused in "waiting for sub-agents"
    // (its runTurn finally deleted the entry but deliberately kept status 'awaiting'
    // so the auto-resume effect can re-enter) — exclude that. Everything else with a
    // runStatusById entry but no runsRef entry is a LEAK: the run ended without
    // clearing its status, so isStreaming stays true (Send disabled) and Stop is a
    // no-op (runsRef.get → undefined). This happens when the CodeChatPane unmounts
    // mid-run (view switch to the Worktrees page) and the turn's teardown races with
    // the unmount; without this, only a full app reload clears it (runStatusById is
    // in-memory). Called on chat-pane re-mount from CodeSection.
    const reconcileRunStatus = useCallback(() => {
        const waitingOrchestratorId = waitingForSubagents?.orchestratorId ?? null;
        for (const id of Object.keys(runStatusByIdRef.current)) {
            if (runsRef.current.has(id)) continue; // genuinely live run
            // Legitimate orchestrator "waiting for sub-agents": keep its 'awaiting'.
            if (
                id === waitingOrchestratorId &&
                (pendingSubagentsRef.current[id]?.length ?? 0) > 0
            ) {
                continue;
            }
            // 🎼 Equally legitimate: an orchestrator mid-AUTO-RESUME. The resume
            // IIFE cleared the pending list before it started, so the check above
            // no longer protects it — and it has no runsRef entry either (the
            // parked turn's finally deleted it), so a re-mount during the merges
            // or the verify gate used to clear its 'running' and make the whole
            // progress indicator vanish for minutes. Read from the ref so this
            // stays out of the dep array.
            if (resumePhaseRef.current?.orchestratorId === id) continue;
            // ⏳ Equally legitimate: a turn that ended while its background
            // tasks/monitors are still running (the wait-for-background hold in
            // runTurn's finally). The wake effect resumes it when they finish —
            // a pane re-mount must not clear the waiting status. A STOPPED
            // conversation does NOT get this pass: Stop is final (see the
            // stoppedWakesRef note), so its hold is already lifted and a
            // re-mount must clear any residue.
            if (
                !stoppedWakesRef.current.has(id) &&
                (backgroundTasksRef.current.hasRunningForConversation(id) ||
                    monitorsRef.current.hasRunningForConversation(id))
            ) {
                continue;
            }
            setRunStatus(id, null);
        }
    }, [waitingForSubagents, setRunStatus]);

    // Remove a single queued message (the × on a queued chip). Scans all conversations
    // since the id is unique; keeps the ref in sync for the next drain.
    const cancelQueued = useCallback((queuedId: string) => {
        setQueuedById((prev) => {
            const next: Record<string, QueuedMessage[]> = {};
            for (const [convoId, list] of Object.entries(prev)) {
                next[convoId] = list.filter((message) => message.id !== queuedId);
            }
            queuedRef.current = next;
            return next;
        });
    }, []);

    // Jump a queued message to the front: abort the current AI response (the same
    // mechanism as Stop — AbortController.abort()) and immediately send THIS queued
    // message as the next user turn. The ENTIRE queue for that conversation is
    // cleared: this is a deliberate redirect (the user wants THIS message now), not a
    // natural turn finish, so the other queued messages are discarded instead of
    // waiting behind the new turn. Clearing the whole queue also closes a
    // concurrency race — if "after" messages stayed queued, the aborted turn's
    // `finally` (which runs when control yields after our abort()) would drain them
    // into a THIRD concurrent turn racing the one we're about to start. Scans all
    // conversations because the id is unique (like cancelQueued).
    const sendQueuedNow = useCallback(
        async (queuedId: string) => {
            // Locate the queued message + the conversation it belongs to in one pass.
            let targetConvoId: string | null = null;
            let targetMessage: QueuedMessage | null = null;
            for (const [convoId, list] of Object.entries(queuedRef.current)) {
                const index = list.findIndex((message) => message.id === queuedId);
                if (index >= 0) {
                    targetConvoId = convoId;
                    targetMessage = list[index];
                    break;
                }
            }
            if (!targetConvoId || !targetMessage) return;

            // ⏳🔴 CLAIM THE NEXT-TURN SLOT FIRST — before any abort, any await, any
            // turn start (owner report, 2026-11-19; the same class as the 2026-10-15
            // incident in turn/nextTurnGate.ts). A redirect is the THIRD turn starter,
            // and until this claim existed it was INVISIBLE to the durable-wake effect,
            // which guards on `runsRef || wakeInFlightRef || drainInFlightRef` only.
            //
            // The failure, reproduced end-to-end: a background command finished at the
            // same moment the user clicked the queued chip's ↑. This function aborted
            // the turn, cleared the queue and suspended on `ensureLoaded`; in that
            // window runsRef was already empty and no claim was held, so the wake effect
            // fired. Its hidden turn hydrated from `conversationsRef` — which still held
            // the PRE-redirect transcript (the ref lags state by a render) — and runTurn
            // REPLACES `messages` with its snapshot. The wake's write therefore ERASED
            // the interrupting user message, and the redirect's own reply was dropped
            // ("patchMessage: … this turn's output is being dropped"); the agent carried
            // on with the previous task, its context looking as if it had been compacted.
            //
            // With the claim, the wake effect skips this conversation and the completion
            // is delivered when THIS turn ends (the turn's finally re-bumps the wake
            // tick), exactly the designed order. runTurn releases the claim the moment
            // its own controller registers in runsRef, so from then on runsRef is the
            // guard again — and every exit before that release must delete it (see the
            // catch blocks below), or the conversation would deadlock.
            drainInFlightRef.current.add(targetConvoId);

            // Abort the current turn for that conversation — mirrors `stop`, so the
            // in-flight AI response is interrupted the same way the Stop button
            // interrupts it. We preserve any pending "answer" handler resolution
            // (null) so an awaiting-question state doesn't dangle.
            const run = runsRef.current.get(targetConvoId);
            // 🔴 Pre-claim the running state for the redirect so the UI does NOT
            // flip to idle through the handoff. The aborted turn's `finally` fires
            // once control yields after abort() and would otherwise clear the run
            // status to null — the "Working…" indicator disappears and the
            // composer's send button reverts from Stop to idle, even though a new
            // turn is about to start on this exact message. Mark the conversation
            // as redirecting (the old turn's finally checks this and leaves the
            // status alone) and set 'running' NOW so the indicator + Stop button
            // stay visible through the gap. runTurn clears the marker once it has
            // set its OWN controller, so it only spans the handoff; the status
            // then only goes idle when the NEW turn actually finishes.
            redirectingRef.current.add(targetConvoId);
            setRunStatus(targetConvoId, 'running');
            run?.answer?.(null);
            run?.answerSpawn?.(null);
            run?.answerTerminalSpawn?.(null);
            run?.abort.abort();
            // Clear a "Waiting for sub-agents…" indicator if one is parked on this
            // conversation, mirroring stop's cleanup.
            if (pendingSubagentsRef.current[targetConvoId]) {
                pendingSubagentsRef.current = {
                    ...pendingSubagentsRef.current,
                    [targetConvoId]: [],
                };
                setWaitingForSubagents(null);
            }
            // The jumped message ends the wait for good (it abandons the parked turn), so
            // the durable record goes too — see stop().
            clearSubagentWait(targetConvoId);

            // Remove the ENTIRE queue for this conversation — the jumped message is
            // being sent NOW (it interrupts the current turn and jumps to the front),
            // so everything else queued behind it is discarded: it was queued to run
            // after THIS turn's natural finish, but this is a deliberate redirect, not
            // a natural finish. This ALSO closes a concurrency race: if any "after"
            // messages stayed queued, the aborted turn's `finally` (which runs when
            // control yields after our `abort()`) would drain them into a THIRD
            // concurrent turn racing the one we're about to start. Clearing the whole
            // queue makes that finally drain an empty queue → no third turn.
            setQueuedById((prev) => {
                const next = { ...prev, [targetConvoId]: [] };
                queuedRef.current = next;
                return next;
            });

            // Send the queued message immediately as the next user turn. This mirrors
            // the normal send path: ensure the conversation is loaded (so history is
            // real, not a stub) then run a fresh turn with the queued content + images.
            let history: ChatMessage[];
            try {
                history = await ensureLoaded(targetConvoId);
            } catch (error) {
                // The turn never starts — release everything this redirect claimed so a
                // later send / wake / drain is not queued behind a start that never was.
                drainInFlightRef.current.delete(targetConvoId);
                redirectingRef.current.delete(targetConvoId);
                setRunStatus(targetConvoId, null);
                throw error;
            }
            trackAppUsed('code_task_run');
            try {
                await runTurn(targetConvoId, history, targetMessage.content, undefined, targetMessage.images);
            } catch (error) {
                // A rejected start that never registered would otherwise hold the claim
                // forever (every later send queues behind it). runTurn releases at
                // registration and on its `!convo` bail, so this is the last exit.
                drainInFlightRef.current.delete(targetConvoId);
                redirectingRef.current.delete(targetConvoId);
                console.error('[chatoss] queued-message redirect turn failed', error);
            }
            // 🔴 A turn that returned WITHOUT registering leaves the redirect marker
            // set (the only such exit is runTurn's worktree-conflict deferral, which
            // hands the turn to `pendingTurnRef`). Clear the pre-claimed run state so
            // the chat is never left on a "Working…" indicator — and a claim nobody
            // will release — while the conflict card is up. On every normal path the
            // marker was deleted at registration long before this line.
            if (redirectingRef.current.has(targetConvoId)) {
                redirectingRef.current.delete(targetConvoId);
                drainInFlightRef.current.delete(targetConvoId);
                setRunStatus(targetConvoId, null);
            }
        },
        [ensureLoaded, runTurn, setRunStatus, clearSubagentWait],
    );

    // Add a follow-up-task chip. Shared by the agent's propose_task tool AND the
    // user-facing "+ New task" affordance (CodeSection) — same shape, same
    // title+project de-dupe, so a chip reads identically regardless of who made it.
    const proposeTask = useCallback(
        (
            title: string,
            description: string,
            projectRoot: string | null,
            boardId?: string | null,
            worktree?: boolean,
            navigate?: boolean,
        ) => {
            const trimmedTitle = title.trim();
            const trimmedDescription = description.trim();
            if (!trimmedTitle && !trimmedDescription) return;
            // 🔴 A chip's projectRoot must be the PROJECT (main checkout), never a
            // worktree folder. resolveProjectRoot is a no-op for a normal root and
            // walks a ".chatoss/worktrees/…" path back to its main checkout, so a
            // worktree-path projectRoot (which would vanish on merge and let Start
            // build a bogus sibling project) can never be stored on a chip —
            // regardless of which caller (agent propose_task or the "+ New task"
            // popover) supplied it.
            const resolvedProjectRoot = resolveProjectRoot(projectRoot);
            // Default the chip's model to the active conversation's model (what the
            // user is working with) and its effort to the user's Settings "Default
            // effort level" — the same rule as the terminal / sub-agent spawn cards
            // (see defaultSpawnEffort): the Settings default wins over the model's
            // own thinkDefault, which is 'medium' for nearly every thinking model.
            // 🔴 Using that model default as the primary made every chip say "medium"
            // even with Settings set to Max (backlog card, 2026-09-15). The user can
            // still change both on the chip before starting.
            const activeModelInfo = chat.models.find((m) => m.name === activeModel);
            const isCloud = isCloudModelName(activeModel);
            const thinkingSupported = (activeModelInfo?.capabilities?.includes('thinking') ?? false) || isCloud || isCustomModelName(activeModel);
            const defaultEffort: ThinkLevel | undefined = thinkingSupported
                ? defaultSpawnEffort(chat.defaultEffort, activeModelInfo?.thinkDefault, effortLevels)
                : undefined;
            const proposed: ProposedTask = {
                id: createId(),
                title: trimmedTitle || trimmedDescription.slice(0, 60),
                description: trimmedDescription || trimmedTitle,
                projectRoot: resolvedProjectRoot,
                boardId: boardId ?? null,
                model: activeModel,
                thinkLevel: defaultEffort,
                // Default to running in a worktree (true) unless explicitly disabled.
                // The propose_task tool and the New Task popover both default here.
                worktree: worktree ?? true,
                // Default to NOT navigating (false): a propose_task Start runs as a
                // background conversation so it never pulls the user out of their
                // current chat. The user-authored "+ New task" path passes navigate:true
                // so starting there DOES jump into the new chat.
                navigate: navigate ?? false,
            };
            setProposedTasks((prev) =>
                prev.some(
                    (task) =>
                        task.title.toLowerCase() === proposed.title.toLowerCase() && task.projectRoot === proposed.projectRoot,
                )
                    ? prev
                    : [...prev, proposed],
            );
        },
        [chat.models, activeModel, effortLevels, chat.defaultEffort],
    );
    // Keep the propose_task tool's ref pointed at the latest callback (see the ref's
    // declaration above for why the tool can't just close over `proposeTask`).
    proposeTaskRef.current = proposeTask;

    const dismissProposedTask = useCallback((id: string) => {
        setProposedTasks((prev) => prev.filter((task) => task.id !== id));
    }, []);

    // Update a proposed task's model/effort/worktree selection from the chip's
    // inline controls.
    const updateProposedTask = useCallback(
        (id: string, patch: Partial<Pick<ProposedTask, 'model' | 'thinkLevel' | 'worktree'>>) => {
            setProposedTasks((prev) => prev.map((task) => (task.id === id ? { ...task, ...patch } : task)));
        },
        [],
    );


    // "Start" on a proposed-task chip: open its project (if different), start a FRESH
    // chat bound to it, attach any requested Kanban board, and run a turn seeded with
    // the task description. The runTurn is deferred a tick so openProject's state (and
    // the codeRef / Rust-root effects) flush first — runTurn reads the open project from
    // codeRef, so the seeded turn acts on the task's folder, not the previously-open one.
    const startProposedTask = useCallback(
        (id: string) => {
            const task = proposedTasks.find((entry) => entry.id === id);
            if (!task) return;
            setProposedTasks((prev) => prev.filter((entry) => entry.id !== id));
            // 🔴 Staleness guard: a chip made from a WORKTREE chat (before the
            // propose_task fix, or from a worktree that has since been merged/
            // removed) may carry a projectRoot that is itself a worktree FOLDER
            // (…/.chatoss/worktrees/<name>) — an ephemeral path that disappears
            // on merge. Starting a chat bound to that dead path would later let
            // createWorktree build a worktree-of-a-worktree off it, surfacing a
            // bogus sibling "project". A task belongs to the PROJECT (the main
            // checkout), so when the stored path is under .chatoss/worktrees/,
            // walk up to the repo's main checkout (the dir that CONTAINS the
            // .chatoss/worktrees/ tree). The math is pure; createWorktree's own
            // worktree-of-worktree guard is the final backstop for any path that
            // still doesn't exist.
            let taskProject = task.projectRoot;
            if (taskProject) {
                const resolved = resolveProjectRoot(taskProject);
                if (resolved !== taskProject) taskProject = resolved;
            }
            // navigate defaults to FALSE (a propose_task Start runs as a background
            // conversation so it never yanks the user out of their current chat).
            // Only switch the open project / select the new chat when the caller
            // asked for it (the user-authored "+ New task" path passes navigate:true).
            const navigate = task.navigate === true;
            if (navigate && taskProject && taskProject !== codeRef.current.projectRoot) {
                codeRef.current.openProject(taskProject);
            }
            const conversation = createConversation(taskProject);
            // Seed the board attachment up front so the fresh chat can use board tools
            // immediately (attachBoard targets the active conversation, which isn't this
            // new one until the state flushes — so set it directly on the conversation).
            // Also stamp the user's model + effort choice from the chip's selectors so
            // the seeded turn runs with them instead of the app-wide default.
            const seeded: CodeConversation = {
                ...conversation,
                ...(task.boardId && kanbanRef.current.boards.some((board) => board.id === task.boardId)
                    ? { attachedBoardIds: [task.boardId] }
                    : {}),
                ...(task.model ? { model: task.model } : {}),
                ...(task.thinkLevel ? { thinkLevel: task.thinkLevel } : {}),
            };
            setConversations((prev) => [seeded, ...prev]);
            if (navigate) setActiveConversationId(seeded.id);
            // 🔴 Seed the ref SYNCHRONOUSLY (same tick) so createWorktree(seeded.id)
            // below can find the new conversation. conversationsRef.current is otherwise
            // only refreshed inside a useEffect that runs AFTER render commits — so at
            // this instant the ref still holds the OLD list without `seeded`, and
            // createWorktree's lookup-by-id misses, returns { ok:false }, and the task
            // silently falls back to running in the main checkout instead of a worktree
            // (the "worktree toggle was on but the task ran on main" bug). The useEffect
            // will later set the ref to the same value, so this is consistent, not racy.
            conversationsRef.current = [seeded, ...conversationsRef.current];
            // When the task opts into a worktree (the default), create one for the
            // fresh chat BEFORE the turn starts, so the agent works in an isolated
            // branch instead of the main checkout. The worktree is created
            // asynchronously; the seeded turn waits for it via the closure below.
            // If the project isn't a git repo, createWorktree returns an error and
            // the task simply runs in the main checkout (graceful fallback).
            const wantWorktree = task.worktree !== false;
            const begin = () => {
                setTimeout(() => {
                    void runTurnRef.current?.(seeded.id, [], task.description, task.model ? { model: task.model } : undefined);
                }, 0);
            };
            if (wantWorktree && taskProject) {
                void createWorktree(seeded.id).then((result) => {
                    if (!result.ok) {
                        // Not a git repo / worktree failed — run in the main checkout
                        // so the task still starts instead of silently doing nothing.
                        console.warn('startProposedTask: worktree creation failed, running in main checkout:', result.error);
                    }
                    begin();
                });
            } else {
                begin();
            }
        },
        [proposedTasks, createConversation, createWorktree],
    );

    // The Auto app's runner: a scheduled/manual automation executes as a normal
    // Code-agent turn in its OWN fresh conversation, rooted at the automation's
    // project — like startProposedTask, but deliberately WITHOUT selecting the
    // conversation or switching the open folder (a background run must never
    // hijack what the user is looking at; runTurn pins the Rust root per call).
    const startAutomationRun = useCallback(
        (opts: {
            projectRoot: string | null;
            instructions: string;
            title: string;
            model?: string;
            mode?: CodeMode;
            // 🎼 Orchestrate: when set, the new conversation is a SUB-AGENT. Stamping
            // the orchestratorId + task + model AT CREATION (not via a follow-up
            // updateConversation) means the sidebar's !orchestratorId filter sees it
            // immediately — no render window where the sub-agent shows in the project
            // list before the link is stamped.
            orchestratorId?: string;
            orchestratorTask?: string;
            orchestratorModel?: string;
            // 🔴 CROSS-SESSION REGISTRY: the exact persisted-registry key this
            // spawn is written under. Stamped at creation so the settle path
            // clears the SAME row the spawn wrote (a settle-time recomputation
            // can drift — see inflightSettleKey in lib/subagentNameKey.ts).
            inflightRegistryKey?: string | null;
            thinkLevel?: ThinkLevel;
            // 🔁 Repair lineage: the ROOT sub-agent id this spawn's repair chain
            // descends from (null for a root spawn). Stamped at creation so a
            // repair-of-a-repair still counts against the original task's budget.
            repairRootId?: string | null;
            /** Parallel PR Review: hide this child from the sidebar and give its
             *  checkout a conversation-specific scope. */
            prReviewParentId?: string;
            // When true, do NOT auto-fire the turn on a setTimeout. The caller takes
            // responsibility for launching it (via the returned conversation id) after
            // it has finished any async setup the turn depends on — critically, after
            // createWorktree has stamped worktreePath. Without this the timer fired
            // mid-setup and runTurn resolved the PRE-worktree root (the "sub-agent ran
            // on main" bug). Orchestrate's spawnSubagent uses this.
            deferStart?: boolean;
        }): string => {
            const conversation: CodeConversation = {
                ...createConversation(opts.projectRoot),
                title: opts.title,
                mode: opts.mode ?? 'auto',
                ...(opts.orchestratorId
                    ? {
                          orchestratorId: opts.orchestratorId,
                          orchestratorTask: opts.orchestratorTask ?? opts.title,
                          orchestratorModel: opts.orchestratorModel ?? null,
                      }
                    : {}),
                ...(opts.inflightRegistryKey ? { inflightRegistryKey: opts.inflightRegistryKey } : {}),
                ...(opts.thinkLevel ? { thinkLevel: opts.thinkLevel } : {}),
                ...(opts.repairRootId ? { repairRootId: opts.repairRootId } : {}),
                ...(opts.prReviewParentId
                    ? {
                          prReviewParentId: opts.prReviewParentId,
                          ...(opts.model ? { model: opts.model } : {}),
                      }
                    : {}),
            };
            setConversations((prev) => [conversation, ...prev]);
            // Seed the ref synchronously too (same tick) so an immediate runTurn /
            // updateConversation from the spawning path sees the new conversation
            // before React re-renders — mirrors the worktree ref-seed invariant.
            conversationsRef.current = [conversation, ...conversationsRef.current];
            if (!opts.deferStart) {
                setTimeout(() => {
                    void runTurnRef.current?.(conversation.id, [], opts.instructions, {
                        title: opts.title,
                        mode: opts.mode ?? 'auto',
                        ...(opts.model ? { model: opts.model } : {}),
                    });
                }, 0);
            }
            return conversation.id;
        },
        [createConversation],
    );

    /** The dedicated PR Review blank state starts ALL selected models as real
     *  child conversations, each at the effort its row chose. The visible parent stays
     *  idle, so its composer is always available for the single follow-up thread below
     *  the columns. */
    const startPrReview = useCallback(
        (
            rawUrl: string,
            rawReviewers: readonly (string | PrReviewReviewer)[],
            rawSynthesisModel?: string,
            rawSynthesisThinkLevel?: ThinkLevel,
        ): { ok: true } | { ok: false; error: string } => {
            const setup = validatePrReviewSetup(rawUrl, rawReviewers);
            if (!setup.ok) return setup;
            let parent = activeIdRef.current
                ? conversationsRef.current.find((entry) => entry.id === activeIdRef.current)
                : undefined;
            if (parent?.prReviewBatch) {
                return { ok: false, error: 'This chat already has a PR review. Start a new chat to review another pull request.' };
            }
            if (!parent) {
                parent = {
                    ...createConversation(codeRef.current.projectRoot),
                    mode: 'pr-review',
                    // No `model`: the parent keeps the user's input model (chat.modelName),
                    // never a reviewer's — the input and the reviewers are disconnected.
                };
                conversationsRef.current = [parent, ...conversationsRef.current];
                setConversations((prev) => [parent as CodeConversation, ...prev]);
                setActiveConversationId(parent.id);
            }
            const parentId = parent.id;
            // 🔴 A review started MID-conversation (typed in Auto, then switched to PR Review)
            // anchors to the last visible message already in the chat: its columns render
            // right there, where the setup form stood — not at the top of the transcript.
            const anchorMessageId = [...(parent.messages ?? [])].reverse().find((message) => !isInvisibleMessage(message))?.id;
            const agents = setup.reviewers.map((reviewer) => ({
                ...reviewer,
                conversationId: startAutomationRun({
                    projectRoot: parent?.projectRoot ?? codeRef.current.projectRoot,
                    title: `${setup.label} · ${reviewer.model}`,
                    instructions: prReviewLaneInstructions(setup.url),
                    model: reviewer.model,
                    // Stored on the lane, where every one of its turns reads it (runTurn's
                    // convo.thinkLevel) — Continue and wake turns included.
                    ...(reviewer.thinkLevel ? { thinkLevel: reviewer.thinkLevel } : {}),
                    mode: 'pr-review',
                    prReviewParentId: parentId,
                }),
            }));
            const startedAt = Date.now();
            const synthesisModel =
                (typeof rawSynthesisModel === 'string' ? rawSynthesisModel.trim() : '') ||
                parent.model ||
                chat.modelName ||
                setup.reviewers[0]?.model ||
                '';
            if (!synthesisModel) return { ok: false, error: 'Choose a model for the final review.' };
            const synthesisThinkLevel = isThinkLevel(rawSynthesisThinkLevel) ? rawSynthesisThinkLevel : undefined;
            const startedBatch: PrReviewBatch = {
                url: setup.url,
                label: setup.label,
                agents,
                startedAt,
                synthesisModel,
                ...(synthesisThinkLevel ? { synthesisThinkLevel } : {}),
                ...(anchorMessageId ? { anchorMessageId } : {}),
                synthesis: newPrReviewSynthesis(startedAt),
            };
            const withBatch = (conversation: CodeConversation): CodeConversation =>
                // 🔴 Keeps the parent's own `model` intact (the input model is the user's
                // choice, disconnected from the reviewers' models) — see the helper.
                withStartedPrReviewBatch(conversation, startedBatch);
            updateConversation(parentId, withBatch);
            // 🔴 Seed the ref in the SAME tick: the "already has a PR review" guard above reads
            // the ref, and state only reaches it after a render — so a double click (or Enter
            // plus a click) started a second batch of lanes, and the first three ran on,
            // hidden and unreferenced, spending tokens and leaving checkouts behind.
            conversationsRef.current = conversationsRef.current.map((conversation) =>
                conversation.id === parentId ? withBatch(conversation) : conversation,
            );
            return { ok: true };
        },
        [createConversation, startAutomationRun, updateConversation],
    );

    // 🔎 A FOLLOW-UP round, started from the box the parent's agent offered
    // (offer_follow_up_review). It joins the SAME parent as prReviewFollowUps[n] and
    // renders under the offering message, so the chat reads in order: round 1, the
    // discussion, round 2. Refused (the box says why):
    //   - while any lane of any round is live — a round's findings are what the next is
    //     compared against, and two live rounds would race for the user's approvals;
    //   - while the parent's own turn is live — it is still writing the box's message;
    //   - for a box a round already started from (a double click finds it in the ref);
    //   - for a box a NEWER round superseded.
    const startPrReviewFollowUp = useCallback(
        (
            parentId: string,
            offerMessageId: string,
            rawReviewers: readonly PrReviewReviewer[],
            rawFocus: string,
        ): { ok: true } | { ok: false; error: string } => {
            const parent = conversationsRef.current.find((entry) => entry.id === parentId);
            const rounds = prReviewRounds(parent);
            const latest = rounds[rounds.length - 1];
            if (!parent || !latest || !ownsPrReview(parent)) {
                return { ok: false, error: 'This chat has no PR review to follow up.' };
            }
            if (parent.messagesLoaded === false) return { ok: false, error: 'This chat is still loading.' };
            const offer = parent.messages.find((message) => message.id === offerMessageId)?.prReviewOffer;
            if (!offer) return { ok: false, error: 'This review box is no longer in the chat.' };
            const state = prReviewOfferState(parent, offerMessageId, offer);
            if (state.state === 'started') return { ok: false, error: 'This box already started a review.' };
            if (state.state === 'superseded') {
                return { ok: false, error: 'A newer review already ran. Ask below for another one.' };
            }
            const live = (id: string): boolean =>
                runsRef.current.has(id) ||
                wakeInFlightRef.current.has(id) ||
                drainInFlightRef.current.has(id) ||
                Boolean(runStatusByIdRef.current[id]);
            // 🔴 Not "the reply": an awaiting parent is paused ON THE USER (a question /
            // approval card) — its reply is over. Say so instead of blaming a live reply.
            if (runStatusByIdRef.current[parentId] === 'awaiting') {
                return { ok: false, error: 'The agent is waiting for your answer — answer it, then start this.' };
            }
            if (live(parentId)) return { ok: false, error: 'Wait for the reply above to finish.' };
            if (prReviewLaneIds(parent).some(live)) {
                return {
                    ok: false,
                    error: 'A reviewer is still working or waiting for you. Let it finish, or stop it, first.',
                };
            }
            if (latest.synthesis?.status === 'pending' || latest.synthesis?.status === 'running') {
                return { ok: false, error: 'Wait for the final review to finish, or retry it if it was interrupted.' };
            }
            const setup = validatePrReviewSetup(latest.url, rawReviewers);
            if (!setup.ok) return setup;
            const focus = normalizePrReviewFocus(rawFocus);
            const roundNumber = rounds.length + 1;
            const startedAt = Date.now();
            const priorFindings = prReviewFollowUpBaseline(parent);
            const agents = setup.reviewers.map((reviewer) => ({
                ...reviewer,
                conversationId: startAutomationRun({
                    projectRoot: parent.projectRoot ?? codeRef.current.projectRoot,
                    title: `${setup.label} · round ${roundNumber} · ${reviewer.model}`,
                    instructions: prReviewLaneInstructions(setup.url, focus, priorFindings),
                    model: reviewer.model,
                    ...(reviewer.thinkLevel ? { thinkLevel: reviewer.thinkLevel } : {}),
                    mode: 'pr-review',
                    prReviewParentId: parentId,
                }),
            }));
            const round: PrReviewBatch = {
                url: setup.url,
                label: setup.label,
                agents,
                startedAt,
                offerMessageId,
                ...(latest.synthesisModel ? { synthesisModel: latest.synthesisModel } : {}),
                ...(latest.synthesisThinkLevel ? { synthesisThinkLevel: latest.synthesisThinkLevel } : {}),
                synthesis: newPrReviewSynthesis(startedAt),
                ...(priorFindings ? { priorFindings } : {}),
                ...(focus ? { focus } : {}),
            };
            // Idempotent: `updateConversation` can apply its updater to a copy that already went
            // through the ref update below (a parent present in the ref but not yet in state), and a
            // round must never be appended twice.
            const withRound = (conversation: CodeConversation): CodeConversation =>
                (conversation.prReviewFollowUps ?? []).some((existing) => existing.offerMessageId === offerMessageId)
                    ? conversation
                    : { ...conversation, prReviewFollowUps: [...(conversation.prReviewFollowUps ?? []), round] };
            updateConversation(parentId, withRound);
            // 🔴 Same tick, same reason as startPrReview: the "already started" check above
            // reads the ref, so a second click must already find this round there.
            conversationsRef.current = conversationsRef.current.map((conversation) =>
                conversation.id === parentId ? withRound(conversation) : conversation,
            );
            return { ok: true };
        },
        [startAutomationRun, updateConversation],
    );

    // 🔎 "Run again" for ONE lane of a parallel review — the recovery for a lane that is
    // gone (deleted) or never wrote a message (its first turn never ran). A lane with a
    // transcript is never replaced: canRestartPrReviewAgent refuses it, so findings the
    // user has seen can't be thrown away by a click. The new lane takes the old one's
    // SLOT (same round, same column, same model and effort, same brief); an empty old
    // lane is deleted so no hidden, unreferenced conversation is left behind (golden
    // rule #12).
    const restartPrReviewAgent = useCallback(
        (parentId: string, agentConversationId: string): boolean => {
            const parent = conversationsRef.current.find((entry) => entry.id === parentId);
            const rounds = prReviewRounds(parent);
            const roundIndex = rounds.findIndex((round) =>
                round.agents.some((agent) => agent.conversationId === agentConversationId),
            );
            const batch = roundIndex >= 0 ? rounds[roundIndex] : undefined;
            const index = batch ? batch.agents.findIndex((agent) => agent.conversationId === agentConversationId) : -1;
            if (!parent || !batch || index < 0) return false;
            if (runsRef.current.has(parentId) || wakeInFlightRef.current.has(parentId) || drainInFlightRef.current.has(parentId)) return false;
            const old = conversationsRef.current.find((entry) => entry.id === agentConversationId);
            const status = prReviewAgentStatus(old, runStatusByIdRef.current[agentConversationId] ?? undefined);
            if (
                !canRestartPrReviewAgent(status) ||
                runsRef.current.has(agentConversationId) ||
                wakeInFlightRef.current.has(agentConversationId) ||
                drainInFlightRef.current.has(agentConversationId)
            ) {
                return false;
            }
            // 🔴 The old lane is DELETED below, so it must be provably empty: loaded, no message.
            // A stub is never replaced (its transcript may simply not be read yet).
            if (old && (old.messagesLoaded === false || old.messages.length > 0)) return false;
            const agent = batch.agents[index];
            const conversationId = startAutomationRun({
                projectRoot: parent.projectRoot ?? codeRef.current.projectRoot,
                title:
                    roundIndex > 0
                        ? `${batch.label} · round ${roundIndex + 1} · ${agent.model}`
                        : `${batch.label} · ${agent.model}`,
                instructions: prReviewLaneInstructions(batch.url, batch.focus, batch.priorFindings),
                model: agent.model,
                ...(agent.thinkLevel ? { thinkLevel: agent.thinkLevel } : {}),
                mode: 'pr-review',
                prReviewParentId: parentId,
            });
            const nextBatch: PrReviewBatch = {
                ...batch,
                ...(batch.synthesis ? { synthesis: newPrReviewSynthesis(Date.now()) } : {}),
                agents: batch.agents.map((entry, at) => (at === index ? { ...entry, conversationId } : entry)),
            };
            // Round 1 is prReviewBatch; round n+1 is prReviewFollowUps[n-1] (append-only, so
            // the index read above still names it in the latest state).
            const withBatch = (conversation: CodeConversation): CodeConversation =>
                roundIndex === 0
                    ? { ...conversation, prReviewBatch: nextBatch }
                    : {
                          ...conversation,
                          prReviewFollowUps: (conversation.prReviewFollowUps ?? []).map((round, at) =>
                              at === roundIndex - 1 ? nextBatch : round,
                          ),
                      };
            updateConversation(parentId, withBatch);
            conversationsRef.current = conversationsRef.current.map((conversation) =>
                conversation.id === parentId ? withBatch(conversation) : conversation,
            );
            if (old) void deleteConversationRef.current(agentConversationId);
            return true;
        },
        [startAutomationRun, updateConversation],
    );

    // 🔎 "Continue" for ONE interrupted or stopped lane: keeps its transcript and runs one
    // more turn in it, on the lane's own model, in PR Review mode. Refused while it runs.
    const continuePrReviewAgent = useCallback(
        (agentConversationId: string): boolean => {
            // Live, or another start is already claimed (a wake, a drain, or this button a
            // moment ago): the lane is about to continue anyway — a second click is a no-op.
            if (
                runsRef.current.has(agentConversationId) ||
                wakeInFlightRef.current.has(agentConversationId) ||
                drainInFlightRef.current.has(agentConversationId)
            ) {
                return true;
            }
            const lane = conversationsRef.current.find((entry) => entry.id === agentConversationId);
            if (!lane?.prReviewParentId) return false;
            const parentId = lane.prReviewParentId;
            if (runsRef.current.has(parentId) || wakeInFlightRef.current.has(parentId) || drainInFlightRef.current.has(parentId)) return false;
            const status = prReviewAgentStatus(lane, runStatusByIdRef.current[agentConversationId] ?? undefined);
            if (!canContinuePrReviewAgent(status)) return false;
            // 🔴 CLAIM THE START before the history read — the send path's rule (see
            // turn/nextTurnGate.ts). runTurn registers several awaits later, so without the
            // claim a double click started TWO turns on one lane. runTurn releases the claim
            // when it registers; every exit before that releases it here.
            drainInFlightRef.current.add(agentConversationId);
            void (async () => {
                let history: ChatMessage[];
                try {
                    history = await ensureLoadedRef.current(agentConversationId);
                } catch (error) {
                    drainInFlightRef.current.delete(agentConversationId);
                    console.error('[chatoss] PR review continue: the lane could not be read', error);
                    return;
                }
                const run = runTurnRef.current;
                // Never build a turn on an unread transcript: runTurn REPLACES the messages.
                if (!run || loadFailedRef.current.has(agentConversationId)) {
                    drainInFlightRef.current.delete(agentConversationId);
                    return;
                }
                // A user-driven turn (no hiddenUserMessage) lifts Stop's wake suppression in runTurn.
                const parent = conversationsRef.current.find((entry) => entry.id === parentId);
                const round = prReviewRoundOf(parent, agentConversationId);
                if (parent && round?.synthesis && round.synthesis.status !== 'pending') {
                    const synthesis = newPrReviewSynthesis(Date.now());
                    const withSynthesis = (conversation: CodeConversation): CodeConversation =>
                        withPrReviewRoundSynthesis(conversation, round.startedAt, synthesis);
                    updateConversation(parentId, withSynthesis);
                    conversationsRef.current = conversationsRef.current.map((conversation) =>
                        conversation.id === parentId ? withSynthesis(conversation) : conversation,
                    );
                }
                await run(agentConversationId, history, PR_REVIEW_CONTINUE_TEXT, {
                    mode: 'pr-review',
                    ...(lane.model ? { model: lane.model } : {}),
                });
            })().catch((error: unknown) => {
                console.error('[chatoss] PR review continue failed', error);
            });
            return true;
        },
        [updateConversation],
    );

    // ── Automatic final review ────────────────────────────────────────────────
    // One parent/round pair is claimed through BOTH history hydration and the model
    // turn. The persisted status is deliberately explicit: a reload or a prose-only
    // answer becomes retryable, never an invisible infinite retry loop.
    const prReviewSynthesisInFlightRef = useRef(new Set<string>());
    const prReviewRunIsLive = useCallback(
        (id: string): boolean =>
            runsRef.current.has(id) ||
            wakeInFlightRef.current.has(id) ||
            drainInFlightRef.current.has(id) ||
            Boolean(runStatusByIdRef.current[id]),
        [],
    );
    const patchPrReviewSynthesis = useCallback(
        (parentId: string, roundStartedAt: number, synthesis: PrReviewSynthesis) => {
            const withSynthesis = (conversation: CodeConversation): CodeConversation =>
                withPrReviewRoundSynthesis(conversation, roundStartedAt, synthesis);
            updateConversation(parentId, withSynthesis);
            conversationsRef.current = conversationsRef.current.map((conversation) =>
                conversation.id === parentId ? withSynthesis(conversation) : conversation,
            );
        },
        [updateConversation],
    );

    const runPrReviewSynthesis = useCallback(
        async (parentId: string, roundStartedAt: number): Promise<void> => {
            const key = `${parentId}:${roundStartedAt}`;
            if (prReviewSynthesisInFlightRef.current.has(key)) return;
            const parent = conversationsRef.current.find((entry) => entry.id === parentId);
            const rounds = prReviewRounds(parent);
            const round = rounds.find((entry) => entry.startedAt === roundStartedAt);
            if (!parent || !round?.synthesis || round.synthesis.status !== 'pending') return;
            if (prReviewRunIsLive(parentId) || round.agents.some((agent) => prReviewRunIsLive(agent.conversationId))) return;
            const readiness = prReviewSynthesisReadiness(round, conversationsRef.current, runStatusByIdRef.current);
            if (readiness === 'wait') return;
            if (readiness === 'empty') {
                patchPrReviewSynthesis(parentId, roundStartedAt, {
                    ...round.synthesis,
                    status: 'failed',
                    updatedAt: Date.now(),
                    error: 'No reviewer produced a report to unify.',
                });
                return;
            }

            prReviewSynthesisInFlightRef.current.add(key);
            const running: PrReviewSynthesis = {
                status: 'running',
                attempts: round.synthesis.attempts + 1,
                updatedAt: Date.now(),
            };
            patchPrReviewSynthesis(parentId, roundStartedAt, running);
            try {
                const history = await ensureLoadedRef.current(parentId);
                await Promise.all(round.agents.map((agent) => ensureLoadedRef.current(agent.conversationId).catch(() => [])));
                const run = runTurnRef.current;
                if (!run || loadFailedRef.current.has(parentId)) throw new Error('The parent conversation could not be read.');

                const currentParent = conversationsRef.current.find((entry) => entry.id === parentId);
                const currentRounds = prReviewRounds(currentParent);
                const currentRound = currentRounds.find((entry) => entry.startedAt === roundStartedAt);
                if (!currentParent || !currentRound || currentRound.synthesis?.status !== 'running') return;
                if (prReviewRunIsLive(parentId) || currentRound.agents.some((agent) => prReviewRunIsLive(agent.conversationId))) {
                    patchPrReviewSynthesis(parentId, roundStartedAt, { ...running, status: 'pending', updatedAt: Date.now() });
                    return;
                }
                const readyNow = prReviewSynthesisReadiness(currentRound, conversationsRef.current, runStatusByIdRef.current);
                if (readyNow === 'wait') {
                    patchPrReviewSynthesis(parentId, roundStartedAt, { ...running, status: 'pending', updatedAt: Date.now() });
                    return;
                }
                if (readyNow === 'empty') throw new Error('No reviewer produced a report to unify.');
                const roundNumber = Math.max(1, currentRounds.findIndex((entry) => entry.startedAt === roundStartedAt) + 1);
                await run(parentId, history, prReviewSynthesisInstructions(currentRound, roundNumber), {
                    mode: 'pr-review',
                    hiddenUserMessage: true,
                    prReviewSynthesisRound: roundStartedAt,
                    ...(currentRound.synthesisModel ? { transientModel: currentRound.synthesisModel } : {}),
                    ...(currentRound.synthesisThinkLevel ? { thinkLevel: currentRound.synthesisThinkLevel } : {}),
                });
                // Do NOT judge completion from conversationsRef here: runTurn's last
                // message patch may still be waiting for a React render. The reactive
                // running-state branch below settles done/failed after that render.
            } catch (error) {
                console.error('[chatoss] PR review synthesis failed', error);
                patchPrReviewSynthesis(parentId, roundStartedAt, {
                    ...running,
                    status: 'failed',
                    updatedAt: Date.now(),
                    error: error instanceof Error ? error.message : String(error),
                });
            } finally {
                prReviewSynthesisInFlightRef.current.delete(key);
                // Wake the settlement effect AFTER releasing the claim. Its running-state
                // branch reads the now-rendered assistant message and records done/failed.
                const currentParent = conversationsRef.current.find((entry) => entry.id === parentId);
                const currentRound = prReviewRounds(currentParent).find((entry) => entry.startedAt === roundStartedAt);
                if (currentRound?.synthesis?.status === 'running') {
                    patchPrReviewSynthesis(parentId, roundStartedAt, { ...currentRound.synthesis, updatedAt: Date.now() });
                }
            }
        },
        [patchPrReviewSynthesis, prReviewRunIsLive],
    );

    const retryPrReviewSynthesis = useCallback(
        (parentId: string, roundStartedAt: number): boolean => {
            const parent = conversationsRef.current.find((entry) => entry.id === parentId);
            const round = prReviewRounds(parent).find((entry) => entry.startedAt === roundStartedAt);
            if (!parent || !round?.synthesis || round.synthesis.status !== 'failed') return false;
            if (prReviewRunIsLive(parentId) || round.agents.some((agent) => prReviewRunIsLive(agent.conversationId))) return false;
            patchPrReviewSynthesis(parentId, roundStartedAt, {
                ...round.synthesis,
                status: 'pending',
                updatedAt: Date.now(),
                error: undefined,
            });
            return true;
        },
        [patchPrReviewSynthesis, prReviewRunIsLive],
    );

    useEffect(() => {
        for (const parent of conversations) {
            if (!ownsPrReview(parent)) continue;
            for (const round of prReviewRounds(parent)) {
                const synthesis = round.synthesis;
                // Legacy rounds have no synthesis field and must never wake a model merely
                // because the user opened them after updating.
                if (!synthesis || synthesis.status === 'done' || synthesis.status === 'failed') continue;
                const key = `${parent.id}:${round.startedAt}`;
                if (prReviewSynthesisInFlightRef.current.has(key)) continue;
                if (parent.messagesLoaded === false) {
                    void ensureLoadedRef.current(parent.id).catch(() => []);
                    continue;
                }
                if (synthesis.status === 'running') {
                    const liveAttempt = parent.messages.some(
                        (message) => message.prReviewSynthesisRound === round.startedAt && message.turnLive !== undefined && message.turnLive !== null,
                    );
                    if (prReviewRunIsLive(parent.id) || liveAttempt) continue;
                    patchPrReviewSynthesis(parent.id, round.startedAt, completedPrReviewSynthesis(parent.messages, round.startedAt)
                        ? { ...synthesis, status: 'done', updatedAt: Date.now(), error: undefined }
                        : { ...synthesis, status: 'failed', updatedAt: Date.now(), error: 'The final review did not save a complete verified findings record. Retry to reconcile the saved reports.' });
                    continue;
                }
                if (prReviewRunIsLive(parent.id) || round.agents.some((agent) => prReviewRunIsLive(agent.conversationId))) continue;
                const readiness = prReviewSynthesisReadiness(round, conversationsRef.current, runStatusByIdRef.current);
                if (readiness === 'wait') {
                    // Non-active children remain stubs after a reload. Hydrate them here so
                    // a finished background review can synthesize without being opened first.
                    for (const agent of round.agents) {
                        const lane = conversationsRef.current.find((entry) => entry.id === agent.conversationId);
                        if (lane?.messagesLoaded === false) void ensureLoadedRef.current(lane.id).catch(() => []);
                    }
                    continue;
                }
                void runPrReviewSynthesis(parent.id, round.startedAt);
            }
        }
    }, [conversations, runStatusById, patchPrReviewSynthesis, prReviewRunIsLive, runPrReviewSynthesis]);

    // 🔴 Run ANOTHER turn on an EXISTING detached conversation.
    //
    // The follow-up half of startAutomationRun, and the reason
    // com.chatoss.engine can be served by this engine at all: an .aip caller's
    // second runTurn on the same conversationId must land on the SAME
    // conversation so its history, compaction and per-turn file changes
    // accumulate (see lib/engineHostApi.ts's option-A note). Creating a fresh
    // conversation per turn instead would throw the app's history away, which
    // is precisely the statelessness this migration removes.
    //
    // `history` is the PRIOR messages and `content` is the new user message —
    // the same split startAutomationRun and send() use, never a history that
    // already contains the new turn. And it MUST await ensureLoaded first: a
    // sidebar stub has `messages: []`, and runTurn REPLACES messages with
    // `history + new turn`, so running against an unhydrated stub would wipe
    // the stored transcript (the stub invariant in AGENTS.md's persistence
    // section).
    const continueDetachedRun = useCallback(
        async (
            conversationId: string,
            content: string,
            opts?: { model?: string; mode?: CodeMode },
        ): Promise<void> => {
            const history = await ensureLoaded(conversationId);
            await runTurnRef.current?.(conversationId, history, content, {
                ...(opts?.model ? { model: opts.model } : {}),
                ...(opts?.mode ? { mode: opts.mode } : {}),
            });
        },
        [ensureLoaded],
    );

    // Move one card into the column with this NAME on the board it currently lives
    // on. Name-based (not id-based) because that is how the workflow is expressed —
    // "In Progress", "In Review" — and every board is seeded with those four
    // columns. Returns false when the board, the card, or the target column is
    // missing, or the card is already there: callers treat the move as best-effort
    // bookkeeping and must never fail a spawn over it.
    //
    // 🔴 Resolution is a waterfall, most-specific first, because the orchestrator
    // model is unreliable about WHAT it passes as card_id. Each of these has been
    // observed in practice, and a silent miss here means the card never moves —
    // the exact bug this function exists to prevent. The waterfall:
    //   1. Exact internal id (the model copied the bracket id from get_board).
    //   2. Id extracted from the full serialized card line the model pasted verbatim
    //      (e.g. "[id] 1. [ ] **Title**: …").
    //   3. Exact title match (case-insensitive).
    //   4. Title substring match — but only when it yields exactly ONE card, so a
    //      partial title never moves the wrong card.
    //   5. Normalized fuzzy match: strip every non-alphanumeric char from both the
    //      query and each title, then compare — so a slug like "bug-worktrees-top"
    //      still resolves to "BUG: the Worktrees screen top section …".
    //   6. 1-based position number (the number shown in the board snapshot).
    // A miss at every step logs a warning (never silent) and returns false.
    const moveCardToNamedColumn = useCallback((boardId: string, cardId: string, columnName: string): boolean => {
        const store = kanbanRef.current;
        const board = store.boards.find((entry) => entry.id === boardId);
        if (!board) {
            console.warn(`[chatoss] moveCardToNamedColumn: board ${boardId} not found — card will not move.`);
            return false;
        }
        const wantedCol = columnName.trim().toLowerCase();
        const target = board.columns.find((column) => column.name.trim().toLowerCase() === wantedCol);
        if (!target) {
            console.warn(`[chatoss] moveCardToNamedColumn: column "${columnName}" not found on board "${board.name}" — card will not move.`);
            return false;
        }

        const rawId = cardId.trim();
        if (!rawId) {
            console.warn(`[chatoss] moveCardToNamedColumn: empty card_id — card will not move.`);
            return false;
        }

        // Helper: strip ONE leading/trailing bracket pair (the model often wraps the
        // id in the same [brackets] it saw in the serialized board).
        const stripBrackets = (s: string): string => (s.startsWith('[') && s.endsWith(']') ? s.slice(1, -1) : s);

        // 1 + 2: internal id resolution. The orchestrator sees each card's internal id
        // in brackets in the serialized board (e.g. `[1698765432-a1b2c3d4] 1. [ ]
        // **Title**: …`) and is told to pass that id as card_id. The model may wrap it
        // in the same brackets, OR paste the entire card line verbatim — so first try
        // the bracket-stripped raw value, then extract the id from the start of a
        // full serialized line (the leading `[id]` before the position number).
        const candidates: string[] = [stripBrackets(rawId)];
        const lineIdMatch = rawId.match(/^\[([^\]]+)\]/);
        if (lineIdMatch && !candidates.includes(lineIdMatch[1])) candidates.push(lineIdMatch[1]);

        for (const idCandidate of candidates) {
            const byId = board.columns.find((column) => column.cards.some((card) => card.id === idCandidate));
            if (byId) {
                if (byId.id === target.id) return true; // already there — no-op success
                store.moveCard(boardId, byId.id, target.id, idCandidate, target.cards.length);
                return true;
            }
        }

        // 3 + 4 + 5: title-based resolution (backstop — a model that passed a title
        // or a slug instead of the bracket id). Gather every card once and try
        // increasingly fuzzy matching until exactly one card resolves.
        const wanted = rawId.toLowerCase();
        const allCards = board.columns.flatMap((column) => column.cards.map((card) => ({ column, card })));

        // 3. Exact title match.
        const exact = allCards.filter((entry) => entry.card.title.trim().toLowerCase() === wanted);
        if (exact.length === 1) {
            if (exact[0].column.id === target.id) return true;
            store.moveCard(boardId, exact[0].column.id, target.id, exact[0].card.id, target.cards.length);
            return true;
        }

        // 4. Title substring match — only when exactly one card contains the query
        // (a partial title that matches multiple cards is ambiguous and must NOT
        // move the wrong one).
        const substringMatches = allCards.filter((entry) =>
            entry.card.title.trim().toLowerCase().includes(wanted),
        );
        if (substringMatches.length === 1) {
            if (substringMatches[0].column.id === target.id) return true;
            store.moveCard(boardId, substringMatches[0].column.id, target.id, substringMatches[0].card.id, target.cards.length);
            return true;
        }

        // 5. Normalized fuzzy match: collapse both sides to alphanumerics-only and
        // compare. This catches a slug ("bug-worktrees-top") against a real title
        // ("BUG: the Worktrees screen top section …"). Bidirectional: the query may
        // be a prefix of the title OR the title a prefix of the query.
        const normalize = (s: string): string => s.toLowerCase().replace(/[^a-z0-9]/g, '');
        const wantedNorm = normalize(rawId);
        if (wantedNorm) {
            const fuzzy = allCards.filter((entry) => {
                const titleNorm = normalize(entry.card.title);
                return titleNorm === wantedNorm || titleNorm.includes(wantedNorm) || wantedNorm.includes(titleNorm);
            });
            if (fuzzy.length === 1) {
                if (fuzzy[0].column.id === target.id) return true;
                store.moveCard(boardId, fuzzy[0].column.id, target.id, fuzzy[0].card.id, target.cards.length);
                return true;
            }
        }

        // 6. 1-based position fallback (the number shown in the board snapshot).
        if (/^\d+$/.test(wanted)) {
            const at = Number(wanted) - 1;
            if (at >= 0 && at < allCards.length) {
                const entry = allCards[at];
                if (entry.column.id === target.id) return true;
                store.moveCard(boardId, entry.column.id, target.id, entry.card.id, target.cards.length);
                return true;
            }
        }

        // Every resolution strategy missed — log loudly so this is never a silent
        // failure (the original bug: cards stayed put with no trace of why).
        const titles = allCards.map((entry) => `"${entry.card.title}"`).join(', ');
        console.warn(
            `[chatoss] moveCardToNamedColumn: could not resolve card_id "${rawId}" on board "${board.name}" ` +
                `(looked in column "${columnName}"). Cards on the board: ${titles || '(none)'}.`,
        );
        return false;
    }, [kanbanRef]);

    // 🎼 ORCHESTRATOR HELPERS — the spawn/check/message/stop/list logic the
    // orchestration tools dispatch to. spawn wraps startAutomationRun + (optionally)
    // createWorktree so each sub-agent gets its own isolated branch; the rest are
    // read-only readers / relay over the existing engine machinery. All are
    // engine-local (no new tracking system — status comes from runStatusById).
    //
    // Spawn a sub-agent for an orchestrator conversation. Returns the sub-agent's
    // conversation id (or null on failure). Orchestrator stays on the parent
    // branch; the sub-agent runs in Auto mode (full capabilities + guards) in its
    // own worktree when requested.
    const spawnSubagent = useCallback(
        async (orchestratorId: string, opts: { task: string; instructions: string; model?: string; thinkLevel?: ThinkLevel; worktree?: boolean; cardId?: string; repairOf?: string; resumeOf?: string }): Promise<{ id: string; fresh: boolean; error?: string } | null> => {
            const orchestrator = conversationsRef.current.find((entry) => entry.id === orchestratorId);
            // 🔴 De-duplicate: if a sub-agent with the SAME task is STILL RUNNING or
            // AWAITING for this orchestrator, hand back its id instead of spawning a
            // second one. The orchestrator model sometimes re-issues the same
            // spawn_subagent call in a later tool round (especially with "auto
            // select" — no picker pause — where all 3 fire instantly), producing 6
            // nodes for 3 tasks.
            //
            // 🔴🔴 CRITICAL: only match sub-agents that are STILL ACTIVE. The old code
            // matched ANY existing sub-agent with the same task — including ones that
            // had already finished (done), FAILED, or been stopped. So when an
            // orchestrator (correctly) re-spawned a task whose earlier sub-agent had
            // failed, the dedup returned the DEAD sub-agent's id: no new conversation
            // was created, no turn fired, and the orchestrator got back a conversation
            // that had already finished — the silent "no changes produced" failure.
            // The active-state check uses runStatusByIdRef (synchronous, cleared in
            // runTurn's finally), so a finished sub-agent has no 'running'/'awaiting'
            // entry and falls through to a fresh spawn.
            //
            // We check BOTH conversationsRef.current (synchronous — seeded by
            // startAutomationRun the instant the conversation is created, so even two
            // sequential awaits in the SAME tool-call batch see it) AND the registry
            // (for the stopped case, which lives in state not on the conversation).
            // Checking conversationsRef is the critical fix: orchestratorSubagentsRef
            // lags a render, so it misses a sub-agent created in the previous await.
            //
            // 🔴🔴 CARD-AWARE DEDUP — the fix for Bug 2. The title-only match was too
            // aggressive: an orchestrator that created a NEW bug card and called
            // spawn_subagent for it got back a DIFFERENT, already-running sub-agent
            // whose task happened to share the same TITLE — so no new sub-agent was
            // launched for the new card. The orchestrator was told "already running,
            // don't spawn again" and ended its turn without ever serving the new card.
            //
            // The Kanban card is the real identity of a piece of work. When a card_id
            // is supplied for the new spawn, we only dedup against a running sub-agent
            // that is linked to the SAME card. A running sub-agent linked to a
            // different card (or no card) is a genuinely different task, even if the
            // titles match — so the new sub-agent spawns. When neither the new spawn
            // nor the existing sub-agent has a card, fall back to the title match (the
            // original behavior — that's the re-issue-within-one-turn case the dedup
            // was built for, and it has no card to disambiguate).
            const isActive = (id: string): boolean => {
                const st = runStatusByIdRef.current[id];
                return st === 'running' || st === 'awaiting';
            };
            const newCardId = opts.cardId ?? null;
            // 🔴 NORMALIZED TASK IDENTITY. Every title comparison below uses the
            // normalized form (arrows/emoji stripped, whitespace collapsed), so
            // "Settings → Local Servers: Ollama download link" and
            // "Settings Local Servers: Ollama download link" are the SAME task —
            // the exact-string match used to let a near-identical re-issue slip
            // past the dedupe and spawn a duplicate.
            const normalizedTask = normalizeSubagentTaskTitle(opts.task);
            // Look up the card a running sub-agent is linked to (if any).
            const cardForSub = (id: string): string | null => subagentCardsRef.current[id]?.cardId ?? null;
            // 🔴 Was this task title already spawned in the orchestrator's CURRENT
            // turn? A card-less title match is only a genuine duplicate when the
            // existing sub-agent was spawned THIS turn (the model re-issued the same
            // spawn_subagent in a later tool round). A still-running sub-agent from a
            // PREVIOUS turn that merely shares the title is different work — spawning
            // fresh must NOT be blocked by it (Bug 2: the orchestrator created a new
            // bug card, called spawn_subagent for it — often without card_id — and the
            // dedupe handed back an older running sub-agent with the same title, so no
            // new sub-agent was ever launched). The set is reset at the start of each
            // orchestrator turn (see runTurn), so a parked turn's spawns stop counting
            // once the orchestrator parks; a resume/user-message turn starts clean.
            // The set stores NORMALIZED titles (see the recording below), so a
            // near-identical re-issue collides here too.
            const spawnedThisTurnSet = orchestratorTurnSpawnsRef.current[orchestratorId];
            const wasSpawnedThisTurn = (): boolean => Boolean(spawnedThisTurnSet && spawnedThisTurnSet.has(normalizedTask));
            // A title match is a genuine duplicate ONLY when the cards match (same
            // card → same work) OR — for the card-less case — the existing sub-agent
            // was spawned in the CURRENT turn (a same-turn re-issue). A different
            // card, or a card-less match against a previous-turn sub-agent, is
            // different work: never block the new spawn.
            const isSameWork = (existingCardId: string | null): boolean => {
                if (newCardId === null && existingCardId === null) return wasSpawnedThisTurn(); // card-less: only a same-turn re-issue
                return newCardId !== null && existingCardId !== null && newCardId === existingCardId;
            };
            const existingConv = conversationsRef.current.find(
                (entry) =>
                    entry.orchestratorId === orchestratorId &&
                    normalizeSubagentTaskTitle(entry.orchestratorTask ?? '') === normalizedTask &&
                    isActive(entry.id) &&
                    isSameWork(cardForSub(entry.id)),
            );
            const existingRef = (orchestratorSubagentsRef.current[orchestratorId] ?? []).find(
                (entry) =>
                    normalizeSubagentTaskTitle(entry.task) === normalizedTask &&
                    isActive(entry.id) &&
                    isSameWork(cardForSub(entry.id)),
            );
            if (existingConv) {
                return { id: existingConv.id, fresh: false };
            }
            if (existingRef) {
                return { id: existingRef.id, fresh: false };
            }
            const projectRoot = orchestrator?.projectRoot ?? null;
            // 🔴 CROSS-SESSION DEDUP — the persisted in-flight spawn registry. The
            // checks above are session-local (per-window React refs): a sub-agent
            // spawned by ANOTHER ChatOSS window (or another session on the same
            // machine) is invisible to them, so that session would freely spawn a
            // duplicate of the same work. The registry lives in the SQLite kv
            // table (localStorage in the browser preview), written when a
            // sub-agent launches and cleared when it settles, so ANY session can
            // see what is currently in flight. The key is the card id when one is
            // present (the strongest identity), else the normalized title + the
            // project root — so near-identical titles issued from different
            // sessions collide. A STALE entry (older than the freshness window —
            // a crashed session) is ignored and cleaned up by the read, and a
            // settled entry (done/failed/stopped) never blocks a fresh spawn.
            const registryKey = subagentRegistryKey({ cardId: opts.cardId, task: opts.task, projectRoot });
            const persisted = await readInflightSpawn(registryKey);
            // 🔴 RESUME/REPAIR EXEMPTION. A spawn with resume_of/repair_of is a
            // DELIBERATE re-spawn of the previous attempt — the orchestrator is
            // continuing work the earlier sub-agent left behind (it died mid-work
            // on an Ollama 503, or finished weak). The previous attempt's OWN
            // entry must not hand its id back: the auto-resume effect's
            // checkSubagent loop (which clears the entry) is gated by the
            // intermission guard, so during an intermission turn — or after the
            // user stopped the orchestrator mid-wait — the dead attempt's entry
            // is still in the registry and would silently block the resume.
            // The exemption applies ONLY when the target is no longer active in
            // the session-local state (it actually died): a resume_of of a
            // STILL-RUNNING sub-agent must still block — that sub-agent is in
            // flight. An entry for a DIFFERENT sub-agent (another session's
            // fresh spawn of the same task) also still blocks.
            if (persisted && isActiveSpawnStatus(persisted.status)) {
                const resumeTargetActive =
                    (opts.resumeOf !== undefined && isActive(opts.resumeOf)) ||
                    (opts.repairOf !== undefined && isActive(opts.repairOf));
                if (
                    inflightEntryBlocksSpawn(persisted, {
                        resumeOf: opts.resumeOf,
                        repairOf: opts.repairOf,
                        resumeTargetActive,
                    })
                ) {
                    return { id: persisted.subAgentId, fresh: false };
                }
            }
            // 🔁 CONTINUE-PREVIOUS-SUB-AGENT. Before spawning a FRESH sub-agent for a
            // new task, check whether a recently-FINISHED sub-agent of this
            // orchestration is a better target for a follow-up message (a related
            // topic, or a previous conversation small enough to keep extending).
            // Continuing the existing conversation — sending the new task as a
            // follow-up user turn — keeps the sub-agent's full prior context, which
            // is cheaper and more accurate than re-explaining the world to a fresh
            // sub-agent. The pure heuristic lives in turn/continueSubagent.ts.
            // Skipped for resume_of/repair_of: those are DELIBERATE re-spawns of a
            // specific previous attempt, not a fresh task that might continue one.
            if (!opts.resumeOf && !opts.repairOf) {
                const candidates: ContinueCandidate[] = [];
                for (const entry of conversationsRef.current) {
                    if (entry.orchestratorId !== orchestratorId) continue;
                    const live = runStatusByIdRef.current[entry.id];
                    if (live === 'running' || live === 'awaiting') continue; // active, not a continue candidate
                    const last = [...(entry.messages ?? [])].reverse().find((m) => m.role === 'assistant');
                    const text = last?.content ?? '';
                    let status = 'done';
                    if (text.includes('_Stopped._')) status = 'stopped';
                    else if (text.includes('Could not reach Ollama') || !text.trim()) status = 'failed';
                    if (status !== 'done') continue;
                    const tokenCount = (entry.messages ?? []).reduce((sum, m) => sum + estimateTokenCount(m.content ?? ''), 0);
                    candidates.push({
                        id: entry.id,
                        task: entry.orchestratorTask ?? entry.title ?? '',
                        status,
                        lastActiveAt: entry.updatedAt,
                        tokenCount,
                    });
                }
                const decision = shouldContinueSubagent({
                    newTask: opts.task,
                    newInstructions: opts.instructions,
                    candidates,
                });
                if (decision.continue && decision.subId) {
                    // Send the new task as a follow-up user turn on the existing
                    // conversation (the same primitive messageSubagent uses for a
                    // settled sub-agent) instead of spawning fresh.
                    const history = await ensureLoaded(decision.subId);
                    await runTurnRef.current?.(decision.subId, history, opts.instructions);
                    return { id: decision.subId, fresh: false };
                }
            }
            const useWorktree = opts.worktree !== false; // default true
            // The board this orchestration tracks its work on — the @-attached one,
            // same board the Kanban tools are scoped to.
            const cardBoardId = orchestrator?.attachedBoardIds?.[0] ?? null;
            const subModel = opts.model?.trim() || orchestrator?.model || undefined;
            // 🔁 RESUME + REPAIR CONTEXT. Two ways a spawn carries the previous
            // attempt's evidence forward, strongest first:
            //  • resume_of — a sub-agent that DIED MID-WORK (model overload, crash,
            //    usage limit, an Ollama 503). The new sub-agent gets the previous
            //    attempt's FULL recent transcript (the task, the files it had
            //    changed, and what it was doing when it died) so it CONTINUES where
            //    the failed one left off instead of starting over — its
            //    work-in-progress is never lost. Built by the pure helper in
            //    turn/resumeContext.ts (unit-tested).
            //  • repair_of — a sub-agent that FINISHED but whose work was judged
            //    weak. The new sub-agent gets a SUMMARY (its last report + the files
            //    it changed). Built by turn/repairContext.ts. The budget caps each
            //    task lineage at MAX_REPAIR_ROUNDS repairs: beyond that the engine
            //    refuses and the orchestrator must surface the task to the user.
            // resume_of wins over repair_of (a full transcript subsumes the
            // summary), so when both are passed the resume path runs and the
            // repair path (and its budget) is skipped entirely.
            let repairRootId: string | null = null;
            let repairContext = '';
            let resumeContext = '';
            if (opts.resumeOf) {
                const prev = conversationsRef.current.find((entry) => entry.id === opts.resumeOf);
                if (!prev) {
                    return { id: '', fresh: false, error: `resume_of ${opts.resumeOf} does not match any sub-agent of this orchestration.` };
                }
                // Flatten the previous attempt's transcript into the same ordered
                // user/assistant/tool shape view_subagent_conversation produces
                // (getSubagentTranscript), so the resumed sub-agent sees EXACTLY
                // where the failed one got to — the full recent exchange, not just
                // a summary. Inlined here (rather than calling getSubagentTranscript)
                // to match the repair path's own message scan and avoid coupling
                // two useCallbacks declared far apart.
                const prevMessages = prev.messages ?? [];
                const entries: { role: 'user' | 'assistant' | 'tool'; content: string; toolName?: string }[] = [];
                for (const message of prevMessages) {
                    if (message.role === 'user') {
                        entries.push({ role: 'user', content: message.content });
                    } else if (message.replayTurns && message.replayTurns.length > 0) {
                        for (const turn of message.replayTurns) {
                            if (turn.role === 'tool') {
                                entries.push({ role: 'tool', content: turn.content, toolName: turn.tool_name });
                            } else if (turn.content.trim()) {
                                entries.push({ role: 'assistant', content: turn.content });
                            }
                        }
                    } else if (message.content.trim()) {
                        entries.push({ role: 'assistant', content: message.content });
                    }
                }
                // Files changed so far (the same ground-truth list the repair path
                // and check_subagent read).
                const prevFiles = new Set<string>();
                for (const m of prevMessages) {
                    for (const fc of m.fileChanges ?? []) prevFiles.add(fc.path);
                }
                resumeContext = buildResumeContext({
                    prevId: prev.id,
                    entries,
                    filesChanged: [...prevFiles],
                });
                // resume_of wins over repair_of: skip the repair path (and its
                // budget) entirely — a full transcript subsumes the summary.
            } else if (opts.repairOf) {
                const prev = conversationsRef.current.find((entry) => entry.id === opts.repairOf);
                if (!prev) {
                    return { id: '', fresh: false, error: `repair_of ${opts.repairOf} does not match any sub-agent of this orchestration.` };
                }
                // Walk the chain to the root so the budget counts the WHOLE lineage.
                repairRootId = prev.repairRootId ?? prev.id;
                const roundsUsed = subagentRepairRoundsRef.current[repairRootId] ?? 0;
                if (roundsUsed >= MAX_REPAIR_ROUNDS) {
                    return {
                        id: '',
                        fresh: false,
                        error: `This task lineage has already been repaired ${roundsUsed} time(s) (the cap is ${MAX_REPAIR_ROUNDS}). Do NOT spawn another repair — tell the user what is still wrong and what you recommend instead.`,
                    };
                }
                subagentRepairRoundsRef.current = {
                    ...subagentRepairRoundsRef.current,
                    [repairRootId]: roundsUsed + 1,
                };
                // The previous attempt's evidence: its last assistant report and the
                // files it recorded changing (the same ground-truth list
                // check_subagent reads). Built by the pure helper in
                // turn/repairContext.ts (unit-tested) so a huge report cannot
                // bloat the repair's context.
                const prevMessages = prev.messages ?? [];
                const lastAssistant = [...prevMessages].reverse().find((m) => m.role === 'assistant');
                const lastText = (lastAssistant?.content ?? '').trim();
                const prevFiles = new Set<string>();
                for (const m of prevMessages) {
                    for (const fc of m.fileChanges ?? []) prevFiles.add(fc.path);
                }
                repairContext = buildRepairContext({
                    prevId: prev.id,
                    lastReport: lastText,
                    filesChanged: [...prevFiles],
                });
            }
            // 🎼 Prepend the sub-agent directive (src/code/turn/subagentDirective.ts)
            // so every sub-agent sees the minimal, natural working notes — deliver by
            // editing, one pass, honest completion. Applied here so BOTH the deferred
            // turn (fireTurn below) and any caller that re-reads instructions see it.
            // The resume/repair context (only one is ever set — resume_of wins) is
            // appended AFTER the instructions so the new sub-agent sees the previous
            // attempt's evidence as trailing context.
            const directedInstructions = SUBAGENT_DIRECTIVE + opts.instructions + resumeContext + repairContext;
            // Create the conversation WITHOUT auto-firing the turn (deferStart). We must
            // finish stamping the parent link + (crucially) the worktree BEFORE runTurn
            // reads the conversation, or the sub-agent resolves the pre-worktree root and
            // runs in the main checkout on the parent branch — which is exactly what made
            // parallel sub-agents collide and clobber each other (only one "ran").
            const subId = startAutomationRun({
                projectRoot,
                instructions: directedInstructions,
                title: opts.task,
                model: subModel,
                mode: 'auto',
                deferStart: true,
                // Stamp the orchestrator link + task + model + effort AT CREATION so
                // the sidebar's !orchestratorId filter hides the sub-agent immediately
                // (no render window where it shows in the project list) and runTurn
                // reads the right thinkLevel from the start.
                orchestratorId,
                orchestratorTask: opts.task,
                orchestratorModel: subModel ?? undefined,
                // 🔴 CROSS-SESSION REGISTRY: stamp the EXACT key this spawn is
                // written under, so the settle path clears the same row (a
                // settle-time recomputation can drift — see inflightSettleKey).
                inflightRegistryKey: registryKey,
                thinkLevel: opts.thinkLevel,
                // 🔁 Repair lineage: stamp the root so a repair-of-a-repair still
                // counts against the ORIGINAL task's budget.
                repairRootId,
            });
            // 🎼 Board bookkeeping, done by the ENGINE rather than asked of the model:
            // link the card to this sub-agent and move it to In Progress the instant
            // the work is delegated. Best-effort — a board with no such column, or a
            // card_id that doesn't resolve, must never affect the spawn.
            if (opts.cardId && cardBoardId) {
                subagentCardsRef.current = {
                    ...subagentCardsRef.current,
                    [subId]: { boardId: cardBoardId, cardId: opts.cardId },
                };
                const moved = moveCardToNamedColumn(cardBoardId, opts.cardId, 'In Progress');
                if (!moved) {
                    console.warn(
                        `[chatoss] spawnSubagent: card_id "${opts.cardId}" was passed for task "${opts.task}" but did not ` +
                            `resolve to a card on board ${cardBoardId} — the card was NOT moved to In Progress. ` +
                            `Check that the board is attached and the card exists.`,
                    );
                }
            } else if (opts.cardId && !cardBoardId) {
                // 🔴 This is the other half of the original bug: the orchestrator passed a
                // card_id but the orchestrator conversation has NO attached board, so
                // cardBoardId is null and the move is skipped entirely. Log it so the
                // user can see the board isn't @-attached (rather than the card silently
                // staying put).
                console.warn(
                    `[chatoss] spawnSubagent: card_id "${opts.cardId}" was passed for task "${opts.task}" but the ` +
                        `orchestrator conversation ${orchestratorId} has no @-attached board ` +
                        `(attachedBoardIds: ${JSON.stringify(orchestrator?.attachedBoardIds ?? undefined)}) — ` +
                        `the card was NOT moved to In Progress. @-attach the Kanban board to track work.`,
                );
            }
            // 🎼 Diagnostic: confirm the conversation was created and seeded into the
            // ref synchronously. If the ref doesn't have it here, the later runTurn
            // will hit the undefined-convo guard above and bail — which is the
            // back-to-back-spawn failure mode. startAutomationRun sets the ref in the
            // same tick, so this should always be present.
            const seeded = conversationsRef.current.find((entry) => entry.id === subId);
            if (!seeded) {
                console.error(
                    `[chatoss] spawnSubagent: conversation ${subId} NOT in conversationsRef immediately after startAutomationRun — ` +
                        `the ref-seed invariant is broken and the sub-agent turn will not start.`,
                );
            }
            // 🎼 Mark the sub-agent as 'running' IMMEDIATELY (before the worktree is
            // created and the deferred turn fires). Without this, the wait-count check
            // sees the sub-agent as status-less until runTurn internally calls
            // setRunStatus — so 3 spawned sub-agents show as "Waiting for 1…" instead
            // of "Waiting for 3…". The ref is updated synchronously inside setRunStatus
            // so the orchestrator's turn closure sees it right away.
            setRunStatus(subId, 'running');
            // 🔴 CROSS-SESSION REGISTRY — write-on-spawn. Record this sub-agent in
            // the persisted in-flight registry BEFORE the turn fires (and before
            // the slow worktree creation below) so another session's spawnSubagent
            // dedupe sees it as soon as possible. Cleared when the sub-agent
            // settles (checkSubagent / stopSubagent) or swept as stale (~2h) if
            // this session crashes. Best-effort — a failed write never blocks the
            // spawn.
            await writeInflightSpawn(registryKey, {
                subAgentId: subId,
                orchestratorConversationId: orchestratorId,
                task: opts.task,
                startedAt: Date.now(),
                status: 'running',
            });
            // 🔴 Record the NORMALIZED task title in the orchestrator's CURRENT-turn
            // spawn set. This is what makes the card-less dedupe above a same-turn
            // re-issue guard (and ONLY that): a later spawn_subagent for the SAME
            // task in this same turn finds the title here and dedupes to this
            // sub-agent; a NEW turn starts with an empty set, so a title match
            // against this sub-agent no longer blocks a genuinely new task. The
            // normalized form means a near-identical re-issue ("Settings → Local
            // Servers" vs "Settings Local Servers") collides here too. Mutate a
            // fresh Set on a fresh ref record so the write is visible to a
            // back-to-back spawn in the same tool-call batch (same-tick reads of
            // the ref).
            const turnSpawns = orchestratorTurnSpawnsRef.current[orchestratorId];
            if (turnSpawns) {
                const next = new Set(turnSpawns);
                next.add(normalizedTask);
                orchestratorTurnSpawnsRef.current = { ...orchestratorTurnSpawnsRef.current, [orchestratorId]: next };
            } else {
                orchestratorTurnSpawnsRef.current = { ...orchestratorTurnSpawnsRef.current, [orchestratorId]: new Set<string>([normalizedTask]) };
            }
            // Give the sub-agent its own worktree (the default) and AWAIT it so the
            // worktreePath is on the conversation before the turn starts. Failures fall
            // back to the main checkout rather than blocking the spawn.
            let branch: string | null = null;
            if (useWorktree && projectRoot && hasDesktopBridge()) {
                try {
                    const result = await createWorktree(subId);
                    if (result.ok) {
                        const updated = conversationsRef.current.find((entry) => entry.id === subId);
                        branch = updated?.worktreeBranch ?? null;
                    }
                } catch {
                    // Non-fatal — sub-agent runs in the main checkout.
                }
            }
            // 🎼 Diagnostic: confirm the worktree (if requested) stamped the path onto
            // the conversation in the ref before we fire the turn. If createWorktree
            // raced with a parallel spawn's startAutomationRun ref-seed, the convo
            // could be missing or lack worktreePath — the turn would then resolve the
            // parent root (collision) or bail (no output).
            const preTurnConvo = conversationsRef.current.find((entry) => entry.id === subId);
            if (!preTurnConvo) {
                console.error(
                    `[chatoss] spawnSubagent: conversation ${subId} missing from conversationsRef after createWorktree — ` +
                        `runTurn would bail. Aborting spawn.`,
                );
                setRunStatus(subId, null);
                // The in-flight entry written above must not outlive the aborted
                // spawn — clear it so it never blocks a retry.
                void clearInflightSpawn(registryKey);
                return { id: subId, fresh: true };
            }
            if (useWorktree && projectRoot && hasDesktopBridge() && !preTurnConvo.worktreePath) {
                console.warn(
                    `[chatoss] spawnSubagent: worktree requested for ${subId} but worktreePath is not set — ` +
                        `the sub-agent will run in the main checkout (may collide with siblings).`,
                );
            }
            // Record the sub-agent node on the orchestrator's registry BEFORE the turn
            // starts, so the node appears on the bar immediately (and stays "running"
            // until a check/turn-end settles it).
            const ref: SubagentRef = {
                id: subId,
                task: opts.task,
                model: subModel ?? orchestrator?.model ?? '',
                branch,
                worktree: useWorktree && branch !== null,
                status: 'running',
                summary: null,
                startedAt: Date.now(),
                endedAt: null,
            };
            // 🔼 Stamp the registry node onto the ref SYNCHRONOUSLY (same tick), not
            // just into state. orchestratorSubagentsRef lags a render — it's React
            // state mirrored into the ref by an effect — so a back-to-back second
            // spawn in the SAME tool-call batch (which runs the dedupe through the
            // ref) would not yet see this node, and neither would any read of the
            // registry before React re-renders. The conversationsRef + spawnedThisTurn
            // union covers the subagentScan, but listSubagents / the dedupe read the
            // registry ref directly. Seeding it here — from the CURRENT ref, then
            // appending this node and deduping — keeps it honest the instant the
            // spawn resolves, before state flushes. The blind-overwrite effect below
            // then sets the ref to state on the next render — which ALSO has this node
            // (the setOrchestratorSubagents call right after), so the stamp survives.
            // (The handler no longer re-reads this ref to decide fresh-vs-duplicate —
            // spawnSubagent returns that explicitly now — so the synchronous stamp is
            // purely for the bar UI and the dedupe, not the "wasDup" check.)
            const refPrev = orchestratorSubagentsRef.current;
            orchestratorSubagentsRef.current = dedupeSubagentRegistry({
                ...refPrev,
                [orchestratorId]: [...(refPrev[orchestratorId] ?? []), ref],
            });
            // State uses a functional updater so it chains with any concurrent
            // registry mutation (checkSubagent's status sync, the re-derive effect)
            // rather than stomping it. The ref stamp above is the immediate-read
            // source; this state update is the durable one the bar renders from.
            setOrchestratorSubagents((prev) =>
                dedupeSubagentRegistry({
                    ...prev,
                    [orchestratorId]: [...(prev[orchestratorId] ?? []), ref],
                }),
            );
            // NOW launch the turn — worktreePath + orchestrator link are in place, so
            // runTurn resolves the sub-agent's OWN worktree as its root.
            //
            // 🎼🔴 The parallel-spawn reliability fix. `runTurnRef.current` is assigned
            // synchronously each render (`runTurnRef.current = runTurn`), so it should
            // never be null by the time a spawn reaches here — the turn loop is built
            // once on mount and the ref is populated before any tool can fire. But the
            // original symptom — back-to-back spawns in one tool-call batch where the
            // 2nd/3rd sub-agents produce zero output — points at exactly this call: if
            // `runTurnRef.current` were stale/undefined here, the optional-chain `?.`
            // would silently no-op and NO turn would ever fire for that sub-agent. The
            // `void` (fire-and-forget) means the caller can't tell it never ran.
            //
            // We now (a) capture the ref into a local so the null-check and the call
            // read the SAME value (no TOCTOU between the check and the invocation),
            // (b) log loudly when the ref is null so the failure is visible, and
            // (c) fall back to a setTimeout(0) retry — the ref is repopulated on the
            // next render tick, so deferring one macrotask lets the turn fire once it's
            // back. Without the fallback the sub-agent would be stuck 'running' forever
            // (its status was set above) with no turn driving it, which is the exact
            // "no output" hang.
            const turnOpts = {
                title: opts.task,
                mode: 'auto' as const,
                ...(subModel ? { model: subModel } : {}),
            };
            const fireTurn = (): void => {
                // 🔴 Observe the rejection. This is the ONE call that actually launches a
                // sub-agent, and it is deliberately fire-and-forget (the orchestrator's
                // tool round must not block on the sub-agent's whole run). A bare `void`
                // therefore routes any throw to an unhandled promise rejection that
                // nothing reports — the sub-agent sits at "Working…", dies, and the
                // orchestrator sees a `failed` sub-agent with no output and no reason.
                // runTurn now renders its own errors into the transcript; this is the
                // backstop for a throw that escapes even that.
                void runTurnRef.current?.(subId, [], directedInstructions, turnOpts)?.catch((err) => {
                    console.error(`[chatoss] sub-agent ${subId} ("${opts.task}") turn threw on launch:`, err);
                });
            };
            if (runTurnRef.current) {
                fireTurn();
            } else {
                console.error(
                    `[chatoss] spawnSubagent: runTurnRef.current is null when launching sub-agent ${subId} ` +
                        `("${opts.task}") — deferring the turn to setTimeout(0) so it fires once the ref is repopulated.`,
                );
                setTimeout(fireTurn, 0);
            }
            return { id: subId, fresh: true };
        },
        [startAutomationRun, createWorktree, updateConversation, ensureLoaded],
    );

    // Read a sub-agent's current status + its last assistant message + the
    // ground-truth list of files it changed (across all its turns). The file list
    // complements the sub-agent's self-reported final message — the orchestrator
    // reviews both via check_subagent, so it can see WHAT the sub-agent claimed
    // (the report) and WHAT it actually touched (the recorded fileChanges) without
    // us injecting the full report into its context up front.
    const checkSubagent = useCallback(
        async (orchestratorId: string, subId: string): Promise<{ status: SubagentStatus; summary: string | null; lastAssistant: string | null; filesChanged: { path: string; kind: 'add' | 'modify' }[] } | null> => {
            const sub = conversationsRef.current.find((entry) => entry.id === subId);
            if (!sub || sub.orchestratorId !== orchestratorId) return null;
            // Read from the REFS, not the state — the orchestrator's turn closure
            // captured a stale runStatusById at creation time, so by the time
            // check_subagent fires the sub-agent's 'running' status would be
            // invisible and checkSubagent would wrongly report 'done'/'failed'.
            //
            // 🔴 THE STALE-'running' HANG FIX (2026-09-04). This used to read
            // runStatusById ALONE (`if (live === 'running') status = 'running'`),
            // which made it a SECOND SOURCE OF TRUTH disagreeing with the
            // completion gate. The gate (planOrchestratorResume) resolves status
            // through `effectiveStatus`, which folds the REGISTRY into the live
            // run-status: the registry is stamped SYNCHRONOUSLY by stopSubagent /
            // checkSubagent, while runStatusById only clears once the finished
            // turn's `finally` runs (async — it can lag a full tool-round). So for
            // ~a second after an agent settles, the gate correctly said "settled"
            // while this read still said "running".
            //
            // That window stranded a whole run. The gate fired 'resume' and the
            // engine composed its all-finished notice using THIS status — so the
            // notice contradicted itself ("All 2 sub-agents have finished" above a
            // line reading `— running`). The orchestrator trusts the per-line
            // status (the delegator doctrine has it deliberately NOT re-read
            // sub-agent transcripts), announced it was waiting, and parked
            // FOREVER: the all-finished notice is the batch's TERMINAL event, so
            // nothing fired again. Only a user message unblocked it — after every
            // sub-agent's work and the auto-merge had already succeeded.
            //
            // Resolving through the gate's own `effectiveStatus` means the two can
            // no longer disagree. Pinned by turn/finishedSignalStale.test.ts.
            const live = effectiveStatus(
                subId,
                orchestratorId,
                runStatusByIdRef.current,
                orchestratorSubagentsRef.current,
            );
            let status: SubagentStatus = 'done';
            if (live === 'running') status = 'running';
            else if (live === 'awaiting') status = 'awaiting';
            else {
                // Settled: classify by the last assistant message (reuse the
                // Auto app's markers) — default to done, mark failed/stopped on
                // known failure strings.
                //
                // Seed from the RESOLVED verdict first: effectiveStatus can now
                // hand back the registry's synchronous 'failed'/'stopped' stamp,
                // and a stamped verdict must not be silently downgraded to 'done'
                // just because the prose below carries no marker.
                if (live === 'stopped' || live === 'failed') status = live;
                const last = [...sub.messages].reverse().find((m) => m.role === 'assistant');
                const text = last?.content ?? '';
                if (text.includes('_Stopped._')) status = 'stopped';
                else if (text.includes('Could not reach Ollama') || !text.trim()) status = 'failed';
            }
            const lastAssistant = [...sub.messages].reverse().find((m) => m.role === 'assistant')?.content ?? null;
            const summary = lastAssistant ? lastAssistant.slice(0, 200) : null;
            // Ground-truth file changes: collect every file the sub-agent's turns
            // recorded, deduped by path (keep the latest kind). This is the same
            // recordedChanges the self-verification pass confronts the agent with
            // — the orchestrator gets it too so it can judge real impact, not just
            // the sub-agent's prose.
            const filesChanged: { path: string; kind: 'add' | 'modify' }[] = [];
            const seen = new Map<string, { path: string; kind: 'add' | 'modify' }>();
            for (const message of sub.messages) {
                for (const change of message.fileChanges ?? []) {
                    seen.set(change.path, { path: change.path, kind: change.kind });
                }
            }
            // 🔴 Also read the worktree's actual `git diff` to detect changes the
            // sub-agent made via `run_command` (e.g. `echo > file`, `sed`, `cat
            // <<EOF`) — those don't get recorded as `fileChanges` on the
            // conversation messages, so without this check the orchestrator would
            // falsely see "Files changed: none recorded" even though the worktree
            // has real uncommitted changes. Merge any git-detected files into the
            // recorded set (deduped by path — git wins on kind since it reflects
            // the actual file state).
            if (sub.worktreePath && hasDesktopBridge()) {
                // 🔴 THREE probes, because `git diff HEAD` alone has two blind spots
                // that made real work read as "changed nothing": it does not list
                // UNTRACKED files (a brand-new file written via run_command), and it
                // goes silent the moment the agent COMMITS (the tree then matches
                // HEAD). Either one on its own is enough to make a finished sub-agent
                // look idle, which is exactly what the caller uses to decide whether
                // to respawn it. Every probe folds into the same deduped map, so
                // overlap between them is free.
                const note = (rawPath: string, added: boolean): void => {
                    const filePath = rawPath.trim();
                    // A quoted path means git escaped it (non-ASCII/spaces); skip
                    // rather than record a mangled path.
                    if (!filePath || filePath.startsWith('"')) return;
                    seen.set(filePath, { path: filePath, kind: added ? 'add' : 'modify' });
                };
                // 1 — uncommitted edits to TRACKED files.
                try {
                    const result = await execCommand('git diff --name-status HEAD', sub.worktreePath);
                    if (result.exit_code === 0) {
                        for (const line of result.stdout.split('\n')) {
                            const trimmed = line.trim();
                            if (!trimmed) continue;
                            // Format: A\tpath | M\tpath | D\tpath (renames arrive as
                            // R100\told\tnew — the last field is the current path).
                            const parts = trimmed.split('\t');
                            if (parts.length < 2) continue;
                            note(parts[parts.length - 1], parts[0] === 'A');
                        }
                    }
                } catch {
                    // Non-fatal — the other probes still apply.
                }
                // 2 — UNTRACKED new files (and staged entries). This is the probe that
                // catches `echo … > newfile` / `cat <<EOF > newfile`, which #1 cannot
                // see at all.
                try {
                    const result = await execCommand('git status --porcelain', sub.worktreePath);
                    if (result.exit_code === 0) {
                        for (const line of result.stdout.split('\n')) {
                            if (!line.trim()) continue;
                            // Porcelain v1: two status chars, a space, then the path.
                            const code = line.slice(0, 2);
                            let filePath = line.slice(3);
                            // Renames/copies read as "old -> new"; keep the new path.
                            const arrow = filePath.indexOf(' -> ');
                            if (arrow !== -1) filePath = filePath.slice(arrow + 4);
                            note(filePath, code.includes('A') || code.includes('?'));
                        }
                    }
                } catch {
                    // Non-fatal.
                }
                // 3 — work already COMMITTED to the sub-agent's branch, which neither
                // probe above can see. Merge-base-relative (`base...HEAD`) so this
                // counts only what THIS branch added, not commits that landed on the
                // base branch while the sub-agent worked.
                if (sub.worktreeBaseBranch) {
                    try {
                        const result = await execCommand(
                            `git diff --name-only ${sub.worktreeBaseBranch}...HEAD`,
                            sub.worktreePath,
                        );
                        if (result.exit_code === 0) {
                            for (const line of result.stdout.split('\n')) note(line, false);
                        }
                    } catch {
                        // Non-fatal.
                    }
                }
            }
            for (const entry of seen.values()) filesChanged.push(entry);
            // 🔴 CROSS-SESSION REGISTRY — clear-on-settle. Once this sub-agent is
            // in a terminal state its in-flight entry must not block a future
            // spawn (from this session or another). Idempotent — a repeated
            // check_subagent on an already-settled sub-agent just clears again,
            // and a missing row is success. A still-running/awaiting sub-agent
            // keeps its entry (it IS in flight).
            // 🔴 The key is the one STAMPED on the conversation at spawn
            // (inflightSettleKey), not a recomputation: a recomputed key can
            // drift from the spawn-time key (a card_id passed without an
            // @-attached board, or an orchestrator in a worktree) and leave the
            // real entry blocking re-spawns until it goes stale.
            if (status === 'done' || status === 'failed' || status === 'stopped') {
                void clearInflightSpawn(
                    inflightSettleKey(sub, subagentCardsRef.current[subId]?.cardId ?? null),
                );
            }
            // Sync the registry node so the bar reflects the latest status.
            setOrchestratorSubagents((prev) => {
                const list = prev[orchestratorId] ?? [];
                const updated = list.map((entry) =>
                    entry.id === subId
                        ? {
                              ...entry,
                              status,
                              summary,
                              endedAt:
                                  (entry.status === 'running' || entry.status === 'awaiting') &&
                                  (status === 'done' || status === 'failed' || status === 'stopped')
                                      ? Date.now()
                                      : entry.endedAt,
                          }
                        : entry,
                );
                return dedupeSubagentRegistry({ ...prev, [orchestratorId]: updated });
            });
            return { status, summary, lastAssistant, filesChanged };
        },
        // NB: reads runStatusByIdRef, NOT the runStatusById state (see the comment
        // above about the orchestrator's stale closure), so runStatusById is
        // deliberately NOT a dep — listing it only churned this callback's identity
        // on every run-status transition for no behavioral gain.
        [dedupeSubagentRegistry],
    );

    // Read a sub-agent's FULL live transcript — every user / assistant / tool
    // message in order, as it currently is. This backs the
    // view_subagent_conversation tool: unlike check_subagent (last message +
    // excerpt only), the orchestrator uses this to see EXACTLY what a stuck or
    // long-running sub-agent has done so far. Read-only: building the transcript
    // never touches the sub-agent's run state or its conversation.
    //
    // The visible ChatMessage[] on the conversation holds user + assistant
    // turns; each assistant turn that called tools also carries `replayTurns`
    // (the faithful tool exchange — assistant tool_calls + tool results + the
    // assistant's closing prose). Flattening those inline gives the orchestrator
    // the complete ordered picture (user → assistant call → tool result →
    // assistant prose → next user …) exactly as it would see opening the
    // sub-agent's chat.
    const getSubagentTranscript = useCallback(
        async (
            orchestratorId: string,
            subId: string,
        ): Promise<{
            status: SubagentStatus;
            entries: { role: 'user' | 'assistant' | 'tool'; content: string; toolName?: string }[];
        } | null> => {
            const sub = conversationsRef.current.find((entry) => entry.id === subId);
            if (!sub || sub.orchestratorId !== orchestratorId) return null;
            // Reuse the SAME status classification as check_subagent so the
            // transcript's status line matches what check_subagent would report
            // (the orchestrator may call both on the same sub-agent).
            const live = runStatusByIdRef.current[subId];
            let status: SubagentStatus = 'done';
            if (live === 'running') status = 'running';
            else if (live === 'awaiting') status = 'awaiting';
            else {
                const last = [...sub.messages].reverse().find((m) => m.role === 'assistant');
                const text = last?.content ?? '';
                if (text.includes('_Stopped._')) status = 'stopped';
                else if (text.includes('Could not reach Ollama') || !text.trim()) status = 'failed';
            }
            // Flatten the conversation into an ordered transcript. For each
            // assistant message, prefer its `replayTurns` (the faithful tool
            // exchange) when present — that includes the tool calls, their
            // results, and the assistant's own prose in true order. When an
            // assistant turn made no tool calls (or carries no replayTurns), emit
            // the message content directly. Strip the display-only `⚙` annotation
            // lines from plain content so the orchestrator isn't shown its own
            // annotation format.
            const entries: { role: 'user' | 'assistant' | 'tool'; content: string; toolName?: string }[] = [];
            for (const message of sub.messages) {
                if (message.role === 'user') {
                    entries.push({ role: 'user', content: message.content });
                } else if (message.replayTurns && message.replayTurns.length > 0) {
                    for (const turn of message.replayTurns) {
                        if (turn.role === 'tool') {
                            entries.push({
                                role: 'tool',
                                content: turn.content,
                                toolName: turn.tool_name,
                            });
                        } else if (turn.content.trim()) {
                            // assistant prose (and any user turns folded into replay)
                            entries.push({ role: 'assistant', content: turn.content });
                        }
                    }
                } else if (message.content.trim()) {
                    entries.push({ role: 'assistant', content: message.content });
                }
            }
            return { status, entries };
        },
        // Reads runStatusByIdRef (not the state) for the same staleness reason as
        // check_subagent — see the comment there.
        [],
    );

    // Send a follow-up message to a sub-agent and run a new turn on it. Used to
    // redirect a sub-agent or relay an answer to its ask_question.
    const messageSubagent = useCallback(
        async (orchestratorId: string, subId: string, message: string): Promise<boolean> => {
            const sub = conversationsRef.current.find((entry) => entry.id === subId);
            if (!sub || sub.orchestratorId !== orchestratorId) return false;
            // If the sub-agent is awaiting a question, deliver the message as the
            // answer (the orchestrator is relaying the user's decision). Otherwise
            // inject it as a normal user turn via runTurn (the same primitive
            // startAutomationRun uses — no active-id swap, so the orchestrator
            // stays on screen).
            if (runStatusByIdRef.current[subId] === 'awaiting') {
                const handle = runsRef.current.get(subId);
                if (handle?.answer) {
                    handle.answer(message);
                    return true;
                }
            }
            // 🔴 Running-turn guard: a sub-agent already mid-turn must NOT get a
            // second concurrent runTurn — the two turns clobber each other's
            // conversation writes, and the aborted first turn's finally can then
            // misread the transcript (the "failed to launch" check) and RESTART
            // the sub-agent with a fresh [] history, discarding its real work.
            // message_subagent's whole purpose is relaying an answer to a paused
            // question; a running sub-agent should be read with check_subagent,
            // not messaged. If a live turn exists for this sub-agent, queue the
            // message instead of racing it — it drains as the next user turn
            // once the current turn ends (the queued-turn machinery already
            // guards this for the main chat).
            if (runsRef.current.has(subId)) {
                const entry: QueuedMessage = { id: createId(), content: message };
                queuedRef.current = {
                    ...queuedRef.current,
                    [subId]: [...(queuedRef.current[subId] ?? []), entry],
                };
                setQueuedById((prev) => ({ ...prev, [subId]: [...(prev[subId] ?? []), entry] }));
                return true;
            }
            const history = await ensureLoaded(subId);
            // runTurnRef.current is populated synchronously (runTurnRef.current =
            // runTurn) before any tool can fire, so reading it at call time is
            // safe even though the ref is declared later in the hook body.
            await runTurnRef.current?.(subId, history, message);
            return true;
        },
        // Reads runStatusByIdRef, not the state — see checkSubagent.
        [ensureLoaded],
    );

    // Stop a running sub-agent mid-turn (the equivalent of the Stop button).
    const stopSubagent = useCallback(
        (orchestratorId: string, subId: string): boolean => {
            const sub = conversationsRef.current.find((entry) => entry.id === subId);
            if (!sub || sub.orchestratorId !== orchestratorId) return false;
            stop(subId);
            // 🔴 Clear runStatusById IMMEDIATELY so the SubAgentTranscript's
            // "Working…" indicator disappears the instant the user clicks Stop,
            // not whenever the aborted turn's finally eventually drains. Without
            // this, runStatusById[subId] stays 'running' (the finally's
            // setRunStatus(null) lags by a full tool-round or may never fire if
            // the sub-agent is stuck in a degenerate loop), so the UI looks like
            // the sub-agent is still running even after it was stopped.
            setRunStatus(subId, null);
            // 🔴 CROSS-SESSION REGISTRY — clear-on-stop. A stopped sub-agent is
            // settled: its in-flight entry must not block a future spawn (from
            // this session or another). Idempotent — a missing row is success.
            // The key is the one STAMPED on the conversation at spawn
            // (inflightSettleKey), not a recomputation — see checkSubagent.
            void clearInflightSpawn(
                inflightSettleKey(sub, subagentCardsRef.current[subId]?.cardId ?? null),
            );
            setOrchestratorSubagents((prev) => {
                const list = prev[orchestratorId];
                if (!list) return prev;
                // Update every entry with this id (defensive against any duplicate
                // registry state) and then dedupe.
                const updated = list.map((entry) =>
                    entry.id === subId ? { ...entry, status: 'stopped' as SubagentStatus, endedAt: Date.now() } : entry,
                );
                return dedupeSubagentRegistry({ ...prev, [orchestratorId]: updated });
            });
            return true;
        },
        [stop, dedupeSubagentRegistry],
    );

    // ── 🎼 A PARKED ORCHESTRATOR SURVIVES A WEB-VIEW RESTART ───────────────────────────
    //
    // 🔴 THE INCIDENT (owner-reported 2026-10-19): macOS killed the window's web content
    // process while an orchestrator was parked on three parallel sub-agents. Every turn
    // died at once, and everything the auto-resume lived on — `pendingSubagentsRef`, the
    // run statuses, the watched snapshot — is in memory, so nothing was waiting for
    // anything any more. The orchestrator idled until the user typed "did you finish?",
    // and then found all three sub-agents had died without committing. Meanwhile the
    // re-derive at mount stamped every sub-agent `done`, and check_subagent called a
    // turn that was cut off mid-edit `done` too.
    //
    // THE FIX (rules: turn/reloadRecovery.ts, pure + unit-tested). The park is written
    // down (`subagentWait`, by parkOnSubagents above) and a sub-agent's unfinished turn
    // is recognisable from what SQLite already holds (`turnLive` survives, every normal
    // turn end clears it). At boot the engine finds a park whose owner is provably dead,
    // classifies its sub-agents, and either CONTINUES the interrupted ones on their own
    // conversations and re-parks the orchestrator (a restart of this window while the
    // user is sitting there), re-arms the settle (nothing was cut off), or leaves a
    // Resume CARD (a relaunch, a crash loop, a backend that is down). Never silence.
    //
    // 🔴 Everything below reads refs or mount-stable callbacks only, because the effects
    // that drive it run once or on a backend change — the mount-only-closure rule
    // (AGENTS.md "Code agent engine invariants").
    const recoveryBootRef = useRef<{
        me: RunOwner;
        liveWindows?: ReadonlySet<string>;
        restarted: boolean;
        at: number;
    } | null>(null);
    const recoveryBusyRef = useRef<Set<string>>(new Set());

    // A registry node for a sub-agent the registry does not know yet (the mount re-derive
    // has not produced it). Same shape that effect builds.
    const subagentRefOf = useCallback((id: string): SubagentRef | null => {
        const sub = conversationsRef.current.find((entry) => entry.id === id);
        if (!sub) return null;
        return {
            id: sub.id,
            task: sub.orchestratorTask ?? sub.title ?? 'sub-agent',
            model: sub.orchestratorModel ?? sub.model ?? '',
            branch: sub.worktreeBranch ?? null,
            worktree: Boolean(sub.worktreePath),
            status: 'done',
            summary: null,
            startedAt: sub.createdAt,
            endedAt: sub.updatedAt,
        };
    }, []);

    // A notice (and, when the engine only offers, the Resume card) on the orchestrator's
    // transcript. A NOTICE-ONLY assistant message — empty content, a `notice` — the same
    // shape noticeInConversation writes: history building drops an assistant turn with no
    // prose, so it never reaches the model and never becomes a second consecutive
    // assistant turn (which strict providers reject).
    const appendRecoveryNotice = useCallback(
        (orchestratorId: string, notice: string, batch?: InterruptedBatch, messageId?: string) => {
            updateConversation(orchestratorId, (conversation) => {
                // A stub's `messages` is empty because it is not loaded: appending would look
                // like a wipe on the next save.
                if (conversation.messagesLoaded === false) return conversation;
                // A DERIVED id (recoveryMessageId) makes this idempotent — two windows recovering
                // the same park must not each append a copy of the card.
                if (messageId && conversation.messages.some((entry) => entry.id === messageId)) return conversation;
                return {
                    ...conversation,
                    messages: [
                        ...conversation.messages,
                        {
                            id: messageId ?? createId(),
                            role: 'assistant' as const,
                            content: '',
                            notice,
                            ...(batch ? { interruptedBatch: batch } : {}),
                            timestamp: Date.now(),
                        },
                    ],
                };
            });
        },
        [updateConversation],
    );

    // Park the orchestrator on `ids` again: the in-memory wait the auto-resume watches
    // AND the durable record, owned by THIS page now. The auto-resume effect then takes
    // over exactly as if the orchestrator had just parked.
    const reparkOrchestrator = useCallback(
        (orchestratorId: string, ids: readonly string[], recoveries: number) => {
            const merged = Array.from(new Set([...(pendingSubagentsRef.current[orchestratorId] ?? []), ...ids]));
            pendingSubagentsRef.current = { ...pendingSubagentsRef.current, [orchestratorId]: merged };
            for (const id of ids) delete watchedSubagentStatusRef.current[id];
            updateConversation(orchestratorId, (conversation) => ({
                ...conversation,
                subagentWait: makeSubagentWait({ ids: merged, at: Date.now(), owner: runOwnerRef.current, recoveries }),
            }));
            setRunStatus(orchestratorId, 'running');
        },
        [updateConversation, setRunStatus],
    );

    // CONTINUE each interrupted sub-agent on its OWN conversation — same history, same
    // worktree, NOT a respawn — and re-park the orchestrator on them. The follow-up turn
    // is the same primitive the time-box nudge and message_subagent use.
    const continueInterruptedSubagents = useCallback(
        async (orchestratorId: string, subIds: readonly string[], cause: RecoveryCause, recoveries: number): Promise<string[]> => {
            const toStart: { id: string; history: ChatMessage[]; model: string | undefined }[] = [];
            for (const id of subIds) {
                const sub = conversationsRef.current.find((entry) => entry.id === id);
                if (!sub || sub.orchestratorId !== orchestratorId) continue;
                // Already live — the user got there first, or the button was clicked twice.
                // Never a second concurrent turn on one conversation (each would REPLACE the
                // other's messages).
                if (runsRef.current.has(id) || runStatusByIdRef.current[id]) continue;
                const loaded = await ensureLoaded(id);
                toStart.push({
                    id,
                    // 🔴 runTurn REPLACES a conversation's messages with [history, user, assistant],
                    // so the dead turn is finalised IN the history it is handed — patching state
                    // alone would be overwritten by the stale snapshot.
                    history: finalizeInterruptedMessages(loaded, cause),
                    model: sub.orchestratorModel ?? sub.model ?? undefined,
                });
            }
            if (toStart.length === 0) return [];
            const started = toStart.map((entry) => entry.id);
            // 1. The registry says RUNNING first, synchronously (ref AND state). A terminal
            //    registry entry outranks a live 'running' status in the auto-resume decision,
            //    so an entry left `done` for even one render while the wait is armed would
            //    resume the orchestrator on sub-agents that are about to run.
            const resumedAt = Date.now();
            orchestratorSubagentsRef.current = markRegistryRunning(orchestratorSubagentsRef.current, orchestratorId, started, subagentRefOf, resumedAt);
            setOrchestratorSubagents((prev) =>
                dedupeSubagentRegistry(markRegistryRunning(prev, orchestratorId, started, subagentRefOf, resumedAt)),
            );
            // 2. Every one is marked running BEFORE the wait is armed, for the same reason the
            //    spawn does it: the wait-count and the completion gate read the status map.
            for (const id of started) setRunStatus(id, 'running');
            // 3. Arm the wait + the indicator.
            reparkOrchestrator(orchestratorId, started, recoveries);
            setWaitingForSubagents({ orchestratorId, label: waitingLabel(started.length) });
            // 4. Launch. Fire-and-forget like the spawn, but NEVER unobserved: a turn that cannot
            //    start must not leave the sub-agent 'running' forever.
            for (const entry of toStart) {
                const turn = runTurnRef.current?.(entry.id, entry.history, subagentResumeMessage(cause), {
                    mode: 'auto',
                    ...(entry.model ? { model: entry.model } : {}),
                });
                void Promise.resolve(turn).catch((error: unknown) => {
                    console.error(`[chatoss] recovery: continuing sub-agent ${entry.id} failed to start:`, error);
                    setRunStatus(entry.id, null);
                    const now = Date.now();
                    orchestratorSubagentsRef.current = markRegistryInterrupted(orchestratorSubagentsRef.current, orchestratorId, [entry.id], subagentRefOf, now);
                    setOrchestratorSubagents((prev) =>
                        dedupeSubagentRegistry(markRegistryInterrupted(prev, orchestratorId, [entry.id], subagentRefOf, now)),
                    );
                });
            }
            return started;
        },
        [ensureLoaded, reparkOrchestrator, setRunStatus, subagentRefOf, dedupeSubagentRegistry],
    );

    // The verdict for ONE orchestrator whose park record belongs to a dead owner.
    const recoverOrchestrator = useCallback(
        async (orchestratorId: string): Promise<void> => {
            const boot = recoveryBootRef.current;
            if (!boot) return;
            const orchestrator = conversationsRef.current.find((entry) => entry.id === orchestratorId);
            const wait = orchestrator?.subagentWait;
            // A live owner's record (this page's own park, or another live window's): no
            // hydration, no work.
            if (!orchestrator || !wait || !isOwnerDead(wait.owner, boot.me, boot.liveWindows)) return;
            // Hydrate everything the verdict reads — sidebar stubs carry no messages.
            const loaded = new Map<string, ChatMessage[]>();
            for (const id of [orchestratorId, ...wait.ids]) {
                if (conversationsRef.current.some((entry) => entry.id === id)) loaded.set(id, await ensureLoaded(id));
            }
            const subs: RecoveryConversation[] = [];
            for (const id of wait.ids) {
                const sub = conversationsRef.current.find((entry) => entry.id === id);
                if (!sub) continue;
                subs.push({ id, orchestratorId: sub.orchestratorId, messages: loaded.get(id) ?? sub.messages, messagesLoaded: true });
            }
            const modelOf = (id: string): string | undefined => {
                const sub = conversationsRef.current.find((entry) => entry.id === id);
                return sub?.orchestratorModel ?? sub?.model ?? undefined;
            };
            const chatNow = chatRef.current;
            let backend = backendStateFor(
                [orchestrator.model, ...wait.ids.map(modelOf)].filter((model): model is string => Boolean(model)),
                {
                    ollamaState: chatNow.ollamaState,
                    installedModels: new Map(chatNow.models.map((model) => [model.name, model.capabilities !== undefined])),
                    isCloud: isCloudModelName,
                    isCustom: isCustomModelName,
                },
            );
            if (backend === 'checking' && Date.now() - boot.at > RECOVERY_BACKEND_DEADLINE_MS) backend = 'unavailable';
            const plan = planRecovery({
                orchestrator: { id: orchestratorId, subagentWait: wait },
                conversations: subs,
                me: boot.me,
                liveWindows: boot.liveWindows,
                restartedThisWindow: boot.restarted,
                backend,
            });
            if (plan.action === 'wait') return; // retried when the backend settles (the pump effect below)
            console.info(
                `[chatoss] recovering parked orchestrator ${orchestratorId}: ${plan.action} (${plan.cause}) — ` +
                    `${plan.interrupted.length} interrupted, ${plan.settled.length} settled, ${plan.missing.length} missing. ${plan.reason}.`,
            );
            const taskById = new Map(
                plan.ids.map((id) => {
                    const sub = conversationsRef.current.find((entry) => entry.id === id);
                    return [id, sub?.orchestratorTask ?? sub?.title ?? id] as const;
                }),
            );
            switch (plan.action) {
                case 'none': {
                    if (plan.recordDead) clearSubagentWait(orchestratorId);
                    return;
                }
                case 'continue': {
                    appendRecoveryNotice(orchestratorId, orchestratorRecoveryNote(plan, taskById), undefined, recoveryMessageId(wait));
                    const started = await continueInterruptedSubagents(orchestratorId, plan.interrupted, plan.cause, plan.recoveries + 1);
                    // Nothing could be started (every one is already live, or no longer linked to this
                    // orchestrator): the dead park record has nothing left to describe — erase it, or
                    // every boot and every backend change would "recover" the same nothing again.
                    if (started.length === 0) clearSubagentWait(orchestratorId);
                    return;
                }
                case 'rearm': {
                    appendRecoveryNotice(orchestratorId, orchestratorRecoveryNote(plan, taskById), undefined, recoveryMessageId(wait));
                    reparkOrchestrator(orchestratorId, plan.ids, plan.recoveries + 1);
                    return;
                }
                case 'offer': {
                    // No turn follows to carry the finalised history, so the STORED transcripts
                    // are finalised directly: the stale turnLive goes, and the note (which starts
                    // with the stop marker) makes every status read say stopped — never done.
                    const now = Date.now();
                    for (const id of plan.interrupted) {
                        updateConversation(id, (conversation) =>
                            conversation.messagesLoaded === false
                                ? conversation
                                : { ...conversation, messages: finalizeInterruptedMessages(conversation.messages, plan.cause) },
                        );
                    }
                    orchestratorSubagentsRef.current = markRegistryInterrupted(orchestratorSubagentsRef.current, orchestratorId, plan.interrupted, subagentRefOf, now);
                    setOrchestratorSubagents((prev) =>
                        dedupeSubagentRegistry(markRegistryInterrupted(prev, orchestratorId, plan.interrupted, subagentRefOf, now)),
                    );
                    appendRecoveryNotice(orchestratorId, orchestratorRecoveryNote(plan, taskById), buildInterruptedBatch(plan, taskById, now), recoveryMessageId(wait));
                    // The card is the durable record from here; the park record would only have the
                    // next boot offer the same thing again.
                    clearSubagentWait(orchestratorId);
                    if (activeIdRef.current !== orchestratorId) markUnread(orchestratorId);
                    return;
                }
            }
        },
        [
            ensureLoaded,
            clearSubagentWait,
            appendRecoveryNotice,
            continueInterruptedSubagents,
            reparkOrchestrator,
            updateConversation,
            subagentRefOf,
            dedupeSubagentRegistry,
            markUnread,
        ],
    );

    const recoverParkedOrchestrators = useCallback(async (): Promise<void> => {
        if (!recoveryBootRef.current) return;
        for (const entry of conversationsRef.current) {
            if (!entry.subagentWait || recoveryBusyRef.current.has(entry.id)) continue;
            recoveryBusyRef.current.add(entry.id);
            try {
                await recoverOrchestrator(entry.id);
            } catch (error) {
                console.error(`[chatoss] recovering the parked orchestrator ${entry.id} failed:`, error);
            } finally {
                recoveryBusyRef.current.delete(entry.id);
            }
        }
    }, [recoverOrchestrator]);
    const recoverParkedOrchestratorsRef = useRef(recoverParkedOrchestrators);
    recoverParkedOrchestratorsRef.current = recoverParkedOrchestrators;

    // Boot: learn who we are, and — only when something is parked — whether this boot was a
    // web-view restart and which windows exist, then recover. Runs once.
    useEffect(() => {
        let cancelled = false;
        let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
        void (async () => {
            // The authoritative identity first, ALWAYS: every park written from here on carries it.
            const me = await resolveRunOwner();
            if (cancelled) return;
            runOwnerRef.current = me;
            if (!conversationsRef.current.some((entry) => entry.subagentWait)) return;
            const [liveWindows, restart] = await Promise.all([liveWindowLabels(), whenWebviewRestartKnown()]);
            if (cancelled) return;
            recoveryBootRef.current = { me, liveWindows, restarted: restart !== null, at: Date.now() };
            await recoverParkedOrchestratorsRef.current();
            // A backend still being checked is retried by the effect below when it changes;
            // one that never settles is abandoned for a card at the deadline.
            deadlineTimer = setTimeout(() => void recoverParkedOrchestratorsRef.current(), RECOVERY_BACKEND_DEADLINE_MS + 1000);
        })();
        return () => {
            cancelled = true;
            if (deadlineTimer) clearTimeout(deadlineTimer);
        };
    }, []);

    // The backend settled (Ollama answered, the model list loaded, its capabilities
    // arrived): retry whatever was waiting on it. A no-op before the boot effect above
    // has published its inputs, and for any orchestrator whose park is not dead.
    useEffect(() => {
        void recoverParkedOrchestratorsRef.current();
    }, [chat.ollamaState, chat.models]);

    // The Resume button on the "N sub-agents were interrupted" card.
    const resumeInterruptedBatch = useCallback(
        async (orchestratorId: string, messageId: string): Promise<void> => {
            const orchestrator = conversationsRef.current.find((entry) => entry.id === orchestratorId);
            const batch = orchestrator?.messages.find((entry) => entry.id === messageId)?.interruptedBatch;
            if (!orchestrator || !batch || batch.status !== 'pending') return;
            const waitedOn = batch.ids.length > 0 ? batch.ids : batch.tasks.map((entry) => entry.id);
            const chatNow = chatRef.current;
            const models = waitedOn
                .map((id) => {
                    const sub = conversationsRef.current.find((entry) => entry.id === id);
                    return sub?.orchestratorModel ?? sub?.model ?? undefined;
                })
                .filter((model): model is string => Boolean(model));
            if (
                backendStateFor(models, {
                    ollamaState: chatNow.ollamaState,
                    installedModels: new Map(chatNow.models.map((model) => [model.name, model.capabilities !== undefined])),
                    isCloud: isCloudModelName,
                    isCustom: isCustomModelName,
                }) === 'unavailable'
            ) {
                // The card stays pending: it still works the moment the backend is back.
                appendRecoveryNotice(
                    orchestratorId,
                    'Cannot resume the sub-agents yet — the model they were using is not available (is Ollama running and the model installed?). The Resume button above still works once it is.',
                );
                return;
            }
            // Mark first: a double click must not start the batch twice.
            patchMessage(orchestratorId, messageId, { interruptedBatch: { ...batch, status: 'resumed' } });
            if (batch.ids.length > 0) {
                await continueInterruptedSubagents(orchestratorId, batch.ids, batch.cause, 0);
            } else {
                // Everything had already finished while ChatOSS was closed: only the orchestrator never
                // heard. Re-arm the settle (merge → verify → the finished signal).
                reparkOrchestrator(orchestratorId, waitedOn, 0);
            }
        },
        [appendRecoveryNotice, continueInterruptedSubagents, patchMessage, reparkOrchestrator],
    );
    const dismissInterruptedBatch = useCallback(
        (orchestratorId: string, messageId: string) => {
            const orchestrator = conversationsRef.current.find((entry) => entry.id === orchestratorId);
            const batch = orchestrator?.messages.find((entry) => entry.id === messageId)?.interruptedBatch;
            if (!batch || batch.status !== 'pending') return;
            patchMessage(orchestratorId, messageId, { interruptedBatch: { ...batch, status: 'dismissed' } });
        },
        [patchMessage],
    );

    // ⏱️ The callbacks the stuck-loop detector's 7-minute tick invokes, held in
    // a ref and reassigned every render (the same pattern as runTurnRef above).
    // The detector's interval deliberately depends on `hasRunningSubagents` ALONE:
    // listing these as deps would tear down and recreate the interval on any render
    // where one changed identity, restarting the 7-minute clock each time — and if
    // that happened often enough the detector would never fire at all. That failure
    // is silent and looks exactly like "no sub-agent was ever stuck", so it is worth
    // designing out rather than auditing the stability of three callback chains.
    // Reading them through this ref keeps the interval stable AND the calls current,
    // so neither the stale-closure bug nor the never-fires bug is possible.
    // (spawnSubagent stays in the object so any future engine path that re-introduces
    // an in-flight respawn reads a CURRENT closure, never a frozen one.)
    const stuckLoopOpsRef = useRef({ spawnSubagent, stopSubagent, setRunStatus });
    stuckLoopOpsRef.current = { spawnSubagent, stopSubagent, setRunStatus };

    // List all sub-agents for an orchestrator (for the list_subagents tool + the
    // bar). Syncs statuses from runStatusById first so the returned list is live.
    const listSubagents = useCallback(
        (orchestratorId: string): SubagentRef[] => {
            const list = orchestratorSubagentsRef.current[orchestratorId] ?? [];
            // Refresh statuses from the live run-status ref. When a sub-agent is
            // no longer running/awaiting but the registry still says 'running'
            // (stamped at spawn and never updated on natural turn-end), settle
            // it by checking for a final assistant message — done if it has
            // output, failed otherwise. This prevents the orchestrator's
            // list_subagents tool from reporting stale 'running' status.
            return list.map((entry) => {
                const live = runStatusByIdRef.current[entry.id];
                if (live === 'running') return { ...entry, status: 'running' as SubagentStatus };
                if (live === 'awaiting') return { ...entry, status: 'awaiting' as SubagentStatus };
                if (entry.status === 'running') {
                    const sub = conversationsRef.current.find((c) => c.id === entry.id);
                    const hasAssistant = sub?.messages?.some(
                        (m) => m.role === 'assistant' && (m.content?.trim() || m.runningTool),
                    );
                    return { ...entry, status: (hasAssistant ? 'done' : 'failed') as SubagentStatus };
                }
                return entry;
            });
        },
        // Reads runStatusByIdRef + conversationsRef, not the state — see checkSubagent.
        [],
    );

    // Re-derive the orchestratorSubagents registry from persisted conversations on
    // mount / when conversations load — so a reload restores the bar nodes for an
    // orchestrator whose sub-agents are persisted (linked by orchestratorId).
    useEffect(() => {
        // Group sub-agent conversations by their orchestratorId.
        const byOrch: Record<string, SubagentRef[]> = {};
        for (const c of conversations) {
            if (c.orchestratorId) {
                const list = byOrch[c.orchestratorId] ?? [];
                const live = runStatusById[c.id];
                let status: SubagentStatus = 'done';
                if (live === 'running') status = 'running';
                else if (live === 'awaiting') status = 'awaiting';
                list.push({
                    id: c.id,
                    task: c.orchestratorTask ?? c.title ?? 'sub-agent',
                    model: c.orchestratorModel ?? c.model ?? '',
                    branch: c.worktreeBranch ?? null,
                    worktree: Boolean(c.worktreePath),
                    status,
                    summary: null,
                    startedAt: c.createdAt,
                    endedAt: c.updatedAt,
                });
                byOrch[c.orchestratorId] = list;
            }
        }
        // Only adopt entries we don't already track (don't clobber live status /
        // summaries the running session has built). Merge: keep existing nodes,
        // add any persisted sub-agents not yet in the registry, then dedupe by id
        // so React batching races never leave two nodes for the same conversation.
        setOrchestratorSubagents((prev) => {
            const next = { ...prev };
            for (const [orchId, subs] of Object.entries(byOrch)) {
                const existing = prev[orchId] ?? [];
                const existingIds = new Set(existing.map((entry) => entry.id));
                const merged = [...existing, ...subs.filter((entry) => !existingIds.has(entry.id))];
                if (merged.length > 0) next[orchId] = merged;
            }
            return dedupeSubagentRegistry(next);
        });
        // Run once on mount + when the conversation set materially changes (a
        // reload). Not on every message tick — the registry is updated directly
        // by spawn/check/stop above.
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [conversations.length, conversations.filter((c) => c.orchestratorId).length]);

    // 🎼 Orchestrate: resume an orchestrator's turn when all the sub-agents it's
    // waiting on have finished. The orchestrator ended its turn with status
    // 'awaiting' + a "Waiting for sub-agents…" indicator after spawning (see the
    // break in streamAssistantReply). This effect watches runStatusById; when
    // every waited-on sub-agent is no longer running, it sends a LIGHTWEIGHT
    // "finished" signal — just each sub-agent's conversation id + task name +
    // status — and instructs the orchestrator to call check_subagent to read
    // each one's full report. This deliberately does NOT inject the full report
    // text: dumping potentially huge reports into the orchestrator's context
    // before it's ready to process them would bloat it, and (worse) the
    // orchestrator would "wake up" after the FIRST sub-agent finishes and review
    // it before the rest of a parallel batch has completed. The batch-waiting
    // allDone check below keeps it asleep until ALL pending sub-agents are done,
    // and the short signal lets it then pull the details via check_subagent on
    // demand — enabling true parallel spawning.
    //
    // A sub-agent in 'awaiting' state is treated as DONE — sub-agents run in the
    // background with no user to answer a question or approve a command, so an
    // 'awaiting' sub-agent is stuck and should not block the auto-resume. The
    // ask_question / approveCommand dispatchers auto-answer / auto-deny for
    // sub-agents, but this is a defensive backstop.
    useEffect(() => {
        const pending = pendingSubagentsRef.current;
        const orchIds = Object.keys(pending).filter((id) => pending[id].length > 0);
        if (orchIds.length === 0) return;
        // 🔴 The "should we resume the orchestrator now?" decision is extracted
        // into the pure helper planOrchestratorResume (see turn/resumeSettle.ts)
        // so it is unit-tested rather than buried in this live effect. It folds
        // the registry into the live run-status (effectiveStatus), runs the
        // anyWatchedChanged optimization gate, the allDone check, and the
        // intermission guard — returning 'resume' / 'intermission' / 'wait'
        // per orchestrator plus the updated watched snapshot. The behaviour is
        // IDENTICAL to the inline logic it replaces; this just makes a
        // regression in it fail a test (resumeSettle.test.ts) instead of a
        // user. The gate's execCommand timeout (the actual lost-resume fix) is
        // applied below where the gate runs.
        const decision = planOrchestratorResume({
            pendingByOrch: pending,
            runStatusById,
            registryByOrch: orchestratorSubagents,
            watched: watchedSubagentStatusRef.current,
            // runsRef is a Map<id, run-handle>; the intermission guard only
            // needs the KEYS (which orchestrators have a live run right now).
            liveRuns: new Set(runsRef.current.keys()),
            stuckRespawning: subagentStuckRespawningRef.current,
        });
        // Fold the helper's snapshot updates into the ref (mirrors the old
        // inline `watched[subId] = now` mutation).
        for (const [subId, status] of Object.entries(decision.watchedNext)) {
            watchedSubagentStatusRef.current[subId] = status;
        }
        if (!decision.anyWatchedChanged) return;
        for (const orchId of orchIds) {
            const action = decision.perOrch[orchId];
            // 'wait' → a sub-agent is still running (or being respawned): skip.
            // 'intermission' → all settled but the orchestrator is mid-turn
            //   (the user messaged it, or its own auto-verify is still running).
            //   Do NOT fire a second concurrent turn — the turn's finally re-arms
            //   the decision (deletes the watched snapshot) so the next scan
            //   sees the reset as a change and fires the resume. Leave
            //   pendingSubagentsRef intact for that.
            if (action !== 'resume') continue;
            const subIds = pending[orchId];
            // 🔴 MERGE-COVERAGE FIX (real incident, 2026-09-10): the pending list
            // can lose a finished sub-agent — an aborted orchestrator turn clears
            // it wholesale (see the stop/abort cleanup), and a sub-agent that
            // dropped out is then NEVER merged: its worktree (possibly with
            // UNCOMMITTED work) sits on disk forever and its work is silently
            // lost. The registry is the durable record of every sub-agent this
            // orchestrator spawned, so fold in any registry entry that is
            // terminal AND still has a worktree on disk. mergeWorktree is a
            // no-op for already-merged ones (no worktreePath), so the union is
            // safe and idempotent.
            const registry = orchestratorSubagentsRef.current[orchId] ?? [];
            const extraIds = registry
                .filter((entry) => !subIds.includes(entry.id))
                .filter((entry) => {
                    if (
                        entry.status !== 'done' &&
                        entry.status !== 'failed' &&
                        entry.status !== 'stopped' &&
                        entry.status !== 'awaiting'
                    ) {
                        return false;
                    }
                    const convo = conversationsRef.current.find((c) => c.id === entry.id);
                    return Boolean(convo?.worktreePath);
                })
                .map((entry) => entry.id);
            const mergeIds = [...subIds, ...extraIds];
            // Clear the wait. 🔴 Spread the CURRENT ref, not the `pending`
            // snapshot captured at the top of the effect — when two orchestrators
            // are pending at once, spreading the stale snapshot here RESTORES the
            // other orchestrator's just-cleared entry, un-clearing its wait and
            // leaving it parked forever (its sub-agents are done but the ref still
            // lists them, so the finally's stillWaiting check preserves 'running').
            pendingSubagentsRef.current = { ...pendingSubagentsRef.current, [orchId]: [] };
            setWaitingForSubagents(null);
            const orch = conversationsRef.current.find((entry) => entry.id === orchId);
            if (!orch) continue;
            // Build a LIGHTWEIGHT "finished" signal: just each sub-agent's
            // conversation id + task name + status. The orchestrator pulls the
            // full reports on demand via check_subagent — this keeps its context
            // lean (no huge report blobs injected before it's ready to process
            // them) and is what lets a parallel batch all finish before the
            // orchestrator wakes up to review. Reuse checkSubagent for the status
            // so the signal uses the SAME rich classification (done / failed /
            // stopped / awaiting) the orchestrator will later see from the tool,
            // and so the registry node is synced to the settled status.
            //
            // 🔴 checkSubagent is now async (it reads the worktree's git diff to
            // detect unrecorded changes), so the per-orchId block runs in an async
            // IIFE. The orchestrator's turn resume fires inside it after all
            // sub-agents are checked.
            // 🎼 PROGRESS-INDICATOR OWNERSHIP for this resume batch. The IIFE below
            // paints `resumePhase` as it advances; when it successfully hands the
            // results to the orchestrator it sets this flag, and the RESUMED TURN
            // then owns the indicator (its 'synthesizing' label stays up for the
            // LLM round instead of flashing for a single render). Every other exit
            // — an early return, a throw — leaves it false, and the `.finally()`
            // below clears the phase. That `.finally()` IS the required cleanup
            // guard: it is the zero-re-indent equivalent of wrapping the whole
            // 570-line body in try/finally, and it covers normal completion, the
            // two early `return`s, AND a throw. This engine has a KNOWN recurring
            // defect where UI state set before an `await` is never cleared because
            // there is no such guard — do not remove it.
            let phaseHandedOff = false;
            void (async () => {
                const signalLines: string[] = [];
                const mergedPaths: string[] = [];
                // ✅ Did this batch actually put anything NEW on the parent branch?
                // Accumulated from each merge's own authoritative
                // `git diff base...branch` count (see mergeLandedWork), and read by
                // planVerifyGate below to skip the post-merge verification gate when
                // the branch is provably unchanged — the single longest phase, for a
                // batch where it can only re-verify what was already green.
                let anyWorkLanded = false;
                // 🎼 Phase 1 of the previously-SILENT window: the stuck-index
                // recovery below is the first thing that runs after the
                // "Waiting for N sub-agents…" indicator disappears.
                setResumePhase({ orchestratorId: orchId, phase: 'recovering' });
                // 🔴 PRE-MERGE STUCK-INDEX RECOVERY. A previous sub-agent merge that
                // conflicted (and whose Merge agent failed to resolve it, or was
                // interrupted) leaves the parent git index in a merging state with
                // unmerged paths. Once that happens, `git merge --no-ff` refuses to
                // run ("you need to resolve your current index first"), so EVERY
                // subsequent sub-agent merge in this batch cascades into failure and
                // the work has to be redone. Clear that stuck state ONCE, in the
                // orchestrator's project root (where the merges land), BEFORE the
                // per-sub-agent merge loop. `git reset --merge` discards only the
                // conflicted index entries — committed work on the branch is never
                // lost. Best-effort: a failure here just proceeds (the merge will
                // then surface the real error). This is the "self-heal before
                // cascading failures" fix for the stuck-index bug.
                // 🔴 Guarded: this IIFE runs AFTER the resume decision cleared the
                // pending list, so an UNGUARDED throw here would be discarded by the
                // `void` wrapper and strand the resume forever (the effect could
                // never re-fire). Every await that can throw is wrapped so a
                // failure degrades to a signal line, never a lost resume.
                if (orch.projectRoot) {
                    try {
                        const stuck = await recoverStuckGitIndex(orch.projectRoot);
                        if (stuck.recovered) {
                            signalLines.push(`  ↳ self-heal: cleared a stuck git index before merging (${stuck.detail})`);
                            console.warn(
                                `[chatoss] auto-resume: recovered a stuck git index in ${orch.projectRoot} before the sub-agent merge batch — ${stuck.detail}.`,
                            );
                        }
                    } catch (recoverErr) {
                        console.warn(
                            `[chatoss] auto-resume: stuck-index recovery failed in ${orch.projectRoot} (continuing — the merge will surface the real error):`,
                            recoverErr,
                        );
                    }
                }
                // 🎼 Collect the failed/stopped sub-agents (and their last-assistant
                // text as the failure reason) so the orchestrator's resume signal can
                // carry each one. 🔴 RESPONSIBILITY FIX: the engine NO LONGER
                // auto-respawns them — the previous engine-level retry loop was the
                // "sub-agent restarts the same task in a loop" failure mode (the
                // retry got only a re-stated goal, not the transcript, so it blindly
                // re-did work that already existed). A failed/stopped sub-agent is
                // now surfaced to the orchestrator, which is the ONLY owner of the
                // respawn decision: it can read the conversation
                // (check_subagent / view_subagent_conversation), judge whether the
                // work actually landed (filesChanged + the merge result), and
                // re-delegate with full context. A successfully-merged sub-agent is
                // never touched. The old per-lineage engine retry budget
                // (SUBAGENT_MAX_ENGINE_RETRIES) is retired with it — an
                // orchestrator that decides to respawn mints a brand-new
                // conversation, and its judgment is the bound.
                const failedSubagents: { subId: string; task: string; reason: string }[] = [];
                // 🎼 Phase 2 — the checkSubagent PROBES, run in PARALLEL as a
                // pre-pass instead of one-at-a-time inside the merge loop below.
                //
                // Safe to parallelize (and deliberately NOT true of the merges):
                // checkSubagent is READ-ONLY git — `git diff --name-status HEAD`,
                // `git status --porcelain`, `git diff base...HEAD` — and each probe
                // runs in its OWN sub-agent worktree, so they take three DIFFERENT
                // per-worktree index locks and never contend. Its only writes are a
                // functional `setOrchestratorSubagents((prev) => …)` (concurrency-safe)
                // and a fire-and-forget clearInflightSpawn, each touching a different
                // sub-agent's row. And `base...HEAD` is merge-base-relative, so
                // running the probes BEFORE any merge (rather than interleaved with
                // them) yields the same answer while giving every sub-agent a
                // consistent pre-batch view.
                //
                // 🔴 THE MERGES STAY SERIALIZED. They contend on the PARENT
                // repository's single index/lock and must run one at a time — do not
                // "optimize" the loop below into a Promise.all.
                //
                // 🔴 Guarded per sub-agent: checkSubagent probing git can throw, and a
                // throw here would escape into the IIFE's rejection path, strand the
                // resume (the pending list is already cleared), and drop this
                // sub-agent's line from the signal. Each result is captured as
                // ok/error so the loop below degrades to an error line instead.
                type ProbeResult =
                    | { ok: true; value: Awaited<ReturnType<typeof checkSubagent>> }
                    | { ok: false; error: unknown };
                const probes = new Map<string, ProbeResult>();
                let probesDone = 0;
                setResumePhase({ orchestratorId: orchId, phase: 'checking', done: 0, total: mergeIds.length });
                await Promise.all(
                    mergeIds.map(async (subId) => {
                        try {
                            probes.set(subId, { ok: true, value: await checkSubagent(orchId, subId) });
                        } catch (checkErr) {
                            probes.set(subId, { ok: false, error: checkErr });
                        }
                        // The probes finish out of order, so the counter tracks
                        // COMPLETIONS — which is the only meaningful "N of M" here.
                        probesDone += 1;
                        setResumePhase({
                            orchestratorId: orchId,
                            phase: 'checking',
                            done: probesDone,
                            total: subIds.length,
                        });
                    }),
                );
                for (const [mergeIndex, subId] of mergeIds.entries()) {
                    // 🎼 Phase 3 — the serialized merges. This is the long, git-heavy
                    // phase (~6-8 git process spawns per sub-agent), and the counter is
                    // the 1-based position of the sub-agent being handled right now.
                    setResumePhase({
                        orchestratorId: orchId,
                        phase: 'merging',
                        done: mergeIndex + 1,
                        total: mergeIds.length,
                    });
                    const sub = conversationsRef.current.find((entry) => entry.id === subId);
                    if (!sub) {
                        signalLines.push(`- ${subId}: (conversation not found)`);
                        continue;
                    }
                    const taskName = sub.orchestratorTask ?? sub.title ?? 'sub-agent';
                    const probe = probes.get(subId);
                    if (probe && !probe.ok) {
                        const checkErr = probe.error;
                        console.error(`[chatoss] auto-resume: check_subagent probe failed for ${subId} (continuing with a degraded signal line):`, checkErr);
                        signalLines.push(`- ${subId}: ${taskName} — status unknown (the engine's status probe errored: ${checkErr instanceof Error ? checkErr.message : String(checkErr)}). Read it with check_subagent.`);
                        continue;
                    }
                    const checked: Awaited<ReturnType<typeof checkSubagent>> = probe?.ok ? probe.value : null;
                    const status = checked?.status ?? 'done';
                    // 🔴 Composed through the shared helper so the notice can never
                    // contradict its own "All N sub-agents have finished" header:
                    // this line is only ever built AFTER the completion gate
                    // returned 'resume', so a non-terminal status here can only be
                    // a lagging read, and it is clamped to its terminal value. See
                    // composeFinishedStatusLine in turn/resumeSettle.ts and the
                    // incident write-up in turn/finishedSignalStale.test.ts.
                    signalLines.push(
                        composeFinishedStatusLine({
                            subId,
                            task: taskName,
                            status,
                            // A turn the page died under reads `stopped` (the recovery note starts
                            // with the stop marker) — say it was cut off, not user-stopped.
                            interrupted: isInterruptedText(checked?.lastAssistant ?? ''),
                        }),
                    );
                    // 🎼 The card this sub-agent was spawned for goes to In Review now that
                    // its work is finished — the engine's half of the board workflow (the
                    // In Progress move happened at spawn). ONLY on a clean finish: a failed
                    // or stopped sub-agent leaves its card in In Progress, which is the
                    // honest state (the work was started and did not land) and keeps the
                    // board from claiming a broken task is ready for review.
                    // 🔴 DONE-PATH WORK-DETECTION. A sub-agent can report status
                    // 'done' having made zero edits — the exact failure mode
                    // SUBAGENT_DIRECTIVE (above) now tells it not to, but prompt
                    // compliance is not a mechanism, so a model that ignores the
                    // guidance must still be caught here. The challenge is detecting
                    // a genuine no-op WITHOUT falsely respawning a sub-agent that DID
                    // real work, which (see the RESPAWN LOOP FIX below) caused an
                    // infinite restart loop in the past.
                    //
                    // History — the first version respawned FINISHED sub-agents. A
                    // sub-agent in auto mode is told to call merge_worktree when it is
                    // done; that commits, merges, removes the worktree folder and
                    // nulls worktreePath. Once that has happened there is nothing left
                    // to inspect, so "no evidence" means "we cannot see" rather than
                    // "nothing happened" — and defaulting that to failure is what sent
                    // completed work round the retry loop. Measured against the stored
                    // history: 12 of 59 self-merging sub-agents (~20%) left zero
                    // inspectable evidence, essentially all of them because their
                    // edits went through run_command instead of edit_file.
                    //
                    // The current fix uses the MERGE itself as the authoritative
                    // work-detection — see the RESPAWN LOOP FIX below for the full
                    // rationale. The merge computes `mergedFileCount` from
                    // `git diff intoBranch...branch`, which has none of the blind spots
                    // the pre-merge git probes had.
                    const link = subagentCardsRef.current[subId];
                    // 🔴 DONE-PATH RESPAWN LOOP FIX — merge is the authoritative
                    // work-detection. The OLD logic decided "did this sub-agent do
                    // any work?" BEFORE attempting the merge, using checkSubagent's
                    // git probes (filesChanged) + the durable mergedFileCount. Those
                    // probes have blind spots (committed work + a missing
                    // worktreeBaseBranch, edits made entirely via run_command that
                    // were then committed), so a sub-agent that DID real work could
                    // read "0 files changed" and be flagged a no-op — triggering a
                    // respawn. The respawned sub-agent then saw the work already done
                    // but was told it MUST make an edit, so it made one, the cycle
                    // repeated, up to the 3-time retry budget. That is exactly the
                    // loop this fix targets.
                    //
                    // The merge itself is the GROUND TRUTH: mergeWorktree computes
                    // `mergedFileCount` from `git diff intoBranch...branch` — the
                    // definitive count of what the sub-agent's branch CONTRIBUTES,
                    // with none of the probe blind spots. So the new rule is: for a
                    // 'done' sub-agent, attempt the merge FIRST, then decide respawn
                    // from the merge's authoritative result, never from the pre-merge
                    // probes:
                    //   • Clean merge, mergedFileCount > 0  → work landed. No respawn.
                    //   • Clean merge, mergedFileCount === 0 → the branch contributed
                    //     nothing — a GENUINE no-op. Respawn (the worktree was clean
                    //     and verifiably empty, so this is safe).
                    //   • Merge handoff (conflicts)          → a Merge agent is
                    //     resolving them. The work exists and is being handled. No
                    //     respawn (mergeWorktree keeps the worktree intact).
                    //   • Merge FAILED / threw AND no work on disk → respawn. The
                    //     branch is preserved by mergeWorktree on error, so any work
                    //     that DID exist is not lost.
                    //   • No worktree (sub-agent self-merged via merge_worktree in
                    //     auto mode) → mergedFileCount from that self-merge is the
                    //     durable record: > 0 means work landed, 0 means no-op.
                    //
                    // This eliminates BOTH failure modes: a successfully-merged
                    // sub-agent is never respawned (the merge confirmed the work),
                    // and a genuine no-op is still caught (a clean merge of an
                    // empty branch). The pre-merge `filesChanged` probes remain a
                    // tie-breaker ONLY for the failed/stopped path below (where the
                    // merge is not the natural next step) and as a hint when the
                    // merge itself errors.
                    let doneNoEdits = false; // set true ONLY when the merge genuinely FAILED and no work is on disk
                    if (status === 'done') {
                        if (sub.worktreePath) {
                            // The worktree still exists → the sub-agent did NOT
                            // self-merge. Attempt the merge now; it is both the
                            // auto-merge AND the authoritative work check.
                            try {
                                // 🔴 `background: true` — an ENGINE merge must never move the
                                // user. On a conflict mergeWorktree hands off to a Merge agent
                                // in a NEW conversation and, unless it is told this merge is in
                                // the background, ACTIVATES that conversation — and the open
                                // project follows the active chat, so a sub-agent in another
                                // repo's folder yanked the user out of their orchestrator
                                // session into a different project (2026-10). This flag was
                                // passed when the auto-resume effect was written and silently
                                // dropped by a later merge; autoMergeOpts.test.ts now pins it.
                                const result = await mergeWorktreeRef.current(subId, { background: true });
                                if (result.ok) {
                                    if (result.handoff) {
                                        signalLines.push(`  ↳ merged with conflicts — a Merge agent is resolving them${result.stashNote ?? ''}`);
                                        // Work exists (there was something to
                                        // conflict over); a Merge agent took over.
                                        // Do NOT respawn.
                                    } else {
                                        signalLines.push(`  ↳ merged into parent branch automatically`);
                                    }
                                    if (sub.worktreePath) mergedPaths.push(sub.worktreePath);
                                    // ✅ Feed the verify gate's "is there anything new
                                    // to verify?" decision from the merge's OWN
                                    // authoritative count (a conflict handoff and an
                                    // unreadable count both count as landed).
                                    anyWorkLanded = anyWorkLanded || mergeLandedWork(result);
                                    // 🧪 Test evidence: did the merged branch ADD a
                                    // test file? The sub-agent directive requires one
                                    // for code tasks, so this is surfaced to the
                                    // orchestrator as review evidence — a code task
                                    // that merged no test is a candidate for a weak
                                    // review, not an automatic respawn.
                                    const mergedTestFiles = (result.mergedFiles ?? []).filter(looksLikeTestFile);
                                    if (mergedTestFiles.length > 0) {
                                        signalLines.push(`  ↳ test files added: ${mergedTestFiles.join(', ')}`);
                                    } else {
                                        signalLines.push(`  ↳ test files added: none (review whether this task needed one)`);
                                    }
                                    // 🔴 Use the merge result's mergedFileCount
                                    // directly — NOT a re-read of
                                    // conversationsRef, which lags a render and
                                    // could still hold the pre-merge value (0),
                                    // falsely flagging a genuine sub-agent as a
                                    // no-op. mergeWorktree computes the count from
                                    // `git diff intoBranch...branch` (the
                                    // authoritative merge-base-relative count of
                                    // what the branch contributes) and returns it
                                    // here, so there is no ref/state race.
                                    const authoritativeCount = result.mergedFileCount ?? 0;
                                    if (authoritativeCount === 0 && !result.handoff) {
                                        // 🔴 A CLEAN MERGE IS A SUCCESS — DO NOT RESPAWN.
                                        // The branch contributed 0 files, which used to be
                                        // read as a "genuine no-op" and auto-respawned. That
                                        // respawn loop was the bug: the respawned sub-agent
                                        // saw the work already done but was told it MUST make
                                        // an edit, so it made one, the cycle repeated up to
                                        // the 3-time retry budget. A clean merge (ok=true,
                                        // no conflict handoff) means the merge SUCCEEDED —
                                        // per the long-term fix, the engine never respawns a
                                        // successfully-merged sub-agent. Instead we surface a
                                        // 0-files note to the orchestrator so IT can decide
                                        // (check_subagent → re-spawn with more detail) — the
                                        // orchestrator has the context the engine lacks. This
                                        // does NOT make sub-agents skip real work: the
                                        // SUBAGENT_DIRECTIVE still forces every sub-agent to
                                        // make edits; this only changes the ENGINE's
                                        // post-merge reaction. The card is left in In
                                        // Progress (honest — no net work landed) and the
                                        // no-op is flagged in the signal so the orchestrator
                                        // can check_subagent and decide whether to re-spawn.
                                        signalLines.push(`  ↳ ${subId} merged cleanly but its branch contributed 0 files — it may have made no net changes. Check it with check_subagent if the work seems missing.`);
                                    } else {
                                        // Work landed (or a Merge agent is handling
                                        // it) — move the card to In Review.
                                        if (link) {
                                            const moved = moveCardToNamedColumn(link.boardId, link.cardId, 'In Review');
                                            if (!moved) {
                                                console.warn(
                                                    `[chatoss] auto-resume: sub-agent ${subId} finished cleanly but its card ` +
                                                        `"${link.cardId}" was NOT moved to In Review (board ${link.boardId}).`,
                                                );
                                            }
                                        }
                                    }
                                } else {
                                    // Merge reported an error (not a conflict
                                    // handoff). The worktree + branch are kept by
                                    // mergeWorktree on failure, so any work that
                                    // existed is preserved on disk.
                                    signalLines.push(`  ↳ merge FAILED: ${result.error ?? 'unknown error'}`);
                                    // 🔴 Never auto-respawn a sub-agent whose work
                                    // is verifiably on disk — the merge's OWN
                                    // pre-merge diff (`git diff base...branch`, the
                                    // same authoritative count the clean path uses)
                                    // sees committed work that the on-disk probes
                                    // can miss. If that count says the branch
                                    // contributes files, the work exists and is
                                    // preserved: surface the failed merge to the
                                    // orchestrator so it can recover the worktree
                                    // (or re-delegate), rather than re-running
                                    // already-done work in a blind respawn — the
                                    // engine-level "respawn loop" failure mode. Only
                                    // a merge that failed on a branch that
                                    // contributes NOTHING (count 0 AND no probes)
                                    // is a candidate for the orchestrator to
                                    // re-delegate.
                                    const mergeSawWork = (result.mergedFileCount ?? 0) > 0;
                                    if (!mergeSawWork && (!checked || checked.filesChanged.length === 0)) {
                                        doneNoEdits = true;
                                    }
                                }
                            } catch (err) {
                                signalLines.push(`  ↳ merge error: ${err instanceof Error ? err.message : String(err)}`);
                                // Merge threw — same logic as the !ok branch. When
                                // the throw happened before the merge's diff could
                                // stamp a count, fall back to the on-disk probes:
                                // work on disk (or committed — probe 3 covers the
                                // base...HEAD diff) means NEVER respawn.
                                if (!checked || checked.filesChanged.length === 0) {
                                    doneNoEdits = true;
                                }
                            }
                        } else {
                            // No worktree — the sub-agent self-merged (auto mode
                            // calls merge_worktree, which nulls worktreePath and
                            // stamps mergedFileCount). mergedFileCount is the
                            // durable, authoritative record of what landed.
                            const selfMergedCount = sub.mergedFileCount ?? 0;
                            // ✅ The self-merge already landed on the parent branch,
                            // so it counts toward the verify gate's decision. An
                            // UNSTAMPED count (undefined) errs toward "landed" so the
                            // gate still runs — see mergeLandedWork.
                            anyWorkLanded = anyWorkLanded || mergeLandedWork({ mergedFileCount: sub.mergedFileCount });
                            // 🧪 Test evidence for the self-merged path: the merged
                            // file LIST is gone (the worktree was removed), so fall
                            // back to the recorded file changes — the same
                            // ground-truth list check_subagent reads.
                            const selfMergedTestFiles = (checked?.filesChanged ?? [])
                                .map((f) => f.path)
                                .filter(looksLikeTestFile);
                            if (selfMergedTestFiles.length > 0) {
                                signalLines.push(`  ↳ test files added: ${selfMergedTestFiles.join(', ')}`);
                            } else {
                                signalLines.push(`  ↳ test files added: none (review whether this task needed one)`);
                            }
                            if (selfMergedCount === 0) {
                                // 🔴 A clean self-merge with 0 files is NOT auto-respawned
                                // (same long-term fix as the worktree path above). Respawning
                                // here was the loop: the sub-agent saw the work done, was told
                                // it must edit, edited, and repeated. Surface the no-op to the
                                // orchestrator instead so it can check_subagent and decide.
                                signalLines.push(`  ↳ ${subId} merged cleanly but contributed 0 files — it may have made no net changes. Check it with check_subagent if the work seems missing.`);
                            } else {
                                if (link) {
                                    const moved = moveCardToNamedColumn(link.boardId, link.cardId, 'In Review');
                                    if (!moved) {
                                        console.warn(
                                            `[chatoss] auto-resume: sub-agent ${subId} finished cleanly but its card ` +
                                                `"${link.cardId}" was NOT moved to In Review (board ${link.boardId}).`,
                                        );
                                    }
                                }
                            }
                        }
                    }
                    // 🔴 A 'done' sub-agent whose MERGE GENUINELY FAILED on a branch
                    // that contributed NOTHING (merge diff count 0 AND the on-disk
                    // probes saw no work) is routed into the same failedSubagents
                    // queue real failures use — but ONLY for the orchestrator's
                    // resume signal. 🔴 RESPONSIBILITY FIX: the engine does NOT
                    // auto-respawn it (the old bounded auto-retry loop was the
                    // "respawn the same task in a loop" failure). The orchestrator is
                    // told the task + reason and decides: re-delegate with more
                    // detail, or check_subagent first.
                    // Note: a CLEAN merge is NEVER routed here — a successfully-merged
                    // sub-agent is a success regardless of its file count (respawning a
                    // clean merge was the respawn loop). A merge that failed but whose
                    // branch verifiably HAS work (merge diff count > 0, or the
                    // on-disk probes) is also never routed here — the worktree is
                    // preserved by mergeWorktree and the orchestrator is told, so it
                    // can recover the work rather than have it re-run blindly. Only a
                    // merge failure on a verifiably EMPTY branch is a candidate for
                    // re-delegation: the branch is preserved by mergeWorktree on
                    // failure, so any work that DID exist is not lost. Reuses the
                    // sub-agent's own last message as the reason when there is one.
                    if (doneNoEdits) {
                        const lastText = (checked?.lastAssistant ?? '').trim();
                        failedSubagents.push({
                            subId,
                            task: sub.orchestratorTask ?? sub.title ?? 'sub-agent',
                            reason: lastText || 'sub-agent reported the task as complete but made no file changes',
                        });
                    }
                    // 🎼 Collect failed/stopped sub-agents for the ORCHESTRATOR's
                    // resume signal. 🔴 RESPONSIBILITY FIX: the engine no longer
                    // auto-respawns them — the user prefers the orchestrator decide,
                    // because IT can read the conversation and re-delegate with full
                    // context. The old engine-level auto-restart re-stated only the
                    // task title, so the retry could not see what the previous attempt
                    // had already done — it re-ran (and conflicted with) existing
                    // work, the "restart the same task in a loop" failure mode. The
                    // orchestrator is the ONLY legitimate respawn trigger now.
                    if (status === 'failed' || status === 'stopped') {
                        const lastText = (checked?.lastAssistant ?? '').trim();
                        // 🔴 VERIFY WORK ON DISK BEFORE RESPawning. A sub-agent marked
                        // 'failed'/'stopped' may actually have completed its edits
                        // before the turn errored (a transient model-API error after
                        // the edits landed, an Ollama restart mid-turn, etc.). Its
                        // `filesChanged` (ground truth — the same recordedChanges +
                        // worktree git diff check_subagent reads) tells us whether
                        // real work is on disk. If it is, DON'T respawn — that would
                        // redo already-done work. Instead treat it like a 'done'
                        // sub-agent: attempt the merge so the work lands, and only
                        // fall through to the respawn path if the merge itself fails.
                        if (checked && checked.filesChanged.length > 0 && sub.worktreePath) {
                            try {
                                // 🔴 Background for the same reason as the 'done' path above.
                                const mergeResult = await mergeWorktreeRef.current(subId, { background: true });
                                if (mergeResult.ok) {
                                    if (mergeResult.handoff) {
                                        signalLines.push(`  ↳ ${subId} settled ${status} but had ${checked.filesChanged.length} file(s) changed on disk — merged with conflicts, a Merge agent is resolving them${mergeResult.stashNote ?? ''}`);
                                    } else {
                                        signalLines.push(`  ↳ ${subId} settled ${status} but had ${checked.filesChanged.length} file(s) changed on disk — merged into parent branch (work was already done; no respawn needed)`);
                                    }
                                    if (sub.worktreePath) mergedPaths.push(sub.worktreePath);
                                    anyWorkLanded = anyWorkLanded || mergeLandedWork(mergeResult);
                                    // Move the card to In Review — the work landed.
                                    const link = subagentCardsRef.current[subId];
                                    if (link) moveCardToNamedColumn(link.boardId, link.cardId, 'In Review');
                                    continue; // Skip the respawn — the work is done.
                                } else {
                                    // 🔴 MERGE-FAILED-WITH-WORK-ON-DISK — do NOT
                                    // auto-respawn. The branch's work is verifiably on
                                    // disk (the git-diff evidence above), and
                                    // mergeWorktree preserves the worktree + branch on
                                    // failure, so nothing is lost. An engine respawn
                                    // here is a doomed re-run of already-done work: the
                                    // retry gets only a re-stated goal, not the
                                    // conversation, so it cannot see what is already
                                    // on disk and would just redo (and conflict with)
                                    // it — the exact "restart the same task in a loop"
                                    // failure mode. Leave the worktree intact and
                                    // surface the failure to the orchestrator, which
                                    // can inspect the conversation, recover the
                                    // worktree, or re-delegate with full context —
                                    // the ONLY legitimate owner of that decision.
                                    signalLines.push(`  ↳ ${subId} settled ${status} with ${checked.filesChanged.length} file(s) changed on disk, but the merge FAILED: ${mergeResult.error ?? 'unknown error'} — NOT respawned (the worktree with its work is preserved). The orchestrator can check_subagent to decide how to recover it.`);
                                    // Keep the card honest: the work exists but has
                                    // not landed, so In Progress stays.
                                    continue;
                                }
                            } catch (err) {
                                signalLines.push(`  ↳ ${subId} settled ${status} with work on disk, but merge error: ${err instanceof Error ? err.message : String(err)} — NOT respawned (the worktree with its work is preserved). The orchestrator can check_subagent to decide how to recover it.`);
                                // Same reasoning as the !ok branch: work is on disk
                                // and the worktree survives, so an engine respawn
                                // would only re-run work that already exists.
                                continue;
                            }
                        }
                        // 🔴 DURABLE-MERGE GUARD — a self-merged sub-agent that later
                        // settles failed/stopped (a follow-up turn errored) has already
                        // DELIVERED its work: mergedFileCount > 0 means the merge into
                        // the parent branch succeeded. Respawning it would re-run
                        // already-landed work — the exact "successfully-merged sub-agent
                        // gets respawned" failure. Surface it as done instead.
                        if ((sub.mergedFileCount ?? 0) > 0) {
                            signalLines.push(`  ↳ ${subId} settled ${status} but its work already merged (${sub.mergedFileCount} file(s)) — treating as done; no respawn.`);
                            const link = subagentCardsRef.current[subId];
                            if (link) moveCardToNamedColumn(link.boardId, link.cardId, 'In Review');
                            continue;
                        }
                        // The failure reason — fall back to the status if there's no
                        // assistant text. This travels to the ORCHESTRATOR's resume
                        // signal so it can decide how to re-delegate (the engine no
                        // longer auto-respawns — see the RESPONSIBILITY FIX comment on
                        // the collection below). A stuck-loop detector stop reads as
                        // '_Stopped._' — translate it so the orchestrator is told WHY
                        // it was stopped rather than seeing a bare marker.
                        const reason =
                            status === 'stopped' && isInterruptedText(lastText)
                                ? interruptedDetail(subId)
                                : lastText && lastText !== '_Stopped._' && !lastText.startsWith('_Stopped._')
                                ? lastText
                                : status === 'stopped'
                                  ? 'stopped by the stuck-loop detector (no progress over a full check interval) or by a stop request — inspect with check_subagent / view_subagent_conversation'
                                  : `sub-agent ${status} with no assistant output`;
                        failedSubagents.push({
                            subId,
                            task: sub.orchestratorTask ?? sub.title ?? 'sub-agent',
                            reason,
                        });
                    }
                }
                // 🎼 Failed/stopped sub-agents are SURFACED to the orchestrator, never
                // engine-respawned. 🔴 RESPONSIBILITY FIX — this replaces the old
                // "Part 1 — engine-level auto-restart" loop. The engine-level retry
                // re-stated only the task title (the original instructions are not
                // stored on the conversation), so a respawned sub-agent could not see
                // what the previous attempt had already done — it blindly re-ran (and
                // conflicted with) existing work: the "sub-agent restarts the same
                // task in a loop" failure mode, repeated up to the old 3-time engine
                // retry budget per lineage. The orchestrator is the ONLY owner of the
                // respawn decision: the resume signal below names every
                // failed/stopped
                // sub-agent with its last message, and the orchestrator can
                // check_subagent / view_subagent_conversation, judge whether the work
                // landed (filesChanged + the merge result it is shown), and re-delegate
                // with full context — its judgment is the bound. A successfully-merged
                // sub-agent is never touched: every merged path above already skipped
                // this queue.
                // 🧹 Track completed worktree paths for cleanup after the orchestrator's
                // turn ends. mergeWorktree already removed the folders, but we keep the
                // paths so the cleanup effect can clear any stragglers and the registry.
                if (mergedPaths.length > 0) {
                    completedWorktreePathsRef.current = {
                        ...completedWorktreePathsRef.current,
                        [orchId]: [...(completedWorktreePathsRef.current[orchId] ?? []), ...mergedPaths],
                    };
                }
                // 🧹 Silent automatic worktree cleanup. Once ALL sub-agents are
                // truly done and the orchestrator is about to resume, the completed
                // worktree paths accumulated this cycle are cleaned up AUTOMATICALLY
                // — no popup, no asking the user. The merges already removed most
                // folders + branches (mergeWorktree does that on a clean merge), but
                // the cleanup effect (below) catches stragglers and prunes leftover
                // branches / clears the registry so the Worktrees page doesn't
                // accumulate dead worktrees. This is the SILENT replacement for the
                // old end-of-session cleanup popup.
                // ✅ POST-MERGE VERIFICATION GATE. Sub-agents verify their own
                // worktrees, but per-worktree green does not imply merged-green:
                // two sub-agents can each pass alone and break together, and a
                // sub-agent can claim done while the merged result is broken. So
                // once every merge has landed, the engine runs the project's
                // verification ONCE on the parent branch (through the same
                // verifyQueue that caps concurrent test/tsc runs) and hands the
                // orchestrator the output — the evidence it reviews instead of
                // trusting sub-agent prose. The command is derived from the
                // project: `npm test` when package.json defines one, else
                // `npx tsc --noEmit` when a tsconfig exists, else skipped with a
                // note. Best-effort: a failure to run the gate never blocks the
                // resume — it just reports what it could not do.
                // 🎼 Phase 4 — the verification gate. This is the phase that can
                // legitimately take MINUTES (VERIFY_GATE_TIMEOUT_MS per run, plus an
                // unbounded wait on the shared verify slot), so it gets its own two
                // labels and both of them NAME THE COMMAND.
                //
                // ✅ …but only when there is something to verify. planVerifyGate skips
                // it outright when nothing landed on the parent branch in this batch
                // (every sub-agent failed, or every merge was a verifiably empty
                // branch): the branch is byte-identical to what it was before the
                // batch, so the gate could only re-run a suite that was already green.
                // The skip is REPORTED to the orchestrator, never silent.
                const gatePlan = planVerifyGate({ projectRoot: orch.projectRoot ?? null, anyWorkLanded });
                let verifyReport = gatePlan.report;
                if (gatePlan.run && orch.projectRoot) {
                    try {
                        // `verifyCommand` is the LOGICAL command shown in the
                        // report; `verifyShellCommand` is what actually runs.
                        // 🔴 Bug A: the gate's execCommand spawns a bare `sh -c`
                        // with the APP's launchd-default PATH (no /usr/local/bin,
                        // no /opt/homebrew/bin, no nvm), so a bare `npx`/`npm`
                        // exited 127 on every wave and tsc never actually ran.
                        // gateShellCommand prepends a preamble that resolves a
                        // node install portably and puts it on PATH; the tsc
                        // branch then runs the project's OWN
                        // node_modules/typescript/bin/tsc through that node
                        // (pure JS — any-arch node works). On Windows the gate
                        // shell is `cmd /C` with the system PATH, so the POSIX
                        // preamble is skipped there. Best-effort stays: a run
                        // failure never blocks the resume.
                        const isWindows = detectPlatform() === 'windows';
                        let verifyCommand: string | null = null;
                        let verifyShellCommand: string | null = null;
                        try {
                            const pkgRaw = await readFileInProject(orch.projectRoot, 'package.json');
                            const pkg = JSON.parse(pkgRaw) as { scripts?: Record<string, string> };
                            if (pkg.scripts?.test) {
                                verifyCommand = 'npm test';
                                verifyShellCommand = gateShellCommand('npm test', isWindows);
                            }
                        } catch {
                            // No package.json (or unreadable) — fall through to tsconfig.
                        }
                        if (!verifyCommand) {
                            try {
                                await readFileInProject(orch.projectRoot, 'tsconfig.json');
                                verifyCommand = 'npx tsc --noEmit';
                                verifyShellCommand = gateShellCommand('npx tsc --noEmit', isWindows);
                            } catch {
                                // No tsconfig either — nothing generic to run.
                            }
                        }
                        if (verifyCommand && verifyShellCommand) {
                            // 🎼 The slot wait gets its OWN label: acquireVerifySlot
                            // caps concurrent test/tsc runs app-wide, so on a busy
                            // machine this await alone can be minutes during which
                            // NOTHING is running yet. Saying so is the difference
                            // between "queued" and "looks broken".
                            setResumePhase({
                                orchestratorId: orchId,
                                phase: 'verify-queued',
                                detail: verifyCommand,
                            });
                            const slot = await acquireVerifySlot();
                            setResumePhase({
                                orchestratorId: orchId,
                                phase: 'verifying',
                                detail: verifyCommand,
                            });
                            try {
                                // 🔴 THE LOST-RESUME FIX. The gate's execCommand
                                // (Rust exec_command → std::process::Command::output())
                                // has NO timeout: a verify command that never
                                // returns (an interactive test, a never-cleared
                                // setInterval, a watcher) blocks this await FOREVER.
                                // The merges above already landed, so the engine
                                // looked done — but runTurn (the resume signal) is
                                // the NEXT line after the gate, so a hanging verify
                                // parked the orchestrator indefinitely with the
                                // sub-agents' results never delivered. That is the
                                // exact repro (worktrees auto-merged, orchestrator
                                // idle ~1h until the user messaged it manually).
                                // runVerifyGate caps the run; on timeout it reports
                                // "timed out" and the resume proceeds — the gate can
                                // never strand the resume again. Best-effort stays:
                                // a run/timeout/error never blocks the resume.
                                const outcome: TimedVerifyOutcome = await runVerifyGate(
                                    (cmd, cwd) => execCommand(cmd, cwd),
                                    verifyShellCommand,
                                    orch.projectRoot,
                                );
                                verifyReport = formatVerifyReport(outcome, verifyCommand);
                            } finally {
                                slot.release();
                            }
                        } else {
                            verifyReport =
                                'Post-merge verification: skipped — no package.json test script and no tsconfig.json found in the project.';
                        }
                    } catch (err) {
                        verifyReport = `Post-merge verification: could not run (${err instanceof Error ? err.message : String(err)}).`;
                    }
                }
                // (No `else` — when the gate does not run, `verifyReport` already
                // holds planVerifyGate's report saying WHY it was skipped.)
                const resumeMessage = [
                    composeFinishedSignalHeader(mergeIds.length),
                    '',
                    signalLines.join('\n'),
                    '',
                    verifyReport,
                    '',
                    failedSubagents.length > 0
                        ? `The following sub-agent task(s) settled failed/stopped (or merged cleanly with 0 files changed) — the engine does NOT re-run them automatically, and their worktrees are preserved. Use check_subagent to read each one's conversation and verify what it actually changed (the merge result is reported above), then create a NEW sub-agent with more detail to retry the ones that genuinely did not land:\n` +
                          failedSubagents.map((f) => `- ${f.task}: ${f.reason}`).join('\n') +
                          `\n\nDo NOT re-spawn a sub-agent whose work already merged. If the remaining sub-agents succeeded, summarize the outcome for the user. Do NOT review individual sub-agent changes — the merges are already done.`
                        : 'The engine has automatically merged all successful sub-agent worktrees into the parent branch. If any sub-agent failed, look into the conversation to see why, then create a new sub-agent to try again with more detail if needed. If all sub-agents succeeded, summarize the outcome for the user. Do NOT review individual sub-agent changes — the merges are already done. If the user asks you to push to GitHub or create a release, do that now.',
                    '',
                    '🔍 REVIEW STEP — judge the evidence, then act:',
                    '1. For each sub-agent whose task changed CODE, check its "test files added" line above. If it added none, read its report (check_subagent) and judge whether the task genuinely needed no test (docs/config) or the sub-agent skipped it. A code task with no test is weak evidence of completion.',
                    '2. If post-merge verification FAILED above, the merged result is broken — read the failing output and re-delegate a fix with spawn_subagent, passing repair_of: <the failed sub-agent id> so the repair sees what was already done.',
                    '3. When re-delegating a task whose previous attempt was weak, pass repair_of: <previous sub-agent id> in spawn_subagent — the new sub-agent then receives a summary of the previous attempt instead of starting blind.',
                    '4. Repair budget: each task lineage may be repaired at most 2 times. If a task is still not right after 2 repairs, STOP re-delegating and tell the user what is wrong and what you recommend.',
                ].join('\n');
                // Resume the orchestrator's turn with the sub-agent results. Pass the
                // orchestrator's EXISTING messages as history so the conversation
                // CONTINUES from where it left off — the user's prior prompts, the
                // orchestrator's earlier reasoning, and the spawn tool calls all stay
                // visible. Passing [] here used to wipe the entire conversation and
                // restart from scratch, making it look like the chat was deleted.
                //
                // 🔴 THE 2026-08-31 INCIDENT FIX — decide the delivery FRESH, at
                // injection time, never from the decision-time snapshot. MINUTES of
                // async work (checkSubagent git probes, the merges, the verification
                // gate) passed between the 'resume' decision and this line, and a
                // user message that arrived mid-gate started a turn of its own
                // (pendingSubagentsRef was already cleared, so the send path's queue
                // and the intermission guard did not protect it). The old code (a)
                // passed `orch.messages` captured at DECISION time, so runTurn —
                // which REPLACES the conversation's messages with [history,
                // userMessage, assistantMessage] — silently CLOBBERED the user's
                // in-flight turn (their message vanished from the transcript), and
                // (b) fired a SECOND concurrent turn while the user's was live. So:
                // re-read the conversation NOW for the history, and re-check the
                // live-run registry NOW — if the user is mid-turn, QUEUE the signal
                // (the live turn's finally drains it as the next turn once it ends)
                // instead of racing it. The decision lives in planSignalDelivery
                // (turn/resumeSettle.ts) so it is unit-tested.
                const liveConvo = conversationsRef.current.find((entry) => entry.id === orchId);
                if (!liveConvo) {
                    console.error(
                        `[chatoss] auto-resume: orchestrator ${orchId} disappeared before the finished signal could be injected — dropping the signal (the conversation was deleted mid-batch).`,
                    );
                    return;
                }
                const orchHistory = liveConvo.messages ?? [];
                // 🔴 Belt-and-suspenders: guarantee the "Waiting for N sub-agents…"
                // indicator is cleared the instant we inject the auto-resume signal.
                // It was already set to null synchronously above (before this IIFE),
                // but the async checkSubagent / merge work in between can have
                // triggered re-renders where the indicator effect re-derived a stale
                // label from a not-yet-cleared pendingSubagentsRef. Re-assert null
                // here so the resume turn's WorkingIndicator shows "Working…" (the
                // generic label) — never a stale "Waiting for N…" — while the
                // orchestrator processes the finished signal.
                setWaitingForSubagents(null);
                if (planSignalDelivery({ hasLiveRun: runsRef.current.has(orchId) }) === 'queue') {
                    // The user messaged the orchestrator while this batch's merges +
                    // verify gate were running — their turn owns the conversation
                    // right now. Queue the finished signal as the NEXT user turn:
                    // the live turn's finally drains it (its waitingOnSubagents /
                    // resumingSubagents guards are both false — this resume already
                    // cleared the pending list), so the orchestrator processes the
                    // completions the moment its current turn ends, and the user's
                    // messages are never clobbered by a racing injection turn.
                    // 🔇 The finished signal is ENGINE plumbing, never a message
                    // the user typed: stamp it hidden so the queued strip does
                    // not render it (the user must never have to press send on
                    // the engine's own signal — the "message sat in my queue"
                    // incident) and the drain fires it as a hidden follow-up.
                    const queuedSignal: QueuedMessage = { id: createId(), content: resumeMessage, hidden: true };
                    queuedRef.current = {
                        ...queuedRef.current,
                        [orchId]: [...(queuedRef.current[orchId] ?? []), queuedSignal],
                    };
                    setQueuedById((prev) => ({ ...prev, [orchId]: [...(prev[orchId] ?? []), queuedSignal] }));
                    // The signal is now owned by the queue, which the live turn drains — the
                    // durable wait has done its job. (A page death inside THIS window — the
                    // user's turn live, the signal still queued in memory — would lose the
                    // signal; that is the narrow hole this accepts, and it needs the user to
                    // message the orchestrator during the minutes-long settle AND the web
                    // view to die before their turn ends.)
                    clearSubagentWait(orchId);
                    return;
                }
                // 🎼 Phase 5 — the results are now the orchestrator's problem, and its
                // own LLM round (20-90s+ before a single token streams) is the last
                // stretch of the wait the user reported as "broken". Hand the
                // indicator to the resumed TURN: `phaseHandedOff` stops the
                // `.finally()` below from clearing the label (it would otherwise be
                // set and cleared in the same tick and never render at all), and the
                // turn's own promise clears it when the turn ends. If that turn parks
                // on NEW repair sub-agents, pickWorkingLabel's precedence rule makes
                // the fresh "Waiting for N…" win over this lingering label, so the
                // two can never both paint.
                // The finished signal is being handed to the orchestrator NOW, so the durable
                // wait (`subagentWait`) ends here — and not before: this IIFE runs for MINUTES
                // (probes, merges, the verify gate) after the in-memory pending list was
                // cleared, and a page that dies in that stretch must still find the record
                // and re-arm the settle.
                clearSubagentWait(orchId);
                setResumePhase({ orchestratorId: orchId, phase: 'synthesizing' });
                setRunStatus(orchId, 'running');
                const resumedTurn = runTurnRef.current?.(orchId, orchHistory, resumeMessage, {
                    mode: 'orchestrate',
                });
                // Flag it only AFTER the call returned — a synchronous throw from
                // runTurn must fall through to the outer `.finally()` and clear the
                // phase rather than leave the label stranded on a turn that never
                // started.
                phaseHandedOff = true;
                void Promise.resolve(resumedTurn)
                    .catch(() => undefined)
                    .finally(() => clearResumePhase(orchId));
            })()
                // 🔴 The IIFE's body guards every await it can, but a throw from
                // anywhere else used to be swallowed by the bare `void` wrapper —
                // silently, with the pending list already cleared so the effect could
                // never re-fire. Log it, and ALWAYS release the progress indicator:
                // this `.finally()` is the required cleanup guard (see phaseHandedOff
                // above) and covers normal completion, both early `return`s, and a
                // throw. Without it a failed batch strands "Merging sub-agent work…"
                // on screen forever — the exact class of defect this engine keeps
                // reproducing when UI state set before an await has no `finally`.
                .catch((resumeErr) => {
                    console.error(
                        `[chatoss] auto-resume: the resume batch for orchestrator ${orchId} threw (the finished signal may not have been delivered):`,
                        resumeErr,
                    );
                })
                .finally(() => {
                    if (!phaseHandedOff) clearResumePhase(orchId);
                });
        }
    }, [runStatusById, orchestratorSubagents]);

    // 🎼 TIME-BOX NUDGE (the "sub-agent ran for a very long time" incident,
    // 2026-09-10): a sub-agent that has been running for over
    // SUBAGENT_NUDGE_AFTER_MS gets ONE engine-sent time-box message (the same
    // primitive message_subagent uses) telling it to converge and wrap up — a
    // sub-agent stuck in a test-debugging loop otherwise spins for an hour
    // while the user waits. One nudge per sub-agent per session
    // (nudgedSubagentsRef records who was already nudged). The decision is
    // the pure shouldNudgeSubagent (turn/subagentNudge.ts) so it is
    // unit-tested; this effect only wires it to the live registry.
    useEffect(() => {
        const now = Date.now();
        for (const [orchId, entries] of Object.entries(orchestratorSubagents)) {
            for (const entry of entries) {
                if (!shouldNudgeSubagent(entry, nudgedSubagentsRef.current, now)) continue;
                nudgedSubagentsRef.current.add(entry.id);
                console.warn(
                    `[chatoss] sub-agent ${entry.id} ("${entry.task}") has been running for over 20 minutes — sending the engine's time-box nudge.`,
                );
                void messageSubagent(orchId, entry.id, SUBAGENT_TIMEBOX_NUDGE);
            }
        }
    }, [orchestratorSubagents, runStatusById, messageSubagent]);

    // The Rust done event for a background command: update the registry and
    // bump the wake trigger. The wake effect below delivers the completion to
    // the agent that started it (the same wake path the Launch runtime uses).
    useEffect(() => {
        if (!hasDesktopBridge()) return;
        let cancelled = false;
        let unlisten: (() => void) | undefined;
        void listen<BackgroundExecDone>('agent-exec-background://done', (event) => {
            const done = event.payload;
            if (!done || typeof done.taskId !== 'string') return;
            const existing = backgroundTasksRef.current.get(done.taskId);
            if (!existing) {
                // Either another window's task, or OURS arriving before
                // execCommandBackground registered it (an instant-exit command).
                // Stash it — bounded — so the registration can reconcile.
                if (pendingDoneRef.current.size >= 64) {
                    const oldest = pendingDoneRef.current.keys().next().value;
                    if (oldest !== undefined) pendingDoneRef.current.delete(oldest);
                }
                pendingDoneRef.current.set(done.taskId, done);
                return;
            }
            backgroundTasksRef.current.update(done.taskId, {
                status: done.status,
                output: done.output,
                exitCode: done.exitCode,
                finishedAtMs: Date.now(),
                stalled: done.stalled,
                lastOutputAtMs: done.lastOutputAtMs,
            });
            setDurableWakeTick((tick) => tick + 1);
        })
            .then((stop) => {
                // Cleanup can run before listen() resolves (StrictMode / fast
                // remount) — unlisten immediately instead of leaking a duplicate.
                if (cancelled) stop();
                else unlisten = stop;
            })
            .catch(() => undefined);
        return () => {
            cancelled = true;
            unlisten?.();
        };
    }, []);

    // The Rust stall event: a running background command has produced no
    // output for STALL_WARN_MS (a deadlocked test binary, a wedged build).
    // Flag the row so the user sees "possibly stalled" instead of a silently
    // spinning task. The automatic stop at STALL_KILL_MS arrives through the
    // normal done path with status "stalled", so this listener only warns —
    // it deliberately does NOT wake the agent.
    useEffect(() => {
        if (!hasDesktopBridge()) return;
        let cancelled = false;
        let unlisten: (() => void) | undefined;
        void listen<{ taskId: string; lastOutputAtMs: number }>('agent-exec-background://stalled', (event) => {
            const payload = event.payload;
            if (!payload || typeof payload.taskId !== 'string') return;
            backgroundTasksRef.current.update(payload.taskId, {
                stalled: true,
                lastOutputAtMs: payload.lastOutputAtMs,
            });
        })
            .then((stop) => {
                if (cancelled) stop();
                else unlisten = stop;
            })
            .catch(() => undefined);
        return () => {
            cancelled = true;
            unlisten?.();
        };
    }, []);

    // Read MEMORY.md at the project root — FROM DISK, every time. It used to be
    // cached per root for the whole session, so an edit made after the first
    // read (the user by hand, the agent via edit_file, a Launch CLI, another
    // window) was invisible to later turns and silently OVERWRITTEN by the next
    // append_memory (which read the stale cache, appended, and wrote). One
    // ≤6KB read per turn is nothing; memoryCacheRef only mirrors the last read
    // for the synchronous token gauge.
    const readProjectMemory = useCallback(async (root: string | null): Promise<string | null> => {
        if (!root) return null;
        let content: string | null = null;
        try {
            content = await readFileInProject(root, MEMORY_FILE_NAME);
        } catch {
            content = null;
        }
        memoryCacheRef.current.set(root, content);
        return content;
    }, []);

    // The monitor condition checker: file reads through the project-confined
    // bridge, process checks through a one-shot pgrep/tasklist. Never throws —
    // a failed check is simply "not matched yet".
    const checkMonitorCondition = useCallback(
        async (condition: MonitorCondition, root: string | null): Promise<MonitorCheckResult> => {
            switch (condition.kind) {
                case 'file_exists': {
                    if (!root) return { matched: false, detail: null };
                    try {
                        await readFileInProject(root, condition.path);
                        return { matched: true, detail: `file exists: ${condition.path}` };
                    } catch {
                        return { matched: false, detail: null };
                    }
                }
                case 'file_contains': {
                    if (!root) return { matched: false, detail: null };
                    try {
                        const content = await readFileInProject(root, condition.path);
                        const matched = content.includes(condition.pattern);
                        return {
                            matched,
                            detail: matched ? `pattern "${condition.pattern}" found in ${condition.path}` : null,
                        };
                    } catch {
                        return { matched: false, detail: null };
                    }
                }
                case 'process_alive':
                case 'process_gone': {
                    const platform = detectPlatform();
                    // Windows: match the COMMAND LINE, not the image name — npm-shim
                    // CLIs (opencode/claude/codex) all run as node.exe, so a
                    // `tasklist /FI "IMAGENAME eq …"` probe never matched them (golden
                    // rule 9). The probe's own cmd.exe + powershell command lines contain
                    // the name too, so they are excluded by the Get-CimInstance marker.
                    const winName = condition.name.replace(/["'`$]/g, '');
                    const probe =
                        platform === 'windows'
                            ? `powershell -NoProfile -NonInteractive -Command "if (Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -like '*${winName}*' -and $_.CommandLine -notlike '*Get-CimInstance*' }) { exit 0 } else { exit 1 }"`
                            : `pgrep -f "${condition.name.replace(/"/g, '\\"')}"`;
                    try {
                        const result = await execCommand(probe, root);
                        const alive = result.exit_code === 0;
                        const matched = condition.kind === 'process_alive' ? alive : !alive;
                        return {
                            matched,
                            detail: matched
                                ? condition.kind === 'process_alive'
                                    ? `process matching "${condition.name}" is running`
                                    : `no process matching "${condition.name}" is running`
                                : null,
                        };
                    } catch {
                        return { matched: false, detail: null };
                    }
                }
            }
        },
        [],
    );

    // 🚀 LAUNCH WAKE — a terminal agent that stops must reach the orchestrator.
    //
    // The problem this solves: a coding CLI settles on its OWN schedule, minutes
    // after the orchestrator's turn ended. If nothing wakes the chat, an agent
    // that finished sits merged-never, and — worse — an agent BLOCKED on a
    // question sits blocked forever, because the only thing that can answer it is
    // a turn nobody started. The user's requirement is explicit: a question a
    // terminal agent asks has to show up in the Launch chat to answer.
    //
    // So: when an agent transitions into a SETTLED state (idle / needs-input /
    // error-loop / degenerate / exited) and its conversation is not already busy,
    // inject one user turn describing what happened. The orchestrator then does
    // what its prompt tells it to — surface a genuine question to the user with
    // ask_question, answer a mechanical one itself, review and merge a finished
    // agent, or correct a stuck one.
    //
    // 🔴 Fired at most ONCE per (agent, settled state, question). Without that key
    // the effect would re-fire on every status tick for as long as the agent stays
    // settled — an infinite turn loop, and an expensive one. The question is part
    // of the key on purpose: an agent that asks a SECOND question after the first
    // is answered must wake the chat again.
    useEffect(() => {
        const runtime = launchRef.current;
        if (!runtime) return;
        for (const [conversationId, agents] of Object.entries(runtime.agentsByConversation)) {
            const convo = conversationsRef.current.find((entry) => entry.id === conversationId);
            // 🔴 REAPER: the conversation is GONE (deleted from the sidebar). Its
            // CLIs are still running with no UI that can reach them and no way to
            // stop them short of quitting the app, so kill them here. Doing it in
            // this effect rather than in the delete handler covers EVERY path a
            // conversation can disappear by, including a cross-window delete.
            if (!convo) {
                // 🔴 Self-test exemption (postmortem card 2): diagnostics
                // sessions (`chatoss-self-test:`) are not real conversations
                // BY DESIGN — the packaged-app self-test spawns through the
                // real launch pipeline under that identity, and the reaper
                // must never dispose them (during the hunt, probes whose
                // conversation ids weren't real conversations were disposed
                // in <1s). User conversations are never exempt.
                if (!isSelfTestSessionId(conversationId)) {
                    runtime.disposeConversation(conversationId);
                }
                continue;
            }
            if (convo.mode !== 'launch') continue;
            // 🔴 Never race a live turn — and do NOT consume the wake keys while one
            // is running. The keys used to be marked seen BEFORE this check, on the
            // theory that a mid-turn orchestrator sees the change in its own live
            // snapshot anyway. It does — for a change that lands before its LAST
            // request. A settle during the turn's final streaming response (tens of
            // seconds, with no further request to rebuild the snapshot) was seen by
            // nobody, its key was already consumed, and that agent then sat idle —
            // or blocked on a question — forever. Now the effect simply returns and
            // re-runs when the turn ends (`runStatusById` is a dep): whatever the
            // orchestrator did NOT handle is still settled and still unseen, and
            // wakes it with FRESH state; whatever it did handle has either moved on
            // (answered, re-tasked — no longer settled) or was handed to it by its
            // own wait_for_terminal_agent (marked seen there), and wakes nothing.
            // The run-status ref is checked
            // as well as runsRef because a turn marks itself running before it
            // registers its controller.
            if (runsRef.current.has(conversationId) || runStatusByIdRef.current[conversationId] !== undefined) continue;
            const woken: { line: string; screenOf?: string }[] = [];
            for (const agent of agents) {
                if (!isTerminalAgentSettled(agent.status)) continue;
                // 🔴 An idle agent whose MERGE is still in flight is not ready to
                // report: the engine merges on the same transition that settles it,
                // so waking now would hand the orchestrator "idle" with no merge
                // outcome — the half-truth that sends a model off to read the
                // transcript and merge by hand. Skipped WITHOUT consuming the key:
                // the merge's own publish re-runs this effect with the outcome.
                if (agent.merging) continue;
                // Nothing to act on: the app killed it on the orchestrator's behalf
                // (close / merge / a deleted chat) — those carry NO exit code,
                // because the exit listener is dropped before the kill. A CLI that
                // ended on its own — a crash, or the user typing `exit` into it —
                // always carries one, and that IS worth a look.
                // 🔴 There is deliberately no "skip merged agents" rule any more. It
                // dates from when merging was the orchestrator's own act and killed
                // the agent; the engine now auto-merges and KEEPS the agent alive, so
                // `merged` (set by the first merge, never cleared) silenced every
                // later settle of that agent — its second question, its follow-up's
                // completion — for good.
                if (agent.status === 'exited' && agent.exitCode === null) continue;
                // Fired at most ONCE per (agent, input round, settled state,
                // question) — see launchWakeKey. Without the key the effect re-fires
                // on every status tick for as long as the agent stays settled (an
                // infinite, expensive turn loop); without the ROUND a second settle
                // after new input looked identical to the first and never woke anyone.
                const key = launchWakeKey(agent);
                if (launchWakeSeenRef.current.has(key)) continue;
                launchWakeSeenRef.current.add(key);
                const unparsedApproval = agent.status === 'needs-input' && !agent.questionOptions?.length;
                woken.push({
                    line: agent.question
                        ? `• ${agent.name} [${agent.id}] NEEDS INPUT — it asked: "${agent.question}"${
                              agent.questionOptions?.length
                                  ? `\n  Options: ${agent.questionOptions.map((option, index) => `${index + 1}) ${option}`).join('  ')}`
                                  : ''
                          }`
                        : `• ${agent.name} [${agent.id}] is now ${agent.status.toUpperCase()} — ${TERMINAL_STATUS_BLURB[agent.status]}${
                              agent.branch ? ` (branch ${agent.branch})` : ''
                          }${agent.note ? ` — ${agent.note}` : ''}`,
                    // A question the app could not parse into options: hand over
                    // the screen with it, so answering does not start with a
                    // read_terminal_agent round-trip.
                    screenOf: unparsedApproval ? agent.id : undefined,
                });
            }
            if (!woken.length) continue;
            // A chat that is still an unloaded stub (the wake fired in the first moments after
            // launch, before its open flow finished) has no history to hand the turn: hydrate it
            // first, below, instead of waking the orchestrator on an empty one.
            const history = convo.messagesLoaded === false ? null : (convo.messages ?? []);
            const buildMessage = (lines: string[]) =>
                [
                    'Terminal-agent update — one or more of your agents has stopped:',
                    '',
                    lines.join('\n'),
                    '',
                    'Act on this now:',
                    '- NEEDS INPUT: if the question is one only the USER can decide (a product choice, a trade-off, their intent — or a request to run a command, when auto-approve is off), ask them with ask_question and relay their answer back with send_to_terminal_agent / answer_terminal_prompt. If it is mechanical and you can answer it from the task you wrote, answer it yourself — answer_terminal_prompt for a numbered picker, send_to_terminal_agent ({ id, text, key: "enter" }) for free text.',
                    '- IDLE: its turn is COMPLETE and the ENGINE has already merged its branch — the outcome is on its line above. Do NOT read its transcript and do NOT call merge_terminal_agent. Act on the outcome: nothing to do for an auto-merge; resolve a CONFLICT (or send the agent back in to); retry via merge_terminal_agent only if the merge FAILED. When the whole batch is in, run the project\'s tests once against the merged result.',
                    '- ERROR LOOP / DEGENERATE: it will not recover on its own. Correct it with send_to_terminal_agent, or close it and start a fresh agent on the same task.',
                    '- EXITED: check what it left on its branch before deciding whether to merge or re-run it.',
                    '',
                    'Then tell the user, in words, what happened and what you did.',
                ].join('\n');
            // Marked running NOW (the ref updates synchronously), before any await,
            // so the next status tick cannot start a second wake for this chat.
            setRunStatus(conversationId, 'running');
            const screenReads = woken.map((entry) =>
                entry.screenOf
                    ? raceTimeout(
                          runtime.read(entry.screenOf, { maxChars: WAKE_SCREEN_CHARS }),
                          WAKE_SCREEN_READ_TIMEOUT_MS,
                      ).then((screen) =>
                          typeof screen === 'string' && !screen.startsWith('Error:')
                              ? `${entry.line}\n  Its screen:\n${screen
                                    .split('\n')
                                    .map((row) => `    ${row}`)
                                    .join('\n')}`
                              : entry.line,
                      )
                    : Promise.resolve(entry.line),
            );
            // 🔴 Every fire-and-forget runTurn carries a .catch — an unhandled
            // rejection here surfaces nowhere, which is how a background turn ends
            // up dying silently (see the parallel-spawn notes in AGENTS.md).
            void Promise.all(screenReads)
                .catch(() => woken.map((entry) => entry.line))
                .then(async (lines) =>
                    runTurnRef.current?.(
                        conversationId,
                        history ?? (await ensureLoadedRef.current(conversationId)),
                        buildMessage(lines),
                        { mode: 'launch' },
                    ),
                )
                .catch((error: unknown) => {
                    console.error('[chatoss] launch wake turn failed', error);
                });
        }
        // `launch?.revision` is the runtime's mutation counter — the one value that
        // changes when an agent's status does (the agents themselves are mutated in
        // place inside refs, so nothing else here would ever re-run). `runStatusById`
        // re-runs this when a turn ENDS, which is when a settle that happened
        // mid-turn becomes actionable — see the live-turn guard above.
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [launch?.revision, runStatusById]);

    // ⏳ DURABLE WAKE — a finished background task or monitor must reach the
    // agent that armed it. Same shape as the launch wake above: when a task or
    // monitor transitions to a terminal state and its conversation has no LIVE
    // turn, inject one user turn describing what happened. The agent then reads
    // the output (check_background_task) or acts on the condition (monitor).
    //
    // 🔇 The injected turn is HIDDEN from the transcript (hiddenUserMessage):
    // the wake is engine plumbing, not a message the user sent. The agent's
    // reply renders normally — except a pure "nothing to do" acknowledgment,
    // which the wake prompt asks for as exactly ⏳ and quietTurns.ts hides.
    //
    // 🔴 Fired at most ONCE per (task/monitor): `notified` is stamped before
    // the turn is injected, and the registries' pendingNotifications() only
    // returns unnotified terminal entries — so a completion is never delivered
    // twice. A conversation with a LIVE turn is retried when the turn ends
    // (runStatusById is a dep, exactly like the launch wake). A conversation
    // whose turn ended while the task was still running keeps its 'running'
    // status (the wait-for-background hold in runTurn's finally), so the guard
    // here checks runsRef ALONE — the status is deliberately still set.
    useEffect(() => {
        // Batch per conversation: two tasks finishing in the same tick must
        // produce ONE wake turn, never two racing turns on the same chat.
        const taskBatches = new Map<string, BackgroundTask[]>();
        for (const task of backgroundTasksRef.current.pendingNotifications()) {
            const convo = conversationsRef.current.find((entry) => entry.id === task.conversationId);
            // The conversation is GONE (deleted from the sidebar) — nobody can
            // receive the wake. Drop the task so it never re-fires, and clear
            // the orphaned waiting status it was holding.
            if (!convo) {
                backgroundTasksRef.current.remove(task.taskId);
                setRunStatus(task.conversationId, null);
                continue;
            }
            // 🔴 STOP IS FINAL: the user stopped this conversation. Drop the
            // notification (the result stays visible in the Background work
            // container and check_background_task can read it on the next
            // user turn) and clear the held status — a completion must never
            // re-open a conversation the user stopped.
            if (stoppedWakesRef.current.has(task.conversationId)) {
                backgroundTasksRef.current.markNotified(task.taskId);
                setRunStatus(task.conversationId, null);
                continue;
            }
            // 🔴 Never race a live turn — NOR our own wake turn that is still
            // being set up: runsRef only gains the id INSIDE the async
            // runTurn, but this effect already setRunStatus('running') before
            // that, so a second effect run in the registration window (any
            // durableWakeTick bump — another task, a monitor fire — while
            // ensureLoaded is still on disk) used to inject a SECOND racing
            // turn on the same chat. The in-flight set is claimed at
            // injection and released in the injected turn's .finally, so the
            // guard is exact: live run ⇒ skip and retry later; wake claimed ⇒
            // skip and the .finally re-bump retries whatever arrived.
            // 🔴 Also the DRAIN claim: the drain fires from a turn's finally
            // with runsRef already cleared, then claims its own slot before its
            // turn registers (turn/nextTurnGate.ts).
            if (runsRef.current.has(task.conversationId) || wakeInFlightRef.current.has(task.conversationId) || drainInFlightRef.current.has(task.conversationId)) continue;
            const batch = taskBatches.get(task.conversationId) ?? [];
            batch.push(task);
            taskBatches.set(task.conversationId, batch);
        }
        for (const [conversationId, tasks] of taskBatches) {
            const convo = conversationsRef.current.find((entry) => entry.id === conversationId);
            if (!convo) continue;
            for (const task of tasks) backgroundTasksRef.current.markNotified(task.taskId);
            // A finished build may have produced files / changed git state —
            // refresh the tree and branch pickers the same way run_command does.
            window.dispatchEvent(new Event('chatoss:git-refresh'));
            window.dispatchEvent(new Event('chatoss:files-changed'));
            // 🔴 The wake carries the conversation's whole background-task
            // state: a resumed turn must SEE what is already running (so it
            // never starts a duplicate) and what already finished (so it
            // never re-does completed work — the v1.20.1 double-notarize).
            const message =
                tasks.map((task) => backgroundTaskWakeMessage(task)).join('\n\n---\n\n') +
                backgroundTaskWakeContext(backgroundTasksRef.current, conversationId);
            setRunStatus(conversationId, 'running');
            // Claim the wake slot for the whole registration window + turn.
            wakeInFlightRef.current.add(conversationId);
            // Hydrate first: a sidebar stub carries messages: [] and runTurn
            // REPLACES the saved transcript with history + the wake.
            void ensureLoadedRef
                .current(conversationId)
                .then((history) => {
                    // Stop may have landed between the claim and the start
                    // (the registration window): a stopped conversation must
                    // not run the wake turn at all — the notification is
                    // already consumed, so dropping it here is silent.
                    if (stoppedWakesRef.current.has(conversationId)) return null;
                    return runTurnRef.current?.(conversationId, history, message, { hiddenUserMessage: true });
                })
                .catch((error: unknown) => {
                    console.error('[chatoss] background-task wake turn failed', error);
                })
                .finally(() => {
                    // Release the claim and re-arm the effect deterministically:
                    // a completion that arrived while this wake turn ran was
                    // skipped by the in-flight guard, and once the turn ends the
                    // wait-for-background hold may keep runStatusById unchanged
                    // (still 'running'), so NOTHING would re-run the effect on
                    // its own. The re-bump makes the delivery a certainty, and
                    // is a no-op when nothing is pending.
                    wakeInFlightRef.current.delete(conversationId);
                    setDurableWakeTick((tick) => tick + 1);
                });
        }
        const monitorBatches = new Map<string, MonitorSpec[]>();
        for (const monitor of monitorsRef.current.pendingNotifications()) {
            const convo = conversationsRef.current.find((entry) => entry.id === monitor.conversationId);
            if (!convo) {
                monitorsRef.current.remove(monitor.id);
                setRunStatus(monitor.conversationId, null);
                continue;
            }
            // 🔴 STOP IS FINAL — same rule as the task branch above: a stopped
            // conversation is never re-opened by a monitor result.
            if (stoppedWakesRef.current.has(monitor.conversationId)) {
                monitorsRef.current.markNotified(monitor.id);
                setRunStatus(monitor.conversationId, null);
                continue;
            }
            // The same claim triple as the task branch.
            if (runsRef.current.has(monitor.conversationId) || wakeInFlightRef.current.has(monitor.conversationId) || drainInFlightRef.current.has(monitor.conversationId)) continue;
            const batch = monitorBatches.get(monitor.conversationId) ?? [];
            batch.push(monitor);
            monitorBatches.set(monitor.conversationId, batch);
        }
        for (const [conversationId, monitors] of monitorBatches) {
            const convo = conversationsRef.current.find((entry) => entry.id === conversationId);
            if (!convo) continue;
            for (const monitor of monitors) monitorsRef.current.markNotified(monitor.id);
            // Same background-task context as the task branch: a monitor wake
            // often leads straight into spawning a background command, so the
            // resumed turn must know what is already running / finished.
            const message =
                monitors.map((monitor) => monitorWakeMessage(monitor)).join('\n\n---\n\n') +
                backgroundTaskWakeContext(backgroundTasksRef.current, conversationId);
            setRunStatus(conversationId, 'running');
            wakeInFlightRef.current.add(conversationId);
            void ensureLoadedRef
                .current(conversationId)
                .then((history) => {
                    // Same Stop-race guard as the task branch above.
                    if (stoppedWakesRef.current.has(conversationId)) return null;
                    return runTurnRef.current?.(conversationId, history, message, { hiddenUserMessage: true });
                })
                .catch((error: unknown) => {
                    console.error('[chatoss] monitor wake turn failed', error);
                })
                .finally(() => {
                    wakeInFlightRef.current.delete(conversationId);
                    setDurableWakeTick((tick) => tick + 1);
                });
        }
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [durableWakeTick, runStatusById]);

    // ⏳ MONITOR POLLER — one 1s interval while any monitor is running. Each
    // pass runs monitorTick (the pure decision logic in src/code/monitor.ts)
    // with the real condition checker; monitors that finished bump the wake
    // trigger, which the durable-wake effect above delivers. The interval is
    // torn down when the last monitor finishes (hasRunning is the on/off
    // switch), so there are no zombie timers.
    useEffect(() => {
        if (!monitorsRef.current.hasRunning()) return;
        // One pass in flight at a time: exec_command has no timeout of its own,
        // so a slow probe must not stack a new pass every second behind it.
        let inFlight = false;
        const interval = setInterval(() => {
            if (inFlight) return;
            inFlight = true;
            void (async () => {
                try {
                    const fired = await monitorTick(monitorsRef.current, Date.now(), (condition, monitor) =>
                        checkMonitorCondition(condition, monitor.projectRoot),
                    );
                    if (fired.length > 0) setDurableWakeTick((tick) => tick + 1);
                } finally {
                    inFlight = false;
                }
            })();
        }, 1000);
        return () => clearInterval(interval);
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [durableWakeTick]);

    // ⏱️ Stuck-loop detector. Every SUBAGENT_STUCK_CHECK_INTERVAL_MS (7 minutes)
    // while sub-agents are running, check each RUNNING sub-agent for forward
    // progress by comparing its current state to the snapshot captured at the last
    // check. The KEY DISTINCTION this effect enforces: long execution time is NOT a
    // problem by itself — only infinite no-progress loops are. A sub-agent that has
    // been working for 30 minutes but is actively making edits and progressing must
    // NEVER be interrupted. So the check is purely about detecting a sub-agent that
    // is looping through the same investigation / reading steps repeatedly without
    // making any edits or forward progress.
    //
    // For each running sub-agent:
    //   • Made progress since the last check (new files changed, new tool calls, a
    //     different last message) → leave it alone, refresh its snapshot.
    //   • Made NO progress → it's stuck in a loop it can't escape, so STOP it and
    //     surface it to the orchestrator. 🔴 The engine does NOT respawn here —
    //     the orchestrator's check_subagent / spawn_subagent is the only respawn
    //     trigger (it can read the transcript and re-delegate with full context;
    //     a blind engine retry is what caused the restart-the-same-task loop).
    //
    // The interval is armed only while at least one sub-agent is running and torn
    // down when the last one finishes (the memo below is the on/off switch). Progress
    // snapshots live in subagentProgressRef so they survive across ticks.
    const hasRunningSubagents = useMemo(
        () =>
            Object.values(orchestratorSubagents).some((list) =>
                list.some((entry) => {
                    if (entry.status === 'running') return true;
                    // A sub-agent whose registry still says 'running' but whose live
                    // run-status has already settled counts as done — the interval is
                    // for genuinely-running sub-agents only.
                    return runStatusById[entry.id] === 'running';
                }),
            ),
        [orchestratorSubagents, runStatusById],
    );
    useEffect(() => {
        // No running sub-agents → no interval. Also clear stale progress snapshots so
        // a later spawn batch starts fresh (a re-spawned sub-agent has a new id, so
        // its old snapshot is inert anyway, but this keeps the ref from growing
        // unbounded across a long session).
        if (!hasRunningSubagents) {
            subagentProgressRef.current = {};
            return;
        }
        const interval = setInterval(() => {
            void (async () => {
                // Gather every orchestrator's currently-running sub-agents. A
                // sub-agent counts as running only if its live run-status is
                // 'running' AND its registry entry is not already terminal (the same
                // registry-aware check the auto-resume effect uses — a sub-agent
                // stopped by the user or settled by checkSubagent is not running even
                // if runStatusById hasn't caught up).
                const candidates: { orchId: string; subId: string }[] = [];
                for (const [orchId, list] of Object.entries(orchestratorSubagentsRef.current)) {
                    for (const entry of list) {
                        if (subagentStuckCheckInFlightRef.current.has(entry.id)) continue;
                        if (subagentStuckRespawningRef.current.has(entry.id)) continue;
                        if (runStatusByIdRef.current[entry.id] !== 'running') continue;
                        if (entry.status === 'stopped' || entry.status === 'failed' || entry.status === 'done') {
                            continue;
                        }
                        candidates.push({ orchId, subId: entry.id });
                    }
                }
                if (candidates.length === 0) return;
                for (const { orchId, subId } of candidates) {
                    // Mark this sub-agent as being checked so a second tick doesn't
                    // double-process it.
                    subagentStuckCheckInFlightRef.current.add(subId);
                    try {
                        const sub = conversationsRef.current.find((entry) => entry.id === subId);
                        if (!sub) {
                            // Conversation gone (deleted) — drop its snapshot.
                            delete subagentProgressRef.current[subId];
                            continue;
                        }
                        // Re-check the live status inside the async tick: a sub-agent
                        // may have settled between candidate gathering and now.
                        if (runStatusByIdRef.current[subId] !== 'running') {
                            delete subagentProgressRef.current[subId];
                            continue;
                        }
                        const current = computeSubagentProgressFromMessages(sub.messages);
                        const previous = subagentProgressRef.current[subId];
                        if (!previous) {
                            // First check for this sub-agent — record the baseline and
                            // leave it alone. The NEXT check (7 minutes later) is what
                            // decides whether it made progress.
                            subagentProgressRef.current[subId] = current;
                            continue;
                        }
                        if (subagentHasProgress(previous, current)) {
                            // Forward progress — leave it alone and refresh the
                            // snapshot so the next check compares against THIS state,
                            // not the original baseline.
                            subagentProgressRef.current[subId] = current;
                            continue;
                        }
                        // No progress since the last check — the sub-agent is stuck in
                        // an infinite reasoning loop it cannot escape. 🔴 RESPONSIBILITY
                        // FIX: the engine's job ends at STOP + SURFACE. The old code
                        // also RESPAWNED here with a fresh id and re-stated instructions
                        // — but the retry could not see the transcript (only the task
                        // title), so it blindly re-ran work the stuck attempt had
                        // already done, the "sub-agent restarts the same task in a
                        // loop" failure mode. The orchestrator's check_subagent +
                        // spawn_subagent decision is now the ONLY respawn trigger; a
                        // successfully-merged sub-agent is never touched because it is
                        // never 'running' here. Stopping makes the auto-resume effect
                        // surface the stopped sub-agent in the orchestrator's resume
                        // signal, exactly like a deliberate stop.
                        const taskName = sub.orchestratorTask ?? sub.title ?? 'sub-agent';
                        console.warn(
                            `[chatoss] stuck-loop: sub-agent ${subId} ("${taskName}") made no progress for ` +
                                `${SUBAGENT_STUCK_CHECK_INTERVAL_MS / 60000} min — stopping it and surfacing to the orchestrator, ` +
                                `which can check_subagent / view_subagent_conversation and re-delegate with full context.`,
                        );
                        stuckLoopOpsRef.current.stopSubagent(orchId, subId);
                        delete subagentProgressRef.current[subId];
                    } finally {
                        subagentStuckCheckInFlightRef.current.delete(subId);
                    }
                }
            })();
        }, SUBAGENT_STUCK_CHECK_INTERVAL_MS);
        return () => clearInterval(interval);
        // hasRunningSubagents is the on/off switch: the interval is created when a
        // sub-agent starts running and torn down when the last one finishes. The async
        // tick reads refs (orchestratorSubagentsRef, runStatusByIdRef, conversationsRef)
        // so it always sees live state without needing the state values as deps —
        // listing them would rebuild the interval on every status flip and reset the
        // 7-minute clock. The three callbacks it invokes are read through
        // stuckLoopOpsRef for the same reason — see its declaration.
    }, [hasRunningSubagents]);

    // 🧹 Worktree cleanup effect: when an orchestrator's turn finishes (running →
    // done/stopped), SILENTLY clean up any completed sub-agent worktree paths that
    // were accumulated during the auto-resume. mergeWorktree already removed most
    // folders + branches (it does both on a clean merge), but this catches stragglers
    // (failed merges, handoff to Merge agent, etc.), prunes leftover branch refs,
    // and clears the orchestrator's sub-agent registry so the Worktrees page and
    // the Orchestrator bar don't accumulate dead worktrees over a long session.
    // This is SILENT and automatic — no popup, no asking the user. It NEVER touches
    // a worktree whose sub-agent is still running or awaiting (the status check
    // below guards the whole orchestrator, and only paths from SETTLED sub-agents
    // are ever accumulated into completedWorktreePathsRef).
    useEffect(() => {
        for (const [orchId, paths] of Object.entries(completedWorktreePathsRef.current)) {
            if (paths.length === 0) continue;
            const status = runStatusById[orchId];
            // Only clean up when the orchestrator's turn has ended (not while it's
            // still running or awaiting). This also guarantees no SETTLED sub-agent's
            // worktree is touched while a sibling is still running under the same
            // orchestrator — the orchestrator stays 'running'/'awaiting' until ALL
            // its sub-agents finish.
            if (status === 'running' || status === 'awaiting') continue;
            // Drain the paths and attempt cleanup for each.
            const toClean = paths;
            completedWorktreePathsRef.current = { ...completedWorktreePathsRef.current, [orchId]: [] };
            // Collect the sub-agent ids whose worktrees we're cleaning so the
            // registry can be pruned afterwards (mirrors the old resolveWorktreeCleanup).
            const cleanedSubIds: string[] = [];
            void (async () => {
                for (const wtPath of toClean) {
                    // Find the sub-agent conversation that owns this worktree path
                    // so we can also delete its branch and clear its state. Only
                    // settled sub-agents are here (running/awaiting ones are never
                    // accumulated), but double-check the live status anyway — never
                    // delete a worktree for a sub-agent that is still running or
                    // awaiting.
                    const sub = conversationsRef.current.find((entry) => samePath(entry.worktreePath, wtPath));
                    if (sub) {
                        const liveStatus = runStatusByIdRef.current[sub.id];
                        if (liveStatus === 'running' || liveStatus === 'awaiting') {
                            // Still active — skip this one entirely (folder + branch).
                            continue;
                        }
                        cleanedSubIds.push(sub.id);
                        // Delete the branch ref (mergeWorktree already did this on a
                        // clean merge, but a handoff/failed merge leaves it behind).
                        if (sub.worktreeBranch) {
                            try {
                                await gitDeleteBranch(sub.worktreeBranch, sub.projectRoot ?? null);
                            } catch {
                                // Non-fatal — branch may already be gone or checked out elsewhere.
                            }
                        }
                    }
                    try {
                        // Best-effort: the worktree may already be gone (mergeWorktree
                        // removes it). Force-remove if it still exists.
                        await gitWorktreeRemove(wtPath, true, null);
                    } catch {
                        // Non-fatal — already removed or not a valid worktree.
                    }
                }
                // Remove the cleaned sub-agents from the orchestrator's registry so
                // the Orchestrator bar no longer shows them — the cleanup is silent
                // but the bar should reflect that the worktrees are gone.
                if (cleanedSubIds.length > 0) {
                    setOrchestratorSubagents((prev) => {
                        const list = prev[orchId] ?? [];
                        if (list.length === 0) return prev;
                        const cleaned = new Set(cleanedSubIds);
                        const kept = list.filter((entry) => !cleaned.has(entry.id));
                        if (kept.length === list.length) return prev;
                        const next = { ...prev, [orchId]: kept };
                        if (kept.length === 0) delete next[orchId];
                        return next;
                    });
                }
            })();
        }
    }, [runStatusById]);

    const newChat = useCallback(
        // `seed` carries the calling surface's own grouping fields (Kanban's
        // boardId, Chat's folderId) so a fresh chat lands in the right group in
        // ONE step. Doing it as a follow-up patch is not equivalent: newChat sets
        // the active id through setState, so the caller has no id to patch until
        // the next render, and the chat is ungrouped in between.
        (projectRoot?: string | null, seed?: SurfaceConversationFields) => {
            if (activeConversation && isReusableBlankChat(activeConversation)) {
                // Reuse the empty active chat (a lazy stub is NOT empty — not loaded
                // yet). Not every empty chat is blank: a PR Review parent owns its
                // lanes with zero messages of its own, and must never be re-bound to
                // another project (see blankChat.ts). If a specific project was
                // requested (the user clicked a project with no chats), re-bind the
                // plain blank chat so it acts on the just-opened folder rather than
                // the one it was created under.
                if (projectRoot !== undefined && activeConversation.projectRoot !== projectRoot) {
                    // 🔴 Cross-project abandonment (the "unused worktree" fix): the chat
                    // is empty (no messages, no agent work) but it may carry a worktree
                    // that belongs to the OLD project (the user clicked "New worktree"
                    // here, never started a conversation, then switched to / opened a
                    // different project). That worktree is now orphaned — it can't be
                    // used from the new project, and leaving its state on the chat makes
                    // the footer show a dead worktree and can even cause a worktree to
                    // be created in the wrong project. Since the chat is empty there's
                    // nothing to preserve, so tear the old worktree down (folder +
                    // branch, same as the explicit Delete button) BEFORE re-binding.
                    // The git calls use the OLD project root (captured here) — not the
                    // new one we're about to set — because that's where the worktree
                    // physically lives. Fire-and-forget: the re-bind is synchronous, the
                    // disk cleanup runs in the background. Failures are non-fatal (a
                    // dirty worktree that refuses removal is left on disk rather than
                    // blocking the switch); the conversation state is cleared either
                    // way so the chat is cleanly scoped to the new project.
                    const oldPath = activeConversation.worktreePath;
                    const oldBranch = activeConversation.worktreeBranch;
                    const oldRoot = activeConversation.projectRoot;
                    if (oldPath && oldRoot && hasDesktopBridge()) {
                        void (async () => {
                            try {
                                await gitWorktreeRemove(oldPath, true, oldRoot);
                            } catch {
                                // Dirty worktree / git error — leave the folder on disk
                                // rather than forcing. The conversation state is cleared
                                // below regardless, so the chat is still cleanly rebound.
                            }
                            if (oldBranch) {
                                try {
                                    await gitDeleteBranch(oldBranch, oldRoot);
                                } catch {
                                    // Branch checked out elsewhere / already gone — non-fatal.
                                }
                            }
                        })();
                    }
                    updateConversation(activeConversation.id, (conversation) => ({
                        ...conversation,
                        projectRoot,
                        // Clear ALL worktree state — the old worktree is abandoned and
                        // (best-effort) removed above. No "Resume" offer: the branch is
                        // deleted, not kept.
                        worktreePath: null,
                        worktreeBranch: null,
                        worktreeBaseBranch: null,
                        worktreeName: null,
                        lastWorktreeBranch: null,
                    }));
                }
                // 🔴 The REUSE path must re-group too. A surface that reuses the
                // empty active chat for a different group (Kanban's "new chat in
                // this project") would otherwise leave it filed under the old one
                // — the chat appears to move, then reverts on reload.
                if (seed) updateConversation(activeConversation.id, (conversation) => ({ ...conversation, ...seed }));
                return;
            }
            const conversation = { ...createConversation(projectRoot), ...(seed ?? {}) };
            setConversations((prev) => [conversation, ...prev]);
            setActiveConversationId(conversation.id);
        },
        [activeConversation, createConversation, updateConversation],
    );

    /**
     * Patch a conversation's surface-owned grouping fields (Kanban's boardId,
     * Chat's folderId). Deliberately NARROW: a surface may re-file its own chat,
     * and may not reach into the engine's state for anything else.
     */
    const patchConversation = useCallback(
        (id: string, patch: SurfaceConversationFields, opts?: { touch?: boolean }) => {
            updateConversation(id, (conversation) => ({
                ...conversation,
                ...patch,
                // `touch` bumps recency so a re-filed chat surfaces at the top of
                // its new group — what re-filing means to the user. Off by default:
                // most patches are bookkeeping and must not reorder the sidebar.
                ...(opts?.touch ? { updatedAt: Date.now() } : {}),
            }));
        },
        [updateConversation],
    );

    // deleteConversation is now async (worktree cleanup needs git calls). It
    // returns a Promise; call sites that fire-and-forget (a forEach in an onClick)
    // simply ignore it — the cleanup runs in the background and the conversation is
    // removed from state once it lands. Prefer `await` where the caller can, so the
    // worktree folder + branch are gone before the conversation vanishes.
    //
    // Why cleanup here: before this, deleting a chat (or removing its project)
    // just dropped the conversation from React state — the worktree folder and its
    // chatoss/<…> branch were orphaned on disk forever. That's how the user ended
    // up with worktrees that have no chat and no changes: click "New worktree",
    // abandon the chat, and the worktree lingers. Now deleting the chat also tears
    // down its worktree (force-remove the folder, delete the branch) — the same
    // thing the explicit "Delete worktree" footer button does. Failures are
    // non-fatal (the conversation is still removed); a dirty worktree that refuses
    // removal is left on disk rather than blocking the delete.
    const deleteConversation = useCallback(async (id: string) => {
        const conversation = conversationsRef.current.find((entry) => entry.id === id);
        // Every round's lanes, follow-up rounds included (golden rule #12).
        const reviewChildIds = new Set(prReviewLaneIds(conversation));
        // Deleting a parallel-review parent also settles and removes its hidden
        // children; otherwise their runs and persisted transcripts would be orphaned.
        for (const childId of reviewChildIds) runsRef.current.get(childId)?.abort.abort();
        // 🚀 Kill this chat's terminal agents FIRST — synchronously, before the
        // conversation leaves state. A deleted Launch chat otherwise leaves N real
        // CLI processes running with no UI that can reach them and no way to stop
        // them short of quitting the app. Their worktree BRANCHES are deliberately
        // left alone: the chat is gone but the work those agents committed is not,
        // and the Worktrees page is where a user reviews or prunes it. (The wake
        // effect also reaps orphans as a backstop, for a delete that happens in
        // another window.)
        launchRef.current?.disposeConversation(id);
        const path = conversation?.worktreePath;
        const branch = conversation?.worktreeBranch;
        const root = conversation?.projectRoot;
        if (path && root && hasDesktopBridge()) {
            try {
                await gitWorktreeRemove(path, true, root);
            } catch {
                // Dirty worktree / git error — leave the folder on disk rather than
                // blocking the conversation delete. Better to orphan a folder than
                // to lose the chat the user asked to delete.
            }
            if (branch) {
                try {
                    await gitDeleteBranch(branch, root);
                } catch {
                    // Branch may be checked out elsewhere or already gone — non-fatal.
                }
            }
        }
        setConversations((prev) =>
            prev.filter((entry) => entry.id !== id && entry.prReviewParentId !== id && !reviewChildIds.has(entry.id)),
        );
    }, []);
    deleteConversationRef.current = deleteConversation;

    // Wire the safety reset (delete + fresh start) into the ref that
    // streamAssistantReply reads, so the tool loop can trigger it without a
    // forward reference to newChat/deleteConversation. deleteConversation is
    // async (worktree cleanup) — fire-and-forget it; newChat creates the fresh
    // conversation regardless, and the worktree teardown runs in the background.
    useEffect(() => {
        resetConversationRef.current = (id: string) => {
            // 🔴 Defense in depth for handleEndConversation's lane guard: a review lane or a
            // sub-agent is never deleted by the safety reset (nobody types into it).
            const target = conversationsRef.current.find((conversation) => conversation.id === id);
            if (target?.prReviewParentId || target?.orchestratorId) return;
            // A BACKGROUND chat's reset must not yank the user off what they are reading:
            // only the chat on screen is replaced by a fresh one.
            const onScreen = activeIdRef.current === id;
            void deleteConversation(id);
            if (onScreen) newChat();
        };
    }, [deleteConversation, newChat]);

    // 🔴 NSFW-creation ban: schedule a 15s delayed delete of a conversation
    // whose turn produced the NSFW-creation refusal (lib/safety.ts detectors).
    // Unlike the end_conversation safety reset above, this does NOT start a fresh
    // chat — the task spec is to DELETE the conversation after a 15s read window,
    // not to replace it. The active-chat state is cleared in the same timer so the
    // pane doesn't linger on a soon-to-vanish conversation (a subsequent render's
    // "active id no longer in list" effect would clear it anyway, but clearing it
    // here keeps the UI from flashing the refused content). The timer lives in a
    // ref map keyed by conversation id so a NEW conversation started in the 15s
    // window is untouched and the old one is still removed on schedule.
    const scheduleNsfwCreationDelete = useCallback(
        (conversationId: string) => {
            // De-dupe: if a delete is already pending for this conversation, do
            // nothing (a re-stream should not stack a second timer).
            if (nsfwDeleteTimersRef.current.has(conversationId)) return;
            const timer = setTimeout(() => {
                nsfwDeleteTimersRef.current.delete(conversationId);
                // Clear the active chat ONLY if it's still this conversation, so
                // a user who already started a new chat isn't yanked off it.
                if (activeIdRef.current === conversationId) {
                    setActiveConversationId(null);
                }
                void deleteConversation(conversationId);
            }, 15_000);
            nsfwDeleteTimersRef.current.set(conversationId, timer);
        },
        [deleteConversation],
    );

    // 🔴 Ref mirror of scheduleNsfwCreationDelete, read inside the mount-only
    // streamAssistantReply loop (which cannot take it as a dep without rebuilding
    // mid-stream — see the resetConversationRef / proposeTaskRef precedent). The
    // schedule fn is stable ([deleteConversation], itself []-stable), but the ref
    // is the convention the engine's loop closure expects.
    const scheduleNsfwDeleteRef = useRef<(id: string) => void>(() => {});
    useEffect(() => {
        scheduleNsfwDeleteRef.current = scheduleNsfwCreationDelete;
    }, [scheduleNsfwCreationDelete]);

    // Clear any pending NSFW-creation delete timers on unmount so a pending
    // delete never fires after the section is gone (which would mutate state on
    // an unmounted component / delete a conversation the user navigated away
    // from in a different window). The timers are ref-held specifically so this
    // one effect can reach them.
    useEffect(() => {
        return () => {
            for (const timer of nsfwDeleteTimersRef.current.values()) {
                clearTimeout(timer);
            }
            nsfwDeleteTimersRef.current.clear();
        };
    }, []);

    const renameConversation = useCallback((id: string, name: string) => {
        const trimmed = name.trim();
        setConversations((prev) =>
            prev.map((conversation) =>
                conversation.id === id ? { ...conversation, title: trimmed || conversation.title } : conversation,
            ),
        );
    }, []);

    // Pin/unpin a chat to the sidebar's "Pinned" section. Pin order is independent of
    // recency, so don't bump updatedAt here (mirrors the Chat section).
    const togglePin = useCallback((id: string) => {
        setConversations((prev) =>
            prev.map((conversation) =>
                conversation.id === id ? { ...conversation, pinned: !conversation.pinned } : conversation,
            ),
        );
    }, []);

    const setModelName = useCallback(
        (model: string) => {
            if (activeConversationId) {
                // Reset the stored effort level when the model changes so the
                // selector reflects the NEW model's default instead of keeping
                // the old model's choice. A stored thinkLevel would otherwise win
                // over the new model's thinkDefault (see activeThinkLevel). If the
                // old level already matched the new default the visible result is
                // identical, so this just re-derives it.
                updateConversation(activeConversationId, (conversation) => ({
                    ...conversation,
                    model,
                    thinkLevel: undefined,
                }));
            }
            chat.onModelChange(model);
        },
        [activeConversationId, updateConversation, chat],
    );

    const storedActiveMode: CodeMode = activeConversation?.mode ?? defaultMode;
    const activeMode: CodeMode = isRemix ? coerceRemixMode(storedActiveMode) : storedActiveMode;

    // Active conversation id, creating an empty conversation if there is none — so
    // attaching a board/file (or switching mode) before the first message has somewhere
    // to land.
    const ensureConversation = useCallback((): string => {
        if (activeConversation) return activeConversation.id;
        const conversation = createConversation();
        setConversations((prev) => [conversation, ...prev]);
        setActiveConversationId(conversation.id);
        return conversation.id;
    }, [activeConversation, createConversation]);

    const setMode = useCallback(
        (requested: CodeMode) => {
            const mode = isRemix ? coerceRemixMode(requested) : requested;
            // Ensure a conversation exists so switching mode on a fresh Code chat (e.g.
            // via the "/plan" composer command) actually sticks instead of no-opping.
            const conversationId = ensureConversation();
            updateConversation(conversationId, (conversation) => ({ ...conversation, mode }));
        },
        [ensureConversation, updateConversation, isRemix],
    );

    // Persist the user's reasoning-effort choice on the conversation so it carries
    // across turns. Shown only for thinking models (effortLevels non-empty).
    const setThinkLevel = useCallback(
        (level: ThinkLevel) => {
            const conversationId = ensureConversation();
            updateConversation(conversationId, (conversation) => ({ ...conversation, thinkLevel: level }));
        },
        [ensureConversation, updateConversation],
    );

    const attachBoard = useCallback(
        (id: string) => {
            const conversationId = ensureConversation();
            updateConversation(conversationId, (conversation) =>
                conversation.attachedBoardIds?.includes(id)
                    ? conversation
                    : { ...conversation, attachedBoardIds: [id] },
            );
        },
        [ensureConversation, updateConversation],
    );
    const detachBoard = useCallback(
        (id: string) => {
            if (!activeConversationId) return;
            updateConversation(activeConversationId, (conversation) => ({
                ...conversation,
                attachedBoardIds: (conversation.attachedBoardIds ?? []).filter((boardId) => boardId !== id),
            }));
        },
        [activeConversationId, updateConversation],
    );
    const attachFile = useCallback(
        (path: string) => {
            const conversationId = ensureConversation();
            updateConversation(conversationId, (conversation) =>
                conversation.attachedFilePaths?.includes(path)
                    ? conversation
                    : { ...conversation, attachedFilePaths: [...(conversation.attachedFilePaths ?? []), path] },
            );
        },
        [ensureConversation, updateConversation],
    );
    const detachFile = useCallback(
        (path: string) => {
            if (!activeConversationId) return;
            updateConversation(activeConversationId, (conversation) => ({
                ...conversation,
                attachedFilePaths: (conversation.attachedFilePaths ?? []).filter((filePath) => filePath !== path),
            }));
        },
        [activeConversationId, updateConversation],
    );
    // Files picked from the user's computer (content captured at attach time). De-dupes
    // by name so re-picking the same file replaces rather than duplicates it.
    const attachContextFiles = useCallback(
        (files: AttachedFile[]) => {
            if (files.length === 0) return;
            const conversationId = ensureConversation();
            updateConversation(conversationId, (conversation) => {
                const existing = conversation.attachedContextFiles ?? [];
                const names = new Set(files.map((file) => file.name));
                return {
                    ...conversation,
                    attachedContextFiles: [...existing.filter((file) => !names.has(file.name)), ...files],
                };
            });
        },
        [ensureConversation, updateConversation],
    );
    const detachContextFile = useCallback(
        (id: string) => {
            if (!activeConversationId) return;
            updateConversation(activeConversationId, (conversation) => ({
                ...conversation,
                attachedContextFiles: (conversation.attachedContextFiles ?? []).filter((file) => file.id !== id),
            }));
        },
        [activeConversationId, updateConversation],
    );
    // Attach ANOTHER code project folder to this chat for read-only context. The
    // agent peeks at it via the read_file/list_dir/search `project` arg; the write
    // tools take no `project` arg, so it is never writable from this chat. The
    // chat's own `projectRoot` can't be attached to itself.
    const attachProject = useCallback(
        (path: string) => {
            const trimmed = path.trim();
            if (!trimmed) return;
            const conversationId = ensureConversation();
            updateConversation(conversationId, (conversation) => {
                const root = conversation.projectRoot;
                const existing = conversation.attachedProjectRoots ?? [];
                if (trimmed === root || existing.includes(trimmed)) return conversation;
                return { ...conversation, attachedProjectRoots: [...existing, trimmed] };
            });
        },
        [ensureConversation, updateConversation],
    );
    const detachProject = useCallback(
        (path: string) => {
            if (!activeConversationId) return;
            updateConversation(activeConversationId, (conversation) => ({
                ...conversation,
                attachedProjectRoots: (conversation.attachedProjectRoots ?? []).filter(
                    (root) => root !== path,
                ),
            }));
        },
        [activeConversationId, updateConversation],
    );

    // Kick off the auto-runner: drive the agent through the attached board's incomplete
    // tasks. No-op without an attached board or while a turn is already running.
    const startBoardRun = useCallback(async () => {
        const conversation = activeConversation;
        if (!conversation || runsRef.current.has(conversation.id)) return;
        if (!conversation.attachedBoardIds?.length) return;
        // The button doesn't depend on rendered messages, so the chat could still
        // be a lazy stub — load before building history off it.
        const history = await ensureLoaded(conversation.id);
        await runTurn(conversation.id, history, AUTO_RUNNER_PROMPT, { autoRun: true });
    }, [activeConversation, ensureLoaded, runTurn]);

    // Plan card — "Approve & build": switch to Agent mode and run the plan. The plan
    // message is stamped approved in the history we hand to the turn (runTurn rebuilds
    // messages from that history, so a separate patch would be clobbered). The shared
    // logic lives in approvePlanInMode so the Auto counterpart (approvePlanAuto) is the
    // same path with a different mode — see src/code/turn/planApproval.ts.
    const approvePlan = useCallback(
        (messageId: string) => {
            approvePlanInMode({
                // A still-unloaded chat has no messages to build a history from (the preview that
                // shows its Plan card is display-only): refuse rather than run on an empty one.
                conversation: activeConversation?.messagesLoaded === false ? null : activeConversation,
                messageId,
                mode: 'agent',
                isRunning: !!activeConversation && runsRef.current.has(activeConversation.id),
                setMode,
                runTurn,
            });
        },
        [activeConversation, setMode, runTurn],
    );

    // Plan card — "Approve & build (Auto)": the Auto counterpart to approvePlan.
    // Same approval + build, but in Auto mode (autonomous — no per-command approval
    // pauses), mirroring the retryInMode(mode) banner's "Run + Auto On" (Auto) path.
    const approvePlanAuto = useCallback(
        (messageId: string) => {
            approvePlanInMode({
                conversation: activeConversation?.messagesLoaded === false ? null : activeConversation,
                messageId,
                mode: 'auto',
                isRunning: !!activeConversation && runsRef.current.has(activeConversation.id),
                setMode,
                runTurn,
            });
        },
        [activeConversation, setMode, runTurn],
    );

    // Plan card — "Dismiss": collapse the actions, keep the plan text as a record.
    const dismissPlan = useCallback(
        (messageId: string) => {
            if (!activeConversationId) return;
            patchMessage(activeConversationId, messageId, { planStatus: 'dismissed' });
        },
        [activeConversationId, patchMessage],
    );

    // Read-only banner — "×": dismiss the "switch to Agent" prompt without switching
    // (the user wants to stay in Plan/Ask mode). Clears modeBlocked so the banner hides.
    // The conversation that holds a message. A banner can live in a chat that is NOT the active
    // one — a parallel PR Review lane renders in the parent's workspace — and acting on the
    // active chat instead made the lane's Dismiss/Retry buttons silently do nothing.
    const conversationOwningMessage = useCallback(
        (messageId: string): CodeConversation | undefined =>
            conversationsRef.current.find((conversation) => conversation.messages.some((message) => message.id === messageId)),
        [],
    );

    const dismissModeBlock = useCallback(
        (messageId: string) => {
            const ownerId = conversationOwningMessage(messageId)?.id ?? activeConversationId;
            if (!ownerId) return;
            patchMessage(ownerId, messageId, { modeBlocked: undefined });
        },
        [activeConversationId, conversationOwningMessage, patchMessage],
    );

    // Read-only block — "Switch to Agent & run": re-run the user message that the
    // Plan/Ask turn refused, in the chosen mode (Agent or Auto). Replacing the
    // blocked reply. Used by the banner's "Run" (Agent) and "Run + Auto On" (Auto)
    // actions so the user picks how autonomous the retry is, not just "Agent".
    const retryInMode = useCallback(
        (assistantMessageId: string, mode: CodeMode) => {
            const conversation = conversationOwningMessage(assistantMessageId) ?? activeConversation;
            if (!conversation || conversation.messagesLoaded === false || runsRef.current.has(conversation.id)) return;
            const index = conversation.messages.findIndex((message) => message.id === assistantMessageId);
            if (index < 1) return;
            const userMessage = conversation.messages[index - 1];
            if (!userMessage || userMessage.role !== 'user') return;
            const history = conversation.messages.slice(0, index - 1);
            // setMode switches the ACTIVE chat's mode; a banner in another chat switches only that chat.
            if (conversation.id === activeIdRef.current) setMode(mode);
            else updateConversation(conversation.id, (entry) => ({ ...entry, mode }));
            void runTurn(conversation.id, history, userMessage.content, { mode }, userMessage.images);
        },
        [activeConversation, conversationOwningMessage, setMode, runTurn, updateConversation],
    );

    const retryInAgentMode = useCallback(
        (assistantMessageId: string) => retryInMode(assistantMessageId, 'agent'),
        [retryInMode],
    );

    const activeRunStatus = activeConversationId ? runStatusById[activeConversationId] : undefined;
    const isStreaming = activeRunStatus === 'running';
    const isActiveAwaiting = activeRunStatus === 'awaiting';

    // 🔴 Answer a SPECIFIC conversation's pending ask_question.
    //
    // Split out of answerActive because a DETACHED run is never the active
    // conversation: com.chatoss.engine's `answer` API (lib/engineHostApi.ts)
    // resolves a question on an .aip caller's hidden conversation, which the
    // user is by definition not looking at. answerActive was already
    // per-conversation underneath — it just sourced the id from activeIdRef —
    // so this is the same mechanism with the id supplied instead of assumed.
    const answerConversation = useCallback((id: string, answer: string, opts?: { fromApp?: boolean }) => {
        if (!id) return;
        // 🔴 An installed .aip app (the platform `answer` API) may answer an ask_question, but never
        // PR Review's approval card — that click is the gate between the model and a teammate's PR.
        if (opts?.fromApp && needsUiAnswer(conversationsRef.current.find((c) => c.id === id)?.messages)) return;
        const handle = runsRef.current.get(id);
        if (handle) {
            handle.answer?.(answer);
            return;
        }
        // No local run — this is a remote run mirrored from another window.
        // Forward the answer over the cross-window bus to its owner.
        if (remoteRunRef.current.has(id)) {
            emitQuestionAnswered(id, answer);
        }
    }, []);

    const answerActive = useCallback(
        (answer: string) => {
            const id = activeIdRef.current;
            if (!id) return;
            answerConversation(id, answer);
        },
        [answerConversation],
    );

    // 🎼 Orchestrate: resolve a paused spawn_subagent picker card with the user's
    // chosen model + effort (useDefault = "use this for the rest of the conversation").
    const answerSubagentSpawn = useCallback(
        (conversationId: string | null, choice: { model: string; thinkLevel?: ThinkLevel; useDefault: boolean }) => {
            const id = conversationId ?? activeIdRef.current;
            if (!id) return;
            runsRef.current.get(id)?.answerSpawn?.(choice);
        },
        [],
    );

    // 🚀 Launch: resolve a paused terminal-agent setup card with this agent's
    // CLI + model + effort (null = cancelled / Stop).
    const answerTerminalSpawn = useCallback(
        (conversationId: string | null, choice: TerminalSpawnChoice | null) => {
            const id = conversationId ?? activeIdRef.current;
            if (!id) return;
            runsRef.current.get(id)?.answerTerminalSpawn?.(choice);
        },
        [],
    );

    /**
     * Append a system NOTICE to a conversation — an assistant-styled card with no
     * prose, used for something the app decided before a turn could start.
     *
     * 🔴 The Chat section's cloud CONCURRENCY cap is why this exists: the plan's
     * parallel-model limit is checked before the send, and refusing silently would
     * look identical to a message that vanished. The check itself stays with the
     * caller — the engine has no business knowing about billing tiers — but the
     * conversation is the engine's state, so writing to it must be the engine's.
     */
    const noticeInConversation = useCallback(
        (conversationId: string, notice: string, model?: string) => {
            updateConversation(conversationId, (conversation) => ({
                ...conversation,
                updatedAt: Date.now(),
                messages: [
                    // A lazy stub's `messages` is empty because it is not loaded, not
                    // because the chat is: appending to it would look like a wipe on
                    // the next save. Replace rather than append in that case — the
                    // stored transcript is untouched and re-hydrates on open.
                    ...(conversation.messagesLoaded === false ? [] : conversation.messages),
                    {
                        id: createId(),
                        role: 'assistant' as const,
                        content: '',
                        ...(model ? { model } : {}),
                        notice,
                        timestamp: Date.now(),
                    },
                ],
            }));
        },
        [updateConversation],
    );

    // ── Manual compaction (the gauge's Compact button + '/compact') ───────────
    // The user-driven twin of the automatic pass. ONE code path: everything the
    // pass does — the target pick, the request build (tool results included),
    // the streamed summary, the anchor + persistence — lives in
    // compactConversation(). This callback only decides whether a pass may
    // START (and where the user is told no), so the two entry points behave
    // identically because they call the SAME function.
    const compactNow = useCallback(async (): Promise<ManualCompactionOutcome> => {
        const conversationId = activeIdRef.current;
        if (!conversationId) return 'nothing';
        // A manual action must never summarize a sidebar stub's empty list —
        // hydrate first (no-op once loaded).
        await ensureLoadedRef.current(conversationId);
        const convo = conversationsRef.current.find((entry) => entry.id === conversationId);
        // A conversation that vanished under the action has nothing to write to
        // (the notice card would be dropped) and nothing to compact.
        if (!convo) return 'nothing';
        // 🔴 "Nothing to compact" and "a turn is live" are decided BEFORE the
        // model call — pickCompactionTarget is the SAME gate the automatic pass
        // uses, so a too-short chat costs nothing at all.
        const blocked: ManualCompactionOutcome | null = !pickCompactionTarget(convo.messages, convo.compaction)
            ? 'nothing'
            : runsRef.current.has(conversationId)
              ? 'running'
              : compactingRef.current.has(conversationId)
                ? 'busy'
                : null;
        if (blocked) {
            // A typed '/compact' that silently does nothing is indistinguishable
            // from a message that vanished — every non-run outcome lands as a
            // transcript notice (the same card the Chat concurrency refusal uses).
            noticeInConversation(conversationId, MANUAL_COMPACT_NOTICE[blocked]);
            return blocked;
        }
        const model = convo.model ?? activeModel;
        if (await compactConversation(conversationId, model)) return 'compacted';
        // A false return is either a failed summarization or a target that
        // vanished while we waited (a message landed / the anchor was edited
        // away). Re-check before blaming the model.
        const after = conversationsRef.current.find((entry) => entry.id === conversationId);
        if (!after || !pickCompactionTarget(after.messages, after.compaction)) {
            noticeInConversation(conversationId, MANUAL_COMPACT_NOTICE.nothing);
            return 'nothing';
        }
        noticeInConversation(conversationId, MANUAL_COMPACT_NOTICE.failed);
        return 'failed';
    }, [activeModel, compactConversation, noticeInConversation]);

    const selectConversation = useCallback(
        (id: string | null) => {
            setActiveConversationId(id);
            if (id) {
                clearUnread(id);
                // Stamp lastClickedAt — the ONLY input to Recent sorting. This is a
                // user-driven selection (a sidebar click), never agent activity.
                setConversations((prev) =>
                    prev.map((conversation) =>
                        conversation.id === id
                            ? { ...conversation, lastClickedAt: Date.now() }
                            : conversation,
                    ),
                );
            }
        },
        [clearUnread],
    );

    return {
        conversations,
        activeConversationId,
        activeConversation,
        activeTailPreview,
        isStreaming,
        isActiveAwaiting,
        hasLiveTurn: activeConversationId ? liveTurnIds.has(activeConversationId) : false,
        runStatusById,
        launchWorkingByConversation,
        backgroundWorkingByConversation,
        tokenUsage,
        isCompacting: activeConversationId ? Boolean(compactingById[activeConversationId]) : false,
        // Manual compaction — the gauge's Compact button and the composer's
        // '/compact' command share this one entry point (see compactNow).
        compactNow,
        modelName: activeModel,
        setModelName,
        thinkingEnabled: thinkingSupported,
        thinkingSupported,
        effortLevels,
        thinkLevel: effortLevels.length ? activeThinkLevel : undefined,
        setThinkLevel,
        setActiveConversationId: selectConversation,
        newChat,
        patchConversation,
        noticeInConversation,
        deleteConversation,
        togglePin,
        renameConversation,
        markUnread,
        ensureConversationLoaded: ensureLoaded,
        continueDetachedRun,
        send,
        startPrReview,
        startPrReviewFollowUp,
        restartPrReviewAgent,
        continuePrReviewAgent,
        retryPrReviewSynthesis,
        editMessage,
        getSubagentRollbackPreview,
        startAutomationRun,
        mode: activeMode,
        setMode,
        attachedBoardIds: activeConversation?.attachedBoardIds ?? EMPTY_STRING_ARRAY,
        attachedFilePaths: activeConversation?.attachedFilePaths ?? EMPTY_STRING_ARRAY,
        attachedContextFiles: activeConversation?.attachedContextFiles ?? EMPTY_FILE_ARRAY,
        attachedProjectRoots: activeConversation?.attachedProjectRoots ?? EMPTY_STRING_ARRAY,
        attachBoard,
        detachBoard,
        attachFile,
        detachFile,
        attachContextFiles,
        detachContextFile,
        attachProject,
        detachProject,
        startBoardRun,
        approvePlan,
        approvePlanAuto,
        dismissPlan,
        retryInAgentMode,
        retryInMode,
        dismissModeBlock,
        boards: kanban.boards,
        answerActive,
        answerConversation,
        answerSubagentSpawn,
        answerTerminalSpawn,
        stop,
        reconcileRunStatus,
        queuedMessages: activeConversationId ? queuedById[activeConversationId] ?? [] : [],
        queuedById,
        cancelQueued,
        sendQueuedNow,
        proposedTasks,
        startProposedTask,
        dismissProposedTask,
        updateProposedTask,
        proposeTask,
        createWorktree,
        openWorktreeInChat,
        removeWorktree,
        mergeWorktree,
        deleteWorktree,
        deleteWorktreeBranch,
        clearWorktreeState,
        worktreeConflict,
        resolveWorktreeConflict,
        allowedCommands,
        orchestratorSubagents,
        selectedSubagentId,
        setSelectedSubagentId,
        stopSubagent,
        resumeInterruptedBatch,
        dismissInterruptedBatch,
        waitingForSubagents,
        resumePhase,
        // ⏳ The reactive view of the background-command registry (see the mirror
        // effect at the top of the hook). NOT to be confused with the turn
        // context's `backgroundTasks()` accessor, which hands the tool handlers
        // the live registry object — this is the render-safe snapshot.
        backgroundTasks: backgroundTaskList,
        // ⏳ The twin reactive view of the monitor registry (see the mirror
        // effect beside the task mirror) — what the pane's "Waiting on
        // monitor…" row renders from.
        monitors: monitorList,
        refreshBackgroundTask,
        stopBackgroundTask,
    };
}
