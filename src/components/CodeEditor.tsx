import React, { useEffect, useRef, useState } from 'react';
import Editor, { type Monaco, type OnMount } from '@monaco-editor/react';
import { detectPlatform, execCommand, hasDesktopBridge } from '../lib/desktop';
import { formatChangeRange, type AgentEditSnapshot } from '../code/agentChanges';
import {
    diagnosticsForProjectFile,
    isProjectTypeScriptFile,
    typeScriptCheckCommand,
} from '../code/projectDiagnostics';
import { pathKey } from '../lib/paths';
import type { SearchRevealRequest } from '../code/ideModel';
import { getLanguage } from './editorLanguage';

// Re-exported so every existing Monaco surface keeps importing the one mapper
// from here (DiffView, ChangesView, WorktreesPage).
export { getLanguage } from './editorLanguage';

interface CodeEditorProps {
    fileName: string;
    filePath?: string | null;
    projectRoot?: string | null;
    content: string;
    dirty?: boolean;
    // Monaco theme. Defaults to light ('vs') per the app's light-mode default.
    theme?: 'vs' | 'vs-dark';
    onChange?: (content: string) => void;
    onSave?: () => void;
    // Write the on-disk baseline back over the buffer (undo an agent edit).
    onRevert?: () => void;
    // The editor lost / gained focus (the IDE auto-saves a dirty buffer on blur).
    onBlur?: () => void;
    onFocused?: () => void;
    // IDE view: the VS Code-like reading experience (minimap on, no soft wrap).
    ideStyle?: boolean;
    /** IDE display preference: automatic/manual mode is resolved by IdeEditor. */
    minimap?: boolean;
    /** Latest agent edit for THIS file. Decorations never replace the text model. */
    agentChange?: AgentEditSnapshot | null;
    /** Which of its ranges the review bar is on (0-based). */
    reviewIndex?: number;
    /** Incremented by Jump / previous / next. Manual requests work with Follow off. */
    reviewRequestSeq?: number;
    /** A project-search hit to reveal once this editor is showing that file. */
    searchReveal?: SearchRevealRequest | null;
    /** Called after the matching request has been consumed, so the caller can
     *  clear it instead of re-revealing when the user later returns to the tab. */
    onSearchRevealHandled?: (id: number) => void;
}

const CHANGE_COLORS = {
    added: 'rgba(52, 168, 113, .65)',
    modified: 'rgba(78, 139, 219, .65)',
    deleted: 'rgba(219, 99, 92, .65)',
} as const;

type StandaloneEditor = Parameters<OnMount>[0];
type EditorDecorations = ReturnType<StandaloneEditor['createDecorationsCollection']>;

const configureMonacoDiagnostics = (monaco: Monaco): void => {
    // Monaco's isolated worker cannot see the project's tsconfig, dependency
    // graph, or path aliases. Keep its fast syntax parser, but never present its
    // guessed module/type errors as project truth. CodeEditor adds semantic
    // markers from the project's own local tsc below.
    const options = { noSemanticValidation: true, noSyntaxValidation: false, noSuggestionDiagnostics: true };
    monaco.languages.typescript.typescriptDefaults.setDiagnosticsOptions(options);
    monaco.languages.typescript.javascriptDefaults.setDiagnosticsOptions(options);
};

const CodeEditor: React.FC<CodeEditorProps> = ({
    fileName,
    filePath,
    projectRoot,
    content,
    dirty,
    theme = 'vs',
    onChange,
    onSave,
    onRevert,
    onBlur,
    onFocused,
    ideStyle = false,
    minimap = true,
    agentChange = null,
    reviewIndex = 0,
    reviewRequestSeq = 0,
    searchReveal = null,
    onSearchRevealHandled,
}) => {
    const editorRef = useRef<StandaloneEditor | null>(null);
    const monacoRef = useRef<Monaco | null>(null);
    const decorationsRef = useRef<EditorDecorations | null>(null);
    const searchDecorationsRef = useRef<EditorDecorations | null>(null);
    const lastAutoRevealRef = useRef(0);
    const lastManualRevealRef = useRef(0);
    const lastSearchRevealRef = useRef(0);
    const diagnosticsSequenceRef = useRef(0);
    const [editorVersion, setEditorVersion] = useState(0);

    useEffect(() => {
        const editor = editorRef.current;
        const monaco = monacoRef.current;
        if (!editor || !monaco) return;
        const model = editor.getModel();
        if (!model) return;
        const snapshot = agentChange;
        const lineCount = model.getLineCount();
        const ranges = snapshot && snapshot.path === filePath ? snapshot.ranges : [];
        decorationsRef.current?.set(
            ranges.map((range) => {
                const startLine = Math.max(1, Math.min(range.startLine, lineCount));
                const endLine = Math.max(startLine, Math.min(range.endLine, lineCount));
                return {
                    range: new monaco.Range(startLine, 1, endLine, model.getLineMaxColumn(endLine)),
                    options: {
                        isWholeLine: true,
                        className: `code-agent-change code-agent-change--${range.kind}`,
                        linesDecorationsClassName: `code-agent-change-gutter code-agent-change-gutter--${range.kind}`,
                        glyphMarginClassName: range.kind === 'deleted' ? 'code-agent-change-deleted-glyph' : undefined,
                        hoverMessage: { value: `Agent edit — ${formatChangeRange(range)}` },
                        overviewRuler: { color: CHANGE_COLORS[range.kind], position: monaco.editor.OverviewRulerLane.Right },
                        minimap: { color: CHANGE_COLORS[range.kind], position: monaco.editor.MinimapPosition.Inline },
                    },
                };
            }),
        );

        const manualRequest = reviewRequestSeq > lastManualRevealRef.current;
        const automaticRequest =
            snapshot?.autoReveal === true && snapshot.path === filePath && snapshot.seq > lastAutoRevealRef.current;
        // Highlight state arrives before the async disk/tab refresh. Never spend
        // this edit's one automatic reveal on the OLD buffer: when content catches
        // up to `after`, the effect runs again with the same unprocessed seq.
        if (!snapshot || ranges.length === 0 || content !== snapshot.after || (!manualRequest && !automaticRequest)) return;

        // Let @monaco-editor/react commit the new value/model before measuring it.
        // A newer edit or unmount cancels this frame, preventing stale scroll jumps.
        const frame = window.requestAnimationFrame(() => {
            // Never scroll over a non-empty selection: that is deliberate reading or
            // editing, even when Follow is on. The decorations remain available.
            const selection = editor.getSelection();
            if (selection && !selection.isEmpty()) return;
            if (automaticRequest) lastAutoRevealRef.current = snapshot.seq;
            if (manualRequest) lastManualRevealRef.current = reviewRequestSeq;
            const selected = ranges[Math.max(0, Math.min(reviewIndex, ranges.length - 1))];
            const startLine = Math.max(1, Math.min(selected.startLine, model.getLineCount()));
            const endLine = Math.max(startLine, Math.min(selected.endLine, model.getLineCount()));
            editor.revealRangeInCenter(new monaco.Range(startLine, 1, endLine, 1));
        });
        return () => window.cancelAnimationFrame(frame);
    }, [filePath, content, agentChange, reviewIndex, reviewRequestSeq, editorVersion]);

    useEffect(() => {
        const editor = editorRef.current;
        const monaco = monacoRef.current;
        if (!editor || !monaco) return;
        const model = editor.getModel();
        if (!model || model.isDisposed()) return;
        const clear = () => {
            if (!model.isDisposed()) monaco.editor.setModelMarkers(model, 'chatoss-project', []);
        };
        clear();
        const sequence = ++diagnosticsSequenceRef.current;
        if (!projectRoot || !filePath || dirty || !isProjectTypeScriptFile(filePath) || !hasDesktopBridge()) return;
        const timer = window.setTimeout(() => {
            void execCommand(typeScriptCheckCommand(detectPlatform()), projectRoot, 30_000)
                .then((result) => {
                    if (sequence !== diagnosticsSequenceRef.current || model.isDisposed()) return;
                    if (result.timed_out) {
                        clear();
                        return;
                    }
                    const output = `${result.stdout ?? ''}\n${result.stderr ?? ''}`;
                    const diagnostics = diagnosticsForProjectFile(output, projectRoot, filePath);
                    const markers = diagnostics.map((diagnostic) => {
                        const startLineNumber = Math.min(diagnostic.line, model.getLineCount());
                        const startColumn = Math.min(diagnostic.column, model.getLineMaxColumn(startLineNumber));
                        return {
                            severity: diagnostic.severity === 'error' ? monaco.MarkerSeverity.Error : monaco.MarkerSeverity.Warning,
                            message: `TS${diagnostic.code}: ${diagnostic.message}`,
                            startLineNumber,
                            startColumn,
                            endLineNumber: startLineNumber,
                            endColumn: Math.min(startColumn + 1, model.getLineMaxColumn(startLineNumber)),
                            source: 'Project TypeScript',
                        };
                    });
                    monaco.editor.setModelMarkers(model, 'chatoss-project', markers);
                })
                .catch(clear);
        }, 350);
        return () => {
            window.clearTimeout(timer);
            diagnosticsSequenceRef.current += 1;
            clear();
        };
    }, [projectRoot, filePath, dirty, content, editorVersion]);

    useEffect(() => {
        searchDecorationsRef.current?.clear();
    }, [filePath]);

    useEffect(() => {
        const request = searchReveal;
        const editor = editorRef.current;
        const monaco = monacoRef.current;
        if (!request || !filePath || pathKey(request.path) !== pathKey(filePath) || !editor || !monaco) return;
        if (lastSearchRevealRef.current === request.id) return;
        const model = editor.getModel();
        if (!model) return;
        const frame = window.requestAnimationFrame(() => {
            if (model.isDisposed() || lastSearchRevealRef.current === request.id) return;
            lastSearchRevealRef.current = request.id;
            const line = Math.max(1, Math.min(request.lineNumber, model.getLineCount()));
            const maxColumn = model.getLineMaxColumn(line);
            const column = Math.max(1, Math.min(request.column, maxColumn));
            const endColumn = Math.max(column, Math.min(request.endColumn, maxColumn));
            const range = new monaco.Range(line, column, line, endColumn);
            // Selection is the immediate "you landed here" cue; the decoration
            // keeps the exact match visible after Monaco loses focus.
            searchDecorationsRef.current?.set([
                {
                    range,
                    options: {
                        className: 'code-search-reveal-highlight',
                        stickiness: monaco.editor.TrackedRangeStickiness.NeverGrowsWhenTypingAtEdges,
                        overviewRuler: {
                            color: 'rgba(250, 204, 21, .85)',
                            position: monaco.editor.OverviewRulerLane.Center,
                        },
                    },
                },
            ]);
            editor.focus();
            editor.setSelection(range);
            editor.revealRangeInCenter(range);
            onSearchRevealHandled?.(request.id);
        });
        return () => window.cancelAnimationFrame(frame);
    }, [filePath, content, editorVersion, searchReveal, onSearchRevealHandled]);

    useEffect(
        () => () => {
            decorationsRef.current?.clear();
            decorationsRef.current = null;
            searchDecorationsRef.current?.clear();
            searchDecorationsRef.current = null;
            editorRef.current = null;
            monacoRef.current = null;
        },
        [],
    );

    return (
        <div className={`code-editor ${ideStyle ? 'code-editor--ide' : ''}`}>
            {ideStyle ? null : (
                <div className="editor-toolbar">
                    <div className="editor-file-meta">
                        {dirty && <span className="editor-dirty-dot" aria-hidden="true" title="Unsaved changes" />}
                        <span className="filename" title={filePath || fileName}>
                            {fileName}
                        </span>
                    </div>

                    <div className="editor-toolbar-actions">
                        {onRevert && (
                            <button className="btn-small" onClick={onRevert} title="Revert to saved" disabled={!dirty}>
                                Revert
                            </button>
                        )}
                        <button
                            className="btn-small save-btn"
                            onClick={onSave}
                            title={detectPlatform() === 'macos' ? 'Save (Cmd+S)' : 'Save (Ctrl+S)'}
                            disabled={!filePath || !dirty}
                        >
                            Save
                        </button>
                    </div>
                </div>
            )}

            <Editor
                height="100%"
                path={ideStyle ? filePath ?? fileName : undefined}
                language={getLanguage(fileName)}
                value={content}
                theme={theme}
                options={{
                    minimap: { enabled: ideStyle && minimap, maxColumn: 100 },
                    fontSize: 13,
                    lineHeight: ideStyle ? 20 : 22,
                    fontFamily: '"SF Mono", "JetBrains Mono", "Fira Code", "Cascadia Mono", Consolas, Menlo, monospace',
                    fontLigatures: true,
                    scrollBeyondLastLine: false,
                    automaticLayout: true,
                    wordWrap: ideStyle ? 'off' : 'on',
                    tabSize: 4,
                    insertSpaces: true,
                    cursorBlinking: 'smooth',
                    smoothScrolling: true,
                    cursorSmoothCaretAnimation: 'on',
                    padding: { top: ideStyle ? 8 : 12, bottom: ideStyle ? 8 : 16 },
                    renderLineHighlight: ideStyle ? 'line' : 'gutter',
                    glyphMargin: ideStyle,
                    folding: true,
                    lineNumbersMinChars: 4,
                    renderWhitespace: 'selection',
                    scrollbar: { verticalScrollbarSize: 10, horizontalScrollbarSize: 10 },
                }}
                onChange={(value) => onChange?.(value || '')}
                beforeMount={configureMonacoDiagnostics}
                onMount={(editor, monaco) => {
                    editorRef.current = editor;
                    monacoRef.current = monaco;
                    decorationsRef.current = editor.createDecorationsCollection();
                    searchDecorationsRef.current = editor.createDecorationsCollection();
                    setEditorVersion((version) => version + 1);
                    editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyS, () => onSave?.());
                    // Widget-level blur also covers clicking a tab, sidebar, terminal,
                    // or another Monaco model; text-only blur misses those targets.
                    if (onBlur) editor.onDidBlurEditorWidget(() => onBlur());
                    if (onFocused) editor.onDidFocusEditorText(() => onFocused());
                }}
            />
        </div>
    );
};

export default CodeEditor;
