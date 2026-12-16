import React from 'react';
import { reportWebviewError } from './lib/errorCapture';

// Root error boundary: the last line of defense between a render-phase crash
// and a dead window. Without it, ANY uncaught render error unmounts the whole
// React tree and the user stares at the bare body background (black in dark
// mode) — and if the crash is driven by PERSISTED state (open section, open
// project, fullscreen flag), relaunching just crashes again: the app looks
// permanently bricked (this happened on 2026-07-17 — a Rules-of-Hooks bug in
// BranchPicker fired whenever a non-git folder was open, and the restored
// project re-crashed every launch).
//
// The fallback offers two recoveries:
//   - Reload: plain location.reload() — for one-off crashes.
//   - Reset view & reload: clears the handful of VOLATILE view-state keys
//     (which screen is open, which project folder, fullscreen flag) and
//     reloads. Never touches conversations, boards, settings, or API keys —
//     chats live in SQLite (desktop) / their own stores, not these keys.
//
// Keep the RENDER path of this file dependency-free (no App.css classes,
// inline styles only): it must render even when everything else is broken.
// The one import, lib/errorCapture (which reaches lib/desktop for the bridge
// check), is used only from componentDidCatch — and every reporter path in it
// is try/catch + a dynamic import, so it cannot throw while a render crash is
// being handled. Light styling per the repo default.

// Volatile view-state keys, mirrored from their owners (App.tsx SECTION_KEY,
// useCodeSession OPEN_PROJECT_KEY / CODE_FULLSCREEN_KEY, CodeSection's
// Code|Create|Remix view key, the remix session's open project, the active
// remix). Versioned constants —
// update here if those ever change. They are LITERALS on purpose: importing
// from useCodeSession would pull that module (and its Tauri/PTY imports) into
// this file's render path, which must stay dependency-free so it can render
// when everything else is broken. 🔴 The mirror is therefore enforced by a
// test, not the type system — src/code/fullscreenEscape.test.ts asserts this
// list holds the CURRENT key. v1.18.3 bumped the fullscreen key to v2 and left
// this entry on v1: "Reset view & reload" would have cleared a dead key while
// the live flag survived, i.e. the one recovery for a fullscreen-driven crash
// loop silently stopped working.
const VIEW_STATE_KEYS = [
    'chatoss.section.v1', // which section is open (App.tsx)
    'chatoss.code.openProject.v1', // Code's restored project folder
    'chatoss.code.isFullScreen.v2', // Code's fullscreen work-area overlay
    'chatoss.code.view.v1', // the Code | Create | Remix tab (CodeSection)
    'chatoss.remix.openProject.v1', // the Remix tab's restored workspace (App.tsx remixSession)
    'chatoss.remix.active.v1', // which app the Remix surfaces are focused on (lib/remix.ts)
];

/**
 * The error for the details box: its MESSAGE first, then the stack.
 *
 * 🔴 In WKWebView (the macOS runtime) `error.stack` is the frames ONLY — the
 * message is not in it. v1.27.0's launch crash therefore reached the owner as a
 * column of minified frame names with the one decisive line ("Minified React
 * error #185" — an infinite re-render) missing. Chrome/WebView2 put the message
 * at the top of the stack themselves, so it is not repeated there.
 */
export const describeRenderError = (error: Error | null): string => {
    if (!error) return '';
    const head = `${error.name || 'Error'}: ${error.message || String(error)}`;
    const stack = error.stack || '';
    if (!stack) return head;
    return stack.startsWith(head) ? stack : `${head}\n${stack}`;
};

type UpdateAttempt =
    | { phase: 'idle' }
    | { phase: 'working'; label: string }
    | { phase: 'failed'; message: string };

interface RootErrorBoundaryState {
    error: Error | null;
    componentStack: string;
    update: UpdateAttempt;
}

export class RootErrorBoundary extends React.Component<React.PropsWithChildren, RootErrorBoundaryState> {
    state: RootErrorBoundaryState = { error: null, componentStack: '', update: { phase: 'idle' } };

    static getDerivedStateFromError(error: Error): Partial<RootErrorBoundaryState> {
        return { error };
    }

    componentDidCatch(error: Error, info: React.ErrorInfo): void {
        console.error('ChatOSS render crash:', error, info.componentStack);
        this.setState({ componentStack: info.componentStack ?? '' });
        // Card 1: render crashes join the same always-on error log as the
        // global window listeners — one queryable channel for every failure
        // class. Guarded: the reporter must never throw from here.
        try {
            reportWebviewError(error.message || String(error), {
                stack: error.stack,
                source: 'error-boundary',
            });
        } catch {
            /* the boundary's own recovery must not depend on the reporter */
        }
    }

    private reload = (): void => {
        window.location.reload();
    };

    /**
     * 🔴 UPDATE FROM THE CRASH SCREEN. v1.27.0 crashed at the app root on every
     * start, so the dock — and with it the only Update button — never rendered,
     * and a fixed release could not reach anyone who had installed the broken
     * one: every one of them needed a manual reinstall. This is the way out for
     * the NEXT such build. The updater module is loaded only on click, so the
     * render path of this file stays dependency-free.
     */
    private updateFromCrash = async (): Promise<void> => {
        this.setState({ update: { phase: 'working', label: 'Checking for an update…' } });
        try {
            const updater = await import('./lib/updateCheck');
            await updater.downloadAndInstallUpdate(({ pct, installing }) => {
                this.setState({
                    update: {
                        phase: 'working',
                        label: installing ? 'Installing…' : pct === null ? 'Downloading…' : `Downloading ${Math.round(pct)}%`,
                    },
                });
            });
            this.setState({ update: { phase: 'working', label: 'Restarting…' } });
            await updater.relaunchApp();
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            this.setState({
                update: {
                    phase: 'failed',
                    message: /no update is available/i.test(message)
                        ? 'No newer version is out yet. Try again in a little while, or reinstall from chatoss.ai.'
                        : `The update did not complete: ${message}`,
                },
            });
        }
    };

    private resetViewAndReload = (): void => {
        try {
            for (const key of VIEW_STATE_KEYS) localStorage.removeItem(key);
        } catch {
            // storage unavailable — reload alone may still recover.
        }
        window.location.reload();
    };

    render(): React.ReactNode {
        if (!this.state.error) return this.props.children;
        return (
            <div
                style={{
                    position: 'fixed',
                    inset: 0,
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    background: '#f6f6f4',
                    color: '#1a1a1a',
                    fontFamily:
                        '-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif',
                    padding: 24,
                    zIndex: 2147483647,
                }}
            >
                <div style={{ maxWidth: 520, width: '100%' }}>
                    <h1 style={{ fontSize: 20, fontWeight: 600, margin: '0 0 8px' }}>
                        ChatOSS hit a rendering error
                    </h1>
                    <p style={{ fontSize: 14, lineHeight: 1.5, margin: '0 0 16px', color: '#444' }}>
                        Something went wrong drawing this screen. Reload to try again — if it keeps
                        happening, reset the view state (this only clears which screen, project
                        folder, and layout were open; your chats, boards, and settings are safe).
                    </p>
                    <div style={{ display: 'flex', gap: 8, marginBottom: 16 }}>
                        <button
                            type="button"
                            onClick={this.reload}
                            style={{
                                padding: '8px 14px',
                                borderRadius: 8,
                                border: '1px solid #d0d0cc',
                                background: '#fff',
                                fontSize: 13,
                                fontWeight: 500,
                                cursor: 'pointer',
                            }}
                        >
                            Reload
                        </button>
                        <button
                            type="button"
                            onClick={this.resetViewAndReload}
                            style={{
                                padding: '8px 14px',
                                borderRadius: 8,
                                border: '1px solid #1a1a1a',
                                background: '#1a1a1a',
                                color: '#fff',
                                fontSize: 13,
                                fontWeight: 500,
                                cursor: 'pointer',
                            }}
                        >
                            Reset view &amp; reload
                        </button>
                        <button
                            type="button"
                            onClick={() => void this.updateFromCrash()}
                            disabled={this.state.update.phase === 'working'}
                            style={{
                                padding: '8px 14px',
                                borderRadius: 8,
                                border: '1px solid #d0d0cc',
                                background: '#fff',
                                fontSize: 13,
                                fontWeight: 500,
                                cursor: this.state.update.phase === 'working' ? 'default' : 'pointer',
                            }}
                        >
                            {this.state.update.phase === 'working' ? this.state.update.label : 'Update ChatOSS'}
                        </button>
                    </div>
                    {this.state.update.phase === 'failed' && (
                        <p style={{ fontSize: 13, lineHeight: 1.5, margin: '0 0 16px', color: '#8a1c1c' }}>
                            {this.state.update.message}
                        </p>
                    )}
                    <details style={{ fontSize: 12, color: '#666' }}>
                        <summary style={{ cursor: 'pointer', marginBottom: 8 }}>Error details</summary>
                        <pre
                            style={{
                                whiteSpace: 'pre-wrap',
                                wordBreak: 'break-word',
                                background: '#fff',
                                border: '1px solid #e2e2de',
                                borderRadius: 8,
                                padding: 12,
                                maxHeight: 200,
                                overflow: 'auto',
                                margin: 0,
                            }}
                        >
                            {describeRenderError(this.state.error)}
                            {this.state.componentStack}
                        </pre>
                    </details>
                </div>
            </div>
        );
    }
}
