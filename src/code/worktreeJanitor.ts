// The worktree janitor — retires the git worktrees and branches ChatOSS made and nothing
// ever cleaned up.
//
// 🔴 WHY THIS EXISTS. ChatOSS creates worktrees three ways (a chat's own isolation worktree,
// Orchestrate/Launch sub-agent worktrees, PR-review checkouts) and, before this module, it
// RETIRED them in one narrow case: a `chatoss/…` branch that no chat claimed and that
// `git merge-base --is-ancestor` called merged. That missed almost everything real:
//   • a PR-review checkout (`.chatoss/worktrees/pr-<n>-review`, detached, no branch) —
//     never considered at all, so every reviewed PR left a full checkout behind;
//   • a branch that was SQUASH-merged on GitHub — squash rewrites history, so `--is-ancestor`
//     says "not merged" forever, and the branch (and its worktree) stayed for good;
//   • any worktree a chat still pointed at — a chat keeps `worktreePath` for the life of its
//     history, so "claimed" meant "kept forever", merged or not;
//   • anything not on a `chatoss/` branch (an agent that ran `git worktree add` itself).
// Each of those worktrees carries its own node_modules / DerivedData / target — gigabytes.
//
// WHAT IT DELETES, and the rules that keep that safe (each is a test in
// worktreeJanitor.test.ts, several against REAL git):
//   • Only worktrees UNDER `<main checkout>/.chatoss/worktrees/` — the folder ChatOSS owns.
//     A `.claude/worktrees/agent-*` or `.cursor/worktrees/*` checkout belongs to another tool
//     and is NEVER touched (it is reported, so the UI can show it).
//   • Never one with edits to TRACKED files, and never one holding UNTRACKED files that could be
//     someone's work (a new source file: `git status` shows it as `??`, build output is normally
//     ignored and does not appear). Only an untracked tree made entirely of build output / OS
//     litter (`isDisposableUntracked`) is removed, and then with `--force`; any other untracked
//     file keeps the whole worktree. The status is re-read just before EVERY removal (a plan is
//     minutes old).
//   • Never one that CONTAINS another registered worktree which is staying: `git worktree remove`
//     deletes the folder recursively, and a nested worktree's own edits would go with it
//     (`.chatoss/` is excluded in the shared info/exclude, so git thinks the parent is clean).
//   • A branch worktree goes only when its work is already in the base branch — by ancestry,
//     by a clean no-op merge (`git merge-tree --write-tree`, git ≥ 2.38), or by the patch-id of
//     its net diff appearing on the base (the squash case, any git version) AND that commit's diff
//     being identical to the branch's net diff character for character (`git patch-id` ignores
//     whitespace, which matters in Python/YAML/Makefiles). Checked against the local branch AND
//     `origin`'s default branch (a squash merge lands on origin first).
//   • A worktree some chat still owns is removed only when that chat has been idle for a week,
//     the work is in the base, and the tree is perfectly clean — and then only the FOLDER goes:
//     the branch and the chat survive, and "Resume worktree" still works.
//   • A review checkout is retired when it is stale (days idle, or beyond the few most recent),
//     its tree has no tracked edits, and its commit is reachable from some other ref.
//   • A branch is deleted only after its folder is gone, and only `chatoss/…` branches (and the
//     stray `pr-<n>-review` branch a review checkout leaves) — the branch tip is recorded in the
//     report so a deletion is recoverable with `git branch <name> <sha>`. An ORPHAN `chatoss/…`
//     branch (no folder, no chat) goes only when its tip is merged into a base branch or reachable
//     from another ref — a branch holding the only copy of some commits is never deleted.
//   • A plan is applied minutes after it was made, so `applyJanitorPlan` re-checks what could have
//     changed: the worktree became active or a chat claimed it, its branch moved, its status, a
//     nested worktree appeared. Anything that changed is kept, not removed.
//   • Ignored files (node_modules, target/, DerivedData, but ALSO a gitignored `.env` or a local
//     sqlite file) go with the folder — that is what `git worktree remove` does, and it is the bulk
//     of what is being reclaimed. The Worktrees page says so before the user confirms.
//   • No global `git worktree prune`: it also drops the registration of a user's worktree whose
//     folder is temporarily missing (an unmounted drive). `git worktree remove` already deregisters
//     exactly what it removes.
//
// Pure: every effect (git, the clock, the removal, serialization against other worktree
// mutations) arrives through `JanitorPorts`, so the policy runs under `npx tsx` against a real
// temporary repo. The app-side binding lives in worktreeJanitorApp.ts.

import { baseName, isPathInside, pathKey, samePath, toPosix } from '../lib/paths';
import { leaseFor, parseReviewCheckoutPath, reviewCheckoutBranch, type ReviewLeases } from '../lib/reviewCheckouts';
import { resolveProjectRoot } from './codeTurnHelpers';

const DAY = 86_400_000;

const HOUR = 3_600_000;

/** How long a worktree must sit unused before the janitor may retire it, per situation. */
export interface JanitorPolicy {
    /** A worktree no chat owns whose work is already in the base branch. */
    unclaimedIdleMs: number;
    /** A worktree a chat still owns whose work is already in the base: that chat must be this idle. */
    claimedIdleMs: number;
    /** A detached, non-review worktree whose commit is reachable from another ref. */
    detachedIdleMs: number;
    /** A review checkout nobody has used for this long is retired outright… */
    reviewIdleMs: number;
    /** …and past the `reviewKeepRecent` most recently used, one idle for just this long goes too. */
    reviewOverflowIdleMs: number;
    reviewKeepRecent: number;
}

/** The background sweep on project open: slow to let go. */
export const AUTO_POLICY: JanitorPolicy = {
    unclaimedIdleMs: 2 * DAY,
    claimedIdleMs: 7 * DAY,
    detachedIdleMs: 14 * DAY,
    reviewIdleMs: 3 * DAY,
    reviewOverflowIdleMs: 1 * DAY,
    reviewKeepRecent: 4,
};

/**
 * The Worktrees page's "Clean up" button: the user is looking at the list and confirms it, so the
 * waiting periods shrink to "not touched in the last hour/day". The safety rules (no tracked edits,
 * work already in the base, never a foreign or active worktree) are identical.
 */
export const MANUAL_POLICY: JanitorPolicy = {
    unclaimedIdleMs: HOUR,
    claimedIdleMs: DAY,
    detachedIdleMs: DAY,
    reviewIdleMs: DAY,
    reviewOverflowIdleMs: HOUR,
    reviewKeepRecent: 2,
};

/** Limits that do not change with the policy. */
export const JANITOR = {
    /** Never inspect more than this many worktrees in one pass (git status on a big tree is not free). */
    MAX_INSPECTED: 80,
    /** git calls that read history. */
    GIT_TIMEOUT_MS: 60_000,
    /** `git status` can be slow on a huge untracked tree. */
    STATUS_TIMEOUT_MS: 90_000,
    /** How many base-branch commits the patch-id fallback reads back. */
    PATCH_ID_LOG_LIMIT: 400,
    /** Orphan `chatoss/…` branches examined per pass (one cheap git call each). */
    MAX_ORPHAN_BRANCHES: 200,
    /** The squash verifier compares two diffs as text; past this size it declines (→ "unknown", the branch stays). */
    MAX_VERIFY_DIFF_CHARS: 1_500_000,
} as const;

// ── ports ────────────────────────────────────────────────────────────────────

export interface JanitorExecResult {
    exit_code: number;
    stdout: string;
    stderr: string;
    timed_out?: boolean;
}

export interface JanitorWorktree {
    path: string;
    branch: string | null;
    isMain: boolean;
    mtimeMs?: number | null;
}

export interface JanitorPorts {
    exec(command: string, cwd: string, timeoutMs?: number): Promise<JanitorExecResult>;
    listWorktrees(root: string): Promise<JanitorWorktree[]>;
    /** Local branch names. */
    listBranches(root: string): Promise<string[]>;
    /** `git worktree remove` (never the main one — the Rust command refuses it too). */
    removeWorktree(path: string, force: boolean, root: string): Promise<void>;
    /** `git branch -D`. */
    deleteBranch(branch: string, root: string): Promise<void>;
    /** Wrap every git call that CHANGES the repo's worktree set (the app passes queueWorktreeGit). */
    serialize<T>(operation: () => Promise<T>): Promise<T>;
    /** Optional: bytes on disk, to report what a removal freed. */
    sizeOf?(path: string): Promise<number | null>;
    /**
     * What the app knows RIGHT NOW: every engine's open chats and the worktrees in use. Asked again when a
     * plan is APPLIED, because a plan is minutes old (the dialog sat open) and a chat may have resumed the
     * worktree since. null = cannot say, and then nothing is removed. Omitted (tests) = no live re-check.
     */
    live?(): JanitorLiveState | null;
    now(): number;
}

export interface JanitorLiveState {
    chats: readonly JanitorChat[];
    activePaths: readonly string[];
}

/** The slice of a chat the janitor needs. */
export interface JanitorChat {
    id: string;
    projectRoot: string | null;
    worktreePath?: string | null;
    worktreeBranch?: string | null;
    lastWorktreeBranch?: string | null;
    updatedAt: number;
}

export interface JanitorInput {
    /** Any path inside the repo (the open project). The MAIN checkout is read from git, not from this. */
    root: string;
    /** 'auto' (default) = the background sweep; 'manual' = the Worktrees page's button. */
    mode?: 'auto' | 'manual';
    chats: readonly JanitorChat[];
    leases: ReviewLeases;
    /** Worktree folders in use right now (the open chat's, a live PR session's) — never touched. */
    activePaths?: readonly string[];
}

// ── plan / report types ──────────────────────────────────────────────────────

export type RemovalKind = 'review' | 'chat' | 'detached';

export interface PlannedRemoval {
    path: string;
    name: string;
    branch: string | null;
    kind: RemovalKind;
    /** `git worktree remove --force` — only when the sole difference is disposable untracked files (or a review checkout's). */
    force: boolean;
    /** The branch to delete once the folder is gone, or null. */
    deleteBranch: string | null;
    /** The tip `branch` had when the plan was made; if it moved before the plan was applied, the work changed and nothing is removed. */
    branchTip: string | null;
    /**
     * The commit the WORKTREE's HEAD was on when the plan was made. `branchTip` cannot cover a detached or review checkout
     * (no branch), nor a worktree switched to another branch since: a commit made there after the plan leaves the tree
     * clean, so only HEAD itself shows it.
     */
    headSha: string | null;
    /** Chats whose `worktreePath` must be cleared once the folder is gone. */
    clearChatIds: string[];
    reason: string;
}

export interface PlannedBranchDeletion {
    branch: string;
    /** The tip the branch had when planned — a branch that gained a commit since is kept. */
    tip: string | null;
    /**
     * Why deleting it loses nothing: its tip is in a base branch ('merged'), or another ref reaches its tip ('elsewhere').
     * The second is asked AGAIN when the plan is applied — that other ref may be a branch this very pass deletes.
     */
    basis: 'merged' | 'elsewhere';
    reason: string;
}

export interface KeptEntry {
    path: string;
    name: string;
    branch: string | null;
    reason: string;
}

export interface JanitorPlan {
    /** The repo's main checkout, as git reports it. */
    mainRoot: string;
    /** Which policy made this plan — apply re-checks a chat's idle time against the same one. */
    mode: 'auto' | 'manual';
    removals: PlannedRemoval[];
    branchDeletions: PlannedBranchDeletion[];
    /** Worktrees that were looked at and left alone, with why. */
    kept: KeptEntry[];
    /** Orphan `chatoss/…` branches that were left because their commits live on no other ref. */
    keptBranches: { branch: string; reason: string }[];
    /** Worktrees outside `.chatoss/worktrees` (another tool's, or the user's own) — never touched. */
    foreign: { path: string; name: string; branch: string | null }[];
    /** Owned worktrees past JANITOR.MAX_INSPECTED, left for the next pass (the page says "run it again"). */
    uninspected: number;
}

export interface RemovedEntry {
    path: string;
    name: string;
    branch: string | null;
    kind: RemovalKind;
    reason: string;
    /** Bytes the folder held, when the size port could say. */
    bytes: number | null;
}

export interface JanitorReport {
    root: string;
    at: number;
    removed: RemovedEntry[];
    /** `sha` is the tip the branch had — `git branch <branch> <sha>` brings it back. */
    deletedBranches: { branch: string; sha: string | null; reason: string }[];
    kept: KeptEntry[];
    /** Branches that were due to go but were left because their commits live on no other ref. */
    keptBranches: { branch: string; reason: string }[];
    foreignCount: number;
    clearedChatIds: string[];
    errors: string[];
}

// ── shell plumbing ───────────────────────────────────────────────────────────

/**
 * A ref or sha we are willing to put in a command line. Strict on purpose: no quoting is
 * applied, so anything outside this set (spaces, quotes, `$`, `;`) is refused rather than
 * escaped — such a branch is simply left alone. The first character rules out `-opt`.
 */
const SAFE_REF = /^[A-Za-z0-9][A-Za-z0-9._/+@-]*$/;
export const isSafeRef = (ref: string): boolean => SAFE_REF.test(ref) && !ref.includes('..') && !ref.endsWith('/') && !ref.endsWith('.lock');
const SHA_RE = /^[0-9a-f]{40}$/;
const LINE_BREAK = /\r?\n/;

type Runner = (args: string, cwd: string, timeoutMs?: number) => Promise<JanitorExecResult | null>;

/** `git <args>` — null when the call threw or timed out (the caller treats that as "unknown", never as "yes"). */
const makeRunner = (ports: JanitorPorts): Runner => async (args, cwd, timeoutMs = JANITOR.GIT_TIMEOUT_MS) => {
    try {
        const result = await ports.exec(`git ${args}`, cwd, timeoutMs);
        return result.timed_out ? null : result;
    } catch {
        return null;
    }
};

const firstLine = (text: string): string => text.split(LINE_BREAK)[0]?.trim() ?? '';

// ── "is this branch's work already in the base?" ─────────────────────────────

export type Tri = 'yes' | 'no' | 'unknown';

interface BaseContext {
    cwd: string;
    /** Branches the work may have landed on: the checkout's current branch, then origin's default, then main/master. */
    bases: string[];
    run: Runner;
    treeOf(base: string): Promise<string | null>;
}

/** The branches a merge may have landed on, most meaningful first. All validated; at most three. */
async function resolveBases(run: Runner, cwd: string, current: string | null, branches: readonly string[]): Promise<string[]> {
    const bases: string[] = [];
    const add = (ref: string | null | undefined): void => {
        if (ref && isSafeRef(ref) && !bases.includes(ref)) bases.push(ref);
    };
    // origin's default first: a GitHub squash merge lands there before the local branch is pulled.
    const originHead = await run('symbolic-ref --short refs/remotes/origin/HEAD', cwd);
    if (originHead?.exit_code === 0) add(firstLine(originHead.stdout));
    add(current);
    for (const name of ['main', 'master']) {
        if (branches.includes(name)) add(name);
    }
    return bases.slice(0, 3);
}

/**
 * Is everything `ref` (a branch or a sha) did already in one of the bases? Three layers, cheapest
 * first; any that errors or times out falls through to "unknown" — never to "yes".
 *
 *   1. ancestry — a plain merge, fast-forward, or rebase onto the base's own history;
 *   2. `git merge-tree --write-tree` — merging would change nothing (git ≥ 2.38; older git
 *      reports a usage error and this layer is skipped);
 *   3. patch-id — the net diff of the branch (merge-base → tip) has the same patch-id as some
 *      commit now on the base: that commit IS the squash. Works on any git.
 */
export async function contentInBase(base: BaseContext, ref: string): Promise<Tri> {
    if (!isSafeRef(ref) || base.bases.length === 0) return 'unknown';
    let unknown = false;
    for (const target of base.bases) {
        if (target === ref) continue;
        const ancestor = await base.run(`merge-base --is-ancestor ${ref} ${target}`, base.cwd);
        if (!ancestor || (ancestor.exit_code !== 0 && ancestor.exit_code !== 1)) {
            unknown = true;
            continue;
        }
        if (ancestor.exit_code === 0) return 'yes';

        // 2. A clean merge that changes nothing.
        const merged = await base.run(`merge-tree --write-tree ${target} ${ref}`, base.cwd);
        if (merged?.exit_code === 0) {
            const tree = firstLine(merged.stdout);
            const baseTree = await base.treeOf(target);
            if (SHA_RE.test(tree) && baseTree && tree === baseTree) return 'yes';
        }

        // 3. The squash: some commit on the base carries the branch's whole net diff.
        const mergeBase = await base.run(`merge-base ${target} ${ref}`, base.cwd);
        const mb = mergeBase?.exit_code === 0 ? firstLine(mergeBase.stdout) : '';
        if (!SHA_RE.test(mb)) {
            unknown = true;
            continue;
        }
        const quiet = await base.run(`diff --quiet ${mb} ${ref}`, base.cwd);
        if (quiet?.exit_code === 0) return 'yes'; // no net change at all (e.g. a commit and its revert)
        if (quiet?.exit_code !== 1) {
            unknown = true;
            continue;
        }
        // --binary: without it a binary change is the one-line "Binary files differ", and two
        // DIFFERENT binary edits of one file would share a patch-id.
        const flags = '--binary --no-ext-diff --no-textconv';
        const want = await base.run(`diff ${flags} ${mb} ${ref} | git patch-id --stable`, base.cwd);
        const wanted = want?.exit_code === 0 ? firstLine(want.stdout).split(/\s+/)[0] : '';
        if (!wanted) {
            unknown = true;
            continue;
        }
        const have = await base.run(`log -p ${flags} --max-count=${JANITOR.PATCH_ID_LOG_LIMIT} ${mb}..${target} | git patch-id --stable`, base.cwd);
        if (have?.exit_code !== 0) {
            unknown = true;
            continue;
        }
        // `git patch-id` IGNORES WHITESPACE, so two different changes can share an id (dedenting a line out of an
        // `if` vs re-indenting it deeper, in Python or YAML). An id match only NOMINATES a commit; the branch's
        // net diff and that commit's own diff must then be identical as text.
        const candidates = have.stdout
            .split(LINE_BREAK)
            .map((line) => line.trim().split(/\s+/))
            .filter((parts) => parts[0] === wanted && SHA_RE.test(parts[1] ?? ''))
            .map((parts) => parts[1])
            .slice(0, 3);
        for (const commit of candidates) {
            const verdict = await sameDiffVerbatim(base, mb, ref, commit);
            if (verdict === 'yes') return 'yes';
            if (verdict === 'unknown') unknown = true;
        }
    }
    return unknown ? 'unknown' : 'no';
}

/**
 * A patch with the parts that legitimately differ between two copies of the same change removed: the blob ids on
 * `index` lines and the positions in `@@ … @@` hunk headers. Everything else — every `+`/`-`/context line,
 * whitespace and carriage returns included — is compared exactly (split on `\n` only, so a `\r` survives).
 */
export function normalizePatch(text: string): string {
    return text
        .split('\n')
        .filter((line) => !line.startsWith('index '))
        .map((line) => (line.startsWith('@@') ? '@@' : line))
        .join('\n')
        // Only NEWLINES at the ends: a `.trim()` would also eat a `\r` or a space that is the last character of the
        // last changed line, which is exactly the kind of difference this comparison exists to see.
        .replace(/^\n+|\n+$/g, '');
}

/** Is the branch's net diff (merge-base → tip) identical, as text, to the diff `commit` introduced? */
async function sameDiffVerbatim(base: BaseContext, mb: string, ref: string, commit: string): Promise<Tri> {
    const flags = '--binary --no-ext-diff --no-textconv --no-color';
    const mine = await base.run(`diff ${flags} ${mb} ${ref}`, base.cwd);
    const theirs = await base.run(`show --format= ${flags} ${commit}`, base.cwd);
    if (!mine || !theirs || mine.exit_code !== 0 || theirs.exit_code !== 0) return 'unknown';
    // Two multi-megabyte diffs as strings is not a check worth making: decline, and the branch simply stays.
    if (mine.stdout.length > JANITOR.MAX_VERIFY_DIFF_CHARS || theirs.stdout.length > JANITOR.MAX_VERIFY_DIFF_CHARS) return 'unknown';
    return normalizePatch(mine.stdout) === normalizePatch(theirs.stdout) ? 'yes' : 'no';
}

/**
 * Is `sha` reachable from any ref other than `exclude`? The excluded refs are the ones about to disappear: the branch
 * being judged, and every other branch the same pass deletes — counting them would let two branches at one tip each call
 * the other "somewhere else" and take the only copy of the commit with them. (`--count` is sized past the excluded refs
 * so they cannot crowd a real answer out of the list.)
 */
export async function containedElsewhere(run: Runner, cwd: string, sha: string, exclude?: string | readonly string[]): Promise<Tri> {
    if (!SHA_RE.test(sha)) return 'unknown';
    const excluded = new Set(typeof exclude === 'string' ? [exclude] : exclude ?? []);
    const result = await run(`for-each-ref --contains ${sha} --count=${Math.min(excluded.size + 2, 1000)} "--format=%(refname)"`, cwd);
    if (!result || result.exit_code !== 0) return 'unknown';
    const refs = result.stdout.split(LINE_BREAK).map((line) => line.trim()).filter(Boolean).filter((ref) => !excluded.has(ref));
    return refs.length > 0 ? 'yes' : 'no';
}

// ── status ───────────────────────────────────────────────────────────────────

export type TreeStatus = 'clean' | 'untracked-only' | 'tracked-changes' | 'unknown';

/** `git status --porcelain` → what kind of dirty. Ignored files (node_modules, target/) are not shown by git, so they never count. */
export function classifyStatus(porcelain: string): TreeStatus {
    const lines = porcelain.split(LINE_BREAK).filter((line) => line.trim());
    if (lines.length === 0) return 'clean';
    return lines.every((line) => line.startsWith('??')) ? 'untracked-only' : 'tracked-changes';
}

const unquotePath = (path: string): string => (path.length >= 2 && path.startsWith('"') && path.endsWith('"') ? path.slice(1, -1) : path);

/**
 * The entries git lists as untracked (`?? path`), as printed: a directory with nothing tracked in it is ONE entry
 * ending in `/`, a new file in a tracked directory is that file.
 */
export function untrackedPaths(porcelain: string): string[] {
    return porcelain
        .split(LINE_BREAK)
        .filter((line) => line.startsWith('?? '))
        .map((line) => unquotePath(line.slice(3).trim()));
}

/**
 * Folders a TOOL generates and nobody writes by hand, compared lower-cased against the entry's OWN name. `build` and
 * `out` are deliberately absent (plenty of repos keep scripts or output they track there), and so are `.idea` and
 * `.vscode` (a person's editor settings): a worktree whose only untracked entry is one of those is simply kept.
 */
const BUILD_DIRS: ReadonlySet<string> = new Set([
    'node_modules', 'dist', 'target', 'coverage', '.next', '.nuxt', '.svelte-kit', '.turbo', '.cache', '.parcel-cache', '.vite', '.expo',
    '.gradle', '.build', 'deriveddata', '__pycache__', '.pytest_cache', '.mypy_cache', '.ruff_cache', '.tox', '.venv', 'venv', '.dart_tool', '.pnpm-store',
]);
/**
 * Files the OS or a tool drops that nobody wrote. NOT `*.log`, `*.swp`, `*.orig`, `*.rej` or `*~`: those can be an
 * agent's notes, a vim buffer with unsaved edits, or the hunks a patch could not apply.
 */
const LITTER_FILE = /^(?:\.ds_store|thumbs\.db|desktop\.ini|\._.+|npm-debug\.log.*|yarn-error\.log|.+\.pyc)$/i;

/**
 * Could this untracked entry be thrown away without losing anyone's work? Only build output and OS litter. A new
 * source file shows up in `git status` as `??` — build output normally does not, because it is gitignored — so an
 * untracked entry is presumed to be WORK unless it is plainly generated: a wholly untracked directory whose OWN name is a
 * build folder (`dist/`, `packages/app/node_modules/`), or a litter file (`.DS_Store`). Never a parent's name: git lists
 * `build/release-tools/` for a new folder inside a TRACKED `build/`, and that folder is someone's work.
 */
export function isDisposableUntracked(entry: string): boolean {
    const path = unquotePath(entry).replace(/\\/g, '/');
    const segments = path.split('/').filter(Boolean);
    const last = segments[segments.length - 1] ?? '';
    if (!path.endsWith('/')) return LITTER_FILE.test(last);
    return BUILD_DIRS.has(last.toLowerCase());
}

const describePaths = (paths: readonly string[]): string => {
    const shown = paths.slice(0, 3).join(', ');
    return paths.length > 3 ? `${shown} and ${paths.length - 3} more` : shown;
};

interface StatusRead {
    kind: TreeStatus;
    untracked: string[];
}

async function readStatus(run: Runner, path: string): Promise<StatusRead> {
    // --untracked-files=normal: a user's `status.showUntrackedFiles=no` would otherwise hide a new source file from
    // this check AND from git's own refusal to remove a dirty worktree.
    const result = await run('--no-optional-locks status --porcelain --untracked-files=normal', path, JANITOR.STATUS_TIMEOUT_MS);
    if (!result || result.exit_code !== 0) return { kind: 'unknown', untracked: [] };
    return { kind: classifyStatus(result.stdout), untracked: untrackedPaths(result.stdout) };
}

// ── facts + the pure decision ────────────────────────────────────────────────

export type WorktreeKind = 'review' | 'owned' | 'foreign';

export interface WorktreeFacts {
    path: string;
    branch: string | null;
    kind: WorktreeKind;
    /** The PR number, for a review checkout. */
    prNumber: number | null;
    /** max(folder mtime, review lease, owning chats' last activity); null when nothing says. */
    lastUsedMs: number | null;
    /** Chats that own this worktree, and whether EVERY one has been idle long enough to let go. */
    claimedBy: string[];
    claimedIdleOk: boolean;
    /** The open chat's worktree, or a live PR session's checkout. */
    active: boolean;
    status: TreeStatus | 'unchecked';
    /** The entries `git status` lists as untracked (see `untrackedPaths`); empty unless `status` is 'untracked-only'. */
    untracked: string[];
    /**
     * The commit the worktree's HEAD was on — read BEFORE the verdict's other git calls, so what they judged is what the plan
     * pins. null = could not read it (kept); undefined = not asked (a unit test building facts by hand).
     */
    headSha?: string | null;
    /** `branch`'s tip, pinned the same way; null when unreadable. */
    branchTip?: string | null;
    /** The branch's work is already in the base. 'unchecked' = not asked (it was going to be kept anyway). */
    inBase: Tri | 'unchecked';
    /** A detached/review HEAD that another ref also reaches. */
    headElsewhere: Tri | 'unchecked';
    /** 0 = the most recently used review checkout. */
    reviewRank: number | null;
    /** The branch that was the comparison target, for the reason text. */
    base: string | null;
}

export type Decision =
    | { remove: false; reason: string }
    | { remove: true; kind: RemovalKind; force: boolean; deleteBranch: boolean; clearChats: boolean; reason: string };

const days = (ms: number): string => {
    const d = Math.floor(ms / DAY);
    return d <= 0 ? 'today' : d === 1 ? '1 day ago' : `${d} days ago`;
};

/**
 * The smallest idle time that could make this worktree removable — gather() uses it to skip every
 * git call for a worktree that is plainly still in use, and decide() uses it for the real verdict.
 */
export function minIdleMs(facts: Pick<WorktreeFacts, 'kind' | 'branch' | 'claimedBy' | 'reviewRank'>, policy: JanitorPolicy = AUTO_POLICY): number {
    if (facts.kind === 'review') {
        return facts.reviewRank !== null && facts.reviewRank >= policy.reviewKeepRecent ? policy.reviewOverflowIdleMs : policy.reviewIdleMs;
    }
    if (facts.claimedBy.length > 0) return policy.claimedIdleMs;
    return facts.branch ? policy.unclaimedIdleMs : policy.detachedIdleMs;
}

/** The whole policy, as a function of facts. Pure; every branch is exercised in worktreeJanitor.test.ts. */
export function decide(facts: WorktreeFacts, now: number, policy: JanitorPolicy = AUTO_POLICY): Decision {
    const keep = (reason: string): Decision => ({ remove: false, reason });
    if (facts.kind === 'foreign') return keep('not made by ChatOSS — left alone');
    if (facts.active) return keep('in use by the open chat');
    if (facts.lastUsedMs === null) return keep('no record of when it was last used');
    const idle = now - facts.lastUsedMs;
    if (idle < minIdleMs(facts, policy)) {
        return keep(
            facts.kind === 'review' && facts.reviewRank !== null && facts.reviewRank < policy.reviewKeepRecent
                ? `one of the ${policy.reviewKeepRecent} most recent review checkouts (used ${days(idle)})`
                : `used ${days(idle)}`,
        );
    }
    if (facts.status === 'unknown' || facts.status === 'unchecked') return keep('could not read its status');
    if (facts.headSha === null) return keep('could not read its current commit');
    if (facts.status === 'tracked-changes') return keep('has uncommitted changes');
    if (facts.status === 'untracked-only' && facts.kind !== 'review') {
        // 🔴 `??` is NOT "build output": build output is gitignored and never shows up. A new file here is work no
        // commit holds, and `--force` would delete it. Only plainly generated entries may go.
        if (facts.untracked.length === 0) return keep('could not tell which files in it are untracked');
        const maybeWork = facts.untracked.filter((entry) => !isDisposableUntracked(entry));
        if (maybeWork.length > 0) return keep(`has untracked files that may be your work (${describePaths(maybeWork)})`);
    }
    // (A review checkout is a read-only view of someone else's PR: nothing the user wrote lives there.)
    const force = facts.status === 'untracked-only';

    if (facts.kind === 'review') {
        if (facts.headElsewhere !== 'yes') return keep('its commit is not reachable from any other ref');
        return { remove: true, kind: 'review', force, deleteBranch: false, clearChats: false, reason: `review checkout idle ${days(idle).replace(' ago', '')}` };
    }

    // An owned, non-review worktree.
    const owned = facts.claimedBy.length > 0;
    if (!facts.branch) {
        if (owned) return keep('a chat still has it open');
        if (facts.headElsewhere !== 'yes') return keep('detached, and its commit is not reachable from any other ref');
        return { remove: true, kind: 'detached', force, deleteBranch: false, clearChats: false, reason: 'detached checkout, commit is on another ref' };
    }
    if (facts.inBase === 'unknown' || facts.inBase === 'unchecked') return keep(`could not compare ${facts.branch} with the base branch`);
    if (facts.inBase === 'no') return keep(`${facts.branch} has work that is not in ${facts.base ?? 'the base branch'}`);
    const into = facts.base ?? 'the base branch';
    if (owned) {
        if (!facts.claimedIdleOk) return keep('a chat that owns it was active recently');
        // Only the FOLDER goes: the branch and the chat survive, and "Resume worktree" re-creates it.
        return { remove: true, kind: 'chat', force, deleteBranch: false, clearChats: true, reason: `already merged into ${into}; idle ${days(idle).replace(' ago', '')}` };
    }
    return {
        remove: true,
        kind: 'chat',
        force,
        deleteBranch: facts.branch.startsWith('chatoss/'),
        clearChats: false,
        reason: `already merged into ${into}; no chat owns it`,
    };
}

// ── gather + plan ────────────────────────────────────────────────────────────

const sameProject = (chatRoot: string | null, mainRoot: string): boolean => {
    if (!chatRoot) return false;
    const resolved = resolveProjectRoot(chatRoot) ?? chatRoot;
    return samePath(resolved, mainRoot) || samePath(chatRoot, mainRoot);
};

/** The chats that matter for one repo: those opened in it, or whose worktree sits under its `.chatoss/worktrees`. */
const relevantChats = (chats: readonly JanitorChat[], mainRoot: string): JanitorChat[] => {
    const ownedRoot = ownedWorktreesRoot(mainRoot);
    return chats.filter((chat) => sameProject(chat.projectRoot, mainRoot) || (chat.worktreePath && isPathInside(chat.worktreePath, ownedRoot)));
};

/** The chats that OWN a worktree: they point at its folder, or at its branch within the same project. */
const claimantsOf = (wt: { path: string; branch: string | null }, chats: readonly JanitorChat[], mainRoot: string): JanitorChat[] =>
    chats.filter(
        (chat) =>
            (chat.worktreePath && samePath(chat.worktreePath, wt.path)) ||
            (wt.branch && sameProject(chat.projectRoot, mainRoot) && (chat.worktreeBranch === wt.branch || chat.lastWorktreeBranch === wt.branch)),
    );

/** `refs/heads/<branch>`'s tip sha, or null. */
async function branchTip(run: Runner, cwd: string, branch: string): Promise<string | null> {
    if (!isSafeRef(branch)) return null;
    const result = await run(`rev-parse --verify --quiet refs/heads/${branch}`, cwd);
    const sha = result?.exit_code === 0 ? firstLine(result.stdout) : '';
    return SHA_RE.test(sha) ? sha : null;
}

/**
 * `chatoss/…` branches whose tip is an ancestor of a base branch → the base it is merged into. One git call per base.
 * (A SQUASH-merged orphan is not found this way and simply stays: a branch ref costs nothing, a wrong delete costs work.)
 */
async function mergedBranchSet(run: Runner, cwd: string, bases: readonly string[]): Promise<Map<string, string>> {
    const out = new Map<string, string>();
    for (const target of bases) {
        const result = await run(`for-each-ref --merged ${target} "--format=%(refname:short)" refs/heads/chatoss/`, cwd);
        if (!result || result.exit_code !== 0) continue;
        for (const line of result.stdout.split(LINE_BREAK)) {
            const name = line.trim();
            if (name && !out.has(name)) out.set(name, target);
        }
    }
    return out;
}

/** Registered worktrees (any kind) inside `path`'s folder that are NOT in `going`. */
const nestedStaying = (path: string, all: readonly { path: string }[], going: ReadonlySet<string>): string[] =>
    all.filter((other) => !samePath(other.path, path) && isPathInside(other.path, path) && !going.has(pathKey(other.path))).map((other) => other.path);

/**
 * 🔴 A worktree is never removed while another registered worktree sits INSIDE its folder and is staying. `git
 * worktree remove` deletes the folder recursively, and `.chatoss/` is excluded in the repo's shared info/exclude, so git
 * sees the parent as clean and takes the nested worktree's uncommitted work with it. Demoting a removal to "kept" can in
 * turn block ITS parent, so repeat until nothing changes.
 */
function keepParentsOfStayingWorktrees(plan: JanitorPlan, all: readonly { path: string }[]): void {
    for (;;) {
        const going = new Set(plan.removals.map((removal) => pathKey(removal.path)));
        const index = plan.removals.findIndex((removal) => nestedStaying(removal.path, all, going).length > 0);
        if (index === -1) return;
        const [removal] = plan.removals.splice(index, 1);
        const blocker = nestedStaying(removal.path, all, going)[0];
        plan.kept.push({ path: removal.path, name: removal.name, branch: removal.branch, reason: `${baseName(blocker)} is inside it and is staying` });
    }
}

/** Run `task` over `items` with at most `limit` in flight; result order matches input order. */
async function mapLimited<T, R>(items: readonly T[], limit: number, task: (item: T) => Promise<R>): Promise<R[]> {
    const out = new Array<R>(items.length);
    let next = 0;
    const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
        while (next < items.length) {
            const index = next++;
            out[index] = await task(items[index]);
        }
    });
    await Promise.all(workers);
    return out;
}

/**
 * The one folder ChatOSS owns: `<main checkout>/.chatoss/worktrees`. The janitor removes nothing outside it, and
 * the Worktrees page labels everything outside it "outside ChatOSS" — both read THIS function, so what the page
 * calls foreign and what the janitor refuses to touch can never disagree.
 */
export const ownedWorktreesRoot = (mainPath: string): string => `${toPosix(mainPath).replace(/\/+$/, '')}/.chatoss/worktrees`;

/** Is `path` a folder UNDER ChatOSS's worktrees folder? The folder itself is not a worktree of ours (it holds them). */
export const isOwnedWorktreePath = (path: string, mainPath: string): boolean => {
    const root = ownedWorktreesRoot(mainPath);
    return isPathInside(path, root) && pathKey(path) !== pathKey(root);
};

/** Build the plan: what would be removed or deleted, and why everything else stays. Reads only. */
export async function planJanitor(input: JanitorInput, ports: JanitorPorts): Promise<JanitorPlan> {
    const run = makeRunner(ports);
    const now = ports.now();
    const policy = input.mode === 'manual' ? MANUAL_POLICY : AUTO_POLICY;
    const all = await ports.listWorktrees(input.root);
    const main = all.find((wt) => wt.isMain);
    const plan: JanitorPlan = { mainRoot: main?.path ?? input.root, mode: input.mode ?? 'auto', removals: [], branchDeletions: [], kept: [], keptBranches: [], foreign: [], uninspected: 0 };
    if (!main) return plan;
    const branches = await ports.listBranches(main.path).catch(() => [] as string[]);
    const currentBranch = main.branch;
    const bases = await resolveBases(run, main.path, currentBranch, branches);
    const treeCache = new Map<string, Promise<string | null>>();
    const baseCtx: BaseContext = {
        cwd: main.path,
        bases,
        run,
        treeOf: (base) => {
            let cached = treeCache.get(base);
            if (!cached) {
                cached = run(`rev-parse ${base}:`, main.path).then((r) => (r?.exit_code === 0 && SHA_RE.test(firstLine(r.stdout)) ? firstLine(r.stdout) : null));
                treeCache.set(base, cached);
            }
            return cached;
        },
    };

    const chats = relevantChats(input.chats, main.path);
    const activeKeys = new Set((input.activePaths ?? []).map(pathKey));

    // Sort the review checkouts by recency first, so each knows its rank.
    interface Candidate {
        wt: JanitorWorktree;
        kind: WorktreeKind;
        prNumber: number | null;
        claimedBy: JanitorChat[];
        lastUsedMs: number | null;
    }
    const candidates: Candidate[] = [];
    for (const wt of all) {
        if (wt.isMain) continue;
        const name = baseName(wt.path);
        if (!isOwnedWorktreePath(wt.path, main.path)) {
            plan.foreign.push({ path: wt.path, name, branch: wt.branch });
            continue;
        }
        const review = parseReviewCheckoutPath(wt.path);
        const claimedBy = claimantsOf(wt, chats, main.path);
        const lease = review ? leaseFor(input.leases, wt.path) : null;
        const stamps = [wt.mtimeMs ?? null, lease?.at ?? null, ...claimedBy.map((chat) => chat.updatedAt)].filter((n): n is number => typeof n === 'number' && Number.isFinite(n) && n > 0);
        candidates.push({ wt, kind: review ? 'review' : 'owned', prNumber: review?.number ?? null, claimedBy, lastUsedMs: stamps.length ? Math.max(...stamps) : null });
    }
    const reviewOrder = candidates
        .filter((c) => c.kind === 'review')
        .sort((a, b) => (b.lastUsedMs ?? 0) - (a.lastUsedMs ?? 0))
        .map((c) => pathKey(c.wt.path));

    // Oldest-idle first, and never more than MAX_INSPECTED: the slow part is git, not the policy.
    const ordered = [...candidates].sort((a, b) => (a.lastUsedMs ?? 0) - (b.lastUsedMs ?? 0)).slice(0, JANITOR.MAX_INSPECTED);
    plan.uninspected = candidates.length - ordered.length;

    const inspected = await mapLimited(ordered, 3, async (c): Promise<{ c: Candidate; facts: WorktreeFacts }> => {
        const reviewRank = c.kind === 'review' ? reviewOrder.indexOf(pathKey(c.wt.path)) : null;
        const claimedIdleOk = c.claimedBy.every((chat) => now - chat.updatedAt >= policy.claimedIdleMs);
        const facts: WorktreeFacts = {
            path: c.wt.path,
            branch: c.wt.branch,
            kind: c.kind,
            prNumber: c.prNumber,
            lastUsedMs: c.lastUsedMs,
            claimedBy: c.claimedBy.map((chat) => chat.id),
            claimedIdleOk,
            active: activeKeys.has(pathKey(c.wt.path)),
            status: 'unchecked',
            untracked: [],
            inBase: 'unchecked',
            headElsewhere: 'unchecked',
            reviewRank,
            base: bases[0] ?? null,
        };
        // Zero git calls for anything plainly still in use.
        if (facts.active || facts.lastUsedMs === null || now - facts.lastUsedMs < minIdleMs(facts, policy)) return { c, facts };
        // Pin first, judge second: the verdict below is about the commit these shas name, and apply refuses if HEAD moved.
        const head = await run('rev-parse HEAD', c.wt.path);
        const headSha = head?.exit_code === 0 ? firstLine(head.stdout) : '';
        facts.headSha = SHA_RE.test(headSha) ? headSha : null;
        if (c.wt.branch) facts.branchTip = await branchTip(run, main.path, c.wt.branch);
        const read = await readStatus(run, c.wt.path);
        facts.status = read.kind;
        facts.untracked = read.untracked;
        if (facts.status === 'unknown' || facts.status === 'tracked-changes') return { c, facts };
        if (c.kind === 'review' || !c.wt.branch) {
            facts.headElsewhere = facts.headSha ? await containedElsewhere(run, main.path, facts.headSha) : 'unknown';
        } else {
            facts.inBase = await contentInBase(baseCtx, c.wt.branch);
        }
        return { c, facts };
    });

    // Remove the deepest paths first: a nested worktree goes before the one that contains it.
    const decided = inspected
        .map(({ c, facts }) => ({ c, facts, decision: decide(facts, now, policy) }))
        .sort((a, b) => toPosix(b.c.wt.path).length - toPosix(a.c.wt.path).length);
    for (const { c, facts, decision } of decided) {
        const name = baseName(c.wt.path);
        if (!decision.remove) {
            plan.kept.push({ path: c.wt.path, name, branch: c.wt.branch, reason: decision.reason });
            continue;
        }
        // The stray branch a review checkout leaves behind goes with it. It is named after the
        // FOLDER — `pr-<n>-review`, or a parallel lane's `pr-<n>-review-<conversation>` (deriving
        // it from the PR number alone missed every lane's branch).
        const stray = c.kind === 'review' ? reviewCheckoutBranch(name) : null;
        plan.removals.push({
            path: c.wt.path,
            name,
            branch: c.wt.branch,
            kind: decision.kind,
            force: decision.force,
            deleteBranch: decision.deleteBranch ? c.wt.branch : stray && branches.includes(stray) ? stray : null,
            branchTip: facts.branchTip ?? null,
            headSha: facts.headSha ?? null,
            clearChatIds: decision.clearChats ? c.claimedBy.map((chat) => chat.id) : [],
            reason: decision.reason,
        });
    }

    // A worktree that contains another one which is staying is not removed (see keepParentsOfStayingWorktrees).
    keepParentsOfStayingWorktrees(plan, all);

    // Branches with no folder and no chat — the documented orphan sweep, now matching chats by real path equality.
    // 🔴 It used to delete every such branch outright, including one that held the ONLY copy of some commits (a chat
    // deleted after "leave worktree" keeps its branch "so the work is preserved"; a chat whose project path is spelled
    // differently looks unclaimed). A branch now goes only when its tip is merged into a base or reachable from
    // another ref — otherwise it stays, and the report says so.
    const checkedOut = new Set(all.map((wt) => wt.branch).filter((b): b is string => Boolean(b)));
    const claimedBranches = new Set<string>();
    for (const chat of chats) {
        if (chat.worktreeBranch) claimedBranches.add(chat.worktreeBranch);
        if (chat.lastWorktreeBranch) claimedBranches.add(chat.lastWorktreeBranch);
    }
    const retiring = new Set(plan.removals.map((r) => r.deleteBranch).filter((b): b is string => Boolean(b)));
    const orphans = branches.filter((branch) => branch.startsWith('chatoss/') && isSafeRef(branch) && !checkedOut.has(branch) && !claimedBranches.has(branch) && !retiring.has(branch));
    if (orphans.length > 0) {
        const mergedInto = await mergedBranchSet(run, main.path, bases);
        const tips = await mapLimited(orphans.slice(0, JANITOR.MAX_ORPHAN_BRANCHES), 3, async (branch) => ({ branch, tip: await branchTip(run, main.path, branch) }));
        // 🔴 One at a time, and never counting a ref this same pass is about to delete: two branches at one tip would each
        // see the OTHER as "another ref", both would go, and the commit would be on no ref at all. The branches that leave
        // with a worktree count as going too. (A branch merged into a base is safe in its own right: its tip is in the base.)
        const going = new Set<string>(plan.removals.map((r) => r.deleteBranch).filter((b): b is string => Boolean(b)).map((b) => `refs/heads/${b}`));
        for (const { branch, tip } of tips) {
            if (!tip) continue; // gone, or unreadable: nothing to decide
            const into = mergedInto.get(branch);
            if (into) {
                plan.branchDeletions.push({ branch, tip, basis: 'merged', reason: `already merged into ${into}; no worktree folder and no chat uses it` });
                going.add(`refs/heads/${branch}`);
            } else if ((await containedElsewhere(run, main.path, tip, [`refs/heads/${branch}`, ...going])) === 'yes') {
                plan.branchDeletions.push({ branch, tip, basis: 'elsewhere', reason: 'its commits are also on another branch or the remote; no worktree folder and no chat uses it' });
                going.add(`refs/heads/${branch}`);
            } else {
                plan.keptBranches.push({ branch, reason: 'holds commits that are on no other branch' });
            }
        }
    }
    return plan;
}

// ── apply ────────────────────────────────────────────────────────────────────

/** Carry out a plan. Every step is individually guarded: one refusal never stops the rest. */
export async function applyJanitorPlan(plan: JanitorPlan, ports: JanitorPorts): Promise<JanitorReport> {
    const run = makeRunner(ports);
    const policy = plan.mode === 'manual' ? MANUAL_POLICY : AUTO_POLICY;
    const report: JanitorReport = {
        root: plan.mainRoot,
        at: ports.now(),
        removed: [],
        deletedBranches: [],
        kept: [...plan.kept],
        keptBranches: [...plan.keptBranches],
        foreignCount: plan.foreign.length,
        clearedChatIds: [],
        errors: [],
    };
    const tipOf = (branch: string): Promise<string | null> => branchTip(run, plan.mainRoot, branch);
    const deleteBranch = async (branch: string, reason: string, requireElsewhere: boolean, plannedTip: string | null): Promise<void> => {
        const sha = await tipOf(branch);
        // The plan is minutes old: a branch that gained a commit since then holds work the verdict never saw.
        if (plannedTip && sha !== plannedTip) {
            report.keptBranches.push({ branch, reason: 'it changed after the plan was made — branch kept' });
            return;
        }
        if (requireElsewhere) {
            // Never delete the only ref to a commit: the stray review branch goes only if something else reaches its tip.
            if (!sha || (await containedElsewhere(run, plan.mainRoot, sha, `refs/heads/${branch}`)) !== 'yes') {
                report.keptBranches.push({ branch, reason: 'its commits are on no other ref — branch kept' });
                return;
            }
        }
        try {
            await ports.serialize(() => ports.deleteBranch(branch, plan.mainRoot));
            report.deletedBranches.push({ branch, sha, reason });
        } catch (err) {
            report.errors.push(`could not delete branch ${branch}: ${err instanceof Error ? err.message : String(err)}`);
        }
    };

    // 🔴 THE PLAN IS MINUTES OLD (the dialog sat open; the background sweep waited on a queue). Everything the verdict
    // rested on is checked again here, immediately before acting, and anything that moved is KEPT, not removed.
    const live = ports.live ? ports.live() : undefined; // undefined = no live re-check wired (tests); null = cannot say
    const registered = await ports.listWorktrees(plan.mainRoot).catch(() => null);
    const planned = new Set(plan.removals.map((removal) => pathKey(removal.path)));
    const notRemoved = new Set<string>(); // a removal that did not happen: whatever is nested in it must stay too

    for (const removal of plan.removals) {
        const keep = (reason: string): void => {
            notRemoved.add(pathKey(removal.path));
            report.kept.push({ path: removal.path, name: removal.name, branch: removal.branch, reason });
        };
        if (live === null) {
            keep('could not tell which chats are using it — left alone');
            continue;
        }
        if (!registered) {
            keep('could not list the repo\'s worktrees — left alone');
            continue;
        }
        // A plan is only data. Whatever built it, apply removes nothing but a worktree ChatOSS made (under
        // .chatoss/worktrees) that git still lists — never the main checkout, never another tool's, never a stray folder.
        const listed = registered.find((other) => samePath(other.path, removal.path));
        if (!listed || listed.isMain || !isOwnedWorktreePath(removal.path, plan.mainRoot)) {
            keep(listed ? 'it is not a worktree ChatOSS made — left alone' : 'git does not list it as a worktree — left alone');
            continue;
        }
        // A worktree nested inside this one that is not going (or whose own removal just failed): git would delete it with us.
        const nested = registered.find(
            (other) => !samePath(other.path, removal.path) && isPathInside(other.path, removal.path) && (!planned.has(pathKey(other.path)) || notRemoved.has(pathKey(other.path))),
        );
        if (nested) {
            keep(`${baseName(nested.path)} is inside it and is staying`);
            continue;
        }
        if (live) {
            if (live.activePaths.some((path) => samePath(path, removal.path))) {
                keep('it became active while the list was open — left alone');
                continue;
            }
            const owners = claimantsOf({ path: removal.path, branch: removal.branch }, relevantChats(live.chats, plan.mainRoot), plan.mainRoot);
            const now = ports.now();
            const ownerIds = owners.map((chat) => chat.id).sort().join('\n');
            if (ownerIds !== [...removal.clearChatIds].sort().join('\n') || owners.some((chat) => now - chat.updatedAt < policy.claimedIdleMs)) {
                keep('a chat started using it while the list was open — left alone');
                continue;
            }
        }
        if (removal.branch) {
            if (!removal.branchTip || (await tipOf(removal.branch)) !== removal.branchTip) {
                keep('its branch changed after the plan was made — left alone');
                continue;
            }
        }
        // The worktree must still be on the commit the plan judged. A detached or review checkout has no branch to pin, and a
        // commit made in ANY worktree after the plan leaves its tree clean — only HEAD shows it.
        const head = await run('rev-parse HEAD', removal.path);
        const headSha = head?.exit_code === 0 ? firstLine(head.stdout) : '';
        if (!removal.headSha || headSha !== removal.headSha) {
            keep('its commit changed after the plan was made — left alone');
            continue;
        }
        if (removal.kind === 'review' || removal.kind === 'detached') {
            // "This commit is on another ref" was the whole case for removing it, and that ref may have been deleted since.
            if ((await containedElsewhere(run, plan.mainRoot, headSha)) !== 'yes') {
                keep('its commit is no longer on any other ref — left alone');
                continue;
            }
        }
        // Status, for EVERY removal: tracked edits, or a new file that is not plainly build output, appeared since the plan.
        const status = await readStatus(run, removal.path);
        if (status.kind === 'tracked-changes' || status.kind === 'unknown') {
            keep('changed while cleaning up — left alone');
            continue;
        }
        let force = false;
        if (status.kind === 'untracked-only') {
            const disposable = removal.kind === 'review' || (status.untracked.length > 0 && status.untracked.every(isDisposableUntracked));
            if (!disposable) {
                keep('it has untracked files that may be your work — left alone');
                continue;
            }
            if (!removal.force) {
                // The plan saw a clean tree; whatever appeared since is not something the plan's verdict covered.
                keep('new files appeared after the plan was made — left alone');
                continue;
            }
            force = true;
        }
        const bytes = ports.sizeOf ? await ports.sizeOf(removal.path).catch(() => null) : null;
        try {
            await ports.serialize(() => ports.removeWorktree(removal.path, force, plan.mainRoot));
        } catch (err) {
            const message = err instanceof Error ? err.message : String(err);
            keep(`git would not remove it (${message.replace(/^[A-Z_]+:\s*/, '').slice(0, 120)})`);
            continue;
        }
        report.removed.push({ path: removal.path, name: removal.name, branch: removal.branch, kind: removal.kind, reason: removal.reason, bytes });
        report.clearedChatIds.push(...removal.clearChatIds);
        if (removal.deleteBranch) await deleteBranch(removal.deleteBranch, removal.reason, removal.kind === 'review', removal.deleteBranch === removal.branch ? removal.branchTip : null);
    }
    for (const orphan of plan.branchDeletions) {
        // A chat that started using the branch since the plan keeps it (git itself refuses a branch checked out somewhere).
        if (live && relevantChats(live.chats, plan.mainRoot).some((chat) => chat.worktreeBranch === orphan.branch || chat.lastWorktreeBranch === orphan.branch)) {
            report.keptBranches.push({ branch: orphan.branch, reason: 'a chat started using it while the list was open — branch kept' });
            continue;
        }
        // 'elsewhere' is asked again NOW: the other ref that held its tip may be a branch deleted a moment ago in this very loop.
        await deleteBranch(orphan.branch, orphan.reason, orphan.basis === 'elsewhere', orphan.tip);
    }
    // No `git worktree prune`: it also drops the registration of ANY worktree whose folder is missing right now — a
    // user's worktree on an unmounted drive included — and `git worktree remove` already deregisters what it removed.
    return report;
}

/** Plan and apply in one go (the background sweep). */
export async function runJanitor(input: JanitorInput, ports: JanitorPorts): Promise<JanitorReport> {
    return applyJanitorPlan(await planJanitor(input, ports), ports);
}

/** "removed 3 worktrees (2.1 GB), deleted 2 leftover branches" — the one phrase for a live report and a stored run. */
export function summarizeCounts(removed: number, freedBytes: number, deletedBranches: number): string {
    const parts: string[] = [];
    if (removed > 0) parts.push(`removed ${removed} worktree${removed === 1 ? '' : 's'}${freedBytes > 0 ? ` (${formatBytes(freedBytes)})` : ''}`);
    if (deletedBranches > 0) parts.push(`deleted ${deletedBranches} leftover branch${deletedBranches === 1 ? '' : 'es'}`);
    return parts.length ? parts.join(', ') : 'nothing to clean up';
}

/** One sentence for the UI. */
export function summarizeReport(report: JanitorReport): string {
    return summarizeCounts(
        report.removed.length,
        report.removed.reduce((sum, r) => sum + (r.bytes ?? 0), 0),
        report.deletedBranches.length,
    );
}

/** 1536 → "1.5 KB". Shared by the report line and the Worktrees page. */
export function formatBytes(bytes: number): string {
    if (!Number.isFinite(bytes) || bytes < 0) return '—';
    const units = ['B', 'KB', 'MB', 'GB', 'TB'];
    let value = bytes;
    let unit = 0;
    while (value >= 1024 && unit < units.length - 1) {
        value /= 1024;
        unit += 1;
    }
    return `${unit === 0 || value >= 100 ? Math.round(value) : value.toFixed(1)} ${units[unit]}`;
}
