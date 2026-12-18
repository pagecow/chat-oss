import React, { useMemo, forwardRef, useCallback, useEffect, useImperativeHandle, useRef, useState } from 'react';
import { copyToClipboard } from '../lib/clipboard';
import { fileToAttachment, isImageFile, type Attachment } from '../lib/images';
import type { ChatMessage } from '../components/ChatPanel';
import { useRemoteRunStatus } from '../lib/runStatusSync';
import type { KanbanChatProps } from '../kanban/KanbanSection';
import type { CodeChatEngine, CodeMode } from './codeEngineTypes';
import { COMPACT_SLASH_COMMAND, REMIX_MODES } from './codeEngineTypes';
import { isMlxModel } from '../lib/ollama';
import { isCloudModel } from '../lib/cloud';
import { isCustomModelName } from '../lib/apiKeys';
import { RECOMMENDED_LOCAL_MODEL } from '../lib/recommendedModel';
import RecommendedModelDownload from '../components/RecommendedModelDownload';
import { shouldShowNoModelMessage } from './noModelGate';
import { useStickToBottom } from '../lib/useStickToBottom';
import { UNIT_KEY_ATTR, useTranscriptWindow } from '../lib/useTranscriptWindow';
import { TURN_WINDOW, turnWeight } from '../lib/transcriptWindow';
import { earlierCount } from '../lib/tailPreview';
import TranscriptEarlier from '../components/TranscriptEarlier';
import ScrollToBottomButton from '../components/ScrollToBottomButton';
import MessagePreviewOverlay from '../components/MessagePreviewOverlay';
import { usePersistedDraft, clearPersistedDraft } from '../lib/usePersistedDraft';
import { MLX_IMAGE_WARNING } from '../lib/history';
import Composer from './pane/Composer';
import { MODE_OPTIONS } from './pane/ModeSelector';
import Lightbox from './pane/Lightbox';
import PaneFooter from './pane/PaneFooter';
import PaneMessage from './pane/PaneMessage';
import PaneWelcome, { type PaneRemixInfo } from './pane/PaneWelcome';
import { PrReviewOfferSlot, PrReviewSetup, PrReviewWorkspace } from './pane/PrReviewWorkspace';
import { offerSlotMessage, orphanedFollowUpRounds, prReviewRounds } from './prReviewBatch';
import QueuedMessages from './pane/QueuedMessages';
import WorktreeTip from './pane/WorktreeTip';
import { useWorktreeActions } from './pane/useWorktreeActions';
import { BackgroundTasksWait, MonitorWait, WorkingIndicator } from './pane/messageParts';
import { monitorWaitLabel } from './monitor';
import { CheckIcon, ClipboardIcon, ImageIcon } from './pane/icons';
import { conversationToMarkdown } from './pane/format';
import { isInvisibleMessage } from './quietTurns';
import {
    BoardRunModal,
    DeleteWorktreeModal,
    EditRevertModal,
    NewWorktreeOverLeftModal,
    WorktreeConflictModal,
    type EditRevertConfirm,
} from './pane/paneDialogs';

// Re-exported so the other modules that render Code-agent content keep importing
// from here: SubAgentTranscript.tsx and PlanView.tsx render the same message
// bodies (markdownComponents, PlanIcon), and the copy affordances are shared.
export { markdownComponents } from './pane/markdown';
export { CheckIcon, ClipboardIcon, PlanIcon } from './pane/icons';
export { conversationToMarkdown } from './pane/format';

// The middle column in Code mode: the agent's transcript + composer. Mirrors the
// Kanban chat pane (model picker, Fast/Thinking, token gauge, edit-and-resend, the
// amber "needs input" block — reused for command approvals), and like the Kanban
// composer it supports a "+" / "@" picker to attach Kanban boards and project files,
// plus an Agent/Plan/Ask mode pill. Reuses the global .composer/.msg/.thinking and
// .mention-* primitives. The titlebar is just a window-drag strip — the right-panel
// toggle is pinned to the shell's top-right corner (CodeSection); the branch picker
// lives in the footer.
//
// The pane's parts live in ./pane: Composer (input), PaneMessage (one transcript
// message), PaneFooter (project/branch/worktree + token gauge), and the dialogs.
interface CodeChatPaneProps {
    chat: KanbanChatProps;
    engine: CodeChatEngine;
    projectName: string | null;
    projectRoot: string | null;
    // Recent folders + handlers for the bottom-left project selector (mirrors the
    // Kanban composer's project switcher).
    recentProjects: string[];
    onOpenProject: (path: string) => void;
    onOpenFolder: () => void;
    sidebarCollapsed: boolean;
    // "View full plan" (inline card, when clamped) — reveals the drawer's Plan tab.
    onOpenPlanPanel?: () => void;
    // Click a file path in a tool-line annotation → open it in the right-side editor.
    onOpenFile?: (path: string) => void;
    // When true, this pane renders inside the Create app (the Apps > Create tab),
    // so the blank-state welcome copy explains building + publishing apps instead
    // of the generic Code-agent intro.
    isCreate?: boolean;
    // Whether the right-side editor/drawer panel is open — the worktree tip card
    // hides when it is (no room).
    rightPanelOpen?: boolean;
    // Effective shell width (px), used to suppress the worktree tip card when the
    // window is too narrow (would overlap the composer).
    windowWidth?: number;
    // Remix (the Code tab's Remix view / the per-app remix drawer): the app
    // being remixed + where its live preview is. Switches the welcome copy and
    // placeholder, hides the Code-only folder/branch/worktree controls, and
    // limits the modes to the ones the remix engine supports.
    remix?: PaneRemixInfo | null;
    // The "no model installed" empty state (mirrors Chat): true when Ollama is
    // running but has no models (App.tsx's noModels). The pane gates it with
    // shouldShowNoModelMessage — paid cloud users and cloud/BYOK-model users
    // never see it.
    noModels?: boolean;
    // True while the user is on a PAID cloud plan (signed in + non-'none' gate).
    // A paid user must never be pushed toward installing a local Ollama model.
    // See isPaidCloudUser in lib/cloud.ts.
    paidCloudUser?: boolean;
}

// Imperative handle so a sibling (WorkArea's Plan-tab "Revise" button) can reach into
// this pane's composer without lifting composer state up — mirrors the inline plan
// card's own Revise, which already just focuses the composer (see focusComposer).
export interface CodeChatPaneHandle {
    focusComposer: () => void;
}

// A "turn" (a user prompt + its replies) is the unit the transcript window mounts and
// unmounts. Module-level so the hook sees stable function identities.
const NO_MESSAGES: ChatMessage[] = []; // stable identity: a fresh [] per render would re-run stick-to-bottom's effect
const turnKey = (turn: ChatMessage[]): string => turn[0].id;
const turnMemberKeys = (turn: ChatMessage[]): string[] => turn.map((message) => message.id);

// The whole-input slash commands that switch mode, derived from the ONE mode list
// so it can never disagree with the composer's `/word` popover (which filters the
// same array). See the note at the check site in handleSend.
const SLASH_MODE_COMMANDS = new Set(MODE_OPTIONS.map((option) => `/${option.value}`));

// '/compact' — the whole-input ACTION command: typing it alone + Enter runs a
// manual compaction (the engine's compactNow, the same entry point the token
// gauge's Compact button uses) and sends NO message. The constant is shared
// with the composer's slash palette (COMPACT_SLASH_COMMAND in codeEngineTypes),
// so the typed command and the palette row can never disagree.
const COMPACT_COMMAND = COMPACT_SLASH_COMMAND;

const CodeChatPane = forwardRef<CodeChatPaneHandle, CodeChatPaneProps>(function CodeChatPane(
    { chat, engine, projectName, projectRoot, recentProjects, onOpenProject, onOpenFolder, sidebarCollapsed, onOpenPlanPanel, onOpenFile, isCreate, remix, rightPanelOpen, windowWidth, noModels, paidCloudUser },
    ref,
) {
    // The composer draft persists across section switches and conversation
    // switches — without this, anything typed but not sent is lost the moment
    // the pane unmounts (e.g. switching to Chat and back). Keyed per-conversation.
    const { activeConversation } = engine;
    // Cross-window run-status overlay: when the conversation open here is running in
    // ANOTHER window (and NOT locally), surface a read-only "Working…" footer. Local
    // runs always win, so this only fills the gap where this window isn't the runner.
    const remoteRun = useRemoteRunStatus();
    const remoteActive =
        activeConversation && !engine.runStatusById[activeConversation.id]
            ? remoteRun.get(activeConversation.id)
            : undefined;
    // 🚀 Background work THIS conversation started that is still running. The
    // pane shows "Waiting on background tasks…" off it while the turn is settled.
    const backgroundRunning = useMemo(
        () =>
            engine.backgroundTasks.filter(
                (task) =>
                    task.status === 'running' &&
                    task.conversationId === (activeConversation?.id ?? ''),
            ),
        [engine.backgroundTasks, activeConversation?.id],
    );
    // ⏳ Monitors THIS conversation armed that are still running — the exact
    // twin of backgroundRunning. Feeds the "Waiting on monitor…" row so a
    // monitor-only wait (which holds the run status exactly like a background
    // task does) is NAMED on screen instead of a bare "Working…" spinner.
    const monitorsRunning = useMemo(
        () =>
            engine.monitors.filter(
                (monitor) =>
                    monitor.status === 'running' &&
                    monitor.conversationId === (activeConversation?.id ?? ''),
            ),
        [engine.monitors, activeConversation?.id],
    );
    const draftKey = `code:${activeConversation?.id ?? 'none'}`;
    const [input, setInput] = usePersistedDraft(draftKey);
    const [attachments, setAttachments] = useState<Attachment[]>([]);
    const [editingId, setEditingId] = useState<string | null>(null);
    const [editText, setEditText] = useState('');
    // Images on the message being edited — seeded from the original so they stay
    // visible (and attached) through an edit-and-resend; removable/addable like the
    // main composer's attachments. Mirrors ChatPanel's editAttachments.
    const [editAttachments, setEditAttachments] = useState<Attachment[]>([]);
    const [lightboxSrc, setLightboxSrc] = useState<string | null>(null);
    // Read-only preview of a past user message opened while an agent is working.
    const [previewMessage, setPreviewMessage] = useState<{ content: string; images?: string[] } | null>(null);
    const dragDepth = useRef(0);
    const [isDraggingFiles, setIsDraggingFiles] = useState(false);
    const [confirmBoardRun, setConfirmBoardRun] = useState(false);
    const [convCopied, setConvCopied] = useState(false);
    // Set when sending an edit would undo file changes made after that message (the
    // destructive-rewind modal) — see EditRevertConfirm.
    const [confirmEditRevert, setConfirmEditRevert] = useState<EditRevertConfirm | null>(null);

    // Worktree isolation for this chat (New/Resume/Merge/Leave/Delete + their
    // confirmations and the one-time explainer tip).
    const worktree = useWorktreeActions(engine);
    // Only show the tip when there's room: not when the right panel is open, and
    // not when the window is too narrow (would overlap the composer).
    const windowTooNarrow = (windowWidth ?? 1180) < 760;
    const showWorktreeTip = worktree.tipOpen && !rightPanelOpen && !windowTooNarrow;

    // MLX models may not process images (a reported Ollama bug), but the Code
    // composer still allows image attach and sends the pixels anyway — Ollama may
    // fix this in the future. Show a warning note so the user knows. The note
    // auto-hides after ~3s so it informs without lingering; re-arms when the
    // active model flips to an MLX build, and clears when it leaves.
    const activeModelInfo = chat.models.find((m) => m.name === engine.modelName);
    const mlxActive = activeModelInfo ? isMlxModel(activeModelInfo) : false;
    const [mlxNoteVisible, setMlxNoteVisible] = useState(false);
    useEffect(() => {
        if (!mlxActive) {
            setMlxNoteVisible(false);
            return;
        }
        setMlxNoteVisible(true);
        const timer = window.setTimeout(() => setMlxNoteVisible(false), 3000);
        return () => window.clearTimeout(timer);
    }, [mlxActive]);

    const addImages = useCallback(async (files: File[]) => {
        for (const file of files.filter(isImageFile)) {
            try {
                const attachment = await fileToAttachment(file);
                setAttachments((prev) => [...prev, attachment]);
            } catch {
                // skip undecodable files
            }
        }
    }, []);

    // Stable callbacks for the Composer's image/board props so React.memo on the
    // Composer isn't defeated by a fresh arrow each render (the pane re-renders on
    // every sub-agent token; without stable refs the memoized composer re-renders
    // anyway and the textarea competes with reconciliation for the main thread).
    const removeAttachment = useCallback((id: string) => {
        setAttachments((prev) => prev.filter((a) => a.id !== id));
    }, []);
    const startBoardRun = useCallback(() => setConfirmBoardRun(true), []);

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
        void addImages(Array.from(event.dataTransfer.files));
    };

    // 🔴 A lazy stub's messages are still on disk. While they load, paint the engine's
    // display-only TAIL (its newest few messages) instead of the empty welcome screen —
    // and treat the chat as "not empty", so a long chat never flashes "What are we
    // building?" while it opens. The tail is for the EYES only: `activeConversation.messages`
    // stays empty until the full read lands, so everything that needs the real history
    // (the gauge, Copy chat, every send/edit) is untouched; Copy chat is disabled until then.
    const historyPending =
        !!activeConversation && activeConversation.messagesLoaded === false && (activeConversation.messageCount ?? 1) > 0;
    const tailPreview = historyPending ? engine.activeTailPreview : null;
    const messages: ChatMessage[] = historyPending
        ? (tailPreview?.messages ?? NO_MESSAGES)
        : Array.isArray(activeConversation?.messages)
          ? activeConversation!.messages
          : NO_MESSAGES;
    const isEmpty = messages.length === 0 && !historyPending;
    const prReviewBatch = activeConversation?.prReviewBatch ?? null;
    const showPrReviewWorkspace = engine.mode === 'pr-review' && prReviewBatch !== null;
    // PR Review mode with no review started in this chat yet: the setup container (PR
    // URL + reviewers) must be on screen. It is the blank-state welcome on an empty chat
    // and slots in above the composer when the chat already has messages — switching a
    // mid-conversation chat to PR Review used to show NO way to enter a PR at all.
    const showPrReviewSetup = engine.mode === 'pr-review' && prReviewBatch === null;
    // A single reviewer reads like a normal chat. Only genuinely parallel rounds — including
    // a later follow-up round — need the wider workspace; two and three share the same cap.
    const hasParallelPrReviewLanes =
        showPrReviewWorkspace && prReviewRounds(activeConversation).some((round) => round.agents.length > 1);

    // The "no model installed" empty state (mirrors Chat's "Download a model to
    // get started" welcome): shown only when the chat is empty, Ollama is running
    // with no models, and the gate passes — a paying cloud user (or anyone already
    // on a cloud/BYOK model) is never pushed toward installing a local model.
    // Code mode only: the Create app keeps its own build-and-publish welcome.
    const showNoModels =
        isEmpty &&
        !remoteActive &&
        !isCreate &&
        !!noModels &&
        shouldShowNoModelMessage({
            hasOllamaModel: chat.models.length > 0,
            hasCloudModel: isCloudModel(engine.modelName) || isCustomModelName(engine.modelName),
            isPaidCloudUser: !!paidCloudUser,
        });

    // Group each user prompt with its following assistant reply into a "turn" so
    // the prompt can stick to the top of the scroll area while its reply is read
    // (Cursor-style), then scroll away as the next turn arrives. Mirrors Chat.
    // 🔇 Hidden wake user turns and quiet ⏳ acknowledgments are skipped entirely
    // (quietTurns.ts) — engine plumbing must not render as conversation.
    const turns: ChatMessage[][] = [];
    // 🔴 A review started mid-conversation anchors to the last message already in the chat
    // (`anchorMessageId`). The turn breaks right AFTER it, so the round's columns — rendered
    // at that anchor — stay between the earlier chat and the review's own final-review
    // message (which would otherwise merge into the pre-review turn and land above them).
    let breakAfterPrReviewAnchor = false;
    const prReviewAnchorId = showPrReviewWorkspace ? prReviewBatch?.anchorMessageId : undefined;
    for (const message of messages) {
        if (isInvisibleMessage(message)) continue;
        if (message.role === 'user' || turns.length === 0 || breakAfterPrReviewAnchor) turns.push([message]);
        else turns[turns.length - 1].push(message);
        breakAfterPrReviewAnchor = message.id === prReviewAnchorId;
    }

    // 🔎 A started follow-up round stands under the turn that offered it. If no turn shows it — the
    // offering message is gone (an edit-and-resend or a regenerate cut the history above it) — the round
    // still owns live lanes, so its columns move to the end of the chat instead of vanishing. Judged on
    // EVERY turn of the full history (`turns`, not the mounted window), never on the tail shown while
    // history loads (where every older offer is "missing"), and only for a chat with follow-up rounds.
    const followUpRounds = activeConversation?.prReviewFollowUps;
    const orphanedPrReviewRounds = useMemo(
        () =>
            !showPrReviewWorkspace || historyPending || !followUpRounds?.length
                ? []
                : orphanedFollowUpRounds(activeConversation, turns),
        // eslint-disable-next-line react-hooks/exhaustive-deps -- `turns` is derived from `messages`; the rounds ARE followUpRounds
        [showPrReviewWorkspace, historyPending, followUpRounds, messages],
    );

    const { ref: threadRef, handleScroll: handleThreadScroll, stick: stickToLatest, jumpVisible, jumpToBottom } = useStickToBottom<HTMLDivElement>(
        [messages, engine.isStreaming],
        activeConversation?.id,
    );

    // 🔴 Mount only the TAIL of a long transcript (lib/transcriptWindow.ts): the last few turns
    // paint at once, and earlier ones mount as the user scrolls toward them. RENDERING only —
    // `messages` above is untouched, so history, gauge, copy and edit still see everything.
    const turnWindow = useTranscriptWindow({
        units: turns,
        keyOf: turnKey,
        memberKeysOf: turnMemberKeys,
        weightOf: turnWeight,
        resetKey: activeConversation?.id,
        scrollRef: threadRef,
        policy: TURN_WINDOW,
    });
    // Older history still being READ from disk (only the tail has painted so far).
    const earlierLoading = tailPreview !== null && earlierCount(tailPreview) > 0;

    // 🔴 WHERE THE FIRST ROUND'S COLUMNS GO (v1.39.2). A fresh PR Review chat puts them at the
    // TOP (they ARE the content). A review started MID-conversation — typed in Auto, then
    // switched to PR Review — keeps them at the anchor: right after the chat that was already
    // there, exactly where the setup form stood. Anchor in the collapsed earlier history →
    // the columns stand right after it; anchor edited/regenerated away → the round moves to
    // the end, like any orphaned round.
    const prReviewAnchorVisible =
        Boolean(prReviewAnchorId) && turnWindow.visible.some((turn) => turn[turn.length - 1]?.id === prReviewAnchorId);
    const prReviewAnchorInHistory =
        Boolean(prReviewAnchorId) && turns.some((turn) => turn[turn.length - 1]?.id === prReviewAnchorId);
    // "Edited/regenerated away" is judged ONLY once the full history is here — a partially
    // loaded tail (historyPending) must never look like a deleted anchor (same trap as the
    // orphaned follow-up rounds above).
    const prReviewRoundOrphaned = Boolean(prReviewAnchorId) && !historyPending && !prReviewAnchorVisible && !prReviewAnchorInHistory;
    // Anchor above the mounted tail: collapsed earlier history, or history still loading.
    const prReviewAnchorAfterHistory = Boolean(prReviewAnchorId) && !prReviewAnchorVisible && !prReviewRoundOrphaned;
    const renderFirstPrReviewRound = (withDivider: boolean) =>
        showPrReviewWorkspace && prReviewBatch && activeConversation ? (
            <>
                <PrReviewWorkspace
                    parentId={activeConversation.id}
                    batch={prReviewBatch}
                    chat={chat}
                    engine={engine}
                    onPreview={(content, images) => setPreviewMessage({ content, images })}
                />
                {withDivider && (
                    <div className="code-prreview-followup-divider">
                        {turns.some((turn) => turn.some((message) => message.role === 'user')) ? 'Final review & follow-up' : 'Final review'}
                    </div>
                )}
            </>
        ) : null;

    // 🔴 A PAUSED TURN IS NEVER ALLOWED BELOW THE FOLD. When the turn stops for
    // the user — an ask_question, a command approval, Launch's "which coding
    // CLI?" picker — NOTHING progresses until they answer. The transcript
    // normally hands scrolling back the moment the user nudges up, which is right
    // for streaming text and wrong here: a batch that pauses per agent puts its
    // card at the bottom of a chat the user has scrolled up in, and the whole
    // session then looks hung, with a live spinner and no visible reason for it.
    // Re-arming the stick and jumping is the one case that overrides the user's
    // scroll position, because the alternative is a turn that cannot proceed and
    // a question they never saw.
    const pausedFor = messages.length
        ? (() => {
              const last = [...messages].reverse().find((message) => message.role === 'assistant');
              return (
                  last?.pendingQuestion ??
                  last?.pendingCommand ??
                  last?.pendingPublish?.folder ??
                  last?.pendingStorePublish?.name ??
                  last?.pendingPrReview?.prLabel ??
                  null
              );
          })()
        : null;
    // 🔴 Keyed on the pause itself and NOTHING else. `stickToLatest`/`jumpToBottom`
    // are rebuilt every render (they close over refs), so listing them would re-run
    // this on every render and snap the user back to the bottom every time they
    // tried to scroll up to read the question they were being asked about.
    useEffect(() => {
        if (!pausedFor) return;
        stickToLatest();
        jumpToBottom();
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [pausedFor]);

    useEffect(() => {
        setEditingId(null);
        setEditText('');
        setEditAttachments([]);
        setConfirmEditRevert(null);
    }, [activeConversation?.id]);

    // Escape closes the "Work through board" confirmation.
    useEffect(() => {
        if (!confirmBoardRun) return;
        const onKey = (event: KeyboardEvent) => {
            if (event.key === 'Escape') setConfirmBoardRun(false);
        };
        document.addEventListener('keydown', onKey);
        return () => document.removeEventListener('keydown', onKey);
    }, [confirmBoardRun]);

    // Escape also closes the edit-rewind confirmation — and, like its Cancel button,
    // reopens the edit composer with the draft intact (the outside-click-to-cancel on
    // the edit composer may have already closed it when focus moved to the modal).
    const reopenEditFromRevert = useCallback((revert: EditRevertConfirm) => {
        setEditingId(revert.id);
        setEditText(revert.text);
        setEditAttachments(
            revert.images.map((dataUrl, index) => ({
                id: `edit-${index}-${revert.id}`,
                dataUrl,
                name: '',
            })),
        );
        setConfirmEditRevert(null);
    }, []);

    useEffect(() => {
        if (!confirmEditRevert) return;
        const onKey = (event: KeyboardEvent) => {
            if (event.key === 'Escape') reopenEditFromRevert(confirmEditRevert);
        };
        document.addEventListener('keydown', onKey);
        return () => document.removeEventListener('keydown', onKey);
    }, [confirmEditRevert, reopenEditFromRevert]);

    // 🎼 While the orchestrator is parked waiting on sub-agents (status 'running'
    // but no live run — runTurn's finally deleted its runsRef entry), the composer
    // must stay USABLE so the user can talk to the orchestrator mid-wait. The
    // working indicator still shows (it keys off engine.waitingForSubagents in
    // PaneMessage), but the Send button — not Stop — should be the affordance,
    // and it should be enabled. Only a genuinely-streaming turn (an intermission
    // turn the user just kicked off, or any normal turn) disables Send.
    // 🎼 The auto-RESUME window counts as parked too: once the sub-agents settle,
    // `waitingForSubagents` is cleared but the engine still has minutes of merges +
    // verification ahead of it and the orchestrator has NO live run, so Stop is a
    // no-op and Send is the right affordance (the resume path's planSignalDelivery
    // deliberately queues a message that arrives mid-gate). Without this the Send
    // button went dead for the whole merge phase.
    const isOrchestratorParked =
        engine.isStreaming &&
        ((!!engine.waitingForSubagents &&
            engine.waitingForSubagents.orchestratorId === engine.activeConversationId) ||
            (!!engine.resumePhase && engine.resumePhase.orchestratorId === engine.activeConversationId));
    // 🔴 While the chat's history is still being READ (historyPending) nothing may be sent: the
    // engine would wait for the whole transcript before the message even appeared, so a user who
    // pressed Enter and saw nothing happen would press it again. Typing stays enabled — the text
    // is kept, and Send comes alive the moment the history lands.
    const canSend =
        (input.trim().length > 0 || attachments.length > 0) && (!engine.isStreaming || isOrchestratorParked) && !historyPending;
    // useCallback so the Composer (React.memo) doesn't re-render every time the
    // pane re-renders while sub-agents stream — without this the handler is a fresh
    // function each render and defeats the memo, which was the input-lag root cause.
    const handleSend = useCallback(() => {
        // Enter in the textarea calls this unconditionally (canSend only gates the button).
        if (historyPending) return;
        // Allow submitting while a turn is streaming: engine.send queues it and sends
        // it automatically when the current turn finishes (Stop cancels the queue).
        // (canSend/the Send button is irrelevant here — the composer shows a Stop
        // button while streaming instead; this path is reached via Enter in the
        // textarea, which calls onSubmit unconditionally.)
        const hasContent = input.trim().length > 0 || attachments.length > 0;
        if (!hasContent) return;
        const text = input;
        // Slash commands switch the agent mode without sending a message.
        const cmd = text.trim().toLowerCase();
        // 🔴 Derived from MODE_OPTIONS, never hand-listed. This WAS a hand-written
        // `cmd === '/agent' || cmd === '/auto' || …` chain, and adding a sixth mode
        // ('launch') silently broke it: the popover path filters MODE_OPTIONS and so
        // picked the new mode up for free, but typing the whole command and pressing
        // Enter fell through this check and SENT "/launch" to the model as a message.
        // A list that has to be updated in two places is a list that will disagree.
        if (SLASH_MODE_COMMANDS.has(cmd)) {
            const nextMode = cmd.slice(1) as CodeMode;
            // A mode this surface doesn't offer (Remix: /orchestrate, /launch)
            // is still CONSUMED — never sent to the model as a message.
            if (!remix || REMIX_MODES.includes(nextMode)) engine.setMode(nextMode);
            setInput('');
            clearPersistedDraft(draftKey);
            return;
        }
        // '/compact' is the whole-input ACTION command (see COMPACT_COMMAND):
        // it summarizes the older conversation — tool results included — through
        // the engine's manual-compaction entry point and sends nothing. This is
        // the SAME path the token gauge's Compact button triggers; the input is
        // consumed so the command text never reaches the model.
        if (cmd === COMPACT_COMMAND) {
            setInput('');
            clearPersistedDraft(draftKey);
            void engine.compactNow();
            return;
        }
        const imgs = attachments.map((a) => a.dataUrl);
        setInput('');
        clearPersistedDraft(draftKey);
        setAttachments([]);
        stickToLatest();
        void engine.send(text, imgs.length > 0 ? imgs : undefined);
    }, [input, attachments, engine, setInput, clearPersistedDraft, draftKey, stickToLatest, remix, historyPending]);

    // Manual compaction, shared by the composer's '/compact' palette row and the
    // token gauge's Compact button (PaneFooter): ONE engine entry point
    // (engine.compactNow) serves both, so the two affordances can never drift.
    // Stable identity keeps the React.memo'd Composer from re-rendering on
    // pane-only updates.
    const handleCompact = useCallback(() => {
        void engine.compactNow();
    }, [engine]);

    const startEdit = (id: string, content: string, images: string[]) => {
        setEditingId(id);
        setEditText(content);
        setEditAttachments(images.map((dataUrl, index) => ({ id: `edit-${index}-${id}`, dataUrl, name: '' })));
    };
    const cancelEdit = () => {
        setEditingId(null);
        setEditText('');
        setEditAttachments([]);
    };

    // Add/remove images while editing (mirrors the main composer's attach flow).
    const addEditImages = useCallback(async (files: File[]) => {
        for (const file of files.filter(isImageFile)) {
            try {
                const attachment = await fileToAttachment(file);
                setEditAttachments((prev) => [...prev, attachment]);
            } catch {
                // skip undecodable files
            }
        }
    }, []);
    const removeEditAttachment = (id: string) => {
        setEditAttachments((prev) => prev.filter((attachment) => attachment.id !== id));
    };

    // The files that would be rewound if the user resends from `messageId`: every
    // change the agent recorded on the turns after it, earliest record per path
    // (matching the revert editMessage will actually perform). Drives the
    // confirmation modal below — resending is destructive when this is non-empty.
    const changesAfterMessage = (messageId: string) => {
        const index = messages.findIndex((message) => message.id === messageId);
        if (index < 0) return [];
        const seen = new Set<string>();
        const list: { path: string; kind: 'add' | 'modify'; unrevertable: boolean }[] = [];
        for (const message of messages.slice(index)) {
            for (const change of message.fileChanges ?? []) {
                if (seen.has(change.path)) continue;
                seen.add(change.path);
                list.push({
                    path: change.path,
                    kind: change.kind,
                    unrevertable: change.kind === 'modify' && change.before === null,
                });
            }
        }
        return list;
    };

    const finishEdit = (id: string, text: string, images: string[]) => {
        setEditingId(null);
        setEditText('');
        setEditAttachments([]);
        setConfirmEditRevert(null);
        stickToLatest();
        void engine.editMessage(id, text, undefined, images.length > 0 ? images : undefined);
    };

    const submitEdit = () => {
        if (!editingId || (editText.trim().length === 0 && editAttachments.length === 0)) return;
        const images = editAttachments.map((attachment) => attachment.dataUrl);
        // Sending an edited message rewinds the project past the discarded turns —
        // when that would undo real file changes, confirm before anything happens.
        // For Orchestrate conversations, restarting from an earlier message also
        // discards any sub-agents spawned in the future timeline and their worktrees
        // (otherwise finished sub-agents stay visible in the top-right bar). Compute
        // both kinds of rollback damage and confirm if either is non-empty.
        // Cancel keeps the edit composer open with the draft intact.
        const files = changesAfterMessage(editingId);
        if (files.length > 0 || engine.activeConversation?.mode === 'orchestrate') {
            void engine.getSubagentRollbackPreview(editingId).then(({ subagents, hasWorktree }) => {
                if (files.length === 0 && subagents.length === 0) {
                    // Nothing destructive to warn about — proceed immediately.
                    finishEdit(editingId, editText, images);
                    return;
                }
                setConfirmEditRevert({ id: editingId, text: editText, images, files, subagents, hasWorktree });
            });
            return;
        }
        finishEdit(editingId, editText, images);
    };

    // Plan card "Revise": focus the composer so the user can type what to change
    // (staying in Plan mode — the next turn refines the plan). Exposed on the
    // imperative handle too, so the Plan tab's own Revise button (WorkArea, a
    // sibling component with no other access to this pane's composer) can call it.
    const focusComposer = useCallback(() => {
        requestAnimationFrame(() => {
            const el = document.querySelector('.code-chat-composer .composer-input') as HTMLTextAreaElement | null;
            el?.focus();
        });
    }, []);

    useImperativeHandle(ref, () => ({ focusComposer }), [focusComposer]);

    return (
        <section
            className="code-chat-pane"
            onDragEnter={handleDragEnter}
            onDragOver={handleDragOver}
            onDragLeave={handleDragLeave}
            onDrop={handleDrop}
        >
            {isDraggingFiles && (
                <div className="drop-overlay">
                    <div className="drop-card">
                        <ImageIcon />
                        <span>Drop images to attach</span>
                    </div>
                </div>
            )}
            {/* Window-drag strip + the whole-conversation "Copy chat" (mirrors Chat's
                topbar action), pinned to THIS pane's right edge so it always stays left
                of the drawer's header. CSS gives the strip extra right padding only
                while the drawer is CLOSED, clearing the shell's fixed top-right corner
                cluster (+ New task / panel toggle) that floats over this pane then. */}
            <div className="code-chat-titlebar" data-tauri-drag-region style={sidebarCollapsed ? { height: 50 } : undefined}>
                <div className="code-titlebar-drag" data-tauri-drag-region />
                {messages.length > 0 && !historyPending && (
                    <button
                        type="button"
                        className={`topbar-action code-copy-chat ${convCopied ? 'copied' : ''}`}
                        onClick={async () => {
                            const markdown = conversationToMarkdown(
                                activeConversation?.title ?? 'Code chat',
                                messages,
                            );
                            if (await copyToClipboard(markdown)) {
                                setConvCopied(true);
                                window.setTimeout(() => setConvCopied(false), 1600);
                            }
                        }}
                        title="Copy whole conversation as Markdown"
                        aria-label={convCopied ? 'Conversation copied' : 'Copy conversation'}
                    >
                        {convCopied ? <CheckIcon /> : <ClipboardIcon />}
                        <span>{convCopied ? 'Copied' : 'Copy chat'}</span>
                    </button>
                )}
            </div>
            <div className="code-chat-thread" ref={threadRef} onScroll={handleThreadScroll}>
                {/* A remote run (this conversation is live in ANOTHER window) keeps us out
                    of the empty-state welcome screen even before any messages have synced
                    over, so the "Working…" mirror below always has the transcript column
                    to sit in. */}
                {isEmpty && !remoteActive && !showPrReviewWorkspace ? (
                    showNoModels ? (
                        <div className="code-chat-welcome">
                            <div className="welcome-mark" aria-hidden="true">
                                ↓
                            </div>
                            <h1>Download a model to get started</h1>
                            <p>
                                Ollama is running. We recommend <strong>{RECOMMENDED_LOCAL_MODEL}</strong> — a fast
                                model that can reason, use tools, and understand images.
                            </p>
                            <RecommendedModelDownload
                                pull={chat.pulls[RECOMMENDED_LOCAL_MODEL]}
                                onDownload={() => chat.onPullModel(RECOMMENDED_LOCAL_MODEL)}
                                onCancel={() => chat.onCancelPull(RECOMMENDED_LOCAL_MODEL)}
                                onRecheck={() => void chat.onRefreshModels()}
                                rechecking={chat.ollamaState === 'checking'}
                            />
                        </div>
                    ) : showPrReviewSetup ? (
                        <PrReviewSetup key={activeConversation?.id ?? 'new-pr-review'} chat={chat} engine={engine} />
                    ) : (
                        <PaneWelcome isCreate={isCreate} remix={remix} projectName={projectName} />
                    )
                ) : (
                    <div className={`code-chat-messages${showPrReviewWorkspace ? ' code-prreview-has-batch' : ''}${hasParallelPrReviewLanes ? ' code-prreview-parallel' : ''}${historyPending ? ' transcript-preview' : ''}`} aria-busy={historyPending || undefined} inert={historyPending || undefined}>
                        {/* No anchor = a fresh PR Review chat: the columns ARE the content, at the top. */}
                        {!prReviewAnchorId && renderFirstPrReviewRound(turns.length > 0)}
                        <TranscriptEarlier
                            hiddenCount={turnWindow.hiddenCount}
                            loadingHistory={earlierLoading || (historyPending && messages.length === 0)}
                            onShow={turnWindow.showEarlier}
                        />
                        {/* Anchor scrolled into the collapsed earlier history: the round's
                            columns stand right after it, before the mounted tail. */}
                        {prReviewAnchorAfterHistory && renderFirstPrReviewRound(true)}
                        {turnWindow.visible.map((turn, turnIndex) => {
                            const isLastTurn = turnIndex === turnWindow.visible.length - 1;
                            // 🔎 A follow-up review box (offer_follow_up_review) — or, once it
                            // started, that round's columns — stands right under the turn that
                            // offered it, full width like the first round at the top.
                            const offerMessage = showPrReviewWorkspace ? offerSlotMessage(turn) : undefined;
                            return (
                            <React.Fragment key={turn[0].id}>
                            <div className="turn" {...{ [UNIT_KEY_ATTR]: turn[0].id }}>
                                {turn.map((message, msgInTurn) => {
                                    const isLastMessage = isLastTurn && msgInTurn === turn.length - 1;
                                    return (
                                        <PaneMessage
                                            key={message.id}
                                            message={message}
                                            streaming={
                                                ((engine.isStreaming && engine.hasLiveTurn) ||
                                                    (!!engine.waitingForSubagents &&
                                                        engine.waitingForSubagents.orchestratorId === engine.activeConversationId) ||
                                                    // 🎼 …and through the auto-resume window, so the
                                                    // phase progress ("Merging sub-agent work (2/3)…")
                                                    // keeps painting even if the orchestrator's run
                                                    // status was reconciled away by a pane re-mount.
                                                    (!!engine.resumePhase &&
                                                        engine.resumePhase.orchestratorId === engine.activeConversationId)) &&
                                                isLastMessage
                                            }
                                            canEdit={!engine.isStreaming}
                                            editing={editingId === message.id}
                                            chat={chat}
                                            editText={editText}
                                            editAttachments={editAttachments}
                                            onEditText={setEditText}
                                            onAddEditImages={addEditImages}
                                            onRemoveEditAttachment={removeEditAttachment}
                                            onSubmitEdit={submitEdit}
                                            onCancelEdit={cancelEdit}
                                            onStartEdit={startEdit}
                                            onPreview={(content, images) => setPreviewMessage({ content, images })}
                                            engine={engine}
                                            onAnswer={engine.answerActive}
                                            projectName={projectName}
                                            onRevisePlan={focusComposer}
                                            onOpenImage={setLightboxSrc}
                                            onOpenPlanPanel={onOpenPlanPanel}
                                            onOpenFile={onOpenFile}
                                        />
                                    );
                                })}
                            </div>
                            {/* The anchor message's turn just ended: the round's columns stand
                                right here, where the setup form stood — not at the top. */}
                            {turn[turn.length - 1]?.id === prReviewAnchorId && renderFirstPrReviewRound(turns.length > 0)}
                            {offerMessage && activeConversation && (
                                <PrReviewOfferSlot
                                    parent={activeConversation}
                                    message={offerMessage}
                                    chat={chat}
                                    engine={engine}
                                    onPreview={(content, images) => setPreviewMessage({ content, images })}
                                />
                            )}
                            </React.Fragment>
                            );
                        })}
                        {/* The anchor was edited/regenerated away: the round keeps its live
                            lanes at the END of the transcript, like an orphaned follow-up. */}
                        {prReviewRoundOrphaned && renderFirstPrReviewRound(false)}
                        {activeConversation &&
                            orphanedPrReviewRounds.map(({ round, roundNumber }) => (
                                <PrReviewWorkspace
                                    key={`orphan-round-${round.offerMessageId ?? round.startedAt}`}
                                    parentId={activeConversation.id}
                                    batch={round}
                                    roundNumber={roundNumber}
                                    chat={chat}
                                    engine={engine}
                                    onPreview={(content, images) => setPreviewMessage({ content, images })}
                                />
                            ))}
                        {/* Cross-window run-status sync: this conversation is running (or
                            paused on a question) in ANOTHER window and NOT locally — mirror
                            the local "Working…" indicator in the SAME spot in the transcript
                            (right after the last turn) instead of a floating footer near the
                            composer. Local runs always take priority (remoteActive is only
                            set when this window has no run of its own for the conversation),
                            so this and the local `streaming && <WorkingIndicator />` above
                            never both render at once. */}
                        {remoteActive && (
                            <WorkingIndicator
                                remote
                                awaiting={remoteActive.status === 'awaiting'}
                                startTime={remoteActive.startedAt ?? Date.now()}
                                toolCalls={remoteActive.toolCount ?? 0}
                                sessionTokens={remoteActive.tokenEstimate ?? 0}
                            />
                        )}
                        {/* 🚀 The turn ENDED but background work it started is still
                            running and will wake this conversation when it finishes.
                            Without this line the transcript reads as finished while
                            the Background work chip (top-right) still shows RUNNING
                            rows. Rendered in the same slot as the working/remote
                            indicators, and never alongside them: it only shows when
                            the local turn is settled and no remote run mirrors.
                            🔴 "Settled" is hasLiveTurn, NOT !isStreaming — the
                            wait-for-background hold keeps the status 'running' after
                            the turn ends, so gating on isStreaming made this row
                            unreachable and left a bare Working… spinner with no
                            explanation (the "agent stopped instead of waiting" bug). */}
                        {!engine.hasLiveTurn && !remoteActive && backgroundRunning.length > 0 && (
                            <BackgroundTasksWait
                                count={backgroundRunning.length}
                                since={Math.min(...backgroundRunning.map((task) => task.startedAtMs))}
                            />
                        )}
                        {/* ⏳ The monitor twin of the row above: the turn ended but
                            a monitor it armed is still running and will wake this
                            conversation on match/timeout. Rendered only when the
                            task row didn't (a task wait already tells the user the
                            chat is busy; the monitor row then names the watch —
                            both CAN show, tasks first). Before this row existed a
                            monitor-only wait showed ONLY the bare "Working…"
                            spinner with no explanation and no way out. */}
                        {!engine.hasLiveTurn && !remoteActive && monitorsRunning.length > 0 && (
                            <MonitorWait label={monitorWaitLabel(monitorsRunning, Date.now())} />
                        )}
                    </div>
                )}
            </div>

            {/* Mid-conversation PR Review switch: the chat already has messages, so the
                blank-state welcome is gone — keep the setup container above the composer
                until a review starts (then the workspace takes the top of the thread). */}
            {!isEmpty && showPrReviewSetup && (
                <PrReviewSetup
                    key={`mid-${activeConversation?.id ?? 'new-pr-review'}`}
                    chat={chat}
                    engine={engine}
                    embedded
                />
            )}

            <QueuedMessages
                messages={engine.queuedMessages}
                onCancel={engine.cancelQueued}
                onSendNow={engine.sendQueuedNow}
                onOpenImage={setLightboxSrc}
            />

            {mlxNoteVisible && (
                <div className="composer-note">
                    {MLX_IMAGE_WARNING} The image is still attached in case Ollama fixes this bug in the future.
                </div>
            )}

            <Composer
                className="code-chat-composer"
                value={input}
                onChange={setInput}
                onSubmit={handleSend}
                canSubmit={canSend}
                placeholder={
                    historyPending
                        ? 'Loading this conversation…'
                        : engine.isActiveAwaiting
                        ? 'Answer to continue…'
                        : isOrchestratorParked
                          ? 'Message the orchestrator while sub-agents work…'
                          : engine.mode === 'pr-review'
                            ? prReviewBatch
                                ? 'Ask about the findings, choose what to post, or ask for a follow-up review…'
                                : 'Message PR Review, or use the setup above…'
                          : remix
                            ? remix.appName
                                ? `Describe how to change ${remix.appName}…`
                                : 'Pick an app to remix first…'
                            : 'Ask the code agent…'
                }
                isStreaming={engine.isStreaming && !isOrchestratorParked}
                onStop={engine.stop}
                chat={chat}
                modelName={engine.modelName}
                onModelChange={engine.setModelName}
                effortLevels={engine.effortLevels}
                thinkLevel={engine.thinkLevel}
                onEffortChange={engine.setThinkLevel}
                mentionsEnabled
                boards={engine.boards}
                attachedBoardIds={engine.attachedBoardIds}
                onAttachBoard={engine.attachBoard}
                onDetachBoard={engine.detachBoard}
                contextFiles={engine.attachedContextFiles}
                onAddContextFiles={engine.attachContextFiles}
                onRemoveContextFile={engine.detachContextFile}
                projectRoot={projectRoot}
                recentProjects={recentProjects}
                attachedProjectRoots={engine.attachedProjectRoots}
                onAttachProject={engine.attachProject}
                onDetachProject={engine.detachProject}
                mode={engine.mode}
                onModeChange={engine.setMode}
                allowedModes={remix ? REMIX_MODES : undefined}
                onCompact={handleCompact}
                boardAttached={engine.attachedBoardIds.length > 0}
                onStartBoardRun={startBoardRun}
                attachments={attachments}
                onAddImages={addImages}
                onRemoveAttachment={removeAttachment}
                onOpenImage={setLightboxSrc}
            />

            <PaneFooter
                engine={engine}
                chat={chat}
                projectRoot={projectRoot}
                recentProjects={recentProjects}
                onOpenProject={onOpenProject}
                onOpenFolder={onOpenFolder}
                worktree={worktree}
                remixLabel={remix ? remix.appName : undefined}
            />

            {confirmEditRevert && (
                <EditRevertModal
                    revert={confirmEditRevert}
                    relativeRoot={activeConversation?.projectRoot ?? projectRoot}
                    onCancel={() => reopenEditFromRevert(confirmEditRevert)}
                    onConfirm={() =>
                        finishEdit(confirmEditRevert.id, confirmEditRevert.text, confirmEditRevert.images)
                    }
                />
            )}

            {confirmBoardRun && (
                <BoardRunModal
                    onCancel={() => setConfirmBoardRun(false)}
                    onStart={() => {
                        setConfirmBoardRun(false);
                        void engine.startBoardRun();
                    }}
                />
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
            {showWorktreeTip && <WorktreeTip onClose={worktree.dismissTip} />}

            {worktree.confirmDelete && (
                <DeleteWorktreeModal
                    worktreePath={worktree.activeWorktreePath}
                    branch={activeConversation?.worktreeBranch}
                    onCancel={worktree.closeConfirmDelete}
                    onDelete={() => {
                        worktree.closeConfirmDelete();
                        void worktree.onDelete();
                    }}
                />
            )}

            {worktree.confirmNewOverLeft && (
                <NewWorktreeOverLeftModal
                    lastWorktreeBranch={worktree.lastWorktreeBranch}
                    onCancel={worktree.closeConfirmNewOverLeft}
                    onCreate={() => void worktree.onConfirmNewOverLeft()}
                />
            )}

            {engine.worktreeConflict && (
                <WorktreeConflictModal
                    branches={engine.worktreeConflict.branches}
                    onResolve={(choice) => void engine.resolveWorktreeConflict(choice)}
                />
            )}
        </section>
    );
});

export default CodeChatPane;
