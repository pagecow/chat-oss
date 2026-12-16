// useWorktreeOps — every git-worktree operation the Code agent engine performs.
//
// A worktree gives ONE chat its own working directory on its own branch, so two
// chats on the same project never fight over the same files. That makes it the
// backbone of Orchestrate mode (each sub-agent gets one) and of parallel Code
// chats. This module owns the whole lifecycle:
//
//   create / adopt an existing one / merge back / leave / delete / delete a branch
//   + reconciliation against the real filesystem + orphan-branch pruning
//   + the pre-turn same-branch conflict prompt
//
// Split out of useChat.ts as a sub-hook: these functions talk to the engine
// only through the handful of explicitly-passed refs and setters below, so they
// were already an island — just an island in the middle of a 5,700-line file.
// Everything is verbatim; the ONLY changes are the injected parameters replacing
// what used to be enclosing-scope variables.
//
// 🔴 Two invariants live in here that were each a real data-loss or
// phantom-project bug. Do not "simplify" either:
//   • mergeWorktree runs COMMIT -> MERGE -> REMOVE, in that order.
//   • createWorktree resolves a worktree-shaped projectRoot back to the main
//     checkout before creating anything (no worktree-of-a-worktree).
// Both are explained at length at their definitions.

import { useCallback, useEffect, useRef, useState } from 'react';
import type { CodeConversation } from './types';
import { resolveProjectRoot } from './codeTurnHelpers';
import { worktreeNameOf } from './types';
import { samePath } from '../lib/paths';
import { JANITOR_STARTUP_DELAY_MS, clearChatWorktrees, registerJanitorChatSource, runAutoJanitor } from './worktreeJanitorApp';
import { JANITOR_RECHECK_MS } from './worktreeJanitorState';
import { cachedGitListBranches, invalidateGitBranches } from '../lib/gitCache';
import {
    execCommand,
    gitDeleteBranch,
    gitListWorktrees,
    gitMergeBranch,
    gitWorktreeAdd,
    gitWorktreeCommit,
    gitWorktreeRemove,
    hasDesktopBridge,
} from '../lib/desktop';

// One process-wide queue for the git calls that MUTATE a repo's worktree set.
// git serializes nothing itself: two overlapping `git worktree add` runs on one
// repo contend for .git/index.lock and .git/worktrees, and the loser just fails.
// Orchestrate spawns sub-agents back-to-back and each creates a worktree, so that
// overlap is the normal case, not an edge case. Module-scoped (not per-hook) so
// the Code and Create engines — two useChat instances, each with its own
// useWorktreeOps — still share ONE queue against the same on-disk repos.
let worktreeGitChain: Promise<unknown> = Promise.resolve();

export function queueWorktreeGit<T>(operation: () => Promise<T>): Promise<T> {
    // Chain off the previous call's SETTLEMENT (catch swallows its rejection into
    // the chain only — the original promise still rejects to its own caller), so
    // one failed worktree add can't wedge the queue for the rest of the session.
    const result = worktreeGitChain.then(operation, operation);
    worktreeGitChain = result.catch(() => undefined);
    return result;
}

/**
 * Detect and recover a STUCK git index — unmerged paths left behind by a
 * previous merge conflict that a Merge agent failed to resolve (or a merge that
 * was interrupted). This is the bug where one failed merge leaves the parent
 * git index in a merging state (`git status` shows "Unmerged paths" / entries
 * with `UU`/`AA`/`DD`/…), and then EVERY subsequent `git merge` fails with
 * "you need to resolve your current index first" — so a whole batch of
 * sub-agent merges cascades into failure and the work has to be redone.
 *
 * This runs BEFORE a sub-agent merge attempt: it reads `git status --porcelain`
 * in the main checkout (the parent branch the merges land on), and if any line's
 * two-char status is an unmerged combination it runs `git reset --merge` to
 * clear the conflicted index state. `git reset --merge` is the safe recovery
 * here: it resets the index back to HEAD WITHOUT touching uncommitted working-
 * tree changes that aren't part of the conflict, and it discards only the
 * in-progress merge's conflicted/conflicting entries. Committed work (already
 * on the branch) is never lost — only the conflicted index state is cleared so
 * the next merge can proceed cleanly.
 *
 * Returns a short report so the caller (the auto-resume effect) can surface
 * what it did in the orchestrator's signal. Best-effort: if the desktop bridge
 * is absent or git itself errors, it returns recovered=false and lets the
 * caller proceed (the merge will then fail with the real error).
 */
export async function recoverStuckGitIndex(root: string): Promise<{ recovered: boolean; hadConflict: boolean; detail: string }> {
    if (!hasDesktopBridge()) return { recovered: false, hadConflict: false, detail: 'no desktop bridge' };
    let status;
    try {
        status = await execCommand('git status --porcelain', root);
    } catch {
        return { recovered: false, hadConflict: false, detail: 'git status failed' };
    }
    if (status.exit_code !== 0) {
        return { recovered: false, hadConflict: false, detail: `git status exit ${status.exit_code}` };
    }
    // A line is unmerged when its two-character XY status is one of the unmerged
    // combinations (matches the Rust side's `conflicted_paths` logic). The path
    // follows the two status chars + one space.
    const unmerged: string[] = [];
    for (const line of status.stdout.split('\n')) {
        if (line.length < 3) continue;
        const xy = line.slice(0, 2);
        if (xy === 'UU' || xy === 'AA' || xy === 'DD' || xy === 'AU' || xy === 'UA' || xy === 'DU' || xy === 'UD') {
            unmerged.push(line.slice(3));
        }
    }
    if (unmerged.length === 0) return { recovered: false, hadConflict: false, detail: 'clean' };
    // The index IS stuck. Clear it with `git reset --merge`, which reverts the
    // in-progress merge's index entries back to HEAD without discarding
    // unrelated uncommitted working-tree changes or committed work.
    let reset;
    try {
        reset = await execCommand('git reset --merge', root);
    } catch (err) {
        return { recovered: false, hadConflict: true, detail: `git reset --merge threw: ${err instanceof Error ? err.message : String(err)}` };
    }
    if (reset.exit_code !== 0) {
        return { recovered: false, hadConflict: true, detail: `git reset --merge exit ${reset.exit_code}: ${reset.stderr.trim() || reset.stdout.trim()}` };
    }
    // Verify the index is now clean of unmerged paths. If a stubborn conflict
    // survived (rare — e.g. a file both deleted and modified), fall back to a
    // staged-only reset so the working tree keeps its content but the index
    // stops claiming a merge is in progress.
    let verify;
    try {
        verify = await execCommand('git status --porcelain', root);
    } catch {
        verify = { stdout: '', exit_code: 1, stderr: '' };
    }
    const stillUnmerged = (verify.stdout ?? '').split('\n').some((line) => {
        if (line.length < 3) return false;
        const xy = line.slice(0, 2);
        return xy === 'UU' || xy === 'AA' || xy === 'DD' || xy === 'AU' || xy === 'UA' || xy === 'DU' || xy === 'UD';
    });
    if (stillUnmerged) {
        try {
            await execCommand('git reset', root);
        } catch {
            // Best effort — report that it didn't fully clear.
        }
        return { recovered: true, hadConflict: true, detail: `cleared ${unmerged.length} unmerged path(s) (with fallback reset)` };
    }
    return { recovered: true, hadConflict: true, detail: `cleared ${unmerged.length} unmerged path(s): ${unmerged.join(', ')}` };
}

export interface WorktreeOps {
    createWorktree: (conversationId: string, branchName?: string) => Promise<{ ok: boolean; error?: string }>;
    openWorktreeInChat: (worktreePath: string, branch: string | null, projectRoot: string) => Promise<string | null>;
    removeWorktree: (conversationId: string, opts?: { force?: boolean }) => Promise<{ ok: boolean; error?: string }>;
    mergeWorktree: (
        conversationId: string,
    ) => Promise<{ ok: boolean; error?: string; handoff?: boolean; stashNote?: string }>;
    deleteWorktree: (conversationId: string) => Promise<{ ok: boolean; error?: string }>;
    deleteWorktreeBranch: (conversationId: string, branch: string) => Promise<void>;
    clearWorktreeState: (conversationId: string) => void;
    /** Set when a turn is deferred pending the same-branch conflict prompt. */
    worktreeConflict: { branches: string[] } | null;
    setWorktreeConflict: (value: { branches: string[] } | null) => void;
    resolveWorktreeConflict: (choice: 'worktree' | 'wait' | 'continue') => Promise<void>;
    /** runTurn stashes its continuation here when it defers for the conflict prompt. */
    pendingTurnRef: React.MutableRefObject<(() => Promise<void>) | null>;
    /** Latest reconcile fn, for the run_command handler inside the (mount-only) turn loop. */
    reconcileWorktreeRef: React.MutableRefObject<(id: string) => Promise<void>>;
    /** Latest merge/remove, for the merge_worktree / leave_worktree agent tools. */
    mergeWorktreeRef: React.MutableRefObject<
        (
            id: string,
            opts?: { background?: boolean },
        ) => Promise<{ ok: boolean; error?: string; handoff?: boolean; stashNote?: string; mergedFileCount?: number; mergedFiles?: string[] }>
    >;
    removeWorktreeRef: React.MutableRefObject<(id: string) => Promise<{ ok: boolean; error?: string }>>;
}

export function useWorktreeOps({
    conversations,
    conversationsRef,
    updateConversation,
    createConversation,
    setConversations,
    setActiveConversationId,
    runTurnRef,
    activeConversationId,
    openProjectRoot,
}: {
    /** State copy — only for the mount-once reconciliation sweep. */
    conversations: CodeConversation[];
    /** 🔴 Authoritative for everything else: it is seeded SYNCHRONOUSLY by
     *  createWorktree/startAutomationRun before React re-renders, so a turn started
     *  in the same tick sees the new worktreePath. Reading state instead of this ref
     *  is the "worktree was on but the task ran on main" bug. */
    conversationsRef: React.MutableRefObject<CodeConversation[]>;
    updateConversation: (id: string, updater: (c: CodeConversation) => CodeConversation) => void;
    createConversation: (projectRoot?: string | null) => CodeConversation;
    setConversations: React.Dispatch<React.SetStateAction<CodeConversation[]>>;
    setActiveConversationId: (id: string | null) => void;
    /** mergeWorktree spawns a Merge agent in a NEW conversation on conflicts. */
    runTurnRef: React.MutableRefObject<
        ((id: string, history: never[], content: string) => Promise<void>) | undefined
    >;
    activeConversationId: string | null;
    /** The OPEN project (drives the orphan-branch sweep, which is per-project). */
    openProjectRoot: string | null;
}): WorktreeOps {
    const [worktreeConflict, setWorktreeConflict] = useState<{ branches: string[] } | null>(null);
    const pendingTurnRef = useRef<(() => Promise<void>) | null>(null);

    // The merge_worktree / leave_worktree AGENT TOOLS are dispatched inside the
    // engine's turn loop, which is memoized on mount-stable callbacks and so is
    // built exactly once. It therefore cannot close over these useCallbacks
    // directly — it would pin the first render's copies. Both refs are returned to
    // the engine and read as `.current` at call time. (useRef objects are stable
    // across renders, so the loop capturing the ref OBJECT once is correct.)
    const mergeWorktreeRef = useRef<
        (
            id: string,
            opts?: { background?: boolean },
        ) => Promise<{ ok: boolean; error?: string; handoff?: boolean; stashNote?: string; mergedFileCount?: number; mergedFiles?: string[] }>
    >(async () => ({ ok: false, error: 'Not ready.' }));
    const removeWorktreeRef = useRef<(id: string) => Promise<{ ok: boolean; error?: string }>>(async () => ({
        ok: false,
        error: 'Not ready.',
    }));

    // ── Stale-worktree reconciliation ──────────────────────────────────────
    // A worktree folder can disappear out-of-band (the user deleted it in Finder,
    // a crash removed it, or an agent ran `git worktree remove` via run_command).
    // The persisted conversation still carries the dead `worktreePath`, which
    // breaks the footer: BranchPicker reads git from the dead path → hides itself
    // (the branch name vanishes), while CodeChatPane still shows Merge/Leave/Delete
    // (gated only on worktreePath being set). reconcileWorktreeForConversation asks
    // git for the REAL worktree list and clears the worktree state if the
    // conversation's path is no longer there, so the footer falls back to the main
    // checkout's branch. The branch is kept in lastWorktreeBranch so "Resume
    // worktree" can still recover it. Called once on mount for every conversation
    // AND after every run_command for the active one (so an agent that removes its
    // own worktree via raw git — which it shouldn't, but might — never leaves the
    // footer stuck on a dead path).
    const reconcileWorktreeRef = useRef<(id: string) => Promise<void>>(async () => {});
    const reconcileWorktreeForConversation = useCallback(
        async (conversationId: string): Promise<void> => {
            if (!hasDesktopBridge()) return;
            const conversation = conversationsRef.current.find((entry) => entry.id === conversationId);
            const path = conversation?.worktreePath;
            const root = conversation?.projectRoot;
            if (!conversation || !path) return;
            try {
                const worktrees = await gitListWorktrees(root);
                if (worktrees.some((wt) => wt.path === path)) return; // still live
            } catch {
                // git unavailable / not a repo — leave state as-is rather than
                // nuking a valid worktree. BranchPicker's own refresh hides the
                // pill if the path is truly dead.
                return;
            }
            // The worktree folder is gone — clear the conversation's worktree state.
            updateConversation(conversationId, (conv) => ({
                ...conv,
                worktreePath: null,
                worktreeBranch: null,
                worktreeBaseBranch: null,
                worktreeName: null,
                lastWorktreeBranch: conv.worktreeBranch ?? conv.lastWorktreeBranch ?? null,
            }));
        },
        [updateConversation],
    );
    // Keep the after-run_command reconciliation ref pointed at the latest callback
    // (declared just above; assignment here is safe — both are above every use).
    reconcileWorktreeRef.current = reconcileWorktreeForConversation;

    // Mount-only pass: reconcile every persisted conversation against the
    // filesystem once on startup (covers worktrees deleted while the app was
    // closed). Per-command reconciliation (below) handles the in-session case.
    useEffect(() => {
        if (!hasDesktopBridge()) return;
        void (async () => {
            const stale = conversations.filter((c): c is CodeConversation & { worktreePath: string } => !!c.worktreePath);
            for (const c of stale) {
                await reconcileWorktreeForConversation(c.id);
            }
        })();
        // Mount-only: reconcile persisted state against the filesystem once.
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);

    // ── The worktree janitor (replaces the old orphan-branch sweep) ───────────────
    // Worktrees and `chatoss/` branches pile up: a chat's own worktree, an Orchestrate sub-agent's, a
    // PR-review checkout per reviewed PR — each with its own node_modules / build output. The sweep that used
    // to run here deleted an unclaimed `chatoss/` branch that `git merge-base --is-ancestor` called merged: it
    // never saw a GitHub squash merge, never looked at a PR-review checkout (detached, no branch), kept a
    // worktree forever once ANY chat pointed at it, and ignored every other branch name. worktreeJanitor.ts
    // is the replacement; its header lists what it deletes and the rules that make that safe. This effect only
    // schedules it: a few seconds after the project opens, then re-checked hourly while the app stays open (the
    // per-project throttle lets a run through once per 6 hours), and it reports back the chats whose worktree
    // folder it retired so their footer doesn't keep a dead `worktreePath`.
    //
    // 🔴 Every engine (Chat/Kanban/Code/Create) publishes its chats to the janitor, because who OWNS a worktree
    // is a fact about all of them — see registerJanitorChatSource. Do not make the sweep read only this
    // engine's `conversationsRef`.
    const activeConversationIdRef = useRef(activeConversationId);
    activeConversationIdRef.current = activeConversationId;
    const clearWorktreeStateRef = useRef<(conversationId: string) => void>(() => {});
    useEffect(
        () =>
            registerJanitorChatSource({
                chats: () => conversationsRef.current,
                activeWorktreePath: () => conversationsRef.current.find((c) => c.id === activeConversationIdRef.current)?.worktreePath ?? null,
                clearWorktreeState: (id) => clearWorktreeStateRef.current(id),
            }),
        [],
    );
    useEffect(() => {
        if (!hasDesktopBridge()) return;
        const root = openProjectRoot;
        if (!root) return;
        const sweep = () => {
            void runAutoJanitor({ root, serialize: queueWorktreeGit }).then((report) => {
                // The chat that lost its folder may belong to ANOTHER engine than the one that ran the sweep.
                if (report) clearChatWorktrees(report.clearedChatIds);
            });
        };
        const startup = window.setTimeout(sweep, JANITOR_STARTUP_DELAY_MS);
        // A desktop app is left open for weeks: ask again on a timer too (the call is a cheap no-op until the
        // per-project throttle says it is due), instead of only when a project happens to be opened.
        const recurring = window.setInterval(sweep, JANITOR_RECHECK_MS);
        return () => {
            window.clearTimeout(startup);
            window.clearInterval(recurring);
        };
    }, [openProjectRoot]);

    // ── Git worktrees (per-chat isolation) ────────────────────────────────────
    // Give this chat its OWN git worktree: a separate working directory that
    // shares the project's object store, so two chats on the same project can be
    // on different branches at once without touching each other's files. The
    // worktree folder is stamped on the conversation; runTurn then aims the
    // agent's tool executor, run_command cwd, and system-prompt Root THERE, while
    // the chat's projectRoot (and the on-screen session) stays on the MAIN
    // checkout — the worktree is a chat-scoped working dir, NOT a newly "opened
    // project", so it must NOT re-root the session or pollute recent-projects.
    const createWorktree = useCallback(
        async (conversationId: string, branchName?: string): Promise<{ ok: boolean; error?: string }> => {
            const conversation = conversationsRef.current.find((entry) => entry.id === conversationId);
            const root = conversation?.projectRoot;
            if (!conversation || !root) return { ok: false, error: 'No project is attached to this chat.' };
            if (conversation.worktreePath) return { ok: false, error: 'This chat already has its own worktree.' };
            // 🔴 Worktree-of-a-worktree guard. A worktree must be created off the
            // repo's MAIN checkout, never off another worktree folder (a worktree-
            // of-a-worktree is almost always a bug). The signature is a projectRoot
            // that is itself under ".chatoss/worktrees/" — which happens when a
            // proposed-task chip (made from a worktree chat before the propose_task
            // fix) carried the worktree folder as its projectRoot and Start bound a
            // fresh chat to that dead/stale path. git would then `worktree add`
            // inside the stale path and the sidebar would surface the result as a
            // bogus sibling "project" named after the worktree folder. Resolve such
            // a path back to the main checkout (the dir that CONTAINS the
            // .chatoss/worktrees/ tree) and create the worktree THERE — never
            // silently build off a worktree path. resolveProjectRoot is a no-op for
            // a normal main-checkout root.
            const worktreeRoot = resolveProjectRoot(root) ?? root;
            if (worktreeRoot !== root) {
                // The stored root was a worktree/stale path — correct it on the
                // conversation so future calls (and the footer) see the real
                // project, then proceed against the main checkout.
                updateConversation(conversationId, (c) => ({ ...c, projectRoot: worktreeRoot }));
            }
            // Capture the branch the worktree is created FROM (the parent branch),
            // so the footer can show Project > baseBranch > worktreeName. Read it
            // live from the repo (the session's gitBranch may lag on a fresh chat).
            let baseBranch: string | null = null;
            try {
                const info = await cachedGitListBranches(worktreeRoot);
                baseBranch = info.current ?? null;
            } catch {
                baseBranch = null;
            }
            // Derive a universally unique worktree name from the project's
            // folder name + a short random ID. The project name makes the
            // worktree self-describing (e.g. "chat-oss-k2f3x7" for the
            // chat-oss project); the short ID (8 chars of a UUID, ~4 billion
            // possibilities) keeps concurrent worktrees from colliding without
            // a 36-char UUID eyesore. The git branch keeps a chatoss/ namespace
            // (load-bearing: conflict detection filters on that prefix), but an
            // explicit folder name decouples the on-disk folder from the branch
            // so the folder reads <projectName>-<shortId>, not chatoss-<…>.
            // Split on BOTH separators (Windows roots are backslashed — a '/'
            // split returns the whole path as one segment, which then poisons
            // the folder AND the git branch name below), and keep only
            // ref-safe characters since this feeds `chatoss/<worktreeName>`.
            const projectName = (worktreeRoot.split(/[\\/]/).filter(Boolean).pop() ?? 'worktree')
                .replace(/[^A-Za-z0-9._-]/g, '-');
            const shortId = crypto.randomUUID().replace(/-/g, '').slice(0, 8);
            const worktreeName = `${projectName}-${shortId}`;
            const branch = branchName?.trim() || `chatoss/${worktreeName}`;
            try {
                // 🔴 SERIALIZE the git call. Orchestrate spawns sub-agents back-to-back
                // and each one creates a worktree, so several `git worktree add` runs can
                // overlap on ONE repo — and git takes repo-wide locks (.git/index.lock,
                // .git/worktrees) that it does not queue on: the loser fails outright
                // ("Unable to create '…/index.lock': File exists"). A sub-agent whose
                // worktree creation fails silently falls back to the main checkout, where
                // it collides with its siblings and the parent on one working tree. One
                // shared chain makes worktree creation a queue instead of a race; the
                // cost is that the Nth parallel spawn waits for N-1 quick git calls.
                const info = await queueWorktreeGit(() =>
                    gitWorktreeAdd({ branch, reuseBranch: true, folder: worktreeName, root: worktreeRoot }),
                );
                // 🔴 Guarantee a clean starting state. `git worktree add` checks
                // out from HEAD, but uncommitted changes from the main checkout
                // can bleed into the new worktree's working tree (observed in
                // production: sub-agent worktrees contained the orchestrator's
                // pre-revert edits, causing the sub-agent to see the task as
                // "already done" and make zero edits). Discard any uncommitted
                // changes in the new worktree so the sub-agent starts from a
                // pristine HEAD. Best-effort — if this fails, the worktree is
                // still usable (just potentially dirty).
                try {
                    await queueWorktreeGit(() =>
                        execCommand('git checkout -- .', info.path).then(() => undefined),
                    );
                } catch {
                    // Non-fatal — the worktree may already be clean, or the
                    // command may fail on a fresh worktree with no changes.
                }
                // Build the stamped conversation from the worktree-corrected
                // projectRoot (worktreeRoot), NOT the `conversation` captured at
                // the top of createWorktree — that local still holds the PRE-guard
                // projectRoot, which may have been a stale worktree path the guard
                // just corrected via updateConversation. Spreading `...conversation`
                // here would re-stamp that dead path onto the worktree chat.
                const worktreeFields = {
                    projectRoot: worktreeRoot,
                    worktreePath: info.path,
                    worktreeBranch: info.branch ?? branch,
                    worktreeBaseBranch: baseBranch,
                    worktreeName,
                };
                // 🔴🔴 MERGE onto the LIVE conversation, never overwrite with the
                // snapshot. `conversation` was captured at the top of this function —
                // before gitListBranches and before `git worktree add`, which on a real
                // repo is hundreds of milliseconds. The old blind
                // `updateConversation(id, () => stamped)` wrote that stale snapshot back
                // over whatever had landed in between, silently discarding it. With
                // Orchestrate spawning sub-agents back-to-back, "in between" can include
                // the conversation's own first turn writing its user+assistant pair — and
                // reverting that reads downstream as a sub-agent that produced nothing at
                // all (empty transcript ⇒ check_subagent reports `failed`, no output, no
                // reason). The updater form lays ONLY the worktree fields on top of the
                // current conversation, so a concurrent write can never be lost.
                updateConversation(conversationId, (current) => ({ ...current, ...worktreeFields }));
                const stamped = { ...conversation, ...worktreeFields };
                // 🔴 Seed the ref SYNCHRONOUSLY (same tick) so a turn started in the
                // SAME async chain — e.g. startProposedTask's `.then(begin)` →
                // setTimeout(0) → runTurn — reads the NEW worktreePath from the ref.
                // updateConversation is a setConversations state update; the ref is
                // only re-synced from state inside a useEffect that runs AFTER render
                // commits. Without this, runTurn (line ~2865: `conversationsRef.current
                // .find(...)`) sees the OLD conversation object with no worktreePath and
                // resolves projectRoot to the main checkout — the "worktree was on but
                // the task ran on main" bug. This direct ref update is consistent with
                // the useEffect (it sets the same value next render), not racy.
                // Same merge rule as the state write above: lay the worktree fields on
                // the ref's CURRENT entry rather than replacing it with the pre-git
                // snapshot, or the ref reverts anything a concurrent turn seeded.
                // `stamped` is only the fallback for a conversation that has since
                // fallen out of the ref entirely.
                conversationsRef.current = conversationsRef.current.some((entry) => entry.id === conversationId)
                    ? conversationsRef.current.map((entry) =>
                          entry.id === conversationId ? { ...entry, ...worktreeFields } : entry,
                      )
                    : [stamped, ...conversationsRef.current];
                return { ok: true };
            } catch (err) {
                const message = err instanceof Error ? err.message : String(err);
                return { ok: false, error: message };
            }
        },
        [updateConversation],
    );

    // Adopt an EXISTING worktree folder into a chat — used by the Worktrees
    // management page's "Open" action so clicking a worktree row lands you in a
    // Code conversation scoped to that worktree (NOT a folder view). Unlike
    // createWorktree (which `git worktree add`s a NEW folder + branch), this
    // points a conversation at a worktree that already exists on disk:
    //   • If a conversation already claims this worktreePath, just switch to it
    //     (the worktree↔chat association lives on the conversation's worktreePath).
    //   • Otherwise create a NEW conversation bound to the worktree's project
    //     root and stamp it with the existing folder + branch (an ADOPT, not a
    //     create) — no git calls, the folder/branch are already there. We still
    //     read the repo's current branch for worktreeBaseBranch so the footer can
    //     show Project > baseBranch > worktreeName.
    // Returns the conversation id so the caller can close the management page.
    const openWorktreeInChat = useCallback(
        async (worktreePath: string, branch: string | null, projectRoot: string): Promise<string | null> => {
            // 1) An existing chat already owns this worktree → switch to it.
            // (samePath: separator/case tolerant — see the prune effect above.)
            const existing = conversationsRef.current.find((c) => samePath(c.worktreePath, worktreePath));
            if (existing) {
                setActiveConversationId(existing.id);
                return existing.id;
            }
            // 2) No chat owns it → adopt it into a fresh conversation. Capture the
            //    parent branch for the footer hierarchy (best-effort; the main
            //    checkout's current branch is the base the worktree came from).
            let baseBranch: string | null = null;
            try {
                const info = await cachedGitListBranches(projectRoot);
                baseBranch = info.current ?? null;
            } catch {
                baseBranch = null;
            }
            const conversation = createConversation(projectRoot);
            const name = worktreeNameOf(worktreePath);
            const stamped: CodeConversation = {
                ...conversation,
                worktreePath,
                worktreeBranch: branch,
                worktreeBaseBranch: baseBranch,
                worktreeName: name,
                lastWorktreeBranch: null,
            };
            setConversations((prev) => [stamped, ...prev]);
            setActiveConversationId(stamped.id);
            return stamped.id;
        },
        [createConversation],
    );

    // Leave worktree isolation: the chat goes back to working in the main checkout.
    // Removes the worktree folder (kept on disk on failure — dirty trees refuse).
    const removeWorktree = useCallback(
        async (conversationId: string, opts: { force?: boolean } = {}): Promise<{ ok: boolean; error?: string }> => {
            const conversation = conversationsRef.current.find((entry) => entry.id === conversationId);
            const path = conversation?.worktreePath;
            const root = conversation?.projectRoot;
            if (!conversation || !path) return { ok: true };
            try {
                await gitWorktreeRemove(path, opts.force ?? false, root ?? null);
            } catch (err) {
                const message = err instanceof Error ? err.message : String(err);
                return { ok: false, error: message };
            }
            // Remember the branch so the toggle can offer "Resume worktree" — the
            // branch still exists in git (removeWorktree only deletes the folder).
            const keepBranch = conversation.worktreeBranch ?? null;
            updateConversation(conversationId, (c) => ({ ...c, worktreePath: null, worktreeBranch: null, worktreeBaseBranch: null, worktreeName: null, lastWorktreeBranch: keepBranch }));
            return { ok: true };
        },
        [updateConversation],
    );
    // Keep the leave_worktree agent tool's ref pointed at the latest callback.
    removeWorktreeRef.current = removeWorktree;

    // Merge the worktree's branch into its parent branch, then remove the worktree
    // folder and switch the chat back to the main checkout. The merge is performed
    // deterministically by the Rust `git_merge_branch` command (which checks out the
    // parent branch in the main root and runs `git merge --no-ff`). A "Merge agent"
    // (a NEW conversation on the parent branch) is spawned ONLY when the merge has
    // conflicts — it resolves them intelligently, asking the user if needed.
    //
    // 🔴 Order of operations (the data-loss fix): COMMIT → MERGE → REMOVE.
    //   1. COMMIT any uncommitted work in the worktree onto its branch FIRST. The
    //      old flow force-removed the worktree folder before merging, which silently
    //      destroyed an agent's uncommitted edits when it hadn't committed yet (the
    //      worktree-merge data-loss bug). Committing first guarantees the work is on
    //      the branch, so it survives the remove and is what gets merged.
    //   2. MERGE the branch into the parent via gitMergeBranch. On a clean merge we
    //      proceed to remove. On MERGE_CONFLICT we KEEP the worktree intact (so it
    //      stays recoverable) and hand the conflict list to a Merge agent to resolve
    //      in the main checkout — the repo is left in a merging state for the agent.
    //   3. REMOVE the worktree folder only after a clean merge. Because a worktree
    //      holds a DIFFERENT branch than the main checkout, the parent branch is
    //      already free to check out in the main root (gitMergeBranch does that), so
    //      removing the worktree first was never necessary — merging first means a
    //      merge failure leaves the worktree on disk and recoverable instead of gone.
    const mergeWorktree = useCallback(
        async (
            conversationId: string,
            opts?: { background?: boolean },
        ): Promise<{ ok: boolean; error?: string; handoff?: boolean; stashNote?: string; mergedFileCount?: number; mergedFiles?: string[] }> => {
            const conversation = conversationsRef.current.find((entry) => entry.id === conversationId);
            const path = conversation?.worktreePath;
            const branch = conversation?.worktreeBranch;
            const baseBranch = conversation?.worktreeBaseBranch;
            const root = conversation?.projectRoot;
            if (!conversation || !path || !branch || !root) {
                return { ok: false, error: 'No active worktree to merge.' };
            }
            const intoBranch = baseBranch ?? 'main';

            // Step 1 — COMMIT uncommitted work onto the worktree branch. This is the
            // safeguard: even if the agent never committed, its edits are captured on
            // the branch before anything is removed. Never force-remove a dirty
            // worktree blind — commit first so the work is what gets merged.
            try {
                await gitWorktreeCommit(path, 'WIP: commit uncommitted work before merge', root);
            } catch (err) {
                const message = err instanceof Error ? err.message : String(err);
                // A commit failure is recoverable: the worktree is still on disk and
                // its branch intact. Abort the merge and surface the error rather than
                // destroying anything.
                return { ok: false, error: `Could not commit the worktree's uncommitted work before merging: ${message}` };
            }

            // 🔴 CAPTURE THE EVIDENCE BEFORE IT IS DESTROYED. Step 3 removes the
            // worktree folder and nulls worktreePath, after which NOTHING can ask git
            // what this branch changed — so the orchestrator's "did this sub-agent
            // actually do anything?" check has to be able to answer from a durable
            // record instead. Read it here, right after the commit above put every
            // edit on the branch and while the branch + its base are both still
            // resolvable. `base...branch` is merge-base-relative, so this counts what
            // the branch CONTRIBUTES rather than anything that landed on base
            // meanwhile. Run in `root` (the main checkout) rather than `path`, since
            // the worktree is about to be deleted; worktrees share the object store,
            // so the branch is fully readable from there. Best-effort: a failure just
            // leaves the count at 0 and the other evidence paths still apply.
            let mergedFileCount = 0;
            let mergedFiles: string[] = [];
            try {
                const diff = await queueWorktreeGit(() =>
                    execCommand(`git diff --name-only ${intoBranch}...${branch}`, root),
                );
                if (diff.exit_code === 0) {
                    mergedFiles = diff.stdout.split('\n').filter((line) => line.trim());
                    mergedFileCount = mergedFiles.length;
                }
            } catch {
                // Non-fatal — the merge itself is what matters.
            }
            updateConversation(conversationId, (c) => ({ ...c, mergedFileCount }));

            // Step 1.5 — RECOVER A STUCK GIT INDEX before attempting the merge.
            // If a PREVIOUS sub-agent merge conflicted and its Merge agent failed
            // to resolve it (or the merge was interrupted), the parent git index is
            // left in a merging state with unmerged paths. `git merge --no-ff` then
            // refuses to run ("you need to resolve your current index first"), so
            // EVERY subsequent sub-agent merge cascades into failure and the work
            // has to be redone. Clear that stuck state now — in the MAIN checkout
            // (root), where the merges land — so this merge can proceed cleanly.
            // `git reset --merge` only discards the conflicted index entries; it
            // never loses committed work. The recovery is best-effort: if it
            // fails, we proceed and let the merge surface the real error.
            const stuckRecovery = await recoverStuckGitIndex(root);
            if (stuckRecovery.recovered) {
                console.warn(
                    `[chatoss] mergeWorktree: recovered a stuck git index in ${root} before merging ${branch} — ${stuckRecovery.detail}.`,
                );
            }

            // Step 2 — MERGE the branch into the parent in the main checkout. This
            // checks out `intoBranch` in the main root (the worktree holds a different
            // branch, so the parent is already free there) and runs `git merge --no-ff`.
            // On a clean merge the branch's commits (including the WIP commit above)
            // land on the parent. The Rust command also handles a DIRTY DESTINATION
            // gracefully: if the main checkout has uncommitted edits to files this
            // merge would overwrite, it stashes just those overlapping files, merges,
            // then pops the stash back — preserving the user's in-progress work
            // instead of aborting with a raw "local changes would be overwritten by
            // merge" error. On a conflict it returns ok=false with the conflicted file
            // list (and stash metadata) instead of throwing; other git errors still
            // throw a tagged GIT_ERROR.
            let conflicts: string[] | null = null;
            let conflictKind: 'merge' | 'stash_pop' | null = null;
            let stashedFiles: string[] = [];
            let stashPending = false;
            let stashNote = '';
            try {
                const result = await gitMergeBranch(branch, intoBranch, root);
                if (!result.ok) {
                    conflicts = result.conflicts;
                    // Normalize the kind (Rust sends "merge" / "stash_pop").
                    conflictKind = result.conflictKind === 'stash_pop' ? 'stash_pop' : 'merge';
                    stashedFiles = result.stashedFiles ?? [];
                    stashPending = !!result.stashPending;
                } else {
                    // Clean merge — the Rust command may have stashed the destination's
                    // overlapping uncommitted work and popped it back. Carry the list so
                    // the success message can tell the user their work was preserved.
                    stashedFiles = result.stashedFiles ?? [];
                }
            } catch (err) {
                const message = err instanceof Error ? err.message : String(err);
                // Any non-conflict git error (checkout failure, stash failure, etc.):
                // abort, keep the worktree, and surface the error. Nothing has been
                // destroyed — the Rust side restores any stash it made before throwing.
                return { ok: false, error: `Merge failed: ${message}` };
            }

            if (conflicts) {
                // Merge conflict (mid-merge or stash-pop) — keep the worktree folder on
                // disk (recoverable) and spawn a Merge agent in a NEW conversation on the
                // parent branch to resolve the conflicts. The prompt differs by kind:
                //   - "merge":     the repo is in a merging state; resolve + `git commit
                //                  --no-edit` completes the merge. If a stash is pending
                //                  (the destination had overlapping uncommitted work that
                //                  was stashed), pop it AFTER the merge commit and resolve
                //                  any pop conflicts too.
                //   - "stash_pop": the merge already committed cleanly; restoring the
                //                  destination's stashed uncommitted work conflicted.
                //                  Resolve the conflict markers + a NORMAL `git commit`
                //                  (no MERGE_HEAD — do not use --no-edit for a merge).
                const mergeConversation = createConversation(root);
                const conflictList = conflicts.join(', ');
                if (stashedFiles.length > 0) {
                    stashNote = ` Before merging, ${stashedFiles.length} file(s) in the main checkout with uncommitted in-progress work were stashed (${stashedFiles.join(', ')}). That work is preserved and will be restored.`;
                }
                const mergePrompt =
                    conflictKind === 'stash_pop'
                        ? [
                              `You are a Merge agent. The worktree branch \`${branch}\` was merged into \`${intoBranch}\` cleanly, but restoring the main checkout's stashed in-progress work hit conflicts in these files: ${conflictList}.`,
                              ``,
                              `The merge itself is already committed — the repository is NOT in a merging state. The conflicts are from popping a stash of the user's uncommitted work back on top of the merged result. Your job is to resolve them:`,
                              `1. For each conflicted file, read it, understand both sides (the merged result vs. the user's in-progress stashed edits), and pick the correct resolution. Edit the file to remove all conflict markers.`,
                              `2. After resolving a file, run \`git add <file>\` to mark it resolved.`,
                              `3. Once all conflicts are resolved and staged, run \`git commit -m "Restore stashed in-progress work after merge"\` to commit (a NORMAL commit — there is no merge in progress, so do NOT use \`git commit --no-edit\` for a merge).`,
                              `4. If you cannot determine the correct resolution for a conflict, ask the user which version to keep before guessing.`,
                              `5. After the commit completes, delete the worktree branch with \`git branch -d ${branch}\` to clean up.`,
                              ``,
                              `Do NOT run \`git merge\` or \`git stash pop\` again. You are working in the main checkout on the \`${intoBranch}\` branch.`,
                          ].join('\n')
                        : [
                              `You are a Merge agent. A merge of the worktree branch \`${branch}\` into \`${intoBranch}\` hit conflicts in these files: ${conflictList}.`,
                              ``,
                              `The repository is currently in a merging state (the merge is in progress). Your job is to resolve the conflicts and complete the merge:`,
                              `1. For each conflicted file, read it, understand both sides, and pick the correct resolution. Edit the file to remove all conflict markers.`,
                              `2. After resolving a file, run \`git add <file>\` to mark it resolved.`,
                              `3. Once all conflicts are resolved and staged, run \`git commit --no-edit\` to complete the merge commit.`,
                              `4. If you cannot determine the correct resolution for a conflict, ask the user which version to keep before guessing.`,
                              ...(stashPending
                                  ? [
                                        `5. After the merge commit completes, restore the main checkout's stashed in-progress work by running \`git stash pop\`. If THAT also conflicts, resolve the conflict markers and commit normally (\`git commit -m "Restore stashed in-progress work"\`). If it does not conflict, nothing more is needed.`,
                                        `6. Finally, delete the worktree branch with \`git branch -d ${branch}\` to clean up.`,
                                    ]
                                  : [`5. After the merge completes, delete the worktree branch with \`git branch -d ${branch}\` to clean up.`]),
                              ``,
                              `Do NOT run \`git merge\` again — the merge is already in progress. You are working in the main checkout on the \`${intoBranch}\` branch.`,
                          ].join('\n');
                setConversations((prev) => [mergeConversation, ...prev]);
                // 🔴 Bug 2 fix: when this merge is a BACKGROUND sub-agent merge (called
                // from the auto-resume effect), do NOT switch the active conversation to
                // the Merge agent — that yanked the user off the orchestrator's chat and
                // made the "All N sub-agents have finished" auto-resume signal appear in
                // the Merge agent's brand-new conversation instead of the orchestrator's.
                // The Merge agent runs in the background; the user stays on whatever they
                // were looking at. A USER-initiated merge (the merge_worktree tool or the
                // Merge button) passes no `background` flag, so it DOES switch — the user
                // explicitly asked to follow the merge.
                if (!opts?.background) {
                    setActiveConversationId(mergeConversation.id);
                }
                // Defer the turn so the conversation state flushes first.
                setTimeout(() => {
                    void runTurnRef.current?.(mergeConversation.id, [], mergePrompt);
                }, 0);
                // handoff=true tells the agent-tool caller this chat did NOT merge
                // cleanly — a Merge agent took over in a new conversation. The worktree
                // is kept intact (recoverable) and this conversation stays as-is. The
                // handoff message includes the stash note so the user is told their
                // in-progress destination work was preserved (not lost).
                return { ok: true, handoff: true, stashNote, mergedFileCount, mergedFiles };
            }

            // A clean merge may have stashed the destination's overlapping uncommitted
            // work and popped it back onto the merged result — surface that so the user
            // knows their in-progress work was preserved (not silently dropped). The
            // Rust command reports stashedFiles even on ok=true when it stashed+popped
            // cleanly (and only on the conflict paths when it did not/could not pop).
            if (stashedFiles.length > 0 && !conflicts) {
                stashNote = ` Note: the main checkout had uncommitted in-progress work in ${stashedFiles.length} file(s) that would have been overwritten (${stashedFiles.join(', ')}). It was stashed, merged, and restored on top of the merged result so nothing was lost.`;
            }

            // Step 3 — Clean merge. Now safe to remove the worktree folder (the work
            // is committed and merged onto the parent). Force is safe here because the
            // uncommitted work was already committed in step 1; any remaining dirty
            // state would be post-commit cruft, not the work we merged.
            try {
                await gitWorktreeRemove(path, true, root);
            } catch (err) {
                // The merge already succeeded — a remove failure just leaves an empty
                // worktree folder behind. Non-fatal: clear the conversation state and
                // report success (the important part, the merge, is done).
            }
            // Delete the merged branch ref to clean up.
            try {
                await gitDeleteBranch(branch, root);
            } catch {
                // Branch deletion failure is non-fatal — the merge is complete.
            }
            // The branch set changed — drop the cached branch list so the next
            // poll reads the repo instead of a stale 5s-old snapshot.
            invalidateGitBranches(root);
            // Clear the worktree from this conversation — it's been merged and removed.
            updateConversation(conversationId, (c) => ({ ...c, worktreePath: null, worktreeBranch: null, worktreeBaseBranch: null, worktreeName: null, lastWorktreeBranch: null }));
            return { ok: true, stashNote, mergedFileCount, mergedFiles };
        },
        [updateConversation, createConversation],
    );
    // Keep the merge_worktree agent tool's ref pointed at the latest callback.
    mergeWorktreeRef.current = mergeWorktree;

    // Delete the worktree folder AND its branch. The chat returns to the main
    // checkout. Used when the user wants to throw away the worktree's work entirely.
    const deleteWorktree = useCallback(
        async (conversationId: string): Promise<{ ok: boolean; error?: string }> => {
            const conversation = conversationsRef.current.find((entry) => entry.id === conversationId);
            const path = conversation?.worktreePath;
            const branch = conversation?.worktreeBranch;
            const root = conversation?.projectRoot;
            if (!conversation || !path) return { ok: false, error: 'No active worktree to delete.' };
            // Remove the worktree folder (force, since we're discarding everything).
            try {
                await gitWorktreeRemove(path, true, root ?? null);
            } catch (err) {
                const message = err instanceof Error ? err.message : String(err);
                return { ok: false, error: message };
            }
            // Delete the branch ref too (cleanup — the commits are being thrown away).
            if (branch) {
                try {
                    await gitDeleteBranch(branch, root ?? null);
                } catch {
                    // Branch deletion failure is non-fatal — the folder is gone, which
                    // is the important part. The branch ref may linger but won't bother anyone.
                }
            }
            // The branch set changed — drop the cached branch list.
            invalidateGitBranches(root ?? null);
            // Clear everything — no Resume option (the branch is deleted, not kept).
            updateConversation(conversationId, (c) => ({ ...c, worktreePath: null, worktreeBranch: null, worktreeBaseBranch: null, worktreeName: null, lastWorktreeBranch: null }));
            return { ok: true };
        },
        [updateConversation],
    );

    // Delete just a branch ref (used when creating a new worktree over a left one).
    const deleteWorktreeBranch = useCallback(
        async (conversationId: string, branchName: string): Promise<void> => {
            const conversation = conversationsRef.current.find((entry) => entry.id === conversationId);
            const root = conversation?.projectRoot;
            await gitDeleteBranch(branchName, root ?? null);
            // The branch set changed — drop the cached branch list.
            invalidateGitBranches(root ?? null);
            // Clear the lastWorktreeBranch so the button shows "New" not "Resume".
            updateConversation(conversationId, (c) => ({ ...c, lastWorktreeBranch: null }));
        },
        [updateConversation],
    );

    // Clear a conversation's worktree state without touching disk. Used by the
    // Worktrees management page after IT removes a worktree (via the low-level
    // git functions) so the owning chat's footer doesn't keep a dead worktreePath.
    // Mirrors exactly the state-clear the in-engine delete/merge flows do.
    const clearWorktreeState = useCallback(
        (conversationId: string) => {
            updateConversation(conversationId, (c) => ({
                ...c,
                worktreePath: null,
                worktreeBranch: null,
                worktreeBaseBranch: null,
                worktreeName: null,
                lastWorktreeBranch: c.worktreeBranch ?? c.lastWorktreeBranch ?? null,
            }));
        },
        [updateConversation],
    );
    clearWorktreeStateRef.current = clearWorktreeState;

    // Resolve the worktree-conflict prompt shown before a turn starts in the main
    // checkout when other agent worktrees exist. Three choices:
    //  - 'worktree': create a worktree for this chat, then resume the deferred turn.
    //  - 'wait':      do nothing — the turn is NOT resumed (the user told the agent
    //                 to wait). They'll re-send when ready.
    //  - 'continue':  resume the deferred turn as-is (the user accepts conflict risk).
    const resolveWorktreeConflict = useCallback(
        async (choice: 'worktree' | 'wait' | 'continue') => {
            const currentConflict = worktreeConflict;
            if (!currentConflict) return;
            if (choice === 'worktree' && activeConversationId) {
                const result = await createWorktree(activeConversationId);
                if (!result.ok) {
                    // If worktree creation fails, fall through to continue so the
                    // turn isn't blocked forever.
                }
            }
            // 'wait' does NOT resume the turn — the user will re-send when ready.
            if (choice === 'wait') {
                setWorktreeConflict(null);
                pendingTurnRef.current = null;
                return;
            }
            // Resume the deferred turn (worktree created, or user chose continue).
            const resume = pendingTurnRef.current;
            setWorktreeConflict(null);
            pendingTurnRef.current = null;
            if (resume) await resume();
        },
        [worktreeConflict, activeConversationId, createWorktree],
    );

    return {
        createWorktree,
        openWorktreeInChat,
        removeWorktree,
        mergeWorktree,
        deleteWorktree,
        deleteWorktreeBranch,
        clearWorktreeState,
        worktreeConflict,
        setWorktreeConflict,
        resolveWorktreeConflict,
        pendingTurnRef,
        reconcileWorktreeRef,
        mergeWorktreeRef,
        removeWorktreeRef,
    };
}
