import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { CodeSession } from './useCodeSession';
import type { CodeChatEngine } from './useChat';
import type { KanbanStore } from '../kanban/useKanbanStore';
import type { GitStatusEntry } from '../lib/desktop';
import CodeEditor from '../components/CodeEditor';
import FileIcon from '../components/FileIcon';
import IdeQuickOpen from '../components/IdeQuickOpen';
import PlanView from './PlanView';
import CodeKanbanView from './CodeKanbanView';
import ChangesView from './ChangesView';
import AgentNotes from './AgentNotes';
import { formatChangeRange } from './agentChanges';
import { quickOpenEntryFor } from './quickOpenModel';
import {
    gitLetterClass,
    tabDecorationFor,
    ideMinimapVisible,
    loadIdeMinimapMode,
    nextIdeMinimapMode,
    saveIdeMinimapMode,
    type FileDecoration,
    type IdeMinimapMode,
    type SearchRevealRequest,
} from './ideModel';

const CloseIcon: React.FC = () => (
    <svg width="12" height="12" viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <path d="M4 4l8 8M12 4l-8 8" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
    </svg>
);

const FollowIcon: React.FC<{ active: boolean }> = ({ active }) => (
    <svg width="15" height="15" viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <path
            d="M1.6 8s2.3-4.2 6.4-4.2S14.4 8 14.4 8s-2.3 4.2-6.4 4.2S1.6 8 1.6 8Z"
            stroke="currentColor"
            strokeWidth="1.3"
            strokeLinejoin="round"
        />
        <circle cx="8" cy="8" r="1.9" fill={active ? 'currentColor' : 'none'} stroke="currentColor" strokeWidth="1.3" />
    </svg>
);

const FollowOffIcon: React.FC = () => (
    <svg width="15" height="15" viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <path
            d="M1.6 8s2.3-4.2 6.4-4.2S14.4 8 14.4 8s-2.3 4.2-6.4 4.2S1.6 8 1.6 8Z"
            stroke="currentColor"
            strokeWidth="1.3"
            strokeLinejoin="round"
        />
        <path d="M3 13 13 3" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
    </svg>
);

const PlanGlyph: React.FC = () => (
    <svg width="15" height="15" viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <path d="M3 3.5h10M3 8h10M3 12.5h6" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" />
    </svg>
);

const MinimapGlyph: React.FC = () => (
    <svg width="15" height="15" viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <path d="M2.5 3.5h4M2.5 6h3M2.5 8.5h4M2.5 11h3" stroke="currentColor" strokeWidth="1.1" strokeLinecap="round" />
        <rect x="9" y="2.5" width="4.5" height="11" rx="1" stroke="currentColor" strokeWidth="1.2" />
        <path d="M10 4.5h2.5M10 6h1.5M10 9h2.5M10 10.5h2" stroke="currentColor" strokeWidth="0.9" strokeLinecap="round" />
    </svg>
);

const QuickOpenGlyph: React.FC = () => (
    <svg width="15" height="15" viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <circle cx="7" cy="7" r="4.2" stroke="currentColor" strokeWidth="1.3" />
        <path d="m10.4 10.4 3 3" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
    </svg>
);

type MonacoTheme = 'vs' | 'vs-dark';

// Track the app's light/dark choice (set as data-theme on <html>) and map it to a
// Monaco theme, reactively, so the editor follows a theme switch.
function useMonacoTheme(): MonacoTheme {
    const read = (): MonacoTheme => (document.documentElement.getAttribute('data-theme') === 'dark' ? 'vs-dark' : 'vs');
    const [theme, setTheme] = useState<MonacoTheme>(read);
    useEffect(() => {
        const observer = new MutationObserver(() => setTheme(read()));
        observer.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
        return () => observer.disconnect();
    }, []);
    return theme;
}

/** What the editor column is showing besides the open file tabs. */
export type IdeView = 'changes' | 'plan' | 'kanban';

export interface IdeEditorProps {
    code: CodeSession;
    engine: CodeChatEngine;
    kanban: KanbanStore;
    gitStatus: GitStatusEntry[];
    /** True while the folder is a git repo (drives the Changes tab's empty state). */
    isRepo: boolean;
    decorations: Record<string, FileDecoration>;
    onRevisePlan: () => void;
    /** Which pinned view (Changes / Plan / Kanban) is showing in the editor column.
     *  Owned by CodeSection so the toolbar icons and ⇧⌘D are true toggles. */
    view: IdeView | null;
    onViewChange: (view: IdeView | null) => void;
    /** A project-search hit to reveal once its file is the active editor. */
    searchReveal?: SearchRevealRequest | null;
    onSearchRevealHandled?: (id: number) => void;
}

/**
 * The IDE view's editor column: a file-tab strip over Monaco, with the Changes
 * / Plan / Kanban views as pinned "tabs" at the strip's right end (the way
 * VS Code pins its auxiliary views). ONE Monaco instance: CodeEditor gets
 * `ideStyle` + `path`, so @monaco-editor/react keeps a model per file and undo /
 * cursor / scroll state survive switching tabs.
 */
const IdeEditor: React.FC<IdeEditorProps> = ({
    code,
    engine,
    kanban,
    gitStatus,
    isRepo,
    decorations,
    onRevisePlan,
    view,
    onViewChange,
    searchReveal,
    onSearchRevealHandled,
}) => {
    const theme = useMonacoTheme();
    const { openTabs, activeTabPath, workingRoot, projectRoot } = code;
    const [closeConfirm, setCloseConfirm] = useState<string | null>(null);
    const [quickOpen, setQuickOpen] = useState(false);
    const [tabMenu, setTabMenu] = useState<{ path: string; x: number; y: number } | null>(null);
    const tabMenuRef = useRef<HTMLDivElement | null>(null);
    useEffect(() => {
        const onKeyDown = (event: KeyboardEvent) => {
            if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'p') {
                event.preventDefault();
                event.stopPropagation();
                setQuickOpen(true);
                setTabMenu(null);
            }
        };
        window.addEventListener('keydown', onKeyDown, true);
        return () => window.removeEventListener('keydown', onKeyDown, true);
    }, []);
    useEffect(() => {
        if (!tabMenu) return;
        const close = (event: MouseEvent) => {
            if (!tabMenuRef.current?.contains(event.target as Node)) setTabMenu(null);
        };
        const escape = (event: KeyboardEvent) => {
            if (event.key === 'Escape') setTabMenu(null);
        };
        document.addEventListener('mousedown', close);
        document.addEventListener('keydown', escape);
        return () => {
            document.removeEventListener('mousedown', close);
            document.removeEventListener('keydown', escape);
        };
    }, [tabMenu]);
    const editorColumnRef = useRef<HTMLElement | null>(null);
    const [editorColumnWidth, setEditorColumnWidth] = useState(0);
    const [minimapMode, setMinimapMode] = useState<IdeMinimapMode>(loadIdeMinimapMode);
    useEffect(() => {
        const element = editorColumnRef.current;
        if (!element) return;
        const measure = () => setEditorColumnWidth(element.getBoundingClientRect().width);
        measure();
        const observer = new ResizeObserver(measure);
        observer.observe(element);
        return () => observer.disconnect();
    }, []);
    const minimapEnabled = ideMinimapVisible(minimapMode, editorColumnWidth);
    const cycleMinimap = () => {
        const next = nextIdeMinimapMode(minimapMode);
        setMinimapMode(next);
        saveIdeMinimapMode(next);
    };

    const setView = useCallback(
        (next: IdeView | null) => {
            onViewChange(next);
        },
        [onViewChange],
    );

    const activeTab = activeTabPath ? openTabs.find((tab) => tab.path === activeTabPath) ?? null : null;
    const activeRelativePath = activeTab ? quickOpenEntryFor(workingRoot ?? projectRoot ?? '', activeTab.path).relative : '';
    const activeChange = activeTab ? (code.agentChanges[activeTab.path] ?? null) : null;
    const [reviewIndex, setReviewIndex] = useState(0);
    const [reviewRequestSeq, setReviewRequestSeq] = useState(0);
    useEffect(() => {
        setReviewIndex(0);
    }, [activeChange?.seq, activeTabPath]);
    const reviewableChange = activeChange && activeTab && !activeTab.unsaved && !activeTab.changedOnDisk ? activeChange : null;
    const requestReview = (index: number) => {
        if (!reviewableChange || reviewableChange.ranges.length === 0) return;
        const count = reviewableChange.ranges.length;
        setReviewIndex(((index % count) + count) % count);
        setReviewRequestSeq((seq) => seq + 1);
    };

    const planMessage = useMemo(() => {
        const messages = engine.activeConversation?.messages ?? [];
        for (let i = messages.length - 1; i >= 0; i -= 1) {
            if (messages[i].isPlan) return messages[i];
        }
        return null;
    }, [engine.activeConversation]);

    // A file click always returns to the editor (a view tab is modal-ish: it
    // stays until a file is picked).
    useEffect(() => {
        if (activeTabPath && view !== null) onViewChange(null);
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [activeTabPath]);

    // The active tab may have been closed elsewhere; nothing to show then.
    const tabToClose = closeConfirm ? openTabs.find((tab) => tab.path === closeConfirm) : null;

    const requestClose = useCallback((path: string) => {
        const tab = code.openTabs.find((entry) => entry.path === path);
        if (tab?.unsaved) {
            setCloseConfirm(path);
            return;
        }
        code.closeTab(path);
    }, [code]);

    const confirmClose = useCallback(() => {
        if (closeConfirm) code.closeTab(closeConfirm);
        setCloseConfirm(null);
    }, [closeConfirm, code]);

    const saveAndClose = useCallback(() => {
        if (closeConfirm) {
            void code.saveTab(closeConfirm).then(() => code.closeTab(closeConfirm));
        }
        setCloseConfirm(null);
    }, [closeConfirm, code]);

    // Auto-save on focus change (VS Code's `onFocusChange`): a dirty buffer is
    // written the moment the editor loses focus, so a following agent edit to
    // the same file can never race a half-typed buffer.
    const lastFocusedPathRef = useRef<string | null>(null);
    const handleEditorBlur = useCallback(() => {
        const path = lastFocusedPathRef.current;
        if (path) void code.saveTab(path);
        lastFocusedPathRef.current = null;
    }, [code]);

    const showTab = (tab: (typeof openTabs)[number]) => {
        const dec = tabDecorationFor(tab.path, decorations);
        return (
            <button
                key={tab.path}
                type="button"
                role="tab"
                aria-selected={tab.path === activeTabPath}
                className={`code-ide-tab ${tab.path === activeTabPath ? 'active' : ''} ${tab.unsaved ? 'is-unsaved' : ''}`}
                onClick={() => {
                    code.noteManualTabClick();
                    code.activateTab(tab.path);
                    // Clicking a file tab means "show me this file": leave a pinned
                    // Changes / Plan / Kanban view instead of switching the tab
                    // behind a pane that keeps covering it.
                    onViewChange(null);
                }}
                onKeyDown={(event) => {
                    if (event.key === 'Enter' || event.key === ' ') {
                        event.preventDefault();
                        code.noteManualTabClick();
                        code.activateTab(tab.path);
                        onViewChange(null);
                    }
                }}
                onAuxClick={(event) => {
                    if (event.button === 1) {
                        event.preventDefault();
                        requestClose(tab.path);
                    }
                }}
                onContextMenu={(event) => {
                    event.preventDefault();
                    setTabMenu({ path: tab.path, x: event.clientX, y: event.clientY });
                }}
                title={`${tab.path} · right-click for actions`}
            >
                <FileIcon name={tab.name} size={14} className="code-ide-tab-icon" />
                <span className="code-ide-tab-name">{tab.name}</span>
                {tab.unsaved ? (
                    <span className="code-ide-tab-dot code-ide-tab-dot--unsaved" title="Unsaved changes" />
                ) : dec.unviewed ? (
                    <span className="code-ide-tab-dot code-ide-tab-dot--unviewed" title="Edited by the agent — not viewed yet" />
                ) : dec.git ? (
                    <span className={`code-ide-tab-git code-ide-tab-git--${gitLetterClass(dec.git)}`} title={`Git: ${dec.git}`}>
                        {dec.git}
                    </span>
                ) : null}
                <span
                    className="code-ide-tab-close"
                    role="button"
                    aria-label={`Close ${tab.name}`}
                    onClick={(event) => {
                        event.stopPropagation();
                        requestClose(tab.path);
                    }}
                >
                    <CloseIcon />
                </span>
            </button>
        );
    };

    return (
        <section className="code-ide-editor" aria-label="Editor" ref={editorColumnRef}>
            {/* A real title-bar row keeps the floating traffic lights and view
                controls physically ABOVE the tabs. Horizontal padding can never
                be a reliable substitute: it fails as the controls wrap or grow. */}
            <div className="code-ide-titlebar-band" data-tauri-drag-region aria-hidden="true" />
            <div className="code-ide-tabstrip" role="tablist" aria-label="Open files">
                <div className="code-ide-tabs-scroll" data-tauri-drag-region={undefined}>
                    {openTabs.map(showTab)}
                    {openTabs.length === 0 && <div className="code-ide-tabstrip-empty">No open files</div>}
                </div>
                <div className="code-ide-strip-actions">
                    <button
                        type="button"
                        className="code-ide-strip-btn"
                        onClick={() => setQuickOpen(true)}
                        title="Quick Open (Cmd/Ctrl+P)"
                        aria-label="Quick Open"
                    >
                        <QuickOpenGlyph />
                    </button>
                    <button
                        type="button"
                        className={`code-ide-strip-btn ${minimapMode !== 'auto' ? 'is-active' : ''}`}
                        onClick={cycleMinimap}
                        title={`Minimap: ${minimapMode === 'auto' ? `automatic (currently ${minimapEnabled ? 'shown' : 'hidden'})` : minimapMode}. Click for ${nextIdeMinimapMode(minimapMode)}.`}
                        aria-label={`Minimap ${minimapMode}; ${minimapEnabled ? 'visible' : 'hidden'}. Change minimap mode`}
                        aria-pressed={minimapEnabled}
                    >
                        <MinimapGlyph />
                    </button>
                    {openTabs.length > 0 && (
                        <button
                            type="button"
                            className={`code-ide-strip-btn ${code.followMode === 'on' ? 'is-active' : ''}`}
                            onClick={() => code.setFollow(code.followMode === 'on' ? 'off' : 'on')}
                            title={
                                code.followMode === 'on'
                                    ? 'Following the agent: edited files open in front. Click to stop following.'
                                    : 'Follow the agent: open each file it edits in front.'
                            }
                            aria-pressed={code.followMode === 'on'}
                        >
                            {code.followMode === 'on' ? <FollowIcon active /> : <FollowOffIcon />}
                        </button>
                    )}
                    {/* 🔴 The editor strip is FILES only (the owner's rule): Changes and
                        Kanban are toggled from the top-right corner cluster like in the
                        Agent view, never duplicated here. Plan stays because it is the
                        only visible affordance for the agent's plan in this column. */}
                    {planMessage && (
                        <button
                            type="button"
                            className={`code-ide-strip-btn ${view === 'plan' ? 'is-active' : ''}`}
                            onClick={() => setView(view === 'plan' ? null : 'plan')}
                            title="Plan"
                            aria-pressed={view === 'plan'}
                        >
                            <PlanGlyph />
                            {planMessage.planStatus === 'pending' && <span className="code-ide-tab-dot code-ide-tab-dot--unsaved" />}
                        </button>
                    )}
                    <div className="code-ide-strip-drag" data-tauri-drag-region aria-hidden="true" />
                </div>
            </div>

            <div className="code-ide-body">
                {view === 'changes' && (
                    <ChangesView
                        code={code}
                        gitStatus={gitStatus}
                        isRepo={isRepo}
                        decorations={decorations}
                        onClose={() => setView(null)}
                    />
                )}
                {view === 'plan' && planMessage && (
                    <div className="code-ide-pane">
                        <PlanView
                            message={planMessage}
                            onApprove={() => engine.approvePlan(planMessage.id)}
                            onApproveAuto={() => engine.approvePlanAuto(planMessage.id)}
                            onDismiss={() => engine.dismissPlan(planMessage.id)}
                            onRevise={onRevisePlan}
                        />
                    </div>
                )}
                {view === 'kanban' && (
                    <div className="code-ide-pane code-kanban-pane">
                        <CodeKanbanView kanban={kanban} />
                    </div>
                )}

                {view === null &&
                    (activeTab ? (
                        <>
                            <nav className="code-ide-breadcrumbs" aria-label="File path" title={activeTab.path}>
                                {activeRelativePath.split('/').map((part, index, parts) => (
                                    <React.Fragment key={`${index}-${part}`}>
                                        {index > 0 && <span className="code-ide-breadcrumb-separator" aria-hidden="true">/</span>}
                                        <span className={index === parts.length - 1 ? 'code-ide-breadcrumb-file' : 'code-ide-breadcrumb-folder'}>
                                            {index === parts.length - 1 && <FileIcon name={part} size={13} />}
                                            {part}
                                        </span>
                                    </React.Fragment>
                                ))}
                            </nav>
                            {reviewableChange && reviewableChange.ranges.length > 0 && (
                                <div className="code-ide-changebar" aria-label="Latest agent edit">
                                    <span className="code-ide-changebar-dot" aria-hidden="true" />
                                    <span className="code-ide-changebar-label">
                                        Agent changed {formatChangeRange(reviewableChange.ranges[Math.min(reviewIndex, reviewableChange.ranges.length - 1)])}
                                        {reviewableChange.ranges.length > 1 && ` · ${Math.min(reviewIndex, reviewableChange.ranges.length - 1) + 1}/${reviewableChange.ranges.length}`}
                                    </span>
                                    <button type="button" className="code-ide-changebar-action" onClick={() => requestReview(reviewIndex)}>
                                        Jump
                                    </button>
                                    {reviewableChange.ranges.length > 1 && (
                                        <>
                                            <button type="button" className="code-ide-changebar-icon" title="Previous change" aria-label="Previous agent change" onClick={() => requestReview(reviewIndex - 1)}>↑</button>
                                            <button type="button" className="code-ide-changebar-icon" title="Next change" aria-label="Next agent change" onClick={() => requestReview(reviewIndex + 1)}>↓</button>
                                        </>
                                    )}
                                    <button type="button" className="code-ide-changebar-action" onClick={() => setView('changes')}>Review diff</button>
                                    <button type="button" className="code-ide-changebar-icon code-ide-changebar-dismiss" title="Dismiss highlights" aria-label="Dismiss agent edit highlights" onClick={() => code.dismissAgentChange(activeTab.path)}>
                                        <CloseIcon />
                                    </button>
                                </div>
                            )}
                            {activeTab.changedOnDisk && (
                                <div className="code-ide-conflict" role="alert">
                                    <span>
                                        <strong>{activeTab.name}</strong> was changed on disk (by the agent) while you had unsaved edits.
                                    </span>
                                    <button type="button" className="btn-small" onClick={() => void code.saveTab(activeTab.path)}>
                                        Keep mine
                                    </button>
                                    <button type="button" className="btn-small" onClick={() => code.takeDiskVersionOf(activeTab.path)}>
                                        Use disk
                                    </button>
                                    <button
                                        type="button"
                                        className="btn-small"
                                        onClick={() => {
                                            setView('changes');
                                        }}
                                    >
                                        Compare
                                    </button>
                                </div>
                            )}
                            <div className="code-ide-monaco">
                                <CodeEditor
                                    fileName={activeTab.name}
                                    filePath={activeTab.path}
                                    projectRoot={workingRoot ?? projectRoot}
                                    content={activeTab.content}
                                    dirty={activeTab.unsaved}
                                    theme={theme}
                                    ideStyle
                                    minimap={minimapEnabled}
                                    agentChange={reviewableChange}
                                    reviewIndex={reviewIndex}
                                    reviewRequestSeq={reviewRequestSeq}
                                    searchReveal={searchReveal}
                                    onSearchRevealHandled={onSearchRevealHandled}
                                    onChange={(content) => code.setTabContent(activeTab.path, content)}
                                    onSave={() => {
                                        lastFocusedPathRef.current = null;
                                        void code.saveTab(activeTab.path);
                                    }}
                                    onBlur={handleEditorBlur}
                                    onFocused={() => {
                                        lastFocusedPathRef.current = activeTab.path;
                                    }}
                                />
                            </div>
                            {activeChange && (
                                <AgentNotes
                                    key={activeTab.path}
                                    snapshot={activeChange}
                                    filePath={activeTab.path}
                                    content={activeTab.content}
                                    projectRoot={workingRoot ?? projectRoot}
                                    onOpenFile={(path) => code.openFilePath(path)}
                                    onRevealRange={requestReview}
                                    onReview={() => setView('changes')}
                                    canRevealRanges={Boolean(reviewableChange)}
                                />
                            )}
                        </>
                    ) : (
                        <div className="code-ide-empty">
                            {projectRoot ? (
                                <>
                                    <div className="code-ide-empty-title">No file open</div>
                                    <div className="code-ide-empty-hint">
                                        Pick a file from the Explorer, or let the agent work — each file it edits opens here as a tab.
                                    </div>
                                    <button type="button" className="code-ide-empty-quick" onClick={() => setQuickOpen(true)}>
                                        <QuickOpenGlyph /> Quick Open <kbd>⌘/Ctrl P</kbd>
                                    </button>
                                </>
                            ) : (
                                <div className="code-ide-empty-title">Open a folder to start coding.</div>
                            )}
                            {workingRoot === null && projectRoot === null && null}
                        </div>
                    ))}
            </div>

            {quickOpen && (
                <IdeQuickOpen
                    root={workingRoot ?? projectRoot}
                    openTabs={openTabs}
                    onClose={() => setQuickOpen(false)}
                    onOpen={async (path) => {
                        code.noteManualTabClick();
                        await code.openFilePath(path);
                        setView(null);
                    }}
                />
            )}

            {tabMenu && (() => {
                const tab = openTabs.find((entry) => entry.path === tabMenu.path);
                if (!tab) return null;
                const closeMenu = () => setTabMenu(null);
                return (
                    <div
                        ref={tabMenuRef}
                        className="code-ide-tab-menu"
                        role="menu"
                        aria-label={`${tab.name} actions`}
                        style={{ left: Math.min(tabMenu.x, window.innerWidth - 220), top: Math.min(tabMenu.y, window.innerHeight - 230) }}
                    >
                        <div className="code-ide-tab-menu-title">{tab.name}</div>
                        <button type="button" role="menuitem" onClick={() => { requestClose(tab.path); closeMenu(); }}>Close</button>
                        <button type="button" role="menuitem" title="Keeps unsaved tabs open" onClick={() => { code.closeOtherTabs(tab.path); closeMenu(); }}>Close Others</button>
                        <button type="button" role="menuitem" onClick={() => { code.closeSavedTabs(); closeMenu(); }}>Close Saved</button>
                        <div className="code-ide-tab-menu-separator" />
                        <button type="button" role="menuitem" onClick={() => {
                            code.activateTab(tab.path);
                            setView(null);
                            window.dispatchEvent(new CustomEvent('chatoss:ide-reveal-file', { detail: { path: tab.path } }));
                            closeMenu();
                        }}>Reveal in Explorer</button>
                        <button type="button" role="menuitem" onClick={() => { void navigator.clipboard.writeText(tab.path); closeMenu(); }}>Copy Path</button>
                        <button type="button" role="menuitem" onClick={() => { code.activateTab(tab.path); setView('changes'); closeMenu(); }}>Review Diff</button>
                    </div>
                );
            })()}

            {tabToClose && (
                <div className="code-ide-confirm" role="dialog" aria-modal="true" aria-label="Unsaved changes">
                    <div className="code-ide-confirm-card">
                        <div className="code-ide-confirm-title">Save changes to {tabToClose.name} before closing?</div>
                        <div className="code-ide-confirm-actions">
                            <button type="button" className="btn-small" onClick={() => setCloseConfirm(null)}>
                                Cancel
                            </button>
                            <button type="button" className="btn-small" onClick={confirmClose}>
                                Don't save
                            </button>
                            <button type="button" className="btn-small save-btn" onClick={saveAndClose}>
                                Save
                            </button>
                        </div>
                    </div>
                </div>
            )}
        </section>
    );
};

export default IdeEditor;
