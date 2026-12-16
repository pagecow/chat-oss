// The scratchpad convention — a per-project scratch directory the engine
// ensures exists and advertises to agents as the standard place for hunt notes
// and intermediate artifacts (tmp/scratch/ is the agents' corner of tmp/).
//
// 🔴 The hint must NOT promise that tmp/ is gitignored. That is true of THIS
// repo and false of most user projects — and the engine's own `git add -A`
// WIP commits (and any agent's) would sweep the notes into the user's history.
// So the hint tells the agent to CHECK .gitignore and add tmp/ if it is missing.
//
// 🔴 SCRATCH IS DISPOSABLE, AND SOMETHING MUST SAY SO AND ENFORCE IT. The folder used
// to be created every turn and advertised for "logs, captures, and intermediate
// artifacts" — with no expiry and no guidance on size. Agents took "intermediate
// artifacts" literally: one real project's tmp/scratch held xcodebuild DerivedData,
// .xcresult bundles and simulator logs until the user's disk was 36 GB lighter than
// it should have been. Two things now hold the line: the hint tells agents what does
// NOT belong here (build output) and that entries expire, and pruneScratchIfDue —
// run from the engine at turn start — actually expires them (storage.rs does the
// confined delete).
//
// Pure logic with every effect injected, so it is unit-testable under `npx tsx`
// (the real creator is lib/desktop's createDirInProject, which is idempotent and
// confined to the project root; the real pruner is lib/desktop's scratchPrune).

import { pathKey } from '../lib/paths';

export const SCRATCH_DIR = 'tmp/scratch';

/** Entries nothing has touched for this long are deleted. */
export const SCRATCH_MAX_AGE_DAYS = 21;
/** Past this size the age drops to SCRATCH_OVER_CAP_AGE_DAYS — a runaway folder is trimmed hard. */
export const SCRATCH_SOFT_CAP_BYTES = 2 * 1024 ** 3;
export const SCRATCH_OVER_CAP_AGE_DAYS = 3;
/** Check at most this often per project (sizing the folder walks it). */
export const SCRATCH_PRUNE_INTERVAL_MS = 6 * 3_600_000;
export const SCRATCH_STATE_KEY = 'chatoss.scratchPrune.v1';

export const scratchDirPath = (root: string): string => `${root.replace(/[\\/]+$/, '')}/${SCRATCH_DIR}`;

/**
 * Ensure the scratch directory exists under the project root. Never throws —
 * a failure to create it must not break a turn (the convention still holds;
 * the agent can create the folder itself with run_command).
 */
export async function ensureScratchDir(
    root: string | null,
    createDir: (root: string, path: string) => Promise<void>,
): Promise<boolean> {
    if (!root) return false;
    try {
        await createDir(root, SCRATCH_DIR);
        return true;
    } catch {
        return false;
    }
}

/** The project-context line advertising the scratchpad. Built from the constants so the promise cannot drift from the pruner. */
export const SCRATCHPAD_HINT =
    `Scratchpad: ${SCRATCH_DIR}/ at the repo root is the standard place for hunt notes, short logs, and small captures — the engine creates it and DELETES entries nothing has touched in ${SCRATCH_MAX_AGE_DAYS} days (${SCRATCH_OVER_CAP_AGE_DAYS} once it passes ~2 GB), so anything worth keeping goes in append_memory instead. Keep it small: never put build output there (DerivedData, .xcresult bundles, node_modules, .app/.ipa/.apk files, simulator or emulator data, large recordings) — point build tools at an OS temp folder outside the repo (e.g. xcodebuild -derivedDataPath and -resultBundlePath) and delete what you generated when you are done. Check that tmp/ is listed in this project's .gitignore and add it if it is not — never commit scratch files (a broad \`git add -A\` would otherwise sweep them into the repo), and the engine only expires a scratch folder the project gitignores.`;

// ── expiry ───────────────────────────────────────────────────────────────────

/** How old an entry must be to go, given how big the folder is. */
export const scratchAgeDays = (sizeBytes: number): number => (sizeBytes > SCRATCH_SOFT_CAP_BYTES ? SCRATCH_OVER_CAP_AGE_DAYS : SCRATCH_MAX_AGE_DAYS);

export interface ScratchRun {
    at: number;
    /** The age that was applied (21, or 3 when the folder was over the soft cap). */
    days: number;
    sizeBefore: number;
    removedCount: number;
    removedBytes: number;
}

interface StorageLike {
    getItem(key: string): string | null;
    setItem(key: string, value: string): void;
}

/** What `git` answered, as far as the ownership check cares. */
export interface GitAnswer {
    exit_code: number;
    stdout: string;
    timed_out?: boolean;
}

/**
 * Is tmp/scratch the project's own, rather than a corner ChatOSS may expire? From two git answers:
 *   • `git ls-files -- tmp/scratch` — any output: the project COMMITS files there.
 *   • `git check-ignore -q -- tmp/scratch` (only asked when nothing is tracked) — exit 0: git ignores it, the project has
 *     declared it disposable. Exit 1: NOT ignored, so git lists its files as untracked work (`?? tmp/`) — somebody is
 *     using it. (The agent hint tells agents to gitignore tmp/ for exactly this reason.)
 * Only a folder the project's own git says is IGNORED is expired automatically, so anything else — a timeout, a missing
 * git, any failure — throws: "cannot say" skips this round. 🔴 That includes exit 128, which is git's code for EVERY fatal
 * error, not only "not a git repository": dubious ownership (common on Windows and network drives), a corrupt index, a
 * linked worktree whose admin folder is gone, even a `.git` that is present but damaged (git then walks UP and prints the
 * very same "no repository" message) all exit 128 while the project's committed files are still on disk. Nothing in the
 * answer tells a plain folder from those, so a folder that is not a git repository is not expired automatically either;
 * the Worktrees page's "Clear old scratch…" button still handles it.
 */
export function scratchOwnedByProject(tracked: GitAnswer, ignored: GitAnswer | null): boolean {
    if (tracked.timed_out) throw new Error('git ls-files timed out');
    if (tracked.exit_code !== 0) throw new Error(`git ls-files exited ${tracked.exit_code}`);
    if (tracked.stdout.trim().length > 0) return true;
    if (!ignored) throw new Error('git check-ignore was not asked');
    if (ignored.timed_out) throw new Error('git check-ignore timed out');
    if (ignored.exit_code === 0) return false;
    if (ignored.exit_code === 1) return true;
    throw new Error(`git check-ignore exited ${ignored.exit_code}`);
}

export interface ScratchPruneDeps {
    pathSize(path: string): Promise<number | null>;
    scratchPrune(root: string, olderThanDays: number): Promise<{ exists: boolean; removedCount: number; removedBytes: number }>;
    /**
     * Is tmp/scratch the PROJECT's rather than ChatOSS's to expire (see `scratchOwnedByProject`)? The folder is disposable
     * BY CONVENTION, but a project may commit something there (fixtures, a checked-in sample), or not ignore it at all —
     * then git lists whatever is in it as untracked work, and the automatic prune leaves it alone. A throw or a timeout
     * means "cannot tell" and skips this round. Omitted (tests) = not asked.
     */
    projectOwnsScratch?(root: string): Promise<boolean>;
    storage: StorageLike | null;
    now(): number;
}

type ScratchState = Record<string, { startedAt: number; run?: ScratchRun }>;

function readState(storage: StorageLike | null): ScratchState {
    if (!storage) return {};
    try {
        const parsed: unknown = JSON.parse(storage.getItem(SCRATCH_STATE_KEY) ?? '{}');
        if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return {};
        const out: ScratchState = {};
        for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
            const entry = value as { startedAt?: unknown; run?: ScratchRun } | null;
            if (entry && typeof entry.startedAt === 'number' && Number.isFinite(entry.startedAt)) {
                out[key] = { startedAt: entry.startedAt, run: entry.run && typeof entry.run.at === 'number' ? entry.run : undefined };
            }
        }
        return out;
    } catch {
        return {};
    }
}

function writeState(storage: StorageLike | null, state: ScratchState): void {
    if (!storage) return;
    try {
        const entries = Object.entries(state);
        const kept = entries.length > 40 ? entries.sort((a, b) => b[1].startedAt - a[1].startedAt).slice(0, 40) : entries;
        storage.setItem(SCRATCH_STATE_KEY, JSON.stringify(Object.fromEntries(kept)));
    } catch {
        // losing this only means one more check than necessary.
    }
}

/** What the last scratch cleanup did for this project, or null. */
export function lastScratchRun(storage: StorageLike | null, root: string): ScratchRun | null {
    return readState(storage)[pathKey(root)]?.run ?? null;
}

/**
 * Expire old scratch entries, at most once per SCRATCH_PRUNE_INTERVAL_MS per project. Claims its slot BEFORE
 * measuring (two engines may call this in the same tick). Never throws; returns null when it did not run or
 * there was nothing to measure.
 */
export async function pruneScratchIfDue(root: string | null, deps: ScratchPruneDeps): Promise<ScratchRun | null> {
    if (!root) return null;
    try {
        const now = deps.now();
        const key = pathKey(root);
        const state = readState(deps.storage);
        const previous = state[key];
        if (previous && previous.startedAt <= now && now - previous.startedAt < SCRATCH_PRUNE_INTERVAL_MS) return null;
        state[key] = { ...previous, startedAt: now };
        writeState(deps.storage, state);

        const size = await deps.pathSize(scratchDirPath(root));
        if (size === null) return null; // no scratch folder yet
        // A project that COMMITS files under tmp/scratch, or whose git does not ignore it, has not declared it disposable:
        // the automatic prune leaves it alone (the Worktrees page's "Clear old scratch…" still works, behind its own confirmation).
        if (deps.projectOwnsScratch && (await deps.projectOwnsScratch(root))) return null;
        const days = scratchAgeDays(size);
        const result = await deps.scratchPrune(root, days);
        if (!result.exists) return null;
        const run: ScratchRun = { at: now, days, sizeBefore: size, removedCount: result.removedCount, removedBytes: result.removedBytes };
        const after = readState(deps.storage);
        after[key] = { startedAt: after[key]?.startedAt ?? now, run };
        writeState(deps.storage, after);
        return run;
    } catch {
        return null;
    }
}
