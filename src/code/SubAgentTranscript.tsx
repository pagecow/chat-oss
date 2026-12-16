/* ──────────────────────────────────────────────────────────────────────────
 * SubAgentTranscript — a read-only live transcript of a sub-agent conversation,
 * shown in the right drawer (the "subagent" tab) when an OrchestratorBar node is
 * selected. Renders the sub-agent's messages — thinking blocks, markdown body,
 * tool-call annotations, and a live "working" indicator — streaming in real time
 * as the sub-agent works, so you can watch it like the main chat without leaving
 * the orchestrator.
 *
 * Deliberately trimmed vs the interactive CodeChatPane transcript: no edit
 * composer, no image lightbox, no plan card, no command-approval buttons — the
 * sub-agent runs autonomously (the orchestrator relays approvals). This is the
 * "watch what's happening" view you described.
 * ──────────────────────────────────────────────────────────────────────── */

import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import type { CodeChatEngine } from './useChat';
import type { ChatMessage } from '../components/ChatPanel';
import type { QueuedMessage } from './codeEngineTypes';
import type { SubagentStatus } from '../lib/orchestratorTools';
import { selectSubagentQueued } from './subagentQueuedSelector';
import { visibleMessages } from './quietTurns';
import { markdownComponents } from './CodeChatPane';
import { expandSectionSigns, remarkSectionSigns } from './pane/sectionSign';
import './SubAgentTranscript.css';

interface SubAgentTranscriptProps {
    engine: CodeChatEngine;
    /** The sub-agent conversation id (engine.selectedSubagentId). */
    subagentId: string;
    /** When true, renders as a compact inline panel inside the OrchestratorBar
     *  (no window-drag header / close button — the bar's node toggle handles
     *  selection). The transcript + working indicator still stream live. */
    inline?: boolean;
}

const modelDisplayName = (model?: string): string => {
    if (!model) return 'sub-agent';
    const base = model.split('/').pop() ?? model;
    return base.length > 28 ? `${base.slice(0, 27)}…` : base;
};

const SubAgentTranscript: React.FC<SubAgentTranscriptProps> = ({ engine, subagentId, inline }) => {
    const sub = useMemo(
        () => engine.conversations.find((entry) => entry.id === subagentId) ?? null,
        // Re-derive whenever the conversations array or the live status changes
        // so a streaming sub-agent updates in real time.
        // eslint-disable-next-line react-hooks/exhaustive-deps
        [engine.conversations, subagentId, engine.runStatusById[subagentId]],
    );

    // 🔴 Hydrate the sub-agent's messages. A sub-agent conversation is NEVER the
    // active one (the orchestrator is), and the engine only auto-loads the active
    // chat — while storage preloads every other conversation as a stub with
    // `messages: []`. So without this the transcript rendered its empty-state
    // ("This sub-agent hasn't produced anything yet.") for every sub-agent after a
    // relaunch, even ones that had finished and written files. ensureConversationLoaded
    // no-ops when already loaded, so selecting a live sub-agent costs nothing.
    useEffect(() => {
        void engine.ensureConversationLoaded(subagentId);
        // engine identity changes every render; key off the id only.
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [subagentId]);

    const threadRef = useRef<HTMLDivElement>(null);
    // Stick to the bottom while the sub-agent is working.
    useEffect(() => {
        if (!threadRef.current) return;
        const el = threadRef.current;
        const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 120;
        if (nearBottom) el.scrollTop = el.scrollHeight;
    });

    const status = engine.runStatusById[subagentId];

    const messages = Array.isArray(sub?.messages) ? sub.messages : [];
    // 🔇 Hidden wake user turns and quiet ⏳ acks never render (quietTurns.ts) —
    // a sub-agent that armed a background task gets the same hidden follow-ups.
    const visible = visibleMessages(messages);
    // 🎼 Messages the orchestrator relayed to this sub-agent via message_subagent
    // while it was still running a turn. They sit in queuedById[subagentId] until
    // the current turn's finally drains them into a real user turn — so they are
    // NOT yet in `messages`. Show them at the bottom of the transcript, clearly
    // marked as pending, so the user can see the orchestrator has queued a note
    // the sub-agent hasn't acted on yet. Once the sub-agent's turn ends, the
    // engine clears this queue and the content appears above as a normal user
    // message (the drain joins all queued items into one user turn). The selector
    // is a pure helper (subagentQueuedSelector.ts) so the "only this sub-agent's
    // queue, and nothing once drained" invariant is unit-tested.
    const queued = selectSubagentQueued(engine.queuedById, subagentId);
    const ref = engine.orchestratorSubagents;
    // Find this sub-agent's ref for the header (task + model) + settled status.
    let taskLabel = sub?.orchestratorTask ?? sub?.title ?? 'Sub-agent';
    let modelLabel = sub?.orchestratorModel ?? sub?.model ?? '';
    let branchLabel: string | null = sub?.worktreeBranch ?? null;
    // 🔴 The ref's status is stamped to 'stopped' synchronously by stopSubagent,
    // while runStatusById may lag (cleared in the turn's finally). If the ref
    // says 'stopped' but runStatusById still says 'running', the sub-agent WAS
    // stopped — show the stopped marker, not "Working…".
    // 🔴 That preference is only safe because the marker is NOT sticky: the other
    // half of this invariant lives in useChat's runTurn, which revives any
    // terminal registry entry back to 'running' at turn start
    // (`reviveSubagentRegistry`, subagentRevive.ts). Without it a re-messaged or
    // resumed sub-agent read 'stopped' forever, so this component rendered
    // "⏹ Stopped" and suppressed the spinner for a sub-agent that was actively
    // working. Don't "fix" a stale marker by trusting runStatusById here — fix it
    // at the turn-start stamp, or the stop-lag bug comes straight back.
    let refStatus: SubagentStatus | null = null;
    // 🎼 Cut off by a web-view restart / app close (turn/reloadRecovery.ts): the marker
    // below says so, instead of the "Stopped" a user's Stop button would have left.
    let refInterrupted = false;
    for (const list of Object.values(ref)) {
        const found = list.find((entry) => entry.id === subagentId);
        if (found) {
            taskLabel = found.task;
            modelLabel = found.model || modelLabel;
            branchLabel = branchLabel ?? (found.branch ?? null);
            refStatus = found.status;
            refInterrupted = found.interrupted === true;
            break;
        }
    }

    const stopped = refStatus === 'stopped';
    // A stopped sub-agent is NOT running, even if runStatusById lags.
    const running = status === 'running' && !stopped;
    const awaiting = status === 'awaiting' && !stopped;

    return (
        <div className={`subagent-transcript ${inline ? 'subagent-transcript--inline' : ''}`}>
            <div className="subagent-head" data-tauri-drag-region={undefined}>
                <div className="subagent-head-info">
                    <span className="subagent-head-task" title={taskLabel}>{taskLabel}</span>
                    <span className="subagent-head-meta">
                        {branchLabel && <span className="subagent-head-branch" title={branchLabel}>🌿 {branchLabel}</span>}
                        <span className="subagent-head-model">{modelDisplayName(modelLabel)}</span>
                    </span>
                </div>
                {/* 🔴 Shown in BOTH variants. This was gated on `!inline` on the theory
                    that re-clicking the OrchestratorBar node was enough to close the
                    inline panel — but that toggle is undiscoverable, and once the panel
                    opens it shrinks the node list, so the very node you would click to
                    dismiss can be scrolled out of view. An explicit X is the only
                    affordance that is always visible and always means "close". */}
                <button
                    type="button"
                    className="subagent-head-close"
                    onClick={() => engine.setSelectedSubagentId(null)}
                    title="Close sub-agent view"
                    aria-label="Close sub-agent view"
                >
                    ✕
                </button>
            </div>
            <div className="subagent-thread" ref={threadRef}>
                {/* Distinguish "still hydrating from SQLite" from "genuinely produced
                    nothing" — claiming the latter while the former was true is what the
                    old empty-state did on every relaunch. */}
                {visible.length === 0 && !running && (
                    <div className="subagent-empty">
                        {sub && sub.messagesLoaded === false
                            ? 'Loading transcript…'
                            : "This sub-agent hasn't produced anything yet."}
                    </div>
                )}
                {visible.map((message, index) => (
                    <SubMessage
                        key={message.id}
                        message={message}
                        streaming={running && index === visible.length - 1}
                    />
                ))}
                {/* Live "working" indicator — same shimmer primitive as the main chat.
                    🔴 Suppressed when the sub-agent ref says 'stopped' (running is
                    false in that case), so a stopped sub-agent never shows "Working…". */}
                {running && (
                    <div className="subagent-working">
                        <span className="plan-spinner" aria-hidden="true">
                            <svg width="13" height="13" viewBox="0 0 16 16" fill="none">
                                <circle cx="8" cy="8" r="6" stroke="currentColor" strokeWidth="1.6" strokeOpacity="0.25" />
                                <path d="M8 2a6 6 0 0 1 6 6" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
                            </svg>
                        </span>
                        <span className="shimmer">Working…</span>
                    </div>
                )}
                {/* 🔴 Stopped marker — shown when the sub-agent ref says 'stopped',
                    regardless of whether runStatusById has cleared yet. This makes
                    the stop visible in the transcript immediately, not "Working…". */}
                {stopped && !running && (
                    <div className="subagent-stopped">
                        <span className="subagent-stopped-icon" aria-hidden="true">{refInterrupted ? '⏸' : '⏹'}</span>
                        <span>{refInterrupted ? 'Interrupted — cut off when the window reloaded; its work is intact' : 'Stopped'}</span>
                    </div>
                )}
                {awaiting && (
                    <div className="subagent-awaiting">
                        Awaiting a decision — the orchestrator will relay your answer.
                    </div>
                )}
                {/* 🎼 Queued messages — relayed by the orchestrator via
                    message_subagent while this sub-agent is still mid-turn. They
                    are NOT yet part of the transcript above (they drain into a real
                    user turn once the current turn ends), so surface them here as
                    clearly-pending cards at the bottom. Read-only: the sub-agent
                    runs autonomously, so there's no cancel/send-now affordance —
                    just a marker that the message is waiting. */}
                {queued.length > 0 && (
                    <div className="subagent-queued" aria-label="Queued messages">
                        {queued.map((message) => (
                            <SubQueuedMessage key={message.id} message={message} />
                        ))}
                    </div>
                )}
            </div>
        </div>
    );
};

// ── A single message in the sub-agent transcript (read-only). ──────────────

// 🎼 A QUEUED message — one the orchestrator relayed via message_subagent while
// the sub-agent was still mid-turn. It is NOT yet a real transcript entry (it
// drains into a user turn once the current turn ends), so it gets a distinct,
// muted, dashed-border card with an explicit "pending" marker instead of the
// solid user-prompt bubble. Read-only: the sub-agent is autonomous, so unlike
// the main chat's .code-queued strip there is no cancel / send-now button —
// only a visual "this is waiting" indicator.
const SubQueuedMessage: React.FC<{ message: QueuedMessage }> = ({ message }) => (
    <article className="msg subagent-queued-item">
        <div className="subagent-queued-tag">Queued</div>
        <div className="subagent-queued-text">{message.content}</div>
        <div className="subagent-queued-hint">
            Will be processed when the sub-agent finishes its current work.
        </div>
    </article>
);

/**
 * The collapsed user prompt clamps to a few lines so a long initial instruction
 * (a long task block an orchestrator hands a sub-agent) doesn't crowd the whole
 * transcript. A measured fade + "Show more / Show less" toggle let the user
 * click to read the full text — the OLD behaviour hard-cut the bubble at the
 * global 3-line cap with no indicator and no way to expand, so the user could
 * only ever see the first couple of lines.
 */
const SubUserPrompt: React.FC<{ message: ChatMessage }> = ({ message }) => {
    const text = message.content ?? '';
    const textRef = useRef<HTMLDivElement>(null);
    const [overflows, setOverflows] = useState(false);
    const [expanded, setExpanded] = useState(false);

    // Measure once the content is painted: flag the bubble as overflowing the
    // line cap so we know to render the fade + toggle. Re-runs when the text
    // changes (a freshly-spawned sub-agent streams its first message in).
    //
    // 🔴 This only works because the cap is UNCONDITIONAL on the base
    // .subagent-prompt-text rule (max-height + overflow:hidden, ~5 lines): with
    // nothing constraining clientHeight, scrollHeight === clientHeight and
    // overflow is never detected — which was the old bug (the clamp, fade and
    // "Show more" toggle simply never appeared). We skip the measurement while
    // expanded (max-height:none there would read as "no overflow" and drop the
    // toggle) — the cap is reapplied on collapse, so the flag stays accurate.
    useLayoutEffect(() => {
        if (expanded) return;
        const el = textRef.current;
        if (!el) return;
        setOverflows(el.scrollHeight > el.clientHeight + 1);
    }, [text, expanded]);

    return (
        <article className="msg user">
            <div
                ref={textRef}
                className={`subagent-prompt-text ${overflows && !expanded ? 'is-clamped' : ''} ${expanded ? 'is-expanded' : ''}`}
                onClick={overflows ? () => setExpanded((v) => !v) : undefined}
                role={overflows ? 'button' : undefined}
                tabIndex={overflows ? 0 : undefined}
                onKeyDown={
                    overflows
                        ? (event) => {
                              if (event.key === 'Enter' || event.key === ' ') {
                                  event.preventDefault();
                                  setExpanded((v) => !v);
                              }
                          }
                        : undefined
                }
                title={overflows ? (expanded ? 'Click to collapse' : 'Click to expand') : undefined}
            >
                {text}
            </div>
            {overflows && (
                <button
                    type="button"
                    className="subagent-prompt-toggle"
                    onClick={() => setExpanded((v) => !v)}
                    aria-expanded={expanded}
                >
                    {expanded ? 'Show less' : 'Show more'}
                </button>
            )}
        </article>
    );
};

const SubMessage: React.FC<{ message: ChatMessage; streaming: boolean }> = ({ message, streaming }) => {
    if (message.role === 'user') {
        return <SubUserPrompt message={message} />;
    }
    const hasContent = Boolean((message.content ?? '').trim());
    return (
        <article className={`msg assistant${message.wakeContinuation ? ' wake' : ''}`}>
            <div className="msg-role">
                {modelDisplayName(message.model)}
                {message.wakeContinuation && <span className="msg-wake-tag">Background work</span>}
            </div>
            {message.notice && <div className="msg-notice">{message.notice}</div>}
            {message.thinking && (
                <details className="thinking-block">
                    <summary>Thinking{message.thinkingMs ? ` · ${Math.round(message.thinkingMs / 1000)}s` : ''}</summary>
                    <div className="thinking-body">{expandSectionSigns(message.thinking)}</div>
                </details>
            )}
            {hasContent && (
                <div className="msg-body">
                    <ReactMarkdown remarkPlugins={[remarkGfm, remarkSectionSigns]} components={markdownComponents}>
                        {message.content}
                    </ReactMarkdown>
                </div>
            )}
            {!hasContent && streaming && <div className="msg-body subagent-typing">…</div>}
        </article>
    );
};

export default SubAgentTranscript;