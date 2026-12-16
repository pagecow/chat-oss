// The Global File API — structured file access via native OS dialogs,
// complementing the Terminal API (which handles command/shell execution).
//
// fileApi.openDialog({ appId, justification, filters }) → approval prompt
//   (capability 'fileAccess'); on approval returns selected file paths.
// fileApi.saveDialog(...) → native save dialog → path.
// fileApi.readFile(path) → text or arrayBuffer.
// fileApi.writeFile(path, contents) → write to disk.
// fileApi.pickFolder(...) → folder selection.
//
// Built-ins pre-approved; external apps prompted. Uses Tauri's @tauri-apps/
// plugin-dialog (open/save dialogs) + plugin-fs (read/write). Bridged to
// window.chatoss.files alongside the drag-drop onDrop handler.
//
// See docs/architecture.md §2.5.

import { open, save } from '@tauri-apps/plugin-dialog';
import { listen } from '@tauri-apps/api/event';
import {
    exportData,
    exportDataB64,
    importData,
    importDataB64,
    hasDesktopBridge,
    appListDir,
    appWatchStart,
    appWatchStop,
    appSearch,
    type AppDirEntry,
    type AppSearchOptions,
    type AppSearchResult,
} from './desktop';

export type { AppSearchOptions, AppSearchResult };
import { requestApproval, hasAlwaysGrant } from './approvals';

// ── Types ────────────────────────────────────────────────────────────────────

export interface FileFilter {
    name: string;
    extensions: string[];
}

export interface OpenFileDialogOptions {
    appId: string;
    appName: string;
    justification: string;
    builtIn?: boolean;
    filters?: FileFilter[];
    /** Allow selecting multiple files. */
    multiple?: boolean;
}

export interface SaveFileDialogOptions {
    appId: string;
    appName: string;
    justification: string;
    builtIn?: boolean;
    filters?: FileFilter[];
    /** Suggested file name. */
    defaultPath?: string;
}

// ── Approval helper ──────────────────────────────────────────────────────────

const checkApproval = async (params: {
    appId: string;
    appName: string;
    what: string;
    why: string;
    builtIn?: boolean;
}): Promise<boolean> => {
    const { appId, appName, what, why, builtIn } = params;
    if (builtIn) return true;
    const alreadyGranted = await hasAlwaysGrant(appId, 'fileAccess');
    if (alreadyGranted) return true;
    const decision = await requestApproval({
        appId,
        appName,
        capability: 'fileAccess',
        what,
        why,
    });
    return decision !== 'denied';
};

// ── Public API ───────────────────────────────────────────────────────────────

/**
 * Open a native file-open dialog. Returns the selected path(s) or null if
 * cancelled/denied.
 */
export const openFileDialog = async (
    options: OpenFileDialogOptions,
): Promise<string | string[] | null> => {
    const { appId, appName, justification, builtIn, filters, multiple } = options;
    const approved = await checkApproval({
        appId,
        appName,
        what: 'Open a file from your computer',
        why: justification,
        builtIn,
    });
    if (!approved) return null;

    if (!hasDesktopBridge()) throw new Error('File dialogs require the desktop app.');

    const selected = await open({
        multiple: multiple ?? false,
        filters: filters?.map((f) => ({ name: f.name, extensions: f.extensions })),
    });
    return selected;
};

/**
 * Open a native save dialog. Returns the chosen path or null if cancelled/denied.
 */
export const saveFileDialog = async (options: SaveFileDialogOptions): Promise<string | null> => {
    const { appId, appName, justification, builtIn, filters, defaultPath } = options;
    const approved = await checkApproval({
        appId,
        appName,
        what: 'Save a file to your computer',
        why: justification,
        builtIn,
    });
    if (!approved) return null;

    if (!hasDesktopBridge()) throw new Error('File dialogs require the desktop app.');

    const path = await save({
        filters: filters?.map((f) => ({ name: f.name, extensions: f.extensions })),
        defaultPath,
    });
    return path;
};

/**
 * Read a file's contents as text. The path must come from a prior open/pick
 * dialog (user-chosen). Uses the unconstrained import_data Rust command (the
 * user explicitly chose the path via a native dialog).
 */
export const readFile = async (path: string): Promise<string> => {
    if (!hasDesktopBridge()) throw new Error('File reading requires the desktop app.');
    return importData(path);
};

/**
 * Read a file's raw bytes as base64 (binary-safe). Same trust model as
 * readFile: the path came from a dialog or a picked folder. Backs
 * window.chatoss.files.readFile(path, { binary: true }).
 */
export const readFileBinary = async (path: string): Promise<string> => {
    if (!hasDesktopBridge()) throw new Error('File reading requires the desktop app.');
    return importDataB64(path);
};

/**
 * Write contents to a file on disk. The path must come from a prior save
 * dialog (user-chosen). Accepts text OR binary (ArrayBuffer / typed array /
 * Blob — what document libraries like jspdf and SheetJS produce); binary goes
 * through the base64-framed export_data_b64 command so bytes survive intact.
 */
export const writeFile = async (
    path: string,
    contents: string | ArrayBuffer | Uint8Array | Blob,
): Promise<void> => {
    if (!hasDesktopBridge()) throw new Error('File writing requires the desktop app.');
    if (typeof contents === 'string') {
        await exportData(path, contents);
        return;
    }
    let bytes: Uint8Array;
    if (contents instanceof Blob) {
        bytes = new Uint8Array(await contents.arrayBuffer());
    } else if (contents instanceof Uint8Array) {
        bytes = contents;
    } else {
        bytes = new Uint8Array(contents);
    }
    const { bytesToBase64 } = await import('./aip');
    await exportDataB64(path, bytesToBase64(bytes));
};

/**
 * Open a native folder-pick dialog. Returns the selected folder path or null.
 */
export const pickFolder = async (params: {
    appId: string;
    appName: string;
    justification: string;
    builtIn?: boolean;
}): Promise<string | null> => {
    const { appId, appName, justification, builtIn } = params;
    const approved = await checkApproval({
        appId,
        appName,
        what: 'Pick a folder from your computer',
        why: justification,
        builtIn,
    });
    if (!approved) return null;

    if (!hasDesktopBridge()) throw new Error('Folder selection requires the desktop app.');

    const selected = await open({ directory: true });
    return typeof selected === 'string' ? selected : null;
};

// ── Directory listing + watching (paths must be inside a picked folder) ──────
// listDir and watchPath take a path that came from pickFolder() (or is inside
// one). The caller (appBridge) tracks the set of picked roots per app and passes
// them here as `roots`; Rust canonicalizes both and rejects any path outside them
// as defense-in-depth. Watching emits a Tauri event the bridge debounces (300ms)
// and forwards to the app's callback.

/** One entry in a listDir() result. */
export type DirEntry = AppDirEntry;

/**
 * List one directory level for a path inside a picked folder. Returns entries
 * with name / isDir / size. Throws if the path is outside the picked roots or
 * the folder can't be read.
 */
export const listDir = async (path: string, roots: string[]): Promise<DirEntry[]> => {
    if (!hasDesktopBridge()) throw new Error('Directory listing requires the desktop app.');
    const result = await appListDir(path, roots);
    return result.entries;
};

/**
 * Search text files under the app's picked roots (native grep, confined to
 * picked folders — no shell, no approval prompt). Returns matches with context
 * lines; `truncated` reports the maxResults cap was hit.
 */
export const searchFiles = async (
    query: string,
    roots: string[],
    opts: AppSearchOptions = {},
): Promise<AppSearchResult> => {
    if (!hasDesktopBridge()) throw new Error('File search requires the desktop app.');
    return appSearch(query, roots, opts);
};

/** A single filesystem change event delivered to a watch() callback. */
export interface WatchEvent {
    type: 'create' | 'modify' | 'delete';
    path: string;
}

/**
 * Watch a path (recursive) inside a picked folder for changes. The callback
 * fires with debounced batches of events (≈300ms) so rapid edits don't spam.
 * Returns an unsubscribe function that stops the watcher and tears down the
 * event listener. Only paths inside `roots` may be watched.
 */
export const watchPath = (
    path: string,
    roots: string[],
    cb: (events: WatchEvent[]) => void,
): (() => void) => {
    if (!hasDesktopBridge()) {
        throw new Error('File watching requires the desktop app.');
    }
    // Unique watcher id so Rust can stop exactly this watcher.
    const id = `watch-${Math.random().toString(36).slice(2)}-${Date.now().toString(36)}`;
    let unlisten: (() => void) | undefined;
    let disposed = false;
    let debounceTimer: ReturnType<typeof setTimeout> | null = null;
    let pending: WatchEvent[] = [];

    void (async () => {
        // Listen for batches from Rust before starting the watcher, so no early
        // events are dropped. The payload is { id, events: [{ type, path }] }.
        unlisten = await listen<{ id: string; events: WatchEvent[] }>('app-watch-event', (e) => {
            if (!e.payload || e.payload.id !== id) return;
            pending = pending.concat(e.payload.events);
            // Debounce: coalesce events within 300ms into one callback. A CLI
            // agent touching many files fires a burst; the app's tree refresh
            // should run once, not per file.
            if (debounceTimer) clearTimeout(debounceTimer);
            debounceTimer = setTimeout(() => {
                const batch = pending;
                pending = [];
                debounceTimer = null;
                if (batch.length > 0) {
                    try {
                        cb(batch);
                    } catch {
                        // an app callback throwing must not break the watch stream
                    }
                }
            }, 300);
        });
        if (disposed) {
            unlisten();
            return;
        }
        await appWatchStart(id, path, roots);
    })();

    return () => {
        disposed = true;
        if (debounceTimer) clearTimeout(debounceTimer);
        if (unlisten) unlisten();
        void appWatchStop(id);
    };
};