import React from 'react';
import { worktreeNameOf } from '../types';

// The pane's confirmation dialogs. All share the .code-confirm-overlay /
// .code-confirm-modal markup: an overlay that cancels on click, a modal that
// stops propagation, and a two-button action row.

// Edit-and-resend pending confirmation: set when sending the edit would undo
// file changes made after that message. Carries the draft (text + images) so
// Cancel/Escape can reopen the edit intact.
export interface EditRevertConfirm {
    id: string;
    text: string;
    images: string[];
    files: { path: string; kind: 'add' | 'modify'; unrevertable: boolean }[];
    // 🎼 Orchestrate: sub-agents + worktrees that would be deleted on restart.
    subagents?: { id: string; task: string; worktree: boolean; branch: string | null }[];
    hasWorktree?: boolean;
}

// Resending from an earlier message rewinds the project past the discarded turns.
// Spell out exactly what that destroys — files the agent changed since, and (in
// Orchestrate) the sub-agents spawned in the future timeline.
export const EditRevertModal: React.FC<{
    revert: EditRevertConfirm;
    // Show paths relative to the chat's own project (falling back to the open
    // one) — the recorded changes belong to that project.
    relativeRoot: string | null;
    onCancel: () => void;
    onConfirm: () => void;
}> = ({ revert, relativeRoot, onCancel, onConfirm }) => {
    const relative = (path: string) =>
        relativeRoot && path.startsWith(`${relativeRoot}/`) ? path.slice(relativeRoot.length + 1) : path;
    const shown = revert.files.slice(0, 8);
    const extra = revert.files.length - shown.length;
    const unrevertable = revert.files.filter((file) => file.unrevertable).length;
    const hasFiles = revert.files.length > 0;
    const hasSubagents = (revert.subagents?.length ?? 0) > 0;
    return (
        <div className="code-confirm-overlay" role="presentation" onClick={onCancel}>
            <div
                className="code-confirm-modal"
                role="dialog"
                aria-modal="true"
                aria-labelledby="edit-revert-title"
                onClick={(event) => event.stopPropagation()}
            >
                <h2 id="edit-revert-title">
                    {hasSubagents ? 'Delete sub-agents and start over?' : 'Undo changes made after this message?'}
                </h2>
                <p>
                    Resending from this point restarts the conversation from this message.
                    {hasFiles && (
                        <>
                            {' '}
                            {revert.files.length} file
                            {revert.files.length === 1 ? '' : 's'} the agent changed after it will be
                            reverted (edited files restored, newly created files deleted).
                        </>
                    )}
                    {hasSubagents && hasFiles && ' Also,'}
                    {hasSubagents && (
                        <>
                            {' '}
                            {revert.subagents!.length} sub-agent
                            {revert.subagents!.length === 1 ? '' : 's'} spawned after this point
                            {revert.hasWorktree ? ' (and their isolated git worktrees/branch)' : ''} will be deleted.
                        </>
                    )}
                </p>
                {hasFiles && (
                    <ul className="code-confirm-files">
                        {shown.map((file) => (
                            <li key={file.path}>
                                <code>{relative(file.path)}</code>
                                {file.kind === 'add' ? ' (will be deleted)' : ''}
                                {file.unrevertable ? ' (too large to restore — kept as is)' : ''}
                            </li>
                        ))}
                        {extra > 0 && <li>…and {extra} more</li>}
                    </ul>
                )}
                {hasSubagents && (
                    <ul className="code-confirm-files">
                        {revert.subagents!.slice(0, 8).map((sub) => (
                            <li key={sub.id}>
                                {sub.task}
                                {sub.worktree && sub.branch ? ` · ${sub.branch}` : ''}
                                {sub.worktree ? ' (worktree + branch will be removed)' : ' (conversation will be removed)'}
                            </li>
                        ))}
                        {(revert.subagents!.length > 8) && (
                            <li>…and {revert.subagents!.length - 8} more</li>
                        )}
                    </ul>
                )}
                <p className="code-confirm-note">
                    {hasFiles && "Changes made by terminal commands aren't tracked and won't be undone."}
                    {hasFiles && hasSubagents && ' '}
                    {hasSubagents && "Sub-agent conversations and any worktrees they created will be permanently removed."}
                    {unrevertable > 0 && (
                        <>
                            {' '}
                            {unrevertable} file{unrevertable === 1 ? '' : 's'} can't be restored automatically.
                        </>
                    )}
                </p>
                <div className="code-confirm-actions">
                    <button type="button" className="btn-small" onClick={onCancel}>
                        Cancel
                    </button>
                    <button type="button" className="btn-small code-confirm-danger" onClick={onConfirm}>
                        {hasSubagents ? 'Delete sub-agents & resend' : 'Undo changes & resend'}
                    </button>
                </div>
            </div>
        </div>
    );
};

// "Work through board": the agent walks the attached board's incomplete tasks.
export const BoardRunModal: React.FC<{ onCancel: () => void; onStart: () => void }> = ({ onCancel, onStart }) => (
    <div className="code-confirm-overlay" role="presentation" onClick={onCancel}>
        <div
            className="code-confirm-modal"
            role="dialog"
            aria-modal="true"
            aria-labelledby="board-run-title"
            onClick={(event) => event.stopPropagation()}
        >
            <h2 id="board-run-title">Work through the board?</h2>
            <p>
                The agent will read the attached board and work through its incomplete tasks one by one —
                implementing each with its code tools and checking it off — until the board is done. This can
                make many file changes and run commands.
            </p>
            <div className="code-confirm-actions">
                <button type="button" className="btn-small" onClick={onCancel}>
                    Cancel
                </button>
                <button type="button" className="btn-small board-run-confirm" onClick={onStart}>
                    Start
                </button>
            </div>
        </div>
    </div>
);

export const DeleteWorktreeModal: React.FC<{
    worktreePath: string | null;
    branch: string | null | undefined;
    onCancel: () => void;
    onDelete: () => void;
}> = ({ worktreePath, branch, onCancel, onDelete }) => (
    <div className="code-confirm-overlay" role="presentation" onClick={onCancel}>
        <div
            className="code-confirm-modal"
            role="dialog"
            aria-modal="true"
            aria-labelledby="delete-worktree-title"
            onClick={(event) => event.stopPropagation()}
        >
            <h2 id="delete-worktree-title">Delete this worktree?</h2>
            <p>
                The worktree folder <code>{worktreeNameOf(worktreePath)}</code> and its branch{' '}
                <code>{branch}</code> will be deleted. All commits on that branch will be lost. The chat
                returns to the main checkout.
            </p>
            <p className="code-confirm-note">
                This cannot be undone. Use <b>Leave</b> instead if you want to keep the branch.
            </p>
            <div className="code-confirm-actions">
                <button type="button" className="code-confirm-cancel" onClick={onCancel}>
                    Cancel
                </button>
                <button type="button" className="code-confirm-go code-confirm-danger" onClick={onDelete}>
                    Delete worktree
                </button>
            </div>
        </div>
    </div>
);

export const NewWorktreeOverLeftModal: React.FC<{
    lastWorktreeBranch: string | null;
    onCancel: () => void;
    onCreate: () => void;
}> = ({ lastWorktreeBranch, onCancel, onCreate }) => (
    <div className="code-confirm-overlay" role="presentation" onClick={onCancel}>
        <div
            className="code-confirm-modal"
            role="dialog"
            aria-modal="true"
            aria-labelledby="new-over-left-title"
            onClick={(event) => event.stopPropagation()}
        >
            <h2 id="new-over-left-title">Create a new worktree?</h2>
            <p>
                You left a worktree whose branch <code>{lastWorktreeBranch}</code> still exists. Creating a new
                worktree will delete that old branch and start a fresh one. The old branch's commits will be
                lost.
            </p>
            <p className="code-confirm-note">
                Use <b>Resume worktree</b> if you want to go back to the old one instead.
            </p>
            <div className="code-confirm-actions">
                <button type="button" className="code-confirm-cancel" onClick={onCancel}>
                    Cancel
                </button>
                <button type="button" className="code-confirm-go" onClick={onCreate}>
                    Create new worktree
                </button>
            </div>
        </div>
    </div>
);

// Worktree conflict prompt: another agent has a worktree checked out on the SAME
// branch this main-checkout chat is on (a genuine same-branch collision). Offer to
// isolate this chat, wait, or continue. Note this only fires for a main-checkout
// chat whose branch a worktree also holds; separate worktrees on their own
// branches do NOT trigger it.
export const WorktreeConflictModal: React.FC<{
    branches: string[];
    onResolve: (choice: 'worktree' | 'wait' | 'continue') => void;
}> = ({ branches, onResolve }) => (
    <div className="code-confirm-overlay" role="presentation">
        <div className="code-confirm-modal" role="dialog" aria-modal="true" aria-labelledby="wt-conflict-title">
            <h2 id="wt-conflict-title">Another agent is on this branch</h2>
            <p>
                Another chat has a worktree checked out on <code>{branches.join(', ')}</code> — the same branch this chat is on. Editing here at the same time may cause conflicts.
            </p>
            <div className="code-confirm-actions code-confirm-actions--stack">
                <button type="button" className="code-confirm-go" onClick={() => onResolve('worktree')}>
                    Create a worktree for this chat
                </button>
                <button type="button" className="code-confirm-cancel" onClick={() => onResolve('wait')}>
                    Wait — I'll come back when the other agent is done
                </button>
                <button type="button" className="code-confirm-cancel" onClick={() => onResolve('continue')}>
                    Continue here anyway (conflicts possible)
                </button>
            </div>
        </div>
    </div>
);
