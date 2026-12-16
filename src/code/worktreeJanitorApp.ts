// The app-side half of the worktree janitor: real git (through the Tauri bridge), localStorage for the
// throttle and the review-checkout leases. Kept out of worktreeJanitor.ts so the policy and its tests never
// import the bridge — the same split as prReviewPorts.ts / prReviewHandlers.ts.
//
// Import this ONLY from the engine / the Worktrees page, never from a test.

import { cachedGitListBranches, invalidateGitBranches } from '../lib/gitCache';
import { execCommand, gitDeleteBranch, gitListWorktrees, gitWorktreeRemove, pathSize } from '../lib/desktop';
import { dropLeasesExcept, parseReviewCheckoutPath, readLeases } from '../lib/reviewCheckouts';
import {
    applyJanitorPlan,
    planJanitor,
    type JanitorChat,
    type JanitorInput,
    type JanitorPlan,
    type JanitorPorts,
    type JanitorReport,
} from './worktreeJanitor';
import { lastRun, markStarted, saveRun, shouldRunAuto, type StoredJanitorRun } from './worktreeJanitorState';

/** localStorage can be absent or throw (private mode, a test runtime); everything downstream tolerates null. */
const storage = (): Storage | null => {
    try {
        return typeof localStorage === 'undefined' ? null : localStorage;
    } catch {
        return null;
    }
};

/** Let the app finish booting before the sweep touches the disk. */
export const JANITOR_STARTUP_DELAY_MS = 8_000;

// 🔴 WHO OWNS A WORKTREE IS A FACT ABOUT EVERY ENGINE, NOT THE ONE THAT HAPPENS TO RUN THE SWEEP.
// Chat, Kanban, Code and Create each run their own `useChat` — each with its own useWorktreeOps and its own
// conversation list. A sweep that read only its own engine's chats would see a worktree owned by a chat in
// ANOTHER engine as unowned, and (merged + idle) remove it. So every engine publishes its chats here, and the
// janitor works from the union. With NO source registered it has no view of any chat and must not run.
export interface JanitorChatSource {
    chats(): readonly JanitorChat[];
    /** The worktree folder of this engine's open chat, if it has one. */
    activeWorktreePath(): string | null;
    /** Forget a chat's worktree (its folder was just removed) — called only for a chat `chats()` lists. */
    clearWorktreeState(chatId: string): void;
}

const chatSources = new Set<JanitorChatSource>();

/** Publish an engine's chats to the janitor. Returns the unregister function (an effect cleanup). */
export function registerJanitorChatSource(source: JanitorChatSource): () => void {
    chatSources.add(source);
    return () => {
        chatSources.delete(source);
    };
}

/**
 * Tell the engine that OWNS each chat that its worktree folder is gone. The sweep runs from whichever engine's hook
 * happened to schedule it, and the Worktrees page belongs to one engine too — but the chat that lost its folder can
 * live in any of them, and `clearWorktreeState` on the wrong engine silently does nothing (a dead `worktreePath`
 * then sits in the footer and "Resume worktree" points at a folder that is not there).
 */
export function clearChatWorktrees(chatIds: readonly string[]): void {
    for (const id of chatIds) {
        for (const source of chatSources) {
            if (source.chats().some((chat) => chat.id === id)) source.clearWorktreeState(id);
        }
    }
}

/** Every engine's chats and open worktrees, or null when no engine has registered. */
export function snapshotChatSources(): { chats: JanitorChat[]; activePaths: string[] } | null {
    if (chatSources.size === 0) return null;
    const chats: JanitorChat[] = [];
    const activePaths: string[] = [];
    for (const source of chatSources) {
        chats.push(...source.chats());
        const active = source.activeWorktreePath();
        if (active) activePaths.push(active);
    }
    return { chats, activePaths };
}

export interface JanitorRunOptions {
    /** The open project (any path inside the repo). */
    root: string;
    /** `queueWorktreeGit`: removals must not overlap another `git worktree add`. */
    serialize: <T>(operation: () => Promise<T>) => Promise<T>;
}

const makePorts = (serialize: JanitorRunOptions['serialize']): JanitorPorts => ({
    exec: (command, cwd, timeoutMs) => execCommand(command, cwd, timeoutMs ?? null),
    listWorktrees: (root) => gitListWorktrees(root),
    listBranches: async (root) => (await cachedGitListBranches(root)).branches,
    removeWorktree: (path, force, root) => gitWorktreeRemove(path, force, root),
    deleteBranch: async (branch, root) => {
        try {
            await gitDeleteBranch(branch, root);
        } finally {
            invalidateGitBranches(root);
        }
    },
    serialize,
    sizeOf: (path) => pathSize(path),
    // Asked again when a plan is APPLIED (the dialog may have sat open for minutes): which chats and open worktrees
    // exist NOW, in every engine. null (no engine registered) makes the janitor remove nothing.
    live: () => snapshotChatSources(),
    now: () => Date.now(),
});

/** The janitor's input, or null when no engine has published its chats (see above). */
const input = (opts: JanitorRunOptions, mode: 'auto' | 'manual'): JanitorInput | null => {
    const snapshot = snapshotChatSources();
    if (!snapshot) return null;
    return { root: opts.root, chats: snapshot.chats, leases: readLeases(storage()), activePaths: snapshot.activePaths, mode };
};

/** After a run: remember it, and forget leases for review checkouts that no longer exist. */
async function recordRun(opts: JanitorRunOptions, report: JanitorReport, mode: 'auto' | 'manual'): Promise<void> {
    saveRun(storage(), report.root || opts.root, report, mode);
    saveRun(storage(), opts.root, report, mode);
    try {
        const live = (await gitListWorktrees(opts.root)).map((wt) => wt.path).filter((p) => parseReviewCheckoutPath(p));
        dropLeasesExcept(storage(), live);
    } catch {
        // leases are a hint; a stale one only makes cleanup less eager.
    }
}

/**
 * The background sweep, run when a project is opened. Throttled per project (it claims its slot BEFORE
 * scanning, so the Code and Create engines — each with its own hook — never both scan). Returns null when it
 * was skipped or the folder is not a git repo; otherwise what it did.
 */
export async function runAutoJanitor(opts: JanitorRunOptions): Promise<JanitorReport | null> {
    const store = storage();
    const now = Date.now();
    if (!shouldRunAuto(store, opts.root, now)) return null;
    const janitorInput = input(opts, 'auto');
    if (!janitorInput) return null; // no engine has published its chats — it cannot know what is owned
    markStarted(store, opts.root, now);
    try {
        const ports = makePorts(opts.serialize);
        const report = await applyJanitorPlan(await planJanitor(janitorInput, ports), ports);
        await recordRun(opts, report, 'auto');
        return report;
    } catch {
        return null; // not a repo / git unavailable — nothing to clean
    }
}

/** The Worktrees page's "Clean up…": what WOULD be removed, shorter waiting periods, same safety. Reads only. */
export async function planManualJanitor(opts: JanitorRunOptions): Promise<JanitorPlan | null> {
    const janitorInput = input(opts, 'manual');
    return janitorInput ? planJanitor(janitorInput, makePorts(opts.serialize)) : null;
}

/** Carry out a plan the user confirmed. */
export async function applyManualJanitor(plan: JanitorPlan, opts: JanitorRunOptions): Promise<JanitorReport> {
    const report = await applyJanitorPlan(plan, makePorts(opts.serialize));
    await recordRun(opts, report, 'manual');
    return report;
}

/** What the last cleanup did, for the Worktrees page. */
export function lastJanitorRun(root: string): StoredJanitorRun | null {
    return lastRun(storage(), root);
}
