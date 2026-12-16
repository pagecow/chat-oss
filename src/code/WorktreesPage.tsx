/* ──────────────────────────────────────────────────────────────────────────
 * WorktreesPage — a branch/worktree management screen for the Code + Create
 * apps. Reached from the sidebar's "Open folder…" → "Worktrees" option.
 *
 * Design (GitHub-branches-screen inspired):
 *   • A left column lists your projects (recent projects); the open one is
 *     selected and highlighted.
 *   • The right column lists EVERY worktree on the selected project except the
 *     main checkout, grouped by who made it: your own branch worktrees, the
 *     detached PR-review checkouts ChatOSS makes, other detached worktrees, and
 *     "Outside ChatOSS" (Claude Code / Cursor / … — shown, never auto-removed).
 *     Each row shows its folder, state (clean / uncommitted changes / ahead-
 *     behind), the owning chat, how much DISK it uses, and actions: Open, Merge,
 *     Delete.
 *   • A disk summary above the list says what the worktrees and tmp/scratch
 *     hold and what the last automatic cleanup did. "Clean up…" runs the
 *     worktree janitor (worktreeJanitor.ts) in its manual mode and shows the
 *     EXACT list before anything is removed; "Clear old scratch…" does the same
 *     for tmp/scratch.
 *   • Orphan branches (no folder) are not rows — the janitor sweeps those, and
 *     the cleanup dialog lists any it would delete.
 * ────────────────────────────────────────────────────────────────────────── */
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { DiffEditor } from '@monaco-editor/react';
import { getLanguage } from '../components/CodeEditor';
import {
    type DesktopPlatform,
    detectPlatform,
    execCommand,
    gitDeleteBranch,
    gitListWorktrees,
    gitMergeBranch,
    gitWorktreeCommit,
    gitWorktreeRemove,
    hasDesktopBridge,
    pathSizes,
    scratchPrune,
    type ScratchPruneResult,
    type WorktreeInfo,
} from '../lib/desktop';
import { cachedGitListBranches, invalidateGitBranches } from '../lib/gitCache';
import type { CodeChatEngine } from './useChat';
import { queueWorktreeGit } from './useWorktreeOps';
import type { CodeConversation } from './types';
import { worktreeNameOf } from './types';
import { pathKey, samePath, toWindowsSep } from '../lib/paths';
import { resolveProjectRoot } from './codeTurnHelpers';
import { lastScratchRun, scratchDirPath } from './scratchpad';
import { formatBytes, isSafeRef, type JanitorPlan } from './worktreeJanitor';
import { applyManualJanitor, clearChatWorktrees, lastJanitorRun, planManualJanitor, snapshotChatSources } from './worktreeJanitorApp';
import { classifyWorktree, describeCleanupResult, describeNothingToClean, formatSize, formatTotal, groupRows, mainPathOf, sortRows, sumSizes, type SizeEntry } from './worktreeRows';
import { CleanupDialog, DiskSummary, ScratchDialog } from './WorktreeCleanup';
import './WorktreesPage.css';

// Track the app's light/dark choice (set as data-theme on <html>) and map it to a
// Monaco theme, reactively — mirrors useMonacoTheme in WorkArea.tsx so the diff
// panel follows a theme switch without importing the WorkArea-internal hook.
type MonacoTheme = 'vs' | 'vs-dark';
function useMonacoTheme(): MonacoTheme {
    const read = (): MonacoTheme =>
        document.documentElement.getAttribute('data-theme') === 'dark' ? 'vs-dark' : 'vs';
    const [theme, setTheme] = useState<MonacoTheme>(read);
    useEffect(() => {
        const observer = new MutationObserver(() => setTheme(read()));
        observer.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
        return () => observer.disconnect();
    }, []);
    return theme;
}

interface WorktreesPageProps {
    engine: CodeChatEngine;
    /** Recent project roots (absolute paths). The first should be the open one. */
    recentProjects: string[];
    /** The currently-open project root, or null. */
    projectRoot: string | null;
    /** Leave the Worktrees page and return to the chat. */
    onClose: () => void;
}

// Per-worktree state gathered from git (clean/dirty, commits ahead/behind base).
interface WorktreeState {
    dirty: boolean;
    ahead: number;
    behind: number;
    /** Uncommitted file count (working-tree changes), for the "N changes" chip. */
    changedFiles: number;
}

const baseName = (path: string): string => path.split(/[\\/]/).filter(Boolean).pop() ?? path;

/** Folders measured per bridge call. A big worktree takes seconds to walk, so sizes arrive a few at a time. */
const SIZE_BATCH = 3;

/** localStorage can be absent or throw (private mode); the "last cleanup" lines just do not show then. */
const safeStorage = (): Storage | null => {
    try {
        return typeof localStorage === 'undefined' ? null : localStorage;
    } catch {
        return null;
    }
};

// Heuristic binary-content check. git show / cat decode bytes lossily to a JS
// string; real text rarely contains NUL bytes, and git itself marks a blob
// binary when ~30% of sampled bytes are NUL. A single NUL (almost never in
// valid source) is enough to stop Monaco rendering megabytes of replacement
// characters as a "diff".
const looksBinary = (s: string): boolean => s.includes('\0');

// Shell-escape one path for a POSIX sh -c argument so git show / cat receive
// the literal filename regardless of spaces, dollar signs, backticks, or
// quotes. The desktop bridge runs "sh -c <command>", so the command string is
// parsed by the shell; wrapping the path in SINGLE quotes (and escaping an
// embedded single quote as the close-quote/escaped-quote/open-quote sequence)
// makes it a literal with no variable or command expansion. The previous code
// used JSON.stringify (double quotes), but the shell still expands $VAR and
// command substitutions inside double quotes, so a path like "foo$bar.js"
// resolved to "foo.js" or empty and BOTH diff sides came up blank.
const shellQuote = (p: string): string => "'" + p.replace(/'/g, "'\\''") + "'";

// Shell-escape a path for the current platform's shell. On Unix (sh -c) we
// use single quotes (no $VAR expansion); on Windows (cmd /C) we use double
// quotes (cmd doesn't strip single quotes — they'd be passed literally to
// git/cat, breaking the command).
const shellQuoteForPlatform = (p: string, platform: DesktopPlatform): string => {
    if (platform === 'windows') {
        // cmd /C: double-quote the path, escape embedded double quotes by
        // doubling them (cmd convention: "" inside a ""-string → literal ").
        return '"' + p.replace(/"/g, '""') + '"';
    }
    return shellQuote(p);
};

// Check whether a directory exists on disk via the shell. Returns true when
// the path is a real directory, false when it's gone or inaccessible.
const checkPathExists = async (path: string, platform: DesktopPlatform): Promise<boolean> => {
    try {
        if (!hasDesktopBridge()) return false;
        // Windows: the `\nul` directory-probe suffix must live INSIDE the quoted
        // token (outside, cmd's tokenizer can re-split a spaced path), and `if
        // exist` is a cmd builtin that wants backslashes even when git reported
        // the path with forward slashes.
        const cmd = platform === 'windows'
            ? `if exist ${shellQuoteForPlatform(toWindowsSep(path) + '\\nul', platform)} (echo 1) else (echo 0)`
            : `test -d ${shellQuote(path)} && echo 1 || echo 0`;
        const result = await execCommand(cmd);
        return result.exit_code === 0 && result.stdout.trim() === '1';
    } catch {
        return false;
    }
};

// A small inline spinner.
const Spinner: React.FC = () => (
    <span className="wt-spinner" aria-hidden="true" />
);

const WorktreesPage: React.FC<WorktreesPageProps> = ({
    engine,
    recentProjects,
    projectRoot,
    onClose,
}) => {
    // The selected project defaults to the open one; the user can pick another in
    // the left column to inspect it without switching the actual open project.
    const [selected, setSelected] = useState<string | null>(projectRoot);
    const [worktrees, setWorktrees] = useState<WorktreeInfo[]>([]);
    const [currentBranch, setCurrentBranch] = useState<string | null>(null);
    const [states, setStates] = useState<Record<string, WorktreeState>>({});
    const [loading, setLoading] = useState(false);
    const [busyPath, setBusyPath] = useState<string | null>(null);
    const [confirm, setConfirm] = useState<
        // `outside` = the tool that made it, when it is NOT a ChatOSS worktree (the dialog says so).
        | { kind: 'delete'; path: string; branch: string | null; name: string; outside?: string }
        | { kind: 'merge'; path: string; branch: string; base: string | null; name: string }
        | null
    >(null);
    const [error, setError] = useState<string | null>(null);
    const [notice, setNotice] = useState<string | null>(null);
    const refreshKey = useRef(0);

    // ── Disk use ───────────────────────────────────────────────────────────
    // Sizes stream in after the list loads (walking a big worktree is slow): a row shows its size chip only
    // once it is known, and the summary says "measuring…" until then.
    const [sizes, setSizes] = useState<Record<string, SizeEntry>>({});
    const sizeRun = useRef(0);
    // tmp/scratch: undefined = still measuring, null = no such folder.
    const [scratch, setScratch] = useState<SizeEntry | null | undefined>(undefined);
    // The two confirmations: what "Clean up…" would remove, and what "Clear old scratch…" would delete.
    const [cleanupPlan, setCleanupPlan] = useState<JanitorPlan | null>(null);
    const [scratchPreview, setScratchPreview] = useState<ScratchPruneResult | null>(null);
    // The "last cleanup" lines read localStorage, which is not reactive — bump this to re-read after a run.
    const [runStamp, setRunStamp] = useState(0);

    // ── Diff panel state ──────────────────────────────────────────────────
    // A "Diff" button appears on a dirty worktree row; clicking it opens an
    // inline panel (overlaid on the right side of the page) listing the changed
    // files. Selecting a file shows a read-only Monaco DiffEditor (original =
    // git show HEAD:<file>, modified = the working-tree file content).
    const monacoTheme = useMonacoTheme();
    const [diffPath, setDiffPath] = useState<string | null>(null);
    // The changed-file list for the open diff's worktree (paths relative to the
    // worktree root), plus the currently-selected file's original/modified text.
    const [diffFiles, setDiffFiles] = useState<string[]>([]);
    const [diffFile, setDiffFile] = useState<string | null>(null);
    const [diffOriginal, setDiffOriginal] = useState<string>('');
    const [diffModified, setDiffModified] = useState<string>('');
    const [diffLoading, setDiffLoading] = useState(false);
    const [diffError, setDiffError] = useState<string | null>(null);
    // True when the selected file is binary — the DiffEditor cannot render it
    // sensibly, so the viewer shows a "Binary file" notice instead of garbage.
    const [diffBinary, setDiffBinary] = useState(false);

    // The worktree row currently showing its diff panel (so the header can show
    // which folder is being inspected). Derived from diffPath.
    const diffOpen = diffPath !== null;

    // Close the diff panel and clear its per-file state.
    const closeDiff = useCallback(() => {
        setDiffPath(null);
        setDiffFiles([]);
        setDiffFile(null);
        setDiffOriginal('');
        setDiffModified('');
        setDiffError(null);
        setDiffBinary(false);
        setDiffLoading(false);
    }, []);

    // Keep `selected` in sync with the open project when it changes externally.
    useEffect(() => {
        if (projectRoot) setSelected(projectRoot);
    }, [projectRoot]);

    // 🔴 Render-boundary debug log for the diff feature. The data-flow
    // (execCommand → .stdout → setDiffOriginal/Modified) has been hardened by
    // prior fixes and looks correct, yet the editor still renders blank — so
    // the failure is at RENDER time, not data time. This logs the exact state
    // the DiffEditor sees on every render so the dev console (View → Toggle
    // Developer Tools) shows whether content actually reached the props or
    // whether Monaco laid out at 0 height (the real root cause — see below).
    // eslint-disable-next-line no-console
    useEffect(() => {
        if (!diffFile) return;
        // eslint-disable-next-line no-console
        console.log('[wt-diff] RENDER', {
            diffFile,
            diffLoading,
            diffBinary,
            diffError,
            originalLen: diffOriginal.length,
            modifiedLen: diffModified.length,
            originalPreview: diffOriginal.slice(0, 60),
            modifiedPreview: diffModified.slice(0, 60),
        });
    }, [diffFile, diffLoading, diffBinary, diffError, diffOriginal, diffModified]);

    // The owning chat for each worktree (by worktreePath) — so the page can show
    // "used by <chat title>" and, after a merge/delete, clear that chat's state.
    const conversations = engine.conversations;
    // Keys are pathKey-normalized: stored worktreePaths are backslashed on
    // Windows while `git worktree list` reports forward slashes — a raw-string
    // Map missed every lookup there, so no worktree ever showed its owning chat
    // (and prune treated all of them as unowned).
    const chatByWorktreePath = useMemo(() => {
        const map = new Map<string, CodeConversation>();
        for (const c of conversations) {
            if (c.worktreePath) map.set(pathKey(c.worktreePath), c);
        }
        return map;
    }, [conversations]);

    // Measure the scratch folder and then the worktrees, a few at a time. The newest run wins: a reload or a
    // project switch bumps `sizeRun`, so every older batch discards itself instead of writing the sizes of
    // folders that are no longer on screen. A failed batch is recorded as "unreadable" (no chip), never left
    // looking like it is still being measured.
    const measureSizes = useCallback(async (root: string, paths: string[]) => {
        const run = ++sizeRun.current;
        setSizes({});
        setScratch(undefined);
        try {
            const [first] = await pathSizes([scratchDirPath(root)]);
            if (run !== sizeRun.current) return;
            setScratch(first && first.bytes !== null ? { bytes: first.bytes, truncated: first.truncated } : null);
        } catch {
            if (run === sizeRun.current) setScratch(null);
        }
        for (let i = 0; i < paths.length; i += SIZE_BATCH) {
            if (run !== sizeRun.current) return;
            const batch = paths.slice(i, i + SIZE_BATCH);
            let results: Awaited<ReturnType<typeof pathSizes>> = [];
            try {
                results = await pathSizes(batch);
            } catch {
                /* sizes are decoration — the batch is recorded as unreadable below */
            }
            if (run !== sizeRun.current) return;
            setSizes((prev) => {
                const next = { ...prev };
                batch.forEach((path, index) => {
                    const result = results[index];
                    next[pathKey(path)] = { bytes: result?.bytes ?? null, truncated: Boolean(result?.truncated) };
                });
                return next;
            });
        }
    }, []);

    // Load worktrees + branches + per-worktree state for the selected project.
    const load = useCallback(async (root: string) => {
        if (!hasDesktopBridge()) return;
        setLoading(true);
        setError(null);
        try {
            const [wts, branchInfo] = await Promise.all([
                gitListWorktrees(root).catch(() => [] as WorktreeInfo[]),
                cachedGitListBranches(root).catch(() => ({ current: null, detached: false, branches: [] as string[] })),
            ]);
            setWorktrees(wts);
            setCurrentBranch(branchInfo.current);
            // Every worktree but the main checkout is a row — including the detached ones (PR review checkouts,
            // other tools' folders) that this page used to hide because they have no branch.
            const parallel = wts.filter((wt) => !wt.isMain);
            // Sizes stream in on their own — started now and not awaited, so they never delay the status loop.
            void measureSizes(root, parallel.map((wt) => wt.path));
            // Gather per-worktree state (dirty + ahead/behind) in the background.
            setStates({});
            for (const wt of parallel) {
                try {
                    const status = await execCommand('git status --porcelain', wt.path);
                    const changedFiles = status.stdout
                        .split('\n')
                        .map((line) => line.trim())
                        .filter(Boolean).length;
                    // Ahead/behind the main checkout's branch: `base...branch` counts the commits only on the base
                    // (this worktree is BEHIND) and only on the branch (AHEAD). It used to compare the branch with
                    // its own HEAD — always 0/0, so the chips never showed — and it put the raw branch name into a
                    // shell command, where a perfectly legal ref name like `x;touch y` is an injection. A ref the
                    // janitor would refuse to put in a command is skipped here too.
                    let ahead = 0;
                    let behind = 0;
                    const base = branchInfo.current;
                    if (wt.branch && base && wt.branch !== base && isSafeRef(wt.branch) && isSafeRef(base)) {
                        try {
                            const counts = await execCommand(`git rev-list --left-right --count ${base}...${wt.branch}`, root);
                            if (counts.exit_code === 0) {
                                const [onlyBase, onlyBranch] = counts.stdout.trim().split(/\s+/).map((n) => Number(n) || 0);
                                behind = onlyBase;
                                ahead = onlyBranch;
                            }
                        } catch {
                            /* non-fatal */
                        }
                    }
                    setStates((prev) => ({
                        ...prev,
                        [wt.path]: { dirty: changedFiles > 0, ahead, behind, changedFiles },
                    }));
                } catch {
                    /* skip this worktree's state */
                }
            }
        } catch (err) {
            setError(err instanceof Error ? err.message : String(err));
        } finally {
            setLoading(false);
        }
    }, [measureSizes]);

    useEffect(() => {
        if (selected) void load(selected);
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [selected]);

    // Force a fresh reload after an action.
    const refresh = useCallback(() => {
        refreshKey.current += 1;
        if (selected) void load(selected);
    }, [load, selected]);

    // One row per worktree except the main checkout. `kind` says who made it (see worktreeRows.ts): your own
    // branch worktrees, PR-review checkouts, other detached ones, and "outside ChatOSS" — the folders another
    // tool made, which are shown but never cleaned automatically.
    const mainPath = useMemo(() => mainPathOf(worktrees), [worktrees]);
    const rows = useMemo(
        () =>
            sortRows(
                worktrees
                    .filter((wt) => !wt.isMain)
                    .map((wt) => {
                        const classified = classifyWorktree(wt, mainPath);
                        const name = worktreeNameOf(wt.path) ?? baseName(wt.path);
                        const state = states[wt.path];
                        return {
                            ...classified,
                            branch: wt.branch,
                            chat: chatByWorktreePath.get(pathKey(wt.path)),
                            name,
                            label: wt.branch ?? (classified.prNumber !== null ? `PR #${classified.prNumber}` : name),
                            state,
                            dirty: Boolean(state?.dirty),
                        };
                    }),
            ),
        [worktrees, mainPath, chatByWorktreePath, states],
    );
    type Row = (typeof rows)[number];
    const groups = useMemo(() => groupRows(rows), [rows]);

    // Disk use: what the worktrees hold, split by who made them, plus the last cleanup lines (localStorage is
    // not reactive, so `runStamp` and a reload of the list are what make these re-read it).
    const diskTotals = useMemo(() => {
        const foreignRows = rows.filter((r) => r.kind === 'foreign');
        return {
            owned: sumSizes(
                rows.filter((r) => r.kind !== 'foreign').map((r) => r.wt.path),
                sizes,
            ),
            foreign: sumSizes(
                foreignRows.map((r) => r.wt.path),
                sizes,
            ),
            foreignTools: Array.from(new Set(foreignRows.map((r) => r.foreignTool).filter((tool): tool is string => Boolean(tool)))),
        };
    }, [rows, sizes]);
    // eslint-disable-next-line react-hooks/exhaustive-deps
    const lastCleanup = useMemo(() => (selected ? lastJanitorRun(selected) : null), [selected, runStamp, worktrees]);
    // eslint-disable-next-line react-hooks/exhaustive-deps
    const lastScratch = useMemo(() => (selected ? lastScratchRun(safeStorage(), selected) : null), [selected, runStamp, worktrees]);
    const showDisk = rows.length > 0 || Boolean(scratch && scratch.bytes) || lastCleanup !== null || lastScratch !== null;
    // Clearing scratch while an agent is mid-turn could delete a file it is about to read.
    const projectChatRunning = useMemo(
        () =>
            selected !== null &&
            conversations.some((c) => {
                const status = engine.runStatusById[c.id];
                if (!c.projectRoot || (status !== 'running' && status !== 'awaiting')) return false;
                return samePath(resolveProjectRoot(c.projectRoot) ?? c.projectRoot, resolveProjectRoot(selected) ?? selected);
            }),
        [conversations, engine.runStatusById, selected],
    );

    // Clear a conversation's worktree state after the folder is removed by this
    // page (so the chat doesn't keep a dead worktreePath / footer).
    const clearChatState = useCallback(
        (path: string) => {
            // The map is keyed by pathKey(): a raw `get(path)` missed every lookup on Windows (forward slashes and a
            // different drive-letter case from git than from the stored worktreePath).
            const ids = new Set<string>();
            const own = chatByWorktreePath.get(pathKey(path));
            if (own) ids.add(own.id);
            // A chat in ANOTHER engine (Kanban, Create…) can own the folder too; this page only lists its own engine's.
            for (const chat of snapshotChatSources()?.chats ?? []) {
                if (chat.worktreePath && samePath(chat.worktreePath, path)) ids.add(chat.id);
            }
            clearChatWorktrees([...ids]);
        },
        [chatByWorktreePath],
    );

    // ── Actions ────────────────────────────────────────────────────────────
    const handleDelete = useCallback(
        async (path: string, branch: string | null, root: string) => {
            setBusyPath(path);
            setError(null);
            try {
                await gitWorktreeRemove(path, true, root);
                if (branch) {
                    try {
                        await gitDeleteBranch(branch, root);
                    } catch {
                        /* non-fatal */
                    }
                }
                // The branch set changed — drop the cached branch list.
                invalidateGitBranches(root);
                clearChatState(path);
                setNotice(`Deleted worktree “${baseName(path)}”${branch ? ` and branch ${branch}` : ''}.`);
                refresh();
            } catch (err) {
                setError(err instanceof Error ? err.message : String(err));
            } finally {
                setBusyPath(null);
                setConfirm(null);
            }
        },
        [clearChatState, refresh],
    );

    // ── Cleanup ───────────────────────────────────────────────────────────
    // "Clean up…" asks the worktree janitor (worktreeJanitor.ts) what is finished, in its MANUAL mode (shorter
    // waiting periods, same safety), and shows the exact list before anything is removed. It replaces the old
    // "Prune finished worktrees", which judged a branch "merged" by ancestry alone — blind to squash merges, the
    // way most branches land — and force-removed whatever it picked behind a one-line window.confirm.
    const handleCleanup = useCallback(async () => {
        if (!selected) return;
        setBusyPath('__cleanup__');
        setError(null);
        setNotice(null);
        try {
            const plan = await planManualJanitor({ root: selected, serialize: queueWorktreeGit });
            if (!plan) {
                setError('ChatOSS has not finished loading your conversations yet, so it cannot tell which worktrees are in use. Try again in a moment.');
                return;
            }
            if (plan.removals.length === 0 && plan.branchDeletions.length === 0) {
                setNotice(describeNothingToClean(plan));
                return;
            }
            setCleanupPlan(plan);
        } catch (err) {
            setError(err instanceof Error ? err.message : String(err));
        } finally {
            setBusyPath(null);
        }
    }, [selected]);

    const handleCleanupConfirm = useCallback(async () => {
        if (!selected || !cleanupPlan) return;
        const plan = cleanupPlan;
        setBusyPath('__cleanup__');
        setError(null);
        try {
            const report = await applyManualJanitor(plan, { root: selected, serialize: queueWorktreeGit });
            // A chat whose worktree folder just went must not keep a dead path (its branch and history stay). The chat
            // may belong to ANY engine, not just the one this page was opened from.
            clearChatWorktrees(report.clearedChatIds);
            invalidateGitBranches(selected);
            setRunStamp((n) => n + 1);
            setNotice(describeCleanupResult(report, plan));
        } catch (err) {
            setError(err instanceof Error ? err.message : String(err));
        } finally {
            setBusyPath(null);
            setCleanupPlan(null);
            refresh();
        }
    }, [cleanupPlan, refresh, selected]);

    // "Clear old scratch…": a dry run first (storage.rs `scratch_prune` with dryRun), then the real thing.
    // Rust refuses to touch anything newer than a day, whatever is asked.
    const handleClearScratch = useCallback(async () => {
        if (!selected) return;
        setBusyPath('__scratch__');
        setError(null);
        setNotice(null);
        try {
            const preview = await scratchPrune(selected, 1, true);
            if (!preview.exists || preview.removedCount === 0) {
                setNotice(preview.exists ? 'Nothing in scratch is older than a day.' : 'There is no scratch folder.');
                return;
            }
            setScratchPreview(preview);
        } catch (err) {
            setError(err instanceof Error ? err.message : String(err));
        } finally {
            setBusyPath(null);
        }
    }, [selected]);

    const handleScratchConfirm = useCallback(async () => {
        if (!selected) return;
        setBusyPath('__scratch__');
        setError(null);
        try {
            const result = await scratchPrune(selected, 1, false);
            setNotice(
                result.removedCount > 0
                    ? `Cleared ${result.removedCount} scratch ${result.removedCount === 1 ? 'entry' : 'entries'} (${formatBytes(result.removedBytes)}).`
                    : 'Nothing in scratch is older than a day.',
            );
        } catch (err) {
            setError(err instanceof Error ? err.message : String(err));
        } finally {
            setBusyPath(null);
            setScratchPreview(null);
            refresh();
        }
    }, [refresh, selected]);

    const handleMerge = useCallback(
        async (path: string, branch: string, root: string) => {
            setBusyPath(path);
            setError(null);
            setNotice(null);
            try {
                // COMMIT → MERGE → REMOVE (the data-loss-safe order). The merge step
                // (gitMergeBranch) also handles a DIRTY DESTINATION: if the main
                // checkout has uncommitted edits to files this merge would overwrite,
                // it stashes just those overlapping files, merges, then pops the stash
                // back — preserving the user's in-progress work. On a conflict it
                // returns ok=false (with the conflict list + stash metadata) instead
                // of throwing; other git errors still throw.
                await gitWorktreeCommit(path, undefined, root);
                let mergeConflicts: string[] | null = null;
                let mergeConflictKind: 'merge' | 'stash_pop' | null = null;
                let mergeStashedFiles: string[] = [];
                let mergeStashPending = false;
                let stashNoticeSet = false;
                const result = await gitMergeBranch(branch, 'main', root);
                if (!result.ok) {
                    mergeConflicts = result.conflicts;
                    mergeConflictKind = result.conflictKind === 'stash_pop' ? 'stash_pop' : 'merge';
                    mergeStashedFiles = result.stashedFiles ?? [];
                    mergeStashPending = !!result.stashPending;
                } else if ((result.stashedFiles ?? []).length > 0) {
                    // Clean merge that stashed + restored the destination's work —
                    // surface it so the user knows their work was preserved.
                    setNotice(
                        `Merged “${branch}” into main and removed the worktree. ` +
                            `The main checkout's uncommitted work in ${(result.stashedFiles ?? []).join(', ')} was stashed, merged, and restored on top so nothing was lost.`,
                    );
                    stashNoticeSet = true;
                }
                if (mergeConflicts) {
                    const stashInfo =
                        mergeStashedFiles.length > 0
                            ? mergeStashPending
                                ? ` The main checkout's uncommitted work in ${mergeStashedFiles.join(', ')} was stashed and is preserved — run \`git stash pop\` after resolving the conflict to restore it.`
                                : ` The main checkout's uncommitted work in ${mergeStashedFiles.join(', ')} was stashed and restored; its conflicts are included above.`
                            : '';
                    const kindInfo =
                        mergeConflictKind === 'stash_pop'
                            ? ` (the merge itself committed cleanly; the conflict is from restoring the main checkout's stashed work)`
                            : '';
                    setError(
                        `Merge conflict in ${mergeConflicts.length} file(s): ${mergeConflicts.join(', ')}${kindInfo}. ` +
                            `The worktree was kept intact. Resolve in the Code app's Merge agent, or delete the worktree to discard.${stashInfo}`,
                    );
                    setConfirm(null);
                    return;
                }
                try {
                    await gitWorktreeRemove(path, true, root);
                } catch {
                    /* merge succeeded; leftover folder is non-fatal */
                }
                try {
                    await gitDeleteBranch(branch, root);
                } catch {
                    /* non-fatal */
                }
                // The branch set changed — drop the cached branch list.
                invalidateGitBranches(root);
                clearChatState(path);
                // Only set the default notice when the merge result didn't already set
                // a richer one (with the stash-restored note) above.
                if (!stashNoticeSet) setNotice(`Merged “${branch}” into main and removed the worktree.`);
                refresh();
            } catch (err) {
                setError(err instanceof Error ? err.message : String(err));
            } finally {
                setBusyPath(null);
                setConfirm(null);
            }
        },
        [clearChatState, refresh],
    );

    // Start a NEW conversation in a new worktree on the selected project.
    const handleNewWorktreeConversation = useCallback(() => {
        if (!selected) return;
        engine.newChat(selected);
        // Defer so the conversation state flushes first, then create the worktree
        // in the now-active conversation (same pattern as CodeChatPane's footer).
        setTimeout(() => {
            const conv = engine.activeConversation;
            if (conv) void engine.createWorktree(conv.id);
        }, 0);
        onClose();
    }, [engine, selected, onClose]);

    // Open (or resume) a Code conversation scoped to an EXISTING worktree, so the
    // "Open" action lands the user in a Code chat session for that worktree — NOT
    // a folder view. If a chat already owns the worktree (by worktreePath), switch
    // to it; otherwise the engine adopts the existing folder+branch into a fresh
    // conversation. Then leave the management page back to the chat.
    const handleOpenChat = useCallback(
        (path: string, branch: string) => {
            if (!selected) return;
            void engine.openWorktreeInChat(path, branch, selected).then(() => {
                onClose();
            });
        },
        [engine, selected, onClose],
    );

    // ── Diff panel loaders ───────────────────────────────────────────────
    // Open the diff panel for a dirty worktree: list its changed files (relative
    // paths) via `git status --porcelain` (handles staged + unstaged + untracked
    // uniformly). The worktree's `path` is the cwd, so the paths are relative to
    // that folder — exactly what `git show HEAD:<file>` and the working-tree read
    // expect. If the panel is already open for this worktree, close it (toggle).
    const handleOpenDiff = useCallback(
        async (path: string) => {
            if (diffPath === path) {
                closeDiff();
                return;
            }
            setDiffPath(path);
            setDiffFile(null);
            setDiffOriginal('');
            setDiffModified('');
            setDiffError(null);
            setDiffBinary(false);
            setDiffLoading(true);
            setDiffFiles([]);
            try {
                if (!hasDesktopBridge()) return;

                // Check the worktree path still exists on disk before trying to
                // read from it. If the folder was removed, `git status` would
                // fail with a confusing error or return empty, so give a clear
                // message upfront.
                const platform = detectPlatform();
                const pathStillExists = await checkPathExists(path, platform);
                if (!pathStillExists) {
                    setDiffError(
                        'This worktree has been removed or merged. The folder no longer exists on disk.',
                    );
                    return;
                }

                const status = await execCommand('git status --porcelain', path);
                if (status.exit_code !== 0) {
                    setDiffError(status.stderr.trim() || 'Failed to read worktree status.');
                    return;
                }
                const files = status.stdout
                    .split('\n')
                    .map((line) => line.trim())
                    .filter(Boolean)
                    // Porcelain columns are XY-status then the path; a leading
                    // `R100 ` rename carries "old -> new" — take the new (right)
                    // side so the file we read exists in the worktree.
                    .map((line) => {
                        const rest = line.slice(3);
                        const arrow = rest.indexOf(' -> ');
                        return arrow >= 0 ? rest.slice(arrow + 4) : rest;
                    })
                    // Strip surrounding quotes git uses for paths with spaces.
                    .map((p) => (p.startsWith('"') && p.endsWith('"') ? p.slice(1, -1) : p))
                    .filter(Boolean);
                setDiffFiles(files);
            } catch (err) {
                setDiffError(err instanceof Error ? err.message : String(err));
            } finally {
                setDiffLoading(false);
            }
        },
        [diffPath, closeDiff],
    );

    // Load one file's original (HEAD) + modified (working-tree) content for the
    // Monaco DiffEditor. `original` is `git show HEAD:<file>`; `modified` is the
    // on-disk working-tree content. Both run with the worktree as cwd so paths
    // resolve the same way they do in the file list.
    const handleLoadDiffFile = useCallback(
        async (file: string) => {
            if (!diffPath) return;
            // eslint-disable-next-line no-console
            console.log('[wt-diff] handleLoadDiffFile', { file, diffPath });
            setDiffFile(file);
            setDiffOriginal('');
            setDiffModified('');
            setDiffError(null);
            setDiffBinary(false);
            setDiffLoading(true);
            try {
                if (!hasDesktopBridge()) {
                    // eslint-disable-next-line no-console
                    console.log('[wt-diff] no desktop bridge — aborting');
                    return;
                }

                // Check the worktree path still exists on disk before trying to
                // read from it. If the folder was removed (merge/delete/prune or
                // manual Finder delete), both `git show HEAD:` and the working-tree
                // read will fail silently, leaving both sides empty and showing
                // "No readable content for this file." — the blank-diff bug.
                const platform = detectPlatform();
                const pathStillExists = await checkPathExists(diffPath, platform);
                // eslint-disable-next-line no-console
                console.log('[wt-diff] checkPathExists', { diffPath, pathStillExists });
                if (!pathStillExists) {
                    setDiffError(
                        'This worktree has been removed or merged. The folder no longer exists on disk.',
                    );
                    return;
                }

                // Shell-escape the path for the current platform. On Unix (sh -c)
                // we use single quotes (no $VAR expansion); on Windows (cmd /C) we
                // use double quotes (cmd doesn't strip single quotes — they'd be
                // passed literally to git/cat, breaking the command).
                const q = shellQuoteForPlatform(file, platform);
                const showCmd = 'git show HEAD:' + q;
                // eslint-disable-next-line no-console
                console.log('[wt-diff] running original cmd', { showCmd, cwd: diffPath });

                // Original = the committed version. HEAD:<file> for tracked
                // files; an untracked file has no HEAD entry, so original stays
                // empty (the diff shows the whole file as added). A file that
                // was deleted from the working tree is still in HEAD, so this
                // returns its content and modified stays empty, showing the
                // whole file as removed.
                let original = '';
                let originalBinary = false;
                try {
                    const head = await execCommand(showCmd, diffPath);
                    // eslint-disable-next-line no-console
                    console.log('[wt-diff] git show result', {
                        exit_code: head.exit_code,
                        stdoutLen: head.stdout.length,
                        stderr: head.stderr.slice(0, 200),
                        stdoutPreview: head.stdout.slice(0, 100),
                    });
                    if (head.exit_code === 0) {
                        original = head.stdout;
                        originalBinary = looksBinary(original);
                    }
                } catch (e) {
                    // eslint-disable-next-line no-console
                    console.log('[wt-diff] git show threw', e);
                    /* untracked or not in HEAD -> empty original */
                }

                // Modified = the working-tree file content. Read it via the
                // platform's text-output command with the worktree as cwd; on
                // failure (deleted file, missing, or a non-unix shell) leave it
                // empty so the diff renders the original-only side as removed.
                // On Windows, `type` is the built-in equivalent of Unix `cat`.
                let modified = '';
                let modifiedBinary = false;
                try {
                    const readCmd = platform === 'windows' ? 'type ' : 'cat ';
                    // `type` is a cmd builtin and wants backslashes; git (above)
                    // wants the forward slashes it reported. Quote each for its
                    // own consumer.
                    const readArg = platform === 'windows' ? shellQuoteForPlatform(toWindowsSep(file), platform) : q;
                    const catCmd = readCmd + readArg;
                    // eslint-disable-next-line no-console
                    console.log('[wt-diff] running modified cmd', { catCmd, cwd: diffPath });
                    const wt = await execCommand(catCmd, diffPath);
                    // eslint-disable-next-line no-console
                    console.log('[wt-diff] cat result', {
                        exit_code: wt.exit_code,
                        stdoutLen: wt.stdout.length,
                        stderr: wt.stderr.slice(0, 200),
                        stdoutPreview: wt.stdout.slice(0, 100),
                    });
                    if (wt.exit_code === 0) {
                        modified = wt.stdout;
                        modifiedBinary = looksBinary(modified);
                    }
                } catch (e) {
                    // eslint-disable-next-line no-console
                    console.log('[wt-diff] cat threw', e);
                    /* keep modified empty (e.g. deleted file) */
                }

                // Binary files decode to garbage replacement characters and make
                // Monaco render megabytes of noise (or choke). When either side
                // is binary, show a "Binary file" notice instead of a DiffEditor
                // and leave the text content empty.
                // eslint-disable-next-line no-console
                console.log('[wt-diff] final', {
                    originalLen: original.length,
                    modifiedLen: modified.length,
                    originalBinary,
                    modifiedBinary,
                    identical: original === modified,
                });
                if (originalBinary || modifiedBinary) {
                    setDiffOriginal('');
                    setDiffModified('');
                    setDiffBinary(true);
                } else {
                    setDiffOriginal(original);
                    setDiffModified(modified);
                    setDiffBinary(false);
                }
            } catch (err) {
                // eslint-disable-next-line no-console
                console.log('[wt-diff] outer catch', err);
                setDiffError(err instanceof Error ? err.message : String(err));
            } finally {
                setDiffLoading(false);
            }
        },
        [diffPath],
    );

    const selectedIsOpen = selected === projectRoot;

    // One worktree row. A function (not a component) so it shares the page's handlers and busy state.
    const renderRow = (row: Row): React.ReactNode => {
        const { wt, branch, chat, name, state, kind } = row;
        const isCurrent = branch !== null && branch === currentBranch && !wt.isMain;
        const busy = busyPath === wt.path;
        const size = formatSize(sizes[pathKey(wt.path)]);
        const outside = kind === 'foreign' ? (row.foreignTool ?? 'another tool') : undefined;
        return (
            <div key={wt.path} className={`wt-branch-row ${state?.dirty ? 'is-dirty' : ''} ${kind === 'foreign' ? 'is-foreign' : ''}`}>
                <div className="wt-branch-main">
                    <span className="wt-branch-glyph" aria-hidden="true">{branch ? '⌥' : '◌'}</span>
                    <div className="wt-branch-info">
                        <div className="wt-branch-name">
                            {kind === 'review' ? `PR #${row.prNumber} review` : (branch ?? name)}
                            {kind === 'review' && (
                                <span className="wt-chip wt-chip--review" title="A read-only checkout of the pull request, made when ChatOSS reviewed it">
                                    review checkout
                                </span>
                            )}
                            {kind === 'detached' && (
                                <span className="wt-chip wt-chip--muted" title="Checked out on a commit, not on a branch">
                                    detached
                                </span>
                            )}
                            {kind === 'foreign' && (
                                <span className="wt-chip wt-chip--muted" title={`Made by ${outside}, not ChatOSS — ChatOSS never removes it on its own`}>
                                    outside ChatOSS
                                </span>
                            )}
                            {isCurrent && (
                                <span className="wt-chip wt-chip--current" title="This is the checked-out branch">
                                    current
                                </span>
                            )}
                            {state?.dirty && (
                                <span className="wt-chip wt-chip--dirty" title="Uncommitted changes">
                                    {state.changedFiles} change{state.changedFiles === 1 ? '' : 's'}
                                </span>
                            )}
                            {state && state.ahead > 0 && (
                                <span className="wt-chip wt-chip--ahead" title={`${state.ahead} commits ahead of ${currentBranch ?? 'the main branch'}`}>
                                    {state.ahead} ahead
                                </span>
                            )}
                            {state && state.behind > 0 && (
                                <span className="wt-chip wt-chip--behind" title={`${state.behind} commits behind ${currentBranch ?? 'the main branch'}`}>
                                    {state.behind} behind
                                </span>
                            )}
                            {size && (
                                <span className="wt-chip wt-chip--size" title="Disk space this folder uses">
                                    {size}
                                </span>
                            )}
                        </div>
                        <div className="wt-branch-meta">
                            <code className="wt-folder" title={wt.path}>{name}</code>
                            {chat && (
                                <span className="wt-owner">
                                    · chat: <span className="wt-owner-title">{chat.title || 'Untitled'}</span>
                                </span>
                            )}
                            {!chat && (kind === 'branch' || kind === 'detached') && (
                                <span className="wt-owner wt-owner--orphan" title="No conversation is using this worktree">
                                    · no active chat
                                </span>
                            )}
                            {outside && <span className="wt-owner wt-owner--orphan">· made by {outside}; ChatOSS leaves it alone</span>}
                        </div>
                    </div>
                    <div className="wt-branch-actions">
                        {state?.dirty && (
                            <button
                                type="button"
                                className={`wt-action wt-action--diff ${diffPath === wt.path ? 'is-active' : ''}`}
                                onClick={() => void handleOpenDiff(wt.path)}
                                title={diffPath === wt.path ? 'Close the diff panel' : 'Open a before/after diff of the uncommitted changes'}
                                disabled={busy}
                            >
                                {diffPath === wt.path ? 'Hide diff' : 'Diff'}
                            </button>
                        )}
                        {branch && (
                            <button
                                type="button"
                                className="wt-action wt-action--open"
                                onClick={() => handleOpenChat(wt.path, branch)}
                                title="Open a Code conversation in this worktree"
                                disabled={busy}
                            >
                                Open
                            </button>
                        )}
                        {branch && (
                            <button
                                type="button"
                                className="wt-action wt-action--merge"
                                onClick={() =>
                                    setConfirm({
                                        kind: 'merge',
                                        path: wt.path,
                                        branch,
                                        base: chat?.worktreeBaseBranch ?? null,
                                        name,
                                    })
                                }
                                title="Commit any uncommitted work, merge this branch into main, then remove the worktree"
                                disabled={busy}
                            >
                                Merge
                            </button>
                        )}
                        <button
                            type="button"
                            className="wt-action wt-action--delete"
                            onClick={() =>
                                setConfirm({
                                    kind: 'delete',
                                    path: wt.path,
                                    branch,
                                    name,
                                    outside,
                                })
                            }
                            title={branch ? 'Delete this worktree folder and its branch — the work is lost' : 'Delete this worktree folder'}
                            disabled={busy}
                        >
                            Delete
                        </button>
                    </div>
                    {busy && <Spinner />}
                </div>
            </div>
        );
    };

    return (
        <div className="wt-page" data-tauri-drag-region>
            <header className="wt-page-head">
                <button type="button" className="wt-back" onClick={onClose} title="Back to chat">
                    ‹
                </button>
                <h1 className="wt-page-title">Worktrees</h1>
                <p className="wt-page-subtitle">
                    A parallel working folder sharing the repo&apos;s history, so two chats can be on different
                    branches at once. Create one from a chat&apos;s footer “New worktree” button or
                    “+ New worktree conversation” above.
                </p>
                <div className="wt-page-actions">
                    <button
                        type="button"
                        className="wt-new-btn"
                        onClick={handleNewWorktreeConversation}
                        disabled={!selected}
                        title="Start a new conversation in a fresh worktree"
                    >
                        + New worktree conversation
                    </button>
                    <button type="button" className="wt-refresh-btn" onClick={refresh} title="Refresh">
                        ↻
                    </button>
                </div>
            </header>

            {error && (
                <div className="wt-error" onClick={() => setError(null)}>
                    {error}
                </div>
            )}
            {notice && <div className="wt-notice" onClick={() => setNotice(null)}>{notice}</div>}

            <div className="wt-body">
                {/* ── Left column: projects ─────────────────────────────── */}
                <aside className="wt-projects">
                    <div className="wt-col-head">Projects</div>
                    {recentProjects.length === 0 && <div className="wt-empty">No projects yet.</div>}
                    {recentProjects.map((path) => {
                        const isSel = path === selected;
                        const isOpen = path === projectRoot;
                        return (
                            <button
                                key={path}
                                type="button"
                                className={`wt-project-row ${isSel ? 'is-selected' : ''} ${isOpen ? 'is-open' : ''}`}
                                title={path}
                                onClick={() => {
                                    setSelected(path);
                                    // Don't actually switch the open project on a
                                    // selection — this is a viewer. The "Open" badge
                                    // shows which is the live one.
                                }}
                            >
                                <span className="wt-project-name">{baseName(path)}</span>
                                {isOpen && <span className="wt-project-tag">open</span>}
                            </button>
                        );
                    })}
                </aside>

                {/* ── Right column: branch/worktree rows ────────────────── */}
                <main className="wt-main">
                    {!selected && (
                        <div className="wt-empty">
                            <p>Select a project to see its worktrees.</p>
                        </div>
                    )}
                    {selected && (
                        <>
                            <div className="wt-main-head">
                                <div className="wt-main-title">
                                    {baseName(selected)}
                                    {selectedIsOpen && <span className="wt-main-tag">current project</span>}
                                </div>
                                <div className="wt-main-sub">
                                    {rows.length} worktree{rows.length === 1 ? '' : 's'}
                                    {currentBranch && !rows.some((r) => r.branch === currentBranch) && (
                                        <> · on <code>{currentBranch}</code> in main checkout</>
                                    )}
                                </div>
                                <button
                                    type="button"
                                    className="wt-prune-btn"
                                    onClick={() => void handleCleanup()}
                                    disabled={busyPath === '__cleanup__'}
                                    title="Find worktrees that are finished (merged or reviewed, with nothing uncommitted) and remove them — you see the exact list first"
                                >
                                    {busyPath === '__cleanup__' ? 'Checking…' : 'Clean up…'}
                                </button>
                            </div>

                            {showDisk && (
                                <DiskSummary
                                    owned={diskTotals.owned}
                                    foreign={diskTotals.foreign}
                                    foreignTools={diskTotals.foreignTools}
                                    scratch={scratch}
                                    scratchBusy={busyPath === '__scratch__'}
                                    scratchBlockedReason={projectChatRunning ? 'A chat in this project is running — clear scratch when it finishes' : null}
                                    lastCleanup={lastCleanup}
                                    lastScratch={lastScratch}
                                    now={Date.now()}
                                    onClearScratch={() => void handleClearScratch()}
                                />
                            )}

                            {loading && rows.length === 0 && (
                                <div className="wt-loading"><Spinner /> Loading worktrees…</div>
                            )}

                            {!loading && rows.length === 0 && (
                                <div className="wt-empty">
                                    <p>No active worktrees on this project.</p>
                                    <p className="wt-empty-hint">
                                        A worktree is a parallel working folder that shares this repo&apos;s history,
                                        so two chats can work on different branches at the same time without
                                        clobbering each other. Start one with “+ New worktree conversation”
                                        above, or from a chat&apos;s footer “New worktree” button. Once a branch is
                                        done, <strong>Merge</strong> brings its work into <code>main</code> and
                                        cleans up the folder; <strong>Delete</strong> discards the worktree and
                                        its branch for good.
                                    </p>
                                </div>
                            )}

                            {groups.map((group) => (
                                <section key={group.kind} className="wt-group">
                                    {(groups.length > 1 || group.kind !== 'branch') && (
                                        <div className="wt-group-head">
                                            <h2 className="wt-group-title">{group.title}</h2>
                                            <span className="wt-group-count">{group.rows.length}</span>
                                            <span className="wt-group-size">
                                                {formatTotal(sumSizes(group.rows.map((r) => r.wt.path), sizes)) ?? ''}
                                            </span>
                                        </div>
                                    )}
                                    {group.hint && <p className="wt-group-hint">{group.hint}</p>}
                                    <div className="wt-branch-list">{group.rows.map(renderRow)}</div>
                                </section>
                            ))}
                        </>
                    )}
                </main>
            </div>

            {/* ── Diff panel (right-side overlay) ───────────────────────────
                Shown when a worktree's "Diff" button is open. Lists the changed
                files; selecting one renders a read-only Monaco DiffEditor (HEAD
                vs working tree) in the panel's body. Closes with ✕ or by clicking
                the active "Diff" button again (toggle). */}
            {diffOpen && (
                <div className="wt-diff-overlay" role="dialog" aria-label="Worktree diff">
                    <div className="wt-diff-panel">
                        <header className="wt-diff-head">
                            <div className="wt-diff-title">
                                <span className="wt-diff-title-main">Diff</span>
                                <code className="wt-diff-folder" title={diffPath ?? undefined}>
                                    {diffPath ? baseName(diffPath) : ''}
                                </code>
                            </div>
                            <button
                                type="button"
                                className="wt-diff-close"
                                onClick={closeDiff}
                                title="Close diff"
                                aria-label="Close diff"
                            >
                                ✕
                            </button>
                        </header>
                        <div className="wt-diff-body">
                            <aside className="wt-diff-files">
                                <div className="wt-diff-col-head">
                                    {diffFiles.length} change{diffFiles.length === 1 ? '' : 's'}
                                </div>
                                {diffLoading && diffFiles.length === 0 && (
                                    <div className="wt-diff-empty"><Spinner /> Loading…</div>
                                )}
                                {!diffLoading && diffFiles.length === 0 && !diffError && (
                                    <div className="wt-diff-empty">No changes.</div>
                                )}
                                {diffError && (
                                    <div className="wt-diff-empty wt-diff-empty--error">{diffError}</div>
                                )}
                                {diffFiles.map((file) => (
                                    <button
                                        key={file}
                                        type="button"
                                        className={`wt-diff-file ${diffFile === file ? 'is-selected' : ''}`}
                                        title={file}
                                        onClick={() => void handleLoadDiffFile(file)}
                                    >
                                        {file}
                                    </button>
                                ))}
                            </aside>
                            <div className="wt-diff-viewer">
                                {diffFile ? (
                                    diffLoading ? (
                                        <div className="wt-diff-viewer-loading"><Spinner /> Loading diff…</div>
                                    ) : diffBinary ? (
                                        // Binary files cannot be rendered as a text diff — the
                                        // lossy decode would show megabytes of replacement chars.
                                        <div className="wt-diff-viewer-empty">
                                            Binary file — no text diff available.
                                        </div>
                                    ) : diffOriginal === '' && diffModified === '' ? (
                                        // Both sides empty (e.g. an empty untracked file, or a
                                        // read that failed silently). DiffEditor would render a
                                        // blank pane, so show an explicit, DIAGNOSTIC notice — it
                                        // names the file and cwd so a data-side failure (both
                                        // reads came back empty) is distinguishable from the
                                        // layout-side blank-render fixed above. Open the dev
                                        // console (View → Toggle Developer Tools) for the
                                        // [wt-diff] logs, which show each command's exit code and
                                        // stdout length.
                                        <div className="wt-diff-viewer-empty">
                                            No readable content for this file.
                                            <br />
                                            <br />
                                            <code>{diffFile}</code>
                                            {diffPath && (
                                                <>
                                                    <br />
                                                    <code>{diffPath}</code>
                                                </>
                                            )}
                                            <br />
                                            <br />
                                            Both HEAD and working-tree reads returned empty. See
                                            the <code>[wt-diff]</code> logs in the dev console
                                            (View → Toggle Developer Tools) for the exact command
                                            results.
                                        </div>
                                    ) : (
                                        <div className="wt-diff-editor">
                                            <DiffEditor
                                                key={diffFile}
                                                height="100%"
                                                language={getLanguage(diffFile)}
                                                original={diffOriginal}
                                                modified={diffModified}
                                                theme={monacoTheme}
                                                onMount={(editor, monaco) => {
                                                    // 🔴 THE REAL FIX: @monaco-editor/react's
                                                    // DiffEditor mounts the Monaco diff editor WHILE
                                                    // its wrapper container is still display:none
                                                    // (the library flips isEditorReady=true only
                                                    // AFTER createDiffEditor returns). So Monaco
                                                    // measures the container at 0×0 and lays out
                                                    // the editors at zero size; when the container
                                                    // is then revealed, `automaticLayout`'s
                                                    // ResizeObserver does NOT reliably relayout on
                                                    // a display:none → visible transition
                                                    // (especially in WKWebView). The result is the
                                                    // "flash (Loading…) then blank" bug: content is
                                                    // present in the models but the editors have
                                                    // zero height and render nothing. Force an
                                                    // explicit layout now (container is visible by
                                                    // the time onMount fires) and again on the next
                                                    // frames to catch the reveal transition.
                                                    const relayout = (): void => {
                                                        try {
                                                            editor.layout();
                                                        } catch {
                                                            /* editor disposed between frames */
                                                        }
                                                    };
                                                    relayout();
                                                    // rAF: relayout after the wrapper's
                                                    // display:none → block paint.
                                                    requestAnimationFrame(relayout);
                                                    // A short timeout covers WKWebView's lazier
                                                    // layout/paint cycle.
                                                    window.setTimeout(relayout, 60);
                                                    // eslint-disable-next-line no-console
                                                    console.log('[wt-diff] Monaco onMount', {
                                                        diffFile,
                                                        originalLen: diffOriginal.length,
                                                        modifiedLen: diffModified.length,
                                                        containerH:
                                                            (editor.getOriginalEditor().getDomNode()
                                                                ?.parentElement?.offsetHeight) ?? -1,
                                                    });
                                                    monaco.editor.setTheme(monacoTheme);
                                                }}
                                                options={{
                                                    readOnly: true,
                                                    renderSideBySide: true,
                                                    automaticLayout: true,
                                                    minimap: { enabled: false },
                                                    fontSize: 13,
                                                    scrollBeyondLastLine: false,
                                                    renderOverviewRuler: false,
                                                }}
                                            />
                                        </div>
                                    )
                                ) : (
                                    <div className="wt-diff-viewer-empty">
                                        {diffFiles.length > 0
                                            ? 'Select a file to see its changes.'
                                            : 'No changes to diff.'}
                                    </div>
                                )}
                            </div>
                        </div>
                    </div>
                </div>
            )}

            {/* ── Confirmation modal ────────────────────────────────────── */}
            {confirm && selected && (
                <div className="wt-confirm-overlay" onClick={() => setConfirm(null)}>
                    <div className="wt-confirm" onClick={(e) => e.stopPropagation()}>
                        <h2 className="wt-confirm-title">
                            {confirm.kind === 'delete' ? 'Delete worktree?' : 'Merge worktree?'}
                        </h2>
                        <p className="wt-confirm-body">
                            {confirm.kind === 'delete' ? (
                                <>
                                    This will remove the worktree folder <code>{confirm.name}</code>
                                    {confirm.branch && <> and delete the branch <code>{confirm.branch}</code></>}.
                                    <strong>
                                        {confirm.branch
                                            ? " Any work on that branch that hasn't been merged will be lost."
                                            : ' Anything in it that is not committed to a branch will be lost.'}
                                    </strong>
                                    {confirm.outside && (
                                        <span className="wt-confirm-warn">
                                            This worktree was made by {confirm.outside}, not ChatOSS. Delete it only if you are done with it.
                                        </span>
                                    )}
                                </>
                            ) : (
                                <>
                                    This will commit any uncommitted work in <code>{confirm.name}</code>, merge
                                    branch <code>{confirm.branch}</code> into <code>main</code>, then remove the
                                    worktree folder and delete the branch.
                                    {confirm.base && (
                                        <> (The worktree was created from <code>{confirm.base}</code>.)</>
                                    )}
                                    {states[confirm.path]?.dirty && (
                                        <div className="wt-confirm-warn">
                                            This worktree has {states[confirm.path]?.changedFiles} uncommitted
                                            change{states[confirm.path]?.changedFiles === 1 ? '' : 's'} — they will be committed first.
                                        </div>
                                    )}
                                </>
                            )}
                        </p>
                        <div className="wt-confirm-actions">
                            <button type="button" className="wt-confirm-cancel" onClick={() => setConfirm(null)}>
                                Cancel
                            </button>
                            <button
                                type="button"
                                className={`wt-confirm-go ${confirm.kind === 'delete' ? 'wt-confirm-go--delete' : 'wt-confirm-go--merge'}`}
                                onClick={() => {
                                    if (confirm.kind === 'delete') {
                                        void handleDelete(confirm.path, confirm.branch, selected);
                                    } else {
                                        void handleMerge(confirm.path, confirm.branch, selected);
                                    }
                                }}
                            >
                                {confirm.kind === 'delete' ? 'Delete' : 'Merge'}
                            </button>
                        </div>
                    </div>
                </div>
            )}

            {/* ── Cleanup + scratch confirmations ──────────────────────── */}
            {cleanupPlan && (
                <CleanupDialog
                    plan={cleanupPlan}
                    sizes={sizes}
                    busy={busyPath === '__cleanup__'}
                    onCancel={() => setCleanupPlan(null)}
                    onConfirm={() => void handleCleanupConfirm()}
                />
            )}
            {scratchPreview && (
                <ScratchDialog
                    preview={scratchPreview}
                    busy={busyPath === '__scratch__'}
                    onCancel={() => setScratchPreview(null)}
                    onConfirm={() => void handleScratchConfirm()}
                />
            )}
        </div>
    );
};

export default WorktreesPage;