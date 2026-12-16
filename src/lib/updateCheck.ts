// In-app auto-update, powered by Tauri v2's updater plugin.
//
// The ChatOSS source repo is PRIVATE, so its GitHub Releases aren't visible to
// installed copies of the app. Releases are mirrored to the PUBLIC repo
// `pagecow/chat-oss-releases`, which serves a signed `updater.json` manifest
// (Tauri's updater format: a top-level `version` + a per-platform `platforms`
// map of {signature,url}). See .github/workflows/publish-releases.yml.
//
// The updater plugin (configured in src-tauri/tauri.conf.json → plugins.updater)
// fetches that manifest from raw.githubusercontent.com, compares its `version`
// to the running app's version, and — when newer — hands back an `Update`
// handle. `downloadAndInstall()` streams the platform artifact down (driving the
// progress UI), verifies its minisign signature against the configured pubkey,
// and swaps the app in place; `relaunch()` (plugin-process) restarts into it.
// This replaces the old "open the release page in a browser" stub.
//
// Everything here is browser-safe: off-desktop (the Vite preview, no Tauri
// bridge) the check no-ops and the Update button never appears. The Tauri
// modules are imported lazily inside the async fns so the preview bundle never
// pulls them in eagerly.

import type { Update, DownloadEvent } from '@tauri-apps/plugin-updater';

// Where a user can grab an installer by hand if self-update ever fails (bad
// signature, disk-full, etc.). Not used on the happy path — the updater
// installs in place — but surfaced as a graceful fallback link.
export const RELEASES_PAGE_URL =
    'https://github.com/pagecow/chat-oss-releases/releases/latest';

export type UpdateStatus =
    | 'idle' // not yet checked (or off-desktop)
    | 'checking' // a check() is in flight
    | 'available' // a newer version is out; user hasn't started it
    | 'upToDate' // running the latest
    | 'downloading' // downloadAndInstall in progress (see downloadProgress)
    | 'installing' // bytes down, swapping the app in place
    | 'ready' // installed; relaunching into the new version
    | 'error';

export interface UpdateState {
    status: UpdateStatus;
    /** The newer version available, when status is past 'available'. */
    latestVersion: string | null;
    /** The currently-running app version (null off-desktop / before it resolves). */
    currentVersion: string | null;
    /** Release notes from the manifest's `notes`, if any. */
    releaseNotes: string | null;
    /** Manual-download fallback (release page). Always set on desktop. */
    downloadUrl: string | null;
    /** 0–100 while downloading; null = size unknown (indeterminate spinner). */
    downloadProgress: number | null;
    /** Bytes downloaded so far (for a "3.2 / 18 MB" style readout). */
    downloadedBytes: number;
    /** Total download size, or null if the server didn't send Content-Length. */
    totalBytes: number | null;
    /** Error message when status === 'error'. */
    error: string | null;
    /** Epoch ms of the last completed check (success or error). 0 until then. */
    lastCheckedAt: number;
}

export const initialUpdateState: UpdateState = {
    status: 'idle',
    latestVersion: null,
    currentVersion: null,
    releaseNotes: null,
    downloadUrl: null,
    downloadProgress: null,
    downloadedBytes: 0,
    totalBytes: null,
    error: null,
    lastCheckedAt: 0,
};

// The most-recent Update handle from check(). Non-serializable (it wraps a
// Rust-side resource), so it lives here rather than in React state. The install
// action reuses it; a fresh check() supersedes and closes the previous one.
let pendingUpdate: Update | null = null;

function isDesktop(): boolean {
    return (
        typeof window !== 'undefined' &&
        Boolean((window as unknown as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__)
    );
}

// Read the running app's version. Off-desktop there's no real version.
async function readCurrentVersion(): Promise<string | null> {
    try {
        if (!isDesktop()) return null;
        const { getVersion } = await import('@tauri-apps/api/app');
        return await getVersion();
    } catch {
        return null;
    }
}

// Compare two semver-ish strings (e.g. "0.4.2" vs "0.4.1"). Positive if a > b.
// Ignores a leading "v" and anything past the first three numeric segments —
// good enough for the app's own x.y.z releases. Retained for callers/tests; the
// updater plugin does its own comparison against the manifest.
export function compareVersions(a: string, b: string): number {
    const norm = (v: string) =>
        v
            .trim()
            .replace(/^v/i, '')
            .split('.')
            .slice(0, 4)
            .map((s) => parseInt(s, 10) || 0);
    const pa = norm(a);
    const pb = norm(b);
    for (let i = 0; i < 3; i++) {
        if ((pa[i] ?? 0) !== (pb[i] ?? 0)) return (pa[i] ?? 0) - (pb[i] ?? 0);
    }
    return 0;
}

// Run one update check via the Tauri updater and fold it into UpdateState.
// Pure w.r.t. React (no hooks) so the hook or a manual refresh can drive it.
export async function performUpdateCheck(prev: UpdateState): Promise<UpdateState> {
    if (!isDesktop()) {
        // Off-desktop: nothing to update. Stay idle rather than erroring.
        return { ...prev, currentVersion: null, status: 'idle', error: null };
    }
    const currentVersion = await readCurrentVersion();
    try {
        const { check } = await import('@tauri-apps/plugin-updater');
        const update = await check();
        // A newer check() supersedes the last handle — free the old resource.
        if (pendingUpdate && pendingUpdate !== update) {
            void pendingUpdate.close().catch(() => {});
        }
        pendingUpdate = update;
        if (update) {
            return {
                ...prev,
                status: 'available',
                latestVersion: update.version,
                currentVersion: currentVersion ?? update.currentVersion,
                releaseNotes: update.body ?? null,
                downloadUrl: RELEASES_PAGE_URL,
                error: null,
                lastCheckedAt: Date.now(),
            };
        }
        return {
            ...prev,
            status: 'upToDate',
            latestVersion: null,
            currentVersion,
            releaseNotes: null,
            downloadUrl: RELEASES_PAGE_URL,
            error: null,
            lastCheckedAt: Date.now(),
        };
    } catch (err) {
        return {
            ...prev,
            currentVersion,
            downloadUrl: RELEASES_PAGE_URL,
            status: 'error',
            error: err instanceof Error ? err.message : String(err),
            lastCheckedAt: Date.now(),
        };
    }
}

/** Progress callback: pct is 0–100, or null when the total size is unknown. */
export type UpdateProgressCb = (p: {
    pct: number | null;
    downloaded: number;
    total: number | null;
    /** true once the download finished and the install/swap is running. */
    installing: boolean;
}) => void;

// Download + install the pending update, reporting progress. Re-checks to get a
// fresh handle if one isn't already held (e.g. after a reload). Throws on any
// failure (network, signature mismatch, install error) so the caller can show
// it and offer the manual-download fallback.
export async function downloadAndInstallUpdate(onProgress: UpdateProgressCb): Promise<void> {
    if (!isDesktop()) throw new Error('Updates are only available in the desktop app.');
    let update = pendingUpdate;
    if (!update) {
        const { check } = await import('@tauri-apps/plugin-updater');
        update = await check();
        pendingUpdate = update;
    }
    if (!update) throw new Error('No update is available.');

    let total: number | null = null;
    let downloaded = 0;
    await update.downloadAndInstall((event: DownloadEvent) => {
        switch (event.event) {
            case 'Started':
                total = event.data.contentLength ?? null;
                onProgress({ pct: total ? 0 : null, downloaded: 0, total, installing: false });
                break;
            case 'Progress':
                downloaded += event.data.chunkLength;
                onProgress({
                    pct: total ? Math.min(100, (downloaded / total) * 100) : null,
                    downloaded,
                    total,
                    installing: false,
                });
                break;
            case 'Finished':
                onProgress({ pct: 100, downloaded, total, installing: true });
                break;
        }
    });
}

// Restart the app into the freshly-installed version.
//
// 🔴 Data-loss fix (Phase 4): this used to call plugin-process relaunch() with NO
// flush, so a relaunch could cut off in-flight SQLite writes (and, with a second
// window open, let a stale window's state win) — the owner lost a just-added Kanban
// task exactly this way. It now invokes the Rust `restart_app` command, which runs
// the SAME per-window flush handshake as ⌘Q (flush EVERY window, await their acks,
// grace period) BEFORE relaunching. The plugin-process relaunch is kept only as a
// fallback if the command is somehow unavailable; off-desktop this no-ops.
export async function relaunchApp(): Promise<void> {
    if (!isDesktop()) return;
    try {
        const { invoke } = await import('@tauri-apps/api/core');
        await invoke('restart_app');
    } catch {
        // Fallback (no flush) only if restart_app is missing — better a restart
        // than a wedged update. The happy path never reaches here.
        const { relaunch } = await import('@tauri-apps/plugin-process');
        await relaunch();
    }
}
