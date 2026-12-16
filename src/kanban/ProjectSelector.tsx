import React, { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { KanbanBoard } from './types';

// ─────────────────────────────────────────────────────────────────────────────
// The project selector that sits at the bottom-left of the Kanban composer
// (Codex-style): a plain-text trigger naming the project this chat is working in,
// click to switch to another project, start a new one, or detach from projects.
// Switching re-points the board pane (the parent wires that through the store).
// ─────────────────────────────────────────────────────────────────────────────

interface ProjectSelectorProps {
    boards: KanbanBoard[];
    // The board the chat is currently working in (mirrors the board pane); null = none.
    currentBoardId: string | null;
    // Switch to an existing project, or detach (null = "Don't work in a project").
    onSelect: (boardId: string | null) => void;
    // Create a new project with the given name (parent makes it the active blank board).
    onCreate: (name: string) => void;
}

const ProjectIcon: React.FC = () => (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <rect x="2.5" y="2.5" width="11" height="11" rx="2.25" stroke="currentColor" strokeWidth="1.3" />
        <path d="M6 2.75v10.5" stroke="currentColor" strokeWidth="1.3" />
    </svg>
);

const ChevronIcon: React.FC = () => (
    <svg className="project-caret" width="11" height="11" viewBox="0 0 12 12" fill="none" aria-hidden="true">
        <path d="M3 4.5 6 7.5 9 4.5" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
);

const CheckIcon: React.FC = () => (
    <svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <path d="M3.5 8.5 6.5 11.5 12.5 5" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
);

const SearchIcon: React.FC = () => (
    <svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <circle cx="7" cy="7" r="4.25" stroke="currentColor" strokeWidth="1.3" />
        <path d="m10.3 10.3 3 3" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
    </svg>
);

const PlusIcon: React.FC = () => (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <path d="M8 3.5v9M3.5 8h9" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
    </svg>
);

const DetachIcon: React.FC = () => (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <path d="M4.5 4.5 11.5 11.5M11.5 4.5 4.5 11.5" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
    </svg>
);

const ProjectSelector: React.FC<ProjectSelectorProps> = ({ boards, currentBoardId, onSelect, onCreate }) => {
    const [open, setOpen] = useState(false);
    const [query, setQuery] = useState('');
    const [modalOpen, setModalOpen] = useState(false);
    const [draft, setDraft] = useState('New project');
    const rootRef = useRef<HTMLDivElement>(null);
    const searchRef = useRef<HTMLInputElement>(null);
    const modalInputRef = useRef<HTMLInputElement>(null);

    const current = boards.find((board) => board.id === currentBoardId) ?? null;
    const label = current?.name ?? 'No project';

    const filtered = useMemo(() => {
        const sorted = [...boards].sort((a, b) =>
            a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' }),
        );
        const needle = query.trim().toLowerCase();
        return needle ? sorted.filter((board) => board.name.toLowerCase().includes(needle)) : sorted;
    }, [boards, query]);

    // Close the dropdown on an outside click or Escape.
    useEffect(() => {
        if (!open) return;
        const onDown = (event: MouseEvent) => {
            if (rootRef.current && !rootRef.current.contains(event.target as Node)) setOpen(false);
        };
        const onKey = (event: KeyboardEvent) => {
            if (event.key === 'Escape') setOpen(false);
        };
        document.addEventListener('mousedown', onDown);
        document.addEventListener('keydown', onKey);
        return () => {
            document.removeEventListener('mousedown', onDown);
            document.removeEventListener('keydown', onKey);
        };
    }, [open]);

    // Reset the filter and focus search whenever the dropdown opens.
    useEffect(() => {
        if (!open) return;
        setQuery('');
        requestAnimationFrame(() => searchRef.current?.focus());
    }, [open]);

    // Focus + select the name field when the modal opens, so the user can just type.
    useEffect(() => {
        if (!modalOpen) return;
        requestAnimationFrame(() => {
            modalInputRef.current?.focus();
            modalInputRef.current?.select();
        });
    }, [modalOpen]);

    const choose = (boardId: string | null) => {
        onSelect(boardId);
        setOpen(false);
    };

    const openModal = () => {
        setOpen(false);
        setDraft('New project');
        setModalOpen(true);
    };

    const submitModal = () => {
        const name = draft.trim();
        if (!name) return;
        onCreate(name);
        setModalOpen(false);
    };

    return (
        <div className="project-selector" ref={rootRef}>
            <button
                type="button"
                className={`project-trigger ${current ? '' : 'is-none'}`}
                onClick={() => setOpen((value) => !value)}
                title={current ? `Working in “${label}” — click to switch` : 'No project — click to choose one'}
                aria-haspopup="dialog"
                aria-expanded={open}
            >
                <span className="project-trigger-icon" aria-hidden="true">
                    <ProjectIcon />
                </span>
                <span className="project-trigger-name">{label}</span>
                <ChevronIcon />
            </button>

            {open && (
                <div className="project-popover" role="dialog" aria-label="Switch project">
                    <div className="project-search">
                        <span className="project-search-icon" aria-hidden="true">
                            <SearchIcon />
                        </span>
                        <input
                            ref={searchRef}
                            type="text"
                            placeholder="Search projects"
                            value={query}
                            onChange={(event) => setQuery(event.target.value)}
                        />
                    </div>

                    <div className="project-list">
                        {filtered.map((board) => {
                            const isActive = board.id === currentBoardId;
                            return (
                                <button
                                    key={board.id}
                                    type="button"
                                    className={`project-row ${isActive ? 'active' : ''}`}
                                    onClick={() => choose(board.id)}
                                >
                                    <span className="project-row-icon" aria-hidden="true">
                                        <ProjectIcon />
                                    </span>
                                    <span className="project-row-name">{board.name}</span>
                                    {isActive && (
                                        <span className="project-row-check" aria-hidden="true">
                                            <CheckIcon />
                                        </span>
                                    )}
                                </button>
                            );
                        })}
                        {filtered.length === 0 && <div className="project-empty">No projects found.</div>}
                    </div>

                    <div className="project-divider" role="separator" />

                    <button type="button" className="project-row project-action" onClick={openModal}>
                        <span className="project-row-icon" aria-hidden="true">
                            <PlusIcon />
                        </span>
                        <span className="project-row-name">New project</span>
                    </button>
                    <button type="button" className="project-row project-action" onClick={() => choose(null)}>
                        <span className="project-row-icon" aria-hidden="true">
                            <DetachIcon />
                        </span>
                        <span className="project-row-name">Don't work in a project</span>
                    </button>
                </div>
            )}

            {modalOpen &&
                createPortal(
                    <div className="modal-overlay" onMouseDown={() => setModalOpen(false)}>
                        <div
                            className="modal confirm-modal name-project-modal"
                            role="dialog"
                            aria-modal="true"
                            aria-label="Name project"
                            onMouseDown={(event) => event.stopPropagation()}
                        >
                            <div className="modal-header">
                                <h2>Name project</h2>
                                <button
                                    type="button"
                                    className="modal-close"
                                    aria-label="Close"
                                    onClick={() => setModalOpen(false)}
                                >
                                    ×
                                </button>
                            </div>
                            <div className="modal-body name-project-body">
                                <span className="field-hint">Keep it short and recognizable</span>
                                <input
                                    ref={modalInputRef}
                                    className="field-input"
                                    value={draft}
                                    onChange={(event) => setDraft(event.target.value)}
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
                                            submitModal();
                                        } else if (event.key === 'Escape') {
                                            event.preventDefault();
                                            setModalOpen(false);
                                        }
                                    }}
                                />
                            </div>
                            <div className="confirm-actions">
                                <button type="button" className="modal-cancel" onClick={() => setModalOpen(false)}>
                                    Cancel
                                </button>
                                <button type="button" className="modal-save" onClick={submitModal} disabled={!draft.trim()}>
                                    Save
                                </button>
                            </div>
                        </div>
                    </div>,
                    document.body,
                )}
        </div>
    );
};

export default ProjectSelector;
