// Pure helpers behind the Worktrees page's rows: what KIND of worktree is this, in what order and under what
// heading do the rows list, and how a size is written. No bridge and no React, so it runs under `npx tsx`.
//
// 🔴 The page used to list only worktrees that had a branch (`wt.branch` truthy). A PR-review checkout
// (`pr-<n>-review`) is DETACHED, and so are most of the worktrees other tools leave in a repo
// (`.claude/worktrees/agent-*`, `.cursor/worktrees/*`) — so the biggest disk users on the machine were exactly the
// ones the page could not show, let alone remove. Every worktree git knows about is a row now, labelled by who
// owns it, and "outside ChatOSS" is decided by the same function the janitor uses to decide what it may touch.

import { pathKey, toPosix } from '../lib/paths';
import { parseReviewCheckoutPath } from '../lib/reviewCheckouts';
import { formatBytes, isOwnedWorktreePath, summarizeCounts, type JanitorPlan, type JanitorReport } from './worktreeJanitor';

export type RowKind = 'branch' | 'review' | 'detached' | 'foreign';

export interface RowWorktree {
    path: string;
    branch: string | null;
    isMain: boolean;
}

/** Other tools that park worktrees in a repo, by the folder they use. Anything else outside ChatOSS is "another tool". */
const FOREIGN_TOOLS: ReadonlyArray<{ marker: string; label: string }> = [
    { marker: '/.claude/worktrees/', label: 'Claude Code' },
    { marker: '/.cursor/worktrees/', label: 'Cursor' },
    { marker: '/.codex/worktrees/', label: 'Codex' },
];

/** Which tool made a worktree that lives outside `.chatoss/worktrees`, by its well-known folder. null = unknown. */
export function foreignToolOf(path: string): string | null {
    const posix = `${toPosix(path)}/`;
    return FOREIGN_TOOLS.find((tool) => posix.includes(tool.marker))?.label ?? null;
}

export interface ClassifiedWorktree<T extends RowWorktree = RowWorktree> {
    wt: T;
    kind: RowKind;
    /** The PR a review checkout belongs to. */
    prNumber: number | null;
    /** For a `foreign` row: the tool that made it, when we recognise the folder. */
    foreignTool: string | null;
}

/**
 * Sort one worktree into a kind. `mainPath` is the main checkout; with none known (git failed) NOTHING is
 * claimed as ChatOSS's — the conservative reading, since "ours" is what the cleanup is allowed to touch.
 */
export function classifyWorktree<T extends RowWorktree>(wt: T, mainPath: string | null | undefined): ClassifiedWorktree<T> {
    const owned = Boolean(mainPath) && isOwnedWorktreePath(wt.path, mainPath as string);
    if (!owned) return { wt, kind: 'foreign', prNumber: null, foreignTool: foreignToolOf(wt.path) };
    const review = parseReviewCheckoutPath(wt.path);
    if (review) return { wt, kind: 'review', prNumber: review.number, foreignTool: null };
    return { wt, kind: wt.branch ? 'branch' : 'detached', prNumber: null, foreignTool: null };
}

/** The main checkout's path, from a worktree listing. */
export const mainPathOf = (worktrees: readonly RowWorktree[]): string | null => worktrees.find((wt) => wt.isMain)?.path ?? null;

// ── ordering and headings ────────────────────────────────────────────────────

const KIND_ORDER: Record<RowKind, number> = { branch: 0, review: 1, detached: 2, foreign: 3 };

export interface SortableRow {
    kind: RowKind;
    dirty: boolean;
    label: string;
}

/** Your own branches first (uncommitted work on top), review checkouts next, other tools' folders last. */
export function sortRows<R extends SortableRow>(rows: readonly R[]): R[] {
    return [...rows].sort(
        (a, b) =>
            KIND_ORDER[a.kind] - KIND_ORDER[b.kind] ||
            Number(b.dirty) - Number(a.dirty) ||
            a.label.localeCompare(b.label, undefined, { numeric: true }),
    );
}

export const GROUP_TITLES: Record<RowKind, string> = {
    branch: 'Worktrees',
    review: 'PR review checkouts',
    detached: 'Detached worktrees',
    foreign: 'Outside ChatOSS',
};

export const GROUP_HINTS: Record<RowKind, string> = {
    branch: '',
    review: 'Made when ChatOSS reviews a pull request. They are removed automatically once their commit is safe on another branch.',
    detached: 'Checked out on a commit, not a branch — anything committed here is on no branch.',
    foreign: 'Made by another tool, not ChatOSS. ChatOSS never removes these on its own; delete one here only if you know you are done with it.',
};

export interface RowGroup<R extends SortableRow> {
    kind: RowKind;
    title: string;
    hint: string;
    rows: R[];
}

/** The non-empty groups, in display order. */
export function groupRows<R extends SortableRow>(rows: readonly R[]): RowGroup<R>[] {
    const sorted = sortRows(rows);
    return (Object.keys(KIND_ORDER) as RowKind[])
        .sort((a, b) => KIND_ORDER[a] - KIND_ORDER[b])
        .map((kind) => ({ kind, title: GROUP_TITLES[kind], hint: GROUP_HINTS[kind], rows: sorted.filter((row) => row.kind === kind) }))
        .filter((group) => group.rows.length > 0);
}

// ── sizes ────────────────────────────────────────────────────────────────────

/** One folder's measured size. `truncated` = the walk hit its budget, so `bytes` is a lower bound. */
export interface SizeEntry {
    bytes: number | null;
    truncated: boolean;
}

export type SizeMap = Readonly<Record<string, SizeEntry>>;

/** "1.2 GB", "≥ 5.1 GB" for a lower bound, or null when nothing is known (not measured yet, or unreadable). */
export function formatSize(entry: SizeEntry | undefined): string | null {
    if (!entry || entry.bytes === null || !Number.isFinite(entry.bytes)) return null;
    return `${entry.truncated ? '≥ ' : ''}${formatBytes(entry.bytes)}`;
}

export interface SizeTotal {
    bytes: number;
    /** Some folder was cut short, or has not been measured yet — the real total is at least `bytes`. */
    partial: boolean;
    measured: number;
    count: number;
}

/** Add up the sizes of `paths` (keys are pathKey-normalised, so `C:\a` and `c:/a` are one folder). */
export function sumSizes(paths: readonly string[], sizes: SizeMap): SizeTotal {
    let bytes = 0;
    let measured = 0;
    let partial = false;
    for (const path of paths) {
        const entry = sizes[pathKey(path)];
        if (!entry) {
            partial = true;
            continue;
        }
        measured += 1;
        if (entry.bytes === null) continue; // unreadable: counts as measured, adds nothing
        bytes += entry.bytes;
        if (entry.truncated) partial = true;
    }
    return { bytes, partial, measured, count: paths.length };
}

/** "4.2 GB" / "≥ 4.2 GB" for a total, or null while nothing has been measured yet. */
export function formatTotal(total: SizeTotal): string | null {
    if (total.count === 0) return formatBytes(0);
    if (total.measured === 0) return null;
    return `${total.partial ? '≥ ' : ''}${formatBytes(total.bytes)}`;
}

// ── cleanup notices ──────────────────────────────────────────────────────────

/** The notice when "Clean up…" finds nothing to remove — and says why, so "nothing" is never a mystery. */
export function describeNothingToClean(plan: Pick<JanitorPlan, 'kept' | 'foreign' | 'uninspected'> & Partial<Pick<JanitorPlan, 'keptBranches'>>): string {
    const parts: string[] = [];
    if (plan.kept.length > 0) parts.push(`${plan.kept.length} ChatOSS worktree${plan.kept.length === 1 ? ' is' : 's are'} still in use, recent, uncommitted or not merged yet`);
    const branches = plan.keptBranches?.length ?? 0;
    if (branches > 0) parts.push(`${branches} leftover branch${branches === 1 ? '' : 'es'} hold${branches === 1 ? 's' : ''} commits that exist nowhere else, so ${branches === 1 ? 'it stays' : 'they stay'}`);
    if (plan.foreign.length > 0) parts.push(`the ${plan.foreign.length} outside ChatOSS ${plan.foreign.length === 1 ? 'is' : 'are'} never touched`);
    if (plan.uninspected > 0) parts.push(`${plan.uninspected} older ${plan.uninspected === 1 ? 'worktree was' : 'worktrees were'} not checked — run it again`);
    return parts.length > 0 ? `Nothing to clean up: ${parts.join('; ')}.` : 'Nothing to clean up.';
}

/** The notice after a cleanup ran: what went, what git or a late change refused, and what waits for another pass. */
export function describeCleanupResult(
    report: Pick<JanitorReport, 'removed' | 'deletedBranches' | 'kept' | 'errors'>,
    plan: Pick<JanitorPlan, 'removals' | 'uninspected'>,
): string {
    const freed = report.removed.reduce((sum, r) => sum + (r.bytes ?? 0), 0);
    let text = `Cleanup finished: ${summarizeCounts(report.removed.length, freed, report.deletedBranches.length)}.`;
    // A planned removal that shows up in `kept` was refused (git said no, or it changed while we worked).
    const planned = new Set(plan.removals.map((r) => pathKey(r.path)));
    const refused = report.kept.filter((k) => planned.has(pathKey(k.path)));
    if (refused.length > 0) text += ` ${refused.length} could not be removed and ${refused.length === 1 ? 'was' : 'were'} left alone (${refused[0].reason}).`;
    if (report.errors.length > 0) text += ` ${report.errors.length} problem${report.errors.length === 1 ? '' : 's'}: ${report.errors[0]}.`;
    if (plan.uninspected > 0) text += ` ${plan.uninspected} older worktree${plan.uninspected === 1 ? ' was' : 's were'} not checked — run Clean up again to continue.`;
    return text;
}

/** What a scratch cleanup did, in one phrase. */
export function describeScratchRun(run: { removedCount: number; removedBytes: number }): string {
    if (run.removedCount <= 0) return 'nothing had expired';
    return `removed ${run.removedCount} expired ${run.removedCount === 1 ? 'entry' : 'entries'}${run.removedBytes > 0 ? ` (${formatBytes(run.removedBytes)})` : ''}`;
}

// ── time ─────────────────────────────────────────────────────────────────────

/** "just now", "5 minutes ago", "3 hours ago", "2 days ago" — for the "last cleanup" line. */
export function formatAgo(at: number, now: number): string {
    const seconds = Math.max(0, Math.round((now - at) / 1000));
    if (seconds < 60) return 'just now';
    const units: ReadonlyArray<[number, string]> = [
        [86_400, 'day'],
        [3_600, 'hour'],
        [60, 'minute'],
    ];
    for (const [size, name] of units) {
        if (seconds >= size) {
            const value = Math.floor(seconds / size);
            return `${value} ${name}${value === 1 ? '' : 's'} ago`;
        }
    }
    return 'just now';
}
