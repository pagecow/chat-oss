/* ──────────────────────────────────────────────────────────────────────────
 * BackgroundTasksBar — the top-right "Background work" container.
 *
 * 🔴 WHY IT EXISTS. `run_command` with `run_in_background: true` already worked
 * end to end (Rust spawns it, the done event fires, a wake turn delivers the
 * result), but NOTHING on screen said a command was in flight. A multi-minute
 * `VACUUM FULL` left the owner staring at a chat that looked broken. This card
 * is the missing signal: what is running, for how long, and how to check on it.
 *
 * 🔴 STACKING. It shares the top-right corner with the proposed-task chips and,
 * in Orchestrate mode, the OrchestratorBar — and the owner's rule is that
 * background work sits strictly ABOVE the sub-agents. CodeSection owns that
 * arithmetic via `cornerStackTops` (backgroundTasks.ts) and hands this component
 * an explicit `top`; it also measures this card's height so the orchestrator bar
 * is pushed below it. Nothing here positions itself relative to anything else.
 *
 * This component is a DUMB RENDERER. Every decision — which tasks earn a row,
 * their order, when a finished row resolves out, the status wording and tone,
 * the elapsed formatting — is a pure function in backgroundTasks.ts, unit-tested
 * with no React (backgroundTasks.test.ts).
 *
 * Theming: only the app's real tokens (--surface/--elevated/--text/--text-2/
 * --muted/--faint/--border/--border-strong/--green/--amber/--danger/--blue), all
 * defined for light AND [data-theme="dark"]. Never #fff on var(--accent).
 * ──────────────────────────────────────────────────────────────────────── */

import React, { useEffect, useMemo, useRef, useState } from 'react';
import { selectBackgroundTaskPanel, type BackgroundTask } from './backgroundTasks';
import './BackgroundTasksBar.css';

interface BackgroundTasksBarProps {
    /** The engine's reactive snapshot of the background-command registry. */
    tasks: BackgroundTask[];
    /** Scope: only this conversation's tasks are shown (null ⇒ all of them). */
    conversationId: string | null;
    /** Explicit `top` from CodeSection's corner stack — see cornerStackTops. */
    top: number;
    /** Re-read status/output from Rust (the engine's refreshBackgroundTask). */
    onRefresh: (taskId: string) => Promise<void> | void;
    /** Cancel the command (the engine's stopBackgroundTask). */
    onStop: (taskId: string) => Promise<void> | void;
    /** Height probe for the corner stack; CodeSection observes this element. */
    containerRef?: React.RefObject<HTMLDivElement | null>;
}

/** Output past this is elided from the peek — the agent gets the full capture. */
const OUTPUT_PEEK_CHARS = 1200;

const SpinnerGlyph: React.FC = () => (
    <svg className="bgtasks-spinner" width="12" height="12" viewBox="0 0 16 16" aria-hidden="true">
        <circle cx="8" cy="8" r="6.2" fill="none" stroke="currentColor" strokeOpacity="0.25" strokeWidth="2" />
        <path d="M8 1.8a6.2 6.2 0 0 1 6.2 6.2" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
    </svg>
);

const DoneGlyph: React.FC = () => (
    <svg width="12" height="12" viewBox="0 0 16 16" aria-hidden="true">
        <path d="M3.5 8.6l3 3 6-6.6" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
);

const AlertGlyph: React.FC = () => (
    <svg width="12" height="12" viewBox="0 0 16 16" aria-hidden="true">
        <path d="M8 3.5v5.4" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
        <circle cx="8" cy="12" r="1.05" fill="currentColor" />
    </svg>
);

const Chevron: React.FC<{ open: boolean }> = ({ open }) => (
    <svg
        width="10"
        height="10"
        viewBox="0 0 16 16"
        aria-hidden="true"
        style={{ transform: open ? 'rotate(90deg)' : 'none', transition: 'transform 120ms ease' }}
    >
        <path d="M6 3.5l5 4.5-5 4.5" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
);

const BackgroundTasksBar: React.FC<BackgroundTasksBarProps> = ({
    tasks,
    conversationId,
    top,
    onRefresh,
    onStop,
    containerRef,
}) => {
    // The elapsed clock. Ticks ONLY while something is actually running, and the
    // component itself only exists while there is a row to show — so an idle app
    // holds no interval. The tick re-renders this small list and nothing else; it
    // never re-walks the registry (the snapshot arrives as a prop).
    const [nowMs, setNowMs] = useState(() => Date.now());
    const [collapsed, setCollapsed] = useState(false);
    const [openTaskId, setOpenTaskId] = useState<string | null>(null);
    const [busyTaskId, setBusyTaskId] = useState<string | null>(null);

    // ── Scroll pinning ────────────────────────────────────────────────────────
    // The list scrolls inside the card (no "+N more" — every task earns a row).
    // It stays pinned to the BOTTOM (the newest task) by default; the user can
    // scroll up to read older rows, and a NEW task re-pins it to the bottom.
    const listRef = useRef<HTMLDivElement | null>(null);
    const [pinnedToBottom, setPinnedToBottom] = useState(true);
    const prevTaskIdsRef = useRef<string[]>([]);

    const handleListScroll = () => {
        const list = listRef.current;
        if (!list) return;
        // 4px of slack so a sub-pixel rounding never reads as "scrolled up".
        setPinnedToBottom(list.scrollTop + list.clientHeight >= list.scrollHeight - 4);
    };

    const panel = useMemo(
        () => selectBackgroundTaskPanel(tasks, { conversationId, nowMs }),
        [tasks, conversationId, nowMs],
    );

    useEffect(() => {
        const list = listRef.current;
        if (!list) return;
        const ids = panel.cards.map((card) => card.taskId);
        const prev = prevTaskIdsRef.current;
        // A NEW task (an id that was not there before) always re-pins — the
        // user asked for it: scroll back down when something new spawns.
        const isNewTask = ids.some((id) => !prev.includes(id));
        if (isNewTask) setPinnedToBottom(true);
        if (pinnedToBottom || isNewTask) {
            list.scrollTop = list.scrollHeight;
        }
        prevTaskIdsRef.current = ids;
    }, [panel.cards, openTaskId, pinnedToBottom, collapsed]);

    const anyRunning = panel.runningCount > 0;
    useEffect(() => {
        if (!anyRunning) return;
        const id = window.setInterval(() => setNowMs(Date.now()), 1000);
        return () => window.clearInterval(id);
    }, [anyRunning]);

    // The caller gates rendering on the same pure predicate, but belt-and-braces:
    // an empty shell must never paint over the transcript.
    if (!panel.visible) return null;

    /** 🔴 The spinner state is set BEFORE an await, so it clears in a finally. */
    const runAction = async (taskId: string, action: (id: string) => Promise<void> | void) => {
        setBusyTaskId(taskId);
        try {
            await action(taskId);
        } catch (error) {
            console.error('[chatoss] background-task action failed', error);
        } finally {
            setBusyTaskId((current) => (current === taskId ? null : current));
        }
    };

    const headline = anyRunning
        ? `${panel.runningCount} running`
        : `${panel.cards.length} finished`;

    return (
        <div
            className="bgtasks-bar"
            ref={containerRef}
            role="region"
            aria-label="Background processes"
            style={{ top: `${top}px`, maxHeight: `calc(100% - ${top}px - 14px)` }}
        >
            <div className="bgtasks-card">
                <div className="bgtasks-head">
                    <span className={`bgtasks-head-glyph ${anyRunning ? 'is-running' : ''}`} aria-hidden="true">
                        {anyRunning ? <SpinnerGlyph /> : <DoneGlyph />}
                    </span>
                    <span className="bgtasks-head-title">Background work</span>
                    <span className="bgtasks-head-count">{headline}</span>
                    <button
                        type="button"
                        className="bgtasks-collapse"
                        onClick={() => setCollapsed((value) => !value)}
                        aria-expanded={!collapsed}
                        title={collapsed ? 'Show background processes' : 'Hide background processes'}
                        aria-label={collapsed ? 'Show background processes' : 'Hide background processes'}
                    >
                        <Chevron open={!collapsed} />
                    </button>
                </div>

                {!collapsed && (
                    <div className="bgtasks-list" ref={listRef} onScroll={handleListScroll}>
                        {panel.cards.map((card) => {
                            const open = openTaskId === card.taskId;
                            const busy = busyTaskId === card.taskId;
                            return (
                                <div className="bgtasks-row" key={card.taskId} data-tone={card.tone}>
                                    <button
                                        type="button"
                                        className="bgtasks-row-main"
                                        onClick={() => setOpenTaskId(open ? null : card.taskId)}
                                        aria-expanded={open}
                                        title={card.command}
                                    >
                                        <span className="bgtasks-row-chevron" aria-hidden="true">
                                            <Chevron open={open} />
                                        </span>
                                        <span className="bgtasks-row-glyph" aria-hidden="true">
                                            {card.running ? <SpinnerGlyph /> : card.tone === 'ok' ? <DoneGlyph /> : <AlertGlyph />}
                                        </span>
                                        <span className="bgtasks-row-label">{card.label}</span>
                                        <span className="bgtasks-row-elapsed">{card.elapsedLabel}</span>
                                        <span className="bgtasks-row-status">{card.statusLabel}</span>
                                    </button>

                                    {open && (
                                        <div className="bgtasks-detail">
                                            <code className="bgtasks-detail-cmd">{card.command}</code>
                                            {card.cwd && (
                                                <div className="bgtasks-detail-meta">
                                                    <span className="bgtasks-detail-key">in</span> {card.cwd}
                                                </div>
                                            )}
                                            <div className="bgtasks-detail-meta">
                                                <span className="bgtasks-detail-key">status</span> {card.statusLabel}
                                                {card.exitCode !== null && card.status !== 'running' ? ` · exit ${card.exitCode}` : ''}
                                                {' · '}
                                                {card.running ? 'running for ' : 'ran for '}
                                                {card.elapsedLabel}
                                            </div>
                                            {card.stalled && card.running && (
                                                <p className="bgtasks-detail-note bgtasks-detail-note--warn">
                                                    No output for {card.stallElapsedLabel ?? 'a while'} — possibly
                                                    stalled. It will be stopped automatically after 30 minutes of
                                                    silence.
                                                </p>
                                            )}
                                            {card.output.trim() ? (
                                                <pre className="bgtasks-detail-output">
                                                    {card.output.trim().slice(-OUTPUT_PEEK_CHARS)}
                                                </pre>
                                            ) : (
                                                <p className="bgtasks-detail-note">
                                                    {card.running
                                                        ? 'No output captured yet — it is echoed live in the Terminal tab, and Check now re-reads the status and any output captured so far from the system.'
                                                        : 'The command produced no output.'}
                                                </p>
                                            )}
                                            <div className="bgtasks-detail-actions">
                                                <button
                                                    type="button"
                                                    className="bgtasks-action"
                                                    onClick={() => void runAction(card.taskId, onRefresh)}
                                                    disabled={busy}
                                                >
                                                    {busy ? 'Checking…' : 'Check now'}
                                                </button>
                                                {card.running && (
                                                    <button
                                                        type="button"
                                                        className="bgtasks-action bgtasks-action--stop"
                                                        onClick={() => void runAction(card.taskId, onStop)}
                                                        disabled={busy}
                                                        title="Cancel this background command"
                                                    >
                                                        Stop
                                                    </button>
                                                )}
                                            </div>
                                        </div>
                                    )}
                                </div>
                            );
                        })}
                    </div>
                )}
            </div>
        </div>
    );
};

export default BackgroundTasksBar;
