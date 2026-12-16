import React, { useEffect, useRef, useCallback, useState, useSyncExternalStore } from 'react';
import {
    launchApp,
    dispatchDropToSession,
    type AppRuntimeSession,
    type AppFolder,
} from '../lib/appRuntime';
import type { DroppedFile } from '../lib/appBridge';
import { floatingWindowSpecOf, type AppManifest } from '../lib/appManifest';
import { isAppWindowChrome } from '../lib/appWindowMode';
import { closeCurrentAppWindow } from '../lib/windowState';
import { installExternalApp, rollbackExternalApp, snapshotExternalApp, useExternalApps } from '../lib/externalApps';
import { buildAipBytes, parseAipBytes } from '../lib/aip';
import { downloadUrlB64, hasDesktopBridge } from '../lib/desktop';
import { remixDock, useRemixes } from '../lib/remix';
import {
    checkAipUpdate,
    clearAipUpdateCache,
    compareVersions,
    describeError,
    downloadReleaseAsset,
    downloadRepoAip,
    findAipAsset,
    makeAppJsonSnapshot,
    makeSnapshot,
    type RepoAppJson,
    type RepoReleaseInfo,
} from '../lib/aipUpdateCheck';
import './AppRuntimeView.css';

// The React component that renders a running .aip app. It creates the
// container div, launches the app via the runtime, and handles drag-and-drop
// file import (reusing the depth-counter pattern from AppsSection.tsx).
//
// This is what App.tsx renders when the user opens an external app from the
// dock. Built-in apps still render their own React sections directly; external
// apps render through this component.
//
// The titlebar also hosts the in-app UPDATE button: when the app is tracked
// against a GitHub repo (sourceRepoUrl recorded — a Store install, or a local
// publish from a github.com git folder) and the repo's app.json version
// (or latest release) differs from the installed version, an Update button
// appears. Clicking it downloads + installs in place. App.tsx keys this overlay
// by `${id}:${installedAt}`, so the in-place install REMOUNTS the running app
// with the new files — no quit & reopen — and that remount is also why the
// outcome notice lives in a module store (runtimeNotices) rather than
// component state: component state died with the old instance, so a successful
// update used to show no message at all.

interface AppRuntimeViewProps {
    manifest: AppManifest;
    folder: AppFolder;
    /** The app's manifest icon as a data URL (shown in the titlebar). */
    icon?: string;
    /** Whether this app is the foreground overlay. When false the app stays
     *  MOUNTED (its state persists) but is hidden — and its embedded native web
     *  views are parked offscreen so they don't cover the visible app. */
    visible?: boolean;
    onClose?: () => void;
    /** 🔧 Open (or close) the right-side REMIX agent for this app: the host
     *  creates/opens the app's remix workspace and slides the drawer in beside
     *  the running app. Absent ⇒ no Remix button. */
    onRemix?: () => void;
    /** The remix drawer's state for this app — drives the Remix button. */
    remixUi?: { drawerOpen: boolean; preparing: boolean; updating: boolean };
    /** Update an app whose DOCK RUNS ITS REMIX: the host merges upstream into the
     *  remix (the offered release `tag`, else the default branch) and reinstalls,
     *  through the remix controller — so conflicts reach the remix agent and the
     *  result shows in the drawer. */
    onRemixUpdate?: (tag: string | null) => void;
}

// ── Outcome notices that survive the post-install remount ────────────────────
interface RuntimeNotice {
    text: string;
    kind: 'ok' | 'error' | 'info';
}
const runtimeNotices = new Map<string, RuntimeNotice>();
const runtimeNoticeListeners = new Set<() => void>();
const setRuntimeNotice = (appId: string, notice: RuntimeNotice | null): void => {
    if (notice) runtimeNotices.set(appId, notice);
    else runtimeNotices.delete(appId);
    for (const listener of runtimeNoticeListeners) listener();
};
const subscribeRuntimeNotices = (listener: () => void): (() => void) => {
    runtimeNoticeListeners.add(listener);
    return () => runtimeNoticeListeners.delete(listener);
};
/** The app's current notice — the SAME object until it changes (a stable
 *  useSyncExternalStore snapshot; see the v1.27.0 note in lib/remix.ts). */
const useRuntimeNotice = (appId: string): RuntimeNotice | null =>
    useSyncExternalStore(
        subscribeRuntimeNotices,
        () => runtimeNotices.get(appId) ?? null,
        () => null,
    );

/** The live update-check state for the running app. */
interface RuntimeUpdateInfo {
    checking: boolean;
    available: boolean;
    source: 'appJson' | 'release' | null;
    appJson: RepoAppJson | null;
    release: RepoReleaseInfo | null;
}

const AppRuntimeView: React.FC<AppRuntimeViewProps> = ({
    manifest,
    folder,
    icon,
    visible = true,
    onClose,
    onRemix,
    remixUi,
    onRemixUpdate,
}) => {
    const containerRef = useRef<HTMLDivElement>(null);
    const sessionRef = useRef<AppRuntimeSession | null>(null);
    const dragDepthRef = useRef(0);
    const records = useExternalApps();
    const record = records.find((r) => r.id === manifest.id);
    // 🔧 Is this app REMIXED, and does the dock run the remix? Only then does
    // "Update" change meaning: instead of overwriting the app with upstream, it
    // MERGES upstream into the remix workspace (git three-way merge) and
    // reinstalls the merged result — "update while keeping my remix". When the
    // dock runs the ORIGINAL (a remix that was never applied, or after "Restore
    // original app"), a plain update is right. Reactive via useRemixes.
    const remixes = useRemixes();
    const remix = remixes.find((r) => r.appId === manifest.id) ?? null;
    const dockRunsRemix = !!remix && remixDock(remix) === 'remix';
    const [updateInfo, setUpdateInfo] = useState<RuntimeUpdateInfo>({
        checking: false,
        available: false,
        source: null,
        appJson: null,
        release: null,
    });
    const [updating, setUpdating] = useState(false);
    const updateNotice = useRuntimeNotice(manifest.id);
    const setUpdateNotice = useCallback(
        (text: string | null, kind: RuntimeNotice['kind'] = 'info') => setRuntimeNotice(manifest.id, text ? { text, kind } : null),
        [manifest.id],
    );
    // Success notices clear themselves; errors stay until dismissed.
    useEffect(() => {
        if (!updateNotice || updateNotice.kind !== 'ok') return;
        const timer = window.setTimeout(() => setRuntimeNotice(manifest.id, null), 12000);
        return () => window.clearTimeout(timer);
    }, [updateNotice, manifest.id]);
    // Bumped by the "Check for updates" button: clears the caches and re-runs
    // the effect below (the same pattern as the Library's Updates section).
    const [checkNonce, setCheckNonce] = useState(0);
    // True while the in-flight check was triggered by the button (not the
    // mount/installedAt auto-check), so a "you're up to date" result only
    // surfaces a notice when the user asked for it.
    const manualCheckRef = useRef(false);
    // Transient "up to date" / "couldn't check" feedback (auto-clears).
    const [checkNotice, setCheckNotice] = useState<string | null>(null);

    // Launch the app when the component mounts.
    useEffect(() => {
        if (!containerRef.current) return;
        const session = launchApp(containerRef.current, folder);
        sessionRef.current = session;

        return () => {
            session.close();
            sessionRef.current = null;
        };
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);

    // Foreground/background the session (declared AFTER launch so the session
    // exists). Hides/restores the app's embedded native web views.
    useEffect(() => {
        sessionRef.current?.setVisible(visible);
    }, [visible]);

    // ── GitHub update check (update-tracked apps) ──────────────────────────
    // The repo's latest GitHub Release tag is the primary signal (api.github.com
    // is not CDN-cached); the cache-busted repo app.json is the fallback for
    // repos without releases. An update is offered ONLY when the latest version
    // is strictly newer than the installed one — a downgrade is never offered.
    // Re-runs when the record changes (e.g. after an in-place update stamps a
    // new installedAt).
    const repoUrl = typeof record?.sourceRepoUrl === 'string' ? record.sourceRepoUrl : '';
    useEffect(() => {
        if (!repoUrl) return;
        let cancelled = false;
        // Consume the manual-check flag up front so a re-run caused by an
        // installedAt change (not a button click) never shows the notice.
        const wasManual = manualCheckRef.current;
        manualCheckRef.current = false;
        setUpdateInfo((prev) => ({ ...prev, checking: true }));
        void checkAipUpdate(repoUrl, record?.manifest.version, record?.installSnapshot).then((result) => {
            if (cancelled) return;
            if (result.status === 'update' && result.source === 'appJson') {
                setUpdateInfo({ checking: false, available: true, source: 'appJson', appJson: result.appJson, release: null });
            } else if (result.status === 'update' && result.source === 'release') {
                setUpdateInfo({ checking: false, available: true, source: 'release', appJson: null, release: result.release });
            } else {
                setUpdateInfo({ checking: false, available: false, source: null, appJson: null, release: null });
                if (wasManual) {
                    setCheckNotice(result.status === 'error' ? "Couldn't check for updates." : "You're up to date.");
                }
            }
        });
        return () => {
            cancelled = true;
        };
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [repoUrl, record?.installedAt, checkNonce]);

    // "Check for updates": drop the cached results and re-run the check now
    // (the same pattern as the Library's Updates section).
    const checkForUpdates = useCallback(() => {
        clearAipUpdateCache();
        manualCheckRef.current = true;
        setCheckNonce((n) => n + 1);
    }, []);

    // Auto-clear the transient "up to date" / "couldn't check" notice.
    useEffect(() => {
        if (!checkNotice) return;
        const t = window.setTimeout(() => setCheckNotice(null), 4000);
        return () => window.clearTimeout(t);
    }, [checkNotice]);

    // Update-in-place from the running app's titlebar. Same two download paths
    // as the Library's Updates section: rebuild the .aip from the repo's files
    // (appJson source) or download the release asset (release source).
    //
    // 🔧 When the app is REMIXED, neither download path runs: the update merges
    // upstream into the remix workspace instead (git), then reinstalls from the
    // workspace — so the user's changes survive the update. Conflicts stop the
    // install and hand the user to the remix surfaces (where the agent resolves
    // the markers); the merge state stays in the workspace on purpose.
    const applyUpdate = useCallback(async () => {
        if (!repoUrl || !updateInfo.source) return;
        if (!hasDesktopBridge()) {
            setUpdateNotice('Updates download in the desktop app — open the repo to get the .aip manually.', 'info');
            return;
        }
        if (remix && dockRunsRemix) {
            if (!remix.upstreamUrl) {
                setUpdateNotice(
                    'Your dock runs a local-only remix of this app, so an update would replace your changes. Open Remix → ⋯ → Restore original app first, then update.',
                    'info',
                );
                return;
            }
            if (!onRemixUpdate) {
                setUpdateNotice('Open this app in the main ChatOSS window to update your remix.', 'info');
                return;
            }
            onRemixUpdate(updateInfo.source === 'release' ? (updateInfo.release?.tag ?? null) : null);
            return;
        }
        setUpdating(true);
        try {
            // RC-8: snapshot the installed version first, so a failed update
            // rolls back instead of stranding the app.
            const previous = snapshotExternalApp(manifest.id);
            try {
                if (updateInfo.source === 'appJson' && updateInfo.appJson) {
                    const bytes = await downloadRepoAip(repoUrl, updateInfo.appJson.branch, {
                        fetchFn: globalThis.fetch.bind(globalThis),
                        buildAip: buildAipBytes,
                    });
                    const parsed = parseAipBytes(bytes);
                    await installExternalApp(parsed, {
                        repoUrl,
                        snapshot: makeAppJsonSnapshot(repoUrl, updateInfo.appJson),
                    });
                    // The install remounted this view; the module store carries
                    // the notice to the new instance.
                    setUpdateNotice(`${parsed.manifest.name} updated to v${updateInfo.appJson.version}.`, 'ok');
                } else if (updateInfo.source === 'release' && updateInfo.release) {
                    const asset = findAipAsset(updateInfo.release.assets, manifest.id);
                    if (!asset) {
                        const releasePage = updateInfo.release.tag
                            ? `${repoUrl}/releases/tag/${encodeURIComponent(updateInfo.release.tag)}`
                            : `${repoUrl}/releases`;
                        throw new Error(
                            `This release has no installable .aip or .zip asset. Open the release page to download it manually: ${releasePage}`,
                        );
                    }
                    const bytes = await downloadReleaseAsset(asset.url, downloadUrlB64);
                    const parsed = parseAipBytes(bytes);
                    await installExternalApp(parsed, {
                        repoUrl,
                        snapshot: makeSnapshot(repoUrl, updateInfo.release),
                    });
                    setUpdateNotice(`${parsed.manifest.name} updated to ${updateInfo.release.tag ?? 'the latest release'}.`, 'ok');
                }
            } catch (err) {
                if (previous) {
                    await rollbackExternalApp(manifest.id, previous).catch(() => undefined);
                }
                throw err;
            }
        } catch (err) {
            setUpdateNotice(`Update failed: ${describeError(err)}`, 'error');
        } finally {
            setUpdating(false);
        }
    }, [repoUrl, updateInfo, manifest.id, remix, dockRunsRemix, onRemixUpdate, setUpdateNotice]);

    // ── Drag-and-drop file import ──────────────────────────────────────────
    // Reuses the depth-counter pattern from AppsSection.tsx so child
    // dragleave events don't flicker the overlay.
    const handleDragEnter = useCallback((e: React.DragEvent) => {
        e.preventDefault();
        e.stopPropagation();
        dragDepthRef.current += 1;
        const overlay = containerRef.current?.querySelector('.app-drop-overlay');
        if (overlay) (overlay as HTMLElement).style.display = 'flex';
    }, []);

    const handleDragLeave = useCallback((e: React.DragEvent) => {
        e.preventDefault();
        e.stopPropagation();
        dragDepthRef.current -= 1;
        if (dragDepthRef.current <= 0) {
            dragDepthRef.current = 0;
            const overlay = containerRef.current?.querySelector('.app-drop-overlay');
            if (overlay) (overlay as HTMLElement).style.display = 'none';
        }
    }, []);

    const handleDragOver = useCallback((e: React.DragEvent) => {
        // Both dragenter AND dragover must be cancelled for WKWebView.
        e.preventDefault();
        e.stopPropagation();
    }, []);

    const handleDrop = useCallback(
        (e: React.DragEvent) => {
            e.preventDefault();
            e.stopPropagation();
            dragDepthRef.current = 0;
            const overlay = containerRef.current?.querySelector('.app-drop-overlay');
            if (overlay) (overlay as HTMLElement).style.display = 'none';

            const files = e.dataTransfer?.files;
            if (!files || files.length === 0) return;

            const dropped: DroppedFile[] = Array.from(files).map((file) => ({
                name: file.name,
                type: file.type,
                size: file.size,
                text: () => file.text(),
                arrayBuffer: () => file.arrayBuffer(),
            }));

            // Dispatch to the app via the runtime.
            if (sessionRef.current) {
                dispatchDropToSession(sessionRef.current.id, dropped);
            }
        },
        [],
    );

    const hasFileDrop = manifest.capabilities?.includes('fileDrop');

    // Defensive no-downgrade guard: only show the Update button when the latest
    // version the checker reported is strictly NEWER than the installed one.
    // The checker already enforces this, but the UI must never offer a
    // downgrade even if a stale/cached result slipped through — show nothing
    // (which reads as "up to date") instead.
    const latestVersionForRuntime = (info: RuntimeUpdateInfo): string | null => {
        if (info.appJson) return info.appJson.version;
        if (info.release?.tag) {
            const stripped = info.release.tag.replace(/^v/i, '');
            return stripped.length > 0 ? stripped : null;
        }
        return null;
    };
    // A remix that already merged the offered release tag (its app.json may not
    // carry the tag's version) must not be offered the same release forever.
    const alreadyMerged =
        dockRunsRemix && updateInfo.source === 'release' && !!updateInfo.release?.tag && remix?.lastMergedRef === updateInfo.release.tag;
    const effectiveAvailable =
        updateInfo.available && !alreadyMerged && compareVersions(latestVersionForRuntime(updateInfo), manifest.version) > 0;
    const busyUpdating = updating || !!remixUi?.updating;

    // ── Floating-app-window chrome ───────────────────────────────────────────
    // In an app window (label main-app-N, no dock rendered) this titlebar is the
    // window's ONLY chrome, so two things change:
    //   • the × closes the WINDOW rather than just unmounting the app — and it is
    //     the ONLY way out of an undecorated one, so it must never be missing
    //     (cf. the "equal z-index traps overlay exits" bug: never ship a surface
    //     with no exit); and
    //   • when the manifest asked for `decorations: false` there are no traffic
    //     lights to clear, so the macOS 84px inset is dropped and the bar shrinks
    //     back to its compact height.
    const appWindowSpec = isAppWindowChrome() ? floatingWindowSpecOf(manifest) : null;
    const chromeless = !!appWindowSpec && !appWindowSpec.decorations;

    return (
        <div
            className={`app-runtime-shell${appWindowSpec ? ' app-runtime-shell--window' : ''}${
                chromeless ? ' app-runtime-shell--chromeless' : ''
            }`}
            onDragEnter={hasFileDrop ? handleDragEnter : undefined}
            onDragLeave={hasFileDrop ? handleDragLeave : undefined}
            onDragOver={hasFileDrop ? handleDragOver : undefined}
            onDrop={hasFileDrop ? handleDrop : undefined}
        >
            <div className="app-runtime-titlebar" data-tauri-drag-region>
                {icon && <img className="app-runtime-icon" src={icon} alt="" data-tauri-drag-region />}
                <span className="app-runtime-title" data-tauri-drag-region>
                    {manifest.name}
                </span>
                {/* 🔴 Tauri matches the drag region on the EVENT TARGET's own
                    attribute (no ancestor walk), so the bar's non-interactive
                    children each need it or a click there does nothing. This
                    filler also replaces the title's old margin-right:auto, so a
                    long app name truncates instead of pushing the buttons. */}
                <div className="app-runtime-titlebar-drag" data-tauri-drag-region aria-hidden="true" />
                {/* 🔧 Remix — always offered (even for an app with no source
                    repo: the remix workspace still works, and the drawer
                    explains when a PR is impossible). This is the per-app half
                    of the two remix entry points; the Code section's Remix tab
                    is the other. */}
                {onRemix && (
                    <button
                        type="button"
                        className={`app-runtime-remix${remixUi?.drawerOpen ? ' is-open' : ''}${remix ? ' is-remixed' : ''}`}
                        onClick={onRemix}
                        disabled={!!remixUi?.preparing}
                        aria-pressed={!!remixUi?.drawerOpen}
                        title={
                            remixUi?.drawerOpen
                                ? 'Close the remix panel'
                                : remix
                                  ? `Open your remix of ${manifest.name}${dockRunsRemix ? ' — your dock runs it' : ''}`
                                  : `Remix ${manifest.name} — change it with the AI agent and keep getting its updates`
                        }
                    >
                        {remixUi?.preparing ? (
                            'Preparing…'
                        ) : remix ? (
                            <>
                                <span className="app-runtime-remix__dot" aria-hidden="true" />
                                Remixed
                            </>
                        ) : (
                            'Remix'
                        )}
                    </button>
                )}
                {repoUrl && (
                    <button
                        type="button"
                        className="app-runtime-check"
                        disabled={updateInfo.checking || busyUpdating}
                        onClick={checkForUpdates}
                    >
                        {updateInfo.checking ? 'Checking…' : 'Check for updates'}
                    </button>
                )}
                {effectiveAvailable && (
                    <button
                        type="button"
                        className="app-runtime-update"
                        disabled={busyUpdating}
                        onClick={() => void applyUpdate()}
                        title={
                            dockRunsRemix
                                ? remix?.upstreamUrl
                                    ? 'Merge this update into your remix and reinstall it — your changes are kept'
                                    : 'Your dock runs a local-only remix — restore the original app before updating'
                                : undefined
                        }
                    >
                        {busyUpdating
                            ? 'Updating…'
                            : dockRunsRemix
                              ? updateInfo.source === 'appJson' && updateInfo.appJson
                                  ? `Update & merge remix (v${updateInfo.appJson.version})`
                                  : updateInfo.release?.tag
                                    ? `Update & merge remix (${updateInfo.release.tag})`
                                    : 'Update & merge remix'
                              : updateInfo.source === 'appJson' && updateInfo.appJson
                                ? `Update to v${updateInfo.appJson.version}`
                                : 'Update'}
                    </button>
                )}
                {/* In an app window the × always renders (it closes the window,
                    and an undecorated window has no other exit); inline it stays
                    tied to the host-supplied onClose. */}
                {(appWindowSpec || onClose) && (
                    <button
                        type="button"
                        className="app-runtime-close"
                        onClick={() => {
                            if (appWindowSpec) void closeCurrentAppWindow();
                            else onClose?.();
                        }}
                        aria-label={appWindowSpec ? 'Close window' : 'Close app'}
                        title={appWindowSpec ? 'Close window' : undefined}
                    >
                        ×
                    </button>
                )}
            </div>
            {updateNotice && (
                <div
                    className={`app-runtime-update-notice${updateNotice.kind === 'error' ? ' app-runtime-update-notice--error' : ''}`}
                    role={updateNotice.kind === 'error' ? 'alert' : 'status'}
                >
                    <span className="app-runtime-update-notice__text">{updateNotice.text}</span>
                    <button
                        type="button"
                        className="app-runtime-update-notice__dismiss"
                        aria-label="Dismiss"
                        title="Dismiss"
                        onClick={() => setUpdateNotice(null)}
                    >
                        ×
                    </button>
                </div>
            )}
            {checkNotice && (
                <div className="app-runtime-check-notice" role="status">
                    {checkNotice}
                </div>
            )}
            <div className="app-runtime-container" ref={containerRef}>
                {/* A window-drag surface inside the app's own frame — the iframe
                    swallows pointer events, so without this rail a full-bleed
                    .aip app is the only surface in ChatOSS you cannot drag the
                    window by. Kept to 6px because it does cost the app those
                    pixels; a comfortable in-frame drag strip needs a proxy-side
                    hook (an app-declared drag region posted over the bridge). */}
                <div className="app-runtime-drag-rail" data-tauri-drag-region aria-hidden="true" />
            </div>
            {hasFileDrop && (
                <div className="app-drop-overlay" style={{ display: 'none' }}>
                    <div className="app-drop-message">
                        Drop files to import into {manifest.name}
                    </div>
                </div>
            )}
        </div>
    );
};

export default AppRuntimeView;