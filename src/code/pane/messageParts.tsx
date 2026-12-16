import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { formatTokenCount } from '../../lib/context';
import type { ChatMessage, MessagePlan } from '../../components/ChatPanel';
import { formatDuration, formatLiveClock } from './format';
import { markdownComponents } from './markdown';
import { remarkSectionSigns } from './sectionSign';

// The small presentational pieces one transcript message is built from: the
// collapsible thinking trace, the self-reported plan checklist, live/finished
// tool rows, the end-of-turn recap, and the whole-turn "Working…" indicator.

export const PaneThinking: React.FC<{ text: string; durationMs?: number; live: boolean }> = ({
    text,
    durationMs,
    live,
}) => {
    // 🔴 Mount CLOSED unless the trace is live. It used to mount OPEN and only fold in the
    // effect below, so every historic message of a long chat pushed its WHOLE reasoning trace
    // (often tens of KB) through the markdown parser, painted it, then threw it away a frame
    // later — the single biggest line item when a long chat opened, and a layout shift above
    // the viewport for every message mounted while scrolling up (see lib/useTranscriptWindow).
    const [open, setOpen] = useState(live);
    const bodyRef = useRef<HTMLDivElement>(null);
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
                    <ReactMarkdown remarkPlugins={[remarkGfm, remarkSectionSigns]} components={markdownComponents}>
                        {text}
                    </ReactMarkdown>
                </div>
            )}
        </div>
    );
};

// Per-step glyph: a hollow dot while pending, a spinner while running, a check when
// done, a cross on error. Local copy of Kanban's PlanStepIcon (KanbanChatPane.tsx) —
// small-presentational-component duplication is this codebase's convention (see
// Lightbox) rather than a cross-section `kanban/` → `code/` import.
const PlanStepIcon: React.FC<{ status: MessagePlan['steps'][number]['status']; active?: boolean }> = ({
    status,
    active = true,
}) => {
    if (status === 'done') {
        return (
            <svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                <path d="M3.5 8.5 6.5 11.5 12.5 5" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
        );
    }
    if (status === 'error') {
        return (
            <svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                <path d="M4.5 4.5 11.5 11.5M11.5 4.5 4.5 11.5" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" />
            </svg>
        );
    }
    if (status === 'running') {
        // The spin animation only while the TURN is live — a step the model left
        // "in_progress" when the turn ended (finished, stopped, or errored) renders
        // as the same started-but-unfinished arc, static. It used to spin forever.
        return (
            <svg className={active ? 'plan-spinner' : undefined} width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                <circle cx="8" cy="8" r="6" stroke="currentColor" strokeWidth="2" opacity="0.25" />
                <path d="M8 2a6 6 0 0 1 6 6" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
            </svg>
        );
    }
    return (
        <svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true">
            <circle cx="8" cy="8" r="5" stroke="currentColor" strokeWidth="1.5" opacity="0.5" />
        </svg>
    );
};

// The Code agent's self-reported to-do list (update_plan), ticked off live as it
// reports each step's status. Local copy of Kanban's PlanChecklist. `active` =
// the owning turn is still running (same flag as WorkingIndicator).
export const PlanChecklist: React.FC<{ plan: MessagePlan; active?: boolean }> = ({ plan, active }) => (
    <div className="plan-checklist">
        <div className="plan-title">{plan.title || 'Plan'}</div>
        <ul className="plan-steps">
            {plan.steps.map((step, index) => (
                <li key={index} className={`plan-step is-${step.status}`}>
                    <span className="plan-step-icon" aria-hidden="true">
                        <PlanStepIcon status={step.status} active={active} />
                    </span>
                    <span className="plan-step-label">{step.label}</span>
                </li>
            ))}
        </ul>
    </div>
);

// Per-tool-call live status: shows while a tool is actually executing (run_command,
// read/write/edit/search), distinct from the after-the-fact "⚙ tool — result" line
// already in `content`. Reuses the same spinner as WorkingIndicator/PlanStepIcon.
// run_command gets the same terminal-style block as the finished CommandRow
// (an "⚙ run_command" header + a "$"-prompt terminal container) so a shell
// command reads as a shell command even while it is still running — not as a
// plain "run_command: <command>" wall of text. Other tools keep the plain row.
export const ToolRunning: React.FC<{ name: string; detail?: string }> = ({ name, detail }) => (
    <div className="code-tool-running" role="status" aria-live="polite">
        <svg className="plan-spinner" width="12" height="12" viewBox="0 0 16 16" fill="none" aria-hidden="true">
            <circle cx="8" cy="8" r="6" stroke="currentColor" strokeWidth="2" opacity="0.25" />
            <path d="M8 2a6 6 0 0 1 6 6" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
        </svg>
        {name === 'run_command' && detail ? (
            <div className="code-cmd code-cmd-live">
                <div className="code-cmd-head">
                    <span className="code-cmd-glyph" aria-hidden="true">⚙</span>
                    <span className="code-cmd-name">run_command</span>
                </div>
                <div className="code-cmd-term" title={detail}>
                    <span className="code-cmd-prompt" aria-hidden="true">$</span>
                    <code className="code-cmd-text">{detail}</code>
                </div>
            </div>
        ) : (
            <code>
                {name}
                {detail ? `: ${detail}` : ''}
            </code>
        )}
    </div>
);

// A finished run_command, rendered as a terminal-style block instead of a plain
// "⚙ `run_command` …" sentence. Layout the user asked for (and what reads as a
// shell invocation): the tool name is its own small header line, and BELOW it a
// terminal container — "$" prompt + the command in mono, wrapping (a long or
// multi-line/heredoc command keeps its line breaks) — with the colored outcome
// badge in the header. The full output went to the model only, so the block
// surfaces command + status.
export const CommandRow: React.FC<{ command: string | null; outcome: string; raw: string }> = ({
    command,
    outcome,
    raw,
}) => {
    const ok = outcome.startsWith('exit 0');
    const cancelled = outcome.startsWith('cancelled');
    const declined = outcome.startsWith('declined');
    const failed = outcome.startsWith('failed') || outcome.startsWith('timed out');
    const badgeClass = ok ? 'ok' : cancelled ? 'warn' : failed ? 'err' : declined ? 'muted' : 'warn';
    return (
        <div className="code-cmd" title={raw}>
            <div className="code-cmd-head">
                <span className="code-cmd-glyph" aria-hidden="true">⚙</span>
                <span className="code-cmd-name">run_command</span>
                <span className={`code-cmd-badge ${badgeClass}`}>{outcome}</span>
            </div>
            <div className="code-cmd-term">
                <span className="code-cmd-prompt" aria-hidden="true">$</span>
                <code className="code-cmd-text">{command ?? 'run_command'}</code>
            </div>
        </div>
    );
};

// ── "Waiting on background tasks…" ──────────────────────────────────────────
//
// The turn ENDED, but run_in_background work it started (a CI watch, a monitor,
// a long install) is still running and will wake the conversation when it
// finishes. Without this the transcript looks finished — no spinner anywhere —
// while the Background work chip (top-right) still shows RUNNING rows, which is
// exactly the "looks finished but isn't" gap the owner hit while parked on a
// CI wait. Reuses .code-working so it renders in the same slot with the same
// spinner language; the meta slot shows the running count and the age of the
// OLDEST running task (the clock that matters is "how long has this been
// pending", not "how long ago did the turn end").
export const BackgroundTasksWait: React.FC<{ count: number; since: number }> = ({ count, since }) => {
    const [, setTick] = useState(0);
    useEffect(() => {
        const id = window.setInterval(() => setTick((t) => t + 1), 1000);
        return () => window.clearInterval(id);
    }, [since]);
    return (
        <div className="code-working code-working--bgwait" role="status" aria-live="polite">
            <div className="code-working-left">
                <svg className="plan-spinner" width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                    <circle cx="8" cy="8" r="6" stroke="currentColor" strokeWidth="2" opacity="0.25" />
                    <path d="M8 2a6 6 0 0 1 6 6" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
                </svg>
                <span className="shimmer">Waiting on background tasks…</span>
                {count > 1 && <span className="code-working-remote-tag">· {count} running</span>}
            </div>
            <div className="code-working-meta" aria-label="Background task age">
                <span className="code-working-time" aria-label="Oldest running task age">
                    {formatLiveClock(Math.max(0, Date.now() - since))}
                </span>
            </div>
        </div>
    );
};

// ⏳ The monitor twin of BackgroundTasksWait: the turn has ENDED but a
// `monitor` watch it armed is still running and will wake this conversation
// when it fires or times out. Before this row existed, a monitor-only wait
// painted ONLY the bare "Working…" spinner — nothing named the condition or
// the deadline, and the wait was uncancellable for up to the monitor's
// timeout (the "spinner persisted for 10+ minutes" report). The label comes
// from the pure monitorWaitLabel (monitor.ts) so the wording is unit-tested;
// the clock ticks once a second to keep the remaining time honest.
export const MonitorWait: React.FC<{ label: string }> = ({ label }) => {
    const [, setTick] = useState(0);
    useEffect(() => {
        const id = window.setInterval(() => setTick((t) => t + 1), 1000);
        return () => window.clearInterval(id);
    }, []);
    return (
        <div className="code-working code-working--bgwait" role="status" aria-live="polite">
            <div className="code-working-left">
                <svg className="plan-spinner" width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                    <circle cx="8" cy="8" r="6" stroke="currentColor" strokeWidth="2" opacity="0.25" />
                    <path d="M8 2a6 6 0 0 1 6 6" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
                </svg>
                <span className="shimmer">{label}</span>
            </div>
        </div>
    );
};

// End-of-turn recap chip: "Worked for 1m40s · 4 tool calls · 2 files changed".
// Mirrors Codex's turn-separator line. Display-only, computed once per turn.
export const TurnSummary: React.FC<{ summary: NonNullable<ChatMessage['turnSummary']> }> = ({ summary }) => (
    <div className="code-turn-summary">
        Worked for {formatDuration(summary.durationMs)}
        {summary.toolCalls > 0 && ` · ${summary.toolCalls} tool call${summary.toolCalls === 1 ? '' : 's'}`}
        {summary.filesChanged > 0 && ` · ${summary.filesChanged} file${summary.filesChanged === 1 ? '' : 's'} changed`}
        {summary.tokensUsed != null && summary.tokensUsed > 0 && (
            <>
                {' · '}
                {summary.tokensEstimated ? '~' : ''}
                {formatTokenCount(summary.tokensUsed)} tokens this turn
            </>
        )}
    </div>
);

// A persistent animated "working" indicator shown for the WHOLE active turn (thinking +
// tool execution + re-streaming), so the user always sees the agent is busy — not just a
// one-shot "Thought for X.Xs" line. Reuses Kanban's .plan-spinner SVG + the global
// .shimmer text animation for consistency. The label defaults to "Working…"; Plan mode
// overrides it ("Planning…" / "Working on a revised plan…") so a Revise round-trip
// visibly reads as "a new plan is coming", not a stuck turn. A live mm:ss timer and
// running tool-call count sit on the right for the whole turn. Session tokens (cumulative
// API usage across every request in this chat) appear when > 0 — distinct from the footer
// context-window gauge, which only estimates the next request size.
//
// Also doubles as the read-only mirror for a run happening in ANOTHER window
// (cross-window run-status sync — pass `remote`): identical markup/classes so it renders
// in the exact same spot in the transcript as the local indicator, just fed from the
// broadcast overlay (lib/runStatusSync.ts) instead of `message.turnLive`. The only visual
// differences are additive — a subtle "· another window" tag + title tooltip, and no Stop
// control (the caller simply never renders one for a remote entry) — plus `awaiting`,
// which swaps in a read-only stand-in (amber dot + "Waiting for a reply") for a turn
// paused on a question. The question CARD itself (message.pendingQuestion) rides
// content-sync into every window and IS answerable remotely: its option buttons call
// `engine.answerActive`, which emits a `question-answered` event (lib/runStatusSync.ts)
// that the owning window resolves. This footer is just the status badge; the input
// affordance is the synced card above it. `remote`/`awaiting` default to false, so the
// local call site renders byte-identical to before this was parameterized.
export const WorkingIndicator: React.FC<{
    label?: string;
    startTime: number;
    toolCalls: number;
    sessionTokens?: number;
    sessionTokensEstimated?: boolean;
    remote?: boolean;
    awaiting?: boolean;
}> = ({
    label = 'Working…',
    startTime,
    toolCalls,
    sessionTokens = 0,
    sessionTokensEstimated = false,
    remote = false,
    awaiting = false,
}) => {
    const [, setTick] = useState(0);
    useEffect(() => {
        if (awaiting) return;
        const id = window.setInterval(() => setTick((t) => t + 1), 1000);
        return () => window.clearInterval(id);
    }, [startTime, awaiting]);
    const elapsed = Date.now() - startTime;
    const tokenTitle =
        'Total API tokens used in this chat (all requests). Differs from the footer gauge, which shows the next request size.';

    return (
        <div
            className={remote ? 'code-working code-working--remote' : 'code-working'}
            role="status"
            aria-live="polite"
            title={remote ? 'This chat is running in another window' : undefined}
        >
            <div className="code-working-left">
                {awaiting ? (
                    <span className="code-working-remote-await" aria-hidden="true" />
                ) : (
                    <svg className="plan-spinner" width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                        <circle cx="8" cy="8" r="6" stroke="currentColor" strokeWidth="2" opacity="0.25" />
                        <path d="M8 2a6 6 0 0 1 6 6" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
                    </svg>
                )}
                <span className={awaiting ? undefined : 'shimmer'}>{awaiting ? 'Waiting for a reply' : label}</span>
                {remote && <span className="code-working-remote-tag">· another window</span>}
            </div>
            {!awaiting && (
                <div className="code-working-meta" aria-label="Live turn metrics">
                    <span className="code-working-time" aria-label="Elapsed time">
                        {formatLiveClock(elapsed)}
                    </span>
                    <span className="code-working-tools" aria-label="Tool calls">
                        {toolCalls} tool{toolCalls === 1 ? '' : 's'}
                    </span>
                    {sessionTokens > 0 && (
                        <span className="code-working-tokens" aria-label="Session API tokens" title={tokenTitle}>
                            {sessionTokensEstimated ? '~' : ''}
                            {formatTokenCount(sessionTokens)} tok
                        </span>
                    )}
                </div>
            )}
        </div>
    );
};
