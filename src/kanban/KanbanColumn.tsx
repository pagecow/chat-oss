import React, { useRef, useState } from 'react';
import type { KanbanCard as KanbanCardType, KanbanColumn as KanbanColumnType, KanbanLabel } from './types';
import type { KanbanStore } from './useKanbanStore';
import KanbanCard from './KanbanCard';
import KanbanRowMenu from './KanbanRowMenu';

const DotsIcon: React.FC = () => (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
        <circle cx="3.2" cy="8" r="1.35" />
        <circle cx="8" cy="8" r="1.35" />
        <circle cx="12.8" cy="8" r="1.35" />
    </svg>
);

// The column header's quick-add "+" glyph. Same 16px box as DotsIcon so the two
// header buttons match in size and weight.
const PlusIcon: React.FC = () => (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" aria-hidden="true">
        <line x1="8" y1="3.2" x2="8" y2="12.8" strokeWidth="1.7" stroke-linecap="round" />
        <line x1="3.2" y1="8" x2="12.8" y2="8" strokeWidth="1.7" stroke-linecap="round" />
    </svg>
);

// One column: an inline-renamable header (also the drag handle for reordering
// columns), a scrollable card list that doubles as the drop zone for cards, and
// an inline "add card" composer at the foot. All drag state lives on the board so
// cards can cross columns and only one insertion indicator shows at a time; this
// component reports pointer positions up and renders the indicators it's told to.
interface KanbanColumnProps {
    boardId: string;
    index: number;
    column: KanbanColumnType;
    kanban: KanbanStore;
    // Board labels, passed through to each card so it can render its label chips.
    boardLabels: KanbanLabel[];
    onOpenCard: (columnId: string, cardId: string) => void;
    onRequestDeleteColumn: (column: KanbanColumnType) => void;
    // Card delete is routed through the board so it can show a confirmation modal
    // first (any delete action confirms before running).
    onRequestDeleteCard: (column: KanbanColumnType, card: KanbanCardType) => void;
    // Bulk "clear" of every card in the column — also routed through the board so
    // it confirms before deleting (delete is irreversible).
    onRequestClearColumn: (column: KanbanColumnType) => void;
    onAddTask: (columnId: string) => void;
    // Quick-add a task at the TOP of the column (header "+" button). Distinct from
    // onAddTask, which opens the full editor and (historically) appends to the end.
    onAddTaskTop: (columnId: string) => void;

    // Card drag-and-drop (owned by the board).
    draggingCardId: string | null;
    cardDrop: { columnId: string; index: number } | null;
    onCardDragStart: (cardId: string, fromColumnId: string, event: React.DragEvent) => void;
    onCardDragEnd: () => void;
    onCardDragOver: (columnId: string, index: number) => void;
    onCardDrop: (toColumnId: string, toIndex: number) => void;

    // Column drag-and-drop (owned by the board).
    columnDragActive: boolean;
    isColumnDragging: boolean;
    dropMarker: 'before' | 'after' | null;
    onColumnDragStart: (columnId: string, event: React.DragEvent) => void;
    onColumnDragEnd: () => void;
    onColumnDragOver: (insertionIndex: number) => void;
    onColumnDrop: () => void;
}

// Insertion index for a dragged card from the pointer's Y, skipping the card
// being dragged. Skipping it means the index is already in "without the moved
// card" terms, which is exactly what the store's moveCard expects for same-column
// reordering (and harmless across columns, where the card isn't present anyway).
const computeCardIndex = (container: HTMLElement, clientY: number, skipCardId: string | null): number => {
    const nodes = Array.from(container.querySelectorAll<HTMLElement>('[data-card-id]')).filter(
        (node) => node.dataset.cardId !== skipCardId,
    );
    for (let i = 0; i < nodes.length; i++) {
        const rect = nodes[i].getBoundingClientRect();
        if (clientY < rect.top + rect.height / 2) return i;
    }
    return nodes.length;
};

const KanbanColumn: React.FC<KanbanColumnProps> = ({
    boardId,
    index,
    column,
    kanban,
    boardLabels,
    onOpenCard,
    onRequestDeleteColumn,
    onRequestDeleteCard,
    onRequestClearColumn,
    onAddTask,
    onAddTaskTop,
    draggingCardId,
    cardDrop,
    onCardDragStart,
    onCardDragEnd,
    onCardDragOver,
    onCardDrop,
    columnDragActive,
    isColumnDragging,
    dropMarker,
    onColumnDragStart,
    onColumnDragEnd,
    onColumnDragOver,
    onColumnDrop,
}) => {
    const cardsRef = useRef<HTMLDivElement>(null);

    const [renaming, setRenaming] = useState(false);
    const [nameDraft, setNameDraft] = useState(column.name);
    // Anchor rect for the "…" options menu (Rename / Delete), or null when closed.
    const [menuAnchor, setMenuAnchor] = useState<DOMRect | null>(null);

    const commitRename = () => {
        kanban.renameColumn(boardId, column.id, nameDraft);
        setRenaming(false);
    };

    const startRename = () => {
        setNameDraft(column.name);
        setRenaming(true);
    };

    // The board reports a drop index in "non-dragged cards" terms; map it back to
    // the card it should sit before so the line lands in the right visual gap.
    const lineBeforeCardId = (() => {
        if (!cardDrop || cardDrop.columnId !== column.id || !draggingCardId) return null;
        const without = column.cards.filter((card) => card.id !== draggingCardId);
        return cardDrop.index < without.length ? without[cardDrop.index].id : '__end__';
    })();

    const isCardDropTarget = cardDrop?.columnId === column.id && draggingCardId !== null;

    const handleDragOver = (event: React.DragEvent) => {
        if (draggingCardId) {
            event.preventDefault();
            event.dataTransfer.dropEffect = 'move';
            const idx = cardsRef.current
                ? computeCardIndex(cardsRef.current, event.clientY, draggingCardId)
                : column.cards.length;
            onCardDragOver(column.id, idx);
        } else if (columnDragActive) {
            event.preventDefault();
            event.dataTransfer.dropEffect = 'move';
            const rect = event.currentTarget.getBoundingClientRect();
            const before = event.clientX < rect.left + rect.width / 2;
            onColumnDragOver(before ? index : index + 1);
        }
    };

    const handleDrop = (event: React.DragEvent) => {
        if (draggingCardId) {
            event.preventDefault();
            event.stopPropagation();
            const idx = cardsRef.current
                ? computeCardIndex(cardsRef.current, event.clientY, draggingCardId)
                : column.cards.length;
            onCardDrop(column.id, idx);
        } else if (columnDragActive) {
            event.preventDefault();
            event.stopPropagation();
            onColumnDrop();
        }
    };

    return (
        <section
            className={`kanban-column ${isColumnDragging ? 'dragging' : ''} ${dropMarker ? `drop-${dropMarker}` : ''}`}
            onDragOver={handleDragOver}
            onDrop={handleDrop}
        >
            <header
                className={`kanban-column-head ${renaming ? 'editing' : ''}`}
                draggable={!renaming}
                onDragStart={(event) => onColumnDragStart(column.id, event)}
                onDragEnd={onColumnDragEnd}
            >
                {renaming ? (
                    <input
                        className="kanban-column-rename"
                        autoFocus
                        value={nameDraft}
                        onChange={(event) => setNameDraft(event.target.value)}
                        onBlur={commitRename}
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
                                commitRename();
                            } else if (event.key === 'Escape') {
                                event.preventDefault();
                                setNameDraft(column.name);
                                setRenaming(false);
                            }
                        }}
                    />
                ) : (
                    <>
                        <button
                            type="button"
                            className="kanban-column-name"
                            title="Double-click to rename"
                            onDoubleClick={startRename}
                        >
                            <span className="kanban-column-name-text">{column.name}</span>
                            <span className="kanban-column-count">{column.cards.length}</span>
                        </button>
                        <button
                            type="button"
                            className="kanban-column-add"
                            aria-label="Add task to top of column"
                            title="Add task to top"
                            onMouseDown={(event) => event.stopPropagation()}
                            onClick={() => onAddTaskTop(column.id)}
                        >
                            <PlusIcon />
                        </button>
                        {column.cards.length > 0 && (
                            <button
                                type="button"
                                className="kanban-column-clear"
                                aria-label="Delete all tasks in this column"
                                title="Delete all tasks in this column"
                                onMouseDown={(event) => event.stopPropagation()}
                                onClick={() => onRequestClearColumn(column)}
                            >
                                Clear
                            </button>
                        )}
                        <button
                            type="button"
                            className={`kanban-column-menu ${menuAnchor ? 'menu-open' : ''}`}
                            aria-label="Column options"
                            title="Rename or delete column"
                            aria-haspopup="menu"
                            onMouseDown={(event) => event.stopPropagation()}
                            onClick={(event) => setMenuAnchor(event.currentTarget.getBoundingClientRect())}
                        >
                            <DotsIcon />
                        </button>
                    </>
                )}
            </header>

            <div className={`kanban-column-cards ${isCardDropTarget ? 'card-drop-target' : ''}`} ref={cardsRef}>
                {column.cards.length === 0 && !isCardDropTarget && <div className="kanban-column-empty">No tasks yet</div>}
                {column.cards.map((card) => (
                    <React.Fragment key={card.id}>
                        {lineBeforeCardId === card.id && <div className="kanban-card-drop-line" />}
                        <KanbanCard
                            card={card}
                            columnId={column.id}
                            boardLabels={boardLabels}
                            dragging={draggingCardId === card.id}
                            onOpen={() => onOpenCard(column.id, card.id)}
                            onDelete={() => onRequestDeleteCard(column, card)}
                            onToggleComplete={() => kanban.setCardComplete(boardId, column.id, card.id, !card.completed)}
                            onAddAttachment={(attachment) =>
                                kanban.addAttachment(boardId, column.id, card.id, attachment)
                            }
                            onRemoveAttachment={(attachmentId) =>
                                kanban.removeAttachment(boardId, column.id, card.id, attachmentId)
                            }
                            onDragStart={onCardDragStart}
                            onDragEnd={onCardDragEnd}
                        />
                    </React.Fragment>
                ))}
                {lineBeforeCardId === '__end__' && <div className="kanban-card-drop-line" />}
            </div>

            <footer className="kanban-column-foot">
                {/* Opens the task editor (title + description) for a new task in this
                    column — see KanbanBoard's create-mode CardEditor. */}
                <button type="button" className="kanban-add-card-btn" onClick={() => onAddTask(column.id)}>
                    <span className="kanban-add-glyph" aria-hidden="true">
                        +
                    </span>
                    Add task
                </button>
            </footer>

            {menuAnchor && (
                <KanbanRowMenu
                    anchor={menuAnchor}
                    deleteLabel="Delete column"
                    onRename={() => {
                        setMenuAnchor(null);
                        startRename();
                    }}
                    onDelete={() => {
                        setMenuAnchor(null);
                        onRequestDeleteColumn(column);
                    }}
                    onClose={() => setMenuAnchor(null)}
                />
            )}
        </section>
    );
};

export default KanbanColumn;
