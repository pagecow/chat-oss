import React, { useCallback, useEffect, useRef, useState } from 'react';
import './connect.css';
import type { KanbanChatProps } from '../kanban/KanbanSection';
import type { ConnectChatEngine } from './useConnectChat';
import ConnectChatPane from './ConnectChatPane';
import { openExternal, hasDesktopBridge } from '../lib/desktop';
import { windowLabel } from '../lib/windowRole';
import { FEATURED_CONNECTORS, type FeaturedConnector } from '../lib/connectCatalog';
import {
    addMcpConnection,
    reconnectMcp,
    removeMcpConnection,
    setMcpEnabled,
    testMcpConnection,
    useMcpServers,
    type McpServerState,
} from '../lib/mcpRuntime';

// The Connect app — laid out like the Kanban/Models sections, three columns:
//
//   [ your servers (sidebar) | Connect assistant (AI chat) | connectors (main) ]
//
// • The SIDEBAR lists the user's MCP connections with live status dots — the
//   "things saved" column of the standard app layout.
// • The CHAT PANE is an agent that manages connections by tool call AND can
//   call the connected servers' own tools (see useConnectChat.ts).
// • The MAIN column manages connections: connected-server cards (enable/test/
//   reconnect/remove), the featured one-click connectors (GitHub, Stripe,
//   Vercel, Supabase, Resend, Gmail, Expo), and a custom-server form. Credentials are pasted
//   HERE by the user — never through the chat.
//
// Once a server is connected + enabled, lib/mcpRuntime.ts advertises its tools
// to the AI in EVERY ChatOSS app. See AGENTS.md "The Connect app".

const SIDEBAR_COLLAPSED_KEY = 'chatoss.connect.sidebarCollapsed.v1';
const CHAT_COLLAPSED_KEY = 'chatoss.connect.chatPaneCollapsed.v1';
const CHAT_WIDTH_KEY = 'chatoss.connect.chatPaneWidth.v1';

// Fixed sidebar width — must match --connect-side-w in connect.css.
const SIDEBAR_WIDTH = 280;
const MIN_CHAT_PANE = 440;
const MAX_CHAT_PANE = 700;
const DEFAULT_CHAT_PANE = 460;

const clampPaneWidth = (value: number) => Math.max(MIN_CHAT_PANE, Math.min(MAX_CHAT_PANE, value));

const loadChatPaneWidth = (): number => {
    try {
        const stored = Number(localStorage.getItem(CHAT_WIDTH_KEY));
        return Number.isFinite(stored) && stored > 0 ? clampPaneWidth(stored) : DEFAULT_CHAT_PANE;
    } catch {
        return DEFAULT_CHAT_PANE;
    }
};

const loadBool = (key: string): boolean => {
    try {
        return localStorage.getItem(key) === '1';
    } catch {
        return false;
    }
};
const saveBool = (key: string, value: boolean): void => {
    try {
        localStorage.setItem(key, value ? '1' : '0');
    } catch {
        // non-essential UI state
    }
};

// ── Icons ────────────────────────────────────────────────────────────────────

const SidebarIcon: React.FC = () => (
    <svg width="17" height="17" viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <rect x="1.75" y="2.75" width="12.5" height="10.5" rx="2.25" stroke="currentColor" strokeWidth="1.3" />
        <path d="M6 3v10" stroke="currentColor" strokeWidth="1.3" />
    </svg>
);

const ChatPaneIcon: React.FC = () => (
    <svg width="17" height="17" viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <path
            d="M2.5 4.25A1.75 1.75 0 0 1 4.25 2.5h7.5A1.75 1.75 0 0 1 13.5 4.25v5A1.75 1.75 0 0 1 11.75 11H6.5l-3 2.5V11H4.25A1.75 1.75 0 0 1 2.5 9.25v-5Z"
            stroke="currentColor"
            strokeWidth="1.3"
            strokeLinejoin="round"
        />
    </svg>
);

// Simple monochrome plug/service glyphs (brand-neutral outlines).
const PlugGlyph: React.FC = () => (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <path
            d="M5.5 2v3M10.5 2v3M4 5h8v2.5A4 4 0 0 1 8 11.5 4 4 0 0 1 4 7.5V5ZM8 11.5V14"
            stroke="currentColor"
            strokeWidth="1.3"
            strokeLinecap="round"
            strokeLinejoin="round"
        />
    </svg>
);

const GITHUB_GLYPH = (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
        <path d="M8 .8a7.2 7.2 0 0 0-2.28 14.03c.36.07.5-.15.5-.35v-1.22c-2 .43-2.43-.97-2.43-.97-.33-.83-.8-1.05-.8-1.05-.66-.45.05-.44.05-.44.72.05 1.1.74 1.1.74.65 1.1 1.7.79 2.1.6.07-.47.26-.79.46-.97-1.6-.18-3.29-.8-3.29-3.56 0-.79.28-1.43.74-1.94-.07-.18-.32-.91.07-1.9 0 0 .6-.2 1.98.74a6.9 6.9 0 0 1 3.6 0c1.37-.93 1.97-.74 1.97-.74.4.99.15 1.72.07 1.9.46.5.74 1.15.74 1.94 0 2.77-1.69 3.38-3.3 3.56.26.22.5.66.5 1.33v1.98c0 .2.13.42.5.35A7.2 7.2 0 0 0 8 .8Z" />
    </svg>
);

const STRIPE_GLYPH = (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <path
            d="M10.8 5.2c-.9-.4-2-.7-3-.7-1 0-1.6.3-1.6.9 0 1.7 5.4.8 5.4 4.2 0 1.7-1.5 2.9-3.9 2.9-1.2 0-2.5-.3-3.5-.8v-2.3c1 .6 2.4 1 3.5 1 1 0 1.7-.3 1.7-1 0-1.8-5.4-.9-5.4-4.2 0-1.7 1.4-2.8 3.8-2.8 1 0 2.1.2 3 .6v2.2Z"
            fill="currentColor"
        />
    </svg>
);

const VERCEL_GLYPH = (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
        <path d="M8 2.5 14.5 13h-13L8 2.5Z" />
    </svg>
);

const SUPABASE_GLYPH = (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
        <path d="M8.9 1.4 3.2 8.6a.9.9 0 0 0 .7 1.5h3.6l-.4 4.5c0 .5.6.7.9.3l5.7-7.2a.9.9 0 0 0-.7-1.5H9.4l.4-4.5c0-.5-.6-.7-.9-.3Z" />
    </svg>
);

// Paper-plane (send) mark — reads as "email" next to the Resend card, in the
// same monochrome outline style as the Stripe glyph.
const RESEND_GLYPH = (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <path
            d="M14.2 1.8 1.9 7.1c-.5.2-.4.9.1 1l4.7 1.3 1.3 4.7c.1.5.8.6 1 .1l5.3-12.3c.1-.1 0-.2-.1-.1Z"
            stroke="currentColor"
            strokeWidth="1.3"
            strokeLinejoin="round"
        />
        <path d="M6.7 9.4 14.2 1.8" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
    </svg>
);

// Envelope mark — reads as "email" next to the Gmail card, in the same
// monochrome outline style as the Stripe/Resend glyphs.
const GMAIL_GLYPH = (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <rect x="1.75" y="3.25" width="12.5" height="9.5" rx="1.75" stroke="currentColor" strokeWidth="1.3" />
        <path d="m2.6 4.7 5.4 3.9 5.4-3.9" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
);

// Expo's chevron mark — the official logomark from expo/logos (svg/logo-type-a),
// monochrome, same 16px card size as the other glyphs.
const EXPO_GLYPH = (
    <svg width="16" height="16" viewBox="0 0 24 22" fill="currentColor" aria-hidden="true">
        <path d="M11.39 8.269c.19-.277.397-.312.565-.312.168 0 .447.035.637.312 1.49 2.03 3.95 6.075 5.765 9.06 1.184 1.945 2.093 3.44 2.28 3.63.7.714 1.66.269 2.218-.541.549-.797.701-1.357.701-1.954 0-.407-7.958-15.087-8.759-16.309C14.027.98 13.775.683 12.457.683h-.988c-1.315 0-1.505.297-2.276 1.472C8.392 3.377.433 18.057.433 18.463c0 .598.153 1.158.703 1.955.558.81 1.518 1.255 2.218.54.186-.19 1.095-1.684 2.279-3.63 1.815-2.984 4.267-7.029 5.758-9.06z" />
    </svg>
);

const FEATURED_GLYPHS: Record<string, React.ReactNode> = {
    github: GITHUB_GLYPH,
    stripe: STRIPE_GLYPH,
    vercel: VERCEL_GLYPH,
    supabase: SUPABASE_GLYPH,
    resend: RESEND_GLYPH,
    gmail: GMAIL_GLYPH,
    expo: EXPO_GLYPH,
};

// ── The connect sheet (featured credential entry / custom server form) ─────

interface SheetProps {
    featured: FeaturedConnector | null; // null → custom-server mode
    onClose: () => void;
}

const ConnectSheet: React.FC<SheetProps> = ({ featured, onClose }) => {
    const [credential, setCredential] = useState('');
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState<string | null>(null);
    // Custom-mode state.
    const [customName, setCustomName] = useState('');
    const [customKind, setCustomKind] = useState<'http' | 'stdio'>('http');
    const [customUrl, setCustomUrl] = useState('');
    const [customToken, setCustomToken] = useState('');
    const [customCommand, setCustomCommand] = useState('');

    useEffect(() => {
        const onKey = (event: KeyboardEvent) => {
            if (event.key === 'Escape' && !busy) onClose();
        };
        document.addEventListener('keydown', onKey);
        return () => document.removeEventListener('keydown', onKey);
    }, [busy, onClose]);

    const submit = async () => {
        setError(null);
        setBusy(true);
        try {
            let state: McpServerState;
            if (featured) {
                const token = credential.trim();
                if (featured.authLabel && !token) {
                    setError(`Enter the ${featured.authLabel.toLowerCase()} first.`);
                    setBusy(false);
                    return;
                }
                state = await addMcpConnection(
                    { name: featured.name, transport: featured.buildTransport(token), featuredId: featured.id },
                    { discardOnError: true },
                );
            } else {
                const name = customName.trim();
                if (!name) {
                    setError('Give the server a name.');
                    setBusy(false);
                    return;
                }
                if (customKind === 'http') {
                    const url = customUrl.trim();
                    if (!/^https?:\/\//i.test(url)) {
                        setError('The endpoint must start with http(s)://.');
                        setBusy(false);
                        return;
                    }
                    const token = customToken.trim();
                    state = await addMcpConnection(
                        {
                            name,
                            transport: {
                                kind: 'http',
                                url,
                                ...(token ? { headers: { Authorization: `Bearer ${token}` } } : {}),
                            },
                        },
                        { discardOnError: true },
                    );
                } else {
                    const parts = customCommand.trim().split(/\s+/).filter(Boolean);
                    if (parts.length === 0) {
                        setError('Enter the command that starts the server (e.g. "npx -y some-mcp-server").');
                        setBusy(false);
                        return;
                    }
                    state = await addMcpConnection(
                        { name, transport: { kind: 'stdio', command: parts[0], args: parts.slice(1) } },
                        { discardOnError: true },
                    );
                }
            }
            if (state.status === 'ready') {
                onClose();
            } else {
                setError(state.error ?? 'The server did not answer the MCP handshake.');
            }
        } finally {
            setBusy(false);
        }
    };

    return (
        <div className="connect-sheet-overlay" onMouseDown={(event) => event.target === event.currentTarget && !busy && onClose()}>
            <div className="connect-sheet" role="dialog" aria-modal="true" aria-label={featured ? `Connect ${featured.name}` : 'Add custom server'}>
                <h2>
                    <span className="connect-featured-glyph">{featured ? FEATURED_GLYPHS[featured.id] ?? <PlugGlyph /> : <PlugGlyph />}</span>
                    {featured ? `Connect ${featured.name}` : 'Add a custom MCP server'}
                </h2>
                {featured ? (
                    <>
                        <p className="connect-sheet-desc">{featured.description}</p>
                        {featured.note && <p className="connect-sheet-note">{featured.note}</p>}
                        {featured.authLabel && (
                            <label>
                                {featured.authLabel}
                                <input
                                    type="password"
                                    value={credential}
                                    autoFocus
                                    placeholder={featured.authLabel}
                                    onChange={(event) => setCredential(event.target.value)}
                                    onKeyDown={(event) => {
                                        // Prevent arrow keys from inserting control characters at boundaries
                                        const target = event.target as HTMLTextAreaElement | HTMLInputElement;
                                        if (target && typeof target.selectionStart === 'number' && typeof target.value === 'string') {
                                            if (target.selectionStart === 0 && target.selectionEnd === 0 && event.key === 'ArrowLeft') {
                                                event.preventDefault();
                                                return;
                                            }
                                            if (target.selectionStart === target.value.length && target.selectionEnd === target.value.length && event.key === 'ArrowRight') {
                                                event.preventDefault();
                                                return;
                                            }
                                        }
                                        if (event.key === 'Enter') void submit();
                                    }}
                                />
                                {(featured.authHelp || featured.helpUrl) && (
                                    <span className="connect-sheet-help">
                                        {featured.authHelp}{' '}
                                        {featured.helpUrl && (
                                            <button type="button" onClick={() => void openExternal(featured.helpUrl!)}>
                                                Get a token ↗
                                            </button>
                                        )}
                                    </span>
                                )}
                            </label>
                        )}
                        <p className="connect-sheet-note">
                            Stored only on this Mac and verified now with a live MCP handshake. Once connected, {featured.name}
                            ’s tools are available to the AI in every ChatOSS app.
                        </p>
                    </>
                ) : (
                    <>
                        <label>
                            Name
                            <input
                                type="text"
                                value={customName}
                                autoFocus
                                placeholder="My server"
                                onChange={(event) => setCustomName(event.target.value)}
                            />
                        </label>
                        <div className="connect-sheet-tabs" role="tablist" aria-label="Transport">
                            <button
                                type="button"
                                role="tab"
                                aria-selected={customKind === 'http'}
                                className={`connect-sheet-tab ${customKind === 'http' ? 'active' : ''}`}
                                onClick={() => setCustomKind('http')}
                            >
                                Remote (HTTP)
                            </button>
                            <button
                                type="button"
                                role="tab"
                                aria-selected={customKind === 'stdio'}
                                className={`connect-sheet-tab ${customKind === 'stdio' ? 'active' : ''}`}
                                onClick={() => setCustomKind('stdio')}
                            >
                                Local command (stdio)
                            </button>
                        </div>
                        {customKind === 'http' ? (
                            <>
                                <label>
                                    Endpoint URL
                                    <input
                                        type="text"
                                        value={customUrl}
                                        placeholder="https://example.com/mcp"
                                        onChange={(event) => setCustomUrl(event.target.value)}
                                    />
                                </label>
                                <label>
                                    Bearer token (optional)
                                    <input
                                        type="password"
                                        value={customToken}
                                        placeholder="Leave empty if the server needs no auth"
                                        onChange={(event) => setCustomToken(event.target.value)}
                                    />
                                </label>
                            </>
                        ) : (
                            <label>
                                Command
                                <input
                                    type="text"
                                    value={customCommand}
                                    placeholder="npx -y some-mcp-server"
                                    onChange={(event) => setCustomCommand(event.target.value)}
                                />
                                <span className="connect-sheet-help">
                                    Runs locally as a child process speaking MCP over stdio (needs the runtime, e.g.
                                    Node.js, installed).
                                </span>
                            </label>
                        )}
                    </>
                )}
                {error && <p className="connect-sheet-error">{error}</p>}
                <div className="connect-sheet-actions">
                    <button type="button" className="connect-btn" disabled={busy} onClick={onClose}>
                        Cancel
                    </button>
                    <button type="button" className="connect-btn primary" disabled={busy} onClick={() => void submit()}>
                        {busy ? 'Connecting…' : 'Connect'}
                    </button>
                </div>
            </div>
        </div>
    );
};

// ── The section ──────────────────────────────────────────────────────────────

interface ConnectSectionProps {
    chatProps: KanbanChatProps;
    engine: ConnectChatEngine;
}

const STATUS_TEXT: Record<string, string> = {
    ready: 'Connected',
    connecting: 'Connecting…',
    error: 'Error',
    disabled: 'Disabled',
};

const ConnectSection: React.FC<ConnectSectionProps> = ({ chatProps, engine }) => {
    const servers = useMcpServers();
    const [collapsed, setCollapsed] = useState(() => loadBool(SIDEBAR_COLLAPSED_KEY));
    const [chatCollapsed, setChatCollapsed] = useState(() => loadBool(CHAT_COLLAPSED_KEY));
    const [chatPaneWidth, setChatPaneWidth] = useState(loadChatPaneWidth);
    const [resizing, setResizing] = useState(false);
    const [sheet, setSheet] = useState<{ featured: FeaturedConnector | null } | null>(null);
    const [testNote, setTestNote] = useState<{ id: string; message: string } | null>(null);
    const shellRef = useRef<HTMLDivElement>(null);

    useEffect(() => saveBool(SIDEBAR_COLLAPSED_KEY, collapsed), [collapsed]);
    useEffect(() => saveBool(CHAT_COLLAPSED_KEY, chatCollapsed), [chatCollapsed]);
    useEffect(() => {
        try {
            localStorage.setItem(CHAT_WIDTH_KEY, String(chatPaneWidth));
        } catch {
            // non-essential UI state
        }
    }, [chatPaneWidth]);

    // Native "View → Toggle Sidebar (⌘B)" menu → toggle BOTH the servers sidebar
    // and the chat pane at once while Connect is on screen (mirrors Kanban/Code).
    // Desktop only — this component is only mounted in Connect, so the event is a
    // no-op while another section is on screen.
    useEffect(() => {
        if (!hasDesktopBridge()) return;
        let unlisten: (() => void) | undefined;
        let cancelled = false;
        void import('@tauri-apps/api/event').then(({ listen }) => {
            if (cancelled) return;
            // Menu command carries the focused shell window's label (Phase 4 ①);
            // act only in that window. Single window ⇒ target 'main' ⇒ as before.
            void listen<{ target: string }>('toggle-sidebar', (event) => {
                if (event.payload.target !== windowLabel()) return;
                setCollapsed((value) => !value);
                setChatCollapsed((value) => !value);
            }).then((un) => {
                if (cancelled) un();
                else unlisten = un;
            });
        });
        return () => {
            cancelled = true;
            unlisten?.();
        };
    }, []);

    // Browser-only ⌘B (dev preview): the native menu owns the accelerator in the
    // packaged app, so this is gated to !hasDesktopBridge() to avoid a double-toggle.
    useEffect(() => {
        if (hasDesktopBridge()) return;
        const onKeyDown = (event: KeyboardEvent) => {
            if (!(event.metaKey || event.ctrlKey) || event.shiftKey || event.altKey) return;
            if (event.key.toLowerCase() !== 'b') return;
            event.preventDefault();
            setCollapsed((value) => !value);
            setChatCollapsed((value) => !value);
        };
        window.addEventListener('keydown', onKeyDown);
        return () => window.removeEventListener('keydown', onKeyDown);
    }, []);

    const startResize = useCallback(
        (event: React.MouseEvent) => {
            event.preventDefault();
            const left = shellRef.current?.getBoundingClientRect().left ?? 0;
            const sideOffset = collapsed ? 0 : SIDEBAR_WIDTH;
            setResizing(true);
            const onMove = (moveEvent: MouseEvent) =>
                setChatPaneWidth(clampPaneWidth(moveEvent.clientX - left - sideOffset));
            const onUp = () => {
                setResizing(false);
                document.removeEventListener('mousemove', onMove);
                document.removeEventListener('mouseup', onUp);
                document.body.style.cursor = '';
                document.body.style.userSelect = '';
            };
            document.addEventListener('mousemove', onMove);
            document.addEventListener('mouseup', onUp);
            document.body.style.cursor = 'col-resize';
            document.body.style.userSelect = 'none';
        },
        [collapsed],
    );

    const connectedFeaturedIds = new Set(
        servers.map((state) => state.connection.featuredId).filter((id): id is string => !!id),
    );

    const runTest = async (id: string) => {
        const outcome = await testMcpConnection(id);
        setTestNote({ id, message: outcome.message });
        window.setTimeout(() => setTestNote((note) => (note?.id === id ? null : note)), 5000);
    };

    const renderServerCard = (state: McpServerState) => {
        const { connection } = state;
        const transportLabel =
            connection.transport.kind === 'http'
                ? connection.transport.url
                : `${connection.transport.command} ${connection.transport.args.join(' ')}`.trim();
        return (
            <div key={connection.id} className="connect-server-card">
                <div className="connect-server-top">
                    <span className="connect-featured-glyph">
                        {connection.featuredId ? FEATURED_GLYPHS[connection.featuredId] ?? <PlugGlyph /> : <PlugGlyph />}
                    </span>
                    <span className="connect-server-name">{connection.name}</span>
                    <span className="connect-server-meta" title={transportLabel}>
                        {transportLabel}
                    </span>
                    <span className="connect-server-status">
                        <span className={`connect-status-dot is-${state.status}`} aria-hidden="true" />
                        {STATUS_TEXT[state.status] ?? state.status}
                        {state.status === 'ready' && ` · ${state.tools.length} tools`}
                    </span>
                </div>
                {state.error && <p className="connect-server-error">{state.error}</p>}
                {testNote?.id === connection.id && <p className="connect-sheet-note">{testNote.message}</p>}
                <div className="connect-server-actions">
                    <button
                        type="button"
                        className={`connect-toggle ${connection.enabled ? 'on' : ''}`}
                        role="switch"
                        aria-checked={connection.enabled}
                        title={
                            connection.enabled
                                ? 'Enabled — its tools are available to the AI in every app'
                                : 'Disabled — its tools are hidden from the apps'
                        }
                        onClick={() => void setMcpEnabled(connection.id, !connection.enabled)}
                    >
                        <span className="connect-toggle-track">
                            <span className="connect-toggle-knob" />
                        </span>
                        {connection.enabled ? 'Enabled in all apps' : 'Disabled'}
                    </button>
                    <span className="spacer" />
                    {state.status === 'ready' && (
                        <button type="button" className="connect-btn" onClick={() => void runTest(connection.id)}>
                            Test
                        </button>
                    )}
                    {(state.status === 'error' || state.status === 'disabled') && (
                        <button type="button" className="connect-btn" onClick={() => void reconnectMcp(connection.id)}>
                            Reconnect
                        </button>
                    )}
                    <button
                        type="button"
                        className="connect-btn danger"
                        onClick={() => removeMcpConnection(connection.id)}
                    >
                        Remove
                    </button>
                </div>
            </div>
        );
    };

    return (
        <div
            ref={shellRef}
            className={`connect-shell ${collapsed ? 'connect-shell--collapsed' : ''} ${
                chatCollapsed ? 'connect-shell--chat-collapsed' : ''
            } ${resizing ? 'connect-shell--resizing' : ''}`}
            style={{ '--connect-chat-pane-w': `${chatPaneWidth}px` } as React.CSSProperties}
        >
            <div className="window-controls">
                <button
                    className="win-btn"
                    type="button"
                    aria-label={collapsed ? 'Show servers' : 'Hide servers'}
                    title={collapsed ? 'Show servers' : 'Hide servers'}
                    onClick={() => setCollapsed((v) => !v)}
                >
                    <SidebarIcon />
                </button>
                <button
                    className={`win-btn ${chatCollapsed ? '' : 'win-btn--active'}`}
                    type="button"
                    aria-label={chatCollapsed ? 'Show chat' : 'Hide chat'}
                    title={chatCollapsed ? 'Show chat' : 'Hide chat'}
                    onClick={() => setChatCollapsed((v) => !v)}
                >
                    <ChatPaneIcon />
                </button>
            </div>

            {/* ── Column 1: your MCP servers ──────────────────────────────────── */}
            <aside className="connect-sidebar" data-tauri-drag-region>
                <div className="connect-side-title">
                    Your servers <span className="connect-side-count">{servers.length}</span>
                </div>
                <p className="connect-side-sub">MCP servers wired into ChatOSS. Their tools work in every app.</p>
                <div className="connect-side-scroll">
                    {servers.length === 0 ? (
                        <div className="connect-side-empty">
                            Nothing connected yet. Hit Connect on GitHub, Stripe, Vercel, Supabase, Resend, Gmail, or
                            Expo on the right — or add any MCP server.
                        </div>
                    ) : (
                        servers.map((state) => (
                            <div key={state.connection.id} className="connect-side-row">
                                <span className={`connect-status-dot is-${state.status}`} aria-hidden="true" />
                                <span className="connect-side-name">{state.connection.name}</span>
                                <span className="connect-side-tools">
                                    {state.status === 'ready' ? `${state.tools.length} tools` : STATUS_TEXT[state.status]}
                                </span>
                            </div>
                        ))
                    )}
                </div>
                <p className="connect-side-hint">
                    MCP (Model Context Protocol) servers give the AI real tools — repos, payments, deploys, email.
                    Connected tools appear to the AI everywhere: Chat, Kanban, Code, and Models.
                </p>
            </aside>

            {/* ── Column 2: the Connect assistant ─────────────────────────────── */}
            <ConnectChatPane chat={chatProps} engine={engine} />
            <div
                className={`connect-pane-resize ${resizing ? 'dragging' : ''}`}
                role="separator"
                aria-orientation="vertical"
                aria-label="Resize chat panel"
                title="Drag to resize the chat panel"
                onMouseDown={startResize}
            />

            {/* ── Column 3: connectors ────────────────────────────────────────── */}
            <main className="connect-main">
                <div className="connect-main-drag" data-tauri-drag-region />
                <div className="connect-main-body">
                    <div className="connect-main-inner">
                        <header className="connect-header">
                            <h1>Connect</h1>
                            <p>
                                Plug MCP servers into ChatOSS. Once connected, a server’s tools are available to the AI
                                in <strong>every app</strong> — ask the Code agent to open a GitHub PR, the Chat
                                assistant to check a Stripe payment, or the Kanban agent to file issues.
                            </p>
                        </header>

                        {servers.length > 0 && (
                            <section className="connect-group">
                                <h2 className="connect-group-head">
                                    Connected
                                    <span className="connect-group-note">
                                        enabled servers share their tools with every app
                                    </span>
                                </h2>
                                {servers.map(renderServerCard)}
                            </section>
                        )}

                        <section className="connect-group">
                            <h2 className="connect-group-head">
                                Featured
                                <span className="connect-group-note">one-click setup with your own account</span>
                            </h2>
                            <div className="connect-featured-grid">
                                {FEATURED_CONNECTORS.map((connector) => (
                                    <div key={connector.id} className="connect-featured-card">
                                        <div className="connect-featured-top">
                                            <span className="connect-featured-glyph">
                                                {FEATURED_GLYPHS[connector.id] ?? <PlugGlyph />}
                                            </span>
                                            <span className="connect-featured-name">{connector.name}</span>
                                        </div>
                                        <p className="connect-featured-desc">{connector.description}</p>
                                        {connectedFeaturedIds.has(connector.id) ? (
                                            <span className="connect-featured-connected">
                                                <span className="connect-status-dot is-ready" aria-hidden="true" />
                                                Connected
                                            </span>
                                        ) : (
                                            <button
                                                type="button"
                                                className="connect-btn primary"
                                                onClick={() => setSheet({ featured: connector })}
                                            >
                                                Connect
                                            </button>
                                        )}
                                    </div>
                                ))}
                            </div>
                        </section>

                        <section className="connect-group">
                            <h2 className="connect-group-head">Custom</h2>
                            <div className="connect-custom-banner">
                                <span>
                                    Any MCP server works — a remote HTTP endpoint or a local command like{' '}
                                    <code>npx -y some-mcp-server</code>.
                                </span>
                                <button type="button" className="connect-btn" onClick={() => setSheet({ featured: null })}>
                                    Add custom server
                                </button>
                            </div>
                        </section>
                    </div>
                </div>
            </main>

            {sheet && <ConnectSheet featured={sheet.featured} onClose={() => setSheet(null)} />}
        </div>
    );
};

export default ConnectSection;
