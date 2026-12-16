/* ──────────────────────────────────────────────────────────────────────────
 * The disk-hygiene pieces of the Worktrees page — presentational only. The page owns the data and the
 * bridge calls; these just draw it:
 *   • DiskSummary    — how much disk ChatOSS's worktrees, other tools' worktrees and tmp/scratch hold, and
 *                      what the last automatic cleanup did (so a freed GB never has to be a mystery);
 *   • CleanupDialog  — the "Clean up…" confirmation: EXACTLY which worktrees and branches go, and why;
 *   • ScratchDialog  — the "Clear old scratch…" confirmation.
 * Colours come from the page's CSS variables so both themes work.
 * ────────────────────────────────────────────────────────────────────────── */
import React, { useEffect } from 'react';
import type { ScratchPruneResult } from '../lib/desktop';
import { pathKey } from '../lib/paths';
import { SCRATCH_DIR, SCRATCH_MAX_AGE_DAYS, SCRATCH_OVER_CAP_AGE_DAYS, type ScratchRun } from './scratchpad';
import { formatBytes, summarizeCounts, type JanitorPlan, type RemovalKind } from './worktreeJanitor';
import type { StoredJanitorRun } from './worktreeJanitorState';
import { describeScratchRun, formatAgo, formatSize, formatTotal, type SizeEntry, type SizeMap, type SizeTotal } from './worktreeRows';

const plural = (n: number, one: string, many = `${one}s`): string => `${n} ${n === 1 ? one : many}`;

/** Escape closes a dialog (unless it is busy — a half-finished removal should not be abandoned on a keypress). */
function useEscape(onEscape: () => void, enabled: boolean): void {
    useEffect(() => {
        if (!enabled) return;
        const onKey = (event: KeyboardEvent): void => {
            if (event.key === 'Escape') onEscape();
        };
        window.addEventListener('keydown', onKey);
        return () => window.removeEventListener('keydown', onKey);
    }, [enabled, onEscape]);
}

// ── Disk summary ─────────────────────────────────────────────────────────────

export interface DiskSummaryProps {
    /** Worktrees under ChatOSS's own folder. */
    owned: SizeTotal;
    /** Worktrees another tool made. */
    foreign: SizeTotal;
    /** Which tools those are ("Claude Code", "Cursor"). */
    foreignTools: readonly string[];
    /** `tmp/scratch`: undefined = still measuring, null = the folder does not exist. */
    scratch: SizeEntry | null | undefined;
    /** Clear-scratch is running or previewing. */
    scratchBusy: boolean;
    /** Why Clear-scratch is unavailable right now (a chat is running), or null. */
    scratchBlockedReason: string | null;
    lastCleanup: StoredJanitorRun | null;
    lastScratch: ScratchRun | null;
    now: number;
    onClearScratch: () => void;
}

export const DiskSummary: React.FC<DiskSummaryProps> = ({
    owned,
    foreign,
    foreignTools,
    scratch,
    scratchBusy,
    scratchBlockedReason,
    lastCleanup,
    lastScratch,
    now,
    onClearScratch,
}) => {
    const ownedText = formatTotal(owned);
    const foreignText = formatTotal(foreign);
    const hasScratch = scratch !== undefined && scratch !== null && scratch.bytes !== null && scratch.bytes > 0;
    return (
        <section className="wt-disk" aria-label="Disk use">
            <div className="wt-disk-row">
                <span className="wt-disk-label">ChatOSS worktrees</span>
                <span className="wt-disk-value">
                    {ownedText ?? <span className="wt-disk-pending">measuring…</span>}
                    <span className="wt-disk-sub"> · {plural(owned.count, 'folder')}</span>
                </span>
            </div>
            {foreign.count > 0 && (
                <div className="wt-disk-row">
                    <span className="wt-disk-label">Outside ChatOSS</span>
                    <span className="wt-disk-value">
                        {foreignText ?? <span className="wt-disk-pending">measuring…</span>}
                        <span className="wt-disk-sub">
                            {' '}
                            · {plural(foreign.count, 'folder')}
                            {foreignTools.length > 0 ? ` (${foreignTools.join(', ')})` : ''} — never cleaned automatically
                        </span>
                    </span>
                </div>
            )}
            <div className="wt-disk-row">
                <span className="wt-disk-label">
                    Scratch <code>{SCRATCH_DIR}</code>
                </span>
                <span className="wt-disk-value">
                    {scratch === undefined ? (
                        <span className="wt-disk-pending">measuring…</span>
                    ) : scratch === null || scratch.bytes === null ? (
                        <span className="wt-disk-sub">none</span>
                    ) : (
                        formatSize(scratch)
                    )}
                    {lastScratch === null && hasScratch && <span className="wt-disk-sub"> · entries untouched for {SCRATCH_OVER_CAP_AGE_DAYS}–{SCRATCH_MAX_AGE_DAYS} days expire on their own</span>}
                </span>
                {hasScratch && (
                    <button
                        type="button"
                        className="wt-action"
                        onClick={onClearScratch}
                        disabled={scratchBusy || scratchBlockedReason !== null}
                        title={scratchBlockedReason ?? 'Delete scratch files that nothing has touched for a day or more'}
                    >
                        {scratchBusy ? 'Checking…' : 'Clear old scratch…'}
                    </button>
                )}
            </div>
            {lastCleanup && (
                <div className="wt-disk-last">
                    <strong>Last worktree cleanup</strong> {formatAgo(lastCleanup.at, now)} (
                    {lastCleanup.mode === 'auto' ? 'automatic' : 'you ran it'}):{' '}
                    {summarizeCounts(lastCleanup.removedCount, lastCleanup.freedBytes, lastCleanup.deletedBranchCount)}.
                    {lastCleanup.errors.length > 0 && <span className="wt-disk-warn"> {plural(lastCleanup.errors.length, 'problem')} — {lastCleanup.errors[0]}</span>}
                    {(lastCleanup.removed.length > 0 || lastCleanup.deletedBranches.length > 0) && (
                        <details>
                            <summary>What was removed</summary>
                            <ul className="wt-disk-list">
                                {lastCleanup.removed.map((r) => (
                                    <li key={r.name}>
                                        <code>{r.name}</code>
                                        {r.bytes !== null && ` · ${formatBytes(r.bytes)}`} — {r.reason}
                                    </li>
                                ))}
                                {lastCleanup.deletedBranches.map((b) => (
                                    <li key={b.branch}>
                                        branch <code>{b.branch}</code>
                                        {b.sha && (
                                            <>
                                                {' '}
                                                (was <code>{b.sha.slice(0, 9)}</code>)
                                            </>
                                        )}
                                    </li>
                                ))}
                            </ul>
                            {lastCleanup.removedCount > lastCleanup.removed.length && (
                                <div className="wt-disk-sub">…and {lastCleanup.removedCount - lastCleanup.removed.length} more.</div>
                            )}
                            {lastCleanup.deletedBranches.length > 0 && (
                                <div className="wt-disk-sub">
                                    Bring a deleted branch back with <code>git branch &lt;name&gt; &lt;commit&gt;</code>.
                                </div>
                            )}
                        </details>
                    )}
                </div>
            )}
            {lastScratch && (
                <div className="wt-disk-last">
                    <strong>Last scratch cleanup</strong> {formatAgo(lastScratch.at, now)}: {describeScratchRun(lastScratch)} (entries untouched for{' '}
                    {lastScratch.days} days{lastScratch.days < SCRATCH_MAX_AGE_DAYS ? ' — the folder was over its size limit' : ''}).
                </div>
            )}
        </section>
    );
};

// ── "Clean up…" confirmation ─────────────────────────────────────────────────

const KIND_LABEL: Record<RemovalKind, string> = { review: 'PR review', chat: 'worktree', detached: 'detached' };
const BRANCHES_SHOWN = 12;

export interface CleanupDialogProps {
    plan: JanitorPlan;
    sizes: SizeMap;
    busy: boolean;
    onCancel: () => void;
    onConfirm: () => void;
}

export const CleanupDialog: React.FC<CleanupDialogProps> = ({ plan, sizes, busy, onCancel, onConfirm }) => {
    useEscape(onCancel, !busy);
    const count = plan.removals.length;
    const branches = plan.branchDeletions.length;
    const untracked = plan.removals.filter((r) => r.force).length;
    const known = plan.removals
        .map((r) => sizes[pathKey(r.path)])
        .filter((entry): entry is SizeEntry & { bytes: number } => entry !== undefined && entry.bytes !== null);
    const freed = known.reduce((sum, entry) => sum + entry.bytes, 0);
    const freedText = known.length > 0 ? `${known.length < count || known.some((entry) => entry.truncated) ? '≥ ' : ''}${formatBytes(freed)}` : null;
    const title =
        count > 0
            ? `Clean up ${plural(count, 'worktree')}${branches > 0 ? ` and ${plural(branches, 'branch', 'branches')}` : ''}?`
            : `Delete ${plural(branches, 'leftover branch', 'leftover branches')}?`;
    const confirmLabel = busy ? 'Cleaning up…' : count > 0 ? `Remove ${plural(count, 'worktree')}` : `Delete ${plural(branches, 'branch', 'branches')}`;
    return (
        <div className="wt-confirm-overlay" onClick={busy ? undefined : onCancel}>
            <div className="wt-confirm wt-confirm--wide" role="dialog" aria-modal="true" aria-label="Clean up worktrees" onClick={(e) => e.stopPropagation()}>
                <h2 className="wt-confirm-title">{title}</h2>
                <p className="wt-confirm-body">
                    {count > 0 ? (
                        <>
                            Only finished work is offered: no uncommitted edits, no new files you never added to git, and everything committed is already on another branch.
                            {freedText && <> This frees about <strong>{freedText}</strong>.</>}
                            {untracked > 0 && (
                                <>
                                    {' '}
                                    <strong>{plural(untracked, 'folder')}</strong> {untracked === 1 ? 'holds' : 'hold'} untracked build output (<code>dist/</code>, <code>node_modules/</code>…) — that goes with the folder.
                                </>
                            )}{' '}
                            A folder is deleted whole, so files git ignores — dependencies, build folders, a local <code>.env</code> — go with it.
                        </>
                    ) : (
                        <>These branches have no worktree folder and no conversation using them.</>
                    )}
                </p>
                {count > 0 && (
                    <ul className="wt-cleanup-list">
                        {plan.removals.map((r) => (
                            <li key={r.path} className="wt-cleanup-item">
                                <span className="wt-cleanup-name">
                                    <span className="wt-chip wt-chip--kind">{KIND_LABEL[r.kind]}</span>
                                    <span className="wt-cleanup-folder" title={r.path}>
                                        {r.name}
                                    </span>
                                </span>
                                <span className="wt-cleanup-size">{formatSize(sizes[pathKey(r.path)]) ?? '—'}</span>
                                <span className="wt-cleanup-why">
                                    {r.reason}
                                    {r.deleteBranch && (
                                        <>
                                            {' '}
                                            · branch <code>{r.deleteBranch}</code> is deleted too
                                        </>
                                    )}
                                    {r.clearChatIds.length > 0 && <> · the chat keeps its history and branch</>}
                                    {r.force && <span className="wt-cleanup-warn"> · untracked build output is deleted</span>}
                                </span>
                            </li>
                        ))}
                    </ul>
                )}
                {branches > 0 && (
                    <div className="wt-cleanup-branches">
                        <div className="wt-cleanup-subhead">
                            {count > 0 ? `Also ${plural(branches, 'leftover branch', 'leftover branches')} with no folder and no chat:` : 'Branches:'}
                        </div>
                        <div className="wt-cleanup-branchlist">
                            {plan.branchDeletions.slice(0, BRANCHES_SHOWN).map((b) => (
                                <code key={b.branch}>{b.branch}</code>
                            ))}
                            {branches > BRANCHES_SHOWN && <span className="wt-disk-sub">…and {branches - BRANCHES_SHOWN} more</span>}
                        </div>
                    </div>
                )}
                <p className="wt-cleanup-foot">
                    {plan.kept.length > 0 && <>{plural(plan.kept.length, 'worktree')} stay (in use, recent, with uncommitted files, or not merged yet). </>}
                    {plan.keptBranches.length > 0 && (
                        <>
                            {plural(plan.keptBranches.length, 'leftover branch', 'leftover branches')} {plan.keptBranches.length === 1 ? 'holds' : 'hold'} commits that exist nowhere else, so {plan.keptBranches.length === 1 ? 'it stays' : 'they stay'}.{' '}
                        </>
                    )}
                    {plan.foreign.length > 0 && <>{plural(plan.foreign.length, 'worktree')} outside ChatOSS {plan.foreign.length === 1 ? 'is' : 'are'} never touched. </>}
                    {plan.uninspected > 0 && <>{plural(plan.uninspected, 'older worktree')} {plan.uninspected === 1 ? 'was' : 'were'} not checked this time — run Clean up again afterwards. </>}
                    Each deleted branch&apos;s commit is recorded, so it can be restored.
                </p>
                <div className="wt-confirm-actions">
                    <button type="button" className="wt-confirm-cancel" onClick={onCancel} disabled={busy}>
                        Cancel
                    </button>
                    <button type="button" className="wt-confirm-go wt-confirm-go--delete" onClick={onConfirm} disabled={busy}>
                        {confirmLabel}
                    </button>
                </div>
            </div>
        </div>
    );
};

// ── "Clear old scratch…" confirmation ────────────────────────────────────────

const SCRATCH_SHOWN = 8;

export interface ScratchDialogProps {
    /** The dry run: what WOULD go. */
    preview: ScratchPruneResult;
    busy: boolean;
    onCancel: () => void;
    onConfirm: () => void;
}

export const ScratchDialog: React.FC<ScratchDialogProps> = ({ preview, busy, onCancel, onConfirm }) => {
    useEscape(onCancel, !busy);
    const shown = preview.removed.slice(0, SCRATCH_SHOWN);
    const more = preview.removedCount - shown.length;
    return (
        <div className="wt-confirm-overlay" onClick={busy ? undefined : onCancel}>
            <div className="wt-confirm wt-confirm--wide" role="dialog" aria-modal="true" aria-label="Clear old scratch files" onClick={(e) => e.stopPropagation()}>
                <h2 className="wt-confirm-title">Clear {plural(preview.removedCount, 'old scratch entry', 'old scratch entries')}?</h2>
                <p className="wt-confirm-body">
                    <code>{SCRATCH_DIR}</code> is where agents keep temporary notes, logs and captures. This deletes{' '}
                    <strong>{formatBytes(preview.removedBytes)}</strong> that nothing has touched for a day or more.
                    {preview.keptCount > 0 && (
                        <>
                            {' '}
                            {plural(preview.keptCount, 'newer entry', 'newer entries')} ({formatBytes(preview.keptBytes)}) stay.
                        </>
                    )}
                </p>
                <ul className="wt-cleanup-list">
                    {shown.map((entry) => (
                        <li key={entry.name} className="wt-cleanup-item">
                            <span className="wt-cleanup-name">
                                <span className="wt-cleanup-folder">{entry.name}</span>
                            </span>
                            <span className="wt-cleanup-size">{formatBytes(entry.bytes)}</span>
                        </li>
                    ))}
                    {more > 0 && (
                        <li className="wt-cleanup-item">
                            <span className="wt-disk-sub">…and {more} more</span>
                        </li>
                    )}
                </ul>
                <div className="wt-confirm-actions">
                    <button type="button" className="wt-confirm-cancel" onClick={onCancel} disabled={busy}>
                        Cancel
                    </button>
                    <button type="button" className="wt-confirm-go wt-confirm-go--delete" onClick={onConfirm} disabled={busy}>
                        {busy ? 'Deleting…' : `Delete ${plural(preview.removedCount, 'entry', 'entries')}`}
                    </button>
                </div>
            </div>
        </div>
    );
};
