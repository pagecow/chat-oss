import React, { useEffect, useMemo, useState } from 'react';
import type { CodeSession, WorkAreaTab } from './useCodeSession';
import type { CodeChatEngine } from './useChat';
import type { KanbanStore } from '../kanban/useKanbanStore';
import CodeEditor from '../components/CodeEditor';
import DiffView from './DiffView';
import PlanView from './PlanView';
import Terminal from './Terminal';
import TerminalHistory from './TerminalHistory';
import FileTree from '../components/FileTree';
import CodeKanbanView from './CodeKanbanView';

const FullscreenExitIcon: React.FC = () => (
    <svg width="15" height="15" viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <rect x="1.75" y="2.75" width="12.5" height="10.5" rx="1.5" stroke="currentColor" strokeWidth="1.3" />
        <path d="M5 11h3M5 8v3" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
        <path d="M11 5H8m3 0V8" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
    </svg>
);

const FullscreenEnterIcon: React.FC = () => (
    <svg width="15" height="15" viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <rect x="1.75" y="2.75" width="12.5" height="10.5" rx="1.5" stroke="currentColor" strokeWidth="1.3" />
        <path d="M5 11h3M8 8v3" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
        <path d="M11 5H8m3 0V8" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
    </svg>
);

type MonacoTheme = 'vs' | 'vs-dark';

// Track the app's light/dark choice (set as data-theme on <html>) and map it to a
// Monaco theme, reactively, so the Editor/Diff follow a theme switch.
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

const BASE_TABS: { id: WorkAreaTab; label: string }[] = [
    { id: 'terminal', label: 'Terminal' },
    { id: 'editor', label: 'Editor' },
    { id: 'kanban', label: 'Kanban' },
    { id: 'diff', label: 'Diff' },
];

// The right panel: an IDE-style split — a file-tree column beside a tabbed
// Editor / Kanban / Diff / [Plan] / Terminal panel. The terminal stays mounted across tab
// switches (hidden, not unmounted) so the live PTY shell is never destroyed; the
// Editor/Diff mount lazily for the open file. The whole panel is collapsed (not
// unmounted) by CodeSection's grid when the drawer is closed, so the PTY survives too.
const WorkArea: React.FC<{ code: CodeSession; engine: CodeChatEngine; kanban: KanbanStore; onRevisePlan: () => void }> = ({
    code,
    engine,
    kanban,
    onRevisePlan,
}) => {
    const theme = useMonacoTheme();
    const { openFile, tab, setTab, projectRoot, workingRoot } = code;
    // Terminal history view (persistent sessions) — toggled from the terminal
    // pane's toolbar. Local to the WorkArea: the live shell keeps running
    // either way (useCodeSession owns it), and the history view is a read-only
    // replay of persisted sessions.
    const [showTerminalHistory, setShowTerminalHistory] = useState(false);

    // The current plan for the active conversation, if any — plans are append-only and
    // superseded in place (planStatus flips on the earlier one), so the last isPlan
    // message by array order is always the current one. No new engine state needed.
    const planMessage = useMemo(() => {
        const messages = engine.activeConversation?.messages ?? [];
        for (let i = messages.length - 1; i >= 0; i -= 1) {
            if (messages[i].isPlan) return messages[i];
        }
        return null;
    }, [engine.activeConversation]);

    // Plan slots after Diff (Terminal / Editor / Kanban / Diff / [Plan]) — BASE_TABS leads
    // with Terminal, so splice the Plan entry in at the end (before nothing) rather
    // than appending after Terminal (BASE_TABS must always include every tab that
    // isn't conditional, or its pane becomes reachable only via ⌘J with no tab to show).
    const tabs = useMemo(() => {
        const conditional: { id: WorkAreaTab; label: string }[] = [];
        if (planMessage) conditional.push({ id: 'plan', label: 'Plan' });
        return conditional.length > 0 ? [...BASE_TABS, ...conditional] : BASE_TABS;
    }, [planMessage]);

    // A plan-less conversation (or one whose plan just left history) has no Plan tab —
    // fall back off it rather than showing an empty pane.
    useEffect(() => {
        if (tab === 'plan' && !planMessage) setTab('editor');
    }, [tab, planMessage, setTab]);

    return (
        <div className={`code-rightpanel ${tab === 'editor' ? '' : 'code-rightpanel--full'} ${code.isFullScreen ? 'code-rightpanel--fullscreen' : ''}`}
            style={code.isFullScreen ? ({ '--code-right-panel-w': '100vw' } as React.CSSProperties) : undefined}
        >
            <div className="code-filetree-col">
                <FileTree
                    rootPath={workingRoot ?? projectRoot}
                    activePath={openFile?.path ?? null}
                    onFileSelect={(path, content) => code.presentFile(path, content)}
                />
            </div>
            <section className="code-workarea">
                <div className="code-tabstrip" role="tablist" aria-label="Work area">
                    {tabs.map((entry) => (
                        <button
                            key={entry.id}
                            type="button"
                            role="tab"
                            aria-selected={tab === entry.id}
                            className={`code-tab ${tab === entry.id ? 'active' : ''}`}
                            onClick={() => setTab(entry.id)}
                        >
                            {entry.label}
                            {entry.id === 'diff' && openFile?.dirty && <span className="code-tab-dot" aria-hidden="true" />}
                            {entry.id === 'plan' && planMessage?.planStatus === 'pending' && (
                                <span className="code-tab-dot" aria-hidden="true" />
                            )}
                        </button>
                    ))}
                    {/* Fills the strip's empty space and doubles as a window-drag handle, so
                        the drawer's top bar moves the window like the other sections. Only
                        this element carries the attribute, so the tabs stay clickable. */}
                    <div className="code-tabstrip-drag" data-tauri-drag-region aria-hidden="true" />

                    <button
                        type="button"
                        className={`code-fullscreen-toggle ${code.isFullScreen ? 'is-active' : ''}`}
                        onClick={code.toggleFullScreen}
                        title={code.isFullScreen ? 'Exit full screen' : 'Full screen editor'}
                        aria-label={code.isFullScreen ? 'Exit full screen' : 'Full screen editor'}
                    >
                        {code.isFullScreen ? <FullscreenExitIcon /> : <FullscreenEnterIcon />}
                    </button>
                </div>

                <div className="code-workarea-body">
                    {tab === 'editor' &&
                        (openFile ? (
                            <div className="code-pane">
                                <CodeEditor
                                    fileName={openFile.name}
                                    filePath={openFile.path}
                                    projectRoot={code.workingRoot ?? projectRoot}
                                    content={openFile.content}
                                    dirty={openFile.dirty}
                                    theme={theme}
                                    onChange={code.setFileContent}
                                    onSave={code.saveFile}
                                    onRevert={code.revertFile}
                                />
                            </div>
                        ) : (
                            <div className="code-pane code-empty">
                                {projectRoot ? 'Select a file from the tree to edit it.' : 'Open a folder to start coding.'}
                            </div>
                        ))}

                    {tab === 'diff' &&
                        (openFile ? (
                            <div className="code-pane">
                                <DiffView
                                    fileName={openFile.name}
                                    original={openFile.baseline}
                                    modified={openFile.content}
                                    theme={theme}
                                />
                            </div>
                        ) : (
                            <div className="code-pane code-empty">No file open.</div>
                        ))}

                    {tab === 'kanban' && (
                        <div className="code-pane code-kanban-pane">
                            <CodeKanbanView kanban={kanban} />
                        </div>
                    )}

                    {tab === 'plan' && planMessage && (
                        <div className="code-pane">
                            <PlanView
                                message={planMessage}
                                onApprove={() => engine.approvePlan(planMessage.id)}
                                onApproveAuto={() => engine.approvePlanAuto(planMessage.id)}
                                onDismiss={() => engine.dismissPlan(planMessage.id)}
                                onRevise={onRevisePlan}
                            />
                        </div>
                    )}

                    {/* Terminal stays mounted; hidden when another tab is active. */}
                    <div
                        className="code-pane code-terminal-host"
                        style={{ display: tab === 'terminal' ? 'block' : 'none' }}
                    >
                        <div className="code-terminal-pane">
                            <div className="code-terminal-toolbar">
                                <button
                                    type="button"
                                    className={`code-terminal-history-toggle ${showTerminalHistory ? 'active' : ''}`}
                                    onClick={() => setShowTerminalHistory((v) => !v)}
                                    title="Past terminal sessions (kept across app restarts)"
                                >
                                    {showTerminalHistory ? 'Live terminal' : 'History'}
                                </button>
                            </div>
                            <div className="code-terminal-body">
                                {showTerminalHistory ? (
                                    <TerminalHistory />
                                ) : (
                                    <>
                                        {/*
                                          Re-root on project switch: keying by the open folder remounts this
                                          VIEW in step with useCodeSession's own kill-old/spawn-new (also keyed
                                          on projectRoot), which owns the real terminal — the PTY and the live
                                          xterm this view adopts. `tab` is intentionally NOT in the key, so tab
                                          switches keep the view mounted (the display:none host above never
                                          unmounts it) — and leaving/returning to the Code section only
                                          re-parents the xterm, never restarting the shell.
                                        */}
                                        <Terminal
                                            key={projectRoot ?? 'no-project'}
                                            visible={tab === 'terminal'}
                                            ready={code.terminalReady}
                                            attach={code.attachTerminal}
                                            onFit={code.fitTerminal}
                                            onFocus={code.focusTerminal}
                                        />
                                    </>
                                )}
                            </div>
                        </div>
                    </div>
                </div>
            </section>
        </div>
    );
};

export default WorkArea;
