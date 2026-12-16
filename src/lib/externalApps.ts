// The installed-external-apps store — where .aip apps LIVE after install.
//
// lib/aip.ts owns the format (zip bytes ↔ manifest + files); this module owns
// persistence and lifecycle: install/uninstall, the record cache, and turning
// a stored record into the AppFolder the sandbox runtime mounts. Records
// persist in the SQLite content store (domain `external_apps`, one row per app
// id; localStorage fallback in the browser preview) so installed apps survive
// restarts. The app REGISTRY (lib/appRegistry.ts) keeps only the light entry
// the dock needs (id + name + icon); the heavy file payload stays here.

import { useSyncExternalStore } from 'react';
import type { AppManifest } from './appManifest';
import { API_WILDCARD, apiRequestAllows, apiRequestFor, describeApiRequest, supersedeClaimsOf } from './appManifest';
import { capabilityShort, installDisclosureLines } from './capabilities';
import {
    base64ToBytes,
    bytesToBase64,
    dataUrlFor,
    isTextPath,
    type ParsedAip,
} from './aip';
import { appBundleDelete, appBundleRead, appBundleWrite, dbDelete, dbGetAll, dbUpsert, hasDesktopBridge } from './desktop';
import { registerExternalApp, unregisterExternalApp } from './appRegistry';
import { broadcastSingleton, onSingletonChanged } from './singletonSync';
import type { AppFolder } from './appRuntime';
import type { InstallSnapshot } from './aipUpdateCheck';

const DOMAIN = 'external_apps';
const LS_KEY = 'chatoss.externalApps.v1'; // browser-preview fallback only

export interface ExternalAppRecord {
    id: string;
    manifest: AppManifest;
    /** Every file in the app, path → base64 bytes. LEGACY: present only on
     *  rows written before RC-7 — new installs store the files on disk under
     *  app-bundles/<id>/<version>/ and keep only `bundleVersion` here. */
    files?: Record<string, string>;
    /** The on-disk bundle version holding this app's files (RC-7). */
    bundleVersion?: string;
    /** The manifest icon as a data URL (extracted at install). */
    iconDataUrl?: string;
    installedAt: number;
    /** The GitHub repo URL the app is tracked against — recorded by a Store
     *  install (the listing's repoUrl) or by a local publish whose folder has a
     *  github.com git origin (lib/appPackage.ts → detectPublishSource), so the
     *  Library's Updates section and the app window's Check-for-updates can
     *  poll the repo for new releases. Absent for apps installed from a
     *  dropped/picked local file. Preserved across an in-place update that
     *  passes no source, so the checker keeps watching the same repo. */
    sourceRepoUrl?: string;
    /** A snapshot of the repo's state taken at install/update time (see
     *  lib/aipUpdateCheck.ts): the latest release for release-driven repos, or
     *  the app.json version + branch for repos that never cut releases. The
     *  Updates section compares it against the repo's current state to detect
     *  a change. Refreshed on every Store-driven update; a local-file update
     *  leaves it intact. */
    installSnapshot?: InstallSnapshot;
}

// ── Bundle cache (RC-7) ───────────────────────────────────────────────────────
// The app files live on disk; this in-memory cache keeps appFolderFor() and
// filesOf() SYNCHRONOUS (the sandbox runtime mounts apps without awaiting
// disk I/O). Filled at install and at boot (initExternalApps reads the
// bundles back from disk).
const bundleCache = new Map<string, Record<string, Uint8Array>>();

const cacheBundle = (appId: string, files: Record<string, Uint8Array>): void => {
    bundleCache.set(appId, files);
};

const cachedBundle = (appId: string): Record<string, Uint8Array> | undefined => bundleCache.get(appId);

/** The bundle version stamp for a fresh install/update: the manifest version
 *  plus a monotonic suffix, so an update to the SAME version still gets a
 *  fresh on-disk bundle (and the old one can be rolled back to). */
const bundleVersionFor = (manifest: AppManifest): string => `${manifest.version}-${Date.now()}`;

// ── Module store ─────────────────────────────────────────────────────────────

let records: ExternalAppRecord[] = [];
let loaded = false; // re-entry guard — true from the moment initExternalApps STARTS
let ready = false; // true once records are actually populated (init finished)
const listeners = new Set<() => void>();

const notify = (): void => {
    records = [...records];
    for (const listener of listeners) listener();
};

const subscribe = (listener: () => void): (() => void) => {
    listeners.add(listener);
    return () => listeners.delete(listener);
};

const readLocalFallback = (): ExternalAppRecord[] => {
    try {
        const parsed = JSON.parse(localStorage.getItem(LS_KEY) ?? '[]');
        return Array.isArray(parsed) ? (parsed as ExternalAppRecord[]) : [];
    } catch {
        return [];
    }
};

const writeLocalFallback = (): void => {
    try {
        localStorage.setItem(LS_KEY, JSON.stringify(records));
    } catch {
        // preview quota — desktop uses SQLite
    }
};

/** Load installed apps at startup and sync the registry's light entries. */
export const initExternalApps = async (): Promise<void> => {
    if (loaded) return;
    loaded = true;
    if (hasDesktopBridge()) {
        try {
            const rows = await dbGetAll(DOMAIN);
            records = rows
                .map((raw) => {
                    try {
                        return JSON.parse(raw) as ExternalAppRecord;
                    } catch {
                        return null;
                    }
                })
                .filter((r): r is ExternalAppRecord => r !== null && typeof r.id === 'string');
            // RC-7: hydrate the bundle cache from disk, and migrate legacy rows
            // whose files are still inline in the record.
            for (const record of records) {
                if (record.bundleVersion) {
                    try {
                        const b64Files = await appBundleRead(record.id, record.bundleVersion);
                        const files: Record<string, Uint8Array> = {};
                        for (const [path, b64] of Object.entries(b64Files)) files[path] = base64ToBytes(b64);
                        cacheBundle(record.id, files);
                    } catch (err) {
                        console.error(`[chatoss] failed to load bundle for ${record.id}:`, err);
                    }
                } else if (record.files) {
                    // Legacy inline row → move the files to disk, keep the
                    // pointer. The row's data survives either way (the inline
                    // copy is only dropped after the disk write succeeds).
                    try {
                        const version = bundleVersionFor(record.manifest);
                        await appBundleWrite(record.id, version, record.files);
                        const migrated: ExternalAppRecord = { ...record, bundleVersion: version };
                        delete migrated.files;
                        await dbUpsert(DOMAIN, record.id, JSON.stringify(migrated));
                        const files: Record<string, Uint8Array> = {};
                        for (const [path, b64] of Object.entries(record.files)) files[path] = base64ToBytes(b64);
                        cacheBundle(record.id, files);
                        record.bundleVersion = version;
                        delete record.files;
                    } catch (err) {
                        console.error(`[chatoss] failed to migrate bundle for ${record.id}:`, err);
                    }
                }
            }
        } catch {
            records = [];
        }
    } else {
        records = readLocalFallback();
    }
    // Registry ↔ store reconciliation: every stored app gets its dock entry.
    for (const record of records) {
        registerExternalApp({ id: record.id, name: record.manifest.name, icon: record.iconDataUrl });
    }
    ready = true;
    notify();
};

/** Reload installed external apps from SQLite (cross-window sync — another window
 *  installed/uninstalled an app). Reconciles the dock registry from the records
 *  (SQLite is authoritative, so this doesn't depend on cross-webview localStorage):
 *  register/refresh every present app, drop the dock entry of any now-absent one. */
const reloadExternalApps = async (): Promise<void> => {
    if (!hasDesktopBridge()) return;
    const prevIds = new Set(records.map((r) => r.id));
    try {
        const rows = await dbGetAll(DOMAIN);
        records = rows
            .map((raw) => {
                try {
                    return JSON.parse(raw) as ExternalAppRecord;
                } catch {
                    return null;
                }
            })
            .filter((r): r is ExternalAppRecord => r !== null && typeof r.id === 'string');
    } catch {
        return; // keep the last-known records on a read error
    }
    ready = true;
    const nextIds = new Set(records.map((r) => r.id));
    for (const record of records) {
        registerExternalApp({ id: record.id, name: record.manifest.name, icon: record.iconDataUrl });
    }
    for (const id of prevIds) {
        if (!nextIds.has(id)) unregisterExternalApp(id);
    }
    notify();
};

onSingletonChanged('externalApps', () => void reloadExternalApps());

/** True once the installed-apps store has actually LOADED (async on desktop).
 *  Consumers that prune state keyed to installed apps (the background-task
 *  reconciler) must wait for this — before it, `externalApps()` returns [] even
 *  when apps are installed, which reads as "everything was uninstalled". */
export const isExternalAppsReady = (): boolean => ready;

// ── Reads ────────────────────────────────────────────────────────────────────

export const externalApps = (): ExternalAppRecord[] => records;

export const getExternalApp = (id: string): ExternalAppRecord | undefined =>
    records.find((record) => record.id === id);

export const isExternalAppInstalled = (id: string): boolean => records.some((r) => r.id === id);

/** React hook: installed external apps (re-renders on install/uninstall). */
export const useExternalApps = (): ExternalAppRecord[] =>
    useSyncExternalStore(subscribe, externalApps, externalApps);

// ── Install / uninstall ──────────────────────────────────────────────────────

export interface InstallResult {
    record: ExternalAppRecord;
    /** false = an app with this id was already installed and got replaced. */
    fresh: boolean;
}

/** App-to-app API targets `incoming` may call that `installed` could NOT.
 *
 *  🔴 The privilege-escalation hole this closes: v1.0 declares nothing, v1.1
 *  quietly adds `{ appId: "*" }` — the broadest grant in the system — and the
 *  update prompt said NOTHING, because the diff only looked at capabilities,
 *  data keys and tool names. Membership is decided by apiRequestAllows (the ONE
 *  rule), so an app that already held the wildcard doesn't re-prompt for a
 *  narrower named entry, while adding the wildcard to a named-only app does. A
 *  newly listed METHOD on an already-approved target counts too — widening
 *  `["read"]` to `["read", "deleteAll"]` is an escalation. */
const addedApiTargets = (installed: AppManifest, incoming: AppManifest): string[] => {
    const added: string[] = [];
    for (const req of incoming.apiRequests ?? []) {
        // An entry with no/empty methods means "any method": probe with the
        // wildcard so it is only satisfied by an equally broad installed grant.
        const methods = (req.methods ?? []).length > 0 ? (req.methods as string[]) : [API_WILDCARD];
        if (methods.every((method) => apiRequestAllows(installed, req.appId, method))) continue;
        if (!added.includes(req.appId)) added.push(req.appId);
    }
    return added;
};

/** The permission-relevant additions an update introduces vs the installed
 *  version. Empty arrays = the update asks for nothing new. */
export const manifestAdditions = (
    installed: AppManifest,
    incoming: AppManifest,
): {
    capabilities: string[];
    dataKeys: string[];
    toolNames: string[];
    /** Target app ids this update newly wants to call ('*' = the wildcard). */
    apiTargets: string[];
    /** Built-in dock apps this update newly claims to REPLACE. */
    supersedes: string[];
} => ({
    capabilities: (incoming.capabilities ?? []).filter((c) => !(installed.capabilities ?? []).includes(c)),
    dataKeys: (incoming.dataStoreRequests ?? [])
        .map((r) => r.key)
        .filter((key) => !(installed.dataStoreRequests ?? []).some((r) => r.key === key)),
    toolNames: (incoming.toolsStoreRequests ?? [])
        .map((r) => r.toolName)
        .filter((name) => !(installed.toolsStoreRequests ?? []).some((r) => r.toolName === name)),
    apiTargets: addedApiTargets(installed, incoming),
    // Claim-level diff (supersedeClaimsOf drops illegal ids, so a hand-edited
    // record degrades to "supersedes nothing" instead of a bogus prompt line).
    supersedes: supersedeClaimsOf(incoming).filter((module) => !supersedeClaimsOf(installed).includes(module)),
});

/** Install (or update-in-place) a parsed .aip. Persists + registers in the
 *  dock. 🔴 An UPDATE that requests permissions the installed version doesn't
 *  have prompts the user with the diff first — deny aborts the whole update
 *  (the installed version stays untouched).
 *
 *  `source` records where the app came FROM so the Library's Updates section
 *  can poll its GitHub repo for new releases (Store install path). It is
 *  optional: a dropped/picked local file passes nothing. On an in-place UPDATE
 *  with no `source`, the existing sourceRepoUrl + installSnapshot are PRESERVED
 *  (an update from a local file doesn't un-track a Store app); a Store update
 *  passes a fresh `snapshot` from the release it just downloaded. */
export const installExternalApp = async (
    parsed: ParsedAip,
    source?: { repoUrl?: string; snapshot?: InstallSnapshot },
): Promise<InstallResult> => {
    const existing = getExternalApp(parsed.manifest.id);
    if (existing) {
        const added = manifestAdditions(existing.manifest, parsed.manifest);
        const lines = [
            ...added.capabilities.map((c) => capabilityShort(c)),
            ...added.dataKeys.map((k) => `write shared data "${k}"`),
            ...added.toolNames.map((t) => `publish the AI tool "${t}"`),
            // The two grants the diff used to miss entirely. The API line reuses
            // describeApiRequest's title so the wildcard reads as unmistakably
            // here as it does on the fresh-install screen.
            ...added.apiTargets.map((target) => {
                const req = apiRequestFor(parsed.manifest, target);
                return req ? describeApiRequest(req).title : `call the API of "${target}"`;
            }),
            ...added.supersedes.map(
                (module) => `REPLACE the built-in ${module.charAt(0).toUpperCase() + module.slice(1)} app`,
            ),
        ];
        if (lines.length > 0) {
            const { requestApproval } = await import('./approvals');
            const decision = await requestApproval({
                appId: parsed.manifest.id,
                appName: parsed.manifest.name,
                capability: 'app-update',
                // Scoped to the incoming version: denying THIS version sticks
                // (re-dropping the same file stays denied), but a NEWER version
                // prompts fresh instead of inheriting the old denial.
                scope: `v${parsed.manifest.version}`,
                what: `Update to v${parsed.manifest.version} asks for NEW permissions: ${lines.join(', ')}.`,
                why: `The installed version (v${existing.manifest.version}) does not have these. Approve only if you expected this update.`,
            });
            if (decision === 'denied') {
                throw new Error(
                    `Update cancelled — ${parsed.manifest.name} v${existing.manifest.version} is unchanged.`,
                );
            }
        }
    } else if (!parsed.manifest.builtIn) {
        // FRESH external install → one-time disclosure of everything it requests
        // (Phase 0 trust model §2). Nothing requested = nothing to disclose, so a
        // capability-less sandboxed app installs without friction. Cancel aborts.
        const lines = installDisclosureLines(parsed.manifest);
        if (lines.length > 0) {
            const { requestInstallConsent } = await import('./approvals');
            const ok = await requestInstallConsent({
                appId: parsed.manifest.id,
                appName: parsed.manifest.name,
                lines,
            });
            if (!ok) {
                throw new Error(`Install cancelled — ${parsed.manifest.name} was not installed.`);
            }
        }
    }
    const files: Record<string, string> = {};
    for (const [path, bytes] of Object.entries(parsed.files)) {
        files[path] = bytesToBase64(bytes);
    }
    const version = bundleVersionFor(parsed.manifest);
    // RC-7: the files go to DISK (app-bundles/<id>/<version>/); the row keeps
    // only the pointer. RC-8: the PREVIOUS version's bundle stays on disk
    // (keyed by its own version) so a failed update can roll back to it.
    if (hasDesktopBridge()) {
        await appBundleWrite(parsed.manifest.id, version, files);
    }
    const record: ExternalAppRecord = {
        id: parsed.manifest.id,
        manifest: parsed.manifest,
        bundleVersion: version,
        iconDataUrl: parsed.iconDataUrl,
        installedAt: Date.now(),
        // Preserve the source repoUrl across an in-place update: a Store update
        // stays tracked on the same repo, and a local-file update shouldn't
        // un-track an app the user installed from the Store. A fresh Store
        // install passes `source.repoUrl` explicitly; a local-file install
        // passes nothing, so an existing repoUrl (if any) survives.
        sourceRepoUrl: source?.repoUrl ?? existing?.sourceRepoUrl,
        // The snapshot is refreshed on every Store install/update (the caller
        // stamps it from the release it just downloaded). A local-file install
        // leaves the existing snapshot intact (or undefined for a fresh local
        // install), so the checker keeps its last-known baseline.
        installSnapshot: source?.snapshot ?? existing?.installSnapshot,
    };
    const fresh = !isExternalAppInstalled(record.id);
    records = [...records.filter((r) => r.id !== record.id), record];
    cacheBundle(record.id, parsed.files);
    if (hasDesktopBridge()) {
        await dbUpsert(DOMAIN, record.id, JSON.stringify(record));
    } else {
        writeLocalFallback();
    }
    registerExternalApp({ id: record.id, name: record.manifest.name, icon: record.iconDataUrl });
    notify();
    // The row is in SQLite now — other windows can reload it into their dock.
    broadcastSingleton('externalApps');
    // Register the app's exported APIs as global tools (callable by any agent,
    // headless too — the executor boots the app when it's closed).
    if ((record.manifest.apiExports ?? []).length > 0) {
        void import('./appToAppApi').then(({ registerApiTools }) => registerApiTools(record.id));
    }
    return { record, fresh };
};

/** Uninstall: removes the stored app, its dock entry, its registered
 *  global tool definitions, and its on-disk bundle. (Scoped data and approval
 *  grants are keyed by app id and remain — reinstalling restores them.) */
export const uninstallExternalApp = async (id: string): Promise<void> => {
    if (!isExternalAppInstalled(id)) return;
    const record = getExternalApp(id);
    records = records.filter((record) => record.id !== id);
    bundleCache.delete(id);
    if (hasDesktopBridge()) {
        await dbDelete(DOMAIN, id);
        if (record?.bundleVersion) {
            await appBundleDelete(id, record.bundleVersion).catch(() => undefined);
        }
    } else {
        writeLocalFallback();
    }
    const { unregisterTool, unregisterToolExecutors } = await import('./globalToolsStore');
    unregisterToolExecutors(id);
    unregisterTool(id);
    unregisterExternalApp(id);
    notify();
    broadcastSingleton('externalApps');
};

// ── Runtime + export bridges ─────────────────────────────────────────────────

/** The app's files as bytes — from the in-memory bundle cache (RC-7), falling
 *  back to a legacy inline record. */
const filesAsBytes = (record: ExternalAppRecord): Record<string, Uint8Array> => {
    const cached = cachedBundle(record.id);
    if (cached) return cached;
    const out: Record<string, Uint8Array> = {};
    for (const [path, b64] of Object.entries(record.files ?? {})) out[path] = base64ToBytes(b64);
    return out;
};

/** Turn a stored record into the AppFolder the sandbox runtime mounts:
 *  entry HTML as text, text assets (js/css/…) as text, everything else
 *  (images, fonts) as data URLs the runtime rewrites references to. */
export const appFolderFor = (record: ExternalAppRecord): AppFolder => {
    const decoder = new TextDecoder();
    const files = filesAsBytes(record);
    const entryBytes = files[record.manifest.entry];
    const html = entryBytes ? decoder.decode(entryBytes) : '<!doctype html><body>Missing entry file.</body>';
    const assets = new Map<string, string>();
    const binaryAssets = new Map<string, string>();
    for (const [path, bytes] of Object.entries(files)) {
        if (path === record.manifest.entry || path === 'app.json') continue;
        if (isTextPath(path)) {
            assets.set(path, decoder.decode(bytes));
        } else {
            binaryAssets.set(path, dataUrlFor(path, bytes));
        }
    }
    return { manifest: record.manifest, html, assets, binaryAssets };
};

/** The app's original files as bytes — for re-exporting a .aip. */
export const filesOf = (record: ExternalAppRecord): Record<string, Uint8Array> => filesAsBytes(record);

// ── Update rollback (RC-8) ────────────────────────────────────────────────────
// A failed update must never strand an app on a half-written version. The
// PREVIOUS version's bundle stays on disk (keyed by its own version), so a
// rollback restores the old record + bundle and re-caches the old files.

/** Capture an installed app's record + files BEFORE an update (RC-8). */
export const snapshotExternalApp = (id: string): { record: ExternalAppRecord; files: Record<string, Uint8Array> } | null => {
    const record = getExternalApp(id);
    if (!record) return null;
    return { record, files: filesAsBytes(record) };
};

/** Restore an app to its previous version (the bundle + record captured
 *  before the update). Returns false when there is nothing to roll back to. */
export const rollbackExternalApp = async (id: string, previous: { record: ExternalAppRecord; files: Record<string, Uint8Array> }): Promise<boolean> => {
    const current = getExternalApp(id);
    if (!current) return false;
    if (hasDesktopBridge() && previous.record.bundleVersion) {
        // The old bundle is still on disk (installExternalApp never deletes
        // the previous version) — just re-point the record at it.
        await dbUpsert(DOMAIN, id, JSON.stringify(previous.record)).catch(() => undefined);
    }
    records = [...records.filter((r) => r.id !== id), previous.record];
    cacheBundle(id, previous.files);
    registerExternalApp({ id, name: previous.record.manifest.name, icon: previous.record.iconDataUrl });
    notify();
    broadcastSingleton('externalApps');
    return true;
};

// Self-initialize at import (the appRegistry pattern): the store fills its
// cache as soon as any consumer touches the module, so dock clicks can't race
// an App.tsx effect. initExternalApps stays exported + idempotent.
void initExternalApps();
