import { useCallback, useEffect, useRef, useState } from 'react';
import { hasDesktopBridge } from './desktop';
import { windowLabel } from './windowRole';

// App-wide zoom (⌘+/⌘-/⌘0) for screen recording: scales EVERYTHING on screen
// so a YouTuber can zoom in on content, then back out to the original size.
//
// On the desktop (Tauri) we use the NATIVE webview zoom —
// `getCurrentWebview().setZoom(factor)` — which behaves like a browser's
// page zoom: it scales the entire webview (text, layout, the dock, even
// native-rendered bits) at the compositor level, so it's pixel-clean for
// screen capture and there's nothing for the zoom to "miss". CSS transforms
// would clip/shift and reflow oddly; the native zoom is the right tool.
//
// ⌘-key combos are NOT reliably delivered to a JS keydown listener inside
// WKWebView (see AGENTS.md "⌘-key shortcuts need a NATIVE menu accelerator"),
// so the desktop shortcuts come from native View-menu items in main.rs that
// emit `zoom-in` / `zoom-out` / `zoom-reset` Tauri events; this hook listens
// for them. A browser-only JS keydown handles the Vite/Chrome preview (where
// there's no native menu) and falls back to CSS `zoom` on documentElement.
//
// The zoom level persists to localStorage so it's restored on next launch.

export const ZOOM_KEY = 'chatoss.zoom.v1';
export const MIN_ZOOM = 0.5; // 50%
export const MAX_ZOOM = 3.0; // 300%
export const ZOOM_STEP = 0.1; // 10% per press
const INDICATOR_HOLD_MS = 1600; // how long the pill stays after the last zoom

/** Clamp to [MIN_ZOOM, MAX_ZOOM] and round to whole percents. Exported so the
 *  arithmetic behind ⌘+/⌘−/⌘0 is unit-testable without a renderer — a hook body
 *  can only be exercised by mounting it, and the mount is exactly what a merge
 *  once dropped (see useZoom.test.ts). */
export function clampZoom(value: number): number {
    return Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, Math.round(value * 100) / 100));
}

/** One press of ⌘+ (`steps: +1`) or ⌘− (`steps: -1`) from `current`. Clamped, so
 *  holding either key parks at the limit instead of inverting or blanking the UI.
 *  🔴 Rounds through clampZoom, not raw float math: 1 - 0.1 - 0.1 is
 *  0.7999999999999999, and feeding that to the native setZoom drifts the pill's
 *  percentage off the real zoom by a percent per press. */
export function stepZoom(current: number, steps: number): number {
    return clampZoom(current + steps * ZOOM_STEP);
}

function readStoredZoom(): number {
    try {
        const raw = localStorage.getItem(ZOOM_KEY);
        if (raw == null) return 1;
        const parsed = Number(raw);
        return Number.isFinite(parsed) ? clampZoom(parsed) : 1;
    } catch {
        return 1;
    }
}

function writeStoredZoom(value: number): void {
    try {
        localStorage.setItem(ZOOM_KEY, String(value));
    } catch {
        /* ignore — localStorage can be unavailable (private mode etc.) */
    }
}

/** Off-desktop CSS fallback: zoom the document root like a browser page zoom. */
function applyCssZoom(factor: number): void {
    const el = document.documentElement;
    // `zoom` is supported by Chromium/WebKit (our webviews) and zooms the whole
    // document including fixed elements — a close match to native webview zoom.
    el.style.zoom = factor === 1 ? '' : String(factor);
}

export interface ZoomApi {
    /** Current zoom factor (1 = 100%). */
    zoom: number;
    /** Convenience: the integer percentage (e.g. 120 for 1.2). */
    percent: number;
    /** True while the indicator should be visible (actively zooming / just stopped). */
    indicatorVisible: boolean;
    zoomIn: () => void;
    zoomOut: () => void;
    zoomReset: () => void;
}

/**
 * Owns the app-wide zoom. Returns the current factor/percent, an
 * `indicatorVisible` flag for the on-screen pill, and the three actions.
 * Call once at the App root.
 */
export function useZoom(): ZoomApi {
    const [zoom, setZoom] = useState<number>(() => readStoredZoom());
    // Whether the percentage pill should be showing. Bumps on every zoom action
    // and auto-hides after INDICATOR_HOLD_MS of inactivity.
    const [indicatorVisible, setIndicatorVisible] = useState(false);
    const hideTimer = useRef<number | null>(null);

    // On first mount, if a non-100% zoom was restored from persistence, flash the
    // indicator once so the user sees their zoom state (e.g. a creator who quit
    // at 150% and relaunches). Uses a mounted guard + the same flashIndicator
    // path so the auto-hide timer is shared. Runs only on the very first mount.
    const didInitialFlash = useRef(false);
    const flashIndicator = useCallback(() => {
        setIndicatorVisible(true);
        if (hideTimer.current != null) window.clearTimeout(hideTimer.current);
        hideTimer.current = window.setTimeout(() => setIndicatorVisible(false), INDICATOR_HOLD_MS);
    }, []);
    useEffect(() => {
        if (didInitialFlash.current) return;
        didInitialFlash.current = true;
        if (zoom !== 1) flashIndicator();
    }, [zoom, flashIndicator]);

    // Apply the zoom whenever it changes. On desktop this is the native webview
    // zoom (setZoom); off-desktop it's a CSS `zoom` fallback.
    useEffect(() => {
        if (hasDesktopBridge()) {
            let cancelled = false;
            void import('@tauri-apps/api/webview')
                .then(({ getCurrentWebview }) => {
                    if (cancelled) return;
                    void getCurrentWebview().setZoom(zoom).catch(() => undefined);
                })
                .catch(() => undefined);
            return () => {
                cancelled = true;
            };
        }
        applyCssZoom(zoom);
        return () => {
            /* no teardown needed for CSS zoom — next render overwrites it */
        };
    }, [zoom]);

    const applyZoom = useCallback(
        (next: number) => {
            const clamped = clampZoom(next);
            setZoom(clamped);
            writeStoredZoom(clamped);
            flashIndicator();
        },
        [flashIndicator],
    );

    const zoomIn = useCallback(() => applyZoom(stepZoom(zoom, 1)), [applyZoom, zoom]);
    const zoomOut = useCallback(() => applyZoom(stepZoom(zoom, -1)), [applyZoom, zoom]);
    const zoomReset = useCallback(() => applyZoom(1), [applyZoom]);

    // Keep a ref of the latest actions so the (once-mounted) native-event +
    // keydown listeners always call the current zoom without re-subscribing.
    const actionsRef = useRef({ zoomIn, zoomOut, zoomReset });
    actionsRef.current = { zoomIn, zoomOut, zoomReset };

    // Native menu events (desktop only): View → Zoom In / Zoom Out / Actual
    // Size emit `zoom-in` / `zoom-out` / `zoom-reset` (see main.rs). The
    // payload carries the focused shell window's label as `target`; act only
    // in that window — same gate as the ⌘B/⌘N listeners in App.tsx.
    useEffect(() => {
        if (!hasDesktopBridge()) return;
        const unlisteners: Array<() => void> = [];
        let cancelled = false;
        void import('@tauri-apps/api/event').then(({ listen }) => {
            if (cancelled) return;
            const gate = (target: string) => target === windowLabel();
            void listen<{ target: string }>('zoom-in', (event) => {
                if (!gate(event.payload.target)) return;
                actionsRef.current.zoomIn();
            }).then((un) => (cancelled ? un() : unlisteners.push(un)));
            void listen<{ target: string }>('zoom-out', (event) => {
                if (!gate(event.payload.target)) return;
                actionsRef.current.zoomOut();
            }).then((un) => (cancelled ? un() : unlisteners.push(un)));
            void listen<{ target: string }>('zoom-reset', (event) => {
                if (!gate(event.payload.target)) return;
                actionsRef.current.zoomReset();
            }).then((un) => (cancelled ? un() : unlisteners.push(un)));
        });
        return () => {
            cancelled = true;
            unlisteners.forEach((un) => un());
        };
    }, []);

    // Browser-only ⌘+/⌘-/⌘0 keydown. In the packaged app the native menu owns
    // these accelerators (WKWebView doesn't reliably deliver ⌘-keydowns to JS),
    // so this is gated to !hasDesktopBridge() — exactly like the ⌘B/⌘N handler
    // in App.tsx. Matches `=` too (the un-shifted Plus key on US layouts) and
    // numpad +/- so the preview works regardless of keyboard.
    useEffect(() => {
        if (hasDesktopBridge()) return;
        const onKeyDown = (event: KeyboardEvent) => {
            if (!(event.metaKey || event.ctrlKey) || event.altKey) return;
            const key = event.key;
            // Zoom in: Cmd+Plus, Cmd+=, or numpad +
            if (key === '+' || key === '=' || key === 'Add') {
                event.preventDefault();
                actionsRef.current.zoomIn();
                return;
            }
            // Zoom out: Cmd+Minus, Cmd+_, or numpad -
            if (key === '-' || key === '_' || key === 'Subtract') {
                event.preventDefault();
                actionsRef.current.zoomOut();
                return;
            }
            // Reset: Cmd+0
            if (key === '0') {
                event.preventDefault();
                actionsRef.current.zoomReset();
            }
        };
        window.addEventListener('keydown', onKeyDown);
        return () => window.removeEventListener('keydown', onKeyDown);
    }, []);

    // Clean up the hide timer on unmount.
    useEffect(() => {
        return () => {
            if (hideTimer.current != null) window.clearTimeout(hideTimer.current);
        };
    }, []);

    return {
        zoom,
        percent: Math.round(zoom * 100),
        indicatorVisible,
        zoomIn,
        zoomOut,
        zoomReset,
    };
}