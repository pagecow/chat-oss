import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { DiffEditor } from '@monaco-editor/react';
import { gitFileHead, readFileInProject, type GitStatusEntry } from '../lib/desktop';
import type { CodeSession } from './useCodeSession';
import { getLanguage } from '../components/CodeEditor';
import { toPosix } from '../lib/paths';
import { gitLetterClass, type FileDecoration } from './ideModel';

const GIT_LABEL: Record<string, string> = {
    M: 'Modified',
    A: 'Added',
    D: 'Deleted',
    R: 'Renamed',
    C: 'Copied',
    U: 'Conflict',
    '?': 'Untracked',
};

const CloseIcon: React.FC = () => (
    <svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <path d="M4 4l8 8M12 4l-8 8" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
    </svg>
);

const letterFor = (entry: GitStatusEntry): string => {
    if (entry.untracked) return '?';
    if (entry.conflicted) return 'U';
    for (const letter of [entry.worktree, entry.index]) {
        if ('MADR C'.replace(' ', '').includes(letter)) return letter;
    }
    return 'M';
};

interface ChangesViewProps {
    code: CodeSession;
    gitStatus: GitStatusEntry[];
    isRepo: boolean;
    decorations: Record<string, FileDecoration>;
    onClose: () => void;
}

/**
 * The IDE's "what changed" surface: the working tree's changed files on the
 * left (git status, with the agent-unviewed dot) and the selected file's diff
 * against HEAD on the right — inline, like `git diff`, so the change reads in
 * place instead of in two columns. An open tab with unsaved edits diffs its
 * BUFFER, which is what the user would commit after saving.
 */
const ChangesView: React.FC<ChangesViewProps> = ({ code, gitStatus, isRepo, decorations, onClose }) => {
    const root = code.workingRoot ?? code.projectRoot;
    const [selected, setSelected] = useState<string | null>(gitStatus[0]?.path ?? null);
    const [original, setOriginal] = useState<string>('');
    const [modified, setModified] = useState<string>('');
    const [loading, setLoading] = useState(false);

    // Keep the selection valid as the status list changes (a commit empties it).
    useEffect(() => {
        if (selected && !gitStatus.some((entry) => entry.path === selected)) {
            setSelected(gitStatus[0]?.path ?? null);
        }
        if (!selected && gitStatus.length > 0) setSelected(gitStatus[0].path);
    }, [gitStatus, selected]);

    // Only THIS file's buffer may change what the diff shows. Depending on the whole
    // openTabs array would re-read HEAD + disk through IPC on every keystroke in any
    // tab (the array identity changes per edit).
    const selectedAbsolute = selected && root ? `${root}/${toPosix(selected)}` : null;
    const selectedTab = selectedAbsolute ? code.openTabs.find((tab) => tab.path === selectedAbsolute) : undefined;
    const selectedBuffer = selectedTab?.unsaved ? selectedTab.content : null;

    useEffect(() => {
        if (!root || !selected) {
            setOriginal('');
            setModified('');
            return;
        }
        let cancelled = false;
        setLoading(true);
        void (async () => {
            const head = await gitFileHead(selected, root).catch(() => null);
            const disk = await readFileInProject(root, selected).catch(() => null);
            if (cancelled) return;
            setOriginal(head ?? '');
            // Unsaved buffer wins over disk — that is what the user is about to save.
            setModified(selectedBuffer ?? disk ?? '');
            setLoading(false);
        })();
        return () => {
            cancelled = true;
        };
    }, [root, selected, selectedBuffer]);

    const openSelected = useCallback(() => {
        if (!selected || !root) return;
        void code.openFilePath(`${root}/${toPosix(selected)}`);
    }, [code, root, selected]);

    const selectedEntry = useMemo(() => gitStatus.find((entry) => entry.path === selected) ?? null, [gitStatus, selected]);
    const selectedUnviewed = selectedAbsolute ? decorations[selectedAbsolute]?.unviewed : false;

    return (
        <div className="code-changes">
            <div className="code-changes-list" role="list" aria-label="Changed files">
                <div className="code-changes-head">
                    <span>Changes</span>
                    <span className="code-changes-count">{gitStatus.length}</span>
                </div>
                {!isRepo ? (
                    <div className="code-changes-empty">This folder is not a git repository, so there is no committed baseline to compare against.</div>
                ) : gitStatus.length === 0 ? (
                    <div className="code-changes-empty">Working tree clean — nothing changed since the last commit.</div>
                ) : (
                    gitStatus.map((entry) => {
                        const letter = letterFor(entry);
                        const absolute = root ? `${root}/${toPosix(entry.path)}` : entry.path;
                        const unviewed = decorations[absolute]?.unviewed;
                        return (
                            <button
                                key={entry.path}
                                type="button"
                                role="listitem"
                                className={`code-changes-row ${entry.path === selected ? 'active' : ''}`}
                                onClick={() => setSelected(entry.path)}
                                title={entry.originalPath ? `Renamed from ${entry.originalPath}` : GIT_LABEL[letter]}
                            >
                                <span className={`code-changes-letter code-changes-letter--${gitLetterClass(letter)}`}>{letter}</span>
                                <span className="code-changes-path">
                                    <span className="code-changes-dir">{dirOf(entry.path)}</span>
                                    <span className="code-changes-base">{baseOf(entry.path)}</span>
                                </span>
                                {unviewed && <span className="file-tree-unviewed-dot" title="Edited by the agent — not viewed yet" />}
                            </button>
                        );
                    })
                )}
            </div>
            <div className="code-changes-diff">
                {selected && selectedEntry ? (
                    <>
                        <div className="code-changes-diff-head">
                            <span className="code-changes-diff-title">
                                {GIT_LABEL[letterFor(selectedEntry)]} · {selectedEntry.path}
                            </span>
                            {selectedUnviewed && <span className="code-changes-unviewed">Edited by the agent</span>}
                            <span className="code-changes-diff-actions">
                                <button type="button" className="btn-small" onClick={openSelected} title="Open the file in an editor tab">
                                    Open file
                                </button>
                                <button type="button" className="code-changes-close" onClick={onClose} aria-label="Close changes" title="Back to the editor">
                                    <CloseIcon />
                                </button>
                            </span>
                        </div>
                        <div className="code-changes-diff-body">
                            {loading ? (
                                <div className="code-changes-empty">Loading…</div>
                            ) : (
                                <DiffEditor
                                    key={selected}
                                    height="100%"
                                    language={getLanguage(selected)}
                                    original={original}
                                    modified={modified}
                                    theme={document.documentElement.getAttribute('data-theme') === 'dark' ? 'vs-dark' : 'vs'}
                                    options={{
                                        readOnly: true,
                                        renderSideBySide: false,
                                        automaticLayout: true,
                                        minimap: { enabled: false },
                                        fontSize: 13,
                                        scrollBeyondLastLine: false,
                                        renderOverviewRuler: false,
                                        lineNumbersMinChars: 3,
                                    }}
                                />
                            )}
                        </div>
                    </>
                ) : (
                    <div className="code-changes-empty">
                        {gitStatus.length > 0 ? 'Select a changed file to see its diff.' : 'No changes to review.'}
                    </div>
                )}
            </div>
        </div>
    );
};

const baseOf = (path: string): string => toPosix(path).split('/').pop() ?? path;
const dirOf = (path: string): string => {
    const parts = toPosix(path).split('/');
    parts.pop();
    return parts.length > 0 ? `${parts.join('/')}/` : '';
};

export default ChangesView;
