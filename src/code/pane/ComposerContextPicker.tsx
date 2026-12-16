import React from 'react';
import type { KanbanBoard } from '../../kanban/types';
import { baseName } from './format';
import { ChevronLeftIcon, ChevronRightIcon, FolderIcon, LayoutIcon, PaperclipIcon } from './icons';

// The composer's "+" / "@" context picker: a root menu that drills into a
// searchable list of Kanban boards or other projects to attach as read-only
// context, plus a shortcut to the OS file picker.
//
// State lives in the Composer, not here — opening this popover is driven either by
// the "+" button or by an "@" token under the caret in the textarea, and picking an
// item has to strip that token back out of the input.
interface ComposerContextPickerProps {
    popoverRef: React.RefObject<HTMLDivElement | null>;
    searchRef: React.RefObject<HTMLInputElement | null>;
    // `null` is the root menu; the others are the drilled-down list views.
    view: 'board' | 'project' | null;
    onView: (view: 'board' | 'project' | null) => void;
    query: string;
    onQuery: (query: string) => void;
    // Boards / projects still available to attach, already filtered by `query`.
    boardCandidates: KanbanBoard[];
    projectCandidates: string[];
    // Whether the user has any boards at all — picks the empty-list wording
    // ("create one in Kanban" vs "no matching boards").
    hasBoards: boolean;
    onPickBoard: (board: KanbanBoard) => void;
    onPickProject: (path: string) => void;
    onPickFile: () => void;
}

const ComposerContextPicker: React.FC<ComposerContextPickerProps & { dropUp: boolean }> = ({
    popoverRef,
    searchRef,
    view,
    onView,
    query,
    onQuery,
    boardCandidates,
    projectCandidates,
    hasBoards,
    onPickBoard,
    onPickProject,
    onPickFile,
    dropUp,
}) => (
    <div
        ref={popoverRef}
        className={`mention-popover mention-popover-plus ${dropUp ? '' : 'drop-down'}`}
        role={view ? 'listbox' : undefined}
        onMouseDown={(event) => event.preventDefault()}
    >
        {view === null ? (
            <div className="plus-menu">
                <button
                    type="button"
                    className="mention-row mention-row-action mention-row-drill"
                    onClick={onPickFile}
                >
                    <span className="mention-row-action-icon" aria-hidden="true">
                        <PaperclipIcon />
                    </span>
                    <span className="mention-row-name">Add a file from your computer…</span>
                </button>
                <div className="mention-popover-divider" role="separator" />
                <button
                    type="button"
                    className="mention-row mention-row-action mention-row-drill"
                    onClick={() => onView('board')}
                >
                    <span className="mention-row-action-icon" aria-hidden="true">
                        <LayoutIcon />
                    </span>
                    <span className="mention-row-name">Add a Kanban board</span>
                    <span className="mention-row-chevron" aria-hidden="true">
                        <ChevronRightIcon />
                    </span>
                </button>
                <button
                    type="button"
                    className="mention-row mention-row-action mention-row-drill"
                    onClick={() => onView('project')}
                >
                    <span className="mention-row-action-icon" aria-hidden="true">
                        <FolderIcon />
                    </span>
                    <span className="mention-row-name">Add another project</span>
                    <span className="mention-row-chevron" aria-hidden="true">
                        <ChevronRightIcon />
                    </span>
                </button>
            </div>
        ) : view === 'board' ? (
            <div className="plus-list">
                <div className="plus-list-header">
                    <button type="button" className="plus-back" onClick={() => onView(null)} aria-label="Back">
                        <ChevronLeftIcon />
                    </button>
                    <span>Add a Kanban board</span>
                </div>
                <input
                    ref={searchRef}
                    type="text"
                    className="plus-search"
                    placeholder="Search boards…"
                    value={query}
                    onChange={(event) => onQuery(event.target.value)}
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
                            onView(null);
                            onQuery('');
                        }
                    }}
                />
                {boardCandidates.length > 0 ? (
                    boardCandidates.map((board) => (
                        <button
                            type="button"
                            key={`pb-${board.id}`}
                            role="option"
                            className="mention-row"
                            onClick={() => onPickBoard(board)}
                        >
                            <span className="mention-row-name">{board.name}</span>
                            <span className="mention-row-meta">board</span>
                        </button>
                    ))
                ) : (
                    <div className="mention-empty">
                        {!hasBoards ? 'No boards yet — create one in Kanban.' : 'No matching boards.'}
                    </div>
                )}
            </div>
        ) : (
            <div className="plus-list">
                <div className="plus-list-header">
                    <button type="button" className="plus-back" onClick={() => onView(null)} aria-label="Back">
                        <ChevronLeftIcon />
                    </button>
                    <span>Add another project</span>
                </div>
                <input
                    ref={searchRef}
                    type="text"
                    className="plus-search"
                    placeholder="Search projects…"
                    value={query}
                    onChange={(event) => onQuery(event.target.value)}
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
                            onView(null);
                            onQuery('');
                        }
                    }}
                />
                {projectCandidates.length > 0 ? (
                    projectCandidates.map((path) => (
                        <button
                            type="button"
                            key={`pp-${path}`}
                            role="option"
                            className="mention-row mention-row-project"
                            onClick={() => onPickProject(path)}
                        >
                            <span className="mention-row-icon" aria-hidden="true">
                                <FolderIcon />
                            </span>
                            <span className="mention-row-body">
                                <span className="mention-row-name">{baseName(path)}</span>
                                <span className="mention-row-meta">project</span>
                            </span>
                        </button>
                    ))
                ) : (
                    <div className="mention-empty">No other projects available.</div>
                )}
            </div>
        )}
    </div>
);

export default ComposerContextPicker;
