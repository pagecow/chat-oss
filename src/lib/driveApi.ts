// driveApi — the host half of window.chatoss.drive (docs/drive-design.md).
//
// Drive is ChatOSS-managed storage: a real directory tree under
// <app-data-dir>/drive/<containerId>/…, indexed in chatoss.db's `drive_files`
// table (schema in src-tauri/src/db.rs), with per-file backup-state columns
// that have no cloud code behind them yet (see the design doc §3) but are
// wired so shipping backup later is a queue-drain worker, not a migration.
//
// `containerId` is EITHER an app's own sanitized id (its private container —
// analogous to appDbApi.ts's `appId`) OR the literal `_shared` sentinel for
// the cross-app shared space (docs/drive-design.md §2/§4). Capability gating
// (`drive` is declare-only; `driveShared` is prompt-gated) happens at the
// bridge layer that calls these functions with the right id — exactly like
// appDbApi.ts, this file does not itself check capabilities; the Rust side
// (src-tauri/src/drive.rs) is the boundary app JS can't bypass: it re-derives
// and re-validates the container id and path on every call.
//
// Every path argument is a forward-slash, relative KEY (never an OS path) —
// Rust normalises a Windows-spelled `notes\todo.md` rather than rejecting it,
// so this layer passes paths through unchanged rather than pre-normalising
// them (double-normalising could only paper over a caller bug, never catch
// one — the single source of truth for path validity is Rust).

import { invoke } from '@tauri-apps/api/core';
import { hasDesktopBridge } from './desktop';

/** The literal container id for the cross-app shared space. */
export const DRIVE_SHARED_CONTAINER = '_shared';

export type DriveBackupState = 'local' | 'queued' | 'syncing' | 'synced' | 'failed' | 'excluded';

export interface DriveEntry {
    name: string;
    path: string;
    kind: 'file' | 'dir';
    size: number;
    mime?: string;
    createdAt: number;
    updatedAt: number;
    backupState: DriveBackupState;
}

export interface DriveWriteResult {
    path: string;
    size: number;
    sha256: string;
}

export interface DrivePathResult {
    path: string;
}

export interface DriveRemovedResult {
    removed: number;
}

export interface DriveUsageResult {
    bytes: number;
    files: number;
    quotaBytes: number | null;
}

export interface DriveBytesResult {
    bytes: number;
}

const requireDesktop = (): void => {
    if (!hasDesktopBridge()) {
        throw new Error('ChatOSS Drive needs the ChatOSS desktop app.');
    }
};

// ── Change notification (drive.onChanged — docs/drive-design.md §4) ─────────
//
// 🔴 IN-PROCESS ONLY, same posture as approvals.ts's subscribePendingApprovals:
// this fires when THIS renderer's own driveApi calls mutate a container (every
// mutator below calls notifyDriveChanged after it succeeds). It does not span
// windows or processes — Drive has no cross-window push channel yet, and the
// design doc does not specify onChanged's wire mechanics, so this is the
// narrowest reading that satisfies "this app's container" without inventing
// one. A listener throwing must never break its siblings' notification.
const driveChangeListeners = new Map<string, Set<() => void>>();

const notifyDriveChanged = (containerId: string): void => {
    const set = driveChangeListeners.get(containerId);
    for (const listener of Array.from(set ?? [])) {
        try {
            listener();
        } catch {
            // an app callback throwing must not break other listeners
        }
    }
    // Any-container listeners fire for every write, whichever app made it.
    for (const listener of Array.from(anyChangeListeners)) {
        try {
            listener();
        } catch {
            // same: one bad listener must not stop the rest
        }
    }
};

/** Listeners that want EVERY container's changes, not one. The automatic-backup
 *  sweep needs this: it drains the whole queue, so scoping it to one container
 *  would miss writes from every other app. */
const anyChangeListeners = new Set<() => void>();

/** Subscribe to change notifications for ANY container. Returns an unsubscribe. */
export const subscribeDriveChangedAny = (listener: () => void): (() => void) => {
    anyChangeListeners.add(listener);
    return () => {
        anyChangeListeners.delete(listener);
    };
};

/** Subscribe to change notifications for one container (an app's own id, or
 *  `_shared`). Returns an unsubscribe. */
export const subscribeDriveChanged = (containerId: string, listener: () => void): (() => void) => {
    let set = driveChangeListeners.get(containerId);
    if (!set) {
        set = new Set();
        driveChangeListeners.set(containerId, set);
    }
    set.add(listener);
    return () => {
        const current = driveChangeListeners.get(containerId);
        if (!current) return;
        current.delete(listener);
        if (current.size === 0) driveChangeListeners.delete(containerId);
    };
};

/** List the direct children of `path` (root when omitted/empty) in a
 *  container. Non-recursive — the Files app breadcrumbs into subfolders with
 *  further calls, the same shape a real filesystem browser uses. */
export const driveList = async (containerId: string, path?: string): Promise<DriveEntry[]> => {
    requireDesktop();
    const entries = await invoke<DriveEntry[]>('drive_list', {
        containerId,
        path: path && path.length ? path : null,
    });
    return Array.isArray(entries) ? entries : [];
};

/** Metadata for one path, or null when it doesn't exist (or was soft-deleted). */
export const driveStat = async (containerId: string, path: string): Promise<DriveEntry | null> => {
    requireDesktop();
    return invoke<DriveEntry | null>('drive_stat', { containerId, path });
};

/** Read a file's contents. `binary: true` returns base64 (for anything that
 *  isn't UTF-8 text); otherwise returns a UTF-8 string. */
export const driveReadFile = async (
    containerId: string,
    path: string,
    opts?: { binary?: boolean },
): Promise<string> => {
    requireDesktop();
    return invoke<string>('drive_read_file', {
        containerId,
        path,
        binary: opts?.binary ?? false,
    });
};

/** Write a file. `contents` is base64 when `binary: true`, else raw UTF-8
 *  text. Every write upserts the file's drive_files row in the same step
 *  (sha256/size/backupState) — see drive.rs::write_file_core. Refuses past
 *  the 100 MB per-file / 2 GB per-container / 4096-entries-per-dir limits,
 *  naming the limit and current usage rather than truncating the write. */
export const driveWriteFile = async (
    containerId: string,
    path: string,
    contents: string,
    opts?: { binary?: boolean; mime?: string },
): Promise<DriveWriteResult> => {
    requireDesktop();
    const result = await invoke<DriveWriteResult>('drive_write_file', {
        containerId,
        path,
        contents,
        binary: opts?.binary ?? false,
        mime: opts?.mime ?? null,
    });
    notifyDriveChanged(containerId);
    return result;
};

export const driveMkdir = async (containerId: string, path: string): Promise<DrivePathResult> => {
    requireDesktop();
    const result = await invoke<DrivePathResult>('drive_mkdir', { containerId, path });
    notifyDriveChanged(containerId);
    return result;
};

export const driveMove = async (containerId: string, from: string, to: string): Promise<DrivePathResult> => {
    requireDesktop();
    const result = await invoke<DrivePathResult>('drive_move', { containerId, from, to });
    notifyDriveChanged(containerId);
    return result;
};

export const driveCopy = async (containerId: string, from: string, to: string): Promise<DrivePathResult> => {
    requireDesktop();
    const result = await invoke<DrivePathResult>('drive_copy', { containerId, from, to });
    notifyDriveChanged(containerId);
    return result;
};

/** Soft delete by default — moves the file (or, for a directory, the whole
 *  subtree) into drive/.trash/<containerId>/… and tombstones its row
 *  (deleted_at set, row kept — see drive-design.md §3 on why that matters for
 *  a future sync). Pass `permanent: true` to purge immediately with no trash
 *  copy. Removing an already-missing path is a no-op (`removed: 0`), not an
 *  error. */
export const driveRemove = async (
    containerId: string,
    path: string,
    opts?: { permanent?: boolean },
): Promise<DriveRemovedResult> => {
    requireDesktop();
    const result = await invoke<DriveRemovedResult>('drive_remove', {
        containerId,
        path,
        permanent: opts?.permanent ?? false,
    });
    notifyDriveChanged(containerId);
    return result;
};

/** Bytes used, file count, and the container's quota (2 GB by default today —
 *  null would mean "no quota", which nothing currently returns). */
export const driveUsage = async (containerId: string): Promise<DriveUsageResult> => {
    requireDesktop();
    return invoke<DriveUsageResult>('drive_usage', { containerId });
};

/** Copy one drive file OUT to an absolute path on the user's real disk.
 *  Needs the `fileAccess` capability — Rust does not re-confine
 *  `destAbsolutePath` (that's the `files` namespace's picked-root job); the
 *  caller is expected to have already gated this the same way `files.*` is
 *  gated. */
export const driveExportTo = async (
    containerId: string,
    path: string,
    destAbsolutePath: string,
): Promise<DriveBytesResult> => {
    requireDesktop();
    return invoke<DriveBytesResult>('drive_export_to', {
        containerId,
        path,
        destAbsolutePath,
    });
};

/** Copy a file INTO a drive container from an absolute path on the user's
 *  real disk. `srcAbsolutePath` must already be inside a root the user
 *  picked — see driveExportTo's note; the same trust boundary applies. */
export const driveImportFrom = async (
    containerId: string,
    srcAbsolutePath: string,
    path: string,
): Promise<DriveWriteResult> => {
    requireDesktop();
    const result = await invoke<DriveWriteResult>('drive_import_from', {
        containerId,
        srcAbsolutePath,
        path,
    });
    notifyDriveChanged(containerId);
    return result;
};
