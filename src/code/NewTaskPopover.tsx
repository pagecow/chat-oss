import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { KanbanBoard } from '../kanban/types';

// A small "+ New task" control in the Code shell's top-right corner (beside the
// editor-panel toggle): lets the USER manually add a follow-up-task chip — the
// same chip the agent's propose_task tool creates (title, description, target
// project, optional Kanban board), just user-initiated.
//
// The popover is portaled to <body> and positioned via a measured rect from the
// trigger button, mirroring CodeSidebar's `.code-ctx-menu` — the proven pattern
// in this codebase for floating UI that must escape an ancestor's stacking
// context (here, the top-right corner container sits below the file-tree
// drawer's own content in stacking order, which left the drawer visibly peeking
// out past a same-subtree popover's edge).

const baseName = (path: string): string => path.split(/[\\/]/).filter(Boolean).pop() ?? path;

interface NewTaskPopoverProps {
    currentProjectRoot: string | null;
    recentProjects: string[];
    // All Kanban boards — the user can attach one to the new task chat on Start.
    boards: KanbanBoard[];
    onCreate: (
        title: string,
        description: string,
        projectRoot: string | null,
        boardId?: string | null,
        worktree?: boolean,
    ) => void;
}

const NewTaskPopover: React.FC<NewTaskPopoverProps> = ({ currentProjectRoot, recentProjects, boards, onCreate }) => {
    const [open, setOpen] = useState(false);
    const [title, setTitle] = useState('');
    const [description, setDescription] = useState('');
    const [projectRoot, setProjectRoot] = useState<string | null>(currentProjectRoot);
    const [boardId, setBoardId] = useState<string | null>(null);
    // Whether "Start" should run the task in its own git worktree. Defaults to
    // true (matches the propose_task tool default) — worktrees keep concurrent
    // work from clashing on the same repo. The user can opt out here.
    const [worktree, setWorktree] = useState(true);
    const [anchor, setAnchor] = useState<{ top: number; right: number } | null>(null);
    const triggerRef = useRef<HTMLButtonElement>(null);
    const popoverRef = useRef<HTMLFormElement>(null);

    // Measure the shared corner container's position each time the popover opens
    // (NOT the trigger button's own rect — it's the first of two flex children
    // there, so its own right edge sits well left of the true corner, which left
    // the drawer peeking out past the popover's edge). The portaled form is no
    // longer a DOM descendant of either, so this is the only way it lines up.
    useLayoutEffect(() => {
        if (!open || !triggerRef.current) return;
        const container = triggerRef.current.closest('.code-window-controls-right') ?? triggerRef.current;
        const rect = container.getBoundingClientRect();
        setAnchor({ top: rect.bottom + 6, right: window.innerWidth - rect.right });
    }, [open]);

    useEffect(() => {
        if (!open) return;
        const onPointer = (event: MouseEvent) => {
            const target = event.target as Node;
            if (triggerRef.current?.contains(target)) return;
            if (popoverRef.current?.contains(target)) return;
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

    // Reset the draft (and default the project to whichever is open right now)
    // each time the popover opens fresh.
    useEffect(() => {
        if (open) {
            setTitle('');
            setDescription('');
            setProjectRoot(currentProjectRoot);
            setBoardId(null);
            setWorktree(true);
        }
    }, [open, currentProjectRoot]);

    // Current project first, then the rest of the recents (de-duped) — mirrors
    // CodeProjectSelector's ordering so the active folder always reads on top.
    const projectOptions = [
        ...(currentProjectRoot ? [currentProjectRoot] : []),
        ...recentProjects.filter((path) => path !== currentProjectRoot),
    ];

    const canSubmit = title.trim().length > 0 || description.trim().length > 0;

    const submit = () => {
        if (!canSubmit) return;
        onCreate(title, description, projectRoot, boardId || null, worktree);
        setOpen(false);
    };

    return (
        <>
            <button
                ref={triggerRef}
                type="button"
                className={`new-task-trigger ${open ? 'is-open' : ''}`}
                onClick={() => setOpen((value) => !value)}
                title="New task"
                aria-label="New task"
                aria-haspopup="dialog"
                aria-expanded={open}
            >
                <span className="new-task-plus" aria-hidden="true">
                    {/* A real SVG plus, not a text "+": the text glyph's baseline box
                        made it sit a pixel off the 16px toolbar icons beside it. */}
                    <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                        <path d="M8 3.4v9.2M3.4 8h9.2" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
                    </svg>
                </span>
            </button>
            {open &&
                anchor &&
                createPortal(
                    <form
                        className="new-task-popover"
                        role="dialog"
                        aria-label="New task"
                        ref={popoverRef}
                        style={{ top: anchor.top, right: anchor.right }}
                        onSubmit={(event) => {
                            event.preventDefault();
                            submit();
                        }}
                    >
                        <div className="new-task-field">
                            <label htmlFor="new-task-title">Title</label>
                            <input
                                id="new-task-title"
                                autoFocus
                                placeholder="e.g. Add tests for the auth flow"
                                value={title}
                                onChange={(event) => setTitle(event.target.value)}
                            />
                        </div>
                        <div className="new-task-field">
                            <label htmlFor="new-task-description">Description</label>
                            <textarea
                                id="new-task-description"
                                placeholder="Enough detail for a fresh chat to act on, without seeing this conversation…"
                                rows={4}
                                value={description}
                                onChange={(event) => setDescription(event.target.value)}
                            />
                        </div>
                        {projectOptions.length > 0 && (
                            <div className="new-task-field">
                                <label htmlFor="new-task-project">Project</label>
                                <select
                                    id="new-task-project"
                                    value={projectRoot ?? ''}
                                    onChange={(event) => setProjectRoot(event.target.value || null)}
                                >
                                    {projectOptions.map((path) => (
                                        <option key={path} value={path}>
                                            {baseName(path)}
                                        </option>
                                    ))}
                                </select>
                            </div>
                        )}
                        {boards.length > 0 && (
                            <div className="new-task-field">
                                <label htmlFor="new-task-board">Kanban board</label>
                                <select
                                    id="new-task-board"
                                    value={boardId ?? ''}
                                    onChange={(event) => setBoardId(event.target.value || null)}
                                >
                                    <option value="">None</option>
                                    {boards.map((board) => (
                                        <option key={board.id} value={board.id}>
                                            {board.name}
                                        </option>
                                    ))}
                                </select>
                            </div>
                        )}
                        <div className="new-task-field new-task-field-row">
                            <label htmlFor="new-task-worktree">Run in a new worktree</label>
                            <button
                                type="button"
                                id="new-task-worktree"
                                role="switch"
                                aria-checked={worktree}
                                className={`new-task-toggle ${worktree ? 'on' : ''}`}
                                title={
                                    worktree
                                        ? 'Start in an isolated git worktree (own branch) — concurrent work won’t clash'
                                        : 'Start in the main checkout (shared working directory)'
                                }
                                onClick={() => setWorktree((value) => !value)}
                            >
                                <span className="new-task-toggle-track">
                                    <span className="new-task-toggle-knob" />
                                </span>
                            </button>
                        </div>
                        <div className="new-task-actions">
                            <button type="button" className="new-task-cancel" onClick={() => setOpen(false)}>
                                Cancel
                            </button>
                            <button type="submit" className="new-task-submit" disabled={!canSubmit}>
                                Create
                            </button>
                        </div>
                    </form>,
                    document.body,
                )}
        </>
    );
};

export default NewTaskPopover;
