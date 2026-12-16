import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import ConfirmDialog from '../components/ConfirmDialog';
import ConversationStatusDot, { type ConversationStatus } from '../components/ConversationStatusDot';
import { useRemoteRunStatus } from '../lib/runStatusSync';
import KanbanRowMenu from './KanbanRowMenu';
import KanbanSpaceModal from './KanbanSpaceModal';
import { spaceInitial } from './KanbanSpaceModal';
import { readableTextOn } from '../lib/kanbanColors';
import type { KanbanStore } from './useKanbanStore';
import type { KanbanChatEngine } from './useKanbanChat';
import { ORDER_HOLD_MS, compareByRecency, useFrozenOrderWhileRunning } from '../lib/conversationRecency';
import { useFlipReorder } from '../lib/useFlipReorder';
import { ShowAll } from '../components/ShowAll';
import type { KanbanBoard, KanbanConversation, KanbanSpace } from './types';
import { boardOpenedAt, mostRecentlyOpenedMember } from './kanbanSpaceAutoOpen';
import {
    SPACE_DRAG_THRESHOLD_PX,
    SPACE_FLIP_MAX_PX,
    moveIdToIndex,
    orderSpacesForDisplay,
    spaceDropIndex,
    type SpaceBubbleBox,
} from './kanbanSpaceOrder';
import './KanbanLibrarySidebar.css';

// ─────────────────────────────────────────────────────────────────────────────
// The leftmost column in Kanban mode: a combined project + chat browser.
//
//   SectionSwitcher (Chat | Kanban)
//   ＋ New chat   ·   ＋ New project   ·   Search
//   Spaces: (All) (A) (B) ＋        ← filter bubbles; a Space scopes the list
//   Recent | A–Z                       to its member projects (a folder AND a
//                                      shortcut: clicking a bubble also opens
//                                      the Space's most recently opened project)
//   ▸ Project A          ← click name opens its board, caret expands its chats
//       · Chat 1         ← click opens the chat AND its project's board
//       · Chat 2
//   ▸ Project B
//   ▸ No project         ← legacy/orphaned chats (no valid boardId)
//   ───────────────
//   connection status · settings
//
// Projects are the primary grouping; Spaces are lightweight project groups ON
// TOP of that (colored bubbles that filter the project list — see
// KanbanSpaceModal + the Spaces section below). Each project "owns" the chats
// whose boardId points at it. The board store and the chat engine are both
// instantiated once in KanbanSection and passed in, so this sidebar and the chat
// pane stay in sync.
// ─────────────────────────────────────────────────────────────────────────────

interface KanbanLibrarySidebarProps {
    kanban: KanbanStore;
    engine: KanbanChatEngine;
}

// Sentinel "project" id for the section that holds chats with no (valid) project.
const NO_PROJECT_ID = '__no_project__';

// Per-sidebar view state — which project sections are collapsed. Non-essential, so
// it gets its own local key rather than a slot in the foundation's storage.ts.
const COLLAPSED_KEY = 'chatoss.kanban.collapsedLibraryProjects.v1';
// Project sort in the library sidebar: "recent" (newest-first by creation) or
// "az" (alphabetical). Defaults to recent, persists app-wide.
const PROJECT_SORT_KEY = 'chatoss.kanban.projectSort.v1';
type ProjectSortMode = 'recent' | 'az';

// The selected Space (the active project filter) — small UI state, persisted so
// a relaunch lands back in the same view. A stored id whose Space no longer
// exists simply reads as "All" (activeSpace resolves null), and the persist
// effect below clears the stale key.
const ACTIVE_SPACE_KEY = 'chatoss.kanban.activeSpace.v1';

const loadActiveSpaceId = (): string | null => {
    try {
        return localStorage.getItem(ACTIVE_SPACE_KEY) || null;
    } catch {
        return null;
    }
};

const saveActiveSpaceId = (id: string | null): void => {
    try {
        if (id) localStorage.setItem(ACTIVE_SPACE_KEY, id);
        else localStorage.removeItem(ACTIVE_SPACE_KEY);
    } catch {
        // non-essential UI state — ignore write failures.
    }
};

const loadCollapsed = (): string[] => {
    try {
        const stored = localStorage.getItem(COLLAPSED_KEY);
        const parsed = stored ? (JSON.parse(stored) as string[]) : [];
        return Array.isArray(parsed) ? parsed : [];
    } catch {
        return [];
    }
};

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

const NewProjectIcon: React.FC = () => (
    <svg width="17" height="17" viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <rect x="2.25" y="3" width="11.5" height="10" rx="2" stroke="currentColor" strokeWidth="1.3" />
        <path d="M8 5.6v4.8M5.6 8h4.8" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
    </svg>
);

const DotsIcon: React.FC = () => (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
        <circle cx="3.2" cy="8" r="1.35" />
        <circle cx="8" cy="8" r="1.35" />
        <circle cx="12.8" cy="8" r="1.35" />
    </svg>
);

const SearchIcon: React.FC = () => (
    <svg width="17" height="17" viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <circle cx="7" cy="7" r="4.5" stroke="currentColor" strokeWidth="1.3" />
        <path d="m10.6 10.6 3 3" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
    </svg>
);

const Caret: React.FC<{ open: boolean }> = ({ open }) => (
    <span className={`folder-caret ${open ? 'open' : ''}`} aria-hidden="true">
        ›
    </span>
);

// Whether any searchable text in a board's content (column names, card titles,
// descriptions, subtask titles, comments, label names) includes the needle. Used
// by the library search so typing a phrase finds the project whose CARDS contain
// it — not just the project name or a chat title.
const boardContentMatches = (board: KanbanBoard, needle: string): boolean => {
    if (!needle) return false;
    for (const column of board.columns) {
        if (column.name.toLowerCase().includes(needle)) return true;
        for (const card of column.cards) {
            if (card.title.toLowerCase().includes(needle)) return true;
            if (card.description?.toLowerCase().includes(needle)) return true;
            if (card.subtasks) {
                for (const sub of card.subtasks) {
                    if (sub.title.toLowerCase().includes(needle)) return true;
                }
            }
            if (card.comments) {
                for (const comment of card.comments) {
                    if (comment.text.toLowerCase().includes(needle)) return true;
                }
            }
        }
    }
    if (board.labels) {
        for (const label of board.labels) {
            if (label.name.toLowerCase().includes(needle)) return true;
            for (const option of label.options) {
                if (option.name.toLowerCase().includes(needle)) return true;
            }
        }
    }
    return false;
};

const KanbanLibrarySidebar: React.FC<KanbanLibrarySidebarProps> = ({ kanban, engine }) => {
    const { boards, activeBoardId, spaces } = kanban;
    const { conversations, activeConversationId, runStatusById } = engine;
    // Another window's live run for one of these chats lights the same sidebar dot
    // here (display only). Local status wins; persisted `unread` still drives green.
    const remoteRun = useRemoteRunStatus();

    const [collapsed, setCollapsed] = useState<Set<string>>(() => new Set(loadCollapsed()));
    const [projectSort, setProjectSort] = useState<ProjectSortMode>(() =>
        localStorage.getItem(PROJECT_SORT_KEY) === 'az' ? 'az' : 'recent',
    );
    // The active Space filter (null = All). The create/edit sheet lives in
    // spaceModal; delete flows through the shared confirm dialog.
    const [activeSpaceId, setActiveSpaceId] = useState<string | null>(loadActiveSpaceId);
    const [spaceModal, setSpaceModal] = useState<{ mode: 'create' } | { mode: 'edit'; spaceId: string } | null>(null);
    const activeSpace = useMemo(
        () => spaces.find((space) => space.id === activeSpaceId) ?? null,
        [spaces, activeSpaceId],
    );
    // Persist the EFFECTIVE selection — writing null clears a stale id whose Space
    // was deleted (here or in another window).
    useEffect(() => {
        saveActiveSpaceId(activeSpace?.id ?? null);
    }, [activeSpace?.id]);

    // ── Spaces drag-reorder (click-and-hold a bubble, move left/right) ────────
    // Pointer events, not HTML5 DnD: a bubble is a BUTTON that already has a
    // plain click meaning (filter) and a right-click meaning (edit), so the
    // gesture is armed on pointerdown and only becomes a drag after the pointer
    // moves SPACE_DRAG_THRESHOLD_PX. Move/up are DOCUMENT listeners so the drag
    // survives the pointer leaving the 26px bubble — the packaged WKWebView gets
    // the same pointer stream (OrchestratorBar's resize drag uses this pattern).
    // While dragging, `spacePreviewIds` drives the live reorder; the drop commits
    // through the store, which persists and cross-window reconciles it.
    const [draggingSpaceId, setDraggingSpaceId] = useState<string | null>(null);
    const [spacePreviewIds, setSpacePreviewIds] = useState<string[] | null>(null);
    const spacesRowRef = useRef<HTMLDivElement | null>(null);
    const spaceDragRef = useRef<{
        id: string;
        startX: number;
        startY: number;
        moved: boolean;
        reordered: boolean;
        boxes: SpaceBubbleBox[];
        previewIds: string[];
    } | null>(null);
    const spaceDragCleanupRef = useRef<(() => void) | null>(null);
    // A drop lands a click on whichever bubble the pointer ends on; swallow that
    // ONE bubble's click so a reorder never also toggles the filter (the id is
    // cleared when consumed, and on a short timer in case no click arrives).
    const suppressSpaceClickRef = useRef<string | null>(null);

    // The rendered order: the live preview while dragging, otherwise the stored
    // order (kanbanSpaceOrder.ts — sortOrder field, legacy rows keep array order).
    // A Space that arrives from another window mid-drag is appended rather than
    // dropped from the preview.
    const displaySpaces = useMemo(() => {
        const ordered = orderSpacesForDisplay(spaces);
        if (!spacePreviewIds) return ordered;
        const byId = new Map(spaces.map((space) => [space.id, space]));
        const preview = spacePreviewIds
            .map((id) => byId.get(id))
            .filter((space): space is KanbanSpace => Boolean(space));
        const seen = new Set(preview.map((space) => space.id));
        return [...preview, ...ordered.filter((space) => !seen.has(space.id))];
    }, [spaces, spacePreviewIds]);

    // x-axis FLIP for the Spaces row: the same technique as lib/useFlipReorder
    // (measure layout positions → translate the moved bubbles back → release to 0
    // on the next frame). That hook animates translateY only and its measurement
    // line is pinned by useFlipReorder.test.ts, so the horizontal counterpart
    // lives here, scoped to the bubble row it animates.
    const bubbleLeftsRef = useRef<Map<string, number>>(new Map());
    const bubbleFlipRafRef = useRef<number | null>(null);
    const bubbleFlipAnimatedRef = useRef<HTMLElement[]>([]);
    useLayoutEffect(() => {
        const row = spacesRowRef.current;
        if (!row || displaySpaces.length < 2) return; // nothing to animate
        if (bubbleFlipRafRef.current !== null) cancelAnimationFrame(bubbleFlipRafRef.current);
        bubbleFlipRafRef.current = null;
        // Clear any animation still in flight BEFORE measuring, or the rects below
        // are transformed garbage (same rationale as useFlipReorder).
        for (const el of bubbleFlipAnimatedRef.current) {
            el.style.transition = '';
            el.style.transform = '';
        }
        bubbleFlipAnimatedRef.current = [];
        const next = new Map<string, number>();
        const moved: HTMLElement[] = [];
        row.querySelectorAll<HTMLElement>('[data-space-id]').forEach((el) => {
            const id = el.dataset.spaceId;
            if (!id) return;
            const left = el.getBoundingClientRect().left;
            const previous = bubbleLeftsRef.current.get(id);
            next.set(id, left);
            if (previous === undefined) return; // first sighting — nothing to animate from
            const dx = previous - left;
            if (Math.abs(dx) < 1 || Math.abs(dx) > SPACE_FLIP_MAX_PX) return;
            el.style.transition = 'transform 0s';
            el.style.transform = `translateX(${dx}px)`;
            moved.push(el);
        });
        bubbleLeftsRef.current = next;
        if (moved.length === 0) return;
        bubbleFlipAnimatedRef.current = moved;
        bubbleFlipRafRef.current = requestAnimationFrame(() => {
            bubbleFlipRafRef.current = null;
            for (const el of moved) {
                el.style.transition = 'transform 150ms ease';
                el.style.transform = '';
            }
        });
    }, [displaySpaces]);

    const [searchOpen, setSearchOpen] = useState(false);
    const [searchQuery, setSearchQuery] = useState('');
    const searchInputRef = useRef<HTMLInputElement | null>(null);
    const [editingProjectId, setEditingProjectId] = useState<string | null>(null);
    const [projectDraft, setProjectDraft] = useState('');
    const [editingChatId, setEditingChatId] = useState<string | null>(null);
    const [chatDraft, setChatDraft] = useState('');
    const [projectMenu, setProjectMenu] = useState<{ id: string; rect: DOMRect } | null>(null);
    const [chatMenu, setChatMenu] = useState<{ id: string; rect: DOMRect } | null>(null);
    const [confirm, setConfirm] = useState<{ title: string; message: string; onConfirm: () => void } | null>(null);
    // Drag-and-drop: the chat being dragged, and the project group hovered over.
    const [draggingChatId, setDraggingChatId] = useState<string | null>(null);
    const [dropTargetKey, setDropTargetKey] = useState<string | null>(null);

    useEffect(() => {
        try {
            localStorage.setItem(COLLAPSED_KEY, JSON.stringify([...collapsed]));
        } catch {
            // non-essential UI state — ignore write failures.
        }
    }, [collapsed]);

    const pickProjectSort = (mode: ProjectSortMode) => {
        try {
            localStorage.setItem(PROJECT_SORT_KEY, mode);
        } catch {
            // non-essential UI state — ignore write failures.
        }
        setProjectSort(mode);
    };

    // Projects sorted by the active sort mode. "recent" is newest-first by
    // `lastClickedAt ?? createdAt` — the SAME user-click doctrine the
    // conversation lists use (see `recencyKey` in lib/conversationRecency.ts).
    // It used to key off `board.updatedAt`, which every card/column/label/subtask/
    // comment mutation bumps — including the ~29 the Kanban AI agent performs per
    // turn (`lib/kanbanTools.ts`) — so a working agent silently reordered the
    // project list underneath the user. `updatedAt` is NOT removed (db.ts uses it
    // for cross-window last-write-wins reconciliation); it is simply no longer a
    // POSITION input. `createdAt` is the fallback rather than `updatedAt` because
    // it never changes after creation, so a board that was never clicked holds its
    // slot instead of drifting on agent churn. "az" is alphabetical by name.
    //
    // A Space filter is applied BEFORE the sort: the sort (and the search below)
    // then run within the Space's members, so Recent/A–Z keeps working on the
    // filtered list exactly as the user expects. Orphan chats ("No project") are
    // NOT filtered — they have no project to be a member of.
    const spaceMemberIds = useMemo(
        () => (activeSpace ? new Set(activeSpace.projectIds) : null),
        [activeSpace],
    );
    const projects = useMemo(
        () =>
            [...boards]
                .filter((board) => !spaceMemberIds || spaceMemberIds.has(board.id))
                .sort((a, b) =>
                    projectSort === 'az'
                        ? a.name.localeCompare(b.name, undefined, { sensitivity: 'base' })
                        : boardOpenedAt(b) - boardOpenedAt(a),
                ),
        [boards, projectSort, spaceMemberIds],
    );
    const boardIds = useMemo(() => new Set(boards.map((board) => board.id)), [boards]);

    // Only chats with at least one message show in the list; a brand-new chat
    // stays hidden (shown in the pane's welcome state) until it's used. A lazy
    // sidebar stub's messages live in SQLite — its real count is messageCount.
    const started = useMemo(
        () =>
            conversations.filter((conversation) =>
                conversation.messagesLoaded === false
                    ? (conversation.messageCount ?? 0) > 0
                    : conversation.messages.length > 0,
            ),
        [conversations],
    );

    // True while any agent that owns one of these chats is working — locally, or
    // in ANOTHER WINDOW (the cross-window overlay). A remote run churns this
    // window's conversation/board arrays through content sync while local
    // runStatusById is empty, so the overlay has to count as activity too.
    const isWorking = useMemo(
        () =>
            Object.values(runStatusById).some((status) => status === 'running' || status === 'awaiting') ||
            started.some((conversation) => {
                const status = remoteRun.get(conversation.id)?.status;
                return status === 'running' || status === 'awaiting';
            }),
        [runStatusById, remoteRun, started],
    );

    // Recency order. ALWAYS a real comparator — the old `if (isWorking) return 0`
    // shortcut did NOT hold the order, it fell back to the raw `conversations`
    // array order, which cross-window content sync churns (it prepends
    // remotely-saved rows). That fallback was the reported flash; stability comes
    // from the position gate below instead.
    const chatsByRecency = useMemo(
        () => [...started].sort((a, b) => compareByRecency(a, b, false, false)),
        [started],
    );

    // 🔴 THE POSITION GATE (owner-dictated): a chat may only change position once
    // no agent has been running for 3 minutes. Contents stay live — the gate
    // replays the frozen order onto the CURRENT conversation objects, so status
    // dots, unread badges and titles all update instantly in a fixed slot.
    const orderedChats = useFrozenOrderWhileRunning(
        chatsByRecency,
        isWorking,
        (conversation) => conversation.id,
        ORDER_HOLD_MS,
        { prependNew: true },
    );

    // The same gate for the PROJECT rows, which previously had no freeze at all.
    // Only armed for "recent" — "az" is a pure function of the name, so it can
    // never jitter, and gating it would misplace a newly created project.
    const orderedProjects = useFrozenOrderWhileRunning(
        projects,
        isWorking && projectSort === 'recent',
        (project) => project.id,
        ORDER_HOLD_MS,
        { prependNew: true },
    );

    const visibleChats = useMemo(() => orderedChats, [orderedChats]);
    useFlipReorder(visibleChats);

    const chatsForProject = (projectId: string) =>
        orderedChats.filter((conversation) => conversation.boardId === projectId);

    // Chats with no project, or whose project was deleted, gather under "No project".
    const orphanChats = useMemo(
        () => orderedChats.filter((c) => !c.boardId || !boardIds.has(c.boardId)),
        [orderedChats, boardIds],
    );

    // ── Search ──────────────────────────────────────────────────────────────
    // Filters projects (by name OR by any searchable content in their board —
    // column names, card titles/descriptions, subtasks, comments, labels) and
    // chats (by title) case-insensitively. While searching, projects that match
    // OR contain a matching chat stay visible and expanded; non-matching projects
    // hide. Orphan chats are filtered too.
    const isSearching = searchOpen && searchQuery.trim().length > 0;
    const normalizedQuery = searchQuery.trim().toLowerCase();
    const chatMatches = (conversation: KanbanConversation) =>
        conversation.title.toLowerCase().includes(normalizedQuery);
    const boardsById = useMemo(() => new Map(boards.map((board) => [board.id, board])), [boards]);

    // Search runs AFTER the position gate, so a query changes the visible SET
    // without ever counting as a "position change": `filter` preserves order, so
    // the projects/chats that survive keep their gated sequence.
    const searchedProjects = useMemo(() => {
        if (!isSearching) return orderedProjects;
        return orderedProjects.filter((project) => {
            const nameMatch = project.name.toLowerCase().includes(normalizedQuery);
            if (nameMatch) return true;
            // Search the board's content (cards, columns, labels, …) so a query
            // for a card's text finds the project that contains it.
            const board = boardsById.get(project.id);
            if (board && boardContentMatches(board, normalizedQuery)) return true;
            const hasChatMatch = started.some(
                (conversation) => conversation.boardId === project.id && chatMatches(conversation),
            );
            return hasChatMatch;
        });
    }, [isSearching, orderedProjects, normalizedQuery, started, boardsById]);

    const searchedOrphanChats = useMemo(
        () => (isSearching ? orphanChats.filter(chatMatches) : orphanChats),
        [isSearching, orphanChats, normalizedQuery],
    );

    // While searching, a project's chats are filtered to matches (so the list
    // shows only what the query hits) and the section is forced open.
    const chatsForProjectSearch = (projectId: string) => {
        const base = chatsForProject(projectId);
        return isSearching ? base.filter(chatMatches) : base;
    };

    const openSearch = () => {
        setSearchOpen(true);
        // Focus on the next frame so the input is mounted before we focus it.
        requestAnimationFrame(() => searchInputRef.current?.focus());
    };
    const closeSearch = () => {
        setSearchOpen(false);
        setSearchQuery('');
    };

    const [expandedLists, setExpandedLists] = useState<Set<string>>(() => new Set());
    const toggleExpandedList = useCallback((key: string) => {
        setExpandedLists((prev) => {
            const next = new Set(prev);
            if (next.has(key)) next.delete(key);
            else next.add(key);
            return next;
        });
    }, []);

    const capConversations = useCallback(
        (key: string, list: KanbanConversation[]) => {
            const expanded = expandedLists.has(key);
            if (list.length <= 7) return { visible: list, hidden: 0 };
            if (expanded) return { visible: list, hidden: list.length - 7 };
            return { visible: list.slice(0, 7), hidden: list.length - 7 };
        },
        [expandedLists],
    );

    const toggleSection = (id: string) =>
        setCollapsed((prev) => {
            const next = new Set(prev);
            if (next.has(id)) next.delete(id);
            else next.add(id);
            return next;
        });

    const revealSection = (id: string) =>
        setCollapsed((prev) => {
            if (!prev.has(id)) return prev;
            const next = new Set(prev);
            next.delete(id);
            return next;
        });

    const startProjectRename = (project: KanbanBoard) => {
        setEditingProjectId(project.id);
        setProjectDraft(project.name);
    };
    const commitProjectRename = (id: string) => {
        kanban.renameBoard(id, projectDraft);
        setEditingProjectId(null);
        setProjectDraft('');
    };
    const cancelProjectRename = () => {
        setEditingProjectId(null);
        setProjectDraft('');
    };

    const startChatRename = (conversation: KanbanConversation) => {
        setEditingChatId(conversation.id);
        setChatDraft(conversation.title);
    };
    const commitChatRename = (id: string) => {
        engine.renameConversation(id, chatDraft);
        setEditingChatId(null);
        setChatDraft('');
    };
    const cancelChatRename = () => {
        setEditingChatId(null);
        setChatDraft('');
    };

    const handleNewChat = () => {
        // newChat ensures a project (active → most recent → fresh) and returns it,
        // so we can make sure it's expanded for the new chat to land in.
        const boardId = engine.newChat();
        revealSection(boardId);
    };

    // The project row's "+" — starts a new chat bound to THIS project (newChat
    // rebinds an unused empty chat rather than stacking blanks, same as the
    // no-arg call above and Code's equivalent project-row "+").
    const handleNewChatInProject = (project: KanbanBoard) => {
        engine.newChat(project.id);
        revealSection(project.id);
    };

    const handleNewProject = () => {
        const board = kanban.createBoard(); // seeds To Do + Done, opens it
        // Auto-join: a project created while a Space filter is active joins that
        // Space — otherwise the project the user just made would vanish from the
        // filtered list they are looking at. (Only this sidebar path auto-joins;
        // other creation surfaces — the chat-pane project picker, the AI agent,
        // .aip boards tools — have no Space context.)
        if (activeSpace) kanban.addProjectToSpace(activeSpace.id, board.id);
        revealSection(board.id);
        // Switch the current chat to a new chat within the new project, so the
        // user lands in a fresh conversation scoped to the board they just made.
        engine.newChat(board.id);
        startProjectRename(board);
    };

    // ── Spaces ─────────────────────────────────────────────────────────────────
    // Selecting a Space scopes the project list to its members (the filter above)
    // AND opens the Space's most recently opened project, so the board is there
    // without a second click (see `handleSpaceClick` below — the bubble's onClick).
    // Clicking the already-active Space (or the All bubble) returns to the full
    // list. New Spaces auto-select on create so the payoff is instant.
    const setActiveSpace = (space: { id: string } | null) => setActiveSpaceId(space?.id ?? null);
    const toggleSpace = (space: { id: string }) => {
        setActiveSpaceId((current) => (current === space.id ? null : space.id));
    };
    const createSpace = (name: string, accent: string, projectIds: string[]) => {
        const space = kanban.createSpace(name, accent, projectIds);
        setActiveSpaceId(space.id);
    };
    // Live count of a Space's members that still exist (dead ids are lazily
    // ignored — no cleanup pass), for the bubble tooltip.
    const liveMemberCount = (space: { projectIds: string[] }): number => {
        let count = 0;
        for (const id of space.projectIds) if (boardIds.has(id)) count += 1;
        return count;
    };

    // Opening a chat also opens its project's board, so the board pane follows the
    // conversation. Orphan chats (no valid project) just open the conversation.
    const openChat = (conversation: KanbanConversation) => {
        engine.setActiveConversationId(conversation.id);
        if (conversation.boardId && boardIds.has(conversation.boardId)) {
            kanban.setActiveBoardId(conversation.boardId);
        }
    };

    // Opening a project switches the board pane to it AND brings up that project's
    // most recent chat, so the chat pane follows the project instead of staying on a
    // conversation that belongs to a different one. If the project has no started
    // chats, open a fresh chat bound to it (newChat also makes it the active board).
    const openProject = (project: KanbanBoard) => {
        revealSection(project.id);
        const recent = chatsForProject(project.id)[0];
        // openChat follows the chat's board (== project.id) so the board pane syncs.
        if (recent) openChat(recent);
        else engine.newChat(project.id);
    };

    // ── Space click = filter AND shortcut ─────────────────────────────────────
    // Clicking a Space bubble scopes the list to its members (the filter above)
    // and ALSO opens the member board the user most recently opened, so the board
    // they want is already on screen — no second click on the project row.
    // "Most recently opened" is the sort's own recency key (`boardOpenedAt`),
    // so the auto-opened board is the top of the Recent list. It reuses
    // openProject, which means the result is IDENTICAL to having clicked that
    // project: same board pane, same chat pane following it, same expansion.
    const openMostRecentlyOpenedInSpace = (space: KanbanSpace) => {
        const target = mostRecentlyOpenedMember(boards, space);
        // No living members → nothing to open; the sidebar keeps its
        // "No projects in ... yet" hint and this stays a pure filter change.
        if (!target) return;
        // Already the open board → no-op. Re-running openProject here would
        // yank the chat pane onto this project's most recent chat even though
        // the user is already looking at the right board.
        if (target.id === activeBoardId) return;
        openProject(target);
    };
    // The toggle still owns the filter state (clicking the already-active Space
    // returns to All) — leaving a Space is a pure filter change, so nothing is
    // auto-opened on the way out. While a search query is active the visible
    // list is search-scoped, so opening a board that may not even be in it would
    // fight the user's intent: filter only. A reorder drag lands its own click on
    // whichever bubble the pointer ends over — that ONE click is swallowed (see
    // startSpaceDrag) so a drop never also toggles the filter.
    const handleSpaceClick = (space: KanbanSpace) => {
        if (suppressSpaceClickRef.current === space.id) {
            suppressSpaceClickRef.current = null;
            return;
        }
        const activating = activeSpaceId !== space.id;
        toggleSpace(space);
        if (activating && !isSearching) openMostRecentlyOpenedInSpace(space);
    };

    // ── Space bubble drag = reorder (click-hold, move left/right) ────────────
    // The pointer gesture the owner asked for: press a bubble, move sideways,
    // and the row reorders live under the pointer; release commits it through
    // the store (persisted via the kanban_spaces domain saver + reconciled
    // cross-window, see kanbanSpaceOrder.ts for why order is a FIELD).
    const startSpaceDrag = (space: KanbanSpace, event: React.PointerEvent<HTMLButtonElement>) => {
        // Primary button only: right-click stays "edit", and one drag at a time.
        if (event.button !== 0 || spaceDragRef.current) return;
        const row = spacesRowRef.current;
        if (!row) return;
        // Boxes are captured ONCE, at press time. The preview re-renders the row
        // under the pointer, so re-measuring live would feed the preview back into
        // the pointer math — see spaceDropIndex.
        const boxes: SpaceBubbleBox[] = [];
        row.querySelectorAll<HTMLElement>('[data-space-id]').forEach((el) => {
            const id = el.dataset.spaceId;
            if (!id) return;
            const rect = el.getBoundingClientRect();
            boxes.push({ id, left: rect.left, top: rect.top, width: rect.width, height: rect.height });
        });
        const drag = {
            id: space.id,
            startX: event.clientX,
            startY: event.clientY,
            moved: false,
            reordered: false,
            boxes,
            previewIds: displaySpaces.map((entry) => entry.id),
        };
        spaceDragRef.current = drag;

        const onMove = (moveEvent: PointerEvent) => {
            const current = spaceDragRef.current;
            if (!current) return;
            if (!current.moved) {
                // Below the threshold this is still a plain click-to-filter press.
                const dx = moveEvent.clientX - current.startX;
                const dy = moveEvent.clientY - current.startY;
                if (Math.abs(dx) < SPACE_DRAG_THRESHOLD_PX && Math.abs(dy) < SPACE_DRAG_THRESHOLD_PX) return;
                current.moved = true;
                setDraggingSpaceId(current.id);
                // No text selection while the button is held.
                document.body.style.userSelect = 'none';
            }
            moveEvent.preventDefault();
            const nextIds = moveIdToIndex(
                current.previewIds,
                current.id,
                spaceDropIndex(current.boxes, current.id, moveEvent.clientX, moveEvent.clientY),
            );
            if (nextIds.join(',') !== current.previewIds.join(',')) {
                current.previewIds = nextIds;
                // A REAL reorder (not just a shaky press) — only these swallow the
                // release's click, so an accidental 4px jiggle still filters.
                current.reordered = true;
                setSpacePreviewIds(nextIds);
            }
        };
        const finish = (commit: boolean) => {
            spaceDragCleanupRef.current?.();
            const current = spaceDragRef.current;
            spaceDragRef.current = null;
            document.body.style.userSelect = '';
            setDraggingSpaceId(null);
            setSpacePreviewIds(null);
            if (commit && current?.reordered) {
                // The drop's own click must not re-filter the sidebar. The flag is
                // set at RELEASE (not when the first preview moved — a long drag
                // would otherwise outlive its own timer) and cleared on a short
                // timer in case the browser sends no click at all (the pointer may
                // end on another element).
                suppressSpaceClickRef.current = current.id;
                window.setTimeout(() => {
                    if (suppressSpaceClickRef.current === current.id) suppressSpaceClickRef.current = null;
                }, 300);
                kanban.reorderSpaces(current.previewIds);
            }
        };
        const onUp = () => finish(true);
        const onCancel = () => finish(false);
        // Document listeners are the real net: they keep the drag alive when the
        // pointer outruns the 26px bubble (or leaves it entirely).
        document.addEventListener('pointermove', onMove);
        document.addEventListener('pointerup', onUp);
        document.addEventListener('pointercancel', onCancel);
        spaceDragCleanupRef.current = () => {
            document.removeEventListener('pointermove', onMove);
            document.removeEventListener('pointerup', onUp);
            document.removeEventListener('pointercancel', onCancel);
            spaceDragCleanupRef.current = null;
        };
        // Capture keeps the stream pinned to this button even if the pointer
        // leaves it; the document listeners above are the real guarantee.
        event.currentTarget.setPointerCapture?.(event.pointerId);
    };

    // Unmount mid-drag (section switch, window close) must not leave the document
    // listeners — or the no-select override — behind.
    useEffect(
        () => () => {
            spaceDragCleanupRef.current?.();
            document.body.style.userSelect = '';
        },
        [],
    );

    // Drag a chat onto a project (or "No project") to move it there. `key` keys the
    // hover highlight (a project id or the No-project sentinel); `boardId` is what
    // the chat's boardId becomes (null = orphan).
    const chatDropHandlers = (key: string, boardId: string | null) => ({
        onDragOver: (event: React.DragEvent) => {
            if (!draggingChatId) return; // only our chat drags are droppable here
            event.preventDefault();
            event.dataTransfer.dropEffect = 'move';
            if (dropTargetKey !== key) setDropTargetKey(key);
        },
        onDragLeave: (event: React.DragEvent) => {
            if (!event.currentTarget.contains(event.relatedTarget as Node)) {
                setDropTargetKey((current) => (current === key ? null : current));
            }
        },
        onDrop: (event: React.DragEvent) => {
            event.preventDefault();
            const id = event.dataTransfer.getData('text/chatoss-kanban-chat') || draggingChatId;
            setDropTargetKey(null);
            setDraggingChatId(null);
            if (!id) return;
            engine.moveConversationToBoard(id, boardId);
            if (boardId) revealSection(boardId); // expand so the moved chat is visible
        },
    });

    const requestDeleteProject = (project: KanbanBoard) => {
        setConfirm({
            title: 'Delete project',
            message: `Delete “${project.name}”? Its columns and cards will be removed, and its chats move to “No project”. This can't be undone.`,
            onConfirm: () => {
                kanban.deleteBoard(project.id);
                setConfirm(null);
            },
        });
    };

    const menuProject = projectMenu ? boards.find((board) => board.id === projectMenu.id) ?? null : null;
    const menuChat = chatMenu ? conversations.find((c) => c.id === chatMenu.id) ?? null : null;

    const renderChatRow = (conversation: KanbanConversation) => {
        const editing = editingChatId === conversation.id;
        // Live LOCAL run status wins; then a run in another window; otherwise green
        // if it finished unread, else idle.
        const status: ConversationStatus =
            runStatusById[conversation.id] ??
            remoteRun.get(conversation.id)?.status ??
            (conversation.unread ? 'done' : 'idle');
        return (
            <div
                key={conversation.id}
                data-conversation-id={conversation.id}
                className={`conversation-row ${conversation.id === activeConversationId ? 'active' : ''} ${
                    chatMenu?.id === conversation.id ? 'menu-open' : ''
                } ${editing ? 'editing' : ''} ${draggingChatId === conversation.id ? 'dragging' : ''}`}
                draggable={!editing}
                onDragStart={(event) => {
                    event.dataTransfer.setData('text/chatoss-kanban-chat', conversation.id);
                    event.dataTransfer.effectAllowed = 'move';
                    setDraggingChatId(conversation.id);
                }}
                onDragEnd={() => {
                    setDraggingChatId(null);
                    setDropTargetKey(null);
                }}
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
                            onDoubleClick={() => startChatRename(conversation)}
                            onContextMenu={(event) => {
                                event.preventDefault();
                                setChatMenu({ id: conversation.id, rect: event.currentTarget.getBoundingClientRect() });
                            }}
                        >
                            <ConversationStatusDot status={status} />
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
                                setChatMenu((current) => (current?.id === conversation.id ? null : { id: conversation.id, rect }));
                            }}
                        >
                            <DotsIcon />
                        </button>
                    </>
                )}
            </div>
        );
    };

    const renderProject = (project: KanbanBoard) => {
        const expanded = isSearching || !collapsed.has(project.id);
        const chats = isSearching ? chatsForProjectSearch(project.id) : chatsForProject(project.id);
        const editing = editingProjectId === project.id;
        const isActive = project.id === activeBoardId;

        return (
            <div
                className={`kanban-lib-group ${dropTargetKey === project.id ? 'drop-target' : ''}`}
                key={project.id}
                {...chatDropHandlers(project.id, project.id)}
            >
                <div
                    className={`kanban-lib-project ${isActive ? 'active' : ''} ${editing ? 'editing' : ''}`}
                >
                    <button
                        className="kanban-lib-caret-btn"
                        type="button"
                        aria-label={expanded ? 'Collapse project' : 'Expand project'}
                        aria-expanded={expanded}
                        onClick={() => toggleSection(project.id)}
                    >
                        <Caret open={expanded} />
                    </button>
                    {editing ? (
                        <input
                            className="conversation-rename-input"
                            autoFocus
                            value={projectDraft}
                            onChange={(event) => setProjectDraft(event.target.value)}
                            onFocus={(event) => event.currentTarget.select()}
                            onBlur={() => commitProjectRename(project.id)}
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
                                    commitProjectRename(project.id);
                                } else if (event.key === 'Escape') {
                                    event.preventDefault();
                                    cancelProjectRename();
                                }
                            }}
                        />
                    ) : (
                        <>
                            <button
                                className="kanban-lib-project-open"
                                type="button"
                                onClick={() => openProject(project)}
                                onDoubleClick={() => startProjectRename(project)}
                                onContextMenu={(event) => {
                                    event.preventDefault();
                                    setProjectMenu({ id: project.id, rect: event.currentTarget.getBoundingClientRect() });
                                }}
                            >
                                <span className="kanban-lib-project-name">{project.name}</span>
                            </button>
                            <button
                                type="button"
                                className="kanban-lib-add"
                                aria-label={`New chat in ${project.name}`}
                                title="New chat in this project"
                                onClick={() => handleNewChatInProject(project)}
                            >
                                +
                            </button>
                        </>
                    )}
                </div>
                {expanded && (
                    <div className="kanban-lib-chats">
                        {(() => {
                            const { visible, hidden } = capConversations(`project:${project.id}`, chats);
                            return (
                                <>
                                    {visible.map(renderChatRow)}
                                    <ShowAll
                                        hidden={hidden}
                                        expanded={expandedLists.has(`project:${project.id}`)}
                                        onToggle={() => toggleExpandedList(`project:${project.id}`)}
                                    />
                                    {chats.length === 0 && <div className="kanban-lib-empty-chats">No chats yet</div>}
                                </>
                            );
                        })()}
                    </div>
                )}
            </div>
        );
    };

    const renderNoProject = () => {
        const expanded = isSearching || !collapsed.has(NO_PROJECT_ID);
        const chats = isSearching ? searchedOrphanChats : orphanChats;
        return (
            <div
                className={`kanban-lib-group ${dropTargetKey === NO_PROJECT_ID ? 'drop-target' : ''}`}
                key={NO_PROJECT_ID}
                {...chatDropHandlers(NO_PROJECT_ID, null)}
            >
                <div className="kanban-lib-project is-noproject">
                    <button
                        className="kanban-lib-caret-btn"
                        type="button"
                        aria-label={expanded ? 'Collapse' : 'Expand'}
                        aria-expanded={expanded}
                        onClick={() => toggleSection(NO_PROJECT_ID)}
                    >
                        <Caret open={expanded} />
                    </button>
                    <button className="kanban-lib-project-open" type="button" onClick={() => toggleSection(NO_PROJECT_ID)}>
                        <span className="kanban-lib-project-name kanban-lib-noproject-name">No project</span>
                        <span className="kanban-lib-count">{chats.length}</span>
                    </button>
                </div>
                {expanded && (
                    <div className="kanban-lib-chats">
                        {(() => {
                            const { visible, hidden } = capConversations('no-project', chats);
                            return (
                                <>
                                    {visible.map(renderChatRow)}
                                    <ShowAll
                                        hidden={hidden}
                                        expanded={expandedLists.has('no-project')}
                                        onToggle={() => toggleExpandedList('no-project')}
                                    />
                                </>
                            );
                        })()}
                    </div>
                )}
            </div>
        );
    };

    return (
        <aside className="kanban-library" data-tauri-drag-region>
            <div className="sidebar-menu kanban-library-actions">
                <button className="sidebar-menu-row" type="button" onClick={handleNewChat}>
                    <span className="sidebar-menu-icon">
                        <ComposeIcon />
                    </span>
                    <span>New chat</span>
                </button>
                <button className="sidebar-menu-row" type="button" onClick={handleNewProject}>
                    <span className="sidebar-menu-icon">
                        <NewProjectIcon />
                    </span>
                    <span>New project</span>
                </button>
                <button className="sidebar-menu-row" type="button" onClick={searchOpen ? closeSearch : openSearch}>
                    <span className="sidebar-menu-icon">
                        <SearchIcon />
                    </span>
                    <span>{searchOpen ? 'Close search' : 'Search'}</span>
                </button>
                {/* Spaces — a section of filter bubbles between Search and the
                    sort control (owner's placement spec). The ＋ circle opens the
                    create sheet; the All pill appears once any Space exists. The
                    row wraps (a Space is never hidden behind an overflow menu);
                    right-click a Space bubble to edit it; CLICK-HOLD a bubble and
                    move left/right to reorder the row (pointer drag — the row
                    reorders live, the drop persists through the store). Clicking a
                    bubble filters AND opens the Space's most recently opened
                    project (handleSpaceClick — the All pill stays filter-only). */}
                <div className="kanban-lib-spaces">
                    <div className="kanban-lib-spaces-title">Spaces</div>
                    <div className="kanban-lib-spaces-row" ref={spacesRowRef}>
                        {spaces.length > 0 && (
                            <button
                                type="button"
                                className={`kanban-space-bubble is-all ${activeSpace ? '' : 'active'}`}
                                title="All projects"
                                onClick={() => setActiveSpace(null)}
                            >
                                All
                            </button>
                        )}
                        {displaySpaces.map((space) => {
                            const count = liveMemberCount(space);
                            return (
                                <button
                                    key={space.id}
                                    type="button"
                                    className={`kanban-space-bubble ${activeSpaceId === space.id ? 'active' : ''} ${draggingSpaceId === space.id ? 'is-dragging' : ''}`}
                                    style={{ background: space.accent, color: readableTextOn(space.accent) }}
                                    title={`${space.name} — ${count} ${count === 1 ? 'project' : 'projects'} (opens its most recent project; click-hold and move left/right to reorder; right-click to edit)`}
                                    aria-label={`Space: ${space.name}`}
                                    aria-pressed={activeSpaceId === space.id}
                                    data-space-id={space.id}
                                    onPointerDown={(event) => startSpaceDrag(space, event)}
                                    onClick={() => handleSpaceClick(space)}
                                    onContextMenu={(event) => {
                                        event.preventDefault();
                                        setSpaceModal({ mode: 'edit', spaceId: space.id });
                                    }}
                                >
                                    {spaceInitial(space.name)}
                                </button>
                            );
                        })}
                        <button
                            type="button"
                            className="kanban-space-bubble is-add"
                            title="New space"
                            aria-label="New space"
                            onClick={() => setSpaceModal({ mode: 'create' })}
                        >
                            +
                        </button>
                    </div>
                </div>
                <div className="kanban-lib-sort-row">
                    <div className="kanban-lib-sort-toggle" role="group" aria-label="Sort projects">
                        <button
                            type="button"
                            className={projectSort === 'recent' ? 'active' : ''}
                            aria-pressed={projectSort === 'recent'}
                            onClick={() => pickProjectSort('recent')}
                        >
                            Recent
                        </button>
                        <button
                            type="button"
                            className={projectSort === 'az' ? 'active' : ''}
                            aria-pressed={projectSort === 'az'}
                            onClick={() => pickProjectSort('az')}
                        >
                            A–Z
                        </button>
                    </div>
                </div>
            </div>

            {searchOpen && (
                <label className="conversation-search">
                    <span className="search-mark" aria-hidden="true" />
                    <input
                        ref={searchInputRef}
                        type="search"
                        placeholder="Search projects and chats"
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

            <nav className="kanban-library-list" aria-label="Projects and chats">
                {searchedProjects.map(renderProject)}
                {searchedOrphanChats.length > 0 && renderNoProject()}
                {!isSearching && projects.length === 0 && orphanChats.length === 0 && (
                    <div className="empty-conversations">No projects yet — create one to start a board.</div>
                )}
                {/* A Space with no (living) members keeps its own hint instead of
                    the generic empty state — the projects still exist, they're just
                    not in this Space yet. */}
                {!isSearching && activeSpace && searchedProjects.length === 0 && (
                    <div className="kanban-lib-space-empty">
                        No projects in “{activeSpace.name}” yet.
                        <button
                            type="button"
                            className="kanban-lib-space-empty-add"
                            onClick={() => setSpaceModal({ mode: 'edit', spaceId: activeSpace.id })}
                        >
                            Add projects
                        </button>
                    </div>
                )}
                {isSearching &&
                    searchedProjects.length === 0 &&
                    searchedOrphanChats.length === 0 && (
                        <>
                            <div className="empty-conversations">
                                {activeSpace ? `No matches in “${activeSpace.name}”` : 'No matching projects or chats'}
                            </div>
                            {/* Search scopes to the active Space (a Space is also a
                                filter) — on a dead end, offer the escape: retry the
                                same query across ALL projects. */}
                            {activeSpace && (
                                <button
                                    type="button"
                                    className="kanban-search-escape"
                                    onClick={() => setActiveSpace(null)}
                                >
                                    Search all projects instead
                                </button>
                            )}
                        </>
                    )}
            </nav>

            {projectMenu && menuProject && (
                <KanbanRowMenu
                    anchor={projectMenu.rect}
                    deleteLabel="Delete project"
                    onRename={() => {
                        startProjectRename(menuProject);
                        setProjectMenu(null);
                    }}
                    onDelete={() => {
                        requestDeleteProject(menuProject);
                        setProjectMenu(null);
                    }}
                    onClose={() => setProjectMenu(null)}
                />
            )}

            {chatMenu && menuChat && (
                <KanbanRowMenu
                    anchor={chatMenu.rect}
                    deleteLabel="Delete chat"
                    unread={!!menuChat.unread}
                    onRename={() => {
                        startChatRename(menuChat);
                        setChatMenu(null);
                    }}
                    onMarkUnread={() => {
                        engine.markUnread(menuChat.id);
                        setChatMenu(null);
                    }}
                    onDelete={() => {
                        const chat = menuChat;
                        setChatMenu(null);
                        setConfirm({
                            title: 'Delete chat',
                            message: `Delete “${chat.title}”? This can't be undone.`,
                            onConfirm: () => {
                                engine.deleteConversation(chat.id);
                                setConfirm(null);
                            },
                        });
                    }}
                    onClose={() => setChatMenu(null)}
                />
            )}

            {spaceModal &&
                (spaceModal.mode === 'edit'
                    ? (() => {
                          // The Space being edited can vanish mid-edit (deleted in
                          // another window) — fall back to closing the sheet.
                          const space = spaces.find((candidate) => candidate.id === spaceModal.spaceId);
                          if (!space) {
                              setSpaceModal(null);
                              return null;
                          }
                          return (
                              <KanbanSpaceModal
                                  spaces={spaces}
                                  projects={boards}
                                  editing={space}
                                  onCancel={() => setSpaceModal(null)}
                                  onSubmit={(name, accent, projectIds) => {
                                      kanban.updateSpace(space.id, { name, accent, projectIds });
                                      setSpaceModal(null);
                                  }}
                                  onDelete={() => {
                                      setSpaceModal(null);
                                      setConfirm({
                                          title: 'Delete space',
                                          message: `Delete “${space.name}”? Only the Space is removed — its projects and chats are untouched. This can't be undone.`,
                                          onConfirm: () => {
                                              kanban.deleteSpace(space.id);
                                              setConfirm(null);
                                          },
                                      });
                                  }}
                              />
                          );
                      })()
                    : (
                          <KanbanSpaceModal
                              spaces={spaces}
                              projects={boards}
                              editing={null}
                              onCancel={() => setSpaceModal(null)}
                              onSubmit={(name, accent, projectIds) => {
                                  createSpace(name, accent, projectIds);
                                  setSpaceModal(null);
                              }}
                          />
                      ))}

            <ConfirmDialog
                open={confirm !== null}
                title={confirm?.title ?? ''}
                message={confirm?.message ?? ''}
                confirmLabel="Delete"
                danger
                onConfirm={() => confirm?.onConfirm()}
                onCancel={() => setConfirm(null)}
            />
        </aside>
    );
};

export default KanbanLibrarySidebar;
