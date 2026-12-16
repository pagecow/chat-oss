import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
    gitCommit,
    gitDiscard,
    gitGraph,
    gitResolveConflict,
    gitStage,
    gitUnstage,
    type GitConflictResolution,
    type GitGraphCommit,
    type GitStatusEntry,
} from '../lib/desktop';
import FileIcon from '../components/FileIcon';
import { baseName, dirName, toPosix } from '../lib/paths';
import { gitLetterClass } from './ideModel';
import {
    groupSourceControl,
    commitDisplayRefs,
    hasStagedChanges,
    sourceControlLetter,
    sourceControlTotal,
    workingTreeChanges,
    type SourceControlGroups,
} from './sourceControlModel';

interface SourceControlPanelProps {
    root: string | null;
    isRepo: boolean;
    branch: string | null;
    entries: GitStatusEntry[];
    onRefresh: () => void;
    onOpenFile: (absolutePath: string) => void;
}

type SectionKey = keyof SourceControlGroups;
type CommitMode = 'smart' | 'staged' | 'all';
interface RowAction {
    label: React.ReactNode;
    title: string;
    onClick: () => void;
    danger?: boolean;
}

const Icon: React.FC<{ children: React.ReactNode }> = ({ children }) => (
    <svg width="15" height="15" viewBox="0 0 16 16" fill="none" aria-hidden="true">{children}</svg>
);
const CheckIcon = () => <Icon><path d="m3.5 8.2 2.8 2.8 6.2-6" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" /></Icon>;
const PlusIcon = () => <Icon><path d="M8 3.2v9.6M3.2 8h9.6" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" /></Icon>;
const MinusIcon = () => <Icon><path d="M3.2 8h9.6" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" /></Icon>;
const RefreshIcon = () => <Icon><path d="M13.2 5A5.5 5.5 0 1 0 13 10.5" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" /><path d="M13.2 2.5V5h-2.5" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" strokeLinejoin="round" /></Icon>;
const OpenIcon = () => <Icon><path d="M9 2.5h4.5V7M13.2 2.8 8.2 7.8" stroke="currentColor" strokeWidth="1.25" strokeLinecap="round" strokeLinejoin="round" /><path d="M12.5 9.5v3a1 1 0 0 1-1 1h-8a1 1 0 0 1-1-1v-8a1 1 0 0 1 1-1h3" stroke="currentColor" strokeWidth="1.25" strokeLinecap="round" /></Icon>;
const DiscardIcon = () => <Icon><path d="M3 4.2a5.5 5.5 0 1 1-.3 6.6M3 2.5v3h3" stroke="currentColor" strokeWidth="1.25" strokeLinecap="round" strokeLinejoin="round" /><path d="m6.2 6.2 3.6 3.6m0-3.6-3.6 3.6" stroke="currentColor" strokeWidth="1.15" strokeLinecap="round" /></Icon>;
const BranchIcon = () => <Icon><circle cx="4.5" cy="3.5" r="1.5" stroke="currentColor" strokeWidth="1.2" /><circle cx="11.5" cy="5" r="1.5" stroke="currentColor" strokeWidth="1.2" /><circle cx="4.5" cy="12.5" r="1.5" stroke="currentColor" strokeWidth="1.2" /><path d="M4.5 5v6M11.5 6.5c0 2-2 2.3-3.5 2.8S4.5 10 4.5 11" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" /></Icon>;
const ChevronIcon: React.FC<{ open: boolean }> = ({ open }) => <Icon><path className={open ? 'is-open' : ''} d="m6 3.5 4.5 4.5L6 12.5" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" /></Icon>;

const absoluteFor = (root: string, path: string): string =>
    `${root.replace(/[\\/]+$/, '')}/${toPosix(path).replace(/^\/+/, '')}`;

const rowLabel = (entry: GitStatusEntry): { dir: string; base: string } => {
    const posix = toPosix(entry.path);
    const base = baseName(posix);
    const dir = dirName(posix);
    return { dir: dir ? dir.replace(/\/$/, '') : '', base };
};

const formatGraphDate = (iso: string): string => {
    const date = new Date(iso);
    if (Number.isNaN(date.getTime())) return '';
    return new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric' }).format(date);
};

/** VS Code-style Source Control: a compact commit composer, grouped working-tree
 *  changes with hover actions, and real recent history. Every mutation goes
 *  through a bounded native git command with literal pathspecs. */
const SourceControlPanel: React.FC<SourceControlPanelProps> = ({ root, isRepo, branch, entries, onRefresh, onOpenFile }) => {
    const [message, setMessage] = useState('');
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const [notice, setNotice] = useState<string | null>(null);
    const [commitMenu, setCommitMenu] = useState(false);
    const [collapsed, setCollapsed] = useState<Record<SectionKey, boolean>>({ conflicts: false, staged: false, changes: false, untracked: false });
    const [graphOpen, setGraphOpen] = useState(true);
    const [graph, setGraph] = useState<GitGraphCommit[]>([]);
    const [graphLoading, setGraphLoading] = useState(false);
    const [graphError, setGraphError] = useState<string | null>(null);
    const [graphSeq, setGraphSeq] = useState(0);
    const commitMenuRef = useRef<HTMLDivElement | null>(null);
    const groups = useMemo(() => groupSourceControl(entries), [entries]);
    const workingChanges = useMemo(() => workingTreeChanges(groups), [groups]);
    const total = sourceControlTotal(groups);
    const staged = hasStagedChanges(groups);
    const commitShortcut = /Mac|iPhone|iPad/.test(navigator.platform) ? '⌘Enter' : 'Ctrl+Enter';

    useEffect(() => {
        if (!commitMenu) return;
        const close = (event: MouseEvent) => {
            if (!commitMenuRef.current?.contains(event.target as Node)) setCommitMenu(false);
        };
        const escape = (event: KeyboardEvent) => {
            if (event.key === 'Escape') setCommitMenu(false);
        };
        document.addEventListener('mousedown', close);
        document.addEventListener('keydown', escape);
        return () => {
            document.removeEventListener('mousedown', close);
            document.removeEventListener('keydown', escape);
        };
    }, [commitMenu]);

    useEffect(() => {
        const nudge = () => setGraphSeq((value) => value + 1);
        window.addEventListener('chatoss:git-refresh', nudge);
        return () => window.removeEventListener('chatoss:git-refresh', nudge);
    }, []);

    useEffect(() => {
        setGraph([]);
        setGraphError(null);
    }, [root]);

    useEffect(() => {
        if (!root || !isRepo || !graphOpen) return;
        let cancelled = false;
        setGraphLoading(true);
        setGraphError(null);
        void gitGraph(root, 30).then((commits) => {
            if (!cancelled) setGraph(commits);
        }).catch((cause) => {
            if (!cancelled) setGraphError(cause instanceof Error ? cause.message.replace(/^GIT_ERROR:\s*/, '') : String(cause));
        }).finally(() => {
            if (!cancelled) setGraphLoading(false);
        });
        return () => { cancelled = true; };
    }, [root, isRepo, graphOpen, graphSeq]);

    const refresh = (): void => {
        window.dispatchEvent(new Event('chatoss:git-refresh'));
        window.dispatchEvent(new Event('chatoss:files-changed'));
        onRefresh();
    };

    const run = async (action: () => Promise<void>): Promise<void> => {
        if (busy) return;
        setBusy(true);
        setError(null);
        setNotice(null);
        try {
            await action();
            refresh();
        } catch (cause) {
            setError(cause instanceof Error ? cause.message.replace(/^GIT_ERROR:\s*/, '') : String(cause));
        } finally {
            setBusy(false);
        }
    };

    const stage = (paths: string[]): Promise<void> => run(async () => {
        if (root && paths.length > 0) await gitStage(paths, root);
    });
    const unstage = (paths: string[]): Promise<void> => run(async () => {
        if (root && paths.length > 0) await gitUnstage(paths, root);
    });
    const discard = (entry: GitStatusEntry): Promise<void> => {
        if (!window.confirm(`Discard unstaged changes in ${entry.path}? This cannot be undone.`)) return Promise.resolve();
        return run(async () => {
            if (root) await gitDiscard(entry.path, root);
        });
    };
    const resolve = (entry: GitStatusEntry, resolution: GitConflictResolution): Promise<void> => run(async () => {
        if (!root) return;
        await gitResolveConflict(entry.path, resolution, root);
        setNotice(`Resolved ${baseName(entry.path)} with ${resolution === 'both' ? 'both sides' : resolution}.`);
        onOpenFile(absoluteFor(root, entry.path));
    });

    const commit = async (mode: CommitMode = 'smart'): Promise<void> => {
        const effectiveMode = mode === 'smart' ? (staged ? 'staged' : 'all') : mode;
        if (!root || !message.trim() || total === 0 || groups.conflicts.length > 0 || busy) return;
        if (effectiveMode === 'staged' && !staged) return;
        setCommitMenu(false);
        setBusy(true);
        setError(null);
        setNotice(null);
        try {
            if (effectiveMode === 'all') {
                const paths = workingChanges.map((entry) => entry.path);
                if (paths.length > 0) await gitStage(paths, root);
            }
            const summary = await gitCommit(message, root);
            setMessage('');
            setNotice(summary || 'Committed changes.');
            refresh();
        } catch (cause) {
            setError(cause instanceof Error ? cause.message.replace(/^GIT_ERROR:\s*/, '') : String(cause));
        } finally {
            setBusy(false);
        }
    };

    const renderRow = (entry: GitStatusEntry, section: SectionKey, actions: RowAction[]) => {
        const { dir, base } = rowLabel(entry);
        const letter = sourceControlLetter(entry, section);
        return (
            <div className="code-source-row" key={`${section}:${entry.path}`}>
                <button
                    type="button"
                    className="code-source-open"
                    title={`Open ${entry.path}`}
                    onClick={() => root && onOpenFile(absoluteFor(root, entry.path))}
                >
                    <FileIcon name={base} size={16} />
                    <span className="code-source-path">
                        <span className="code-source-base">{base}</span>
                        {dir && <span className="code-source-dir">{dir}</span>}
                    </span>
                </button>
                <span className="code-source-actions">
                    {actions.map((item) => (
                        <button
                            key={item.title}
                            type="button"
                            className={`code-source-action ${item.danger ? 'is-danger' : ''}`}
                            title={item.title}
                            aria-label={`${item.title} ${entry.path}`}
                            disabled={busy}
                            onClick={item.onClick}
                        >
                            {item.label}
                        </button>
                    ))}
                </span>
                <span
                    className={`code-source-letter code-changes-letter--${gitLetterClass(letter)}`}
                    title={section === 'conflicts' ? 'Merge conflict' : section === 'staged' ? 'Index status' : 'Working tree status'}
                >
                    {letter}
                </span>
            </div>
        );
    };

    const renderSection = (key: SectionKey, title: string, items: GitStatusEntry[], actionsFor: (entry: GitStatusEntry) => RowAction[], bulk?: RowAction) => {
        if (items.length === 0) return null;
        const isOpen = !collapsed[key];
        return (
            <section className="code-source-section">
                <div className="code-source-section-head">
                    <button
                        type="button"
                        className="code-source-section-toggle"
                        aria-expanded={isOpen}
                        onClick={() => setCollapsed((previous) => ({ ...previous, [key]: !previous[key] }))}
                    >
                        <ChevronIcon open={isOpen} />
                        <span>{title}</span>
                        <span className="code-source-count">{items.length}</span>
                    </button>
                    {bulk && (
                        <button type="button" className="code-source-bulk" title={bulk.title} aria-label={bulk.title} disabled={busy} onClick={bulk.onClick}>
                            {bulk.label}
                        </button>
                    )}
                </div>
                {isOpen && <div className="code-source-list">{items.map((entry) => renderRow(entry, key, actionsFor(entry)))}</div>}
            </section>
        );
    };

    const commitDisabled = busy || !message.trim() || total === 0 || groups.conflicts.length > 0;
    const openAction = (entry: GitStatusEntry): RowAction => ({
        label: <OpenIcon />, title: 'Open File', onClick: () => root && onOpenFile(absoluteFor(root, entry.path)),
    });
    const stageAction = (entry: GitStatusEntry): RowAction => ({ label: <PlusIcon />, title: 'Stage Changes', onClick: () => void stage([entry.path]) });
    const unstageAction = (entry: GitStatusEntry): RowAction => ({ label: <MinusIcon />, title: 'Unstage Changes', onClick: () => void unstage([entry.path]) });

    return (
        <section className="code-source" aria-label="Source Control">
            <div className="code-explorer-head code-source-head">
                <span className="code-explorer-title">Source Control</span>
                <div className="code-source-toolbar">
                    <button type="button" title={staged ? 'Commit staged changes' : 'Commit all changes'} aria-label="Commit" disabled={commitDisabled} onClick={() => void commit('smart')}><CheckIcon /></button>
                    <button type="button" title="Refresh" aria-label="Refresh git status" disabled={busy} onClick={() => void run(async () => {})}><RefreshIcon /></button>
                </div>
            </div>
            {!isRepo ? (
                <div className="code-source-empty">This folder is not a git repository. Open a repository to stage, commit, and inspect its history.</div>
            ) : (
                <>
                    <div className="code-source-commit">
                        <div className="code-source-message-wrap">
                            <textarea
                                value={message}
                                rows={1}
                                placeholder={`Message (${commitShortcut} to commit on "${branch ?? 'HEAD'}")`}
                                aria-label="Commit message"
                                disabled={busy}
                                onChange={(event) => setMessage(event.target.value)}
                                onKeyDown={(event) => {
                                    if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
                                        event.preventDefault();
                                        void commit('smart');
                                    }
                                }}
                            />
                        </div>
                        <div className="code-source-commit-split" ref={commitMenuRef}>
                            <button type="button" className="code-source-commit-btn" disabled={commitDisabled} onClick={() => void commit('smart')}>
                                <CheckIcon /><span>{staged ? 'Commit' : 'Commit All'}</span>
                            </button>
                            <button
                                type="button"
                                className="code-source-commit-menu-btn"
                                aria-label="Commit options"
                                aria-expanded={commitMenu}
                                disabled={commitDisabled}
                                onClick={() => setCommitMenu((value) => !value)}
                            >
                                <ChevronIcon open />
                            </button>
                            {commitMenu && (
                                <div className="code-source-commit-menu" role="menu">
                                    <button type="button" role="menuitem" disabled={!staged} onClick={() => void commit('staged')}>Commit Staged</button>
                                    <button type="button" role="menuitem" onClick={() => void commit('all')}>Commit All Changes</button>
                                </div>
                            )}
                        </div>
                        {groups.conflicts.length > 0 && <div className="code-source-commit-hint">Resolve merge conflicts before committing.</div>}
                    </div>
                    {error && <div className="code-source-error" role="alert">{error}</div>}
                    {notice && !error && <div className="code-source-notice" role="status">{notice}</div>}
                    <div className="code-source-scroll">
                        {total === 0 && <div className="code-source-empty">No changes in this repository.</div>}
                        {renderSection('conflicts', 'Merge Conflicts', groups.conflicts, (entry) => [
                            openAction(entry),
                            { label: 'Current', title: 'Accept Current', onClick: () => void resolve(entry, 'current') },
                            { label: 'Incoming', title: 'Accept Incoming', onClick: () => void resolve(entry, 'incoming') },
                            { label: 'Both', title: 'Accept Both', onClick: () => void resolve(entry, 'both') },
                        ])}
                        {renderSection('staged', 'Staged Changes', groups.staged, (entry) => [openAction(entry), unstageAction(entry)], {
                            label: <MinusIcon />, title: 'Unstage All Changes', onClick: () => void unstage(groups.staged.map((entry) => entry.path)),
                        })}
                        {renderSection('changes', 'Changes', workingChanges, (entry) => entry.untracked ? [openAction(entry), stageAction(entry)] : [
                            openAction(entry),
                            { label: <DiscardIcon />, title: 'Discard Changes', danger: true, onClick: () => void discard(entry) },
                            stageAction(entry),
                        ], {
                            label: <PlusIcon />, title: 'Stage All Changes', onClick: () => void stage(workingChanges.map((entry) => entry.path)),
                        })}

                        <section className="code-source-section code-source-graph">
                            <div className="code-source-section-head">
                                <button type="button" className="code-source-section-toggle" aria-expanded={graphOpen} onClick={() => setGraphOpen((value) => !value)}>
                                    <ChevronIcon open={graphOpen} /><BranchIcon /><span>Graph</span>
                                </button>
                                <span className="code-source-graph-auto">Auto</span>
                                <button type="button" className="code-source-bulk" title="Refresh commit graph" aria-label="Refresh commit graph" disabled={graphLoading} onClick={() => setGraphSeq((value) => value + 1)}><RefreshIcon /></button>
                            </div>
                            {graphOpen && (
                                <div className="code-source-graph-list">
                                    {graphLoading && graph.length === 0 && <div className="code-source-graph-empty">Loading history…</div>}
                                    {graphError && <div className="code-source-graph-empty">{graphError}</div>}
                                    {!graphLoading && !graphError && graph.length === 0 && <div className="code-source-graph-empty">No commits yet.</div>}
                                    {graph.map((commit) => (
                                        <div className="code-source-commit-row" key={commit.hash} title={`${commit.hash}\n${commit.author} <${commit.email}>\n${commit.date}`}>
                                            <span className="code-source-graph-dot" aria-hidden="true" />
                                            <div className="code-source-commit-copy">
                                                <div className="code-source-commit-subject">{commit.subject}</div>
                                                <div className="code-source-commit-meta">{commit.author} · {formatGraphDate(commit.date)}</div>
                                            </div>
                                            <div className="code-source-commit-refs">
                                                {commitDisplayRefs(commit.refs).slice(0, 2).map((ref) => <span className={commit.refs.some((value) => value.includes('HEAD') && value.includes(ref)) ? 'is-head' : ''} key={ref}>{ref}</span>)}
                                            </div>
                                        </div>
                                    ))}
                                </div>
                            )}
                        </section>
                    </div>
                    <div className="code-source-branch" title={branch ? `On branch ${branch}` : 'Detached HEAD'}>
                        <BranchIcon /><span className="code-source-branch-name">{branch ?? 'detached HEAD'}</span>
                        <span className="code-source-branch-count">{total === 0 ? 'Clean' : `${total} pending`}</span>
                    </div>
                </>
            )}
        </section>
    );
};

export default SourceControlPanel;
