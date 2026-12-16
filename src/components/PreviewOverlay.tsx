import React, { useEffect, useRef, useState } from 'react';
import {
    appendPreviewIssue,
    launchApp,
    type AppRuntimeSession,
    type AppFolder,
    type PreviewIssue,
} from '../lib/appRuntime';
import { appFolderFromPath } from '../lib/appPackage';
import { hasDesktopBridge } from '../lib/desktop';
import { closePreview, useActivePreview } from '../lib/previewStore';
import './PreviewOverlay.css';

// The host-owned live-preview overlay for .aip apps with the `preview`
// capability. When an app calls window.chatoss.preview.launch(folderPath), the
// bridge registers the request in previewStore; this component (mounted once in
// App.tsx, over the app overlays) renders it: reads the folder from disk,
// mounts it in the SAME sandboxed runtime a docked .aip uses (forceInline —
// the folder isn't installed), and re-launches when the app calls
// preview.reload(). The app's own frame cannot host this — only the host can
// inject the bridge into a second sandboxed frame.
//
// 🔴 It passes `onDiagnostic` and renders the diagnostics strip: the runtime
// only injects the in-frame reporter when a consumer listens, so before this
// every console error, uncaught exception, unhandled rejection, failed resource
// load and blank render inside a previewed app went nowhere.

const PreviewOverlay: React.FC = () => {
    const request = useActivePreview();
    const containerRef = useRef<HTMLDivElement>(null);
    const sessionRef = useRef<AppRuntimeSession | null>(null);
    const [error, setError] = useState<string | null>(null);
    const [loading, setLoading] = useState(false);
    // Problems the previewed app reported (see appendPreviewIssue). Reset on
    // every (re)launch so a fixed error disappears instead of accumulating.
    const [issues, setIssues] = useState<PreviewIssue[]>([]);
    const [issuesOpen, setIssuesOpen] = useState(false);

    // (Re)launch whenever the request (or its reload key) changes.
    useEffect(() => {
        let cancelled = false;
        const run = async () => {
            if (!request || !hasDesktopBridge()) {
                setError(request ? 'Preview needs the desktop app.' : null);
                return;
            }
            setLoading(true);
            setError(null);
            setIssues([]);
            try {
                const folder: AppFolder = await appFolderFromPath(request.folderPath);
                if (cancelled) return;
                sessionRef.current?.close();
                sessionRef.current = null;
                if (!containerRef.current) return;
                const session = launchApp(containerRef.current, folder, {
                    forceInline: true,
                    onDiagnostic: (diag) => {
                        if (cancelled) return;
                        setIssues((prev) => appendPreviewIssue(prev, diag));
                    },
                });
                sessionRef.current = session;
            } catch (err) {
                if (cancelled) return;
                setError(err instanceof Error ? err.message : String(err));
            } finally {
                if (!cancelled) setLoading(false);
            }
        };
        void run();
        return () => {
            cancelled = true;
        };
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [request?.id, request?.reloadKey]);

    // Tear down the session when the preview closes.
    useEffect(() => {
        if (request) return;
        sessionRef.current?.close();
        sessionRef.current = null;
        setError(null);
        setLoading(false);
        setIssues([]);
    }, [request]);

    if (!request) return null;

    return (
        <div className="preview-overlay">
            <div className="preview-overlay-titlebar" data-tauri-drag-region>
                <span className="preview-overlay-title" data-tauri-drag-region>
                    {request.name}
                </span>
                {/* Empty filler that turns the titlebar's blank space into a
                    window-drag handle. Only the non-interactive elements carry
                    data-tauri-drag-region, so the close button stays clickable
                    (see AGENTS.md: never put it on a whole scroll/text area). */}
                <div className="preview-overlay-drag" data-tauri-drag-region aria-hidden="true" />
                <button
                    type="button"
                    className="preview-overlay-btn"
                    title="Close preview"
                    aria-label="Close preview"
                    onClick={() => closePreview(request.id)}
                >
                    ×
                </button>
            </div>
            <div className="preview-overlay-stage">
                {loading && <div className="preview-overlay-loading">Loading preview…</div>}
                {error && (
                    <div className="preview-overlay-error">
                        <strong>Can’t preview</strong>
                        <p>{error}</p>
                    </div>
                )}
                <div className="preview-overlay-container" ref={containerRef} />
            </div>
            {/* The diagnostics strip: invisible when the app is clean. Styled with
                the host's own vocabulary (.app-diagnostics in App.css) and shared
                verbatim with CreatePreview — the repo keeps small presentational
                blocks duplicated per surface rather than cross-importing. */}
            {issues.length > 0 && (
                <div className={`app-diagnostics${issues.every((i) => i.kind === 'warn') ? ' app-diagnostics--warn' : ''}`}>
                    <button
                        type="button"
                        className="app-diagnostics-summary"
                        aria-expanded={issuesOpen}
                        onClick={() => setIssuesOpen((open) => !open)}
                    >
                        <span className="app-diagnostics-dot" aria-hidden="true" />
                        <span>
                            {issues.length} {issues.length === 1 ? 'problem' : 'problems'} in this app
                        </span>
                        <span className="app-diagnostics-chevron" aria-hidden="true">
                            {issuesOpen ? '▾' : '▸'}
                        </span>
                    </button>
                    {issuesOpen && (
                        <ul className="app-diagnostics-list">
                            {issues.map((issue, index) => (
                                <li
                                    key={`${issue.kind}:${issue.text}:${index}`}
                                    className={`app-diagnostics-item app-diagnostics-item--${issue.kind}`}
                                >
                                    <span className="app-diagnostics-kind">{issue.kind}</span>
                                    <span className="app-diagnostics-text">{issue.text}</span>
                                    {issue.count > 1 && <span className="app-diagnostics-count">×{issue.count}</span>}
                                </li>
                            ))}
                        </ul>
                    )}
                </div>
            )}
        </div>
    );
};

export default PreviewOverlay;
