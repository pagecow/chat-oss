// webviewApi — the host half of window.chatoss.webview.
//
// A "webview" app opens a REAL top-level web-content window (not an iframe, so
// sites that refuse framing via X-Frame-Options load fine) whose navigation is
// restricted to the app's manifest webviewAllowlist. The allowlist is enforced
// in Rust (main.rs open_webview → WebviewWindowBuilder.on_navigation), so it is
// a true security boundary: app JS cannot widen it, and a navigation inside the
// window to an off-list host is cancelled by the OS. This module validates the
// initial URL against the allowlist for a fast, clear error and forwards the
// call to the Rust command.

import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { hasDesktopBridge } from './desktop';

/** Normalize an allowlist entry (or URL) to a bare lowercase host. */
const normHost = (entry: string): string => {
    let s = (entry ?? '').trim().toLowerCase();
    s = s.replace(/^[a-z]+:\/\//, '').replace(/^www\./, '');
    s = s.split('/')[0].split('?')[0].split('#')[0].split(':')[0];
    return s;
};

/** Does `url`'s host match the allowlist (exact host or a subdomain of it)? */
export const hostAllowed = (url: string, allowlist: string[]): boolean => {
    let host: string;
    try {
        host = new URL(url).hostname.toLowerCase();
    } catch {
        return false;
    }
    if (host.startsWith('www.')) host = host.slice(4);
    const allowed = allowlist.map(normHost).filter(Boolean);
    return allowed.some((entry) => host === entry || host.endsWith('.' + entry));
};

export interface OpenWebviewOptions {
    /** The URL to open. Must be http(s) and its host must be on `allow`. */
    url: string;
    /** The effective allowlist — supplied by the bridge FROM THE MANIFEST, never from app args. */
    allow: string[];
    /** Optional window title. */
    title?: string;
    width?: number;
    height?: number;
}

/**
 * Open an OS-enforced, allowlist-restricted web window. Returns its window id
 * (used by closeWebview). Rejects if the desktop bridge is unavailable, the
 * allowlist is empty, the URL isn't http(s), or the URL's host isn't allowed.
 */
export const openWebview = async (opts: OpenWebviewOptions): Promise<{ id: string }> => {
    if (!hasDesktopBridge()) {
        throw new Error('The webview capability needs the ChatOSS desktop app.');
    }
    const allow = (opts.allow ?? []).map(normHost).filter(Boolean);
    if (allow.length === 0) {
        throw new Error('This app declared no webviewAllowlist, so no site can be opened.');
    }
    if (!/^https?:\/\//i.test(opts.url ?? '')) {
        throw new Error('webview.open needs an http(s) URL.');
    }
    if (!hostAllowed(opts.url, allow)) {
        throw new Error(`Blocked by the app's webviewAllowlist: ${opts.url} is not an allowed site.`);
    }
    const id = await invoke<string>('open_webview', {
        req: {
            url: opts.url,
            allow,
            title: opts.title ?? null,
            width: typeof opts.width === 'number' ? opts.width : null,
            height: typeof opts.height === 'number' ? opts.height : null,
        },
    });
    return { id };
};

/** Close a webview window opened by openWebview. Also closes embedded child
 *  webviews (embedWebview) — the Rust command handles both. No-op off-desktop. */
export const closeWebview = async (id: string): Promise<void> => {
    if (!hasDesktopBridge() || !id) return;
    await invoke('close_webview', { req: { id: String(id) } });
};

export interface EmbedWebviewOptions {
    /** The URL to embed. Must be http(s) and its host must be on `allow`. */
    url: string;
    /** The effective allowlist — supplied by the bridge FROM THE MANIFEST. */
    allow: string[];
    /** Position + size in the MAIN WINDOW's logical pixels. The host bridge is
     *  responsible for translating the app's iframe-local rect into these
     *  (Phase 1 increment 2); increment 1 passes them through. */
    x: number;
    y: number;
    width: number;
    height: number;
}

/**
 * Embed an OS-enforced, allowlist-restricted web view INSIDE the app window
 * (Tauri multi-webview). Returns the child's id (used by closeWebview). Same
 * validation + firewall as openWebview — the allowlist is a true boundary the
 * app cannot widen. Rejects off-desktop, on an empty allowlist, a non-http(s)
 * URL, or a host not on the allowlist.
 */
export const embedWebview = async (opts: EmbedWebviewOptions): Promise<{ id: string }> => {
    if (!hasDesktopBridge()) {
        throw new Error('The webview capability needs the ChatOSS desktop app.');
    }
    const allow = (opts.allow ?? []).map(normHost).filter(Boolean);
    if (allow.length === 0) {
        throw new Error('This app declared no webviewAllowlist, so no site can be embedded.');
    }
    if (!/^https?:\/\//i.test(opts.url ?? '')) {
        throw new Error('webview.embed needs an http(s) URL.');
    }
    if (!hostAllowed(opts.url, allow)) {
        throw new Error(`Blocked by the app's webviewAllowlist: ${opts.url} is not an allowed site.`);
    }
    const id = await invoke<string>('embed_webview', {
        req: {
            url: opts.url,
            allow,
            x: Number.isFinite(opts.x) ? opts.x : 0,
            y: Number.isFinite(opts.y) ? opts.y : 0,
            width: opts.width > 0 ? opts.width : 800,
            height: opts.height > 0 ? opts.height : 600,
        },
    });
    return { id };
};

/** Move/resize an embedded view. Coordinates are MAIN WINDOW logical px (the
 *  host bridge translates the app's rect). No-op off-desktop or without an id. */
export const setEmbeddedBounds = async (
    id: string,
    x: number,
    y: number,
    width: number,
    height: number,
): Promise<void> => {
    if (!hasDesktopBridge() || !id) return;
    await invoke('set_embedded_bounds', {
        req: {
            id: String(id),
            x: Number.isFinite(x) ? x : 0,
            y: Number.isFinite(y) ? y : 0,
            width: width > 0 ? width : 1,
            height: height > 0 ? height : 1,
        },
    });
};

/** Navigate an embedded view to a new URL. Validated against the allowlist here
 *  (clean error) and again by the Rust firewall. Rejects on a disallowed host. */
export const navigateEmbedded = async (id: string, url: string, allow: string[]): Promise<void> => {
    if (!hasDesktopBridge() || !id) return;
    const norm = (allow ?? []).map(normHost).filter(Boolean);
    if (!/^https?:\/\//i.test(url ?? '')) {
        throw new Error('webview.navigate needs an http(s) URL.');
    }
    if (!hostAllowed(url, norm)) {
        throw new Error(`Blocked by the app's webviewAllowlist: ${url} is not an allowed site.`);
    }
    await invoke('navigate_embedded', { req: { id: String(id), url, allow: norm } });
};

/** Run a history action (back/forward/reload) on an embedded view. */
export const embeddedHistory = async (id: string, action: 'back' | 'forward' | 'reload'): Promise<void> => {
    if (!hasDesktopBridge() || !id) return;
    await invoke('embedded_history', { req: { id: String(id), action } });
};

export interface EmbeddedWebviewEvent {
    /** A page started (loading=true) or finished (loading=false) loading. */
    loading: boolean;
    /** The committed URL (reflects redirects + in-page link clicks). */
    url: string;
}

/** Subscribe to load/URL events for one embedded view. Returns an unsubscribe. */
export const onEmbeddedEvent = (id: string, cb: (ev: EmbeddedWebviewEvent) => void): (() => void) => {
    if (!hasDesktopBridge() || !id) return () => {};
    // 🔴 The unsubscribe must be IDEMPOTENT. The dispose-race path (unsubscribe
    // runs before `listen` resolves, then the async block fires the unlisten)
    // and a second unsubscribe call used to BOTH invoke the same closure —
    // Tauri's unregisterListener throws "undefined is not an object
    // (evaluating 'listeners[eventId].handlerId')" when the event id is
    // already gone (a webview reload resets the injected event registry),
    // which surfaced as repeated unhandledrejection entries in the app's
    // debug_errors table (v1.20.1). Nuling the ref after invoking makes
    // every path call it at most once, whatever the interleaving — and a
    // dispose that lands BEFORE `listen` resolves is naturally a no-op
    // (the async block below then does the real unlisten).
    let unlisten: (() => void) | undefined;
    let disposed = false;
    const once = () => {
        const stop = unlisten;
        unlisten = undefined;
        stop?.();
    };
    void (async () => {
        unlisten = await listen<{ id: string; url: string; loading: boolean }>('embedded-webview-event', (e) => {
            if (e.payload && e.payload.id === id) {
                cb({ url: e.payload.url, loading: e.payload.loading });
            }
        });
        if (disposed) once();
    })();
    return () => {
        disposed = true;
        once();
    };
};
