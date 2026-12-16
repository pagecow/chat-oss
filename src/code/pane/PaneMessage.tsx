import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import ReactMarkdown, { type Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import MessageQuestion from '../../components/MessageQuestion';
import type { ChatMessage } from '../../components/ChatPanel';
import { copyToClipboard } from '../../lib/clipboard';
import { modelDisplayName } from '../../lib/apiKeys';
import type { Attachment } from '../../lib/images';
import { linkifyToolLines, pathFromFileHref, splitCommandSegments, type ContentSegment } from '../../lib/fileLinks';
import { isInEditComposerPopover } from '../../components/EditComposerPopoverPortal';
import type { KanbanChatProps } from '../../kanban/KanbanSection';
import type { CodeChatEngine } from '../codeEngineTypes';
import { pickWorkingLabel } from '../turn/resumePhase';
import { isInvisibleMessage } from '../quietTurns';
import Composer from './Composer';
import SubagentSpawnCard from './SubagentSpawnCard';
import InterruptedBatchCard from './InterruptedBatchCard';
import TerminalSpawnCard from './TerminalSpawnCard';
import { CommandApproval, ModeBlockNotice, PrReviewApproval, PublishApproval, StorePublishApproval } from './MessageApprovals';
import { CheckIcon, ClipboardIcon, PlanIcon } from './icons';
import { ExternalLink, markdownComponents } from './markdown';
import { keepFileLinks } from './fileLinkUrl';
import { remarkSectionSigns } from './sectionSign';
import { CommandRow, PaneThinking, PlanChecklist, ToolRunning, TurnSummary, WorkingIndicator } from './messageParts';

interface PaneMessageProps {
    message: ChatMessage;
    streaming: boolean;
    canEdit: boolean;
    editing: boolean;
    chat: KanbanChatProps;
    editText: string;
    editAttachments: Attachment[];
    onEditText: (text: string) => void;
    onAddEditImages: (files: File[]) => void;
    onRemoveEditAttachment: (id: string) => void;
    onSubmitEdit: () => void;
    onCancelEdit: () => void;
    onStartEdit: (id: string, content: string, images: string[]) => void;
    onPreview: (content: string, images?: string[]) => void;
    engine: CodeChatEngine;
    onAnswer?: (answer: string) => void;
    projectName?: string | null;
    onRevisePlan?: () => void;
    onOpenImage?: (src: string) => void;
    onOpenPlanPanel?: () => void;
    // Click a file path in a "⚙ read_file — read `path`" tool line → open it in
    // the right-side editor.
    onOpenFile?: (path: string) => void;
    // 🔎 A parallel PR Review lane: its mode-block banner offers no "switch to Agent and
    // re-run" — a review lane must never turn into an editing agent on the user's project.
    reviewLane?: boolean;
}

// Custom memo comparator for PaneMessage: only re-render when a prop that
// actually affects the rendered output changes. The `engine` and `chat` props
// are fresh object references every render (the engine return is a plain object
// literal, chat is a useMemo that changes when its deps change), so a default
// shallow compare would re-render every message on every keystroke. Instead we
// compare only the props that matter for what's painted:
//   - message (reference identity — only changes when the message is patched)
//   - streaming / editing / canEdit (booleans)
//   - editText / editAttachments (edit-mode state)
// The engine/chat callbacks (onStartEdit, onSubmitEdit, engine.approvePlan,
// etc.) are useCallback-stable, so even if we DID shallow-compare them they'd
// match. We skip engine/chat/projectName/onOpenPlanPanel/onOpenFile because
// their identity may change without affecting the rendered message.
const PaneMessage: React.FC<PaneMessageProps> = React.memo(
    ({
        message,
        streaming,
        canEdit,
        editing,
        chat,
        editText,
        editAttachments,
        onEditText,
        onAddEditImages,
        onRemoveEditAttachment,
        onSubmitEdit,
        onCancelEdit,
        onStartEdit,
        onPreview,
        engine,
        onAnswer,
        projectName,
        onRevisePlan,
        onOpenImage,
        onOpenPlanPanel,
        onOpenFile,
        reviewLane,
    }) => {
        const [copied, setCopied] = useState(false);
        const [bubbleOverflows, setBubbleOverflows] = useState(false);
        const [planBodyOverflows, setPlanBodyOverflows] = useState(false);
        const editWrapRef = useRef<HTMLDivElement>(null);
        const textRef = useRef<HTMLDivElement>(null);
        const planBodyRef = useRef<HTMLDivElement>(null);

        useEffect(() => {
            if (!editing) return;
            const onPointerDown = (event: MouseEvent) => {
                // Portaled edit popovers live under document.body — a click on an
                // option is INSIDE the edit, not a cancel.
                if (isInEditComposerPopover(event.target)) return;
                if (editWrapRef.current && !editWrapRef.current.contains(event.target as Node)) onCancelEdit();
            };
            document.addEventListener('mousedown', onPointerDown);
            return () => document.removeEventListener('mousedown', onPointerDown);
        }, [editing, onCancelEdit]);

        // Fade the collapsed user bubble only when its text exceeds the line cap (mirrors
        // the Chat section): a long pasted message clamps with a fade instead of a wall of
        // text — clicking the bubble opens the edit composer to read/edit it in full.
        useLayoutEffect(() => {
            const element = textRef.current;
            if (!element) return;
            setBubbleOverflows(element.scrollHeight > element.clientHeight + 1);
        }, [message.content, editing]);

        // Same clamp-detection pattern for the inline plan card: a long plan gets a fade +
        // "View full plan" link to the drawer's Plan tab instead of dominating the
        // scrolling transcript. Re-measures as the plan streams in.
        useLayoutEffect(() => {
            const element = planBodyRef.current;
            if (!element) return;
            setPlanBodyOverflows(element.scrollHeight > element.clientHeight + 1);
        }, [message.content, message.isPlan]);

        // 🔴 Hooks must run on EVERY render, so these assistant-body memos live
        // ABOVE the user-message early return — a hook below a conditional return
        // crashes the whole app with "Rendered fewer hooks than expected" the
        // moment one instance switches branches (this exact pattern in
        // BranchPicker black-screened the app whenever a non-git folder was open).
        // File paths in "⚙ read_file — read `path`" tool lines become clickable
        // links that open the file in the right-side editor (chatoss-file:// →
        // onOpenFile).
        const fileLinkComponents = useMemo<Components>(
            () => ({
                ...markdownComponents,
                a: ({ href, children, ...props }) => {
                    const file = href ? pathFromFileHref(href) : null;
                    if (file && onOpenFile) {
                        return (
                            <a
                                href={href}
                                {...props}
                                onClick={(event) => {
                                    event.preventDefault();
                                    onOpenFile(file);
                                }}
                            >
                                {children}
                            </a>
                        );
                    }
                    return <ExternalLink href={href} {...props}>{children}</ExternalLink>;
                },
            }),
            [onOpenFile],
        );
        const linkifiedContent = useMemo(
            () => (onOpenFile ? linkifyToolLines(message.content ?? '') : (message.content ?? '')),
            [message.content, onOpenFile],
        );

        // Split out run_command lines so they render as terminal-style chips instead
        // of plain "⚙ `run_command` …" text. Other tool lines (read_file/edit_file/…)
        // stay in the text segments and go through linkifyToolLines → clickable paths.
        const segments = useMemo<ContentSegment[]>(
            () => splitCommandSegments(message.content ?? ''),
            [message.content],
        );

        // 🔇 Defense in depth: the pane's turn grouping already skips hidden
        // wakes and quiet ⏳ acks, but a message that reaches this component
        // anyway must not paint (hooks above must run unconditionally, so the
        // guard lives here, below every hook).
        if (isInvisibleMessage(message)) return null;

        if (message.role === 'user') {
            if (editing) {
                return (
                    <article className="msg user editing">
                        <div ref={editWrapRef}>
                            {/* Full-parity edit composer: the mode pill and the +/@ context
                                picker (boards / files) work here exactly like the main
                                composer — mode and attachments are conversation-level, so
                                they use the same engine handlers. */}
                            <Composer
                                className="code-chat-edit"
                                value={editText}
                                onChange={onEditText}
                                onSubmit={onSubmitEdit}
                                canSubmit={editText.trim().length > 0 || editAttachments.length > 0}
                                placeholder="Your message…"
                                autoFocus
                                onEscape={onCancelEdit}
                                attachments={editAttachments}
                                onAddImages={onAddEditImages}
                                onRemoveAttachment={onRemoveEditAttachment}
                                onOpenImage={onOpenImage}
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
                                projectRoot={null}
                                recentProjects={[]}
                                mode={engine.mode}
                                onModeChange={engine.setMode}
                            />
                        </div>
                    </article>
                );
            }
            const imagesEl =
                message.images && message.images.length > 0 ? (
                    <div className="msg-images">
                        {message.images.map((src, index) => (
                            <img
                                key={index}
                                src={src}
                                alt=""
                                className="msg-image"
                                title="View full screen"
                                onClick={(event) => {
                                    event.stopPropagation();
                                    onOpenImage?.(src);
                                }}
                            />
                        ))}
                    </div>
                ) : null;

            return (
                <article className="msg user">
                    <div
                        className="msg-bubble"
                        role="button"
                        tabIndex={0}
                        title={canEdit ? 'Click to edit & resend' : 'Click to view'}
                        onClick={() => {
                            if (canEdit) onStartEdit(message.id, message.content, message.images ?? []);
                            else onPreview(message.content, message.images ?? []);
                        }}
                        onKeyDown={(event) => {
                            if (event.key === 'Enter' || event.key === ' ') {
                                event.preventDefault();
                                if (canEdit) onStartEdit(message.id, message.content, message.images ?? []);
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
                </article>
            );
        }

        const hasContent = message.content.length > 0;
        const isPlan = !!message.isPlan;
        const planStatus = message.planStatus ?? 'pending';

        const copy = async () => {
            if (await copyToClipboard(message.content)) {
                setCopied(true);
                window.setTimeout(() => setCopied(false), 1600);
            }
        };

        // The persistent "working" indicator below stands in for the old typing dots while
        // the turn is active, so the body is just the (possibly empty) reply.
        const hasCommands = segments.some((seg) => seg.kind === 'run-command');

        const body = hasContent ? (
            hasCommands ? (
                <>
                    {segments.map((seg, index) =>
                        seg.kind === 'run-command' ? (
                            <CommandRow
                                key={`cmd-${index}`}
                                command={seg.command}
                                outcome={seg.outcome}
                                raw={seg.raw}
                            />
                        ) : (
                            <ReactMarkdown
                                key={`txt-${index}`}
                                remarkPlugins={[remarkGfm, remarkSectionSigns]}
                                components={fileLinkComponents}
                                urlTransform={keepFileLinks}
                            >
                                {linkifyToolLines(seg.text)}
                            </ReactMarkdown>
                        ),
                    )}
                </>
            ) : (
                <ReactMarkdown
                    remarkPlugins={[remarkGfm, remarkSectionSigns]}
                    components={fileLinkComponents}
                    urlTransform={keepFileLinks}
                >
                    {linkifiedContent}
                </ReactMarkdown>
            )
        ) : null;

        return (
            <article className={`msg assistant${message.wakeContinuation ? ' wake' : ''}`}>
                <div className="msg-role">
                    {modelDisplayName(message.model)}
                    {/* 🔇 A wake continuation is the agent acting on a finished
                        background task / monitor — the SAME conversation, not a
                        new one. The badge is what keeps a resumed turn from
                        reading as a second conversation above the user's input. */}
                    {message.prReviewSynthesisRound !== undefined ? (
                        <span className="msg-wake-tag">Unified review</span>
                    ) : (
                        message.wakeContinuation && <span className="msg-wake-tag">Background work</span>
                    )}
                </div>
                {message.notice && <div className="msg-notice">{message.notice}</div>}
                {/* 🎼 Sub-agents cut off by a web-view restart / app close that the engine did not
                    restart by itself: a Resume card on the orchestrator's notice, instead of the
                    orchestrator idling in silence until the user asks "did you finish?". */}
                {message.interruptedBatch && engine.activeConversationId && (
                    <InterruptedBatchCard
                        batch={message.interruptedBatch}
                        orchestratorId={engine.activeConversationId}
                        messageId={message.id}
                        engine={engine}
                    />
                )}
                {message.thinking && (
                    <PaneThinking text={message.thinking} durationMs={message.thinkingMs} live={streaming && !hasContent} />
                )}

                {isPlan ? (
                    <div className={`code-plan-card is-${planStatus}`}>
                        <div className="code-plan-head">
                            <PlanIcon />
                            <span className="code-plan-title">Implementation plan</span>
                            {planStatus === 'approved' && <span className="code-plan-tag">Approved</span>}
                            {planStatus === 'dismissed' && <span className="code-plan-tag muted">Dismissed</span>}
                            {planStatus === 'superseded' && (
                                <span className="code-plan-tag muted">Superseded — revised plan below</span>
                            )}
                            {planBodyOverflows && onOpenPlanPanel && (
                                <button type="button" className="code-plan-viewfull" onClick={onOpenPlanPanel}>
                                    View full plan ↗
                                </button>
                            )}
                        </div>
                        <div
                            ref={planBodyRef}
                            className={`code-plan-body msg-body ${planBodyOverflows ? 'is-clamped' : ''}`}
                            onClick={planBodyOverflows ? onOpenPlanPanel : undefined}
                            role={planBodyOverflows && onOpenPlanPanel ? 'button' : undefined}
                            tabIndex={planBodyOverflows && onOpenPlanPanel ? 0 : undefined}
                        >
                            {body}
                        </div>
                        {!streaming && planStatus === 'pending' && (
                            <div className="code-plan-actions">
                                <button
                                    type="button"
                                    className="code-plan-btn primary"
                                    onClick={() => engine.approvePlan(message.id)}
                                >
                                    Approve &amp; build
                                </button>
                                <button
                                    type="button"
                                    className="code-plan-btn auto"
                                    onClick={() => engine.approvePlanAuto(message.id)}
                                    title="Build this plan in Auto mode — the agent runs autonomously with no per-command approval pauses"
                                >
                                    Auto
                                </button>
                                <button type="button" className="code-plan-btn" onClick={() => onRevisePlan?.()}>
                                    Revise
                                </button>
                                <button
                                    type="button"
                                    className="code-plan-btn ghost"
                                    onClick={() => engine.dismissPlan(message.id)}
                                >
                                    Dismiss
                                </button>
                            </div>
                        )}
                        {planStatus === 'approved' && (
                            <div className="code-plan-foot">▸ Building this plan in Agent mode…</div>
                        )}
                    </div>
                ) : (
                    <div className="msg-body">{body}</div>
                )}

                {/* Self-reported progress checklist (update_plan) — live during a multi-step
                    Agent-mode turn. Distinct from the Plan-MODE card above: this is the
                    model's own running commentary on a task it's actively executing. */}
                {message.plan && message.plan.steps.length > 0 && <PlanChecklist plan={message.plan} active={streaming} />}

                {/* Per-tool-call live status — the tool actually executing right now, e.g.
                    "run_command: npm test". Cleared the instant it resolves; the after-the-
                    fact "⚙ tool — result" line in `content` is the permanent record. */}
                {streaming && message.runningTool && (
                    <ToolRunning name={message.runningTool.name} detail={message.runningTool.detail} />
                )}

                {/* Persistent "Working…" indicator for the whole active turn (thinking + tool
                    runs + re-streaming). Gated on this being the streaming message; it hides
                    when the turn ends or pauses for input (status flips off 'running'). In
                    Plan mode it says so — and after a Revise it explicitly reads "revised
                    plan" so the user knows a new plan is coming (not a stuck turn). */}
                {streaming && (
                    <WorkingIndicator
                        label={
                            // 🔇 A wake continuation is the agent resuming
                            // background work in THIS conversation — label it
                            // so, never a bare "Working…" that reads as a
                            // second conversation running on its own.
                            message.wakeContinuation
                                ? 'Background work…'
                                : // 🎼 ONE indicator for the whole orchestrator wait.
                                  // pickWorkingLabel (turn/resumePhase.ts) resolves the two
                                  // sequential sources — "Waiting for N sub-agents…" while
                                  // they run, then the resume PHASE (probing → merging →
                                  // verifying → reviewing) for the minutes of git + test
                                  // work that used to show only a bare "Working…" and read
                                  // as a hang. It also scopes both to their own
                                  // orchestrator, so neither leaks into another chat.
                                  pickWorkingLabel({
                                      activeConversationId: engine.activeConversationId,
                                      waitingForSubagents: engine.waitingForSubagents,
                                      resumePhase: engine.resumePhase,
                                  }) ??
                                  (engine.mode === 'plan'
                                      ? engine.activeConversation?.messages.some(
                                            (entry) => entry.isPlan && entry.id !== message.id,
                                        )
                                            ? 'Working on a revised plan…'
                                            : 'Planning…'
                                      : undefined)
                        }
                        startTime={message.turnLive?.start ?? message.timestamp}
                        toolCalls={message.turnLive?.tools ?? 0}
                        sessionTokens={message.turnLive?.tokens ?? 0}
                        sessionTokensEstimated={message.turnLive?.tokensEstimated}
                    />
                )}

                {/* The paused-turn cards: only one pending state is ever active at a time.
                    🎼 The sub-agent spawn card is the Orchestrate model+effort picker, shown
                    when the orchestrator calls spawn_subagent; Confirm spawns it, Cancel
                    aborts. */}
                {message.pendingSubagentSpawn ? (
                    <SubagentSpawnCard spawn={message.pendingSubagentSpawn} chat={chat} engine={engine} />
                ) : message.pendingTerminalSpawn ? (
                    /* 🚀 The Launch equivalent: one row per terminal agent, each with its
                       own coding CLI + model + effort. Start launches the batch, Cancel
                       stops the turn. */
                    <TerminalSpawnCard spawn={message.pendingTerminalSpawn} chat={chat} engine={engine} />
                ) : message.pendingPrReview ? (
                    /* 🔎 PR Review's exact-text approval card. It wins over the generic
                       question block below — the engine pauses through ask_question's
                       machinery (so `pendingQuestion` is set too), and the chips here are
                       the engine's own answers to it. */
                    <PrReviewApproval card={message.pendingPrReview} onAnswer={onAnswer} />
                ) : message.pendingStorePublish ? (
                    <StorePublishApproval
                        name={message.pendingStorePublish.name}
                        category={message.pendingStorePublish.category}
                        repoUrl={message.pendingStorePublish.repoUrl}
                        projectName={projectName}
                        onAnswer={onAnswer}
                    />
                ) : message.pendingPublish ? (
                    <PublishApproval
                        folder={message.pendingPublish.folder}
                        projectName={projectName}
                        onAnswer={onAnswer}
                    />
                ) : message.pendingCommand ? (
                    <CommandApproval
                        command={message.pendingCommand}
                        risk={message.pendingCommandRisk}
                        projectName={projectName}
                        allowedPatterns={engine.allowedCommands}
                        hideAllow={engine.mode === 'pr-review'}
                        onAnswer={onAnswer}
                    />
                ) : (
                    message.pendingQuestion && (
                        <MessageQuestion
                            messageId={message.id}
                            pendingQuestion={message.pendingQuestion}
                            questionOptions={message.questionOptions}
                            onAnswer={onAnswer}
                        />
                    )
                )}

                {/* Read-only (Plan/Ask) mode tried to act — offer a one-click switch to Agent.
                    Hidden when this message is also a Plan card: the card's own "Approve &
                    build" switches to Agent, so showing both would duplicate the affordance. */}
                {message.modeBlocked && !streaming && !isPlan && (
                    <ModeBlockNotice
                        mode={message.modeBlocked}
                        onRetry={reviewLane ? undefined : (mode) => engine.retryInMode(message.id, mode)}
                        onDismiss={() => engine.dismissModeBlock(message.id)}
                    />
                )}

                {hasContent && !streaming && !isPlan && (
                    <div className="msg-actions">
                        <button
                            type="button"
                            className={`msg-action ${copied ? 'copied' : ''}`}
                            onClick={copy}
                            title="Copy response"
                            aria-label={copied ? 'Copied' : 'Copy response'}
                        >
                            {copied ? <CheckIcon /> : <ClipboardIcon />}
                            <span>{copied ? 'Copied' : 'Copy'}</span>
                        </button>
                    </div>
                )}

                {/* Always-visible end-of-turn recap — NOT inside .msg-actions, which is
                    opacity:0 until hover; this should stay legible without hovering. */}
                {message.turnSummary && !streaming && <TurnSummary summary={message.turnSummary} />}
            </article>
        );
    },
    (prevProps, nextProps) => {
        // Only re-render when a prop that actually affects painted output changed.
        // Skips engine/chat/object-ref props that churn every render — EXCEPT
        // `engine.mode` and `engine.modelName`, primitive string unions the edit
        // composer's mode pill and model selector render. The engine object itself
        // is a fresh literal each render, so we can't shallow-compare it (it'd
        // re-render every keystroke), but `mode` and `modelName` are stable
        // primitives: comparing them by value is safe. Without this, the edit
        // composer's ModeSelector stays stale when the user switches mode
        // elsewhere (e.g. the bottom composer's pill) until a keystroke bumps
        // editText and finally forces a re-render. The main bottom Composer
        // doesn't have this problem — it receives `mode` and `modelName` as
        // direct props under a default shallow memo compare.
        return (
            prevProps.message === nextProps.message &&
            prevProps.streaming === nextProps.streaming &&
            prevProps.editing === nextProps.editing &&
            prevProps.canEdit === nextProps.canEdit &&
            prevProps.editText === nextProps.editText &&
            prevProps.editAttachments === nextProps.editAttachments &&
            prevProps.projectName === nextProps.projectName &&
            prevProps.reviewLane === nextProps.reviewLane &&
            prevProps.engine.mode === nextProps.engine.mode &&
            prevProps.engine.modelName === nextProps.engine.modelName
        );
    },
);

export default PaneMessage;
