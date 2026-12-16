// Cross-window run-status sync — live agent-run indicator parity (Feature 1).
//
// The persisted content domains (chat/kanban/code/… conversations, boards,
// automations) already sync through lib/db.ts's `content-changed` bus, and the
// module-level SINGLETON stores through lib/singletonSync.ts's `singleton-changed`.
// This is the sibling bus for the PER-WINDOW, IN-MEMORY run registries — the
// `runStatusById` map each chat engine keeps ('running' while a turn streams,
// 'awaiting' while it's paused on an ask_question). Those never touch SQLite, so
// content-sync can't carry them: while a turn is live its window broadcasts
// `run-status-changed`, and every OTHER window mirrors the transient state onto
// its DISPLAY surfaces — the sidebar status dot (running 3-dot / awaiting amber)
// and the transcript "Working…" footer. Remote runs are display-only for Stop
// (no abort control — that acts on the owning window's registry), BUT an
// `ask_question` pause IS answerable from any window: the question card rides
// content-sync into every window, and a `question-answered` event (the second
// bus below) carries the user's reply back to the owning window, which resolves
// its local `runsRef[id].answer` Promise. See `emitQuestionAnswered` +
// `useQuestionAnswerListener` at the bottom of this file.
//
// 🔴 The GREEN "finished-but-unread" dot is deliberately NOT synced here. `unread`
// is a persisted field on the conversation row, so it already crosses windows via
// `content-changed` (and opening a conversation clears it, which likewise
// propagates). A finished run simply DROPS OUT of this overlay's broadcast set,
// and the persisted `unread=true` (already synced) is what lights the green dot.
// This overlay carries only the transient running/awaiting state, so it always
// defers to the durable read/unread truth.
//
// The wire shape mirrors the sibling buses: emits are tagged with the origin
// `source` (window label) and receivers skip their own. One global listener for
// the whole app, registered on first subscribe. Off-desktop (browser preview)
// everything no-ops: no emits, no listener, empty overlay ⇒ every consumer renders
// byte-identically to today.

import { useEffect, useRef, useSyncExternalStore } from 'react';
import { windowLabel } from './windowRole';
import { hasDesktopBridge } from './desktop';
import { reportSleepActivity } from './sleepBlocker';

/** The dock sections whose engines keep a run registry. `apps` is the Create tab
 *  (it reuses the Code engine with the create_chats domain); `remix` is the Code
 *  section's Remix tab + the per-app remix drawer (the remix_chats domain).
 *  Remix needs its OWN wire section even though it renders inside the Code
 *  section: the receiver replaces a (source, section) subset wholesale, so two
 *  engines broadcasting as 'code' from one window would keep wiping each
 *  other's entries in every other window. */
export type RunSection = 'chat' | 'kanban' | 'code' | 'models' | 'connect' | 'auto' | 'apps' | 'remix';

/** The transient run states this overlay carries. `done`/idle are NOT here — see
 *  the file header: the green unread dot rides the persisted content-sync. */
export type RemoteRunStatus = 'running' | 'awaiting';

/** One live run as broadcast on the wire. `startedAt` drives the remote footer's
 *  live elapsed clock; `toolCount`/`tokenEstimate` are optional footer metrics
 *  (a receiver shows them only when present — otherwise just "Working…"). */
export interface RunStatusEntry {
    conversationId: string;
    section: RunSection;
    status: RemoteRunStatus;
    startedAt?: number;
    toolCount?: number;
    tokenEstimate?: number;
}

interface RunStatusChangedEvent {
    source: string; // origin window label — receivers skip their own
    section: RunSection; // the engine that produced this set
    entries: RunStatusEntry[]; // the FULL current active set for (source, section)
}

interface RunStatusClearEvent {
    source: string; // purge EVERY section's entries from this window (close/quit)
}

/** An overlay entry as held by receivers: the wire entry + provenance + freshness. */
export interface RemoteRunEntry extends RunStatusEntry {
    source: string;
    lastHeard: number;
}

// Re-broadcast cadence for still-active runs (keeps receivers from expiring them
// and refreshes any metrics), and the age past which a receiver drops an entry it
// hasn't heard about — a backstop for a source that vanished without a clean clear
// (crash, forced kill). Kept a little above 2× the heartbeat so a single dropped
// emit never expires a healthy run.
const HEARTBEAT_MS = 7000;
const STALE_MS = 20000;
const SWEEP_MS = 5000;

// ── Receiver: the module-level remote overlay ────────────────────────────────
// A single map for the whole window, keyed by conversationId (ids are globally
// unique across sections). Consumers read it through useRemoteRunStatus (backed
// by useSyncExternalStore) so every sidebar + pane re-renders together off one
// source of truth.

const overlay = new Map<string, RemoteRunEntry>();
const subscribers = new Set<() => void>();
let snapshot: ReadonlyMap<string, RemoteRunEntry> = new Map();
let listenerStarted = false;
let sweepTimer: ReturnType<typeof setInterval> | null = null;

const rebuildSnapshot = (): void => {
    snapshot = new Map(overlay);
};

const notify = (): void => {
    rebuildSnapshot();
    for (const fn of subscribers) fn();
};

// Sweep runs only while the overlay is non-empty; it drops entries no window has
// refreshed within STALE_MS and stops itself once the overlay drains.
const ensureSweeper = (): void => {
    if (sweepTimer !== null) return;
    sweepTimer = setInterval(() => {
        const cutoff = Date.now() - STALE_MS;
        let changed = false;
        for (const [id, entry] of overlay) {
            if (entry.lastHeard < cutoff) {
                overlay.delete(id);
                changed = true;
            }
        }
        if (overlay.size === 0 && sweepTimer !== null) {
            clearInterval(sweepTimer);
            sweepTimer = null;
        }
        if (changed) notify();
    }, SWEEP_MS);
};

// Replace the subset of the overlay owned by (source, section) with `entries`.
// This uniformly handles a run finishing (its id drops out of the section's set),
// a section going quiet (empty set), and metric refreshes (same ids, new fields).
const applyChanged = (event: RunStatusChangedEvent): void => {
    const now = Date.now();
    let changed = false;
    for (const [id, entry] of overlay) {
        if (entry.source === event.source && entry.section === event.section) {
            overlay.delete(id);
            changed = true;
        }
    }
    for (const entry of event.entries) {
        overlay.set(entry.conversationId, { ...entry, source: event.source, lastHeard: now });
        changed = true;
    }
    if (changed) {
        if (overlay.size > 0) ensureSweeper();
        notify();
    }
};

// Purge every entry a window owns — fired on that window's close/quit so a run
// that was mid-flight when the window vanished doesn't linger as a ghost dot.
const applyClear = (source: string): void => {
    let changed = false;
    for (const [id, entry] of overlay) {
        if (entry.source === source) {
            overlay.delete(id);
            changed = true;
        }
    }
    if (changed) notify();
};

const ensureListener = (): void => {
    if (listenerStarted || !hasDesktopBridge()) return;
    listenerStarted = true;
    void import('@tauri-apps/api/event')
        .then(({ listen }) => {
            void listen<RunStatusChangedEvent>('run-status-changed', (event) => {
                const payload = event.payload;
                if (!payload || payload.source === windowLabel()) return; // our own emit
                applyChanged(payload);
            });
            void listen<RunStatusClearEvent>('run-status-clear', (event) => {
                const payload = event.payload;
                if (!payload || payload.source === windowLabel()) return;
                applyClear(payload.source);
            });
            // A window that closes/quits mid-run can't always emit its own clear in
            // time; the shell broadcasts these lifecycle events with the closing
            // label, so we purge that source here too (belt-and-suspenders with the
            // STALE_MS sweep and the beforeunload clear on the emitting side).
            void listen<{ label?: string } | string>('window-will-close', (event) => {
                const label = typeof event.payload === 'string' ? event.payload : event.payload?.label;
                if (label && label !== windowLabel()) applyClear(label);
            });
        })
        .catch(() => {});
};

const subscribe = (fn: () => void): (() => void) => {
    ensureListener();
    subscribers.add(fn);
    return () => {
        subscribers.delete(fn);
    };
};

/** The current cross-window run overlay, keyed by conversationId. Empty (and
 *  never populated) off-desktop. Consumers merge it UNDER their own local run
 *  status and OVER the persisted unread flag (see the sidebar derivation). */
export function useRemoteRunStatus(): ReadonlyMap<string, RemoteRunEntry> {
    return useSyncExternalStore(subscribe, () => snapshot, () => snapshot);
}

// ── Emitter: broadcast this window's live runs ───────────────────────────────

const emitChanged = (section: RunSection, entries: RunStatusEntry[]): void => {
    if (!hasDesktopBridge()) return;
    void import('@tauri-apps/api/event')
        .then(({ emit }) =>
            emit('run-status-changed', {
                source: windowLabel(),
                section,
                entries,
            } satisfies RunStatusChangedEvent),
        )
        .catch(() => {
            // best-effort; a missed emit only delays a cross-window refresh, and the
            // heartbeat re-sends the current set shortly after.
        });
};

const emitClear = (): void => {
    if (!hasDesktopBridge()) return;
    void import('@tauri-apps/api/event')
        .then(({ emit }) => emit('run-status-clear', { source: windowLabel() } satisfies RunStatusClearEvent))
        .catch(() => {});
};

/** Optional per-run metrics a section can surface for the remote footer. */
export interface RunMetrics {
    toolCount?: number;
    tokenEstimate?: number;
}

/**
 * Broadcast this window's live runs for one section whenever its `runStatusById`
 * changes, plus a low-frequency heartbeat so receivers keep the entries fresh and
 * the footer's elapsed clock stays anchored. Tracks each run's `startedAt` itself
 * (first time an id is seen active) so the timestamp is stable across
 * running↔awaiting flips and heartbeats.
 *
 * Called once per engine instance (all live in App.tsx for the app's lifetime).
 * No-op off-desktop: no emits ever leave the single preview window.
 */
export function useRunStatusBroadcast(
    section: RunSection,
    runStatusById: Record<string, RemoteRunStatus>,
    getMetrics?: (conversationId: string) => RunMetrics | undefined,
): void {
    // Stable per-id start timestamps for this section's runs.
    const startedAtRef = useRef<Map<string, number>>(new Map());
    const getMetricsRef = useRef(getMetrics);
    getMetricsRef.current = getMetrics;
    // Latest registry, read via a ref so the heartbeat interval (whose effect deps
    // don't include the map's contents) always broadcasts the CURRENT set — e.g. a
    // second run starting while another is already active must not be dropped.
    const runStatusRef = useRef(runStatusById);
    runStatusRef.current = runStatusById;

    // Build the current wire set from the latest runStatusById + tracked startedAt.
    const buildEntries = (): RunStatusEntry[] => {
        const current = runStatusRef.current;
        const started = startedAtRef.current;
        const now = Date.now();
        const activeIds = new Set(Object.keys(current));
        // Forget starts for ids that are no longer active.
        for (const id of [...started.keys()]) {
            if (!activeIds.has(id)) started.delete(id);
        }
        const entries: RunStatusEntry[] = [];
        for (const [conversationId, status] of Object.entries(current)) {
            let startedAt = started.get(conversationId);
            if (startedAt === undefined) {
                startedAt = now;
                started.set(conversationId, startedAt);
            }
            const metrics = getMetricsRef.current?.(conversationId);
            entries.push({
                conversationId,
                section,
                status,
                startedAt,
                toolCount: metrics?.toolCount,
                tokenEstimate: metrics?.tokenEstimate,
            });
        }
        return entries;
    };

    // Emit on every transition of this section's registry. Serializing the map to
    // a dependency-stable string keeps the effect from firing on unrelated renders
    // while still catching every running/awaiting change.
    const signature = JSON.stringify(runStatusById);
    useEffect(() => {
        if (!hasDesktopBridge()) return;
        emitChanged(section, buildEntries());
        // buildEntries reads refs + the current runStatusById captured by `signature`.
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [section, signature]);

    // Heartbeat: while anything is active, re-broadcast the current set so receivers
    // refresh lastHeard (and any metrics) and never expire a healthy run.
    const hasActive = Object.keys(runStatusById).length > 0;

    // ── Keep-awake (Kanban card 8) ───────────────────────────────────────────
    // This hook is the ONE place every chat engine's run registry is already
    // funnelled (App.tsx calls it once per engine, at the app root, for the
    // app's lifetime), so it is where "an agent turn is in flight" is reported
    // to the OS sleep assertion. Doing it here rather than in a section
    // component is deliberate: the Code sidebar unmounts on a section switch,
    // and an assertion whose lifetime hung off a mounted view would drop the
    // moment the user looked at another section mid-run. See lib/sleepBlocker.ts.
    // Not gated on hasDesktopBridge(): the store is inert off-desktop anyway.
    useEffect(() => {
        reportSleepActivity(section, hasActive);
        return () => reportSleepActivity(section, false);
    }, [section, hasActive]);

    useEffect(() => {
        if (!hasDesktopBridge() || !hasActive) return;
        const id = setInterval(() => emitChanged(section, buildEntries()), HEARTBEAT_MS);
        return () => clearInterval(id);
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [section, hasActive]);

    // On unmount, retract this section's entries from receivers (empty set for
    // (source, section)). Window-close/quit additionally fire the global clear.
    useEffect(() => {
        if (!hasDesktopBridge()) return;
        return () => emitChanged(section, []);
    }, [section]);
}

// ── Cross-window question ANSWERS ───────────────────────────────────────────
// The overlay above is DISPLAY-ONLY for remote runs (sidebar dots, the
// "Working…" footer) — but an `ask_question` pause is the one case where a
// remote run NEEDS an input affordance: the question card syncs into every
// window via content-sync, so the user can read it anywhere, yet the answer
// Promise lives only in the OWNING window's `runsRef` (per-window in-memory).
// Clicking an option in a non-owning window used to be a silent no-op because
// `runsRef.current.get(id)` returned undefined there.
//
// This second event carries an answer from whichever window the user answers
// in back to the window that owns the run. The owning window resolves its
// local `runsRef[id].answer`; the answering window emits instead of resolving
// locally (so there's no double-resolution). Wire shape mirrors the sibling
// buses: tagged with the origin `source` (window label), receivers skip their
// own. No-op off-desktop (the single preview window owns every run locally).

interface QuestionAnsweredEvent {
    source: string; // origin window label — the owning window skips its own
    conversationId: string;
    answer: string;
}

/** Emit a cross-window `question-answered` event so the window that OWNS the
 *  run can resolve its local `runsRef[id].answer` Promise. Called by an
 *  engine's `answerActive`/`answerActiveQuestion` ONLY when the run is remote
 *  (this window doesn't own it — `runsRef` has no entry for the id). No-op
 *  off-desktop. Best-effort: a missed emit just leaves the question unanswered
 *  (the owning window's run is still live; the user can answer there too). */
export const emitQuestionAnswered = (conversationId: string, answer: string): void => {
    if (!hasDesktopBridge()) return;
    void import('@tauri-apps/api/event')
        .then(({ emit }) =>
            emit('question-answered', {
                source: windowLabel(),
                conversationId,
                answer,
            } satisfies QuestionAnsweredEvent),
        )
        .catch(() => {});
};

/** A live run's machinery, as held by an engine's `runsRef`. Re-declared here
 *  so the listener below can resolve the answer without each engine exporting
 *  its own ref type. Structurally identical to every engine's
 *  `Map<id, { abort; answer?; … }>`. */
export interface QuestionRunHandle {
    abort?: AbortController;
    answer?: (answer: string | null) => void;
}

/**
 * Listen for cross-window `question-answered` events and resolve the matching
 * local run's answer Promise. Called once per engine instance (each engine
 * owns the runs that STARTED in this window, so only it can resolve them).
 *
 * The listener skips events this window itself emitted (same `source`) to avoid
 * double-resolution, and ignores ids this window doesn't track (a remote run
 * answering another remote run — the owning window handles it). No-op
 * off-desktop: no listener is registered, so the single preview window resolves
 * every answer locally via `runsRef` as before.
 *
 * `getHandle` reads the engine's `runsRef` lazily (a stable ref accessor) so the
 * listener always sees the CURRENT registry without re-subscribing.
 */
export function useQuestionAnswerListener(getHandle: (conversationId: string) => QuestionRunHandle | undefined): void {
    const getHandleRef = useRef(getHandle);
    getHandleRef.current = getHandle;
    useEffect(() => {
        if (!hasDesktopBridge()) return;
        let unlisten: (() => void) | undefined;
        let cancelled = false;
        void import('@tauri-apps/api/event')
            .then(({ listen }) => {
                if (cancelled) return;
                void listen<QuestionAnsweredEvent>('question-answered', (event) => {
                    const payload = event.payload;
                    if (!payload || payload.source === windowLabel()) return; // our own emit
                    const handle = getHandleRef.current(payload.conversationId);
                    // Only the owning window has a live answer handler; resolve
                    // there and leave it to re-stream the turn. A missing handle
                    // means this window isn't the owner — the owner resolves it.
                    handle?.answer?.(payload.answer);
                }).then((fn) => {
                    unlisten = fn;
                });
            })
            .catch(() => {});
        return () => {
            cancelled = true;
            unlisten?.();
        };
    }, []);
}

// ── Window-lifetime clear ────────────────────────────────────────────────────
// A closing/quitting window broadcasts a global clear so peers drop its runs
// immediately rather than waiting out STALE_MS. Registered once, best-effort;
// the receiver side also purges on the shell's `window-will-close` event.
let unloadHooked = false;
export const installRunStatusUnloadClear = (): void => {
    if (unloadHooked || typeof window === 'undefined' || !hasDesktopBridge()) return;
    unloadHooked = true;
    window.addEventListener('beforeunload', () => emitClear());
    window.addEventListener('pagehide', () => emitClear());
};
