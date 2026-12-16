// The Boards API — exposes the Kanban board system to .aip apps via
// window.chatoss.boards.*. This is the lib half: the app bridge (appBridge.ts)
// calls these functions, which read/write the SAME Kanban store the rest of
// ChatOSS uses (via the module-level registry in kanbanStoreRegistry.ts).
//
// Public shapes are deliberately SIMPLER than the internal Kanban types: an app
// sees a board as { id, name, columns[], cards[] } with columns { id, name } and
// cards { id, title, description?, columnId, done?, subtasks?, labels?,
// comments?, attachments? }. Reads are deep-cloned so an app can't mutate the
// live store's objects by reference.
//
// Writes go through the store's own methods (moveCard / updateCard /
// setCardComplete / addSubtask / …), so the normal persistence (useDbPersist →
// SQLite) and cross-window sync (useDomainSync) fire exactly as if the UI had
// made the edit.
//
// Capability gating (the `boards` capability) is enforced in appBridge.ts; these
// functions assume the caller already passed the gate.

import type { KanbanBoard, KanbanCard, KanbanColumn, KanbanComment, KanbanLabel, KanbanSubtask } from '../kanban/types';
import type { Attachment } from './images';
import { getKanbanStore } from './kanbanStoreRegistry';

// ── Public types (the .aip-facing shapes) ────────────────────────────────────

export interface BoardColumn {
    id: string;
    name: string;
}

/** A checklist item under a card. */
export interface BoardSubtask {
    id: string;
    title: string;
    completed: boolean;
}

/** A free-text note on a card (user or agent authored). */
export interface BoardComment {
    id: string;
    text: string;
    author: 'user' | 'agent';
    createdAt: number;
    updatedAt: number;
}

/** One selectable value of a board label (e.g. the "High" option of "Urgency"). */
export interface BoardLabelOption {
    id: string;
    name: string;
    color: string;
}

/** A board-level label definition: a name plus a set of colored options. */
export interface BoardLabel {
    id: string;
    name: string;
    options: BoardLabelOption[];
}

/** A card's chosen value for one board label. */
export interface BoardCardLabel {
    labelId: string;
    optionId: string;
}

/** An image/file attached to a card (the chat Attachment shape). */
export interface BoardAttachment {
    id: string;
    dataUrl: string;
    name: string;
}

export interface BoardCard {
    id: string;
    title: string;
    description?: string;
    /** The column the card currently lives in. */
    columnId: string;
    /** True when the card is checked off (completed). */
    done?: boolean;
    /** Checklist of sub-steps, in order. */
    subtasks?: BoardSubtask[];
    /** Chosen label options, one entry per attached label. */
    labels?: BoardCardLabel[];
    /** Comment thread, in post order. */
    comments?: BoardComment[];
    /** Images and files attached to the card. */
    attachments?: BoardAttachment[];
}

export interface Board {
    id: string;
    name: string;
    columns: BoardColumn[];
    cards: BoardCard[];
    /** Board-level label definitions, shared by every card on the board. */
    labels?: BoardLabel[];
}

export interface BoardSummary {
    id: string;
    name: string;
}

// ── Mapping helpers ──────────────────────────────────────────────────────────

const toPublicSubtask = (subtask: KanbanSubtask): BoardSubtask => ({
    id: subtask.id,
    title: subtask.title,
    completed: subtask.completed,
});

const toPublicComment = (comment: KanbanComment): BoardComment => ({
    id: comment.id,
    text: comment.text,
    author: comment.author,
    createdAt: comment.createdAt,
    updatedAt: comment.updatedAt,
});

const toPublicLabel = (label: KanbanLabel): BoardLabel => ({
    id: label.id,
    name: label.name,
    options: label.options.map((option) => ({ id: option.id, name: option.name, color: option.color })),
});

const toPublicAttachment = (attachment: Attachment): BoardAttachment => ({
    id: attachment.id,
    dataUrl: attachment.dataUrl,
    name: attachment.name,
});

const toPublicCard = (card: KanbanCard, columnId: string): BoardCard => ({
    id: card.id,
    title: card.title,
    ...(card.description ? { description: card.description } : {}),
    columnId,
    ...(card.completed ? { done: true } : {}),
    ...(card.subtasks?.length ? { subtasks: card.subtasks.map(toPublicSubtask) } : {}),
    ...(card.labels?.length ? { labels: card.labels.map((l) => ({ labelId: l.labelId, optionId: l.optionId })) } : {}),
    ...(card.comments?.length ? { comments: card.comments.map(toPublicComment) } : {}),
    ...(card.attachments?.length ? { attachments: card.attachments.map(toPublicAttachment) } : {}),
});

const toPublicColumn = (column: KanbanColumn): BoardColumn => ({
    id: column.id,
    name: column.name,
});

const toPublicBoard = (board: KanbanBoard): Board => ({
    id: board.id,
    name: board.name,
    columns: board.columns.map(toPublicColumn),
    cards: board.columns.flatMap((column) => column.cards.map((card) => toPublicCard(card, column.id))),
    ...(board.labels?.length ? { labels: board.labels.map(toPublicLabel) } : {}),
});

// ── API ──────────────────────────────────────────────────────────────────────

/** The store isn't registered yet (the Kanban section hasn't mounted). On desktop
 *  App.tsx mounts useKanbanStore at the root, so this only fires in an exotic
 *  race; surface a clear error rather than a silent empty list. */
const requireStore = () => {
    const store = getKanbanStore();
    if (!store) {
        throw new Error('The Kanban board store is not available yet.');
    }
    return store;
};

/** Find the column a card currently lives in on a board. Returns null when the
 *  board or card doesn't exist (so callers can throw a precise error). */
const findCardColumn = (board: KanbanBoard, cardId: string): KanbanColumn | null => {
    for (const column of board.columns) {
        if (column.cards.some((card) => card.id === cardId)) return column;
    }
    return null;
};

/** List the user's boards (id + name only — the lightweight summary). */
export const listBoards = (): BoardSummary[] => {
    const store = requireStore();
    return store.boards.map((board) => ({ id: board.id, name: board.name }));
};

/** Read one board in full: its columns and every card (with its column id). */
export const getBoard = (boardId: string): Board => {
    const store = requireStore();
    const board = store.getBoard(boardId);
    if (!board) throw new Error(`No board with id "${boardId}".`);
    return toPublicBoard(board);
};

/** Create a new board (project). The store seeds it with four columns — To Do,
 *  In Progress, In Review, Done — and makes it the active board, exactly like
 *  the Kanban section's "New project" action. `name` defaults to 'Untitled
 *  project' when omitted/blank (the store's own default); an optional
 *  `folderId` files the new board under a project folder (null/omitted leaves
 *  it ungrouped). Returns the new board's id so an orchestrator can list()/get()
 *  it next. Writes go through the store's own createBoard, so the normal
 *  persistence (useDbPersist → SQLite) and cross-window sync fire exactly as if
 *  the UI had created the board. */
export const createBoard = (name?: string, folderId?: string | null): string => {
    const store = requireStore();
    const trimmed = typeof name === 'string' ? name.trim() : '';
    // The store defaults a blank/omitted name to 'Untitled project'; pass the
    // trimmed name through so it can apply its own default (matching the UI).
    const board = store.createBoard(trimmed || undefined, typeof folderId === 'string' ? folderId : null);
    return board.id;
};

/** Delete a board (project) and every column/card in it. The store clears the
 *  active board when the deleted board was active — matching the UI's behavior
 *  (the library sidebar then shows the next board or an empty state). Throws a
 *  precise error when the board doesn't exist, so an app can distinguish a
 *  missing board from a store failure. Writes go through the store's own
 *  deleteBoard, so persistence + cross-window sync fire exactly as if the UI had
 *  deleted the board. */
export const deleteBoard = (boardId: string): void => {
    const store = requireStore();
    const board = store.getBoard(boardId);
    if (!board) throw new Error(`No board with id "${boardId}".`);
    store.deleteBoard(boardId);
};

/** Move a card to a different column (appended to the end of the target column
 *  by default; `toIndex` places it at a 0-based position instead). The card's
 *  current column is resolved from the live board, so the caller only needs the
 *  board id, the card id, and the destination column id. */
export const moveBoardCard = (
    boardId: string,
    cardId: string,
    toColumnId: string,
    toIndex?: number,
): void => {
    const store = requireStore();
    const board = store.getBoard(boardId);
    if (!board) throw new Error(`No board with id "${boardId}".`);
    const fromColumn = findCardColumn(board, cardId);
    if (!fromColumn) throw new Error(`No card with id "${cardId}" on board "${boardId}".`);
    const target = board.columns.find((column) => column.id === toColumnId);
    if (!target) throw new Error(`No column with id "${toColumnId}" on board "${boardId}".`);
    // Append to the end of the target column unless an explicit index was given.
    const index =
        typeof toIndex === 'number' && Number.isInteger(toIndex)
            ? Math.max(0, Math.min(toIndex, target.cards.length))
            : target.cards.length;
    store.moveCard(boardId, fromColumn.id, toColumnId, cardId, index);
};

/** Update a card's title, description, and/or done flag. `done` maps to the
 *  store's completion toggle (setCardComplete), which also sweeps a completed
 *  card into the board's Done column — matching the UI's behavior. */
export const updateBoardCard = (
    boardId: string,
    cardId: string,
    fields: { title?: string; description?: string; done?: boolean },
): void => {
    const store = requireStore();
    const board = store.getBoard(boardId);
    if (!board) throw new Error(`No board with id "${boardId}".`);
    const column = findCardColumn(board, cardId);
    if (!column) throw new Error(`No card with id "${cardId}" on board "${boardId}".`);

    const patch: { title?: string; description?: string } = {};
    if (typeof fields.title === 'string') patch.title = fields.title;
    if (typeof fields.description === 'string') patch.description = fields.description;
    if (Object.keys(patch).length > 0) {
        store.updateCard(boardId, column.id, cardId, patch);
    }
    if (typeof fields.done === 'boolean') {
        store.setCardComplete(boardId, column.id, cardId, fields.done);
    }
};

/** Create a new card on a board. The card is appended to the end of `columnId`
 *  (the same placement the UI's "+" button uses when no index is given). Returns
 *  the new card's id so an orchestrator can move/update it next. Requires a
 *  non-empty title; `description` is optional. The column must already exist on
 *  the board — an app creates cards within a column it listed via get(), not in
 *  a column it made up. Writes go through the store's own addCard, so the normal
 *  persistence (useDbPersist → SQLite) and cross-window sync fire exactly as if
 *  the UI had added the card. */
export const createBoardCard = (
    boardId: string,
    fields: { title: string; description?: string; columnId: string },
): string => {
    const store = requireStore();
    const board = store.getBoard(boardId);
    if (!board) throw new Error(`No board with id "${boardId}".`);
    const title = typeof fields.title === 'string' ? fields.title.trim() : '';
    if (!title) throw new Error('createCard requires a non-empty title.');
    const target = board.columns.find((column) => column.id === fields.columnId);
    if (!target) throw new Error(`No column with id "${fields.columnId}" on board "${boardId}".`);
    const description = typeof fields.description === 'string' ? fields.description : undefined;
    return store.addCard(boardId, fields.columnId, { title, ...(description ? { description } : {}) });
};

/** Create a new column on a board (appended to the end, like the UI's "Add
 *  column" action). Returns the new column's id. Requires a non-empty name.
 *  Writes go through the store's own addColumn, so persistence + cross-window
 *  sync fire exactly as if the UI had added the column. */
export const createBoardColumn = (boardId: string, fields: { name: string }): string => {
    const store = requireStore();
    const board = store.getBoard(boardId);
    if (!board) throw new Error(`No board with id "${boardId}".`);
    const name = typeof fields.name === 'string' ? fields.name.trim() : '';
    if (!name) throw new Error('createColumn requires a non-empty name.');
    return store.addColumn(boardId, name);
};

// ── Full-parity operations (delete, reorder, subtasks, labels, comments, ─────
// ── attachments) — the same store methods the built-in Kanban UI uses. ───────

/** Delete a card from a board (its current column is resolved from the live
 *  board). */
export const deleteBoardCard = (boardId: string, cardId: string): void => {
    const store = requireStore();
    const board = store.getBoard(boardId);
    if (!board) throw new Error(`No board with id "${boardId}".`);
    const column = findCardColumn(board, cardId);
    if (!column) throw new Error(`No card with id "${cardId}" on board "${boardId}".`);
    store.deleteCard(boardId, column.id, cardId);
};

/** Rename a column on a board. */
export const renameBoardColumn = (boardId: string, columnId: string, name: string): void => {
    const store = requireStore();
    const board = store.getBoard(boardId);
    if (!board) throw new Error(`No board with id "${boardId}".`);
    if (!board.columns.some((column) => column.id === columnId)) {
        throw new Error(`No column with id "${columnId}" on board "${boardId}".`);
    }
    const trimmed = typeof name === 'string' ? name.trim() : '';
    if (!trimmed) throw new Error('renameColumn requires a non-empty name.');
    store.renameColumn(boardId, columnId, trimmed);
};

/** Delete a column (and every card in it) from a board. */
export const deleteBoardColumn = (boardId: string, columnId: string): void => {
    const store = requireStore();
    const board = store.getBoard(boardId);
    if (!board) throw new Error(`No board with id "${boardId}".`);
    if (!board.columns.some((column) => column.id === columnId)) {
        throw new Error(`No column with id "${columnId}" on board "${boardId}".`);
    }
    store.deleteColumn(boardId, columnId);
};

/** Reorder a board's columns. `orderedColumnIds` must list EVERY column id on
 *  the board, in the new order. */
export const reorderBoardColumns = (boardId: string, orderedColumnIds: string[]): void => {
    const store = requireStore();
    const board = store.getBoard(boardId);
    if (!board) throw new Error(`No board with id "${boardId}".`);
    const existing = new Set(board.columns.map((column) => column.id));
    if (
        !Array.isArray(orderedColumnIds) ||
        orderedColumnIds.length !== existing.size ||
        orderedColumnIds.some((id) => !existing.has(id))
    ) {
        throw new Error('reorderColumns requires every column id on the board, in the new order.');
    }
    store.reorderColumns(boardId, orderedColumnIds);
};

// ── Subtasks ─────────────────────────────────────────────────────────────────

/** Add a checklist subtask to a card. Returns the new subtask's id. */
export const addBoardSubtask = (boardId: string, cardId: string, title: string): string => {
    const store = requireStore();
    const board = store.getBoard(boardId);
    if (!board) throw new Error(`No board with id "${boardId}".`);
    const column = findCardColumn(board, cardId);
    if (!column) throw new Error(`No card with id "${cardId}" on board "${boardId}".`);
    const trimmed = typeof title === 'string' ? title.trim() : '';
    if (!trimmed) throw new Error('addSubtask requires a non-empty title.');
    return store.addSubtask(boardId, column.id, cardId, trimmed);
};

/** Update a subtask's title and/or completed flag. */
export const updateBoardSubtask = (
    boardId: string,
    cardId: string,
    subtaskId: string,
    fields: { title?: string; completed?: boolean },
): void => {
    const store = requireStore();
    const board = store.getBoard(boardId);
    if (!board) throw new Error(`No board with id "${boardId}".`);
    const column = findCardColumn(board, cardId);
    if (!column) throw new Error(`No card with id "${cardId}" on board "${boardId}".`);
    const patch: { title?: string; completed?: boolean } = {};
    if (typeof fields.title === 'string') patch.title = fields.title;
    if (typeof fields.completed === 'boolean') patch.completed = fields.completed;
    if (Object.keys(patch).length === 0) return;
    store.updateSubtask(boardId, column.id, cardId, subtaskId, patch);
};

/** Remove a subtask from a card. */
export const deleteBoardSubtask = (boardId: string, cardId: string, subtaskId: string): void => {
    const store = requireStore();
    const board = store.getBoard(boardId);
    if (!board) throw new Error(`No board with id "${boardId}".`);
    const column = findCardColumn(board, cardId);
    if (!column) throw new Error(`No card with id "${cardId}" on board "${boardId}".`);
    store.deleteSubtask(boardId, column.id, cardId, subtaskId);
};

// ── Labels ───────────────────────────────────────────────────────────────────

/** Create a board-level label (a dropdown custom field). Returns the label's id. */
export const createBoardLabel = (boardId: string, name: string): string => {
    const store = requireStore();
    const board = store.getBoard(boardId);
    if (!board) throw new Error(`No board with id "${boardId}".`);
    const trimmed = typeof name === 'string' ? name.trim() : '';
    if (!trimmed) throw new Error('createLabel requires a non-empty name.');
    return store.addLabel(boardId, trimmed);
};

/** Rename a board-level label. */
export const renameBoardLabel = (boardId: string, labelId: string, name: string): void => {
    const store = requireStore();
    const board = store.getBoard(boardId);
    if (!board) throw new Error(`No board with id "${boardId}".`);
    const trimmed = typeof name === 'string' ? name.trim() : '';
    if (!trimmed) throw new Error('renameLabel requires a non-empty name.');
    store.renameLabel(boardId, labelId, trimmed);
};

/** Delete a board-level label and remove it from every card that used it. */
export const deleteBoardLabel = (boardId: string, labelId: string): void => {
    const store = requireStore();
    const board = store.getBoard(boardId);
    if (!board) throw new Error(`No board with id "${boardId}".`);
    store.deleteLabel(boardId, labelId);
};

/** Add a selectable option to a board label. `color` is optional (a name like
 *  "red" or a #rrggbb hex; omitted = auto-assigned). Returns the option's id. */
export const addBoardLabelOption = (
    boardId: string,
    labelId: string,
    name: string,
    color?: string,
): string => {
    const store = requireStore();
    const board = store.getBoard(boardId);
    if (!board) throw new Error(`No board with id "${boardId}".`);
    const trimmed = typeof name === 'string' ? name.trim() : '';
    if (!trimmed) throw new Error('addLabelOption requires a non-empty name.');
    return store.addLabelOption(boardId, labelId, trimmed, typeof color === 'string' ? color : '');
};

/** Rename and/or recolor a label option. */
export const updateBoardLabelOption = (
    boardId: string,
    labelId: string,
    optionId: string,
    fields: { name?: string; color?: string },
): void => {
    const store = requireStore();
    const board = store.getBoard(boardId);
    if (!board) throw new Error(`No board with id "${boardId}".`);
    const patch: { name?: string; color?: string } = {};
    if (typeof fields.name === 'string') patch.name = fields.name;
    if (typeof fields.color === 'string') patch.color = fields.color;
    if (Object.keys(patch).length === 0) return;
    store.updateLabelOption(boardId, labelId, optionId, patch);
};

/** Delete one option from a label and clear it from any card that chose it. */
export const deleteBoardLabelOption = (boardId: string, labelId: string, optionId: string): void => {
    const store = requireStore();
    const board = store.getBoard(boardId);
    if (!board) throw new Error(`No board with id "${boardId}".`);
    store.deleteLabelOption(boardId, labelId, optionId);
};

/** Set a card's value for a label by choosing one of the label's options.
 *  Replaces any previous choice for that label. */
export const setBoardCardLabel = (
    boardId: string,
    cardId: string,
    labelId: string,
    optionId: string,
): void => {
    const store = requireStore();
    const board = store.getBoard(boardId);
    if (!board) throw new Error(`No board with id "${boardId}".`);
    const column = findCardColumn(board, cardId);
    if (!column) throw new Error(`No card with id "${cardId}" on board "${boardId}".`);
    store.setCardLabel(boardId, column.id, cardId, labelId, optionId);
};

/** Clear a card's chosen value for a label. */
export const clearBoardCardLabel = (boardId: string, cardId: string, labelId: string): void => {
    const store = requireStore();
    const board = store.getBoard(boardId);
    if (!board) throw new Error(`No board with id "${boardId}".`);
    const column = findCardColumn(board, cardId);
    if (!column) throw new Error(`No card with id "${cardId}" on board "${boardId}".`);
    store.clearCardLabel(boardId, column.id, cardId, labelId);
};

// ── Comments ─────────────────────────────────────────────────────────────────

/** Post a comment on a card. `author` defaults to 'agent' (the app's agent is
 *  the caller); pass 'user' to attribute it to the user. Returns the id. */
export const addBoardComment = (
    boardId: string,
    cardId: string,
    text: string,
    author: 'user' | 'agent' = 'agent',
): string => {
    const store = requireStore();
    const board = store.getBoard(boardId);
    if (!board) throw new Error(`No board with id "${boardId}".`);
    const column = findCardColumn(board, cardId);
    if (!column) throw new Error(`No card with id "${cardId}" on board "${boardId}".`);
    const trimmed = typeof text === 'string' ? text.trim() : '';
    if (!trimmed) throw new Error('addComment requires non-empty text.');
    return store.addComment(boardId, column.id, cardId, trimmed, author);
};

/** Edit a comment's text. */
export const updateBoardComment = (boardId: string, cardId: string, commentId: string, text: string): void => {
    const store = requireStore();
    const board = store.getBoard(boardId);
    if (!board) throw new Error(`No board with id "${boardId}".`);
    const column = findCardColumn(board, cardId);
    if (!column) throw new Error(`No card with id "${cardId}" on board "${boardId}".`);
    store.updateComment(boardId, column.id, cardId, commentId, String(text ?? ''));
};

/** Delete a comment from a card. */
export const deleteBoardComment = (boardId: string, cardId: string, commentId: string): void => {
    const store = requireStore();
    const board = store.getBoard(boardId);
    if (!board) throw new Error(`No board with id "${boardId}".`);
    const column = findCardColumn(board, cardId);
    if (!column) throw new Error(`No card with id "${cardId}" on board "${boardId}".`);
    store.deleteComment(boardId, column.id, cardId, commentId);
};

// ── Attachments ──────────────────────────────────────────────────────────────

/** Attach an image/file to a card. `attachment` is the chat Attachment shape:
 *  { name, dataUrl } (an image's downscaled JPEG data URL, or a name-only
 *  placeholder for large files). The id is minted here (the store uses the
 *  caller's id). Returns it. */
export const addBoardAttachment = (
    boardId: string,
    cardId: string,
    attachment: { name: string; dataUrl: string },
): string => {
    const store = requireStore();
    const board = store.getBoard(boardId);
    if (!board) throw new Error(`No board with id "${boardId}".`);
    const column = findCardColumn(board, cardId);
    if (!column) throw new Error(`No card with id "${cardId}" on board "${boardId}".`);
    const name = typeof attachment?.name === 'string' ? attachment.name : '';
    if (!name) throw new Error('addAttachment requires a name.');
    const id = `att-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    return store.addAttachment(boardId, column.id, cardId, {
        id,
        name,
        dataUrl: typeof attachment.dataUrl === 'string' ? attachment.dataUrl : '',
    });
};

/** Remove an attachment from a card by id. */
export const removeBoardAttachment = (boardId: string, cardId: string, attachmentId: string): void => {
    const store = requireStore();
    const board = store.getBoard(boardId);
    if (!board) throw new Error(`No board with id "${boardId}".`);
    const column = findCardColumn(board, cardId);
    if (!column) throw new Error(`No card with id "${cardId}" on board "${boardId}".`);
    store.removeAttachment(boardId, column.id, cardId, attachmentId);
};