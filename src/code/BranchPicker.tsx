import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
    classifyGitError,
    gitCheckoutBranch,
    fileManagerName,
    gitCreateBranch,
    gitDeleteBranch,
    gitListWorktrees,
    hasDesktopBridge,
    revealInFinder,
    type BranchInfo,
    type WorktreeInfo,
} from '../lib/desktop';
import { cachedGitListBranches, invalidateGitBranches, peekCachedBranches } from '../lib/gitCache';
import { worktreeNameOf } from './types';

// A small "⎇ branch ▾" control for the Code titlebar: shows the current branch and,
// in a popover, lets you switch branches or create a new one. Renders NOTHING when
// the open folder isn't a git repo (or git is unavailable / no project is open) so
// the titlebar stays clean. Mirrors ReasoningSelector's open / outside-click / Escape
// mechanics, but the popover opens downward from the titlebar.

interface BranchRowProps {
    name: string;
    isCurrent: boolean;
    onClick: () => void;
    disabled?: boolean;
    // Optional branch management: a delete affordance shown to the RIGHT of the
    // branch name. When provided, the row becomes a two-part control (switch +
    // delete) instead of a single radio button. The current branch is never
    // deletable (git refuses), so onDelete is only wired for non-current rows.
    onDelete?: () => void;
    // When true, this row is showing its inline delete confirmation (the
    // confirm/cancel buttons replace the trash icon).
    confirmingDelete?: boolean;
    onConfirmDelete?: () => void;
    onCancelDelete?: () => void;
}

const BranchRow: React.FC<BranchRowProps> = ({
    name,
    isCurrent,
    onClick,
    disabled,
    onDelete,
    confirmingDelete,
    onConfirmDelete,
    onCancelDelete,
}) => {
    // No delete affordance → the original single-button radio row.
    if (!onDelete) {
        return (
            <button
                type="button"
                role="menuitemradio"
                aria-checked={isCurrent}
                className={`branch-row ${isCurrent ? 'is-current' : ''}`}
                disabled={isCurrent || disabled}
                onClick={onClick}
            >
                <span className="branch-check" aria-hidden="true">
                    {isCurrent ? '✓' : ''}
                </span>
                <span className="branch-row-name">{name}</span>
            </button>
        );
    }
    // With a delete affordance: a row container holding the switch button + a
    // delete control. During confirmation the delete control is replaced by an
    // inline "Delete? ✓ ✕" pair so the user confirms a destructive action in
    // place rather than via a separate modal.
    return (
        <div className={`branch-row branch-row--managed ${isCurrent ? 'is-current' : ''}`}>
            <button
                type="button"
                role="menuitemradio"
                aria-checked={isCurrent}
                className="branch-row-switch"
                disabled={isCurrent || disabled}
                onClick={onClick}
            >
                <span className="branch-check" aria-hidden="true">
                    {isCurrent ? '✓' : ''}
                </span>
                <span className="branch-row-name">{name}</span>
            </button>
            {confirmingDelete ? (
                <span className="branch-delete-confirm">
                    <button
                        type="button"
                        className="branch-delete-confirm-go"
                        onClick={onConfirmDelete}
                        disabled={disabled}
                        title="Confirm delete"
                    >
                        ✓
                    </button>
                    <button
                        type="button"
                        className="branch-delete-confirm-cancel"
                        onClick={onCancelDelete}
                        title="Cancel"
                    >
                        ✕
                    </button>
                </span>
            ) : (
                <button
                    type="button"
                    className="branch-delete-btn"
                    onClick={onDelete}
                    disabled={disabled}
                    title={`Delete branch “${name}”`}
                    aria-label={`Delete branch ${name}`}
                >
                    <DeleteGlyph />
                </button>
            )}
        </div>
    );
};

const BranchChevron: React.FC = () => (
    <svg width="11" height="11" viewBox="0 0 12 12" fill="none" aria-hidden="true">
        <path d="M3 4.5 6 7.5 9 4.5" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
);

// A small trash-can glyph for the per-row delete button in the branch popover.
const DeleteGlyph: React.FC = () => (
    <svg width="12" height="12" viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <path d="M3 4.5h10M6.5 4.5V3.2A1.2 1.2 0 0 1 7.7 2h.6A1.2 1.2 0 0 1 9.5 3.2v1.3M5 4.5l.5 8.5a1 1 0 0 0 1 .9h3a1 1 0 0 0 1-.9l.5-8.5"
            stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
);

const BranchGlyph: React.FC = () => (
    <svg width="12" height="12" viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <circle cx="4" cy="3.5" r="1.6" stroke="currentColor" strokeWidth="1.3" />
        <circle cx="4" cy="12.5" r="1.6" stroke="currentColor" strokeWidth="1.3" />
        <circle cx="12" cy="3.5" r="1.6" stroke="currentColor" strokeWidth="1.3" />
        <path d="M4 5.1v5.8M12 5.1c0 3.2-3.6 2.5-6.1 2.5" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
    </svg>
);

// A small "second working copy" glyph for the worktree chip: two overlapping
// rounded squares (the main checkout + this chat's isolated copy).
export const WorktreeGlyph: React.FC = () => (
    <svg width="11" height="11" viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <rect x="1.5" y="4.5" width="8" height="8" rx="1.8" stroke="currentColor" strokeWidth="1.3" />
        <rect x="6.5" y="2.5" width="8" height="8" rx="1.8" stroke="currentColor" strokeWidth="1.3" opacity="0.55" />
    </svg>
);

const BranchPicker: React.FC<{
    projectRoot: string | null;
    // Worktree isolation for the ACTIVE chat: the worktree folder + its branch.
    // When worktreePath is set, the picker reads/switches branches IN the worktree
    // (root = worktreePath) instead of the main checkout, and renders the worktree
    // name to the RIGHT of the branch (so "main · ⌥ feature-x").
    worktreePath?: string | null;
    worktreeBranch?: string | null;
    // The branch the worktree was created FROM (the parent branch), shown in the
    // footer hierarchy as Project > baseBranch > worktreeName.
    worktreeBaseBranch?: string | null;
    // A short, meaningful display name for the worktree (derived from the chat
    // title at creation). Falls back to the folder name.
    worktreeName?: string | null;
    // Leave worktree isolation: removes the worktree folder, returns the chat to
    // the main checkout. Wired from CodeChatPane's toggleWorktree.
    onLeaveWorktree?: () => void;
    // Start a NEW conversation in a new worktree (from the worktree popover).
    onNewWorktreeConversation?: () => void;
}> = ({ projectRoot, worktreePath = null, worktreeBranch = null, worktreeBaseBranch = null, worktreeName = null, onNewWorktreeConversation }) => {
    // Stale-while-revalidate: seed from the last GOOD result for THIS root so
    // the pill renders instantly on revisit instead of flashing "…" (the
    // refresh below corrects it within one git round trip). gitRoot is
    // declared below, so the initializer inlines its expression.
    const [info, setInfo] = useState<BranchInfo | null>(
        () => peekCachedBranches(worktreePath ?? projectRoot) ?? null,
    );
    const [hidden, setHidden] = useState(false); // not-a-repo / git-missing → render nothing
    const [open, setOpen] = useState(false);
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const [creating, setCreating] = useState(false);
    const [newName, setNewName] = useState('');
    const [sortMode, setSortMode] = useState<'recent' | 'az'>('recent');
    // Search filter for the branch list (case-insensitive substring match).
    // Cleared whenever the popover closes (see the reset effect below).
    const [query, setQuery] = useState('');
    // Branch management: a delete confirmation inline under the branch row.
    // `deleting` holds the branch name awaiting confirmation; null when idle.
    const [deleting, setDeleting] = useState<string | null>(null);
    const rootRef = useRef<HTMLDivElement>(null);
    // Worktree popover: shown when the worktree chip is clicked. Lists all
    // worktrees for the repo (so you can SEE what's out there) and offers Leave.
    const [wtOpen, setWtOpen] = useState(false);
    const [worktrees, setWorktrees] = useState<WorktreeInfo[]>([]);
    // Search filter for the worktree list (case-insensitive substring match on
    // the worktree folder name OR its checked-out branch). Cleared whenever the
    // worktree popover closes (see the reset effect below).
    const [wtQuery, setWtQuery] = useState('');
    // The directory the picker operates in: the chat's worktree when it has one,
    // else the project (main checkout). Git commands get this as their explicit
    // root so a worktree chat reads/switches ITS branch, not the main checkout's.
    const gitRoot = worktreePath ?? projectRoot;

    const refresh = useCallback(async () => {
        if (!projectRoot || !hasDesktopBridge()) {
            setHidden(true);
            return;
        }
        try {
            const next = await cachedGitListBranches(gitRoot);
            setInfo(next);
            setHidden(false);
            setError(null);
        } catch (err) {
            const gitErr = classifyGitError(err);
            if (gitErr.kind === 'NOT_A_REPO' || gitErr.kind === 'GIT_MISSING') {
                setHidden(true);
                setInfo(null);
            } else {
                setError(gitErr.message);
            }
        }
    }, [projectRoot, gitRoot]);

    // On a project OR worktree context change, never flash the previous
    // repo's/worktree's branch — but instead of blanking to "…" while the
    // refresh below is in flight, seed from gitCache's last-good entry for the
    // NEW root (peek is keyed per root, so a never-read root still starts
    // blank). Stale branches settle within one git round trip; in-app branch
    // mutations already invalidate the cache.
    useEffect(() => {
        setInfo(peekCachedBranches(worktreePath ?? projectRoot) ?? null);
    }, [projectRoot, worktreePath]);

    // Refresh on mount + whenever the project changes.
    useEffect(() => {
        void refresh();
    }, [refresh]);

    // Refresh when the window regains focus / becomes visible, AND whenever the app
    // signals the git state may have changed — after the agent runs a command
    // (run_command) or after the project root is re-pointed — so branch changes are
    // picked up immediately instead of waiting for a window-focus event.
    useEffect(() => {
        const onFocus = () => void refresh();
        window.addEventListener('focus', onFocus);
        document.addEventListener('visibilitychange', onFocus);
        window.addEventListener('chatoss:git-refresh', onFocus);
        return () => {
            window.removeEventListener('focus', onFocus);
            document.removeEventListener('visibilitychange', onFocus);
            window.removeEventListener('chatoss:git-refresh', onFocus);
        };
    }, [refresh]);

    useEffect(() => {
        if (!open) return;
        const onPointer = (event: MouseEvent) => {
            if (rootRef.current && !rootRef.current.contains(event.target as Node)) setOpen(false);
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

    // Reset transient popover state when it closes.
    useEffect(() => {
        if (!open) {
            setCreating(false);
            setNewName('');
            setError(null);
            setQuery('');
            setDeleting(null);
        }
    }, [open]);

    // Worktree popover: refresh the full worktree list whenever it opens (so the
    // user can see every worktree for this repo, including other chats' trees),
    // and close it on outside-click / Escape (mirrors the branch popover).
    const refreshWorktrees = useCallback(async () => {
        if (!projectRoot || !hasDesktopBridge()) return;
        try {
            setWorktrees(await gitListWorktrees(projectRoot));
        } catch {
            setWorktrees([]);
        }
    }, [projectRoot]);
    useEffect(() => {
        if (wtOpen) void refreshWorktrees();
    }, [wtOpen, refreshWorktrees]);
    useEffect(() => {
        if (!wtOpen) return;
        const onPointer = (event: MouseEvent) => {
            if (rootRef.current && !rootRef.current.contains(event.target as Node)) setWtOpen(false);
        };
        const onKey = (event: KeyboardEvent) => {
            if (event.key === 'Escape') setWtOpen(false);
        };
        document.addEventListener('mousedown', onPointer);
        document.addEventListener('keydown', onKey);
        return () => {
            document.removeEventListener('mousedown', onPointer);
            document.removeEventListener('keydown', onKey);
        };
    }, [wtOpen]);

    // Reset the worktree popover's search filter when it closes.
    useEffect(() => {
        if (!wtOpen) setWtQuery('');
    }, [wtOpen]);

    // 🔴 Every hook must run on EVERY render — this useMemo sat BELOW the
    // `return null` guard for a while, so the render after `setHidden(true)`
    // called one hook fewer and React threw "Rendered fewer hooks than
    // expected", unmounting the whole app (black window). Opening any non-git
    // folder hit it, and the crash persisted across relaunches because the
    // project restores from localStorage. Keep hooks above ALL early returns.
    const sortedBranches = useMemo(() => {
        const list = info?.branches ?? [];
        if (sortMode === 'az') return [...list].sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
        // Recent-ish order: keep the branch we are currently on first, then the
        // rest in the order git returned them (most-recently checked out first).
        const current = info?.current;
        if (!current || !list.includes(current)) return list;
        return [current, ...list.filter((name) => name !== current)];
    }, [info?.branches, info?.current, sortMode]);

    // The branch list after the search filter is applied (case-insensitive
    // substring match on the branch name). When the query is empty the full
    // sorted list is returned unchanged. `main` is always searchable like any
    // other branch — it's pinned at the top of the list in the render below, so
    // it shows through the filter only when it matches.
    const filteredBranches = useMemo(() => {
        const q = query.trim().toLowerCase();
        if (!q) return sortedBranches;
        return sortedBranches.filter((name) => name.toLowerCase().includes(q));
    }, [sortedBranches, query]);

    // The worktree list after the search filter is applied (case-insensitive
    // substring match on the worktree folder name OR its checked-out branch).
    // When the query is empty the full list is returned unchanged.
    const filteredWorktrees = useMemo(() => {
        const q = wtQuery.trim().toLowerCase();
        if (!q) return worktrees;
        return worktrees.filter((wt) => {
            const wtName = wt.path.split(/[\\/]/).filter(Boolean).pop() ?? wt.path;
            return (
                wtName.toLowerCase().includes(q) ||
                (wt.branch != null && wt.branch.toLowerCase().includes(q))
            );
        });
    }, [worktrees, wtQuery]);

    if (hidden || !projectRoot) return null;

    // The branch shown on the pill:
    // - In a worktree: the PARENT branch the worktree was created from (e.g.
    //   "main"), so the footer reads Project > main > worktree-name. The worktree's
    //   own branch (chatoss/<slug>) is a private detail the user shouldn't have to
    //   parse; the parent branch is the meaningful "where this branched from".
    // - In the main checkout: the live branch.
    // Fall back to the live git result so a brand-new worktree (before the
    // base-branch stamp lands) still shows something real.
    const worktreeDisplayName = worktreeName || worktreeNameOf(worktreePath);
    const branchLabel = worktreePath
        ? (worktreeBaseBranch ?? info?.current ?? worktreeBranch ?? '…')
        : (info?.detached ? 'detached' : (info?.current ?? '…'));

    const checkout = async (name: string) => {
        if (busy) return;
        setBusy(true);
        setError(null);
        try {
            await gitCheckoutBranch(name, gitRoot);
            invalidateGitBranches(gitRoot);
            await refresh();
            setOpen(false);
        } catch (err) {
            setError(classifyGitError(err).message);
        } finally {
            setBusy(false);
        }
    };

    const create = async () => {
        const name = newName.trim();
        if (!name || busy) return;
        setBusy(true);
        setError(null);
        try {
            await gitCreateBranch(name, true, gitRoot);
            invalidateGitBranches(gitRoot);
            await refresh();
            setOpen(false);
        } catch (err) {
            setError(classifyGitError(err).message);
        } finally {
            setBusy(false);
        }
    };

    // Delete a branch ref. Refuses to delete the currently checked-out branch
    // (git rejects it) — the row's delete button is disabled for the current
    // branch so the user never reaches this with the active branch. A branch
    // checked out in another worktree also can't be deleted; that surfaces as an
    // error message here without leaving the popover.
    const deleteBranch = async (name: string) => {
        if (busy) return;
        setBusy(true);
        setError(null);
        try {
            await gitDeleteBranch(name, gitRoot);
            invalidateGitBranches(gitRoot);
            await refresh();
            setDeleting(null);
        } catch (err) {
            setError(classifyGitError(err).message);
        } finally {
            setBusy(false);
        }
    };

    return (
        <div className="branch-picker" ref={rootRef}>
            {/* Footer reads left→right as a hierarchy: Project > Branch > Worktree.
                - The branch pill shows the branch (in the main checkout) OR the
                  PARENT branch the worktree was created from (e.g. "main"). Clicking
                  it opens the branch list so you can switch.
                - When this chat has its own worktree, a ">" separator + the worktree
                  chip appears to the right. The worktree chip is clickable: it opens a
                  popover listing ALL worktrees for the repo (so you can see what's
                  out there) and offers Leave (return the chat to the main checkout).
                Each segment is labeled so the worktree name never reads as a second
                branch (the original 0.8.0 bug). */}
            <span className="branch-cluster">
                <button
                    type="button"
                    className="branch-pill"
                    onClick={() => setOpen((value) => !value)}
                    title={
                        worktreePath
                            ? `Parent branch: ${branchLabel} (this chat's worktree branched off it) — click to switch the worktree's branch`
                            : `Branch: ${branchLabel} — click to switch`
                    }
                    aria-haspopup="menu"
                    aria-expanded={open}
                >
                    <BranchGlyph />
                    <span className="branch-pill-name">{branchLabel}</span>
                    <BranchChevron />
                </button>
                {worktreePath && (
                    <>
                        <span className="branch-sep" aria-hidden="true">&rsaquo;</span>
                        <button
                            type="button"
                            className="branch-pill-worktree"
                            onClick={() => setWtOpen((value) => !value)}
                            aria-haspopup="menu"
                            aria-expanded={wtOpen}
                            title={`Worktree: ${worktreeDisplayName}\nFolder: ${worktreePath}\nThis chat's agent edits here, isolated from your main checkout.\nClick to see all worktrees, or leave.`}
                        >
                            <WorktreeGlyph />
                            <span className="branch-pill-worktree-name">{worktreeDisplayName}</span>
                            <BranchChevron />
                        </button>
                    </>
                )}
            </span>
            {open && (
                <div className="branch-popover" role="menu" aria-label="Git branches">
                    <div className="branch-popover-head">
                        <span className="branch-popover-title">Branches</span>
                        <div className="branch-sort-toggle" role="group" aria-label="Sort branches">
                            <button
                                type="button"
                                className={sortMode === 'recent' ? 'active' : ''}
                                aria-pressed={sortMode === 'recent'}
                                onClick={() => setSortMode('recent')}
                            >
                                Recent
                            </button>
                            <button
                                type="button"
                                className={sortMode === 'az' ? 'active' : ''}
                                aria-pressed={sortMode === 'az'}
                                onClick={() => setSortMode('az')}
                            >
                                A–Z
                            </button>
                        </div>
                    </div>
                    {/* Search/filter bar: type to narrow the branch list by name
                        (case-insensitive substring). Shown whenever there's more
                        than one branch to look through, so a repo with many
                        branches stays navigable. */}
                    {(info?.branches?.length ?? 0) > 1 && (
                        <div className="branch-search">
                            <input
                                className="branch-search-input"
                                type="text"
                                placeholder="Filter branches…"
                                value={query}
                                onChange={(event) => setQuery(event.target.value)}
                                onKeyDown={(event) => {
                                    if (event.key === 'Escape') {
                                        // If there's a query, Escape clears it
                                        // (instead of closing the whole popover);
                                        // empty query → let the popover's own
                                        // Escape handler close it.
                                        if (query) {
                                            event.preventDefault();
                                            event.stopPropagation();
                                            setQuery('');
                                        }
                                    }
                                }}
                                aria-label="Filter branches"
                            />
                        </div>
                    )}
                    <div className="branch-list">
                        {<React.Fragment key="main-pinned">
                            {filteredBranches.includes('main') && (
                                <>
                                    <BranchRow
                                        name="main"
                                        isCurrent={!info?.detached && info?.current === 'main'}
                                        onClick={() => void checkout('main')}
                                        disabled={busy}
                                    />
                                    <div className="branch-separator" aria-hidden="true" />
                                </>
                            )}
                        </React.Fragment>
                        }
                        {filteredBranches
                            .filter((name) => name !== 'main')
                            .map((name) => {
                                const isCurrent = !info?.detached && name === info?.current;
                                return (
                                    <BranchRow
                                        key={name}
                                        name={name}
                                        isCurrent={isCurrent}
                                        onClick={() => void checkout(name)}
                                        disabled={busy}
                                        // The current branch can't be deleted (git
                                        // refuses — it's checked out here), so no
                                        // delete affordance is offered for it.
                                        onDelete={isCurrent ? undefined : () => setDeleting(name)}
                                        confirmingDelete={deleting === name}
                                        onConfirmDelete={() => void deleteBranch(name)}
                                        onCancelDelete={() => setDeleting(null)}
                                    />
                                );
                            })}
                        {/* Empty states: no branches at all vs. a search that
                            matched nothing. */}
                        {(info?.branches?.length ?? 0) === 0 && <div className="branch-empty">No branches.</div>}
                        {(info?.branches?.length ?? 0) > 0 && filteredBranches.length === 0 && (
                            <div className="branch-empty">No branches match “{query.trim()}”.</div>
                        )}
                    </div>
                    {error && <div className="branch-error">{error}</div>}
                    {creating ? (
                        <form
                            className="branch-create"
                            onSubmit={(event) => {
                                event.preventDefault();
                                void create();
                            }}
                        >
                            <input
                                className="branch-create-input"
                                autoFocus
                                placeholder="new-branch-name"
                                value={newName}
                                onChange={(event) => setNewName(event.target.value)}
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
                                        setCreating(false);
                                        setNewName('');
                                    }
                                }}
                            />
                            <button type="submit" className="branch-create-go" disabled={!newName.trim() || busy}>
                                Create
                            </button>
                        </form>
                    ) : (
                        <button
                            type="button"
                            className="branch-row branch-new"
                            onClick={() => setCreating(true)}
                            disabled={busy}
                        >
                            + Create new branch…
                        </button>
                    )}
                </div>
            )}
            {wtOpen && (
                <div className="branch-popover worktree-popover" role="menu" aria-label="Worktrees">
                    <div className="branch-popover-head">
                        <span className="branch-popover-title">Worktrees</span>
                    </div>
                    {/* Search/filter bar: type to narrow the worktree list by folder
                        name or checked-out branch (case-insensitive substring).
                        Shown whenever there's more than one worktree to look
                        through, mirroring the branch popover's filter. */}
                    {worktrees.length > 1 && (
                        <div className="branch-search">
                            <input
                                className="branch-search-input"
                                type="text"
                                placeholder="Filter worktrees…"
                                value={wtQuery}
                                onChange={(event) => setWtQuery(event.target.value)}
                                onKeyDown={(event) => {
                                    if (event.key === 'Escape') {
                                        // If there's a query, Escape clears it
                                        // (instead of closing the whole popover);
                                        // empty query → let the popover's own
                                        // Escape handler close it.
                                        if (wtQuery) {
                                            event.preventDefault();
                                            event.stopPropagation();
                                            setWtQuery('');
                                        }
                                    }
                                }}
                                aria-label="Filter worktrees"
                            />
                        </div>
                    )}
                    <div className="branch-list">
                        {worktrees.length === 0 && <div className="branch-empty">No worktrees.</div>}
                        {filteredWorktrees.map((wt) => {
                            const wtName = wt.path.split(/[\\/]/).filter(Boolean).pop() ?? wt.path;
                            const isCurrent = wt.path === worktreePath;
                            return (
                                <div
                                    key={wt.path}
                                    className={`branch-row worktree-row ${isCurrent ? 'is-current' : ''}`}
                                    title={wt.isMain ? `Main checkout: ${wt.path}` : wt.path}
                                >
                                    <span className="branch-check" aria-hidden="true">{isCurrent ? '✓' : ''}</span>
                                    <span className="branch-row-name">
                                        {wtName}
                                        {wt.isMain && <span className="worktree-row-tag">main</span>}
                                        {wt.branch && !wt.isMain && <span className="worktree-row-branch">{wt.branch}</span>}
                                    </span>
                                </div>
                            );
                        })}
                        {/* Empty state: a search that matched nothing. */}
                        {worktrees.length > 0 && filteredWorktrees.length === 0 && (
                            <div className="branch-empty">No worktrees match “{wtQuery.trim()}”.</div>
                        )}
                    </div>
                    <button
                        type="button"
                        className="branch-row branch-new"
                        onClick={() => {
                            void revealInFinder(worktreePath ?? '').catch(() => {});
                        }}
                        disabled={!worktreePath}
                        title={`Open this worktree's folder in ${fileManagerName()}`}
                    >
                        Open in {fileManagerName()}…
                    </button>
                    {onNewWorktreeConversation && (
                        <button
                            type="button"
                            className="branch-row branch-new"
                            onClick={() => {
                                setWtOpen(false);
                                onNewWorktreeConversation();
                            }}
                        >
                            + Start new conversation in new worktree
                        </button>
                    )}
                </div>
            )}
        </div>
    );
};

export default BranchPicker;
