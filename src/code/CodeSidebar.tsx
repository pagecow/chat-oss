import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import './ideSearch.css';
import { createPortal } from 'react-dom';
import ConversationStatusDot, { type ConversationStatus } from '../components/ConversationStatusDot';
import { useRemoteRunStatus } from '../lib/runStatusSync';
import { hasDesktopBridge, dbSearch, type GitStatusEntry, type ProjectSearchMatch } from '../lib/desktop';
import ConfirmDialog from '../components/ConfirmDialog';
import CodeChatMenu from './CodeChatMenu';
import KeepAwakeToggle from './KeepAwakeToggle';
import OrchestratorBar from './OrchestratorBar';
import type { CodeSession } from './useCodeSession';
import type { CodeChatEngine } from './useChat';
import type { CodeView } from './codeEngineTypes';
import type { CodeConversation } from './types';
import { ORDER_HOLD_MS, useFrozenOrderWhileRunning } from '../lib/conversationRecency';
import { useFlipReorder } from '../lib/useFlipReorder';
import { deriveSidebarOrder, type ProjectSort } from './sidebarOrder';
import { prReviewParentRunStatus } from './prReviewBatch';
import FileTree from '../components/FileTree';
import OpenEditors from '../components/OpenEditors';
import IdeSearchPanel from './IdeSearchPanel';
import SourceControlPanel from './SourceControlPanel';
import type { FileDecoration } from './ideModel';

// The leftmost column in Code mode:
//   ＋ New chat · Open folder · ⋯ More (New folder · Worktrees · Search)
// where the create row reads "New folder" in Code (it creates a plain new
// folder for any kind of project — no template files) and "Create new project"
// in Create (it scaffolds a .aip app template). PROJECTS — each project (name)
// with its conversations nested inside, expandable.
//
// In the IDE view (`ide` prop) this column contains only the Explorer and Open
// Editors. Project/workspace actions live in the shared title bar, and chats live
// in the right column's Conversations section.
//
// The section switcher and the settings/sign-in controls now live in the app-level
// bottom dock (see components/AppDock.tsx), not in this sidebar. The file tree lives
// in the right panel (with the editor), not here — except in the IDE view.
interface CodeSidebarProps {
    code: CodeSession;
    engine: CodeChatEngine;
    // SQLite domain this sidebar's conversations live in — used by the content
    // search (db_search LIKE scan over the domain's `content` column). Code passes
    // 'code_chats', Create passes 'create_chats'; both render this same component.
    domain: string;
    // Open the native folder picker (owned by CodeSection so the composer's project
    // selector shares the same logic). Absent ⇒ no "Open folder…" row (Remix: a
    // remix chat must stay on its app's workspace).
    onOpenFolder?: () => void;
    // Display name for a project folder (Remix: the APP's name — the folder is
    // named after the app's reverse-DNS id). Absent ⇒ the folder's name.
    projectLabel?: (path: string) => string;
    // Open the Worktrees management page (the branch/worktree browser), reached
    // from the menu under "Open folder…". Optional so Create can opt in too.
    onOpenWorktrees?: () => void;
    // True when the sidebar is rendering in Create mode (the create_chats domain).
    // Used to (a) label the create action "Create new project" (scaffolds a .aip
    // app template) vs "New folder" (creates a plain new folder for any kind of
    // project) and (b) relocate the orchestrator pill to the bottom of this
    // sidebar instead of the top-right.
    isCreate?: boolean;
    // Open the "Create new project" / "New folder" dialog. Owned by CodeSection,
    // which branches on the mode: in Create mode it scaffolds a .aip app project
    // and opens it for editing (button reads "Create new project"); in Code mode
    // it creates a PLAIN new folder — no template files — and opens it (button
    // reads "New folder").
    onCreateNewProject?: () => void;
    // Create mode only: when the active conversation is an orchestrator in
    // Orchestrate mode, this carries the data needed to render the
    // OrchestratorBar inline at the BOTTOM of this sidebar (instead of the
    // top-right corner, which in Create is where the live preview lives).
    // Undefined/non-active ⇒ the bottom region is hidden and the projects list
    // takes the full sidebar height.
    orchestrator?: {
        orchestratorId: string;
        model: string;
    };
    // ── Code | Create | Remix view toggle (shown in this sidebar, above "New
    // chat"). Only the Code section wires this in. `viewAvailable` gates which
    // extra tabs appear at all (the host must have wired that tab's engine
    // bundle — Create and Remix each carry one). `view` is the current
    // selection; `onSelectView` reports a click.
    // 🔴 `onSelectView` is expected to be IDEMPOTENT for the already-active
    // tab (the old two-tab toggle disabled the active button instead), because
    // a re-click on Remix is a harmless no-op that keeps the click affordance
    // uniform across the three tabs.
    view?: CodeView;
    viewAvailable?: { create?: boolean; remix?: boolean };
    onSelectView?: (view: CodeView) => void;
    /** A file was picked in the Explorer (the sidebar owns no view state). */
    onFilePicked?: () => void;
    // Create mode only: a terminal icon pinned to the BOTTOM-LEFT of this sidebar
    // that toggles the bottom-docked terminal panel open/closed (mirrors ⌘J).
    // `createTerminalOpen` reflects the current open/closed state so the icon can
    // show an "active" affordance while the terminal is visible. Only the Code
    // section wires this in.
    onToggleTerminal?: () => void;
    createTerminalOpen?: boolean;
    // ── IDE view ──────────────────────────────────────────────────────────────
    // True in the IDE layout: the activity bar switches Explorer / Search /
    // Source Control, and the Explorer fills the rest of the sidebar.
    ide?: boolean;
    // Per-absolute-path decorations for the Explorer (see ideModel.decorationsFor).
    decorations?: Record<string, FileDecoration>;
    // Every path with an open editor tab — the Explorer highlights them all.
    openPaths?: readonly string[];
    // Open a project-search hit at its exact Monaco location.
    onOpenSearchResult?: (match: ProjectSearchMatch) => void;
    // Source Control activity: the same git snapshot the Explorer/Changes use.
    gitStatus?: GitStatusEntry[];
    isRepo?: boolean;
    onRefreshGitStatus?: () => void;
}

const COLLAPSED_KEY = 'chatoss.code.collapsedProjects.v1';
const SORT_KEY = 'chatoss.code.projectSort.v1';

// Starting number of conversations shown per list, and how many more each
// "Show More" click reveals in the Code sidebar. Project/No-project lists keep
// two; the Pinned section is intentionally allowed seven before collapsing.
const INITIAL_BATCH = 2;
const PINNED_INITIAL_BATCH = 7;
const BATCH_SIZE = 20;
const initialBatchFor = (key: string): number =>
    key === 'pinned' ? PINNED_INITIAL_BATCH : INITIAL_BATCH;

// How the project list is ordered: by most recent activity (default) or A→Z.
// (The type + the derivation live in sidebarOrder.ts so the sort rules are
// unit-testable — the owner-reported "Alphabetical doesn't work" bug lived in
// this component's inline useMemo for ~15 fix attempts.)

const baseName = (path: string): string => path.split(/[\\/]/).filter(Boolean).pop() ?? path;

const FolderIcon: React.FC = () => (
    <svg width="15" height="15" viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <path
            d="M1.75 4.25c0-.7.56-1.25 1.25-1.25h2.6c.4 0 .77.18 1 .5l.7.9c.24.32.6.5 1 .5h4.7c.7 0 1.25.56 1.25 1.25v5.35c0 .7-.56 1.25-1.25 1.25H3c-.69 0-1.25-.56-1.25-1.25V4.25Z"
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

// A git "branch" glyph for the Worktrees management option — two diverging
// circles joined by a path, the standard branch metaphor.
const WorktreeIcon: React.FC = () => (
    <svg width="15" height="15" viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <circle cx="4" cy="3.5" r="1.5" stroke="currentColor" strokeWidth="1.3" />
        <circle cx="4" cy="12.5" r="1.5" stroke="currentColor" strokeWidth="1.3" />
        <circle cx="12" cy="3.5" r="1.5" stroke="currentColor" strokeWidth="1.3" />
        <path d="M4 5v5" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
        <path d="M4 8c0-2.2 1.8-4 4-4h1.5" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
    </svg>
);

// A terminal glyph for the Create-mode sidebar's bottom-left terminal toggle —
// a console window with a > prompt, the universal terminal affordance.
const TerminalIcon: React.FC = () => (
    <svg width="15" height="15" viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <rect x="1.75" y="2.75" width="12.5" height="10.5" rx="1.5" stroke="currentColor" strokeWidth="1.3" />
        <path d="M4.5 6l2 2-2 2" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" />
        <path d="M8 10.5h3.5" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
    </svg>
);

const SortIcon: React.FC = () => (
    <svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <path d="M3 4.5h9M4.5 8h6M6.5 11.5h2" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
    </svg>
);

const TrashIcon: React.FC = () => (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <path
            d="M3 4.5h10M6.5 4.5V3.4c0-.5.4-.9.9-.9h1.2c.5 0 .9.4.9.9v1.1M5 4.5l.5 8c0 .6.5 1 1 1h3c.6 0 1-.4 1-1l.5-8"
            stroke="currentColor"
            strokeWidth="1.3"
            strokeLinecap="round"
            strokeLinejoin="round"
        />
    </svg>
);

const PlusSquareIcon: React.FC = () => (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <rect x="2.5" y="2.5" width="11" height="11" rx="2.5" stroke="currentColor" strokeWidth="1.3" />
        <path d="M8 5.5v5M5.5 8h5" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
    </svg>
);

// A "code" glyph for the Code|Create sidebar toggle — angle brackets </>.
const CodeModeIcon: React.FC = () => (
    <svg width="15" height="15" viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <path d="M5.5 4 2 8l3.5 4" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />
        <path d="M10.5 4 14 8l-3.5 4" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
);

// An "apps grid" glyph for the Code|Create sidebar toggle — Create builds apps.
const CreateModeIcon: React.FC = () => (
    <svg width="15" height="15" viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <rect x="2.5" y="2.5" width="3.8" height="3.8" rx="1" fill="currentColor" />
        <rect x="9.7" y="2.5" width="3.8" height="3.8" rx="1" fill="currentColor" />
        <rect x="2.5" y="9.7" width="3.8" height="3.8" rx="1" fill="currentColor" />
        <rect x="9.7" y="9.7" width="3.8" height="3.8" rx="1" fill="currentColor" />
    </svg>
);

// A "fork/remix" glyph for the Code|Create|Remix sidebar toggle — a branch
// point with two arms, the standard "copy and diverge" metaphor.
const RemixModeIcon: React.FC = () => (
    <svg width="15" height="15" viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <circle cx="4.2" cy="3.2" r="1.7" stroke="currentColor" strokeWidth="1.3" />
        <circle cx="11.8" cy="12.8" r="1.7" stroke="currentColor" strokeWidth="1.3" />
        <path d="M4.2 4.9c0 2.6 1.1 3.7 3.6 3.7h4" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
        <path d="m9.9 6.8 1.9 1.8-1.9 1.8" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
);

const DotsIcon: React.FC = () => (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
        <circle cx="3.2" cy="8" r="1.35" />
        <circle cx="8" cy="8" r="1.35" />
        <circle cx="12.8" cy="8" r="1.35" />
    </svg>
);

const PinIcon: React.FC = () => (
    <svg width="11" height="11" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
        <path d="M9.9 1.3 14.7 6.1a.9.9 0 0 1-.5 1.5l-2.5.5-2.4 2.4-.2 2.6a.7.7 0 0 1-1.2.45L4.9 10.9l-3.3 3.3a.6.6 0 0 1-.85-.85l3.3-3.3-2.6-2.6a.7.7 0 0 1 .45-1.2l2.6-.2 2.4-2.4.5-2.5a.9.9 0 0 1 1.5-.5Z" />
    </svg>
);

// Matches the magnifier used by the Chat + Kanban sidebars (same viewBox/strokes)
// so the search affordance reads identically across sections.
const SearchIcon: React.FC = () => (
    <svg width="17" height="17" viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <circle cx="7" cy="7" r="4.5" stroke="currentColor" strokeWidth="1.3" />
        <path d="m10.6 10.6 3 3" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
    </svg>
);

const SORT_OPTIONS: { value: ProjectSort; label: string }[] = [
    { value: 'recent', label: 'Recently updated' },
    { value: 'alpha', label: 'Alphabetical' },
];

// Compact "order projects by…" control pinned to the top-right of the project list.
const SortControl: React.FC<{ sort: ProjectSort; onChange: (sort: ProjectSort) => void }> = ({ sort, onChange }) => {
    const [open, setOpen] = useState(false);
    const rootRef = useRef<HTMLDivElement>(null);

    useEffect(() => {
        if (!open) return;
        const onPointer = (event: MouseEvent) => {
            if (rootRef.current && !rootRef.current.contains(event.target as Node)) setOpen(false);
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
        <div className="code-sort" ref={rootRef}>
            <button
                type="button"
                className="code-sort-trigger"
                onClick={() => setOpen((value) => !value)}
                title="Order projects"
                aria-label="Order projects"
                aria-haspopup="menu"
                aria-expanded={open}
            >
                <SortIcon />
            </button>
            {open && (
                <div className="code-sort-menu" role="menu" aria-label="Order projects by">
                    {SORT_OPTIONS.map((option) => (
                        <button
                            key={option.value}
                            type="button"
                            role="menuitemradio"
                            aria-checked={sort === option.value}
                            className={`code-sort-opt ${sort === option.value ? 'active' : ''}`}
                            onClick={() => {
                                onChange(option.value);
                                setOpen(false);
                            }}
                        >
                            <span className="code-sort-check" aria-hidden="true">
                                {sort === option.value ? '✓' : ''}
                            </span>
                            {option.label}
                        </button>
                    ))}
                </div>
            )}
        </div>
    );
};

// Anchored right-click menu for a project row. Coordinates are viewport-relative
// (the menu is position: fixed); a transparent backdrop closes it on outside click.
interface ProjectMenuState {
    path: string;
    x: number;
    y: number;
}

// Code-only paginated list footer: shows "Show More" (reveal another batch) and
// "Show Less" (collapse back to the initial batch) side by side. "Show More" is
// present whenever there are hidden conversations below the current visible
// count; "Show Less" is present whenever more than the initial batch is visible
// (so you can collapse back even after every conversation is revealed). Unlike
// the shared ShowAll (all-or-none), this keeps large projects from dumping
// hundreds of rows into the sidebar at once — each click reveals only
// BATCH_SIZE more.
const ShowMoreLess: React.FC<{
    hidden: number;
    count: number; // visibleCount currently applied (or initial batch)
    initial: number;
    onMore: () => void;
    onLess: () => void;
}> = ({ hidden, count, initial, onMore, onLess }) => {
    const canMore = hidden > 0;
    const canLess = count > initial;
    if (!canMore && !canLess) return null;
    return (
        <div className="code-show-more-less">
            {canMore && (
                <button type="button" className="code-show-btn" onClick={onMore}>
                    Show more ({hidden})
                </button>
            )}
            {canLess && (
                <button type="button" className="code-show-btn" onClick={onLess}>
                    Show less
                </button>
            )}
        </div>
    );
};

const CodeSidebar: React.FC<CodeSidebarProps> = ({
    code,
    engine,
    domain,
    onOpenFolder,
    projectLabel,
    onOpenWorktrees,
    isCreate,
    onCreateNewProject,
    orchestrator,
    view,
    viewAvailable,
    onSelectView,
    onToggleTerminal,
    createTerminalOpen,
    ide,
    decorations,
    openPaths,
    onFilePicked,
    onOpenSearchResult,
    gitStatus,
    isRepo,
    onRefreshGitStatus,
}) => {
    const labelFor = (path: string): string => (projectLabel ? projectLabel(path) : baseName(path));
    const { projectRoot, recentProjects, openProject, removeRecentProject, closeProject } = code;
    // Cross-window run indicators: another window's live run for a conversation in
    // this list lights the same sidebar dot here (display only). Local status wins;
    // the persisted `unread` flag (already content-synced) still drives green/done.
    const remoteRun = useRemoteRunStatus();

    // ── Search ──────────────────────────────────────────────────────────────
    // Mirrors the Chat sidebar's content search: sidebar stubs only carry
    // metadata (their messages live in SQLite until opened), so a plain in-memory
    // scan can't see unloaded chats' content. dbSearch asks SQLite (db_search LIKE
    // scan over the domain's content) for the ids whose transcript matches, and we
    // fold those ids into the title filter below. Debounced per keystroke; the
    // browser preview (no desktop bridge) searches in memory — everything is
    // loaded there. While searching, project groups stay grouped but each group's
    // chats are filtered to matches (title OR content) and forced open.
    const [searchOpen, setSearchOpen] = useState(false);
    const [idePanel, setIdePanel] = useState<'explorer' | 'search' | 'source-control'>('explorer');
    const [searchQuery, setSearchQuery] = useState('');
    const searchInputRef = useRef<HTMLInputElement>(null);
    const [contentHitIds, setContentHitIds] = useState<Set<string>>(() => new Set());
    // IDE view: the "⋯ More" menu (Worktrees + Search live here so the four
    // primary rows stay short and the Explorer gets the height).
    const [moreOpen, setMoreOpen] = useState(false);
    const moreRef = useRef<HTMLDivElement>(null);
    useEffect(() => {
        if (!moreOpen) return;
        const onPointer = (event: MouseEvent) => {
            if (moreRef.current && !moreRef.current.contains(event.target as Node)) setMoreOpen(false);
        };
        const onKey = (event: KeyboardEvent) => {
            if (event.key === 'Escape') setMoreOpen(false);
        };
        document.addEventListener('mousedown', onPointer);
        document.addEventListener('keydown', onKey);
        return () => {
            document.removeEventListener('mousedown', onPointer);
            document.removeEventListener('keydown', onKey);
        };
    }, [moreOpen]);
    useEffect(() => {
        const query = searchQuery.trim();
        if (!query || !hasDesktopBridge()) {
            setContentHitIds((prev) => (prev.size === 0 ? prev : new Set()));
            return;
        }
        let cancelled = false;
        const timer = window.setTimeout(() => {
            dbSearch(domain, query)
                .then((ids) => {
                    if (!cancelled) setContentHitIds(new Set(ids));
                })
                .catch(() => {});
        }, 150);
        return () => {
            cancelled = true;
            window.clearTimeout(timer);
        };
    }, [searchQuery, domain]);

    const openSearch = useCallback(() => {
        setSearchOpen(true);
        // Focus on the next frame so the input is mounted before we focus it.
        requestAnimationFrame(() => searchInputRef.current?.focus());
    }, []);
    const closeSearch = useCallback(() => {
        setSearchOpen(false);
        setSearchQuery('');
    }, []);

    useEffect(() => {
        if (!ide) return;
        const showSearch = () => setIdePanel('search');
        window.addEventListener('chatoss:ide-show-search', showSearch);
        return () => window.removeEventListener('chatoss:ide-show-search', showSearch);
    }, [ide]);

    // Collapsed project paths (everything is expanded unless explicitly collapsed),
    // persisted so the tree stays the way the user left it.
    const [collapsed, setCollapsed] = useState<Set<string>>(() => {
        try {
            const raw = localStorage.getItem(COLLAPSED_KEY);
            return new Set(raw ? (JSON.parse(raw) as string[]) : []);
        } catch {
            return new Set();
        }
    });
    useEffect(() => {
        try {
            localStorage.setItem(COLLAPSED_KEY, JSON.stringify([...collapsed]));
        } catch {
            /* localStorage may be unavailable/full — non-critical */
        }
    }, [collapsed]);

    // Project ordering (top-right control), persisted.
    const [sort, setSort] = useState<ProjectSort>(() => {
        try {
            return localStorage.getItem(SORT_KEY) === 'alpha' ? 'alpha' : 'recent';
        } catch {
            return 'recent';
        }
    });
    useEffect(() => {
        try {
            localStorage.setItem(SORT_KEY, sort);
        } catch {
            /* non-critical */
        }
    }, [sort]);

    // Right-click project menu.
    const [projectMenu, setProjectMenu] = useState<ProjectMenuState | null>(null);
    const projectMenuRef = useRef<HTMLDivElement>(null);
    // Per-conversation options menu (anchored to its ⋯ button) + inline rename draft.
    // `slot` on the menu records which instance (Pinned section vs. project group)
    // the menu was opened from, so "Rename" edits that exact instance.
    const [chatMenu, setChatMenu] = useState<{ id: string; rect: DOMRect; slot: 'pinned' | 'project' } | null>(null);
    const [editingChatId, setEditingChatId] = useState<string | null>(null);
    // Which slot of a pinned chat is editing. A pinned conversation renders TWICE
    // (once under "Pinned", once in its project group). Without this, both instances
    // mount an <input autoFocus> for the same id when you rename — the second one's
    // onBlur fires immediately (focus stole by the first), committing the unchanged
    // draft and clearing the edit before you can type. Tracking the slot means only
    // the instance the user clicked swaps to the input; the other keeps its title.
    const [editingSlot, setEditingSlot] = useState<'pinned' | 'project' | null>(null);
    const [chatDraft, setChatDraft] = useState('');
    // Generic confirmation dialog. Both "remove project" (which deletes its chats) and
    // "delete chat" route through this so neither is a one-click, unconfirmed data loss.
    const [confirm, setConfirm] = useState<
        { title: string; message: string; confirmLabel: string; onConfirm: () => void } | null
    >(null);

    // Close the right-click menu on outside click or Escape (matches KanbanRowMenu).
    // The listeners attach after the menu opens, so the opening right-click doesn't
    // immediately dismiss it.
    useEffect(() => {
        if (!projectMenu) return;
        const onPointer = (event: MouseEvent) => {
            if (projectMenuRef.current && !projectMenuRef.current.contains(event.target as Node)) {
                setProjectMenu(null);
            }
        };
        const onKey = (event: KeyboardEvent) => {
            if (event.key === 'Escape') setProjectMenu(null);
        };
        document.addEventListener('mousedown', onPointer);
        document.addEventListener('keydown', onKey);
        return () => {
            document.removeEventListener('mousedown', onPointer);
            document.removeEventListener('keydown', onKey);
        };
    }, [projectMenu]);

    // Keep the active chat's project expanded so the highlighted row is visible.
    useEffect(() => {
        const active = engine.conversations.find((conversation) => conversation.id === engine.activeConversationId);
        const path = active?.projectRoot;
        if (!path) return;
        setCollapsed((prev) => (prev.has(path) ? new Set([...prev].filter((entry) => entry !== path)) : prev));
    }, [engine.activeConversationId, engine.conversations]);

    // Group started chats (those with a message) by their project; collect the set of
    // projects to show (open ∪ recent ∪ any that owns a chat) and order them. A lazy
    // sidebar stub's messages live in SQLite — its real count is messageCount.
    //
    // The derivation lives in sidebarOrder.ts (pure, unit-tested) — including the
    // 🔴 Alphabetical rule: when the sort menu is 'alpha', the CONVERSATIONS inside
    // each project sort A→Z too, not just the project paths. The old inline version
    // sorted only the paths and left every group's chats in pinned-then-recency
    // order, so the menu said "Alphabetical" while the list rendered recency.
    //
    // The conversation order WITHIN each project is computed here in the "natural"
    // (idle) order — pinned-first, then by recency (or A→Z under alpha). While
    // agents are running (and for a 3-second hold after they all stop) that order
    // is FROZEN by the `frozenGroupedItems` snapshot below so conversations don't
    // flash back and forth — exactly like the project-group freeze, but one level
    // deeper. Previously only the project groups were frozen; the conversations
    // inside them fell back to a stable-sort shortcut (`sort => 0` while working)
    // that merely preserved the underlying array order. That array can be
    // reshuffled by cross-window content sync (which prepends remotely-saved rows)
    // and, the moment agents stopped, the sort flipped to recency and reflowed the
    // conversations while the project groups were still frozen — the "left section
    // flashes conversations into different positions over and over" jitter.
    const { groups, noProjectChats, pinnedChats } = useMemo(
        () =>
            deriveSidebarOrder({
                conversations: engine.conversations,
                runStatusById: engine.runStatusById,
                recentProjects,
                projectRoot,
                sort,
            }),
        [engine.conversations, engine.runStatusById, recentProjects, projectRoot, sort],
    );

    // True while any Code agent is working, here or in ANOTHER WINDOW. Folding the
    // cross-window overlay in matters because a remote run churns this window's
    // conversation array through content sync while local runStatusById is empty.
    const isWorking = useMemo(
        () =>
            Object.values(engine.runStatusById).some((status) => status === 'running' || status === 'awaiting') ||
            engine.conversations.some((conversation) => {
                const status = remoteRun.get(conversation.id)?.status;
                return status === 'running' || status === 'awaiting';
            }),
        [engine.runStatusById, engine.conversations, remoteRun],
    );

    // Flatten every group's conversations into one ordered list (project order, then
    // pinned-then-recency within each project) and FREEZE that flat order while agents
    // run. Splitting the frozen list back into groups preserves the per-group order,
    // so conversations inside a project stay put for the whole run + 3s hold — no more
    // flashing. `prependNew` lets a brand-new chat created mid-run appear at the top of
    // its project right away (an addition isn't a "move"), satisfying "new
    // conversations appear at the top of the list in a project." Alphabetical sort is
    // unaffected (the freeze only arms for 'recent').
    const groupedItems = useMemo(
        () => [
            ...pinnedChats.map((conversation) => ({ path: '__pinned__', conversation })),
            ...groups.flatMap(({ path, chats }) => chats.map((conversation) => ({ path, conversation }))),
            ...noProjectChats.map((conversation) => ({ path: '__none__', conversation })),
        ],
        [groups, noProjectChats, pinnedChats],
    );
    const frozenGroupedItems = useFrozenOrderWhileRunning(
        groupedItems,
        isWorking && sort === 'recent',
        (item) => `${item.path}::${item.conversation.id}`,
        ORDER_HOLD_MS,
        { prependNew: true },
    );
    const { displayGroups, displayNoProjectChats, displayPinnedChats } = useMemo(() => {
        const byPath = new Map<string, CodeConversation[]>();
        const noProj: CodeConversation[] = [];
        const pinned: CodeConversation[] = [];
        // NOTE: no conversation-id dedup here. A pinned chat intentionally appears
        // TWICE — once in the "Pinned" section (key `__pinned__::id`) and once at the
        // top of its project group (key `<path>::id`). They are distinct freeze keys,
        // so each slot is frozen independently. The FLIP hook dedups by id for
        // animation purposes (visibleChats below); the render shows both rows.
        for (const { path, conversation } of frozenGroupedItems) {
            if (path === '__pinned__') pinned.push(conversation);
            else if (path === '__none__') noProj.push(conversation);
            else {
                const list = byPath.get(path) ?? [];
                list.push(conversation);
                byPath.set(path, list);
            }
        }
        return {
            displayGroups: groups.map(({ path }) => ({ path, chats: byPath.get(path) ?? [] })),
            displayNoProjectChats: noProj,
            displayPinnedChats: pinned,
        };
    }, [frozenGroupedItems, groups]);

    // Freeze the project list order too (the group of project rows) so "Recently
    // updated" doesn't jump the project sections around. Alphabetical stays
    // unaffected. The 3-second hold keeps the order pinned briefly AFTER all agents
    // stop too, so a just-finished run doesn't snap the project the user is still
    // looking at to a new position the instant it ends. `prependNew` lets a
    // brand-new project (a freshly opened folder, or a project that just got its
    // first chat) appear at the top right away instead of being hidden until the
    // freeze releases.
    const displayProjectGroups = useFrozenOrderWhileRunning(
        displayGroups,
        isWorking && sort === 'recent',
        (g) => g.path,
        ORDER_HOLD_MS,
        { prependNew: true },
    );

    // The FLIP hook re-measures on every `items` identity change. `visibleChats`
    // used to be re-derived per render (the groups recompute on every status-dot
    // tick), so the hook re-measured ~150 rows per tick while agents ran. Keying
    // the memo on the id SEQUENCE — the only thing FLIP cares about — makes the
    // identity stable across ticks: the hook re-measures only when the order or
    // membership actually changes, and a pure scroll (with the per-row container
    // fix in useFlipReorder) animates nothing.
    const visibleChatsKey = useMemo(() => {
        const ids = new Set<string>();
        const seq: string[] = [];
        const add = (list: CodeConversation[]) => {
            for (const c of list) {
                if (!ids.has(c.id)) {
                    ids.add(c.id);
                    seq.push(c.id);
                }
            }
        };
        add(displayPinnedChats);
        displayProjectGroups.forEach((g) => add(g.chats));
        add(displayNoProjectChats);
        return seq.join('\u0000');
    }, [displayProjectGroups, displayNoProjectChats, displayPinnedChats]);

    const visibleChats = useMemo(() => {
        const ids = new Set<string>();
        const out: CodeConversation[] = [];
        const add = (list: CodeConversation[]) => {
            for (const c of list) {
                if (!ids.has(c.id)) {
                    ids.add(c.id);
                    out.push(c);
                }
            }
        };
        add(displayPinnedChats);
        displayProjectGroups.forEach((g) => add(g.chats));
        add(displayNoProjectChats);
        return out;
        // The id sequence is the memo key; the lists are read through it.
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [visibleChatsKey]);

    useFlipReorder(visibleChats);

    // ── Search filtering (layered on top of the frozen display lists) ───────
    // A conversation matches if its title contains the query OR its transcript
    // was hit by dbSearch (for unloaded stubs) / its in-memory messages contain
    // the query (for loaded chats). This mirrors the Chat sidebar's
    // titleMatches || messageMatches union. When the query is empty the frozen
    // lists pass through unchanged, so the existing project grouping, recency
    // freeze, and pagination behave exactly as before.
    const normalizedQuery = searchQuery.trim().toLowerCase();
    const isSearching = searchOpen && normalizedQuery.length > 0;
    // 🔴 IDE view shows NO chat lists (not even collapsed): the Explorer owns the
    // sidebar. The one exception is an open search, whose hits need a list.
    const showChatLists = !ide || searchOpen;
    const matchesSearch = useCallback(
        (conversation: CodeConversation) => {
            if (!isSearching) return true;
            const titleMatches = conversation.title.toLowerCase().includes(normalizedQuery);
            if (titleMatches) return true;
            // Loaded chats: scan the messages already in memory. Unloaded stubs:
            // fall back to the dbSearch hit-id set (their messages aren't here).
            const messageMatches =
                conversation.messagesLoaded === false
                    ? contentHitIds.has(conversation.id)
                    : conversation.messages.some((message) => message.content.toLowerCase().includes(normalizedQuery));
            return messageMatches;
        },
        [isSearching, normalizedQuery, contentHitIds],
    );

    const searchedPinnedChats = useMemo(
        () => (isSearching ? displayPinnedChats.filter(matchesSearch) : displayPinnedChats),
        [isSearching, displayPinnedChats, matchesSearch],
    );
    const searchedProjectGroups = useMemo(
        () =>
            isSearching
                ? displayProjectGroups
                      .map((group) => ({ ...group, chats: group.chats.filter(matchesSearch) }))
                      .filter((group) => group.chats.length > 0)
                : displayProjectGroups,
        [isSearching, displayProjectGroups, matchesSearch],
    );
    const searchedNoProjectChats = useMemo(
        () => (isSearching ? displayNoProjectChats.filter(matchesSearch) : displayNoProjectChats),
        [isSearching, displayNoProjectChats, matchesSearch],
    );

    // Per-list pagination of "Show More": project lists start at two, while the
    // Pinned section starts at seven (the owner's requested pinned cap). Each
    // click reveals BATCH_SIZE (= 20) more; "Show Less" returns to that list's
    // own initial cap.
    // Replaces the old all-or-none expandedLists toggle, which dumped every
    // conversation into the list at once and made large projects janky. (Chat
    // and Kanban keep the shared ShowAll all-or-none control; this is Code-only.)
    // INITIAL_BATCH/PINNED_INITIAL_BATCH/BATCH_SIZE are module-level so
    // ShowMoreLess can receive the right threshold.
    const [visibleCounts, setVisibleCounts] = useState<Record<string, number>>({});
    const showMore = useCallback((key: string) => {
        setVisibleCounts((prev) => ({ ...prev, [key]: (prev[key] ?? initialBatchFor(key)) + BATCH_SIZE }));
    }, []);
    const showLess = useCallback((key: string) => {
        setVisibleCounts((prev) => ({ ...prev, [key]: initialBatchFor(key) }));
    }, []);

    const capConversations = useCallback(
        (key: string, list: CodeConversation[]) => {
            const initial = initialBatchFor(key);
            if (list.length <= initial) return { visible: list, hidden: 0, count: list.length };
            const count = Math.min(visibleCounts[key] ?? initial, list.length);
            return { visible: list.slice(0, count), hidden: list.length - count, count };
        },
        [visibleCounts],
    );

    const toggleCollapsed = (path: string) => {
        setCollapsed((prev) => {
            const next = new Set(prev);
            if (next.has(path)) next.delete(path);
            else next.add(path);
            return next;
        });
    };

    const openProjectMenu = (event: React.MouseEvent, path: string) => {
        event.preventDefault();
        // Keep the menu on-screen when the row is near the viewport's right/bottom edge.
        const x = Math.min(event.clientX, window.innerWidth - 212);
        const y = Math.min(event.clientY, window.innerHeight - 112);
        setProjectMenu({ path, x, y });
    };

    // Remove a project from the sidebar: delete any chats it owns (those are what keep
    // it listed), drop it from recents, and close it if it's the currently open project.
    const removeProject = (path: string, chats: CodeConversation[]) => {
        chats.forEach((conversation) => engine.deleteConversation(conversation.id));
        removeRecentProject(path);
        if (path === projectRoot) closeProject();
        setConfirm(null);
        setProjectMenu(null);
    };

    // Right-click "Remove": ALWAYS confirm first — any delete action should have a
    // confirmation modal before it runs, even a recent folder with no chats.
    const requestRemove = (path: string, chats: CodeConversation[]) => {
        setProjectMenu(null);
        const count = chats.length;
        setConfirm({
            title: 'Remove project?',
            message:
                count === 0
                    ? `Remove “${labelFor(path)}” from the sidebar? The folder on disk isn’t touched. This can't be undone.`
                    : `Remove “${labelFor(path)}” from the sidebar? This deletes its ${count} chat${
                          count === 1 ? '' : 's'
                      } in this section. The folder on disk isn’t touched.`,
            confirmLabel: 'Remove',
            onConfirm: () => removeProject(path, chats),
        });
    };

    // Inline chat rename (double-click a row, or the menu's "Rename"). `slot` tells
    // us which instance of a pinned chat the user clicked, so only that one swaps to
    // the input (see editingSlot comment above).
    const startChatRename = (conversation: CodeConversation, slot: 'pinned' | 'project') => {
        setChatMenu(null);
        setEditingChatId(conversation.id);
        setEditingSlot(slot);
        setChatDraft(conversation.title);
    };
    const commitChatRename = (id: string) => {
        engine.renameConversation(id, chatDraft);
        setEditingChatId(null);
        setEditingSlot(null);
        setChatDraft('');
    };
    const cancelChatRename = () => {
        setEditingChatId(null);
        setEditingSlot(null);
        setChatDraft('');
    };

    // Delete a chat — always behind a confirmation (an accidental click on the old ×
    // button used to wipe a chat with no warning).
    const requestDeleteChat = (conversation: CodeConversation) => {
        setChatMenu(null);
        setConfirm({
            title: 'Delete chat?',
            message: `Delete “${conversation.title}”? This can't be undone.`,
            confirmLabel: 'Delete',
            onConfirm: () => {
                engine.deleteConversation(conversation.id);
                setConfirm(null);
            },
        });
    };

    // Chats owned by the project the right-click menu is open for (used by its actions).
    const menuChats = projectMenu ? groups.find((group) => group.path === projectMenu.path)?.chats ?? [] : [];
    // The conversation the ⋯ menu is open for.
    const menuChat = chatMenu ? engine.conversations.find((conversation) => conversation.id === chatMenu.id) ?? null : null;

    // Opening a chat also switches the open project to the one it's about, so the file
    // tree / editor / terminal follow the conversation. Only when it actually differs
    // (and the chat has a project) — otherwise openProject would needlessly clear the
    // open file and re-root the terminal.
    const openChat = (conversation: CodeConversation) => {
        engine.setActiveConversationId(conversation.id);
        if (conversation.projectRoot && conversation.projectRoot !== projectRoot) {
            openProject(conversation.projectRoot);
        }
    };

    const renderConversation = (conversation: CodeConversation, slot: 'pinned' | 'project') => {
        // 🚀 Launch mode: the terminal agents live in the Launch runtime, not in
        // runStatusById (that tracks Code sub-agent conversations only), so a
        // Launch chat with CLIs actively streaming in the terminals panel used to
        // show the idle dot here. The engine mirrors "has live agents" per
        // conversation; a Launch chat with any unsettled agent reads as running.
        // 🚀 Same for background commands: a turn that ended while its background
        // task (a CI wait, a monitor, a long build) kept running used to read as
        // idle too — the running dot now stays lit until EVERYTHING live in the
        // session finishes: the turn, its terminal agents, AND its background
        // tasks. A live turn's own status still wins (awaiting is actionable).
        const status: ConversationStatus =
            engine.runStatusById[conversation.id] ??
            prReviewParentRunStatus(conversation, engine.runStatusById) ??
            (engine.launchWorkingByConversation[conversation.id] ? 'running' : null) ??
            (engine.backgroundWorkingByConversation[conversation.id] ? 'running' : null) ??
            remoteRun.get(conversation.id)?.status ??
            (conversation.unread ? 'done' : 'idle');
        // Only the instance the user clicked swaps to the input. A pinned chat
        // renders twice (Pinned section + its project group); without the slot
        // guard both would mount an <input autoFocus> for the same id and the
        // second one's onBlur would commit+clear the edit instantly.
        const editing = editingChatId === conversation.id && editingSlot === slot;
        return (
            <div
                key={`${slot}:${conversation.id}`}
                data-conversation-id={conversation.id}
                className={`conversation-row ${conversation.id === engine.activeConversationId ? 'active' : ''} ${
                    chatMenu?.id === conversation.id ? 'menu-open' : ''
                } ${editing ? 'editing' : ''}`}
            >
                {editing ? (
                    <input
                        className="conversation-rename-input"
                        autoFocus
                        value={chatDraft}
                        onChange={(event) => setChatDraft(event.target.value)}
                        onFocus={(event) => event.currentTarget.select()}
                        onBlur={() => commitChatRename(conversation.id)}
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
                            if (event.key === 'Enter') {
                                event.preventDefault();
                                commitChatRename(conversation.id);
                            } else if (event.key === 'Escape') {
                                event.preventDefault();
                                cancelChatRename();
                            }
                        }}
                    />
                ) : (
                    <>
                        <button
                            className="conversation-open"
                            onClick={() => openChat(conversation)}
                            onDoubleClick={() => startChatRename(conversation, slot)}
                            onContextMenu={(event) => {
                                event.preventDefault();
                                setChatMenu({ id: conversation.id, rect: event.currentTarget.getBoundingClientRect(), slot });
                            }}
                        >
                            <ConversationStatusDot status={status} />
                            {conversation.pinned && (
                                <span
                                    className="conversation-pin"
                                    aria-hidden="true"
                                    title="Unpin"
                                    onMouseDown={(event) => event.stopPropagation()}
                                    onClick={(event) => {
                                        event.stopPropagation();
                                        event.preventDefault();
                                        engine.togglePin(conversation.id);
                                    }}
                                >
                                    <PinIcon />
                                </span>
                            )}
                            <span className="conversation-title">{conversation.title}</span>
                        </button>
                        <button
                            className="conversation-more"
                            type="button"
                            aria-label="Chat options"
                            title="Options"
                            onMouseDown={(event) => event.stopPropagation()}
                            onClick={(event) => {
                                const rect = event.currentTarget.getBoundingClientRect();
                                setChatMenu((current) =>
                                    current?.id === conversation.id ? null : { id: conversation.id, rect, slot },
                                );
                            }}
                        >
                            <DotsIcon />
                        </button>
                    </>
                )}
            </div>
        );
    };

    return (
        <aside className={`code-sidebar ${isCreate && orchestrator ? 'code-sidebar--create-orch' : ''}`} data-tauri-drag-region>
            {ide && (
                <div className="code-ide-activity" role="tablist" aria-label="IDE sidebar">
                    <button
                        type="button"
                        role="tab"
                        aria-selected={idePanel === 'explorer'}
                        className={`code-ide-activity-btn ${idePanel === 'explorer' ? 'active' : ''}`}
                        aria-label="Explorer"
                        title="Explorer"
                        onClick={() => setIdePanel('explorer')}
                    >
                        <svg width="20" height="20" viewBox="0 0 20 20" fill="none" aria-hidden="true">
                            <path d="M4 2.75h6.25l2.25 2.5H16v12H4v-14Z" stroke="currentColor" strokeWidth="1.25" strokeLinejoin="round" />
                            <path d="M4 5.25h12M6.5 8h7M6.5 11h7M6.5 14h5" stroke="currentColor" strokeWidth="1.15" strokeLinecap="round" />
                        </svg>
                    </button>
                    <button
                        type="button"
                        role="tab"
                        aria-selected={idePanel === 'search'}
                        className={`code-ide-activity-btn ${idePanel === 'search' ? 'active' : ''}`}
                        aria-label="Search project files"
                        title="Search project files"
                        onClick={() => setIdePanel('search')}
                    >
                        <SearchIcon />
                    </button>
                    <button
                        type="button"
                        role="tab"
                        aria-selected={idePanel === 'source-control'}
                        className={`code-ide-activity-btn ${idePanel === 'source-control' ? 'active' : ''}`}
                        aria-label="Source Control"
                        title="Source Control"
                        onClick={() => setIdePanel('source-control')}
                    >
                        <svg width="20" height="20" viewBox="0 0 20 20" fill="none" aria-hidden="true">
                            <circle cx="5" cy="4" r="1.8" stroke="currentColor" strokeWidth="1.25" />
                            <circle cx="5" cy="16" r="1.8" stroke="currentColor" strokeWidth="1.25" />
                            <circle cx="15" cy="6" r="1.8" stroke="currentColor" strokeWidth="1.25" />
                            <path d="M5 5.8v8.4M7.2 7.2c2.2.4 5.2-.2 5.8-1.2" stroke="currentColor" strokeWidth="1.25" strokeLinecap="round" />
                        </svg>
                    </button>
                </div>
            )}
            {/* ── Code | Create | Remix view toggle — sits at the very top of the
                sidebar, above "New chat", mirroring the old Apps app's top-nav
                options. Only the Code section wires this in; Create and Remix
                appear when the host actually wired their engine bundles
                (viewAvailable). Each option shows an icon to the LEFT of its
                word; the active one is highlighted and inert (a re-click on the
                active tab is a no-op — onSelectView handles it either way). */}
            {onSelectView && !ide && (
                <div
                    className={`code-sidebar-mode-toggle ${viewAvailable?.remix && viewAvailable?.create ? 'code-sidebar-mode-toggle--3' : ''}`}
                    role="tablist"
                    aria-label="Code, Create, or Remix view"
                >
                    <button
                        type="button"
                        role="tab"
                        aria-selected={view !== 'create' && view !== 'remix'}
                        className={`code-sidebar-mode-item ${view !== 'create' && view !== 'remix' ? 'active' : ''}`}
                        onClick={() => onSelectView('code')}
                    >
                        <CodeModeIcon />
                        <span>Code</span>
                    </button>
                    {viewAvailable?.create && (
                        <button
                            type="button"
                            role="tab"
                            aria-selected={view === 'create'}
                            className={`code-sidebar-mode-item ${view === 'create' ? 'active' : ''}`}
                            onClick={() => onSelectView('create')}
                        >
                            <CreateModeIcon />
                            <span>Create</span>
                        </button>
                    )}
                    {viewAvailable?.remix && (
                        <button
                            type="button"
                            role="tab"
                            aria-selected={view === 'remix'}
                            className={`code-sidebar-mode-item ${view === 'remix' ? 'active' : ''}`}
                            onClick={() => onSelectView('remix')}
                        >
                            <RemixModeIcon />
                            <span>Remix</span>
                        </button>
                    )}
                </div>
            )}
            {/* Agent / Create / Remix: two primary workspace actions plus More. New
                folder (Code) / Create new project (Create) lives inside More so the
                top of the sidebar stays compact. IDE view keeps its workspace
                actions in the title-bar project menu and chat creation in
                Conversations, leaving this column to the Explorer. */}
            {!ide && (
            <div className="sidebar-menu code-sidebar-actions">
                <button className="sidebar-menu-row" type="button" onClick={() => engine.newChat()}>
                    <span className="sidebar-menu-icon">
                        <ComposeIcon />
                    </span>
                    <span>New chat</span>
                </button>
                {onOpenFolder && (
                    <button className="sidebar-menu-row" type="button" onClick={onOpenFolder}>
                        <span className="sidebar-menu-icon">
                            <FolderIcon />
                        </span>
                        <span>Open folder</span>
                    </button>
                )}
                {/* Worktrees, Search, and the create-folder action share the
                    Claude-style ⋯ More menu. Keeping the create action here leaves
                    exactly the two requested primary rows above it. */}
                <div className="code-sidebar-more" ref={moreRef}>
                    <button
                        className="sidebar-menu-row"
                        type="button"
                        aria-haspopup="menu"
                        aria-expanded={moreOpen}
                        onClick={() => setMoreOpen((value) => !value)}
                        title={
                            isCreate
                                ? 'Create new project, worktrees, search and more'
                                : 'New folder, worktrees, search and more'
                        }
                    >
                        <span className="sidebar-menu-icon">
                            <DotsIcon />
                        </span>
                        <span>More</span>
                    </button>
                    {moreOpen && (
                        <div className="code-sidebar-more-menu" role="menu">
                            {onCreateNewProject && (
                                <button
                                    type="button"
                                    className="code-ctx-item"
                                    role="menuitem"
                                    title={
                                        isCreate
                                            ? 'Scaffold a new .aip app project on disk'
                                            : 'Create a new empty folder for any kind of project'
                                    }
                                    onClick={() => {
                                        setMoreOpen(false);
                                        onCreateNewProject();
                                    }}
                                >
                                    <span className="code-ctx-icon" aria-hidden="true">
                                        <PlusSquareIcon />
                                    </span>
                                    {isCreate ? 'Create new project' : 'New folder'}
                                </button>
                            )}
                            {onOpenWorktrees && (
                                <button
                                    type="button"
                                    className="code-ctx-item"
                                    role="menuitem"
                                    onClick={() => {
                                        setMoreOpen(false);
                                        onOpenWorktrees();
                                    }}
                                >
                                    <span className="code-ctx-icon" aria-hidden="true">
                                        <WorktreeIcon />
                                    </span>
                                    Worktrees
                                </button>
                            )}
                            <button
                                type="button"
                                className="code-ctx-item"
                                role="menuitem"
                                onClick={() => {
                                    setMoreOpen(false);
                                    openSearch();
                                }}
                            >
                                <span className="code-ctx-icon" aria-hidden="true">
                                    <SearchIcon />
                                </span>
                                Search conversations
                            </button>
                        </div>
                    )}
                </div>
            </div>
            )}

            {searchOpen && (
                <label className="conversation-search">
                    <span className="search-mark" aria-hidden="true" />
                    <input
                        ref={searchInputRef}
                        type="search"
                        placeholder="Search conversations"
                        value={searchQuery}
                        onChange={(event) => setSearchQuery(event.target.value)}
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
                            if (event.key === 'Escape') {
                                event.preventDefault();
                                closeSearch();
                            }
                        }}
                    />
                    <button
                        type="button"
                        className="search-close"
                        aria-label="Close search"
                        title="Close search"
                        onClick={closeSearch}
                    >
                        ×
                    </button>
                </label>
            )}

            {/* 🔴 IDE view renders NO chat lists at all: the Explorer owns the
                sidebar, and project switching lives in the shared title bar.
                Do NOT hide `.code-projects` with the `hidden` attribute — an author
                `display` rule on the class beats the UA `[hidden]` rule, so the
                180-chat list stayed visible. Searching is the one exception:
                results need somewhere to render until search is closed. */}
            {showChatLists && searchedPinnedChats.length > 0 && (
                <div className="code-pinned">
                    <div className="code-projects-head">
                        <span className="code-projects-head-title">Pinned</span>
                    </div>
                    <div className="code-pinned-list">
                        {(() => {
                            const { visible, hidden, count } = capConversations('pinned', searchedPinnedChats);
                            return (
                                <>
                                    {visible.map((c) => renderConversation(c, 'pinned'))}
                                    <ShowMoreLess
                                        hidden={hidden}
                                        count={count}
                                        initial={PINNED_INITIAL_BATCH}
                                        onMore={() => showMore('pinned')}
                                        onLess={() => showLess('pinned')}
                                    />
                                </>
                            );
                        })()}
                    </div>
                </div>
            )}

            {showChatLists && searchedProjectGroups.length > 0 && (
                <div className="code-projects-head">
                    <span className="code-projects-head-title">Projects</span>
                    <SortControl sort={sort} onChange={setSort} />
                </div>
            )}

            {/* Agent view: the projects + chats nav. IDE view drops it entirely
                unless a search is open (results render here). */}
            {showChatLists && (
            <nav className="code-projects" aria-label="Projects">
                {searchedProjectGroups.map(({ path, chats }) => {
                    // While searching, force every matching project open so hits are
                    // visible without the user expanding each group by hand.
                    const isCollapsed = isSearching ? false : collapsed.has(path);
                    const isOpen = path === projectRoot;
                    return (
                        <div className="code-project-group" key={path}>
                            <div
                                className={`code-project-header ${isOpen ? 'is-open-project' : ''}`}
                                onContextMenu={(event) => openProjectMenu(event, path)}
                            >
                                <button
                                    type="button"
                                    className="code-project-toggle"
                                    aria-label={isCollapsed ? 'Expand project' : 'Collapse project'}
                                    aria-expanded={!isCollapsed}
                                    onClick={() => toggleCollapsed(path)}
                                >
                                    <span className={`code-project-chevron ${isCollapsed ? '' : 'open'}`} aria-hidden="true">
                                        ›
                                    </span>
                                </button>
                                <button
                                    type="button"
                                    className="code-project-name"
                                    title={path}
                                    onClick={() => {
                                        openProject(path);
                                        // Follow the project in the chat pane too: jump to its most
                                        // recent conversation (chats are sorted newest-first), or start
                                        // a fresh chat bound to it when the project has none yet.
                                        if (chats.length > 0) engine.setActiveConversationId(chats[0].id);
                                        else engine.newChat(path);
                                    }}
                                >
                                    <FolderIcon />
                                    <span className="code-project-name-text">{labelFor(path)}</span>
                                </button>
                                <button
                                    type="button"
                                    className="code-project-add"
                                    aria-label={`New chat in ${labelFor(path)}`}
                                    title="New chat in this project"
                                    onClick={() => {
                                        // Open the project and start a fresh chat bound to it (reuses an
                                        // empty active chat). Replaces the old conversation-count badge.
                                        openProject(path);
                                        engine.newChat(path);
                                    }}
                                >
                                    +
                                </button>
                            </div>
                            {!isCollapsed && (
                                <div className="code-project-chats">
                                    {chats.length === 0 ? (
                                        <div className="code-project-empty">No chats yet</div>
                                    ) : (
                                        // Pinned chats show here (sorted first) AND under
                                        // "Pinned" — both places, like Chat's folders.
                                        (() => {
                                            const key = `project:${path}`;
                                            const { visible, hidden, count } = capConversations(key, chats);
                                            return (
                                                <>
                                                    {visible.map((c) => renderConversation(c, 'project'))}
                                                    <ShowMoreLess
                                                        hidden={hidden}
                                                        count={count}
                                                        initial={INITIAL_BATCH}
                                                        onMore={() => showMore(key)}
                                                        onLess={() => showLess(key)}
                                                    />
                                                </>
                                            );
                                        })()
                                    )}
                                </div>
                            )}
                        </div>
                    );
                })}

                {searchedNoProjectChats.length > 0 && (
                    <div className="code-project-group">
                        <div className="code-project-header">
                            <span className="code-project-toggle" aria-hidden="true" />
                            <span className="code-project-name code-project-name--static">
                                <span className="code-project-name-text">No project</span>
                                <span className="code-project-count">{searchedNoProjectChats.length}</span>
                            </span>
                        </div>
                        <div className="code-project-chats">
                            {(() => {
                                const { visible, hidden, count } = capConversations('no-project', searchedNoProjectChats);
                                return (
                                    <>
                                        {visible.map((c) => renderConversation(c, 'project'))}
                                        <ShowMoreLess
                                            hidden={hidden}
                                            count={count}
                                            initial={INITIAL_BATCH}
                                            onMore={() => showMore('no-project')}
                                            onLess={() => showLess('no-project')}
                                        />
                                    </>
                                );
                            })()}
                        </div>
                    </div>
                )}

                {isSearching &&
                    searchedPinnedChats.length === 0 &&
                    searchedProjectGroups.length === 0 &&
                    searchedNoProjectChats.length === 0 && (
                        <div className="code-project-empty">No matching conversations</div>
                    )}
            </nav>
            )}

            {/* ── IDE view: the Explorer ────────────────────────────────────────
                The working root's file tree starts directly below the shared title
                bar. Project/workspace actions live in the title-bar selector; this
                column contains only Open Editors and the Explorer. Decorations are
                the IDE's two "look here" signals — the git letter (M/A/D/U/?) and
                the agent-edited, not-yet-viewed dot. */}
            {ide && (
                <div className={`code-ide-search-host ${idePanel === 'search' ? '' : 'is-hidden'}`} aria-hidden={idePanel !== 'search'}>
                    <IdeSearchPanel
                        root={code.workingRoot ?? projectRoot}
                        active={idePanel === 'search'}
                        onOpenResult={(match) => onOpenSearchResult?.(match)}
                    />
                </div>
            )}

            {ide && idePanel === 'source-control' && (
                <SourceControlPanel
                    root={code.workingRoot ?? projectRoot}
                    isRepo={isRepo ?? false}
                    branch={code.gitBranch}
                    entries={gitStatus ?? []}
                    onRefresh={() => onRefreshGitStatus?.()}
                    onOpenFile={(path) => {
                        void code.openFilePath(path).catch(() => {
                            // Deleted/renamed paths can still be listed by a stale
                            // git snapshot; the next refresh removes them.
                        });
                        onFilePicked?.();
                    }}
                />
            )}

            {ide && idePanel === 'explorer' && (
                <section className="code-explorer" aria-label="Explorer">
                    <div className="code-explorer-head">
                        <span className="code-explorer-title">Explorer</span>
                    </div>
                    {/* VS Code order: Open Editors belongs to the Explorer, directly
                        under its header, and must never be squeezed out by the file
                        tree (it was flex-shrinkable at the sidebar's top level). */}
                    <OpenEditors code={code} decorations={decorations} onFilePicked={onFilePicked} />
                    <div className="code-explorer-tree">
                        <FileTree
                            rootPath={code.workingRoot ?? projectRoot}
                            activePath={code.activeTabPath}
                            openPaths={openPaths}
                            decorations={decorations}
                            onFileSelect={(path, content) => {
                                code.presentFile(path, content);
                                // Picking a file means "show me the code", even when
                                // the same file is already the active tab behind a
                                // pinned Changes / Plan / Kanban view.
                                onFilePicked?.();
                            }}
                        />
                    </div>
                </section>
            )}

            {/* "Computer on during work" — the toggle for the OS sleep
                assertion (src-tauri/src/power.rs), pinned to the bottom of the
                projects section. The row reports the EFFECTIVE state (held-
                while-working / settling / armed-but-idle / off), not just the
                switch position, so it can't lie about what the OS is doing.
                OFF never engages the assertion — even mid-run; ON arms the
                automatic hold while agents work. Renders nothing when the
                platform has no assertion primitive (Linux) or off-desktop. It
                reads a module singleton, so no props: this sidebar UNMOUNTS on
                a section switch and must not own the assertion's lifetime (see
                lib/sleepBlocker.ts's header). */}
            <KeepAwakeToggle />

            {/* Create mode: the orchestrator pill + sub-agent nodes live at the
                BOTTOM of this sidebar (in Create the live preview occupies the
                right, so the top-right corner is taken). Rendered only when the
                active conversation is an orchestrator in Orchestrate mode; when
                it isn't, this region is absent and the projects list above
                (flex: 1 1 auto) takes the full sidebar height. Code mode keeps
                the orchestrator pill in its top-right corner — see CodeSection. */}
            {isCreate && orchestrator && (
                <div className="code-sidebar-orch">
                    <OrchestratorBar
                        engine={engine}
                        orchestratorId={orchestrator.orchestratorId}
                        model={orchestrator.model}
                    />
                </div>
            )}

            {/* Create mode: a terminal icon pinned to the BOTTOM-LEFT of the
                sidebar that toggles the bottom-docked terminal panel (mirrors ⌘J).
                "Active" (lit) while the terminal is open so the user can tell at a
                glance whether it's visible. Only rendered in Create mode — Code
                mode reaches its terminal via the right-drawer Terminal tab + ⌘J. */}
            {isCreate && onToggleTerminal && (
                <div className="code-sidebar-terminal-toggle">
                    <button
                        type="button"
                        className={`code-sidebar-terminal-btn ${createTerminalOpen ? 'is-active' : ''}`}
                        onClick={onToggleTerminal}
                        title="Toggle terminal (⌘J)"
                        aria-label="Toggle terminal"
                        aria-pressed={!!createTerminalOpen}
                    >
                        <TerminalIcon />
                    </button>
                </div>
            )}

            {projectMenu &&
                createPortal(
                    <div
                        className="code-ctx-menu"
                        role="menu"
                        ref={projectMenuRef}
                        style={{ left: projectMenu.x, top: projectMenu.y }}
                    >
                        <div className="code-ctx-title" title={projectMenu.path}>
                            {labelFor(projectMenu.path)}
                        </div>
                        <button
                            type="button"
                            className="code-ctx-item"
                            role="menuitem"
                            onClick={() => {
                                const path = projectMenu.path;
                                setProjectMenu(null);
                                openProject(path);
                                engine.newChat(path);
                            }}
                        >
                            <span className="code-ctx-icon" aria-hidden="true">
                                <PlusSquareIcon />
                            </span>
                            New chat in project
                        </button>
                        <div className="code-ctx-divider" role="separator" />
                        <button
                            type="button"
                            className="code-ctx-item danger"
                            role="menuitem"
                            onClick={() => requestRemove(projectMenu.path, menuChats)}
                        >
                            <span className="code-ctx-icon" aria-hidden="true">
                                <TrashIcon />
                            </span>
                            Remove from sidebar
                        </button>
                    </div>,
                    document.body,
                )}

            {chatMenu && menuChat && (
                <CodeChatMenu
                    anchor={chatMenu.rect}
                    pinned={!!menuChat.pinned}
                    unread={!!menuChat.unread}
                    onRename={() => startChatRename(menuChat, chatMenu.slot)}
                    onTogglePin={() => {
                        engine.togglePin(menuChat.id);
                        setChatMenu(null);
                    }}
                    onMarkUnread={() => {
                        engine.markUnread(menuChat.id);
                        setChatMenu(null);
                    }}
                    onDelete={() => requestDeleteChat(menuChat)}
                    onClose={() => setChatMenu(null)}
                />
            )}

            <ConfirmDialog
                open={!!confirm}
                title={confirm?.title ?? ''}
                message={confirm?.message ?? ''}
                confirmLabel={confirm?.confirmLabel ?? 'Confirm'}
                danger
                onConfirm={() => confirm?.onConfirm()}
                onCancel={() => setConfirm(null)}
            />
        </aside>
    );
};

export default CodeSidebar;
