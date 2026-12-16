// The Kanban store: a single hook that owns all project/board state (boards,
// project folders, spaces — user-named project groups that filter the library
// sidebar — and which board is active), persists it through the SQLite domain
// savers, and exposes a complete CRUD API.
//
// This API is the contract the parallel feature tasks depend on:
//   • Projects rail  → board + folder CRUD, active-board selection
//   • Board UI       → column + card CRUD, reordering, moving cards
//   • Kanban chat    → reads activeBoard + serializeBoardForContext (auto-context)
//   • Chat tools     → calls the same column/card mutators the UI uses
//   • @mentions      → getBoard + serializeBoardForContext
//
// Keep the surface stable. Tasks should consume these methods, not edit them, so
// work stays conflict-free. If you must extend it, ADD methods rather than
// changing existing signatures.

import { useCallback, useEffect, useMemo, useState } from 'react';
import type {
    KanbanBoard,
    KanbanCard,
    KanbanCardLabel,
    KanbanColumn,
    KanbanComment,
    KanbanFolder,
    KanbanLabel,
    KanbanLabelOption,
    KanbanSpace,
    KanbanSubtask,
} from './types';
import type { Attachment } from '../lib/images';
import {
    loadActiveBoardId,
    loadBoards,
    loadProjectFolders,
    loadSpaces,
    saveActiveBoardId,
    saveBoardsLocal,
    saveProjectFoldersLocal,
    saveSpacesLocal,
} from './storage';
import { DOMAIN_KANBAN_BOARDS, DOMAIN_KANBAN_FOLDERS, DOMAIN_KANBAN_SPACES } from '../lib/db';
import { useDbPersist } from '../lib/useDbPersist';
import { useDomainSync } from '../lib/useDomainSync';
import { trackAppUsed } from '../lib/analytics';
import { registerKanbanStore, unregisterKanbanStore } from '../lib/kanbanStoreRegistry';
import { applySpaceReorder, nextSpaceOrder } from './kanbanSpaceOrder';

export const createId = (): string => `${Date.now()}-${Math.random().toString(16).slice(2)}`;

const now = () => Date.now();

export interface KanbanStore {
    boards: KanbanBoard[];
    folders: KanbanFolder[];
    activeBoardId: string | null;
    activeBoard: KanbanBoard | null;
    setActiveBoardId: (id: string | null) => void;

    // Boards (projects). Returns the new board (with its seeded columns) so callers
    // — including the chat tool executor — can read the generated column ids.
    createBoard: (name?: string, folderId?: string | null) => KanbanBoard;
    renameBoard: (boardId: string, name: string) => void;
    deleteBoard: (boardId: string) => void;
    moveBoardToFolder: (boardId: string, folderId: string | null) => void;
    toggleBoardPinned: (boardId: string) => void;

    // Project folders
    createFolder: (name?: string) => string;
    renameFolder: (folderId: string, name: string) => void;
    deleteFolder: (folderId: string) => void;

    // Spaces — user-named groups of projects that filter the library sidebar.
    // Membership lives on the Space (many-to-many), so boards never change.
    // createSpace returns the new Space so the sidebar can select it immediately.
    spaces: KanbanSpace[];
    createSpace: (name: string, accent: string, projectIds: string[]) => KanbanSpace;
    updateSpace: (spaceId: string, patch: Partial<Pick<KanbanSpace, 'name' | 'accent' | 'projectIds'>>) => void;
    deleteSpace: (spaceId: string) => void;
    // Auto-join helper: adds a project to a Space (used when a project is created
    // while the sidebar is filtered to that Space, so the new project doesn't
    // vanish from the list the user is looking at). Idempotent.
    addProjectToSpace: (spaceId: string, projectId: string) => void;
    // Left/right drag-reorder of the Spaces row. Stamps a contiguous sortOrder
    // (0..n-1) on the named Spaces; only the rows that actually moved get a fresh
    // updatedAt, so the dirty-diff saver writes just those and the cross-window
    // reconcile accepts the new order (see kanbanSpaceOrder.ts).
    reorderSpaces: (orderedSpaceIds: string[]) => void;

    // Columns
    addColumn: (boardId: string, name: string) => string;
    renameColumn: (boardId: string, columnId: string, name: string) => void;
    deleteColumn: (boardId: string, columnId: string) => void;
    reorderColumns: (boardId: string, orderedColumnIds: string[]) => void;

    // Cards
    addCard: (
        boardId: string,
        columnId: string,
        card: {
            title: string;
            description?: string;
            subtasks?: KanbanSubtask[];
            labels?: KanbanCardLabel[];
            attachments?: Attachment[];
        },
        index?: number,
    ) => string;
    updateCard: (
        boardId: string,
        columnId: string,
        cardId: string,
        patch: Partial<Pick<KanbanCard, 'title' | 'description' | 'subtasks' | 'labels' | 'attachments'>>,
    ) => void;
    deleteCard: (boardId: string, columnId: string, cardId: string) => void;
    moveCard: (
        boardId: string,
        fromColumnId: string,
        toColumnId: string,
        cardId: string,
        toIndex: number,
    ) => void;
    // Check a card complete (or reopen it). Completing also moves it into the
    // board's Done column — created if the board doesn't have one.
    setCardComplete: (boardId: string, columnId: string, cardId: string, complete: boolean) => void;

    // Subtasks (a card's checklist). add returns the new subtask's id so callers —
    // including the chat tool executor — can mirror it.
    addSubtask: (boardId: string, columnId: string, cardId: string, title: string) => string;
    updateSubtask: (
        boardId: string,
        columnId: string,
        cardId: string,
        subtaskId: string,
        patch: Partial<Pick<KanbanSubtask, 'title' | 'completed'>>,
    ) => void;
    deleteSubtask: (boardId: string, columnId: string, cardId: string, subtaskId: string) => void;

    // Board-level labels (Asana "dropdown custom field" definitions). add* return
    // the new id. Deleting a label or option also clears any card selections that
    // referenced it, so no card is left pointing at a missing label/option.
    addLabel: (boardId: string, name: string) => string;
    renameLabel: (boardId: string, labelId: string, name: string) => void;
    deleteLabel: (boardId: string, labelId: string) => void;
    addLabelOption: (boardId: string, labelId: string, name: string, color: string) => string;
    updateLabelOption: (
        boardId: string,
        labelId: string,
        optionId: string,
        patch: Partial<Pick<KanbanLabelOption, 'name' | 'color'>>,
    ) => void;
    deleteLabelOption: (boardId: string, labelId: string, optionId: string) => void;

    // A card's chosen option for a label. setCardLabel replaces any existing choice
    // for that label; clearCardLabel removes the card's entry for it entirely.
    setCardLabel: (boardId: string, columnId: string, cardId: string, labelId: string, optionId: string) => void;
    clearCardLabel: (boardId: string, columnId: string, cardId: string, labelId: string) => void;

    // Comments (a card's note thread). Posted live, not via the editor draft. add
    // returns the new comment's id; author defaults to 'user' (the agent passes
    // 'agent'). update edits the text; both add and update stamp updatedAt.
    addComment: (
        boardId: string,
        columnId: string,
        cardId: string,
        text: string,
        author?: 'user' | 'agent',
    ) => string;
    updateComment: (boardId: string, columnId: string, cardId: string, commentId: string, text: string) => void;
    deleteComment: (boardId: string, columnId: string, cardId: string, commentId: string) => void;

    // Attachments (images + files on a card). Posted live, not via the editor draft.
    // addAttachment appends one attachment (the caller builds the Attachment — an
    // image's downscaled dataUrl, or a >5MB file's name-only placeholder) and
    // returns its id. removeAttachment drops one by id.
    addAttachment: (boardId: string, columnId: string, cardId: string, attachment: Attachment) => string;
    removeAttachment: (boardId: string, columnId: string, cardId: string, attachmentId: string) => void;

    // Helpers
    getBoard: (boardId: string) => KanbanBoard | undefined;
    // Markdown snapshot of a board, for injecting into chat context (auto-attach,
    // @mentions, and giving tool-calling models the current board state).
    serializeBoardForContext: (boardId: string) => string;
}

// Map over one board, bumping its updatedAt. Columns/cards updates flow through
// here so every mutation keeps the board's timestamp fresh for recency sorting.
const updateBoardColumns = (
    board: KanbanBoard,
    updater: (columns: KanbanColumn[]) => KanbanColumn[],
): KanbanBoard => ({ ...board, columns: updater(board.columns), updatedAt: now() });

// Replace one card (found by column + card id) with the result of `updater`,
// stamping the card's updatedAt and (via updateBoardColumns) the board's. Shared by
// every card-field mutation that isn't a full title/description rewrite — subtasks
// and label selections — so they all keep timestamps fresh the same way.
const mapCardInBoard = (
    board: KanbanBoard,
    columnId: string,
    cardId: string,
    updater: (card: KanbanCard) => KanbanCard,
): KanbanBoard =>
    updateBoardColumns(board, (columns) =>
        columns.map((column) =>
            column.id === columnId
                ? {
                      ...column,
                      cards: column.cards.map((card) =>
                          card.id === cardId ? { ...updater(card), updatedAt: now() } : card,
                      ),
                  }
                : column,
        ),
    );

// Replace the board's label list with the result of `updater` (treating a missing
// list as empty), bumping updatedAt. For label-definition edits only; edits that
// also touch card selections (deleting a label/option) map columns directly.
const updateBoardLabels = (
    board: KanbanBoard,
    updater: (labels: KanbanLabel[]) => KanbanLabel[],
): KanbanBoard => ({ ...board, labels: updater(board.labels ?? []), updatedAt: now() });

// Turn a card's stored label ids back into "Label: Option" text; entries whose
// label or option no longer exist are skipped (treated as cleared).
const cardLabelSummary = (card: KanbanCard, labelById: Map<string, KanbanLabel>): string => {
    const chips = (card.labels ?? [])
        .map((selection) => {
            const label = labelById.get(selection.labelId);
            const option = label?.options.find((entry) => entry.id === selection.optionId);
            return label && option ? `[${label.name}: ${option.name}]` : null;
        })
        .filter((chip): chip is string => chip !== null);
    return chips.length ? ` ${chips.join(' ')}` : '';
};

// One card's snapshot line: [id] position. [ ] **Title** [Label: Option] : description.
// The card's internal id is shown in brackets before the position number so an
// orchestrator can pass it as spawn_subagent's card_id (the engine moves that card
// to In Progress / In Review). The Kanban chat agent ignores the id and still
// addresses cards by title/position; the bracket is purely additional, not a
// replacement. The 1-based position lets the model refer to a card by its number
// when titles collide (see resolveCard's numeric fallback).
const cardLine = (card: KanbanCard, index: number, labelById: Map<string, KanbanLabel>): string => {
    const box = card.completed ? '[x]' : '[ ]';
    return `[${card.id}] ${index + 1}. ${box} **${card.title}**${cardLabelSummary(card, labelById)}${
        card.description ? `: ${card.description}` : ''
    }`;
};

// Indented detail lines under a card: subtasks, comments, attachments. Shared by
// serializeBoard and serializeColumnDetail so the two formats can't drift.
const pushCardDetail = (lines: string[], card: KanbanCard): void => {
    // One indented line summarizing the checklist, with a done/total count.
    const subtasks = card.subtasks ?? [];
    if (subtasks.length) {
        const done = subtasks.filter((subtask) => subtask.completed).length;
        const items = subtasks.map((subtask) => `${subtask.completed ? '[x]' : '[ ]'} ${subtask.title}`).join('; ');
        lines.push(`   - Subtasks (${done}/${subtasks.length}): ${items}`);
    }
    // Numbered comments with author, so the agent can edit/delete one by its
    // number; long notes are capped to keep the snapshot compact.
    const comments = card.comments ?? [];
    if (comments.length) {
        const items = comments
            .map((comment, i) => {
                const text = comment.text.replace(/\s+/g, ' ').trim();
                const capped = text.length > 100 ? `${text.slice(0, 100)}…` : text;
                return `${i + 1}. (${comment.author}) ${capped}`;
            })
            .join('  ');
        lines.push(`   - Comments (${comments.length}): ${items}`);
    }
    // Numbered attachments, so the agent can remove one by its number. Image
    // attachments are marked "(image)"; >5MB file placeholders (no dataUrl)
    // are marked "(file)". The base64 payload is never inlined.
    const attachments = card.attachments ?? [];
    if (attachments.length) {
        const items = attachments
            .map((att, i) => {
                const kind = att.dataUrl ? '(image)' : '(file)';
                return `${i + 1}. ${kind} ${att.name}`;
            })
            .join('  ');
        lines.push(`   - Attachments (${attachments.length}): ${items}`);
    }
};

export const serializeBoard = (board: KanbanBoard): string => {
    const lines: string[] = [`# Kanban board: ${board.name}`];

    // Legend of the board's labels and their options, so a tool-calling model knows
    // the valid names to address (it only ever sees names, never ids).
    const labels = board.labels ?? [];
    if (labels.length) {
        lines.push('', '## Label definitions');
        for (const label of labels) {
            const options = label.options.length ? label.options.map((option) => option.name).join(', ') : '(no options)';
            lines.push(`- ${label.name}: ${options}`);
        }
    }

    const labelById = new Map(labels.map((label) => [label.id, label]));

    if (board.columns.length === 0) {
        lines.push('', '_(no columns yet)_');
        return lines.join('\n');
    }
    for (const column of board.columns) {
        lines.push('', `## ${column.name} (${column.cards.length})`);
        if (column.cards.length === 0) {
            lines.push('_(empty)_');
            continue;
        }
        column.cards.forEach((card, index) => {
            lines.push(cardLine(card, index, labelById));
            pushCardDetail(lines, card);
        });
    }
    return lines.join('\n');
};

// Compact form of a board for a tool result that must fit the per-result cap
// (lib/context.ts MAX_TOOL_RESULT_CHARS): every column and every card title
// survives — the structure the agent addresses by name — while per-card detail
// (descriptions, subtask/comment/attachment items) is elided to counts. The
// drill-in hint sits right under the header so it survives even a further raw
// cut, and points the model at get_board's "column" argument for full detail.
export const serializeBoardCompact = (board: KanbanBoard): string => {
    const lines: string[] = [
        `# Kanban board: ${board.name}`,
        '',
        '_This board is too large for one result — call get_board with "column": "<name>" to read a column with full detail._',
    ];

    const labels = board.labels ?? [];
    if (labels.length) {
        lines.push('', '## Label definitions');
        for (const label of labels) {
            const options = label.options.length ? label.options.map((option) => option.name).join(', ') : '(no options)';
            lines.push(`- ${label.name}: ${options}`);
        }
    }

    const labelById = new Map(labels.map((label) => [label.id, label]));

    if (board.columns.length === 0) {
        lines.push('', '_(no columns yet)_');
        return lines.join('\n');
    }
    for (const column of board.columns) {
        lines.push('', `## ${column.name} (${column.cards.length})`);
        if (column.cards.length === 0) {
            lines.push('_(empty)_');
            continue;
        }
        column.cards.forEach((card, index) => {
            const box = card.completed ? '[x]' : '[ ]';
            const description = card.description
                ? `: ${card.description.length > 80 ? `${card.description.slice(0, 80)}…` : card.description}`
                : '';
            const counts: string[] = [];
            const subtasks = card.subtasks ?? [];
            if (subtasks.length) {
                const done = subtasks.filter((subtask) => subtask.completed).length;
                counts.push(`Subtasks ${done}/${subtasks.length}`);
            }
            const comments = card.comments ?? [];
            if (comments.length) counts.push(`Comments ${comments.length}`);
            const attachments = card.attachments ?? [];
            if (attachments.length) counts.push(`Attachments ${attachments.length}`);
            const suffix = counts.length ? ` — ${counts.join('; ')}` : '';
            lines.push(
                `[${card.id}] ${index + 1}. ${box} **${card.title}**${cardLabelSummary(card, labelById)}${description}${suffix}`,
            );
        });
    }
    return lines.join('\n');
};

// Full detail for ONE column — get_board's "column" drill-in, so a model facing a
// compacted board can read a specific column with descriptions, subtasks,
// comments, and attachments, in the same format serializeBoard uses.
export const serializeColumnDetail = (board: KanbanBoard, column: KanbanColumn): string => {
    const lines: string[] = [`# Kanban board: ${board.name}`, '', `## ${column.name} (${column.cards.length})`];
    if (column.cards.length === 0) {
        lines.push('_(empty)_');
        return lines.join('\n');
    }
    const labelById = new Map((board.labels ?? []).map((label) => [label.id, label]));
    column.cards.forEach((card, index) => {
        lines.push(cardLine(card, index, labelById));
        pushCardDetail(lines, card);
    });
    return lines.join('\n');
};

export function useKanbanStore(): KanbanStore {
    const [boards, setBoards] = useState<KanbanBoard[]>(loadBoards);
    const [folders, setFolders] = useState<KanbanFolder[]>(loadProjectFolders);
    const [spaces, setSpaces] = useState<KanbanSpace[]>(loadSpaces);
    const [activeBoardId, setActiveBoardIdState] = useState<string | null>(loadActiveBoardId);

    // SQLite is the durable authority: the domain savers upsert only the board/folder
    // whose object reference changed (boards mutate one at a time, so a card edit
    // writes one row). Boards aren't streamed, so `streaming` is always false —
    // every change persists immediately. Browser preview falls back to localStorage.
    useDbPersist(DOMAIN_KANBAN_BOARDS, boards, false, saveBoardsLocal);
    useDbPersist(DOMAIN_KANBAN_FOLDERS, folders, false, saveProjectFoldersLocal);
    // Spaces persist like folders: tiny eager rows, one write per edit.
    useDbPersist(DOMAIN_KANBAN_SPACES, spaces, false, saveSpacesLocal);
    // Receive cross-window writes (Phase 4 ②): another window adding/moving a card
    // or renaming a project folds in here. Boards carry no messages (eager domain),
    // so the whole row is replaced; active-board selection stays valid by id.
    useDomainSync(DOMAIN_KANBAN_BOARDS, setBoards);
    useDomainSync(DOMAIN_KANBAN_FOLDERS, setFolders);
    useDomainSync(DOMAIN_KANBAN_SPACES, setSpaces);
    useEffect(() => saveActiveBoardId(activeBoardId), [activeBoardId]);

    // Selecting a board stamps `lastClickedAt` so it floats to the top of the
    // "recent" project list — clicking a board (or opening one of its chats, which
    // also calls setActiveBoardId) should move it to the top, like a recent filter.
    // `lastClickedAt` is the sidebar's ONLY position input, so this is the only
    // place a board can change position from. (`updatedAt` is bumped alongside it
    // for the cross-window sync's last-write-wins, but is no longer read by the
    // sort — every card/column/label mutation bumps it, including the ~29 the
    // agent performs per turn, which is what reordered the list mid-run.)
    // We only stamp when the id actually changes and exists; the sidebar's sort
    // reorders the VIEW, so the array order stays stable.
    const setActiveBoardId = useCallback(
        (id: string | null) => {
            setActiveBoardIdState(id);
            if (id) {
                setBoards((prev) =>
                    prev.map((board) =>
                        board.id === id && board.id !== activeBoardId
                            ? { ...board, lastClickedAt: now(), updatedAt: now() }
                            : board,
                    ),
                );
            }
        },
        [activeBoardId],
    );

    // Shared helper: replace one board by id with the result of `updater`.
    const patchBoard = useCallback((boardId: string, updater: (board: KanbanBoard) => KanbanBoard) => {
        setBoards((prev) => prev.map((board) => (board.id === boardId ? updater(board) : board)));
    }, []);

    const createBoard = useCallback((name = 'Untitled project', folderId: string | null = null): KanbanBoard => {
        // Seed every board with four columns — To Do, In Progress, In Review, Done —
        // so there's always a place to start work, a column for work in flight, a
        // column for work awaiting review, and a target for completed cards.
        const board: KanbanBoard = {
            id: createId(),
            name,
            columns: [
                { id: createId(), name: 'To Do', cards: [] },
                { id: createId(), name: 'In Progress', cards: [] },
                { id: createId(), name: 'In Review', cards: [] },
                { id: createId(), name: 'Done', cards: [] },
            ],
            folderId,
            createdAt: now(),
            updatedAt: now(),
            // Seed the position key at creation so a brand-new board sorts to the
            // top of "recent" immediately (it is also activated below).
            lastClickedAt: now(),
        };
        setBoards((prev) => [board, ...prev]);
        setActiveBoardIdState(board.id);
        return board;
    }, []);

    const renameBoard = useCallback(
        (boardId: string, name: string) => {
            const trimmed = name.trim();
            patchBoard(boardId, (board) => ({ ...board, name: trimmed || board.name, updatedAt: now() }));
        },
        [patchBoard],
    );

    const deleteBoard = useCallback((boardId: string) => {
        setBoards((prev) => prev.filter((board) => board.id !== boardId));
        setActiveBoardIdState((current) => (current === boardId ? null : current));
    }, []);

    const moveBoardToFolder = useCallback(
        (boardId: string, folderId: string | null) => {
            patchBoard(boardId, (board) => ({ ...board, folderId }));
        },
        [patchBoard],
    );

    const toggleBoardPinned = useCallback(
        (boardId: string) => {
            patchBoard(boardId, (board) => ({ ...board, pinned: !board.pinned }));
        },
        [patchBoard],
    );

    const createFolder = useCallback((name = 'New folder'): string => {
        const folder: KanbanFolder = { id: createId(), name, createdAt: now() };
        setFolders((prev) => [...prev, folder]);
        return folder.id;
    }, []);

    const renameFolder = useCallback((folderId: string, name: string) => {
        const trimmed = name.trim();
        setFolders((prev) =>
            prev.map((folder) => (folder.id === folderId ? { ...folder, name: trimmed || folder.name } : folder)),
        );
    }, []);

    // Deleting a folder keeps its boards — they fall back to the ungrouped list,
    // matching how chat folders behave.
    const deleteFolder = useCallback((folderId: string) => {
        setBoards((prev) =>
            prev.map((board) => (board.folderId === folderId ? { ...board, folderId: null } : board)),
        );
        setFolders((prev) => prev.filter((folder) => folder.id !== folderId));
    }, []);

    // ── Spaces ───────────────────────────────────────────────────────────────
    // Same shape as the folder CRUD above, plus membership on the Space itself.
    // Every mutation stamps updatedAt for the cross-window last-write-wins
    // reconcile, exactly like patchBoard does for boards.
    const patchSpace = useCallback((spaceId: string, updater: (space: KanbanSpace) => KanbanSpace) => {
        setSpaces((prev) => prev.map((space) => (space.id === spaceId ? updater(space) : space)));
    }, []);

    const createSpace = useCallback(
        (name: string, accent: string, projectIds: string[]): KanbanSpace => {
            const trimmed = name.trim();
            const space: KanbanSpace = {
                id: createId(),
                name: trimmed || 'Untitled space',
                accent,
                projectIds: [...projectIds],
                // Explicit order: appended after every existing Space (including
                // any still-unordered legacy rows, which are older) so a new Space
                // lands at the END of the row, exactly where the array append put
                // it. Two creates in one tick share a value; the stable display
                // sort then keeps their array order.
                sortOrder: nextSpaceOrder(spaces),
                createdAt: now(),
                updatedAt: now(),
            };
            setSpaces((prev) => [...prev, space]);
            return space;
        },
        [spaces],
    );

    const updateSpace = useCallback(
        (spaceId: string, patch: Partial<Pick<KanbanSpace, 'name' | 'accent' | 'projectIds'>>) => {
            patchSpace(spaceId, (space) => ({
                ...space,
                ...patch,
                // An edit that empties the name keeps the old one (matches renameBoard).
                name: patch.name !== undefined ? patch.name.trim() || space.name : space.name,
                updatedAt: now(),
            }));
        },
        [patchSpace],
    );

    // Deleting a Space keeps every project — membership lived on the Space, so
    // boards have nothing to clean up. They simply rejoin the unfiltered list.
    const deleteSpace = useCallback((spaceId: string) => {
        setSpaces((prev) => prev.filter((space) => space.id !== spaceId));
    }, []);

    const addProjectToSpace = useCallback(
        (spaceId: string, projectId: string) => {
            patchSpace(spaceId, (space) =>
                space.projectIds.includes(projectId)
                    ? space
                    : { ...space, projectIds: [...space.projectIds, projectId], updatedAt: now() },
            );
        },
        [patchSpace],
    );

    // Left/right drag-reorder of the Spaces row. The math is pure (and tested)
    // in kanbanSpaceOrder.ts; it only rewrites the rows whose slot changed, so a
    // drop that lands where the drag started persists (and broadcasts) nothing.
    const reorderSpaces = useCallback((orderedSpaceIds: string[]) => {
        const stamp = now();
        setSpaces((prev) => applySpaceReorder(prev, orderedSpaceIds, stamp));
    }, []);

    const addColumn = useCallback(
        (boardId: string, name: string): string => {
            const columnId = createId();
            patchBoard(boardId, (board) =>
                updateBoardColumns(board, (columns) => [...columns, { id: columnId, name, cards: [] }]),
            );
            return columnId;
        },
        [patchBoard],
    );

    const renameColumn = useCallback(
        (boardId: string, columnId: string, name: string) => {
            const trimmed = name.trim();
            patchBoard(boardId, (board) =>
                updateBoardColumns(board, (columns) =>
                    columns.map((column) =>
                        column.id === columnId ? { ...column, name: trimmed || column.name } : column,
                    ),
                ),
            );
        },
        [patchBoard],
    );

    const deleteColumn = useCallback(
        (boardId: string, columnId: string) => {
            patchBoard(boardId, (board) =>
                updateBoardColumns(board, (columns) => columns.filter((column) => column.id !== columnId)),
            );
        },
        [patchBoard],
    );

    const reorderColumns = useCallback(
        (boardId: string, orderedColumnIds: string[]) => {
            patchBoard(boardId, (board) =>
                updateBoardColumns(board, (columns) => {
                    const byId = new Map(columns.map((column) => [column.id, column]));
                    const reordered = orderedColumnIds
                        .map((id) => byId.get(id))
                        .filter((column): column is KanbanColumn => Boolean(column));
                    // Keep any columns not named in the order list (defensive).
                    const missing = columns.filter((column) => !orderedColumnIds.includes(column.id));
                    return [...reordered, ...missing];
                }),
            );
        },
        [patchBoard],
    );

    const addCard = useCallback(
        (
            boardId: string,
            columnId: string,
            card: {
                title: string;
                description?: string;
                subtasks?: KanbanSubtask[];
                labels?: KanbanCardLabel[];
                attachments?: Attachment[];
            },
            index?: number,
        ): string => {
            const cardId = createId();
            const newCard: KanbanCard = {
                id: cardId,
                title: card.title,
                description: card.description,
                // Only attach the optional collections when non-empty, so a plain
                // card stays shaped exactly as before (and serializes the same).
                ...(card.subtasks?.length ? { subtasks: card.subtasks } : {}),
                ...(card.labels?.length ? { labels: card.labels } : {}),
                ...(card.attachments?.length ? { attachments: card.attachments } : {}),
                createdAt: now(),
                updatedAt: now(),
            };
            patchBoard(boardId, (board) =>
                updateBoardColumns(board, (columns) =>
                    columns.map((column) =>
                        column.id === columnId
                            ? {
                                  ...column,
                                  // Insert at `index` when given (e.g. the column
                                  // header's "+" button drops a new task at the top);
                                  // otherwise append to the end, the long-standing
                                  // behavior every other caller relies on.
                                  cards:
                                      index !== undefined
                                          ? [
                                                ...column.cards.slice(0, index),
                                                newCard,
                                                ...column.cards.slice(index),
                                            ]
                                          : [...column.cards, newCard],
                              }
                            : column,
                    ),
                ),
            );
            // Product analytics: first user action of the day (once/day, silent).
            trackAppUsed('kanban_card_created');
            return cardId;
        },
        [patchBoard],
    );

    const updateCard = useCallback(
        (
            boardId: string,
            columnId: string,
            cardId: string,
            patch: Partial<Pick<KanbanCard, 'title' | 'description' | 'subtasks' | 'labels' | 'attachments'>>,
        ) => {
            patchBoard(boardId, (board) =>
                updateBoardColumns(board, (columns) =>
                    columns.map((column) =>
                        column.id === columnId
                            ? {
                                  ...column,
                                  cards: column.cards.map((card) =>
                                      card.id === cardId ? { ...card, ...patch, updatedAt: now() } : card,
                                  ),
                              }
                            : column,
                    ),
                ),
            );
        },
        [patchBoard],
    );

    const deleteCard = useCallback(
        (boardId: string, columnId: string, cardId: string) => {
            patchBoard(boardId, (board) =>
                updateBoardColumns(board, (columns) =>
                    columns.map((column) =>
                        column.id === columnId
                            ? { ...column, cards: column.cards.filter((card) => card.id !== cardId) }
                            : column,
                    ),
                ),
            );
        },
        [patchBoard],
    );

    const moveCard = useCallback(
        (boardId: string, fromColumnId: string, toColumnId: string, cardId: string, toIndex: number) => {
            patchBoard(boardId, (board) =>
                updateBoardColumns(board, (columns) => {
                    const from = columns.find((column) => column.id === fromColumnId);
                    const moving = from?.cards.find((card) => card.id === cardId);
                    if (!moving) return columns;
                    return columns.map((column) => {
                        if (column.id === fromColumnId && column.id === toColumnId) {
                            // Reorder within the same column.
                            const without = column.cards.filter((card) => card.id !== cardId);
                            const clamped = Math.max(0, Math.min(toIndex, without.length));
                            return { ...column, cards: [...without.slice(0, clamped), moving, ...without.slice(clamped)] };
                        }
                        if (column.id === fromColumnId) {
                            return { ...column, cards: column.cards.filter((card) => card.id !== cardId) };
                        }
                        if (column.id === toColumnId) {
                            const clamped = Math.max(0, Math.min(toIndex, column.cards.length));
                            return {
                                ...column,
                                cards: [...column.cards.slice(0, clamped), moving, ...column.cards.slice(clamped)],
                            };
                        }
                        return column;
                    });
                }),
            );
        },
        [patchBoard],
    );

    // Toggle a card's completion. Completing it also sweeps it into the board's
    // Done column — the column literally named "Done", created if the board has
    // none — so checking a task off moves it to Done automatically. Reopening just
    // clears the flag and leaves the card where it is.
    const setCardComplete = useCallback(
        (boardId: string, columnId: string, cardId: string, complete: boolean) => {
            setBoards((prev) =>
                prev.map((board) => {
                    if (board.id !== boardId) return board;
                    const source = board.columns.find((column) => column.id === columnId);
                    const card = source?.cards.find((entry) => entry.id === cardId);
                    if (!card) return board;
                    const updated: KanbanCard = { ...card, completed: complete, updatedAt: now() };

                    if (!complete) {
                        return {
                            ...board,
                            updatedAt: now(),
                            columns: board.columns.map((column) =>
                                column.id === columnId
                                    ? { ...column, cards: column.cards.map((entry) => (entry.id === cardId ? updated : entry)) }
                                    : column,
                            ),
                        };
                    }

                    // Ensure a Done column, then move the completed card to its end.
                    let columns = board.columns;
                    let done = columns.find((column) => column.name.trim().toLowerCase() === 'done');
                    if (!done) {
                        done = { id: createId(), name: 'Done', cards: [] };
                        columns = [...columns, done];
                    }
                    const doneId = done.id;
                    columns = columns.map((column) => {
                        const cards = column.cards.filter((entry) => entry.id !== cardId);
                        return column.id === doneId ? { ...column, cards: [...cards, updated] } : { ...column, cards };
                    });
                    return { ...board, columns, updatedAt: now() };
                }),
            );
        },
        [],
    );

    // ── Subtasks ──────────────────────────────────────────────────────────────
    const addSubtask = useCallback(
        (boardId: string, columnId: string, cardId: string, title: string): string => {
            const id = createId();
            const subtask: KanbanSubtask = { id, title, completed: false };
            patchBoard(boardId, (board) =>
                mapCardInBoard(board, columnId, cardId, (card) => ({
                    ...card,
                    subtasks: [...(card.subtasks ?? []), subtask],
                })),
            );
            return id;
        },
        [patchBoard],
    );

    const updateSubtask = useCallback(
        (
            boardId: string,
            columnId: string,
            cardId: string,
            subtaskId: string,
            patch: Partial<Pick<KanbanSubtask, 'title' | 'completed'>>,
        ) => {
            patchBoard(boardId, (board) =>
                mapCardInBoard(board, columnId, cardId, (card) => ({
                    ...card,
                    subtasks: (card.subtasks ?? []).map((subtask) =>
                        subtask.id === subtaskId ? { ...subtask, ...patch } : subtask,
                    ),
                })),
            );
        },
        [patchBoard],
    );

    const deleteSubtask = useCallback(
        (boardId: string, columnId: string, cardId: string, subtaskId: string) => {
            patchBoard(boardId, (board) =>
                mapCardInBoard(board, columnId, cardId, (card) => ({
                    ...card,
                    subtasks: (card.subtasks ?? []).filter((subtask) => subtask.id !== subtaskId),
                })),
            );
        },
        [patchBoard],
    );

    // ── Labels (board-level definitions) ────────────────────────────────────────
    const addLabel = useCallback(
        (boardId: string, name: string): string => {
            const id = createId();
            patchBoard(boardId, (board) =>
                updateBoardLabels(board, (labels) => [...labels, { id, name, options: [] }]),
            );
            return id;
        },
        [patchBoard],
    );

    const renameLabel = useCallback(
        (boardId: string, labelId: string, name: string) => {
            const trimmed = name.trim();
            patchBoard(boardId, (board) =>
                updateBoardLabels(board, (labels) =>
                    labels.map((label) => (label.id === labelId ? { ...label, name: trimmed || label.name } : label)),
                ),
            );
        },
        [patchBoard],
    );

    // Removing a label also strips it from every card that had selected it, so no
    // card is left referencing a label that no longer exists.
    const deleteLabel = useCallback(
        (boardId: string, labelId: string) => {
            patchBoard(boardId, (board) => ({
                ...board,
                labels: (board.labels ?? []).filter((label) => label.id !== labelId),
                columns: board.columns.map((column) => ({
                    ...column,
                    cards: column.cards.map((card) =>
                        card.labels?.some((selection) => selection.labelId === labelId)
                            ? { ...card, labels: card.labels.filter((selection) => selection.labelId !== labelId) }
                            : card,
                    ),
                })),
                updatedAt: now(),
            }));
        },
        [patchBoard],
    );

    const addLabelOption = useCallback(
        (boardId: string, labelId: string, name: string, color: string): string => {
            const id = createId();
            patchBoard(boardId, (board) =>
                updateBoardLabels(board, (labels) =>
                    labels.map((label) =>
                        label.id === labelId ? { ...label, options: [...label.options, { id, name, color }] } : label,
                    ),
                ),
            );
            return id;
        },
        [patchBoard],
    );

    const updateLabelOption = useCallback(
        (
            boardId: string,
            labelId: string,
            optionId: string,
            patch: Partial<Pick<KanbanLabelOption, 'name' | 'color'>>,
        ) => {
            patchBoard(boardId, (board) =>
                updateBoardLabels(board, (labels) =>
                    labels.map((label) =>
                        label.id === labelId
                            ? {
                                  ...label,
                                  options: label.options.map((option) =>
                                      option.id === optionId ? { ...option, ...patch } : option,
                                  ),
                              }
                            : label,
                    ),
                ),
            );
        },
        [patchBoard],
    );

    // Removing an option also clears it from every card that had chosen it.
    const deleteLabelOption = useCallback(
        (boardId: string, labelId: string, optionId: string) => {
            patchBoard(boardId, (board) => ({
                ...board,
                labels: (board.labels ?? []).map((label) =>
                    label.id === labelId
                        ? { ...label, options: label.options.filter((option) => option.id !== optionId) }
                        : label,
                ),
                columns: board.columns.map((column) => ({
                    ...column,
                    cards: column.cards.map((card) =>
                        card.labels?.some(
                            (selection) => selection.labelId === labelId && selection.optionId === optionId,
                        )
                            ? {
                                  ...card,
                                  labels: card.labels.filter(
                                      (selection) =>
                                          !(selection.labelId === labelId && selection.optionId === optionId),
                                  ),
                              }
                            : card,
                    ),
                })),
                updatedAt: now(),
            }));
        },
        [patchBoard],
    );

    // ── Card label selection ────────────────────────────────────────────────────
    const setCardLabel = useCallback(
        (boardId: string, columnId: string, cardId: string, labelId: string, optionId: string) => {
            patchBoard(boardId, (board) =>
                mapCardInBoard(board, columnId, cardId, (card) => ({
                    ...card,
                    // One entry per label: drop any prior choice for this label, then add the new one.
                    labels: [...(card.labels ?? []).filter((selection) => selection.labelId !== labelId), { labelId, optionId }],
                })),
            );
        },
        [patchBoard],
    );

    const clearCardLabel = useCallback(
        (boardId: string, columnId: string, cardId: string, labelId: string) => {
            patchBoard(boardId, (board) =>
                mapCardInBoard(board, columnId, cardId, (card) => ({
                    ...card,
                    labels: (card.labels ?? []).filter((selection) => selection.labelId !== labelId),
                })),
            );
        },
        [patchBoard],
    );

    // ── Comments ──────────────────────────────────────────────────────────────
    const addComment = useCallback(
        (boardId: string, columnId: string, cardId: string, text: string, author: 'user' | 'agent' = 'user'): string => {
            const id = createId();
            const comment: KanbanComment = { id, text, author, createdAt: now(), updatedAt: now() };
            patchBoard(boardId, (board) =>
                mapCardInBoard(board, columnId, cardId, (card) => ({
                    ...card,
                    comments: [...(card.comments ?? []), comment],
                })),
            );
            return id;
        },
        [patchBoard],
    );

    const updateComment = useCallback(
        (boardId: string, columnId: string, cardId: string, commentId: string, text: string) => {
            patchBoard(boardId, (board) =>
                mapCardInBoard(board, columnId, cardId, (card) => ({
                    ...card,
                    comments: (card.comments ?? []).map((comment) =>
                        comment.id === commentId ? { ...comment, text, updatedAt: now() } : comment,
                    ),
                })),
            );
        },
        [patchBoard],
    );

    const deleteComment = useCallback(
        (boardId: string, columnId: string, cardId: string, commentId: string) => {
            patchBoard(boardId, (board) =>
                mapCardInBoard(board, columnId, cardId, (card) => ({
                    ...card,
                    comments: (card.comments ?? []).filter((comment) => comment.id !== commentId),
                })),
            );
        },
        [patchBoard],
    );

    const addAttachment = useCallback(
        (boardId: string, columnId: string, cardId: string, attachment: Attachment): string => {
            patchBoard(boardId, (board) =>
                mapCardInBoard(board, columnId, cardId, (card) => ({
                    ...card,
                    attachments: [...(card.attachments ?? []), attachment],
                })),
            );
            return attachment.id;
        },
        [patchBoard],
    );

    const removeAttachment = useCallback(
        (boardId: string, columnId: string, cardId: string, attachmentId: string) => {
            patchBoard(boardId, (board) =>
                mapCardInBoard(board, columnId, cardId, (card) => ({
                    ...card,
                    attachments: (card.attachments ?? []).filter((att) => att.id !== attachmentId),
                })),
            );
        },
        [patchBoard],
    );

    const getBoard = useCallback((boardId: string) => boards.find((board) => board.id === boardId), [boards]);

    const serializeBoardForContext = useCallback(
        (boardId: string): string => {
            const board = boards.find((entry) => entry.id === boardId);
            return board ? serializeBoard(board) : '';
        },
        [boards],
    );

    const activeBoard = useMemo(
        () => boards.find((board) => board.id === activeBoardId) ?? null,
        [boards, activeBoardId],
    );

    const store: KanbanStore = {
        boards,
        folders,
        spaces,
        activeBoardId,
        activeBoard,
        setActiveBoardId,
        createBoard,
        renameBoard,
        deleteBoard,
        moveBoardToFolder,
        toggleBoardPinned,
        createFolder,
        renameFolder,
        deleteFolder,
        createSpace,
        updateSpace,
        deleteSpace,
        addProjectToSpace,
        reorderSpaces,
        addColumn,
        renameColumn,
        deleteColumn,
        reorderColumns,
        addCard,
        updateCard,
        deleteCard,
        moveCard,
        setCardComplete,
        addSubtask,
        updateSubtask,
        deleteSubtask,
        addLabel,
        renameLabel,
        deleteLabel,
        addLabelOption,
        updateLabelOption,
        deleteLabelOption,
        setCardLabel,
        clearCardLabel,
        addComment,
        updateComment,
        deleteComment,
        addAttachment,
        removeAttachment,
        getBoard,
        serializeBoardForContext,
    };

    // Register the live store with the module-level registry so the NON-React app
    // bridge (lib/appBridge.ts → lib/boardsApi.ts) can read/mutate the same store
    // .aip apps see via window.chatoss.boards.*. Re-registers each render with the
    // latest handle (the methods are stable useCallbacks, so this is cheap), and
    // unregisters on unmount so a stale handle isn't left behind.
    useEffect(() => {
        registerKanbanStore(store);
        return () => unregisterKanbanStore();
    });

    return store;
}
