import React, { useState } from 'react';
import './KanbanBoard.css';
import type { KanbanCard as KanbanCardType, KanbanColumn as KanbanColumnType } from './types';
import type { KanbanStore } from './useKanbanStore';
import ConfirmDialog from '../components/ConfirmDialog';
import KanbanColumn from './KanbanColumn';
import CardEditor, { type LabelActions } from './CardEditor';

// The board workspace (rightmost pane). Renders the active board as a horizontal
// row of columns; the "No project open" empty state stays as the nothing-selected
// screen. Drag-and-drop is hand-rolled to match the chat→folder DnD in App.tsx
// (dataTransfer + onDragStart/Over/Drop, no libraries). All drag state lives here
// so cards can move across columns and only one insertion indicator shows at a
// time; columns/cards report pointer positions up and render what they're told.

// Distinct payloads so a card drag and a column drag never get confused. The
// pointer position drives the live indicators (dataTransfer is unreadable during
// dragover), so we also mirror what's being dragged into local state below.
const CARD_MIME = 'text/chatoss-kanban-card';
const COLUMN_MIME = 'text/chatoss-kanban-column';

interface KanbanBoardProps {
    kanban: KanbanStore;
}

const KanbanBoard: React.FC<KanbanBoardProps> = ({ kanban }) => {
    const board = kanban.activeBoard;
    const boardId = board?.id ?? '';

    // Add-column composer.
    const [addingColumn, setAddingColumn] = useState(false);
    const [columnDraft, setColumnDraft] = useState('');

    // Task detail editor. `editingCard` opens it for an existing task; the column
    // id in `addingInColumn` opens it in create mode for a brand-new task.
    const [editingCard, setEditingCard] = useState<{ columnId: string; cardId: string } | null>(null);
    const [addingInColumn, setAddingInColumn] = useState<string | null>(null);
    // Whether the in-progress add should land at the TOP of the column (header "+")
    // vs. the bottom (footer "Add task"). Companion to `addingInColumn`.
    const [addCardAtTop, setAddCardAtTop] = useState(false);
    const [deleteColumnTarget, setDeleteColumnTarget] = useState<KanbanColumnType | null>(null);
    const [deleteCardTarget, setDeleteCardTarget] = useState<{ column: KanbanColumnType; card: KanbanCardType } | null>(null);
    // Bulk "clear" of every card in a column (the Done column's "Delete all").
    const [clearColumnTarget, setClearColumnTarget] = useState<KanbanColumnType | null>(null);

    // Card drag state (cards can cross columns, so the board owns it).
    const [draggingCardId, setDraggingCardId] = useState<string | null>(null);
    const [draggingFromColumnId, setDraggingFromColumnId] = useState<string | null>(null);
    const [cardDrop, setCardDrop] = useState<{ columnId: string; index: number } | null>(null);

    // Column reorder state.
    const [draggingColumnId, setDraggingColumnId] = useState<string | null>(null);
    const [columnDropIndex, setColumnDropIndex] = useState<number | null>(null);

    if (!board) {
        return (
            <main className="kanban-board-area">
                <div className="kanban-empty">
                    <h1>No project open</h1>
                    <p>Select a project from the rail, or create one, to open its board.</p>
                </div>
            </main>
        );
    }

    const columns = board.columns;
    const cardTotal = columns.reduce((sum, column) => sum + column.cards.length, 0);

    const commitAddColumn = () => {
        const name = columnDraft.trim();
        if (name) kanban.addColumn(boardId, name);
        setColumnDraft('');
        setAddingColumn(false);
    };

    // ── card drag-and-drop ──────────────────────────────────────────────────
    const handleCardDragStart = (cardId: string, fromColumnId: string, event: React.DragEvent) => {
        event.dataTransfer.setData(CARD_MIME, cardId);
        event.dataTransfer.effectAllowed = 'move';
        setDraggingCardId(cardId);
        setDraggingFromColumnId(fromColumnId);
    };

    const clearCardDrag = () => {
        setDraggingCardId(null);
        setDraggingFromColumnId(null);
        setCardDrop(null);
    };

    const handleCardDrop = (toColumnId: string, toIndex: number) => {
        if (draggingCardId && draggingFromColumnId) {
            kanban.moveCard(boardId, draggingFromColumnId, toColumnId, draggingCardId, toIndex);
        }
        clearCardDrag();
    };

    // ── column drag-and-drop ────────────────────────────────────────────────
    const handleColumnDragStart = (columnId: string, event: React.DragEvent) => {
        event.dataTransfer.setData(COLUMN_MIME, columnId);
        event.dataTransfer.effectAllowed = 'move';
        setDraggingColumnId(columnId);
    };

    const clearColumnDrag = () => {
        setDraggingColumnId(null);
        setColumnDropIndex(null);
    };

    const handleColumnDrop = () => {
        if (draggingColumnId !== null && columnDropIndex !== null) {
            const ids = columns.map((column) => column.id);
            const from = ids.indexOf(draggingColumnId);
            if (from !== -1) {
                ids.splice(from, 1);
                // Inserting after the original slot shifts the target left by one.
                const target = from < columnDropIndex ? columnDropIndex - 1 : columnDropIndex;
                ids.splice(target, 0, draggingColumnId);
                kanban.reorderColumns(boardId, ids);
            }
        }
        clearColumnDrag();
    };

    // Translate the single insertion index into a per-column before/after marker.
    const markerFor = (i: number): 'before' | 'after' | null => {
        if (draggingColumnId === null || columnDropIndex === null) return null;
        if (columnDropIndex === i) return 'before';
        if (i === columns.length - 1 && columnDropIndex === columns.length) return 'after';
        return null;
    };

    const editingColumn = editingCard ? columns.find((column) => column.id === editingCard.columnId) : undefined;
    const editingCardData = editingColumn?.cards.find((card) => card.id === editingCard?.cardId) ?? null;

    // Board-level label-definition actions for the task editor. These persist
    // immediately (labels are shared by every card), unlike the card's own draft.
    const boardLabels = board.labels ?? [];
    const labelActions: LabelActions = {
        create: (name) => kanban.addLabel(boardId, name),
        rename: (labelId, name) => kanban.renameLabel(boardId, labelId, name),
        remove: (labelId) => kanban.deleteLabel(boardId, labelId),
        addOption: (labelId, name, color) => kanban.addLabelOption(boardId, labelId, name, color),
        updateOption: (labelId, optionId, patch) => kanban.updateLabelOption(boardId, labelId, optionId, patch),
        removeOption: (labelId, optionId) => kanban.deleteLabelOption(boardId, labelId, optionId),
    };

    return (
        <main className="kanban-board-area">
            <header className="kanban-board-topbar" data-tauri-drag-region>
                <span className="kanban-board-title">{board.name}</span>
                <span className="kanban-board-meta">
                    {columns.length} {columns.length === 1 ? 'column' : 'columns'} · {cardTotal}{' '}
                    {cardTotal === 1 ? 'task' : 'tasks'}
                </span>
            </header>

            <div className="kanban-board-canvas">
                <div className="kanban-columns">
                    {columns.map((column, i) => (
                        <KanbanColumn
                            key={column.id}
                            boardId={boardId}
                            index={i}
                            column={column}
                            kanban={kanban}
                            boardLabels={boardLabels}
                            onOpenCard={(columnId, cardId) => {
                                setAddingInColumn(null);
                                setEditingCard({ columnId, cardId });
                            }}
                            onRequestDeleteColumn={(target) => {
                                // ALWAYS confirm a column delete — any delete action
                                // gets a confirmation modal first, even an empty column.
                                setDeleteColumnTarget(target);
                            }}
                            onRequestDeleteCard={(column, card) => {
                                // ALWAYS confirm a card delete before removing it.
                                setDeleteCardTarget({ column, card });
                            }}
                            onRequestClearColumn={(column) => {
                                // ALWAYS confirm a bulk clear before deleting anything.
                                setClearColumnTarget(column);
                            }}
                            onAddTask={(columnId) => {
                                setEditingCard(null);
                                setAddingInColumn(columnId);
                                setAddCardAtTop(false);
                            }}
                            onAddTaskTop={(columnId) => {
                                setEditingCard(null);
                                setAddingInColumn(columnId);
                                setAddCardAtTop(true);
                            }}
                            draggingCardId={draggingCardId}
                            cardDrop={cardDrop}
                            onCardDragStart={handleCardDragStart}
                            onCardDragEnd={clearCardDrag}
                            onCardDragOver={(columnId, index) => setCardDrop({ columnId, index })}
                            onCardDrop={handleCardDrop}
                            columnDragActive={draggingColumnId !== null}
                            isColumnDragging={draggingColumnId === column.id}
                            dropMarker={markerFor(i)}
                            onColumnDragStart={handleColumnDragStart}
                            onColumnDragEnd={clearColumnDrag}
                            onColumnDragOver={setColumnDropIndex}
                            onColumnDrop={handleColumnDrop}
                        />
                    ))}

                    <div className="kanban-add-column">
                        {addingColumn ? (
                            <div className="kanban-add-column-box">
                                <input
                                    className="kanban-add-column-input"
                                    autoFocus
                                    placeholder="Column name…"
                                    value={columnDraft}
                                    onChange={(event) => setColumnDraft(event.target.value)}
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
                                            commitAddColumn();
                                        } else if (event.key === 'Escape') {
                                            event.preventDefault();
                                            setColumnDraft('');
                                            setAddingColumn(false);
                                        }
                                    }}
                                    onBlur={commitAddColumn}
                                />
                                <div className="kanban-add-column-actions">
                                    <button
                                        type="button"
                                        className="kanban-add-card-confirm"
                                        onMouseDown={(event) => event.preventDefault()}
                                        onClick={commitAddColumn}
                                    >
                                        Add column
                                    </button>
                                    <button
                                        type="button"
                                        className="kanban-add-card-cancel"
                                        onMouseDown={(event) => event.preventDefault()}
                                        onClick={() => {
                                            setColumnDraft('');
                                            setAddingColumn(false);
                                        }}
                                    >
                                        Cancel
                                    </button>
                                </div>
                            </div>
                        ) : (
                            <button
                                type="button"
                                className="kanban-add-column-btn"
                                onClick={() => setAddingColumn(true)}
                            >
                                <span className="kanban-add-glyph" aria-hidden="true">
                                    +
                                </span>
                                Add column
                            </button>
                        )}
                    </div>
                </div>
            </div>

            {editingCardData && editingCard && (
                <CardEditor
                    card={editingCardData}
                    boardLabels={boardLabels}
                    labelActions={labelActions}
                    comments={editingCardData.comments ?? []}
                    commentActions={{
                        add: (text) => kanban.addComment(boardId, editingCard.columnId, editingCard.cardId, text),
                        update: (commentId, text) =>
                            kanban.updateComment(boardId, editingCard.columnId, editingCard.cardId, commentId, text),
                        remove: (commentId) =>
                            kanban.deleteComment(boardId, editingCard.columnId, editingCard.cardId, commentId),
                    }}
                    attachments={editingCardData.attachments ?? []}
                    onSave={(patch) => kanban.updateCard(boardId, editingCard.columnId, editingCard.cardId, patch)}
                    onDelete={() => {
                        // Route the editor's "Delete task" through the same confirmation
                        // as the card's × button — close the editor first so the modal
                        // is the only thing on screen, then ask.
                        const card = editingCardData;
                        const column = board.columns.find((col) => col.id === editingCard.columnId);
                        setEditingCard(null);
                        if (column) setDeleteCardTarget({ column, card });
                    }}
                    onClose={() => setEditingCard(null)}
                />
            )}

            {addingInColumn && !editingCard && (
                <CardEditor
                    boardLabels={boardLabels}
                    labelActions={labelActions}
                    onSave={(patch) =>
                        kanban.addCard(boardId, addingInColumn, patch, addCardAtTop ? 0 : undefined)
                    }
                    onClose={() => {
                        setAddingInColumn(null);
                        setAddCardAtTop(false);
                    }}
                />
            )}

            <ConfirmDialog
                open={deleteColumnTarget !== null}
                title="Delete column?"
                message={
                    deleteColumnTarget
                        ? deleteColumnTarget.cards.length > 0
                            ? `“${deleteColumnTarget.name}” has ${deleteColumnTarget.cards.length} ${
                                  deleteColumnTarget.cards.length === 1 ? 'task' : 'tasks'
                              }. Deleting the column removes them too. This can't be undone.`
                            : `Delete column “${deleteColumnTarget.name}”? This can't be undone.`
                        : ''
                }
                confirmLabel="Delete column"
                danger
                onConfirm={() => {
                    if (deleteColumnTarget) kanban.deleteColumn(boardId, deleteColumnTarget.id);
                    setDeleteColumnTarget(null);
                }}
                onCancel={() => setDeleteColumnTarget(null)}
            />

            <ConfirmDialog
                open={deleteCardTarget !== null}
                title="Delete task?"
                message={deleteCardTarget ? `Delete “${deleteCardTarget.card.title}”? This can't be undone.` : ''}
                confirmLabel="Delete"
                danger
                onConfirm={() => {
                    if (deleteCardTarget) kanban.deleteCard(boardId, deleteCardTarget.column.id, deleteCardTarget.card.id);
                    setDeleteCardTarget(null);
                }}
                onCancel={() => setDeleteCardTarget(null)}
            />

            <ConfirmDialog
                open={clearColumnTarget !== null}
                title="Delete all tasks?"
                message={
                    clearColumnTarget
                        ? `Delete all ${clearColumnTarget.cards.length} ${
                              clearColumnTarget.cards.length === 1 ? 'task' : 'tasks'
                          } in “${clearColumnTarget.name}”? This can't be undone.`
                        : ''
                }
                confirmLabel="Delete all"
                danger
                onConfirm={() => {
                    if (clearColumnTarget) {
                        // Reuse the single-card delete path for each card in the column.
                        for (const card of clearColumnTarget.cards) {
                            kanban.deleteCard(boardId, clearColumnTarget.id, card.id);
                        }
                    }
                    setClearColumnTarget(null);
                }}
                onCancel={() => setClearColumnTarget(null)}
            />
        </main>
    );
};

export default KanbanBoard;
