// 🚀 The Launch-mode terminals panel — the right-hand column in Launch mode,
// where Code has its file-tree drawer and Create has its .aip preview.
//
// One card per live coding-CLI agent, each hosting that agent's REAL xterm. The
// xterm itself is owned by useLaunchTerminals (app root), not by this component:
// a card mounts by calling `attach(id, host)`, which RE-PARENTS the existing
// mount element in, and unmounts by calling the returned detach, which parks it
// back off-screen. Nothing is recreated and no bytes are replayed — see the
// header of useLaunchTerminals for why replaying raw PTY bytes into a fresh
// xterm renders as stacked, wrongly-wrapped garbage.
//
// Three view modes, matching the Term Coder app this is modelled on:
//   squares  — an auto-filling grid, 2+ per row. The default: see everything.
//   columns  — full-HEIGHT columns, scrolling horizontally. Drag the right edge
//              of a card to set the column width.
//   rows     — full-WIDTH rows, scrolling vertically. Drag the bottom edge of a
//              card to set the row height.
// Only the handle matching the current view is shown, and dragging writes an
// inline --term-w / --term-h on that card so the size survives a view switch.

import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { LaunchTerminals } from './useLaunchTerminals';
// Per-terminal font-size constants + the direct-aware header-label composition,
// both pure and shared with launchCardHeader.test.ts (importing the runtime
// itself here would pull @xterm's CSS into this graph under bare tsx tests).
import {
    LAUNCH_TERM_FONT_BOUNDS,
    LAUNCH_TERM_FONT_DEFAULT as LAUNCH_TERM_FONT_DEFAULT_EXPORT,
    launchTermLabel,
} from './turn/launchCardHeaderFont';
import {
    TERMINAL_STATUS_BLURB,
    type TerminalAgentRef,
    type TerminalAgentStatus,
} from '../lib/launchTools';
import './LaunchPanel.css';

export type LaunchView = 'squares' | 'columns' | 'rows';

/** Persisted so the user's chosen layout survives leaving and returning to Launch. */
const VIEW_KEY = 'chatoss.code.launchView.v1';

export const loadLaunchView = (): LaunchView => {
    try {
        const stored = localStorage.getItem(VIEW_KEY);
        return stored === 'columns' || stored === 'rows' ? stored : 'squares';
    } catch {
        return 'squares';
    }
};

const saveLaunchView = (view: LaunchView): void => {
    try {
        localStorage.setItem(VIEW_KEY, view);
    } catch {
        // non-essential UI state
    }
};

/** Minimum drag sizes. Below these a terminal is unreadable and the PTY reflows
 *  to a handful of columns, which makes the CLI redraw its whole frame wrapped. */
const TERM_MIN_W = 240;
const TERM_MIN_H = 140;

// ── Icons ────────────────────────────────────────────────────────────────────

const SquaresIcon: React.FC = () => (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <rect x="2" y="2" width="5" height="5" rx="1" stroke="currentColor" strokeWidth="1.3" />
        <rect x="9" y="2" width="5" height="5" rx="1" stroke="currentColor" strokeWidth="1.3" />
        <rect x="2" y="9" width="5" height="5" rx="1" stroke="currentColor" strokeWidth="1.3" />
        <rect x="9" y="9" width="5" height="5" rx="1" stroke="currentColor" strokeWidth="1.3" />
    </svg>
);

const ColumnsIcon: React.FC = () => (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <rect x="2" y="2" width="3.6" height="12" rx="1" stroke="currentColor" strokeWidth="1.3" />
        <rect x="6.9" y="2" width="3.6" height="12" rx="1" stroke="currentColor" strokeWidth="1.3" />
        <rect x="11.8" y="2" width="2.2" height="12" rx="1" stroke="currentColor" strokeWidth="1.3" />
    </svg>
);

const RowsIcon: React.FC = () => (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <rect x="2" y="2" width="12" height="3.6" rx="1" stroke="currentColor" strokeWidth="1.3" />
        <rect x="2" y="6.9" width="12" height="3.6" rx="1" stroke="currentColor" strokeWidth="1.3" />
        <rect x="2" y="11.8" width="12" height="2.2" rx="1" stroke="currentColor" strokeWidth="1.3" />
    </svg>
);

const ExpandIcon: React.FC<{ expanded: boolean }> = ({ expanded }) =>
    expanded ? (
        <svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true">
            <path d="M9.5 6.5h-3v3M6.5 6.5 2.5 2.5M6.5 9.5v-3h3M9.5 9.5l4 4" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
    ) : (
        <svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true">
            <path d="M6 2.5H2.5V6M10 13.5h3.5V10M2.5 2.5l4.5 4.5M13.5 13.5 9 9" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
    );

/* The ✕ for DISMISSING a dead agent's card. Not a close: it only ever appears on a
   card whose process has already exited (see TerminalCard), so it cannot kill
   anything — which is the one property that makes an ✕ acceptable in this header. */
const DismissIcon: React.FC = () => (
    <svg width="12" height="12" viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <path d="M4 4l8 8M12 4l-8 8" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
    </svg>
);

const MergeIcon: React.FC = () => (
    <svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <circle cx="4" cy="3.5" r="1.8" stroke="currentColor" strokeWidth="1.3" />
        <circle cx="4" cy="12.5" r="1.8" stroke="currentColor" strokeWidth="1.3" />
        <circle cx="12" cy="8" r="1.8" stroke="currentColor" strokeWidth="1.3" />
        <path d="M4 5.3v5.4M5.7 4.2C8 4.7 10.2 6 10.4 7.6" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
    </svg>
);

// ── Text-size icons (the A−/A+ buttons, left of the fullscreen toggle) ──────
// Same 13–14px inline-SVG treatment as every other icon in this header. The
// glyph is an "A" whose size reads smaller/larger — the shrink icon pairs the
// letter with a minus, the grow icon with a plus, matching the universal
// A− / A+ zoom idiom.
const TextShrinkIcon: React.FC = () => (
    <svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true">
        {/* smaller A, baseline-left */}
        <path d="M2.5 10.5 5.75 4l3.25 6.5M3.6 8.2h4" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" />
        {/* minus */}
        <path d="M10.5 12.5h3.5" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
    </svg>
);

const TextGrowIcon: React.FC = () => (
    <svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true">
        {/* larger A, baseline-left */}
        <path d="M1.5 11.5 5.5 3.5l4 8M2.7 8.9h5.2" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" />
        {/* plus */}
        <path d="M12.5 9.5v4M10.5 11.5h4" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
    </svg>
);

// ── Status → colour class ────────────────────────────────────────────────────
// Grouped by what the user should DO, not by the raw enum: green = finished and
// waiting for you, amber = it needs you, red = it is stuck, blue = leave it be.
const STATUS_TONE: Record<TerminalAgentStatus, 'busy' | 'done' | 'input' | 'bad' | 'gone'> = {
    starting: 'busy',
    working: 'busy',
    idle: 'done',
    'needs-input': 'input',
    'error-loop': 'bad',
    degenerate: 'bad',
    exited: 'gone',
};

// ── One terminal card ────────────────────────────────────────────────────────

// The card does NOT take the current view: the layout comes entirely from the
// grid's `launch-grid--<view>` class, and which resize handle is live is decided
// by the panel's delegated pointerdown guard. Passing `view` down would be a
// second copy of that decision, free to disagree with the first.
const TerminalCard: React.FC<{
    agent: TerminalAgentRef;
    launch: LaunchTerminals;
    expanded: boolean;
    onToggleExpand: () => void;
}> = ({ agent, launch, expanded, onToggleExpand }) => {
    const hostRef = useRef<HTMLDivElement>(null);
    const [busyAction, setBusyAction] = useState<'merge' | null>(null);
    // 🔴 The effects below key on the runtime's STABLE callbacks, never on the
    // `launch` object itself. That object is a memo rebuilt on every status
    // revision — ANY agent changing state — so keying on it re-ran both effects on
    // every tick: the xterm was parked off-screen and re-parented, refit, the PTY
    // resized, and the user LOST KEYBOARD FOCUS mid-keystroke whenever some other
    // agent so much as went idle. attach/fit are useCallbacks with fixed deps.
    const { attach, fit } = launch;

    // 🔴 useLayoutEffect, not useEffect — the same trap Code's <Terminal> hit: the
    // host paints before an effect runs, so a plain useEffect leaves one frame of
    // empty black box, and if anything re-renders in between the xterm can stay
    // parked off-screen. Attach before the browser paints.
    useLayoutEffect(() => {
        const host = hostRef.current;
        if (!host) return;
        return attach(agent.id, host);
    }, [attach, agent.id]);

    // Re-fit when the card's box changes for ANY reason — a view switch, a drag, a
    // window resize, the chat column being widened. A ResizeObserver catches all
    // of them; listening for `resize` alone would miss every in-app cause.
    useEffect(() => {
        const host = hostRef.current;
        if (!host) return;
        const observer = new ResizeObserver(() => fit(agent.id));
        observer.observe(host);
        return () => observer.disconnect();
    }, [fit, agent.id]);

    const tone = STATUS_TONE[agent.status];
    const dead = agent.status === 'exited';
    // 🔴 Not gated on `merged`. The engine auto-merges and KEEPS the agent alive,
    // so `merged` only says an EARLIER round merged; a later round's work — a
    // conflicted auto-merge, a follow-up — is still on the branch, and hiding the
    // button there left no way to finish it from the card. A dead card whose work
    // merged has nothing left to merge (its worktree is gone), and a merge already
    // in flight must not be started twice.
    const canMerge =
        Boolean(agent.branch) &&
        !agent.merging &&
        !(agent.merged && dead) &&
        agent.status !== 'working' &&
        agent.status !== 'starting';
    // THIS terminal's effective font size: the user's choice for this agent
    // (kept per agent by setFontSize), else the app default. Read off the
    // runtime's fontSizes state, so clicking A−/A+ re-renders the buttons'
    // disabled bounds immediately.
    const size = launch.fontSizes[agent.id] ?? LAUNCH_TERM_FONT_DEFAULT_EXPORT;
    // The footer is the app's own annotation — why it was closed, that it merged
    // (and into what), a merge conflict, a spawn that never delivered its task, the
    // exit code. Hidden while the agent is plainly working: the terminal itself is
    // the story then, and a stale line under it would only compete with it.
    const footer = agent.note && agent.status !== 'working' ? agent.note : null;

    return (
        <div
            className={`launch-term ${expanded ? 'expanded' : ''} launch-term--${tone}`}
            data-agent={agent.id}
        >
            <div className="launch-term-head">
                <span className={`launch-term-dot launch-term-dot--${tone}`} title={TERMINAL_STATUS_BLURB[agent.status]} />
                <span className="launch-term-name" title={agent.task || agent.name}>
                    {agent.name}
                </span>
                <span className="launch-term-meta" title={launchTermLabel(agent)}>
                    {/* The SHARED direct-aware composition (launchCardHeaderFont.ts):
                        for a CHATOSS-wrapped flavor it prints the model + effort the
                        spawn was pinned to; for a DIRECT flavor it prints neither —
                        the CLI's own model picker decides and the model was never
                        sent to it, so there is nothing true to show. One
                        composition shared with the test, so the rule cannot drift
                        between the card and its assertions. */}
                    {launchTermLabel(agent)}
                </span>
                <span className="launch-term-actions">
                    {canMerge && (
                        <button
                            type="button"
                            className="launch-term-btn"
                            title={
                                agent.merged
                                    ? `Merge any new work on ${agent.branch}, then stop the agent and clean up its worktree`
                                    : `Merge ${agent.branch} back and clean up its worktree`
                            }
                            aria-label={`Merge ${agent.name}`}
                            disabled={busyAction !== null}
                            onClick={() => {
                                setBusyAction('merge');
                                void launch.merge(agent.id).finally(() => setBusyAction(null));
                            }}
                        >
                            <MergeIcon />
                        </button>
                    )}
                    {/* 🔴 No DESTRUCTIVE control lives on this header, deliberately.
                        There used to be a close ✕ beside the fullscreen toggle, and in
                        fullscreen a user reached for it expecting "exit full screen" —
                        the universal meaning of an ✕ on an overlay — and instead KILLED
                        the coding agent, instantly and with no confirmation. Stopping a
                        live agent is still possible two ways, both deliberate: type
                        ctrl+c / exit into the terminal itself, or tell the Launch agent
                        to close it. The ✕ below is different in kind: it appears only
                        once the process has EXITED (so it can kill nothing — it merely
                        removes the card; the branch is kept), and never in fullscreen,
                        where it could be mistaken for "exit full screen". Without it a
                        session's finished cards piled up with no way to clear them. */}
                    {dead && !expanded && (
                        <button
                            type="button"
                            className="launch-term-btn"
                            title="Remove this card — the agent has already exited (its branch is kept)"
                            aria-label={`Dismiss ${agent.name}`}
                            onClick={() => launch.dismiss(agent.id)}
                        >
                            <DismissIcon />
                        </button>
                    )}
                    {/* 🔴 Text-size controls, LEFT of the fullscreen toggle — the
                        order the card asked for. They resize THIS terminal's xterm
                        immediately (launch.setFontSize re-fits + resizes the PTY);
                        each is disabled at its own bound, and the size is kept per
                        agent (persisted in useLaunchTerminals). The disabled state
                        reads off the effective size: the stored choice, else the
                        app default — exactly what the terminal is rendering. */}
                    <button
                        type="button"
                        className="launch-term-btn"
                        title="Smaller text"
                        aria-label={`Smaller text in ${agent.name}`}
                        disabled={size <= LAUNCH_TERM_FONT_BOUNDS.min}
                        onClick={() => launch.setFontSize(agent.id, Math.max(LAUNCH_TERM_FONT_BOUNDS.min, size - LAUNCH_TERM_FONT_BOUNDS.step))}
                    >
                        <TextShrinkIcon />
                    </button>
                    <button
                        type="button"
                        className="launch-term-btn"
                        title="Larger text"
                        aria-label={`Larger text in ${agent.name}`}
                        disabled={size >= LAUNCH_TERM_FONT_BOUNDS.max}
                        onClick={() => launch.setFontSize(agent.id, Math.min(LAUNCH_TERM_FONT_BOUNDS.max, size + LAUNCH_TERM_FONT_BOUNDS.step))}
                    >
                        <TextGrowIcon />
                    </button>
                    <button
                        type="button"
                        className="launch-term-btn"
                        title={expanded ? 'Exit full screen' : 'Expand to full screen'}
                        aria-label={expanded ? 'Exit full screen' : 'Expand terminal to full screen'}
                        onClick={onToggleExpand}
                    >
                        <ExpandIcon expanded={expanded} />
                    </button>

                </span>
            </div>

            {/* The task brief, one line. The name alone ("fix-idle") rarely says
                what an agent is DOING; the brief does, and the full text is in the
                title for hovering. */}
            {agent.task ? (
                <div className="launch-term-task" title={agent.task}>
                    {agent.task}
                </div>
            ) : null}

            {/* A question the agent is blocked on. The Launch agent also sees this
                and can answer it, but a human watching should not have to go
                through the orchestrator to click "yes" — so the options are
                buttons here too, wired to the same answerPrompt path. */}
            {agent.question && (
                <div className="launch-term-ask">
                    <span className="launch-term-ask-text">{agent.question}</span>
                    {agent.questionOptions?.length ? (
                        <span className="launch-term-ask-options">
                            {agent.questionOptions.map((label, index) => (
                                <button
                                    key={label}
                                    type="button"
                                    className="launch-term-ask-btn"
                                    onClick={() => void launch.answerPrompt(agent.id, index)}
                                >
                                    {label}
                                </button>
                            ))}
                        </span>
                    ) : null}
                </div>
            )}

            {/* The live xterm lands here. Clicking focuses it, so the user can type
                straight into any agent's CLI. */}
            <div
                className="launch-term-mount"
                ref={hostRef}
                onMouseDown={() => launch.focus(agent.id)}
                role="presentation"
            />

            {footer && (
                <div
                    className={`launch-term-foot ${agent.merged ? 'launch-term-foot--merged' : ''} ${
                        tone === 'bad' ? 'launch-term-foot--bad' : ''
                    }`}
                    title={footer}
                >
                    {footer}
                </div>
            )}

            {/* Resize handles: the right edge sizes a COLUMN, the bottom edge sizes
                a ROW. CSS shows only the one matching the active view (squares
                shows neither — the grid owns those sizes). */}
            <div className="launch-term-resize launch-term-resize--x" data-axis="x" />
            <div className="launch-term-resize launch-term-resize--y" data-axis="y" />
        </div>
    );
};

// ── The panel ────────────────────────────────────────────────────────────────

const LaunchPanel: React.FC<{
    launch: LaunchTerminals;
    /** The active Launch conversation, or null when there is none yet. */
    conversationId: string | null;
    view: LaunchView;
    onViewChange: (view: LaunchView) => void;
}> = ({ launch, conversationId, view, onViewChange }) => {
    const gridRef = useRef<HTMLDivElement>(null);
    const [expandedId, setExpandedId] = useState<string | null>(null);
    // 🔴 NEWEST FIRST in the user's view. The registry keeps agents oldest-first —
    // "the most recently started agent" is the last element, which resolveAgentId
    // and the orchestrator's live snapshot both rely on — so the reversal lives
    // HERE, in the view, rather than in the registry. On a board of eight
    // terminals the one you just spawned is the one you want to watch, and it was
    // landing at the bottom, off-screen.
    const agents = useMemo(
        () => (conversationId ? [...(launch.agentsByConversation[conversationId] ?? [])].reverse() : []),
        [launch.agentsByConversation, conversationId],
    );

    // An expanded card that goes away (dismissed, its chat deleted) must not leave
    // the panel stuck in a full-screen state pointing at nothing.
    useEffect(() => {
        if (expandedId && !agents.some((a) => a.id === expandedId)) setExpandedId(null);
    }, [agents, expandedId]);

    // ── Drag-to-resize, delegated on the grid ───────────────────────────────
    // One pointerdown listener for every card rather than a listener per card:
    // cards come and go constantly and per-card listeners would churn with them.
    // The size is written as an inline CSS variable on the card, so it survives a
    // view switch (the CSS only READS --term-w in columns and --term-h in rows).
    useEffect(() => {
        const grid = gridRef.current;
        if (!grid) return;
        let drag: { card: HTMLElement; axis: 'x' | 'y'; start: number; startSize: number } | null = null;

        const onMove = (event: PointerEvent) => {
            if (!drag) return;
            const delta = (drag.axis === 'x' ? event.clientX : event.clientY) - drag.start;
            const min = drag.axis === 'x' ? TERM_MIN_W : TERM_MIN_H;
            const size = Math.max(min, drag.startSize + delta);
            drag.card.style.setProperty(drag.axis === 'x' ? '--term-w' : '--term-h', `${size}px`);
        };
        const onUp = () => {
            if (!drag) return;
            drag = null;
            document.body.classList.remove('launch-resizing');
            window.removeEventListener('pointermove', onMove);
            window.removeEventListener('pointerup', onUp);
            window.removeEventListener('pointercancel', onUp);
        };
        const onDown = (event: PointerEvent) => {
            const target = event.target as HTMLElement | null;
            const handle = target?.closest<HTMLElement>('.launch-term-resize');
            if (!handle) return;
            const card = handle.closest<HTMLElement>('.launch-term');
            if (!card || card.classList.contains('expanded')) return;
            const axis = handle.dataset.axis === 'x' ? 'x' : 'y';
            // Guard against a stale handle during a view transition: only the axis
            // the current view actually uses is draggable.
            if (axis === 'x' && view !== 'columns') return;
            if (axis === 'y' && view !== 'rows') return;
            event.preventDefault();
            event.stopPropagation();
            const rect = card.getBoundingClientRect();
            drag = {
                card,
                axis,
                start: axis === 'x' ? event.clientX : event.clientY,
                startSize: axis === 'x' ? rect.width : rect.height,
            };
            document.body.classList.add('launch-resizing');
            window.addEventListener('pointermove', onMove);
            window.addEventListener('pointerup', onUp);
            window.addEventListener('pointercancel', onUp);
        };

        grid.addEventListener('pointerdown', onDown);
        return () => {
            grid.removeEventListener('pointerdown', onDown);
            onUp();
        };
    }, [view]);

    // ── The wheel belongs to whichever scrollable can still move ────────────────
    //
    // 🔴 An xterm owns the wheel: it listens on its own viewport and calls
    // preventDefault() to drive its scrollback (xterm 6's viewport is VSCode's
    // SmoothScrollableElement, which consumes the event even when its buffer is
    // already at the edge). So a wheel over a card never reached the grid: in
    // Squares/Rows view a vertical wheel did nothing at all — the user had to
    // find a gap between cards — and in Columns view scroll-snap-type re-snapped
    // every programmatic scrollLeft back to the current card's snap point, so
    // even the horizontal handler shipped in v1.19.0 left the strip visually
    // frozen (verified in a real Chromium: swipeX over a card scrolled 512px
    // with the snap removed, 12px — the grid padding — with it).
    //
    // This handler takes the wheel for the GRID whenever the grid can still move
    // in the gesture's direction, and lets the event fall through to the
    // terminal's scrollback once the grid is at its edge — both scrollables stay
    // reachable, like nested native scrollers. The terminal's scrollback stays
    // reachable three other ways: the grid's edge (below), the terminal's own
    // scrollbar, and a single-card panel (no grid overflow at all).
    //
    // 🔴 CAPTURE phase on the grid, so this runs BEFORE xterm's listener on the
    // descendant viewport. Bubbling would be too late: xterm has already called
    // preventDefault by then, and on some builds stopped propagation entirely.
    useEffect(() => {
        const grid = gridRef.current;
        if (!grid) return;
        const onWheel = (event: WheelEvent) => {
            if (event.ctrlKey) return; // pinch-zoom is not a scroll
            let deltaX = event.deltaX;
            let deltaY = event.deltaY;
            // Shift+wheel is the mouse-user's horizontal gesture (a wheel has no
            // X axis); the browser reports it as deltaY with shiftKey set.
            if (event.shiftKey && deltaX === 0) {
                deltaX = deltaY;
                deltaY = 0;
            }
            // Firefox reports lines, not pixels; normalize so the arithmetic is
            // the same gesture on every engine.
            if (event.deltaMode === 1) {
                deltaX *= 16;
                deltaY *= 16;
            }
            if (!deltaX && !deltaY) return;
            // What can the grid actually scroll? (+1 hides sub-pixel rounding.)
            const canX = grid.scrollWidth > grid.clientWidth + 1;
            const canY = grid.scrollHeight > grid.clientHeight + 1;
            if (!canX && !canY) return; // single-card panel — let the terminal have it
            // Room in the gesture's direction? At the grid's edge the event goes
            // through to the terminal's scrollback instead of being eaten.
            const roomUp = grid.scrollTop > 0;
            const roomDown = grid.scrollTop + grid.clientHeight < grid.scrollHeight - 1;
            const roomLeft = grid.scrollLeft > 0;
            const roomRight = grid.scrollLeft + grid.clientWidth < grid.scrollWidth - 1;
            const wantX = canX && deltaX !== 0 && (deltaX > 0 ? roomRight : roomLeft);
            const wantY = canY && deltaY !== 0 && (deltaY > 0 ? roomDown : roomUp);
            if (!wantX && !wantY) return;
            event.preventDefault();
            event.stopPropagation();
            if (wantX) grid.scrollLeft += deltaX;
            if (wantY) grid.scrollTop += deltaY;
        };
        // passive:false because we preventDefault; capture:true for the reason above.
        // Attached for EVERY view — the grid is the same element in all three
        // (only its class changes), so this never needs to re-run.
        grid.addEventListener('wheel', onWheel, { capture: true, passive: false });
        return () => grid.removeEventListener('wheel', onWheel, { capture: true } as EventListenerOptions);
    }, []);

    const setView = useCallback(
        (next: LaunchView) => {
            saveLaunchView(next);
            onViewChange(next);
        },
        [onViewChange],
    );

    const counts = agents.reduce<Record<string, number>>((acc, a) => {
        const tone = STATUS_TONE[a.status];
        acc[tone] = (acc[tone] ?? 0) + 1;
        return acc;
    }, {});

    return (
        <section className="launch-panel" aria-label="Terminal agents">
            {/* data-tauri-drag-region: this strip is the window-drag handle on the
                right side of the shell, exactly like the chat pane's titlebar. The
                buttons inside stay clickable — Tauri only drags on the region
                itself. */}
            <header className="launch-panel-head" data-tauri-drag-region>
                <span className="launch-panel-title">Terminals</span>
                <span className="launch-panel-count">{agents.length}</span>
                {counts.busy ? <span className="launch-panel-tally launch-panel-tally--busy">{counts.busy} working</span> : null}
                {counts.input ? <span className="launch-panel-tally launch-panel-tally--input">{counts.input} need input</span> : null}
                {counts.done ? <span className="launch-panel-tally launch-panel-tally--done">{counts.done} done</span> : null}
                {counts.bad ? <span className="launch-panel-tally launch-panel-tally--bad">{counts.bad} stuck</span> : null}
                {counts.gone ? <span className="launch-panel-tally launch-panel-tally--gone">{counts.gone} exited</span> : null}
                <div className="launch-view-switcher" role="group" aria-label="Terminal layout">
                    {(
                        [
                            { id: 'squares' as const, label: 'Squares', glyph: <SquaresIcon /> },
                            { id: 'columns' as const, label: 'Columns', glyph: <ColumnsIcon /> },
                            { id: 'rows' as const, label: 'Rows', glyph: <RowsIcon /> },
                        ]
                    ).map((option) => (
                        <button
                            key={option.id}
                            type="button"
                            className={`launch-view-btn ${view === option.id ? 'active' : ''}`}
                            title={`${option.label} view`}
                            aria-label={`${option.label} view`}
                            aria-pressed={view === option.id}
                            onClick={() => setView(option.id)}
                        >
                            {option.glyph}
                        </button>
                    ))}
                </div>
            </header>

            <div ref={gridRef} className={`launch-grid launch-grid--${view}`}>
                {agents.length === 0 ? (
                    <div className="launch-empty">
                        <div className="launch-empty-glyph" aria-hidden="true">
                            <svg width="30" height="30" viewBox="0 0 24 24" fill="none">
                                <rect x="2.5" y="4" width="19" height="16" rx="2.5" stroke="currentColor" strokeWidth="1.5" />
                                <path d="m6.5 9.5 3 2.5-3 2.5M12 15h5" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
                            </svg>
                        </div>
                        <p>No terminal agents yet</p>
                        <p className="launch-empty-sub">
                            Ask the Launch agent to do something and it will start OpenCode, Claude Code, or Codex here — one
                            terminal per task, each in its own git worktree.
                        </p>
                        <p className="launch-empty-sub launch-empty-hint">
                            Needs the <code>chatoss</code> command — install it from Settings → Launch if you haven’t yet.
                        </p>
                    </div>
                ) : (
                    agents.map((agent) => (
                        <TerminalCard
                            key={agent.id}
                            agent={agent}
                            launch={launch}
                            expanded={expandedId === agent.id}
                            onToggleExpand={() => setExpandedId((current) => (current === agent.id ? null : agent.id))}
                        />
                    ))
                )}
            </div>
        </section>
    );
};

export default LaunchPanel;
