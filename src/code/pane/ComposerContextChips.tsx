import React from 'react';
import type { KanbanBoard } from '../../kanban/types';
import type { AttachedFile } from '../../lib/files';
import { baseName } from './format';
import { FolderIcon, PaperclipIcon } from './icons';

// The strip above the input listing what's attached to this chat as read-only
// context — Kanban boards, other projects, files picked from the computer — each
// removable with an ×. Renders nothing when nothing is attached.
//
// The "Work through board" runner rides along here because it only makes sense
// while a board chip is showing.
interface ComposerContextChipsProps {
    boards?: KanbanBoard[];
    attachedBoardIds?: string[];
    onDetachBoard?: (id: string) => void;
    projectRoot: string | null;
    attachedProjectRoots?: string[];
    onDetachProject?: (path: string) => void;
    contextFiles?: AttachedFile[];
    onRemoveContextFile?: (id: string) => void;
    // "Work through board" runner (shown when a board is attached).
    boardAttached: boolean;
    onStartBoardRun?: () => void;
    isStreaming: boolean;
}

const ComposerContextChips: React.FC<ComposerContextChipsProps> = ({
    boards,
    attachedBoardIds,
    onDetachBoard,
    projectRoot,
    attachedProjectRoots,
    onDetachProject,
    contextFiles,
    onRemoveContextFile,
    boardAttached,
    onStartBoardRun,
    isStreaming,
}) => {
    const attachedBoards = (attachedBoardIds ?? [])
        .map((id) => (boards ?? []).find((board) => board.id === id))
        .filter((board): board is KanbanBoard => Boolean(board));
    const attachedProjects = (attachedProjectRoots ?? []).filter((path) => path !== projectRoot);
    const hasContext =
        attachedBoards.length > 0 || attachedProjects.length > 0 || (contextFiles?.length ?? 0) > 0;

    if (!hasContext) return null;

    return (
        <div className="composer-chiprow">
            <div className="mention-chips">
                {attachedBoards.map((board) => (
                    <span key={board.id} className="mention-chip" title={board.name}>
                        <span className="mention-chip-at" aria-hidden="true">
                            @
                        </span>
                        <span className="mention-chip-name">{board.name}</span>
                        <button
                            type="button"
                            className="mention-chip-remove"
                            aria-label={`Remove ${board.name} from context`}
                            onClick={() => onDetachBoard?.(board.id)}
                        >
                            ×
                        </button>
                    </span>
                ))}
                {attachedProjects.map((path) => (
                    <span key={path} className="mention-chip is-project" title={path}>
                        <span className="mention-chip-icon" aria-hidden="true">
                            <FolderIcon />
                        </span>
                        <span className="mention-chip-name">{baseName(path)}</span>
                        <button
                            type="button"
                            className="mention-chip-remove"
                            aria-label={`Remove ${baseName(path)} from context`}
                            onClick={() => onDetachProject?.(path)}
                        >
                            ×
                        </button>
                    </span>
                ))}
                {(contextFiles ?? []).map((file) => (
                    <span key={file.id} className="mention-chip is-file" title={file.name}>
                        <span className="mention-chip-icon" aria-hidden="true">
                            <PaperclipIcon />
                        </span>
                        <span className="mention-chip-name">{file.name}</span>
                        <button
                            type="button"
                            className="mention-chip-remove"
                            aria-label={`Remove ${file.name} from context`}
                            onClick={() => onRemoveContextFile?.(file.id)}
                        >
                            ×
                        </button>
                    </span>
                ))}
            </div>
            {boardAttached && onStartBoardRun && (
                <button
                    type="button"
                    className="board-run-btn"
                    title="Work through the attached board's incomplete tasks"
                    disabled={isStreaming}
                    onClick={onStartBoardRun}
                >
                    ▸ Work through board
                </button>
            )}
        </div>
    );
};

export default ComposerContextChips;
