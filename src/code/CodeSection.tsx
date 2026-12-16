import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { prReviewParentRunStatus } from './prReviewBatch';
import { createPortal } from 'react-dom';
import './code.css';
import './ide.css';
import '../apps/apps.css';
import { createDirInProject, hasDesktopBridge } from '../lib/desktop';
import { join } from '@tauri-apps/api/path';
import { windowLabel } from '../lib/windowRole';
import type { KanbanChatProps } from '../kanban/KanbanSection';
import type { KanbanStore } from '../kanban/useKanbanStore';
import { CODE_FULLSCREEN_KEY } from './useCodeSession';
import type { CodeSession, WorkAreaTab } from './useCodeSession';
import type { CodeChatEngine, ProposedTask } from './useChat';
import type { ThinkLevel } from '../lib/ollama';
import CodeSidebar from './CodeSidebar';
import CodeChatPane, { type CodeChatPaneHandle } from './CodeChatPane';
import WorkArea from './WorkArea';
import Terminal from './Terminal';
import NewTaskPopover from './NewTaskPopover';
import CodeToolbar from './CodeToolbar';
import {
    MAX_RIGHT_PANEL,
    MIN_RIGHT_PANEL,
    balanceWidthFor,
    rightRoomFor,
    sidebarWidthFor,
} from './codeLayout';
import OrchestratorBar from './OrchestratorBar';
import BackgroundTasksBar from './BackgroundTasksBar';
import { countVisibleBackgroundTasks, cornerStackTops } from './backgroundTasks';
import WorktreesPage from './WorktreesPage';
import CreatePreview from '../apps/CreatePreview';
import StorePublishDialog from '../apps/StorePublishDialog';
import { loadStoreApps, type PublishInput, type StoreApp } from '../apps/appStoreData';
import LaunchPanel, { loadLaunchView, type LaunchView } from './LaunchPanel';
import type { LaunchTerminals } from './useLaunchTerminals';
import {
    LAUNCH_MIN_CHAT_W,
    LAUNCH_DEFAULT_CHAT_W,
    LAUNCH_SIDEBAR_W,
    clampLaunchChatW,
    launchMaxChatW,
} from './launchLayout';
import { packageAndInstallApp, appFolderFromPath } from '../lib/appPackage';
import { DOMAIN_CODE_CHATS, DOMAIN_CREATE_CHATS, DOMAIN_REMIX_CHATS } from '../lib/db';
import { CODE_VIEW_REQUEST_KEY } from '../lib/sectionState';
import { EFFORT_LABELS } from '../components/EffortSelector';
import { buildTemplateFiles, writeTemplateProject } from './createProjectTemplate';
import { toKebab } from './kebab';
import { planNewProject } from './newProjectPlan';
import RemixPanel from './RemixPanel';
import { samePath } from '../lib/paths';
import type { RemixWorkspaceController } from './useRemixWorkspace';
import type { CodeView } from './codeEngineTypes';
import IdeEditor, { type IdeView } from './IdeEditor';
import IdeChatList from './IdeChatList';
import IdeProjectSelector from './IdeProjectSelector';
import { deriveSidebarOrder } from './sidebarOrder';
import { useRemoteRunStatus } from '../lib/runStatusSync';
import type { ConversationStatus } from '../components/ConversationStatusDot';
import type { CodeConversation } from './types';
import {
    clampIdeChatW,
    clampIdeSidebarW,
    decorationsFor,
    ideColumnLayoutFor,
    IDE_CHAT_W,
    IDE_SIDEBAR_MAX,
    IDE_SIDEBAR_MIN,
    IDE_SIDEBAR_W,
    type SearchRevealRequest,
} from './ideModel';
import { gitStatus as fetchGitStatus, type GitStatusResponse, type ProjectSearchMatch } from '../lib/desktop';

// Code mode uses the same Ollama/model/shared-settings surface as Kanban mode,
// but it keeps its own web-search toggle so the two sections don't cross-talk.
// Structural match with KanbanChatProps keeps the existing panes/sidebars happy.
export type CodeChatProps = KanbanChatProps;

// Layout host for the Code section: a collapsible sidebar + a flexible chat + a
// right-side drawer —
//   [ sidebar: projects → chats ] [ agent chat (biggest) ] [ drawer: file tree + editor/diff/terminal ]
// The right drawer defaults CLOSED so chat dominates (Code reads like the Chat page).
// The workspace state (useCodeSession) lives at the app root and is threaded in, so a
// live terminal / in-flight agent run survives a section switch — and the drawer
// collapses via CSS (width 0), never unmounting WorkArea, so the PTY survives too.
interface CodeSectionProps {
    chat: CodeChatProps;
    code: CodeSession;
    engine: CodeChatEngine;
    // The shared Kanban board store — threaded in so the Code right sidebar's
    // "Kanban" tab can show/edit a board (same store as the Kanban app).
    kanban: KanbanStore;
    // Optionally report the (left) sidebar's open/closed state up. The bottom dock
    // no longer rides with the sidebar (it's always shown), so this is now unused —
    // kept optional in case a future consumer wants the signal.
    onSidebarOpenChange?: (open: boolean) => void;
    // ── Create mode (the Apps > Create tab, now a mode inside Code) ──────────
    // When present, a top-left "Code | Create" toggle swaps the Code section into
    // Create mode: the right drawer becomes a live .aip sandbox preview, a Publish
    // button appears, the sidebar shows the create_chats conversations, and the
    // chat pane uses the Create welcome copy. All four are the SAME reuse of the
    // Code engine that the old CreateSection did — no separate engine.
    createChat?: CodeChatProps;
    createSession?: CodeSession;
    createEngine?: CodeChatEngine;
    // ── Remix mode (the third top-left tab) ──────────────────────────────────
    // Its own engine/session bundle (remix_chats) plus the shared workspace
    // controller. In Remix mode the right drawer is ALWAYS the RemixPanel (the
    // app picker + pull/apply/PR actions) and the chat column talks to the remix
    // agent, whose project root is the selected workspace. Absent ⇒ no Remix tab.
    remixChat?: CodeChatProps;
    remixSession?: CodeSession;
    remixEngine?: CodeChatEngine;
    remixWorkspace?: RemixWorkspaceController;
    // Open the Apps app — the Remix picker's empty state links to the Store.
    onOpenApps?: () => void;
    // The PER-WINDOW Code|Create|Remix view this window was showing before quit,
    // restored from the durable window-state file (keyed by window label) so two
    // Code-section windows — one in Code, one in Create — each remember their own
    // view instead of all sharing the single localStorage key. Null when there's
    // no restore (normal launch / non-Code section), in which case the shared
    // localStorage keys are consulted (the Apps "Create an app" flow still sets
    // the legacy create key to '1' before switching here).
    initialCodeView?: CodeView | null;
    // Reports the current Code|Create|Remix view up to the host (App.tsx) on every
    // toggle, so it can push the per-window value to Rust via setWindowContext
    // (the same proactive push used for section/focus/project). This is what makes
    // the view survive a quit/reopen per-window rather than as one shared value.
    onCodeViewChange?: (view: CodeView) => void;
    // True once this window's per-window restore has RESOLVED (either a record was
    // applied, or there was none to apply).
    //
    // 🔴 This gates every WRITE of the Code|Create|Remix view — both the shared
    // localStorage key and the report up to the host that becomes this window's
    // saved record. Before the restore resolves, `codeView` holds a GUESS read
    // from the shared key, i.e. whatever view the last window to touch it was in.
    // Writing that guess out is what made the setting stick wrong: a window that
    // was in Code would boot, read "Create" from the shared key, immediately
    // report Create as its own per-window value, and from then on genuinely be
    // recorded as a Create window — so both windows reopened in Create and stayed
    // that way. Nothing may persist a view until we know it is this window's real
    // one. Mirrors the existing restoredRef gate on the shared SECTION_KEY.
    codeViewRestoreSettled?: boolean;
    // 🚀 The Launch-mode terminal-agent runtime (owned at the app root, shared with
    // the Code engine's tools). When the active Code chat's mode is 'launch', the
    // shell swaps to the Launch layout: in-screen sidebar | a NARROWER chat | the
    // terminals panel filling the rest. Absent for the Create engine, which has no
    // Launch mode.
    launch?: LaunchTerminals;
    // The "no model installed" empty state (mirrors Chat): true when Ollama is
    // running but has no models (App.tsx's noModels). Threaded down to
    // CodeChatPane, which gates it with shouldShowNoModelMessage.
    noModels?: boolean;
    // True while the user is on a PAID cloud plan (signed in + non-'none' gate).
    // Threaded down to CodeChatPane so the no-model message never shows for a
    // paying cloud user. See isPaidCloudUser in lib/cloud.ts.
    paidCloudUser?: boolean;
}

const SIDEBAR_COLLAPSED_KEY = 'chatoss.code.sidebarCollapsed.v1';
const RIGHT_PANEL_OPEN_KEY = 'chatoss.code.rightPanelOpen.v1';
// Per-conversation right-drawer state: a JSON map of conversationId → open? The
// right sidebar should NOT bleed across conversations — closing it in one chat
// and switching to another should not carry the closed state over, and coming
// back to the first should remember it was open. Falls back to the legacy
// global key for conversations (and the default) not yet in the map.
const RIGHT_OPEN_BY_ID_KEY = 'chatoss.code.rightPanelOpenById.v1';
const RIGHT_PANEL_WIDTH_KEY = 'chatoss.code.rightPanelWidth.v1';
// The Code full-screen flag is NOT declared here: it comes in as
// CODE_FULLSCREEN_KEY from useCodeSession. This module writes the same key from
// its fullscreen-change listener, and two literals drifting apart would split
// the persisted state in half.

// The Code|Create|Remix top-left view toggle. Persisted so leaving the Code app
// and returning restores the view you were on. Code is the default (left,
// first). The Apps app's "Create an app" button sets CREATE_MODE_KEY (the legacy
// boolean key) to '1' BEFORE switching to the Code section, so Code mounts
// already in Create mode — both keys are written on every change, and the string
// key wins when present.
const CODE_VIEW_KEY = 'chatoss.code.view.v1';
const CREATE_MODE_KEY = 'chatoss.code.createMode.v1';
// ── Create mode 3-column layout state ────────────────────────────────────────
// The chat column between the in-screen sidebar and the live preview is
// user-resizable; its width persists across sessions. Drag the handle on its
// right edge to widen/narrow, double-click to reset to the default. Mirrors the
// old CreateSection.tsx values (CHAT_WIDTH_KEY was chatoss.create.chatWidth.v1).
const CREATE_CHAT_WIDTH_KEY = 'chatoss.create.chatWidth.v1';
const CREATE_MIN_CHAT_W = 340;
const CREATE_MAX_CHAT_W = 760;
const CREATE_DEFAULT_CHAT_W = 440;
// The two independent Create-mode toggles: show/hide the project section (left
// sidebar) and show/hide the chat column (leaving just the preview). Both
// persist so leaving + returning to Create mode restores them.
const CREATE_SIDEBAR_HIDDEN_KEY = 'chatoss.create.sidebarHidden.v1';
const CREATE_CHAT_HIDDEN_KEY = 'chatoss.create.chatHidden.v1';
// The bottom-docked terminal panel in Create mode. Persists so leaving + returning
// to Create mode restores it (defaults closed — the preview is the star of Create).
const CREATE_TERMINAL_OPEN_KEY = 'chatoss.create.terminalOpen.v1';
const CREATE_TERMINAL_HEIGHT_KEY = 'chatoss.create.terminalHeight.v1';
// The bottom terminal panel's height range (in px). A sensible default that leaves
// the preview/chat readable above it; resizable by dragging the panel's top edge.
const CREATE_MIN_TERM_H = 120;
const CREATE_MAX_TERM_H = 520;
const CREATE_DEFAULT_TERM_H = 260;
// ── 🚀 Launch mode 3-column layout state ─────────────────────────────────────
// Launch reuses Create's SHAPE (in-screen sidebar | resizable chat | a big right
// panel) because the job is the same shape: a chat that directs work, next to
// the thing the work is happening in. It keeps its OWN width key, though — a
// user's preferred chat width for reading a .aip preview and for watching six
// terminals are different numbers, and sharing one key would make each mode
// silently re-size the other.
//
// 🔴 The default is NARROWER than Create's (380 vs 440), because the user asked
// for that balance: "a smaller ai chat middle, larger terminal view section to
// the right".
//
// 🔴 But the chat's CEILING is no longer a flat number. It used to be
// LAUNCH_MAX_CHAT_W = 680, which stopped the drag while the terminals still had
// hundreds of pixels to spare. The ceiling now comes from launchLayout.ts and is
// derived from the shell's width: the chat grows until the terminal section
// reaches a floor equal to the CHAT's own minimum. Every one of those numbers,
// and the CSS mirror of the terminal floor, is pinned by launchLayout.test.ts.
const LAUNCH_CHAT_WIDTH_KEY = 'chatoss.code.launchChatWidth.v1';

// Floor the drawer so the editor column (drawer − ~200px file tree) keeps enough
// room for the toolbar's Save/Revert buttons even at the narrow end.
//
// 🔴 The sidebar is part of the LAYOUT now — it takes its own grid track and NEVER
// floats over the chat (the owner's rule: "not have the left side section over the
// middle chat section ever"). Its width, the empty BALANCE column that keeps the
// chat centered over the dock, and the drawer's remaining room all come from
// ./codeLayout (SIDEBAR_W / CHAT_MIN / sidebarWidthFor / rightRoomFor), which is
// where the arithmetic lives and is unit-tested.
const clampRightWidth = (value: number) => Math.max(MIN_RIGHT_PANEL, Math.min(MAX_RIGHT_PANEL, value));

const DEFAULT_RIGHT_PANEL = 480;

const loadRightPanelWidth = (): number => {
    try {
        const stored = Number(localStorage.getItem(RIGHT_PANEL_WIDTH_KEY));
        return Number.isFinite(stored) && stored > 0 ? clampRightWidth(stored) : DEFAULT_RIGHT_PANEL;
    } catch {
        return DEFAULT_RIGHT_PANEL;
    }
};

// The right panel (file tree + editor/diff/terminal) is a drawer that defaults CLOSED,
// so the chat is the dominant pane — Code reads like the Chat page, not the Kanban page.
const loadRightOpen = (): boolean => {
    try {
        return localStorage.getItem(RIGHT_PANEL_OPEN_KEY) === '1';
    } catch {
        return false;
    }
};

// Per-conversation open state. New conversations inherit the legacy global default
// until the user toggles them, so existing users see no behavior change.
const loadRightOpenById = (): Record<string, boolean> => {
    try {
        const raw = localStorage.getItem(RIGHT_OPEN_BY_ID_KEY);
        if (!raw) return {};
        const parsed = JSON.parse(raw) as Record<string, boolean>;
        return parsed && typeof parsed === 'object' ? parsed : {};
    } catch {
        return {};
    }
};

const saveRightOpenById = (map: Record<string, boolean>): void => {
    try {
        localStorage.setItem(RIGHT_OPEN_BY_ID_KEY, JSON.stringify(map));
    } catch {
        // non-essential UI state — ignore.
    }
};

const loadSidebarCollapsed = (): boolean => {
    try {
        return localStorage.getItem(SIDEBAR_COLLAPSED_KEY) === '1';
    } catch {
        return false;
    }
};

// Launch-mode chat-column width: the user's PREFERENCE as stored. Only the
// floor is applied here — the ceiling depends on the shell's current width, so
// it is applied at render (effectiveLaunchChatW) exactly the way the right
// drawer's effectiveRightWidth does it. Storing the raw preference is what lets
// widening the window restore the width the user had chosen, instead of
// permanently truncating it to whatever the window happened to be at load.
const loadLaunchChatWidth = (): number => {
    try {
        const stored = Number(localStorage.getItem(LAUNCH_CHAT_WIDTH_KEY));
        return Number.isFinite(stored) && stored > 0
            ? Math.max(LAUNCH_MIN_CHAT_W, Math.round(stored))
            : LAUNCH_DEFAULT_CHAT_W;
    } catch {
        return LAUNCH_DEFAULT_CHAT_W;
    }
};

// Create-mode chat-column width (persisted, clamped to [min, max]).
const clampCreateChatW = (value: number): number =>
    Math.max(CREATE_MIN_CHAT_W, Math.min(CREATE_MAX_CHAT_W, value));

const loadCreateChatWidth = (): number => {
    try {
        const stored = Number(localStorage.getItem(CREATE_CHAT_WIDTH_KEY));
        return Number.isFinite(stored) && stored > 0 ? clampCreateChatW(stored) : CREATE_DEFAULT_CHAT_W;
    } catch {
        return CREATE_DEFAULT_CHAT_W;
    }
};

// Create-mode bottom-terminal panel height (persisted, clamped to [min, max]).
const clampCreateTermH = (value: number): number =>
    Math.max(CREATE_MIN_TERM_H, Math.min(CREATE_MAX_TERM_H, value));

const loadCreateTermHeight = (): number => {
    try {
        const stored = Number(localStorage.getItem(CREATE_TERMINAL_HEIGHT_KEY));
        return Number.isFinite(stored) && stored > 0 ? clampCreateTermH(stored) : CREATE_DEFAULT_TERM_H;
    } catch {
        return CREATE_DEFAULT_TERM_H;
    }
};

const loadBoolKey = (key: string): boolean => {
    try {
        return localStorage.getItem(key) === '1';
    } catch {
        return false;
    }
};

// ── IDE view preferences (the editor-first layout; see ideModel.ts) ──────────
// The IDE chat column's width and the bottom terminal's height are the user's
// own sizing choices, persisted like Create's equivalents. The terminal starts
// CLOSED (⌘J opens it), unlike Create's remembered state — in the IDE the
// editor is the thing you came for.
const IDE_CHAT_W_KEY = 'chatoss.code.ideChatWidth.v1';
const IDE_SIDEBAR_W_KEY = 'chatoss.code.ideSidebarWidth.v1';
const IDE_TERMINAL_HEIGHT_KEY = 'chatoss.code.ideTerminalHeight.v1';
const IDE_DEFAULT_TERM_H = 260;
const clampIdeTermH = (value: number): number =>
    Math.max(CREATE_MIN_TERM_H, Math.min(CREATE_MAX_TERM_H, value));

const loadNumberKey = (key: string, fallback: number): number => {
    try {
        const stored = Number(localStorage.getItem(key));
        return Number.isFinite(stored) && stored > 0 ? stored : fallback;
    } catch {
        return fallback;
    }
};

const SidebarIcon: React.FC = () => (
    <svg width="17" height="17" viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <rect x="1.75" y="2.75" width="12.5" height="10.5" rx="2.25" stroke="currentColor" strokeWidth="1.3" />
        <path d="M6 3v10" stroke="currentColor" strokeWidth="1.3" />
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

// The editor-panel (right drawer) toggle glyph: a panel with a highlighted right
// column when open.
const PanelIcon: React.FC<{ open: boolean }> = ({ open }) => (
    <svg width="15" height="15" viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <rect x="1.75" y="2.75" width="12.5" height="10.5" rx="1.5" stroke="currentColor" strokeWidth="1.3" />
        <line x1="10" y1="2.75" x2="10" y2="13.25" stroke="currentColor" strokeWidth="1.3" />
        {open && <rect x="10.6" y="3.6" width="2.8" height="8.8" rx="0.6" fill="currentColor" opacity="0.55" />}
    </svg>
);

// Create mode: the "toggle chat column" glyph (a chat bubble), mirroring the old
// CreateSection's CreateChatIcon — hide/show just the chat, leaving the preview.
const CreateChatIcon: React.FC = () => (
    <svg width="17" height="17" viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <path
            d="M2.5 4.25A1.75 1.75 0 0 1 4.25 2.5h7.5A1.75 1.75 0 0 1 13.5 4.25v5A1.75 1.75 0 0 1 11.75 11H6.5l-3 2.5V11H4.25A1.75 1.75 0 0 1 2.5 9.25v-5Z"
            stroke="currentColor"
            strokeWidth="1.3"
            strokeLinejoin="round"
        />
    </svg>
);

// Create mode: a circular-arrow "refresh preview" glyph. Clicking the toolbar
// button that uses it bumps createReloadKey, forcing CreatePreview to re-read
// the app folder + re-launch the sandbox so the user sees their latest edits
// without leaving the section. The icon spins once on click so the user gets
// immediate visual feedback that the reload fired (native refresh-button feel).
const RefreshIcon: React.FC<{ spinning?: boolean }> = ({ spinning }) => (
    <svg
        width="15"
        height="15"
        viewBox="0 0 16 16"
        fill="none"
        aria-hidden="true"
        className={spinning ? 'code-create-refresh-spin' : undefined}
    >
        <path
            d="M13 8a5 5 0 1 1-1.46-3.54"
            stroke="currentColor"
            strokeWidth="1.3"
            strokeLinecap="round"
            strokeLinejoin="round"
        />
        <path
            d="M13 2.5V5h-2.5"
            stroke="currentColor"
            strokeWidth="1.3"
            strokeLinecap="round"
            strokeLinejoin="round"
        />
    </svg>
);

const baseName = (path: string): string => path.split(/[\\/]/).filter(Boolean).pop() ?? path;

// One suggested-task card. Measures whether the clamped title/description actually
// overflow the preview: only then does the description get its bottom fade-to-
// background ("there's more to see"), and only then does hovering the card float a
// full-task popover just left of it with the complete title + description.
// 2-letter abbreviations for effort levels shown on the suggested-task chip's
// collapsed effort trigger (Lo/Me/Hi/Ma). The OPEN popover still lists the full
// words (Low/Medium/High/Max) so they're readable while choosing — this only
// narrows the resting trigger so the model-name selector gets the width back.
const EFFORT_ABBR: Record<ThinkLevel, string> = {
    low: 'Lo',
    medium: 'Me',
    high: 'Hi',
    max: 'Ma',
};

const ChipEffortSelector: React.FC<{
    levels: ThinkLevel[];
    level: ThinkLevel;
    onChange: (level: ThinkLevel) => void;
}> = ({ levels, level, onChange }) => {
    const [open, setOpen] = useState(false);
    const rootRef = useRef<HTMLDivElement>(null);
    const popoverRef = useRef<HTMLDivElement>(null);
    const [anchor, setAnchor] = useState<{ left: number; bottom: number } | null>(null);

    // Fall back to the first offered level if the active one isn't in the list
    // (e.g. after switching models), keeping the trigger label honest.
    const current = levels.includes(level) ? level : levels[0];

    useLayoutEffect(() => {
        if (!open || !rootRef.current) return;
        const rect = rootRef.current.getBoundingClientRect();
        const popoverWidth = popoverRef.current?.offsetWidth ?? 120;
        // Align left with the trigger, but clamp to the viewport's right edge.
        const left = Math.min(rect.left, window.innerWidth - popoverWidth - 8);
        const bottom = window.innerHeight - rect.top + 4;
        setAnchor({ left, bottom });
    }, [open]);

    useEffect(() => {
        if (!open) return;
        const onPointer = (event: MouseEvent) => {
            if (
                rootRef.current?.contains(event.target as Node) ||
                popoverRef.current?.contains(event.target as Node)
            ) {
                return;
            }
            setOpen(false);
        };
        const onKey = (event: KeyboardEvent) => {
            if (event.key === 'Escape') setOpen(false);
        };
        document.addEventListener('mousedown', onPointer);
        document.addEventListener('keydown', onKey);
        return () => {
            document.removeEventListener('mousedown', onPointer);
            document.removeEventListener('keydown', onKey);
        };
    }, [open]);
    return (
        <div className="code-task-chip-effort" ref={rootRef}>
            <button
                type="button"
                className="code-task-chip-effort-trigger"
                onClick={(event) => {
                    event.stopPropagation();
                    setOpen((value) => !value);
                }}
                title={`Reasoning effort — ${EFFORT_LABELS[current]}`}
                aria-haspopup="menu"
                aria-expanded={open}
            >
                <span className="code-task-chip-effort-abbr">{EFFORT_ABBR[current]}</span>
                <svg width="9" height="9" viewBox="0 0 12 12" fill="none" aria-hidden="true">
                    <path d="M3 4.5 6 7.5 9 4.5" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />
                </svg>
            </button>
            {open && anchor && createPortal(
                <div
                    ref={popoverRef}
                    className="code-task-chip-effort-popover"
                    role="menu"
                    aria-label="Reasoning effort"
                    style={{
                        '--effort-popover-bottom': `${anchor.bottom}px`,
                        '--effort-popover-left': `${anchor.left}px`,
                    } as React.CSSProperties}
                >
                    {levels.map((value) => (
                        <button
                            key={value}
                            type="button"
                            role="menuitemradio"
                            aria-checked={current === value}
                            className={`code-task-chip-effort-opt ${current === value ? 'active' : ''}`}
                            onClick={() => {
                                if (value !== level) onChange(value);
                                setOpen(false);
                            }}
                        >
                            <span className="code-task-chip-effort-opt-check" aria-hidden="true">
                                {current === value ? '✓' : ''}
                            </span>
                            {EFFORT_LABELS[value]}
                        </button>
                    ))}
                </div>,
                document.body,
            )}
        </div>
    );
};

const TaskChip: React.FC<{
    task: ProposedTask;
    models: { id: string; label: string; thinkLevels?: ThinkLevel[] }[];
    onStart: () => void;
    onDismiss: () => void;
    onUpdate: (patch: Partial<Pick<ProposedTask, 'model' | 'thinkLevel' | 'worktree'>>) => void;
}> = ({ task, models, onStart, onDismiss, onUpdate }) => {
    const titleRef = useRef<HTMLSpanElement>(null);
    const descRef = useRef<HTMLParagraphElement>(null);
    const [titleClamped, setTitleClamped] = useState(false);
    const [descClamped, setDescClamped] = useState(false);
    useLayoutEffect(() => {
        const overflows = (el: HTMLElement | null) => !!el && el.scrollHeight > el.clientHeight + 1;
        setTitleClamped(overflows(titleRef.current));
        setDescClamped(overflows(descRef.current));
    }, [task.title, task.description]);
    const showDesc = Boolean(task.description) && task.description !== task.title;
    const clamped = titleClamped || descClamped;

    // Resolve the selected model's thinking effort levels (for the effort dropdown).
    const selectedModelInfo = models.find((m) => m.id === task.model);
    const effortLevels = selectedModelInfo?.thinkLevels ?? [];
    // The project Start will open and run the task in — shown on the chip so a
    // proposal for ANOTHER repo (propose_task's optional `project` arg) is never
    // a mystery. The full path lives in this pill's tooltip and, when the preview
    // is clamped, in the hover popover below.
    const projectName = task.projectRoot ? baseName(task.projectRoot) : null;

    return (
        <div className="code-task-chip">
            <div className="code-task-chip-head">
                <span className="code-task-chip-head-main">
                    <span className="code-task-chip-label">Suggested task</span>
                    {projectName && (
                        <span
                            className="code-task-chip-project"
                            title={`Project: ${task.projectRoot}`}
                        >
                            <svg width="11" height="11" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                                <path
                                    d="M1.75 4.25c0-.7.56-1.25 1.25-1.25h2.6c.4 0 .77.18 1 .5l.7.9c.24.32.6.5 1 .5h4.7c.7 0 1.25.56 1.25 1.25v5.35c0 .7-.56 1.25-1.25 1.25H3c-.69 0-1.25-.56-1.25-1.25V4.25Z"
                                    stroke="currentColor"
                                    strokeWidth="1.3"
                                    strokeLinejoin="round"
                                />
                            </svg>
                            <span className="code-task-chip-project-name">{projectName}</span>
                        </span>
                    )}
                </span>
                <button
                    type="button"
                    className="code-task-chip-dismiss"
                    aria-label="Dismiss suggested task"
                    title="Dismiss"
                    onClick={onDismiss}
                >
                    ×
                </button>
            </div>
            <span ref={titleRef} className="code-task-chip-title">
                {task.title}
            </span>
            {showDesc && (
                <p ref={descRef} className={`code-task-chip-desc${descClamped ? ' is-clamped' : ''}`}>
                    {task.description}
                </p>
            )}
            <div className="code-task-chip-actions">
                <div className="code-task-chip-selectors">
                    <select
                        className="code-task-chip-model"
                        value={task.model ?? ''}
                        onChange={(event) => {
                            const id = event.target.value;
                            const info = models.find((m) => m.id === id);
                            // Reset effort to the new model's default (first level) so a
                            // stale level from a different model's ladder isn't kept.
                            onUpdate({ model: id, thinkLevel: info?.thinkLevels?.[0] });
                        }}
                        title="Model for this task"
                    >
                        {models.map((m) => (
                            <option key={m.id} value={m.id}>
                                {m.label}
                            </option>
                        ))}
                    </select>
                    {effortLevels.length > 0 && (
                        <ChipEffortSelector
                            levels={effortLevels}
                            level={task.thinkLevel ?? effortLevels[0]}
                            onChange={(level) => onUpdate({ thinkLevel: level })}
                        />
                    )}
                    <button
                        type="button"
                        role="switch"
                        aria-checked={task.worktree !== false}
                        className={`code-task-chip-worktree ${task.worktree !== false ? 'on' : ''}`}
                        title={
                            task.worktree !== false
                                ? 'Will start in its own git worktree (isolated branch) — click to use the main checkout instead'
                                : 'Will start in the main checkout — click to use an isolated git worktree instead'
                        }
                        onClick={() => onUpdate({ worktree: !(task.worktree !== false) })}
                    >
                        <span className="code-task-chip-worktree-glyph" aria-hidden="true">
                            ⎇
                        </span>
                        {task.worktree !== false ? 'Worktree' : 'Main'}
                    </button>
                </div>
                <button
                    type="button"
                    className="code-task-chip-start"
                    onClick={onStart}
                    title={projectName ? `Start in ${projectName}` : undefined}
                >
                    ▸ Start
                </button>
            </div>
            {clamped && (
                <div className="code-task-chip-full" role="tooltip">
                    <span className="code-task-chip-label">Suggested task</span>
                    {task.projectRoot && (
                        <div className="code-task-chip-full-project">Project: {task.projectRoot}</div>
                    )}
                    <div className="code-task-chip-full-title">{task.title}</div>
                    {showDesc && <div className="code-task-chip-full-desc">{task.description}</div>}
                </div>
            )}
        </div>
    );
};

const CodeSection: React.FC<CodeSectionProps> = ({
    chat,
    code,
    engine,
    kanban,
    onSidebarOpenChange,
    createChat,
    createSession,
    createEngine,
    remixChat,
    remixSession,
    remixEngine,
    remixWorkspace,
    onOpenApps,
    initialCodeView,
    onCodeViewChange,
    codeViewRestoreSettled,
    launch,
    noModels,
    paidCloudUser,
}) => {
    // ── Code | Create | Remix top-left view toggle ───────────────────────────
    // Create and Remix are only available when the host (App.tsx) wired their
    // engine/session bundles in. Default to Code otherwise. The PER-WINDOW
    // restored value (initialCodeView, from this window's saved record keyed by
    // its Tauri label) takes priority — that's what makes two Code-section
    // windows each remember their own view on quit/reopen instead of all sharing
    // one value. When there's no restore (a normal launch, or the host hasn't
    // resolved it yet), fall back to the shared localStorage keys, which the
    // Apps "Create an app" action sets to '1' BEFORE switching to the Code
    // section so Code mounts already in Create mode.
    const canCreate = !!(createChat && createSession && createEngine);
    // Remix needs BOTH its engine bundle AND the workspace controller (the host
    // only wires both when the remix surfaces should exist).
    const canRemix = !!(remixChat && remixSession && remixEngine && remixWorkspace);
    // The stored view. Priority: this window's per-window restore → the shared
    // string key → the LEGACY boolean key (migration: an install that was in
    // Create when it updated reopens in Create) → Code.
    const readStoredView = (): CodeView => {
        try {
            const stored = localStorage.getItem(CODE_VIEW_KEY);
            if (stored === 'create' || stored === 'remix' || stored === 'code') return stored;
            return localStorage.getItem(CREATE_MODE_KEY) === '1' ? 'create' : 'code';
        } catch {
            return 'code';
        }
    };
    const [codeView, setCodeView] = useState<CodeView>(() => {
        // 1) A one-shot request from a navigation flow OUTSIDE the Code section
        //    (the Apps app's "Create an app") — consumed here so it never leaks.
        //    It must win over the per-window restore: the user just clicked, and
        //    the restore only describes what this window showed before the click.
        try {
            const request = localStorage.getItem(CODE_VIEW_REQUEST_KEY);
            if (request === 'code' || request === 'create' || request === 'remix') {
                localStorage.removeItem(CODE_VIEW_REQUEST_KEY);
                return request;
            }
        } catch {
            // non-essential UI state — fall through to the restore.
        }
        // 2) This window's own restored view.
        if (initialCodeView !== null && initialCodeView !== undefined) {
            return initialCodeView;
        }
        // 3) The shared key / legacy create key, else Code.
        return readStoredView();
    });
    // If a bundle is removed (host stopped wiring it) but the stored view needs
    // it, fall back to Code so we never render against a missing engine/session.
    const effectiveView: CodeView =
        (codeView === 'create' && !canCreate) || (codeView === 'remix' && !canRemix) ? 'code' : codeView;
    const effectiveCreateMode = effectiveView === 'create';
    const effectiveRemixMode = effectiveView === 'remix';
    // A ref mirror so the once-bound native ⌘B listener (set up with deps [])
    // reads the current mode without re-subscribing on every mode switch.
    const effectiveViewRef = useRef(effectiveView);
    effectiveViewRef.current = effectiveView;
    // Persist the toggle so returning to Code restores it. Only persist when the
    // needed bundle exists — never write a preference the host can't honor.
    // 🔴 Gated on codeViewRestoreSettled: until the per-window restore resolves,
    // effectiveView is only a guess read from this very key, and writing it
    // back would launder that guess into a real preference (see the prop's comment).
    useEffect(() => {
        if (!codeViewRestoreSettled) return;
        if (codeView === 'create' && !canCreate) return;
        if (codeView === 'remix' && !canRemix) return;
        try {
            localStorage.setItem(CODE_VIEW_KEY, effectiveView);
            localStorage.setItem(CREATE_MODE_KEY, effectiveView === 'create' ? '1' : '0');
        } catch {
            // non-essential UI state — ignore.
        }
    }, [effectiveView, codeView, canCreate, canRemix, codeViewRestoreSettled]);
    // Report the live view up to the host so it can push the PER-WINDOW value to
    // Rust (setWindowContext), keyed by this window's label — that's what makes
    // the view survive a quit/reopen per-window instead of as one shared value.
    // Mirrors the localStorage persist above; both fire on the same dependency.
    // 🔴 Also gated on codeViewRestoreSettled — this report is what becomes this
    // window's SAVED record via setWindowContext, so reporting the pre-restore
    // guess would overwrite the very value the restore is about to deliver.
    useEffect(() => {
        if (!codeViewRestoreSettled) return;
        if (onCodeViewChange) onCodeViewChange(effectiveView);
    }, [effectiveView, onCodeViewChange, codeViewRestoreSettled]);

    // Apply a LATE-ARRIVING per-window restore. The useState initializer above
    // only runs at mount, so when <CodeSection> is ALREADY mounted at boot (the
    // stale shared SECTION_KEY happens to be 'code' — i.e. the last-focused
    // window was Code) it reads initialCodeView === null and falls back to the
    // SHARED localStorage key, which every window writes. The async window-state
    // restore then resolves initialCodeView to THIS window's saved value, but
    // a useState initializer never re-runs — so without this effect the per-window
    // value is dropped and every window reopens on the last-focused window's view
    // (the reported "both windows open to Create" bug). Apply the restore once,
    // the first time it resolves to a non-null value, and stop tracking it after
    // the user manually toggles the view so their explicit choice isn't clobbered.
    const userToggledViewRef = useRef(false);
    const restoreAppliedRef = useRef(false);
    useEffect(() => {
        if (restoreAppliedRef.current || userToggledViewRef.current) return;
        if (initialCodeView === null || initialCodeView === undefined) return;
        setCodeView(initialCodeView);
        restoreAppliedRef.current = true;
    }, [initialCodeView]);

    // The Code | Create | Remix toggle is ALWAYS clickable. Every engine lives at
    // the app root (App.tsx) and runs independently, and the chat pane is kept
    // always mounted (no `key`, so swapping the active engine only re-renders it
    // — never unmounts it). Switching views therefore just changes which engine's
    // chat is displayed; a run on the other engines keeps streaming in the
    // background, and switching back shows it intact. The user can run Code,
    // Create, and Remix agents concurrently and freely switch between the tabs.
    //
    // 🔴 The view switch must land INSTANTLY — no slide-in animation. The three
    // shells have very different grid templates (Code/Remix: overlay sidebar |
    // centered chat | drawer; Create: 300px in-screen sidebar | chat | preview),
    // and .code-shell's 180ms grid-template-columns transition would otherwise
    // animate a layout in from the left (and Code back out to the right). Setting
    // modeSwitching true for one render and clearing it on a rAF (after the
    // browser has painted the new view) makes the swap land in a single frame,
    // while the transition still applies to every in-view grid change (drawer
    // open/close, Create section toggles, preview fullscreen, resize drags). The
    // class is applied only around the view switch, so each view's own behavior
    // is untouched.
    const [modeSwitching, setModeSwitching] = useState(false);
    const handleSelectView = useCallback((next: CodeView) => {
        // The user explicitly toggled the view — stop tracking the per-window
        // restore so a late-arriving initialCodeView doesn't clobber their
        // choice (see the restore effect above).
        userToggledViewRef.current = true;
        // Reset the center-pane view so a Worktrees page left open in one view
        // doesn't bleed into another (the page is engine-scoped, and a stale
        // worktrees view in the wrong view would show the other engine's branches).
        setView('chat');
        setModeSwitching(true);
        // One rAF later the browser has painted the new view's grid at its final
        // width with no transition, so it is safe to re-enable the transition
        // for any subsequent in-view grid changes.
        requestAnimationFrame(() => setModeSwitching(false));
        setCodeView((current) => {
            if (current === next) return current;
            // Entering Remix: the workspace panel always occupies the drawer, so
            // make sure the drawer is considered open from the first frame.
            if (next === 'remix') setRightOpen(true);
            return next;
        });
    }, []);

    // The active session/engine/chat for the CURRENT view. Code uses the Code
    // bundle; Create the create_chats bundle; Remix the remix_chats bundle.
    // Everything below reads off these resolved values, so a view swap re-points
    // the whole shell in one render without touching the engines themselves.
    const activeChat = effectiveCreateMode && createChat ? createChat : effectiveRemixMode && remixChat ? remixChat : chat;
    const activeCode = effectiveCreateMode && createSession ? createSession : effectiveRemixMode && remixSession ? remixSession : code;
    const activeEngine = effectiveCreateMode && createEngine ? createEngine : effectiveRemixMode && remixEngine ? remixEngine : engine;
    const activeDomain = effectiveCreateMode ? DOMAIN_CREATE_CHATS : effectiveRemixMode ? DOMAIN_REMIX_CHATS : DOMAIN_CODE_CHATS;
    // Remix chats are grouped by workspace folder, and a workspace folder is
    // named after the app's reverse-DNS id ("com.protoforge.studio") — label
    // each group with the APP's name instead.
    const remixRecords = remixWorkspace?.records;
    const remixProjectLabel = useCallback(
        (path: string): string => remixRecords?.find((record) => samePath(record.folder, path))?.appName ?? baseName(path),
        [remixRecords],
    );
    // 🚀 Is the shell in the Launch layout right now? Four conditions, all
    // necessary: the Launch runtime exists (Code only), we are not in Create mode
    // (Create owns its own 3-column shell and the two must never both apply — that
    // combination is what produced the "chat renders behind the sidebar" class of
    // bug documented on the Create classes below), we are not on the Remix tab
    // either (same reason — and `engine` is the CODE engine, whose active chat can
    // be in Launch mode while the Remix tab is fronted: that put Remix's panel
    // inside Launch's grid, and rendered the terminals panel in Remix's drawer
    // before its workspace had loaded), and the ACTIVE CHAT is in Launch mode.
    // Reading the mode off the conversation rather than a separate toggle is what
    // makes `/launch` and the composer pill change the layout with no extra
    // wiring — and makes leaving Launch put the drawer back automatically.
    const launchMode = Boolean(launch) && !effectiveCreateMode && !effectiveRemixMode && engine.mode === 'launch';

    // Center-pane view: 'chat' (the agent chat) or 'worktrees' (the branch/worktree
    // management page). Toggled from the sidebar's "Worktrees" menu option.
    const [view, setView] = useState<'chat' | 'worktrees'>('chat');

    // ── IDE view ── The user's Agent | IDE choice (persisted in useCodeSession)
    // lays the plain Code view out editor-first: [sidebar: projects + Explorer |
    // editor tabs | chat], terminal docked below. Create, Remix, Launch, the
    // Worktrees page and the fullscreen drawer each have their own layout and
    // are never in the IDE.
    const ideMode = code.layoutMode === 'ide' && !effectiveCreateMode && !effectiveRemixMode && !launchMode && view === 'chat';

    const [sidebarCollapsed, setSidebarCollapsed] = useState(loadSidebarCollapsed);
    const [fullScreen, setFullScreen] = useState(code.isFullScreen);
    const sidebarCollapsedBeforeFsRef = useRef<boolean | null>(null);

    // Compact model list for the proposed-task chips: local Ollama models + saved
    // cloud models, each with its thinking effort levels (if any). Mirrors the
    // composer's ModelSelector intermix, trimmed to just what the chip's <select>
    // needs (id + label + thinkLevels). Reads the ACTIVE chat props (the Create
    // bundle in Create mode) so a Create-mode chip prices the same model surface
    // the Create composer offers — the two bundles share the model list today, but
    // resolving off activeChat keeps the chip honest if they ever diverge.
    const chipModels = useMemo<{ id: string; label: string; thinkLevels?: ThinkLevel[] }[]>(() => {
        const local = activeChat.models.map((m) => ({
            id: m.name,
            label: m.basename ?? m.name,
            thinkLevels: m.thinkLevels,
        }));
        const cloud = (activeChat.cloudModels ?? []).map((m) => ({
            id: m.id,
            label: m.name,
            // Cloud models are treated as thinking-capable with the full ladder
            // (same as the engine's runTurn does for isCloudModelName).
            thinkLevels: (m.capabilities?.includes('thinking') ?? false)
                ? (['low', 'medium', 'high', 'max'] as ThinkLevel[])
                : undefined,
        }));
        return [...local, ...cloud];
    }, [activeChat.models, activeChat.cloudModels]);

    // Per-conversation right-drawer state. `rightOpen` is derived from the ACTIVE
    // conversation's own saved entry (defaulting CLOSED), so toggling the drawer
    // in one chat doesn't carry over to another — and coming back to the first
    // chat restores the state you left it in.
    // (It sits up here because the chip-corner code right below reads it: the
    // proposed-task chips hide while the drawer is open — see their render gate
    // and the measurement effect.)
    const [rightOpenById, setRightOpenById] = useState<Record<string, boolean>>(loadRightOpenById);
    // The drawer state when NO conversation is active (a fresh app with no project/
    // chats yet). It has to be real STATE, not the migratedGlobalDefault ref alone:
    // with no conversation id, setRightOpen returns the previous map (React bails
    // out of the re-render), so a ref-backed value made the drawer impossible to
    // close until a chat existed — the toolbar icon and ⌘J both looked dead.
    const [rightOpenNoConversation, setRightOpenNoConversation] = useState(loadRightOpen);
    const activeConversationId = engine.activeConversationId;
    // A conversation remembers its OWN drawer state. A conversation with no saved
    // entry defaults to CLOSED (the drawer's original default) — so switching to a
    // different chat (e.g. in another project) closes the sidebar, and switching
    // back to a chat where you'd left it open restores it. The legacy global key
    // seeds the no-conversation state ONCE at first load, then each conversation
    // goes its own way.
    const rightOpen =
        activeConversationId && activeConversationId in rightOpenById
            ? rightOpenById[activeConversationId]
            : activeConversationId
              ? false
              : rightOpenNoConversation;
    // Remix mode ALWAYS shows the workspace panel in the drawer position — the
    // panel IS the mode (pick an app, pull/apply/PR). Derived rather than state
    // so leaving Remix restores whatever the Code drawer was doing, and entering
    // it never clobbers the stored per-conversation preference.
    const drawerOpen = effectiveRemixMode ? true : rightOpen;

    // 🎼 When proposed task chips are showing in the top-right corner, the
    // OrchestratorBar (z-index 26) would cover the chips (z-index 25). So when chips
    // are present we push the bar DOWN below them. We measure the chips container's
    // real rendered height with a ref + ResizeObserver (each chip wraps its title +
    // multi-line description, so a fixed per-chip estimate would drift), then feed
    // `orchTopOffset` to OrchestratorBar as its `top` (and matching max-height). The
    // chips sit at top:40px with an 8px gap below them, so the bar's top is
    // 40 + chipsHeight + 8. When there are no chips the offset is undefined and the
    // bar keeps its CSS-default corner position. While the right drawer is open the
    // chips hide entirely (it owns that corner — see their render gate below), and
    // this effect re-runs on `rightOpen` so the unmounted container measures 0: the
    // stack below reclaims the space instead of leaving a ghost gap under the titlebar.
    const taskChipsRef = useRef<HTMLDivElement>(null);
    const [taskChipsHeight, setTaskChipsHeight] = useState(0);
    useEffect(() => {
        const el = taskChipsRef.current;
        if (!el) {
            setTaskChipsHeight(0);
            return;
        }
        const measure = () => setTaskChipsHeight(el.offsetHeight);
        measure();
        const ro = new ResizeObserver(measure);
        ro.observe(el);
        return () => ro.disconnect();
    }, [activeEngine.proposedTasks.length, rightOpen]);
    const hasProposedTasks = activeEngine.proposedTasks.length > 0;

    // ⏳ The background-work container joins the same top-right corner. The owner's
    // rule: background processes stack strictly ABOVE the orchestrator's sub-agents,
    // so the corner reads chips → background → orchestrator, top to bottom.
    //
    // Same mechanism as above, generalised: measure the real rendered height (rows
    // expand to show a command's output, so a fixed estimate would drift) and feed
    // `cornerStackTops` — one pure, unit-tested function (backgroundTasks.ts) that
    // owns the whole stack's arithmetic, so "the two can never overlap" is a tested
    // property instead of two independent expressions that must be kept in step.
    //
    // Like the chips, the container hides while the right drawer is open (the
    // drawer owns this corner — its Terminal tab is exactly what the card used to
    // cover), and this effect re-runs on `rightOpen` so the unmounted container
    // measures 0: the stack below reclaims the space instead of leaving a ghost
    // gap under the titlebar.
    const bgTasksRef = useRef<HTMLDivElement>(null);
    const [bgTasksHeight, setBgTasksHeight] = useState(0);
    // Gate the container on the SAME pure predicate the container renders from, so
    // it never occupies corner space (or contributes a stack offset) while idle.
    const bgTaskCount = countVisibleBackgroundTasks(
        activeEngine.backgroundTasks,
        activeEngine.activeConversationId,
    );
    useEffect(() => {
        const el = bgTasksRef.current;
        if (!el) {
            setBgTasksHeight(0);
            return;
        }
        const measure = () => setBgTasksHeight(el.offsetHeight);
        measure();
        const ro = new ResizeObserver(measure);
        ro.observe(el);
        return () => ro.disconnect();
    }, [bgTaskCount, rightOpen]);
    // 44px clears the chat titlebar; 56px is the sidebar-collapsed titlebar — the
    // same two values .orchestrator-bar's CSS uses, and the class that switches
    // between them is composed from exactly these flags below.
    const cornerBaseTop = !effectiveCreateMode && !launchMode && sidebarCollapsed ? 56 : 44;
    const { backgroundTop: bgTasksTop, orchTop: orchTopOffset } = cornerStackTops({
        baseTop: cornerBaseTop,
        chipsHeight: hasProposedTasks ? taskChipsHeight : 0,
        backgroundHeight: bgTaskCount > 0 ? bgTasksHeight : 0,
    });

    // Live refs so setRightOpen's functional form + the ⌘J closure read fresh state
    // without re-binding on every toggle (which would re-render the whole shell).
    const rightOpenRef = useRef(false);
    const activeConversationIdRef = useRef<string | null>(activeConversationId);
    activeConversationIdRef.current = activeConversationId;
    rightOpenRef.current = rightOpen;
    // setRightOpen operates on the ACTIVE conversation's entry (or the
    // no-conversation state when there is no active chat), persisting it per-chat.
    const setRightOpen = useCallback(
        (value: boolean | ((prev: boolean) => boolean)) => {
            const resolved =
                typeof value === 'function'
                    ? (value as (prev: boolean) => boolean)(rightOpenRef.current)
                    : value;
            setRightOpenById((prev) => {
                const id = activeConversationIdRef.current;
                if (!id) {
                    // No conversation to key on — drive the standalone state so the
                    // toggle still re-renders (returning `prev` here would bail out
                    // and the drawer would appear stuck open).
                    setRightOpenNoConversation(resolved);
                    saveRightOpenById(prev);
                    return prev;
                }
                const next = { ...prev, [id]: resolved };
                saveRightOpenById(next);
                return next;
            });
            // Keep the legacy global key in sync as the default for brand-new chats.
            try {
                localStorage.setItem(RIGHT_PANEL_OPEN_KEY, resolved ? '1' : '0');
            } catch {
                // non-essential UI state — ignore.
            }
        },
        [],
    );
    const [rightPanelWidth, setRightPanelWidth] = useState(loadRightPanelWidth);

    // 🔴 View-switch run hygiene. CodeChatPane is kept ALWAYS MOUNTED (see the
    // render below) so a live agent run is never torn down by a view switch —
    // the agent keeps streaming in the background while the Worktrees page is
    // visible. Two lightweight guards still run off `view`:
    //   • returning to 'chat' → reconcile any orphaned run status (self-heal so
    //     the composer isn't stuck disabled on remount from any path).
    //   • We NO LONGER stop the run when leaving 'chat' — that was the old fix
    //     and it cut off the agent mid-task, which is the bug we're solving.
    useEffect(() => {
        if (view === 'chat') {
            engine.reconcileRunStatus();
        }
        // `engine` is a stable app-root instance; depend only on `view` so this runs
        // exactly on each view transition, not on every engine state change.
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [view]);

    // Skip the file-open auto-reveal on the first mount. The Code session (and its
    // `openFile`) survives a section switch (Chat → Code → back), so on remount the
    // file-open effect would otherwise fire with the stale file and force the drawer
    // open — re-opening a sidebar the user had closed before leaving Code. The
    // drawer should only auto-reveal when a NEW file opens (path changes), not when
    // the component re-mounts already holding a file.
    const skipFirstFileOpenRef = useRef(true);
    // The last filePresentedSeq whose reveal decision was already taken. Switching
    // the layout (IDE → Agent) re-runs the reveal effect below; without this guard
    // it would see the tab the IDE opened and pop the drawer open even though the
    // user never opened a file in Agent view. Only a NEW presentation may reveal.
    const lastPresentSeqRef = useRef<number>(code.filePresentedSeq);

    // Sync the per-conversation right-drawer state into the Code session so the
    // agent's per-turn context can read it (codeRef.current.rightSidebarOpen) and
    // "state to the conversation" whether the workspace is visible. Skipped in
    // Create mode (the right column is the live preview, not the IDE drawer).
    useEffect(() => {
        if (effectiveCreateMode) return;
        code.setRightSidebarOpen(rightOpen);
    }, [rightOpen, code.setRightSidebarOpen, effectiveCreateMode]);

    // Full screen state is owned by useCodeSession (persisted + available to the
    // agent context). CodeSection owns the layout shell, so it listens for changes
    // and collapses/uncollapses the sidebar around full screen. Create mode has its
    // OWN fullscreen (the preview overlay), so the Code-drawer fullscreen is a no-op
    // there — never apply the WorkArea fullscreen while in Create mode.
    useEffect(() => {
        // Create and Remix have no IDE fullscreen (Create owns the preview
        // overlay; Remix owns the workspace panel) — never apply the WorkArea
        // fullscreen while in either view.
        if (effectiveCreateMode || effectiveRemixMode) return;
        const onChange = (event: CustomEvent<boolean>) => {
            const entering = event.detail;
            setFullScreen(entering);
            try {
                localStorage.setItem(CODE_FULLSCREEN_KEY, entering ? '1' : '0');
            } catch {
                // non-essential UI state — ignore.
            }
            if (entering) {
                sidebarCollapsedBeforeFsRef.current = sidebarCollapsed;
                setSidebarCollapsed(true);
                if (!rightOpen) code.setRightSidebarOpen(true);
            } else {
                const before = sidebarCollapsedBeforeFsRef.current;
                if (before !== null) setSidebarCollapsed(before);
                if (rightOpen !== code.rightSidebarOpen) code.setRightSidebarOpen(rightOpen);
            }
        };
        window.addEventListener('chatoss:code-fullscreen-change', onChange as EventListener);
        return () => window.removeEventListener('chatoss:code-fullscreen-change', onChange as EventListener);
    }, [sidebarCollapsed, rightOpen, code.setRightSidebarOpen, code.rightSidebarOpen, code.isFullScreen, effectiveCreateMode, effectiveRemixMode]);

    useEffect(() => {
        if (effectiveCreateMode || effectiveRemixMode) return; // Create/Remix have their own right-column content.
        setFullScreen(code.isFullScreen);
    }, [code.isFullScreen, effectiveCreateMode, effectiveRemixMode]);

    const [windowWidth, setWindowWidth] = useState(() => (typeof window === 'undefined' ? 1180 : window.innerWidth));
    const [resizing, setResizing] = useState(false);
    const shellRef = useRef<HTMLDivElement>(null);
    // Imperative handle onto the chat pane, so the Plan tab's "Revise" button (in the
    // sibling WorkArea) can focus its composer — see CodeChatPaneHandle.
    const chatPaneRef = useRef<CodeChatPaneHandle>(null);
    // Tracks the last pending plan we already auto-revealed, so a re-render (or the
    // user re-opening the same conversation) doesn't re-steal the active tab.
    const lastAutoRevealedPlanId = useRef<string | null>(null);

    // ── Create mode: live .aip preview state ──────────────────────────────────
    // Mirrors the old CreateSection.tsx wiring, moved here so CodeSection owns it.
    // reloadKey bumps to force CreatePreview to re-read + re-launch the sandbox
    // after the agent mutates files. publishing + notice back the Publish button.
    const [createReloadKey, setCreateReloadKey] = useState(0);
    const [createPublishing, setCreatePublishing] = useState(false);
    const [createNotice, setCreateNotice] = useState<string | null>(null);
    const [createPreviewFullscreen, setCreatePreviewFullscreen] = useState(false);
    // ── Create mode: App Store publish dialog ─────────────────────────────────
    // The SAME StorePublishDialog the Apps > Store publish button opens, seeded
    // from the app folder (name/description from its app.json) so shipping the
    // app being built never requires a trip to the Apps app.
    const [createStoreOpen, setCreateStoreOpen] = useState(false);
    const [createStoreOpening, setCreateStoreOpening] = useState(false);
    const [createStoreInitial, setCreateStoreInitial] = useState<Partial<PublishInput> | undefined>(undefined);
    const [createStoreExisting, setCreateStoreExisting] = useState<StoreApp[]>([]);
    // True for ~0.5s after the user clicks the preview-refresh button, so the
    // RefreshIcon spins once — visible feedback that the reload fired. Cleared
    // by a timeout (the CSS animation has nowhere to hook an "ended" event).
    const [createPreviewRefreshing, setCreatePreviewRefreshing] = useState(false);
    const createPreviewRefreshTimer = useRef<number | null>(null);

    // ── 🚀 Launch mode: 3-column layout state (sidebar | chat | terminals) ────
    // The mode comes from the ACTIVE CONVERSATION, not from a toggle: Launch is a
    // mode of the Code agent, so switching a chat to Launch (from the composer
    // pill or `/launch`) is what changes the layout, and switching it back changes
    // it back. `launch` is absent for the Create engine, so Create can never enter
    // this layout even if a Create chat somehow carried mode 'launch'.
    const [launchChatWidth, setLaunchChatWidth] = useState(loadLaunchChatWidth);
    const [launchResizing, setLaunchResizing] = useState(false);
    const [launchView, setLaunchView] = useState<LaunchView>(loadLaunchView);

    // ── Create mode: 3-column layout state (in-screen sidebar | chat | preview)
    // The chat column width is resizable (drag its right edge) and persisted.
    // The two toggles hide the project section (left sidebar) and/or the chat
    // column independently — when the chat is hidden the preview fills the
    // remaining space; when the sidebar is hidden the chat + preview expand.
    const [createChatWidth, setCreateChatWidth] = useState(loadCreateChatWidth);
    const [createResizing, setCreateResizing] = useState(false);
    const [createSidebarHidden, setCreateSidebarHidden] = useState(() => loadBoolKey(CREATE_SIDEBAR_HIDDEN_KEY));
    const [createChatHidden, setCreateChatHidden] = useState(() => loadBoolKey(CREATE_CHAT_HIDDEN_KEY));
    // Persist the three Create-mode layout prefs (non-essential UI state).
    useEffect(() => {
        try {
            localStorage.setItem(CREATE_CHAT_WIDTH_KEY, String(createChatWidth));
        } catch {
            /* ignore */
        }
    }, [createChatWidth]);
    useEffect(() => {
        try {
            localStorage.setItem(CREATE_SIDEBAR_HIDDEN_KEY, createSidebarHidden ? '1' : '0');
        } catch {
            /* ignore */
        }
    }, [createSidebarHidden]);
    useEffect(() => {
        try {
            localStorage.setItem(CREATE_CHAT_HIDDEN_KEY, createChatHidden ? '1' : '0');
        } catch {
            /* ignore */
        }
    }, [createChatHidden]);

    // ── Create mode: bottom-docked terminal panel ──────────────────────────────
    // Create mode gets its own terminal, docked to the BOTTOM of the content area
    // (the preview/chat sit above it) rather than the right drawer Code uses. It
    // reuses the SAME Terminal component + the createSession's own PTY
    // infrastructure (createSession is a full useCodeSession instance with its own
    // attachTerminal/fitTerminal/focusTerminal/terminalReady, keyed on its own
    // projectRoot), so the shell survives mode/view switches exactly like Code's.
    const [createTerminalOpen, setCreateTerminalOpen] = useState(() => loadBoolKey(CREATE_TERMINAL_OPEN_KEY));
    const [createTerminalHeight, setCreateTerminalHeight] = useState(loadCreateTermHeight);
    const [createTermResizing, setCreateTermResizing] = useState(false);
    // Persist the terminal's open/closed + height prefs (non-essential UI state).
    useEffect(() => {
        try {
            localStorage.setItem(CREATE_TERMINAL_OPEN_KEY, createTerminalOpen ? '1' : '0');
        } catch {
            /* ignore */
        }
    }, [createTerminalOpen]);
    useEffect(() => {
        try {
            localStorage.setItem(CREATE_TERMINAL_HEIGHT_KEY, String(createTerminalHeight));
        } catch {
            /* ignore */
        }
    }, [createTerminalHeight]);
    // The create session whose terminal we adopt — the activeCode in Create mode.
    const createCode = createSession;

    // ── IDE view: bottom-docked terminal + chat column width ──────────────────
    // The IDE layout docks the live terminal (the SAME PTY the Agent view's drawer
    // shows — attachTerminal re-parents the one xterm) at the bottom and puts the
    // chat in a resizable right column. ⌘J toggles the terminal; the terminal is
    // closed by default so the editor has the room.
    const [ideTerminalOpen, setIdeTerminalOpen] = useState(false);
    const [ideTermResizing, setIdeTermResizing] = useState(false);
    const [ideTerminalHeight, setIdeTerminalHeight] = useState(() =>
        clampIdeTermH(loadNumberKey(IDE_TERMINAL_HEIGHT_KEY, IDE_DEFAULT_TERM_H)),
    );
    const [ideChatWidth, setIdeChatWidth] = useState(() =>
        clampIdeChatW(loadNumberKey(IDE_CHAT_W_KEY, IDE_CHAT_W), window.innerWidth, IDE_SIDEBAR_W),
    );
    const [ideSidebarWidth, setIdeSidebarWidth] = useState(() =>
        clampIdeSidebarW(loadNumberKey(IDE_SIDEBAR_W_KEY, IDE_SIDEBAR_W), window.innerWidth),
    );
    const [ideChatResizing, setIdeChatResizing] = useState(false);
    const [ideSidebarResizing, setIdeSidebarResizing] = useState(false);
    const [ideChatHidden, setIdeChatHidden] = useState(false);
    useEffect(() => {
        try {
            localStorage.setItem(IDE_TERMINAL_HEIGHT_KEY, String(ideTerminalHeight));
        } catch {
            /* ignore */
        }
    }, [ideTerminalHeight]);
    useEffect(() => {
        try {
            localStorage.setItem(IDE_CHAT_W_KEY, String(ideChatWidth));
        } catch {
            /* ignore */
        }
    }, [ideChatWidth]);
    useEffect(() => {
        try {
            localStorage.setItem(IDE_SIDEBAR_W_KEY, String(ideSidebarWidth));
        } catch {
            /* ignore */
        }
    }, [ideSidebarWidth]);

    // ── IDE view: git status poll ──────────────────────────────────────────────
    // One poller for the whole section (the Explorer, the tab strip and the
    // Changes view all read the same snapshot). Refreshes on: root change, the
    // app-wide git-refresh nudge (commits, checkouts, branch picker), the agent
    // finishing a file edit (agentEditSeq), files changing on disk, window focus,
    // and a slow interval while a project is open. Single-flight + a short TTL so
    // a burst of nudges is one git call, and bounded by Rust's own timeout.
    const [gitStatus, setGitStatus] = useState<GitStatusResponse>({ isRepo: false, entries: [] });
    const gitRoot = activeCode.workingRoot ?? activeCode.projectRoot;
    const gitInFlightRef = useRef(false);
    const gitLastAtRef = useRef(0);
    // The session object is re-created every render; holding the one callback this
    // poller needs (stable useCallback) keeps refreshGitStatus — and therefore the
    // 5s interval effect — from being torn down on every keystroke/stream tick.
    const pruneUnviewedRef = useRef(activeCode.pruneUnviewedWith);
    pruneUnviewedRef.current = activeCode.pruneUnviewedWith;
    const refreshGitStatus = useCallback(
        async (force = false) => {
            const root = gitRoot;
            if (!root || !hasDesktopBridge()) {
                setGitStatus({ isRepo: false, entries: [] });
                return;
            }
            if (gitInFlightRef.current) return;
            if (!force && performance.now() - gitLastAtRef.current < 1500) return;
            gitInFlightRef.current = true;
            try {
                const result = await fetchGitStatus(root);
                gitLastAtRef.current = performance.now();
                setGitStatus(result);
                pruneUnviewedRef.current(result);
            } catch {
                // not a repo / git missing / timed out — keep the last snapshot.
            } finally {
                gitInFlightRef.current = false;
            }
        },
        [gitRoot],
    );
    useEffect(() => {
        if (!ideMode) return;
        void refreshGitStatus(true);
        const timer = window.setInterval(() => void refreshGitStatus(), 5000);
        return () => window.clearInterval(timer);
    }, [ideMode, gitRoot, refreshGitStatus]);
    useEffect(() => {
        if (!ideMode) return;
        const kick = () => void refreshGitStatus(true);
        window.addEventListener('chatoss:git-refresh', kick);
        window.addEventListener('chatoss:files-changed', kick);
        window.addEventListener('focus', kick);
        return () => {
            window.removeEventListener('chatoss:git-refresh', kick);
            window.removeEventListener('chatoss:files-changed', kick);
            window.removeEventListener('focus', kick);
        };
    }, [ideMode, refreshGitStatus]);
    useEffect(() => {
        if (ideMode && code.agentEditSeq > 0) void refreshGitStatus(true);
    }, [ideMode, code.agentEditSeq, refreshGitStatus]);

    // The Explorer + tab-strip decorations, derived from the git snapshot and the
    // unviewed set. `code` is the Code session (the IDE only exists in Code mode).
    const ideDecorations = useMemo(
        () => decorationsFor(gitRoot ?? '', gitStatus.entries, code.unviewed, (root, rel) => `${root}/${rel}`),
        [gitRoot, gitStatus, code.unviewed],
    );

    // Follow-the-agent needs to know whether a run is in flight (a manual tab
    // click pauses follow only during a run; the run's end re-arms it).
    const activeRunning = Boolean(
        activeEngine.activeConversationId && activeEngine.runStatusById[activeEngine.activeConversationId] === 'running',
    );
    useEffect(() => {
        code.noteRunState(activeRunning);
    }, [activeRunning, code]);

    // The agent edited files: a short toast ("Edited 3 files · Review") so a run
    // that touched files in the background is not invisible while the user is in
    // the chat column. Auto-hides after a few seconds; Review opens the Changes view.
    const [agentToast, setAgentToast] = useState<{ count: number; key: number } | null>(null);
    // Which pinned view the IDE's editor column shows (Changes / Plan / Kanban).
    // Owned HERE so the corner toolbar icons, the strip buttons and ⇧⌘D all drive
    // one state — the bug was an icon that could open a view but never close it.
    const [ideView, setIdeView] = useState<IdeView | null>(null);
    // A clicked project-search hit. This is state, not a fire-and-forget window
    // event, because the target editor may not be mounted yet (a different tab,
    // a pinned Changes/Plan view, or no file open at all). The editor consumes
    // it once its file is actually showing, then tells us to clear it.
    const [searchRevealRequest, setSearchRevealRequest] = useState<SearchRevealRequest | null>(null);
    const searchRevealSeqRef = useRef(0);

    // ── IDE view: the chat column's conversation list ────────────────────────
    // The IDE sidebar is the Explorer, so the right column carries the project's
    // conversations (IdeChatList). Same pure ordering as the Agent sidebar, so
    // the two never disagree about which chats exist or their order; scoped to
    // the OPEN project (that is what the Explorer's switcher has selected).
    const remoteRun = useRemoteRunStatus();
    const ideChats = useMemo(() => {
        if (!ideMode) return [] as CodeConversation[];
        const { groups, noProjectChats } = deriveSidebarOrder({
            conversations: activeEngine.conversations,
            runStatusById: activeEngine.runStatusById,
            recentProjects: activeCode.recentProjects,
            projectRoot: activeCode.projectRoot,
            sort: 'recent',
        });
        if (!activeCode.projectRoot) return noProjectChats;
        return groups.find((group) => group.path === activeCode.projectRoot)?.chats ?? [];
    }, [ideMode, activeEngine.conversations, activeCode.projectRoot, activeCode.recentProjects, activeEngine.runStatusById]);
    // One status derivation for the whole app: a live turn wins (awaiting is
    // actionable), then Launch terminal agents / background commands (a turn
    // that ended while its build kept running is still "working"), then a run in
    // ANOTHER window, then unread → done.
    const ideChatStatus = useCallback(
        (conversation: CodeConversation): ConversationStatus =>
            activeEngine.runStatusById[conversation.id] ??
            // A parallel PR Review parent is "running" while any of its reviewers is (the same
            // rule as the sidebar's dot — the IDE list showed it idle mid-review).
            prReviewParentRunStatus(conversation, activeEngine.runStatusById) ??
            (activeEngine.launchWorkingByConversation[conversation.id] ? 'running' : null) ??
            (activeEngine.backgroundWorkingByConversation[conversation.id] ? 'running' : null) ??
            remoteRun.get(conversation.id)?.status ??
            (conversation.unread ? 'done' : 'idle'),
        [
            activeEngine.runStatusById,
            activeEngine.launchWorkingByConversation,
            activeEngine.backgroundWorkingByConversation,
            remoteRun,
        ],
    );
    useEffect(() => {
        if (!ideMode || code.agentEditSeq === 0) return;
        // The batch size, not the unviewed total: the user may have already opened
        // some of these files (which clears their dots) — the toast still says how
        // many the agent just touched.
        setAgentToast({ count: Math.max(1, code.agentEditCount || code.unviewed.length), key: code.agentEditSeq });
        const timer = window.setTimeout(() => setAgentToast(null), 6000);
        return () => window.clearTimeout(timer);
    }, [ideMode, code.agentEditSeq, code.agentEditCount, code.unviewed.length]);

    // ── "Create new project" (Create) / "New folder" (Code) dialog ───────────────
    // A modal that creates a fresh project on disk at a picked location: pick a
    // folder, optionally enter a display name + kebab-case subfolder name, and
    // the chosen action runs there, then the new project is opened for editing.
    // Shown in BOTH modes, with DIFFERENT behavior:
    //   • Create mode — "Create new project": scaffolds the .aip app template
    //     (app.json + 3-column index.html + style.css + icon.svg + AGENTS.md)
    //     via createProjectTemplate.ts.
    //   • Code mode — "New folder": creates a PLAIN directory for any kind of
    //     project and opens it. NOTHING is written into it (see
    //     planNewProject in newProjectPlan.ts, which decides this).
    // The picked folder IS the project folder in both modes; a subfolder is
    // only created when the user names one.
    const [newProjectOpen, setNewProjectOpen] = useState(false);
    const [newProjectParent, setNewProjectParent] = useState<string | null>(null);
    const [newProjectDisplay, setNewProjectDisplay] = useState('');
    const [newProjectFolder, setNewProjectFolder] = useState('');
    const [newProjectBusy, setNewProjectBusy] = useState(false);
    const [newProjectError, setNewProjectError] = useState<string | null>(null);

    // The Create engine's project + active conversation drive the preview reload:
    // a chat switch re-roots the session, and a turn that wrote files bumps the
    // active conversation's updatedAt. Re-render the preview on either.
    const createProjectRoot = createSession?.projectRoot ?? null;
    const createActiveId = createEngine?.activeConversationId ?? null;
    const createActiveUpdatedAt =
        createEngine?.conversations.find((c) => c.id === createActiveId)?.updatedAt ?? 0;
    useEffect(() => {
        if (!effectiveCreateMode) return;
        setCreateReloadKey((k) => k + 1);
    }, [effectiveCreateMode, createProjectRoot, createActiveUpdatedAt]);

    // Auto-refresh the preview any time the agent writes/edits files in the
    // active Create project — same debounced chatoss:files-changed listener the
    // old CreateSection had. The event is window-global; debounced 250ms so a
    // burst of edits re-launches the sandbox once, not per file.
    useEffect(() => {
        if (!effectiveCreateMode || !createProjectRoot) return;
        let timer: number | undefined;
        const refresh = () => {
            window.clearTimeout(timer);
            timer = window.setTimeout(() => setCreateReloadKey((k) => k + 1), 250);
        };
        window.addEventListener('chatoss:files-changed', refresh);
        return () => {
            window.clearTimeout(timer);
            window.removeEventListener('chatoss:files-changed', refresh);
        };
    }, [effectiveCreateMode, createProjectRoot]);

    // User clicked the toolbar refresh-preview button: bump the reload key so
    // CreatePreview re-reads the folder + re-launches the sandbox, AND flash the
    // spin animation on the icon so the click is acknowledged visually.
    const handleRefreshPreview = useCallback(() => {
        setCreateReloadKey((k) => k + 1);
        if (createPreviewRefreshTimer.current !== null) {
            window.clearTimeout(createPreviewRefreshTimer.current);
        }
        setCreatePreviewRefreshing(true);
        createPreviewRefreshTimer.current = window.setTimeout(() => {
            setCreatePreviewRefreshing(false);
            createPreviewRefreshTimer.current = null;
        }, 500);
    }, []);

    // Clear the spin timer on unmount so it can't fire into a stale component.
    useEffect(() => {
        return () => {
            if (createPreviewRefreshTimer.current !== null) {
                window.clearTimeout(createPreviewRefreshTimer.current);
            }
        };
    }, []);

    // Publish the active Create project into a .aip and install it in the dock.
    // Reuses the same packageAndInstallApp the old CreateSection used.
    //
    // 🔴 The MIT open-source disclaimer runs FIRST: publishing a ChatOSS app (to
    // a dock, a repo, or the Store) means anyone may read, remix, update, and
    // reuse its code. The confirm states it every time — this is a licensing
    // term, not a preference, and it is what makes the remix/PR pipeline legal.
    const handleCreatePublish = useCallback(async () => {
        if (!createProjectRoot) return;
        const agreed = window.confirm(
            'ChatOSS treats every published app as OPEN SOURCE under the MIT license.\n\n' +
                'By publishing you agree anyone may read this app\'s code, remix it, update it, and redistribute it (including sending changes back as a pull request).\n\n' +
                'Publish as open source?',
        );
        if (!agreed) return;
        setCreatePublishing(true);
        setCreateNotice(null);
        try {
            const result = await packageAndInstallApp(createProjectRoot, '.');
            setCreateReloadKey((k) => k + 1);
            setCreateNotice(
                `Published "${result.install.record.manifest.name}" — installed in your dock.` +
                    (result.sourceRepoUrl ? ` Update checks are watching ${result.sourceRepoUrl}.` : ''),
            );
        } catch (err) {
            setCreateNotice(err instanceof Error ? err.message : String(err));
        } finally {
            setCreatePublishing(false);
        }
    }, [createProjectRoot]);

    // Open the App Store publish dialog for the active Create project. Reads the
    // app folder first (which validates it exactly like the preview does) and
    // seeds the form from its app.json name/description; the store catalog is
    // loaded so slug de-dup works the same as publishing from the Store page. A
    // folder that isn't a valid app surfaces its error as a notice instead of
    // opening a dialog that cannot succeed.
    const handleCreateStorePublish = useCallback(async () => {
        if (!createProjectRoot) return;
        setCreateStoreOpening(true);
        setCreateNotice(null);
        try {
            const app = await appFolderFromPath(createProjectRoot);
            const existing = await loadStoreApps().catch(() => []);
            setCreateStoreExisting(existing);
            setCreateStoreInitial({ name: app.manifest.name, description: app.manifest.description });
            setCreateStoreOpen(true);
        } catch (err) {
            setCreateNotice(
                `Can't submit this app to the Store yet — ${err instanceof Error ? err.message : String(err)}`,
            );
        } finally {
            setCreateStoreOpening(false);
        }
    }, [createProjectRoot]);

    // Reset the "Create new project" form to a clean state (used on open + after
    // a successful create so reopening starts fresh).
    const resetNewProjectForm = useCallback(() => {
        setNewProjectParent(null);
        setNewProjectDisplay('');
        setNewProjectFolder('');
        setNewProjectError(null);
        setNewProjectBusy(false);
    }, []);

    // toKebab is imported from ./kebab (pure, unit-tested) so the folder-name
    // derivation is shared with createProjectTemplate.ts and locked by
    // kebab.test.ts — see the "Create new project" path bug.

    // Pick the project folder via the native dialog (desktop) or a path prompt
    // (browser). Reuses the same @tauri-apps/plugin-dialog the folder opener
    // uses, so the picker logic stays consistent. The chosen folder IS the
    // project folder — a new <folder>/<name> subfolder is created inside it
    // when a subfolder name is given, and the picked folder itself is used when
    // it is left blank. Either way the picked folder is the project's location.
    const handlePickNewProjectParent = useCallback(async () => {
        setNewProjectError(null);
        if (hasDesktopBridge()) {
            try {
                const { open } = await import('@tauri-apps/plugin-dialog');
                const picked = await open({ directory: true, multiple: false, title: 'Choose the project folder' });
                if (typeof picked === 'string') setNewProjectParent(picked);
            } catch (err) {
                setNewProjectError(err instanceof Error ? err.message : String(err));
            }
            return;
        }
        const picked = window.prompt('Project folder path (the project will be created here, or in a new subfolder if you name one)');
        if (picked && picked.trim()) setNewProjectParent(picked.trim());
    }, []);

    // Create the project on disk according to the current MODE (the decision
    // itself is the pure planNewProject in newProjectPlan.ts, unit-tested by
    // newProjectPlan.test.ts), then open it as the active project so the user
    // can start immediately:
    //   • Create mode — "Create new project": scaffold the .aip app template
    //     (buildTemplateFiles + writeTemplateProject). When a subfolder is
    //     named the project is <location>/<folder>; a blank name writes the
    //     template directly into the picked location.
    //   • Code mode — "New folder": create a PLAIN directory — NO template
    //     files, no app.json, nothing written into it. A named folder becomes
    //     <location>/<folder> (createDirInProject, idempotent); a blank name
    //     opens the picked folder itself. The plan's 'folder' variant carries
    //     no template data at all, so this path structurally cannot scaffold.
    const handleCreateNewProject = useCallback(async () => {
        if (!newProjectParent) {
            setNewProjectError('Choose a folder for the project.');
            return;
        }
        // The on-disk subfolder slug + mode decision. Blank folder = "use the
        // picked folder itself as the project root" (no subfolder), in both
        // modes; a display name alone never forces a subfolder.
        const plan = planNewProject({
            createMode: effectiveCreateMode,
            parent: newProjectParent,
            folderInput: newProjectFolder,
            displayInput: newProjectDisplay,
        });
        setNewProjectBusy(true);
        setNewProjectError(null);
        try {
            let projectRoot: string;
            if (plan.kind === 'template') {
                // Create mode: scaffold the .aip app template and open it for
                // editing. The manifest id suffix derives from the subfolder
                // slug, or from the picked folder's basename when none is
                // named (toSafeIdSuffix falls back to 'myapp' for garbage).
                const files = buildTemplateFiles(plan.display, plan.idFolder);
                projectRoot = await writeTemplateProject(newProjectParent, plan.folder, files);
            } else {
                // Code mode: a PLAIN new folder for any kind of project. NO
                // template files are written — the folder is created (when a
                // name is given; createDirInProject is idempotent and confined
                // to the picked parent) and opened. A blank name means the
                // picked folder is already the project root, so there is
                // nothing to create.
                projectRoot = plan.folder ? await join(newProjectParent, plan.folder) : newProjectParent;
                if (plan.folder) await createDirInProject(newProjectParent, plan.folder);
            }
            // Open the new project in the active session + start a fresh chat
            // bound to it, mirroring handleOpenFolder's flow. Works in BOTH Code
            // and Create mode — the active session/engine resolve to whichever
            // mode the user is in.
            activeCode.openProject(projectRoot);
            activeEngine.newChat(projectRoot);
            // Refresh the live preview so it picks up the new folder. Only
            // meaningful in Create mode (Code mode has no preview).
            if (effectiveCreateMode) setCreateReloadKey((k) => k + 1);
            setNewProjectOpen(false);
            resetNewProjectForm();
        } catch (err) {
            setNewProjectError(err instanceof Error ? err.message : String(err));
        } finally {
            setNewProjectBusy(false);
        }
    }, [newProjectFolder, newProjectDisplay, newProjectParent, activeCode, activeEngine, effectiveCreateMode, resetNewProjectForm]);

    // Track the window width so the drawer can yield to the chat's minimum as the window
    // resizes (the effective drawer width is derived from it before render).
    useEffect(() => {
        const onResize = () => setWindowWidth(window.innerWidth);
        window.addEventListener('resize', onResize);
        return () => window.removeEventListener('resize', onResize);
    }, []);

    useEffect(() => {
        try {
            localStorage.setItem(RIGHT_PANEL_WIDTH_KEY, String(rightPanelWidth));
        } catch {
            // non-essential UI state — ignore.
        }
    }, [rightPanelWidth]);

    // rightOpen persistence is now per-conversation (see setRightOpen + the
    // rightOpenById map). The legacy global key is kept in sync there as the
    // default for brand-new chats, so a separate rightOpen effect would just
    // double-write on every conversation switch — removed.

    // Re-fit the terminal when the drawer opens — it may have been attached at 0 width
    // while the drawer was collapsed, leaving xterm with nothing to paint. Also focus
    // it once the drawer's 180ms slide-in completes, so ⌘J lands the cursor in the
    // terminal ready to type. (A rAF alone fires mid-animation at ~0 width, where
    // xterm's focus is a no-op or immediately lost; the timeout covers the transition
    // AND the case where the terminal tab was already active while the drawer was
    // closed, which never re-triggers Terminal's own visible effect.)
    // `terminalReady` is in the deps so a ⌘J pressed while the terminal is still
    // initializing (async xterm import + PTY spawn) re-arms the focus once it flips
    // true — otherwise the 200ms timeout would no-op on a null terminalDomRef and
    // the cursor would never land in the terminal.
    useEffect(() => {
        if (!rightOpen || code.tab !== 'terminal') return;
        const raf = requestAnimationFrame(() => code.fitTerminal());
        const focusTimer = window.setTimeout(() => code.focusTerminal(), 200);
        return () => {
            cancelAnimationFrame(raf);
            clearTimeout(focusTimer);
        };
    }, [rightOpen, code.tab, code.terminalReady, code.fitTerminal, code.focusTerminal]);

    // Opening a file (the user via the tree, or the agent) reveals the right drawer if
    // it's closed. It never auto-CLOSES — the user controls that. Skipped on the first
    // mount (see skipFirstFileOpenRef) so returning to Code with a session file still
    // loaded doesn't re-open a drawer the user had closed. Keying on the path ALONE
    // would miss the case of re-opening the SAME file that's already open (e.g. one
    // restored from a prior session while the drawer was closed) — the path doesn't
    // change so the effect wouldn't re-fire and the drawer would stay closed, leaving
    // the click looking like it did nothing. filePresentedSeq is bumped on every
    // ACTIVE presentFile (not on a passive restore), so the effect fires for a repeat
    // open while skipFirstFileOpenRef still suppresses the spurious remount run.
    useEffect(() => {
        if (skipFirstFileOpenRef.current) {
            skipFirstFileOpenRef.current = false;
            lastPresentSeqRef.current = code.filePresentedSeq;
            return;
        }
        // A layout switch (or any other re-run) must not reveal the drawer: only a
        // new presentation counts. See lastPresentSeqRef.
        if (code.filePresentedSeq === lastPresentSeqRef.current) return;
        lastPresentSeqRef.current = code.filePresentedSeq;
        if (effectiveCreateMode || effectiveRemixMode) return; // Create/Remix have no IDE drawer — panel instead.
        // The IDE has no drawer to reveal — the file opens as a tab in the editor
        // column (presentFile already activated it).
        if (ideMode) return;
        if (code.openFile) setRightOpen(true);
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [code.openFile?.path, code.filePresentedSeq, effectiveCreateMode, effectiveRemixMode, ideMode]);

    // A NEW pending plan (Plan mode's answer) is a "stop and look at this" moment —
    // reveal the drawer and switch to the Plan tab, mirroring the file-open auto-reveal
    // above and the ⌘J "open drawer + switch tab" pattern below. Fires once per plan
    // (tracked by id, not just "a plan exists") so it doesn't re-steal an already-open
    // tab later in that same plan's lifecycle (e.g. after Approve).
    useEffect(() => {
        if (effectiveCreateMode || effectiveRemixMode) return; // Create/Remix have no IDE drawer — panel instead.
        const messages = engine.activeConversation?.messages ?? [];
        let latestPlan = null;
        for (let i = messages.length - 1; i >= 0; i -= 1) {
            if (messages[i].isPlan) {
                latestPlan = messages[i];
                break;
            }
        }
        if (latestPlan && latestPlan.planStatus === 'pending' && latestPlan.id !== lastAutoRevealedPlanId.current) {
            lastAutoRevealedPlanId.current = latestPlan.id;
            if (ideMode) {
                // The IDE shows the plan as a pinned view in the editor column.
                setIdeView('plan');
                return;
            }
            code.setTab('plan');
            setRightOpen(true);
        }
    }, [engine.activeConversation, code, effectiveCreateMode, ideMode]);

    // 🎼 Orchestrate mode: clicking an OrchestratorBar node selects a sub-agent
    // (engine.selectedSubagentId) — the transcript now renders INLINE under the
    // node in the OrchestratorBar itself (a new section below the selected node),
    // not in the right drawer, so it no longer covers the drawer's close button.

    useEffect(() => {
        try {
            localStorage.setItem(SIDEBAR_COLLAPSED_KEY, sidebarCollapsed ? '1' : '0');
        } catch {
            // non-essential UI state — ignore.
        }
    }, [sidebarCollapsed]);

    // Report the sidebar's open state up if a consumer wants it.
    useEffect(() => {
        onSidebarOpenChange?.(!sidebarCollapsed);
    }, [sidebarCollapsed, onSidebarOpenChange]);

    // ⌘B / Ctrl+B toggles the sidebar — BROWSER ONLY (the packaged app routes ⌘B
    // through the native menu; see the event listener below). In Create mode it
    // toggles the project section (createSidebarHidden); in Code mode the file
    // sidebar (sidebarCollapsed) — mirroring the old Create app's ⌘B.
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
                if (effectiveCreateMode) setCreateSidebarHidden((value) => !value);
                else setSidebarCollapsed((value) => !value);
            }
        };
        window.addEventListener('keydown', onKeyDown);
        return () => window.removeEventListener('keydown', onKeyDown);
    }, [effectiveCreateMode]);

    // Native "View → Toggle Sidebar (⌘B)" → toggle the sidebar while Code is on
    // screen. This component is only mounted in Code mode, so the listener is
    // naturally scoped to it. In Create mode it toggles the project section.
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
                if (effectiveViewRef.current === 'create') setCreateSidebarHidden((value) => !value);
                else setSidebarCollapsed((value) => !value);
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

    // ── Right-panel views: ONE toggle for the icons, the shortcuts and the menu ──
    // The drawer shows one view at a time (Terminal / Changes / Files / Kanban).
    // Selecting the view that is ALREADY showing closes the drawer — the "same
    // control closes it" behaviour the toolbar and the shortcuts advertise. State
    // is read through refs (rightOpenRef above, tabRef here) so a discrete key
    // handler never acts on a stale render.
    const tabRef = useRef(code.tab);
    tabRef.current = code.tab;
    const togglePanel = useCallback(
        (target: WorkAreaTab) => {
            // Create's right column is the live preview, Remix's is the workspace
            // panel and Launch's is the terminals panel — none of them is this
            // drawer, so their icons/shortcuts have nothing to toggle.
            if (effectiveCreateMode || effectiveRemixMode || launchMode) return;
            // IDE view: there is no drawer. The same three shortcuts act on the
            // IDE's own surfaces — the terminal docks at the bottom, Changes opens
            // in the editor column, Files shows/hides the Explorer sidebar — so
            // ⌘J means "terminal" wherever the terminal lives.
            if (ideMode) {
                if (target === 'terminal') {
                    setIdeTerminalOpen((value) => !value);
                    return;
                }
                if (target === 'diff') {
                    // A true toggle: the outlined-plus icon opens Changes AND closes it.
                    setIdeView((value) => (value === 'changes' ? null : 'changes'));
                    return;
                }
                if (target === 'editor') {
                    setSidebarCollapsed((value) => !value);
                    return;
                }
                if (target === 'kanban') {
                    setIdeView((value) => (value === 'kanban' ? null : 'kanban'));
                    return;
                }
                return;
            }
            if (rightOpenRef.current && tabRef.current === target) {
                setRightOpen(false);
                return;
            }
            code.setTab(target);
            setRightOpen(true);
        },
        [code, setRightOpen, effectiveCreateMode, effectiveRemixMode, launchMode, ideMode],
    );

    // 🔴 ONE physical press = ONE toggle. The same shortcut can arrive twice: the
    // native menu accelerator (View → …) AND the in-page capture-phase keydown
    // below. macOS normally consumes a ⌘-chord in the menu and never delivers it
    // to the web view, but the two routes are NOT guaranteed exclusive (the
    // webview sometimes gets the keydown too), and two toggles in a row cancel
    // each other — which reads to the user as "⌘J does nothing". This collapses a
    // second delivery of the SAME shortcut inside 200ms; a human double-press is
    // slower than that, so real presses still toggle twice.
    const lastShortcutRef = useRef<{ id: WorkAreaTab | null; at: number }>({ id: null, at: 0 });
    const shortcutOnce = useCallback((id: WorkAreaTab, run: () => void) => {
        const now = performance.now();
        const last = lastShortcutRef.current;
        if (last.id === id && now - last.at < 200) return;
        lastShortcutRef.current = { id, at: now };
        run();
    }, []);

    // ⌘J / Ctrl+J — toggle the terminal. In Code mode: open the drawer on the
    // Terminal view if it isn't already the visible one, or CLOSE it if it is
    // (mirrors VS Code's integrated-terminal toggle). In Create mode: toggle the
    // BOTTOM-docked terminal panel (Create has no right drawer — its right column
    // is the live preview).
    const handleToggleTerminal = useCallback(() => {
        shortcutOnce('terminal', () => {
            if (effectiveCreateMode) {
                setCreateTerminalOpen((value) => !value);
                return;
            }
            togglePanel('terminal');
            // Opening the IDE's bottom terminal focuses it so ⌘J is "open and type".
            if (ideMode) {
                requestAnimationFrame(() => {
                    code.fitTerminal();
                    code.focusTerminal();
                });
            }
        });
    }, [shortcutOnce, togglePanel, effectiveCreateMode, ideMode, code]);

    // ⇧⌘D / ⇧Ctrl+D — Changes (the Diff view of the open file).
    const handleToggleChanges = useCallback(() => {
        shortcutOnce('diff', () => togglePanel('diff'));
    }, [shortcutOnce, togglePanel]);

    // ⇧⌘F / ⇧Ctrl+F — Files (the file tree + editor).
    const handleToggleFiles = useCallback(() => {
        shortcutOnce('editor', () => togglePanel('editor'));
    }, [shortcutOnce, togglePanel]);

    // ⇧⌘F / ⇧Ctrl+F — project-content Search in IDE, Files in Agent.
    const handleShowSearch = useCallback(() => {
        if (!ideMode) return;
        setSidebarCollapsed(false);
        window.dispatchEvent(new Event('chatoss:ide-show-search'));
    }, [ideMode]);

    // ⌘J / ⇧⌘D / ⇧⌘F — CAPTURE phase, in BOTH the browser and the packaged app.
    //
    // 🔴 Capture phase is the fix for "⌘J opens the panel but won't close it".
    // The drawer focuses the terminal when it opens (so the user can type), and
    // xterm.js cancels every keydown it does not act on — ⌘J included. That
    // cancel is what suppressed the native accelerator (WKWebView reports a
    // cancelled key equivalent as handled, so the menu never sees it) AND what
    // stopped the old bubble-phase window listener from ever running. Listening
    // in the capture phase, on the way DOWN to the focused textarea, sees the
    // chord before xterm can; stopping propagation there also keeps ⌘J/⇧⌘D/⇧⌘F
    // from being typed into the shell. The native menu listener below stays —
    // it is what fires when the webview never delivers the keydown at all.
    useEffect(() => {
        const onKeyDown = (event: KeyboardEvent) => {
            if (!(event.metaKey || event.ctrlKey) || event.altKey || event.repeat) return;
            const key = event.key.toLowerCase();
            // Create has no right drawer; ⌘J reaches its bottom terminal instead
            // (⇧⌘D / ⇧⌘F have nothing to act on there).
            const run =
                key === 'j' && !event.shiftKey
                    ? handleToggleTerminal
                    : key === 'd' && event.shiftKey && !effectiveCreateMode
                      ? handleToggleChanges
                      : key === 'f' && event.shiftKey && !effectiveCreateMode
                        ? ideMode
                          ? handleShowSearch
                          : handleToggleFiles
                        : null;
            if (!run) return;
            event.preventDefault();
            event.stopPropagation();
            run();
        };
        window.addEventListener('keydown', onKeyDown, true);
        return () => window.removeEventListener('keydown', onKeyDown, true);
    }, [handleToggleTerminal, handleToggleChanges, handleToggleFiles, handleShowSearch, effectiveCreateMode, ideMode]);

    // Native "View → Toggle Terminal (⌘J)" / "Toggle Changes (⇧⌘D)" /
    // "Toggle Files (⇧⌘F)" — the packaged app's route for the same toggles.
    useEffect(() => {
        if (!hasDesktopBridge()) return;
        const unlistens: (() => void)[] = [];
        let cancelled = false;
        void import('@tauri-apps/api/event').then(({ listen }) => {
            if (cancelled) return;
            const bind = (name: string, run: () => void) => {
                void listen<{ target: string }>(name, (event) => {
                    if (event.payload.target !== windowLabel()) return;
                    run();
                }).then((un) => {
                    if (cancelled) un();
                    else unlistens.push(un);
                });
            };
            bind('toggle-terminal', handleToggleTerminal);
            bind('toggle-changes', handleToggleChanges);
            bind('toggle-files', handleToggleFiles);
        });
        return () => {
            cancelled = true;
            unlistens.forEach((un) => un());
        };
    }, [handleToggleTerminal, handleToggleChanges, handleToggleFiles]);

    // ⌘N / Ctrl+N starts a new chat in the CURRENT project. App.tsx already
    // routes ⌘N by section (Code → codeEngine.newChat(code.projectRoot)), but
    // that handler is NOT Create-mode aware: in Create mode the active engine
    // is the create_chats engine, not codeEngine, so the global handler would
    // create a Code-domain chat the user never sees. This listener fills that
    // gap — it fires ONLY in Create mode and creates the chat on the active
    // (Create) engine. In Code mode the global handler already does the right
    // thing, so this is a no-op there (no double-create on the visible engine:
    // newChat reuses an empty active chat, and the Code engine's stray chat is
    // invisible while Create is on screen). Both the browser keydown and the
    // native "new-chat" menu event follow the same ⌘B/⌘J split: the keydown is
    // browser-only (WKWebView doesn't reliably deliver ⌘-keydowns to JS), and
    // the Tauri event handles the packaged app.
    const handleNewChatShortcut = useCallback(() => {
        // Only override in Create/Remix mode — Code mode is owned by App.tsx's handler.
        if (!effectiveCreateMode && !effectiveRemixMode) return;
        activeEngine.newChat(activeCode.projectRoot ?? undefined);
    }, [effectiveCreateMode, effectiveRemixMode, activeEngine, activeCode]);

    // ⌘N / Ctrl+N — BROWSER ONLY (same gating as ⌘B/⌘J above).
    useEffect(() => {
        const onKeyDown = (event: KeyboardEvent) => {
            if (
                (event.metaKey || event.ctrlKey) &&
                !event.shiftKey &&
                !event.altKey &&
                event.key.toLowerCase() === 'n' &&
                !hasDesktopBridge()
            ) {
                // In Code mode the App.tsx window keydown already handles ⌘N
                // (and preventDefault), so only act in Create/Remix mode to avoid
                // a double new-chat on the Code engine in the browser too.
                if (!effectiveCreateMode && !effectiveRemixMode) return;
                event.preventDefault();
                handleNewChatShortcut();
            }
        };
        window.addEventListener('keydown', onKeyDown);
        return () => window.removeEventListener('keydown', onKeyDown);
    }, [effectiveCreateMode, effectiveRemixMode, handleNewChatShortcut]);

    // Native "File → New Chat (⌘N)" — desktop only. The App.tsx listener also
    // fires (creating a Code-domain chat), but in Create mode that's invisible;
    // this listener creates the visible Create chat. Scoped to this window via
    // the menu command's `target` payload, like the ⌘B/⌘J listeners.
    useEffect(() => {
        if (!hasDesktopBridge()) return;
        let unlisten: (() => void) | undefined;
        let cancelled = false;
        void import('@tauri-apps/api/event').then(({ listen }) => {
            if (cancelled) return;
            void listen<{ target: string }>('new-chat', (event) => {
                if (event.payload.target !== windowLabel()) return;
                handleNewChatShortcut();
            }).then((un) => {
                if (cancelled) un();
                else unlisten = un;
            });
        });
        return () => {
            cancelled = true;
            unlisten?.();
        };
    }, [handleNewChatShortcut]);

    // Open a project folder via the native dialog (desktop) or a path prompt
    // (browser). Shared by the sidebar's "Open folder…" and the composer's project
    // selector, so the picker logic lives in one place. Operates on the ACTIVE mode's
    // session/engine — Create mode opens into the create_chats domain, Code into
    // code_chats — so a folder picked in Create mode starts a Create chat there.
    const handleOpenFolder = useCallback(async () => {
        const session = activeCode;
        const eng = activeEngine;
        if (hasDesktopBridge()) {
            try {
                const { open } = await import('@tauri-apps/plugin-dialog');
                const picked = await open({ directory: true, multiple: false, title: 'Open project folder' });
                if (typeof picked === 'string') {
                    session.openProject(picked);
                    // Switch the current chat to a new chat within the new project,
                    // so the user lands in a fresh conversation scoped to the folder
                    // they just opened (mirrors the composer's project switch).
                    eng.newChat(picked);
                }
            } catch (err) {
                console.error('Folder picker unavailable', err);
            }
            return;
        }
        const picked = window.prompt('Project folder path');
        if (picked && picked.trim()) {
            const path = picked.trim();
            session.openProject(path);
            eng.newChat(path);
        }
    }, [activeCode, activeEngine]);

    // Switching projects from the composer's bottom-left dropdown: open the folder AND
    // bring the conversation along — newChat rebinds the empty active chat to the new
    // project (so a chat started right after switching lands in the right project), or
    // starts a fresh chat there if the current one already has messages.
    const handleSwitchProject = useCallback(
        (path: string) => {
            activeCode.openProject(path);
            activeEngine.newChat(path);
        },
        [activeCode, activeEngine],
    );

    // Click a file path in a "⚙ read_file — read `path`" tool-line annotation → open
    // it in the right-side editor. The path is relative to the conversation's project,
    // which openChat keeps in sync with the open folder, so openFilePath (confined to
    // the open project root) resolves it correctly. No-op in Create/Remix mode (no editor).
    const handleOpenFileFromChat = useCallback(
        (path: string) => {
            if (effectiveCreateMode || effectiveRemixMode) return;
            // Opening a file means "show me the code": leave a pinned Changes /
            // Plan / Kanban view even when the SAME file is already active.
            if (ideMode) setIdeView(null);
            void code.openFilePath(path);
        },
        [code, effectiveCreateMode, effectiveRemixMode, ideMode],
    );

    const handleOpenSearchResult = useCallback(
        (match: ProjectSearchMatch) => {
            if (!ideMode) return;
            setIdeView(null);
            if (shellRef.current?.classList.contains('code-shell--ide-sidebar-overlay')) setSidebarCollapsed(true);
            const id = ++searchRevealSeqRef.current;
            setSearchRevealRequest({
                id,
                path: match.path,
                lineNumber: match.lineNumber,
                column: match.column,
                endColumn: match.endColumn,
            });
            void code.openFilePath(match.path).catch(() => {
                setSearchRevealRequest((current) => (current?.id === id ? null : current));
            });
        },
        [code, ideMode],
    );
    const handleSearchRevealHandled = useCallback((id: number) => {
        setSearchRevealRequest((current) => (current?.id === id ? null : current));
    }, []);

    // Drag the handle (the left edge of the right drawer) to resize it. The drawer is
    // anchored to the right edge, so its width is measured from there.
    const startResize = useCallback((event: React.MouseEvent) => {
        event.preventDefault();
        const right = shellRef.current?.getBoundingClientRect().right ?? window.innerWidth;
        setResizing(true);
        const onMove = (moveEvent: MouseEvent) => {
            // Cap the drag at the room left for the chat's minimum (after the in-flow
            // sidebar) so the handle can't squeeze the composer into overlap (and stays
            // pinned to the drawer's edge). The drawer is open while this handle is
            // visible, so ask for the drawer-open sidebar width.
            const cap = Math.min(
                MAX_RIGHT_PANEL,
                rightRoomFor(window.innerWidth, sidebarWidthFor(window.innerWidth, true)),
            );
            const raw = right - moveEvent.clientX;
            setRightPanelWidth(Math.min(Math.max(raw, MIN_RIGHT_PANEL), Math.max(MIN_RIGHT_PANEL, cap)));
        };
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
    }, []);

    // Create mode: drag the handle on the chat column's RIGHT edge to resize it.
    // The width is the pointer's distance from the shell's left edge MINUS the
    // in-screen sidebar's width (the sidebar is part of the layout flow in
    // Create mode, so it offsets the chat's start). When the sidebar is hidden,
    // there's no offset. Clamped to [min, max]; double-click resets to default.
    // 🚀 Launch: drag the chat column's right edge. Mirrors startCreateResize —
    // same geometry (pointer x, minus the shell's left edge, minus the in-screen
    // sidebar) and the same clamp — with Launch's own width state.
    const startLaunchResize = useCallback(
        (event: React.MouseEvent) => {
            event.preventDefault();
            const shellRect = shellRef.current?.getBoundingClientRect();
            const shellLeft = shellRect?.left ?? 0;
            // Measure the shell ONCE per drag, not per pointer move: the ceiling
            // depends on it and it cannot change mid-drag, so this keeps the
            // move handler O(1) with no layout read (engine invariant #3 — a
            // getBoundingClientRect per mousemove forces a reflow on every
            // pixel and visibly stutters the terminal reflow behind it).
            const shellW = shellRect?.width ?? window.innerWidth;
            const sidebarVisible = !sidebarCollapsed;
            const sidebarW = sidebarVisible ? LAUNCH_SIDEBAR_W : 0;
            setLaunchResizing(true);
            const onMove = (moveEvent: MouseEvent) => {
                setLaunchChatWidth(
                    clampLaunchChatW(moveEvent.clientX - shellLeft - sidebarW, shellW, sidebarVisible),
                );
            };
            const onUp = () => {
                setLaunchResizing(false);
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
        [sidebarCollapsed],
    );

    const resetLaunchWidth = useCallback(() => setLaunchChatWidth(LAUNCH_DEFAULT_CHAT_W), []);

    // Persist the Launch chat width (debounced by React's own batching — this
    // fires per settled width, not per pointer move, because the state is what
    // changes and the effect only runs on a committed render).
    useEffect(() => {
        try {
            localStorage.setItem(LAUNCH_CHAT_WIDTH_KEY, String(launchChatWidth));
        } catch {
            // non-essential UI state
        }
    }, [launchChatWidth]);

    const startCreateResize = useCallback((event: React.MouseEvent) => {
        event.preventDefault();
        const shellLeft = shellRef.current?.getBoundingClientRect().left ?? 0;
        const sidebarW = createSidebarHidden ? 0 : 300; // matches --code-create-sidebar-w
        setCreateResizing(true);
        const onMove = (moveEvent: MouseEvent) => {
            const raw = moveEvent.clientX - shellLeft - sidebarW;
            setCreateChatWidth(clampCreateChatW(raw));
        };
        const onUp = () => {
            setCreateResizing(false);
            document.removeEventListener('mousemove', onMove);
            document.removeEventListener('mouseup', onUp);
            document.body.style.cursor = '';
            document.body.style.userSelect = '';
        };
        document.addEventListener('mousemove', onMove);
        document.addEventListener('mouseup', onUp);
        document.body.style.cursor = 'col-resize';
        document.body.style.userSelect = 'none';
    }, [createSidebarHidden]);

    // Double-click the Create resize handle to snap back to the default width.
    const resetCreateWidth = useCallback(() => setCreateChatWidth(CREATE_DEFAULT_CHAT_W), []);

    // Create mode: drag the handle on the bottom terminal panel's TOP edge to
    // resize its height. The height is the shell's bottom edge MINUS the pointer's
    // Y position, so dragging UP grows the panel. Clamped to [min, max];
    // double-click resets to the default height.
    const startCreateTermResize = useCallback((event: React.MouseEvent) => {
        event.preventDefault();
        const shellBottom = shellRef.current?.getBoundingClientRect().bottom ?? window.innerHeight;
        setCreateTermResizing(true);
        const onMove = (moveEvent: MouseEvent) => {
            const raw = shellBottom - moveEvent.clientY;
            setCreateTerminalHeight(clampCreateTermH(raw));
        };
        const onUp = () => {
            setCreateTermResizing(false);
            document.removeEventListener('mousemove', onMove);
            document.removeEventListener('mouseup', onUp);
            document.body.style.cursor = '';
            document.body.style.userSelect = '';
        };
        document.addEventListener('mousemove', onMove);
        document.addEventListener('mouseup', onUp);
        document.body.style.cursor = 'row-resize';
        document.body.style.userSelect = 'none';
    }, []);

    // Double-click the terminal resize handle to snap back to the default height.
    const resetCreateTermHeight = useCallback(() => setCreateTerminalHeight(CREATE_DEFAULT_TERM_H), []);

    // IDE view: drag the chat column's LEFT edge to resize it (the width is the
    // shell's right edge minus the pointer X). Clamped to the chat's [min, max].
    const startIdeChatResize = useCallback(
        (event: React.MouseEvent) => {
            event.preventDefault();
            const shellRight = shellRef.current?.getBoundingClientRect().right ?? window.innerWidth;
            setIdeChatResizing(true);
            const onMove = (moveEvent: MouseEvent) => {
                const raw = shellRight - moveEvent.clientX;
                // Store the width the layout can actually show, not an unbounded
                // preference that would crush the Explorer on the next render.
                setIdeChatWidth(ideColumnLayoutFor(window.innerWidth, raw, sidebarCollapsed, false, ideSidebarWidth).chat);
            };
            const onUp = () => {
                setIdeChatResizing(false);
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
        [ideSidebarWidth, sidebarCollapsed],
    );
    const resetIdeChatWidth = useCallback(() => setIdeChatWidth(IDE_CHAT_W), []);

    // IDE view: the Explorer's RIGHT edge is draggable in both its docked and
    // narrow-overlay forms. The same clamp protects the editor/chat floors and
    // the stored preference is reused after a restart.
    const startIdeSidebarResize = useCallback(
        (event: React.MouseEvent) => {
            if (event.button !== 0) return;
            event.preventDefault();
            const shellLeft = shellRef.current?.getBoundingClientRect().left ?? 0;
            setIdeSidebarResizing(true);
            const onMove = (moveEvent: MouseEvent) => {
                setIdeSidebarWidth(clampIdeSidebarW(moveEvent.clientX - shellLeft, window.innerWidth, ideChatHidden));
            };
            const onUp = () => {
                setIdeSidebarResizing(false);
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
        [ideChatHidden],
    );
    const resetIdeSidebarWidth = useCallback(() => setIdeSidebarWidth(IDE_SIDEBAR_W), []);
    const onIdeSidebarResizeKeyDown = useCallback(
        (event: React.KeyboardEvent<HTMLDivElement>) => {
            let next: number | null = null;
            if (event.key === 'ArrowLeft') next = ideSidebarWidth - 16;
            if (event.key === 'ArrowRight') next = ideSidebarWidth + 16;
            if (event.key === 'Home') next = IDE_SIDEBAR_MIN;
            if (event.key === 'End') next = IDE_SIDEBAR_MAX;
            if (next === null) return;
            event.preventDefault();
            setIdeSidebarWidth(clampIdeSidebarW(next, window.innerWidth, ideChatHidden));
        },
        [ideChatHidden, ideSidebarWidth],
    );

    // IDE view: drag the bottom terminal's TOP edge (same mechanics as Create's).
    const startIdeTermResize = useCallback((event: React.MouseEvent) => {
        event.preventDefault();
        const shellBottom = shellRef.current?.getBoundingClientRect().bottom ?? window.innerHeight;
        setIdeTermResizing(true);
        const onMove = (moveEvent: MouseEvent) => {
            setIdeTerminalHeight(clampIdeTermH(shellBottom - moveEvent.clientY));
        };
        const onUp = () => {
            setIdeTermResizing(false);
            document.removeEventListener('mousemove', onMove);
            document.removeEventListener('mouseup', onUp);
            document.body.style.cursor = '';
            document.body.style.userSelect = '';
        };
        document.addEventListener('mousemove', onMove);
        document.addEventListener('mouseup', onUp);
        document.body.style.cursor = 'row-resize';
        document.body.style.userSelect = 'none';
    }, []);
    const resetIdeTermHeight = useCallback(() => setIdeTerminalHeight(IDE_DEFAULT_TERM_H), []);

    // ── Code-mode column sizing: the project sidebar is part of the LAYOUT ─────
    // The owner's rule: the project sidebar must NEVER float over the chat, and the
    // chat must stay centered over the bottom dock even with nothing open on the
    // right. So the sidebar owns a real grid track, and a matching BALANCE track
    // holds the same width open on the right while the drawer is closed — the chat
    // column then spans an area symmetric about the window's center, so its centered
    // content sits exactly over the dock. (This is the "as if something is to the
    // right of it" the owner asked for.) Fullscreen and the Worktrees page own the
    // whole shell, and Create/Launch have their own templates, so all three keep the
    // sidebar out of this calculation.
    const sidebarInFlow =
        !effectiveCreateMode && !launchMode && !fullScreen && !sidebarCollapsed && view === 'chat';
    const sidebarWidth = sidebarInFlow ? sidebarWidthFor(windowWidth, drawerOpen) : 0;
    const balanceWidth = sidebarInFlow ? balanceWidthFor(sidebarWidth, drawerOpen) : 0;

    // The drawer keeps the user's preferred width but never grows past the room left for
    // the chat's minimum (now measured after the in-flow sidebar), so the composer is
    // never squeezed into overlap. Derived (not stored), so widening the window restores
    // the full width.
    const effectiveRightWidth = Math.min(
        rightPanelWidth,
        Math.min(MAX_RIGHT_PANEL, rightRoomFor(windowWidth, sidebarWidth)),
    );

    // The Create-mode chat column width, clamped to its [min, max] range. When
    // the chat is hidden it collapses to 0; when the sidebar is hidden the chat
    // keeps its width (it just starts at the left edge). Passed to CSS as the
    // --code-create-chat-w custom property.
    const createChatW = createChatHidden ? 0 : createChatWidth;

    // ── IDE-mode column sizing ─────────────────────────────────────────────────
    // One allocator owns all three tracks. An open Explorer is either a full-width
    // column or (below the side-by-side minimum) an overlay; it is NEVER crushed
    // to satisfy a large chat preference. The chat absorbs the drag constraint and
    // the editor keeps its floor. Hidden tracks are 0 without changing preferences.
    const ideColumns = ideColumnLayoutFor(windowWidth, ideChatWidth, sidebarCollapsed, ideChatHidden, ideSidebarWidth);
    const ideSidebarW = ideColumns.sidebar;
    const effectiveIdeChatW = ideColumns.chat;

    // 🚀 The Launch chat column keeps the user's preferred width but never grows
    // past the room left for the terminal section's floor. Derived (not stored)
    // for the same reason as effectiveRightWidth above: shrinking the window
    // narrows the chat, and widening it back restores the width the user chose.
    const effectiveLaunchChatW = Math.min(
        launchChatWidth,
        launchMaxChatW(windowWidth, !sidebarCollapsed),
    );

    return (
        <div
            ref={shellRef}
            className={`code-shell ${
                // 🔴 Code-mode layout classes are gated to Code mode ONLY. They
                // describe Code's "in-flow sidebar + centered chat + right drawer"
                // shell and must NEVER leak into Create mode, where the shell is a
                // different 3-column grid (in-screen sidebar | chat | preview). Letting
                // them bleed across caused the chat to render BEHIND the sidebar
                // (--sidebar-collapsed hid the in-screen sidebar), the wrong grid
                // (--fullscreen / --right-open override the Create grid template), and
                // stray borders. Create mode owns its own --create-* classes below.
                !effectiveCreateMode && !launchMode && sidebarCollapsed ? 'code-shell--sidebar-collapsed' : ''
            } ${!effectiveCreateMode && !launchMode && !ideMode && drawerOpen ? 'code-shell--right-open' : ''} ${
                !effectiveCreateMode && !launchMode && !ideMode && fullScreen && !effectiveRemixMode ? 'code-shell--fullscreen' : ''
            } ${!effectiveCreateMode && !launchMode && !ideMode && resizing ? 'code-shell--resizing' : ''} ${
                view === 'worktrees' ? 'code-shell--worktrees' : ''
            } ${effectiveCreateMode ? 'code-shell--create' : ''} ${
                effectiveCreateMode && createSidebarHidden ? 'code-shell--create-sidebar-hidden' : ''
            } ${effectiveCreateMode && createChatHidden ? 'code-shell--create-chat-hidden' : ''} ${
                effectiveCreateMode && createPreviewFullscreen ? 'code-shell--create-preview-fullscreen' : ''
            } ${effectiveCreateMode && createResizing ? 'code-shell--create-resizing' : ''} ${
                effectiveCreateMode && createTerminalOpen ? 'code-shell--create-terminal-open' : ''
            } ${effectiveCreateMode && createTermResizing ? 'code-shell--create-terminal-resizing' : ''} ${
                // Suspends the shell's grid-column transition for exactly the mode
                // switch render so Create (and Code) land instantly instead of
                // animating in from the left. Set in handleToggleCreateMode and
                // cleared on the next rAF — see the comment there.
                modeSwitching ? 'code-shell--mode-switching' : ''
            } ${launchMode ? 'code-shell--launch' : ''} ${
                launchMode && sidebarCollapsed ? 'code-shell--launch-sidebar-hidden' : ''
            } ${launchMode && launchResizing ? 'code-shell--launch-resizing' : ''} ${
                // IDE view (plain Code only). The Agent view's layout classes are
                // gated off below so the two templates never mix.
                ideMode ? 'code-shell--ide' : ''
            } ${ideMode && ideTerminalOpen ? 'code-shell--ide-terminal-open' : ''} ${
                ideMode && ideTermResizing ? 'code-shell--ide-term-resizing' : ''
            } ${ideMode && ideChatResizing ? 'code-shell--ide-chat-resizing' : ''} ${
                ideMode && ideSidebarResizing ? 'code-shell--ide-sidebar-resizing' : ''
            } ${ideMode && ideChatHidden ? 'code-shell--ide-chat-hidden' : ''} ${
                ideMode && sidebarCollapsed ? 'code-shell--ide-sidebar-collapsed' : ''} ${
                ideMode && ideColumns.sidebarOverlay ? 'code-shell--ide-sidebar-overlay' : ''}`}
            style={
                {
                    '--code-right-panel-w': `${effectiveRightWidth}px`,
                    // The in-flow project sidebar and its mirror on the right (see
                    // sidebarWidth above). Both are 0 outside Code mode, where the
                    // shell's own template doesn't read them.
                    '--code-sidebar-w': `${ideMode ? ideSidebarW : sidebarWidth}px`,
                    '--code-balance-w': ideMode ? '0px' : `${balanceWidth}px`,
                    '--code-create-chat-w': `${createChatW}px`,
                    '--code-launch-chat-w': `${effectiveLaunchChatW}px`,
                    '--code-ide-chat-w': `${effectiveIdeChatW}px`,
                    '--code-ide-sidebar-w': `${ideColumns.sidebarWidth}px`,
                    '--code-ide-term-h': `${ideTerminalHeight}px`,
                } as React.CSSProperties
            }
        >
            <div className="window-controls" data-tauri-drag-region>
                {effectiveCreateMode ? (
                    <>
                        {/* Create mode: the two independent toggles — hide/show the
                            project section (left sidebar) and hide/show the chat column.
                            Mirrors the old CreateSection's two top-left window-controls.
                            When a section is visible its button is "active" (lit). */}
                        <button
                            className={`win-btn ${!createSidebarHidden ? 'win-btn--active' : ''}`}
                            type="button"
                            aria-label={createSidebarHidden ? 'Show projects' : 'Hide projects'}
                            title={createSidebarHidden ? 'Show projects' : 'Hide projects'}
                            onClick={() => setCreateSidebarHidden((value) => !value)}
                        >
                            <SidebarIcon />
                        </button>
                        <button
                            className={`win-btn ${!createChatHidden ? 'win-btn--active' : ''}`}
                            type="button"
                            aria-label={createChatHidden ? 'Show chat' : 'Hide chat'}
                            title={createChatHidden ? 'Show chat' : 'Hide chat'}
                            onClick={() => setCreateChatHidden((value) => !value)}
                        >
                            <CreateChatIcon />
                        </button>
                    </>
                ) : (
                    <>
                        <button
                            className="win-btn"
                            type="button"
                            aria-label={sidebarCollapsed ? 'Show files' : 'Hide files'}
                            title={sidebarCollapsed ? 'Show files' : 'Hide files'}
                            onClick={() => setSidebarCollapsed((value) => !value)}
                        >
                            <SidebarIcon />
                        </button>
                        {/* ── Agent | IDE ── The Code view's layout, right beside the
                            sidebar toggle (owner's placement). Agent = the chat-first
                            layout the section has always had; IDE = editor-first
                            (Explorer | editor tabs | chat, terminal below). Persisted
                            in useCodeSession, Code view only (Create/Remix/Launch
                            keep their own layouts whichever is chosen). */}
                        {!launchMode && (
                            <div className="code-layout-toggle" role="tablist" aria-label="Code layout">
                                <button
                                    type="button"
                                    role="tab"
                                    aria-selected={!ideMode}
                                    className={`code-layout-toggle-btn ${!ideMode ? 'active' : ''}`}
                                    onClick={() => code.setLayoutMode('agent')}
                                    title="Agent view — the chat in the middle, files in a side panel"
                                >
                                    Agent
                                </button>
                                <span className="code-layout-toggle-separator" aria-hidden="true">|</span>
                                <button
                                    type="button"
                                    role="tab"
                                    aria-selected={ideMode}
                                    className={`code-layout-toggle-btn ${ideMode ? 'active' : ''}`}
                                    onClick={() => code.setLayoutMode('ide')}
                                    title="IDE view — files and editor tabs in the middle, chat on the right"
                                >
                                    IDE
                                </button>
                            </div>
                        )}
                        {ideMode && (
                            <IdeProjectSelector
                                projectRoot={activeCode.projectRoot}
                                workingRoot={activeCode.workingRoot}
                                branch={activeCode.gitBranch}
                                recentProjects={activeCode.recentProjects}
                                onOpenProject={handleSwitchProject}
                                onOpenFolder={handleOpenFolder}
                                onCreateNewProject={() => {
                                    resetNewProjectForm();
                                    setNewProjectOpen(true);
                                }}
                                onOpenWorktrees={() => setView('worktrees')}
                            />
                        )}
                        {!ideMode && sidebarCollapsed && (
                            <button
                                className="win-btn"
                                type="button"
                                aria-label="New chat"
                                title="New chat"
                                onClick={() => activeEngine.newChat()}
                            >
                                <ComposeIcon />
                            </button>
                        )}
                    </>
                )}
            </div>

            {/* Pinned to the shell's top-right corner (mirrors window-controls on the
                left) so the editor-panel toggle stays in the corner whether the drawer
                is open or closed — not anchored to the chat pane, which narrows when the
                drawer opens. In Create mode the IDE drawer is replaced by the live
                preview, so the New-task popover + editor-panel toggle are hidden and a
                Publish button + preview actions take their place. */}
            <div className="code-window-controls-right" data-tauri-drag-region>
                {effectiveCreateMode ? (
                    <>
                        <button
                            type="button"
                            className="code-rightpanel-toggle code-create-refresh-btn"
                            title="Refresh preview"
                            aria-label="Refresh preview"
                            disabled={!createProjectRoot}
                            onClick={handleRefreshPreview}
                        >
                            <RefreshIcon spinning={createPreviewRefreshing} />
                        </button>
                        <button
                            type="button"
                            className="create-publish code-create-publish"
                            disabled={!createProjectRoot || createPublishing}
                            onClick={() => void handleCreatePublish()}
                            title="Package this app into a .aip and install it in your dock"
                        >
                            {createPublishing ? 'Publishing…' : 'Publish'}
                        </button>
                        <button
                            type="button"
                            className="create-publish code-create-publish code-create-store-publish"
                            disabled={!createProjectRoot || createStoreOpening}
                            onClick={() => void handleCreateStorePublish()}
                            title="Submit this app to the ChatOSS App Store — the review runs first and its usage is charged to your account; on approval it is listed for every user (requires a public GitHub repo hosting the app)"
                        >
                            {createStoreOpening ? 'Opening…' : 'Publish to Store'}
                        </button>
                        <button
                            type="button"
                            className="code-rightpanel-toggle is-open"
                            title="Full screen preview"
                            aria-label="Full screen preview"
                            onClick={() => setCreatePreviewFullscreen(true)}
                        >
                            <PanelIcon open={true} />
                        </button>
                    </>
                ) : effectiveRemixMode ? (
                    /* Remix: the workspace panel IS the right column, and it is
                       always visible — there is nothing to toggle, and the
                       editor-panel/New-task controls belong to the Code session,
                       not this one. Render nothing (the corner stays a drag region). */
                    null
                ) : launchMode ? (
                    /* 🚀 Launch: the terminals panel IS the right column, so the
                       editor-drawer toggle has nothing to toggle — showing it would
                       be a control that silently does nothing (the launch shell
                       ignores rightOpen entirely). "New task" stays: spinning work
                       off into a fresh chat is just as useful here. The layout
                       switcher lives in the panel's own header, next to what it
                       affects. */
                    <NewTaskPopover
                        currentProjectRoot={code.projectRoot}
                        recentProjects={code.recentProjects}
                        boards={engine.boards}
                        onCreate={(title, description, projectRoot, boardId, worktree) =>
                            engine.proposeTask(title, description, projectRoot, boardId, worktree, true)
                        }
                    />
                ) : (
                    <>
                        {/* IDE view: the chat column is on the RIGHT, so its toggle
                            lives with the right-hand icon cluster (immediately left of
                            New task / Terminal / Changes / Kanban) instead of beside
                            the traffic lights. Agent view never renders this button. */}
                        {ideMode && (
                            <button
                                className={`code-tool-btn code-chat-toggle ${!ideChatHidden ? 'is-active' : ''}`}
                                type="button"
                                aria-label={ideChatHidden ? 'Show chat' : 'Hide chat'}
                                aria-pressed={!ideChatHidden}
                                title={ideChatHidden ? 'Show chat' : 'Hide chat'}
                                onClick={() => setIdeChatHidden((value) => !value)}
                            >
                                <CreateChatIcon />
                            </button>
                        )}
                        {/* Claude-desktop-style corner: "+ New task", then one icon per
                            right-side view. The icons replace the single editor-panel
                            toggle that used to live here — clicking an icon opens its
                            view in the right panel, and clicking the icon of the view
                            that is already open closes the panel again (the same
                            toggle the ⌘J / ⇧⌘D / ⇧⌘F shortcuts drive). Hide the
                            "New task" trigger while the drawer is open: the icons need
                            that corner and the trigger would overlap the drawer's
                            top menu. */}
                        {!rightOpen && (
                            <NewTaskPopover
                                currentProjectRoot={code.projectRoot}
                                recentProjects={code.recentProjects}
                                boards={engine.boards}
                                // The user-authored "+ New task" path navigates (jumps you into
                                // the fresh chat on Start); agent-proposed propose_task chips
                                // run in the background without navigating.
                                onCreate={(title, description, projectRoot, boardId, worktree) =>
                                    engine.proposeTask(title, description, projectRoot, boardId, worktree, true)
                                }
                            />
                        )}
                        <CodeToolbar
                            activeTab={code.tab}
                            panelOpen={ideMode ? ideTerminalOpen : rightOpen}
                            ideMode={ideMode}
                            ideState={{
                                terminal: ideTerminalOpen,
                                changes: ideView === 'changes',
                                kanban: ideView === 'kanban',
                                sidebar: !sidebarCollapsed,
                            }}
                            changedCount={gitStatus.entries.length}
                            dirtyFile={
                                ideMode
                                    ? code.unviewed.length > 0
                                    : Boolean(code.openFile?.dirty) || code.unviewed.length > 0
                            }
                            onToggle={togglePanel}
                        />
                    </>
                )}
            </div>

            {/* Full-screen exit button — only visible in full-screen mode because the
                work-area fullscreen toggle is hidden by the expanded overlay. */}
            {fullScreen && (
                <button
                    type="button"
                    className="code-fullscreen-exit-corner"
                    onClick={code.exitFullScreen}
                    title="Exit full screen"
                    aria-label="Exit full screen"
                >
                    <svg width="15" height="15" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                        <rect x="1.75" y="2.75" width="12.5" height="10.5" rx="1.5" stroke="currentColor" strokeWidth="1.3" />
                        <path d="M5 11h3M5 8v3" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
                        <path d="M11 5H8m3 0V8" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
                    </svg>
                </button>
            )}

            {/* ⏳ Background work — in-flight `run_command` background processes, pinned
                to the top-right corner ABOVE the orchestrator card (the owner's rule).
                Without this a multi-minute background command left the chat looking dead:
                the registry lived in a ref, so nothing on screen could react to it.
                Rendered for the ACTIVE engine (so it works in Create mode too, like the
                task chips) and only when there is something to show — bgTaskCount is the
                same pure predicate the container itself renders from. Hidden while the
                right drawer is open, exactly like the chips + the orchestrator bar: the
                drawer owns this corner and its Terminal tab is what the card covered.
                Rendered BEFORE the OrchestratorBar so DOM order matches the visual
                stack; the offsets keep them apart geometrically and z-index 27 > 26
                settles any lagging frame. */}
            {view === 'chat' && !fullScreen && !ideMode && bgTaskCount > 0 && !rightOpen && (
                <BackgroundTasksBar
                    tasks={activeEngine.backgroundTasks}
                    conversationId={activeEngine.activeConversationId}
                    top={bgTasksTop}
                    onRefresh={activeEngine.refreshBackgroundTask}
                    onStop={activeEngine.stopBackgroundTask}
                    containerRef={bgTasksRef}
                />
            )}

            {/* 🎼 Orchestrate mode: the orchestrator + its sub-agents, pinned to the
                shell's top-right corner (beside the editor-panel toggle) so it stays out
                of the chat column. Only renders for an Orchestrate-mode conversation on
                the chat view; clicking a sub-agent node opens its live transcript in the
                right drawer (engine.selectedSubagentId). Hidden in Create mode. */}
            {!effectiveCreateMode && !ideMode && view === 'chat' && engine.mode === 'orchestrate' && engine.activeConversation && !rightOpen && (
                <OrchestratorBar
                    engine={engine}
                    orchestratorId={engine.activeConversation.id}
                    model={engine.modelName}
                    topOffset={orchTopOffset}
                />
            )}

            {/* Agent-proposed follow-up tasks: dismissible chips in the top-right corner
                (mirrors the Claude desktop task chips). "Start" spins one off into a new
                Code chat seeded with its description. Rendered in BOTH Code and Create
                mode — the chips read the ACTIVE engine (the Create-domain engine in
                Create mode), so a propose_task call surfaces its chip whichever mode the
                agent runs in. (The OrchestratorBar above is Code-only by design —
                sub-agents don't run in Create — but a follow-up task is mode-agnostic.)
                Hidden while the right drawer is open — the drawer owns this corner
                (its Terminal tab is exactly what the chips used to cover), matching
                the '+ New task' trigger beside them. The chip height collapses with
                them, so the background bar reclaims the top slot. */}
            {activeEngine.proposedTasks.length > 0 && !ideMode && !rightOpen && (
                <div className="code-task-chips" ref={taskChipsRef} role="region" aria-label="Suggested tasks">
                    {activeEngine.proposedTasks.map((task) => (
                        <TaskChip
                            key={task.id}
                            task={task}
                            models={chipModels}
                            onStart={() => activeEngine.startProposedTask(task.id)}
                            onDismiss={() => activeEngine.dismissProposedTask(task.id)}
                            onUpdate={(patch) => activeEngine.updateProposedTask(task.id, patch)}
                        />
                    ))}
                </div>
            )}

            <CodeSidebar
                code={activeCode}
                engine={activeEngine}
                domain={activeDomain}
                // 🔧 Remix hides the folder/project/worktree actions: a remix chat
                // must stay on its app's remix workspace (the panel's Pull, Apply,
                // and PR act on that workspace — "Open folder…" or a scaffolded
                // project let the agent edit one folder while the buttons acted on
                // another). Remix chats are listed under their APP's name.
                onOpenFolder={effectiveRemixMode ? undefined : handleOpenFolder}
                onOpenWorktrees={effectiveRemixMode ? undefined : () => setView('worktrees')}
                isCreate={effectiveCreateMode}
                projectLabel={effectiveRemixMode ? remixProjectLabel : undefined}
                // Offer the create action in Code and Create — in Code mode the
                // button is labelled "New folder" and creates a PLAIN new folder
                // (no template files) to hold any kind of project; in Create
                // mode it's "Create new project" and scaffolds the .aip app
                // template. The same modal + handler power both, branching on
                // the mode via planNewProject.
                onCreateNewProject={
                    effectiveRemixMode
                        ? undefined
                        : () => {
                              resetNewProjectForm();
                              setNewProjectOpen(true);
                          }
                }
                // The three-tab Code | Create | Remix toggle. Create/Remix each
                // appear only when the host wired their bundle; onSelectView is
                // idempotent for the active tab.
                view={effectiveView}
                viewAvailable={{ create: canCreate, remix: canRemix }}
                onSelectView={handleSelectView}
                // Create-mode bottom terminal toggle: the sidebar's bottom-left
                // terminal icon calls the same handler ⌘J uses, and reflects the
                // open/closed state so the icon shows "active" while it's visible.
                onToggleTerminal={effectiveCreateMode ? handleToggleTerminal : undefined}
                createTerminalOpen={effectiveCreateMode ? createTerminalOpen : undefined}
                // IDE view: the Explorer owns the sidebar; project/workspace
                // actions live in the shared title-bar selector.
                ide={ideMode}
                decorations={ideMode ? ideDecorations : undefined}
                openPaths={ideMode ? code.openTabs.map((tab) => tab.path) : undefined}
                onOpenSearchResult={ideMode ? handleOpenSearchResult : undefined}
                gitStatus={ideMode ? gitStatus.entries : undefined}
                isRepo={ideMode ? gitStatus.isRepo : undefined}
                onRefreshGitStatus={ideMode ? () => void refreshGitStatus(true) : undefined}
                onFilePicked={() => {
                    setIdeView(null);
                    // At narrow widths the Explorer is an overlay; after choosing a
                    // file, dismiss it so the destination is actually visible.
                    if (ideColumns.sidebarOverlay) setSidebarCollapsed(true);
                }}
                orchestrator={
                    effectiveCreateMode &&
                    activeEngine.mode === 'orchestrate' &&
                    activeEngine.activeConversation
                        ? { orchestratorId: activeEngine.activeConversation.id, model: activeEngine.modelName }
                        : undefined
                }
            />

            {/* The chat pane is ALWAYS MOUNTED so a live agent run is never torn
                down by a view switch — the agent keeps streaming in the background
                while the Worktrees page is visible on top, AND while the user swaps
                between the Code, Create, and Remix tabs. CRITICAL: this
                <CodeChatPane> has NO `key` prop (and must NEVER get one keyed on
                effectiveView or the active engine). A key like
                key={effectiveView} would remount the pane on every tab switch,
                unmounting the chat the running turn belongs to and killing that
                turn — reintroducing the exact bug the always-clickable toggle
                relies on being able to avoid. The pane simply receives the
                now-active engine's props on re-render; a run on the other engines
                keeps streaming at the app root (App.tsx) regardless of which is
                displayed, and switching back shows it intact.
                CSS hides this pane when the worktrees view is active. In Create
                mode it uses the Create engine/session + isCreate (the Create
                welcome copy) and sits in the middle column (grid-column 2) at the
                resizable --code-create-chat-w width; in Remix mode the remix
                engine/session and the standard Code position (with the workspace
                panel in the always-open drawer). */}
            <div
                className={`code-chat-pane-wrapper ${view === 'worktrees' ? 'code-chat-pane-wrapper--hidden' : ''} ${
                    effectiveCreateMode ? 'code-chat-pane-wrapper--create' : ''
                } ${effectiveCreateMode && createChatHidden ? 'code-chat-pane-wrapper--create-hidden' : ''} ${
                    launchMode ? 'code-chat-pane-wrapper--launch' : ''
                } ${ideMode ? 'code-chat-pane-wrapper--ide' : ''} ${ideMode && ideChatHidden ? 'code-chat-pane-wrapper--ide-hidden' : ''}`}
                aria-hidden={view === 'worktrees'}
            >
                {ideMode && (
                    <IdeChatList
                        conversations={ideChats}
                        activeId={activeEngine.activeConversationId}
                        statusOf={ideChatStatus}
                        onOpen={(conversation) => {
                            activeEngine.setActiveConversationId(conversation.id);
                            // Follow the conversation's project, exactly like the
                            // Agent sidebar's row click (the Explorer re-roots).
                            if (conversation.projectRoot && conversation.projectRoot !== activeCode.projectRoot) {
                                handleSwitchProject(conversation.projectRoot);
                            }
                        }}
                        projectLabel={activeCode.projectRoot ? baseName(activeCode.projectRoot) : null}
                        onNewChat={() => activeEngine.newChat()}
                    />
                )}
                <CodeChatPane
                    ref={chatPaneRef}
                    chat={activeChat}
                    engine={activeEngine}
                    projectName={
                        effectiveRemixMode
                            ? (remixWorkspace?.active?.appName ?? null)
                            : activeCode.projectRoot
                              ? baseName(activeCode.projectRoot)
                              : null
                    }
                    projectRoot={activeCode.projectRoot}
                    recentProjects={activeCode.recentProjects}
                    onOpenProject={handleSwitchProject}
                    onOpenFolder={handleOpenFolder}
                    sidebarCollapsed={effectiveCreateMode ? createSidebarHidden : sidebarCollapsed}
                    // Launch's right column is always present (like Create's
                    // preview and Remix's workspace panel), so the pane must not
                    // reserve space for the floating corner cluster — it floats
                    // over the right column, not the chat.
                    rightPanelOpen={effectiveCreateMode || effectiveRemixMode || launchMode || ideMode ? true : rightOpen}
                    windowWidth={windowWidth}
                    isCreate={effectiveCreateMode}
                    remix={
                        effectiveRemixMode
                            ? { appName: remixWorkspace?.active?.appName ?? null, previewSide: remixWorkspace?.active ? 'right' : null }
                            : null
                    }
                    onOpenPlanPanel={() => {
                        // Create, Remix, and Launch don't render the editor drawer
                        // the plan panel lives in, so there is nothing to open.
                        if (effectiveCreateMode || effectiveRemixMode || launchMode) return;
                        if (ideMode) {
                            setIdeView('plan');
                            return;
                        }
                        code.setTab('plan');
                        setRightOpen(true);
                    }}
                    onOpenFile={handleOpenFileFromChat}
                    noModels={noModels}
                    paidCloudUser={paidCloudUser}
                />
            </div>

            {view === 'worktrees' && (
                <WorktreesPage
                    engine={activeEngine}
                    recentProjects={activeCode.recentProjects}
                    projectRoot={activeCode.projectRoot}
                    onClose={() => setView('chat')}
                />
            )}

            {/* The Code-mode resize handle (the left edge of the right drawer).
                Create mode has its own handle on the chat column's right edge.
                IDE mode has its own on the chat column's LEFT edge (below). */}
            {!effectiveCreateMode && !ideMode && (
                <div
                    className={`code-pane-resize ${resizing ? 'dragging' : ''}`}
                    role="separator"
                    aria-orientation="vertical"
                    aria-label="Resize editor panel"
                    title="Drag to resize the editor panel"
                    onMouseDown={startResize}
                />
            )}

            {/* ── IDE view ─────────────────────────────────────────────────────────
                The editor column (file tabs over Monaco, with Changes / Plan /
                Kanban pinned at the strip's end) and, under it, the chat column's
                resize handle. The editor is the flexible middle track; the chat
                sits in the right track at --code-ide-chat-w. */}
            {ideMode && (
                <IdeEditor
                    code={code}
                    engine={engine}
                    kanban={kanban}
                    gitStatus={gitStatus.entries}
                    isRepo={gitStatus.isRepo}
                    decorations={ideDecorations}
                    // One controlled view state, shared by the toolbar icons, the
                    // strip's own buttons and ⇧⌘D — so every control toggles.
                    view={ideView}
                    onViewChange={setIdeView}
                    onRevisePlan={() => chatPaneRef.current?.focusComposer()}
                    searchReveal={searchRevealRequest}
                    onSearchRevealHandled={handleSearchRevealHandled}
                />
            )}
            {ideMode && !sidebarCollapsed && (
                <div
                    className={`code-ide-sidebar-resize ${ideSidebarResizing ? 'dragging' : ''}`}
                    role="separator"
                    tabIndex={0}
                    aria-orientation="vertical"
                    aria-label="Resize Explorer sidebar"
                    aria-valuemin={IDE_SIDEBAR_MIN}
                    aria-valuemax={clampIdeSidebarW(IDE_SIDEBAR_MAX, windowWidth, ideChatHidden)}
                    aria-valuenow={Math.round(ideColumns.sidebarWidth)}
                    title="Drag to resize Explorer · double-click to reset · arrow keys adjust"
                    onMouseDown={startIdeSidebarResize}
                    onDoubleClick={resetIdeSidebarWidth}
                    onKeyDown={onIdeSidebarResizeKeyDown}
                />
            )}
            {ideMode && !ideChatHidden && (
                <div
                    className={`code-ide-resize ${ideChatResizing ? 'dragging' : ''}`}
                    role="separator"
                    aria-orientation="vertical"
                    aria-label="Resize chat panel"
                    title="Drag to resize the chat panel · double-click to reset"
                    onMouseDown={startIdeChatResize}
                    onDoubleClick={resetIdeChatWidth}
                />
            )}

            {/* Create mode: the resize handle on the chat column's RIGHT edge.
                Drag to widen/narrow the chat (clamped to [min, max]); double-click
                resets to the default width. Hidden when the chat is hidden (nothing
                to resize) or in fullscreen preview. A full-viewport shield sits
                above the preview iframe while dragging so the native webview can't
                swallow the mouse events (same fix the old CreateSection used). */}
            {effectiveCreateMode && !createChatHidden && !createPreviewFullscreen && (
                <div
                    className={`code-create-resize ${createResizing ? 'dragging' : ''}`}
                    role="separator"
                    aria-orientation="vertical"
                    aria-label="Resize chat panel"
                    title="Drag to resize the chat panel · double-click to reset"
                    onMouseDown={startCreateResize}
                    onDoubleClick={resetCreateWidth}
                />
            )}
            {effectiveCreateMode && createResizing && (
                <div className="code-create-resize-shield" aria-hidden="true" />
            )}

            {effectiveCreateMode ? (
                <section
                    className={`create-canvas code-create-canvas ${
                        createPreviewFullscreen ? 'code-create-canvas--fullscreen' : ''
                    }`}
                >
                    {createNotice && (
                        <div className="create-notice" onClick={() => setCreateNotice(null)}>
                            {createNotice}
                        </div>
                    )}
                    <CreatePreview
                        folderPath={createProjectRoot}
                        reloadKey={createReloadKey}
                        onFullscreen={createPreviewFullscreen ? undefined : () => setCreatePreviewFullscreen(true)}
                    />
                    {/* Fullscreen-preview EXIT control — a clear, top-right button so
                        the user can leave the full-preview state. Mirrors the old
                        CreateSection's exit button, but as a corner control instead
                        of a bar overlay. */}
                    {createPreviewFullscreen && (
                        <button
                            type="button"
                            className="code-create-fullscreen-exit"
                            onClick={() => setCreatePreviewFullscreen(false)}
                            title="Exit full screen preview"
                            aria-label="Exit full screen preview"
                        >
                            <svg width="15" height="15" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                                <rect x="1.75" y="2.75" width="12.5" height="10.5" rx="1.5" stroke="currentColor" strokeWidth="1.3" />
                                <path d="M5 11h3M5 8v3" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
                                <path d="M11 5H8m3 0V8" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
                            </svg>
                            Exit
                        </button>
                    )}
                </section>
            ) : effectiveRemixMode && remixWorkspace ? (
                /* Remix: the drawer is the workspace panel (app picker + the
                   pull/apply/PR actions + status). The remix AGENT chat lives in
                   the center column (the always-mounted CodeChatPane above),
                   exactly like Code/Create. */
                <RemixPanel controller={remixWorkspace} engine={remixEngine ?? null} onOpenApps={onOpenApps} />
            ) : launchMode && launch ? (
                // 🚀 Launch replaces the file-tree/editor drawer with the terminals
                // panel. WorkArea is genuinely unmounted here rather than hidden —
                // unlike Code's drawer, which collapses to width 0 to keep its PTY
                // alive, WorkArea holds no state a Launch session needs, and each
                // terminal's own xterm lives in the runtime at the app root, so
                // nothing is torn down by this swap.
                <LaunchPanel
                    launch={launch}
                    conversationId={engine.activeConversation?.id ?? null}
                    view={launchView}
                    onViewChange={setLaunchView}
                />
            ) : ideMode ? (
                // IDE view: the editor column is already rendered above (it must
                // come BEFORE the chat wrapper in DOM order? No — grid placement is
                // by CSS column, not order). Nothing else for this branch: the
                // drawer's WorkArea is not mounted, so no PTY host exists here —
                // the IDE's own terminal host is rendered at the bottom instead.
                null
            ) : (
                <WorkArea code={code} engine={engine} kanban={kanban} onRevisePlan={() => chatPaneRef.current?.focusComposer()} />
            )}

            {/* 🚀 Launch: the chat column's right-edge resize handle. Same control
                as Create's — drag to resize, double-click to reset. The shield
                below it covers the terminals while dragging so an xterm cannot
                swallow the mouse events mid-drag. */}
            {launchMode && (
                <div
                    className={`code-launch-resize ${launchResizing ? 'dragging' : ''}`}
                    role="separator"
                    aria-orientation="vertical"
                    aria-label="Resize chat panel"
                    title="Drag to resize the chat panel · double-click to reset"
                    onMouseDown={startLaunchResize}
                    onDoubleClick={resetLaunchWidth}
                />
            )}
            {launchMode && launchResizing && <div className="code-create-resize-shield" aria-hidden="true" />}

            {/* ── IDE view: the bottom-docked terminal ─────────────────────────────
                ⌘J toggles it. Same live xterm as the Agent view's drawer (the
                session's attachTerminal re-parents it into this host), keyed by
                projectRoot so the view remounts in step with the session's own
                kill-old/spawn-new. The host stays mounted while the IDE is showing
                so the PTY survives tab switches and layout toggles; the section's
                display:none when closed keeps it measurable the instant it opens. */}
            {ideMode && (
                <section
                    className={`code-ide-terminal ${ideTerminalOpen ? 'is-open' : ''} ${ideTermResizing ? 'resizing' : ''}`}
                    aria-hidden={!ideTerminalOpen}
                >
                    {ideTerminalOpen && (
                        <div
                            className="code-ide-terminal-resize"
                            role="separator"
                            aria-orientation="horizontal"
                            aria-label="Resize terminal panel"
                            title="Drag to resize the terminal · double-click to reset"
                            onMouseDown={startIdeTermResize}
                            onDoubleClick={resetIdeTermHeight}
                        />
                    )}
                    {ideTerminalOpen && (
                        <div className="code-ide-terminal-header">
                            <span className="code-ide-terminal-label">Terminal</span>
                            <div className="code-ide-terminal-actions">
                                <button
                                    type="button"
                                    className="btn-small"
                                    onClick={() => {
                                        code.fitTerminal();
                                        code.focusTerminal();
                                    }}
                                    title="Focus the terminal"
                                >
                                    Focus
                                </button>
                                <button
                                    type="button"
                                    className="code-ide-terminal-close"
                                    onClick={() => setIdeTerminalOpen(false)}
                                    title="Close terminal (⌘J)"
                                    aria-label="Close terminal"
                                >
                                    <svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                                        <path d="M4 4l8 8M12 4l-8 8" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
                                    </svg>
                                </button>
                            </div>
                        </div>
                    )}
                    <div className="code-terminal-host code-ide-terminal-host">
                        <Terminal
                            key={code.projectRoot ?? 'no-project'}
                            visible={ideTerminalOpen}
                            ready={code.terminalReady}
                            attach={code.attachTerminal}
                            onFit={code.fitTerminal}
                            onFocus={code.focusTerminal}
                        />
                    </div>
                </section>
            )}

            {/* IDE view: "the agent edited N files" — a quiet toast over the editor
                column's top-right, with Review opening the Changes view. Auto-hides. */}
            {ideMode && agentToast && ideView !== 'changes' && (
                <div className="code-ide-toast" role="status" key={agentToast.key}>
                    <span>
                        Edited {agentToast.count} {agentToast.count === 1 ? 'file' : 'files'}
                    </span>
                    <button type="button" className="btn-small" onClick={() => setIdeView('changes')}>
                        Review
                    </button>
                    <button type="button" className="code-ide-toast-close" aria-label="Dismiss" onClick={() => setAgentToast(null)}>
                        ×
                    </button>
                </div>
            )}

            {/* Create mode: the bottom-docked terminal panel. Appears from the
                BOTTOM of the screen (not the left/right drawer Code uses) — the
                preview/chat sit above it in grid row 1, the terminal spans all
                columns in grid row 2. Reuses the SAME Terminal component + the
                createSession's own PTY infrastructure (its own useCodeSession
                instance with attachTerminal/fitTerminal/focusTerminal/terminalReady,
                keyed on its own projectRoot), so the shell survives mode/view
                switches exactly like Code's. Hidden during fullscreen preview (the
                preview overlay covers everything) and the worktrees view. The
                terminal VIEW stays mounted while open so the live PTY shell is never
                destroyed on a project switch — keying by the open folder remounts it
                in step with useCodeSession's own kill-old/spawn-new. */}
            {effectiveCreateMode && createCode && !createPreviewFullscreen && view === 'chat' && (
                <section
                    className={`code-create-terminal ${createTerminalOpen ? 'is-open' : ''} ${createTermResizing ? 'resizing' : ''}`}
                    style={{ '--code-create-term-h': `${createTerminalHeight}px` } as React.CSSProperties}
                    aria-hidden={!createTerminalOpen}
                >
                    {/* The drag handle on the panel's TOP edge — drag up to grow. */}
                    {createTerminalOpen && (
                        <div
                            className="code-create-terminal-resize"
                            role="separator"
                            aria-orientation="horizontal"
                            aria-label="Resize terminal panel"
                            title="Drag to resize the terminal · double-click to reset"
                            onMouseDown={startCreateTermResize}
                            onDoubleClick={resetCreateTermHeight}
                        />
                    )}
                    {/* Terminal header: a label + a close button. */}
                    {createTerminalOpen && (
                        <div className="code-create-terminal-header">
                            <span className="code-create-terminal-label">Terminal</span>
                            <button
                                type="button"
                                className="code-create-terminal-close"
                                onClick={() => setCreateTerminalOpen(false)}
                                title="Close terminal (⌘J)"
                                aria-label="Close terminal"
                            >
                                <svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                                    <path d="M4 4l8 8M12 4l-8 8" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
                                </svg>
                            </button>
                        </div>
                    )}
                    {/* The terminal host — always a block so it's measurable the
                        instant the section becomes visible. The section's
                        display:none (when closed) hides it; the xterm re-fits on
                        the visible flip via Terminal's useLayoutEffect. */}
                    <div className="code-terminal-host">
                        <Terminal
                            key={createCode.projectRoot ?? 'no-create-project'}
                            visible={createTerminalOpen}
                            ready={createCode.terminalReady}
                            attach={createCode.attachTerminal}
                            onFit={createCode.fitTerminal}
                            onFocus={createCode.focusTerminal}
                        />
                    </div>
                </section>
            )}

            {/* Create mode: the App Store publish wizard — the SAME
                StorePublishDialog the Apps > Store's "Publish your app" opens,
                launched from the Publish to Store button in the top-right
                cluster. The app folder seeds the form's name/description from
                its app.json, so shipping the app being built never requires a
                trip to the Apps app. Unlike the Store's own usage, the dialog
                STAYS OPEN on approval — its done-step is where the review
                verdict and the cloud-publish status are shown; closing it
                returns here. The extra class lifts it above this shell's
                fullscreen-preview overlay (z-150), which would otherwise bury
                the dialog. */}
            {createStoreOpen && (
                <StorePublishDialog
                    key="code-create-store-publish"
                    className="code-create-store-modal"
                    existing={createStoreExisting}
                    initial={createStoreInitial}
                    onPublished={setCreateStoreExisting}
                    onClose={() => setCreateStoreOpen(false)}
                />
            )}

            {/* "Create new project" (Create mode) / "New folder" (Code mode)
                modal. Pick a location and optionally name a subfolder; on
                submit the project is created there and opened. Create mode
                scaffolds the .aip app template; Code mode creates a PLAIN
                folder — nothing is written into it. The picked folder IS the
                project folder — a subfolder is only created when a name is
                entered. Rendered through createPortal so the overlay sits above
                the shell's z-stacking, matching the shared modal-overlay style. */}
            {newProjectOpen && (
                <div
                    className="modal-overlay"
                    onMouseDown={() => {
                        if (!newProjectBusy) setNewProjectOpen(false);
                    }}
                >
                    <div
                        className="modal code-newproject-modal"
                        role="dialog"
                        aria-modal="true"
                        aria-label={effectiveCreateMode ? 'Create new project' : 'New folder'}
                        onMouseDown={(event) => event.stopPropagation()}
                    >
                        <div className="modal-header">
                            <h2>{effectiveCreateMode ? 'Create new project' : 'New folder'}</h2>
                            <button
                                type="button"
                                className="modal-close"
                                onClick={() => {
                                    if (!newProjectBusy) setNewProjectOpen(false);
                                }}
                                aria-label="Close"
                                disabled={newProjectBusy}
                            >
                                ×
                            </button>
                        </div>
                        <div className="code-newproject-body">
                            {/* Display name is Create-mode only: it labels the
                                scaffolded app (app.json name / titlebar). Code
                                mode creates a plain folder and writes nothing,
                                so there is no manifest to name. */}
                            {effectiveCreateMode && (
                                <label className="code-newproject-field">
                                    <span className="code-newproject-label">Display name</span>
                                    <input
                                        type="text"
                                        className="code-newproject-input"
                                        placeholder="My App"
                                        value={newProjectDisplay}
                                        onChange={(event) => {
                                            const value = event.target.value;
                                            setNewProjectDisplay(value);
                                            // Auto-fill the folder name from the
                                            // display name (kebab-case) until the
                                            // user edits the folder field
                                            // themselves — the convenient "name
                                            // your app → slug the folder" flow.
                                            setNewProjectFolder((current) => {
                                                // Only auto-derive when the folder
                                                // field is empty or still matches
                                                // the previous display-derived
                                                // slug (so we don't clobber a
                                                // hand-typed folder name).
                                                const derived = toKebab(value);
                                                const prevDerived = toKebab(newProjectDisplay);
                                                if (!current || current === prevDerived) return derived;
                                                return current;
                                            });
                                        }}
                                        autoFocus
                                        disabled={newProjectBusy}
                                    />
                                </label>
                            )}
                            <label className="code-newproject-field">
                                <span className="code-newproject-label">Project folder name</span>
                                <input
                                    type="text"
                                    className="code-newproject-input"
                                    placeholder="my-app"
                                    value={newProjectFolder}
                                    // In Code mode the Display name field is not
                                    // rendered (nothing is named by a manifest),
                                    // so the folder-name field takes focus.
                                    autoFocus={!effectiveCreateMode}
                                    onChange={(event) => setNewProjectFolder(event.target.value)}
                                    onBlur={() => setNewProjectFolder(toKebab(newProjectFolder))}
                                    disabled={newProjectBusy}
                                />
                                <span className="code-newproject-hint">
                                    Optional kebab-case (spaces → hyphens). Leave blank to use the chosen folder directly as the project; enter a name to create a new subfolder inside it.
                                </span>
                            </label>
                            <div className="code-newproject-field">
                                <span className="code-newproject-label">Location</span>
                                <div className="code-newproject-folder-row">
                                    <input
                                        type="text"
                                        className="code-newproject-input code-newproject-folder-path"
                                        placeholder="Choose a folder…"
                                        value={newProjectParent ?? ''}
                                        readOnly
                                        disabled={newProjectBusy}
                                    />
                                    <button
                                        type="button"
                                        className="modal-cancel code-newproject-pick"
                                        onClick={() => void handlePickNewProjectParent()}
                                        disabled={newProjectBusy}
                                    >
                                        Choose…
                                    </button>
                                </div>
                                <span className="code-newproject-hint">
                                    {effectiveCreateMode
                                        ? 'This folder becomes the project folder. The template files are written directly here, or into a new subfolder if you named one above.'
                                        : 'This folder becomes the project folder. A new folder is created here when you name one — nothing is written into it.'}
                                </span>
                            </div>
                            {newProjectError && (
                                <p className="code-newproject-error">{newProjectError}</p>
                            )}
                        </div>
                        <div className="code-newproject-actions">
                            <button
                                type="button"
                                className="modal-cancel"
                                onClick={() => {
                                    if (!newProjectBusy) setNewProjectOpen(false);
                                }}
                                disabled={newProjectBusy}
                            >
                                Cancel
                            </button>
                            <button
                                type="button"
                                className="modal-save"
                                onClick={() => void handleCreateNewProject()}
                                disabled={newProjectBusy || !newProjectParent}
                            >
                                {newProjectBusy ? 'Creating…' : effectiveCreateMode ? 'Create project' : 'Create folder'}
                            </button>
                        </div>
                    </div>
                </div>
            )}
        </div>
    );
};

export default CodeSection;
