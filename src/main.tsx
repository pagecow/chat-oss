import React from 'react';
import ReactDOM from 'react-dom/client';
import App from './App';
import './App.css';
import { initContentStore } from './lib/db';
import { detectPlatform, openExternal } from './lib/desktop';
import { installExternalLinkGuard, type GuardWindow } from './lib/externalLinks';
import { trackAppOpened } from './lib/analytics';
import { RootErrorBoundary } from './RootErrorBoundary';
import { installErrorCapture } from './lib/errorCapture';
import { installPlainTextEntry } from './lib/plainTextEntry';
// The boot probe comes from the tiny bridge module, NOT from lib/selfTest —
// that module drags the whole suite (headless xterm replay + the 12 bundled
// boot-stream fixtures, ~120KB of base64) into the main chunk every user
// parses at startup. The suite itself is dynamic-imported below, only when
// the probe says this IS a self-test run, so Vite splits it into its own
// chunk that a normal launch never loads.
import { selfTestEnabled, selfTestFinish } from './lib/selfTestBridge';

// 🔴 Arm the always-on error capture BEFORE anything else can throw
// (postmortem card 1). The two-day OpenCode freeze hunt was invisible until a
// production build had window.addEventListener('error') armed — this is that
// listener, made permanent. Idempotent via a window flag that is never
// cleared, so React StrictMode's dev double-mount can neither re-arm nor
// disarm it. Never throws.
installErrorCapture();

// 🔴 RAW TEXT IN EVERY INPUT, FOREVER (lib/plainTextEntry.ts says why). macOS WKWebView's
// native text checker auto-capitalizes and auto-corrects as you type — `gideon-service`
// silently became `Gideon-service` in every chat composer. There is no webview-level switch,
// so the opt-out is markup; this installs the app-wide net BEFORE React mounts, and keeps it
// applied to fields React mounts later (popovers, modals, new surfaces). Never throws.
installPlainTextEntry(document);

// Tag the document when running inside the Tauri shell. `tauri` = desktop
// shell on ANY OS; `platform-<os>` = which OS. The traffic-light insets in CSS
// must key on `.tauri.platform-macos`, NOT `.tauri` — Windows/Linux have no
// traffic lights, and keying the insets off `.tauri` alone indented every
// titlebar 88–168px under a native title bar there.
if (typeof window !== 'undefined' && (window as unknown as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__) {
    const platform = detectPlatform();
    document.documentElement.classList.add('tauri', `platform-${platform}`);

    // 🔴 NO LINK CLICK MAY EVER NAVIGATE CHATOSS (lib/externalLinks.ts says why). This is the page-level net under
    // every markdown renderer's own ExternalLink: ANY anchor that points outside the app — a raw-HTML card, a
    // middle-click, a scheme-less "example.com/x", a window.open — goes to the user's default browser instead of
    // replacing the whole UI with a website that has no back button. Installed first, before React mounts, so no
    // click can ever beat it; it runs in the capture phase and only calls preventDefault — it stops propagation
    // ONLY for a target="_blank" link (tauri-plugin-shell's own click listener would open that a second time; so a
    // future onClick on a _blank anchor will not run) — so a component's own handler still runs for every other
    // link (and openExternal drops the duplicate open). A guard that cannot install must never stop the app from
    // booting.
    try {
        installExternalLinkGuard(window as unknown as GuardWindow, openExternal);
    } catch (error) {
        console.error('[chatoss] could not install the external-link guard', error);
    }

    if (platform !== 'macos') {
        // WebView2/WebKitGTK show Chromium's native context menu (Back /
        // Reload / Save as / Print) on right-click; WKWebView shows none, so
        // this surface was never designed for. Suppress it outside editable
        // fields — those keep the native Cut/Copy/Paste menu.
        document.addEventListener('contextmenu', (event) => {
            const target = event.target as HTMLElement | null;
            if (target?.closest('input, textarea, [contenteditable="true"], [contenteditable=""]')) return;
            event.preventDefault();
        });
    }
    if (platform === 'windows') {
        // WebView2 ships with browser accelerator keys ENABLED (wry default):
        // Ctrl+R / F5 reload the webview, which bypasses the app's quit-flush
        // handshake and silently drops the in-flight turn plus throttled saves
        // — a Windows-only data-loss path (WKWebView has no such shortcuts,
        // and Tauri exposes no config switch for them). Swallow the dangerous
        // ones. preventDefault only — no stopPropagation — so in-app handlers
        // (e.g. Monaco's Ctrl+S save) still receive the event.
        document.addEventListener(
            'keydown',
            (event) => {
                const key = event.key.toLowerCase();
                if (key === 'f5') event.preventDefault();
                if (event.ctrlKey && !event.altKey && (key === 'r' || key === 'p' || key === 'o' || key === 's')) {
                    event.preventDefault();
                }
            },
            { capture: true },
        );
    }
}

// Product analytics: fire once per app launch. Best-effort and silent — never
// blocks startup (see lib/analytics.ts).
trackAppOpened();

const render = () => {
    ReactDOM.createRoot(document.getElementById('root')!).render(
        <React.StrictMode>
            <RootErrorBoundary>
                <App />
            </RootErrorBoundary>
        </React.StrictMode>,
    );
};

// The self-test diagnostics surface (postmortem card 2): `--self-test` on argv
// boots the packaged app into a release-gate run instead of the normal app.
// The suite (src/lib/selfTest.ts) drives the real terminal pipeline, writes
// the JSON report, and exits the process with the gate's code — the normal
// app's content store is NEVER initialized in this mode (the self-test never
// touches user conversations).
const renderSelfTest = async () => {
    // Code-split: the suite (and its bundled fixtures) lives in its own chunk.
    let SelfTestApp: typeof import('./selftest/SelfTestApp').default;
    try {
        ({ default: SelfTestApp } = await import('./selftest/SelfTestApp'));
    } catch (error) {
        // The suite chunk failed to load — a broken bundle, the exact class
        // this mode exists to catch. Fail the gate NOW with a report (the tiny
        // bridge module is already loaded) instead of leaving the run to the
        // 10-minute watchdog.
        const message = error instanceof Error ? error.message : String(error);
        const now = Date.now();
        const note = `the self-test chunk failed to load: ${message}`;
        void selfTestFinish({
            reportJson: JSON.stringify(
                {
                    schema: 'chatoss-self-test-report-v1',
                    startedAt: now,
                    finishedAt: now,
                    checks: [{ check: 'suite-chunk', verdict: 'fail', note }],
                    clis: [],
                    fixtures: [],
                },
                null,
                2,
            ),
            summaryLines: ['[chatoss] self-test summary', `  check    suite-chunk    fail    ${note}`],
            exitCode: 1,
        }).catch(() => {
            /* the finish command itself failed — the watchdog fails the run */
        });
        return;
    }
    ReactDOM.createRoot(document.getElementById('root')!).render(
        <React.StrictMode>
            <RootErrorBoundary>
                <SelfTestApp />
            </RootErrorBoundary>
        </React.StrictMode>,
    );
};

// Before mounting, ask the backend whether this is a self-test run (the flag
// is read from argv before any plugin runs — see src-tauri/src/self_test.rs).
// Off-desktop (browser preview) the probe answers false and the normal app
// boots. Then initialize the SQLite content store (lib/db.ts): run the
// one-time JSON-backup → SQLite migration if it hasn't happened yet, then
// preload sidebar metadata (+ the newest conversation per section) into the
// sync-readable cache every store's useState initializer uses. Never blocks
// startup on failure — initContentStore catches internally and falls back to
// legacy sources.
const boot = async () => {
    if (await selfTestEnabled()) {
        await renderSelfTest();
        return;
    }
    void initContentStore()
        .catch(() => {})
        .finally(render);
};
void boot();
