import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import ReactMarkdown, { type Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import ModelSelector from './ModelSelector';
import MessageQuestion from './MessageQuestion';
import EffortSelector from './EffortSelector';
import OllamaSetup, { type SetupStatus } from './OllamaSetup';
import RecommendedModelDownload from './RecommendedModelDownload';
import { RECOMMENDED_LOCAL_MODEL } from '../lib/recommendedModel';
import { PLAIN_TEXT_ENTRY_PROPS } from '../lib/plainTextEntry';
import { isCloudModelName, type ChatTurn, type OllamaModel, type PullState, type ThinkLevel } from '../lib/ollama';
import { isPaidCloudUser } from '../lib/cloud';
import { modelDisplayName, isCustomModelName } from '../lib/apiKeys';
import { modelSupportsCapability } from '../lib/modelCapabilities';
import { fileToAttachment, isImageFile, type Attachment } from '../lib/images';
import { copyToClipboard } from '../lib/clipboard';
import { formatTokenCount } from '../lib/context';
import { contextUsagePct } from '../lib/contextGauge';
import { loadBoards } from '../kanban/storage';
import type { KanbanBoard } from '../kanban/types';
import {
    detectMentionToken,
    filterBoards,
    replaceMentionToken,
    toAttachedBoard,
    type AttachedBoard,
    type MentionToken,
} from '../lib/mentions';
import { readFileAsContext, type AttachedFile } from '../lib/files';
import QueuedMessages from '../code/pane/QueuedMessages';
import { shortUrl } from '../lib/web';
import { useStickToBottom } from '../lib/useStickToBottom';
import { UNIT_KEY_ATTR, useTranscriptWindow } from '../lib/useTranscriptWindow';
import { TURN_WINDOW, turnWeight } from '../lib/transcriptWindow';
import ScrollToBottomButton from './ScrollToBottomButton';
import TranscriptEarlier from './TranscriptEarlier';
import MessagePreviewOverlay from './MessagePreviewOverlay';
import { openExternal } from '../lib/desktop';
import { MLX_IMAGE_WARNING } from '../lib/history';
import { redactSecrets } from '../lib/redact';
import { isInEditComposerPopover } from './EditComposerPopoverPortal';
import '../lib/mentions.css';
import { useAutosizeTextarea } from '../lib/autosizeTextarea';

// A step in an agent "plan" — one board operation the Kanban chat works through.
export type PlanStepStatus = 'pending' | 'running' | 'done' | 'error';
export interface PlanStep {
    label: string;
    status: PlanStepStatus;
}
// A checklist the Kanban agent builds for a complex request and ticks off one step
// at a time. Set only by the Kanban chat (see useKanbanChat); the main Chat ignores it.
export interface MessagePlan {
    title?: string;
    steps: PlanStep[];
}

export interface ChatMessage {
    id: string;
    role: 'user' | 'assistant';
    content: string;
    thinking?: string;
    thinkingMs?: number;
    // 🔇 Engine-injected follow-up (a background task finished / a monitor
    // matched). The model sees it as a user turn; the transcript does NOT
    // render it as a user bubble — the wake is engine plumbing, not a message
    // the user typed. See src/code/quietTurns.ts for the render-side filter.
    hidden?: boolean;
    // 🔇 The assistant reply to a hidden wake (background task finished /
    // monitor matched). The agent is CONTINUING the same conversation in the
    // background — not answering a new user message. The pane renders it with
    // a "Background work" badge and a distinct working label so a resumed
    // turn never reads as a second conversation running above the user's
    // input (the 2026-09-09 "two conversations in one chat" report).
    wakeContinuation?: boolean;
    // Set when the reply was rescued from a runaway output loop, or when the turn
    // carries a non-fatal note (e.g. a recovered upstream error) — shown as a
    // small muted line above the answer.
    notice?: string;
    // A live to-do checklist the agent is working through — set by the Kanban chat's
    // plan_board (an engine-executed bulk build) or the Code chat's update_plan tool
    // (the model's own self-reported progress; see lib/updatePlan.ts). Chat ignores it.
    plan?: MessagePlan;
    // Set while the assistant has paused to ask the user a clarifying question (the
    // amber "needs input" state). `questionOptions` are optional one-tap answers.
    // Both clear once the user replies; the answer is then folded into `content`.
    pendingQuestion?: string;
    questionOptions?: string[];
    // Code section only. The raw shell command awaiting approval — when set, the
    // pause renders as the dedicated command-approval card (not the amber question
    // block). Cleared once the user approves/declines.
    pendingCommand?: string;
    // Code section only. Why Auto mode paused for this command (the matched risk,
    // e.g. "deletes files") — Auto auto-runs safe commands, so when the card DOES
    // appear the user should see what tripped it. Set/cleared with pendingCommand.
    pendingCommandRisk?: string;
    // Code section only. The app folder the agent wants to publish as a ChatOSS
    // .aip — when set, the pause renders as the dedicated Publish / Cancel card
    // (not the amber question block and not the command-approval card). Cleared
    // once the user publishes or cancels.
    pendingPublish?: { folder: string };
    // Code section only. The app submission the agent wants to list in the
    // ChatOSS App Store — when set, the pause renders as the dedicated
    // Publish to Store / Cancel card (its own block, like pendingPublish).
    // Cleared once the user confirms or cancels.
    pendingStorePublish?: { name: string; category: string; repoUrl: string };
    // Code section (PR Review mode) only. The review the agent wants to post to a
    // GitHub pull request, paused so the user can read the EXACT text — verdict,
    // body, every comment and the line it sits on — and approve it. When set, the
    // pause renders as the dedicated review-approval card (its own block, like
    // pendingPublish); the agent cannot post without it. Cleared once the user
    // picks a chip or cancels.
    pendingPrReview?: import('../lib/prReviewData').PrReviewCardData;
    // Code section (a parallel PR Review's parent chat) only. A follow-up review box the
    // agent offered with offer_follow_up_review, pre-filled with the latest round's
    // reviewers. NOT run state: it blocks no turn, so it is persisted and survives a
    // relaunch (stripRunState must leave it alone). The round it starts is recorded on
    // the conversation (prReviewFollowUps[].offerMessageId), never written back here.
    prReviewOffer?: import('../code/prReviewBatch').PrReviewOffer;
    // A parent-only unified review turn: the round it reconciles, and the canonical
    // findings it independently verified. Both are durable app data, not run state.
    prReviewSynthesisRound?: number;
    prReviewFindings?: import('../lib/prReviewFindings').PrReviewFindingRecord;
    // Code section (Orchestrate mode) only. A sub-agent the orchestrator wants to
    // spawn, paused so the user can pick the model + reasoning effort for it. When
    // set, the pause renders as the dedicated sub-agent-spawn card (not the amber
    // question block). Cleared once the user confirms or cancels.
    pendingSubagentSpawn?: {
        task: string;
        summary: string;
        // The model the orchestrator chat is currently using — pre-selected default.
        defaultModel: string;
        // Effort levels the default model supports (empty if it can't think).
        effortLevels: ThinkLevel[];
        defaultEffort?: ThinkLevel;
    };
    // Code section (Orchestrate mode) only. Sub-agents whose turns were CUT OFF when
    // the window's web view restarted (or ChatOSS was closed) and that the engine did
    // not restart by itself — rendered as a "N sub-agents were interrupted — Resume"
    // card under the orchestrator's last message. PERSISTED (stripRunState keeps it) so
    // the card is still there after another restart; `status` records what the user did.
    interruptedBatch?: import('../code/turn/reloadRecovery').InterruptedBatch;
    // Code section (Launch mode) only. A batch of terminal agents the Launch
    // agent wants to start, paused so the user can pick EACH one's coding CLI,
    // model and reasoning effort. When set, the pause renders as the dedicated
    // terminal-agent setup card (not the amber question block). Cleared once the
    // user starts the batch or cancels.
    pendingTerminalSpawn?: {
        // Index into the spawn call's agents array — the key the answer echoes
        // back, because two agents in a batch may share a name.
        index: number;
        name: string;
        // The agent's FULL task. Never truncated: the choice being made IS about
        // the task, so the card shows all of it.
        prompt: string;
        suggestedCli: import('../lib/launchTools').LaunchCliOption | null;
        defaultModel: string;
        defaultEffort: string | null;
        // "2 of 5" — a serial pause has to say how long it goes on for.
        position: number;
        total: number;
    };
    // Code section only. A Plan-mode result: renders inside a Plan card with
    // Approve / Revise / Dismiss actions. `planStatus` tracks which was taken;
    // 'superseded' = a newer Plan-mode turn replaced this plan (set the moment the
    // revision is SENT, so stale Approve buttons vanish while the new plan streams).
    isPlan?: boolean;
    planStatus?: 'pending' | 'approved' | 'dismissed' | 'superseded';
    // Code section only. Set when a read-only (Plan/Ask) turn was stopped because
    // the model tried to act — renders a "switch to Agent mode" prompt with the
    // mode that was blocked, instead of silently looping on rejected tool calls.
    modeBlocked?: 'plan' | 'ask' | 'pr-review';
    // Web pages fetched for this turn because the user's message had URL(s) — shown
    // as a small "read page" line above the reply.
    fetchedUrls?: { url: string; ok: boolean }[];
    // Faithful record of the tool exchange this assistant turn performed — the real
    // tool_calls it emitted, the tool results it received, and its closing prose.
    // Set only on assistant turns that called tools, and replayed verbatim on later
    // turns so the model sees its TRUE tool history. The "⚙ tool — result" lines in
    // `content` are for display only and must never be replayed: a model shown its
    // own annotations imitates them, emitting fake tool-result text instead of real
    // calls (the "says it did it but didn't" bug). See lib/history.ts.
    replayTurns?: ChatTurn[];
    // Code section only. The tool call currently executing this round — cleared the
    // instant it resolves, BEFORE the result is pushed to history, so it never leaks
    // into replayTurns. Drives a live "running: <name> <detail>" row below the reply.
    runningTool?: { name: string; detail?: string };
    // Code section only. A short end-of-turn recap (duration, tool calls, files
    // changed), computed once when the turn ends. Display-only, same reasoning as
    // pendingQuestion — excluded from replay because buildHistoryTurns never reads it.
    turnSummary?: { durationMs: number; toolCalls: number; filesChanged: number; tokensUsed?: number; tokensEstimated?: boolean };
    // Code section only. Live metrics for the in-progress turn: when it started and
    // how many tool calls have been issued so far. The timer is rendered by the UI;
    // this field is display-only and excluded from replay like turnSummary.
    turnLive?: { start: number; tools: number; tokens: number; tokensEstimated?: boolean };
    // Code section only. The files this turn created/modified via write_file/edit_file,
    // with each file's FIRST pre-change content — the rollback record for edit-and-
    // resend (editing an earlier message reverts everything after it to that point).
    // `before` is null when the snapshot was too large to keep (revert then skips that
    // file) — and irrelevant for kind 'add', where revert deletes the file. Excluded
    // from replay (buildHistoryTurns never reads it), like turnSummary.
    fileChanges?: { path: string; kind: 'add' | 'modify'; before: string | null }[];
    model?: string;
    images?: string[];
    timestamp: number;
}

interface ChatPanelProps {
    activeConversationTitle: string;
    input: string;
    isStreaming: boolean;
    // True while the chat on screen is paused on a clarifying question (amber state):
    // the composer answers instead of starting a new turn.
    isAwaiting?: boolean;
    messages: ChatMessage[];
    // The conversation on screen. A different id re-seeds the transcript window at the tail
    // (lib/transcriptWindow.ts) and re-arms stick-to-bottom, so a chat always opens at its end.
    conversationId?: string | null;
    // 🔴 The conversation's messages are still on disk (a lazy stub). `messages` is then only a
    // DISPLAY-ONLY tail (or empty) — see CodeChatEngine.activeTailPreview — so "Copy chat" is
    // disabled and the empty "What's on your mind?" welcome must not flash.
    historyPending?: boolean;
    // …and more of the transcript is still being read from disk.
    earlierLoading?: boolean;
    // Estimated size of the next request + a per-category breakdown for the
    // clickable gauge popover (system / attachments / tools / messages / results).
    tokenUsage: { used: number; limit: number; breakdown: Array<{ key: string; label: string; tokens: number }> };
    // True while a background compaction is summarizing this chat's older history.
    isCompacting?: boolean;
    modelName: string;
    models: OllamaModel[];
    pulls: Record<string, PullState>;
    ollamaState: 'checking' | 'online' | 'offline';
    setupStatus: SetupStatus | null;
    noModels: boolean;
    // True while the user is on a PAID cloud plan (signed in + non-'none' gate).
    // A paid user must never be blocked by the Ollama setup / no-models screens —
    // their models come from the cloud, not the local daemon. See
    // isPaidCloudUser in lib/cloud.ts.
    paidCloudUser?: boolean;
    ollamaHost: string;
    isDesktop: boolean;
    ollamaBusy: boolean;
    isSidebarCollapsed: boolean;
    effort: ThinkLevel;
    effortLevels: ThinkLevel[];
    thinkingSupported: boolean;
    visionSupported: boolean;
    // Web search: available while an Ollama account is signed in to the local
    // daemon; enabled is the user's globe-toggle choice (persisted app-wide).
    webSearchAvailable: boolean;
    webSearchEnabled: boolean;
    onToggleWebSearch: () => void;
    // Cloud (web app) models — tier-gated OpenRouter models via the proxy.
    cloudModels?: import('../lib/cloud').CloudModel[];
    cloudCapabilityModels?: import('../lib/cloud').CloudModel[];
    // The full public browse catalog — used to classify why a saved model is
    // blocked for the user's tier (closed-frontier vs. above the Starter
    // low-usage allowance) so the picker shows the right upgrade message.
    cloudFullCatalog?: import('../lib/cloud').CloudModel[];
    cloudGate?: import('../lib/cloud').CloudModelGate;
    cloudSignedIn?: boolean;
    onCloudSignIn?: () => void;
    onUpgrade?: () => void;
    onOpenModelsApp?: () => void;
    // BYOK (userkey::) model ids — shown on the Ollama setup screen so an
    // API-key user without Ollama can pick their model and skip the Ollama gates.
    customModelIds?: string[];
    onSelectCustomModel?: (id: string) => void;
    // The signed-in account's plan + monthly usage (from /api/me/status). Shown
    // at the bottom of the token-context popover as "Cloud usage limit this
    // month"; free / signed-out users get an upgrade call-to-action there.
    cloudStatus?: import('../lib/cloud').CloudAccountStatus | null;
    mlxActive: boolean;
    mlxVisionBlocked: boolean;
    attachments: Attachment[];
    onAddImages: (files: File[]) => void;
    onRemoveAttachment: (id: string) => void;
    mentionBoards: AttachedBoard[];
    onAttachBoard: (board: AttachedBoard) => void;
    onRemoveBoard: (id: string) => void;
    // LIVE board list for the @/+ picker (the Kanban store's kanban.boards), so a
    // board created mid-conversation appears immediately instead of only after
    // reloading (the old loadBoards() preload-cache path went stale until restart).
    boards: KanbanBoard[];
    mentionFiles: AttachedFile[];
    onAttachFile: (file: AttachedFile) => void;
    onRemoveFile: (id: string) => void;
    onInputChange: (value: string) => void;
    onModelChange: (value: string) => void;
    onRefreshModels: () => void;
    onPullModel: (value: string) => void;
    onCancelPull: (value: string) => void;
    onDeleteModel: (value: string) => void;
    onUnsaveModel: (value: string) => void;
    onSaveCloudModel?: (value: string) => void;
    onEffortChange: (level: ThinkLevel) => void;
    onSend: () => void;
    onEditMessage: (
        id: string,
        newContent: string,
        images: string[],
        options?: { model: string; think?: ThinkLevel },
    ) => void;
    onStop: () => void;
    // 🔴 Mid-turn queued messages (the anti-drop fix): messages the user sent
    // while a turn was running. They render in a strip above the composer and
    // drain into ONE follow-up turn when the live turn ends.
    queuedMessages?: { id: string; content: string; images?: string[] }[];
    onCancelQueued?: (queuedId: string) => void;
    onSendQueuedNow?: (queuedId: string) => void;
    // Deliver a reply to the assistant's pending question (quick-reply chips use this;
    // the composer's normal Send routes here too while awaiting).
    onAnswerQuestion?: (answer: string) => void;
    onDownloadOllama: () => void;
    onStartOllama: () => void;
    onRecheckOllama: () => void;
}

const SendIcon: React.FC = () => (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <path d="M8 13V3.5M8 3.5 4 7.5M8 3.5l4 4" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
);

const StopIcon: React.FC = () => (
    <svg width="13" height="13" viewBox="0 0 13 13" fill="none" aria-hidden="true">
        <rect x="2.5" y="2.5" width="8" height="8" rx="1.6" fill="currentColor" />
    </svg>
);

const ClipboardIcon: React.FC = () => (
    <svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <rect x="4" y="3" width="8" height="11" rx="1.5" stroke="currentColor" strokeWidth="1.3" />
        <path d="M6 3.1v-.5A1.1 1.1 0 0 1 7.1 1.5h1.8A1.1 1.1 0 0 1 10 2.6v.5" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
    </svg>
);

const CheckIcon: React.FC = () => (
    <svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <path d="M3.5 8.5 6.5 11.5 12.5 5" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
);

const ImageIcon: React.FC = () => (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <rect x="2" y="3" width="12" height="10" rx="2" stroke="currentColor" strokeWidth="1.3" />
        <circle cx="5.5" cy="6.5" r="1.1" fill="currentColor" />
        <path d="M3 11.5 6.5 8l2 2L11 7.5l2 2.2" stroke="currentColor" strokeWidth="1.3" strokeLinejoin="round" />
    </svg>
);

const PaperclipIcon: React.FC = () => (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <path
            d="M11.5 5.5 6.7 10.3a1.5 1.5 0 1 0 2.1 2.1l4.8-4.8a3 3 0 0 0-4.2-4.2L4.3 8.3a4.5 4.5 0 0 0 6.4 6.4"
            stroke="currentColor"
            strokeWidth="1.3"
            strokeLinecap="round"
            strokeLinejoin="round"
        />
    </svg>
);

const PlusIcon: React.FC = () => (
    <svg width="17" height="17" viewBox="0 0 18 18" fill="none" aria-hidden="true">
        <path d="M9 4v10M4 9h10" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
    </svg>
);

// Globe for the web-search toggle (meridians + equator, like Ollama's app).
export const GlobeIcon: React.FC = () => (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <circle cx="8" cy="8" r="6" stroke="currentColor" strokeWidth="1.3" />
        <path d="M2 8h12" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
        <path
            d="M8 2c1.66 1.5 2.6 3.68 2.6 6S9.66 12.5 8 14c-1.66-1.5-2.6-3.68-2.6-6S6.34 3.5 8 2Z"
            stroke="currentColor"
            strokeWidth="1.3"
            strokeLinejoin="round"
        />
    </svg>
);

// Small circular gauge for context-window usage — fills clockwise from the top.
const TokenRing: React.FC<{ pct: number }> = ({ pct }) => {
    const radius = 5.25;
    const circumference = 2 * Math.PI * radius;
    const filled = Math.max(0, Math.min(100, pct));
    return (
        <svg className="token-ring" width="13" height="13" viewBox="0 0 14 14" aria-hidden="true">
            <circle cx="7" cy="7" r={radius} fill="none" stroke="var(--token-track)" strokeWidth="2" />
            <circle
                cx="7"
                cy="7"
                r={radius}
                fill="none"
                stroke="currentColor"
                strokeWidth="2"
                strokeLinecap="round"
                strokeDasharray={circumference}
                strokeDashoffset={circumference * (1 - filled / 100)}
                transform="rotate(-90 7 7)"
            />
        </svg>
    );
};


// Fixed category colors for the context-breakdown popover (same palette in all
// three panes; keys match the engines' ContextCategory keys).
const CTX_COLORS: Record<string, string> = {
    system: '#5b8def',
    project: '#8b7cf6',
    board: '#8b7cf6',
    attachments: '#3fb2c4',
    tools: '#c07fd6',
    summary: '#e0a63f',
    messages: '#54b884',
    toolResults: '#e08157',
};

// Click-the-gauge breakdown: what the NEXT request contains and where it comes
// from (system prompt, attachments, tool schemas, messages, tool results, free
// space). Duplicated per pane like Lightbox/TokenRing (the codebase's
// small-presentational-component convention).
const ContextPopover: React.FC<{
    usage: { used: number; limit: number; breakdown: Array<{ key: string; label: string; tokens: number }> };
    compacting?: boolean;
    // Cloud plan + monthly usage (from /api/me/status) for the "Cloud usage
    // limit this month" footer; free / signed-out users get an upgrade CTA.
    cloudStatus?: import('../lib/cloud').CloudAccountStatus | null;
    onUpgrade?: () => void;
}> = ({ usage, compacting, cloudStatus, onUpgrade }) => {
    const rows = usage.breakdown.filter((category) => category.tokens > 0).sort((a, b) => b.tokens - a.tokens);
    const free = Math.max(0, usage.limit - usage.used);
    // RC-9: clamped to 100 — the gauge can never read past the window.
    const pct = contextUsagePct(usage.used, usage.limit);
    const denom = Math.max(usage.limit, usage.used, 1);
    const pctOf = (tokens: number): string => `${Math.round((tokens / denom) * 1000) / 10}%`;
    // Cloud usage: mirror the Settings > Usage panel — display-only, shown as a
    // percentage of the plan, never a dollar amount. Free / signed-out users see
    // an upgrade call-to-action instead (the button opens chatoss.ai/account).
    const cloudCap = cloudStatus?.usageCapUsd ?? null;
    const cloudSpend = cloudStatus?.usageSpendUsd ?? 0;
    const cloudPct = cloudCap && cloudCap > 0 ? Math.min(100, (cloudSpend / cloudCap) * 100) : 0;
    const cloudPctLabel = cloudSpend > 0 && cloudPct < 1 ? '<1%' : `${Math.round(cloudPct)}%`;
    const cloudNear = cloudPct >= 80;
    const isPaid = !!cloudStatus && cloudStatus.tier.id !== 'free';
    const showCloud = !!cloudStatus || !!onUpgrade;
    return (
        <div className="ctxpop" role="dialog" aria-label="Context window breakdown">
            <div className="ctxpop-head">
                <span>Context window</span>
                <span className="ctxpop-total">
                    {formatTokenCount(usage.used)} / {formatTokenCount(usage.limit)} ({pct}%)
                </span>
            </div>
            <div className="ctxpop-bar" aria-hidden="true">
                {rows.map((category) => (
                    <span
                        key={category.key}
                        style={{ width: pctOf(category.tokens), background: CTX_COLORS[category.key] ?? '#94a3b8' }}
                    />
                ))}
            </div>
            <ul className="ctxpop-rows">
                {rows.map((category) => (
                    <li key={category.key}>
                        <span className="ctxpop-dot" style={{ background: CTX_COLORS[category.key] ?? '#94a3b8' }} />
                        <span className="ctxpop-label">{category.label}</span>
                        <span className="ctxpop-tokens">{formatTokenCount(category.tokens)}</span>
                        <span className="ctxpop-pct">{pctOf(category.tokens)}</span>
                    </li>
                ))}
                <li className="is-free">
                    <span className="ctxpop-dot" />
                    <span className="ctxpop-label">Free space</span>
                    <span className="ctxpop-tokens">{formatTokenCount(free)}</span>
                    <span className="ctxpop-pct">{pctOf(free)}</span>
                </li>
            </ul>
            {compacting && <div className="ctxpop-note">Summarizing older history in the background…</div>}
            {showCloud && (
                <div className="ctxpop-cloud">
                    <div className="ctxpop-cloud-head">ChatOSS cloud usage</div>
                    {cloudStatus && isPaid && cloudCap != null ? (
                        <>
                            <div className="ctxpop-cloud-row">
                                <span className="ctxpop-cloud-label">{cloudStatus.tier.name} plan</span>
                                <span className="ctxpop-cloud-value">
                                    {cloudPctLabel} <span className="ctxpop-cloud-dim">used</span>
                                </span>
                            </div>
                            <div
                                className="ctxpop-cloud-bar"
                                role="progressbar"
                                aria-valuenow={Math.round(cloudPct)}
                                aria-valuemin={0}
                                aria-valuemax={100}
                            >
                                <span
                                    className={`ctxpop-cloud-bar-fill ${cloudNear ? 'near' : ''}`}
                                    style={{ width: `${cloudPct}%` }}
                                />
                            </div>
                        </>
                    ) : cloudStatus?.tier.id === 'byok' ? (
                        // BYOK is a PAID plan with no cloud usage (cloud models are
                        // intentionally locked — the user runs their own keys), so the
                        // upgrade CTA below would be wrong. Mirror Settings → Usage.
                        <div className="ctxpop-cloud-row">
                            <span className="ctxpop-cloud-label">BYOK plan</span>
                            <span className="ctxpop-cloud-value">
                                <span className="ctxpop-cloud-dim">no cloud usage</span>
                            </span>
                        </div>
                    ) : (
                        <div className="ctxpop-cloud-cta">
                            <p>
                                {cloudStatus
                                    ? 'Cloud usage is a paid feature.'
                                    : 'Sign in and upgrade for cloud usage.'}
                            </p>
                            {onUpgrade && (
                                <button type="button" className="ctxpop-cloud-upgrade" onClick={onUpgrade}>
                                    Upgrade
                                </button>
                            )}
                        </div>
                    )}
                </div>
            )}
        </div>
    );
};

// Serialize a conversation as Markdown with role labels, for pasting the whole
// thread into another AI chat.
//
// 🔴 SECRET REDACTION (postmortem card 10): the exported markdown runs through
// `redactSecrets` before it leaves the app — the Chat section's transcript can
// carry web-tool results (fetched page text) the same way the Code section's
// carries command output, and a whole-thread export is exactly what gets pasted
// into other tools. Idempotent, so already-redacted content passes untouched.
const conversationToMarkdown = (title: string, messages: ChatMessage[]): string => {
    const blocks = messages.map((message) => {
        const label =
            message.role === 'user' ? 'User' : message.model ? `Assistant (${message.model})` : 'Assistant';
        const imageNote =
            message.images && message.images.length
                ? `_[${message.images.length} image${message.images.length === 1 ? '' : 's'} attached]_\n\n`
                : '';
        return `## ${label}\n\n${imageNote}${message.content}`.trimEnd();
    });
    return redactSecrets(`# ${title}\n\n${blocks.join('\n\n')}\n`);
};

// Flatten a React node tree to its text, so a code block's contents can be copied.
const nodeToText = (node: React.ReactNode): string => {
    if (node === null || node === undefined || typeof node === 'boolean') return '';
    if (typeof node === 'string' || typeof node === 'number') return String(node);
    if (Array.isArray(node)) return node.map(nodeToText).join('');
    if (React.isValidElement(node)) return nodeToText((node.props as { children?: React.ReactNode }).children);
    return '';
};

// Replaces the default <pre> in rendered Markdown with a code block that has a
// hover copy button in the top-right corner (Codex-style).
const CodeBlock: React.FC<React.ComponentProps<'pre'>> = ({ children, ...props }) => {
    const [copied, setCopied] = useState(false);

    const copy = async () => {
        const text = nodeToText(children).replace(/\n+$/, '');
        if (await copyToClipboard(text)) {
            setCopied(true);
            window.setTimeout(() => setCopied(false), 1600);
        }
    };

    return (
        <div className="code-block">
            <button
                type="button"
                className={`code-copy ${copied ? 'copied' : ''}`}
                onClick={copy}
                aria-label={copied ? 'Copied' : 'Copy code'}
            >
                {copied ? <CheckIcon /> : <ClipboardIcon />}
                <span>{copied ? 'Copied' : 'Copy'}</span>
            </button>
            <pre {...props}>{children}</pre>
        </div>
    );
};

const ExternalLink: React.FC<React.ComponentProps<'a'>> = ({ href, children, ...props }) => {
    const handleClick = (event: React.MouseEvent<HTMLAnchorElement>) => {
        if (!href) return;
        // Open absolute http/https/mailto URLs in the system default browser
        // instead of inside the ChatOSS webview.
        if (/^(https?:|mailto:)/i.test(href)) {
            event.preventDefault();
            void openExternal(href);
        }
    };
    return (
        <a href={href} {...props} onClick={handleClick}>
            {children}
        </a>
    );
};

const markdownComponents: Components = {
    pre: ({ node, ...props }) => <CodeBlock {...props} />,
    a: ({ node, ...props }) => <ExternalLink {...props} />,
    // Wrap markdown tables in a horizontal-scroll container so a wide table
    // (kept whole by .msg-body th/td word-break: keep-all) scrolls instead of
    // stretching the message bubble or mid-word-breaking a narrow first column.
    table: ({ node, ...props }) => (
        <div className="msg-table-wrap">
            <table {...props} />
        </div>
    ),
};

// Full-screen image viewer, so you can confirm exactly what the model receives.
const Lightbox: React.FC<{ src: string; onClose: () => void }> = ({ src, onClose }) => {
    useEffect(() => {
        // CAPTURE phase + stopPropagation: while the lightbox is up, Escape belongs to IT alone. It is opened from
        // edit-and-resend boxes too, and without this the same keypress also reached that box's own Escape handler
        // (React's root listener, later in the event path) — one Escape closed the lightbox AND discarded the edit.
        const onKey = (event: KeyboardEvent) => {
            if (event.key !== 'Escape') return;
            event.stopPropagation();
            onClose();
        };
        document.addEventListener('keydown', onKey, true);
        return () => document.removeEventListener('keydown', onKey, true);
    }, [onClose]);

    return (
        <div className="lightbox" onClick={onClose}>
            <button type="button" className="lightbox-close" aria-label="Close" onClick={onClose}>
                ×
            </button>
            <img src={src} alt="" className="lightbox-img" onClick={(event) => event.stopPropagation()} />
        </div>
    );
};

const Thinking: React.FC<{ text: string; durationMs?: number; live: boolean }> = ({ text, durationMs, live }) => {
    // 🔴 Mount CLOSED unless the trace is live. It used to mount OPEN and only fold in the
    // effect below, so every historic message of a long chat pushed its WHOLE reasoning trace
    // (often tens of KB) through the markdown parser, painted it, then threw it away a frame
    // later — the single biggest line item when a long chat opened, and a layout shift above
    // the viewport for every message mounted while scrolling up (see lib/useTranscriptWindow).
    const [open, setOpen] = useState(live);
    const bodyRef = useRef<HTMLDivElement>(null);

    // Collapse the reasoning trace automatically once the model starts answering.
    useEffect(() => {
        if (!live) setOpen(false);
    }, [live]);

    // The body has a capped height (see .thinking-body), so a live trace needs
    // its own auto-scroll to keep the newest reasoning in view as it streams.
    useLayoutEffect(() => {
        if (live && bodyRef.current) bodyRef.current.scrollTop = bodyRef.current.scrollHeight;
    }, [text, live]);

    const label = live ? 'Thinking…' : durationMs ? `Thought for ${(durationMs / 1000).toFixed(1)}s` : 'Reasoning';

    return (
        <div className={`thinking ${open ? 'open' : ''}`}>
            <button type="button" className="thinking-toggle" onClick={() => setOpen((value) => !value)}>
                <span className={`thinking-caret ${open ? 'open' : ''}`} aria-hidden="true">
                    ›
                </span>
                <span className={live ? 'shimmer' : ''}>{label}</span>
            </button>
            {open && (
                <div className="thinking-body" ref={bodyRef}>
                    <ReactMarkdown remarkPlugins={[remarkGfm]} components={markdownComponents}>
                        {text}
                    </ReactMarkdown>
                </div>
            )}
        </div>
    );
};

// One-line summary of a board for the mention autocomplete (e.g. "3 columns · 12 cards").
const boardMentionMeta = (board: KanbanBoard): string => {
    const cards = board.columns.reduce((sum, column) => sum + column.cards.length, 0);
    const columnLabel = `${board.columns.length} ${board.columns.length === 1 ? 'column' : 'columns'}`;
    const cardLabel = `${cards} ${cards === 1 ? 'card' : 'cards'}`;
    return `${columnLabel} · ${cardLabel}`;
};

interface ComposerProps {
    value: string;
    onChange: (value: string) => void;
    onSubmit: () => void;
    canSubmit: boolean;
    placeholder: string;
    autoFocus?: boolean;
    onEscape?: () => void;
    isStreaming?: boolean;
    onStop?: () => void;
    attachments: Attachment[];
    onFiles: (files: File[]) => void;
    onRemoveAttachment: (id: string) => void;
    // Click an attached thumbnail to view it full-screen (the pane's lightbox) — the
    // same affordance as the Code composer's. Optional so a composer with nowhere to
    // show one still renders; both live call sites (main + edit-and-resend) pass it.
    onOpenImage?: (src: string) => void;
    // Optional @mention support — provided only for the main composer, so the
    // edit-and-resend composer is unaffected. When onAttachBoard is set, "@" opens
    // an autocomplete of boards plus a "Browse files" action; attached boards and
    // files show as removable chips.
    mentionBoards?: AttachedBoard[];
    onAttachBoard?: (board: AttachedBoard) => void;
    onRemoveBoard?: (id: string) => void;
    // The LIVE board list to populate the @/+ picker. The main composer passes
    // the Kanban store's `kanban.boards` (updated as boards are created/deleted),
    // so a board made mid-conversation shows up immediately — instead of the
    // stale startup preload cache that loadBoards() returns. Omitted by the
    // edit-and-resend composer, which falls back to loadBoards().
    boards?: KanbanBoard[];
    mentionFiles?: AttachedFile[];
    onAttachFile?: (file: AttachedFile) => void;
    onRemoveFile?: (id: string) => void;
    visionSupported: boolean;
    thinkingSupported: boolean;
    effort: ThinkLevel;
    effortLevels: ThinkLevel[];
    onEffortChange: (level: ThinkLevel) => void;
    webSearchAvailable: boolean;
    webSearchEnabled: boolean;
    onToggleWebSearch: () => void;
    // Cloud (web app) models — tier-gated OpenRouter models via the proxy.
    cloudModels?: import('../lib/cloud').CloudModel[];
    // Full public browse catalog — used to classify blocked saved models for
    // tier-aware upgrade messages (closed-frontier vs. above low-usage).
    cloudFullCatalog?: import('../lib/cloud').CloudModel[];
    cloudGate?: import('../lib/cloud').CloudModelGate;
    cloudSignedIn?: boolean;
    onCloudSignIn?: () => void;
    onUpgrade?: () => void;
    onOpenModelsApp?: () => void;
    models: OllamaModel[];
    modelName: string;
    ollamaState: 'checking' | 'online' | 'offline';
    pulls: Record<string, PullState>;
    onModelChange: (value: string) => void;
    onRefreshModels: () => void;
    onPullModel: (value: string) => void;
    onCancelPull: (value: string) => void;
    onDeleteModel: (value: string) => void;
    onUnsaveModel: (value: string) => void;
    onSaveCloudModel?: (value: string) => void;
}

// The model/effort/vision controls shared by the main input and the edit box.
type ComposerControls = Pick<
    ComposerProps,
    | 'visionSupported'
    | 'thinkingSupported'
    | 'effort'
    | 'effortLevels'
    | 'onEffortChange'
    | 'webSearchAvailable'
    | 'webSearchEnabled'
    | 'onToggleWebSearch'
    | 'cloudModels'
    | 'cloudFullCatalog'
    | 'cloudGate'
    | 'cloudSignedIn'
    | 'onCloudSignIn'
    | 'onUpgrade'
    | 'onOpenModelsApp'
    | 'models'
    | 'modelName'
    | 'ollamaState'
    | 'pulls'
    | 'onModelChange'
    | 'onRefreshModels'
    | 'onPullModel'
    | 'onCancelPull'
    | 'onDeleteModel'
    | 'onUnsaveModel'
    | 'onSaveCloudModel'
>;

// The message input box, reused for both composing a new message and editing an
// existing one (so the edit view has the exact same controls).
const Composer: React.FC<ComposerProps> = ({
    value,
    onChange,
    onSubmit,
    canSubmit,
    placeholder,
    autoFocus,
    onEscape,
    isStreaming = false,
    onStop,
    attachments,
    onFiles,
    onRemoveAttachment,
    onOpenImage,
    mentionBoards,
    onAttachBoard,
    onRemoveBoard,
    boards,
    mentionFiles,
    onAttachFile,
    onRemoveFile,
    visionSupported,
    thinkingSupported,
    effort,
    effortLevels,
    onEffortChange,
    webSearchAvailable,
    webSearchEnabled,
    onToggleWebSearch,
    cloudModels,
    cloudFullCatalog,
    cloudGate,
    cloudSignedIn,
    onCloudSignIn,
    onUpgrade,
    onOpenModelsApp,
    models,
    modelName,
    ollamaState,
    pulls,
    onModelChange,
    onRefreshModels,
    onPullModel,
    onCancelPull,
    onDeleteModel,
    onUnsaveModel,
    onSaveCloudModel,
}) => {
    const textareaRef = useRef<HTMLTextAreaElement>(null);
    // Paid users get background web search always on — hide the globe toggle for
    // them (it's not needed). It stays for signed-in-but-free Ollama accounts.
    const paidCloud = isPaidCloudUser(cloudSignedIn, cloudGate);
    const webToggleVisible = webSearchAvailable && !paidCloud;
    const fileInputRef = useRef<HTMLInputElement>(null);
    // Separate from the image input above: the @mention "Browse files" action
    // reads files in as text context (and routes any images to the vision path).
    const contextFileInputRef = useRef<HTMLInputElement>(null);
    const addBtnRef = useRef<HTMLButtonElement>(null);
    const popoverRef = useRef<HTMLDivElement>(null);
    const [mentionDropUp, setMentionDropUp] = useState(true); // Default to opening upward (matches CSS)

    // @mention autocomplete state. Inert unless onAttachBoard is wired (i.e. only
    // on the main composer). The picker list is the LIVE `boards` prop (the
    // Kanban store's kanban.boards), so a board created mid-conversation shows up
    // immediately — not the stale startup preload cache loadBoards() returned.
    // The edit-and-resend composer doesn't pass `boards`, so it falls back to
    // loadBoards() there.
    const mentionsEnabled = !!onAttachBoard;
    const filesEnabled = !!onAttachFile;
    // Once anything is attached, the chips take the spot above the input.
    const hasAttachedContext = (mentionBoards?.length ?? 0) > 0 || (mentionFiles?.length ?? 0) > 0;
    const [mentionToken, setMentionToken] = useState<MentionToken | null>(null);
    const [mentionIndex, setMentionIndex] = useState(0);
    // Source for the picker. Prefer the live prop; snapshot via loadBoards() only
    // when the prop is absent (edit-and-resend composer).
    const mentionBoardSource = boards ?? null;
    const [mentionBoardList, setMentionBoardList] = useState<KanbanBoard[]>([]);
    // The same popover can also be opened by the "+" button (no "@" in the text).
    const [plusOpen, setPlusOpen] = useState(false);

    // Popover is open via a typed "@" token OR the "+" button.
    const mentionOpen = mentionsEnabled && (mentionToken !== null || plusOpen);

    // Flip the mention popover direction based on available space. Default is
    // upward (bottom: calc(100% + 8px) in CSS). Flip to downward when there
    // isn't room above but there is room below (trigger near top of screen).
    useLayoutEffect(() => {
        if (!mentionOpen) return;
        const trigger = addBtnRef.current;
        const popover = popoverRef.current;
        if (!trigger || !popover) return;
        const margin = 8;
        const triggerRect = trigger.getBoundingClientRect();
        const popoverRect = popover.getBoundingClientRect();
        const spaceAbove = triggerRect.top - margin;
        const spaceBelow = window.innerHeight - (triggerRect.bottom + margin);
        // Default is upward; flip to downward when there's not enough room
        // above for the popover AND there is enough room below.
        if (spaceAbove < popoverRect.height && spaceBelow >= popoverRect.height) {
            setMentionDropUp(false);
        } else {
            setMentionDropUp(true);
        }
    }, [mentionOpen, plusOpen]);

    const mentionCandidates = useMemo(() => {
        if (!mentionOpen) return [];
        const excludeIds = (mentionBoards ?? []).map((board) => board.id);
        return filterBoards(mentionBoardSource ?? mentionBoardList, mentionToken?.query ?? '', excludeIds);
    }, [mentionOpen, mentionToken, mentionBoardSource, mentionBoardList, mentionBoards]);

    // When opened by "+", close on an outside click or Escape (the textarea's own
    // handlers cover the "@" case).
    useEffect(() => {
        if (!plusOpen) return;
        const onDown = (event: MouseEvent) => {
            const target = event.target as Node;
            if (addBtnRef.current?.contains(target) || popoverRef.current?.contains(target)) return;
            setPlusOpen(false);
        };
        const onKey = (event: KeyboardEvent) => {
            if (event.key === 'Escape') setPlusOpen(false);
        };
        document.addEventListener('mousedown', onDown);
        document.addEventListener('keydown', onKey);
        return () => {
            document.removeEventListener('mousedown', onDown);
            document.removeEventListener('keydown', onKey);
        };
    }, [plusOpen]);

    // Toggle the "+" Add popover: snapshot the current boards, then open/close.
    // When a live `boards` prop is provided (main composer), the picker reads it
    // directly via mentionBoardSource — no snapshot needed. Only the fallback
    // path (edit-and-resend composer, no `boards`) snapshots loadBoards() here.
    const toggleAddPopover = () => {
        setPlusOpen((open) => {
            if (!open && mentionBoardSource === null) setMentionBoardList(loadBoards());
            return !open;
        });
    };

    // Re-detect the mention token whenever the text or caret changes. Opening a
    // fresh token snapshots the current boards; typing just refilters them.
    // Same live-prop shortcut as toggleAddPopover.
    const refreshMention = (text: string, caret: number) => {
        if (!mentionsEnabled) return;
        const token = detectMentionToken(text, caret);
        if (!token) {
            setMentionToken(null);
            return;
        }
        if (!mentionToken && mentionBoardSource === null) setMentionBoardList(loadBoards());
        setMentionIndex(0);
        setMentionToken(token);
    };

    const selectMentionBoard = (board: KanbanBoard) => {
        if (!onAttachBoard) return;
        onAttachBoard(toAttachedBoard(board));
        // If the picker was opened by typing "@", strip that token from the text and
        // restore the caret; if opened by "+", there's no token to remove.
        if (mentionToken) {
            const { text, caret } = replaceMentionToken(value, mentionToken, '');
            onChange(text);
            requestAnimationFrame(() => {
                const element = textareaRef.current;
                if (element) {
                    element.focus();
                    element.setSelectionRange(caret, caret);
                }
            });
        }
        setMentionToken(null);
        setPlusOpen(false);
    };

    // The "Add a file" action in the popover: drop any "@…" token, close the
    // popover, and open the OS file picker. Picked files are handled below.
    const openContextFilePicker = () => {
        if (mentionToken) {
            const { text } = replaceMentionToken(value, mentionToken, '');
            onChange(text);
        }
        setMentionToken(null);
        setPlusOpen(false);
        contextFileInputRef.current?.click();
    };

    // Route picked files: images go to the existing vision path; everything else is
    // read in as text context (silently skipping anything too large or binary).
    const handleContextFilePick = async (event: React.ChangeEvent<HTMLInputElement>) => {
        const picked = Array.from(event.target.files ?? []);
        event.target.value = '';
        const images = picked.filter(isImageFile);
        if (images.length) onFiles(images);
        for (const file of picked) {
            if (isImageFile(file)) continue;
            const attached = await readFileAsContext(file);
            if (attached) onAttachFile?.(attached);
        }
    };

    // Auto-grow to a cap, then scroll internally — no manual resize handle.
    useAutosizeTextarea(textareaRef, value);

    const handlePaste = (event: React.ClipboardEvent) => {
        const files = Array.from(event.clipboardData.files);
        if (files.some(isImageFile)) {
            event.preventDefault();
            onFiles(files);
        }
    };

    const handleFilePick = (event: React.ChangeEvent<HTMLInputElement>) => {
        if (event.target.files) onFiles(Array.from(event.target.files));
        event.target.value = '';
    };

    return (
        <form
            className="composer"
            onSubmit={(event) => {
                event.preventDefault();
                onSubmit();
            }}
        >
            {attachments.length > 0 && (
                <div className="attachments">
                    {attachments.map((attachment) => (
                        <div key={attachment.id} className="attachment">
                            <img
                                src={attachment.dataUrl}
                                alt={attachment.name}
                                style={onOpenImage ? { cursor: 'zoom-in' } : undefined}
                                title={onOpenImage ? 'View full screen' : undefined}
                                onClick={onOpenImage ? () => onOpenImage(attachment.dataUrl) : undefined}
                            />
                            <button
                                type="button"
                                className="attachment-remove"
                                aria-label="Remove image"
                                onClick={() => onRemoveAttachment(attachment.id)}
                            >
                                ×
                            </button>
                        </div>
                    ))}
                </div>
            )}

            {mentionsEnabled && hasAttachedContext && (
                <div className="mention-chips">
                    {mentionBoards?.map((board) => (
                        <span key={board.id} className="mention-chip" title={board.name}>
                            <span className="mention-chip-at" aria-hidden="true">
                                @
                            </span>
                            <span className="mention-chip-name">{board.name}</span>
                            <button
                                type="button"
                                className="mention-chip-remove"
                                aria-label={`Remove ${board.name} from context`}
                                onClick={() => onRemoveBoard?.(board.id)}
                            >
                                ×
                            </button>
                        </span>
                    ))}
                    {mentionFiles?.map((file) => (
                        <span key={file.id} className="mention-chip is-file" title={file.name}>
                            <span className="mention-chip-icon" aria-hidden="true">
                                <PaperclipIcon />
                            </span>
                            <span className="mention-chip-name">{file.name}</span>
                            <button
                                type="button"
                                className="mention-chip-remove"
                                aria-label={`Remove ${file.name} from context`}
                                onClick={() => onRemoveFile?.(file.id)}
                            >
                                ×
                            </button>
                        </span>
                    ))}
                </div>
            )}

            <div className="composer-input-wrap">
                {mentionOpen && (
                    // Keep focus in the textarea on click so selection still works.
                    <div
                        ref={popoverRef}
                        className={`mention-popover ${mentionDropUp ? '' : 'drop-down'}`}
                        role="listbox"
                        onMouseDown={(event) => event.preventDefault()}
                    >
                        {filesEnabled && (
                            <>
                                <button
                                    type="button"
                                    className="mention-row mention-row-action"
                                    onClick={openContextFilePicker}
                                >
                                    <span className="mention-row-action-icon" aria-hidden="true">
                                        <PaperclipIcon />
                                    </span>
                                    <span className="mention-row-name">Add a file from your computer…</span>
                                </button>
                                <div className="mention-popover-divider" role="separator" />
                            </>
                        )}
                        <div className="mention-popover-header">Your Kanban boards</div>
                        {mentionCandidates.length > 0 ? (
                            mentionCandidates.map((board, index) => (
                                <button
                                    type="button"
                                    key={board.id}
                                    role="option"
                                    aria-selected={index === mentionIndex}
                                    className={`mention-row ${index === mentionIndex ? 'active' : ''}`}
                                    onMouseEnter={() => setMentionIndex(index)}
                                    onClick={() => selectMentionBoard(board)}
                                >
                                    <span className="mention-row-name">{board.name}</span>
                                    <span className="mention-row-meta">{boardMentionMeta(board)}</span>
                                </button>
                            ))
                        ) : (
                            <div className="mention-empty">
                                {mentionBoardList.length === 0
                                    ? 'No projects yet — create one in Kanban.'
                                    : 'No matching projects.'}
                            </div>
                        )}
                    </div>
                )}
                <textarea
                    ref={textareaRef}
                    className="composer-input"
                    {...PLAIN_TEXT_ENTRY_PROPS}
                    placeholder={placeholder}
                    rows={1}
                    autoFocus={autoFocus}
                    value={value}
                    onChange={(event) => {
                        onChange(event.target.value);
                        refreshMention(event.target.value, event.target.selectionStart);
                    }}
                    onClick={(event) => refreshMention(value, event.currentTarget.selectionStart)}
                    onBlur={() => setMentionToken(null)}
                    onPaste={handlePaste}
                    onKeyDown={(event) => {
                        // Prevent arrow keys from inserting control characters at boundaries
                        const target = event.target as HTMLTextAreaElement | HTMLInputElement;
                        if (target && typeof target.selectionStart === 'number' && typeof target.value === 'string') {
                            if (target.selectionStart === 0 && target.selectionEnd === 0 && event.key === 'ArrowLeft') {
                                event.preventDefault();
                                return;
                            }
                            if (
                                target.selectionStart === target.value.length &&
                                target.selectionEnd === target.value.length &&
                                event.key === 'ArrowRight'
                            ) {
                                event.preventDefault();
                                return;
                            }
                        }
                        if (mentionOpen) {
                            if (event.key === 'ArrowDown') {
                                event.preventDefault();
                                setMentionIndex((i) =>
                                    mentionCandidates.length ? (i + 1) % mentionCandidates.length : 0,
                                );
                                return;
                            }
                            if (event.key === 'ArrowUp') {
                                event.preventDefault();
                                setMentionIndex((i) =>
                                    mentionCandidates.length
                                        ? (i - 1 + mentionCandidates.length) % mentionCandidates.length
                                        : 0,
                                );
                                return;
                            }
                            if (event.key === 'Escape') {
                                event.preventDefault();
                                setMentionToken(null);
                                return;
                            }
                            // Enter/Tab pick the highlighted board instead of sending; with no
                            // matches they fall through to the normal handlers below.
                            if (
                                ((event.key === 'Enter' && !event.shiftKey) || event.key === 'Tab') &&
                                mentionCandidates.length > 0
                            ) {
                                event.preventDefault();
                                selectMentionBoard(mentionCandidates[Math.min(mentionIndex, mentionCandidates.length - 1)]);
                                return;
                            }
                        }
                        if (event.key === 'Enter' && !event.shiftKey) {
                            event.preventDefault();
                            onSubmit();
                        } else if (event.key === 'Escape' && onEscape) {
                            event.preventDefault();
                            onEscape();
                        }
                    }}
                />
            </div>

            <div className="composer-row">
                <div className="composer-controls">
                    {(mentionsEnabled || visionSupported) && (
                        <button
                            ref={addBtnRef}
                            type="button"
                            className="composer-add-btn"
                            title={mentionsEnabled ? 'Add a board or file as context' : 'Attach image'}
                            aria-label={mentionsEnabled ? 'Add context' : 'Attach image'}
                            aria-haspopup={mentionsEnabled ? 'listbox' : undefined}
                            aria-expanded={mentionsEnabled ? mentionOpen : undefined}
                            onClick={() => {
                                if (mentionsEnabled) toggleAddPopover();
                                else fileInputRef.current?.click();
                            }}
                        >
                            <PlusIcon />
                        </button>
                    )}
                    {webToggleVisible && (
                        <button
                            type="button"
                            className={`composer-globe-btn ${webSearchEnabled ? 'on' : ''}`}
                            title={webSearchEnabled ? 'Web search is on' : 'Web search is off'}
                            aria-label="Toggle web search"
                            aria-pressed={webSearchEnabled}
                            onClick={onToggleWebSearch}
                        >
                            <GlobeIcon />
                        </button>
                    )}
                    {thinkingSupported && effortLevels.length > 0 && (
                        <EffortSelector levels={effortLevels} level={effort} onChange={onEffortChange} />
                    )}
                </div>

                <div className="composer-actions">
                    <ModelSelector
                        models={models}
                        activeModel={modelName}
                        ollamaState={ollamaState}
                        pulls={pulls}
                        cloudModels={cloudModels}
                        cloudFullCatalog={cloudFullCatalog}
                        cloudGate={cloudGate}
                        cloudSignedIn={cloudSignedIn}
                        onCloudSignIn={onCloudSignIn}
                        onUpgrade={onUpgrade}
                        onOpenModelsApp={onOpenModelsApp}
                        onSelect={onModelChange}
                        onOpen={onRefreshModels}
                        onPull={onPullModel}
                        onCancelPull={onCancelPull}
                        onDelete={onDeleteModel}
                        onUnsave={onUnsaveModel}
                        onSaveCloudModel={onSaveCloudModel}
                    />
                    {isStreaming ? (
                        <button type="button" className="composer-send stop" onClick={onStop} title="Stop">
                            <StopIcon />
                        </button>
                    ) : (
                        <button type="submit" className="composer-send" disabled={!canSubmit} title="Send">
                            <SendIcon />
                        </button>
                    )}
                </div>
            </div>

            <input ref={fileInputRef} type="file" accept="image/*" multiple hidden onChange={handleFilePick} />
            {filesEnabled && (
                <input ref={contextFileInputRef} type="file" multiple hidden onChange={handleContextFilePick} />
            )}
        </form>
    );
};

const MessageItem: React.FC<{
    message: ChatMessage;
    isStreaming: boolean;
    isLast: boolean;
    editing: boolean;
    editText: string;
    editAttachments: Attachment[];
    composer: ComposerControls;
    onOpenImage: (src: string) => void;
    onStartEdit: (id: string, content: string, images: string[]) => void;
    onPreview: (content: string, images?: string[]) => void;
    onEditText: (text: string) => void;
    onAddEditFiles: (files: File[]) => void;
    onRemoveEditAttachment: (id: string) => void;
    onSubmitEdit: () => void;
    onCancelEdit: () => void;
    onAnswer?: (answer: string) => void;
}> = ({
    message,
    isStreaming,
    isLast,
    editing,
    editText,
    editAttachments,
    composer,
    onOpenImage,
    onStartEdit,
    onPreview,
    onEditText,
    onAddEditFiles,
    onRemoveEditAttachment,
    onSubmitEdit,
    onCancelEdit,
    onAnswer,
}) => {
    const [copied, setCopied] = useState(false);
    const [bubbleOverflows, setBubbleOverflows] = useState(false);
    const textRef = useRef<HTMLDivElement>(null);
    const editWrapRef = useRef<HTMLDivElement>(null);

    const copyMessage = async () => {
        if (await copyToClipboard(message.content)) {
            setCopied(true);
            window.setTimeout(() => setCopied(false), 1600);
        }
    };

    // Fade the collapsed user bubble only when its text exceeds the 3-line cap.
    useLayoutEffect(() => {
        const element = textRef.current;
        if (!element) return;
        setBubbleOverflows(element.scrollHeight > element.clientHeight + 1);
    }, [message.content, editing]);

    // Close the edit composer when clicking outside it (Escape also works).
    useEffect(() => {
        if (!editing) return;
        const onPointerDown = (event: MouseEvent) => {
            // The edit composer's model/effort popovers are PORTALED to
            // document.body, so containment says "outside" — clicking an option
            // must not cancel the edit out from under it.
            if (isInEditComposerPopover(event.target)) return;
            if (editWrapRef.current && !editWrapRef.current.contains(event.target as Node)) {
                onCancelEdit();
            }
        };
        document.addEventListener('mousedown', onPointerDown);
        return () => document.removeEventListener('mousedown', onPointerDown);
    }, [editing, onCancelEdit]);

    if (message.role === 'user') {
        const imagesEl =
            message.images && message.images.length > 0 ? (
                <div className="msg-images">
                    {message.images.map((src, index) => (
                        <img
                            key={index}
                            src={src}
                            alt=""
                            className="msg-image"
                            onClick={(event) => {
                                event.stopPropagation();
                                onOpenImage(src);
                            }}
                            title="View full screen"
                        />
                    ))}
                </div>
            ) : null;

        return (
            <article className={`msg user ${editing ? 'editing' : ''}`}>
                {editing ? (
                    // Editing reuses the full composer; sending resends from here.
                    // Clicking outside (or Escape) cancels.
                    <div ref={editWrapRef}>
                        <Composer
                            {...composer}
                            value={editText}
                            onChange={onEditText}
                            onSubmit={onSubmitEdit}
                            canSubmit={editText.trim().length > 0 || editAttachments.length > 0}
                            placeholder="Your message…"
                            autoFocus
                            onEscape={onCancelEdit}
                            attachments={editAttachments}
                            onFiles={onAddEditFiles}
                            onRemoveAttachment={onRemoveEditAttachment}
                            onOpenImage={onOpenImage}
                        />
                    </div>
                ) : (
                    // Whole bubble is the click target — opens edit-and-resend.
                    <div
                        className="msg-bubble"
                        role="button"
                        tabIndex={0}
                        title={isStreaming ? 'Click to view' : 'Click to edit & resend'}
                        onClick={() => {
                            if (!isStreaming) onStartEdit(message.id, message.content, message.images ?? []);
                            else onPreview(message.content, message.images ?? []);
                        }}
                        onKeyDown={(event) => {
                            if (event.key === 'Enter' || event.key === ' ') {
                                event.preventDefault();
                                if (!isStreaming) onStartEdit(message.id, message.content, message.images ?? []);
                                else onPreview(message.content, message.images ?? []);
                            }
                        }}
                    >
                        {imagesEl}
                        {message.content && (
                            <div ref={textRef} className={`msg-bubble-text ${bubbleOverflows ? 'faded' : ''}`}>
                                {message.content}
                            </div>
                        )}
                    </div>
                )}
            </article>
        );
    }

    const streamingThisMessage = isStreaming && isLast;
    const hasContent = message.content.length > 0;
    const showTyping = streamingThisMessage && !hasContent && !message.thinking;

    return (
        <article className="msg assistant">
            <div className="msg-role">{modelDisplayName(message.model)}</div>
            {message.notice && <div className="msg-notice">{message.notice}</div>}
            {message.fetchedUrls && message.fetchedUrls.length > 0 && (
                <div className="msg-fetched">
                    {message.fetchedUrls.map((page, index) => (
                        <span
                            key={index}
                            className={`msg-fetched-item ${page.ok ? '' : 'is-failed'}`}
                            title={page.url}
                        >
                            {page.ok ? 'Read ' : 'Couldn’t read '}
                            {shortUrl(page.url)}
                        </span>
                    ))}
                </div>
            )}
            {message.thinking && (
                <Thinking text={message.thinking} durationMs={message.thinkingMs} live={streamingThisMessage && !hasContent} />
            )}
            <div className="msg-body">
                {hasContent ? (
                    <ReactMarkdown remarkPlugins={[remarkGfm]} components={markdownComponents}>
                        {message.content}
                    </ReactMarkdown>
                ) : showTyping ? (
                    <span className="typing" aria-label="Thinking">
                        <span />
                        <span />
                        <span />
                    </span>
                ) : null}
            </div>
            {message.pendingQuestion && (
                <MessageQuestion
                    messageId={message.id}
                    pendingQuestion={message.pendingQuestion}
                    questionOptions={message.questionOptions}
                    onAnswer={onAnswer}
                />
            )}
            {hasContent && !streamingThisMessage && (
                <div className="msg-actions">
                    <button
                        type="button"
                        className={`msg-action ${copied ? 'copied' : ''}`}
                        onClick={copyMessage}
                        title="Copy response"
                        aria-label={copied ? 'Copied' : 'Copy response'}
                    >
                        {copied ? <CheckIcon /> : <ClipboardIcon />}
                        <span>{copied ? 'Copied' : 'Copy'}</span>
                    </button>
                </div>
            )}
        </article>
    );
};

// The transcript window's unit is a turn (a user prompt + its replies). Module-level so the
// hook sees stable function identities.
const chatTurnKey = (turn: ChatMessage[]): string => turn[0].id;
// Enter in the composer calls onSubmit unconditionally; while the history is pending it must do nothing.
const ignoreSubmit = (): void => {};
const chatTurnMemberKeys = (turn: ChatMessage[]): string[] => turn.map((message) => message.id);

const ChatPanel: React.FC<ChatPanelProps> = ({
    activeConversationTitle,
    input,
    isStreaming,
    isAwaiting = false,
    messages,
    conversationId,
    historyPending = false,
    earlierLoading = false,
    tokenUsage,
    isCompacting = false,
    modelName,
    models,
    pulls,
    ollamaState,
    setupStatus,
    noModels,
    paidCloudUser = false,
    ollamaHost,
    isDesktop,
    ollamaBusy,
    isSidebarCollapsed,
    effort,
    effortLevels,
    thinkingSupported,
    visionSupported,
    webSearchAvailable,
    webSearchEnabled,
    onToggleWebSearch,
    cloudModels,
    cloudCapabilityModels,
    cloudFullCatalog,
    cloudGate,
    cloudSignedIn,
    onCloudSignIn,
    onUpgrade,
    onOpenModelsApp,
    customModelIds = [],
    onSelectCustomModel,
    cloudStatus,
    mlxActive,
    mlxVisionBlocked,
    attachments,
    onAddImages,
    onRemoveAttachment,
    mentionBoards,
    onAttachBoard,
    onRemoveBoard,
    boards,
    mentionFiles,
    onAttachFile,
    onRemoveFile,
    onInputChange,
    onModelChange,
    onRefreshModels,
    onPullModel,
    onCancelPull,
    onDeleteModel,
    onUnsaveModel,
    onSaveCloudModel,
    onEffortChange,
    onSend,
    onEditMessage,
    onStop,
    queuedMessages,
    onCancelQueued,
    onSendQueuedNow,
    onAnswerQuestion,
    onDownloadOllama,
    onStartOllama,
    onRecheckOllama,
}) => {
    const { ref: scrollRef, handleScroll, jumpVisible, jumpToBottom } = useStickToBottom<HTMLDivElement>([messages, isStreaming], conversationId);
    const dragDepth = useRef(0);
    const [isDraggingFiles, setIsDraggingFiles] = useState(false);
    const [visionHint, setVisionHint] = useState(false);
    // The MLX "may not process images" note shows briefly (~3s) then auto-hides,
    // so it informs without lingering over the composer. Re-arms whenever the
    // active model flips to an MLX-vision-blocked one; clears when it leaves.
    const [mlxNoteVisible, setMlxNoteVisible] = useState(false);
    useEffect(() => {
        if (!mlxVisionBlocked) {
            setMlxNoteVisible(false);
            return;
        }
        setMlxNoteVisible(true);
        const timer = window.setTimeout(() => setMlxNoteVisible(false), 3000);
        return () => window.clearTimeout(timer);
    }, [mlxVisionBlocked]);
    const [lightboxSrc, setLightboxSrc] = useState<string | null>(null);
    // Read-only preview of a past user message opened while an agent is working —
    // lets the user re-read what they sent without interrupting the running turn.
    const [previewMessage, setPreviewMessage] = useState<{ content: string; images?: string[] } | null>(null);

    // Context-window usage gauge shown in the composer footer.
    const tokenPct = tokenUsage.limit > 0 ? Math.round((tokenUsage.used / tokenUsage.limit) * 100) : 0;
    const tokenTone = tokenPct >= 100 ? 'is-over' : tokenPct >= 80 ? 'is-warn' : '';
    // Context-breakdown popover: click the token gauge to see what's in the next
    // request. Outside-click / Escape close it.
    const [ctxOpen, setCtxOpen] = useState(false);
    const ctxRef = useRef<HTMLSpanElement>(null);
    useEffect(() => {
        if (!ctxOpen) return;
        const onDown = (event: MouseEvent) => {
            if (!ctxRef.current?.contains(event.target as Node)) setCtxOpen(false);
        };
        const onKey = (event: KeyboardEvent) => {
            if (event.key === 'Escape') setCtxOpen(false);
        };
        document.addEventListener('mousedown', onDown);
        document.addEventListener('keydown', onKey);
        return () => {
            document.removeEventListener('mousedown', onDown);
            document.removeEventListener('keydown', onKey);
        };
    }, [ctxOpen]);
    const [editingId, setEditingId] = useState<string | null>(null);
    const [editText, setEditText] = useState('');
    const [editAttachments, setEditAttachments] = useState<Attachment[]>([]);
    // The edit composer keeps its own model + reasoning state so changing them
    // while editing a message never touches the main composer's settings.
    // Seeded from the active settings each time an edit opens (see startEdit).
    const [editModelName, setEditModelName] = useState(modelName);
    const [editEffort, setEditEffort] = useState<ThinkLevel>(effort);
    const [convCopied, setConvCopied] = useState(false);

    // Capabilities for the edit composer's own model (may differ from the main one).
    // Cloud (OpenRouter) models aren't in the local list — treat them as thinking-
    // capable so the pill renders for them too.
    const editModelInfo = models.find((model) => model.name === editModelName);
    const editThinkingSupported =
        (editModelInfo?.capabilities?.includes('thinking') ?? false) || isCloudModelName(editModelName);
    const editEffortLevels: ThinkLevel[] = editThinkingSupported
        ? (editModelInfo?.thinkLevels ?? ['low', 'medium', 'high', 'max'])
        : [];
    const editVisionSupported =
        modelSupportsCapability(editModelName, 'vision', models, cloudCapabilityModels ?? cloudModels);

    const copyConversation = async () => {
        const markdown = conversationToMarkdown(activeConversationTitle, messages);
        if (await copyToClipboard(markdown)) {
            setConvCopied(true);
            window.setTimeout(() => setConvCopied(false), 1600);
        }
    };

    const startEdit = (id: string, content: string, images: string[]) => {
        setEditingId(id);
        setEditText(content);
        setEditAttachments(images.map((dataUrl, index) => ({ id: `edit-${index}-${id}`, dataUrl, name: '' })));
        // Snapshot the current model + reasoning mode so the edit starts where the
        // main composer is, then diverges independently.
        setEditModelName(modelName);
        setEditEffort(effort);
    };
    const cancelEdit = () => {
        setEditingId(null);
        setEditText('');
        setEditAttachments([]);
    };
    const submitEdit = () => {
        if (!editingId) return;
        const id = editingId;
        const images = editAttachments.map((attachment) => attachment.dataUrl);
        const model = editModelName;
        const think = editThinkingSupported ? editEffort : undefined;
        setEditingId(null);
        setEditText('');
        setEditAttachments([]);
        onEditMessage(id, editText, images, { model, think });
    };

    const flashVisionHint = () => {
        setVisionHint(true);
        window.setTimeout(() => setVisionHint(false), 3200);
    };

    const acceptFiles = (files: File[]) => {
        const images = files.filter(isImageFile);
        if (images.length === 0) return;
        if (!visionSupported) {
            flashVisionHint();
            return;
        }
        onAddImages(images);
    };

    // Add/remove images while editing (mirrors the main composer's attach flow).
    const acceptEditFiles = async (files: File[]) => {
        const images = files.filter(isImageFile);
        if (images.length === 0) return;
        if (!editVisionSupported) {
            flashVisionHint();
            return;
        }
        for (const file of images) {
            try {
                const attachment = await fileToAttachment(file);
                setEditAttachments((prev) => [...prev, attachment]);
            } catch {
                // skip files we can't decode
            }
        }
    };
    const removeEditAttachment = (id: string) => {
        setEditAttachments((prev) => prev.filter((attachment) => attachment.id !== id));
    };

    const dragHasFiles = (event: React.DragEvent) => Array.from(event.dataTransfer.types).includes('Files');

    const handleDragEnter = (event: React.DragEvent) => {
        if (!dragHasFiles(event)) return;
        event.preventDefault();
        dragDepth.current += 1;
        setIsDraggingFiles(true);
    };

    const handleDragOver = (event: React.DragEvent) => {
        if (dragHasFiles(event)) event.preventDefault();
    };

    const handleDragLeave = (event: React.DragEvent) => {
        if (!dragHasFiles(event)) return;
        dragDepth.current -= 1;
        if (dragDepth.current <= 0) {
            dragDepth.current = 0;
            setIsDraggingFiles(false);
        }
    };

    const handleDrop = (event: React.DragEvent) => {
        if (!dragHasFiles(event)) return;
        event.preventDefault();
        dragDepth.current = 0;
        setIsDraggingFiles(false);
        acceptFiles(Array.from(event.dataTransfer.files));
    };

    // Nothing may be sent while the chat's history is still being READ (historyPending): the engine
    // would wait for the whole transcript before the message appeared, so a user who pressed Enter
    // and saw nothing happen would press it again. Typing stays on; the text is kept.
    const canSend = (input.trim().length > 0 || attachments.length > 0) && !isStreaming && !historyPending;

    const sharedComposer: ComposerControls = {
        visionSupported,
        thinkingSupported,
        effort,
        effortLevels,
        onEffortChange,
        webSearchAvailable,
        webSearchEnabled,
        onToggleWebSearch,
        cloudModels,
        cloudFullCatalog,
        cloudGate,
        cloudSignedIn,
        onCloudSignIn,
        onUpgrade,
        onOpenModelsApp,
        models,
        modelName,
        ollamaState,
        pulls,
        onModelChange,
        onRefreshModels,
        onPullModel,
        onCancelPull,
        onDeleteModel,
        onUnsaveModel,
        onSaveCloudModel,
    };

    // Same controls as the main composer, but wired to the edit-only model +
    // effort state so edits never mutate the main composer's settings.
    const editComposer: ComposerControls = {
        ...sharedComposer,
        visionSupported: editVisionSupported,
        thinkingSupported: editThinkingSupported,
        effort: editEffort,
        effortLevels: editEffortLevels,
        onEffortChange: setEditEffort,
        modelName: editModelName,
        onModelChange: setEditModelName,
    };

    const isEmpty = messages.length === 0 && !historyPending;
    // 🔴 A PAID cloud user is never blocked by the Ollama setup / no-models
    // screens — their models come from the cloud. The same applies to a BYOK
    // (userkey::) active model: custom API-key models run without the local
    // daemon at all (see contextIndependentOfOllama), so an api-key user must
    // not be gated on Ollama either. The screens stay for everyone else: the
    // setup screen is Ollama-only (install/start it), and the no-models screen
    // offers a one-click download of RECOMMENDED_LOCAL_MODEL.
    const needsNoOllama = paidCloudUser || isCustomModelName(modelName);
    const showSetup = setupStatus !== null && isEmpty && !needsNoOllama;
    const showConnecting = ollamaState === 'checking' && isEmpty && !needsNoOllama;
    const showNoModels = noModels && isEmpty && !needsNoOllama;
    const hideComposer = showSetup || showConnecting;

    const lastMessageId = messages.length ? messages[messages.length - 1].id : null;

    // Group each user prompt with its following assistant reply into a "turn" so
    // the prompt can stick to the top of the scroll area while its reply is read
    // (Cursor-style), then scroll away as the next turn arrives.
    const turns: ChatMessage[][] = [];
    for (const message of messages) {
        if (message.role === 'user' || turns.length === 0) turns.push([message]);
        else turns[turns.length - 1].push(message);
    }
    // 🔴 Mount only the TAIL of a long transcript (lib/transcriptWindow.ts); earlier turns mount
    // as the user scrolls toward them. RENDERING only — `messages` is untouched.
    const turnWindow = useTranscriptWindow({
        units: turns,
        keyOf: chatTurnKey,
        memberKeysOf: chatTurnMemberKeys,
        weightOf: turnWeight,
        resetKey: conversationId,
        scrollRef,
        policy: TURN_WINDOW,
    });

    return (
        <main
            className="chat-workspace"
            onDragEnter={handleDragEnter}
            onDragOver={handleDragOver}
            onDragLeave={handleDragLeave}
            onDrop={handleDrop}
        >
            {isDraggingFiles && (
                <div className="drop-overlay">
                    <div className="drop-card">
                        <ImageIcon />
                        <span>
                            {visionSupported
                                ? 'Drop images to attach'
                                : mlxActive
                                  ? 'Images may not work on MLX models'
                                  : `${modelName} can't see images`}
                        </span>
                    </div>
                </div>
            )}
            <header className="chat-topbar" data-tauri-drag-region>
                <div className={`topbar-left ${isSidebarCollapsed ? 'with-inset' : ''}`}>
                    <span className="topbar-title">{activeConversationTitle}</span>
                </div>
                <div className="topbar-right">
                    {messages.length > 0 && !historyPending && (
                        <button
                            type="button"
                            className={`topbar-action ${convCopied ? 'copied' : ''}`}
                            onClick={copyConversation}
                            title="Copy whole conversation as Markdown"
                            aria-label={convCopied ? 'Conversation copied' : 'Copy conversation'}
                        >
                            {convCopied ? <CheckIcon /> : <ClipboardIcon />}
                            <span>{convCopied ? 'Copied' : 'Copy chat'}</span>
                        </button>
                    )}
                </div>
            </header>

            <section className="messages-scroll" ref={scrollRef} onScroll={handleScroll} aria-label="Conversation">
                {showSetup && setupStatus ? (
                    <OllamaSetup
                        status={setupStatus}
                        host={ollamaHost}
                        isDesktop={isDesktop}
                        busy={ollamaBusy}
                        cloudSignedIn={cloudSignedIn}
                        customModelIds={customModelIds}
                        onSelectCustomModel={onSelectCustomModel}
                        onDownload={onDownloadOllama}
                        onStart={onStartOllama}
                        onRecheck={onRecheckOllama}
                    />
                ) : showConnecting ? (
                    <div className="welcome">
                        <div className="welcome-mark spin" aria-hidden="true">
                            ◓
                        </div>
                        <h1>Connecting to Ollama…</h1>
                        <p>Looking for a local Ollama server.</p>
                    </div>
                ) : showNoModels ? (
                    <div className="welcome">
                        <div className="welcome-mark" aria-hidden="true">
                            ↓
                        </div>
                        <h1>Download a model to get started</h1>
                        <p>
                            Ollama is running. We recommend <strong>{RECOMMENDED_LOCAL_MODEL}</strong> — a fast model
                            that can reason, use tools, and understand images.
                        </p>
                        <RecommendedModelDownload
                            pull={pulls[RECOMMENDED_LOCAL_MODEL]}
                            onDownload={() => onPullModel(RECOMMENDED_LOCAL_MODEL)}
                            onCancel={() => onCancelPull(RECOMMENDED_LOCAL_MODEL)}
                            onRecheck={onRecheckOllama}
                            rechecking={ollamaBusy}
                        />
                    </div>
                ) : isEmpty ? (
                    <div className="welcome">
                        <h1>What's on your mind?</h1>
                    </div>
                ) : (
                    <div className={`messages-column${historyPending ? ' transcript-preview' : ''}`} aria-busy={historyPending || undefined} inert={historyPending || undefined}>
                        <TranscriptEarlier
                            hiddenCount={turnWindow.hiddenCount}
                            loadingHistory={earlierLoading || (historyPending && messages.length === 0)}
                            onShow={turnWindow.showEarlier}
                        />
                        {turnWindow.visible.map((turn) => (
                            <div className="turn" key={turn[0].id} {...{ [UNIT_KEY_ATTR]: turn[0].id }}>
                                {turn.map((message) => (
                                    <MessageItem
                                        key={message.id}
                                        message={message}
                                        isStreaming={isStreaming}
                                        isLast={message.id === lastMessageId}
                                        editing={editingId === message.id}
                                        editText={editText}
                                        editAttachments={editAttachments}
                                        composer={editComposer}
                                        onOpenImage={setLightboxSrc}
                                        onStartEdit={startEdit}
                                        onPreview={(content, images) => setPreviewMessage({ content, images })}
                                        onEditText={setEditText}
                                        onAddEditFiles={acceptEditFiles}
                                        onRemoveEditAttachment={removeEditAttachment}
                                        onSubmitEdit={submitEdit}
                                        onCancelEdit={cancelEdit}
                                        onAnswer={onAnswerQuestion}
                                    />
                                ))}
                            </div>
                        ))}
                    </div>
                )}
            </section>

            {!hideComposer && (
            <footer className="composer-wrap">
                {mlxNoteVisible && !visionHint && (
                    <div className="composer-note">
                        {MLX_IMAGE_WARNING} The image is still attached in case Ollama fixes this bug in the future.
                    </div>
                )}
                {visionHint && (
                    <div className="composer-note">
                        {mlxActive
                            ? MLX_IMAGE_WARNING
                            : `${modelName} can’t see images — pick a model with the “vision” badge.`}
                    </div>
                )}
                {queuedMessages && queuedMessages.length > 0 && onCancelQueued && onSendQueuedNow && (
                    <QueuedMessages
                        messages={queuedMessages}
                        onCancel={onCancelQueued}
                        onSendNow={onSendQueuedNow}
                        onOpenImage={() => {}}
                    />
                )}
                <Composer
                    {...sharedComposer}
                    value={input}
                    onChange={onInputChange}
                    onSubmit={historyPending ? ignoreSubmit : onSend}
                    canSubmit={canSend}
                    placeholder={historyPending ? 'Loading this conversation…' : isAwaiting ? 'Answer the question…' : 'Your message…'}
                    isStreaming={isStreaming}
                    onStop={onStop}
                    attachments={attachments}
                    onFiles={acceptFiles}
                    onRemoveAttachment={onRemoveAttachment}
                    onOpenImage={setLightboxSrc}
                    mentionBoards={mentionBoards}
                    onAttachBoard={onAttachBoard}
                    onRemoveBoard={onRemoveBoard}
                    boards={boards}
                    mentionFiles={mentionFiles}
                    onAttachFile={onAttachFile}
                    onRemoveFile={onRemoveFile}
                />
                <div className="composer-hint">
                    <span className="composer-hint__privacy">Private · Chats never leave your computer</span>
                    <span className="ctxpop-anchor" ref={ctxRef}>
                        <button
                            type="button"
                            className={`composer-hint__tokens ${tokenTone}`}
                            title={
                                tokenPct >= 100
                                    ? 'Conversation exceeds the model’s context window — the oldest messages are trimmed before sending.'
                                    : 'Estimated context-window usage — click for a breakdown.'
                            }
                            aria-expanded={ctxOpen}
                            onClick={() => setCtxOpen((open) => !open)}
                        >
                            {formatTokenCount(tokenUsage.used)} / {formatTokenCount(tokenUsage.limit)} tokens
                            <span className="composer-hint__sep">·</span>
                            <TokenRing pct={tokenPct} />
                            {tokenPct}%
                        </button>
                        {ctxOpen && <ContextPopover usage={tokenUsage} compacting={isCompacting} cloudStatus={cloudStatus} onUpgrade={onUpgrade} />}
                    </span>
                </div>
            </footer>
            )}

            <ScrollToBottomButton visible={jumpVisible} onJump={jumpToBottom} />

            {lightboxSrc && <Lightbox src={lightboxSrc} onClose={() => setLightboxSrc(null)} />}
            {previewMessage && (
                <MessagePreviewOverlay
                    content={previewMessage.content}
                    images={previewMessage.images}
                    onClose={() => setPreviewMessage(null)}
                />
            )}
        </main>
    );
};

export default ChatPanel;
