import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import './apps.css';
import './store.css';
import StoreView from './StoreView';
import {
    descriptorFor,
    isDockPinned,
    setAppDockVisible,
    useInstalledApps,
} from '../lib/appRegistry';
import { aipFileName, buildAipBytes, bytesToBase64, parseAipBytes } from '../lib/aip';
import { CODE_VIEW_REQUEST_KEY } from '../lib/sectionState';
import { remixDock, useRemixes } from '../lib/remix';
import {
    filesOf,
    installExternalApp,
    rollbackExternalApp,
    snapshotExternalApp,
    uninstallExternalApp,
    useExternalApps,
    type ExternalAppRecord,
} from '../lib/externalApps';
import { exportDataB64, hasDesktopBridge, importDataB64, downloadUrlB64 } from '../lib/desktop';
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
    type ReleaseAsset,
    type RepoAppJson,
    type RepoReleaseInfo,
} from '../lib/aipUpdateCheck';
import { isLeaderWindow } from '../lib/windowRole';
import {
    getCapabilityStates,
    listGrants,
    revokeAllGrants,
    setAppTrusted,
    setCapabilityEnabled,
    useTrustedApps,
    type GrantInfo,
} from '../lib/approvals';
import { CAPABILITIES } from '../lib/capabilities';
import { sectionGlyph, type AppSection } from '../components/SectionSwitcher';
import type { DocsTopic } from '../docs/DocsSection';
import { describeTrigger } from '../auto/types';
import type { BackgroundRunStatus, BackgroundStore, LiveBackgroundTask } from '../lib/useBackgroundTasks';

// The Apps app — the OS's app manager PLUS the App Store. Two top-left tab
// options, the same pattern as the Code app's Code | Create toggle:
//   • STORE (new, defaults open when you click Apps) — browse published apps
//     with category + popularity/new filters; publish is a form (name,
//     description, category, github.com repo link) reviewed instantly by
//     DeepSeek V4.1 Flash (charged to the account). GitHub links open in the
//     DEFAULT browser; the store hosts no .aip files.
//   • LIBRARY (the former full screen) — the installed-apps manager: install
//     .aip apps (drop anywhere / Install from file…), run/open/manage them in
//     a Mac-style grid. Building apps now lives in the Code app, which has a
//     Code|Create mode toggle; the "Create an app" button navigates there
//     (Code section, Create mode selected).
//   • 🔴 Built-ins are PERMANENT — hideable from the dock, never deletable
//     (owner decision, 2026-07-16); Remove exists only for .aip installs.

// The persisted tab choice (last-wins across windows; defaults to Store so
// clicking Apps always lands on the new browsing screen first).
const APPS_TAB_KEY = 'chatoss.apps.tab.v1';
const LIBRARY_TAB_ID = 'library';

// The persisted flag the Code section reads to start in Create mode. Setting this
// to '1' BEFORE switching to the Code section makes Code mount already in Create
// mode — the "Create an app" button here does exactly that.
const CODE_CREATE_MODE_KEY = 'chatoss.code.createMode.v1';

interface ImportNotice {
    kind: 'ok' | 'error';
    text: string;
    /** Open-the-app action shown after a successful install. */
    openId?: string;
}

/** The live update-check state for one Store-tracked installed app. */
interface UpdateInfo {
    repoUrl: string;
    /** Which source the available update comes from (null = none yet). */
    source: 'appJson' | 'release' | null;
    /** The repo's app.json (appJson source — repos without GitHub Releases). */
    appJson: RepoAppJson | null;
    /** The repo's current latest release (release source). */
    release: RepoReleaseInfo | null;
    /** The .aip asset to download from that release (release source). */
    asset: ReleaseAsset | null;
    /** True when the repo's app.json version (or latest release) differs from
     *  what is installed. */
    available: boolean;
    checking: boolean;
    error: string | null;
}

/** Human labels for the grant rows in the Permissions panel. */
const grantLabel = (grant: GrantInfo): string => {
    const base: Record<string, string> = {
        terminal: 'Terminal',
        fileAccess: 'Files',
        dataStore: 'Shared data',
        toolsStore: 'AI tool',
        webSearch: 'Web search',
        'app-update': 'App update',
    };
    const name = base[grant.capability] ?? grant.capability;
    return grant.scope ? `${name} (${grant.scope})` : name;
};

const decisionLabel = (decision: GrantInfo['decision']): string =>
    decision === 'always' ? 'Always allowed' : decision === 'denied' ? 'Denied' : 'This session';

// ── Background activity helpers ───────────────────────────────────────────────
// A stable empty list so the Activity memo doesn't re-run when the store is absent.
const EMPTY_BG_TASKS: LiveBackgroundTask[] = [];

const RUN_STATUS_LABEL: Record<BackgroundRunStatus, string> = {
    running: 'Running',
    success: 'Success',
    failed: 'Failed',
    timeout: 'Timed out',
    denied: 'Denied',
    interrupted: 'Interrupted',
    skipped: 'Skipped',
};

// Relative time for a PAST run ("just now", "3m ago", "2h ago", …). Coarse on
// purpose — re-renders come from the store (run start/finish), like Auto's history.
const agoLabel = (ts: number): string => {
    const mins = Math.max(0, Math.floor((Date.now() - ts) / 60_000));
    if (mins < 1) return 'just now';
    if (mins < 60) return `${mins}m ago`;
    const hrs = Math.floor(mins / 60);
    if (hrs < 24) return `${hrs}h ago`;
    const days = Math.floor(hrs / 24);
    if (days < 7) return `${days}d ago`;
    return `${Math.floor(days / 7)}w ago`;
};

// Relative time until a FUTURE fire ("shortly", "in 3m", "in 2h", …).
const untilLabel = (ts: number): string => {
    const mins = Math.round((ts - Date.now()) / 60_000);
    if (mins <= 0) return 'shortly';
    if (mins < 60) return `in ${mins}m`;
    const hrs = Math.round(mins / 60);
    if (hrs < 24) return `in ${hrs}h`;
    return `in ${Math.round(hrs / 24)}d`;
};

// ── Store | Library mode icons (the Apps app's two top-left options) ────────
// A storefront awning for Store (the browsing/publish screen), and a book stack
// for Library (the installed-apps manager). Mirrors Code's CodeModeIcon /
// CreateModeIcon pattern: icon LEFT of the word, active one accent-colored.

const StoreModeIcon: React.FC = () => (
    <svg width="15" height="15" viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <path d="M2.5 2h3l1.5 3.5h5.5L11 12.5H5L3 6" stroke="currentColor" strokeWidth="1.3" strokeLinejoin="round" />
        <path d="M4 13h8" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
        <circle cx="6" cy="15" r="1.1" stroke="currentColor" strokeWidth="1.2" />
        <circle cx="10.5" cy="15" r="1.1" stroke="currentColor" strokeWidth="1.2" />
    </svg>
);

const LibraryModeIcon: React.FC = () => (
    <svg width="15" height="15" viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <path d="M8 2.9v9.6" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
        <path d="M3.2 3.4v9.6c0 .3.2.5.5.5h8.6c.3 0 .5-.2.5-.5V3.4" stroke="currentColor" strokeWidth="1.3" strokeLinejoin="round" />
        <path d="M2.7 3.2h10.6M2.7 13.3h10.6" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
    </svg>
);

interface AppsSectionProps {
    onOpenApp: (section: AppSection) => void;
    /** Open an installed .aip app (rendered by the app runtime). */
    onOpenExternal?: (appId: string) => void;
    /** Deep-link into the Docs app at a specific topic. */
    onOpenDocs?: (topic: DocsTopic) => void;
    /** Remix an installed .aip app (Code → Remix, with its workspace open). */
    onRemixApp?: (appId: string) => void;
    /** The background-task store (scheduler state), mounted ONCE in App.tsx. Drives
     *  the Background activity view + Run-now. */
    backgroundStore?: BackgroundStore;
}

const AppsSection: React.FC<AppsSectionProps> = ({ onOpenApp, onOpenExternal, onOpenDocs, onRemixApp, backgroundStore }) => {
    const installed = useInstalledApps();
    const externalRecords = useExternalApps();
    // Which installed apps have a remix — and whether the dock runs it — so the
    // Library marks them ("remixed") instead of hiding that the app on screen
    // is the user's own version.
    const remixes = useRemixes();
    const remixById = useMemo(() => new Map(remixes.map((record) => [record.appId, record])), [remixes]);
    const remixNote = (appId: string): string | null => {
        const record = remixById.get(appId);
        if (!record) return null;
        return remixDock(record) === 'remix' ? 'your remix' : 'remixed';
    };
    // Store | Library — the Apps app's two top-left options (like Code's
    // Code | Create). Last choice persists; the DEFAULT is the Store, so
    // clicking Apps lands on browsing (the spec). The current screen's
    // Library lives in the Library tab.
    const [appsTab, setAppsTab] = useState<'store' | 'library'>(() => {
        try {
            return localStorage.getItem(APPS_TAB_KEY) === LIBRARY_TAB_ID ? 'library' : 'store';
        } catch {
            return 'store';
        }
    });
    const switchTab = useCallback((tab: 'store' | 'library') => {
        setAppsTab(tab);
        try {
            if (tab === 'library') localStorage.setItem(APPS_TAB_KEY, LIBRARY_TAB_ID);
            else localStorage.removeItem(APPS_TAB_KEY);
        } catch {
            // non-essential persistence.
        }
    }, []);
    const [notice, setNotice] = useState<ImportNotice | null>(null);
    const [confirmRemove, setConfirmRemove] = useState<string | null>(null);
    // Which external card's Permissions panel is open + its loaded grants
    // (tagged by app id so a slow fetch can't render under the wrong card).
    const [permissionsFor, setPermissionsFor] = useState<string | null>(null);
    const [grants, setGrants] = useState<{ appId: string; rows: GrantInfo[] } | null>(null);
    const [dragOver, setDragOver] = useState(false);
    // dragenter/dragleave fire per child element — count them so the overlay
    // doesn't flicker (the usual HTML5 DnD dance).
    const dragDepth = useRef(0);
    // Which app tile's management menu is open (by module/id).
    const [menuOpen, setMenuOpen] = useState<string | null>(null);
    // Confirmation modal for deleting an installed app from the sidebar.
    const [deleteConfirm, setDeleteConfirm] = useState<{ id: string; name: string } | null>(null);
    // Which app's "trust this app" confirm step is showing (promoting to trusted
    // is a DELIBERATE confirm, not a silent toggle — Phase 0 trust model §1).
    const [confirmTrust, setConfirmTrust] = useState<string | null>(null);
    // The per-app Permissions modal (gear icon in the sidebar): which installed
    // app's modal is open + the loaded on/off state of each declared capability.
    const [capsModalFor, setCapsModalFor] = useState<ExternalAppRecord | null>(null);
    const [capStates, setCapStates] = useState<Record<string, boolean>>({});
    // Which installed-app sidebar row's ⋯ options menu (Settings / Delete) is open.
    const [sideMenuFor, setSideMenuFor] = useState<string | null>(null);
    // Live set of trusted app ids (one subscription for the whole grid).
    const trustedApps = useTrustedApps();
    // Which background-task rows have their "Recent runs" disclosure expanded.
    const [expandedRuns, setExpandedRuns] = useState<ReadonlySet<string>>(() => new Set());
    const toggleRuns = useCallback((key: string) => {
        setExpandedRuns((prev) => {
            const next = new Set(prev);
            if (next.has(key)) next.delete(key);
            else next.add(key);
            return next;
        });
    }, []);

    // The manager shows LEFT-side (working) apps only, and never lists Apps
    // itself (it IS this manager). Right-side utilities (Connect, Docs) are dock
    // chrome — pinned, unhideable, and deliberately absent from this list.
    const builtinApps = installed.filter(
        (app) =>
            app.origin !== 'external' &&
            app.module !== 'apps' &&
            descriptorFor(app.module) &&
            !isDockPinned(app.module),
    );

    // Background activity: every installed app's declared background tasks, grouped
    // by app (first-seen order) and joined with their live scheduling state. Empty
    // unless at least one installed app declares backgroundTasks.
    const backgroundTasks = backgroundStore?.tasks ?? EMPTY_BG_TASKS;
    const backgroundGroups = useMemo(() => {
        const map = new Map<
            string,
            { appId: string; appName: string; iconDataUrl?: string; items: LiveBackgroundTask[] }
        >();
        for (const live of backgroundTasks) {
            let group = map.get(live.appId);
            if (!group) {
                const record = externalRecords.find((r) => r.id === live.appId);
                group = { appId: live.appId, appName: live.appName, iconDataUrl: record?.iconDataUrl, items: [] };
                map.set(live.appId, group);
            }
            group.items.push(live);
        }
        return [...map.values()];
    }, [backgroundTasks, externalRecords]);

    const showNotice = useCallback((next: ImportNotice) => {
        setNotice(next);
        window.setTimeout(() => setNotice((current) => (current === next ? null : current)), 12000);
    }, []);

    // ── GitHub update checks (update-tracked apps) ──────────────────────────
    // Every installed app with a sourceRepoUrl (recorded by the Store's Install
    // button, or by a local publish from a github.com git folder) is checked
    // against its repo. The PRIMARY signal is the repo's
    // latest GitHub Release tag (api.github.com — not CDN-cached, so the tag is
    // always current) vs the installed manifest version; the cache-busted repo
    // app.json is the FALLBACK for repos that never cut GitHub Releases (the
    // term-coder workflow). An update is offered ONLY when the latest version is
    // strictly NEWER than the installed one — a downgrade is never offered. Each
    // check re-fetches the live source (the cache backs off on rate-limit/error
    // only, never serving a stale version as current).
    const [updates, setUpdates] = useState<Record<string, UpdateInfo>>({});
    const [updatingId, setUpdatingId] = useState<string | null>(null);
    // Bumped by the "Check for updates" button: clears the caches and re-runs
    // the effect below.
    const [checkNonce, setCheckNonce] = useState(0);

    useEffect(() => {
        let cancelled = false;
        const tracked = externalRecords.filter(
            (record) => typeof record.sourceRepoUrl === 'string' && record.sourceRepoUrl.length > 0,
        );
        for (const record of tracked) {
            const repoUrl = record.sourceRepoUrl as string;
            setUpdates((prev) => ({
                ...prev,
                [record.id]: {
                    repoUrl,
                    source: prev[record.id]?.source ?? null,
                    appJson: prev[record.id]?.appJson ?? null,
                    release: prev[record.id]?.release ?? null,
                    asset: prev[record.id]?.asset ?? null,
                    available: prev[record.id]?.available ?? false,
                    checking: true,
                    error: null,
                },
            }));
            void checkAipUpdate(repoUrl, record.manifest.version, record.installSnapshot).then((result) => {
                if (cancelled) return;
                if (result.status === 'update' && result.source === 'appJson') {
                    setUpdates((prev) => ({
                        ...prev,
                        [record.id]: {
                            repoUrl,
                            source: 'appJson',
                            appJson: result.appJson,
                            release: null,
                            asset: null,
                            available: true,
                            checking: false,
                            error: null,
                        },
                    }));
                } else if (result.status === 'update' && result.source === 'release') {
                    setUpdates((prev) => ({
                        ...prev,
                        [record.id]: {
                            repoUrl,
                            source: 'release',
                            appJson: null,
                            release: result.release,
                            asset: findAipAsset(result.release.assets, record.id),
                            available: true,
                            checking: false,
                            error: null,
                        },
                    }));
                } else if (result.status === 'none') {
                    setUpdates((prev) => ({
                        ...prev,
                        [record.id]: {
                            repoUrl,
                            source: null,
                            appJson: null,
                            release: null,
                            asset: null,
                            available: false,
                            checking: false,
                            error: null,
                        },
                    }));
                } else {
                    setUpdates((prev) => ({
                        ...prev,
                        [record.id]: {
                            repoUrl,
                            source: prev[record.id]?.source ?? null,
                            appJson: prev[record.id]?.appJson ?? null,
                            release: prev[record.id]?.release ?? null,
                            asset: prev[record.id]?.asset ?? null,
                            available: prev[record.id]?.available ?? false,
                            checking: false,
                            error: 'Could not check GitHub for updates.',
                        },
                    }));
                }
            });
        }
        return () => {
            cancelled = true;
        };
    }, [externalRecords, checkNonce]);

    // "Check for updates": drop the cached results and re-run the checks now.
    const checkForUpdates = useCallback(() => {
        clearAipUpdateCache();
        setCheckNonce((n) => n + 1);
    }, []);

    // Update-in-place. Two download paths:
    //   • appJson source — the repo has no releases; the .aip is REBUILT from
    //     the repo's default-branch files (git/trees + raw.githubusercontent.com,
    //     both CORS-open, so plain fetch works) and installed in place.
    //   • release source — download the release's .aip asset (Rust download_url —
    //     browser fetch is CORS-blocked on release assets).
    // Either way the install records a fresh snapshot, and the user is told to
    // quit & reopen the app (the running instance keeps the old files until
    // then).
    const applyUpdate = useCallback(
        async (record: ExternalAppRecord, info: UpdateInfo) => {
            if (!info.source) return;
            setUpdatingId(record.id);
            try {
                if (!hasDesktopBridge()) {
                    showNotice({
                        kind: 'error',
                        text: 'Updates download in the desktop app — open the repo to get the .aip manually.',
                    });
                    return;
                }
                // RC-8: snapshot the installed version first, so a failed
                // update rolls back instead of stranding the app.
                const previous = snapshotExternalApp(record.id);
                try {
                    if (info.source === 'appJson' && info.appJson) {
                        const bytes = await downloadRepoAip(info.repoUrl, info.appJson.branch, {
                            fetchFn: globalThis.fetch.bind(globalThis),
                            buildAip: buildAipBytes,
                        });
                        const parsed = parseAipBytes(bytes);
                        const result = await installExternalApp(parsed, {
                            repoUrl: info.repoUrl,
                            snapshot: makeAppJsonSnapshot(info.repoUrl, info.appJson),
                        });
                        showNotice({
                            kind: 'ok',
                            text: `${result.record.manifest.name} updated to v${info.appJson.version} — quit & reopen the app to run the new version.`,
                            openId: result.record.id,
                        });
                    } else if (info.source === 'release' && info.release) {
                        const asset = findAipAsset(info.release.assets, record.id);
                        if (!asset) {
                            const releasePage = info.release.tag
                                ? `${info.repoUrl}/releases/tag/${encodeURIComponent(info.release.tag)}`
                                : `${info.repoUrl}/releases`;
                            throw new Error(
                                `This release has no installable .aip or .zip asset. Open the release page to download it manually: ${releasePage}`,
                            );
                        }
                        const bytes = await downloadReleaseAsset(asset.url, downloadUrlB64);
                        const parsed = parseAipBytes(bytes);
                        const result = await installExternalApp(parsed, {
                            repoUrl: info.repoUrl,
                            snapshot: makeSnapshot(info.repoUrl, info.release),
                        });
                        showNotice({
                            kind: 'ok',
                            text: `${result.record.manifest.name} updated to ${info.release.tag ?? 'the latest release'} — quit & reopen the app to run the new version.`,
                            openId: result.record.id,
                        });
                    }
                } catch (err) {
                    if (previous) {
                        await rollbackExternalApp(record.id, previous).catch(() => undefined);
                    }
                    throw err;
                }
                setUpdates((prev) => {
                    const next = { ...prev };
                    delete next[record.id];
                    return next;
                });
            } catch (err) {
                showNotice({ kind: 'error', text: `Update failed: ${describeError(err)}` });
            } finally {
                setUpdatingId(null);
            }
        },
        [showNotice],
    );

    // Store-tracked apps + their check state, for the Updates section.
    const trackedRecords = externalRecords.filter(
        (record) => typeof record.sourceRepoUrl === 'string' && record.sourceRepoUrl.length > 0,
    );
    // The latest version the checker reported for a row (app.json version, or
    // the release tag with its leading "v" stripped). Used for the defensive
    // no-downgrade guard below.
    const latestVersionFor = (info: UpdateInfo): string | null => {
        if (info.appJson) return info.appJson.version;
        if (info.release?.tag) {
            const stripped = info.release.tag.replace(/^v/i, '');
            return stripped.length > 0 ? stripped : null;
        }
        return null;
    };
    const updateRows = trackedRecords
        .map((record) => ({ record, info: updates[record.id] }))
        .filter(
            (row): row is { record: ExternalAppRecord; info: UpdateInfo } =>
                row.info !== undefined &&
                row.info.available &&
                (row.info.appJson !== null || row.info.release !== null) &&
                // Defensive: never offer a DOWNGRADE in the UI, even if the
                // checker somehow reported one. Only a strictly newer version
                // gets an Update row; everything else reads as "up to date".
                compareVersions(latestVersionFor(row.info), row.record.manifest.version) > 0,
        );
    const checkingCount = trackedRecords.filter((record) => updates[record.id]?.checking).length;
    const erroredCount = trackedRecords.filter((record) => updates[record.id]?.error).length;

    const togglePermissions = useCallback(
        (appId: string) => {
            if (permissionsFor === appId) {
                setPermissionsFor(null);
                setGrants(null);
                return;
            }
            setPermissionsFor(appId);
            setGrants(null);
            void listGrants(appId).then((rows) => setGrants({ appId, rows }));
        },
        [permissionsFor],
    );

    const resetPermissions = useCallback(async (appId: string, appName: string) => {
        await revokeAllGrants(appId);
        setGrants({ appId, rows: await listGrants(appId) });
        showNotice({ kind: 'ok', text: `${appName}'s permissions were reset — it will ask again on next use.` });
    }, [showNotice]);

    // Per-app Permissions modal (the sidebar gear): open it and load the on/off
    // state of each declared capability; toggling flips it live (enforced by the
    // bridge's capOff — no restart needed).
    const openCapsModal = useCallback((record: ExternalAppRecord) => {
        setCapsModalFor(record);
        setCapStates({});
        void getCapabilityStates(record.id, record.manifest.capabilities ?? []).then(setCapStates);
    }, []);

    const toggleCap = useCallback((appId: string, capability: string, enabled: boolean) => {
        setCapStates((prev) => ({ ...prev, [capability]: enabled }));
        void setCapabilityEnabled(appId, capability, enabled);
    }, []);

    // ── Install (shared by drop + file picker) ───────────────────────────────
    const installBytes = useCallback(
        async (bytes: Uint8Array) => {
            try {
                const parsed = parseAipBytes(bytes);
                const result = await installExternalApp(parsed);
                showNotice({
                    kind: 'ok',
                    text: `${result.record.manifest.name} ${result.fresh ? 'installed' : 'updated'} — it's in your dock now.`,
                    openId: result.record.id,
                });
            } catch (err) {
                showNotice({ kind: 'error', text: (err as Error).message });
            }
        },
        [showNotice],
    );

    const pickAndInstall = useCallback(async () => {
        try {
            if (hasDesktopBridge()) {
                const { open } = await import('@tauri-apps/plugin-dialog');
                const path = await open({
                    multiple: false,
                    filters: [{ name: 'ChatOSS app', extensions: ['aip', 'zip'] }],
                });
                if (typeof path !== 'string') return;
                const { base64ToBytes } = await import('../lib/aip');
                await installBytes(base64ToBytes(await importDataB64(path)));
            } else {
                // Browser preview: a plain file input.
                const input = document.createElement('input');
                input.type = 'file';
                input.accept = '.aip,.zip';
                input.onchange = async () => {
                    const file = input.files?.[0];
                    if (file) await installBytes(new Uint8Array(await file.arrayBuffer()));
                };
                input.click();
            }
        } catch (err) {
            showNotice({ kind: 'error', text: `Could not read that file: ${(err as Error).message}` });
        }
    }, [installBytes, showNotice]);

    // ── Export ───────────────────────────────────────────────────────────────
    const exportApp = useCallback(
        async (record: ExternalAppRecord) => {
            try {
                const bytes = buildAipBytes(filesOf(record));
                const fileName = aipFileName(record.manifest);
                if (hasDesktopBridge()) {
                    const { save } = await import('@tauri-apps/plugin-dialog');
                    const path = await save({
                        defaultPath: fileName,
                        filters: [{ name: 'ChatOSS app', extensions: ['aip'] }],
                    });
                    if (!path) return;
                    await exportDataB64(path, bytesToBase64(bytes));
                    showNotice({ kind: 'ok', text: `Exported ${record.manifest.name} to ${path}.` });
                } else {
                    const blob = new Blob([bytes.slice().buffer], { type: 'application/zip' });
                    const a = document.createElement('a');
                    a.href = URL.createObjectURL(blob);
                    a.download = fileName;
                    a.click();
                    URL.revokeObjectURL(a.href);
                }
            } catch (err) {
                showNotice({ kind: 'error', text: `Export failed: ${(err as Error).message}` });
            }
        },
        [showNotice],
    );

    // ── Drag-and-drop install ────────────────────────────────────────────────
    // WKWebView note: dragDropEnabled is false in tauri.conf.json (so HTML5 DnD
    // works at all), which restores the standard web file-drop path — and both
    // dragenter AND dragover must be cancelled for a valid drop target.
    const onDragEnter = (event: React.DragEvent) => {
        event.preventDefault();
        dragDepth.current += 1;
        if (event.dataTransfer.types.includes('Files')) setDragOver(true);
    };
    const onDragOver = (event: React.DragEvent) => {
        event.preventDefault();
    };
    const onDragLeave = () => {
        dragDepth.current = Math.max(0, dragDepth.current - 1);
        if (dragDepth.current === 0) setDragOver(false);
    };
    const onDrop = async (event: React.DragEvent) => {
        event.preventDefault();
        dragDepth.current = 0;
        setDragOver(false);
        const file = event.dataTransfer.files?.[0];
        if (!file) return;
        if (!/\.(aip|zip)$/i.test(file.name)) {
            showNotice({
                kind: 'error',
                text: `"${file.name}" isn't a .aip file. A .aip is a zip of your app folder — see the Docs app.`,
            });
            return;
        }
        try {
            await installBytes(new Uint8Array(await file.arrayBuffer()));
        } catch (err) {
            showNotice({ kind: 'error', text: `Could not read "${file.name}": ${(err as Error).message}` });
        }
    };

    // ── Mac-style tiles render inline in the grid below (no card helpers) ───

    // "Create an app" — navigate to the CODE app with Create mode selected.
    // Sets the one-shot view request BEFORE switching sections so the Code
    // section mounts already in Create mode EVEN when this window's per-window
    // restore would otherwise reopen it on Code (the click beats the restore).
    // The legacy createMode flag is written too, for older builds and for any
    // read path that still consults it. The folder for the new app is chosen
    // inside the Code > Create flow (its sidebar's "Open folder…").
    const handleCreateApp = useCallback(() => {
        try {
            localStorage.setItem(CODE_CREATE_MODE_KEY, '1');
            localStorage.setItem(CODE_VIEW_REQUEST_KEY, 'create');
        } catch {
            // non-essential — the Code section still defaults to Code mode.
        }
        onOpenApp('code');
    }, [onOpenApp]);

    // Right-click on a tile opens the same management menu as the ⋯ button.
    const openTileMenu = useCallback((id: string) => {
        setConfirmRemove(null);
        setPermissionsFor(null);
        setGrants(null);
        setMenuOpen(id);
    }, []);

    // The Apps app shows ONE tab at a time in column 2: the Store (browse +
    // publish, default) or the Library (the installed-apps manager).

    return (
        <div className="apps-shell">
            <div className="window-controls">
            </div>

            {/* ── Column 1: every app on this ChatOSS ─────────────────────────── */}
            <aside className="apps-sidebar" data-tauri-drag-region>
                {/* ── Store | Library mode toggle — at the very top of the Apps
                    sidebar, the same pattern as the Code app's Code | Create
                    toggle. Each option shows an icon to the LEFT of its word;
                    the active one is highlighted (and disabled — you cannot
                    switch to the view you are already in, matching Code). */}
                <div className="apps-sidebar-mode-toggle" role="tablist" aria-label="Store or Library">
                    <button
                        type="button"
                        role="tab"
                        aria-selected={appsTab === 'store'}
                        className={`apps-sidebar-mode-item ${appsTab === 'store' ? 'active' : ''}`}
                        disabled={appsTab === 'store'}
                        onClick={() => switchTab('store')}
                    >
                        <StoreModeIcon />
                        <span>Store</span>
                    </button>
                    <button
                        type="button"
                        role="tab"
                        aria-selected={appsTab === 'library'}
                        className={`apps-sidebar-mode-item ${appsTab === 'library' ? 'active' : ''}`}
                        disabled={appsTab === 'library'}
                        onClick={() => switchTab('library')}
                    >
                        <LibraryModeIcon />
                        <span>Library</span>
                    </button>
                </div>
                <div className="apps-side-title">
                    Apps <span className="apps-side-count">{externalRecords.length + builtinApps.length}</span>
                </div>
                <p className="apps-side-sub">Everything on this ChatOSS. Click to open.</p>
                <div className="apps-side-scroll">
                    <>
                        {externalRecords.length > 0 && <div className="apps-side-group">Installed</div>}
                        {externalRecords.map((record) => {
                            const installedEntry = installed.find((app) => app.module === record.id);
                            const dockVisible = installedEntry?.dockVisible !== false;
                            return (
                                <div key={record.id} className="apps-side-row-wrap">
                                    <button
                                        type="button"
                                        className="apps-side-row"
                                        title={record.manifest.description}
                                        onClick={() => onOpenExternal?.(record.id)}
                                    >
                                        <span className="apps-side-glyph">
                                            {record.iconDataUrl ? (
                                                <img className="apps-side-iconimg" src={record.iconDataUrl} alt="" />
                                            ) : (
                                                <span className="apps-card-iconfallback" aria-hidden="true">
                                                    {record.manifest.name.slice(0, 1).toUpperCase()}
                                                </span>
                                            )}
                                            {remixNote(record.id) && (
                                                // A badge on the icon, not text: the sidebar row is
                                                // narrow and a longer label squeezed the NAME out.
                                                <span
                                                    className={`apps-side-remixdot${remixNote(record.id) === 'your remix' ? ' is-docked' : ''}`}
                                                    role="img"
                                                    aria-label={remixNote(record.id) === 'your remix' ? 'Your remix is in the dock' : 'Remixed'}
                                                    title={
                                                        remixNote(record.id) === 'your remix'
                                                            ? 'Your dock runs your remix of this app'
                                                            : 'You have a remix of this app (the dock runs the original)'
                                                    }
                                                />
                                            )}
                                        </span>
                                        <span className="apps-side-name">{record.manifest.name}</span>
                                        <span className="apps-side-version">
                                            {record.manifest.version?.trim() ? `v${record.manifest.version}` : 'Unknown'}
                                        </span>
                                        {dockVisible ? (
                                            <span className="apps-side-dockmark">In dock</span>
                                        ) : (
                                            <span className="apps-side-hiddenmark">hidden</span>
                                        )}
                                    </button>
                                    <button
                                        type="button"
                                        className={`apps-side-docktoggle ${dockVisible ? 'on' : ''}`}
                                        role="switch"
                                        aria-checked={dockVisible}
                                        aria-label={dockVisible ? 'Hide from dock' : 'Show in dock'}
                                        title={dockVisible ? 'Hide from dock' : 'Show in dock'}
                                        onClick={(e) => {
                                            e.stopPropagation();
                                            setAppDockVisible(record.id, !dockVisible);
                                        }}
                                    >
                                        <span className="apps-toggle-track">
                                            <span className="apps-toggle-knob" />
                                        </span>
                                    </button>
                                    <button
                                        type="button"
                                        className="apps-side-menu-btn"
                                        aria-label={`${record.manifest.name} options`}
                                        title="Options"
                                        onClick={(e) => {
                                            e.stopPropagation();
                                            setSideMenuFor((cur) => (cur === record.id ? null : record.id));
                                        }}
                                    >
                                        ⋯
                                    </button>
                                    {sideMenuFor === record.id && (
                                        <div className="apps-side-menu" onClick={(e) => e.stopPropagation()}>
                                            {onRemixApp && (
                                                <button
                                                    type="button"
                                                    onClick={() => {
                                                        setSideMenuFor(null);
                                                        onRemixApp(record.id);
                                                    }}
                                                >
                                                    {remixById.has(record.id) ? 'Open remix…' : 'Remix…'}
                                                </button>
                                            )}
                                            <button
                                                type="button"
                                                onClick={() => {
                                                    setSideMenuFor(null);
                                                    openCapsModal(record);
                                                }}
                                            >
                                                Settings
                                            </button>
                                            <button
                                                type="button"
                                                className="danger"
                                                onClick={() => {
                                                    setSideMenuFor(null);
                                                    setDeleteConfirm({ id: record.id, name: record.manifest.name });
                                                }}
                                            >
                                                Delete app
                                            </button>
                                        </div>
                                    )}
                                </div>
                            );
                        })}
                        <div className="apps-side-group">ChatOSS APPs</div>
                        {builtinApps.map((app) => {
                            const descriptor = descriptorFor(app.module);
                            const Glyph = sectionGlyph(app.module as AppSection);
                            return (
                                <div key={app.module} className="apps-side-row-wrap">
                                    <button
                                        type="button"
                                        className="apps-side-row"
                                        title={descriptor?.description}
                                        onClick={() => onOpenApp(app.module as AppSection)}
                                    >
                                        <span className="apps-side-glyph">
                                            <Glyph />
                                        </span>
                                        <span className="apps-side-name">{descriptor?.name ?? app.module}</span>
                                        <span className="apps-side-version">
                                            {descriptor?.version?.trim() ? `v${descriptor.version}` : 'Unknown'}
                                        </span>
                                        {app.dockVisible ? (
                                            <span className="apps-side-dockmark">In dock</span>
                                        ) : (
                                            <span className="apps-side-hiddenmark">hidden</span>
                                        )}
                                    </button>
                                    <button
                                        type="button"
                                        className={`apps-side-docktoggle ${app.dockVisible ? 'on' : ''}`}
                                        role="switch"
                                        aria-checked={app.dockVisible}
                                        aria-label={app.dockVisible ? 'Hide from dock' : 'Show in dock'}
                                        title={app.dockVisible ? 'Hide from dock' : 'Show in dock'}
                                        onClick={(e) => {
                                            e.stopPropagation();
                                            setAppDockVisible(app.module, !app.dockVisible);
                                        }}
                                    >
                                        <span className="apps-toggle-track">
                                            <span className="apps-toggle-knob" />
                                        </span>
                                    </button>
                                </div>
                            );
                        })}
                    </>
                </div>
                <p className="apps-side-hint">
                    Apps you install come from <code>.aip</code> files. ChatOSS Apps are part of ChatOSS —
                    hide them from the dock, but they can't be removed.
                </p>
            </aside>

            {/* ── Column 2: the active tab (Store or Library) ─────────────────── */}
            <main className="apps-main">
                {appsTab === 'library' && (
                    <>
                <div className="apps-main-drag" data-tauri-drag-region />
                    <div
                        className="apps-main-body"
                        onDragEnter={onDragEnter}
                        onDragOver={onDragOver}
                        onDragLeave={onDragLeave}
                        onDrop={(event) => void onDrop(event)}
                    >
                        <div className="apps-main-inner">
                        <header className="apps-header">
                            <div className="apps-header-row">
                                <h1>Library</h1>
                                <div className="apps-header-actions">
                                    <button
                                        type="button"
                                        className="apps-btn"
                                        onClick={handleCreateApp}
                                    >
                                        Create an app
                                    </button>
                                    <button
                                        type="button"
                                        className="apps-btn"
                                        onClick={() => (onOpenDocs ? onOpenDocs('quickstart') : onOpenApp('docs'))}
                                    >
                                        Docs
                                    </button>
                                </div>
                            </div>
                            <p className="apps-header-sub">
                                Your apps, like a desktop. Click one to open it.
                            </p>
                        </header>

                        {notice && (
                            <div className={`apps-notice is-${notice.kind}`}>
                                <span>{notice.text}</span>
                                {notice.kind === 'ok' && notice.openId && (
                                    <button
                                        type="button"
                                        className="apps-btn primary"
                                        onClick={() => onOpenExternal?.(notice.openId!)}
                                    >
                                        Open it
                                    </button>
                                )}
                            </div>
                        )}

                        <div className="apps-installbar">
                            <div className="apps-installbar-text">
                                <strong>Install an app</strong>
                                <span>
                                    Drop a <code>.aip</code> file anywhere on this page — or browse for one.
                                </span>
                            </div>
                            <button type="button" className="apps-btn primary" onClick={() => void pickAndInstall()}>
                                Install from file…
                            </button>
                        </div>

                        {/* ── Updates ─────────────────────────────────────────
                            Update-tracked apps (sourceRepoUrl recorded at
                            install by the Store — or by a local publish from a
                            github.com git folder) are polled against their
                            GitHub repo. The
                            primary signal is the repo's latest GitHub Release
                            tag vs the installed version (api.github.com is not
                            CDN-cached, so the tag is always current); the
                            cache-busted repo app.json is the fallback for repos
                            that never cut releases. An app with a strictly
                            NEWER version gets an Update button that downloads +
                            installs in place — a downgrade is never offered. */}
                        {trackedRecords.length > 0 && (
                            <section className="apps-grid-section apps-updates">
                                <div className="apps-updates-head">
                                    <h2 className="apps-group-head">
                                        Updates <span className="apps-group-count">{updateRows.length}</span>
                                    </h2>
                                    <button
                                        type="button"
                                        className="apps-btn"
                                        disabled={checkingCount > 0}
                                        onClick={checkForUpdates}
                                    >
                                        {checkingCount > 0 ? 'Checking…' : 'Check for updates'}
                                    </button>
                                </div>
                                {checkingCount > 0 && (
                                    <p className="apps-updates-checking">Checking GitHub for updates…</p>
                                )}
                                {updateRows.length === 0 && checkingCount === 0 && (
                                    <p className="apps-updates-none">
                                        {erroredCount > 0
                                            ? `Couldn't check ${
                                                  erroredCount === 1 ? 'one app' : `${erroredCount} apps`
                                              } — will retry next time you open Apps.`
                                            : 'All your Store apps are up to date.'}
                                    </p>
                                )}
                                {updateRows.map(({ record, info }) => (
                                    <div key={record.id} className="apps-update-row">
                                        <span className="apps-update-icon">
                                            {record.iconDataUrl ? (
                                                <img src={record.iconDataUrl} alt="" />
                                            ) : (
                                                <span className="apps-card-iconfallback" aria-hidden="true">
                                                    {record.manifest.name.slice(0, 1).toUpperCase()}
                                                </span>
                                            )}
                                        </span>
                                        <div className="apps-update-info">
                                            <span className="apps-update-name">{record.manifest.name}</span>
                                            <span className="apps-update-versions">
                                                v{record.manifest.version} →{' '}
                                                {info.source === 'appJson' && info.appJson
                                                    ? `v${info.appJson.version}`
                                                    : info.release?.tag ?? 'latest'}
                                            </span>
                                        </div>
                                        <button
                                            type="button"
                                            className="apps-btn primary"
                                            disabled={updatingId === record.id}
                                            onClick={() => void applyUpdate(record, info)}
                                        >
                                            {updatingId === record.id ? 'Updating…' : 'Update'}
                                        </button>
                                    </div>
                                ))}
                            </section>
                        )}

                        {/* Installed (.aip) apps as tiles. */}
                        <section className="apps-grid-section">
                            <h2 className="apps-group-head">
                                Your apps <span className="apps-group-count">{externalRecords.length}</span>
                            </h2>
                            {externalRecords.length === 0 ? (
                                <div className="apps-grid-empty">
                                    <div className="apps-empty-tile" aria-hidden="true" />
                                    <p className="apps-empty-title">No apps installed yet.</p>
                                    <p className="apps-empty-body">
                                        Drop a <code>.aip</code> file here, or{' '}
                                        <button
                                            type="button"
                                            className="apps-link"
                                            onClick={handleCreateApp}
                                        >
                                            create one
                                        </button>
                                        .
                                    </p>
                                </div>
                            ) : (
                                <div className="apps-grid">
                                    {externalRecords.map((record) => {
                                        const dockVisible =
                                            installed.find((app) => app.module === record.id)?.dockVisible !== false;
                                        const isTrusted = trustedApps.has(record.id);
                                        return (
                                            <div
                                                key={record.id}
                                                className="apps-tile-wrap"
                                                onContextMenu={(e) => {
                                                    e.preventDefault();
                                                    openTileMenu(record.id);
                                                }}
                                            >
                                                <button
                                                    type="button"
                                                    className="apps-tile"
                                                    title={
                                                        record.manifest.version?.trim()
                                                            ? `${record.manifest.name} v${record.manifest.version}`
                                                            : record.manifest.name
                                                    }
                                                    onClick={() => onOpenExternal?.(record.id)}
                                                >
                                                    <span className="apps-tile-icon">
                                                        {record.iconDataUrl ? (
                                                            <img src={record.iconDataUrl} alt="" />
                                                        ) : (
                                                            <span className="apps-card-iconfallback" aria-hidden="true">
                                                                {record.manifest.name.slice(0, 1).toUpperCase()}
                                                            </span>
                                                        )}
                                                    </span>
                                                    <span className="apps-tile-name">{record.manifest.name}</span>
                                                    <span className="apps-tile-version">
                                                        {record.manifest.version?.trim()
                                                            ? `v${record.manifest.version}`
                                                            : 'Unknown'}
                                                        {remixNote(record.id) ? ` · ${remixNote(record.id)}` : ''}
                                                    </span>
                                                </button>
                                                <button
                                                    type="button"
                                                    className="apps-tile-menu-btn"
                                                    aria-label="Manage app"
                                                    onClick={(e) => {
                                                        e.stopPropagation();
                                                        if (menuOpen === record.id) setMenuOpen(null);
                                                        else openTileMenu(record.id);
                                                    }}
                                                >
                                                    ⋯
                                                </button>
                                                {menuOpen === record.id && (
                                                    <div className="apps-tile-menu" onClick={(e) => e.stopPropagation()}>
                                                        <button
                                                            type="button"
                                                            onClick={() => {
                                                                setMenuOpen(null);
                                                                onOpenExternal?.(record.id);
                                                            }}
                                                        >
                                                            Open
                                                        </button>
                                                        {onRemixApp && (
                                                            <button
                                                                type="button"
                                                                onClick={() => {
                                                                    setMenuOpen(null);
                                                                    onRemixApp(record.id);
                                                                }}
                                                            >
                                                                {remixById.has(record.id) ? 'Open remix…' : 'Remix…'}
                                                            </button>
                                                        )}
                                                        <button
                                                            type="button"
                                                            onClick={() => {
                                                                setMenuOpen(null);
                                                                void exportApp(record);
                                                            }}
                                                        >
                                                            Export .aip
                                                        </button>
                                                        <button
                                                            type="button"
                                                            onClick={() => {
                                                                setMenuOpen(null);
                                                                togglePermissions(record.id);
                                                            }}
                                                        >
                                                            Permissions…
                                                        </button>
                                                        <div className="apps-tile-menu-divider" />
                                                        <div className="apps-tile-menu-toggle">
                                                            <span>Show in dock</span>
                                                            <button
                                                                type="button"
                                                                className={`apps-toggle ${dockVisible ? 'on' : ''}`}
                                                                role="switch"
                                                                aria-checked={dockVisible}
                                                                onClick={() =>
                                                                    setAppDockVisible(record.id, !dockVisible)
                                                                }
                                                            >
                                                                <span className="apps-toggle-track">
                                                                    <span className="apps-toggle-knob" />
                                                                </span>
                                                            </button>
                                                        </div>
                                                        {confirmTrust === record.id ? (
                                                            <div className="apps-tile-menu-trustconfirm">
                                                                <p>
                                                                    Trust <strong>{record.manifest.name}</strong>? It
                                                                    will use its declared capabilities without asking
                                                                    each time. Terminal and app updates still prompt.
                                                                    Only trust apps from a source you trust.
                                                                </p>
                                                                <div className="apps-tile-menu-trustconfirm-actions">
                                                                    <button
                                                                        type="button"
                                                                        className="is-trust"
                                                                        onClick={() => {
                                                                            void setAppTrusted(record.id, true);
                                                                            setConfirmTrust(null);
                                                                            setMenuOpen(null);
                                                                            showNotice({
                                                                                kind: 'ok',
                                                                                text: `${record.manifest.name} is now trusted.`,
                                                                            });
                                                                        }}
                                                                    >
                                                                        Trust app
                                                                    </button>
                                                                    <button
                                                                        type="button"
                                                                        onClick={() => setConfirmTrust(null)}
                                                                    >
                                                                        Cancel
                                                                    </button>
                                                                </div>
                                                            </div>
                                                        ) : (
                                                            <div className="apps-tile-menu-toggle">
                                                                <span title="Trusted apps use their declared capabilities without asking each time.">
                                                                    Trusted app
                                                                </span>
                                                                <button
                                                                    type="button"
                                                                    className={`apps-toggle ${isTrusted ? 'on' : ''}`}
                                                                    role="switch"
                                                                    aria-checked={isTrusted}
                                                                    onClick={() => {
                                                                        if (isTrusted) {
                                                                            void setAppTrusted(record.id, false);
                                                                            showNotice({
                                                                                kind: 'ok',
                                                                                text: `${record.manifest.name} is no longer trusted — it will ask again.`,
                                                                            });
                                                                        } else {
                                                                            setConfirmTrust(record.id);
                                                                        }
                                                                    }}
                                                                >
                                                                    <span className="apps-toggle-track">
                                                                        <span className="apps-toggle-knob" />
                                                                    </span>
                                                                </button>
                                                            </div>
                                                        )}
                                                        <div className="apps-tile-menu-divider" />
                                                        {confirmRemove === record.id ? (
                                                            <>
                                                                <button
                                                                    type="button"
                                                                    className="danger"
                                                                    onClick={() => {
                                                                        void uninstallExternalApp(record.id).then(() => {
                                                                            setConfirmRemove(null);
                                                                            setMenuOpen(null);
                                                                            showNotice({
                                                                                kind: 'ok',
                                                                                text: `${record.manifest.name} removed.`,
                                                                            });
                                                                        });
                                                                    }}
                                                                >
                                                                    Confirm remove
                                                                </button>
                                                                <button
                                                                    type="button"
                                                                    onClick={() => setConfirmRemove(null)}
                                                                >
                                                                    Cancel
                                                                </button>
                                                            </>
                                                        ) : (
                                                            <button
                                                                type="button"
                                                                className="danger"
                                                                onClick={() => setConfirmRemove(record.id)}
                                                            >
                                                                Remove
                                                            </button>
                                                        )}
                                                    </div>
                                                )}
                                                {permissionsFor === record.id && (
                                                    <div className="apps-perms apps-tile-perms">
                                                        {isTrusted && (
                                                            <p className="apps-perms-trusted">
                                                                ✓ Trusted — uses its declared capabilities without
                                                                prompting (Terminal and app updates still ask).
                                                            </p>
                                                        )}
                                                        {grants?.appId !== record.id ? (
                                                            <p className="apps-perms-empty">Loading…</p>
                                                        ) : grants.rows.length === 0 ? (
                                                            <p className="apps-perms-empty">
                                                                No decisions yet — this app asks the first time it
                                                                uses a sensitive capability.
                                                            </p>
                                                        ) : (
                                                            <ul className="apps-perms-list">
                                                                {grants.rows.map((grant, i) => (
                                                                    <li key={i} className="apps-perms-row">
                                                                        <span className="apps-perms-name">
                                                                            {grantLabel(grant)}
                                                                        </span>
                                                                        <span
                                                                            className={`apps-perms-decision is-${grant.decision}`}
                                                                        >
                                                                            {decisionLabel(grant.decision)}
                                                                        </span>
                                                                    </li>
                                                                ))}
                                                            </ul>
                                                        )}
                                                        {grants?.appId === record.id && grants.rows.length > 0 && (
                                                            <button
                                                                type="button"
                                                                className="apps-btn"
                                                                onClick={() =>
                                                                    void resetPermissions(
                                                                        record.id,
                                                                        record.manifest.name,
                                                                    )
                                                                }
                                                            >
                                                                Reset permissions
                                                            </button>
                                                        )}
                                                        <button
                                                            type="button"
                                                            className="apps-btn"
                                                            onClick={() => togglePermissions(record.id)}
                                                        >
                                                            Close
                                                        </button>
                                                    </div>
                                                )}
                                            </div>
                                        );
                                    })}
                                </div>
                            )}
                        </section>

                        {/* ChatOSS Apps as tiles. */}
                        <section className="apps-grid-section">
                            <h2 className="apps-group-head">
                                ChatOSS Apps <span className="apps-group-count">{builtinApps.length}</span>
                            </h2>
                            <div className="apps-grid">
                                {builtinApps.map((app) => {
                                    const descriptor = descriptorFor(app.module);
                                    const Glyph = sectionGlyph(app.module as AppSection);
                                    if (!descriptor) return null;
                                    return (
                                        <div
                                            key={app.module}
                                            className="apps-tile-wrap"
                                            onContextMenu={(e) => {
                                                e.preventDefault();
                                                openTileMenu(app.module);
                                            }}
                                        >
                                            <button
                                                type="button"
                                                className="apps-tile"
                                                title={
                                                    descriptor.version?.trim()
                                                        ? `${descriptor.name} v${descriptor.version}`
                                                        : descriptor.name
                                                }
                                                onClick={() => onOpenApp(app.module as AppSection)}
                                            >
                                                <span className="apps-tile-icon">
                                                    <Glyph />
                                                </span>
                                                <span className="apps-tile-name">{descriptor.name}</span>
                                                <span className="apps-tile-version">
                                                    {descriptor.version?.trim() ? `v${descriptor.version}` : 'Unknown'}
                                                </span>
                                            </button>
                                            <button
                                                type="button"
                                                className="apps-tile-menu-btn"
                                                aria-label="Manage app"
                                                onClick={(e) => {
                                                    e.stopPropagation();
                                                    if (menuOpen === app.module) setMenuOpen(null);
                                                    else openTileMenu(app.module);
                                                }}
                                            >
                                                ⋯
                                            </button>
                                            {menuOpen === app.module && (
                                                <div className="apps-tile-menu" onClick={(e) => e.stopPropagation()}>
                                                    <button
                                                        type="button"
                                                        onClick={() => {
                                                            setMenuOpen(null);
                                                            onOpenApp(app.module as AppSection);
                                                        }}
                                                    >
                                                        Open
                                                    </button>
                                                    <div className="apps-tile-menu-divider" />
                                                    <div className="apps-tile-menu-toggle">
                                                        <span>Show in dock</span>
                                                        <button
                                                            type="button"
                                                            className={`apps-toggle ${app.dockVisible ? 'on' : ''}`}
                                                            role="switch"
                                                            aria-checked={app.dockVisible}
                                                            onClick={() =>
                                                                setAppDockVisible(app.module, !app.dockVisible)
                                                            }
                                                        >
                                                            <span className="apps-toggle-track">
                                                                <span className="apps-toggle-knob" />
                                                            </span>
                                                        </button>
                                                    </div>
                                                </div>
                                            )}
                                        </div>
                                    );
                                })}
                            </div>
                        </section>

                        {/* ── Background activity ───────────────────────────
                            Every installed app's declared background tasks +
                            their run history. Shown only when at least one app
                            declares one. The per-app Permissions modal owns the
                            on/off toggle; this view REFLECTS it (status line +
                            Run-now disabled when off). */}
                        {backgroundTasks.length > 0 && (
                            <section className="apps-grid-section apps-activity">
                                <h2 className="apps-group-head">
                                    Background activity{' '}
                                    <span className="apps-group-count">{backgroundTasks.length}</span>
                                </h2>
                                <p className="apps-activity-sub">
                                    Tasks these apps run on a schedule while ChatOSS is open — even when their
                                    window is closed.
                                </p>
                                {backgroundGroups.map((group) => (
                                    <div key={group.appId} className="apps-act-group">
                                        <div className="apps-act-group-head">
                                            <span className="apps-act-group-icon">
                                                {group.iconDataUrl ? (
                                                    <img src={group.iconDataUrl} alt="" />
                                                ) : (
                                                    <span className="apps-card-iconfallback" aria-hidden="true">
                                                        {group.appName.slice(0, 1).toUpperCase()}
                                                    </span>
                                                )}
                                            </span>
                                            <span className="apps-act-group-name">{group.appName}</span>
                                        </div>
                                        {group.items.map((live) => {
                                            const runs = live.state.runs;
                                            const last = runs[0];
                                            const open = expandedRuns.has(live.key);
                                            const statusText = !live.enabled
                                                ? "Off — enable Background in this app's Permissions"
                                                : live.running
                                                  ? 'Running…'
                                                  : live.state.nextRunAt !== undefined
                                                    ? `Next run ${untilLabel(live.state.nextRunAt)}`
                                                    : 'Manual';
                                            const statusClass = !live.enabled
                                                ? 'is-off'
                                                : live.running
                                                  ? 'is-running'
                                                  : '';
                                            return (
                                                <div key={live.key} className="apps-act-task">
                                                    <div className="apps-act-task-row">
                                                        <div className="apps-act-task-info">
                                                            <div className="apps-act-task-title">
                                                                <span className="apps-act-task-name">
                                                                    {live.task.name || live.task.id}
                                                                </span>
                                                                <span className="apps-act-schedule">
                                                                    {describeTrigger(live.task.trigger)}
                                                                </span>
                                                            </div>
                                                            {live.task.description && (
                                                                <p className="apps-act-task-desc">
                                                                    {live.task.description}
                                                                </p>
                                                            )}
                                                            <div className={`apps-act-status ${statusClass}`}>
                                                                {statusText}
                                                            </div>
                                                            <div className="apps-act-lastrun">
                                                                {last ? (
                                                                    <>
                                                                        <span
                                                                            className={`apps-act-badge is-${last.status}`}
                                                                        >
                                                                            {RUN_STATUS_LABEL[last.status]}
                                                                        </span>
                                                                        <span
                                                                            className="apps-act-when"
                                                                            title={new Date(
                                                                                last.startedAt,
                                                                            ).toLocaleString()}
                                                                        >
                                                                            {agoLabel(last.startedAt)}
                                                                        </span>
                                                                        {last.summary && (
                                                                            <span
                                                                                className="apps-act-summary"
                                                                                title={last.summary}
                                                                            >
                                                                                {last.summary}
                                                                            </span>
                                                                        )}
                                                                    </>
                                                                ) : (
                                                                    <span className="apps-act-empty">
                                                                        No runs yet.
                                                                    </span>
                                                                )}
                                                            </div>
                                                        </div>
                                                        <button
                                                            type="button"
                                                            className="apps-btn apps-act-run"
                                                            disabled={
                                                                !isLeaderWindow() ||
                                                                !live.enabled ||
                                                                live.running
                                                            }
                                                            onClick={() =>
                                                                backgroundStore?.runNow(live.appId, live.task.id)
                                                            }
                                                            title={
                                                                !isLeaderWindow()
                                                                    ? 'Run tasks from the main window'
                                                                    : !live.enabled
                                                                      ? 'Background is off for this app'
                                                                      : live.running
                                                                        ? 'This task is already running'
                                                                        : 'Run this task now'
                                                            }
                                                        >
                                                            {live.running ? (
                                                                <>
                                                                    <span
                                                                        className="apps-act-spinner"
                                                                        aria-hidden="true"
                                                                    />
                                                                    Running…
                                                                </>
                                                            ) : (
                                                                'Run now'
                                                            )}
                                                        </button>
                                                    </div>
                                                    {runs.length > 0 && (
                                                        <div className="apps-act-disclose">
                                                            <button
                                                                type="button"
                                                                className="apps-act-disclosure"
                                                                aria-expanded={open}
                                                                onClick={() => toggleRuns(live.key)}
                                                            >
                                                                <span className="apps-act-caret" aria-hidden="true">
                                                                    {open ? '▾' : '▸'}
                                                                </span>
                                                                Recent runs
                                                            </button>
                                                            {open && (
                                                                <div className="apps-act-runs">
                                                                    {runs.slice(0, 10).map((run) => (
                                                                        <div
                                                                            key={run.id}
                                                                            className="apps-act-run-row"
                                                                        >
                                                                            <span
                                                                                className={`apps-act-badge is-${run.status}`}
                                                                            >
                                                                                {RUN_STATUS_LABEL[run.status]}
                                                                            </span>
                                                                            <span
                                                                                className="apps-act-when"
                                                                                title={new Date(
                                                                                    run.startedAt,
                                                                                ).toLocaleString()}
                                                                            >
                                                                                {agoLabel(run.startedAt)}
                                                                            </span>
                                                                            <span className="apps-act-by">
                                                                                {run.firedBy === 'manual'
                                                                                    ? 'manual'
                                                                                    : 'scheduled'}
                                                                            </span>
                                                                            <span
                                                                                className="apps-act-summary"
                                                                                title={run.summary}
                                                                            >
                                                                                {run.summary ?? ''}
                                                                            </span>
                                                                        </div>
                                                                    ))}
                                                                </div>
                                                            )}
                                                        </div>
                                                    )}
                                                </div>
                                            );
                                        })}
                                    </div>
                                ))}
                            </section>
                        )}
                    </div>
                </div>
                </>
                )}
                {appsTab === 'store' && (
                    <div className="apps-main-body apps-main-store">
                        <StoreView
                            onInstalled={(info) =>
                                showNotice({
                                    kind: 'ok',
                                    text: `${info.name} ${info.fresh ? 'installed' : 'updated'} — it's in your dock now.`,
                                    openId: info.appId,
                                })
                            }
                        />
                    </div>
                )}
            </main>

            {/* Click anywhere closes an open tile menu. */}
            {menuOpen && (
                <div
                    className="apps-menu-backdrop"
                    onClick={() => setMenuOpen(null)}
                    aria-hidden="true"
                />
            )}

            {/* Click anywhere closes an open sidebar ⋯ options menu. */}
            {sideMenuFor && (
                <div
                    className="apps-menu-backdrop"
                    onClick={() => setSideMenuFor(null)}
                    aria-hidden="true"
                />
            )}

            {/* Delete confirmation modal for sidebar X. */}
            {deleteConfirm && (
                <div
                    className="apps-modal-backdrop"
                    onClick={(e) => {
                        if (e.currentTarget === e.target) setDeleteConfirm(null);
                    }}
                    aria-hidden="true"
                >
                    <div className="apps-modal" role="alertdialog" aria-modal="true" aria-labelledby="apps-del-title">
                        <h3 id="apps-del-title" className="apps-modal-title">
                            Remove “{deleteConfirm.name}”?
                        </h3>
                        <p className="apps-modal-body">
                            This will delete the installed app from ChatOSS. The app’s files and data will be removed
                            and it will disappear from your dock.
                        </p>
                        <div className="apps-modal-actions">
                            <button
                                type="button"
                                className="apps-btn"
                                onClick={() => setDeleteConfirm(null)}
                            >
                                Cancel
                            </button>
                            <button
                                type="button"
                                className="apps-btn danger"
                                onClick={() => {
                                    void uninstallExternalApp(deleteConfirm.id).then(() => {
                                        setDeleteConfirm(null);
                                        showNotice({ kind: 'ok', text: `${deleteConfirm.name} removed.` });
                                    });
                                }}
                            >
                                Remove
                            </button>
                        </div>
                    </div>
                </div>
            )}

            {/* Per-app Permissions modal (opened by the sidebar gear). Lists every
                capability the app declared with a live on/off toggle — the user can
                turn any of them off any time, enforced by the bridge on the next call. */}
            {capsModalFor && (
                <div
                    className="apps-modal-backdrop"
                    onClick={(e) => {
                        if (e.currentTarget === e.target) setCapsModalFor(null);
                    }}
                    aria-hidden="true"
                >
                    <div
                        className="apps-modal apps-caps-modal"
                        role="dialog"
                        aria-modal="true"
                        aria-labelledby="apps-caps-title"
                    >
                        <h3 id="apps-caps-title" className="apps-modal-title">
                            {capsModalFor.manifest.name} — permissions
                        </h3>
                        <p className="apps-modal-body">
                            Everything this app can access. Turn any of it off — changes take effect right away.
                        </p>
                        {(capsModalFor.manifest.capabilities ?? []).length === 0 ? (
                            <p className="apps-caps-empty">
                                This app requests no special capabilities — it can only use its own private storage.
                            </p>
                        ) : (
                            <ul className="apps-caps-list">
                                {(capsModalFor.manifest.capabilities ?? []).map((cap) => {
                                    const meta = CAPABILITIES[cap];
                                    const on = capStates[cap] !== false;
                                    const allow = meta?.allowlistField
                                        ? ((capsModalFor.manifest[meta.allowlistField] as unknown as
                                              | string[]
                                              | undefined) ?? [])
                                        : [];
                                    return (
                                        <li key={cap} className="apps-caps-row">
                                            <div className="apps-caps-text">
                                                <span className="apps-caps-name">
                                                    {meta?.label ?? cap}
                                                    {meta && (
                                                        <span className={`apps-caps-risk is-${meta.risk}`}>
                                                            {meta.risk}
                                                        </span>
                                                    )}
                                                </span>
                                                <span className="apps-caps-blurb">{meta?.blurb ?? cap}</span>
                                                {allow.length > 0 && (
                                                    <span className="apps-caps-allow">Limited to: {allow.join(', ')}</span>
                                                )}
                                            </div>
                                            <button
                                                type="button"
                                                className={`apps-toggle ${on ? 'on' : ''}`}
                                                role="switch"
                                                aria-checked={on}
                                                aria-label={`${on ? 'Turn off' : 'Turn on'} ${meta?.label ?? cap}`}
                                                onClick={() => toggleCap(capsModalFor.id, cap, !on)}
                                            >
                                                <span className="apps-toggle-track">
                                                    <span className="apps-toggle-knob" />
                                                </span>
                                            </button>
                                        </li>
                                    );
                                })}
                            </ul>
                        )}
                        <div className="apps-modal-actions">
                            <button
                                type="button"
                                className="apps-btn"
                                onClick={() => {
                                    void revokeAllGrants(capsModalFor.id).then(() => openCapsModal(capsModalFor));
                                    showNotice({
                                        kind: 'ok',
                                        text: `${capsModalFor.manifest.name}'s permissions were reset.`,
                                    });
                                }}
                            >
                                Reset all
                            </button>
                            <button
                                type="button"
                                className="apps-btn primary"
                                onClick={() => setCapsModalFor(null)}
                            >
                                Done
                            </button>
                        </div>
                    </div>
                </div>
            )}

            {dragOver && (
                <div className="apps-dropzone" aria-hidden="true">
                    <div className="apps-dropzone-inner">Drop the .aip to install it</div>
                </div>
            )}
        </div>
    );
};

export default AppsSection;
