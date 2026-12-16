// RemixParts — the presentational pieces BOTH remix surfaces share (the Code
// tab's RemixPanel and the per-app RemixDrawer). Everything here reads the
// controller (useRemixWorkspace); none of it runs git itself.
//
// Kept in one module so the panel and the drawer can never drift apart on the
// things that matter most: what the user is told about the dock, unapplied
// changes, upstream updates, conflicts, and what a PR will carry.

import React, { useEffect, useMemo, useRef, useState } from 'react';
import type { ExternalAppRecord } from '../lib/externalApps';
import { openExternal, revealInFinder } from '../lib/desktop';
import { defaultPrTitle, remixDock, type RemixChange, type RemixChangeSet, type RemixRecord } from '../lib/remix';
import type { RemixWorkspaceController } from './useRemixWorkspace';

export { displayPath, shortRepo, userRequestsFor } from './remixText';
import { shortRepo } from './remixText';

const ago = (ms: number): string => {
    const s = Math.max(0, Math.round((Date.now() - ms) / 1000));
    if (s < 45) return 'just now';
    const m = Math.round(s / 60);
    if (m < 60) return `${m} min ago`;
    const h = Math.round(m / 60);
    return h < 24 ? `${h} h ago` : `${Math.round(h / 24)} d ago`;
};

export const RemixAppIcon: React.FC<{ app?: ExternalAppRecord | null; name: string; size?: 'sm' | 'md' }> = ({ app, name, size = 'sm' }) =>
    app?.iconDataUrl ? (
        <img className={`remix-app-icon remix-app-icon--${size}`} src={app.iconDataUrl} alt="" />
    ) : (
        <span className={`remix-app-icon remix-app-icon--${size} remix-app-icon--letter`} aria-hidden="true">
            {(name || '?').slice(0, 1).toUpperCase()}
        </span>
    );

// ── The state card: dock / changes / upstream ────────────────────────────────

export const RemixStateCard: React.FC<{
    controller: RemixWorkspaceController;
    record: RemixRecord;
    compact?: boolean;
}> = ({ controller, record, compact }) => {
    const status = controller.statusFor(record.appId);
    const dock = remixDock(record);
    const checking = controller.busy?.appId === record.appId;
    const unapplied =
        !status
            ? null
            : status.changedFiles.length > 0 || (dock === 'remix' ? status.head !== record.appliedCommit : status.head !== record.baseCommit);

    const dockText =
        dock === 'original'
            ? 'Your dock runs the original app'
            : unapplied
              ? 'Your dock runs an older build of your remix'
              : 'Your dock runs your remix';
    const changesText = !status
        ? 'Checking…'
        : status.changedFiles.length > 0
          ? `${status.changedFiles.length} changed file${status.changedFiles.length === 1 ? '' : 's'} not in your dock yet`
          : unapplied
            ? 'Changes waiting to be applied'
            : 'Nothing new to apply';
    let upstreamText: React.ReactNode;
    if (!record.upstreamUrl) {
        upstreamText = <span className="remix-state__warn">Local-only{record.upstreamError ? ` — ${record.upstreamError}` : ' (installed from a file)'}</span>;
    } else if (!status) {
        upstreamText = 'Checking…';
    } else if (status.fetchError) {
        upstreamText = <span className="remix-state__warn">Couldn’t reach {shortRepo(record.upstreamUrl)} ({status.fetchError})</span>;
    } else if (status.behind && status.behind > 0) {
        upstreamText = (
            <span className="remix-state__accent">
                {status.target?.kind === 'tag' ? `New release ${status.target.label}` : `${status.behind} new commit${status.behind === 1 ? '' : 's'} on ${status.target?.label}`}
            </span>
        );
    } else {
        upstreamText = `Up to date${status.target ? ` with ${status.target.label}` : ''} · checked ${ago(status.checkedAt)}`;
    }

    if (compact) {
        return (
            <div className="remix-state remix-state--compact" role="group" aria-label="Remix status">
                <span className={`remix-state__pill ${dock === 'remix' && !unapplied ? 'is-good' : ''}`}>
                    {dock === 'original' ? 'Dock: original' : unapplied ? 'Dock: older remix build' : 'Dock: your remix'}
                </span>
                {unapplied && <span className="remix-state__pill is-warn">Unapplied changes</span>}
                {record.upstreamUrl && status?.behind ? (
                    <span className="remix-state__pill is-accent">
                        {status.target?.kind === 'tag' ? `Update ${status.target.label}` : `${status.behind} upstream`}
                    </span>
                ) : null}
            </div>
        );
    }

    return (
        <div className="remix-state" role="group" aria-label="Remix status">
            <div className="remix-state__row">
                <span className="remix-state__key">Dock</span>
                <span className="remix-state__value">{dockText}</span>
            </div>
            <div className="remix-state__row">
                <span className="remix-state__key">Changes</span>
                <span className={`remix-state__value ${unapplied ? 'remix-state__accent' : ''}`}>{changesText}</span>
            </div>
            <div className="remix-state__row">
                <span className="remix-state__key">Upstream</span>
                <span className="remix-state__value">
                    {upstreamText}
                    {record.upstreamUrl && (
                        <button
                            type="button"
                            className="remix-link-btn"
                            disabled={checking}
                            onClick={() => void controller.refresh({ fetch: true })}
                            title="Check the app's repo for updates now"
                        >
                            Check
                        </button>
                    )}
                </span>
            </div>
            {record.baseSource && record.upstreamUrl && (
                <div className="remix-state__row remix-state__row--dim">
                    <span className="remix-state__key">Based on</span>
                    <span className="remix-state__value">
                        v{record.baseVersion} ({record.baseSource})
                    </span>
                </div>
            )}
        </div>
    );
};

// ── Notices + busy line ──────────────────────────────────────────────────────

export const RemixNoticeLine: React.FC<{ controller: RemixWorkspaceController; appId?: string | null }> = ({ controller, appId }) => {
    const { busy, notice } = controller;
    const showBusy = busy && (!appId || busy.appId === appId);
    const showNotice = notice && (!appId || !notice.appId || notice.appId === appId);
    if (showBusy) {
        return (
            <div className="remix-status is-busy" role="status" aria-live="polite">
                <span className="remix-spinner" aria-hidden="true" />
                {busy.label}
            </div>
        );
    }
    if (!showNotice || !notice) return null;
    return (
        <div className={`remix-status is-${notice.kind}`} role={notice.kind === 'error' ? 'alert' : 'status'} aria-live="polite">
            <span className="remix-status__text">{notice.text}</span>
            <span className="remix-status__actions">
                {notice.link && (
                    <button type="button" className="remix-link-btn" onClick={() => void openExternal(notice.link!.url)}>
                        {notice.link.label} ↗
                    </button>
                )}
                {notice.kind === 'conflict' && notice.conflicts && notice.conflicts.length > 0 && (
                    <button type="button" className="remix-link-btn" onClick={() => controller.resolveConflicts(notice.conflicts)}>
                        Resolve with the agent
                    </button>
                )}
                <button type="button" className="remix-status__dismiss" aria-label="Dismiss" title="Dismiss" onClick={controller.clearNotice}>
                    ×
                </button>
            </span>
        </div>
    );
};

/** Shown whenever the workspace holds an unfinished merge — the cue that
 *  Apply / PR are blocked until the agent resolves it. */
export const RemixConflictBanner: React.FC<{ controller: RemixWorkspaceController; record: RemixRecord }> = ({ controller, record }) => {
    const merge = controller.statusFor(record.appId)?.merge;
    const files = merge ? [...new Set([...merge.unmerged, ...merge.markers])] : [];
    if (!merge || (files.length === 0 && !merge.inProgress)) return null;
    if (files.length === 0) {
        return (
            <div className="remix-conflict remix-conflict--done" role="status">
                <strong>Merge resolved</strong> — Pull or Apply finishes it.
            </div>
        );
    }
    return (
        <div className="remix-conflict" role="alert">
            <div className="remix-conflict__text">
                <strong>Unfinished upstream merge.</strong> {files.length} file{files.length === 1 ? '' : 's'} still{' '}
                {files.length === 1 ? 'has' : 'have'} conflicts: {files.slice(0, 4).join(', ')}
                {files.length > 4 ? ` +${files.length - 4} more` : ''}. Apply and Submit PR wait until they’re resolved.
            </div>
            <button type="button" className="remix-btn remix-btn--primary" disabled={controller.agentRunning} onClick={() => controller.resolveConflicts(files)}>
                {controller.agentRunning ? 'Agent working…' : 'Resolve with the agent'}
            </button>
        </div>
    );
};

// ── Actions (+ the overflow menu) ────────────────────────────────────────────

export const RemixActions: React.FC<{
    controller: RemixWorkspaceController;
    record: RemixRecord;
    onOpenPr: () => void;
    onDelete: () => void;
    showReveal?: boolean;
}> = ({ controller, record, onOpenPr, onDelete, showReveal = true }) => {
    const status = controller.statusFor(record.appId);
    const busy = !!controller.busy;
    const blockedByAgent = controller.agentRunning;
    const conflicts = status ? status.merge.unmerged.length + status.merge.markers.length > 0 : false;
    const disabledReason = busy
        ? 'Wait for the current action to finish'
        : blockedByAgent
          ? 'The remix agent is working — wait for it to finish (or press Stop)'
          : conflicts
            ? 'Resolve the merge conflicts first'
            : undefined;
    const [menuOpen, setMenuOpen] = useState(false);
    const menuRef = useRef<HTMLDivElement>(null);
    useEffect(() => {
        if (!menuOpen) return;
        const onDown = (event: MouseEvent) => {
            if (!menuRef.current?.contains(event.target as Node)) setMenuOpen(false);
        };
        const onKey = (event: KeyboardEvent) => {
            if (event.key === 'Escape') setMenuOpen(false);
        };
        document.addEventListener('mousedown', onDown);
        document.addEventListener('keydown', onKey);
        return () => {
            document.removeEventListener('mousedown', onDown);
            document.removeEventListener('keydown', onKey);
        };
    }, [menuOpen]);

    const behind = status?.behind ?? 0;
    const target = status?.target ?? null;
    const pullLabel = target?.kind === 'tag' ? `Pull ${target.label}` : behind > 0 ? `Pull ${behind} update${behind === 1 ? '' : 's'}` : 'Pull updates';
    const dockIsRemix = remixDock(record) === 'remix';

    return (
        <div className="remix-actions">
            <button
                type="button"
                className="remix-btn remix-btn--primary"
                disabled={!!disabledReason}
                title={disabledReason ?? 'Rebuild the app from your remix and install it in your dock'}
                onClick={() => void controller.apply()}
            >
                {controller.busy?.kind === 'apply' ? 'Applying…' : 'Apply to my ChatOSS'}
            </button>
            {record.upstreamUrl && behind > 0 && (
                <button
                    type="button"
                    className="remix-btn remix-btn--accent"
                    disabled={busy || blockedByAgent || conflicts}
                    title={
                        conflicts
                            ? 'Finish the open merge first'
                            : `Merge ${target?.label ?? 'upstream'} into your remix — your changes are kept`
                    }
                    onClick={() => void controller.pull(target?.kind === 'tag' ? target.label : null)}
                >
                    {controller.busy?.kind === 'pull' ? 'Pulling…' : pullLabel}
                </button>
            )}
            {record.upstreamUrl && (
                <button
                    type="button"
                    className="remix-btn"
                    disabled={!!disabledReason}
                    title={disabledReason ?? `Send your remix to ${shortRepo(record.upstreamUrl)} as a pull request`}
                    onClick={onOpenPr}
                >
                    Submit PR…
                </button>
            )}
            <div className="remix-menu" ref={menuRef}>
                <button
                    type="button"
                    className="remix-btn remix-btn--ghost remix-btn--icon"
                    aria-haspopup="menu"
                    aria-expanded={menuOpen}
                    aria-label="More remix actions"
                    title="More"
                    onClick={() => setMenuOpen((open) => !open)}
                >
                    ⋯
                </button>
                {menuOpen && (
                    <div className="remix-menu__popover" role="menu">
                        {record.upstreamUrl && behind === 0 && (
                            <button
                                type="button"
                                role="menuitem"
                                disabled={busy || blockedByAgent || conflicts}
                                onClick={() => {
                                    setMenuOpen(false);
                                    void controller.pull(null);
                                }}
                            >
                                Pull {record.upstreamBranch ?? 'upstream'} now
                            </button>
                        )}
                        {showReveal && (
                            <button
                                type="button"
                                role="menuitem"
                                onClick={() => {
                                    setMenuOpen(false);
                                    void revealInFinder(record.folder).catch((err) => console.warn('[chatoss] remix: reveal failed', err));
                                }}
                            >
                                Reveal workspace folder
                            </button>
                        )}
                        <button
                            type="button"
                            role="menuitem"
                            disabled={busy || blockedByAgent || !dockIsRemix || !record.baseCommit}
                            title={
                                !dockIsRemix
                                    ? 'Your dock already runs the original app'
                                    : !record.baseCommit
                                      ? 'No saved copy of the original to restore'
                                      : `Reinstall ${record.appName} v${record.baseVersion} — your remix is kept`
                            }
                            onClick={() => {
                                setMenuOpen(false);
                                void controller.restoreOriginal();
                            }}
                        >
                            Restore original app
                        </button>
                        <div className="remix-menu__divider" />
                        <button
                            type="button"
                            role="menuitem"
                            className="danger"
                            disabled={busy || blockedByAgent}
                            onClick={() => {
                                setMenuOpen(false);
                                onDelete();
                            }}
                        >
                            Delete remix…
                        </button>
                    </div>
                )}
            </div>
        </div>
    );
};

// ── Delete confirmation ──────────────────────────────────────────────────────

export const RemixDeleteConfirm: React.FC<{
    controller: RemixWorkspaceController;
    record: RemixRecord;
    onDone: () => void;
}> = ({ controller, record, onDone }) => {
    const dockIsRemix = remixDock(record) === 'remix';
    const [restoreFirst, setRestoreFirst] = useState(dockIsRemix && !!record.baseCommit);
    const status = controller.statusFor(record.appId);
    const pending = status?.changedFiles.length ?? 0;
    return (
        <div className="remix-confirm" role="alertdialog" aria-label={`Delete your remix of ${record.appName}`}>
            <strong>Delete your remix of {record.appName}?</strong>
            <p>
                This deletes the workspace folder and its history
                {pending > 0 ? ` — including ${pending} file${pending === 1 ? '' : 's'} with changes you never applied` : ''}. It can’t be undone.
            </p>
            {dockIsRemix && record.baseCommit && (
                <label className="remix-confirm__check">
                    <input type="checkbox" checked={restoreFirst} onChange={(event) => setRestoreFirst(event.target.checked)} />
                    <span>Also put the original {record.appName} back in my dock</span>
                </label>
            )}
            <div className="remix-confirm__row">
                <button
                    type="button"
                    className="remix-btn remix-btn--danger"
                    disabled={!!controller.busy}
                    onClick={() => {
                        void controller.deleteRemix({ restoreFirst }).then((deleted) => {
                            if (deleted) onDone();
                        });
                    }}
                >
                    {controller.busy?.kind === 'delete' ? 'Deleting…' : 'Delete remix'}
                </button>
                <button type="button" className="remix-btn remix-btn--ghost" onClick={onDone}>
                    Cancel
                </button>
            </div>
        </div>
    );
};

// ── Changes + diffs ──────────────────────────────────────────────────────────

const STATUS_BADGE: Record<RemixChange['status'], { letter: string; label: string }> = {
    added: { letter: 'A', label: 'added' },
    untracked: { letter: 'A', label: 'new file' },
    modified: { letter: 'M', label: 'modified' },
    deleted: { letter: 'D', label: 'deleted' },
    renamed: { letter: 'R', label: 'renamed' },
    conflicted: { letter: '!', label: 'conflict' },
};

const DiffView: React.FC<{ text: string }> = ({ text }) => (
    <pre className="remix-diff">
        {text.split('\n').map((line, index) => {
            const kind = line.startsWith('+++') || line.startsWith('---')
                ? 'meta'
                : line.startsWith('+')
                  ? 'add'
                  : line.startsWith('-')
                    ? 'del'
                    : line.startsWith('@@')
                      ? 'hunk'
                      : line.startsWith('diff ') || line.startsWith('index ')
                        ? 'meta'
                        : 'ctx';
            return (
                <span key={index} className={`remix-diff__line remix-diff__line--${kind}`}>
                    {line || ' '}
                    {'\n'}
                </span>
            );
        })}
    </pre>
);

/** A list of changed files against a base, each expandable to its diff. */
export const RemixChangesList: React.FC<{
    controller: RemixWorkspaceController;
    set: RemixChangeSet | null;
    loading: boolean;
    emptyText: string;
}> = ({ controller, set, loading, emptyText }) => {
    const [open, setOpen] = useState<string | null>(null);
    const [diffs, setDiffs] = useState<Record<string, string>>({});
    useEffect(() => {
        setOpen(null);
        setDiffs({});
    }, [set]);
    if (loading && !set) return <div className="remix-empty">Reading changes…</div>;
    if (!set || set.changes.length === 0) return <div className="remix-empty">{emptyText}</div>;
    return (
        <ul className="remix-changes" aria-label="Changed files">
            {set.changes.map((change) => {
                const badge = STATUS_BADGE[change.status];
                const isOpen = open === change.path;
                return (
                    <li key={change.path} className="remix-changes__item">
                        <button
                            type="button"
                            className="remix-changes__row"
                            aria-expanded={isOpen}
                            onClick={() => {
                                if (isOpen) {
                                    setOpen(null);
                                    return;
                                }
                                setOpen(change.path);
                                if (!(change.path in diffs) && set.base) {
                                    void controller.fileDiff(set.base, change).then((text) => setDiffs((prev) => ({ ...prev, [change.path]: text })));
                                }
                            }}
                        >
                            <span className={`remix-badge remix-badge--${change.status}`} title={badge.label}>
                                {badge.letter}
                            </span>
                            <span className="remix-changes__path" title={change.oldPath ? `${change.oldPath} → ${change.path}` : change.path}>
                                {change.oldPath ? `${change.oldPath} → ${change.path}` : change.path}
                            </span>
                            <span className="remix-changes__chevron" aria-hidden="true">
                                {isOpen ? '▾' : '▸'}
                            </span>
                        </button>
                        {isOpen && (change.path in diffs ? <DiffView text={diffs[change.path]} /> : <div className="remix-empty">Loading diff…</div>)}
                    </li>
                );
            })}
        </ul>
    );
};

/** Load a change set whenever `reloadKey` moves. */
export const useRemixChanges = (
    controller: RemixWorkspaceController,
    against: 'upstream' | 'applied' | 'original',
    reloadKey: unknown,
    enabled = true,
): { set: RemixChangeSet | null; loading: boolean } => {
    const [set, setSet] = useState<RemixChangeSet | null>(null);
    const [loading, setLoading] = useState(false);
    const { listChanges } = controller;
    useEffect(() => {
        if (!enabled) return;
        let cancelled = false;
        setLoading(true);
        void listChanges(against).then((next) => {
            if (cancelled) return;
            setSet(next);
            setLoading(false);
        });
        return () => {
            cancelled = true;
        };
    }, [listChanges, against, reloadKey, enabled]);
    return { set, loading };
};

// ── PR review sheet ──────────────────────────────────────────────────────────

export const RemixPrSheet: React.FC<{
    controller: RemixWorkspaceController;
    record: RemixRecord;
    requests: string[];
    onClose: () => void;
}> = ({ controller, record, requests, onClose }) => {
    const { set, loading } = useRemixChanges(controller, 'upstream', record.updatedAt);
    const defaultBody = useMemo(() => {
        const lines = [`Remixed in ChatOSS.`];
        if (requests.length > 0) lines.push('', 'What changed:', ...requests.map((request) => `- ${request}`));
        return lines.join('\n');
    }, [requests]);
    const [title, setTitle] = useState(() => defaultPrTitle(record));
    const [body, setBody] = useState(defaultBody);
    const [touched, setTouched] = useState(false);
    useEffect(() => {
        if (!touched) setBody(defaultBody);
    }, [defaultBody, touched]);
    const { prDraft, clearPrDraft } = controller;
    useEffect(() => {
        if (!prDraft) return;
        if (prDraft.title) setTitle(prDraft.title);
        if (prDraft.body) setBody(prDraft.body);
        setTouched(true);
        clearPrDraft();
    }, [prDraft, clearPrDraft]);
    const count = set?.changes.length ?? 0;
    const submitting = controller.busy?.kind === 'pr';
    const nothing = !loading && set !== null && count === 0;
    return (
        <div className="remix-sheet" role="dialog" aria-label="Submit a pull request">
            <div className="remix-sheet__head">
                <strong>Submit a pull request</strong>
                <span className="remix-sheet__sub">to {record.upstreamUrl ? shortRepo(record.upstreamUrl) : 'the app repo'}</span>
            </div>
            <div className="remix-sheet__section">
                <span className="remix-sheet__label">
                    {loading && !set ? 'Reading what the PR will change…' : `This PR changes ${count} file${count === 1 ? '' : 's'}`}
                </span>
                <RemixChangesList
                    controller={controller}
                    set={set}
                    loading={loading}
                    emptyText="Your remix matches upstream — there is nothing to submit yet."
                />
            </div>
            <label className="remix-sheet__label" htmlFor={`remix-pr-title-${record.appId}`}>
                Title
            </label>
            <input
                id={`remix-pr-title-${record.appId}`}
                className="remix-input"
                value={title}
                onChange={(event) => setTitle(event.target.value)}
                placeholder={defaultPrTitle(record)}
            />
            <div className="remix-sheet__label-row">
                <label className="remix-sheet__label" htmlFor={`remix-pr-body-${record.appId}`}>
                    Description
                </label>
                <button
                    type="button"
                    className="remix-link-btn"
                    disabled={controller.prDrafting || controller.agentRunning}
                    onClick={controller.draftPrDescription}
                    title="Ask the remix agent to summarize the changes"
                >
                    {controller.prDrafting ? 'The agent is drafting…' : 'Draft with the agent'}
                </button>
            </div>
            <textarea
                id={`remix-pr-body-${record.appId}`}
                className="remix-input remix-input--area"
                rows={5}
                value={body}
                onChange={(event) => {
                    setTouched(true);
                    setBody(event.target.value);
                }}
            />
            <p className="remix-sheet__note">
                Submitting commits your changes, pushes them to your fork (or to the repo itself if you can write to it), and opens the pull request with the GitHub CLI.
            </p>
            <div className="remix-sheet__row">
                <button
                    type="button"
                    className="remix-btn remix-btn--primary"
                    disabled={submitting || nothing || !!controller.busy || controller.agentRunning}
                    onClick={() => {
                        void controller.submitPr(title.trim(), body).then((submitted) => {
                            if (submitted) onClose();
                        });
                    }}
                >
                    {submitting ? 'Submitting…' : 'Submit pull request'}
                </button>
                <button
                    type="button"
                    className="remix-btn remix-btn--ghost"
                    onClick={() => {
                        if (controller.prDrafting) controller.clearPrDraft();
                        onClose();
                    }}
                >
                    Cancel
                </button>
            </div>
        </div>
    );
};

// ── The app picker ───────────────────────────────────────────────────────────

export const RemixPicker: React.FC<{
    controller: RemixWorkspaceController;
    apps: ExternalAppRecord[];
    onPicked?: () => void;
    onOpenApps?: () => void;
}> = ({ controller, apps, onPicked, onOpenApps }) => {
    const byId = useMemo(() => new Map(apps.map((app) => [app.id, app])), [apps]);
    const remixedIds = useMemo(() => new Set(controller.records.map((record) => record.appId)), [controller.records]);
    const others = useMemo(
        () => [...apps].filter((app) => !remixedIds.has(app.id)).sort((a, b) => b.installedAt - a.installedAt),
        [apps, remixedIds],
    );
    const busyFor = (appId: string) => controller.busy?.kind === 'select' && controller.busy.appId === appId;
    const pick = (appId: string) => {
        void controller.select(appId).then((record) => {
            if (record) onPicked?.();
        });
    };
    return (
        <div className="remix-panel__section">
            <h3 className="remix-panel__heading">Remix an app</h3>
            <p className="remix-panel__blurb">
                Get your own copy of an installed app to change with the agent. You can keep pulling the author’s updates without
                losing your changes, and send your changes back to the app’s repo as a pull request.
            </p>
            <RemixNoticeLine controller={controller} />
            {controller.records.length > 0 && (
                <>
                    <h4 className="remix-panel__subheading">Your remixes</h4>
                    <ul className="remix-app-list">
                        {controller.records.map((record) => {
                            const app = byId.get(record.appId) ?? null;
                            const dock = remixDock(record);
                            return (
                                <li key={record.appId} className={`remix-app-row ${controller.active?.appId === record.appId ? 'is-active' : ''}`}>
                                    <RemixAppIcon app={app} name={record.appName} />
                                    <span className="remix-app-meta">
                                        <span className="remix-app-name">{record.appName}</span>
                                        <span className="remix-app-sub">
                                            {!app
                                                ? 'App not installed — Apply reinstalls it'
                                                : dock === 'remix'
                                                  ? 'Your dock runs this remix'
                                                  : 'Your dock runs the original'}
                                            {' · '}
                                            {record.upstreamUrl ? shortRepo(record.upstreamUrl) : 'local-only'}
                                        </span>
                                    </span>
                                    <button type="button" className="remix-btn" disabled={!!controller.busy} onClick={() => pick(record.appId)}>
                                        {busyFor(record.appId) ? 'Opening…' : controller.active?.appId === record.appId ? 'Back to it' : 'Open'}
                                    </button>
                                </li>
                            );
                        })}
                    </ul>
                </>
            )}
            <h4 className="remix-panel__subheading">{controller.records.length > 0 ? 'Remix another app' : 'Installed apps'}</h4>
            {apps.length === 0 ? (
                <div className="remix-panel__empty">
                    <p>No .aip apps are installed yet. Get one from the Store, then come back to remix it.</p>
                    {onOpenApps && (
                        <button type="button" className="remix-btn" onClick={onOpenApps}>
                            Open the Store
                        </button>
                    )}
                </div>
            ) : others.length === 0 ? (
                <p className="remix-panel__muted">Every installed app already has a remix.</p>
            ) : (
                <ul className="remix-app-list">
                    {others.map((app) => (
                        <li key={app.id} className="remix-app-row">
                            <RemixAppIcon app={app} name={app.manifest.name} />
                            <span className="remix-app-meta">
                                <span className="remix-app-name">{app.manifest.name}</span>
                                <span className="remix-app-sub">
                                    v{app.manifest.version}
                                    {' · '}
                                    {app.sourceRepoUrl ? shortRepo(app.sourceRepoUrl) : 'installed from a file — your remix stays on this computer'}
                                </span>
                            </span>
                            <button type="button" className="remix-btn remix-btn--primary" disabled={!!controller.busy} onClick={() => pick(app.id)}>
                                {busyFor(app.id) ? 'Preparing…' : 'Remix'}
                            </button>
                        </li>
                    ))}
                </ul>
            )}
        </div>
    );
};
