/* ──────────────────────────────────────────────────────────────────────────
 * OrchestratorBar — the Orchestrate-mode visual, pinned to the shell's
 * TOP-RIGHT corner (where the proposed-task chips live) so it doesn't take up
 * chat-column space. One glass card: an orchestrator header, a vertical spine of
 * sub-agent nodes beneath it, and the selected sub-agent's live transcript at the
 * bottom. Each node shows its task + model + live status; clicking it opens the
 * transcript (engine.setSelectedSubagentId).
 *
 * Status comes from the engine's runStatusById (running / awaiting) overlaid on
 * the orchestratorSubagents registry (done / failed / stopped), so nodes pulse
 * live and settle correctly.
 *
 * 🔴 LAYOUT INVARIANT — the transcript is ALWAYS fully in view. The card is bounded
 * to the chat pane (max-height in CSS, measured against .code-chat-pane, which is
 * position:relative), and inside it the node list and the transcript SHARE that
 * budget via flexbox: the list shrinks and scrolls, the transcript holds a floor.
 * Do NOT give the transcript a `vh` cap — that was the original bug: `46vh` ignores
 * both the card's 44px top offset AND the height of the node rows above it, so with
 * a few sub-agents the panel ran off the bottom of the window. And do NOT cap the
 * node list at a fixed pixel height: the previous attempt at that (max-height:214px
 * + overflow-y:auto directly on .orch-subs) cut rows in half AND silently collapsed
 * the layout from two nodes per row to one, because the scrollbar ate 8px out of a
 * budget that was exactly 2×168+10=346px. Both are fixed by flex, not magic numbers.
 *
 * The tree edges are pure CSS (a spine on .orch-subs + an elbow tick per node), not
 * a measured SVG. The old version measured every node with getBoundingClientRect in
 * a ResizeObserver to draw an SVG bus — brittle, and it re-laid-out on every spawn.
 *
 * Theming: this component uses ONLY the app's real design tokens (--surface,
 * --elevated, --text, --text-2, --muted, --faint, --border, --blue, --green,
 * --amber, --danger) — never the undefined --bg-card/--bg-elevated that made the
 * nodes render as unreadable white boxes in dark mode.
 * ──────────────────────────────────────────────────────────────────────── */

import React, { useEffect, useMemo, useRef, useState } from 'react';
import type { CodeChatEngine } from './useChat';
import type { SubagentStatus } from '../lib/orchestratorTools';
import SubAgentTranscript from './SubAgentTranscript';
import './OrchestratorBar.css';

interface OrchestratorBarProps {
    engine: CodeChatEngine;
    /** The orchestrator conversation id (the active conversation in Orchestrate mode). */
    orchestratorId: string;
    /** The orchestrator's model display name, for the root node. */
    model: string;
    /**
     * When proposed task chips are present in the top-right corner, the orchestrator
     * bar must render BELOW them (otherwise its z-index:26 covers the z-index:25
     * chips and the user can't see or interact with the proposed tasks). This is the
     * pixel `top` to use instead of the CSS default (44px / 56px). The matching
     * `max-height` (which the CSS derives from that same top offset) is recomputed
     * inline so the card still fits the window when pushed down. Omit/undefined ⇒ the
     * bar stays in its normal corner position.
     */
    topOffset?: number;
}

const baseName = (path: string): string => path.split(/[\\/]/).filter(Boolean).pop() ?? path;

const StopIcon: React.FC = () => (
    <svg width="11" height="11" viewBox="0 0 13 13" fill="none" aria-hidden="true">
        <rect x="2.5" y="2.5" width="8" height="8" rx="1.6" fill="currentColor" />
    </svg>
);

const STATUS_LABEL: Record<string, string> = {
    running: 'running',
    awaiting: 'awaiting',
    done: 'done',
    failed: 'failed',
    stopped: 'stopped',
};

// 🎼 A sub-agent whose turn was CUT OFF by a web-view restart / app close is registry
// `stopped` + `interrupted` (turn/reloadRecovery.ts) — say so instead of the generic
// "stopped", which reads as the user having pressed Stop.
const statusLabelOf = (entry: { status: SubagentStatus; interrupted?: boolean }): string =>
    entry.interrupted && entry.status === 'stopped' ? 'interrupted' : STATUS_LABEL[entry.status];

const OrchestratorBar: React.FC<OrchestratorBarProps> = ({ engine, orchestratorId, model, topOffset }) => {
    const subs = engine.orchestratorSubagents[orchestratorId] ?? [];
    const selectedId = engine.selectedSubagentId;

    // The sub-agent tree starts expanded so the animated nodes are visible as they
    // spawn; the user can collapse it to just the pill (with a live count) via the
    // toggle on the orchestrator node.
    const [expanded, setExpanded] = useState(true);

    // 🔴 Resizable transcript panel. `null` = the panel uses its default flex
    // layout (flex: 1 1 0; min-height: 240px — see .orch-sub-panel in CSS), where it
    // grows into whatever height the node list doesn't need. A number overrides
    // that with an explicit pixel height applied via inline style. The user drags
    // the gray bar at the TOP of the panel (onPointerDown → document pointermove/
    // pointerup) to grow the panel upward (dragging up increases height) and
    // shrink it back; double-click resets to the default (null). The height is
    // clamped to [MIN_PANEL_HEIGHT, maxHeight], where maxHeight is measured against
    // the card's available height so the panel can never grow past the window.
    const [panelHeight, setPanelHeight] = useState<number | null>(null);
    const MIN_PANEL_HEIGHT = 240;
    // Refs used during a drag so we don't re-create the document listeners each
    // move (the handlers close over the start position + starting height once).
    const dragStateRef = useRef<{ startY: number; startHeight: number; card: HTMLElement } | null>(null);

    const onDragPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
        // Only the primary button starts a drag — ignore middle/right.
        if (e.button !== 0) return;
        const panel = e.currentTarget.parentElement as HTMLDivElement | null;
        if (!panel) return;
        // Walk up to the card (.orch-card) to measure the available height.
        const card = panel.closest('.orch-card') as HTMLElement | null;
        if (!card) return;
        // The starting height is the panel's current rendered height (its
        // computed pixel height, whether that came from flex layout or a prior
        // drag). This makes the drag feel continuous regardless of how the panel
        // was sized at pointer-down.
        const startHeight = panel.getBoundingClientRect().height;
        dragStateRef.current = { startY: e.clientY, startHeight, card };
        // Prevent the browser from starting a text/image selection or scrolling
        // the page while we're in a drag gesture.
        e.preventDefault();
        // Capture so we keep getting move/up events even if the pointer leaves the bar.
        e.currentTarget.setPointerCapture?.(e.pointerId);

        const onMove = (ev: PointerEvent) => {
            const st = dragStateRef.current;
            if (!st) return;
            const deltaY = ev.clientY - st.startY;
            // Dragging UP = negative deltaY, and the panel sits at the BOTTOM of
            // the card, so the panel should GROW as the pointer moves up:
            // height = startHeight - deltaY. Cap the panel at 70% of the card
            // height — the node list keeps the other 30% and never disappears,
            // and the floor is MIN_PANEL_HEIGHT so the panel can never collapse
            // below its readable minimum.
            const cardHeight = st.card.getBoundingClientRect().height;
            const maxHeight = Math.round(cardHeight * 0.7);
            const clamped = Math.max(MIN_PANEL_HEIGHT, Math.min(maxHeight, st.startHeight - deltaY));
            setPanelHeight(clamped);
        };

        const onUp = (ev: PointerEvent) => {
            document.removeEventListener('pointermove', onMove);
            document.removeEventListener('pointerup', onUp);
            // Release capture if we still hold it.
            try { (ev.target as HTMLElement).releasePointerCapture?.(ev.pointerId); } catch { /* ignore */ }
            dragStateRef.current = null;
        };

        document.addEventListener('pointermove', onMove);
        document.addEventListener('pointerup', onUp);
    };

    const onDragDoubleClick = () => {
        // Reset to the default flex layout (no explicit height).
        setPanelHeight(null);
    };

    // Overlay the live run status on the registry's settled status so a node
    // pulses the instant its sub-agent starts and flips the moment it settles.
    const liveSubs = useMemo(
        () =>
            (subs ?? []).map((entry) => {
                const live = engine.runStatusById?.[entry.id];
                let status = entry.status;
                if (live === 'running') status = 'running';
                else if (live === 'awaiting') status = 'awaiting';
                // When the sub-agent is no longer running/awaiting and the
                // registry still says 'running' (stamped at spawn and never
                // updated), settle it based on whether it has a final assistant
                // message — done if it produced output, failed otherwise. This
                // prevents nodes from being stuck on "running" after the turn
                // ends.
                else if (status === 'running') {
                    try {
                        const subConv = (engine.conversations ?? []).find((c) => c.id === entry.id);
                        const msgs = subConv?.messages;
                        const hasAssistant = Array.isArray(msgs) && msgs.some(
                            (m) => m && m.role === 'assistant' && ((m.content ?? '').trim() || m.runningTool),
                        );
                        status = hasAssistant ? 'done' : 'failed';
                    } catch {
                        status = 'done';
                    }
                }
                return { ...entry, status };
            }),
        // eslint-disable-next-line react-hooks/exhaustive-deps
        [subs, engine.runStatusById, engine.conversations],
    );

    const orchestratorRunning = engine.runStatusById[orchestratorId] === 'running';
    const orchestratorAwaiting = engine.runStatusById[orchestratorId] === 'awaiting';
    const orchestratorStatus: SubagentStatus = orchestratorRunning ? 'running' : orchestratorAwaiting ? 'awaiting' : 'done';

    const runningCount = liveSubs.filter((entry) => entry.status === 'running' || entry.status === 'awaiting').length;

    // The currently-selected sub-agent entry (drives the single inline transcript panel
    // rendered below the node grid).
    const selectedEntry = selectedId ? liveSubs.find((entry) => entry.id === selectedId) ?? null : null;

    // When the transcript panel is open, the bar gets a definite height so the card
    // stretches and the panel auto-fills the available space (instead of sitting at
    // its 240px min-height until the user drags the handle).
    const transcriptOpen = Boolean(selectedId && selectedEntry);

    // The node list scrolls internally only when the card runs out of vertical room
    // (see the layout invariant at the top of this file). Two behaviors on it:
    //   • auto-stick to the newest node as sub-agents spawn, unless the user has
    //     scrolled up to read earlier ones;
    //   • edge fades, shown only on the side that actually has hidden rows, so the
    //     list never *looks* clipped mid-row when it isn't.
    const subsRef = useRef<HTMLDivElement>(null);
    const userScrolledUpRef = useRef(false);
    const [edges, setEdges] = useState<{ top: boolean; bottom: boolean }>({ top: false, bottom: false });

    // ── Dismissing the transcript ────────────────────────────────────────────────
    // Three ways out, because the panel covers most of the card once open: the X in
    // its header (SubAgentTranscript, shown in both variants), Escape, and a click
    // anywhere outside the card. Re-clicking the selected node also toggles it, but
    // that one is undiscoverable and the node can be scrolled out of view.
    const cardRef = useRef<HTMLDivElement>(null);
    useEffect(() => {
        if (!selectedId) return;
        const onKeyDown = (e: KeyboardEvent) => {
            if (e.key === 'Escape') engine.setSelectedSubagentId(null);
        };
        // `mousedown`, not `click`: a click whose press started inside the card but
        // released outside (a drag, a text selection that runs past the edge) would
        // otherwise dismiss the panel mid-gesture.
        const onPointerDown = (e: MouseEvent) => {
            const card = cardRef.current;
            if (card && !card.contains(e.target as Node)) engine.setSelectedSubagentId(null);
        };
        window.addEventListener('keydown', onKeyDown);
        // Capture phase so we still see the event if a handler below stops propagation.
        window.addEventListener('mousedown', onPointerDown, true);
        return () => {
            window.removeEventListener('keydown', onKeyDown);
            window.removeEventListener('mousedown', onPointerDown, true);
        };
        // engine identity changes every render; setSelectedSubagentId is stable.
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [selectedId]);

    const syncEdges = () => {
        const list = subsRef.current;
        if (!list) return;
        const top = list.scrollTop > 1;
        const bottom = list.scrollHeight - list.scrollTop - list.clientHeight > 1;
        setEdges((prev) => (prev.top === top && prev.bottom === bottom ? prev : { top, bottom }));
    };

    useEffect(() => {
        if (!expanded) {
            setEdges({ top: false, bottom: false });
            return;
        }
        const list = subsRef.current;
        if (!list) return;
        // Stick to the newest node unless the user scrolled up to read earlier rows.
        const nearBottom = list.scrollHeight - list.scrollTop - list.clientHeight <= 24;
        if (nearBottom) userScrolledUpRef.current = false;
        if (!userScrolledUpRef.current) list.scrollTop = list.scrollHeight;
        syncEdges();
        // The available height changes when the transcript panel opens/closes and
        // when the window resizes, so observe rather than only reacting to spawns.
        const ro = new ResizeObserver(syncEdges);
        ro.observe(list);
        return () => ro.disconnect();
    }, [expanded, liveSubs.length, selectedId]);

    // 🔴 Bring the selected node into view inside the list. Selecting a node opens the
    // transcript below, which SHRINKS the list — so the node you just clicked could
    // scroll out of sight, leaving the transcript with no visible connection to what
    // it belongs to. Runs after the shrink (the layout effect ordering matters here).
    useEffect(() => {
        if (!expanded || !selectedId) return;
        const list = subsRef.current;
        const node = list?.querySelector<HTMLElement>(`[data-sub-id="${selectedId}"]`);
        if (!list || !node) return;
        // Manual math instead of scrollIntoView: the latter also scrolls ANCESTORS,
        // which would drag the whole chat pane around.
        const nodeTop = node.offsetTop;
        const nodeBottom = nodeTop + node.offsetHeight;
        if (nodeTop < list.scrollTop) list.scrollTop = nodeTop - 4;
        else if (nodeBottom > list.scrollTop + list.clientHeight) {
            list.scrollTop = nodeBottom - list.clientHeight + 4;
        }
        userScrolledUpRef.current = true; // don't yank back to the newest node
    }, [expanded, selectedId]);

    return (
        <div
            className="orchestrator-bar"
            role="region"
            aria-label="Orchestrator and sub-agents"
            style={
                topOffset != null
                    ? {
                          top: `${topOffset}px`,
                          // The CSS derives max-height from its 44px top offset
                          // (calc(100% - 44px - 14px)); now that we've pushed the bar
                          // down below the task chips, recompute it against the new
                          // top so the card still fits the window.
                          maxHeight: `calc(100% - ${topOffset}px - 14px)`,
                          // Stretch to fill available height when the transcript is
                          // open, so the panel grows instead of sitting at min-height.
                          ...(transcriptOpen ? { height: `calc(100% - ${topOffset}px - 14px)` } : {}),
                      }
                    : transcriptOpen
                      ? { height: 'calc(100% - 44px - 14px)' }
                      : undefined
            }
        >
            {/* One glass card holds the header, the node list, and the transcript, so
                they read as a single surface over the chat instead of scattered chips —
                and so ONE bounded flex column can share its height between them. */}
            <div className="orch-card" ref={cardRef}>
            {/* Orchestrator header — the top node, always visible at the corner. */}
            <div className="orch-root-row">
                <div className="orch-node orch-node--root" data-status={orchestratorStatus}>
                    <span className="orch-node-glyph" aria-hidden="true">
                        {orchestratorRunning ? <SpinnerGlyph /> : orchestratorAwaiting ? <AwaitingGlyph /> : <IdleGlyph />}
                    </span>
                    <span className="orch-node-label">
                        <span className="orch-node-title">Orchestrator</span>
                        <span className="orch-node-model">{model || 'default model'}</span>
                    </span>
                    {liveSubs.length > 0 && (
                        <button
                            type="button"
                            className="orch-toggle"
                            onClick={() => setExpanded((value) => !value)}
                            aria-expanded={expanded}
                            title={expanded ? 'Collapse sub-agents' : `Show ${liveSubs.length} sub-agent${liveSubs.length === 1 ? '' : 's'}`}
                            aria-label={expanded ? 'Collapse sub-agents' : 'Expand sub-agents'}
                        >
                            <span className={`orch-toggle-count ${runningCount > 0 ? 'is-live' : ''}`}>
                                {runningCount > 0 ? `${runningCount}/${liveSubs.length}` : liveSubs.length}
                            </span>
                            <ChevronGlyph up={expanded} />
                        </button>
                    )}
                </div>
            </div>

            {/* Sub-agent tree — expands beneath the pill. */}
            {expanded && liveSubs.length > 0 && (
                <div className="orch-tree">
                    <div
                        className={`orch-subs-wrap ${edges.top ? 'has-top' : ''} ${edges.bottom ? 'has-bottom' : ''}`}
                    >
                        <div
                            className="orch-subs"
                            ref={subsRef}
                            onScroll={(e) => {
                                const el = e.currentTarget;
                                const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight <= 24;
                                userScrolledUpRef.current = !nearBottom;
                                syncEdges();
                            }}
                        >
                            {liveSubs.map((entry) => {
                                const selected = entry.id === selectedId;
                                const canStop = entry.status === 'running' || entry.status === 'awaiting';
                                const flowing = entry.status === 'running' || entry.status === 'awaiting';
                                return (
                                    <div
                                        key={entry.id}
                                        className={`orch-sub-wrap ${flowing ? 'is-flowing' : ''}`}
                                        data-status={entry.status}
                                        data-sub-id={entry.id}
                                    >
                                        <div
                                            className={`orch-node orch-node--sub ${selected ? 'is-selected' : ''}`}
                                            data-status={entry.status}
                                            title={entry.summary ?? `${entry.task} · ${statusLabelOf(entry)}`}
                                        >
                                            <button
                                                type="button"
                                                className="orch-node-main"
                                                onClick={() => engine.setSelectedSubagentId(selected ? null : entry.id)}
                                            >
                                                <span className="orch-node-glyph" aria-hidden="true">
                                                    <SubStatusDot status={entry.status} />
                                                </span>
                                                <span className="orch-node-label">
                                                    <span className="orch-node-title" title={entry.task}>
                                                        {entry.task}
                                                    </span>
                                                    <span className="orch-node-model">
                                                        {entry.model || 'default'} · {statusLabelOf(entry)}
                                                        {entry.branch ? ` · ${baseName(entry.branch)}` : ''}
                                                    </span>
                                                </span>
                                                <span className="orch-node-open" aria-hidden="true">
                                                    {selected ? '▾' : '▸'}
                                                </span>
                                            </button>
                                            {canStop && (
                                                <button
                                                    type="button"
                                                    className="orch-node-stop"
                                                    title="Stop this sub-agent"
                                                    aria-label="Stop sub-agent"
                                                    onClick={(e) => {
                                                        e.stopPropagation();
                                                        engine.stopSubagent(orchestratorId, entry.id);
                                                    }}
                                                >
                                                    <StopIcon />
                                                </button>
                                            )}
                                        </div>
                                    </div>
                                );
                            })}
                        </div>
                    </div>
                    {/* Live transcript — ONE panel, always the last child of the card, so
                        it is bounded by the card and can never run off the bottom of the
                        window. It flex-grows into whatever height the node list doesn't
                        need and scrolls internally (.subagent-thread). Rendering it here
                        rather than inside a node also keeps exactly one panel on screen.

                        The panel is resizable via the gray drag bar at its very top
                        (.orch-sub-drag). When `panelHeight` is null the panel uses its
                        default flex layout; when set, an explicit height overrides it. */}
                    {selectedId && selectedEntry && (
                        <div
                            className="orch-sub-panel"
                            style={panelHeight != null ? { height: panelHeight, flex: '0 0 auto' } : undefined}
                        >
                            {/* Gray drag handle — drag UP to grow the panel, DOWN to
                                shrink it back; double-click resets to default height. */}
                            <div
                                className="orch-sub-drag"
                                onPointerDown={onDragPointerDown}
                                onDoubleClick={onDragDoubleClick}
                                role="separator"
                                aria-orientation="horizontal"
                                aria-label="Drag to resize sub-agent transcript panel"
                                tabIndex={0}
                            />
                            <SubAgentTranscript engine={engine} subagentId={selectedId} inline />
                        </div>
                    )}
                </div>
            )}

            {/* Empty state — a one-line hint under the pill until the orchestrator
                spawns its first sub-agent, so the mode is discoverable. */}
            {liveSubs.length === 0 && (
                <div className="orch-empty">
                    The orchestrator will spawn sub-agents here as it delegates — each runs in its own worktree.
                </div>
            )}
            </div>
        </div>
    );
};

// ── Small inline SVG glyphs (animated via CSS). ────────────────────────────

const SpinnerGlyph: React.FC = () => (
    <svg width="15" height="15" viewBox="0 0 16 16" fill="none" className="orch-spin">
        <circle cx="8" cy="8" r="6" stroke="currentColor" strokeWidth="1.6" strokeOpacity="0.25" />
        <path d="M8 2a6 6 0 0 1 6 6" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
    </svg>
);

const AwaitingGlyph: React.FC = () => (
    <svg width="15" height="15" viewBox="0 0 16 16" fill="none">
        <circle cx="8" cy="8" r="5.5" stroke="currentColor" strokeWidth="1.6" className="orch-pulse" />
    </svg>
);

const IdleGlyph: React.FC = () => (
    <svg width="15" height="15" viewBox="0 0 16 16" fill="none">
        <circle cx="8" cy="8" r="5.5" stroke="currentColor" strokeWidth="1.6" />
        <circle cx="8" cy="8" r="2" fill="currentColor" />
    </svg>
);

const ChevronGlyph: React.FC<{ up: boolean }> = ({ up }) => (
    <svg width="12" height="12" viewBox="0 0 16 16" fill="none" className={`orch-chevron ${up ? 'is-up' : ''}`}>
        <path d="M4 6l4 4 4-4" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
);

const SubStatusDot: React.FC<{ status: SubagentStatus }> = ({ status }) => {
    if (status === 'running') return <SpinnerGlyph />;
    if (status === 'awaiting') return <AwaitingGlyph />;
    if (status === 'done') {
        return (
            <svg width="15" height="15" viewBox="0 0 16 16" fill="none">
                <circle cx="8" cy="8" r="6" fill="currentColor" fillOpacity="0.16" />
                <path d="M5 8l2 2 4-4" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
        );
    }
    // failed / stopped
    return (
        <svg width="15" height="15" viewBox="0 0 16 16" fill="none">
            <circle cx="8" cy="8" r="5.5" stroke="currentColor" strokeWidth="1.6" />
            <path d="M6 6l4 4M10 6l-4 4" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
        </svg>
    );
};

export default OrchestratorBar;
