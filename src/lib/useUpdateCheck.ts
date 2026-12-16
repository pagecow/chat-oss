// Drives update checks + the download/install lifecycle, and exposes them to
// the UI. The check + install primitives live in lib/updateCheck.ts (pure,
// Tauri-backed); this hook owns the schedule, the shared React state, and the
// user actions (start the update, restart after install).
//
// Multiple components mount this hook (the dock's Update button + Settings).
// To avoid parallel checks and to keep one coherent download in flight, the
// scheduler + state is a MODULE-LEVEL singleton: the first mount kicks off the
// cadence; every other mount subscribes to the same store. Only one check runs
// at a time (guarded by inFlight), and a download, once started, is never
// interrupted by a background re-check.
//
// LIVE DETECTION (why users see the button without relaunching): WKWebView
// aggressively throttles background timers, so a long interval alone can go
// hours without firing while the app sits unfocused. So we lean on WINDOW
// FOCUS as the primary nudge — every time the user returns to the app we
// re-check (throttled so rapid focus/blur can't spam it) — backed by a modest
// interval for the case where the app stays focused for a long stretch.

import { useCallback, useSyncExternalStore, useRef } from 'react';
import {
    performUpdateCheck,
    downloadAndInstallUpdate,
    relaunchApp,
    initialUpdateState,
    type UpdateState,
} from './updateCheck';
import { isLeaderWindow, windowLabel } from './windowRole';
import { hasDesktopBridge } from './desktop';

// Re-check every 20 min while focused (down from the old 6h) — the button now
// self-installs, so surfacing it promptly actually matters.
const CHECK_INTERVAL_MS = 20 * 60 * 1000;
// Don't re-check on focus more than once per 45s, so alt-tabbing can't hammer
// the endpoint.
const FOCUS_THROTTLE_MS = 45 * 1000;

// ── Cross-window update-state sync ──────────────────────────────────────────
// The leader polls for updates + owns the download/install/relaunch (so N open
// windows don't each check or race the install). But its `sharedState` lives in
// the leader's own JS context — secondary windows have their OWN module-level
// `sharedState` starting at 'idle' and never poll, so the Update button never
// appeared there even after the leader found an update. Now the leader
// broadcasts 'update-state-changed' (with its label) whenever its state moves,
// and every other window applies the remote state so the button + progress
// show in ALL windows. A secondary window that wants to start the update
// broadcasts 'update-start-requested' so the LEADER (the only window that
// should download/install) acts on it — keeping a single download in flight.
// Off-desktop everything no-ops.

const STATE_EVENT = 'update-state-changed';
const START_EVENT = 'update-start-requested';
const STATE_LISTENER_STARTED = { current: false };
const START_LISTENER_STARTED = { current: false };

// ── Module-level shared store ────────────────────────────────────────────────
let sharedState: UpdateState = initialUpdateState;
let inFlight = false;
let lastCheckAt = 0;
const listeners = new Set<() => void>();
let intervalId: number | null = null;
let focusHandler: (() => void) | null = null;

const emit = () => {
    for (const l of listeners) l();
};

const setState = (next: UpdateState) => {
    sharedState = next;
    emit();
    // Leader broadcasts so secondary windows mirror the button/progress. The
    // listener below applies remote state here; we skip our own emit by label.
    if (isLeaderWindow()) broadcastState(next);
};

const broadcastState = (state: UpdateState): void => {
    if (!hasDesktopBridge()) return;
    void import('@tauri-apps/api/event')
        .then(({ emit }) =>
            emit(STATE_EVENT, { source: windowLabel(), state } satisfies {
                source: string;
                state: UpdateState;
            }),
        )
        .catch(() => {});
};

// Import windowLabel at the top level (with isLeaderWindow) for clarity.

// Apply a remote state broadcast from the leader. A secondary window mirrors
// the leader's status (available / downloading / ready / error …) so the Update
// button + progress render in every window, not just the leader. We do NOT
// touch `pendingUpdate` (the non-serializable Update handle) — only the leader
// can actually install, so it owns that. Secondary windows just display.
const applyRemoteState = (state: UpdateState): void => {
    sharedState = state;
    emit();
};

const ensureStateListener = (): void => {
    if (STATE_LISTENER_STARTED.current || !hasDesktopBridge()) return;
    STATE_LISTENER_STARTED.current = true;
    void import('@tauri-apps/api/event')
        .then(({ listen }) =>
            listen<{ source: string; state: UpdateState }>(STATE_EVENT, (event) => {
                const payload = event.payload;
                if (!payload || payload.source === windowLabel()) return;
                applyRemoteState(payload.state);
            }),
        )
        .catch(() => {});
};

// True while a download/install/relaunch is happening — a background check must
// never disturb it.
const isBusy = () =>
    sharedState.status === 'downloading' ||
    sharedState.status === 'installing' ||
    sharedState.status === 'ready';

const runCheck = () => {
    if (inFlight || isBusy()) return;
    inFlight = true;
    lastCheckAt = Date.now();
    // Only show the 'checking' spinner from a quiet state — never hide an
    // already-surfaced 'available' button behind a routine re-check.
    if (
        sharedState.status === 'idle' ||
        sharedState.status === 'upToDate' ||
        sharedState.status === 'error'
    ) {
        setState({ ...sharedState, status: 'checking' });
    }
    performUpdateCheck(sharedState)
        .then((next) => setState(next))
        .catch(() => setState({ ...sharedState, status: 'error', error: 'Check failed' }))
        .finally(() => {
            inFlight = false;
        });
};

const maybeCheckOnFocus = () => {
    if (Date.now() - lastCheckAt >= FOCUS_THROTTLE_MS) runCheck();
};

// Kick off the download + install, streaming progress into the store, then
// relaunch into the new version. Shared so the dock button and Settings drive
// the same in-flight download. The leader owns the actual download/install
// (one in flight); a SECONDARY window that calls this broadcasts a request so
// the leader starts it — secondary windows never download themselves.
const startUpdate = async () => {
    if (isBusy()) return;
    if (!isLeaderWindow()) {
        // Forward to the leader: it's the only window that should download +
        // install + relaunch (two windows both installing races the swap).
        if (hasDesktopBridge()) {
            void import('@tauri-apps/api/event')
                .then(({ emit }) => emit(START_EVENT, { source: windowLabel() }))
                .catch(() => {});
        }
        return;
    }
    setState({
        ...sharedState,
        status: 'downloading',
        downloadProgress: null,
        downloadedBytes: 0,
        totalBytes: null,
        error: null,
    });
    try {
        await downloadAndInstallUpdate(({ pct, downloaded, total, installing }) => {
            setState({
                ...sharedState,
                status: installing ? 'installing' : 'downloading',
                downloadProgress: pct,
                downloadedBytes: downloaded,
                totalBytes: total,
            });
        });
        // Bytes down, app swapped on disk — restart into it.
        setState({ ...sharedState, status: 'ready', downloadProgress: 100 });
        await relaunchApp();
    } catch (err) {
        setState({
            ...sharedState,
            status: 'error',
            error: err instanceof Error ? err.message : String(err),
        });
    }
};

// Leader listens for a secondary window's "start the update" request so a click
// on the Update button in ANY window kicks off the single leader-owned download.
const ensureStartListener = (): void => {
    if (START_LISTENER_STARTED.current || !hasDesktopBridge()) return;
    START_LISTENER_STARTED.current = true;
    void import('@tauri-apps/api/event')
        .then(({ listen }) =>
            listen<{ source: string }>(START_EVENT, (event) => {
                const payload = event.payload;
                if (!payload || payload.source === windowLabel()) return;
                if (isLeaderWindow()) void startUpdate();
            }),
        )
        .catch(() => {});
};

const subscribe = (cb: () => void) => {
    listeners.add(cb);
    // Every window — leader or not — listens for the leader's state broadcasts
    // so the Update button + progress mirror across all windows. (The leader
    // skips its own emits by label.) A secondary also listens for its own
    // start-request being forwarded back — but only the LEADER acts on it.
    ensureStateListener();
    ensureStartListener();
    if (listeners.size === 1) {
        // First subscriber: start the cadence + live-detection listeners — but
        // LEADER-ONLY (Phase 4 increment ①). A secondary window must not poll the
        // updater in parallel or race the download/install/relaunch (two windows
        // both calling downloadAndInstall + relaunch is the hazard). Manual "Check
        // for Updates…" (checkNow) still works in every window. See lib/windowRole.ts
        // + docs/native-surfaces-phase4-multiwindow-sidecars.md §A4.
        if (isLeaderWindow()) {
            runCheck();
            intervalId = window.setInterval(runCheck, CHECK_INTERVAL_MS);
            focusHandler = maybeCheckOnFocus;
            window.addEventListener('focus', focusHandler);
            document.addEventListener('visibilitychange', focusHandler);
        }
    }
    return () => {
        listeners.delete(cb);
        if (listeners.size === 0) {
            // Last subscriber gone: stop polling + listening.
            if (intervalId !== null) {
                window.clearInterval(intervalId);
                intervalId = null;
            }
            if (focusHandler) {
                window.removeEventListener('focus', focusHandler);
                document.removeEventListener('visibilitychange', focusHandler);
                focusHandler = null;
            }
        }
    };
};

// ── Hook ─────────────────────────────────────────────────────────────────────
export function useUpdateCheck(): {
    state: UpdateState;
    checkNow: () => void;
    startUpdate: () => void;
    restart: () => void;
} {
    const state = useSyncExternalStore(subscribe, () => sharedState);
    // Stable callbacks that always invoke the latest module fns.
    const checkRef = useRef(runCheck);
    checkRef.current = runCheck;
    const startRef = useRef(startUpdate);
    startRef.current = startUpdate;
    const checkNow = useCallback(() => checkRef.current(), []);
    const start = useCallback(() => void startRef.current(), []);
    const restart = useCallback(() => void relaunchApp(), []);
    return { state, checkNow, startUpdate: start, restart };
}
