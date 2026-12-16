// Window role / leader election for the multi-window foundation (Phase 4
// increment ①; see docs/native-surfaces-phase4-multiwindow-sidecars.md §A4).
//
// The 'main'-labelled window is the LEADER. Only the leader runs the app-wide
// SCHEDULERS (Auto + background tasks) and the update poller, so opening a
// second window ('main-2', 'main-3', …) can't double-fire scheduled runs, race
// the headless run chain, or double-download an update. Secondary windows still
// load + render their stores; cross-window state SYNC is a LATER increment, so
// two windows MAY show diverged state until then (accepted & documented for
// increment ①).
//
// Leader promotion is DEFERRED: if the leader window closes while secondaries
// remain, they keep running with schedulers PAUSED until the next launch (which
// creates a fresh 'main'). See the design doc §A4 / open-decision 4.
//
// Browser preview (no Tauri bridge): there is no window label, so we default to
// LEADER — the single preview window must behave exactly like the app does today.

// Read the current window's Tauri label. This is the same value
// `getCurrentWindow().label` (@tauri-apps/api/window) returns — Tauri exposes it
// synchronously on the injected internals global — but we read it directly and
// defensively so this stays a synchronous, non-throwing call usable from the
// scheduling effects and the runNow guards. Off-desktop the global is absent, so
// we fall back to 'main' (⇒ leader). The label is fixed for a window's lifetime,
// so we cache the first read.
let cachedLabel: string | null = null;

function readLabel(): string {
    if (cachedLabel !== null) return cachedLabel;
    try {
        const internals = (
            window as unknown as {
                __TAURI_INTERNALS__?: { metadata?: { currentWindow?: { label?: string } } };
            }
        ).__TAURI_INTERNALS__;
        const label = internals?.metadata?.currentWindow?.label;
        cachedLabel = typeof label === 'string' && label.length > 0 ? label : 'main';
    } catch {
        cachedLabel = 'main';
    }
    return cachedLabel;
}

/** The current window's Tauri label ('main' in the browser preview). */
export function windowLabel(): string {
    return readLabel();
}

/**
 * True iff this window is the leader — the one window that runs the schedulers
 * and the update poller. The leader is the 'main'-labelled window; the browser
 * preview (no label) is always treated as the leader.
 */
export function isLeaderWindow(): boolean {
    return readLabel() === 'main';
}
