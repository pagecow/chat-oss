import React, { useEffect, useMemo, useRef, useState } from 'react';
import FileIcon from './FileIcon';
import type { EditorTab } from '../code/ideModel';
import { hasDesktopBridge, listDirectory } from '../lib/desktop';
import { quickOpenEntryFor, rankQuickOpen, shouldIndexDirectory, type QuickOpenEntry } from '../code/quickOpenModel';

interface IdeQuickOpenProps {
    root: string | null;
    openTabs: EditorTab[];
    onOpen: (path: string) => Promise<void>;
    onClose: () => void;
}

const MAX_INDEXED_FILES = 12000;
const MAX_INDEXED_DIRECTORIES = 1500;

/** Quick Open stays inside the editor column. Open tabs are usable immediately;
 *  a bounded lazy index fills in the rest of the working root in the background. */
const IdeQuickOpen: React.FC<IdeQuickOpenProps> = ({ root, openTabs, onOpen, onClose }) => {
    const [query, setQuery] = useState('');
    const [cursor, setCursor] = useState(0);
    const [entries, setEntries] = useState<QuickOpenEntry[]>([]);
    const [indexing, setIndexing] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const [opening, setOpening] = useState(false);
    const inputRef = useRef<HTMLInputElement | null>(null);
    const listRef = useRef<HTMLDivElement | null>(null);

    useEffect(() => inputRef.current?.focus(), []);
    useEffect(() => {
        setEntries([]);
        setError(null);
        if (!root || !hasDesktopBridge()) {
            setIndexing(false);
            return;
        }
        let cancelled = false;
        setIndexing(true);
        const index = async () => {
            const queue = [root];
            const visited = new Set<string>();
            const files: QuickOpenEntry[] = [];
            let lastRendered = 0;
            try {
                while (queue.length > 0 && !cancelled && visited.size < MAX_INDEXED_DIRECTORIES && files.length < MAX_INDEXED_FILES) {
                    const directory = queue.shift()!;
                    if (visited.has(directory)) continue;
                    visited.add(directory);
                    const listing = await listDirectory(directory);
                    if (cancelled) return;
                    for (const node of listing.entries) {
                        if (node.isDirectory) {
                            if (shouldIndexDirectory(node.name)) queue.push(node.path);
                        } else {
                            files.push(quickOpenEntryFor(root, node.path));
                            if (files.length >= MAX_INDEXED_FILES) break;
                        }
                    }
                    // Progressive results make a large repository searchable before
                    // its last directory has been visited.
                    if (files.length - lastRendered >= 200) {
                        setEntries(files.slice());
                        lastRendered = files.length;
                    }
                }
                if (!cancelled) setEntries(files);
            } catch (cause) {
                if (!cancelled) setError(`Full folder index unavailable: ${(cause as Error).message}. Open tabs still work.`);
            } finally {
                if (!cancelled) setIndexing(false);
            }
        };
        void index();
        return () => {
            cancelled = true;
        };
    }, [root]);

    const results = useMemo(() => rankQuickOpen(entries, query, openTabs), [entries, query, openTabs]);
    useEffect(() => setCursor(0), [query]);
    useEffect(() => {
        listRef.current?.querySelector<HTMLElement>(`[data-quick-index="${cursor}"]`)?.scrollIntoView({ block: 'nearest' });
    }, [cursor]);

    const choose = async (path: string) => {
        if (opening) return;
        setOpening(true);
        setError(null);
        try {
            await onOpen(path);
            onClose();
        } catch (cause) {
            setError((cause as Error).message);
            setOpening(false);
            inputRef.current?.focus();
        }
    };

    return (
        <div className="code-quick-open-layer" role="presentation" onMouseDown={(event) => event.target === event.currentTarget && onClose()}>
            <section className="code-quick-open" role="dialog" aria-modal="true" aria-label="Quick Open">
                <div className="code-quick-open-input">
                    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                        <circle cx="7" cy="7" r="4.2" stroke="currentColor" strokeWidth="1.4" />
                        <path d="m10.4 10.4 3 3" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
                    </svg>
                    <input
                        ref={inputRef}
                        value={query}
                        onChange={(event) => setQuery(event.target.value)}
                        placeholder="Search files by name or path…"
                        aria-label="Search files"
                        aria-controls="code-quick-open-results"
                        aria-activedescendant={results[cursor] ? `code-quick-open-option-${cursor}` : undefined}
                        spellCheck={false}
                        onKeyDown={(event) => {
                            if (event.key === 'Escape') {
                                event.preventDefault();
                                onClose();
                            } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
                                event.preventDefault();
                                if (results.length > 0) setCursor((previous) => (previous + (event.key === 'ArrowDown' ? 1 : -1) + results.length) % results.length);
                            } else if (event.key === 'Enter' && results[cursor]) {
                                event.preventDefault();
                                void choose(results[cursor].path);
                            }
                        }}
                    />
                    <kbd>esc</kbd>
                </div>
                <div className="code-quick-open-meta">
                    <span>{root ?? 'Open files'}</span>
                    <span>{opening ? 'Opening…' : indexing ? `Indexing… ${entries.length} files` : `${results.length} shown`}</span>
                </div>
                <div id="code-quick-open-results" className="code-quick-open-results" role="listbox" ref={listRef}>
                    {results.map((entry, index) => {
                        const isOpen = openTabs.some((tab) => tab.path === entry.path);
                        return (
                            <button
                                key={entry.path}
                                id={`code-quick-open-option-${index}`}
                                type="button"
                                role="option"
                                aria-selected={index === cursor}
                                data-quick-index={index}
                                className={`code-quick-open-row ${index === cursor ? 'is-cursor' : ''}`}
                                onMouseEnter={() => setCursor(index)}
                                onClick={() => void choose(entry.path)}
                            >
                                <FileIcon name={entry.name} />
                                <span className="code-quick-open-name">{entry.name}</span>
                                <span className="code-quick-open-path">{entry.relative}</span>
                                {isOpen && <span className="code-quick-open-open">open</span>}
                            </button>
                        );
                    })}
                    {results.length === 0 && <div className="code-quick-open-empty">{indexing ? 'Indexing files…' : 'No matching files'}</div>}
                </div>
                {error && <div className="code-quick-open-error" role="alert">{error}</div>}
                <div className="code-quick-open-help">↑↓ choose · Enter open · generated/vendor folders excluded</div>
            </section>
        </div>
    );
};

export default IdeQuickOpen;
