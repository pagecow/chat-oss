import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
    codeProjectReplace,
    codeProjectSearch,
    hasDesktopBridge,
    type ProjectSearchMatch,
    type ProjectSearchOptions,
    type ProjectSearchResponse,
} from '../lib/desktop';
import FileIcon from '../components/FileIcon';
import {
    canReplaceAll,
    groupProjectSearchMatches,
    projectReplaceTargets,
    replaceResultSummary,
} from './projectSearchModel';

interface IdeSearchPanelProps {
    root: string | null;
    active: boolean;
    onOpenResult: (match: ProjectSearchMatch) => void;
}

const EMPTY_OPTIONS: ProjectSearchOptions = { matchCase: false, wholeWord: false, regex: false };

const baseName = (path: string): string => path.split(/[\\/]/).filter(Boolean).pop() ?? path;
const relativeName = (root: string | null, path: string): string => {
    if (!root) return path;
    const normalizedRoot = root.replace(/\\/g, '/').replace(/\/+$/, '');
    const normalized = path.replace(/\\/g, '/');
    return normalized.startsWith(`${normalizedRoot}/`) ? normalized.slice(normalizedRoot.length + 1) : normalized;
};

const ChevronIcon: React.FC<{ open: boolean }> = ({ open }) => (
    <svg width="12" height="12" viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <path d={open ? 'm4 6 4 4 4-4' : 'm6 4 4 4-4 4'} stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
);

const OptionButton: React.FC<{ label: string; title: string; active: boolean; onClick: () => void }> = ({ label, title, active, onClick }) => (
    <button
        type="button"
        className={`code-ide-search-option ${active ? 'active' : ''}`}
        aria-label={title}
        aria-pressed={active}
        title={title}
        onClick={onClick}
    >
        {label}
    </button>
);

const MatchPreview: React.FC<{ match: ProjectSearchMatch }> = ({ match }) => {
    const start = Math.max(0, match.column - 1);
    const end = Math.max(start, match.endColumn - 1);
    return (
        <span className="code-ide-search-match-text">
            <span>{match.line.slice(0, start)}</span>
            <mark>{match.line.slice(start, end) || match.matchedText}</mark>
            <span>{match.line.slice(end)}</span>
        </span>
    );
};

const IdeSearchPanel: React.FC<IdeSearchPanelProps> = ({ root, active, onOpenResult }) => {
    const [query, setQuery] = useState('');
    const [replacement, setReplacement] = useState('');
    const [options, setOptions] = useState<ProjectSearchOptions>(EMPTY_OPTIONS);
    const [replaceOpen, setReplaceOpen] = useState(false);
    const [response, setResponse] = useState<ProjectSearchResponse | null>(null);
    const [loading, setLoading] = useState(false);
    const [replacing, setReplacing] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const [notice, setNotice] = useState<string | null>(null);
    const [confirmAll, setConfirmAll] = useState(false);
    const sequence = useRef(0);
    const inputRef = useRef<HTMLInputElement>(null);

    useEffect(() => {
        if (active) window.requestAnimationFrame(() => inputRef.current?.focus());
    }, [active]);

    useEffect(() => {
        setResponse(null);
        setError(null);
        setNotice(null);
        setConfirmAll(false);
        sequence.current += 1;
    }, [root]);

    const runSearch = useCallback(async () => {
        if (!root || !hasDesktopBridge() || query.length === 0) {
            setResponse(null);
            setLoading(false);
            return;
        }
        const own = ++sequence.current;
        setLoading(true);
        setError(null);
        setNotice(null);
        try {
            const next = await codeProjectSearch(root, query, options);
            if (sequence.current !== own) return;
            setResponse(next);
        } catch (cause) {
            if (sequence.current !== own) return;
            setResponse(null);
            setError(cause instanceof Error ? cause.message : String(cause));
        } finally {
            if (sequence.current === own) setLoading(false);
        }
    }, [root, query, options]);

    useEffect(() => {
        setConfirmAll(false);
        setNotice(null);
        if (!active) {
            setLoading(false);
            return;
        }
        if (!root || !hasDesktopBridge() || query.length === 0) {
            setResponse(null);
            setLoading(false);
            return;
        }
        const timer = window.setTimeout(() => void runSearch(), 250);
        return () => window.clearTimeout(timer);
    }, [active, root, query, options, runSearch]);

    useEffect(() => setConfirmAll(false), [replacement]);

    const groups = useMemo(() => groupProjectSearchMatches(response?.matches ?? []), [response]);
    const matches = response?.matches ?? [];
    const truncated = response?.truncated ?? false;

    const performReplace = useCallback(async (selected: ProjectSearchMatch[]) => {
        if (!root || selected.length === 0) return;
        setReplacing(true);
        setError(null);
        setNotice(null);
        try {
            const targets = projectReplaceTargets(selected);
            const result = await codeProjectReplace(root, query, replacement, options, targets);
            const summary = replaceResultSummary(result.replacements, result.filesChanged, result.skipped.length);
            if (result.filesChanged > 0) {
                window.dispatchEvent(new Event('chatoss:files-changed'));
                window.dispatchEvent(new Event('chatoss:git-refresh'));
            }
            setConfirmAll(false);
            await runSearch();
            setNotice(summary);
        } catch (cause) {
            setError(cause instanceof Error ? cause.message : String(cause));
        } finally {
            setReplacing(false);
        }
    }, [root, query, replacement, options, runSearch]);

    return (
        <section className="code-ide-search" aria-label="Project search">
            <div className="code-ide-search-title">Search</div>
            <div className="code-ide-search-inputs">
                <div className="code-ide-search-field-row">
                    <button
                        type="button"
                        className="code-ide-search-replace-toggle"
                        aria-label={replaceOpen ? 'Hide replace' : 'Show replace'}
                        aria-expanded={replaceOpen}
                        title={replaceOpen ? 'Hide replace' : 'Show replace'}
                        onClick={() => setReplaceOpen((open) => !open)}
                    >
                        <ChevronIcon open={replaceOpen} />
                    </button>
                    <div className="code-ide-search-field">
                        <input
                            ref={inputRef}
                            type="text"
                            value={query}
                            aria-label="Search project files"
                            placeholder="Search"
                            spellCheck={false}
                            onChange={(event) => setQuery(event.target.value)}
                            onKeyDown={(event) => {
                                if (event.key === 'Enter') {
                                    event.preventDefault();
                                    void runSearch();
                                }
                            }}
                        />
                        <div className="code-ide-search-options">
                            <OptionButton label="Aa" title="Match case" active={options.matchCase} onClick={() => setOptions((current) => ({ ...current, matchCase: !current.matchCase }))} />
                            <OptionButton label="ab" title="Match whole word" active={options.wholeWord} onClick={() => setOptions((current) => ({ ...current, wholeWord: !current.wholeWord }))} />
                            <OptionButton label=".*" title="Use regular expression" active={options.regex} onClick={() => setOptions((current) => ({ ...current, regex: !current.regex }))} />
                        </div>
                    </div>
                </div>
                {replaceOpen && (
                    <div className="code-ide-replace-field">
                        <input
                            type="text"
                            value={replacement}
                            aria-label="Replace with"
                            placeholder="Replace"
                            spellCheck={false}
                            onChange={(event) => setReplacement(event.target.value)}
                        />
                    </div>
                )}
            </div>

            {!root && <div className="code-ide-search-empty">Open a folder to search its files.</div>}
            {root && !hasDesktopBridge() && <div className="code-ide-search-empty">Project search is available in the desktop app.</div>}
            {loading && <div className="code-ide-search-status" role="status">Searching…</div>}
            {error && <div className="code-ide-search-error" role="alert">{error}</div>}
            {notice && <div className="code-ide-search-notice" role="status">{notice}</div>}

            {response && !loading && (
                <>
                    <div className="code-ide-search-summary">
                        <span>
                            {matches.length} {matches.length === 1 ? 'result' : 'results'} in {groups.length} {groups.length === 1 ? 'file' : 'files'}
                        </span>
                        {replaceOpen && (
                            <button
                                type="button"
                                className="code-ide-search-replace-all"
                                disabled={!canReplaceAll(matches, truncated) || replacing}
                                title={truncated ? 'Narrow the search so Replace All covers every match' : 'Replace every result'}
                                onClick={() => setConfirmAll(true)}
                            >
                                Replace All
                            </button>
                        )}
                    </div>
                    {truncated && <div className="code-ide-search-warning">Showing the first 1,000 results. Narrow the search to replace all.</div>}
                    {matches.length === 0 && <div className="code-ide-search-empty">No results found.</div>}
                </>
            )}

            {confirmAll && (
                <div className="code-ide-replace-confirm" role="alert">
                    <span>Replace {matches.length} {matches.length === 1 ? 'occurrence' : 'occurrences'} in {groups.length} {groups.length === 1 ? 'file' : 'files'}?</span>
                    <div>
                        <button type="button" onClick={() => setConfirmAll(false)} disabled={replacing}>Cancel</button>
                        <button type="button" className="danger" onClick={() => void performReplace(matches)} disabled={replacing}>
                            {replacing ? 'Replacing…' : 'Confirm Replace All'}
                        </button>
                    </div>
                </div>
            )}

            <div className="code-ide-search-results">
                {groups.map((group) => (
                    <details key={`${group.path}:${group.revision}`} className="code-ide-search-file" open>
                        <summary>
                            <ChevronIcon open />
                            <FileIcon name={baseName(group.path)} size={14} />
                            <span className="code-ide-search-file-name" title={relativeName(root, group.path)}>{relativeName(root, group.path)}</span>
                            <span className="code-ide-search-file-count">{group.matches.length}</span>
                            {replaceOpen && (
                                <button
                                    type="button"
                                    className="code-ide-search-file-replace"
                                    title={truncated ? 'Narrow the search so every match in this file is visible first' : `Replace ${group.matches.length} ${group.matches.length === 1 ? 'occurrence' : 'occurrences'} in ${baseName(group.path)}`}
                                    aria-label={`Replace in ${baseName(group.path)}`}
                                    disabled={replacing || truncated}
                                    onClick={(event) => {
                                        event.preventDefault();
                                        event.stopPropagation();
                                        void performReplace(group.matches);
                                    }}
                                >
                                    Replace
                                </button>
                            )}
                        </summary>
                        {group.matches.map((match) => (
                            <button
                                type="button"
                                className="code-ide-search-match"
                                key={`${match.lineNumber}:${match.column}:${match.endColumn}`}
                                onClick={() => onOpenResult(match)}
                                title={`Line ${match.lineNumber}, column ${match.column}`}
                            >
                                <span className="code-ide-search-line">{match.lineNumber}</span>
                                <MatchPreview match={match} />
                            </button>
                        ))}
                    </details>
                ))}
            </div>
        </section>
    );
};

export default IdeSearchPanel;
