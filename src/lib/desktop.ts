import { invoke } from '@tauri-apps/api/core';
import type { FileNode } from '../types';
import { dedupeKey, shouldSuppressDuplicateOpen } from './externalLinks';

export interface DirectoryListing {
    root: string;
    entries: FileNode[];
}

export const hasDesktopBridge = (): boolean =>
    typeof window !== 'undefined' && Boolean((window as unknown as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__);

// The host OS, from the Tauri runtime's platform info (resolved once, cached).
// Used to pick platform-appropriate shell commands for Ollama detect/start,
// port scanning, and system-info probes — the underlying `exec_command` routes
// to `sh -c` on macOS/Linux and `cmd /C` on Windows, so each branch's syntax must
// match its shell. Defaults to 'macos' if the platform call fails or off-desktop.
export type DesktopPlatform = 'macos' | 'windows' | 'linux';
let _platform: DesktopPlatform | null = null;
export const detectPlatform = (): DesktopPlatform => {
    if (_platform) return _platform;
    // Pure UA sniff, kept sync + cached so it's cheap to call from every probe
    // below. macOS MUST be tested first: a bare /win/i also matches "Darwin",
    // which would route every probe down the cmd.exe branch on a Mac.
    const ua = typeof navigator !== 'undefined' ? navigator.userAgent : '';
    const resolved: DesktopPlatform = /mac os|macintosh|darwin/i.test(ua)
        ? 'macos'
        : /windows|win32|win64/i.test(ua)
          ? 'windows'
          : /linux|x11|cros/i.test(ua)
            ? 'linux'
            : 'macos';
    _platform = resolved;
    return resolved;
};

const requireDesktopBridge = () => {
    if (!hasDesktopBridge()) {
        throw new Error('Desktop bridge unavailable. Run the app with `npm run tauri dev` to browse and save local files.');
    }
};

export const listDirectory = async (path?: string | null): Promise<DirectoryListing> => {
    requireDesktopBridge();
    return invoke<DirectoryListing>('list_directory', { path: path ?? null });
};

export const readFile = async (path: string): Promise<string> => {
    requireDesktopBridge();
    return invoke<string>('read_file', { path });
};

// Read a file confined to an EXPLICIT root instead of Rust's managed ProjectRoot.
// Backs ALL the Code agent's reads: the executor pins every call to the
// conversation's project captured at turn start (so a background turn keeps
// working its own project even if the user switches the open folder mid-turn),
// and the read-only "check a sibling/outside project" tools pass a recent-project
// root (see resolveProject in codeTools.ts). Either way `root` is a folder the
// user has themselves opened; Rust independently confines `path` within it.
export const readFileInProject = async (root: string, path: string): Promise<string> => {
    requireDesktopBridge();
    return invoke<string>('read_file_in_project', { root, path });
};

// Recursively read every file under a folder (confined to an explicit project
// root), binary-safe, returning relative path → raw bytes. Backs the Code
// agent's publish_app tool: it gathers an app folder's files so the frontend
// can zip them (lib/aip.ts buildAipBytes) and run the real install pipeline.
// `path` may name a subfolder (e.g. "sticky-notes") or "." for the whole root.
// Returns {} off-desktop so callers fall back to an honest "not available in
// this build" error instead of a broken install.
export interface FolderFileEntry {
    path: string;
    bytesB64: string;
}

export const readProjectFolder = async (root: string, path: string): Promise<Record<string, Uint8Array>> => {
    requireDesktopBridge();
    const entries = await invoke<FolderFileEntry[]>('read_project_folder', { root, path });
    const files: Record<string, Uint8Array> = {};
    for (const entry of entries) {
        const binary = atob(entry.bytesB64);
        const bytes = new Uint8Array(binary.length);
        for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
        files[entry.path] = bytes;
    }
    return files;
};

// A folder's git `origin` remote URL, or null when there is nothing to read
// (not a repo / no origin remote / no git installed — all best-effort). Backs
// the publish pipeline's update-tracking: a folder whose GitHub origin is known
// gets recorded as the installed app's source repo, the same as a Store
// install — which is what makes the host draw its Check-for-updates control.
export const gitRemoteUrl = async (root: string, path: string): Promise<string | null> => {
    requireDesktopBridge();
    return invoke<string | null>('git_remote_url', { root, path });
};

// Write/delete against an EXPLICIT root — same rationale as readFileInProject,
// for the executor's write_file/edit_file and the edit-and-resend rollback. The
// executor only ever passes the conversation's OWN project root here (there is
// deliberately no cross-project write tool).
export const writeFileInProject = async (root: string, path: string, content: string): Promise<void> => {
    requireDesktopBridge();
    await invoke('write_file_in_project', { root, path, content });
};

export const deleteFileInProject = async (root: string, path: string): Promise<void> => {
    requireDesktopBridge();
    await invoke('delete_file_in_project', { root, path });
};

export interface ProjectSearchMatch {
    path: string;
    revision: string;
    lineNumber: number;
    column: number;
    endColumn: number;
    line: string;
    matchedText: string;
}

export interface ProjectSearchResponse {
    matches: ProjectSearchMatch[];
    truncated: boolean;
    filesSearched: number;
}

export interface ProjectSearchOptions {
    matchCase: boolean;
    wholeWord: boolean;
    regex: boolean;
    maxResults?: number;
}

export interface ProjectReplaceFile {
    path: string;
    revision: string;
}

export interface ProjectReplaceResponse {
    replacements: number;
    filesChanged: number;
    skipped: Array<{ path: string; reason: string }>;
}

// IDE project-content search. Unlike app_search this returns EVERY occurrence,
// its Monaco-compatible UTF-16 range, and a content revision for safe replace.
export const codeProjectSearch = async (
    root: string,
    query: string,
    options: ProjectSearchOptions,
): Promise<ProjectSearchResponse> => {
    requireDesktopBridge();
    return invoke<ProjectSearchResponse>('code_project_search', {
        req: { root, query, ...options, maxResults: options.maxResults ?? 1000 },
    });
};

export const codeProjectReplace = async (
    root: string,
    query: string,
    replacement: string,
    options: ProjectSearchOptions,
    files: ProjectReplaceFile[],
): Promise<ProjectReplaceResponse> => {
    requireDesktopBridge();
    return invoke<ProjectReplaceResponse>('code_project_replace', {
        req: { root, query, replacement, ...options, files },
    });
};

// Delete a file OR a directory tree (recursively), confined to an EXPLICIT project
// root — the explicit-root counterpart of `deletePath`, mirroring the other
// `*_in_project` commands. Backs the "Create new project" partial-creation
// recovery: a leftover/partial scaffold of the SAME template is wiped before
// recreating the folder cleanly. Runs against the PARENT as root so it works
// regardless of which project the managed root points at. Idempotent.
export const deletePathInProject = async (root: string, path: string): Promise<void> => {
    requireDesktopBridge();
    await invoke('delete_path_in_project', { root, path });
};

// ── Disk-use visibility (src-tauri/src/storage.rs) ───────────────────────────
// How much disk a folder uses, and the scratch-folder garbage collector. Worktrees and
// `tmp/scratch` hold gigabytes of build output the user never sees; these make it visible
// and expirable. Both are read/clean-only and never follow a symlink.

export interface PathSizeResult {
    path: string;
    /** Bytes on disk (allocated blocks on macOS/Linux, file length on Windows); null = missing or unreadable. */
    bytes: number | null;
    entries: number;
    /** The walk hit its time/entry budget, so `bytes` is a lower bound. */
    truncated: boolean;
}

/** Sizes for several folders in one call (one result per input, in order). Bounded in time. */
export const pathSizes = async (paths: string[]): Promise<PathSizeResult[]> => {
    requireDesktopBridge();
    if (paths.length === 0) return [];
    return invoke<PathSizeResult[]>('path_sizes', { paths });
};

/** One folder's size in bytes, or null when it is missing/unreadable. */
export const pathSize = async (path: string): Promise<number | null> => (await pathSizes([path]))[0]?.bytes ?? null;

export interface ScratchPruneResult {
    /** `<project>/tmp/scratch` exists. */
    exists: boolean;
    dryRun: boolean;
    /** Removed (or, for a dry run, would-be-removed) entries — capped at 50; see `removedCount`. */
    removed: { name: string; bytes: number }[];
    removedCount: number;
    removedBytes: number;
    keptCount: number;
    keptBytes: number;
}

/**
 * Delete the entries of `<root>/tmp/scratch` that nothing has touched for `olderThanDays` (an entry goes
 * only when EVERY file in it is that old). `dryRun` reports without removing. Confined to the project.
 */
export const scratchPrune = async (root: string, olderThanDays: number, dryRun = false): Promise<ScratchPruneResult> => {
    requireDesktopBridge();
    return invoke<ScratchPruneResult>('scratch_prune', { root, olderThanDays, dryRun });
};

export const writeFile = async (path: string, content: string): Promise<void> => {
    requireDesktopBridge();
    await invoke('write_file', { req: { path, content } });
};

// Delete a file (confined to the open project root, like write_file). Backs the
// Code section's edit-and-resend rollback: a file the agent created after the
// edited message is removed again. Idempotent — already-gone is success.
export const deleteFile = async (path: string): Promise<void> => {
    requireDesktopBridge();
    await invoke('delete_file', { path });
};

// Create a directory (and any missing parents), confined to an EXPLICIT project
// root — the explicit-root counterpart of `createDir`, mirroring
// `writeFileInProject`. Used by the Code section's "Create new project" flow:
// `writeFileInProject` canonicalizes its `root` (and thus requires it to already
// exist on disk), so the new <parent>/<folder> directory must be created first
// — with the PARENT as `root` and the folder name as `path` — before files are
// written into it with that folder as root. Idempotent (already-existing is ok).
export const createDirInProject = async (root: string, path: string): Promise<void> => {
    requireDesktopBridge();
    await invoke('create_dir_in_project', { root, path });
};

// Create a directory (and missing parents), confined to the open project root.
// Backs the workspace tree's "New folder" action — same confinement as write_file.
export const createDir = async (path: string): Promise<void> => {
    requireDesktopBridge();
    await invoke('create_dir', { path });
};

// Delete a file OR a directory tree (recursively), confined to the open project
// root. Backs the workspace tree's right-click delete, which may target a folder.
// Refuses the project root itself so a stray click can't wipe the whole project.
// Idempotent — already-gone is success.
export const deletePath = async (path: string): Promise<void> => {
    requireDesktopBridge();
    await invoke('delete_path', { path });
};

// ── App-data persistence (Chat/Kanban/Code content) ─────────────────────────
// Backed by the Rust app_data_* commands, which read/write JSON files in
// ~/Documents/ChatOSS (the OS Documents dir, cross-platform). Distinct from
// read_file/write_file, which are confined to the open project for the Code agent.
// All three no-op (return null/undefined) off-desktop so the browser preview and
// any non-Tauri context never throw — callers fall back to localStorage.

// Absolute path of the ChatOSS content folder (created on demand). null off-desktop.
export const appDataDir = async (): Promise<string | null> => {
    if (!hasDesktopBridge()) return null;
    return invoke<string>('app_data_dir');
};

// Read one content file by bare name (e.g. 'chat.json'). null if it doesn't exist
// yet or there's no desktop bridge.
export const readAppData = async (name: string): Promise<string | null> => {
    if (!hasDesktopBridge()) return null;
    return invoke<string | null>('read_app_data', { name });
};

// Write one content file atomically (Rust does temp-write + rename). `name` may be a
// relative subpath like 'Backups/chat.json' (parent dirs are created). No-op off-desktop.
export const writeAppData = async (name: string, content: string): Promise<void> => {
    if (!hasDesktopBridge()) return;
    await invoke('write_app_data', { name, content });
};

// Delete one content file by relative name. Missing file is success. No-op off-desktop.
export const deleteAppData = async (name: string): Promise<void> => {
    if (!hasDesktopBridge()) return;
    await invoke('delete_app_data', { name });
};

// ── Safety-net persistence (Application Support — never behind a TCC prompt) ──
// A SECOND copy of the content backups, under ~/Library/Application Support/<bundle>.
// Documents access can be revoked by macOS at any reinstall (ad-hoc-signed bundles get
// a fresh TCC identity per build), which took the Documents backups offline exactly
// when the startup reconcile needed them. These never prompt, so recovery always works.

export const readSafeData = async (name: string): Promise<string | null> => {
    if (!hasDesktopBridge()) return null;
    return invoke<string | null>('read_safe_data', { name });
};

export const writeSafeData = async (name: string, content: string): Promise<void> => {
    if (!hasDesktopBridge()) return;
    await invoke('write_safe_data', { name, content });
};

// ── SQLite content store (src-tauri/src/db.rs) ───────────────────────────────
// The durable authority for all conversation content. Rows are (domain, id) with
// a full-JSON `data` column and a derived `meta` column (item minus `messages`,
// plus messageCount) so sidebar lists never load transcripts. See lib/db.ts for
// the domain names, preload cache, and dirty-diff savers built on these.

export const dbList = async (domain: string): Promise<string[]> => {
    requireDesktopBridge();
    return invoke<string[]>('db_list', { domain });
};

export const dbGet = async (domain: string, id: string): Promise<string | null> => {
    requireDesktopBridge();
    return invoke<string | null>('db_get', { domain, id });
};

// The newest few messages of a conversation as `{total, startSeq, messages}` JSON —
// the instant first paint of a long chat. DISPLAY ONLY (db_get_tail in db.rs): it is
// never what a request is built from or what gets persisted. null when the row is
// missing. Parse it with lib/tailPreview.ts.
export const dbGetTail = async (domain: string, id: string, maxMessages: number, maxBytes: number): Promise<string | null> => {
    requireDesktopBridge();
    return invoke<string | null>('db_get_tail', { domain, id, maxMessages, maxBytes });
};

export const dbGetAll = async (domain: string): Promise<string[]> => {
    requireDesktopBridge();
    return invoke<string[]>('db_get_all', { domain });
};

export const dbUpsert = async (domain: string, id: string, data: string): Promise<void> => {
    requireDesktopBridge();
    await invoke('db_upsert', { domain, id, data });
};

// The incremental streaming write (RC-1): `item` is the conversation WITHOUT
// its messages; `messages` are ONLY the changed rows ({seq, role, content});
// `total` is the new message count. A streamed token writes one small row
// instead of re-serializing the whole conversation.
export const dbUpsertMessages = async (
    domain: string,
    id: string,
    item: string,
    messages: Array<{ seq: number; role: string; content: string }>,
    total: number,
): Promise<void> => {
    requireDesktopBridge();
    await invoke('db_upsert_messages', { domain, id, item, messages, total });
};

// Checkpoint the WAL into the main db file (TRUNCATE zeroes the -wal file) —
// called by the quit handshake and periodically, so the WAL can never sit
// uncheckpointed after a clean quit (RC-4).
export const dbCheckpoint = async (): Promise<void> => {
    requireDesktopBridge();
    await invoke('db_checkpoint');
};

// Run a consistent backup via VACUUM INTO (one self-contained file, no -wal
// dependency) and rotate to the newest 14. Returns the backup path (RC-5).
export const dbBackup = async (): Promise<string> => {
    requireDesktopBridge();
    return invoke<string>('db_backup');
};

// The newest backup's mtime (ms epoch), or null when none exists — the
// Settings "last backup" line (RC-5).
export const dbLastBackup = async (): Promise<number | null> => {
    requireDesktopBridge();
    return invoke<number | null>('db_last_backup');
};

// ── App bundles on disk (RC-7) ────────────────────────────────────────────────
// Installed .aip apps' source files live under
// <app-data-dir>/app-bundles/<app-id>/<version>/ on disk; the external_apps
// row stores only a bundleVersion pointer. `files` is path → base64.

export interface BundleFileEntry {
    path: string;
    content_b64: string;
}

export const appBundleWrite = async (appId: string, version: string, files: Record<string, string>): Promise<void> => {
    requireDesktopBridge();
    const entries: BundleFileEntry[] = Object.entries(files).map(([path, content_b64]) => ({ path, content_b64 }));
    await invoke('app_bundle_write', { appId, version, files: entries });
};

export const appBundleRead = async (appId: string, version: string): Promise<Record<string, string>> => {
    requireDesktopBridge();
    const entries = await invoke<BundleFileEntry[]>('app_bundle_read', { appId, version });
    const out: Record<string, string> = {};
    for (const entry of entries) out[entry.path] = entry.content_b64;
    return out;
};

export const appBundleDelete = async (appId: string, version: string): Promise<void> => {
    requireDesktopBridge();
    await invoke('app_bundle_delete', { appId, version });
};

// Merge sidebar-level fields into a row WITHOUT touching its messages — safe for
// rename/pin/folder edits on conversations whose messages aren't loaded.
export const dbPatchMeta = async (domain: string, id: string, patch: string): Promise<void> => {
    requireDesktopBridge();
    await invoke('db_patch_meta', { domain, id, patch });
};

export const dbDelete = async (domain: string, id: string): Promise<void> => {
    requireDesktopBridge();
    await invoke('db_delete', { domain, id });
};

export const dbBulkUpsert = async (domain: string, items: Array<{ id: string; data: string }>): Promise<void> => {
    requireDesktopBridge();
    await invoke('db_bulk_upsert', { domain, items });
};

// Substring search over full item JSON (ASCII case-insensitive) — backs the Chat
// sidebar's content search over conversations that aren't loaded into memory.
export const dbSearch = async (domain: string, query: string): Promise<string[]> => {
    requireDesktopBridge();
    return invoke<string[]>('db_search', { domain, query });
};

export const dbGetFlag = async (key: string): Promise<string | null> => {
    requireDesktopBridge();
    return invoke<string | null>('db_get_flag', { key });
};

export const dbSetFlag = async (key: string, value: string): Promise<void> => {
    requireDesktopBridge();
    await invoke('db_set_flag', { key, value });
};

// Atomically CLAIM a kv flag across all windows: returns true iff this call
// created the row (the caller won the claim), false if it already existed.
// Backs the Auto + background-task schedulers' cross-window run dedupe — N
// open windows all firing the SAME scheduled occurrence race for one claim
// key, and exactly one wins (the Rust side runs the INSERT … ON CONFLICT DO
// NOTHING under the db Mutex, so the race is serialized). Off-desktop (browser
// preview — a single window) there is no shared store, so a claim always
// succeeds: there is no other window to lose to.
export const dbClaimFlag = async (key: string, value: string): Promise<boolean> => {
    if (!hasDesktopBridge()) return true;
    return invoke<boolean>('db_claim_flag', { key, value });
};

// Delete a kv row (idempotent — a missing key is success). Backs the
// cross-session sub-agent in-flight registry's clear-on-settle.
export const dbDeleteFlag = async (key: string): Promise<void> => {
    requireDesktopBridge();
    await invoke('db_delete_flag', { key });
};

// ── Picked-roots persistence for .aip apps (headless file access) ────────────
// Persist/restore the folders a .aip app picked via files.pickFolder(), per
// app id, under the host's kv table. A headless background session boots with a
// FRESH bridge (no in-memory pickedRoots set), so without this it can't touch
// the folders the user already picked — even though the user already consented
// via a native dialog in a prior visible run. The bridge (appBridge.ts) seeds
// pickedRoots from loadPickedRoots on build + lazily on first files access, and
// fires savePickedRoots after every successful pickFolder. These keys are
// HOST-written only; an app can never add roots headless (pickFolder is
// window-only), so restoring them is consent-preserving. See the Rust pair
// save_picked_roots / load_picked_roots in src-tauri/src/db.rs.
export const savePickedRoots = async (appId: string, roots: string[]): Promise<void> => {
    requireDesktopBridge();
    await invoke('save_picked_roots', { appId, roots });
};

export const loadPickedRoots = async (appId: string): Promise<string[]> => {
    requireDesktopBridge();
    return invoke<string[]>('load_picked_roots', { appId });
};

// Tell Rust the "app-will-quit" flush finished, so the quit handshake can stop waiting
// and let the process exit. See the CloseRequested/ExitRequested handlers in main.rs.
export const notifyQuitFlushDone = async (): Promise<void> => {
    if (!hasDesktopBridge()) return;
    await invoke('quit_flush_done');
};

// Write/read a content bundle at a user-chosen absolute path (from the native save/open
// dialog) for File → Export / Import ChatOSS Data. Intentionally UNCONFINED (the user just
// picked the path) — see export_data/import_data in main.rs.
export const exportData = async (path: string, content: string): Promise<void> => {
    requireDesktopBridge();
    await invoke('export_data', { path, content });
};

export const importData = async (path: string): Promise<string> => {
    requireDesktopBridge();
    return invoke<string>('import_data', { path });
};

// Binary siblings of exportData/importData, base64-framed so raw bytes (.aip
// zip archives, generated PDFs/DOCX, images) survive the JSON invoke boundary.
export const exportDataB64 = async (path: string, contentB64: string): Promise<void> => {
    requireDesktopBridge();
    await invoke('export_data_b64', { path, contentB64 });
};

export const importDataB64 = async (path: string): Promise<string> => {
    requireDesktopBridge();
    return invoke<string>('import_data_b64', { path });
};

// Download a URL to base64 bytes through Rust (browser fetch is CORS-blocked
// for GitHub release assets — see download_url in main.rs). Scoped in Rust to
// GitHub hosts and capped at 25 MB. Backs the .aip update/install download in
// the Library Updates section + the Store's Install button.
// NOTE: the Rust command takes a DownloadUrlReq struct, so Tauri expects the
// argument under the key `req` (the parameter name), NOT `url` directly.
export const downloadUrlB64 = async (url: string): Promise<string> => {
    requireDesktopBridge();
    const resp = await invoke<{ bytesB64: string; bytes: number }>('download_url', { req: { url } });
    return resp.bytesB64;
};

// Tell the Rust side which folder is the allowed root for read_file/write_file.
// Defense-in-depth: the backend canonicalizes this and rejects any read/write that
// resolves outside it (../ traversal, symlink escapes). Pass null to lock access
// down when no project is open. No-op (and never throws) without the bridge.
export const setProjectRoot = async (path: string | null): Promise<void> => {
    if (!hasDesktopBridge()) return;
    await invoke('set_project_root', { path: path ?? null });
};

// ── Git branch support for the Code section ──────────────────────────────────
// All four commands run git in the open project root (ProjectRoot managed state),
// so they take no cwd argument. Errors arrive as tagged strings (see classifyGitError).
export interface BranchInfo {
    current: string | null;
    detached: boolean;
    branches: string[];
}

export const gitListBranches = async (root?: string | null): Promise<BranchInfo> => {
    requireDesktopBridge();
    return invoke<BranchInfo>('git_list_branches', { root: root ?? null });
};

// ── Working-tree status (the Code app's IDE view) ────────────────────────────
// The Explorer's M/A/D/U/? letters and the Changes tab both read this. Paths
// are repo-relative and forward-slashed (git's spelling); join them to the
// working root with pathJoin for display, never with string concatenation.
export interface GitStatusEntry {
    path: string;
    /** Staged status letter, ' ' when none. */
    index: string;
    /** Working-tree status letter, ' ' when none ('?' for untracked). */
    worktree: string;
    conflicted: boolean;
    untracked: boolean;
    /** Rename/copy source, when this entry is an R/C. */
    originalPath: string | null;
}

/** Not a repo ⇒ `isRepo: false` with no entries (a plain folder is a normal thing to open in Code). */
export const gitStatus = async (root?: string | null): Promise<GitStatusResponse> => {
    requireDesktopBridge();
    return invoke<GitStatusResponse>('git_status', { root: root ?? null });
};

export interface GitStatusResponse {
    isRepo: boolean;
    entries: GitStatusEntry[];
}

/** The HEAD version of a repo-relative file, or null when it is not in HEAD. */
export const gitFileHead = async (path: string, root?: string | null): Promise<string | null> => {
    requireDesktopBridge();
    return invoke<string | null>('git_file_head', { path, root: root ?? null });
};

/** Stage the given repo-relative paths (git add). */
export const gitStage = async (paths: string[], root?: string | null): Promise<void> => {
    requireDesktopBridge();
    await invoke('git_stage', { root: root ?? null, paths });
};

/** Unstage the given repo-relative paths (git reset HEAD / rm --cached). */
export const gitUnstage = async (paths: string[], root?: string | null): Promise<void> => {
    requireDesktopBridge();
    await invoke('git_unstage', { root: root ?? null, paths });
};

export interface GitGraphCommit {
    hash: string;
    shortHash: string;
    author: string;
    email: string;
    date: string;
    subject: string;
    refs: string[];
}

/** Recent first-class git history for Source Control's Graph section. */
export const gitGraph = async (root?: string | null, limit = 30): Promise<GitGraphCommit[]> => {
    requireDesktopBridge();
    return invoke<GitGraphCommit[]>('git_graph', { root: root ?? null, limit });
};

/** Discard one tracked file's UNSTAGED worktree edits, preserving its index. */
export const gitDiscard = async (path: string, root?: string | null): Promise<void> => {
    requireDesktopBridge();
    await invoke('git_discard', { path, root: root ?? null });
};

/** Commit the currently staged changes. Returns git's summary line. */
export const gitCommit = async (message: string, root?: string | null): Promise<string> => {
    requireDesktopBridge();
    return invoke<string>('git_commit', { root: root ?? null, message });
};

export type GitConflictResolution = 'current' | 'incoming' | 'both';

/** Resolve one conflicted file and stage it. Returns the resolved text. */
export const gitResolveConflict = async (
    path: string,
    resolution: GitConflictResolution,
    root?: string | null,
): Promise<string> => {
    requireDesktopBridge();
    return invoke<string>('git_resolve_conflict', { root: root ?? null, path, resolution });
};

export const gitCheckoutBranch = async (name: string, root?: string | null): Promise<void> => {
    requireDesktopBridge();
    await invoke('git_checkout_branch', { req: { name, checkout: false }, root: root ?? null });
};

export const gitCreateBranch = async (name: string, checkout = true, root?: string | null): Promise<void> => {
    requireDesktopBridge();
    await invoke('git_create_branch', { req: { name, checkout }, root: root ?? null });
};

// ── Git worktrees (one per Code/Create chat) ────────────────────────────────
// A chat that opts in to isolation gets its own worktree: a separate working
// directory that shares the project's object store, so two agents can be on
// different branches of the same project simultaneously without touching each
// other's files. Commands run git in the open project root (ProjectRoot), so
// they take no cwd argument. Worktree folders are created OUTSIDE the project
// (a sibling "<project>-worktrees" folder) so they never pollute the tree the
// agent searches/lists. Errors arrive as tagged strings (see classifyGitError).

export interface WorktreeInfo {
    /** Absolute path of the worktree working directory. */
    path: string;
    /** Branch checked out there (short name), or null when detached. */
    branch: string | null;
    /** True for the repository's main working directory (the project itself). */
    isMain: boolean;
    /**
     * Folder mtime in ms since epoch, from Rust fs metadata (cross-platform —
     * never probe this with a `stat` shell command, which is macOS-only
     * syntax). Absent when the folder is missing/unreadable.
     */
    mtimeMs?: number | null;
}

export const gitListWorktrees = async (root?: string | null): Promise<WorktreeInfo[]> => {
    requireDesktopBridge();
    return invoke<WorktreeInfo[]>('git_worktree_list', { root: root ?? null });
};

// Create a worktree for `branch` and return its path. When the branch doesn't
// exist yet it's created from `startPoint` (default HEAD). When it already
// exists, pass reuseBranch=true to check that branch out in the new worktree
// (otherwise the call fails with BRANCH_EXISTS).
export const gitWorktreeAdd = async (opts: {
    branch: string;
    startPoint?: string;
    reuseBranch?: boolean;
    /** Explicit folder name for the worktree directory; decouples the on-disk
     * folder (and user-visible name) from the git branch. */
    folder?: string;
    /** Hide `.chatoss/` through `.git/info/exclude` only — never edit the tracked `.gitignore`
     *  (PR Review: a review must not leave a modified file in the user's own checkout). */
    excludeOnly?: boolean;
    root?: string | null;
}): Promise<WorktreeInfo> => {
    requireDesktopBridge();
    return invoke<WorktreeInfo>('git_worktree_add', {
        req: {
            branch: opts.branch,
            startPoint: opts.startPoint ?? null,
            reuseBranch: opts.reuseBranch ?? false,
            folder: opts.folder ?? null,
            excludeOnly: opts.excludeOnly ?? false,
        },
        root: opts.root ?? null,
    });
};

// Remove a worktree by path. Refuses the project's main working tree and,
// unless force, a dirty/unmerged worktree (DIRTY_WORKTREE tagged error).
export const gitWorktreeRemove = async (path: string, force = false, root?: string | null): Promise<void> => {
    requireDesktopBridge();
    await invoke('git_worktree_remove', { req: { path, force }, root: root ?? null });
};

// Commit any uncommitted changes in a worktree onto its checked-out branch, so
// the work survives a subsequent `git worktree remove` + merge. This is the
// "commit before merge" safeguard: a merge flow MUST call this before
// gitWorktreeRemove, otherwise force-removing a dirty worktree silently
// destroys the agent's uncommitted edits. Returns committed=false when the
// worktree was already clean. Runs git in the worktree directory, not the main
// root, so it captures exactly that worktree's working-tree state.
export interface WorktreeCommitResult {
    committed: boolean;
    message: string;
}

export const gitWorktreeCommit = async (
    path: string,
    message?: string,
    root?: string | null,
): Promise<WorktreeCommitResult> => {
    requireDesktopBridge();
    return invoke<WorktreeCommitResult>('git_worktree_commit', {
        path,
        message: message ?? null,
        root: root ?? null,
    });
};

// Merge a worktree's branch into the parent branch in the main checkout. The
// Rust command handles a DIRTY DESTINATION gracefully: if the main checkout has
// uncommitted edits to files the merge would overwrite, it stashes just those
// overlapping files, merges, then pops the stash back — so the user's in-progress
// work is preserved instead of aborting with a raw "local changes would be
// overwritten by merge" error. Returns ok=true on a clean merge (with the stashed
// work restored). On a conflict, ok is false and `conflicts` lists the files;
// `conflictKind` is `"merge"` (the `git merge` conflicted — repo is in a merging
// state) or `"stash_pop"` (the merge committed but restoring the stashed work
// conflicted — resolve + a normal commit). `stashedFiles` lists the destination
// files that were stashed; `stashPending` is true when a stash still exists to
// pop after a `"merge"` conflict is resolved by a Merge agent.
export interface MergeResult {
    ok: boolean;
    /** Conflicted file paths (empty when ok=true). */
    conflicts: string[];
    /** "merge" or "stash_pop" when ok=false, else null/undefined. (Rust sends snake_case.) */
    conflictKind?: string | null;
    /** Destination files stashed out before the merge (empty if none). */
    stashedFiles?: string[];
    /** True when a stash still exists to pop after a "merge" conflict is resolved. */
    stashPending?: boolean;
}

export const gitMergeBranch = async (branch: string, intoBranch: string, root?: string | null): Promise<MergeResult> => {
    requireDesktopBridge();
    return invoke<MergeResult>('git_merge_branch', { branch, intoBranch, root: root ?? null });
};

// Delete a branch ref (after the worktree folder is removed). Refuses to delete
// the currently checked-out branch.
export const gitDeleteBranch = async (branch: string, root?: string | null): Promise<void> => {
    requireDesktopBridge();
    await invoke('git_delete_branch', { branch, root: root ?? null });
};

// User-facing name of the OS file browser, for "Open in …" labels — Windows
// users should never be told to look in "Finder".
export const fileManagerName = (): string => {
    const platform = detectPlatform();
    return platform === 'windows' ? 'Explorer' : platform === 'linux' ? 'file manager' : 'Finder';
};

// Reveal a folder in Finder (macOS) / Explorer (Windows) / the file manager
// (Linux) — the Rust command branches per-OS. More reliable than the Tauri
// shell `open` plugin for raw directory paths.
export const revealInFinder = async (path: string): Promise<void> => {
    requireDesktopBridge();
    await invoke('reveal_in_finder', { path });
};

// A git command Err is rejected as its tagged string ("DIRTY_TREE: …"). Split the
// tag from the message so the UI can branch on `kind` without sniffing git text.
export interface GitErrorInfo {
    kind: string;
    message: string;
}

export const classifyGitError = (err: unknown): GitErrorInfo => {
    const raw = err instanceof Error ? err.message : String(err);
    const match = raw.match(/^([A-Z_]+):\s*([\s\S]*)$/);
    if (match) return { kind: match[1], message: match[2].trim() || match[1] };
    return { kind: 'GIT_ERROR', message: raw };
};

interface ExecResult {
    stdout: string;
    stderr: string;
    exit_code: number;
    /**
     * True when the command was killed at the caller's `timeoutMs` deadline.
     * Rust kills the command's whole process group and reports exit_code -1
     * then. Optional so the older structural seams (web/remix/resume test
     * fakes) stay valid; the live bridge always sets it.
     */
    timed_out?: boolean;
}

/**
 * Run a shell command and capture its output.
 *
 * `timeoutMs` is an optional HARD deadline. Pass it whenever a wedged child
 * would otherwise hang the CALLER: the search tool does, because a `grep -r`
 * sweep blocks indefinitely on a non-regular file (a FIFO) in the tree — and
 * before this bound the tool call never resolved at all (no timeout, no
 * error, the whole turn silently dead). On expiry Rust SIGKILLs the command's
 * whole process group and the result arrives with `timed_out: true`. Omit it
 * and nothing changes for the caller (the original unbounded `.output()`).
 */
export const execCommand = async (
    command: string,
    cwd?: string | null,
    timeoutMs?: number | null,
): Promise<ExecResult> => {
    requireDesktopBridge();
    return invoke<ExecResult>('exec_command', {
        req: { command, cwd: cwd ?? null, timeout_ms: timeoutMs ?? null },
    });
};

// ── The Code agent's raw HTTP request tool (`agent_http_request`) ────────────
// Built-in engine only (never .aip app code): the agent issues a real HTTP
// request and reads the real response so provider/API failures can be
// REPRODUCED rather than guessed at from error strings (see lib/agentHttp.ts).
// The Rust side carries the SSRF guard (public IPs only, pinned connection, no
// redirects); the approval card in the handler is the gate.
export interface AgentHttpResponse {
    status: number;
    headers: Record<string, string>;
    body: string;
}

export const agentHttpRequest = async (req: {
    url: string;
    method?: string | null;
    headers?: Record<string, string> | null;
    body?: string | null;
}): Promise<AgentHttpResponse> => {
    requireDesktopBridge();
    return invoke<AgentHttpResponse>('agent_http_request', {
        req: {
            url: req.url,
            method: req.method ?? null,
            headers: req.headers ?? null,
            body: req.body ?? null,
        },
    });
};

// List the open project's files as paths for the Code composer's "@" file picker.
// Prefer `git ls-files` (tracked + untracked-but-not-ignored — fast, respects
// .gitignore, repo-relative paths); fall back to a bounded recursive directory walk
// for non-git folders (the Rust side already skips .git/node_modules/dist/etc.).
// Returns [] off-desktop or with no project open. Paths read back fine via readFile
// whether relative (git) or absolute (walk) — confine_to_root accepts both.
export const listProjectFiles = async (root: string | null, limit = 5000): Promise<string[]> => {
    if (!root || !hasDesktopBridge()) return [];
    try {
        const result = await execCommand('git ls-files --cached --others --exclude-standard', root);
        if (result.exit_code === 0) {
            const files = result.stdout.split('\n').map((line) => line.trim()).filter(Boolean);
            if (files.length > 0) return files.slice(0, limit);
        }
    } catch {
        // not a git repo, or git missing — fall back to a directory walk
    }
    return walkProjectFiles(root, limit);
};

// Recursive directory walk used when the project isn't a git repo. Paths are made
// relative to the project root (stripping the canonical root the listing reports),
// so they display and read the same way the git paths do. Depth- and count-bounded.
const walkProjectFiles = async (root: string, limit: number): Promise<string[]> => {
    const out: string[] = [];
    let base: string | null = null;
    const visit = async (dir: string, depth: number): Promise<void> => {
        if (out.length >= limit || depth > 12) return;
        let listing: DirectoryListing;
        try {
            listing = await listDirectory(dir);
        } catch {
            return;
        }
        if (base === null) base = listing.root;
        for (const entry of listing.entries) {
            if (out.length >= limit) return;
            if (entry.isDirectory) {
                await visit(entry.path, depth + 1);
            } else {
                const rel =
                    base && entry.path.startsWith(base) ? entry.path.slice(base.length).replace(/^\//, '') : entry.path;
                out.push(rel);
            }
        }
    };
    await visit(root, 0);
    return out;
};

// Detect whether the Ollama binary or app is present. GUI apps launch with a
// minimal PATH, so we check the common install locations explicitly. The probe
// is platform-specific: macOS checks Homebrew + /Applications/Ollama.app, Linux
// checks /usr/local/bin + /usr/bin, and Windows checks Program Files + the
// LOCALAPPDATA install (Ollama installs to %LOCALAPPDATA%\Programs\Ollama by
// default). exec_command routes to `sh -c` on macOS/Linux and `cmd /C` on
// Windows, so each branch's syntax matches its shell.
//
// macOS/Linux use `[ -x … ]` / `[ -d … ]` rather than `ls`: `ls` happily lists
// a DANGLING symlink (e.g. /usr/local/bin/ollama left behind by an uninstall),
// which would keep the app stuck on "Start Ollama" forever — `-x` follows the
// link and fails when the real binary is gone.
export const detectOllamaInstalled = async (): Promise<boolean> => {
    if (!hasDesktopBridge()) return false;
    try {
        const platform = detectPlatform();
        const cmd =
            platform === 'windows'
                ? // Windows: where (built-in) + check the default install + Program Files.
                  'where ollama 2>nul || dir /b "%LOCALAPPDATA%\\Programs\\Ollama\\ollama.exe" 2>nul || dir /b "%ProgramFiles%\\Ollama\\ollama.exe" 2>nul || dir /b "%ProgramFiles(x86)%\\Ollama\\ollama.exe" 2>nul'
                : // macOS/Linux: command -v + the common install locations + the macOS app.
                  'command -v ollama >/dev/null 2>&1 || [ -x /usr/local/bin/ollama ] || [ -x /opt/homebrew/bin/ollama ] || [ -x /usr/bin/ollama ] || [ -d /Applications/Ollama.app ]';
        const result = await execCommand(cmd);
        return result.exit_code === 0;
    } catch {
        return false;
    }
};

// Find the TCP ports that Ollama processes are listening on, so we can discover
// the real server port even if the configured URL is wrong. Returns [] off-desktop.
// (Model "runner" subprocesses also listen on ephemeral ports; callers should
// verify each port actually answers the Ollama API before trusting it.)
// macOS/Linux use `lsof`; Windows uses `netstat` + `tasklist` (lsof isn't
// available). NOTE: `netstat -ano` prints a numeric PID, NOT a process name,
// so filtering its output with `findstr /i ollama` matches nothing — we instead
// join netstat rows to `tasklist` output by PID to identify Ollama listeners.
export const detectOllamaPorts = async (): Promise<number[]> => {
    if (!hasDesktopBridge()) return [];
    try {
        const platform = detectPlatform();
        if (platform === 'windows') {
            // Step 1: enumerate listening TCP ports and the owning PID.
            // netstat -ano rows:  TCP  0.0.0.0:11434  0.0.0.0:0  LISTENING  4567
            // The state word is LOCALIZED (ABHÖREN, ESCUCHAR, À L'ÉCOUTE, …) so
            // never filter or match on "LISTENING" — a listener is identified
            // by its locale-independent foreign address: 0.0.0.0:0 / [::]:0.
            const net = await execCommand('netstat -ano -p tcp');
            const portToPid = new Map<number, number>();
            let m: RegExpExecArray | null;
            const rowRe = /^\s*TCP\s+\S+:(\d+)\s+(?:0\.0\.0\.0:0|\[::\]:0)\s+\S+\s+(\d+)\s*$/gim;
            while ((m = rowRe.exec(net.stdout)) !== null) {
                const port = Number.parseInt(m[1], 10);
                const pid = Number.parseInt(m[2], 10);
                if (Number.isFinite(port) && Number.isFinite(pid)) portToPid.set(port, pid);
            }
            if (portToPid.size === 0) return [];

            // Step 2: map PID -> image name via tasklist, keep only Ollama PIDs.
            // tasklist /FO CSV /NH rows:  "4567","ollama.exe","..."
            const procs = await execCommand('tasklist /FO CSV /NH');
            const ollamaPids = new Set<number>();
            const procRe = /^"(\d+)","([^"]+)"/gim;
            let pm: RegExpExecArray | null;
            while ((pm = procRe.exec(procs.stdout)) !== null) {
                const image = pm[2].toLowerCase();
                if (image === 'ollama.exe' || image === 'ollama runner.exe' || image === 'ollama_llama_server.exe') {
                    const pid = Number.parseInt(pm[1], 10);
                    if (Number.isFinite(pid)) ollamaPids.add(pid);
                }
            }

            const ports = new Set<number>();
            for (const [port, pid] of portToPid) {
                if (ollamaPids.has(pid)) ports.add(port);
            }
            return [...ports];
        }

        // macOS/Linux: lsof prints the process name, so a grep suffices.
        const result = await execCommand(
            "lsof -nP -iTCP -sTCP:LISTEN 2>/dev/null | grep -i ollama || true",
        );
        const ports = new Set<number>();
        const pattern = /:(\d+)\s*\(LISTEN\)/g;
        let match: RegExpExecArray | null;
        while ((match = pattern.exec(result.stdout)) !== null) {
            const port = Number.parseInt(match[1], 10);
            if (Number.isFinite(port)) ports.add(port);
        }
        return [...ports];
    } catch {
        return [];
    }
};

// Launch Ollama. macOS: the official app starts the server (and menu-bar icon)
// when opened; fall back to the CLI for Homebrew installs. Windows/Linux: the
// CLI `ollama serve` is the primary path. We start it detached so the call
// returns immediately. Returns TRUE when a start was actually attempted (the
// app/binary exists), FALSE when Ollama isn't installed at all — the caller
// skips its bind-poll and goes straight to the status check (→ the "Install
// Ollama" screen) instead of silently waiting 12s for a server that can't start.
export const startOllama = async (): Promise<boolean> => {
    const platform = detectPlatform();
    if (platform === 'windows') {
        // A long-lived server must NOT be started through execCommand: the Rust
        // side captures output with `.output()`, which waits for stdout EOF, so
        // `ollama serve` (whose stdout never closes) hangs that promise forever
        // — even via `start /B`, whose child inherits the captured handles.
        // spawn_detached launches with null stdio + CREATE_NO_WINDOW and
        // returns immediately. GUI apps also start with a minimal PATH that
        // often lacks the per-user entry the Ollama installer adds, so try the
        // known install locations (Rust expands the %VAR% tokens) before
        // falling back to PATH.
        const candidates = [
            '%LOCALAPPDATA%\\Programs\\Ollama\\ollama.exe',
            '%ProgramFiles%\\Ollama\\ollama.exe',
            '%ProgramFiles(x86)%\\Ollama\\ollama.exe',
            'ollama',
        ];
        for (const program of candidates) {
            try {
                await invoke('spawn_detached', { program, args: ['serve'] });
                return true;
            } catch {
                // This candidate isn't installed — try the next location.
            }
        }
        return false;
    }
    // macOS/Linux: check the binary/app EXISTS before starting it. The old
    // `(cmd &) || (cmd &) || …` chain was dead code — a backgrounded subshell
    // exits 0 immediately even when the command inside it doesn't exist, so
    // the fallbacks never ran. `[ -x … ]` / `[ -d … ]` gate each candidate and
    // `exit 1` at the end makes the whole probe report "not installed".
    const cmd =
        platform === 'linux'
            ? 'if command -v ollama >/dev/null 2>&1; then (ollama serve >/dev/null 2>&1 &); elif [ -x /usr/local/bin/ollama ]; then (/usr/local/bin/ollama serve >/dev/null 2>&1 &); elif [ -x /usr/bin/ollama ]; then (/usr/bin/ollama serve >/dev/null 2>&1 &); else exit 1; fi'
            : // macOS: the .app first (it also starts the menu-bar icon), then
              // the Homebrew CLI locations, then PATH.
              'if [ -d /Applications/Ollama.app ]; then open -a Ollama; elif [ -x /usr/local/bin/ollama ]; then (/usr/local/bin/ollama serve >/dev/null 2>&1 &); elif [ -x /opt/homebrew/bin/ollama ]; then (/opt/homebrew/bin/ollama serve >/dev/null 2>&1 &); elif command -v ollama >/dev/null 2>&1; then (ollama serve >/dev/null 2>&1 &); else exit 1; fi';
    const result = await execCommand(cmd);
    return result.exit_code === 0;
};

export interface SystemInfo {
    ramBytes: number;
    diskFreeBytes: number;
}

// Read total RAM and free disk space (on the home volume, where Ollama stores
// models) so we can suggest an appropriately-sized model. Cross-platform:
// macOS uses `sysctl hw.memsize` + `df`; Linux uses `/proc/meminfo` + `df`;
// Windows uses `wmic` (RAM) + `dir`/`fsutil` (disk). Returns null off-desktop
// or if the probes fail — the model suggestion silently falls back to a default.
export const getSystemInfo = async (): Promise<SystemInfo | null> => {
    if (!hasDesktopBridge()) return null;
    try {
        const platform = detectPlatform();
        if (platform === 'windows') {
            // WMIC is REMOVED on Windows 11 24H2+, and `dir`'s "bytes free"
            // summary is localized — both old probes returned 0 off en-US.
            // One PowerShell call (always present, locale-independent digits)
            // returns "<ramBytes>|<diskFreeBytes>".
            const out = await execCommand(
                'powershell -NoProfile -NonInteractive -Command "$ram=(Get-CimInstance Win32_ComputerSystem).TotalPhysicalMemory; $free=[System.IO.DriveInfo]::new($env:USERPROFILE).AvailableFreeSpace; Write-Output ($ram.ToString() + \'|\' + $free.ToString())"',
            );
            const [ramPart, freePart] = out.stdout.trim().split('|');
            const ramBytes = Number.parseInt(ramPart ?? '', 10) || 0;
            const diskFreeBytes = Number.parseFloat(freePart ?? '') || 0;

            if (!ramBytes && !diskFreeBytes) return null;
            return { ramBytes, diskFreeBytes };
        }

        // macOS / Linux
        const ramCmd =
            platform === 'linux'
                ? // /proc/meminfo MemTotal is in kB.
                  "grep MemTotal /proc/meminfo"
                : 'sysctl -n hw.memsize';
        const ramOut = await execCommand(ramCmd);
        let ramBytes = 0;
        if (platform === 'linux') {
            const m = ramOut.stdout.match(/MemTotal:\s*(\d+)\s*kB/i);
            ramBytes = m ? Number.parseInt(m[1], 10) * 1024 || 0 : 0;
        } else {
            ramBytes = Number.parseInt(ramOut.stdout.trim(), 10) || 0;
        }

        // `df -k -P` keeps each filesystem on one line; the data row's 4th column
        // is the available space in 1K blocks.
        const dfOut = await execCommand('df -k -P "$HOME"');
        const dataRow = dfOut.stdout.trim().split('\n')[1] ?? '';
        const availKb = Number.parseInt(dataRow.trim().split(/\s+/)[3] ?? '', 10) || 0;
        const diskFreeBytes = availKb * 1024;

        if (!ramBytes && !diskFreeBytes) return null;
        return { ramBytes, diskFreeBytes };
    } catch {
        return null;
    }
};

// The page-level link guard (lib/externalLinks.ts, installed by main.tsx) opens a clicked link FIRST, in the capture
// phase; a markdown renderer's own onClick then asks for the same URL a moment later. One browser tab, not two.
const recentExternalOpens = new Map<string, number>();

/** Open `url` in the user's DEFAULT browser (or mail client) — never inside ChatOSS. */
export const openExternal = async (url: string): Promise<void> => {
    if (shouldSuppressDuplicateOpen(recentExternalOpens, dedupeKey(url), Date.now())) return;
    if (!hasDesktopBridge()) {
        // Browser preview only: the link guard is never installed here (it needs the desktop bridge), so this
        // is the real window.open, not the guard's — no recursion.
        window.open(url, '_blank', 'noopener');
        return;
    }
    const { open } = await import('@tauri-apps/plugin-shell');
    await open(url);
};

// ── .aip app file API: listDir + watch ──────────────────────────────────────
// Wrappers for the app_list_dir / app_watch_start / app_watch_stop Rust commands
// (see main.rs). `roots` is the set of folders the app picked via pickFolder();
// Rust canonicalizes both `path` and each root and rejects any path outside them
// (defense-in-depth — the JS bridge checks first). Watching emits a Tauri event
// (`app-watch-event`) the JS bridge listens for and forwards to the app callback.

export interface AppDirEntry {
    name: string;
    isDir: boolean;
    size: number;
}

export interface AppDirListing {
    path: string;
    entries: AppDirEntry[];
}

/** List one directory level for an app, confined to the app's picked roots. */
export const appListDir = async (path: string, roots: string[]): Promise<AppDirListing> => {
    requireDesktopBridge();
    return invoke<AppDirListing>('app_list_dir', { path, roots });
};

/** Start watching a path (recursive) for an app. Emits `app-watch-event` Tauri
 *  events with `{ id, events: [{ type, path }] }`. The bridge debounces. */
export const appWatchStart = async (id: string, path: string, roots: string[]): Promise<void> => {
    requireDesktopBridge();
    await invoke('app_watch_start', { id, path, roots });
};

/** Stop a watcher started by appWatchStart. Idempotent. */
export const appWatchStop = async (id: string): Promise<void> => {
    if (!hasDesktopBridge()) return;
    await invoke('app_watch_stop', { id });
};

// ── Native search (grep) for .aip apps ───────────────────────────────────────
// app_search walks the app's picked roots in Rust (no rg/grep dependency, no
// shell approval prompt) and returns matches with context lines. The JS bridge
// confines the call to picked roots before invoking; Rust re-checks.

/** One match from appSearch. `path` is absolute (readFile it back directly). */
export interface AppSearchMatch {
    path: string;
    lineNumber: number;
    line: string;
    contextBefore: string[];
    contextAfter: string[];
}

export interface AppSearchResult {
    matches: AppSearchMatch[];
    truncated: boolean;
}

export interface AppSearchOptions {
    /** Narrow the search to one subtree inside a picked root. */
    path?: string;
    /** Surrounding lines to include per match (0–5). */
    contextLines?: number;
    /** Case-sensitive matching (default: case-insensitive). */
    caseSensitive?: boolean;
    /** Cap on total matches (1–500, default 100). */
    maxResults?: number;
}

/** Search text files under an app's picked roots (native grep, confined). */
export const appSearch = async (
    query: string,
    roots: string[],
    opts: AppSearchOptions = {},
): Promise<AppSearchResult> => {
    requireDesktopBridge();
    return invoke<AppSearchResult>('app_search', {
        query,
        roots,
        path: opts.path ?? null,
        contextLines: opts.contextLines ?? 0,
        caseSensitive: opts.caseSensitive ?? false,
        maxResults: opts.maxResults ?? 100,
    });
};
