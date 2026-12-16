import React, { useCallback, useEffect, useRef, useState } from 'react';
import type { Terminal as XtermTerminal } from '@xterm/xterm';
import type { FitAddon as XtermFitAddon } from '@xterm/addon-fit';
import { listen } from '@tauri-apps/api/event';
import { hasDesktopBridge } from '../lib/desktop';
import {
    attachTerminalSession,
    killTerminalSession,
    listTerminalSessions,
    type TerminalSessionMeta,
} from '../lib/terminalApi';
import { ABORTED, raceTimeout, TIMED_OUT } from '../lib/launchSubmit';
import { TERMINAL_DARK_THEME, TERMINAL_LIGHT_THEME } from './useCodeSession';

// Past terminal sessions — the history view for the Code terminal panel.
//
// Every spawned PTY session (the interactive shell AND the agent's hidden
// command-echo shell, plus .aip apps' terminal.spawn sessions) persists its
// metadata + output in SQLite (Rust side), so sessions survive window close
// (the app process keeps running) and a full app restart. This panel lists
// them newest-first; clicking one renders its full output history in a
// READ-ONLY xterm (xterm handles the ANSI/escape stream correctly — a plain
// <pre> would show garbage). LIVE sessions (still running in this app run)
// keep streaming into the view; previous-run sessions are a static replay.
// Remove deletes the persisted record (and kills the process if live).

const base64ToBytes = (b64: string): Uint8Array => {
    const binary = atob(b64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
    return bytes;
};

const relativeTime = (ms: number): string => {
    const diff = Date.now() - ms;
    if (diff < 60_000) return 'just now';
    if (diff < 3_600_000) return `${Math.floor(diff / 60_000)}m ago`;
    if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)}h ago`;
    return `${Math.floor(diff / 86_400_000)}d ago`;
};

const exitLabel = (s: TerminalSessionMeta): string => {
    if (s.live) return 'live';
    if (s.exitCode === null) return 'no exit recorded';
    if (s.exitCode === 0) return 'exit 0';
    if (s.exitCode === -1) return 'interrupted';
    return `exit ${s.exitCode}`;
};

// 🔴 Bounded (scripts/check-unraced-invokes.mjs guards this): the history
// panel's list/kill/attach invokes are Tauri IPC awaits, and an unraced one is
// the v1.14.3 hang class — a wedged invoke would leave the panel stuck on
// "Loading…" forever or eat a Remove click silently. These are quick registry
// reads, so the budget is generous; on timeout the error line says the bridge
// is wedged instead of hanging the panel.
const SESSION_OPS_TIMEOUT_MS = 10_000;

const TerminalHistory: React.FC = () => {
    const [sessions, setSessions] = useState<TerminalSessionMeta[] | null>(null);
    const [selectedId, setSelectedId] = useState<string | null>(null);
    const [error, setError] = useState<string | null>(null);
    const hostRef = useRef<HTMLDivElement>(null);

    const refresh = useCallback(async () => {
        try {
            const listed = await raceTimeout(listTerminalSessions(), SESSION_OPS_TIMEOUT_MS);
            if (listed === ABORTED || listed === TIMED_OUT) {
                setError(
                    `Reading past sessions timed out after ${Math.round(SESSION_OPS_TIMEOUT_MS / 1000)}s — the terminal bridge is not responding.`,
                );
                return;
            }
            setSessions(listed);
            setError(null);
        } catch (err) {
            setError(String(err));
        }
    }, []);

    useEffect(() => {
        if (!hasDesktopBridge()) return;
        void refresh();
    }, [refresh]);

    const selected = sessions?.find((s) => s.id === selectedId) ?? null;

    const remove = useCallback(
        async (id: string) => {
            try {
                const killed = await raceTimeout(killTerminalSession(id), SESSION_OPS_TIMEOUT_MS);
                if (killed === ABORTED || killed === TIMED_OUT) {
                    setError(
                        `Removing the session timed out after ${Math.round(SESSION_OPS_TIMEOUT_MS / 1000)}s — the terminal bridge is not responding.`,
                    );
                    if (selectedId === id) setSelectedId(null);
                    // 🔴 No refresh on this branch: a successful refresh does
                    // setError(null), which wiped this message the instant it
                    // appeared and left the session listed with no explanation.
                    // Nothing was removed, so the list on screen is still true.
                    return;
                }
            } catch (err) {
                setError(String(err));
            }
            if (selectedId === id) setSelectedId(null);
            await refresh();
        },
        [selectedId, refresh],
    );

    // The selected session's read-only xterm: replay the persisted history, and
    // for LIVE sessions keep streaming from the session's event channel.
    useEffect(() => {
        if (!selectedId) return;
        const host = hostRef.current;
        if (!host) return;
        let disposed = false;
        let unlistenData: (() => void) | undefined;
        let unlistenExit: (() => void) | undefined;
        let term: XtermTerminal | null = null;
        let fit: XtermFitAddon | null = null;
        let observer: ResizeObserver | null = null;

        void (async () => {
            const [{ Terminal: Xterm }, { FitAddon }] = await Promise.all([
                import('@xterm/xterm'),
                import('@xterm/addon-fit'),
            ]);
            if (disposed) return;
            let attached;
            try {
                const result = await raceTimeout(attachTerminalSession(selectedId), SESSION_OPS_TIMEOUT_MS);
                if (result === ABORTED || result === TIMED_OUT) {
                    setError(
                        `Opening the session timed out after ${Math.round(SESSION_OPS_TIMEOUT_MS / 1000)}s — the terminal bridge is not responding.`,
                    );
                    return;
                }
                attached = result;
            } catch (err) {
                setError(String(err));
                return;
            }
            if (disposed) return;

            const readTheme = () =>
                document.documentElement.getAttribute('data-theme') === 'dark'
                    ? TERMINAL_DARK_THEME
                    : TERMINAL_LIGHT_THEME;
            term = new Xterm({
                disableStdin: true,
                cursorBlink: false,
                fontFamily: '"SF Mono", "JetBrains Mono", "Cascadia Mono", Consolas, Menlo, monospace',
                fontSize: 13,
                theme: readTheme(),
            });
            fit = new FitAddon();
            term.loadAddon(fit);
            term.open(host);
            try {
                fit.fit();
            } catch {
                // not measurable yet — the observer corrects it.
            }
            observer = new ResizeObserver(() => {
                try {
                    fit?.fit();
                } catch {
                    // mid-layout squeeze — ignore.
                }
            });
            observer.observe(host);

            // Replay everything emitted so far (the persisted log).
            if (attached.output) term.write(base64ToBytes(attached.output));

            if (attached.live) {
                // Shell sessions emit pty://output/<id>; terminal.spawn sessions
                // emit chatoss://terminal-data/<id>. Same for the exit events.
                const dataEvent =
                    attached.kind === 'shell'
                        ? `pty://output/${selectedId}`
                        : `chatoss://terminal-data/${selectedId}`;
                const exitEvent =
                    attached.kind === 'shell'
                        ? `pty://exit/${selectedId}`
                        : `chatoss://terminal-exit/${selectedId}`;
                unlistenData = await listen<string>(dataEvent, (event) => {
                    term?.write(base64ToBytes(event.payload));
                });
                unlistenExit = await listen(exitEvent, () => {
                    // The session just ended — refresh so the badge flips to dead.
                    void refresh();
                });
            }
        })();

        return () => {
            disposed = true;
            unlistenData?.();
            unlistenExit?.();
            observer?.disconnect();
            term?.dispose();
            term = null;
            fit = null;
        };
    }, [selectedId, refresh]);

    if (!hasDesktopBridge()) {
        return <div className="code-terminal-placeholder">Open the desktop app to view terminal history.</div>;
    }

    if (selectedId) {
        return (
            <div className="code-term-history">
                <div className="code-term-history-bar">
                    <button type="button" className="code-term-history-back" onClick={() => setSelectedId(null)}>
                        ← Back
                    </button>
                    <span className="code-term-history-title" title={selected?.command ?? ''}>
                        {selected?.label ?? selected?.command ?? 'Session'}
                    </span>
                    {selected && <span className="code-term-history-status">{exitLabel(selected)}</span>}
                    <span className="code-term-history-spacer" />
                    <button type="button" className="code-term-history-remove" onClick={() => void remove(selectedId)}>
                        Remove
                    </button>
                </div>
                {error && <div className="code-term-history-error">{error}</div>}
                <div className="code-term-history-xterm" ref={hostRef} />
            </div>
        );
    }

    return (
        <div className="code-term-history">
            <div className="code-term-history-bar">
                <span className="code-term-history-title">Past terminal sessions</span>
                <span className="code-term-history-spacer" />
                <button type="button" className="code-term-history-refresh" onClick={() => void refresh()}>
                    Refresh
                </button>
            </div>
            {error && <div className="code-term-history-error">{error}</div>}
            {sessions === null ? (
                <div className="code-term-history-empty">Loading…</div>
            ) : sessions.length === 0 ? (
                <div className="code-term-history-empty">
                    No past sessions yet. Terminal sessions (and their output) are kept across app restarts and will
                    show up here.
                </div>
            ) : (
                <ul className="code-term-history-list">
                    {sessions.map((s) => (
                        <li key={s.id} className="code-term-history-item">
                            <button
                                type="button"
                                className="code-term-history-row"
                                onClick={() => setSelectedId(s.id)}
                                title={s.command}
                            >
                                <span className="code-term-history-cmd">{s.label ?? s.command}</span>
                                <span className="code-term-history-meta">
                                    {s.cwd ? `${s.cwd} · ` : ''}
                                    {relativeTime(s.lastActiveAt)} · {exitLabel(s)}
                                </span>
                            </button>
                            <button
                                type="button"
                                className="code-term-history-delete"
                                title="Remove this session and its history"
                                aria-label="Remove session"
                                onClick={() => void remove(s.id)}
                            >
                                ×
                            </button>
                        </li>
                    ))}
                </ul>
            )}
        </div>
    );
};

export default TerminalHistory;
