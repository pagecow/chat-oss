import { useCallback, useState } from 'react';
import { hasDesktopBridge } from '../../lib/desktop';
import type { CodeChatEngine } from '../codeEngineTypes';

// localStorage key: once the user dismisses the "How worktrees work" tip, it
// never shows again.
const WORKTREE_TIP_SEEN_KEY = 'chatoss.code.worktreeTipSeen.v1';

// Worktree isolation for the ACTIVE chat: isolate it in its own git worktree (its
// own branch) so concurrent chats on the same project never conflict, or leave
// isolation and return to the main checkout. The engine methods do the git work +
// re-root the session; this hook owns the busy/error/notice UI around them, plus
// the two confirmations and the one-time explainer tip.
export interface WorktreeActions {
    busy: boolean;
    error: string | null;
    // A non-fatal, informational notice (e.g. that the main checkout's uncommitted
    // work was stashed+restored across a merge).
    notice: string | null;
    // Only offer worktree isolation for a chat that's actually bound to a project
    // (a brand-new chat with no folder can't be isolated) — and only on desktop.
    canWorktree: boolean;
    activeWorktreePath: string | null;
    lastWorktreeBranch: string | null;
    // The "How worktrees work" card — shown once, right after the user creates a
    // worktree. Dismissal is persisted so it never bothers a user who has seen it.
    tipOpen: boolean;
    dismissTip: () => void;
    confirmDelete: boolean;
    openConfirmDelete: () => void;
    closeConfirmDelete: () => void;
    confirmNewOverLeft: boolean;
    closeConfirmNewOverLeft: () => void;
    onNew: () => Promise<void>;
    onResume: () => Promise<void>;
    onLeave: () => Promise<void>;
    onMerge: () => Promise<void>;
    onDelete: () => Promise<void>;
    onConfirmNewOverLeft: () => Promise<void>;
}

export function useWorktreeActions(engine: CodeChatEngine): WorktreeActions {
    const { activeConversation } = engine;
    // Busy while git creates/removes/merges the chat's worktree, and any error to
    // surface under the footer.
    const [worktreeBusy, setWorktreeBusy] = useState(false);
    const [worktreeError, setWorktreeError] = useState<string | null>(null);
    const [worktreeNotice, setWorktreeNotice] = useState<string | null>(null);
    // Delete worktree confirmation modal ("Delete this worktree and its branch?").
    const [confirmDeleteWorktree, setConfirmDeleteWorktree] = useState(false);
    // New-worktree-after-Leave confirmation: "You left a worktree (chatoss/xxx)
    // whose branch still exists. Create a new one and delete the old branch?"
    const [confirmNewOverLeft, setConfirmNewOverLeft] = useState(false);
    const [worktreeTipOpen, setWorktreeTipOpen] = useState(false);

    const activeWorktreePath = activeConversation?.worktreePath ?? null;
    const lastWorktreeBranch = activeConversation?.lastWorktreeBranch ?? null;

    // New worktree: create a fresh worktree off the current branch. If the chat
    // previously left a worktree (lastWorktreeBranch is set), ask the user to
    // confirm deleting the old branch before creating a new one — the old
    // branch's commits would be orphaned otherwise.
    const handleNewWorktree = useCallback(async () => {
        if (!activeConversation || worktreeBusy) return;
        if (lastWorktreeBranch) {
            setConfirmNewOverLeft(true);
            return;
        }
        setWorktreeBusy(true);
        setWorktreeError(null);
        try {
            const result = await engine.createWorktree(activeConversation.id);
            if (!result.ok) setWorktreeError(result.error ?? 'Worktree operation failed.');
            if (result.ok && !localStorage.getItem(WORKTREE_TIP_SEEN_KEY)) {
                setWorktreeTipOpen(true);
            }
        } finally {
            setWorktreeBusy(false);
        }
    }, [activeConversation, worktreeBusy, lastWorktreeBranch, engine]);

    // Resume worktree: re-enter the worktree the chat previously left (its branch
    // still exists in git). No confirmation — it's a safe re-entry.
    const handleResumeWorktree = useCallback(async () => {
        if (!activeConversation || worktreeBusy) return;
        setWorktreeBusy(true);
        setWorktreeError(null);
        try {
            const result = await engine.createWorktree(activeConversation.id);
            if (!result.ok) setWorktreeError(result.error ?? 'Worktree operation failed.');
        } finally {
            setWorktreeBusy(false);
        }
    }, [activeConversation, worktreeBusy, engine]);

    // Leave worktree: remove the worktree folder, keep the branch. The chat
    // returns to the main checkout. The branch is saved so Resume can re-enter.
    const handleLeaveWorktree = useCallback(async () => {
        if (!activeConversation || worktreeBusy) return;
        setWorktreeBusy(true);
        setWorktreeError(null);
        try {
            const result = await engine.removeWorktree(activeConversation.id);
            if (!result.ok) setWorktreeError(result.error ?? 'Worktree operation failed.');
        } finally {
            setWorktreeBusy(false);
        }
    }, [activeConversation, worktreeBusy, engine]);

    // Merge worktree: run the Merge agent (creates a NEW conversation on the
    // parent branch, merges the worktree's commits, resolves conflicts). The
    // worktree folder is removed and the chat returns to the main checkout.
    const handleMergeWorktree = useCallback(async () => {
        if (!activeConversation || worktreeBusy) return;
        setWorktreeBusy(true);
        setWorktreeError(null);
        setWorktreeNotice(null);
        try {
            const result = await engine.mergeWorktree(activeConversation.id);
            if (!result.ok) {
                setWorktreeError(result.error ?? 'Merge failed.');
            } else if (result.stashNote) {
                // Clean merge (or conflict handoff) that stashed the destination's
                // overlapping uncommitted work — surface the note so the user knows
                // their in-progress work was preserved, not silently dropped.
                setWorktreeNotice(result.stashNote.trim());
            }
        } finally {
            setWorktreeBusy(false);
        }
    }, [activeConversation, worktreeBusy, engine]);

    // Delete worktree: remove the worktree folder AND its branch. The chat
    // returns to the main checkout. The branch's commits are lost.
    const handleDeleteWorktree = useCallback(async () => {
        if (!activeConversation || worktreeBusy) return;
        setWorktreeBusy(true);
        setWorktreeError(null);
        try {
            const result = await engine.deleteWorktree(activeConversation.id);
            if (!result.ok) setWorktreeError(result.error ?? 'Delete failed.');
        } finally {
            setWorktreeBusy(false);
        }
    }, [activeConversation, worktreeBusy, engine]);

    // Confirm "New worktree over a left one": delete the old branch, then create
    // a fresh worktree.
    const confirmNewOverLeftGo = useCallback(async () => {
        setConfirmNewOverLeft(false);
        if (!activeConversation) return;
        setWorktreeBusy(true);
        setWorktreeError(null);
        try {
            // Delete the old left branch so it doesn't linger.
            if (lastWorktreeBranch) {
                try { await engine.deleteWorktreeBranch?.(activeConversation.id, lastWorktreeBranch); } catch { /* non-fatal */ }
            }
            const result = await engine.createWorktree(activeConversation.id);
            if (!result.ok) setWorktreeError(result.error ?? 'Worktree operation failed.');
            if (result.ok && !localStorage.getItem(WORKTREE_TIP_SEEN_KEY)) {
                setWorktreeTipOpen(true);
            }
        } finally {
            setWorktreeBusy(false);
        }
    }, [activeConversation, lastWorktreeBranch, engine]);

    const dismissTip = useCallback(() => {
        setWorktreeTipOpen(false);
        localStorage.setItem(WORKTREE_TIP_SEEN_KEY, '1');
    }, []);

    return {
        busy: worktreeBusy,
        error: worktreeError,
        notice: worktreeNotice,
        canWorktree: Boolean(activeConversation?.projectRoot) && hasDesktopBridge(),
        activeWorktreePath,
        lastWorktreeBranch,
        tipOpen: worktreeTipOpen,
        dismissTip,
        confirmDelete: confirmDeleteWorktree,
        openConfirmDelete: () => setConfirmDeleteWorktree(true),
        closeConfirmDelete: () => setConfirmDeleteWorktree(false),
        confirmNewOverLeft,
        closeConfirmNewOverLeft: () => setConfirmNewOverLeft(false),
        onNew: handleNewWorktree,
        onResume: handleResumeWorktree,
        onLeave: handleLeaveWorktree,
        onMerge: handleMergeWorktree,
        onDelete: handleDeleteWorktree,
        onConfirmNewOverLeft: confirmNewOverLeftGo,
    };
}
