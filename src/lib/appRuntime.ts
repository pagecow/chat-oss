// The .aip app runtime / loader — mounts an installed app in a sandboxed
// iframe and connects it to the OS through window.chatoss.*.
//
// TWO LOAD PATHS, one proxy script (lib/appBridgeProxy.js):
//   • Desktop (the real app): the iframe loads aip://<appId>/<entry> — the
//     Rust protocol handler (src-tauri/src/aip.rs) serves every file from the
//     installed record as a real URL (relative script/img/fetch references
//     just work) and injects the bridge proxy into HTML responses itself.
//   • Browser preview (no Tauri): srcdoc fallback — the app's own <script
//     src>/<link> tags are inlined in place, binary asset references become
//     data URLs, and the same proxy source is injected inline.
//
// Either way the iframe is sandbox="allow-scripts" (NO allow-same-origin —
// the app cannot touch ChatOSS's DOM or storage), and its only interface is
// window.chatoss, proxied over postMessage. The protocol is SESSIONLESS: the
// parent routes by event.source, so the served HTML needs no per-session id.
//
// Callbacks cross the boundary too: functions inside call arguments (onToken,
// onToolCall, data.onChanged handlers, …) are replaced with markers in the
// iframe, and the parent hydrates them into functions that post invoke events
// back in — with return values awaited, so onToolCall can answer the model.
// AbortSignals are bridged the same way (abort fires a message).
//
// See docs/architecture.md §5–6.

import { buildAppBridge, type ChatossBridge, type DroppedFile } from './appBridge';
import type { AppManifest } from './appManifest';
import { normalizeManifest, validateManifest } from './appManifest';
import { hasDesktopBridge } from './desktop';
import bridgeProxySource from './appBridgeProxy.js?raw';
import appThemeCss from './appTheme.css?raw';
import appUiCss from './appUi.css?raw';
import { XTERM_ASSETS_SCRIPT } from './terminalAssets';

// ── Types ────────────────────────────────────────────────────────────────────

export interface AppRuntimeSession {
    /** Unique session id. */
    id: string;
    /** The app manifest. */
    manifest: AppManifest;
    /** The iframe element the app is mounted in. */
    iframe: HTMLIFrameElement;
    /** The bridge object (the parent-side half of window.chatoss). */
    bridge: ChatossBridge;
    /** Tear down the session: removes the iframe, unregisters tools, etc. */
    close: () => void;
    /** Foreground/background the app: hides or restores its embedded native web
     *  views (which float above all DOM). Call when the app stops/starts being
     *  the visible overlay while staying MOUNTED (so its state persists). */
    setVisible: (visible: boolean) => void;
    /** A host overlay (the consent modal) is showing/cleared: park or restore
     *  the app's embedded native views (they float above ALL DOM — including
     *  the modal, which would otherwise be invisible and unanswerable). */
    setObscured: (obscured: boolean) => void;
    /** Deliver files dropped onto the app's window (contents included). */
    dispatchDrop: (files: DroppedFile[]) => void;
}

export interface AppFolder {
    manifest: AppManifest;
    /** The entry HTML. */
    html: string;
    /** Text assets (js/css/…) keyed by relative path — inlined at launch. */
    assets: Map<string, string>;
    /** Binary assets (images, fonts) as data URLs — references are rewritten. */
    binaryAssets?: Map<string, string>;
}

/**
 * A diagnostic event reported from INSIDE a running app frame — console
 * errors/warnings, uncaught errors, failed resource loads, and periodic render
 * snapshots (title, blank-detection, a text preview, a coarse DOM outline). The
 * Create agent reads these (via previewProbe) to SEE whether the app it just
 * built actually renders in the real sandboxed runtime — the eyes it lacked.
 * Only emitted when `LaunchOptions.onDiagnostic` is provided (the reporter is
 * injected only then, so ordinary docked apps are untouched).
 */
export interface PreviewDiagnostic {
    kind: 'console' | 'error' | 'rejection' | 'resource' | 'snapshot';
    /** console level, for kind:'console'. */
    level?: 'error' | 'warn';
    /** message text (console/error/rejection/resource). */
    text?: string;
    /** snapshot fields. */
    phase?: string;
    title?: string;
    blank?: boolean;
    textLen?: number;
    elements?: number;
    textPreview?: string;
    outline?: string;
    error?: string;
}

export interface LaunchOptions {
    /**
     * Force the srcdoc inline load path even on desktop. The Create app's live
     * preview uses this: the aip:// protocol serves INSTALLED apps from the
     * SQLite content store, but a project under active development isn't
     * installed yet — so its aip:// URL would 404 and the iframe would stay
     * blank. The srcdoc path mounts the very folder bytes `appFolderFromPath`
     * just read from disk, so the preview always reflects the live project.
     */
    forceInline?: boolean;
    /**
     * Receive diagnostic events from inside the app frame (see PreviewDiagnostic).
     * Providing this injects a passive reporter into the srcdoc; omit it and the
     * reporter is not injected at all. Used by the live preview + previewProbe.
     */
    onDiagnostic?: (diag: PreviewDiagnostic) => void;
    /**
     * Mount the app OFFSCREEN with no visible chrome — for a HEADLESS background
     * run (lib/backgroundApi.ts fires a due task by mounting the app, invoking its
     * background.onTask handler, then disposing). The iframe still loads and runs
     * JS (so it can register the handler and execute the run) — it's just parked
     * far offscreen at 1×1, never shown. NOT display:none (that can stop the frame
     * from running). WKWebView throttles a hidden frame's own timers, but a
     * background run doesn't depend on them — the host invokes the handler directly.
     */
    headless?: boolean;
    /**
     * Roots the HOST seeds into this session's pickedRoots (see
     * BridgeHooks.seedRoots). The app-to-app runtime uses it when booting a
     * built-in SERVICE headless on behalf of a caller: the caller's own picked
     * roots are seeded so the service's default tool executor can work in the
     * folders the caller's user already consented to.
     */
    seedRoots?: string[];
}

// ── Theme (the host → app frame theming contract) ────────────────────────────

/**
 * The theme the HOST is currently rendering in — read from `<html data-theme>`,
 * which App.tsx's theme effect stamps for every theme change (Light/Dark/Auto,
 * with 'auto' already resolved against the OS). This is the single source of
 * truth; do NOT read prefers-color-scheme here, because the user's explicit
 * choice must beat the OS (light-mode ChatOSS on a dark-mode Mac used to render
 * every .aip app dark).
 */
export const hostAppTheme = (): 'light' | 'dark' =>
    document.documentElement.getAttribute('data-theme') === 'dark' ? 'dark' : 'light';

/**
 * 🔴 The app-frame half of the theming contract, injected into the srcdoc head
 * BEFORE any app code runs. It stamps `data-theme` on the app document's root
 * (so appTheme.css resolves the right palette on the very first paint, no
 * flash) and then keeps it in sync from the host:
 *
 *     parent → app   { __chatoss:'v1', theme:'light'|'dark' }   (apply it)
 *     app  → parent  { __chatoss:'v1', themeRequest:true }      (send it again)
 *
 * `__THEME__` is replaced with the host's current theme at assembly time. The
 * themeRequest ping covers the race where the host posts before the frame's
 * listener exists (WKWebView srcdoc load timing is not deterministic).
 *
 * Strictly passive and self-contained: ES5-ish, no dependency on the bridge
 * proxy, and it swallows its own errors so a theme problem can never stop an
 * app from booting.
 */
const APP_THEME_SYNC_SCRIPT = `(function(){
  try {
    var MARK='v1';
    var root = document.documentElement;
    var apply = function(t){ if (t === 'light' || t === 'dark') root.setAttribute('data-theme', t); };
    apply('__THEME__');
    window.addEventListener('message', function(e){
      try { var m = e && e.data; if (m && m.__chatoss === MARK && m.theme) apply(m.theme); } catch(err){}
    });
    try { parent.postMessage({ __chatoss: MARK, themeRequest: true }, '*'); } catch(err){}
  } catch(e){}
})();`;

// ── Preview diagnostics → user-facing issues ─────────────────────────────────

/**
 * One PROBLEM distilled from the raw PreviewDiagnostic stream, ready to render
 * in a preview surface's error strip. Repeats of the same text collapse into
 * one entry with `count` — a render loop that throws every frame otherwise
 * floods the strip and hides everything else.
 */
export interface PreviewIssue {
    kind: 'error' | 'warn' | 'blank';
    text: string;
    count: number;
}

/** How many distinct issues a preview surface keeps (oldest dropped first). */
const PREVIEW_ISSUE_CAP = 40;

/**
 * Classify a diagnostic as a user-facing problem, or null if it is just noise
 * (render snapshots that DID render, early-load blankness). Exported so both
 * preview surfaces (CreatePreview, PreviewOverlay) classify identically.
 */
export const previewIssueFrom = (diag: PreviewDiagnostic): Omit<PreviewIssue, 'count'> | null => {
    switch (diag.kind) {
        case 'console':
            return diag.text ? { kind: diag.level === 'warn' ? 'warn' : 'error', text: diag.text } : null;
        case 'error':
            return { kind: 'error', text: diag.text ?? 'Script error' };
        case 'rejection':
            return { kind: 'error', text: `Unhandled promise rejection: ${diag.text ?? 'unknown'}` };
        case 'resource':
            return { kind: 'error', text: diag.text ?? 'A resource failed to load' };
        case 'snapshot':
            // A blank frame at 'load' is normal (scripts haven't painted yet);
            // still blank once it has SETTLED is the "it just doesn't work" case
            // the user needs to see.
            if (diag.error) return { kind: 'error', text: `Render check failed: ${diag.error}` };
            if (diag.blank && diag.phase !== 'load') {
                return { kind: 'blank', text: 'The app rendered nothing — the frame is blank.' };
            }
            return null;
        default:
            return null;
    }
};

/**
 * Fold a diagnostic into an issue list: ignore noise, collapse repeats of the
 * same text into a count, and cap the list. Returns the SAME array when nothing
 * changed, so a React setState with it re-renders nothing.
 */
export const appendPreviewIssue = (issues: PreviewIssue[], diag: PreviewDiagnostic): PreviewIssue[] => {
    const next = previewIssueFrom(diag);
    if (!next) return issues;
    const at = issues.findIndex((i) => i.text === next.text && i.kind === next.kind);
    if (at >= 0) {
        const merged = issues.slice();
        merged[at] = { ...merged[at], count: merged[at].count + 1 };
        return merged;
    }
    const grown = [...issues, { ...next, count: 1 }];
    return grown.length > PREVIEW_ISSUE_CAP ? grown.slice(grown.length - PREVIEW_ISSUE_CAP) : grown;
};

// ── Session management ───────────────────────────────────────────────────────

let sessionCounter = 0;
const activeSessions = new Map<string, AppRuntimeSession>();

/**
 * Parse, validate, and normalize an app.json manifest from raw text.
 * Throws readable errors on invalid manifests.
 */
export const parseAppManifest = (raw: string): AppManifest => {
    let parsed: unknown;
    try {
        parsed = JSON.parse(raw);
    } catch {
        throw new Error('app.json is not valid JSON.');
    }
    const result = validateManifest(parsed);
    if (!result.valid) {
        throw new Error(`Invalid app.json:\n${result.errors.map((e) => `  • ${e}`).join('\n')}`);
    }
    return normalizeManifest(parsed as AppManifest);
};

/**
 * Launch an app: create a sandboxed iframe, inject the bridge, and load the
 * app — from aip://<appId>/<entry> on desktop, or assembled srcdoc in the
 * browser preview.
 */
export const launchApp = (container: HTMLElement, folder: AppFolder, opts?: LaunchOptions): AppRuntimeSession => {
    sessionCounter += 1;
    const id = `app-session-${sessionCounter}`;
    const { manifest, html, assets, binaryAssets } = folder;

    // Create the sandboxed iframe.
    const iframe = document.createElement('iframe');
    iframe.setAttribute('sandbox', 'allow-scripts');
    iframe.setAttribute('class', 'app-runtime-iframe');
    iframe.style.width = '100%';
    iframe.style.height = '100%';
    iframe.style.border = 'none';
    iframe.setAttribute('aria-label', manifest.name);
    if (opts?.headless) {
        // Offscreen + 1×1 + inert, but still loads and runs JS (so the app can
        // register its background.onTask handler and execute the run). Deliberately
        // NOT display:none — that can prevent the iframe from running at all.
        iframe.style.position = 'fixed';
        iframe.style.left = '-99999px';
        iframe.style.top = '-99999px';
        iframe.style.width = '1px';
        iframe.style.height = '1px';
        iframe.style.opacity = '0';
        iframe.style.pointerEvents = 'none';
        iframe.setAttribute('aria-hidden', 'true');
        iframe.setAttribute('tabindex', '-1');
    }

    // Build the bridge scoped to this app's manifest. getFrameRect lets the
    // embedded-webview methods translate the app's iframe-local rect into
    // main-window coordinates (the app can't know its own iframe's on-screen
    // position across the sandbox; the host does). getBoundingClientRect is
    // viewport-relative and the main window doesn't scroll, so its left/top ARE
    // the window's logical px for the iframe's origin.
    const bridge = buildAppBridge(manifest, {
        getFrameRect: () => {
            const r = iframe.getBoundingClientRect();
            // width/height let the bridge CLIP embedded native views to the
            // iframe — they float above all DOM, so clipping is the only way
            // they stay off the host chrome (titlebar/dock) when scrolled.
            return { x: r.left, y: r.top, width: r.width, height: r.height };
        },
        headless: !!opts?.headless,
        // The app-to-app API runtime needs the session id so the bridge's
        // apps.registerApi can attach handlers to THIS session.
        sessionId: id,
        // Host-seeded roots (built-in service boots on behalf of a caller).
        seedRoots: opts?.seedRoots,
    });

    // Callback plumbing: hydrated functions the parent can invoke inside the
    // iframe, awaited via cbResult replies; AbortControllers fired by the app.
    let invokeCounter = 0;
    const pendingInvokes = new Map<string, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
    const signalControllers = new Map<string, AbortController>();

    const invokeAppCallback = (cbId: string, args: unknown[]): Promise<unknown> => {
        invokeCounter += 1;
        const invokeId = `invoke-${invokeCounter}`;
        return new Promise((resolve, reject) => {
            pendingInvokes.set(invokeId, { resolve, reject });
            iframe.contentWindow?.postMessage(
                { __chatoss: 'v1', cbInvoke: cbId, invokeId, args: sanitizeForPost(args) },
                '*',
            );
        });
    };

    /** Replace {__chatossCb}/{__chatossSignal} markers from the iframe with
     *  live functions/AbortSignals the bridge modules can call directly. */
    const hydrateArgs = (value: unknown, depth = 0): unknown => {
        if (!value || typeof value !== 'object' || depth > 4) return value;
        const marker = value as { __chatossCb?: string; __chatossSignal?: string };
        if (typeof marker.__chatossCb === 'string') {
            const cbId = marker.__chatossCb;
            return (...args: unknown[]) => invokeAppCallback(cbId, args);
        }
        if (typeof marker.__chatossSignal === 'string') {
            const controller = new AbortController();
            signalControllers.set(marker.__chatossSignal, controller);
            return controller.signal;
        }
        if (Array.isArray(value)) return value.map((item) => hydrateArgs(item, depth + 1));
        if (Object.getPrototypeOf(value) === Object.prototype) {
            const out: Record<string, unknown> = {};
            for (const [key, entry] of Object.entries(value)) out[key] = hydrateArgs(entry, depth + 1);
            return out;
        }
        return value;
    };

    // 🔴 Theme sync (see APP_THEME_SYNC_SCRIPT). Posted on every frame load and
    // on every host theme change, on BOTH load paths: the srcdoc path applies it
    // via the injected sync script, and the aip:// path applies it as soon as the
    // in-frame listener exists (see the dependency note on that script). Posting
    // to a frame with no listener is harmless.
    const postTheme = () => {
        try {
            iframe.contentWindow?.postMessage({ __chatoss: 'v1', theme: hostAppTheme() }, '*');
        } catch {
            // A frame that is navigating away has no contentWindow — nothing to do.
        }
    };
    iframe.addEventListener('load', postTheme);
    const themeObserver = new MutationObserver(postTheme);
    themeObserver.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });

    // Dispatch bridge calls posted by the iframe; post results (or errors)
    // back. Routing is by event.source — only THIS session's iframe matches.
    const messageHandler = (event: MessageEvent) => {
        if (event.source !== iframe.contentWindow) return;
        const data = event.data as {
            __chatoss?: string;
            callId?: string;
            namespace?: string;
            method?: string;
            args?: unknown[];
            cbResult?: string;
            result?: unknown;
            error?: string;
            abort?: string;
            diag?: PreviewDiagnostic;
            themeRequest?: boolean;
            apiResult?: { callId?: string; result?: unknown; error?: string };
        };
        if (!data || typeof data !== 'object' || data.__chatoss !== 'v1') return;

        // The frame booted and is asking for the current theme (see
        // APP_THEME_SYNC_SCRIPT — it pings because the host's own post can
        // land before the frame installed its listener).
        if (data.themeRequest) {
            postTheme();
            return;
        }

        // A diagnostic event from inside the app frame (see PreviewDiagnostic).
        if (data.diag && typeof data.diag === 'object') {
            opts?.onDiagnostic?.(data.diag);
            return;
        }

        // A callback we invoked in the app has returned.
        if (typeof data.cbResult === 'string') {
            const pending = pendingInvokes.get(data.cbResult);
            if (pending) {
                pendingInvokes.delete(data.cbResult);
                if (data.error) pending.reject(new Error(data.error));
                else pending.resolve(data.result);
            }
            return;
        }

        // An AbortSignal fired inside the app.
        if (typeof data.abort === 'string') {
            signalControllers.get(data.abort)?.abort();
            signalControllers.delete(data.abort);
            return;
        }

        // An app-to-app API call result (the frame answered an apiCall).
        if (data.apiResult && typeof data.apiResult === 'object') {
            const reply = data.apiResult;
            if (typeof reply.callId === 'string') {
                void import('./appToAppApi').then(({ resolveApiCall }) => {
                    resolveApiCall(id, reply.callId as string, reply.result, reply.error);
                });
            }
            return;
        }

        // A bridge call.
        if (typeof data.callId !== 'string' || typeof data.namespace !== 'string' || typeof data.method !== 'string') {
            return;
        }
        const args = (data.args ?? []).map((arg) => hydrateArgs(arg));
        void dispatchBridgeCall(bridge, data.namespace, data.method, args)
            .then((result) => {
                iframe.contentWindow?.postMessage(
                    { __chatoss: 'v1', callId: data.callId, result: sanitizeForPost(result) },
                    '*',
                );
            })
            .catch((err: unknown) => {
                iframe.contentWindow?.postMessage(
                    { __chatoss: 'v1', callId: data.callId, result: { __error: err instanceof Error ? err.message : String(err) } },
                    '*',
                );
            });
    };
    window.addEventListener('message', messageHandler);

    container.appendChild(iframe);
    if (hasDesktopBridge() && !opts?.forceInline) {
        // Desktop: real URLs via the aip:// protocol (src-tauri/src/aip.rs
        // serves the files and injects the bridge proxy into the HTML).
        iframe.src = `aip://${manifest.id}/${manifest.entry}`;
    } else {
        // Browser preview (or an uninstalled in-development app via forceInline):
        // srcdoc fallback with assets inlined. Inject the diagnostic reporter only
        // when a consumer is listening (the preview/probe) so docked apps are untouched.
        iframe.srcdoc = assembleAppHtml(
            html,
            bridgeProxySource,
            assets,
            binaryAssets ?? new Map(),
            !!opts?.onDiagnostic,
            hostAppTheme(),
        );
    }

    const session: AppRuntimeSession = {
        id,
        manifest,
        iframe,
        bridge,
        close: () => {
            window.removeEventListener('message', messageHandler);
            iframe.removeEventListener('load', postTheme);
            themeObserver.disconnect();
            bridge.dispose();
            // 🔴 The app's approvals.onPending listeners are registered in
            // approvals.ts under THIS session id as owner key, because the
            // unsubscribe the bridge returns cannot cross the iframe boundary
            // (appBridgeProxy.js hands the app a no-op). Without this call every
            // mounted-then-closed app frame leaks a host listener that keeps
            // firing into a disposed callback channel forever. Idempotent.
            // Dynamically imported like the two teardowns below — appRuntime is
            // the module every app mount loads, and appTheme.test.ts pins its
            // STATIC import set (a static './approvals' here breaks it).
            void import('./approvals').then(({ releaseAppApprovalListeners }) => {
                releaseAppApprovalListeners(id);
            });
            pendingInvokes.clear();
            signalControllers.clear();
            void import('./appToAppApi').then(({ unregisterApiSession }) => {
                unregisterApiSession(id);
            });
            // Detach the app's LIVE tool executors — its registered tool
            // DEFINITIONS stay in the store (callers get an honest "app isn't
            // open" error; uninstall is what removes definitions). Executors are
            // keyed by APP id, not session id — so skip when another session of
            // the same app is still active (a headless background run closing
            // must not detach the visible window's executors).
            const sameAppStillOpen = [...activeSessions.values()].some(
                (other) => other.id !== id && other.manifest.id === manifest.id,
            );
            if (!sameAppStillOpen) {
                void import('./globalToolsStore').then(({ unregisterToolExecutors }) => {
                    unregisterToolExecutors(manifest.id);
                });
            }
            iframe.remove();
            activeSessions.delete(id);
        },
        setVisible: (visible: boolean) => {
            bridge.setVisible(visible);
        },
        setObscured: (obscured: boolean) => {
            bridge.setObscured(obscured);
        },
        dispatchDrop: (files: DroppedFile[]) => {
            // Read contents eagerly (the user chose to drop these files) so the
            // app receives real bytes, not just names.
            void Promise.all(
                files.map(async (f) => ({
                    name: f.name,
                    type: f.type,
                    size: f.size,
                    buffer: await f.arrayBuffer(),
                })),
            ).then((payload) => {
                iframe.contentWindow?.postMessage({ __chatoss: 'v1', drop: payload }, '*');
            });
        },
    };

    activeSessions.set(id, session);
    void import('./appToAppApi').then(({ registerApiSession }) => {
        registerApiSession(session);
    });
    return session;
};

// ── Bridge call dispatch ─────────────────────────────────────────────────────

const dispatchBridgeCall = async (
    bridge: ChatossBridge,
    namespaceName: string,
    methodName: string,
    args: unknown[],
): Promise<unknown> => {
    const namespace = (bridge as unknown as Record<string, unknown>)[namespaceName];
    if (!namespace || typeof namespace !== 'object') {
        throw new Error(`Unknown bridge namespace: ${namespaceName}`);
    }
    const method = (namespace as Record<string, unknown>)[methodName];
    if (typeof method !== 'function') {
        throw new Error(`Unknown bridge method: ${namespaceName}.${methodName}`);
    }
    return (method as (...a: unknown[]) => unknown | Promise<unknown>)(...args);
};

/** Results posted into the iframe must survive structured clone — strip
 *  functions (e.g. an unsubscribe handle) rather than throwing DataCloneError. */
const sanitizeForPost = (value: unknown, depth = 0): unknown => {
    if (typeof value === 'function') return undefined;
    if (!value || typeof value !== 'object' || depth > 6) return value;
    if (Array.isArray(value)) return value.map((item) => sanitizeForPost(item, depth + 1));
    if (Object.getPrototypeOf(value) === Object.prototype) {
        const out: Record<string, unknown> = {};
        for (const [key, entry] of Object.entries(value)) {
            const clean = sanitizeForPost(entry, depth + 1);
            if (clean !== undefined) out[key] = clean;
        }
        return out;
    }
    return value; // ArrayBuffer, TypedArray, Blob, Date… — structured clone handles these
};

// ── HTML assembly ────────────────────────────────────────────────────────────

const escapeInlineScript = (code: string): string => code.replace(/<\/script/gi, '<\\/script');

const normalizeRef = (ref: string): string => ref.replace(/^\.\//, '');

// A passive diagnostic reporter injected into the app frame ONLY when a consumer
// listens (the live preview / previewProbe). It forwards console errors+warnings,
// uncaught errors, unhandled rejections, and failed resource loads to the parent,
// and posts periodic render snapshots (title, blank-detection, text preview, DOM
// outline) so the Create agent can SEE whether the app actually rendered. Strictly
// passive: it calls through to the original console methods, never preventDefault,
// and swallows its own errors. ES5-ish, no literal end-script sequence.
const DIAGNOSTIC_REPORTER = `(function(){
  try {
    var MARK='v1';
    function post(d){ try { parent.postMessage({__chatoss:MARK, diag:d}, '*'); } catch(e){} }
    function clip(s,n){ s=String(s==null?'':s); return s.length>n ? s.slice(0,n)+'…' : s; }
    ['error','warn'].forEach(function(level){
      var orig = console[level];
      console[level] = function(){
        try { post({kind:'console', level:level, text: clip(Array.prototype.map.call(arguments, function(a){
          try { return typeof a==='string'?a:JSON.stringify(a); } catch(e){ return String(a); }
        }).join(' '), 500)}); } catch(e){}
        if (orig) return orig.apply(console, arguments);
      };
    });
    window.addEventListener('error', function(e){
      try {
        var t = e && e.target;
        if (t && t !== window && (t.src || t.href)) {
          post({kind:'resource', text: clip((t.tagName||'')+' failed to load: '+(t.src||t.href), 300)});
        } else {
          post({kind:'error', text: clip((e && e.message) || 'Script error', 400) + (e && e.filename ? ' ('+e.filename+':'+e.lineno+')' : '')});
        }
      } catch(err){}
    }, true);
    window.addEventListener('unhandledrejection', function(e){
      try { var r = e && e.reason; post({kind:'rejection', text: clip((r && (r.message||r)) || 'Unhandled promise rejection', 400)}); } catch(err){}
    });
    function outline(){
      var tags=['header','nav','main','h1','h2','button','a','form','input','img','iframe','canvas','svg'];
      var out=[]; for (var i=0;i<tags.length;i++){ var n=document.getElementsByTagName(tags[i]).length; if(n) out.push(tags[i]+':'+n); }
      return out.join(' ');
    }
    function snapshot(phase){
      try {
        var body=document.body; var text = body ? (body.innerText||'').replace(/\\s+/g,' ').trim() : '';
        var els = body ? body.getElementsByTagName('*').length : 0;
        post({kind:'snapshot', phase:phase, title:document.title||'', blank:(text.length<2 && els<3), textLen:text.length, elements:els, textPreview:clip(text,600), outline:outline()});
      } catch(e){ post({kind:'snapshot', phase:phase, error:String(e)}); }
    }
    window.addEventListener('load', function(){ snapshot('load'); setTimeout(function(){ snapshot('settled'); }, 700); });
    setTimeout(function(){ snapshot('t1500'); }, 1500);
  } catch(e){}
})();`;

/**
 * Build the final srcdoc HTML:
 *   • the app's own <script src> / <link rel="stylesheet"> tags are replaced
 *     IN PLACE with inline equivalents (attributes like type="module" kept),
 *     so the author's load order is preserved;
 *   • references to binary assets (src/href/CSS url()) become data URLs;
 *   • the bridge proxy script is injected FIRST so window.chatoss exists
 *     before any app code runs;
 *   • 🔴 the style contract is injected in this order — tokens
 *     (`data-chatoss-theme`), then the platform components
 *     (`data-chatoss-ui`), then (later in the document, where the author put
 *     it) the app's own stylesheet. So components resolve against the tokens
 *     and the app can still override any platform class.
 *
 * Exported for src/lib/appTheme.test.ts, which asserts that layer order on the
 * real output rather than re-implementing it.
 */
export const assembleAppHtml = (
    html: string,
    bridgeScript: string,
    assets: Map<string, string>,
    binaryAssets: Map<string, string>,
    withDiagnostics = false,
    theme: 'light' | 'dark' = 'light',
): string => {
    const rewriteBinaryRefs = (text: string): string => {
        let out = text;
        for (const [path, dataUrl] of binaryAssets) {
            for (const pattern of [
                `src="${path}"`, `src='${path}'`,
                `href="${path}"`, `href='${path}'`,
                `url(${path})`, `url('${path}')`, `url("${path}")`,
                `src="./${path}"`, `href="./${path}"`,
            ]) {
                const replacement = pattern
                    .replace(path, dataUrl)
                    .replace(`./${dataUrl}`, dataUrl);
                out = out.split(pattern).join(replacement);
            }
        }
        return out;
    };

    let result = html;

    // Inline <script src="…"> in place, preserving attributes (type="module" etc.).
    result = result.replace(
        /<script([^>]*?)\ssrc=["']([^"']+)["']([^>]*)>\s*<\/script>/gi,
        (match, before: string, src: string, after: string) => {
            const path = normalizeRef(src);
            const code = assets.get(path);
            if (code === undefined) return match; // external URL or missing file — leave as-is
            return `<script${before}${after} data-asset="${path}">\n${escapeInlineScript(rewriteBinaryRefs(code))}\n</script>`;
        },
    );

    // Inline <link rel="stylesheet" href="…"> in place (attr order agnostic).
    result = result.replace(/<link\b[^>]*>/gi, (match) => {
        if (!/rel=["']stylesheet["']/i.test(match)) return match;
        const href = /href=["']([^"']+)["']/i.exec(match)?.[1];
        if (!href) return match;
        const path = normalizeRef(href);
        const css = assets.get(path);
        if (css === undefined) return match;
        return `<style data-asset="${path}">\n${rewriteBinaryRefs(css)}\n</style>`;
    });

    // Rewrite binary references in the HTML itself (img src, favicons, …).
    result = rewriteBinaryRefs(result);

    // Inject the diagnostic reporter (if requested) then the bridge proxy FIRST —
    // before any app script can run — so the reporter catches early errors and
    // window.chatoss exists before app code. The xterm assets (for terminal.mount)
    // go in the head too — they set window.__chatossXtermAssets, which the proxy's
    // mount() reads lazily (only when an app actually mounts a terminal).
    const diagTag = withDiagnostics ? `<script data-chatoss-diag>\n${DIAGNOSTIC_REPORTER}\n</script>\n` : '';
    const bridgeTag = `<script data-chatoss-bridge>\n${bridgeScript}\n</script>`;
    const themeSyncTag = `<script data-chatoss-theme-sync>\n${APP_THEME_SYNC_SCRIPT.replace('__THEME__', theme)}\n</script>`;
    const themeTag = `<style data-chatoss-theme>\n${appThemeCss}\n</style>`;
    const uiTag = `<style data-chatoss-ui>\n${appUiCss}\n</style>`;
    const headTags = `${diagTag}${bridgeTag}\n${themeSyncTag}\n${themeTag}\n${uiTag}\n${XTERM_ASSETS_SCRIPT}`;
    if (/<head[^>]*>/i.test(result)) {
        result = result.replace(/<head[^>]*>/i, (m) => `${m}\n${headTags}`);
    } else {
        result = `${headTags}\n${result}`;
    }

    return result;
};

// ── React-facing helpers ─────────────────────────────────────────────────────

/** Get all active app sessions (for debugging / the Apps manager). */
export const getActiveSessions = (): AppRuntimeSession[] => [...activeSessions.values()];

/** Get a session by id. */
export const getSession = (id: string): AppRuntimeSession | undefined => activeSessions.get(id);

/** Dispatch dropped files to a specific session's app. */
export const dispatchDropToSession = (id: string, files: DroppedFile[]): void => {
    activeSessions.get(id)?.dispatchDrop(files);
};
