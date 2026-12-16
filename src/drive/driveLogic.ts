// Pure logic for the Files app (docs/drive-design.md §5) — no React, no
// driveApi calls, no localStorage. Unit-testable exactly like
// src/lib/dockSections.ts (run with `npx tsx src/drive/driveLogic.test.ts`).
// Keeping this side-effect-free is what let three "regression tests" burn
// this repo before (AGENTS.md): a test that re-implements the branch it's
// meant to protect always passes. Every function here is imported AND tested
// against, never re-derived in the test file.

import type { DriveBackupState, DriveEntry } from '../lib/driveApi';

// ── Byte formatting ──────────────────────────────────────────────────────────

/** "1.2 MB" style formatting for the sidebar sizes, the list's Size column,
 *  and the footer storage bar. Binary (1024) units, matching driveApi's byte
 *  counts (Rust reports real filesystem bytes, not decimal-SI marketing
 *  bytes). Negative/NaN input (should never happen — Rust never returns it)
 *  degrades to '0 B' rather than throwing on a render. */
export const formatBytes = (bytes: number): string => {
    if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
    const units = ['B', 'KB', 'MB', 'GB', 'TB', 'PB'];
    const exp = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
    const value = bytes / 1024 ** exp;
    // Bytes are always whole; above that, more precision for small values (so
    // "1.02 MB" and "999 KB" are both legible) and less as the number grows.
    const decimals = exp === 0 ? 0 : value < 10 ? 2 : value < 100 ? 1 : 0;
    return `${value.toFixed(decimals)} ${units[exp]}`;
};

// ── Path helpers (drive paths are forward-slash KEYS — design doc §2, never
// an OS path) ─────────────────────────────────────────────────────────────

/** The filename extension, lowercased, without the dot. '' when there is no
 *  extension (no dot, a leading dot like ".env", or a trailing dot). */
export const extensionOf = (name: string): string => {
    const dot = name.lastIndexOf('.');
    if (dot <= 0 || dot === name.length - 1) return '';
    return name.slice(dot + 1).toLowerCase();
};

export interface BreadcrumbSegment {
    /** The segment's own display name. */
    name: string;
    /** The full path AT this segment (pass to a container's list()/navigate). */
    path: string;
}

/** Split a container-relative directory path into breadcrumb segments, deepest
 *  last. The container/space root itself ('') is NOT included — the caller
 *  prepends its own root crumb (the app name, "Shared", or "Trash") since
 *  only the caller knows what that label should be. */
export const breadcrumbSegments = (path: string): BreadcrumbSegment[] => {
    const clean = path.replace(/^\/+|\/+$/g, '');
    if (!clean) return [];
    const parts = clean.split('/').filter(Boolean);
    const out: BreadcrumbSegment[] = [];
    let acc = '';
    for (const part of parts) {
        acc = acc ? `${acc}/${part}` : part;
        out.push({ name: part, path: acc });
    }
    return out;
};

/** Join a directory path + a child name into a child path. dir '' (root) +
 *  'notes' → 'notes'; 'notes' + 'todo.md' → 'notes/todo.md'. */
export const joinDrivePath = (dir: string, name: string): string => (dir ? `${dir}/${name}` : name);

/** The parent directory of a path (for breadcrumb "up" navigation). The
 *  parent of a top-level path, or of the root itself, is the root (''). */
export const parentPathOf = (path: string): string => {
    const idx = path.lastIndexOf('/');
    return idx <= 0 ? '' : path.slice(0, idx);
};

/** True when `candidate` IS `ancestor` or lives anywhere under it. Root ('')
 *  is the ancestor of everything. Used to refuse a drag-move that would drop
 *  a folder into itself or one of its own descendants — driveApi.ts has no
 *  cross-check for this (Rust's move_core only confines to the container),
 *  so the UI is what has to catch it before making the call. */
export const isDrivePathInside = (candidate: string, ancestor: string): boolean => {
    if (ancestor === '') return true;
    return candidate === ancestor || candidate.startsWith(`${ancestor}/`);
};

/** Build the absolute on-disk path for a drive entry, for "Reveal in
 *  Finder/Explorer" — driveApi.ts has no reveal call (it only knows KEYS, not
 *  OS paths; see its file header), so the Files app reconstructs the path
 *  itself from the same layout drive.rs uses (docs/drive-design.md §2):
 *  `<app-data-dir>/drive/<containerId>/<path>`. Forward slashes throughout —
 *  `reveal_in_finder` (main.rs) converts to '\' for Explorer itself and
 *  Rust's own `Path::exists()` resolves a forward-slash path fine on
 *  Windows, so no separate Windows-path branch is needed here.
 *  🔴 Assumes `containerId` needs no further sanitizing (true for every id
 *  this app constructs — see driveContainerId below, and the literal
 *  '_shared' sentinel) — drive.rs's sanitize_container_id is otherwise an
 *  identity function for well-formed ids. If that ever changes, this must
 *  change with it. */
export const driveAbsolutePath = (appDataDir: string, containerId: string, path: string): string => {
    const base = appDataDir.replace(/\/+$/, '');
    const clean = path.replace(/^\/+/, '');
    return clean ? `${base}/drive/${containerId}/${clean}` : `${base}/drive/${containerId}`;
};

// ── Container id resolution (sidebar rows) ──────────────────────────────────

export interface DriveAppLike {
    /** A built-in section id ('code', 'kanban', …) OR an external app id
     *  ('com.example.notepad') — lib/appRegistry.ts's InstalledApp.module. */
    module: string;
    origin?: 'builtin' | 'external';
}

/** The drive container id an installed app writes into. Mirrors
 *  manifestForDescriptor (lib/appRegistry.ts): a built-in's manifest id is
 *  `com.chatoss.<module>` everywhere else in the platform (capability grants,
 *  apiRequests, the bridge's own `appId`) — Drive uses the SAME id so a
 *  built-in's container lines up with every other place that app is named.
 *  An external app's module IS already its real app id. */
export const driveContainerId = (app: DriveAppLike): string =>
    app.origin === 'external' ? app.module : `com.chatoss.${app.module}`;

export interface DriveContainerUsageLike {
    bytes: number;
    files: number;
}

export interface DriveSidebarAppRow {
    containerId: string;
    name: string;
    icon?: string;
    bytes: number;
    files: number;
}

/** Build the sidebar's per-app rows: one per installed app that HAS a Drive
 *  container (design doc §5 — "an app writes a file, and the user finds it in
 *  Files under that app's name" is the whole point, so an app with an empty
 *  container renders no row rather than an always-empty one). `usageOf`
 *  returns undefined for a container driveApi has never heard of (never
 *  written to) — indistinguishable from an empty one, so both are skipped.
 *  Sorted by name so the list doesn't reshuffle as usage changes. */
export const buildAppContainerRows = (
    apps: DriveAppLike[],
    usageOf: (containerId: string) => DriveContainerUsageLike | undefined,
    nameOf: (app: DriveAppLike) => string,
    iconOf: (app: DriveAppLike) => string | undefined,
): DriveSidebarAppRow[] => {
    const rows: DriveSidebarAppRow[] = [];
    for (const app of apps) {
        const containerId = driveContainerId(app);
        const usage = usageOf(containerId);
        if (!usage || usage.files <= 0) continue;
        rows.push({ containerId, name: nameOf(app), icon: iconOf(app), bytes: usage.bytes, files: usage.files });
    }
    return rows.sort((a, b) => a.name.localeCompare(b.name));
};

// ── Storage bar (footer) ─────────────────────────────────────────────────────

/** 0–100, or null when the container reports no quota (driveApi's
 *  DriveUsageResult.quotaBytes can be null — design doc §4 — meaning "no
 *  quota tracked", never "unlimited"; the caller should render an
 *  indeterminate bar, not a full one, when this is null). */
export const usagePercent = (bytes: number, quotaBytes: number | null): number | null => {
    if (quotaBytes === null || quotaBytes <= 0) return null;
    return Math.max(0, Math.min(100, (bytes / quotaBytes) * 100));
};

// ── Sorting the main list ────────────────────────────────────────────────────

export type DriveSortKey = 'name' | 'kind' | 'size' | 'updatedAt' | 'backupState';
export type DriveSortDirection = 'asc' | 'desc';

const BACKUP_STATE_ORDER: Record<DriveBackupState, number> = {
    local: 0,
    queued: 1,
    syncing: 2,
    synced: 3,
    excluded: 4,
    failed: 5,
};

const compareByKey = (a: DriveEntry, b: DriveEntry, key: DriveSortKey): number => {
    switch (key) {
        case 'name':
            return a.name.localeCompare(b.name);
        case 'kind':
            return a.kind.localeCompare(b.kind) || a.name.localeCompare(b.name);
        case 'size':
            return a.size - b.size || a.name.localeCompare(b.name);
        case 'updatedAt':
            return a.updatedAt - b.updatedAt || a.name.localeCompare(b.name);
        case 'backupState':
            return (
                BACKUP_STATE_ORDER[a.backupState] - BACKUP_STATE_ORDER[b.backupState] ||
                a.name.localeCompare(b.name)
            );
        default:
            return 0;
    }
};

/** Sort a directory listing for the main list. Folders always sort before
 *  files regardless of the chosen column (Finder/Explorer convention) — the
 *  chosen key only orders WITHIN each group, so sorting by "Modified" still
 *  shows all folders together, not interleaved with files. Does not mutate
 *  its input. */
export const sortDriveEntries = (
    entries: DriveEntry[],
    key: DriveSortKey,
    direction: DriveSortDirection,
): DriveEntry[] => {
    const sign = direction === 'asc' ? 1 : -1;
    return [...entries].sort((a, b) => {
        if (a.kind !== b.kind) return a.kind === 'dir' ? -1 : 1;
        return compareByKey(a, b, key) * sign;
    });
};

// ── Backup-state → chip (design doc §5 — "reads at a glance") ───────────────

export interface BackupChip {
    label: string;
    tone: 'neutral' | 'info' | 'success' | 'warning' | 'danger';
}

const BACKUP_CHIPS: Record<DriveBackupState, BackupChip> = {
    local: { label: 'Not backed up', tone: 'neutral' },
    queued: { label: 'Queued', tone: 'info' },
    syncing: { label: 'Syncing…', tone: 'info' },
    synced: { label: 'Backed up', tone: 'success' },
    excluded: { label: 'Excluded', tone: 'warning' },
    failed: { label: 'Backup failed', tone: 'danger' },
};

export const backupChipFor = (state: DriveBackupState): BackupChip => BACKUP_CHIPS[state] ?? BACKUP_CHIPS.local;

/** Roll up a directory listing's backup states into counts per state, for the
 *  footer's Cloud backup panel ("12 of 40 files not backed up yet" etc). */
export const summarizeBackupStates = (entries: DriveEntry[]): Record<DriveBackupState, number> => {
    const out: Record<DriveBackupState, number> = {
        local: 0,
        queued: 0,
        syncing: 0,
        synced: 0,
        excluded: 0,
        failed: 0,
    };
    for (const entry of entries) {
        if (entry.kind !== 'file') continue;
        out[entry.backupState] = (out[entry.backupState] ?? 0) + 1;
    }
    return out;
};

// ── Kind / preview classification ───────────────────────────────────────────

/** "Folder" for a directory, else "<EXT> File" (or plain "File" with no
 *  recognizable extension) for the list's Kind column. */
export const kindLabel = (entry: { kind: 'file' | 'dir'; name: string }): string => {
    if (entry.kind === 'dir') return 'Folder';
    const ext = extensionOf(entry.name);
    return ext ? `${ext.toUpperCase()} File` : 'File';
};

export type DrivePreviewKind = 'image' | 'pdf' | 'markdown' | 'json' | 'text' | 'none';

const TEXT_EXTENSIONS = new Set([
    'txt', 'md', 'markdown', 'json', 'js', 'jsx', 'ts', 'tsx', 'css', 'html', 'htm',
    'csv', 'log', 'yml', 'yaml', 'xml', 'sh', 'py', 'rs', 'toml', 'ini', 'env',
]);

const IMAGE_EXTENSIONS = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'bmp', 'ico', 'avif']);

/** Which preview the Detail pane should render (design doc §5: "preview
 *  (text, markdown, image, PDF, JSON)"). Directories and anything
 *  unrecognized get 'none' (metadata + actions only, no preview body). */
export const previewKindFor = (entry: { kind: 'file' | 'dir'; mime?: string; name: string }): DrivePreviewKind => {
    if (entry.kind !== 'file') return 'none';
    const mime = entry.mime ?? '';
    const ext = extensionOf(entry.name);
    if (mime.startsWith('image/') || IMAGE_EXTENSIONS.has(ext)) return 'image';
    if (mime === 'application/pdf' || ext === 'pdf') return 'pdf';
    if (ext === 'md' || ext === 'markdown') return 'markdown';
    if (mime === 'application/json' || ext === 'json') return 'json';
    if (mime.startsWith('text/') || TEXT_EXTENSIONS.has(ext)) return 'text';
    return 'none';
};

// ── Trash (design doc §5 — "restore or purge, stating the retention window")

// 🔴 PRESENTATIONAL ONLY. No sweep job exists yet — drive.rs soft-deletes into
// .trash/<containerId>/… and tombstones the row (deleted_at set), but nothing
// ever purges it automatically (see drive.rs's module doc + docs/drive-design.md
// §3, "deliberately NOT in scope now"). This is the number the UI TELLS the
// user; if a real scheduled purge ships with a different window, update this
// constant (and the sentence in the Trash panel) to match it, not the other
// way around.
export const TRASH_RETENTION_DAYS = 30;

const MS_PER_DAY = 24 * 60 * 60 * 1000;

/** Whole days remaining before a soft-deleted file would be eligible for
 *  purge, clamped to >= 0 (never negative — "purges in -3 days" is nonsense
 *  even if the clock is off or a sweep is overdue). */
export const daysUntilPurge = (deletedAt: number, nowMs: number, retentionDays = TRASH_RETENTION_DAYS): number => {
    const elapsedDays = (nowMs - deletedAt) / MS_PER_DAY;
    return Math.max(0, Math.ceil(retentionDays - elapsedDays));
};

/** Human sentence for a Trash row's retention chip. */
export const describeRetention = (daysLeft: number): string => {
    if (daysLeft <= 0) return 'Eligible for purge';
    if (daysLeft === 1) return 'Purges in 1 day';
    return `Purges in ${daysLeft} days`;
};
