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
import type { AppManifest } from '../lib/appManifest';

// The live preview pane for the Create app's right column. It mounts the app
// being built in the SAME sandboxed runtime a docked .aip uses, so what the
// user sees IS what they'll ship. Reads the app folder from disk on demand and
// re-launches whenever `reloadKey` changes (the host bumps it after the agent
// mutates files, so edits show live).
//
// 🔴 It also passes `onDiagnostic` and renders the diagnostics strip. Without
// it the sandbox swallowed EVERY error the app threw — a boot-frozen app and a
// working-but-modal-covered app looked identical ("it just doesn't work"). The
// strip is what gives the user and the Create agent eyes.

interface CreatePreviewProps {
    /** Absolute path to the app folder on disk (the project's folderPath). */
    folderPath: string | null;
    /** Bumped by the host to force a re-read + re-launch after file edits. */
    reloadKey: number;
    /** Show the fullscreen button (host controls the fullscreen overlay). */
    onFullscreen?: () => void;
    /** A short note beside the title (the Remix surfaces say the preview is
     *  the workspace, not the installed app). */
    badge?: string;
}

const CreatePreview: React.FC<CreatePreviewProps> = ({ folderPath, reloadKey, onFullscreen, badge }) => {
    const containerRef = useRef<HTMLDivElement>(null);
    const sessionRef = useRef<AppRuntimeSession | null>(null);
    const [error, setError] = useState<string | null>(null);
    const [loading, setLoading] = useState(false);
    const [manifest, setManifest] = useState<AppManifest | null>(null);
    // Problems the running app reported (see appendPreviewIssue). Reset on every
    // (re)launch so a fixed error disappears instead of accumulating.
    const [issues, setIssues] = useState<PreviewIssue[]>([]);
    const [issuesOpen, setIssuesOpen] = useState(false);
    // Local manual-reload counter — combines with the host's reloadKey so the
    // effect re-runs on either a host-reported mutation OR a user click.
    const [manualReload, setManualReload] = useState(0);
    const effectiveKey = reloadKey + manualReload;

    // (Re)load the app whenever the folder or reload key changes.
    useEffect(() => {
        let cancelled = false;
        const run = async () => {
            if (!folderPath || !hasDesktopBridge()) {
                setError(folderPath ? 'Preview needs the desktop app.' : null);
                setManifest(null);
                return;
            }
            setLoading(true);
            setError(null);
            setIssues([]);
            try {
                const folder: AppFolder = await appFolderFromPath(folderPath);
                if (cancelled) return;
                setManifest(folder.manifest);
                // Tear down any prior session before mounting the new one.
                sessionRef.current?.close();
                sessionRef.current = null;
                if (!containerRef.current) return;
                // forceInline: the aip:// protocol only serves INSTALLED apps
                // (SQLite), but this project is still in development on disk —
                // mount the live folder bytes instead or the frame stays blank.
                const session = launchApp(containerRef.current, folder, {
                    forceInline: true,
                    // Passing this is what INJECTS the in-frame diagnostic
                    // reporter (appRuntime only injects it when a consumer
                    // listens) — the errors were never lost, just unheard.
                    onDiagnostic: (diag) => {
                        if (cancelled) return;
                        setIssues((prev) => appendPreviewIssue(prev, diag));
                    },
                });
                sessionRef.current = session;
            } catch (err) {
                if (cancelled) return;
                setError(err instanceof Error ? err.message : String(err));
                setManifest(null);
            } finally {
                if (!cancelled) setLoading(false);
            }
        };
        void run();
        return () => {
            cancelled = true;
        };
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [folderPath, effectiveKey]);

    // Clean up the session on unmount.
    useEffect(() => {
        return () => {
            sessionRef.current?.close();
            sessionRef.current = null;
        };
    }, []);

    return (
        <div className="create-preview">
            <div className="create-preview-titlebar" data-tauri-drag-region>
                <span className="create-preview-title" data-tauri-drag-region>
                    {manifest ? manifest.name : 'Preview'}
                </span>
                {badge && (
                    <span className="create-preview-badge" data-tauri-drag-region>
                        {badge}
                    </span>
                )}
                {/* Fills the titlebar's empty space and doubles as a window-drag
                    handle, so the preview's top strip moves the window like the
                    left sections' titlebars. Only these non-interactive elements
                    (container, title, spacer) carry data-tauri-drag-region, so
                    the action buttons stay clickable. */}
                <div className="create-preview-titlebar-drag" data-tauri-drag-region aria-hidden="true" />
                <div className="create-preview-actions">
                    <button
                        type="button"
                        className="create-preview-btn"
                        title="Reload preview"
                        aria-label="Reload preview"
                        onClick={() => setManualReload((n) => n + 1)}
                    >
                        ↻
                    </button>
                    {onFullscreen && (
                        <button
                            type="button"
                            className="create-preview-btn"
                            title="Full screen"
                            aria-label="Full screen preview"
                            onClick={onFullscreen}
                        >
                            ⤢
                        </button>
                    )}
                </div>
            </div>
            <div className="create-preview-stage">
                {loading && <div className="create-preview-loading">Loading preview…</div>}
                {error && (
                    <div className="create-preview-error">
                        <strong>Can’t preview yet</strong>
                        <p>{error}</p>
                        <p className="create-preview-hint">
                            Add an app.json and an entry HTML file, then ask the agent (or use Reload).
                        </p>
                    </div>
                )}
                <div className="create-preview-container" ref={containerRef} />
            </div>
            {/* The diagnostics strip: invisible when the app is clean. Styled with
                the host's own vocabulary (.app-diagnostics in App.css) and shared
                verbatim with PreviewOverlay — the repo keeps small presentational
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

export default CreatePreview;