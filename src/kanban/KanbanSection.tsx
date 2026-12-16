import React, { useCallback, useEffect, useRef, useState } from 'react';
import './kanban.css';
import type { OllamaModel, PullState, ThinkLevel } from '../lib/ollama';
import { hasDesktopBridge } from '../lib/desktop';
import { windowLabel } from '../lib/windowRole';
import type { KanbanStore } from './useKanbanStore';
import type { KanbanChatEngine } from './useKanbanChat';
import KanbanLibrarySidebar from './KanbanLibrarySidebar';
import KanbanChatPane from './KanbanChatPane';
import KanbanBoard from './KanbanBoard';

// Everything the Kanban-mode chat needs, threaded from App.tsx so the chat has
// full parity with the main composer (model picker, reasoning effort selector,
// pull/delete, connection status) without App.tsx having to know how the chat is
// laid out. The Kanban chat keeps its OWN conversations + effort state; these
// are the shared Ollama bits only.
export interface KanbanChatProps {
    models: OllamaModel[];
    modelName: string;
    onModelChange: (value: string) => void;
    onRefreshModels: () => void;
    onPullModel: (value: string) => void;
    onCancelPull: (value: string) => void;
    onDeleteModel: (value: string) => void;
    pulls: Record<string, PullState>;
    ollamaState: 'checking' | 'online' | 'offline';
    systemPrompt: string;
    defaultEffort: ThinkLevel;
    // Orchestrate mode: when true, sub-agents always use the orchestrator chat's own
    // model + effort (no per-spawn picker card). Defaults false → a picker pops per spawn.
    orchestratorAlwaysDefaultModel?: boolean;
    // Orchestrate mode: when true, the orchestrator auto-selects each sub-agent's
    // model from the complexity mapping below, skipping the per-spawn picker.
    orchestratorAutoSelectModels?: boolean;
    // Orchestrate mode: when true, EVERY sub-agent runs on `subagentFixedModel`
    // below — one model for all workers, whatever the chat orchestrates with and
    // however complex the task is. Mutually exclusive with the two switches above
    // (the Settings UI clears the other modes when one is turned on).
    orchestratorFixedSubagentModel?: boolean;
    // The model every sub-agent runs on while that switch is ON (null = unset →
    // the picker card still asks).
    subagentFixedModel?: string | null;
    // The model id mapped to each sub-agent complexity level (null = unset →
    // the picker card falls back for that level). Set via the Agents settings tab.
    subagentModelLow?: string | null;
    subagentModelMedium?: string | null;
    subagentModelHigh?: string | null;
    subagentEffortLow?: string | null;
    subagentEffortMedium?: string | null;
    subagentEffortHigh?: string | null;
    // 🚀 Launch mode: the same three choices for TERMINAL agents (real coding CLIs)
    // as the orchestrator fields above make for in-app sub-agents. Separate keys on
    // purpose — see the note on AppSettings.launchAlwaysDefaultModel. The per-tier
    // effort pairs with the tier's model: it is exported as the model→effort MAP
    // (the launch server's fallback) AND now travels per-launch (card 11), so two
    // tiers on the same model keep their own depths.
    launchAlwaysDefaultModel?: boolean;
    launchAutoSelectModels?: boolean;
    launchModelLow?: string | null;
    launchModelMedium?: string | null;
    launchModelHigh?: string | null;
    launchEffortLow?: string | null;
    launchEffortMedium?: string | null;
    launchEffortHigh?: string | null;
    /** Which CLI a terminal agent uses when the model names none; 'ask' pauses. */
    launchDefaultCli?:  import('../lib/launchTools').LaunchCliOption | 'ask';
    /** Settings → Launch → "Auto-approve everything terminal agents ask". The
     *  Launch prompt states the TRUTH about it — who answers a command approval
     *  (the user, or nobody because agents approve their own) — instead of a
     *  fixed sentence that is wrong for one of the two settings. */
    launchAutoApproveAll?: boolean;
    /** Settings → Agents → "Modes in the mode selector": the modes the user unchecked. The
     *  Code composer's selector and `/` palette skip them (lib/modeVisibility.ts). */
    hiddenCodeModes?: readonly import('../code/codeEngineTypes').CodeMode[];
    /** Settings → PR Review → default reviewers: how many a new review starts with and each
     *  one's model + effort. null/absent = not set (the setup offers the last lineup). */
    prReviewDefaultReviewers?: readonly import('../code/prReviewBatch').PrReviewDefaultReviewer[] | null;
    /** Settings → PR Review → the final reviewer's default model + effort. null/absent = not
     *  set (the setup offers the last final-review choice that ran). */
    prReviewDefaultSynthesis?: import('../code/prReviewBatch').PrReviewSynthesisDefaults | null;
    /** Settings → PR Review → PR Review rules: the user's own rules, appended to the built-in
     *  constitution in the PR Review prompt (lib/prReviewConstitution.ts). */
    prReviewExtraRules?: string;
    onOpenSettings: () => void;
    connectionLabel: string;
    // Web search (globe toggle): available only while an Ollama account is
    // signed in to the local daemon; enabled is the user's persisted choice.
    webSearchAvailable: boolean;
    webSearchEnabled: boolean;
    onToggleWebSearch: () => void;
    // Cloud (web app) models — tier-gated OpenRouter models via the proxy.
    cloudModels?: import('../lib/cloud').CloudModel[];
    // Capability lookup can use the full live catalog without exposing unsaved
    // models in the picker (which intentionally receives cloudModels only).
    cloudCapabilityModels?: import('../lib/cloud').CloudModel[];
    // The FULL public browse catalog — used to classify WHY a saved model is
    // blocked for the user's tier (closed-frontier vs. above the Starter
    // low-usage allowance) so the picker can show the specific upgrade message.
    cloudFullCatalog?: import('../lib/cloud').CloudModel[];
    cloudGate?: import('../lib/cloud').CloudModelGate;
    cloudSignedIn?: boolean;
    onCloudSignIn?: () => void;
    onUpgrade?: () => void;
    // Jump to the Models app (browse/save surface). The picker shows this as a
    // "Browse & save models" affordance instead of a live cloud catalog.
    onOpenModelsApp?: () => void;
    // The signed-in account's plan + monthly usage (from /api/me/status). Shown
    // at the bottom of the token-context popover as "Cloud usage limit this
    // month"; free / signed-out users get an upgrade call-to-action there.
    cloudStatus?: import('../lib/cloud').CloudAccountStatus | null;
}

interface KanbanSectionProps {
    chat: KanbanChatProps;
    // The board store and chat engine are created at the app root (App.tsx) and
    // threaded in, so a Kanban chat keeps running when this section unmounts.
    kanban: KanbanStore;
    engine: KanbanChatEngine;
    // Recently-opened Code project folders, so the Kanban composer's "@" popup can
    // offer to attach one as read-only context.
    recentProjects?: string[];
    // Optionally report the library (left) sidebar's open/closed state up. The
    // bottom dock no longer rides with the sidebar (it's always shown), so this is
    // now unused — kept optional in case a future consumer wants the signal.
    onSidebarOpenChange?: (open: boolean) => void;
}

// The chat pane is user-resizable; its width persists across sessions. (Width key
// kept from the previous chat-rail layout so existing saved widths carry over.)
const CHAT_PANE_WIDTH_KEY = 'chatoss.kanban.chatRailWidth.v1';
const LIBRARY_COLLAPSED_KEY = 'chatoss.kanban.libraryCollapsed.v1';
const CHAT_PANE_COLLAPSED_KEY = 'chatoss.kanban.chatPaneCollapsed.v1';
// Fixed width of the library sidebar. MUST match `--kanban-lib-w` in kanban.css —
// the resize math offsets the pointer by it to derive the chat pane's width.
const LIBRARY_WIDTH = 300;
// Min is generous so the composer's full control row — "+", globe (web search),
// reasoning toggle, model pill, send — fits on one line without ellipsizing the
// model name away.
const MIN_CHAT_PANE = 440;
const MAX_CHAT_PANE = 700;
const DEFAULT_CHAT_PANE = 460;

const clampPaneWidth = (value: number) => Math.max(MIN_CHAT_PANE, Math.min(MAX_CHAT_PANE, value));

const loadChatPaneWidth = (): number => {
    try {
        const stored = Number(localStorage.getItem(CHAT_PANE_WIDTH_KEY));
        return Number.isFinite(stored) && stored > 0 ? clampPaneWidth(stored) : DEFAULT_CHAT_PANE;
    } catch {
        return DEFAULT_CHAT_PANE;
    }
};

const loadLibraryCollapsed = (): boolean => {
    try {
        return localStorage.getItem(LIBRARY_COLLAPSED_KEY) === '1';
    } catch {
        return false;
    }
};

const loadChatPaneCollapsed = (): boolean => {
    try {
        return localStorage.getItem(CHAT_PANE_COLLAPSED_KEY) === '1';
    } catch {
        return false;
    }
};

// The macOS traffic-light sidebar toggle, mirroring the Chat section's top-left
// control. Here it hides/shows the project + chat list (the library), leaving the
// chat pane open beside the board.
const SidebarIcon: React.FC = () => (
    <svg width="17" height="17" viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <rect x="1.75" y="2.75" width="12.5" height="10.5" rx="2.25" stroke="currentColor" strokeWidth="1.3" />
        <path d="M6 3v10" stroke="currentColor" strokeWidth="1.3" />
    </svg>
);

// Toggles just the chat pane (the middle "Kanban Agent" column), so the board can
// take the full width. Independent of the library toggle above.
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

const ComposeIcon: React.FC = () => (
    <svg width="17" height="17" viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <path
            d="M8.5 2.5H4A1.5 1.5 0 0 0 2.5 4v8A1.5 1.5 0 0 0 4 13.5h8A1.5 1.5 0 0 0 13.5 12V7.5"
            stroke="currentColor"
            strokeWidth="1.3"
            strokeLinecap="round"
        />
        <path d="M11 1.9 14.1 5l-5.1 5.1H6V7L11 1.9Z" stroke="currentColor" strokeWidth="1.3" strokeLinejoin="round" />
    </svg>
);

// Layout host for the Kanban section: three columns —
//   [ library sidebar ] [ chat pane ] [ board ]
// The board store AND the chat engine both live here and are handed to the panes,
// so the library (project + chat lists), the chat pane (transcript + composer),
// the board, and tool calls all read and mutate the same Kanban state. The
// top-left cluster has two independent toggles: one hides the library, the other
// hides the chat pane (letting the board go full width). Either, both, or neither.
const KanbanSection: React.FC<KanbanSectionProps> = ({ chat, kanban, engine, recentProjects, onSidebarOpenChange }) => {
    const [libraryCollapsed, setLibraryCollapsed] = useState(loadLibraryCollapsed);
    const [chatPaneCollapsed, setChatPaneCollapsed] = useState(loadChatPaneCollapsed);
    const [chatPaneWidth, setChatPaneWidth] = useState(loadChatPaneWidth);
    const [resizing, setResizing] = useState(false);
    const shellRef = useRef<HTMLDivElement>(null);

    useEffect(() => {
        try {
            localStorage.setItem(CHAT_PANE_WIDTH_KEY, String(chatPaneWidth));
        } catch {
            // non-essential UI state — ignore write failures.
        }
    }, [chatPaneWidth]);

    useEffect(() => {
        try {
            localStorage.setItem(LIBRARY_COLLAPSED_KEY, libraryCollapsed ? '1' : '0');
        } catch {
            // non-essential UI state — ignore write failures.
        }
    }, [libraryCollapsed]);

    // Report the library sidebar's open state up if a consumer wants it.
    useEffect(() => {
        onSidebarOpenChange?.(!libraryCollapsed);
    }, [libraryCollapsed, onSidebarOpenChange]);

    useEffect(() => {
        try {
            localStorage.setItem(CHAT_PANE_COLLAPSED_KEY, chatPaneCollapsed ? '1' : '0');
        } catch {
            // non-essential UI state — ignore write failures.
        }
    }, [chatPaneCollapsed]);

    // ⌘B (macOS) / Ctrl+B toggles BOTH the project library AND the chat pane at once
    // (a single "hide the sidebars" shortcut, like Cursor). The two top-left toggle
    // icons remain independent so either sidebar can still be collapsed on its own.
    // BROWSER-ONLY: in the packaged app the native menu owns ⌘B (WKWebView doesn't
    // reliably deliver ⌘-accelerators to JS) — see the event listener below.
    useEffect(() => {
        const onKeyDown = (event: KeyboardEvent) => {
            if (
                (event.metaKey || event.ctrlKey) &&
                !event.shiftKey &&
                !event.altKey &&
                event.key.toLowerCase() === 'b' &&
                !hasDesktopBridge()
            ) {
                event.preventDefault();
                setLibraryCollapsed((value) => !value);
                setChatPaneCollapsed((value) => !value);
            }
        };
        window.addEventListener('keydown', onKeyDown);
        return () => window.removeEventListener('keydown', onKeyDown);
    }, []);

    // Native "View → Toggle Sidebar (⌘B)" menu → toggle BOTH the project library and
    // the chat pane at once while Kanban is on screen. Desktop only (this component is
    // only mounted in Kanban).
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
                setLibraryCollapsed((value) => !value);
                setChatPaneCollapsed((value) => !value);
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

    // Drag the handle between the chat pane and the board to resize the pane. Its
    // width is the pointer's distance from the shell's left edge, minus the library
    // column (which is 0 when collapsed), clamped to a sane range.
    const startResize = useCallback(
        (event: React.MouseEvent) => {
            event.preventDefault();
            const left = shellRef.current?.getBoundingClientRect().left ?? 0;
            const libOffset = libraryCollapsed ? 0 : LIBRARY_WIDTH;
            setResizing(true);
            const onMove = (moveEvent: MouseEvent) =>
                setChatPaneWidth(clampPaneWidth(moveEvent.clientX - left - libOffset));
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
        [libraryCollapsed],
    );

    return (
        <div
            ref={shellRef}
            className={`kanban-shell ${libraryCollapsed ? 'kanban-shell--library-collapsed' : ''} ${
                chatPaneCollapsed ? 'kanban-shell--chat-collapsed' : ''
            } ${resizing ? 'kanban-shell--resizing' : ''}`}
            style={{ '--kanban-chat-pane-w': `${chatPaneWidth}px` } as React.CSSProperties}
        >
            <div className="window-controls">
                <button
                    className="win-btn"
                    type="button"
                    aria-label={libraryCollapsed ? 'Show projects' : 'Hide projects'}
                    title={libraryCollapsed ? 'Show projects' : 'Hide projects'}
                    onClick={() => setLibraryCollapsed((value) => !value)}
                >
                    <SidebarIcon />
                </button>
                <button
                    className={`win-btn ${chatPaneCollapsed ? '' : 'win-btn--active'}`}
                    type="button"
                    aria-label={chatPaneCollapsed ? 'Show chat' : 'Hide chat'}
                    title={chatPaneCollapsed ? 'Show chat' : 'Hide chat'}
                    onClick={() => setChatPaneCollapsed((value) => !value)}
                >
                    <ChatPaneIcon />
                </button>
                {libraryCollapsed && !chatPaneCollapsed && (
                    <button
                        className="win-btn"
                        type="button"
                        aria-label="New chat"
                        title="New chat"
                        onClick={() => {
                            engine.newChat();
                        }}
                    >
                        <ComposeIcon />
                    </button>
                )}
            </div>

            <KanbanLibrarySidebar kanban={kanban} engine={engine} />
            <KanbanChatPane chat={chat} kanban={kanban} engine={engine} recentProjects={recentProjects ?? []} />
            <div
                className={`kanban-pane-resize ${resizing ? 'dragging' : ''}`}
                role="separator"
                aria-orientation="vertical"
                aria-label="Resize chat panel"
                title="Drag to resize the chat panel"
                onMouseDown={startResize}
            />
            <KanbanBoard kanban={kanban} />
        </div>
    );
};

export default KanbanSection;
