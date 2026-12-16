// 🔴 A LINK CLICK MUST NEVER NAVIGATE CHATOSS.
//
// ChatOSS is one single-page app in one webview. If a click on `<a href="https://…">` is left to the
// browser's default action, the WEBVIEW ITSELF navigates: the whole UI is replaced by the website, WKWebView
// has no back button, and the user is stuck (reported 2026-10-22 from a link in a Code conversation). Every
// link has to go to the user's DEFAULT BROWSER (or mail client) instead.
//
// Each markdown renderer carries its own `ExternalLink` handler (code/pane/markdown.tsx + four siblings), but
// nothing made EVERY anchor safe: a raw-HTML card, a new renderer, a middle-click (auxclick, which `onClick`
// never sees), a relative or scheme-less href, or a third-party widget all fell through to the default action.
// This module is the page-level net under all of them:
//   • `installExternalLinkGuard` — one capture-phase listener for the whole document (clicks AND middle-clicks)
//     that opens any external link in the default browser and cancels the navigation, plus a `window.open`
//     that does the same (wry has no new-window handler here, so on every OS window.open / target=_blank used
//     to do NOTHING — a link that silently dies is not much better than one that strands you);
//   • the same rules, re-implemented in ES5 inside the sandboxed `.aip` app frames (appBridgeProxy.js), where a
//     plain anchor used to replace the APP with the website.
// `classifyHref` is the single decision; the pieces below are thin wiring around it (and are unit-tested with
// fake events — see externalLinks.test.ts; e2e: scripts/e2e-external-links.mjs).
//
// 🔴 This module imports NOTHING (desktop.ts imports it for the duplicate-open filter; a back-edge would be a
// cycle). The opener is injected by main.tsx.

/** What to do with a link. */
export type LinkAction =
    /** Hand `url` to the default browser / mail client, and cancel the navigation. */
    | { kind: 'external'; url: string }
    /** The click would navigate the app to something that is not a page (an empty or relative href — the app has no routes). Cancel it, open nothing. */
    | { kind: 'inert' }
    /** Not ours: a #hash link, a custom scheme a component handles (chatoss-file:), a blob:/data: download… */
    | { kind: 'native' };

const EXTERNAL_SCHEMES = new Set(['http:', 'https:', 'mailto:', 'tel:']);
// "Something:" at the start of an href — but see BARE_LOCAL / BARE_HOST, which must be tried FIRST ("localhost:3000/x"
// and "example.com:8080/x" look like a scheme to this).
const HAS_SCHEME = /^[a-z][a-z0-9+.-]*:/i;
const BARE_LOCAL = /^(localhost|127\.0\.0\.1|\[::1\])(:\d{1,5})?(?:[/?#]|$)/i;
const BARE_HOST = /^((?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+)([a-z]{2,24})(:\d{1,5})?(?:[/?#]|$)/i;
// A scheme-less "docs.example.com/x" is a web link; a scheme-less "README.md" / "main.py" / "build.zip" / "todo.org" /
// "logo.ai" is a FILE (md, py, sh, rs, zip, mov, org, ai… are real TLDs too), and "ChatOSS.app/Contents/Info.plist" is a
// macOS bundle path (`app` is a real TLD — it is deliberately NOT in this list). Without a "www." in front, a host only
// counts as a website when its TLD is on this list AND there is a path or a port after it ("example.com/x",
// "example.com:8080") — or, for the four TLDs below that are practically never a file extension, even when it stands
// alone ("github.com", "nativenotify.com"). Guessing wrong would open a stranger's website in the user's browser.
const BARE_OK_TLDS = new Set(['com', 'net', 'io', 'dev']);
const WEB_TLDS = new Set([
    'com', 'org', 'net', 'io', 'ai', 'dev', 'co', 'edu', 'gov', 'info', 'biz', 'tech', 'cloud', 'xyz', 'uk', 'ca', 'de', 'fr', 'nl', 'eu', 'au',
]);

/** "example.com/x", "www.example.com", "localhost:3000/dev" → an absolute URL; anything else → null. */
const bareWebUrl = (raw: string): string | null => {
    if (BARE_LOCAL.test(raw)) return `http://${raw}`;
    const match = BARE_HOST.exec(raw);
    if (!match) return null;
    const host = match[1].toLowerCase();
    const tld = match[2].toLowerCase();
    if (host.startsWith('www.')) return `https://${raw}`;
    const hasPort = match[3] !== undefined;
    const hasPath = /[/?#]$/.test(match[0]);
    if (WEB_TLDS.has(tld) && (hasPort || hasPath || BARE_OK_TLDS.has(tld))) return `https://${raw}`;
    return null;
};

/**
 * Decide what a click on `<a href=rawHref>` should do.
 * @param baseHref  the document's base URL (what a relative href resolves against)
 * @param appOrigin the app's own origin ("tauri://localhost", "http://tauri.localhost", or the dev server's)
 */
export function classifyHref(rawHref: string | null | undefined, baseHref: string, appOrigin: string): LinkAction {
    const raw = (rawHref ?? '').trim();
    if (raw === '') return { kind: 'inert' }; // href="" is "this document": it would RELOAD the app
    if (raw.startsWith('#')) return { kind: 'native' };
    if (raw.startsWith('//')) {
        try {
            return { kind: 'external', url: new URL(`https:${raw}`).href };
        } catch {
            return { kind: 'inert' };
        }
    }
    const bare = bareWebUrl(raw);
    if (bare !== null) {
        try {
            return { kind: 'external', url: new URL(bare).href };
        } catch {
            return { kind: 'inert' };
        }
    }
    if (!HAS_SCHEME.test(raw)) return { kind: 'inert' }; // a relative path or query: the app has no routes, so any of these leaves it
    let url: URL;
    try {
        url = new URL(raw, baseHref);
    } catch {
        return { kind: 'native' };
    }
    if (url.protocol === 'file:') return { kind: 'inert' }; // never navigate the app onto the filesystem
    if (!EXTERNAL_SCHEMES.has(url.protocol)) return { kind: 'native' }; // chatoss-file:, blob:, data:, javascript:, tauri:, asset: … belong to their components
    // The app's own origin (the dev server, or a browser preview) is not "external".
    if ((url.protocol === 'http:' || url.protocol === 'https:') && url.origin === appOrigin) return { kind: 'native' };
    return { kind: 'external', url: url.href };
}

// ── the same URL arriving twice (the guard AND a component's own onClick) ────────────────────────────────────
/** The key two spellings of one URL share ("https://x.com" and "https://x.com/"). */
export const dedupeKey = (url: string): string => {
    try {
        return new URL(url).href;
    } catch {
        return url;
    }
};
export const DUPLICATE_OPEN_WINDOW_MS = 800;
/**
 * True when `key` was opened less than `windowMs` ago (the caller then skips the open); otherwise records it and
 * returns false. The page-level guard opens a link FIRST (capture phase) and a markdown renderer's onClick then
 * asks for the same URL — one browser tab, not two.
 */
export function shouldSuppressDuplicateOpen(
    recent: Map<string, number>,
    key: string,
    now: number,
    windowMs: number = DUPLICATE_OPEN_WINDOW_MS,
): boolean {
    for (const [seenKey, at] of recent) if (now - at > windowMs * 4) recent.delete(seenKey);
    const last = recent.get(key);
    if (last !== undefined && now - last < windowMs) return true;
    recent.set(key, now);
    return false;
}

// ── finding the anchor behind an event ───────────────────────────────────────────────────────────────────────
interface AnchorLike {
    localName?: string;
    getAttribute(name: string): string | null;
    hasAttribute(name: string): boolean;
}
const isAnchor = (node: unknown): node is AnchorLike => {
    const el = node as Partial<AnchorLike> | null;
    return !!el && el.localName === 'a' && typeof el.getAttribute === 'function' && typeof el.hasAttribute === 'function' && el.hasAttribute('href');
};

/** The `<a href>` a click landed on or inside (including inside a shadow root), or null. */
export function anchorFromEvent(event: Event): AnchorLike | null {
    const path = typeof event.composedPath === 'function' ? event.composedPath() : [];
    for (const node of path) if (isAnchor(node)) return node;
    const target = event.target as { closest?: (selector: string) => unknown } | null;
    const viaClosest = target && typeof target.closest === 'function' ? target.closest('a[href]') : null;
    return isAnchor(viaClosest) ? viaClosest : null;
}

export interface LinkGuardEnv {
    baseHref: string;
    appOrigin: string;
    /** Open a URL in the default browser / mail client. */
    open: (url: string) => void | Promise<void>;
}

/**
 * The listener body (exported for the unit tests). Returns what it did.
 * `click` is handled for every button-0 click (modifiers included); `auxclick` only for the MIDDLE button — a right
 * click also fires auxclick, and that one belongs to the context menu.
 */
export function handleLinkEvent(event: MouseEvent, env: LinkGuardEnv): LinkAction['kind'] | 'skipped' {
    if (event.defaultPrevented) return 'skipped'; // somebody already owns this click
    if (event.type === 'auxclick' && event.button !== 1) return 'skipped';
    if (event.type === 'click' && event.button !== 0 && event.button !== undefined) return 'skipped';
    const anchor = anchorFromEvent(event);
    if (!anchor) return 'skipped';
    const href = anchor.getAttribute('href') ?? anchor.getAttribute('xlink:href');
    const action = classifyHref(href, env.baseHref, env.appOrigin);
    if (action.kind === 'native') return 'native';
    // A `download` link is a download, not a navigation — unless it points at ANOTHER SITE: browsers ignore `download` on a
    // cross-origin link, so that click navigates. Only an external one is ours; a relative/blob:/data: download is left alone.
    if (anchor.hasAttribute('download') && action.kind !== 'external') return 'skipped';
    event.preventDefault();
    // tauri-plugin-shell injects its own click listener on <body> that opens every target="_blank" link — and ignores
    // defaultPrevented. A _blank link we handled must not reach it, or the page opens in TWO browser tabs.
    if ((anchor.getAttribute('target') ?? '').toLowerCase() === '_blank') event.stopPropagation();
    if (action.kind === 'external') {
        try {
            void Promise.resolve(env.open(action.url)).catch(() => {
                /* the opener reports its own failure; the app must still not navigate */
            });
        } catch {
            /* same */
        }
    }
    return action.kind;
}

// ── installers ───────────────────────────────────────────────────────────────────────────────────────────────
/** The slice of `window` the installer touches (a real window, or a fake in the tests). */
export interface GuardWindow {
    addEventListener(type: string, listener: (event: any) => void, options?: AddEventListenerOptions | boolean): void;
    removeEventListener(type: string, listener: (event: any) => void, options?: AddEventListenerOptions | boolean): void;
    document: { baseURI: string };
    location: { origin: string };
    open: (...args: any[]) => unknown;
}
const INSTALLED = '__chatossLinkGuard';

/**
 * Install the document-wide guard: external link clicks (and middle-clicks) open in the default browser and never
 * navigate the app; `window.open` does the same. Idempotent per window. Returns an uninstaller (used by the tests).
 */
export function installExternalLinkGuard(win: GuardWindow, open: LinkGuardEnv['open']): () => void {
    const flagged = win as unknown as Record<string, unknown>;
    if (flagged[INSTALLED]) return () => {};
    flagged[INSTALLED] = true;
    const env = (): LinkGuardEnv => ({ baseHref: win.document.baseURI, appOrigin: win.location.origin, open });
    const onEvent = (event: MouseEvent): void => {
        try {
            handleLinkEvent(event, env());
        } catch {
            /* a guard must never break a click */
        }
    };
    win.addEventListener('click', onEvent, true);
    win.addEventListener('auxclick', onEvent, true);

    const originalOpen = win.open;
    win.open = ((url?: string | URL, ...rest: unknown[]) => {
        const raw = url === undefined || url === null ? '' : String(url);
        if (raw === '') return originalOpen.call(win, url, ...rest); // a blank popup some library fills in itself
        const action = classifyHref(raw, win.document.baseURI, win.location.origin);
        if (action.kind === 'native') return originalOpen.call(win, url, ...rest);
        if (action.kind === 'external') {
            try {
                void Promise.resolve(open(action.url)).catch(() => {});
            } catch {
                /* see above */
            }
        }
        return null;
    }) as typeof win.open;

    return () => {
        win.removeEventListener('click', onEvent, true);
        win.removeEventListener('auxclick', onEvent, true);
        win.open = originalOpen;
        delete flagged[INSTALLED];
    };
}
