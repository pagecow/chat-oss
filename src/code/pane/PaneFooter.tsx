import React, { useEffect, useRef, useState } from 'react';
import BranchPicker, { WorktreeGlyph } from '../BranchPicker';
import CodeProjectSelector from '../CodeProjectSelector';
import { formatTokenCount } from '../../lib/context';
import type { KanbanChatProps } from '../../kanban/KanbanSection';
import type { CodeChatEngine } from '../codeEngineTypes';
import { ContextPopover, TokenRing } from './ContextGauge';
import type { WorktreeActions } from './useWorktreeActions';

// The strip below the input: on the left the project (folder) selector, the git
// branch picker, and the worktree-isolation controls; on the right the
// context-window gauge that opens the breakdown popover. Mirrors the Kanban
// composer's footer.
interface PaneFooterProps {
    engine: CodeChatEngine;
    chat: KanbanChatProps;
    projectRoot: string | null;
    recentProjects: string[];
    onOpenProject: (path: string) => void;
    onOpenFolder: () => void;
    worktree: WorktreeActions;
    /** Remix: the app being remixed. The folder/branch/worktree controls act on
     *  arbitrary projects and branches — in a remix workspace they only let the
     *  agent drift off the branch the Remix panel pulls, applies, and PRs — so
     *  a plain label replaces them. */
    remixLabel?: string | null;
}

const PaneFooter: React.FC<PaneFooterProps> = ({
    engine,
    chat,
    projectRoot,
    recentProjects,
    onOpenProject,
    onOpenFolder,
    worktree,
    remixLabel,
}) => {
    const { activeConversation } = engine;
    const usage = engine.tokenUsage;
    const pct = usage.limit > 0 ? Math.round((usage.used / usage.limit) * 100) : 0;

    // Context-breakdown popover: click the token gauge to see what's in the next
    // request. Outside-click / Escape close it.
    const [ctxOpen, setCtxOpen] = useState(false);
    const ctxRef = useRef<HTMLSpanElement>(null);
    useEffect(() => {
        if (!ctxOpen) return;
        const onDown = (event: MouseEvent) => {
            if (!ctxRef.current?.contains(event.target as Node)) setCtxOpen(false);
        };
        const onKey = (event: KeyboardEvent) => {
            if (event.key === 'Escape') setCtxOpen(false);
        };
        document.addEventListener('mousedown', onDown);
        document.addEventListener('keydown', onKey);
        return () => {
            document.removeEventListener('mousedown', onDown);
            document.removeEventListener('keydown', onKey);
        };
    }, [ctxOpen]);

    return (
        <div className="code-chat-hint">
            {remixLabel !== undefined ? (
                <div className="code-chat-hint__left">
                    <span className="code-chat-hint__remix" title="The remix agent edits this app's remix workspace">
                        {remixLabel ? `Remixing ${remixLabel}` : 'No app picked yet'}
                    </span>
                </div>
            ) : (
            <div className="code-chat-hint__left">
                <CodeProjectSelector
                    projectRoot={projectRoot}
                    recentProjects={recentProjects}
                    onOpenProject={onOpenProject}
                    onOpenFolder={onOpenFolder}
                />
                <BranchPicker
                    projectRoot={projectRoot}
                    worktreePath={activeConversation?.worktreePath ?? null}
                    worktreeBranch={activeConversation?.worktreeBranch ?? null}
                    worktreeBaseBranch={activeConversation?.worktreeBaseBranch ?? null}
                    worktreeName={activeConversation?.worktreeName ?? null}
                    onLeaveWorktree={() => void worktree.onLeave()}
                    onNewWorktreeConversation={() => {
                        // Start a fresh conversation on the same project, then
                        // create a worktree in it. Defer so the conversation state
                        // flushes first.
                        if (projectRoot) {
                            engine.newChat(projectRoot);
                            setTimeout(() => {
                                const conv = engine.activeConversation;
                                if (conv) void engine.createWorktree(conv.id);
                            }, 0);
                        }
                    }}
                />
                {/* Worktree isolation: when NOT in a worktree, show New/Resume.
                    When IN a worktree, show Merge/Leave/Delete. */}
                {worktree.canWorktree && !worktree.activeWorktreePath && (
                    <button
                        type="button"
                        className="worktree-toggle"
                        onClick={() => void (worktree.lastWorktreeBranch ? worktree.onResume() : worktree.onNew())}
                        disabled={worktree.busy}
                        title={worktree.lastWorktreeBranch
                            ? `Resume worktree: re-enter your previous worktree.`
                            : 'New worktree: create a worktree off your current branch so this chat can edit without touching the main checkout or other chats.'}
                    >
                        <WorktreeGlyph />
                        {worktree.busy ? 'Working…' : worktree.lastWorktreeBranch ? 'Resume worktree' : 'New worktree'}
                    </button>
                )}
                {worktree.canWorktree && worktree.activeWorktreePath && (
                    <div className="worktree-actions">
                        <button
                            type="button"
                            className="worktree-action worktree-action--merge"
                            onClick={() => void worktree.onMerge()}
                            disabled={worktree.busy}
                            title="Merge this worktree's commits into the parent branch. A Merge agent runs to resolve any conflicts automatically."
                        >
                            {worktree.busy ? 'Working…' : 'Merge'}
                        </button>
                        <button
                            type="button"
                            className="worktree-action worktree-action--leave"
                            onClick={() => void worktree.onLeave()}
                            disabled={worktree.busy}
                            title="Leave worktree: return to the parent branch without deleting the current worktree. You can Resume later."
                        >
                            Leave
                        </button>
                        <button
                            type="button"
                            className="worktree-action worktree-action--delete"
                            onClick={worktree.openConfirmDelete}
                            disabled={worktree.busy}
                            title="Delete worktree: delete the current worktree. Uncommitted changes are lost."
                        >
                            Delete
                        </button>
                    </div>
                )}
                {worktree.error && <span className="worktree-error">{worktree.error}</span>}
                {worktree.notice && !worktree.error && (
                    <span className="worktree-notice" title={worktree.notice}>{worktree.notice}</span>
                )}
            </div>
            )}
            <span className="ctxpop-anchor" ref={ctxRef}>
                <button
                    type="button"
                    className={`composer-hint__tokens ${
                        usage.limit > 0 && usage.used / usage.limit >= 1
                            ? 'is-over'
                            : usage.limit > 0 && usage.used / usage.limit >= 0.8
                              ? 'is-warn'
                              : ''
                    }`}
                    title="Estimated context-window usage — click for a breakdown."
                    aria-expanded={ctxOpen}
                    onClick={() => setCtxOpen((open) => !open)}
                >
                    {formatTokenCount(usage.used)} / {formatTokenCount(usage.limit)} tokens
                    <span className="composer-hint__sep">·</span>
                    <TokenRing pct={pct} />
                    {pct}%
                </button>
                {ctxOpen && <ContextPopover usage={usage} compacting={engine.isCompacting} onCompact={() => void engine.compactNow()} cloudStatus={chat.cloudStatus} onUpgrade={chat.onUpgrade} mode={engine.mode} />}
            </span>
        </div>
    );
};

export default PaneFooter;
