import React from 'react';

// The "How worktrees work" explainer, shown once right after the user creates
// their first worktree and dismissible with an ×. The pane only renders it when
// there's room (right panel closed, window wide enough).
const WorktreeTip: React.FC<{ onClose: () => void }> = ({ onClose }) => (
    <div className="worktree-tip" role="complementary" aria-label="How worktrees work">
        <button type="button" className="worktree-tip__close" aria-label="Close" onClick={onClose}>
            ✕
        </button>
        <div className="worktree-tip__title">How worktrees work</div>
        <div className="worktree-tip__body">
            Worktrees allow coding agents to work on the same parent branch without conflict. Think of a
            worktree as a &lsquo;branch of a branch&rsquo;.
            <div className="worktree-tip__row">
                <b>Merge</b> — merge this worktree's commits into the parent branch. If there are conflicts, a
                Merge agent resolves them automatically.
            </div>
            <div className="worktree-tip__row">
                <b>Leave</b> — return to the parent branch. Your worktree folder is deleted, but your commits
                are kept, so the worktree can be recreated with Resume worktree later.
            </div>
            <div className="worktree-tip__row">
                <b>Delete</b> — delete the current worktree. Uncommitted changes are lost.
            </div>
            <div className="worktree-tip__row">
                <b>New worktree</b> — create a new worktree off your current branch.
            </div>
            <div className="worktree-tip__row">
                <b>Resume worktree</b> — recreate the worktree folder you left, with all your commits intact.
            </div>
            <div className="worktree-tip__row">
                One worktree per chat. Start a new chat for another worktree.
            </div>
        </div>
    </div>
);

export default WorktreeTip;
