import React, { useEffect, useMemo, useState } from 'react';
import type { KanbanStore } from '../kanban/useKanbanStore';
import type { KanbanCard, KanbanColumn } from '../kanban/types';
import './CodeKanbanView.css';

// ─────────────────────────────────────────────────────────────────────────────
// A compact Kanban board viewer for the Code right sidebar — one of the work-area
// tabs alongside Terminal / Editor / Diff / Plan. It shares the SAME board store
// as the Kanban app, so edits here (toggling a task done, adding a card) show up
// there too. A board picker at the top selects which project's board to view;
// the picker defaults to the Kanban app's active board.
//
// It's intentionally lighter than the full KanbanBoard: a horizontally-scrolling
// row of columns with quick-add and completion toggle, sized for the narrow
// drawer. The full card editor / drag-across-columns live in the Kanban app.
// ─────────────────────────────────────────────────────────────────────────────

const ChevronIcon: React.FC<{ open: boolean }> = ({ open }) => (
    <svg
        width="12"
        height="12"
        viewBox="0 0 16 16"
        fill="none"
        aria-hidden="true"
        style={{ transform: open ? 'rotate(90deg)' : 'none', transition: 'transform 140ms ease' }}
    >
        <path d="M6 4l4 4-4 4" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
);

const PlusIcon: React.FC = () => (
    <svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <path d="M8 3.5v9M3.5 8h9" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
    </svg>
);

const CheckIcon: React.FC = () => (
    <svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <path d="M3.5 8.5 6.5 11.5 12.5 4.5" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
);

interface CodeKanbanViewProps {
    kanban: KanbanStore;
}

const CodeKanbanView: React.FC<CodeKanbanViewProps> = ({ kanban }) => {
    const { boards, activeBoardId } = kanban;

    // The board shown in this viewer. Defaults to the Kanban app's active board,
    // then the most-recent board; the user can switch via the picker. Persisted so
    // the choice survives tab switches.
    const PICK_KEY = 'chatoss.code.kanbanBoardId.v1';
    const [boardId, setBoardId] = useState<string | null>(() => {
        try {
            const stored = localStorage.getItem(PICK_KEY);
            if (stored && boards.some((b) => b.id === stored)) return stored;
        } catch {
            // ignore
        }
        return activeBoardId ?? boards[0]?.id ?? null;
    });

    // Keep the pick in sync with reality: if the picked board is deleted, fall
    // back to the active board / first board. Also follow the Kanban app's active
    // board the FIRST time the user opens this tab (when no explicit pick exists).
    useEffect(() => {
        if (boardId && boards.some((b) => b.id === boardId)) return;
        const next = activeBoardId ?? boards[0]?.id ?? null;
        setBoardId(next);
    }, [boardId, boards, activeBoardId]);

    const pickBoard = (id: string | null) => {
        setBoardId(id);
        try {
            if (id) localStorage.setItem(PICK_KEY, id);
            else localStorage.removeItem(PICK_KEY);
        } catch {
            // ignore
        }
    };

    const board = useMemo(() => boards.find((b) => b.id === boardId) ?? null, [boards, boardId]);

    // Sort boards newest-first by updatedAt for the picker (matches the Kanban
    // library's "recent" default) so the freshest boards are on top.
    const sortedBoards = useMemo(
        () => [...boards].sort((a, b) => b.updatedAt - a.updatedAt),
        [boards],
    );

    const [pickerOpen, setPickerOpen] = useState(false);
    // Per-column quick-add drafts: { [columnId]: string }
    const [drafts, setDrafts] = useState<Record<string, string>>({});
    const [collapsedColumns, setCollapsedColumns] = useState<Set<string>>(() => new Set());

    const toggleColumn = (columnId: string) =>
        setCollapsedColumns((prev) => {
            const next = new Set(prev);
            if (next.has(columnId)) next.delete(columnId);
            else next.add(columnId);
            return next;
        });

    const addCard = (column: KanbanColumn) => {
        const text = (drafts[column.id] ?? '').trim();
        if (!text || !board) return;
        kanban.addCard(board.id, column.id, { title: text });
        setDrafts((prev) => ({ ...prev, [column.id]: '' }));
    };

    const toggleComplete = (column: KanbanColumn, card: KanbanCard) => {
        if (!board) return;
        kanban.setCardComplete(board.id, column.id, card.id, !card.completed);
    };

    if (sortedBoards.length === 0) {
        return (
            <div className="code-kanban-empty">
                <p>No Kanban projects yet.</p>
                <p className="muted">Open the Kanban app to create one.</p>
            </div>
        );
    }

    return (
        <div className="code-kanban-view">
            <div className="code-kanban-header">
                <button
                    type="button"
                    className="code-kanban-picker"
                    onClick={() => setPickerOpen((open) => !open)}
                    aria-expanded={pickerOpen}
                    aria-label="Select board"
                >
                    <ChevronIcon open={pickerOpen} />
                    <span className="code-kanban-picker-name">{board?.name ?? 'Select a board'}</span>
                </button>
                {pickerOpen && (
                    <div className="code-kanban-picker-menu" role="listbox">
                        {sortedBoards.map((b) => (
                            <button
                                key={b.id}
                                type="button"
                                role="option"
                                aria-selected={b.id === boardId}
                                className={`code-kanban-picker-item ${b.id === boardId ? 'active' : ''}`}
                                onClick={() => {
                                    pickBoard(b.id);
                                    setPickerOpen(false);
                                }}
                            >
                                {b.name}
                            </button>
                        ))}
                    </div>
                )}
            </div>

            {!board ? (
                <div className="code-kanban-empty">
                    <p>Select a board above.</p>
                </div>
            ) : (
                <div className="code-kanban-columns">
                    {board.columns.map((column) => {
                        const collapsed = collapsedColumns.has(column.id);
                        const done = column.cards.filter((c) => c.completed).length;
                        return (
                            <div key={column.id} className="code-kanban-column">
                                <div className="code-kanban-column-head">
                                    <button
                                        type="button"
                                        className="code-kanban-column-toggle"
                                        onClick={() => toggleColumn(column.id)}
                                        aria-label={collapsed ? 'Expand column' : 'Collapse column'}
                                    >
                                        <ChevronIcon open={!collapsed} />
                                    </button>
                                    <span className="code-kanban-column-name">{column.name}</span>
                                    <span className="code-kanban-column-count">
                                        {done}/{column.cards.length}
                                    </span>
                                </div>
                                {!collapsed && (
                                    <div className="code-kanban-cards">
                                        {column.cards.map((card) => (
                                            <div
                                                key={card.id}
                                                className={`code-kanban-card ${card.completed ? 'done' : ''}`}
                                            >
                                                <button
                                                    type="button"
                                                    className={`code-kanban-check ${card.completed ? 'checked' : ''}`}
                                                    onClick={() => toggleComplete(column, card)}
                                                    aria-label={
                                                        card.completed ? 'Mark incomplete' : 'Mark complete'
                                                    }
                                                >
                                                    {card.completed && <CheckIcon />}
                                                </button>
                                                <span className="code-kanban-card-title">{card.title}</span>
                                            </div>
                                        ))}
                                        {column.cards.length === 0 && (
                                            <div className="code-kanban-card-empty">No tasks</div>
                                        )}
                                        <div className="code-kanban-add">
                                            <PlusIcon />
                                            <input
                                                type="text"
                                                placeholder="Add a task"
                                                value={drafts[column.id] ?? ''}
                                                onChange={(event) =>
                                                    setDrafts((prev) => ({
                                                        ...prev,
                                                        [column.id]: event.target.value,
                                                    }))
                                                }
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
                                                        addCard(column);
                                                    }
                                                }}
                                            />
                                        </div>
                                    </div>
                                )}
                            </div>
                        );
                    })}
                </div>
            )}
        </div>
    );
};

export default CodeKanbanView;