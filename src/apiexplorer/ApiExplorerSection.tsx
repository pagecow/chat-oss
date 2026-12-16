import React, { useEffect, useMemo, useState } from 'react';
import { useApiExplorerSources } from './useApiExplorerSources';
import {
    filterEntries,
    groupEntries,
    snippetFor,
    SOURCE_LABEL,
    type ApiEntry,
    type EntrySource,
    type SourceFilter,
} from './apiExplorerIndex';
import './apiexplorer.css';

// The API Explorer — every API available on this machine in one place: the
// platform surface, each app's exported and requested APIs, the global tool set
// the agents see, and this build. Follows the repo's section convention
// (AGENTS.md): sidebar + content, left to right.
//
// 🔴 A BUILT-IN, not a .aip app — see apiExplorerIndex.ts's header for why.

const SidebarIcon: React.FC = () => (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <rect x="1.5" y="2.5" width="13" height="11" rx="2" stroke="currentColor" strokeWidth="1.3" />
        <path d="M6 2.5v11" stroke="currentColor" strokeWidth="1.3" />
    </svg>
);

const FILTERS: { id: SourceFilter; label: string }[] = [
    { id: 'all', label: 'All' },
    { id: 'platform', label: 'Platform' },
    { id: 'app', label: 'Apps' },
    { id: 'tool', label: 'Tools' },
    { id: 'machine', label: 'Machine' },
];

const Badges: React.FC<{ entry: ApiEntry }> = ({ entry }) => (
    <div className="ax-badges">
        <span className={`ax-badge ${entry.capability ? 'ax-badge--cap' : 'ax-badge--ok'}`}>
            {entry.capability ? `needs "${entry.capability}"` : 'no capability'}
        </span>
        <span className={`ax-badge ${entry.headless ? 'ax-badge--ok' : 'ax-badge--warn'}`}>
            {entry.headless ? 'works headless' : 'needs a window'}
        </span>
        {entry.prompts && <span className="ax-badge ax-badge--warn">may prompt</span>}
        <span className={`ax-badge ${entry.mutating ? 'ax-badge--warn' : 'ax-badge--ok'}`}>
            {entry.mutating ? 'mutating' : 'read-only'}
        </span>
    </div>
);

const ApiExplorerSection: React.FC = () => {
    const { entries, machine, loading, error, refresh } = useApiExplorerSources();
    const [collapsed, setCollapsed] = useState(false);
    const [query, setQuery] = useState('');
    const [source, setSource] = useState<SourceFilter>('all');
    const [selectedId, setSelectedId] = useState<string | null>(null);
    const [tryResult, setTryResult] = useState<{ ok: boolean; text: string } | null>(null);
    const [copied, setCopied] = useState(false);

    const filtered = useMemo(() => filterEntries(entries, query, source), [entries, query, source]);
    const groups = useMemo(() => groupEntries(filtered), [filtered]);

    const selected = useMemo(
        () => filtered.find((e) => e.id === selectedId) ?? filtered[0] ?? null,
        [filtered, selectedId],
    );

    // A new selection invalidates the previous Try-it result and copy state.
    useEffect(() => {
        setTryResult(null);
        setCopied(false);
    }, [selected?.id]);

    // ⌘B toggles the sidebar — same as every other section.
    useEffect(() => {
        const onKeyDown = (event: KeyboardEvent) => {
            if (!(event.metaKey || event.ctrlKey) || event.shiftKey || event.altKey) return;
            if (event.key.toLowerCase() !== 'b') return;
            event.preventDefault();
            setCollapsed((v) => !v);
        };
        window.addEventListener('keydown', onKeyDown);
        return () => window.removeEventListener('keydown', onKeyDown);
    }, []);

    const runTryIt = async () => {
        if (!selected?.tryIt || selected.tryIt.kind !== 'platform') return;
        const { namespaceId, methodName } = selected.tryIt;
        setTryResult(null);
        try {
            // The Explorer is a built-in, so it calls the host modules the bridge
            // wraps rather than the bridge itself. Only READ-ONLY methods reach
            // here (buildIndex withholds tryIt for anything mutating), and only
            // the handful with a genuinely useful zero-argument answer.
            const bridgeless: Record<string, () => Promise<unknown>> = {
                'platform.info': async () => machine,
                'platform.apis': async () => `${entries.filter((e) => e.source === 'platform').length} documented methods`,
                'apps.listApis': async () => {
                    const { listAppApis } = await import('../lib/appToAppApi');
                    return await listAppApis();
                },
                'boards.list': async () => {
                    const { listBoards } = await import('../lib/boardsApi');
                    return listBoards();
                },
                'boards.toolDefs': async () => {
                    const { boardToolDefs } = await import('../lib/boardToolDefs');
                    return boardToolDefs.map((d) => d.function.name);
                },
            };
            const runner = bridgeless[`${namespaceId}.${methodName}`];
            if (!runner) {
                setTryResult({
                    ok: false,
                    text: 'Try it is only wired for methods that answer with no arguments. Copy the snippet and run it from your own app.',
                });
                return;
            }
            const value = await runner();
            setTryResult({ ok: true, text: JSON.stringify(value, null, 2) });
        } catch (err) {
            setTryResult({ ok: false, text: err instanceof Error ? err.message : String(err) });
        }
    };

    const counts = useMemo(() => {
        const by: Partial<Record<EntrySource, number>> = {};
        for (const e of entries) by[e.source] = (by[e.source] ?? 0) + 1;
        return by;
    }, [entries]);

    return (
        <div className={`ax-shell ${collapsed ? 'ax-shell--collapsed' : ''}`}>
            <div className="window-controls">
                <button
                    className="win-btn"
                    type="button"
                    aria-label={collapsed ? 'Show sidebar' : 'Hide sidebar'}
                    title={collapsed ? 'Show sidebar' : 'Hide sidebar'}
                    onClick={() => setCollapsed((v) => !v)}
                >
                    <SidebarIcon />
                </button>
            </div>

            <aside className="ax-sidebar">
                <div className="ax-sidebar-head">
                    <h1 className="ax-title">API Explorer</h1>
                    <p className="ax-blurb">
                        Every API on this machine: the platform surface, each app&rsquo;s exported APIs, the tools your
                        agents can call, and this build.
                    </p>
                </div>

                <input
                    className="ax-search"
                    type="search"
                    placeholder="Search methods, descriptions, capabilities"
                    aria-label="Search the API index"
                    value={query}
                    onChange={(e) => setQuery(e.target.value)}
                />

                <div className="ax-filters" role="tablist" aria-label="Filter by source">
                    {FILTERS.map((f) => (
                        <button
                            key={f.id}
                            type="button"
                            role="tab"
                            aria-selected={source === f.id}
                            className={`ax-filter ${source === f.id ? 'is-active' : ''}`}
                            onClick={() => setSource(f.id)}
                        >
                            {f.label}
                            {f.id !== 'all' && counts[f.id as EntrySource] ? (
                                <span className="ax-filter-count">{counts[f.id as EntrySource]}</span>
                            ) : null}
                        </button>
                    ))}
                </div>

                <div className="ax-list">
                    {loading && <div className="ax-empty">Loading the API index…</div>}
                    {error && <div className="ax-error">{error}</div>}
                    {!loading && !error && groups.length === 0 && (
                        <div className="ax-empty">Nothing matches &ldquo;{query}&rdquo;.</div>
                    )}
                    {groups.map((group, i) => {
                        const prev = groups[i - 1];
                        const showSourceLabel = !prev || prev.source !== group.source;
                        return (
                            <React.Fragment key={group.groupId}>
                                {showSourceLabel && <div className="ax-source-label">{SOURCE_LABEL[group.source]}</div>}
                                <div className="ax-group-label">{group.groupLabel}</div>
                                {group.entries.map((entry) => (
                                    <button
                                        key={entry.id}
                                        type="button"
                                        className={`ax-row ${selected?.id === entry.id ? 'is-selected' : ''}`}
                                        onClick={() => setSelectedId(entry.id)}
                                    >
                                        <span className="ax-row-name">{entry.title}</span>
                                        <span className="ax-row-desc">{entry.description}</span>
                                    </button>
                                ))}
                            </React.Fragment>
                        );
                    })}
                </div>

                <div className="ax-sidebar-foot">
                    {machine ? `ChatOSS ${machine.version || '(dev)'} · ${machine.os}` : '—'}
                    <button type="button" className="ax-refresh" onClick={refresh} title="Reload the index">
                        ↻
                    </button>
                </div>
            </aside>

            <main className="ax-detail">
                {!selected ? (
                    <div className="ax-detail-empty">
                        <h2>API Explorer</h2>
                        <p>Pick a method on the left to see its signature, what it requires, and how to call it.</p>
                    </div>
                ) : (
                    <>
                        <header className="ax-detail-head">
                            <div className="ax-detail-eyebrow">{selected.groupLabel}</div>
                            <h2 className="ax-detail-title">{selected.title}</h2>
                            {selected.signature && <code className="ax-signature">{selected.signature}</code>}
                            <p className="ax-detail-desc">{selected.description}</p>
                            <Badges entry={selected} />
                        </header>

                        {selected.detail && (
                            <table className="ax-facts">
                                <tbody>
                                    {Object.entries(selected.detail)
                                        .filter(([, v]) => v !== undefined && v !== '')
                                        .map(([k, v]) => (
                                            <tr key={k}>
                                                <th scope="row">{k}</th>
                                                <td>{typeof v === 'boolean' ? (v ? 'Yes' : 'No') : v}</td>
                                            </tr>
                                        ))}
                                </tbody>
                            </table>
                        )}

                        <section className="ax-snippet-block">
                            <div className="ax-snippet-head">
                                <h3>Code snippet</h3>
                                <button
                                    type="button"
                                    className="ax-btn"
                                    onClick={() => {
                                        void navigator.clipboard
                                            ?.writeText(snippetFor(selected))
                                            .then(() => setCopied(true))
                                            .catch(() => setCopied(false));
                                    }}
                                >
                                    {copied ? 'Copied' : 'Copy'}
                                </button>
                            </div>
                            <pre className="ax-snippet">{snippetFor(selected)}</pre>
                        </section>

                        {selected.tryIt && (
                            <section className="ax-tryit">
                                <div className="ax-snippet-head">
                                    <h3>Try it</h3>
                                    <button type="button" className="ax-btn ax-btn--primary" onClick={() => void runTryIt()}>
                                        Run
                                    </button>
                                </div>
                                <p className="ax-tryit-note">
                                    Read-only calls only — nothing here changes your data.
                                </p>
                                {tryResult && (
                                    <pre className={`ax-snippet ${tryResult.ok ? '' : 'ax-snippet--error'}`}>
                                        {tryResult.text}
                                    </pre>
                                )}
                            </section>
                        )}
                    </>
                )}
            </main>
        </div>
    );
};

export default ApiExplorerSection;
