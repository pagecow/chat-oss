// merge_worktree / leave_worktree — the only correct way for the agent to finish
// or abandon its git worktree.
//
// 🔴 Why these are engine-intercepted tools rather than something the agent does
// with `run_command`: the operations are COMMIT → MERGE → REMOVE (merge) or just
// REMOVE (leave), and they have to keep the app's worktree state in sync with
// disk. Left to itself the agent hand-rolls `git worktree remove` on its OWN cwd,
// which deletes the shell's working directory and breaks every command after it,
// and the footer/branch picker then point at a path that no longer exists.
//
// 🔴 And why a success ENDS THE TURN: the merge/leave changed which directory this
// chat works in — the worktree is gone and the chat is back on the parent branch
// in the main checkout. Running the rest of the tool batch would run it against
// the deleted worktree cwd. Ending cleanly lets the NEXT turn re-root, which is
// exactly the "merge and be back on the parent branch" outcome the user wants.
//
// Extracted from the ~1,100-line if/else in useChat.ts. The two operations
// arrive as injected callbacks because their real implementations live in
// useWorktreeOps and are defined AFTER the turn loop (the hook reaches them
// through refs for that reason).

import { mergeWorktreeToolName } from '../../lib/codeTools';
import type { ToolOutcome, TurnToolContext } from './toolContext';

/**
 * What merge/remove report back.
 *
 * `handoff` is merge-only and means something specific: the merge hit conflicts,
 * so a Merge agent was started in a NEW conversation on the parent branch to
 * resolve them, and THIS chat's worktree was deliberately kept intact so nothing
 * is lost. The chat is therefore NOT back on the parent branch — the agent has to
 * be told that, or it reports a completed merge that hasn't happened.
 */
export interface WorktreeOpResult {
    ok: boolean;
    error?: string;
    handoff?: boolean;
    /** A note about work that had to be stashed; the user must be told. */
    stashNote?: string;
    /**
     * How many files the merged branch CONTRIBUTED (from `git diff
     * intoBranch...branch`, merge-base-relative). Set by mergeWorktree on a
     * clean merge OR a conflict handoff (the count is captured before the merge
     * attempt). The auto-resume effect uses this as the AUTHORITATIVE
     * work-detection — whether a 'done' sub-agent actually changed anything —
     * because it has none of the blind spots the pre-merge git probes have
     * (committed work + a missing worktreeBaseBranch, edits made entirely via
     * run_command). Undefined on the early-error paths (no worktree, commit
     * failure) where no branch diff was ever computed.
     */
    mergedFileCount?: number;
}

export interface WorktreeToolContext extends TurnToolContext {
    /** COMMIT → MERGE → REMOVE, keeping app state in sync with disk. */
    mergeWorktree(): Promise<WorktreeOpResult>;
    /** REMOVE only — the branch is kept, so the work can be resumed later. */
    leaveWorktree(): Promise<WorktreeOpResult>;
    /**
     * Tell the pickers, file tree and branch UI that git state moved under them.
     * Fired however the operation ended, since a partial merge still changed HEAD.
     */
    notifyGitChanged(): void;
}

/**
 * Both worktree tools. They share every branch except the verbs, so they share a
 * handler — splitting them would duplicate the handoff and read-only paths, which
 * are the two easiest to get subtly wrong.
 */
export async function handleWorktreeTool(ctx: WorktreeToolContext): Promise<ToolOutcome> {
    const merging = ctx.toolName === mergeWorktreeToolName;
    if (ctx.readOnly) {
        ctx.blockReadOnly(merging ? 'merge the worktree' : 'leave the worktree');
        ctx.toolResult(
            `Read-only mode (Plan/Ask): the worktree cannot be merged or left here. (${ctx.toolName} was not run.)`,
        );
        return 'endTurn';
    }
    // Only meaningful when this chat is currently IN a worktree.
    const convo = ctx.conversation();
    if (!convo?.worktreePath) {
        ctx.toolResult(
            merging
                ? 'This chat is not in a worktree — there is nothing to merge. You are already on the parent branch in the main checkout.'
                : 'This chat is not in a worktree — you are already in the main checkout.',
        );
        return 'next';
    }
    const branchLabel = convo.worktreeBranch ?? 'the worktree branch';
    const baseLabel = convo.worktreeBaseBranch ?? 'the parent branch';
    try {
        const result = await ctx.withRunningTool(
            ctx.toolName,
            merging ? 'merging worktree' : 'leaving worktree',
            () => (merging ? ctx.mergeWorktree() : ctx.leaveWorktree()),
        );
        if (!result.ok) {
            const errMsg = result.error ?? 'Operation failed.';
            ctx.toolResult(`Error: ${errMsg}`);
            ctx.gear(ctx.toolName, `failed: ${errMsg}`);
            return 'next';
        }
        const stashNote = result.stashNote ? `${result.stashNote} Tell the user.` : '';
        if (merging && result.handoff) {
            ctx.toolResult(
                `The merge of ${branchLabel} into ${baseLabel} hit conflicts. A Merge agent has been started in a new conversation on ${baseLabel} to resolve them. This chat's worktree was kept intact so nothing is lost.${stashNote} Stop here — the Merge agent will finish the merge.`,
            );
            ctx.gear(ctx.toolName, 'conflicts → Merge agent');
            return 'endTurn';
        }
        ctx.toolResult(
            merging
                ? `Merged ${branchLabel} into ${baseLabel} and removed the worktree. This chat is now back on ${baseLabel} in the main checkout — your next turn's Root IS ${baseLabel}.${stashNote}`
                : `Left the worktree and returned to ${baseLabel} in the main checkout. The worktree's branch (${branchLabel}) was kept, so the work is preserved — the user can Resume the worktree later.`,
        );
        ctx.gear(ctx.toolName, merging ? 'merged & left worktree' : 'left worktree');
        // 🔴 The cwd this chat works in no longer exists — see the file header.
        return 'endTurn';
    } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        ctx.toolResult(`Error: ${msg}`);
        ctx.gear(ctx.toolName, `failed: ${msg}`);
        return 'next';
    } finally {
        // Even a failed merge may have moved HEAD or left a merge commit, so the
        // refresh is unconditional.
        ctx.notifyGitChanged();
    }
}
