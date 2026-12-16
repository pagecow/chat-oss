#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Component, Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use tauri::menu::{Menu, MenuItemBuilder, PredefinedMenuItem, SubmenuBuilder};
use tauri::{Emitter, Manager, WebviewUrl, WebviewWindowBuilder};
#[cfg(target_os = "windows")]
use std::os::windows::process::CommandExt;

mod aip;
mod app_bundle;
mod app_db;
mod app_window;
mod code_search;
mod custom_chat;
mod db;
mod debug;
mod drive;
mod drive_backup;
#[cfg(target_os = "macos")]
mod dock_menu;
mod mcp;
// Keep the machine awake while agents work — an in-process OS sleep assertion
// (IOKit on macOS, SetThreadExecutionState on Windows; honestly unsupported on
// Linux). Deliberately NOT a `caffeinate` child: see power.rs's header.
mod power;
mod process;
mod pty;
// The recovery net under the frontend's link guard: a shell window's MAIN FRAME must
// never be a public website (no back button — the user would be stuck). See nav_guard.rs.
mod nav_guard;
mod secrets;
mod self_test;
// Disk-use visibility + scratch garbage collection (path_sizes, scratch_prune): see storage.rs.
mod storage;
// A window's web view dying under it (macOS) — recorded, explained to the user,
// and survivable: see webview_restart.rs's header for the whole story.
mod webview_restart;

// Strip Windows' `\\?\` extended-length prefix from a canonicalized path.
// fs::canonicalize on Windows returns `\\?\C:\...`; Git-for-Windows (MSYS)
// misparses that as a UNC path (breaking `git worktree add`), and it leaks
// into every path the UI displays. EVERY canonicalize in this crate must
// route through this so paths stay comparable with the stored roots, and
// every "is it inside the root?" check must use `path_within` below: this
// alone cannot make two paths comparable (dunce keeps some paths verbatim).
// No-op on macOS/Linux.
fn simplify_path(p: PathBuf) -> PathBuf {
    dunce::simplified(&p).to_path_buf()
}

// Is `path` equal to or inside `root`? Both should be canonical and
// simplify_path'd, but dunce strips `\\?\` only when a path means the same
// thing without it. It keeps it on a path past MAX_PATH (260 chars), a
// reserved name (`con.ts`) or a trailing dot or space. So a file deep inside a
// simplified root (`C:\proj`) can canonicalize to `\\?\C:\proj\…\deep.ts`, and
// a plain `starts_with` called it outside the project: on Windows, every
// confined read, write and replace of a long path was "Access denied". The
// root's `\\?\` spelling counts as the same folder only when dunce agrees,
// i.e. it would strip the prefix straight back off. Only `starts_with` on
// macOS/Linux, where paths are never verbatim.
fn path_within(path: &Path, root: &Path) -> bool {
    if path.starts_with(root) {
        return true;
    }
    #[cfg(target_os = "windows")]
    {
        let mut verbatim = std::ffi::OsString::from(r"\\?\");
        verbatim.push(root.as_os_str());
        let verbatim = PathBuf::from(verbatim);
        if dunce::simplified(&verbatim) == root {
            return path.starts_with(&verbatim);
        }
    }
    false
}

#[derive(Deserialize)]
struct FileWriteRequest {
     path: String,
     content: String,
}

#[derive(Deserialize)]
struct ExecRequest {
     command: String,
     cwd: Option<String>,
     /// Optional hard bound, in ms. When set, the command runs in its own
     /// process group with a deadline; on expiry the whole group is SIGKILLed
     /// and the result comes back `timed_out: true`. Omitted/null = the
     /// original unbounded `.output()` (older callers keep their behavior).
     #[serde(default)]
     timeout_ms: Option<u64>,
}

#[derive(Serialize)]
struct ExecResult {
     stdout: String,
     stderr: String,
     exit_code: i32,
     /// True when the command was killed at the caller's `timeout_ms`
     /// (exit_code is -1 then, matching agent_exec's killed-run convention).
     timed_out: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct FileNode {
    name: String,
    path: String,
    is_directory: bool,
    children: Option<Vec<FileNode>>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct DirectoryListing {
    root: String,
    entries: Vec<FileNode>,
}

// ── .aip app file API: listDir + watch ──────────────────────────────────────
// The app-facing File API (window.chatoss.files) gains directory listing and
// filesystem watching for paths that came from pickFolder(). Both are confined
// to a picked root: the JS bridge tracks every folder an app picked and rejects
// any path outside them (defense-in-depth; Rust also canonicalizes and checks).
// Watching uses the `notify` crate; events are debounced in the JS bridge and
// delivered here as a Tauri event so the app's callback fires across the
// postMessage boundary.

/// One entry in a listDir() result. `is_dir` (not `is_directory`) to match the
/// documented window.chatoss.files.listDir shape.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct AppDirEntry {
    name: String,
    is_dir: bool,
    size: u64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct AppDirListing {
    path: String,
    entries: Vec<AppDirEntry>,
}

/// One filesystem change event emitted to the app. `type` is create/modify/delete.
#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct AppWatchEvent {
    #[serde(rename = "type")]
    kind: String,
    path: String,
}

/// One match from app_search. `path` is the absolute file path (the app can
/// readFile it back directly); `line_number` is 1-based; `context_before` /
/// `context_after` hold up to `context_lines` surrounding lines.
#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
struct AppSearchMatch {
    path: String,
    line_number: usize,
    line: String,
    context_before: Vec<String>,
    context_after: Vec<String>,
}

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
struct AppSearchResult {
    matches: Vec<AppSearchMatch>,
    truncated: bool,
}

/// A started watcher. Dropping the NotifyWatcher stops watching. Keyed by a
/// caller-chosen string id so the JS bridge can stop exactly the watcher it
/// started (and the runtime can tear them all down on app close).
struct AppWatcher {
    _watcher: notify::RecommendedWatcher,
}

/// Per-app watchers (id → watcher). Cleared on session dispose.
#[derive(Default)]
struct AppWatchers(Mutex<HashMap<String, AppWatcher>>);

// Entries hidden from the file tree (list_directory) and folder reads. In
// addition to the build/vendor noise, ALL dot-prefixed directories are hidden
// (`.chatoss`, `.claude`, `.cursor`, `.git`, etc.) so the agent never wanders
// into another tool's working state — but dot-FILES (`.env`, `.gitignore`,
// `.eslintrc`) stay visible since those are real project config. The agent can
// still READ a hidden folder by its explicit path (read_file, search with a
// path), so an AGENTS.md instruction like "look in .cursor/rules" still works.
fn should_skip_entry(name: &str, is_dir: bool) -> bool {
    if is_dir && name.starts_with('.') && name != "." && name != ".." {
        return true;
    }
    matches!(
        name,
        "node_modules" | "dist" | "target" | ".next" | "build" | "coverage" | ".DS_Store"
    )
}

fn read_directory_entries(dir: &Path) -> Result<Vec<FileNode>, String> {
    let mut entries = Vec::new();

    for entry in fs::read_dir(dir).map_err(|e| format!("Failed to list {}: {}", dir.display(), e))? {
        let entry = entry.map_err(|e| format!("Failed to read directory entry: {}", e))?;
        let name = entry.file_name().to_string_lossy().to_string();
        let metadata = entry
            .metadata()
            .map_err(|e| format!("Failed to read metadata for {}: {}", name, e))?;
        let is_directory = metadata.is_dir();

        if should_skip_entry(&name, is_directory) {
            continue;
        }

        let path = entry.path();
        let display_path = path
            .canonicalize()
            .map(simplify_path)
            .unwrap_or_else(|_| PathBuf::from(&path))
            .to_string_lossy()
            .to_string();

        entries.push(FileNode {
            name,
            path: display_path,
            is_directory,
            children: if is_directory { Some(Vec::new()) } else { None },
        });
    }

    entries.sort_by(|a, b| {
        b.is_directory
            .cmp(&a.is_directory)
            .then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
    });

    Ok(entries)
}

fn default_workspace_root() -> Result<PathBuf, String> {
    let cwd = std::env::current_dir().map_err(|e| format!("Failed to determine current directory: {}", e))?;

    if cwd.file_name().and_then(|name| name.to_str()) == Some("src-tauri") {
        return cwd
            .parent()
            .map(Path::to_path_buf)
            .ok_or_else(|| "Failed to resolve workspace root".to_string());
    }

    Ok(cwd)
}

// List one directory level for the file explorer.
#[tauri::command]
async fn list_directory(path: Option<String>) -> Result<DirectoryListing, String> {
    // Directory read on the blocking pool (check-async-blocking: the v1.9.14
    // launch-freeze class — fs work never runs on a tokio worker).
    tauri::async_runtime::spawn_blocking(move || {
        let root = match path {
            Some(path) if !path.trim().is_empty() => PathBuf::from(path),
            _ => default_workspace_root()?,
        };

        Ok(DirectoryListing {
            root: root.to_string_lossy().to_string(),
            entries: read_directory_entries(&root)?,
        })
    })
    .await
    .map_err(|e| format!("list_directory task failed: {}", e))?
}

// ---------------------------------------------------------------------------
// Filesystem confinement (defense-in-depth)
//
// read_file/write_file are the app's ONLY general filesystem barrier, and the
// Code-section agent can drive them from a local LLM. To stop a stray or hostile
// path from escaping the user's open project, we keep an allowed ROOT (set by the
// frontend whenever a folder is opened) and reject any read/write that resolves
// outside it. We canonicalize both the root and the requested path so we catch
// ../ traversal AND symlink escapes — a purely lexical check (which the JS agent
// layer already does) cannot see through a symlink. This Rust check is the
// independent second layer.
// ---------------------------------------------------------------------------

/// The folder each shell window has opened; every file read/write is confined to
/// it. Keyed by WINDOW LABEL (Phase 4 increment ①): with multiple windows open,
/// a Code project is per-window — window "main" and window "main-2" can hold
/// different open folders, and each window's file/git ops aim at ITS own root
/// rather than whichever window set it last. A missing entry = no project open in
/// that window, so file access is denied (fail closed). Single-window usage is
/// unchanged: everything keys on "main". See
/// docs/native-surfaces-phase4-multiwindow-sidecars.md §A4.
#[derive(Default)]
struct ProjectRoot(Mutex<HashMap<String, PathBuf>>);

// Snapshot the allowed root for `label`, or fail if none is set for that window.
// Returns an owned PathBuf so the lock is released before any filesystem work.
fn current_root(state: &tauri::State<'_, ProjectRoot>, label: &str) -> Result<PathBuf, String> {
    let guard = state
        .0
        .lock()
        .map_err(|_| "Project root lock was poisoned".to_string())?;
    guard
        .get(label)
        .cloned()
        .ok_or_else(|| "No project folder is open; open a folder before reading or writing files.".to_string())
}

// Resolve the directory git ops should run in: the explicit `root` when the
// frontend passes one (a chat pinned to its own WORKTREE folder aims branch/
// worktree ops there), else the window's managed project root. This lets a
// chat in a worktree read/switch ITS OWN branch without disturbing the main
// checkout's managed root.
fn git_op_root(state: &tauri::State<'_, ProjectRoot>, label: &str, root: Option<String>) -> Result<PathBuf, String> {
    match root {
        Some(path) if !path.trim().is_empty() => Ok(PathBuf::from(path)),
        _ => current_root(state, label),
    }
}

// Resolve `requested` (absolute, or relative to `root`) to a real path and ensure
// it stays inside `root`. An existing target is canonicalized directly so a
// symlinked final component can't escape. For a not-yet-existing target — e.g.
// scaffolding "weather-app/src/App.jsx" before "weather-app/" or "src/" exist,
// which is the normal way an agent builds something "from scratch" — we walk UP
// from the full candidate, one path component at a time, until we find the
// deepest ancestor that DOES exist (canonicalizing each attempt, so a real
// symlink along the way is still resolved faithfully), then treat everything
// below that ancestor as new. `root` is assumed already canonical
// (set_project_root made it so).
fn confine_to_root(root: &Path, requested: &str) -> Result<PathBuf, String> {
    let raw = requested.trim();
    if raw.is_empty() {
        return Err("No file path was given.".to_string());
    }

    let candidate = {
        let p = Path::new(raw);
        if p.is_absolute() {
            p.to_path_buf()
        } else {
            root.join(p)
        }
    };

    let denied = || format!("Access denied: \"{}\" resolves outside the open project folder.", requested);

    // If the target already exists, canonicalize it directly — this resolves the
    // whole symlink chain (including a symlinked final component) before we check.
    if let Ok(real) = fs::canonicalize(&candidate).map(simplify_path) {
        if !path_within(&real, root) {
            return Err(denied());
        }
        return Ok(real);
    }

    // Target doesn't exist yet. Shorten the candidate one component at a time
    // (from the end) until a prefix canonicalizes — that's the deepest ancestor
    // that actually exists. The remaining components are brand new; re-attach
    // them literally UNLESS one is a ".."/"." — those are only meaningful once
    // the missing directories exist, so a lingering one here is treated as a
    // rejected escape attempt rather than guessed at.
    let components: Vec<Component> = candidate.components().collect();
    let mut split = components.len();
    let real_base = loop {
        if split == 0 {
            return Err(format!("Failed to resolve \"{}\": no existing ancestor directory was found.", requested));
        }
        split -= 1;
        let ancestor: PathBuf = components[..split].iter().collect();
        if let Ok(real) = fs::canonicalize(&ancestor).map(simplify_path) {
            break real;
        }
    };
    let missing = &components[split..];
    if missing.iter().any(|c| matches!(c, Component::ParentDir | Component::CurDir)) {
        return Err(format!(
            "Error: \"{}\" has a \"..\" past a directory that doesn't exist yet — use a direct path.",
            requested
        ));
    }
    if !path_within(&real_base, root) {
        return Err(denied());
    }
    let mut result = real_base;
    for component in missing {
        result.push(component.as_os_str());
    }
    Ok(result)
}

// Record (or clear) the allowed project root. The frontend calls this whenever the
// open folder changes. The path is canonicalized here so later confinement compares
// real path against real path; a bad/removed folder clears the root (fail closed).
#[tauri::command]
fn set_project_root(
    window: tauri::Window,
    state: tauri::State<'_, ProjectRoot>,
    path: Option<String>,
) -> Result<(), String> {
    // Key the root on the invoking window's label so each shell window opens its
    // own folder independently. Tauri injects `window` automatically — JS callers
    // pass no extra argument.
    let label = window.label().to_string();
    let mut guard = state
        .0
        .lock()
        .map_err(|_| "Project root lock was poisoned".to_string())?;
    match path {
        Some(p) if !p.trim().is_empty() => match fs::canonicalize(p.trim()).map(simplify_path) {
            Ok(canonical) => {
                guard.insert(label, canonical);
                Ok(())
            }
            Err(e) => {
                guard.remove(&label);
                Err(format!("Failed to open project folder {}: {}", p, e))
            }
        },
        _ => {
            guard.remove(&label);
            Ok(())
        }
    }
}

// Read a file, confined to the open project root.
#[tauri::command]
async fn read_file(
    window: tauri::Window,
    state: tauri::State<'_, ProjectRoot>,
    path: String,
) -> Result<String, String> {
    // Snapshot the root under the (cheap) state lock, then do ALL filesystem
    // work on the blocking pool (check-async-blocking: the v1.9.14 class).
    let root = current_root(&state, window.label())?;
    tauri::async_runtime::spawn_blocking(move || {
        let target = confine_to_root(&root, &path)?;
        fs::read_to_string(&target).map_err(|e| format!("Failed to read {}: {}", path, e))
    })
    .await
    .map_err(|e| format!("read_file task failed: {}", e))?
}

// The *_in_project commands take an EXPLICIT root rather than the managed
// ProjectRoot. They back ALL the Code agent's file ops: the JS executor pins every
// call to the conversation's project captured at turn start, so a background turn
// keeps operating on ITS project even if the user switches the open folder (and
// with it the managed root) mid-turn — the confinement root can never disagree
// with the root the path was resolved against. Reads may also target a sibling
// recent project (the read-only "check another project" tools); writes/deletes are
// only ever called with the conversation's own root (no cross-project write tool
// exists). The frontend only passes roots the user has themselves opened (see
// resolveProject in codeTools.ts), and each command still independently
// canonicalizes + confines exactly like the managed-root variants, so a hostile
// `path` can't escape THAT root either — same defense-in-depth, just
// parameterized instead of pulled from managed state.
fn canonical_project_root(root: &str) -> Result<PathBuf, String> {
    fs::canonicalize(root.trim()).map(simplify_path).map_err(|e| format!("Failed to open project folder {}: {}", root, e))
}

#[tauri::command]
async fn read_file_in_project(root: String, path: String) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let root_canon = canonical_project_root(&root)?;
        let target = confine_to_root(&root_canon, &path)?;
        fs::read_to_string(&target).map_err(|e| format!("Failed to read {}: {}", path, e))
    })
    .await
    .map_err(|e| format!("read_file_in_project task failed: {}", e))?
}

#[tauri::command]
async fn write_file_in_project(root: String, path: String, content: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let root_canon = canonical_project_root(&root)?;
        write_confined(&root_canon, &path, &content)?;
        Ok(())
    })
    .await
    .map_err(|e| format!("write_file_in_project task failed: {}", e))?
}

// Files only, idempotent (already-gone is success) — mirrors delete_file.
#[tauri::command]
async fn delete_file_in_project(root: String, path: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let root_canon = canonical_project_root(&root)?;
        let target = confine_to_root(&root_canon, &path)?;
        match fs::remove_file(&target) {
            Ok(()) => Ok(()),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(e) => Err(format!("Failed to delete {}: {}", path, e)),
        }
    })
    .await
    .map_err(|e| format!("delete_file_in_project task failed: {}", e))?
}

// Delete a file OR a directory tree (recursively), confined to an EXPLICIT project
// root — the explicit-root counterpart of `delete_path`, mirroring the other
// `*_in_project` commands. Backs the "Create new project" partial-creation
// recovery: when a leftover/partial scaffold of the SAME template is found in the
// target location, it is wiped and recreated cleanly. Runs against the PARENT as
// root (so it works regardless of which project the managed root currently points
// at, or whether one is open at all). Refuses to delete the root itself so a bad
// path can't wipe the parent, and is idempotent (already-gone is success).
#[tauri::command]
async fn delete_path_in_project(root: String, path: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let root_canon = canonical_project_root(&root)?;
        let target = confine_to_root(&root_canon, &path)?;
        if target == root_canon {
            return Err("Cannot delete the project root folder.".to_string());
        }
        let result = fs::remove_file(&target).or_else(|_| fs::remove_dir_all(&target));
        match result {
            Ok(()) => Ok(()),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(e) => Err(format!("Failed to delete {}: {}", path, e)),
        }
    })
    .await
    .map_err(|e| format!("delete_path_in_project task failed: {}", e))?
}

// Create a directory (and any missing parents), confined to an EXPLICIT project
// root — the explicit-root counterpart of `create_dir`, mirroring
// write_file_in_project's parameterization. The frontend calls this when
// scaffolding a NEW project folder (writeTemplateProject): write_file_in_project
// canonicalizes its `root` and therefore REQUIRES that root to already exist on
// disk, so the new <parent>/<folder> directory must be created first — with the
// PARENT as root and the folder name as the (confined) path. Refuses to "create"
// the root itself (create_dir_all would no-op silently; surfacing it keeps the UI
// honest) and is idempotent (already-existing is success), exactly like create_dir.
#[tauri::command]
async fn create_dir_in_project(root: String, path: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let root_canon = canonical_project_root(&root)?;
        let target = confine_to_root(&root_canon, &path)?;
        if target == root_canon {
            return Err("Cannot create the project root folder.".to_string());
        }
        fs::create_dir_all(&target).map_err(|e| format!("Failed to create directory {}: {}", path, e))?;
        Ok(())
    })
    .await
    .map_err(|e| format!("create_dir_in_project task failed: {}", e))?
}

// Recursively read every file under a folder (confined to an explicit project
// root), returning each as a relative path → base64 bytes. BINARY-SAFE: app
// folders can contain PNG/JPEG/SVG/WebP icons and other binary assets, and the
// existing read_file_in_project returns text only — so packaging an app for a
// .aip (zip) needs raw bytes. This backs the Code agent's publish_app tool: it
// gathers the app folder's files, the frontend zips them (lib/aip.ts buildAipBytes)
// and runs the real install pipeline (parseAipBytes → installExternalApp).
//
// `path` may name a subfolder of the project (e.g. "sticky-notes") OR "."
// (the whole project root). Relative paths in the result are rooted at that
// folder's CONTENTS — a shared-root strip is applied on the JS side too, but
// doing it here keeps the keys clean for the zip. Junk entries (the same set
// list_directory skips, plus macOS __MACOSX/._ and .DS_Store) are ignored so a
// dirty working tree doesn't ship build artifacts or OS noise into the .aip.
#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
struct FolderFile {
    path: String,
    bytes_b64: String,
}

#[tauri::command]
async fn read_project_folder(root: String, path: String) -> Result<Vec<FolderFile>, String> {
    // A full recursive folder walk — exactly the app_search shape; blocking pool.
    tauri::async_runtime::spawn_blocking(move || {
        let root_canon = canonical_project_root(&root)?;
        read_folder_files(&root_canon, &path)
    })
    .await
    .map_err(|e| format!("read_project_folder task failed: {}", e))?
}

// read_project_folder's core, split out from the command so it is callable from
// tests without a tauri context (same reason write_confined/search_roots are).
//
// 🔴 Two invariants this walk exists to hold:
//
//  1. **Relative keys are POSIX.** The result feeds bundle keys, zip entries and
//     `aip://` URLs — all forward-slash namespaces. The old code built the key
//     with `PathBuf::join` and stringified it, so on Windows it emitted
//     `assets\icon.png`, which app_bundle::sanitize_path then rejected: every
//     publish/install of an app with a subfolder hard-failed on Windows only.
//     Keys are therefore built as Strings joined with '/', never via PathBuf.
//  2. **Symlinks are never packaged, and one bad entry never fails the walk.**
//     `DirEntry::metadata()` does not traverse symlinks, so a symlinked FILE
//     reported `is_dir() == false` and was then `fs::read`, packaging content
//     from OUTSIDE the folder into the published .aip (information disclosure:
//     a hostile app folder could ship `link -> ~/.ssh/id_rsa`); a symlinked
//     DIRECTORY hit the same branch and made `fs::read` fail, aborting the
//     whole call with "Is a directory". Symlinks are now skipped outright
//     (matching search_roots), and per-entry errors skip that entry instead of
//     failing the publish.
fn read_folder_files(root_canon: &Path, path: &str) -> Result<Vec<FolderFile>, String> {
    use base64::Engine;
    let folder = confine_to_root(root_canon, path)?;
    if !folder.is_dir() {
        return Err(format!("\"{}\" is not a folder.", path));
    }

    let mut files: Vec<FolderFile> = Vec::new();
    // (absolute dir, its forward-slash relative prefix — "" at the top).
    let mut stack: Vec<(PathBuf, String)> = vec![(folder.clone(), String::new())];
    while let Some((abs, prefix)) = stack.pop() {
        let entries = match fs::read_dir(&abs) {
            Ok(e) => e,
            // The folder the caller ASKED for must be listable — otherwise a
            // permissions problem would silently publish an empty app. A
            // subdirectory that can't be listed is skipped instead.
            Err(e) if prefix.is_empty() => {
                return Err(format!("Failed to list {}: {}", abs.display(), e))
            }
            Err(e) => {
                eprintln!("read_project_folder: skipping {}: {}", abs.display(), e);
                continue;
            }
        };
        for entry in entries {
            let Ok(entry) = entry else { continue };
            let name = entry.file_name().to_string_lossy().to_string();
            let child_abs = entry.path();
            // file_type() (like metadata()) does NOT traverse symlinks, which is
            // exactly what we need: a symlink is neither is_dir nor is_file here.
            let Ok(file_type) = entry.file_type() else { continue };
            if file_type.is_symlink() {
                // Skip every symlink — an escaping one would exfiltrate a file
                // from outside the folder, and an in-root one can form a cycle.
                continue;
            }
            if is_folder_skip_entry(&name, file_type.is_dir()) {
                continue;
            }
            if name.is_empty() {
                continue;
            }
            let child_rel = join_rel_key(&prefix, &name);
            if file_type.is_dir() {
                stack.push((child_abs, child_rel));
                continue;
            }
            if !file_type.is_file() {
                continue; // fifos, sockets, devices — never app sources
            }
            let bytes = match fs::read(&child_abs) {
                Ok(b) => b,
                Err(e) => {
                    eprintln!("read_project_folder: skipping {}: {}", child_abs.display(), e);
                    continue;
                }
            };
            files.push(FolderFile {
                path: child_rel,
                bytes_b64: base64::engine::general_purpose::STANDARD.encode(&bytes),
            });
        }
    }
    // Deterministic order (fs::read_dir order is arbitrary) so a re-published
    // .aip is byte-comparable with the previous one.
    files.sort_by(|a, b| a.path.cmp(&b.path));
    Ok(files)
}

// Join one folder-relative prefix and an entry name into a bundle KEY.
//
// 🔴 Deliberately a String join with '/', NOT `PathBuf::join` + `to_string_lossy`
// — that is what emitted `assets\icon.png` on Windows and made
// app_bundle::sanitize_path reject the whole publish. A name that itself
// contains a backslash (legal on Unix, impossible on Windows) is normalised for
// the same reason: the key namespace has exactly one separator.
fn join_rel_key(prefix: &str, name: &str) -> String {
    let name = name.replace('\\', "/");
    if prefix.is_empty() {
        name
    } else {
        format!("{}/{}", prefix, name)
    }
}

// Folder-walk skip set for read_project_folder: same noise list_directory skips,
// extended with the macOS zip-junk entries (__.MACOSX/._) that a freshly-created
// app folder shouldn't carry but might if the user unzipped a template. All
// dot-directories are skipped too (same rationale as should_skip_entry).
fn is_folder_skip_entry(name: &str, is_dir: bool) -> bool {
    if is_dir && name.starts_with('.') && name != "." && name != ".." {
        return true;
    }
    matches!(
        name,
        "node_modules" | "dist" | "target" | ".next" | "build" | "coverage" | ".DS_Store"
    ) || name.starts_with("._")
}

// Confine + create any missing parent directories + write. Split out from the
// `write_file` command (which just supplies `root` from managed state) so it's
// callable directly from tests without a `tauri::State`/App context. Returns the
// resolved real path, mostly so tests can assert against it.
fn write_confined(root: &Path, path: &str, content: &str) -> Result<PathBuf, String> {
    let target = confine_to_root(root, path)?;
    if let Some(parent) = target.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("Failed to create directory {}: {}", parent.display(), e))?;
    }
    fs::write(&target, content).map_err(|e| format!("Failed to write {}: {}", path, e))?;
    Ok(target)
}

// Write a file, confined to the open project root. Creates any missing parent
// directories first (e.g. scaffolding "src/App.jsx" before "src/" exists) — safe
// because confine_to_root already proved the whole target resolves inside root.
#[tauri::command]
async fn write_file(
    window: tauri::Window,
    state: tauri::State<'_, ProjectRoot>,
    req: FileWriteRequest,
) -> Result<(), String> {
    let root = current_root(&state, window.label())?;
    tauri::async_runtime::spawn_blocking(move || {
        write_confined(&root, &req.path, &req.content)?;
        Ok(())
    })
    .await
    .map_err(|e| format!("write_file task failed: {}", e))?
}

// Delete a file, confined to the open project root — backs the Code section's
// edit-and-resend rollback (a file the agent CREATED after the edited message is
// removed again). Same confinement as write_file; already-gone is success (the
// rollback is idempotent). Files only — never removes directories.
#[tauri::command]
async fn delete_file(
    window: tauri::Window,
    state: tauri::State<'_, ProjectRoot>,
    path: String,
) -> Result<(), String> {
    let root = current_root(&state, window.label())?;
    tauri::async_runtime::spawn_blocking(move || {
        let target = confine_to_root(&root, &path)?;
        match fs::remove_file(&target) {
            Ok(()) => Ok(()),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(e) => Err(format!("Failed to delete {}: {}", path, e)),
        }
    })
    .await
    .map_err(|e| format!("delete_file task failed: {}", e))?
}

// Create a directory (and any missing parents), confined to the open project
// root. Backs the workspace tree's "New folder" action — the same confinement
// shell as write_file, so a created folder can't escape the project.
#[tauri::command]
async fn create_dir(
    window: tauri::Window,
    state: tauri::State<'_, ProjectRoot>,
    path: String,
) -> Result<(), String> {
    let root = current_root(&state, window.label())?;
    tauri::async_runtime::spawn_blocking(move || {
        let target = confine_to_root(&root, &path)?;
        // Refuse to "create" the project root itself — confine_to_root already permits
        // it, but create_dir_all would no-op silently; surfacing it keeps the UI honest.
        if target == *root {
            return Err("Cannot create the project root folder.".to_string());
        }
        fs::create_dir_all(&target).map_err(|e| format!("Failed to create directory {}: {}", path, e))?;
        Ok(())
    })
    .await
    .map_err(|e| format!("create_dir task failed: {}", e))?
}

// Delete a file OR a directory tree, confined to the open project root. Backs the
// workspace tree's right-click delete (which may target a folder). Refuses to
// delete the project root itself so a stray click can't wipe the whole project.
// Idempotent like delete_file — already-gone is success.
#[tauri::command]
async fn delete_path(
    window: tauri::Window,
    state: tauri::State<'_, ProjectRoot>,
    path: String,
) -> Result<(), String> {
    let root = current_root(&state, window.label())?;
    tauri::async_runtime::spawn_blocking(move || {
        let target = confine_to_root(&root, &path)?;
        if target == *root {
            return Err("Cannot delete the project root folder.".to_string());
        }
        // remove_file for files, remove_dir_all for folders — try file first, then dir.
        let result = fs::remove_file(&target).or_else(|_| fs::remove_dir_all(&target));
        match result {
            Ok(()) => Ok(()),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(e) => Err(format!("Failed to delete {}: {}", path, e)),
        }
    })
    .await
    .map_err(|e| format!("delete_path task failed: {}", e))?
}

// Execute a shell command. Cross-platform: on macOS/Linux we run `sh -c`
// (POSIX, always present); on Windows we run `cmd /C` (cmd.exe is always
// present; `sh` is not, unless Git Bash/WSL happens to be installed). The
// callers in desktop.ts are written as POSIX one-liners and gate their Windows
// behavior separately, so this keeps the common path identical while giving
// Windows a shell that actually exists there.
#[tauri::command]
async fn exec_command(req: ExecRequest) -> Result<ExecResult, String> {
    // Run on the blocking pool: the frontend executes git one-liners through
    // this (git status --porcelain, rev-list, …), and a stuck git call must
    // never starve the async runtime (the v1.9.14 launch freeze).
    tauri::async_runtime::spawn_blocking(move || {
        let cwd = req.cwd.clone().unwrap_or_else(|| ".".to_string());
        exec_command_sync(
            &req.command,
            Path::new(&cwd),
            req.timeout_ms.map(std::time::Duration::from_millis),
        )
    })
    .await
    .map_err(|e| format!("exec_command task failed: {}", e))?
}

/// The blocking core of exec_command — split out so tests can call it directly
/// (the same convention as write_confined).
///
/// WITHOUT `timeout` this is the original path: `sh -c` / `cmd /C` +
/// `.output()`, unbounded. WITH `timeout` the command runs through
/// run_cmd_bounded — its own process group, a hard deadline, the whole group
/// SIGKILLed on expiry, pipes drained by detached threads — so a wedged child
/// can never leave the caller pending forever. The search tool is why this
/// matters: a `grep -r` sweep blocks indefinitely when it reads a FIFO (or
/// any non-regular file) in the tree, and before this bound the tool call
/// never resolved — no timeout, no error, the turn died silently (v1.28.8).
fn exec_command_sync(
    command: &str,
    cwd: &Path,
    timeout: Option<std::time::Duration>,
) -> Result<ExecResult, String> {
    if let Some(timeout) = timeout {
        let res = if cfg!(target_os = "windows") {
            run_cmd_bounded("cmd", cwd, &["/C", command], timeout)
        } else {
            run_cmd_bounded("sh", cwd, &["-c", command], timeout)
        };
        return match res {
            Ok(out) => Ok(ExecResult {
                stdout: String::from_utf8_lossy(&out.stdout).to_string(),
                stderr: String::from_utf8_lossy(&out.stderr).to_string(),
                exit_code: out.status.code().unwrap_or(1),
                timed_out: false,
            }),
            // Killed at the deadline. A RESULT, not an Err — the caller
            // decides how to phrase the recovery, exactly like agent_exec's
            // timedOut flag.
            Err(CmdError::Timeout) => Ok(ExecResult {
                stdout: String::new(),
                stderr: String::new(),
                exit_code: -1,
                timed_out: true,
            }),
            Err(CmdError::Missing) => Err("Failed to execute command: shell not found".to_string()),
            Err(CmdError::Spawn(msg)) | Err(CmdError::Wait(msg)) => {
                Err(format!("Failed to execute command: {}", msg))
            }
        };
    }

    let mut shell = if cfg!(target_os = "windows") {
        let mut c = Command::new("cmd");
        c.arg("/C").arg(command);
        c
    } else {
        let mut c = Command::new("sh");
        c.arg("-c").arg(command);
        c
    };
    // CREATE_NO_WINDOW (0x08000000): prevents cmd.exe from flashing a
    // console window for each transient detection/start command we run.
    // Without this, every `where ollama` / `netstat` / `ollama serve`
    // call pops a black box that vanishes a split-second later — the
    // "constant command window popups" Windows users reported. This is a
    // Windows-only extension trait, so it must be gated at compile time
    // (cfg!() above is a runtime check — both branches still compile on
    // every platform).
    #[cfg(target_os = "windows")]
    shell.creation_flags(0x08000000);
    let output = shell
        .current_dir(cwd)
        .output()
        .map_err(|e| format!("Failed to execute command: {}", e))?;

    Ok(ExecResult {
        stdout: String::from_utf8_lossy(&output.stdout).to_string(),
        stderr: String::from_utf8_lossy(&output.stderr).to_string(),
        exit_code: output.status.code().unwrap_or(1),
        timed_out: false,
    })
}

// ---------------------------------------------------------------------------
// Git branch support for the Code section.
//
// Four small porcelain calls (list / checkout / create) run via std::process,
// directly with discrete argv (branch names are NOT shell-interpolated, so no
// injection surface) in the open project root. Errors are returned with a stable
// TAG prefix (NOT_A_REPO:, DIRTY_TREE:, BRANCH_EXISTS:, …) so the UI can react
// without sniffing free-form git text.
// ---------------------------------------------------------------------------

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct BranchInfo {
    /// The current branch, or None when HEAD is detached.
    current: Option<String>,
    detached: bool,
    /// Local branch names (current included).
    branches: Vec<String>,
}

#[derive(Deserialize)]
struct GitBranchRequest {
    name: String,
    #[serde(default)]
    checkout: bool,
}

// ── Git worktrees (one per Code/Create chat) ────────────────────────────────
// A worktree is a second working directory that shares the project's object
// store, so two coding agents can be on DIFFERENT branches of the same project
// at once without touching each other's files. Each chat that opts in gets its
// own worktree folder; the agent's file ops / run_command are then aimed at
// that folder instead of the main checkout. Worktrees are created OUTSIDE the
// project (a sibling folder) so they never appear in the agent's own tree.

/// One entry from `git worktree list`.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct WorktreeInfo {
    /// Absolute path of the worktree working directory.
    path: String,
    /// The branch checked out there (short name), or None if detached.
    branch: Option<String>,
    /// True for the repository's main working directory (the project itself).
    is_main: bool,
    /// Folder mtime in ms since epoch, if readable. The frontend's stale-
    /// worktree age gate uses this instead of shelling out to `stat` (which
    /// doesn't exist as a command on Windows). None = unknown → treat as
    /// YOUNG (never auto-delete on missing data).
    mtime_ms: Option<u64>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct GitWorktreeAddRequest {
    /// Branch to create (or reuse when `reuse_branch` is set) in the worktree.
    branch: String,
    /// Start point for a NEW branch (e.g. "HEAD", "main", a sha). Defaults to HEAD.
    #[serde(default)]
    start_point: Option<String>,
    /// When true and the branch already exists, check it out in the worktree
    /// instead of failing with BRANCH_EXISTS (used to re-adopt a stale folder).
    #[serde(default)]
    reuse_branch: bool,
    /// Hide `.chatoss/` through `.git/info/exclude` ONLY — never touch the project's tracked
    /// `.gitignore`. PR Review sets this: a review of someone else's pull request must not
    /// leave a modified, uncommitted `.gitignore` in the user's own checkout.
    #[serde(default)]
    exclude_only: bool,
    /// Optional explicit folder name for the worktree directory. When set,
    /// the worktree is created in `.chatoss/worktrees/<folder>` instead of
    /// `.chatoss/worktrees/<sanitized-branch>`. This decouples the on-disk
    /// folder name (and the user-visible worktree name) from the git branch,
    /// which must keep a `chatoss/` prefix for ChatOSS's conflict detection.
    #[serde(default)]
    folder: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct GitWorktreeRemoveRequest {
    path: String,
    #[serde(default)]
    force: bool,
}

// Result of merging a worktree branch into its parent branch.
//
// On a clean merge `ok` is true and the other fields are empty. When the merge
// (or the post-merge stash pop) hits conflicts, `ok` is false and `conflicts`
// lists the conflicted paths; `conflict_kind` is `"merge"` (the `git merge`
// itself conflicted — the repo is in a merging state) or `"stash_pop"` (the
// merge committed cleanly but restoring the destination's stashed uncommitted
// work conflicted — the repo is NOT in a merging state; resolve + a normal
// commit). `stashed_files` lists the destination files that were stashed out
// before the merge (so the caller can tell the user their in-progress work was
// preserved); `stash_pending` is true when a stash still exists on the stash
// stack that should be popped back AFTER a `conflict_kind:"merge"` conflict is
// resolved (we leave it safe rather than popping onto a conflicted tree).
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct MergeResult {
    /// True if the merge succeeded cleanly (and any stashed work was restored).
    ok: bool,
    /// Conflicted file paths (empty when ok=true).
    conflicts: Vec<String>,
    /// "merge" or "stash_pop" when ok=false, else None.
    conflict_kind: Option<String>,
    /// Destination files stashed out before the merge (empty if none).
    stashed_files: Vec<String>,
    /// True when a stash still exists to pop after a "merge" conflict is resolved.
    stash_pending: bool,
}

// Result of committing a worktree's uncommitted changes before a merge.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct WorktreeCommitResult {
    /// True when a new commit was created; false when the worktree was clean.
    committed: bool,
    /// The commit message used (or a status note when nothing was committed).
    message: String,
}

// Sanitize a branch name into a filesystem-safe worktree folder component
// (slashes → dashes, drop anything that could traverse or collide).
fn sanitize_worktree_component(name: &str) -> String {
    let cleaned: String = name
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() || c == '-' || c == '_' || c == '.' { c } else { '-' })
        .collect();
    // Windows refuses reserved device names (CON, PRN, AUX, NUL, COM1-9,
    // LPT1-9 — with or without an extension) and trailing dots; suffix those
    // out of the way so `fs::create_dir_all` can't fail on them.
    let cleaned = cleaned.trim_end_matches('.').to_string();
    let stem = cleaned.split('.').next().unwrap_or("").to_ascii_lowercase();
    let reserved = matches!(
        stem.as_str(),
        "con" | "prn" | "aux" | "nul"
            | "com1" | "com2" | "com3" | "com4" | "com5" | "com6" | "com7" | "com8" | "com9"
            | "lpt1" | "lpt2" | "lpt3" | "lpt4" | "lpt5" | "lpt6" | "lpt7" | "lpt8" | "lpt9"
    );
    if reserved {
        format!("{cleaned}-wt")
    } else {
        cleaned
    }
}

// The folder a new worktree lives in: <project>/.chatoss/worktrees/, with one
// subfolder per worktree (named after its branch, sanitized). This mirrors the
// `.claude/worktrees/` layout: the worktrees live INSIDE the project, in a
// dot-folder, so everything for the project stays together. The dot-folder is
// hidden from the agent's list_dir/search (all dot-dirs are hidden), and is
// auto-added to .git/info/exclude (+ .gitignore if one exists) so git ignores it.
fn worktree_parent_dir(root: &Path) -> PathBuf {
    root.join(".chatoss").join("worktrees")
}

// Add `.chatoss/` to .git/info/exclude (repo-local, never committed) so git
// never tracks the worktrees folder. Also add it to .gitignore if the project
// has one (so it's ignored for collaborators too). Idempotent — only appends
// the line if it isn't already there.
fn ensure_worktree_ignored(root: &Path, touch_gitignore: bool) {
    let marker = ".chatoss/";
    // .git/info/exclude — repo-local, always safe to write.
    if let Some(git_dir) = repo_git_dir(root) {
        let exclude = git_dir.join("info").join("exclude");
        if let Ok(existing) = fs::read_to_string(&exclude) {
            if !existing.lines().any(|l| l.trim() == marker) {
                let mut new = existing;
                if !new.ends_with('\n') && !new.is_empty() {
                    new.push('\n');
                }
                new.push_str(marker);
                new.push('\n');
                let _ = fs::write(&exclude, new);
            }
        } else {
            // No exclude file yet — create it (and the info/ dir).
            let _ = fs::create_dir_all(exclude.parent().unwrap_or(Path::new(".")));
            let _ = fs::write(&exclude, format!("{}\n", marker));
        }
    }
    // .gitignore — only if the project already has one. Don't create one just
    // for this (a project with no .gitignore might want it that way). And never for a
    // caller that asked for the repo-local exclude only (PR Review).
    if !touch_gitignore {
        return;
    }
    let gitignore = root.join(".gitignore");
    if let Ok(existing) = fs::read_to_string(&gitignore) {
        if !existing.lines().any(|l| l.trim() == marker) {
            let mut new = existing;
            if !new.ends_with('\n') && !new.is_empty() {
                new.push('\n');
            }
            new.push_str(marker);
            new.push('\n');
            let _ = fs::write(&gitignore, new);
        }
    }
}

// Resolve the project's .git directory. Handles both a normal checkout (root
// has a .git folder) and a worktree (root/.git is a file pointing at the real
// .git dir). Returns None for non-git projects so we skip the exclude write.
fn repo_git_dir(root: &Path) -> Option<PathBuf> {
    let dot_git = root.join(".git");
    if dot_git.is_dir() {
        return Some(dot_git);
    }
    if dot_git.is_file() {
        // A worktree's .git is a file like:
        //   gitdir: /path/to/real/.git/worktrees/<name>
        if let Ok(content) = fs::read_to_string(&dot_git) {
            if let Some(line) = content.lines().find(|l| l.starts_with("gitdir:")) {
                let p = PathBuf::from(line.trim_start_matches("gitdir:").trim());
                // p is .../.git/worktrees/<name>; the repo's .git is p's parent's parent.
                if let Some(real_git) = p.ancestors().nth(2) {
                    return Some(real_git.to_path_buf());
                }
            }
        }
    }
    None
}

// Resolve the git binary once. GUI apps launch with a minimal PATH (the same reason
// detectOllamaInstalled probes explicit paths), so a bare `git` can be NotFound in
// the packaged app — resolve it through a login shell, then fall back to the common
// install locations, then plain "git". On Windows there's no `sh`/`/usr/bin/git`,
// so skip the shell lookup and probe the Git-for-Windows install paths instead
// (GUI apps on Windows DO inherit a fuller PATH, so the final bare-"git" fallback
// usually resolves `git.exe` on its own — these candidates just cover a stripped env).
fn git_bin() -> &'static str {
    static GIT: OnceLock<String> = OnceLock::new();
    GIT.get_or_init(|| {
        if !cfg!(target_os = "windows") {
            // No CREATE_NO_WINDOW here on purpose: this branch is unreachable on
            // Windows (and `sh` doesn't exist there) — the Windows path below
            // probes install dirs with no spawn at all.
            if let Ok(out) = Command::new("sh").arg("-lc").arg("command -v git").output() {
                let path = String::from_utf8_lossy(&out.stdout).trim().to_string();
                if out.status.success() && !path.is_empty() {
                    return path;
                }
            }
            for candidate in ["/opt/homebrew/bin/git", "/usr/local/bin/git", "/usr/bin/git"] {
                if Path::new(candidate).exists() {
                    return candidate.to_string();
                }
            }
        } else {
            for candidate in [
                r"C:\Program Files\Git\bin\git.exe",
                r"C:\Program Files\Git\cmd\git.exe",
                r"C:\Program Files (x86)\Git\bin\git.exe",
                r"C:\Program Files (x86)\Git\cmd\git.exe",
            ] {
                if Path::new(candidate).exists() {
                    return candidate.to_string();
                }
            }
        }
        "git".to_string()
    })
    .as_str()
}

// ── Bounded git execution (the v1.9.14 launch-freeze fix) ────────────────────
// `Command::output()` blocks until BOTH pipes hit EOF. On macOS a git
// grandchild (a credential helper like osxkeychain) can inherit the pipe
// write-ends: the direct child exits, the pipes never close, the reader
// threads block forever, and the blocking call never returns. With 11-14
// simultaneous git calls at launch the async runtime starved and the UI
// thread froze. Every git call now runs through run_cmd_bounded: piped stdio
// drained by DETACHED reader threads, a HARD timeout that kills the child's
// whole process group, and a bounded post-exit drain — so no git call can
// block the caller no matter what holds the pipes.

/// How long one git subcommand may run before it is killed (GIT_TIMEOUT).
const GIT_TIMEOUT_MS: u64 = 10_000;

#[derive(Debug)]
enum CmdError {
    Missing,
    Spawn(String),
    Timeout,
    Wait(String),
}

/// Run `program` in `root` with a hard timeout. stdout/stderr are drained by
/// detached reader threads into shared buffers; the caller waits only on the
/// child's exit (bounded by `timeout`) and never on the pipes. On expiry the
/// child's whole process group is SIGKILLed (Unix) so a grandchild holding the
/// pipe write-ends dies too, and the child is reaped.
fn run_cmd_bounded(
    program: &str,
    root: &Path,
    args: &[&str],
    timeout: std::time::Duration,
) -> Result<std::process::Output, CmdError> {
    let mut cmd = Command::new(program);
    cmd.args(args).current_dir(root);
    // git.exe is a console app: without CREATE_NO_WINDOW every invocation
    // flashes a black console over the GUI on Windows (branch polls, worktree
    // ops, status checks — the app calls git constantly).
    #[cfg(target_os = "windows")]
    cmd.creation_flags(0x0800_0000);
    cmd.stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped());
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        // Own process group: a timeout must be able to kill git's whole tree
        // (the credential-helper grandchild holding the pipe write-ends is
        // exactly the macOS launch-freeze mechanism).
        cmd.process_group(0);
    }
    let mut child = cmd.spawn().map_err(|e| {
        if e.kind() == std::io::ErrorKind::NotFound {
            CmdError::Missing
        } else {
            CmdError::Spawn(format!("failed to run {}: {}", program, e))
        }
    })?;
    let stdout = child.stdout.take();
    let stderr = child.stderr.take();
    let stdout_buf = Arc::new(Mutex::new(Vec::new()));
    let stderr_buf = Arc::new(Mutex::new(Vec::new()));
    // Detached reader threads: they finish whenever the pipes close. A
    // grandchild may keep them alive past the child's exit — the caller never
    // joins them, so that can never block anything.
    fn spawn_reader<R: std::io::Read + Send + 'static>(mut pipe: R, buf: Arc<Mutex<Vec<u8>>>) {
        std::thread::spawn(move || {
            let mut chunk = [0u8; 8192];
            loop {
                match pipe.read(&mut chunk) {
                    Ok(0) | Err(_) => break,
                    Ok(n) => {
                        if let Ok(mut b) = buf.lock() {
                            b.extend_from_slice(&chunk[..n]);
                        }
                    }
                }
            }
        });
    }
    if let Some(out) = stdout {
        spawn_reader(out, stdout_buf.clone());
    }
    if let Some(err) = stderr {
        spawn_reader(err, stderr_buf.clone());
    }
    // Wait for the child with a hard deadline. try_wait + sleep keeps this
    // dependency-free and lets us kill on expiry.
    let deadline = std::time::Instant::now() + timeout;
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break Some(status),
            Ok(None) => {
                if std::time::Instant::now() >= deadline {
                    break None;
                }
                std::thread::sleep(std::time::Duration::from_millis(10));
            }
            Err(e) => return Err(CmdError::Wait(format!("failed to wait for {}: {}", program, e))),
        }
    };
    let status = match status {
        Some(status) => status,
        None => {
            // Hard timeout: kill the whole process group (Unix) so no
            // grandchild keeps the pipes open, then reap the child.
            #[cfg(unix)]
            unsafe {
                libc::kill(-(child.id() as i32), libc::SIGKILL);
            }
            let _ = child.kill();
            let _ = child.wait();
            return Err(CmdError::Timeout);
        }
    };
    // The child exited. Give the reader threads a beat to drain the pipe
    // buffers, then take whatever they captured (a grandchild may still hold
    // the write ends — the readers are detached and the caller never waits).
    std::thread::sleep(std::time::Duration::from_millis(50));
    let stdout = stdout_buf.lock().map(|b| b.clone()).unwrap_or_default();
    let stderr = stderr_buf.lock().map(|b| b.clone()).unwrap_or_default();
    Ok(std::process::Output { status, stdout, stderr })
}

// Run a git subcommand in `root` (discrete argv — no shell). Maps a missing
// binary to a tagged GIT_MISSING error and a stuck child to GIT_TIMEOUT.
fn run_git(root: &Path, args: &[&str]) -> Result<std::process::Output, String> {
    run_cmd_bounded(git_bin(), root, args, std::time::Duration::from_millis(GIT_TIMEOUT_MS)).map_err(
        |e| match e {
            CmdError::Missing => "GIT_MISSING: git is not installed or not on the PATH".to_string(),
            CmdError::Timeout => {
                format!("GIT_TIMEOUT: git did not finish within {}s", GIT_TIMEOUT_MS / 1000)
            }
            CmdError::Spawn(msg) | CmdError::Wait(msg) => format!("GIT_ERROR: {}", msg),
        },
    )
}

// Run a blocking git operation on the blocking pool so a slow/stuck git call
// can never starve the async runtime (the v1.9.14 launch freeze: 11-14
// simultaneous git calls blocked tokio workers and the UI thread with them).
async fn git_blocking<T, F>(f: F) -> Result<T, String>
where
    T: Send + 'static,
    F: FnOnce() -> Result<T, String> + Send + 'static,
{
    tauri::async_runtime::spawn_blocking(f)
        .await
        .map_err(|e| format!("GIT_ERROR: git task failed: {}", e))?
}

// Confirm `root` is inside a git work tree, else a tagged NOT_A_REPO error.
fn ensure_repo(root: &Path) -> Result<(), String> {
    let out = run_git(root, &["rev-parse", "--is-inside-work-tree"])?;
    if out.status.success() && String::from_utf8_lossy(&out.stdout).trim() == "true" {
        Ok(())
    } else {
        Err("NOT_A_REPO: the open folder is not a git repository".to_string())
    }
}

fn git_stderr(out: &std::process::Output) -> String {
    String::from_utf8_lossy(&out.stderr).trim().to_string()
}

// Collect the conflicted file paths from `git status --porcelain` output. A line
// is a conflict when its two-character status is one of the unmerged (U/A/D)
// combinations. Used by the merge command to report the conflict list to the
// caller (a "Merge agent") for both mid-merge conflicts and stash-pop conflicts.
fn conflicted_files(status_stdout: &str) -> Vec<String> {
    status_stdout
        .lines()
        .filter(|line| {
            line.starts_with("UU")
                || line.starts_with("AA")
                || line.starts_with("DD")
                || line.starts_with("DU")
                || line.starts_with("UD")
                || line.starts_with("AU")
                || line.starts_with("UA")
        })
        .map(|line| line[3..].trim().to_string())
        .collect()
}

// List local branches + the current branch in one round trip.
#[tauri::command]
async fn git_list_branches(
    window: tauri::Window,
    state: tauri::State<'_, ProjectRoot>,
    root: Option<String>,
) -> Result<BranchInfo, String> {
    let root = git_op_root(&state, window.label(), root)?;
    git_blocking(move || {
        ensure_repo(&root)?;

        let list = run_git(&root, &["for-each-ref", "--format=%(refname:short)", "refs/heads"])?;
        if !list.status.success() {
            return Err(format!("GIT_ERROR: {}", git_stderr(&list)));
        }
        let branches: Vec<String> = String::from_utf8_lossy(&list.stdout)
            .lines()
            .map(|line| line.trim().to_string())
            .filter(|line| !line.is_empty())
            .collect();

        let head = run_git(&root, &["symbolic-ref", "--quiet", "--short", "HEAD"])?;
        let (current, detached) = if head.status.success() {
            (Some(String::from_utf8_lossy(&head.stdout).trim().to_string()), false)
        } else {
            (None, true)
        };

        Ok(BranchInfo { current, detached, branches })
    })
    .await
}

// ── Working-tree status for the Code app's IDE view ─────────────────────────
//
// `git status --porcelain=v1 -z --untracked-files=all` is the one source of
// truth for "what changed but isn't committed yet" — the Explorer's M/A/D/U/?
// letters and the Changes tab both read from it. `-z` (NUL-terminated
// records) is what makes this safe: a porcelain v1 line for a rename carries
// TWO paths (`R  old -> new`), and in `-z` mode the original path is a second
// NUL-terminated record right after the entry, so a file literally named
// `a -> b` cannot be misparsed.

/// One file's working-tree status. Paths are repo-relative, forward-slashed
/// (git's own spelling — the UI normalises with src/lib/paths.ts).
#[derive(Serialize, Debug, PartialEq, Clone)]
#[serde(rename_all = "camelCase")]
struct GitStatusEntry {
    path: String,
    /// Index (staged) status letter, or ' ' — M/A/D/R/C/U/?.
    index: char,
    /// Working-tree status letter, or ' '.
    worktree: char,
    /// True when the entry is an unmerged (conflicted) path.
    conflicted: bool,
    /// True for an untracked path (`??`).
    untracked: bool,
    /// Rename/copy source path, when the entry is an R/C.
    original_path: Option<String>,
}

/// Parse `git status --porcelain=v1 -z` output into entries.
fn parse_porcelain_z(input: &str) -> Vec<GitStatusEntry> {
    let mut records: Vec<&str> = input.split('\0').collect();
    // The stream ends with a NUL, so the last record is empty.
    if records.last().map(|r| r.is_empty()).unwrap_or(false) {
        records.pop();
    }
    let mut out = Vec::new();
    let mut i = 0;
    while i < records.len() {
        let rec = records[i];
        i += 1;
        if rec.is_empty() {
            continue;
        }
        // "XY PATH" — two status columns, a space, then the path. An untracked
        // entry is "?? PATH" (no space-separated second column beyond that).
        let mut chars = rec.chars();
        let x = chars.next().unwrap_or(' ');
        let y = chars.next().unwrap_or(' ');
        let rest = &rec[rec.char_indices().nth(2).map(|(b, _)| b).unwrap_or(rec.len())..];
        let path = rest.strip_prefix(' ').unwrap_or(rest).to_string();
        let conflicted = matches!((x, y), ('U', _) | (_, 'U') | ('A', 'A') | ('D', 'D'));
        let untracked = x == '?' && y == '?';
        let renamed = x == 'R' || x == 'C' || y == 'R' || y == 'C';
        // In -z mode a rename/copy entry is followed by the ORIGINAL path as
        // its own NUL-terminated record.
        let original_path = if renamed && i < records.len() {
            let orig = records[i].to_string();
            i += 1;
            Some(orig)
        } else {
            None
        };
        out.push(GitStatusEntry {
            path,
            index: if x == '?' { ' ' } else { x },
            worktree: if y == '?' && !untracked { ' ' } else { y },
            conflicted,
            untracked,
            original_path,
        });
    }
    out
}

/// Working-tree status for the open folder: `is_repo` is false for a plain
/// folder (the IDE then shows no decorations and must NOT treat the empty
/// list as "everything committed"), otherwise `entries` is the porcelain set.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct GitStatusResponse {
    is_repo: bool,
    entries: Vec<GitStatusEntry>,
}

#[tauri::command]
async fn git_status(
    window: tauri::Window,
    state: tauri::State<'_, ProjectRoot>,
    root: Option<String>,
) -> Result<GitStatusResponse, String> {
    let root = git_op_root(&state, window.label(), root)?;
    git_blocking(move || {
        let probe = run_git(&root, &["rev-parse", "--is-inside-work-tree"])?;
        if !probe.status.success() || String::from_utf8_lossy(&probe.stdout).trim() != "true" {
            return Ok(GitStatusResponse { is_repo: false, entries: Vec::new() });
        }
        let out = run_git(
            &root,
            &["status", "--porcelain=v1", "-z", "--untracked-files=all", "--no-renames"],
        )?;
        if !out.status.success() {
            return Err(format!("GIT_ERROR: {}", git_stderr(&out)));
        }
        let text = String::from_utf8_lossy(&out.stdout).into_owned();
        let mut entries = parse_porcelain_z(&text);
        // Stable order for the UI (git's own order is path-sorted already, but
        // be explicit so tests don't depend on it).
        entries.sort_by(|a, b| a.path.cmp(&b.path));
        Ok(GitStatusResponse { is_repo: true, entries })
    })
    .await
}

/// The HEAD version of one file (the "original" side of a Changes diff), or
/// None when the path is not in HEAD (new/untracked file) — the diff then
/// reads as "everything added". Repo-relative, forward-slashed `path`.
#[tauri::command]
async fn git_file_head(
    window: tauri::Window,
    state: tauri::State<'_, ProjectRoot>,
    root: Option<String>,
    path: String,
) -> Result<Option<String>, String> {
    let root = git_op_root(&state, window.label(), root)?;
    git_blocking(move || {
        let probe = run_git(&root, &["rev-parse", "--is-inside-work-tree"])?;
        if !probe.status.success() || String::from_utf8_lossy(&probe.stdout).trim() != "true" {
            return Ok(None);
        }
        let spec = format!("HEAD:{}", path);
        let out = run_git(&root, &["show", spec.as_str()])?;
        if !out.status.success() {
            // Not in HEAD (new file) or a corrupt repo — both read as "no
            // baseline"; the UI diffs against an empty original.
            return Ok(None);
        }
        Ok(Some(String::from_utf8_lossy(&out.stdout).into_owned()))
    })
    .await
}

// ── Source Control actions (IDE activity bar) ──────────────────────────────
// All paths are repo-relative and passed after `--` with literal pathspecs, so
// a filename can never be interpreted as a git option or pathspec expression.

fn validate_git_paths(paths: &[String]) -> Result<(), String> {
    if paths.is_empty() {
        return Err("No files were given.".to_string());
    }
    if paths.len() > 1000 {
        return Err("Too many files in one git operation.".to_string());
    }
    for path in paths {
        if path.trim().is_empty() {
            return Err("A file path was empty.".to_string());
        }
        let candidate = Path::new(path);
        if candidate.is_absolute()
            || candidate.components().any(|part| {
                matches!(
                    part,
                    std::path::Component::ParentDir
                        | std::path::Component::RootDir
                        | std::path::Component::Prefix(_)
                )
            })
        {
            return Err(format!("Git paths must stay inside the project: {path}"));
        }
    }
    Ok(())
}

fn git_stage_paths(root: &Path, paths: &[String]) -> Result<(), String> {
    validate_git_paths(paths)?;
    let mut args: Vec<&str> = vec!["--literal-pathspecs", "add", "--"];
    args.extend(paths.iter().map(String::as_str));
    let out = run_git(root, &args)?;
    if out.status.success() {
        Ok(())
    } else {
        Err(format!("GIT_ERROR: {}", git_stderr(&out)))
    }
}

fn git_unstage_paths(root: &Path, paths: &[String]) -> Result<(), String> {
    validate_git_paths(paths)?;
    // `git reset HEAD` is the normal path. An unborn branch has no HEAD, so
    // fall back to removing the newly-added paths from the index only.
    let head = run_git(root, &["rev-parse", "--verify", "HEAD"])?;
    let mut args: Vec<&str> = if head.status.success() {
        vec!["--literal-pathspecs", "reset", "-q", "HEAD", "--"]
    } else {
        vec!["--literal-pathspecs", "rm", "--cached", "-q", "-r", "--"]
    };
    args.extend(paths.iter().map(String::as_str));
    let out = run_git(root, &args)?;
    if out.status.success() {
        Ok(())
    } else {
        Err(format!("GIT_ERROR: {}", git_stderr(&out)))
    }
}

/// Resolve one conflicted working-tree file and stage the result.
///
/// `current` keeps our side, `incoming` keeps their side, and `both` keeps
/// our lines followed by theirs. Standard two-way and diff3-style conflict
/// markers are accepted. For delete/modify or binary conflicts (no readable
/// marker block), current/incoming fall back to git's stage-2/stage-3 blobs.
fn resolve_conflict_markers(content: &str, resolution: &str) -> Result<String, String> {
    if !matches!(resolution, "current" | "incoming" | "both") {
        return Err(format!("Unknown conflict resolution: {resolution}"));
    }
    let mut output = String::with_capacity(content.len());
    let mut lines = content.split_inclusive('\n');
    let mut found = false;

    while let Some(line) = lines.next() {
        if !line.starts_with("<<<<<<<") {
            output.push_str(line);
            continue;
        }
        found = true;
        #[derive(PartialEq)]
        enum Section {
            Ours,
            Base,
            Theirs,
        }
        let mut section = Section::Ours;
        let mut ours = String::new();
        let mut theirs = String::new();
        let mut closed = false;
        for inner in lines.by_ref() {
            if inner.starts_with("|||||||") {
                section = Section::Base;
                continue;
            }
            if inner.starts_with("=======") {
                section = Section::Theirs;
                continue;
            }
            if inner.starts_with(">>>>>>>") {
                closed = true;
                break;
            }
            match section {
                Section::Ours => ours.push_str(inner),
                Section::Base => {}
                Section::Theirs => theirs.push_str(inner),
            }
        }
        if !closed {
            return Err("The conflict markers in this file are incomplete.".to_string());
        }
        match resolution {
            "current" => output.push_str(&ours),
            "incoming" => output.push_str(&theirs),
            _ => {
                if !ours.is_empty() {
                    output.push_str(&ours);
                    if !theirs.is_empty() && !ours.ends_with('\n') {
                        output.push('\n');
                    }
                }
                output.push_str(&theirs);
            }
        }
    }

    if !found {
        return Err("No conflict markers were found in this file.".to_string());
    }
    Ok(output)
}

#[derive(Serialize)]
struct GitGraphCommit {
    hash: String,
    short_hash: String,
    author: String,
    email: String,
    date: String,
    subject: String,
    refs: Vec<String>,
}

/// Recent history for Source Control's Graph section. Delimited fields avoid
/// ambiguous splitting on author names, subjects, or branch decorations.
fn read_git_graph(root: &Path, limit: usize) -> Result<Vec<GitGraphCommit>, String> {
    ensure_repo(root)?;
    let limit = limit.clamp(1, 100).to_string();
    let output = run_git(
        root,
        &[
            "log",
            "--date-order",
            "-n",
            &limit,
            "--format=%H%x1f%h%x1f%an%x1f%ae%x1f%aI%x1f%s%x1f%D%x1e",
        ],
    )?;
    if !output.status.success() {
        let detail = git_stderr(&output);
        // An initialized repository with no commits has no history to show.
        if detail.contains("does not have any commits yet") || detail.contains("unknown revision") {
            return Ok(Vec::new());
        }
        return Err(format!("GIT_ERROR: {detail}"));
    }
    let text = String::from_utf8_lossy(&output.stdout);
    let mut commits = Vec::new();
    for record in text.split('\u{1e}') {
        let record = record.trim_matches(['\r', '\n']);
        if record.is_empty() {
            continue;
        }
        let fields: Vec<&str> = record.split('\u{1f}').collect();
        if fields.len() < 7 {
            return Err("GIT_ERROR: could not parse git history".into());
        }
        commits.push(GitGraphCommit {
            hash: fields[0].to_string(),
            short_hash: fields[1].to_string(),
            author: fields[2].to_string(),
            email: fields[3].to_string(),
            date: fields[4].to_string(),
            subject: fields[5].to_string(),
            refs: fields[6]
                .split(", ")
                .map(str::trim)
                .filter(|name| !name.is_empty())
                .map(ToOwned::to_owned)
                .collect(),
        });
    }
    Ok(commits)
}

#[tauri::command]
async fn git_graph(
    window: tauri::Window,
    state: tauri::State<'_, ProjectRoot>,
    root: Option<String>,
    limit: Option<usize>,
) -> Result<Vec<GitGraphCommit>, String> {
    let root = git_op_root(&state, window.label(), root)?;
    git_blocking(move || read_git_graph(&root, limit.unwrap_or(30))).await
}

#[tauri::command]
async fn git_stage(
    window: tauri::Window,
    state: tauri::State<'_, ProjectRoot>,
    root: Option<String>,
    paths: Vec<String>,
) -> Result<(), String> {
    let root = git_op_root(&state, window.label(), root)?;
    git_blocking(move || {
        ensure_repo(&root)?;
        git_stage_paths(&root, &paths)
    })
    .await
}

#[tauri::command]
async fn git_unstage(
    window: tauri::Window,
    state: tauri::State<'_, ProjectRoot>,
    root: Option<String>,
    paths: Vec<String>,
) -> Result<(), String> {
    let root = git_op_root(&state, window.label(), root)?;
    git_blocking(move || {
        ensure_repo(&root)?;
        git_unstage_paths(&root, &paths)
    })
    .await
}

fn discard_unstaged_in_repo(root: &Path, path: &str) -> Result<(), String> {
    ensure_repo(root)?;
    validate_git_paths(&[path.to_string()])?;
    // Restore the WORKTREE FROM THE INDEX, not HEAD: staged edits must stay
    // staged when only the unstaged half of a file is discarded.
    let output = run_git(root, &["restore", "--worktree", "--", path])?;
    if !output.status.success() {
        return Err(format!("GIT_ERROR: {}", git_stderr(&output)));
    }
    Ok(())
}

#[tauri::command]
async fn git_discard(
    window: tauri::Window,
    state: tauri::State<'_, ProjectRoot>,
    root: Option<String>,
    path: String,
) -> Result<(), String> {
    let root = git_op_root(&state, window.label(), root)?;
    git_blocking(move || discard_unstaged_in_repo(&root, &path)).await
}

#[tauri::command]
async fn git_commit(
    window: tauri::Window,
    state: tauri::State<'_, ProjectRoot>,
    root: Option<String>,
    message: String,
) -> Result<String, String> {
    let message = message.trim().to_string();
    if message.is_empty() {
        return Err("Enter a commit message first.".to_string());
    }
    let root = git_op_root(&state, window.label(), root)?;
    git_blocking(move || {
        ensure_repo(&root)?;
        let out = run_git(&root, &["commit", "-m", message.as_str()])?;
        if out.status.success() {
            Ok(String::from_utf8_lossy(&out.stdout).trim().to_string())
        } else {
            Err(format!("GIT_ERROR: {}", git_stderr(&out)))
        }
    })
    .await
}

fn resolve_conflict_in_repo(root: &Path, path: &str, resolution: &str) -> Result<String, String> {
    ensure_repo(root)?;
    validate_git_paths(&[path.to_string()])?;
    if !matches!(resolution, "current" | "incoming" | "both") {
        return Err(format!("Unknown conflict resolution: {resolution}"));
    }
    let target = confine_to_root(root, path)?;
    let marker_result = fs::read_to_string(&target)
        .map_err(|error| format!("Failed to read {path}: {error}"))
        .and_then(|content| resolve_conflict_markers(&content, resolution));

    let resolved = match marker_result {
        Ok(resolved) => {
            write_confined(root, path, &resolved)?;
            resolved
        }
        Err(marker_error) => {
            // Delete/modify and binary conflicts have no marker text to
            // resolve. Git's stage 2 (ours) / stage 3 (theirs) still can.
            if resolution == "both" {
                return Err(marker_error);
            }
            let side = if resolution == "current" { "--ours" } else { "--theirs" };
            let out = run_git(root, &["--literal-pathspecs", "checkout", side, "--", path])?;
            if !out.status.success() {
                return Err(format!("GIT_ERROR: {}", git_stderr(&out)));
            }
            fs::read_to_string(&target).unwrap_or_default()
        }
    };
    git_stage_paths(root, &[path.to_string()])?;
    Ok(resolved)
}

#[tauri::command]
async fn git_resolve_conflict(
    window: tauri::Window,
    state: tauri::State<'_, ProjectRoot>,
    root: Option<String>,
    path: String,
    resolution: String,
) -> Result<String, String> {
    let root = git_op_root(&state, window.label(), root)?;
    git_blocking(move || resolve_conflict_in_repo(&root, &path, &resolution)).await
}

// Read a folder's git `origin` remote URL (e.g. "git@github.com:owner/repo.git"
// or "https://github.com/owner/repo.git"). Backs the publish pipeline's
// update-tracking: when a published folder's repo has a GitHub origin, the
// install records it as the app's source repo — the same field a Store install
// sets — so the app gets the host's Check-for-updates control and the Library's
// update checks without a trip through the Store.
//
// 🔴 BEST-EFFORT BY DESIGN — every "can't tell" case returns Ok(None): a folder
// in no repo at all, a repo with no `origin` remote (git exits non-zero for
// both), and a machine with no git installed all read as "no source repo".
// Update tracking must NEVER fail a publish; the caller treats None as
// "don't track this app".
// The tauri-free core of git_remote_url, split out so the tests below can drive
// it directly (same reason read_folder_files / with_chatoss_trailer are split).
// 🔴 Every "can't tell" case reads as None — no repo, no `origin` remote, and
// no git installed at all — because update tracking must never fail a publish.
fn read_git_remote(folder: &Path) -> Option<String> {
    let out = run_git(folder, &["remote", "get-url", "origin"]).ok()?;
    if !out.status.success() {
        return None;
    }
    let url = String::from_utf8_lossy(&out.stdout).trim().to_string();
    if url.is_empty() {
        None
    } else {
        Some(url)
    }
}

#[tauri::command]
async fn git_remote_url(root: String, path: String) -> Result<Option<String>, String> {
    git_blocking(move || {
        let root_canon = canonical_project_root(&root)?;
        let folder = confine_to_root(&root_canon, &path)?;
        Ok(read_git_remote(&folder))
    })
    .await
}

// Switch to an existing branch.
#[tauri::command]
async fn git_checkout_branch(
    window: tauri::Window,
    state: tauri::State<'_, ProjectRoot>,
    req: GitBranchRequest,
    root: Option<String>,
) -> Result<(), String> {
    let root = git_op_root(&state, window.label(), root)?;
    git_blocking(move || {
        ensure_repo(&root)?;
        let name = req.name.trim();
        if name.is_empty() {
            return Err("INVALID_NAME: a branch name is required".to_string());
        }

        let out = run_git(&root, &["switch", name])?;
        if out.status.success() {
            return Ok(());
        }
        let err = git_stderr(&out);
        let lower = err.to_lowercase();
        if lower.contains("local changes") || lower.contains("would be overwritten") {
            Err(format!("DIRTY_TREE: {}", err))
        } else if lower.contains("did not match") || lower.contains("invalid reference") || lower.contains("not a commit") {
            Err(format!("NO_SUCH_BRANCH: {}", err))
        } else {
            Err(format!("GIT_ERROR: {}", err))
        }
    })
    .await
}

// Create a new branch (and switch to it when `checkout` is set).
#[tauri::command]
async fn git_create_branch(
    window: tauri::Window,
    state: tauri::State<'_, ProjectRoot>,
    req: GitBranchRequest,
    root: Option<String>,
) -> Result<(), String> {
    let root = git_op_root(&state, window.label(), root)?;
    git_blocking(move || {
        ensure_repo(&root)?;
        let name = req.name.trim();
        if name.is_empty() {
            return Err("INVALID_NAME: a branch name is required".to_string());
        }

        let args: Vec<&str> = if req.checkout { vec!["switch", "-c", name] } else { vec!["branch", name] };
        let out = run_git(&root, &args)?;
        if out.status.success() {
            return Ok(());
        }
        let err = git_stderr(&out);
        let lower = err.to_lowercase();
        if lower.contains("already exists") {
            Err(format!("BRANCH_EXISTS: {}", err))
        } else if lower.contains("not a valid") || lower.contains("is not a valid branch name") {
            Err(format!("INVALID_NAME: {}", err))
        } else if lower.contains("local changes") || lower.contains("would be overwritten") {
            Err(format!("DIRTY_TREE: {}", err))
        } else {
            Err(format!("GIT_ERROR: {}", err))
        }
    })
    .await
}

// List all worktrees for the repo. Parses `git worktree list --porcelain`
// (stable machine format): blocks separated by blank lines, each starting with
// "worktree <path>", with optional "branch refs/heads/<name>" / "detached".
#[tauri::command]
async fn git_worktree_list(
    window: tauri::Window,
    state: tauri::State<'_, ProjectRoot>,
    root: Option<String>,
) -> Result<Vec<WorktreeInfo>, String> {
    let root = git_op_root(&state, window.label(), root)?;
    git_blocking(move || {
        ensure_repo(&root)?;
        let out = run_git(&root, &["worktree", "list", "--porcelain"])?;
        if !out.status.success() {
            return Err(format!("GIT_ERROR: {}", git_stderr(&out)));
        }
        let stdout = String::from_utf8_lossy(&out.stdout);
        let mut worktrees: Vec<WorktreeInfo> = Vec::new();
        let mut current: Option<WorktreeInfo> = None;
        for line in stdout.lines() {
            let line = line.trim();
            if let Some(path) = line.strip_prefix("worktree ") {
                if let Some(done) = current.take() {
                    worktrees.push(done);
                }
                current = Some(WorktreeInfo {
                    path: path.trim().to_string(),
                    branch: None,
                    is_main: false,
                    mtime_ms: fs::metadata(path.trim())
                        .and_then(|m| m.modified())
                        .ok()
                        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                        .map(|d| d.as_millis() as u64),
                });
            } else if let Some(branch) = line.strip_prefix("branch ") {
                if let Some(wt) = current.as_mut() {
                    let short = branch.trim().strip_prefix("refs/heads/").unwrap_or(branch.trim());
                    wt.branch = Some(short.to_string());
                }
            } else if line == "bare" {
                // A bare repo has no working tree — skip marking it as the main checkout.
            }
        }
        if let Some(done) = current.take() {
            worktrees.push(done);
        }
        // The first entry in porcelain output is always the main worktree.
        if let Some(first) = worktrees.first_mut() {
            first.is_main = true;
        }
        Ok(worktrees)
    })
    .await
}

// Expand Windows-style %VAR% tokens (used by spawn_detached so the frontend
// can pass install-path candidates like %LOCALAPPDATA%\Programs\Ollama without
// shell help — cmd-style expansion never happens for direct spawns). Unknown
// variables are left intact so the caller's error message names them.
fn expand_env_vars(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut rest = input;
    while let Some(start) = rest.find('%') {
        match rest[start + 1..].find('%') {
            Some(end_rel) => {
                let name = &rest[start + 1..start + 1 + end_rel];
                out.push_str(&rest[..start]);
                match std::env::var(name) {
                    Ok(value) => out.push_str(&value),
                    Err(_) => {
                        out.push('%');
                        out.push_str(name);
                        out.push('%');
                    }
                }
                rest = &rest[start + 2 + end_rel..];
            }
            None => break,
        }
    }
    out.push_str(rest);
    out
}

// Launch a long-lived child and DON'T wait for it. exec_command's `.output()`
// blocks until stdout EOF, so starting a server through it (`ollama serve`)
// hangs the invoking promise forever — a fire-and-forget launch must go here
// instead. Null stdio (nothing inherited, nothing held open) and no console
// window on Windows.
#[tauri::command]
async fn spawn_detached(program: String, args: Option<Vec<String>>) -> Result<(), String> {
    // Process spawn on the blocking pool (check-async-blocking) — resolve_program
    // walks the PATH and the spawn itself can stall on a wedged binary.
    tauri::async_runtime::spawn_blocking(move || {
        let resolved = expand_env_vars(program.trim());
        if resolved.is_empty() {
            return Err("SPAWN_FAILED: no program was given".to_string());
        }
        let mut cmd = Command::new(&resolved);
        if let Some(args) = &args {
            cmd.args(args);
        }
        cmd.stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null());
        #[cfg(target_os = "windows")]
        cmd.creation_flags(0x0800_0000);
        cmd.spawn().map_err(|e| format!("SPAWN_FAILED: {}: {}", resolved, e))?;
        Ok(())
    })
    .await
    .map_err(|e| format!("spawn_detached task failed: {}", e))?
}

// Reveal a folder in the OS file browser: Finder (macOS), Explorer (Windows),
// or the default file manager (Linux). The Tauri shell `open` plugin can fail
// silently on raw directory paths; spawning the OS opener directly is
// reliable. Returns an error if the path doesn't exist (so the caller can
// surface it) — never opens the wrong thing.
#[tauri::command]
async fn reveal_in_finder(path: String) -> Result<(), String> {
    // The exists() probe and the OS-opener spawn are both blocking filesystem /
    // process work — blocking pool (check-async-blocking).
    tauri::async_runtime::spawn_blocking(move || {
        let p = std::path::Path::new(&path);
        if !p.exists() {
            return Err(format!("PATH_NOT_FOUND: {}", path));
        }
        #[cfg(target_os = "macos")]
        {
            // `open <dir>` opens it in Finder; `open -R` would reveal it in its
            // parent. We open the directory itself so the user sees its contents.
            Command::new("open").arg(&path).spawn().map_err(|e| format!("OPEN_FAILED: {e}"))?;
        }
        #[cfg(target_os = "windows")]
        {
            // Explorer wants backslashes; a directory opens directly, a file is
            // revealed via /select,. Explorer exits 1 even on success, so this is
            // spawn-and-forget (no status check).
            let win_path = path.replace('/', "\\");
            let mut cmd = Command::new("explorer.exe");
            // CREATE_NO_WINDOW on every Windows spawn (AGENTS.md rule #9). Explorer
            // is a GUI app so nothing flashes today, but the invariant is "every
            // Command::new is flagged" — an unflagged site is the one that gets
            // copy-pasted into a console-app spawn later.
            cmd.creation_flags(0x0800_0000);
            if p.is_dir() {
                cmd.arg(&win_path);
            } else {
                cmd.arg(format!("/select,{win_path}"));
            }
            cmd.spawn().map_err(|e| format!("OPEN_FAILED: {e}"))?;
        }
        #[cfg(target_os = "linux")]
        {
            let target = if p.is_dir() {
                path.clone()
            } else {
                p.parent().map(|d| d.to_string_lossy().to_string()).unwrap_or_else(|| path.clone())
            };
            Command::new("xdg-open").arg(&target).spawn().map_err(|e| format!("OPEN_FAILED: {e}"))?;
        }
        Ok(())
    })
    .await
    .map_err(|e| format!("reveal_in_finder task failed: {}", e))?
}

// Create a worktree in "<project>/.chatoss/worktrees/<branch>" and return its
// absolute path. Creates the branch from `start_point` (default HEAD) unless it
// already exists AND `reuse_branch` is set — then checks the existing branch
// out in the worktree. The .chatoss/ dot-folder is hidden from list_dir/search
// and auto-added to .git/info/exclude so git ignores it.
#[tauri::command]
async fn git_worktree_add(
    window: tauri::Window,
    state: tauri::State<'_, ProjectRoot>,
    req: GitWorktreeAddRequest,
    root: Option<String>,
) -> Result<WorktreeInfo, String> {
    let root = git_op_root(&state, window.label(), root)?;
    git_blocking(move || {
        ensure_repo(&root)?;
        let branch = req.branch.trim();
        if branch.is_empty() {
            return Err("INVALID_NAME: a branch name is required".to_string());
        }
        let component = sanitize_worktree_component(
            req.folder.as_deref().map(str::trim).filter(|s| !s.is_empty()).unwrap_or(branch),
        );
        if component.is_empty() || component == "." || component == ".." {
            return Err("INVALID_NAME: that branch name doesn't map to a usable folder".to_string());
        }
        let parent = worktree_parent_dir(&root);
        fs::create_dir_all(&parent)
            .map_err(|e| format!("GIT_ERROR: failed to create worktrees folder {}: {}", parent.display(), e))?;
        // Hide the .chatoss/ folder from git (repo-local exclude + .gitignore if
        // present) so the worktrees folder is never tracked or committed.
        ensure_worktree_ignored(&root, !req.exclude_only);
        let target = parent.join(&component);
        let target_str = target.to_string_lossy().to_string();

        // If a folder already exists at the target, git will refuse. Try to adopt it
        // if it's already a worktree of this repo on the right branch; otherwise fail.
        let branch_exists = run_git(&root, &["show-ref", "--verify", &format!("refs/heads/{}", branch)])
            .map(|o| o.status.success())
            .unwrap_or(false);

        let args: Vec<String> = if branch_exists {
            if !req.reuse_branch {
                return Err(format!(
                    "BRANCH_EXISTS: the branch '{}' already exists. Pass reuse_branch to check it out in the worktree, or pick a new branch name.",
                    branch
                ));
            }
            // Reuse the existing branch in a fresh worktree.
            vec!["worktree".to_string(), "add".to_string(), target_str.clone(), branch.to_string()]
        } else {
            // Create the branch from the start point and check it out in the worktree.
            let start = req.start_point.as_deref().map(str::trim).filter(|s| !s.is_empty()).unwrap_or("HEAD");
            vec![
                "worktree".to_string(),
                "add".to_string(),
                "-b".to_string(),
                branch.to_string(),
                target_str.clone(),
                start.to_string(),
            ]
        };
        let args_ref: Vec<&str> = args.iter().map(String::as_str).collect();
        let out = run_git(&root, &args_ref)?;
        if !out.status.success() {
            let err = git_stderr(&out);
            let lower = err.to_lowercase();
            if lower.contains("already exists") && lower.contains("branch") {
                return Err(format!("BRANCH_EXISTS: {}", err));
            }
            if lower.contains("already exists") {
                return Err(format!("WORKTREE_PATH_EXISTS: {}", err));
            }
            if lower.contains("invalid reference") || lower.contains("not a commit") || lower.contains("did not match") {
                return Err(format!("INVALID_START_POINT: {}", err));
            }
            return Err(format!("GIT_ERROR: {}", err));
        }

        Ok(WorktreeInfo {
            mtime_ms: fs::metadata(&target)
                .and_then(|m| m.modified())
                .ok()
                .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                .map(|d| d.as_millis() as u64),
            path: target_str,
            branch: Some(branch.to_string()),
            is_main: false,
        })
    })
    .await
}

// Remove a worktree by path. Refuses to remove the repo's main working tree
// (the project itself) and, unless `force`, a dirty/unmerged worktree — same
// guards `git worktree remove` enforces, surfaced as tagged errors.
#[tauri::command]
async fn git_worktree_remove(
    window: tauri::Window,
    state: tauri::State<'_, ProjectRoot>,
    req: GitWorktreeRemoveRequest,
    root: Option<String>,
) -> Result<(), String> {
    let root = git_op_root(&state, window.label(), root)?;
    git_blocking(move || {
        ensure_repo(&root)?;
        let target = PathBuf::from(req.path.trim());
        if target.as_os_str().is_empty() {
            return Err("INVALID_NAME: a worktree path is required".to_string());
        }
        // Never let the agent remove the main checkout out from under the user.
        let main_root = fs::canonicalize(&root).map(simplify_path).unwrap_or_else(|_| root.clone());
        let target_canon = fs::canonicalize(&target).map(simplify_path).unwrap_or_else(|_| target.clone());
        if target_canon == main_root {
            return Err("MAIN_WORKTREE: refusing to remove the project's main working tree".to_string());
        }
        let path_str = target.to_string_lossy().to_string();
        let mut args = vec!["worktree", "remove"];
        if req.force {
            args.push("--force");
        }
        args.push(&path_str);
        let out = run_git(&root, &args)?;
        if out.status.success() {
            return Ok(());
        }
        let err = git_stderr(&out);
        let lower = err.to_lowercase();
        if lower.contains("is not a working tree") || lower.contains("not a working tree") {
            Err(format!("NO_SUCH_WORKTREE: {}", err))
        } else if lower.contains("contains modified or untracked") || lower.contains("is dirty") || lower.contains("use --force") {
            Err(format!("DIRTY_WORKTREE: {}", err))
        } else {
            Err(format!("GIT_ERROR: {}", err))
        }
    })
    .await
}

// The footer ChatOSS appends to commit messages IT authors (Kanban card 5: "Have
// ChatOSS agents say `Built with ChatOSS.ai` like Claude Code does in git
// commits"). Deliberately NOT a "Co-Authored-By" trailer — AGENTS.md golden rule
// 5 forbids that one outright, so this is a distinct, ChatOSS-specific line
// instead, styled after (not copied from) how Claude Code marks its own commits.
const CHATOSS_COMMIT_TRAILER: &str = "Built with ChatOSS.ai";

// Append CHATOSS_COMMIT_TRAILER as a git trailer (a blank line, then the footer)
// unless `message` already ends with it — idempotent, so re-running this on its
// own output (or on a message a caller already stamped) never doubles the
// footer. This is the ONLY place a commit message gets stamped, and it is
// called from exactly the two Rust commands that make commits on the user's
// behalf: `git_merge_branch` (below) and `git_worktree_commit`. Deliberately
// NOT a `prepare-commit-msg` hook — a hook fires for the user's OWN commits too
// (e.g. via the terminal or another Git GUI), and this must never touch those.
fn with_chatoss_trailer(message: &str) -> String {
    let trimmed = message.trim_end();
    let stamped_suffix = format!("\n\n{}", CHATOSS_COMMIT_TRAILER);
    if trimmed == CHATOSS_COMMIT_TRAILER || trimmed.ends_with(&stamped_suffix) {
        trimmed.to_string()
    } else {
        format!("{}{}", trimmed, stamped_suffix)
    }
}

// Merge a branch (the worktree's branch) into the parent branch in the main
// checkout. Returns the merge result so the caller (a "Merge agent") can handle
// conflicts. The merge runs with --no-ff so the merge commit clearly records the
// worktree branch.
//
// 🔴 Dirty-destination handling (the "pre-merge overwrite abort" fix). The main
// checkout (the destination) may have UNCOMMITTED, in-progress work that touches
// files this merge would bring in. Without handling, git aborts BEFORE the merge
// starts with "Your local changes to the following files would be overwritten by
// merge" — a pre-merge guard, NOT a merge conflict, so no Merge agent runs and
// the user is left staring at a raw error. To handle it gracefully we:
//   1. Compute the files the branch changed (vs the merge base with into_branch)
//      — the set the merge would write — and intersect them with the destination's
//      dirty files (modified, staged, AND untracked). Only the OVERLAP risks an
//      overwrite; other dirty files are left untouched.
//   2. If the overlap is non-empty, `git stash push -u -- <overlap>` stashes
//      exactly those files (tracked edits + untracked), preserving the user's
//      in-progress work out of the working tree.
//   3. Check out the parent + `git merge --no-ff`.
//   4. On a clean merge, `git stash pop` restores the stashed work on top of the
//      merged result. If the pop conflicts (the merge changed the same lines the
//      stashed work changed) that is a REAL conflict → reported as conflict_kind
//      "stash_pop" so a Merge agent resolves it (the merge itself is committed;
//      the repo is NOT in a merging state, so the agent commits normally).
//   5. If the `git merge` itself conflicts, we do NOT pop the stash onto a
//      conflicted tree — we leave it safe (stash_pending=true) and report
//      conflict_kind "merge". A Merge agent resolves the merge; afterward the
//      stash can be popped to restore the user's in-progress work.
// The stashed work is NEVER silently lost: if anything between the stash and a
// successful merge fails, the stash is popped back (or left in place + reported)
// before returning an error.
#[tauri::command]
async fn git_merge_branch(
    window: tauri::Window,
    state: tauri::State<'_, ProjectRoot>,
    branch: String,
    into_branch: String,
    root: Option<String>,
) -> Result<MergeResult, String> {
    let root = git_op_root(&state, window.label(), root)?;
    git_blocking(move || {
        ensure_repo(&root)?;
        let branch = branch.trim();
        let into_branch = into_branch.trim();
        if branch.is_empty() || into_branch.is_empty() {
            return Err("INVALID_NAME: both branch and into_branch are required".to_string());
        }
        if branch == into_branch {
            return Err("INVALID_NAME: cannot merge a branch into itself".to_string());
        }

    // ── Step 1: find the destination files the merge would overwrite that are
    //    also dirty in the main checkout (the overlap that triggers git's
    //    pre-merge "local changes would be overwritten" abort). ──────────────
    // Files the branch brings in = files changed on `branch` since its merge base
    // with `into_branch` (the three-dot diff). These are exactly the paths the
    // merge would write into the destination working tree.
    let merge_base_out = run_git(&root, &["merge-base", into_branch, branch])?;
    let merge_base = if merge_base_out.status.success() {
        String::from_utf8_lossy(&merge_base_out.stdout).trim().to_string()
    } else {
        // No common ancestor (unrelated histories): fall back to the branch tip so
        // the diff lists every file on the branch. Rare; keeps the flow safe.
        branch.to_string()
    };
    let changed_out = run_git(&root, &["diff", "--name-only", &merge_base, branch])?;
    let branch_changed: Vec<String> = String::from_utf8_lossy(&changed_out.stdout)
        .lines()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .collect();

    // Destination dirty files = unstaged tracked mods ∪ staged mods ∪ untracked
    // (non-ignored). `git status --porcelain` covers all three in one pass; the
    // path is columns 4+ (after the two status chars + one space).
    let stashed_files: Vec<String> = if branch_changed.is_empty() {
        vec![]
    } else {
        let status_out = run_git(&root, &["status", "--porcelain"])?;
        let dirty: HashSet<String> = String::from_utf8_lossy(&status_out.stdout)
            .lines()
            .map(|line| line[3..].trim().to_string())
            .filter(|s| !s.is_empty())
            .collect();
        // Keep the overlap in the branch_changed order for a stable, readable list.
        branch_changed
            .iter()
            .filter(|f| dirty.contains(*f))
            .cloned()
            .collect()
    };

    // ── Step 2: stash the overlapping dirty files (if any) out of the working
    //    tree so the merge can proceed without overwriting them. `-u` includes
    //    untracked files the merge would add. ────────────────────────────────
    let mut stashed = false;
    if !stashed_files.is_empty() {
        let mut stash_args = vec!["stash", "push", "-u", "-m", "ChatOSS: stash before worktree merge"];
        let owned: Vec<String> = stashed_files.iter().cloned().collect();
        let refs: Vec<&str> = owned.iter().map(|s| s.as_str()).collect();
        stash_args.extend(refs);
        let stash_out = run_git(&root, &stash_args)?;
        let stash_err = git_stderr(&stash_out);
        let stash_lower = stash_err.to_lowercase();
        if stash_out.status.success() {
            // git stash prints "Saved working directory and index state …" on
            // success; "No local changes to save" means nothing matched (the
            // dirty listing raced or the files were already clean) — treat as no
            // stash so we never try to pop a non-existent stash.
            stashed = !stash_lower.contains("no local changes to save");
        } else if stash_lower.contains("no local changes to save") {
            stashed = false;
        } else {
            // Stash failed for a real reason (e.g. a merge is already in progress).
            // Nothing has been altered yet — surface the error, keep the worktree
            // intact (caller's responsibility), and do not attempt the merge.
            return Err(format!("GIT_ERROR: could not stash destination changes before merge: {}", stash_err));
        }
    }

    // Helper to restore a stashed state on a failure path so the user's
    // in-progress work is never stranded silently. Pops the top stash (which we
    // just created) and ignores the pop result — a pop conflict here is itself a
    // recoverable mess we surface as an error rather than discarding.
    let restore_stash = |root: &Path, made_stash: bool| -> Option<String> {
        if !made_stash {
            return None;
        }
        let pop = run_git(root, &["stash", "pop"]);
        match pop {
            Ok(o) if o.status.success() => None,
            Ok(o) => Some(format!(" (and restoring the stashed work failed: {})", git_stderr(&o))),
            Err(e) => Some(format!(" (and restoring the stashed work failed: {})", e)),
        }
    };

    // ── Step 3: check out the parent branch in the main checkout, then merge. ─
    let checkout = run_git(&root, &["checkout", into_branch])?;
    if !checkout.status.success() {
        let msg = format!("failed to checkout {}: {}", into_branch, git_stderr(&checkout));
        if let Some(extra) = restore_stash(&root, stashed) {
            return Err(format!("GIT_ERROR: {}{}", msg, extra));
        }
        return Err(format!("GIT_ERROR: {}", msg));
    }
    // Merge with --no-ff to preserve the worktree branch's history. The message
    // carries the ChatOSS trailer (see with_chatoss_trailer) since this command
    // is one of the two places ChatOSS commits on the user's behalf.
    let merge_message = with_chatoss_trailer(&format!("Merge worktree branch '{}' into {}", branch, into_branch));
    let out = run_git(&root, &["merge", "--no-ff", "-m", &merge_message, branch])?;

    if out.status.success() {
        // ── Step 4: clean merge — restore the stashed work on top of it. ──────
        if !stashed {
            return Ok(MergeResult { ok: true, conflicts: vec![], conflict_kind: None, stashed_files, stash_pending: false });
        }
        let pop = run_git(&root, &["stash", "pop"])?;
        if pop.status.success() {
            // Merge clean AND stashed work restored cleanly — the ideal outcome.
            return Ok(MergeResult { ok: true, conflicts: vec![], conflict_kind: None, stashed_files, stash_pending: false });
        }
        let pop_err = git_stderr(&pop);
        let pop_lower = pop_err.to_lowercase();
        // A stash-pop conflict leaves conflict markers in the working tree but the
        // merge itself is committed (no MERGE_HEAD). This is a REAL conflict a
        // Merge agent can resolve — report it as conflict_kind "stash_pop".
        if pop_lower.contains("conflict") {
            let status = run_git(&root, &["status", "--porcelain"])?;
            let conflicts = conflicted_files(&String::from_utf8_lossy(&status.stdout));
            // The pop failed with conflicts; the stash entry is NOT dropped by git,
            // so it still exists. Drop it now (the conflicts are in the working
            // tree) so we don't leave a dangling stash the agent would re-pop and
            // re-conflict. Keep stashed_files so the caller can tell the user what
            // was in the stash.
            let _drop = run_git(&root, &["stash", "drop"]);
            return Ok(MergeResult { ok: false, conflicts, conflict_kind: Some("stash_pop".to_string()), stashed_files, stash_pending: false });
        }
        // Non-conflict pop failure (e.g. dirty index). The stash still exists; leave
        // it safe and surface the error so the user can recover it with `git stash`.
        return Err(format!("GIT_ERROR: merge succeeded but restoring stashed destination work failed: {} (your stashed work is safe in `git stash` — run `git stash pop` to retry).", pop_err));
    }

    // ── Step 5: the `git merge` itself failed. ───────────────────────────────
    let err = git_stderr(&out);
    let lower = err.to_lowercase();
    if lower.contains("conflict") || lower.contains("merge conflict") {
        // Mid-merge conflict: the repo is in a merging state. Do NOT pop the stash
        // onto a conflicted tree — leave it safe and tell the caller (via
        // stash_pending) that a stash exists to pop AFTER the Merge agent resolves
        // and commits the merge.
        let status = run_git(&root, &["status", "--porcelain"])?;
        let conflicts = conflicted_files(&String::from_utf8_lossy(&status.stdout));
        return Ok(MergeResult { ok: false, conflicts, conflict_kind: Some("merge".to_string()), stashed_files, stash_pending: stashed });
    }
    // Any other merge error (not a conflict). Restore the stash if we made one so
    // the user's in-progress work is back in the tree, then surface the error.
    if let Some(extra) = restore_stash(&root, stashed) {
        return Err(format!("GIT_ERROR: {}{}", err, extra));
    }
    Err(format!("GIT_ERROR: {}", err))
    })
    .await
}

// Delete a branch (the worktree's branch) after the worktree folder is removed.
// Refuses to delete the currently checked-out branch. Used by the "Delete
// worktree" action to clean up both the folder and the branch ref.
#[tauri::command]
async fn git_delete_branch(
    window: tauri::Window,
    state: tauri::State<'_, ProjectRoot>,
    branch: String,
    root: Option<String>,
) -> Result<(), String> {
    let root = git_op_root(&state, window.label(), root)?;
    git_blocking(move || {
        ensure_repo(&root)?;
        let branch = branch.trim();
        if branch.is_empty() {
            return Err("INVALID_NAME: a branch name is required".to_string());
        }
        let out = run_git(&root, &["branch", "-D", branch])?;
        if !out.status.success() {
            let err = git_stderr(&out);
            let lower = err.to_lowercase();
            if lower.contains("not found") || lower.contains("no branch") {
                return Err(format!("NO_SUCH_BRANCH: {}", err));
            }
            if lower.contains("checked out") || lower.contains("currently checked out") {
                return Err(format!("BRANCH_CHECKED_OUT: {}", err));
            }
            return Err(format!("GIT_ERROR: {}", err));
        }
        Ok(())
    })
    .await
}

// Commit any uncommitted changes in a worktree onto its checked-out branch, so
// the work survives `git worktree remove` and a subsequent merge. Runs `git add
// -A` then `git commit` with a generated message IN THE WORKTREE DIRECTORY (not
// the main root), so it captures exactly that worktree's working-tree state.
// Returns committed=true when a commit was made, false when the worktree was
// already clean (nothing to commit). Errors are tagged GIT_ERROR. This is the
// "commit before merge" safeguard: it MUST run before `git_worktree_remove` in a
// merge flow, otherwise force-removing a dirty worktree silently destroys the
// agent's uncommitted edits (the 2025 worktree-merge data-loss bug).
#[tauri::command]
async fn git_worktree_commit(
    window: tauri::Window,
    state: tauri::State<'_, ProjectRoot>,
    path: String,
    message: Option<String>,
    root: Option<String>,
) -> Result<WorktreeCommitResult, String> {
    let root = git_op_root(&state, window.label(), root)?;
    git_blocking(move || {
        ensure_repo(&root)?;
        let target = PathBuf::from(path.trim());
        if target.as_os_str().is_empty() {
            return Err("INVALID_NAME: a worktree path is required".to_string());
        }
        // Never operate on the main checkout from this command — it is a worktree
        // safeguard. (The main root shares the repo, so a stray commit there would
        // land on whatever branch the user has checked out in the main tree.)
        let main_root = fs::canonicalize(&root).map(simplify_path).unwrap_or_else(|_| root.clone());
        let target_canon = fs::canonicalize(&target).map(simplify_path).unwrap_or_else(|_| target.clone());
        if target_canon == main_root {
            return Err("MAIN_WORKTREE: refusing to commit the project's main working tree".to_string());
        }
        if !target.is_dir() {
            return Err(format!("NO_SUCH_WORKTREE: {} is not a directory", target.display()));
        }
        // Fast path: if the worktree is clean, there is nothing to commit and the
        // merge can proceed against the branch's existing commits.
        let status = run_git(&target, &["status", "--porcelain"])?;
        if !status.status.success() {
            return Err(format!("GIT_ERROR: git status failed: {}", git_stderr(&status)));
        }
        let clean = String::from_utf8_lossy(&status.stdout).trim().is_empty();
        if clean {
            return Ok(WorktreeCommitResult { committed: false, message: "Worktree is clean — nothing to commit.".to_string() });
        }
        // Stage everything in the worktree, then commit onto its checked-out branch.
        let add = run_git(&target, &["add", "-A"])?;
        if !add.status.success() {
            return Err(format!("GIT_ERROR: git add failed: {}", git_stderr(&add)));
        }
        let commit_message = message.as_deref().map(str::trim).filter(|s| !s.is_empty()).unwrap_or("WIP: commit uncommitted work before merge").to_string();
        // This command always makes the commit ITSELF (never the user), so it
        // always stamps the ChatOSS trailer — see with_chatoss_trailer.
        let commit_message = with_chatoss_trailer(&commit_message);
        let commit = run_git(&target, &["commit", "-m", &commit_message])?;
        if !commit.status.success() {
            let err = git_stderr(&commit);
            let lower = err.to_lowercase();
            // `git commit` exits non-zero with "nothing to commit" when the staged
            // changes are identical to HEAD (e.g. add -A staged then unstaged in the
            // same index). Treat that as clean rather than an error.
            if lower.contains("nothing to commit") || lower.contains("no changes") {
                return Ok(WorktreeCommitResult { committed: false, message: "Nothing to commit (already up to date).".to_string() });
            }
            return Err(format!("GIT_ERROR: git commit failed: {}", err));
        }
        Ok(WorktreeCommitResult { committed: true, message: commit_message })
    })
    .await
}
//
// Previously these files lived under ~/Documents/ChatOSS so the user could browse
// them, but macOS gates Documents behind a TCC permission prompt and resets that
// grant whenever the signing identity/bundle changes — causing a permission
// dialog on every launch. Application Support requires no permission prompt and
// still keeps the data safe and backup-able by the OS.
//
// Deliberately SEPARATE from read_file/write_file above: those are confined to the
// open project folder for the Code agent. The frontend only ever passes hardcoded
// bare filenames (chat.json, …); we still validate the name so a caller can never
// escape the ChatOSS folder.
// ---------------------------------------------------------------------------

const APP_DATA_SUBDIR: &str = "ChatOSS";

// Resolve <app_data_dir>/ChatOSS, creating it (and any missing parents) if needed.
fn app_data_root(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    let base = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("Failed to resolve the application data directory: {}", e))?;
    let dir = base.join(APP_DATA_SUBDIR);
    fs::create_dir_all(&dir).map_err(|e| format!("Failed to create {}: {}", dir.display(), e))?;
    Ok(dir)
}

// Resolve a caller-supplied relative name (e.g. "chat.json" or "Backups/chat.json")
// to a path INSIDE the ChatOSS folder. Every component must be a normal segment, so
// absolute paths, "..", ".", and Windows path prefixes are all rejected — the result
// can never escape the ChatOSS root. Names are hardcoded by the frontend; this is
// defense-in-depth and works cross-platform (Path::components handles / and \).
fn resolve_app_data_path(app: &tauri::AppHandle, name: &str) -> Result<PathBuf, String> {
    let trimmed = name.trim();
    if trimmed.is_empty() {
        return Err("No app-data file name was given.".to_string());
    }
    let rel = Path::new(trimmed);
    for component in rel.components() {
        if !matches!(component, std::path::Component::Normal(_)) {
            return Err(format!("Invalid app-data file name: {:?}", name));
        }
    }
    Ok(app_data_root(app)?.join(rel))
}

// Return the absolute path of the ChatOSS data folder (created on demand), so the
// frontend can show the user where their content lives.
#[tauri::command]
async fn app_data_dir(app: tauri::AppHandle) -> Result<String, String> {
    // app_data_root mkdirs — blocking pool (check-async-blocking).
    tauri::async_runtime::spawn_blocking(move || Ok(app_data_root(&app)?.to_string_lossy().to_string()))
        .await
        .map_err(|e| format!("app_data_dir task failed: {}", e))?
}

// One-time migration from the legacy ~/Documents/ChatOSS location to the new
// application-data directory (~/Library/Application Support/<bundle-id>/ChatOSS).
// Called at app startup before any reconcile reads. It copies every file while
// preserving the directory tree, but it never overwrites an existing file at the
// destination. After a successful migration it renames the legacy folder to
// ChatOSS.migrated so the operation is idempotent and the user's old data stays
// visible (but no longer used). If no legacy folder exists, this is a no-op.
fn migrate_legacy_documents_data(app: &tauri::AppHandle) -> Result<(), String> {
    let legacy = app
        .path()
        .document_dir()
        .map_err(|e| format!("Failed to resolve Documents for migration: {}", e))?
        .join(APP_DATA_SUBDIR);
    if !legacy.exists() {
        return Ok(());
    }

    let target = app_data_root(app)?;
    if !target.exists() {
        return Ok(());
    }

    fn copy_dir_contents(src: &std::path::Path, dst: &std::path::Path) -> Result<(), std::io::Error> {
        for entry in fs::read_dir(src)? {
            let entry = entry?;
            let src_path = entry.path();
            let dst_path = dst.join(entry.file_name());
            if src_path.is_dir() {
                fs::create_dir_all(&dst_path)?;
                copy_dir_contents(&src_path, &dst_path)?;
            } else if src_path.is_file() && !dst_path.exists() {
                fs::copy(&src_path, &dst_path)?;
            }
        }
        Ok(())
    }

    let _ = copy_dir_contents(&legacy, &target);

    let migrated = legacy.with_extension("migrated");
    let _ = fs::rename(&legacy, migrated);
    Ok(())
}

// Read one app-data file (relative path within ChatOSS). Ok(None) (not an error)
// when the file doesn't exist yet, so a fresh user / missing backup falls back to
// defaults rather than surfacing an error.
#[tauri::command]
async fn read_app_data(app: tauri::AppHandle, name: String) -> Result<Option<String>, String> {
    // File read (plus the mkdir inside resolve_app_data_path) — blocking pool
    // (check-async-blocking: the v1.9.14 launch-freeze class).
    tauri::async_runtime::spawn_blocking(move || {
        let path = resolve_app_data_path(&app, &name)?;
        match fs::read_to_string(&path) {
            Ok(content) => Ok(Some(content)),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
            Err(e) => Err(format!("Failed to read {}: {}", path.display(), e)),
        }
    })
    .await
    .map_err(|e| format!("read_app_data task failed: {}", e))?
}

// fs::rename with a short retry on Windows: antivirus / Search Indexer briefly
// holding the freshly-written target open makes MoveFileEx fail with a sharing
// violation — a well-known transient on high-frequency atomic writes. Single
// attempt (unchanged behavior) on macOS/Linux.
fn rename_with_retry(from: &Path, to: &Path) -> std::io::Result<()> {
    let mut last_err = None;
    for attempt in 0..5u64 {
        match fs::rename(from, to) {
            Ok(()) => return Ok(()),
            Err(e) => {
                last_err = Some(e);
                if !cfg!(target_os = "windows") {
                    break;
                }
                if attempt < 4 {
                    std::thread::sleep(std::time::Duration::from_millis(20 * (attempt + 1)));
                }
            }
        }
    }
    Err(last_err.expect("rename_with_retry: no attempt was made"))
}

// Write one app-data file atomically: ensure the parent dir exists (e.g. Backups/),
// write a temp sibling, then rename over the target — so a crash mid-write can never
// leave a half-written/truncated file. fs::rename replaces an existing target on both
// Unix and Windows.
#[tauri::command]
async fn write_app_data(app: tauri::AppHandle, name: String, content: String) -> Result<(), String> {
    // Atomic-write sequence is all filesystem work — blocking pool.
    tauri::async_runtime::spawn_blocking(move || {
        let target = resolve_app_data_path(&app, &name)?;
        let parent = target
            .parent()
            .ok_or_else(|| format!("Invalid app-data path: {:?}", name))?;
        fs::create_dir_all(parent).map_err(|e| format!("Failed to create {}: {}", parent.display(), e))?;
        let file_name = target
            .file_name()
            .and_then(|f| f.to_str())
            .ok_or_else(|| format!("Invalid app-data file name: {:?}", name))?;
        let tmp = parent.join(format!(".{}.tmp", file_name));
        fs::write(&tmp, content.as_bytes()).map_err(|e| format!("Failed to write {}: {}", tmp.display(), e))?;
        rename_with_retry(&tmp, &target).map_err(|e| {
            let _ = fs::remove_file(&tmp);
            format!("Failed to finalize {}: {}", target.display(), e)
        })?;
        Ok(())
    })
    .await
    .map_err(|e| format!("write_app_data task failed: {}", e))?
}

// ---------------------------------------------------------------------------
// Rolling log file (RC-8) — there was NO ChatOSS log to read after a failure.
// Appends one line to <app-data-dir>/Logs/chatoss.log, rotating to
// chatoss.log.1 past ~1MB so the log can never grow without bound. The
// frontend (lib/chatossLog.ts) routes update/install failures here.
// ---------------------------------------------------------------------------

const LOG_MAX_BYTES: u64 = 1_000_000;

#[tauri::command]
async fn append_log(app: tauri::AppHandle, line: String) -> Result<(), String> {
    // Rotation + read-then-write is all filesystem work — blocking pool.
    tauri::async_runtime::spawn_blocking(move || {
        let base = app
            .path()
            .app_data_dir()
            .map_err(|e| format!("Failed to resolve the Application Support directory: {}", e))?;
        let dir = base.join("Logs");
        fs::create_dir_all(&dir).map_err(|e| format!("Failed to create {}: {}", dir.display(), e))?;
        let path = dir.join("chatoss.log");
        if let Ok(meta) = fs::metadata(&path) {
            if meta.len() > LOG_MAX_BYTES {
                let rotated = dir.join("chatoss.log.1");
                let _ = fs::remove_file(&rotated);
                let _ = fs::rename(&path, &rotated);
            }
        }
        let stamp = chrono::Utc::now().format("%Y-%m-%dT%H:%M:%SZ");
        let mut content = format!("[{}] {}\n", stamp, line);
        if let Ok(existing) = fs::read_to_string(&path) {
            content = format!("{}{}", existing, content);
        }
        fs::write(&path, content).map_err(|e| format!("Failed to write {}: {}", path.display(), e))?;
        Ok(())
    })
    .await
    .map_err(|e| format!("append_log task failed: {}", e))?
}

// ---------------------------------------------------------------------------
// Safety-net persistence under ~/Library/Application Support/<bundle-id>/Backups.
//
// Deliberately a SECOND copy of the same content backups that live under
// ~/Documents/ChatOSS/Backups: macOS gates Documents behind a TCC permission
// prompt, and replacing the (ad-hoc-signed) app bundle on a deploy resets that
// grant — so on the FIRST launch after every reinstall, the Documents backups are
// unreadable until the user clicks Allow. That is exactly the launch where the
// startup reconcile needs a durable copy (WKWebView can hand the fresh process a
// stale localStorage snapshot), and on 2026-07-02 the combination lost a
// conversation: reconcile read nothing (TCC pending), then the throttled backup
// writes mirrored the stale state over the good Documents file. Application
// Support needs NO permission prompt, ever — this copy is the one the reconcile
// can always count on. The Documents copy remains the user-browsable mirror.
// ---------------------------------------------------------------------------

// Resolve the TCC-free internal data root (created on demand).
fn safe_data_root(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    let base = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("Failed to resolve the Application Support directory: {}", e))?;
    fs::create_dir_all(&base).map_err(|e| format!("Failed to create {}: {}", base.display(), e))?;
    Ok(base)
}

// Same traversal validation as resolve_app_data_path, against the safe root.
fn resolve_safe_data_path(app: &tauri::AppHandle, name: &str) -> Result<PathBuf, String> {
    let trimmed = name.trim();
    if trimmed.is_empty() {
        return Err("No safe-data file name was given.".to_string());
    }
    let rel = Path::new(trimmed);
    for component in rel.components() {
        if !matches!(component, std::path::Component::Normal(_)) {
            return Err(format!("Invalid safe-data file name: {:?}", name));
        }
    }
    Ok(safe_data_root(app)?.join(rel))
}

// Read one safety-net file. Ok(None) when it doesn't exist (fresh install).
#[tauri::command]
async fn read_safe_data(app: tauri::AppHandle, name: String) -> Result<Option<String>, String> {
    // File read — blocking pool (check-async-blocking).
    tauri::async_runtime::spawn_blocking(move || {
        let path = resolve_safe_data_path(&app, &name)?;
        match fs::read_to_string(&path) {
            Ok(content) => Ok(Some(content)),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
            Err(e) => Err(format!("Failed to read {}: {}", path.display(), e)),
        }
    })
    .await
    .map_err(|e| format!("read_safe_data task failed: {}", e))?
}

// Write one safety-net file atomically (same tmp+rename pattern as write_app_data).
#[tauri::command]
async fn write_safe_data(app: tauri::AppHandle, name: String, content: String) -> Result<(), String> {
    // Atomic-write sequence is all filesystem work — blocking pool.
    tauri::async_runtime::spawn_blocking(move || {
        let target = resolve_safe_data_path(&app, &name)?;
        let parent = target
            .parent()
            .ok_or_else(|| format!("Invalid safe-data path: {:?}", name))?;
        fs::create_dir_all(parent).map_err(|e| format!("Failed to create {}: {}", parent.display(), e))?;
        let file_name = target
            .file_name()
            .and_then(|f| f.to_str())
            .ok_or_else(|| format!("Invalid safe-data file name: {:?}", name))?;
        let tmp = parent.join(format!(".{}.tmp", file_name));
        fs::write(&tmp, content.as_bytes()).map_err(|e| format!("Failed to write {}: {}", tmp.display(), e))?;
        rename_with_retry(&tmp, &target).map_err(|e| {
            let _ = fs::remove_file(&tmp);
            format!("Failed to finalize {}: {}", target.display(), e)
        })?;
        Ok(())
    })
    .await
    .map_err(|e| format!("write_safe_data task failed: {}", e))?
}

// Delete one app-data file (used to clean up the legacy top-level files left by the
// earlier files-only build, now that backups live under Backups/). Missing file is
// success, so it's safe to call unconditionally.
#[tauri::command]
async fn delete_app_data(app: tauri::AppHandle, name: String) -> Result<(), String> {
    // File delete — blocking pool.
    tauri::async_runtime::spawn_blocking(move || {
        let target = resolve_app_data_path(&app, &name)?;
        match fs::remove_file(&target) {
            Ok(()) => Ok(()),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(e) => Err(format!("Failed to delete {}: {}", target.display(), e)),
        }
    })
    .await
    .map_err(|e| format!("delete_app_data task failed: {}", e))?
}

// Export/import the full content bundle to/from a user-chosen path. Unlike write_app_data
// (rooted at the application-data directory) and read_file/write_file (confined to the
// open project), these are intentionally UNCONFINED: the path comes straight from the
// native save/open dialog the user just drove, so writing/reading exactly there is the
// whole point. Used by the File → Export/Import ChatOSS Data menu items.
#[tauri::command]
async fn export_data(path: String, content: String) -> Result<(), String> {
    // User-chosen file write (can be the whole content bundle) — blocking pool.
    tauri::async_runtime::spawn_blocking(move || {
        fs::write(&path, content.as_bytes()).map_err(|e| format!("Failed to write {}: {}", path, e))
    })
    .await
    .map_err(|e| format!("export_data task failed: {}", e))?
}

#[tauri::command]
async fn import_data(path: String) -> Result<String, String> {
    // Same, read side.
    tauri::async_runtime::spawn_blocking(move || {
        fs::read_to_string(&path).map_err(|e| format!("Failed to read {}: {}", path, e))
    })
    .await
    .map_err(|e| format!("import_data task failed: {}", e))?
}

// Binary siblings of export_data/import_data, base64-framed so raw bytes
// (.aip zip archives, PDFs, images) survive the JSON invoke boundary. Same
// unconfined-by-design rule: the path always comes from a native dialog.
#[tauri::command]
async fn export_data_b64(path: String, content_b64: String) -> Result<(), String> {
    use base64::Engine;
    // Base64 decode is cheap and can stay; the write is the blocking part.
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(content_b64.as_bytes())
        .map_err(|e| format!("Invalid base64 payload: {}", e))?;
    tauri::async_runtime::spawn_blocking(move || {
        fs::write(&path, bytes).map_err(|e| format!("Failed to write {}: {}", path, e))
    })
    .await
    .map_err(|e| format!("export_data_b64 task failed: {}", e))?
}

#[tauri::command]
async fn import_data_b64(path: String) -> Result<String, String> {
    use base64::Engine;
    tauri::async_runtime::spawn_blocking(move || {
        let bytes = fs::read(&path).map_err(|e| format!("Failed to read {}: {}", path, e))?;
        Ok(base64::engine::general_purpose::STANDARD.encode(bytes))
    })
    .await
    .map_err(|e| format!("import_data_b64 task failed: {}", e))?
}

// ── Download a GitHub release asset (.aip) as base64 bytes ───────────────────
// Browser fetch can't read GitHub release assets: the asset URL 302-redirects
// to objects.githubusercontent.com, which sends NO Access-Control-Allow-Origin
// (and the redirect breaks the CORS preflight — see lib/aipUpdateCheck.ts). So
// the .aip update/install download goes through Rust, which follows the
// redirect and returns the bytes base64-framed over the JSON invoke boundary.
// Scoped to GitHub hosts (the initial URL is always github.com; redirects land
// on *.githubusercontent.com) and capped at 25 MB (the .aip unpacked cap is
// 20 MB, so a compressed .aip is well under).
#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct DownloadUrlReq {
    url: String,
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct DownloadUrlResp {
    bytes_b64: String,
    bytes: usize,
}

fn github_download_host_allowed(host: &str) -> bool {
    let h = host.to_lowercase();
    h == "github.com" || h.ends_with(".githubusercontent.com")
}

#[tauri::command]
async fn download_url(req: DownloadUrlReq) -> Result<DownloadUrlResp, String> {
    use base64::Engine;
    let url = tauri::Url::parse(&req.url).map_err(|_| "Invalid URL.".to_string())?;
    if url.scheme() != "https" {
        return Err("Only https:// URLs are allowed.".into());
    }
    let initial_host = url.host_str().ok_or("URL has no host.")?.to_string();
    if !github_download_host_allowed(&initial_host) {
        return Err(format!("Blocked: {initial_host} is not a GitHub release host."));
    }
    // Follow up to 10 redirects (github.com → objects.githubusercontent.com).
    let client = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::limited(10))
        .timeout(std::time::Duration::from_secs(60))
        .build()
        .map_err(|e| format!("Could not build the download client: {e}"))?;
    let resp = client
        .get(url)
        .send()
        .await
        .map_err(|e| format!("Download failed: {e}"))?;
    let status = resp.status();
    if !status.is_success() {
        return Err(format!("Download failed (HTTP {status})."));
    }
    // Defense-in-depth: if a redirect chain left the GitHub hosts, refuse. The
    // initial URL is always a GitHub release asset from our own API lookup, so
    // this should never trip in practice.
    let final_host = resp.url().host_str().unwrap_or("").to_string();
    if !github_download_host_allowed(&final_host) {
        return Err(format!("Download redirected to a non-GitHub host ({final_host})."));
    }
    if let Some(len) = resp.content_length() {
        if len > 25_000_000 {
            return Err("Download too large (over 25 MB).".into());
        }
    }
    let bytes = resp
        .bytes()
        .await
        .map_err(|e| format!("Could not read the download: {e}"))?;
    if bytes.len() > 25_000_000 {
        return Err("Download too large (over 25 MB).".into());
    }
    let bytes_b64 = base64::engine::general_purpose::STANDARD.encode(&bytes);
    Ok(DownloadUrlResp {
        bytes_b64,
        bytes: bytes.len(),
    })
}

// ── .aip app file API: listDir + watch ──────────────────────────────────────
// These serve window.chatoss.files.listDir / watch. The JS bridge tracks every
// folder an app picked via pickFolder() and rejects any path outside them
// BEFORE calling here; Rust canonicalizes both and re-checks as defense-in-depth
// (the `roots` set is supplied per-call by the bridge, which is the authority on
// what the app picked). listDir returns one level (non-recursive). watch streams
// debounced change events as a Tauri event the bridge forwards to the app cb.

/// Canonicalize a path (resolving symlinks + ../) and simplify the Windows
/// \\?\ prefix. Returns an error string for a missing/unreadable path.
fn canon(path: &str) -> Result<PathBuf, String> {
    let p = PathBuf::from(path);
    let canonical = fs::canonicalize(&p).map_err(|e| format!("Cannot access {}: {}", path, e))?;
    Ok(simplify_path(canonical))
}

/// True when `path` (canonicalized) is equal to or inside one of `roots`.
/// Each root is canonicalized the same way before comparing, so symlink escapes
/// and ../ traversal are caught.
fn path_within_roots(path: &str, roots: &[String]) -> Result<bool, String> {
    let canon_path = canon(path)?;
    for root in roots {
        let root_canon = canon(root)?;
        if path_within(&canon_path, &root_canon) {
            return Ok(true);
        }
    }
    Ok(false)
}

/// List one directory level for an app. `roots` is the set of folders the app
/// picked via pickFolder(); `path` must be one of them or inside one. Returns
/// entries with name / isDir / size. Dot-entries and common build noise are NOT
/// hidden here (unlike the Code workspace tree) — an app listing its own picked
/// folder should see everything it created.
#[tauri::command]
async fn app_list_dir(path: String, roots: Vec<String>) -> Result<AppDirListing, String> {
    // Canonicalize + directory read — blocking pool (check-async-blocking).
    tauri::async_runtime::spawn_blocking(move || {
        if !path_within_roots(&path, &roots)? {
            return Err("Path is outside the folders this app picked.".to_string());
        }
        let dir = canon(&path)?;
        let mut entries = Vec::new();
        let read = fs::read_dir(&dir).map_err(|e| format!("Failed to list {}: {}", dir.display(), e))?;
        for entry in read {
            let entry = entry.map_err(|e| format!("Failed to read directory entry: {}", e))?;
            let name = entry.file_name().to_string_lossy().to_string();
            let metadata = entry
                .metadata()
                .map_err(|e| format!("Failed to read metadata for {}: {}", name, e))?;
            entries.push(AppDirEntry {
                name,
                is_dir: metadata.is_dir(),
                size: metadata.len(),
            });
        }
        // Directories first, then alphabetical (case-insensitive) — matches the
        // workspace tree ordering so an app's file list reads naturally.
        entries.sort_by(|a, b| {
            b.is_dir
                .cmp(&a.is_dir)
                .then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
        });
        Ok(AppDirListing {
            path: dir.to_string_lossy().to_string(),
            entries,
        })
    })
    .await
    .map_err(|e| format!("app_list_dir task failed: {}", e))?
}

/// Start watching a path (recursive) for an app. Emits a Tauri event named
/// `app-watch-event` with `{ id, events: [{ type, path }] }` for each batch.
/// The JS bridge debounces and forwards to the app's callback. Returns the
/// watcher id so the bridge can stop it (and tears them all down on dispose).
#[tauri::command]
async fn app_watch_start(
    app: tauri::AppHandle,
    state: tauri::State<'_, AppWatchers>,
    id: String,
    path: String,
    roots: Vec<String>,
) -> Result<(), String> {
    // Canonicalize + watcher (FSEventStream/inotify) setup are filesystem work —
    // blocking pool (check-async-blocking). Only the brief registry insert stays
    // on the async side.
    let app_for_cb = app.clone();
    let id_for_cb = id.clone();
    let watcher = tauri::async_runtime::spawn_blocking(move || {
        if !path_within_roots(&path, &roots)? {
            return Err("Path is outside the folders this app picked.".to_string());
        }
        let watch_path = canon(&path)?;
        // notify::recommended_watcher delivers events on a callback thread. We
        // map each raw event to an AppWatchEvent and emit a Tauri event the JS
        // bridge listens for. The bridge debounces; here we just forward batches.
        let mut watcher = notify::recommended_watcher(move |res: Result<notify::Event, notify::Error>| {
            let events: Vec<AppWatchEvent> = match res {
                Ok(ev) => ev
                    .paths
                    .into_iter()
                    .map(|p| AppWatchEvent {
                        kind: match ev.kind {
                            notify::EventKind::Create(_) => "create".to_string(),
                            notify::EventKind::Modify(_) => "modify".to_string(),
                            notify::EventKind::Remove(_) => "delete".to_string(),
                            _ => "modify".to_string(),
                        },
                        path: p.to_string_lossy().to_string(),
                    })
                    .collect(),
                Err(_) => Vec::new(),
            };
            if events.is_empty() {
                return;
            }
            let _ = app_for_cb.emit(
                "app-watch-event",
                serde_json::json!({ "id": id_for_cb, "events": events }),
            );
        })
        .map_err(|e| format!("Failed to start watcher: {}", e))?;

        // Watch recursively so subdirectory changes (e.g. a CLI agent adding a
        // file deep in the tree) are reported too.
        notify::Watcher::watch(
            &mut watcher,
            &watch_path,
            notify::RecursiveMode::Recursive,
        )
        .map_err(|e| format!("Failed to watch {}: {}", watch_path.display(), e))?;
        Ok(watcher)
    })
    .await
    .map_err(|e| format!("app_watch_start task failed: {}", e))??;

    let mut guard = state
        .0
        .lock()
        .map_err(|_| "Watcher state lock was poisoned".to_string())?;
    guard.insert(id, AppWatcher { _watcher: watcher });
    Ok(())
}

/// Stop a watcher previously started by app_watch_start. Missing id is success
/// (idempotent — safe to call on dispose for an app that never watched).
#[tauri::command]
async fn app_watch_stop(
    state: tauri::State<'_, AppWatchers>,
    id: String,
) -> Result<(), String> {
    let mut guard = state
        .0
        .lock()
        .map_err(|_| "Watcher state lock was poisoned".to_string())?;
    guard.remove(&id);
    Ok(())
}

/// Search text files under the app's picked roots for `query` (case-insensitive
/// substring by default — the bridge API, not a regex engine). `path` optionally
/// narrows the search to one subtree (must be inside a picked root); otherwise
/// every picked root is searched. Skips dot-directories, symlinks, files over
/// 1MB, and binary files (NUL byte in the first 8KB). Results are capped at
/// `max_results`; `truncated` reports the cap was hit.
#[tauri::command]
async fn app_search(
    query: String,
    roots: Vec<String>,
    path: Option<String>,
    context_lines: usize,
    case_sensitive: bool,
    max_results: usize,
) -> Result<AppSearchResult, String> {
    // 🔴 On the BLOCKING pool, never the worker. search_roots is a full
    // recursive filesystem walk with no awaits — an async command that blocks
    // its worker for the whole walk is the v1.9.14 launch-freeze class, and it
    // is the one async command a Launch turn fires REPEATEDLY (the orchestrator
    // scopes with several searches before spawning). A wedged/slow walk here
    // starves every other async command — terminal_paste included, which is the
    // exact shape of the 2026-09-01 Launch hang: sync commands answered, the
    // async paste never landed.
    tauri::async_runtime::spawn_blocking(move || {
        search_roots(query, roots, path, context_lines, case_sensitive, max_results)
    })
    .await
    .map_err(|e| format!("search task failed: {e}"))?
}

/// The sync core of app_search (no awaits — pure filesystem work), extracted so
/// the unit tests can call it directly without an async runtime.
fn search_roots(
    query: String,
    roots: Vec<String>,
    path: Option<String>,
    context_lines: usize,
    case_sensitive: bool,
    max_results: usize,
) -> Result<AppSearchResult, String> {
    if query.is_empty() {
        return Err("Search needs a non-empty query.".into());
    }
    let context_lines = context_lines.min(5);
    let max_results = max_results.clamp(1, 500);
    let needle = if case_sensitive { query } else { query.to_lowercase() };

    // Resolve the search roots: a narrowed `path` must be inside a picked root;
    // otherwise every picked root is searched.
    let mut search_roots: Vec<PathBuf> = Vec::new();
    if let Some(sub) = path {
        if !path_within_roots(&sub, &roots)? {
            return Err("Search path is outside the folders this app picked.".into());
        }
        search_roots.push(canon(&sub)?);
    } else {
        for root in &roots {
            search_roots.push(canon(root)?);
        }
    }

    let mut matches: Vec<AppSearchMatch> = Vec::new();
    let mut truncated = false;

    for root in &search_roots {
        if truncated {
            break;
        }
        let mut stack: Vec<PathBuf> = vec![root.clone()];
        while let Some(dir) = stack.pop() {
            if truncated {
                break;
            }
            let read = match fs::read_dir(&dir) {
                Ok(r) => r,
                Err(_) => continue, // unreadable dir — skip, like grep does
            };
            for entry in read {
                if truncated {
                    break;
                }
                let entry = match entry {
                    Ok(e) => e,
                    Err(_) => continue,
                };
                let name = entry.file_name().to_string_lossy().to_string();
                let file_type = match entry.file_type() {
                    Ok(t) => t,
                    Err(_) => continue,
                };
                if file_type.is_symlink() {
                    continue; // never follow symlinks — no cycles, no escapes
                }
                if file_type.is_dir() {
                    // Skip dot-directories (.git, .node_modules, .claude, …) —
                    // an app searching its picked folder must not surface another
                    // tool's working state.
                    if name.starts_with('.') {
                        continue;
                    }
                    stack.push(entry.path());
                    continue;
                }
                if !file_type.is_file() {
                    continue;
                }
                let size = match entry.metadata() {
                    Ok(m) => m.len(),
                    Err(_) => continue,
                };
                if size > 1_000_000 {
                    continue; // skip huge files
                }
                let bytes = match fs::read(entry.path()) {
                    Ok(b) => b,
                    Err(_) => continue,
                };
                // Binary sniff: a NUL byte in the first 8KB means binary.
                if bytes.iter().take(8192).any(|&b| b == 0) {
                    continue;
                }
                let text = String::from_utf8_lossy(&bytes);
                let lines: Vec<&str> = text.lines().collect();
                for (idx, line) in lines.iter().enumerate() {
                    if truncated {
                        break;
                    }
                    let hit = if case_sensitive {
                        line.contains(&needle)
                    } else {
                        line.to_lowercase().contains(&needle)
                    };
                    if !hit {
                        continue;
                    }
                    let before: Vec<String> = lines[..idx]
                        .iter()
                        .rev()
                        .take(context_lines)
                        .rev()
                        .map(|s| s.to_string())
                        .collect();
                    let after: Vec<String> = lines[idx + 1..]
                        .iter()
                        .take(context_lines)
                        .map(|s| s.to_string())
                        .collect();
                    matches.push(AppSearchMatch {
                        path: entry.path().to_string_lossy().to_string(),
                        line_number: idx + 1,
                        line: line.to_string(),
                        context_before: before,
                        context_after: after,
                    });
                    if matches.len() >= max_results {
                        truncated = true;
                        break;
                    }
                }
            }
        }
    }

    Ok(AppSearchResult { matches, truncated })
}

// ---------------------------------------------------------------------------
// confine_to_root — regression coverage for the "create a new file in a
// brand-new subdirectory" bug: a coding agent scaffolding an app from scratch
// routinely writes its FIRST file into a directory chain that doesn't exist
// yet (e.g. "weather-app/src/App.jsx"), which must succeed, while a genuine
// escape attempt (via ".." or an absolute path outside root) must still be
// denied — including when the ".." sits past a directory that doesn't exist.
// ---------------------------------------------------------------------------
#[cfg(test)]
mod confine_to_root_tests {
    use super::*;
    use std::sync::atomic::{AtomicU64, Ordering};

    // Each test gets its own throwaway, already-canonical directory under the OS
    // temp dir so tests can run concurrently without clobbering each other.
    fn temp_root() -> PathBuf {
        static COUNTER: AtomicU64 = AtomicU64::new(0);
        let n = COUNTER.fetch_add(1, Ordering::SeqCst);
        let dir = std::env::temp_dir().join(format!("chatoss-confine-test-{}-{}", std::process::id(), n));
        fs::create_dir_all(&dir).expect("create temp test root");
        simplify_path(fs::canonicalize(&dir).expect("canonicalize temp test root"))
    }

    #[test]
    fn allows_new_file_directly_in_root() {
        let root = temp_root();
        let result = confine_to_root(&root, "index.html").unwrap();
        assert_eq!(result, root.join("index.html"));
    }

    #[test]
    fn allows_new_file_in_existing_subdir() {
        let root = temp_root();
        fs::create_dir_all(root.join("src")).unwrap();
        let result = confine_to_root(&root, "src/App.jsx").unwrap();
        assert_eq!(result, root.join("src").join("App.jsx"));
    }

    #[test]
    fn allows_new_file_in_brand_new_nested_dirs() {
        // The actual reported bug: scaffolding a multi-level path where NONE of
        // the intermediate directories exist yet.
        let root = temp_root();
        let result = confine_to_root(&root, "weather-app/src/components/Card.jsx").unwrap();
        assert_eq!(result, root.join("weather-app/src/components/Card.jsx"));
    }

    #[test]
    fn allows_dotdot_that_cancels_within_an_existing_dir() {
        let root = temp_root();
        fs::create_dir_all(root.join("src")).unwrap();
        let result = confine_to_root(&root, "src/../other.txt").unwrap();
        assert_eq!(result, root.join("other.txt"));
    }

    #[test]
    fn rejects_dotdot_escape_above_root() {
        let root = temp_root();
        let err = confine_to_root(&root, "../../etc/passwd").unwrap_err();
        assert!(err.contains("outside the open project folder"), "unexpected error: {}", err);
    }

    #[test]
    fn rejects_dotdot_escape_through_a_new_directory() {
        // Adversarial case the walk-up must not be fooled by: the escaping ".."
        // sits past a directory ("newdir") that doesn't exist yet, so it can't be
        // resolved safely — it must be denied, not silently followed once
        // "newdir" is later created.
        let root = temp_root();
        let err = confine_to_root(&root, "newdir/../../escape/file.txt").unwrap_err();
        assert!(err.contains(".."), "unexpected error: {}", err);
    }

    #[test]
    fn rejects_absolute_path_outside_root() {
        let root = temp_root();
        let outside = temp_root();
        let target = outside.join("file.txt");
        let err = confine_to_root(&root, target.to_str().unwrap()).unwrap_err();
        assert!(err.contains("outside the open project folder"), "unexpected error: {}", err);
    }

    #[test]
    fn rejects_empty_path() {
        let root = temp_root();
        let err = confine_to_root(&root, "   ").unwrap_err();
        assert!(err.contains("No file path was given"), "unexpected error: {}", err);
    }

    // Windows: dunce keeps `\\?\` on a canonical path past MAX_PATH (260), so
    // an EXISTING deep file under a simplified root (`C:\…`) canonicalized to
    // the verbatim spelling, and a plain starts_with called it "outside the
    // open project folder". Both confine branches are covered: the existing
    // file, and a new file whose deepest existing ancestor is past MAX_PATH.
    // (macOS/Linux paths are never verbatim, so there it only proves a deep
    // path resolves.)
    #[test]
    fn a_path_past_max_path_inside_the_root_is_not_outside_it() {
        let root = temp_root();
        let dir = format!("{}/{}", "a".repeat(120), "b".repeat(120));
        let existing = format!("{dir}/deep.ts");
        // New: resolves from the root, the deepest folder that exists yet.
        write_confined(&root, &existing, "x").unwrap();
        let real = fs::canonicalize(root.join(&existing)).unwrap();
        assert!(real.as_os_str().len() > 260, "the test path must be past MAX_PATH");
        #[cfg(target_os = "windows")]
        assert!(
            simplify_path(real.clone()).as_os_str().to_string_lossy().starts_with(r"\\?\"),
            "dunce must keep this path verbatim, or the test proves nothing"
        );
        let target = confine_to_root(&root, &existing).unwrap();
        assert_eq!(fs::read_to_string(&target).unwrap(), "x");
        let sibling = write_confined(&root, &format!("{dir}/new.ts"), "y").unwrap();
        assert_eq!(fs::read_to_string(&sibling).unwrap(), "y");
        // Still confined: `..` out of the deep folder is refused.
        let err = confine_to_root(&root, &format!("{dir}/../../../outside.txt")).unwrap_err();
        assert!(err.contains("outside the open project folder"), "unexpected error: {}", err);
        let _ = fs::remove_dir_all(&root);
    }

    // The verbatim spelling of the root is the same folder, and only that:
    // a sibling that merely shares the root's name as a prefix is outside.
    #[test]
    fn path_within_compares_whole_components() {
        let root = temp_root();
        assert!(path_within(&root, &root));
        assert!(path_within(&root.join("a.ts"), &root));
        let sibling = PathBuf::from(format!("{}-sibling", root.display())).join("a.ts");
        assert!(!path_within(&sibling, &root));
        assert!(!path_within(root.parent().unwrap(), &root));
        #[cfg(target_os = "windows")]
        {
            let verbatim = |p: &Path| PathBuf::from(format!(r"\\?\{}", p.display()));
            assert!(path_within(&verbatim(&root.join("a.ts")), &root));
            assert!(!path_within(&verbatim(&sibling), &root));
            assert!(!path_within(&verbatim(root.parent().unwrap()), &root));
        }
        let _ = fs::remove_dir_all(&root);
    }

    // End-to-end: the actual write_file command's logic (confine + mkdir -p +
    // write), not just path resolution — proves the file really lands on disk
    // for the exact "scaffold an app from scratch" scenario from the bug report.
    #[test]
    fn write_confined_creates_nested_new_dirs_and_the_file() {
        let root = temp_root();
        let target = write_confined(&root, "weather-app/src/App.jsx", "export default {};").unwrap();
        assert_eq!(target, root.join("weather-app/src/App.jsx"));
        assert_eq!(fs::read_to_string(&target).unwrap(), "export default {};");
    }

    #[test]
    fn write_confined_still_denies_escape_attempts() {
        let root = temp_root();
        let err = write_confined(&root, "../outside.txt", "pwned").unwrap_err();
        assert!(err.contains("outside the open project folder"), "unexpected error: {}", err);
        assert!(!root.parent().unwrap().join("outside.txt").exists());
    }

    // The "Create new project" bug: write_file_in_project canonicalizes its
    // `root` (canonical_project_root does fs::canonicalize), which FAILS on a
    // path that doesn't exist yet. So scaffolding a NEW project folder by passing
    // <parent>/<folder> as `root` to write_file_in_project throws "No such file or
    // directory (os error 2)" before any file is written. The fix is to create the
    // folder first (explicit-root create_dir_in_project), THEN write files into it
    // with that now-existing folder as root. This test mirrors that exact flow:
    // create the project dir confined to the PARENT, then write_confined into the
    // new project dir as root — which is only possible because the dir now exists.
    #[test]
    fn create_then_write_scaffolds_a_new_project_folder() {
        let parent = temp_root();
        // Simulate create_dir_in_project(parent, "test-test-test").
        let dir_target = confine_to_root(&parent, "test-test-test").unwrap();
        fs::create_dir_all(&dir_target).unwrap();
        // The new project folder now exists and canonicalizes — write_file_in_project
        // against it as root must succeed (this is the step that used to throw).
        let project_root = simplify_path(fs::canonicalize(&dir_target).unwrap());
        let file_target = write_confined(&project_root, "app.json", "{}\n").unwrap();
        assert_eq!(file_target, project_root.join("app.json"));
        assert_eq!(fs::read_to_string(&file_target).unwrap(), "{}\n");
    }
}

// ---------------------------------------------------------------------------
// run_cmd_bounded — the bounded git runner (v1.9.14 launch-freeze fix). Tests
// run `sh` (always present on macOS/Linux CI) with a SHORT timeout so the
// suite stays fast; the production git path uses the same code with
// GIT_TIMEOUT_MS.
// ---------------------------------------------------------------------------
#[cfg(test)]
mod run_cmd_bounded_tests {
    use super::*;
    use std::sync::atomic::{AtomicU64, Ordering};

    fn temp_root() -> PathBuf {
        static COUNTER: AtomicU64 = AtomicU64::new(0);
        let n = COUNTER.fetch_add(1, Ordering::SeqCst);
        let dir = std::env::temp_dir().join(format!("chatoss-cmd-test-{}-{}", std::process::id(), n));
        fs::create_dir_all(&dir).expect("create temp test root");
        dir
    }

    const SHORT: std::time::Duration = std::time::Duration::from_millis(400);

    #[cfg(unix)]
    #[test]
    fn captures_stdout_and_stderr_and_exit_code() {
        let root = temp_root();
        let out = run_cmd_bounded("sh", &root, &["-c", "echo hello; echo oops >&2; exit 3"], SHORT).unwrap();
        assert_eq!(String::from_utf8_lossy(&out.stdout).trim(), "hello");
        assert_eq!(String::from_utf8_lossy(&out.stderr).trim(), "oops");
        assert_eq!(out.status.code(), Some(3));
    }

    #[cfg(unix)]
    #[test]
    fn timeout_kills_a_stuck_child_and_returns_git_timeout_tag() {
        let root = temp_root();
        // `sleep 30` never exits on its own; the marker file would only be
        // touched if the child survived the timeout and ran to completion.
        let marker = root.join("survived.txt");
        let marker_str = marker.to_string_lossy().to_string();
        let script = format!("sleep 30; touch '{}'", marker_str);
        let started = std::time::Instant::now();
        let err = run_cmd_bounded("sh", &root, &["-c", &script], SHORT).unwrap_err();
        let elapsed = started.elapsed();
        assert!(
            matches!(err, CmdError::Timeout),
            "a stuck child must return the Timeout error, got: {:?}",
            err
        );
        assert!(
            elapsed < std::time::Duration::from_secs(5),
            "the caller must return at the timeout, not hang (took {:?})",
            elapsed
        );
        // The child was KILLED, not left running: give the kill a beat, then
        // the marker must not exist (the sleep never completed).
        std::thread::sleep(std::time::Duration::from_millis(300));
        assert!(!marker.exists(), "the stuck child must be killed on timeout");
    }

    #[cfg(unix)]
    #[test]
    fn grandchild_holding_the_pipe_does_not_hang_the_caller() {
        // The exact macOS launch-freeze mechanism: the direct child exits but
        // a backgrounded grandchild inherits the pipe write-ends, so the
        // pipes never hit EOF. `Command::output()` blocks forever here;
        // run_cmd_bounded must return promptly with the child's output.
        let root = temp_root();
        let started = std::time::Instant::now();
        let out = run_cmd_bounded("sh", &root, &["-c", "echo done; sleep 30 &"], SHORT).unwrap();
        let elapsed = started.elapsed();
        assert!(
            elapsed < std::time::Duration::from_secs(5),
            "a grandchild holding the pipes must not block the caller (took {:?})",
            elapsed
        );
        assert_eq!(out.status.code(), Some(0));
        assert_eq!(String::from_utf8_lossy(&out.stdout).trim(), "done");
    }

    #[test]
    fn missing_binary_maps_to_missing_error() {
        let root = temp_root();
        let err = run_cmd_bounded("definitely-not-a-real-binary-xyz", &root, &[], SHORT).unwrap_err();
        assert!(matches!(err, CmdError::Missing), "got: {:?}", err);
    }
}

// ---------------------------------------------------------------------------
// exec_command — the bounded shell path (v1.28.8). The search tool's sweep
// blocks forever when it reads a FIFO in the tree; exec_command must return at
// its deadline instead — flagged, with the child's whole group killed.
// ---------------------------------------------------------------------------
#[cfg(test)]
mod exec_command_tests {
    use super::*;
    use std::sync::atomic::{AtomicU64, Ordering};

    fn temp_root() -> PathBuf {
        static COUNTER: AtomicU64 = AtomicU64::new(0);
        let n = COUNTER.fetch_add(1, Ordering::SeqCst);
        let dir = std::env::temp_dir().join(format!("chatoss-exec-test-{}-{}", std::process::id(), n));
        fs::create_dir_all(&dir).expect("create temp exec root");
        dir
    }

    const SHORT: std::time::Duration = std::time::Duration::from_millis(400);

    #[cfg(unix)]
    #[test]
    fn bounded_exec_times_out_and_flags_timed_out() {
        let root = temp_root();
        // `sleep 30` never exits on its own; the marker would only be touched
        // if the child survived the deadline.
        let marker = root.join("survived.txt");
        let script = format!("sleep 30; touch '{}'", marker.to_string_lossy());
        let started = std::time::Instant::now();
        let res = exec_command_sync(&script, &root, Some(SHORT)).expect("a timeout is a RESULT, not an Err");
        assert!(res.timed_out, "a stuck child must come back flagged");
        assert_eq!(res.exit_code, -1);
        assert!(
            started.elapsed() < std::time::Duration::from_secs(5),
            "must return at the deadline, not hang (took {:?})",
            started.elapsed()
        );
        std::thread::sleep(std::time::Duration::from_millis(300));
        assert!(!marker.exists(), "the stuck child must be killed on timeout");
    }

    #[cfg(unix)]
    #[test]
    fn bounded_exec_captures_output_like_the_unbounded_path() {
        let root = temp_root();
        let res = exec_command_sync("echo hello; echo oops >&2; exit 3", &root, Some(SHORT)).unwrap();
        assert!(!res.timed_out);
        assert_eq!(res.stdout.trim(), "hello");
        assert_eq!(res.stderr.trim(), "oops");
        assert_eq!(res.exit_code, 3);
    }

    // The exact v1.28.8 repro: `grep -r` over a tree that contains a FIFO
    // blocks forever in open/read, and before the bound the search tool hung
    // the whole turn on it. The invariant pinned here is only "the caller
    // ALWAYS returns" — timed out (a grep that blocked) or a normal grep exit
    // (an engine that skips the FIFO); both are fine, a pending call never is.
    #[cfg(unix)]
    #[test]
    fn pipeline_sweep_over_a_fifo_never_hangs_the_caller() {
        let root = temp_root();
        fs::write(root.join("a.txt"), "hello\n").unwrap();
        let fifo = root.join("pipe.fifo");
        let made = std::process::Command::new("mkfifo")
            .arg(&fifo)
            .status()
            .map(|s| s.success())
            .unwrap_or(false);
        if !made {
            return; // no mkfifo on this box — nothing to prove
        }
        let started = std::time::Instant::now();
        let res = exec_command_sync(
            "grep -rnIE -- 'hello' . | head -n 5",
            &root,
            Some(std::time::Duration::from_millis(1500)),
        )
        .expect("the sweep must resolve, not error");
        let elapsed = started.elapsed();
        assert!(
            elapsed < std::time::Duration::from_secs(6),
            "a FIFO in the tree must never hang the caller (took {:?})",
            elapsed
        );
        assert!(
            res.timed_out || res.exit_code == 0 || res.exit_code == 1,
            "resolved as a timeout or a real grep exit, got: {:?}",
            res.exit_code
        );
    }
}

// ---------------------------------------------------------------------------
// app_search — the .aip files.search bridge API. The command is a plain async
// fn (no tauri State), so tests call it directly against a temp root.
// ---------------------------------------------------------------------------
#[cfg(test)]
mod app_search_tests {
    use super::*;
    use std::sync::atomic::{AtomicU64, Ordering};

    fn temp_root() -> PathBuf {
        static COUNTER: AtomicU64 = AtomicU64::new(0);
        let n = COUNTER.fetch_add(1, Ordering::SeqCst);
        let dir = std::env::temp_dir().join(format!("chatoss-search-test-{}-{}", std::process::id(), n));
        fs::create_dir_all(&dir).expect("create temp search root");
        simplify_path(fs::canonicalize(&dir).expect("canonicalize temp search root"))
    }

    fn roots_of(root: &PathBuf) -> Vec<String> {
        vec![root.to_string_lossy().to_string()]
    }

    #[test]
    fn finds_matches_with_context_lines() {
        let root = temp_root();
        fs::write(root.join("a.txt"), "one\ntwo NEEDLE three\nfour\nfive\n").unwrap();
        let result = search_roots("needle".into(), roots_of(&root), None, 1, false, 100).unwrap();
        assert_eq!(result.matches.len(), 1);
        assert!(!result.truncated);
        let m = &result.matches[0];
        assert_eq!(m.line_number, 2);
        assert_eq!(m.line, "two NEEDLE three");
        assert_eq!(m.context_before, vec!["one"]);
        assert_eq!(m.context_after, vec!["four"]);
        assert_eq!(m.path, root.join("a.txt").to_string_lossy().to_string());
    }

    #[test]
    fn case_sensitive_flag_respects_case() {
        let root = temp_root();
        fs::write(root.join("a.txt"), "Needle\nneedle\n").unwrap();
        let ci = search_roots("needle".into(), roots_of(&root), None, 0, false, 100).unwrap();
        assert_eq!(ci.matches.len(), 2, "case-insensitive finds both");
        let cs = search_roots("needle".into(), roots_of(&root), None, 0, true, 100).unwrap();
        assert_eq!(cs.matches.len(), 1, "case-sensitive finds only the lowercase one");
        assert_eq!(cs.matches[0].line_number, 2);
    }

    #[test]
    fn skips_dot_dirs_binary_files_and_symlinks() {
        let root = temp_root();
        fs::create_dir_all(root.join(".git")).unwrap();
        fs::write(root.join(".git/config"), "needle in git\n").unwrap();
        fs::write(root.join("bin.dat"), "needle\0binary\n").unwrap();
        fs::write(root.join("real.txt"), "needle in real\n").unwrap();
        #[cfg(unix)]
        std::os::unix::fs::symlink(root.join("real.txt"), root.join("link.txt")).unwrap();
        let result = search_roots("needle".into(), roots_of(&root), None, 0, false, 100).unwrap();
        let paths: Vec<&str> = result.matches.iter().map(|m| m.path.as_str()).collect();
        assert_eq!(paths.len(), 1, "only the real text file matches: {:?}", paths);
        assert!(paths[0].ends_with("real.txt"));
    }

    #[test]
    fn narrows_to_a_subtree_and_rejects_escapes() {
        let root = temp_root();
        fs::create_dir_all(root.join("src")).unwrap();
        fs::write(root.join("src/a.ts"), "needle in src\n").unwrap();
        fs::write(root.join("b.ts"), "needle in root\n").unwrap();
        let narrowed = search_roots("needle".into(), roots_of(&root), Some(root.join("src").to_string_lossy().to_string()), 0, false, 100).unwrap();
        assert_eq!(narrowed.matches.len(), 1);
        // 🔴 A search result path is an ABSOLUTE OS PATH (the frontend hands it
        // straight back to files.readFile), so it uses the OS separator —
        // "src\\a.ts" on Windows. Compare separator-agnostically; asserting the
        // POSIX spelling made this test unpassable on Windows, which is how
        // windows-check stayed red and stopped being read as a signal.
        assert!(
            narrowed.matches[0].path.replace('\\', "/").ends_with("src/a.ts"),
            "unexpected match path: {}",
            narrowed.matches[0].path
        );
        // A path outside the picked roots must be rejected, not searched.
        let outside = temp_root();
        let err = search_roots("needle".into(), roots_of(&root), Some(outside.to_string_lossy().to_string()), 0, false, 100).unwrap_err();
        assert!(err.contains("outside the folders this app picked"), "unexpected error: {}", err);
    }

    #[test]
    fn caps_results_and_reports_truncation() {
        let root = temp_root();
        fs::write(root.join("a.txt"), "needle 1\nneedle 2\nneedle 3\n").unwrap();
        let result = search_roots("needle".into(), roots_of(&root), None, 0, false, 2).unwrap();
        assert_eq!(result.matches.len(), 2);
        assert!(result.truncated, "the cap was hit and must be reported");
    }

    #[test]
    fn rejects_empty_query() {
        let root = temp_root();
        let err = search_roots("".into(), roots_of(&root), None, 0, false, 100).unwrap_err();
        assert!(err.contains("non-empty query"), "unexpected error: {}", err);
    }
}

#[cfg(test)]
mod source_control_git_tests {
    use super::*;
    use std::sync::atomic::{AtomicU64, Ordering};

    const CONFLICT: &str = "before\n<<<<<<< HEAD\nours\n=======\ntheirs\n>>>>>>> branch\nafter\n";

    fn temp_repo() -> PathBuf {
        static COUNTER: AtomicU64 = AtomicU64::new(0);
        let n = COUNTER.fetch_add(1, Ordering::SeqCst);
        let dir = std::env::temp_dir().join(format!("chatoss-git-test-{}-{}", std::process::id(), n));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        let root = simplify_path(fs::canonicalize(&dir).unwrap());
        assert!(run_git(&root, &["init", "-q"]).unwrap().status.success());
        assert!(run_git(&root, &["config", "user.email", "test@example.com"])
            .unwrap()
            .status
            .success());
        assert!(run_git(&root, &["config", "user.name", "ChatOSS Test"])
            .unwrap()
            .status
            .success());
        // Pin line endings: the repo otherwise inherits the machine's git
        // config, and Git for Windows (the windows-check runner too) sets
        // core.autocrlf=true, so every file git checks out there (merge,
        // restore) gets CRLF and the LF expectations below failed. What
        // autocrlf=true does to a resolved conflict has its own test.
        for (key, value) in [("core.autocrlf", "false"), ("core.eol", "lf")] {
            assert!(run_git(&root, &["config", key, value]).unwrap().status.success());
        }
        root
    }

    // Commit "ours" on the default branch and "theirs" on `other`, then merge
    // `other` so file.txt is left conflicted.
    fn conflicted_merge(root: &Path) {
        commit_file(root, "file.txt", "base\n", "base");
        assert!(run_git(root, &["checkout", "-q", "-b", "other"])
            .unwrap()
            .status
            .success());
        commit_file(root, "file.txt", "theirs\n", "theirs");
        assert!(run_git(root, &["checkout", "-q", "-"]).unwrap().status.success());
        commit_file(root, "file.txt", "ours\n", "ours");

        let merge = run_git(root, &["merge", "--no-edit", "other"]).unwrap();
        assert!(!merge.status.success(), "the test branches must conflict");
        let conflicted = run_git(root, &["status", "--porcelain"]).unwrap();
        assert!(String::from_utf8_lossy(&conflicted.stdout).contains("UU file.txt"));
    }

    fn commit_file(root: &Path, path: &str, content: &str, message: &str) {
        fs::write(root.join(path), content).unwrap();
        assert!(run_git(root, &["add", "--", path]).unwrap().status.success());
        assert!(run_git(root, &["commit", "-q", "-m", message])
            .unwrap()
            .status
            .success());
    }

    #[test]
    fn resolves_current_incoming_and_both_sides_of_a_conflict() {
        assert_eq!(
            resolve_conflict_markers(CONFLICT, "current").unwrap(),
            "before\nours\nafter\n"
        );
        assert_eq!(
            resolve_conflict_markers(CONFLICT, "incoming").unwrap(),
            "before\ntheirs\nafter\n"
        );
        assert_eq!(
            resolve_conflict_markers(CONFLICT, "both").unwrap(),
            "before\nours\ntheirs\nafter\n"
        );
    }

    #[test]
    fn diff3_base_sections_are_discarded_for_both_resolution() {
        let content =
            "a\n<<<<<<< HEAD\nours\n||||||| base\nbase\n=======\ntheirs\n>>>>>>> other\nb\n";
        assert_eq!(
            resolve_conflict_markers(content, "current").unwrap(),
            "a\nours\nb\n"
        );
        assert_eq!(
            resolve_conflict_markers(content, "incoming").unwrap(),
            "a\ntheirs\nb\n"
        );
        assert_eq!(
            resolve_conflict_markers(content, "both").unwrap(),
            "a\nours\ntheirs\nb\n"
        );
    }

    #[test]
    fn malformed_or_missing_markers_are_refused() {
        assert!(resolve_conflict_markers("plain text\n", "current").is_err());
        assert!(resolve_conflict_markers("<<<<<<< HEAD\nours\n", "current").is_err());
        assert!(resolve_conflict_markers(CONFLICT, "unknown").is_err());
    }

    #[test]
    fn git_paths_must_be_relative_and_inside_the_project() {
        assert!(validate_git_paths(&["src/a.ts".into()]).is_ok());
        assert!(validate_git_paths(&[]).is_err());
        assert!(validate_git_paths(&["../escape".into()]).is_err());
        assert!(validate_git_paths(&["/etc/passwd".into()]).is_err());
        assert!(validate_git_paths(&["   ".into()]).is_err());
    }

    #[test]
    fn stage_and_unstage_round_trip_through_real_git() {
        let root = temp_repo();
        commit_file(&root, "file.txt", "base\n", "base");
        fs::write(root.join("file.txt"), "changed\n").unwrap();

        git_stage_paths(&root, &["file.txt".to_string()]).unwrap();
        let staged = run_git(&root, &["status", "--porcelain"]).unwrap();
        assert!(String::from_utf8_lossy(&staged.stdout).starts_with("M  file.txt"));

        git_unstage_paths(&root, &["file.txt".to_string()]).unwrap();
        let unstaged = run_git(&root, &["status", "--porcelain"]).unwrap();
        assert!(String::from_utf8_lossy(&unstaged.stdout).starts_with(" M file.txt"));
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn graph_returns_real_history_with_refs_and_delimited_fields() {
        let root = temp_repo();
        assert!(read_git_graph(&root, 10).unwrap().is_empty());
        commit_file(&root, "file.txt", "base\n", "base, with punctuation");
        commit_file(&root, "file.txt", "next\n", "second commit");
        let graph = read_git_graph(&root, 10).unwrap();
        assert_eq!(graph.len(), 2);
        assert_eq!(graph[0].subject, "second commit");
        assert_eq!(graph[1].subject, "base, with punctuation");
        assert_eq!(graph[0].author, "ChatOSS Test");
        assert_eq!(graph[0].hash.len(), 40);
        assert!(graph[0].refs.iter().any(|name| name.contains("HEAD")));
        assert_eq!(read_git_graph(&root, 1).unwrap().len(), 1);
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn discard_restores_the_worktree_from_the_index_and_preserves_staging() {
        let root = temp_repo();
        commit_file(&root, "file.txt", "base\n", "base");
        fs::write(root.join("file.txt"), "staged\n").unwrap();
        git_stage_paths(&root, &["file.txt".to_string()]).unwrap();
        fs::write(root.join("file.txt"), "unstaged\n").unwrap();

        discard_unstaged_in_repo(&root, "file.txt").unwrap();
        assert_eq!(
            fs::read_to_string(root.join("file.txt")).unwrap(),
            "staged\n"
        );
        let status = run_git(&root, &["status", "--porcelain"]).unwrap();
        assert!(String::from_utf8_lossy(&status.stdout).starts_with("M  file.txt"));
        assert!(discard_unstaged_in_repo(&root, "../outside").is_err());
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn a_real_merge_conflict_resolves_both_sides_and_stages_the_file() {
        let root = temp_repo();
        conflicted_merge(&root);

        let resolved = resolve_conflict_in_repo(&root, "file.txt", "both").unwrap();
        assert_eq!(resolved, "ours\ntheirs\n");
        assert_eq!(fs::read_to_string(root.join("file.txt")).unwrap(), "ours\ntheirs\n");
        let staged = run_git(&root, &["status", "--porcelain"]).unwrap();
        assert!(String::from_utf8_lossy(&staged.stdout).starts_with("M  file.txt"));
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn the_resolver_never_adds_or_strips_a_carriage_return() {
        let crlf = CONFLICT.replace('\n', "\r\n");
        assert_eq!(
            resolve_conflict_markers(&crlf, "current").unwrap(),
            "before\r\nours\r\nafter\r\n"
        );
        assert_eq!(
            resolve_conflict_markers(&crlf, "incoming").unwrap(),
            "before\r\ntheirs\r\nafter\r\n"
        );
        assert_eq!(
            resolve_conflict_markers(&crlf, "both").unwrap(),
            "before\r\nours\r\ntheirs\r\nafter\r\n"
        );
    }

    // The Windows default (Git for Windows sets core.autocrlf=true). Git
    // writes the conflicted file with CRLF, the resolver keeps the line
    // endings it read, and staging stores LF. So the only CRLF in the user's
    // file is the CRLF git itself checks out for them, and none of it
    // reaches the repository.
    #[test]
    fn under_autocrlf_a_resolved_conflict_is_crlf_on_disk_and_lf_in_the_index() {
        let root = temp_repo();
        assert!(run_git(&root, &["config", "core.autocrlf", "true"])
            .unwrap()
            .status
            .success());
        conflicted_merge(&root);

        let resolved = resolve_conflict_in_repo(&root, "file.txt", "both").unwrap();
        assert_eq!(resolved, "ours\r\ntheirs\r\n");
        assert_eq!(fs::read_to_string(root.join("file.txt")).unwrap(), "ours\r\ntheirs\r\n");
        let index = run_git(&root, &["show", ":file.txt"]).unwrap();
        assert!(index.status.success());
        assert_eq!(String::from_utf8_lossy(&index.stdout), "ours\ntheirs\n");
        let staged = run_git(&root, &["status", "--porcelain"]).unwrap();
        assert!(String::from_utf8_lossy(&staged.stdout).starts_with("M  file.txt"));
        let _ = fs::remove_dir_all(&root);
    }
}

// ---------------------------------------------------------------------------
// read_project_folder — the app-packaging folder walk behind publish_app /
// appInstall.install. read_folder_files is the command's tauri-free core.
// ---------------------------------------------------------------------------
#[cfg(test)]
mod read_folder_files_tests {
    use super::*;
    use base64::Engine;
    use std::sync::atomic::{AtomicU64, Ordering};

    fn temp_root() -> PathBuf {
        static COUNTER: AtomicU64 = AtomicU64::new(0);
        let n = COUNTER.fetch_add(1, Ordering::SeqCst);
        let dir = std::env::temp_dir().join(format!("chatoss-folder-test-{}-{}", std::process::id(), n));
        fs::create_dir_all(&dir).expect("create temp folder root");
        simplify_path(fs::canonicalize(&dir).expect("canonicalize temp folder root"))
    }

    fn keys(files: &[FolderFile]) -> Vec<&str> {
        files.iter().map(|f| f.path.as_str()).collect()
    }

    fn text_of(files: &[FolderFile], key: &str) -> String {
        let f = files.iter().find(|f| f.path == key).expect("entry present");
        String::from_utf8(
            base64::engine::general_purpose::STANDARD
                .decode(f.bytes_b64.as_bytes())
                .unwrap(),
        )
        .unwrap()
    }

    // 🔴 The Windows boundary, made explicit so a Mac-only run still locks it in:
    // keys are joined with '/', never with the OS separator, because
    // app_bundle::sanitize_path (and the zip + aip:// namespaces) only speak
    // forward slashes.
    #[test]
    fn rel_keys_are_always_posix() {
        assert_eq!(join_rel_key("", "index.html"), "index.html");
        assert_eq!(join_rel_key("assets", "icon.png"), "assets/icon.png");
        assert_eq!(join_rel_key("assets/deep", "a.json"), "assets/deep/a.json");
        // A backslash can only appear in a name on Unix; it is still normalised
        // so the key namespace has exactly one separator.
        assert_eq!(join_rel_key("assets", "weird\\name.png"), "assets/weird/name.png");
    }

    #[test]
    fn walks_subfolders_with_posix_keys() {
        let root = temp_root();
        fs::create_dir_all(root.join("app/assets/deep")).unwrap();
        fs::write(root.join("app/index.html"), "<html>").unwrap();
        fs::write(root.join("app/assets/icon.svg"), "<svg/>").unwrap();
        fs::write(root.join("app/assets/deep/data.json"), "{}").unwrap();
        let files = read_folder_files(&root, "app").unwrap();
        assert_eq!(
            keys(&files),
            vec!["assets/deep/data.json", "assets/icon.svg", "index.html"],
        );
        assert!(
            files.iter().all(|f| !f.path.contains('\\')),
            "no key may carry an OS separator: {:?}",
            keys(&files)
        );
        assert_eq!(text_of(&files, "assets/deep/data.json"), "{}");
    }

    #[test]
    fn skips_the_junk_set() {
        let root = temp_root();
        fs::create_dir_all(root.join("app/node_modules")).unwrap();
        fs::create_dir_all(root.join("app/.git")).unwrap();
        fs::write(root.join("app/node_modules/x.js"), "junk").unwrap();
        fs::write(root.join("app/.git/config"), "junk").unwrap();
        fs::write(root.join("app/.DS_Store"), "junk").unwrap();
        fs::write(root.join("app/main.js"), "real").unwrap();
        let files = read_folder_files(&root, "app").unwrap();
        assert_eq!(keys(&files), vec!["main.js"]);
    }

    // 🔴 Information disclosure: a symlinked FILE reported is_dir() == false
    // (DirEntry::metadata never traverses symlinks), so the old walk read
    // THROUGH it and packaged a file from outside the folder into the published
    // .aip.
    #[cfg(unix)]
    #[test]
    fn never_packages_a_symlinked_file_from_outside_the_folder() {
        let root = temp_root();
        let secret_dir = temp_root();
        fs::write(secret_dir.join("id_rsa"), "PRIVATE KEY").unwrap();
        fs::create_dir_all(root.join("app")).unwrap();
        fs::write(root.join("app/main.js"), "real").unwrap();
        std::os::unix::fs::symlink(secret_dir.join("id_rsa"), root.join("app/stolen.txt")).unwrap();
        // An in-root symlink is skipped too (cycle safety) — same as search_roots.
        std::os::unix::fs::symlink(root.join("app/main.js"), root.join("app/alias.js")).unwrap();

        let files = read_folder_files(&root, "app").unwrap();
        assert_eq!(keys(&files), vec!["main.js"], "only the real file is packaged");
        assert!(
            !files.iter().any(|f| f.bytes_b64.contains(
                &base64::engine::general_purpose::STANDARD.encode("PRIVATE KEY")
            )),
            "the outside file's bytes must never appear in the bundle"
        );
    }

    // 🔴 A symlinked DIRECTORY used to abort the whole publish: is_dir() was
    // false, so fs::read hit it and returned "Is a directory".
    #[cfg(unix)]
    #[test]
    fn a_symlinked_directory_does_not_fail_the_whole_read() {
        let root = temp_root();
        let outside = temp_root();
        fs::create_dir_all(outside.join("stuff")).unwrap();
        fs::write(outside.join("stuff/a.txt"), "outside").unwrap();
        fs::create_dir_all(root.join("app")).unwrap();
        fs::write(root.join("app/main.js"), "real").unwrap();
        std::os::unix::fs::symlink(outside.join("stuff"), root.join("app/linkdir")).unwrap();

        let files = read_folder_files(&root, "app").expect("the walk must succeed");
        assert_eq!(keys(&files), vec!["main.js"]);
    }

    #[test]
    fn rejects_a_path_outside_the_root() {
        let root = temp_root();
        let err = read_folder_files(&root, "../escape").unwrap_err();
        assert!(!err.is_empty());
    }

    #[test]
    fn errors_when_the_requested_folder_is_a_file() {
        let root = temp_root();
        fs::write(root.join("a.txt"), "x").unwrap();
        let err = read_folder_files(&root, "a.txt").unwrap_err();
        assert!(err.contains("is not a folder"), "unexpected error: {}", err);
    }
}

// The tauri-free core of git_remote_url (read_git_remote) — driven against
// throwaway repos so the origin discovery the publish pipeline relies on is
// locked in: the remote comes back VERBATIM (normalization to a canonical
// github.com URL happens in TS, where it is unit-tested without spawning git),
// a subfolder resolves to its enclosing repo, and no repo / no origin both read
// as None instead of erroring.
#[cfg(test)]
mod worktree_ignore_tests {
    use super::*;

    fn temp_repo() -> PathBuf {
        let root = std::env::temp_dir().join(format!("chatoss-wti-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(root.join(".git").join("info")).unwrap();
        root
    }

    #[test]
    fn normal_worktrees_hide_chatoss_in_exclude_and_in_an_existing_gitignore() {
        let root = temp_repo();
        fs::write(root.join(".gitignore"), "node_modules/\n").unwrap();
        ensure_worktree_ignored(&root, true);
        let exclude = fs::read_to_string(root.join(".git/info/exclude")).unwrap();
        assert!(exclude.lines().any(|l| l.trim() == ".chatoss/"));
        let gitignore = fs::read_to_string(root.join(".gitignore")).unwrap();
        assert!(gitignore.lines().any(|l| l.trim() == ".chatoss/"), "the existing behaviour is unchanged");
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn a_review_checkout_never_edits_the_tracked_gitignore() {
        let root = temp_repo();
        fs::write(root.join(".gitignore"), "node_modules/\n").unwrap();
        ensure_worktree_ignored(&root, false);
        let exclude = fs::read_to_string(root.join(".git/info/exclude")).unwrap();
        assert!(exclude.lines().any(|l| l.trim() == ".chatoss/"), "still hidden from git, repo-locally");
        assert_eq!(fs::read_to_string(root.join(".gitignore")).unwrap(), "node_modules/\n", "the tracked .gitignore is byte-for-byte untouched");
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn it_is_idempotent() {
        let root = temp_repo();
        ensure_worktree_ignored(&root, false);
        ensure_worktree_ignored(&root, false);
        let exclude = fs::read_to_string(root.join(".git/info/exclude")).unwrap();
        assert_eq!(exclude.lines().filter(|l| l.trim() == ".chatoss/").count(), 1);
        let _ = fs::remove_dir_all(&root);
    }
}

// The IDE's git-status parser. Pinned against REAL `git status --porcelain=v1
// -z` output shapes: modified, added-staged, untracked, a conflicted pair, and
// a rename (whose original path is a SECOND NUL record — the thing a
// line-based parse gets wrong).
#[cfg(test)]
mod git_status_porcelain_tests {
    use super::*;

    #[test]
    fn parses_every_status_shape() {
        let input = " M src/a.ts\0A  src/b.ts\0?? notes/new.md\0UU src/c.ts\0R  src/new.ts\0src/old.ts\0";
        let entries = parse_porcelain_z(input);
        let paths: Vec<&str> = entries.iter().map(|e| e.path.as_str()).collect();
        assert_eq!(paths, vec!["src/a.ts", "src/b.ts", "notes/new.md", "src/c.ts", "src/new.ts"]);

        let a = &entries[0];
        assert_eq!((a.index, a.worktree), (' ', 'M'));
        assert!(!a.untracked && !a.conflicted);

        let b = &entries[1];
        assert_eq!((b.index, b.worktree), ('A', ' '));

        let untracked = &entries[2];
        assert!(untracked.untracked);
        assert_eq!((untracked.index, untracked.worktree), (' ', '?'));

        let conflicted = &entries[3];
        assert!(conflicted.conflicted);
        assert_eq!((conflicted.index, conflicted.worktree), ('U', 'U'));

        let renamed = &entries[4];
        assert_eq!(renamed.original_path.as_deref(), Some("src/old.ts"));
        assert_eq!((renamed.index, renamed.worktree), ('R', ' '));
    }

    #[test]
    fn empty_output_means_no_changes() {
        assert!(parse_porcelain_z("").is_empty());
        assert!(parse_porcelain_z("\0").is_empty());
    }

    #[test]
    fn a_path_with_spaces_is_kept_whole() {
        let entries = parse_porcelain_z(" M my folder/some file.ts\0");
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0].path, "my folder/some file.ts");
    }
}

#[cfg(test)]
mod git_remote_url_tests {
    use super::*;
    use std::sync::atomic::{AtomicU64, Ordering};

    fn temp_root() -> PathBuf {
        static COUNTER: AtomicU64 = AtomicU64::new(0);
        let n = COUNTER.fetch_add(1, Ordering::SeqCst);
        let dir = std::env::temp_dir().join(format!("chatoss-git-remote-test-{}-{}", std::process::id(), n));
        fs::create_dir_all(&dir).expect("create temp test root");
        simplify_path(fs::canonicalize(&dir).expect("canonicalize temp test root"))
    }

    fn git(dir: &Path, args: &[&str]) {
        let out = Command::new(git_bin())
            .args(args)
            .current_dir(dir)
            .output()
            .expect("spawn git");
        assert!(
            out.status.success(),
            "git {:?} failed: {}",
            args,
            String::from_utf8_lossy(&out.stderr)
        );
    }

    #[test]
    fn reads_the_origin_remote_verbatim() {
        let root = temp_root();
        git(&root, &["init", "-q"]);
        git(&root, &["remote", "add", "origin", "git@github.com:owner/repo.git"]);
        assert_eq!(
            read_git_remote(&root),
            Some("git@github.com:owner/repo.git".to_string()),
            "the scp-style remote must come back exactly as git prints it"
        );
    }

    #[test]
    fn resolves_the_repo_from_a_subfolder() {
        let root = temp_root();
        git(&root, &["init", "-q"]);
        git(&root, &["remote", "add", "origin", "https://github.com/owner/repo.git"]);
        fs::create_dir_all(root.join("app")).unwrap();
        assert_eq!(
            read_git_remote(&root.join("app")),
            Some("https://github.com/owner/repo.git".to_string()),
            "git discovers the enclosing repo from a subfolder — the publish flow depends on this"
        );
    }

    #[test]
    fn no_repo_or_no_origin_reads_as_none() {
        let root = temp_root();
        assert_eq!(read_git_remote(&root), None, "a folder in no repo reads as None, not an error");
        git(&root, &["init", "-q"]);
        assert_eq!(read_git_remote(&root), None, "a repo without an origin remote reads as None");
    }
}

// ---------------------------------------------------------------------------
// with_chatoss_trailer — the "Built with ChatOSS.ai" footer ChatOSS stamps on
// commits IT authors (Kanban card 5). Exercised directly against the exact
// message shapes the two call sites build (git_worktree_commit's default
// message, git_merge_branch's merge-message format), so a regression in either
// is caught here. Neither command's #[tauri::command] wrapper is unit-testable
// without a live tauri::Window/State — same reason app_search_tests and
// read_folder_files_tests above test the tauri-free core fn instead.
// ---------------------------------------------------------------------------
#[cfg(test)]
mod commit_trailer_tests {
    use super::*;

    #[test]
    fn appends_the_footer_with_a_blank_line_separator() {
        let stamped = with_chatoss_trailer("Fix the thing");
        assert_eq!(stamped, "Fix the thing\n\nBuilt with ChatOSS.ai");
    }

    // git_worktree_commit's exact default commit message — must gain the footer.
    #[test]
    fn stamps_the_worktree_commit_default_message() {
        let stamped = with_chatoss_trailer("WIP: commit uncommitted work before merge");
        assert_eq!(stamped, "WIP: commit uncommitted work before merge\n\nBuilt with ChatOSS.ai");
        assert!(stamped.ends_with(CHATOSS_COMMIT_TRAILER));
    }

    // git_merge_branch's exact merge-commit message shape (the format! passed to
    // `git merge --no-ff -m`) — must also gain the footer.
    #[test]
    fn stamps_the_merge_commit_message() {
        let branch = "feat/worktree-x";
        let into_branch = "main";
        let base = format!("Merge worktree branch '{}' into {}", branch, into_branch);
        let stamped = with_chatoss_trailer(&base);
        assert_eq!(stamped, "Merge worktree branch 'feat/worktree-x' into main\n\nBuilt with ChatOSS.ai");
    }

    // 🔴 Idempotency (hard requirement): stamping an already-stamped message must
    // not double the footer. Applying the function twice must be a no-op the
    // second time.
    #[test]
    fn is_idempotent_when_the_message_already_ends_with_the_footer() {
        let once = with_chatoss_trailer("WIP: commit uncommitted work before merge");
        let twice = with_chatoss_trailer(&once);
        assert_eq!(once, twice, "stamping an already-stamped message must not double the footer");
        assert_eq!(twice.matches(CHATOSS_COMMIT_TRAILER).count(), 1, "the footer must appear exactly once");
    }

    // A caller might hand back a message with trailing whitespace/newlines —
    // that must not defeat the already-stamped check.
    #[test]
    fn is_idempotent_across_trailing_whitespace() {
        let already_stamped = "Some subject\n\nBuilt with ChatOSS.ai\n\n  ";
        let stamped = with_chatoss_trailer(already_stamped);
        assert_eq!(stamped, "Some subject\n\nBuilt with ChatOSS.ai");
    }

    // The bare trailer (e.g. an otherwise-empty message) must not double itself.
    #[test]
    fn does_not_double_the_bare_trailer() {
        let stamped = with_chatoss_trailer("Built with ChatOSS.ai");
        assert_eq!(stamped, "Built with ChatOSS.ai");
    }

    // 🔴 No Co-Authored-By trailer, ever (AGENTS.md golden rule 5) — guard the
    // literal constant so a future edit here can't reintroduce one.
    #[test]
    fn never_contains_a_co_authored_by_trailer() {
        let stamped = with_chatoss_trailer("Some commit");
        assert!(!stamped.to_lowercase().contains("co-authored-by"));
        assert!(!CHATOSS_COMMIT_TRAILER.to_lowercase().contains("co-authored-by"));
    }
}

// ---------------------------------------------------------------------------
// Multi-window shell foundation (Phase 4 increment ①).
//
// ChatOSS is now more than one OS window: the config-defined "main" window plus
// zero or more "New Window" (⌘⇧N) shells labelled main-2, main-3, … Each is a
// full, IPC-enabled ChatOSS shell — the capabilities glob "main-*"
// (src-tauri/capabilities/default.capabilities.json) grants them ChatOSS's IPC.
// The IPC-LESS child web views used by the `webview` capability keep their own
// prefixes (chatoss-webview-* pop-outs, chatoss-embed-* embeds), which the glob
// deliberately can't match, so they never gain IPC.
//
// "main" is the LEADER (see src/lib/windowRole.ts): only it runs the Auto +
// background schedulers and the update poller. Cross-window state SYNC is a
// LATER increment — two windows may show diverged state until then (accepted &
// documented). See docs/native-surfaces-phase4-multiwindow-sidecars.md §A4.
// ---------------------------------------------------------------------------

// Is `label` one of ChatOSS's full shell windows (main or main-N)? These are the
// windows that hold unsaved content + participate in the quit-flush handshake;
// the IPC-less child web views (chatoss-webview-*/chatoss-embed-*) are NOT.
fn is_shell_window_label(label: &str) -> bool {
    label == "main" || label.starts_with("main-")
}

// The labels of all live shell windows right now. Backs the quit handshake's
// "expected acks" set and the last-window-close check. Excludes the IPC-less
// child web views via is_shell_window_label.
fn shell_window_labels(app: &tauri::AppHandle) -> HashSet<String> {
    app.webview_windows()
        .into_keys()
        .filter(|label| is_shell_window_label(label))
        .collect()
}

// Which shell window a menu command targets (Phase 4 increment ①). Menu commands
// must act on ONE window — the focused shell — instead of fanning out to every
// open window (⌘N making a chat in both, ⌘B toggling both, …). A default JS
// listen() has target Any and receives EVERY emit, so an emit_to can't scope
// delivery; instead the target label rides in the payload and each JS handler
// returns early unless it matches its own window (mirrors the window-will-close
// idiom). Focus on a pop-out child web view (or no focused window) falls back to
// "main" so a command is never silently dropped.
fn menu_target_label(app: &tauri::AppHandle) -> String {
    app.get_focused_window()
        .map(|w| w.label().to_string())
        .filter(|label| is_shell_window_label(label))
        .unwrap_or_else(|| "main".to_string())
}

// Emit a menu command scoped to the focused shell window. No-payload commands
// pass None and get a bare `{ target }`; switch-section passes its section name
// as `value`, yielding `{ target, value }`. The matching JS listeners gate on
// `payload.target === windowLabel()`.
fn emit_menu_command(app: &tauri::AppHandle, event: &str, value: Option<&str>) {
    let target = menu_target_label(app);
    let _ = match value {
        Some(v) => app.emit(event, serde_json::json!({ "target": target, "value": v })),
        None => app.emit(event, serde_json::json!({ "target": target })),
    };
}

// Monotonic label counter for "New Window": the first extra shell is "main-2"
// (the config window is "main"). fetch_add hands out 2, 3, 4, … and we still
// skip any number whose window is somehow still live, so a reuse can't collide.
static MAIN_WINDOW_COUNTER: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(2);

// "New Window" (⌘⇧N): open another full ChatOSS shell with chrome IDENTICAL to
// "main". We CLONE the main window's WindowConfig (titleBarStyle Overlay,
// hiddenTitle, size/min-size, backgroundColor, dragDropEnabled, …) and only swap
// the label, so a new window can never drift from main's look; the decorum
// plugin's on_window_ready hook positions the traffic lights on EVERY window, so
// the new shell gets the same inset treatment automatically. The cloned config
// carries no explicit URL, so it loads the default index.html — the whole app.
fn open_main_window(app: &tauri::AppHandle, saved_label: Option<&str>) -> Result<String, String> {
    let base = app
        .config()
        .app
        .windows
        .iter()
        .find(|w| w.label == "main")
        .cloned()
        .ok_or_else(|| "main window config not found".to_string())?;
    // For restore: if a saved label was provided and no window with that label
    // exists yet, reuse it EXACTLY — so the reopened window's label matches its
    // saved record (which the frontend reads by label to restore its section).
    // Otherwise mint a new monotonic label (the normal "New Window" path).
    let label = if let Some(lbl) = saved_label {
        if app.get_webview_window(lbl).is_some() {
            // Already open — mint a fresh one instead.
            loop {
                let n = MAIN_WINDOW_COUNTER.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
                let candidate = format!("main-{n}");
                if app.get_webview_window(&candidate).is_none() {
                    break candidate;
                }
            }
        } else {
            lbl.to_string()
        }
    } else {
        loop {
            let n = MAIN_WINDOW_COUNTER.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
            let candidate = format!("main-{n}");
            if app.get_webview_window(&candidate).is_none() {
                break candidate;
            }
        }
    };
    let mut config = base;
    config.label = label.clone();
    WebviewWindowBuilder::from_config(app, &config)
        .map_err(|e| format!("Could not configure the new window: {e}"))?
        .build()
        .map_err(|e| format!("Could not open the new window: {e}"))?;
    Ok(label)
}

// Frontend-callable wrapper around open_main_window, used by the window-state
// restore routine to reopen the extra shell windows (main-2, …) that existed
// before an update/restart. Returns the new window's label so the caller can
// move it to its saved position/screen and switch its section afterwards.
// Synchronous on purpose: WebviewWindowBuilder must run on the main thread,
// and Tauri dispatches sync commands there (the menu handler calls
// open_main_window the same way).
//
// `section` (the "Open in New Window" dock right-click): when provided, the new
// window should boot STRAIGHT INTO that section rather than the stale shared
// section key. The new window learns its section from the durable
// window-state.json via read_window_state_by_label (same path restore uses), so
// we prime a record for the freshly-minted label in that file BEFORE the webview
// finishes loading. The record carries only the section (no geometry — the new
// window opens at the config default size, and Rust will capture its real
// geometry from the WebviewWindow handle at quit time). `external_app_id`, when
// the section is a backdrop for an open .aip app, rides along in the same
// record so the frontend can restore the external app in the new window.
#[tauri::command]
fn open_shell_window(
    app: tauri::AppHandle,
    saved_label: Option<String>,
    section: Option<String>,
    external_app_id: Option<String>,
) -> Result<String, String> {
    let label = open_main_window(&app, saved_label.as_deref())?;
    // Prime the durable window-state file with a section record for the new
    // label so the booting webview's consumeRestoredSection() finds it. The
    // geometry fields are 0 placeholders — Rust reads real geometry from the
    // WebviewWindow handle at quit time (save_window_states) and overwrites
    // them. On the quit paths that DON'T run save_window_states (Dock
    // right-click -> Quit, AppleScript `quit`, logout — straight through
    // `terminate:`, bypassing flush_before_quit) the 0x0 placeholder survives
    // to the next launch; the frontend restore (hasValidGeometry in
    // windowState.ts) treats 0x0 as "no geometry" and leaves the window at its
    // creation size instead of shrinking it to an invisible 0x0 ghost. So the
    // 0 placeholder is safe.
    if let Some(section) = section {
        prime_window_section(&app, &label, &section, external_app_id.as_deref());
    }
    Ok(label)
}

// Write (merge) a minimal WindowStateRecord for `label` carrying only `section`
// (and optionally external_app_id) into window-state.json, so a freshly-opened
// window reads that section on boot via read_window_state_by_label. Best-effort:
// a failure is logged and ignored — the window still opens; it just won't be
// pre-switched to the requested section (falls back to the shared section key).
fn prime_window_section(
    app: &tauri::AppHandle,
    label: &str,
    section: &str,
    external_app_id: Option<&str>,
) {
    let app = app.clone();
    let label = label.to_string();
    let section = section.to_string();
    let external_app_id = external_app_id.map(|s| s.to_string());
    tauri::async_runtime::spawn(async move {
        let _ = prime_window_section_async(&app, &label, &section, external_app_id.as_deref()).await;
    });
}

async fn prime_window_section_async(
    app: &tauri::AppHandle,
    label: &str,
    section: &str,
    external_app_id: Option<&str>,
) -> Result<(), String> {
    // Read the current records (if any), upsert a minimal record for this label,
    // and write the array back. We preserve every other window's record.
    let mut records: Vec<WindowStateRecord> =
        match read_app_data(app.clone(), WINDOW_STATE_FILE.to_string()).await? {
            Some(content) => serde_json::from_str(&content).unwrap_or_default(),
            None => Vec::new(),
        };
    let existing_idx = records.iter().position(|r| r.label == label);
    let ext = external_app_id.map(|s| s.to_string());
    if let Some(idx) = existing_idx {
        // Only overwrite the section + external app (leave any real geometry alone).
        records[idx].section = section.to_string();
        if ext.is_some() {
            records[idx].external_app_id = ext.clone();
        }
    } else {
        records.push(WindowStateRecord {
            label: label.to_string(),
            section: section.to_string(),
            monitor: None,
            x: 0.0,
            y: 0.0,
            width: 0.0,
            height: 0.0,
            maximized: false,
            focus_id: None,
            project_root: None,
            external_app_id: ext.clone(),
            create_mode: None,
            view_mode: None,
        });
    }
    let json = serde_json::to_string(&records).unwrap_or_else(|_| "[]".to_string());
    write_app_data(app.clone(), WINDOW_STATE_FILE.to_string(), json).await
}

// ---------------------------------------------------------------------------
// Window-state snapshot + restore (Phase 4 — reopen windows after update).
//
// The in-app updater restarts the whole process (`restart_app`), and on relaunch
// Tauri recreates ONLY the config-defined "main" window — every extra shell
// (main-2, …) the user had open is gone, and nothing remembered what screen or
// section each was on. To make an update feel like a continuation rather than a
// reset, each window captures its own geometry + active section during the
// existing `app-will-quit` flush handshake and merges it into a shared JSON
// app-data file; on the next launch the leader reads that file and reopens one
// window per entry, moving each to its saved screen/position and section.
//
// Concurrency: `save_window_state` is called by every window during the same
// broadcast, so the per-window records are merged under a process-wide Mutex
// (read-merge-write is serialized, no clobber). `read_window_state` hands the
// collected array back to the leader; `clear_window_state` wipes it after a
// successful restore so a later normal launch doesn't reopen stale windows.

/// One saved shell window. `monitor` is the monitor name Tauri reports
/// (`Monitor::name()`), used to re-seat the window on the SAME display after a
/// relaunch; if that display is gone at restore time the frontend falls back to
/// the primary monitor with an offset so a window never opens off-screen. The
/// `label` is the saved window's Tauri label so restore can re-key the extra
/// windows deterministically; `section` is the active ChatOSS section.
#[derive(Deserialize, Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct WindowStateRecord {
    label: String,
    section: String,
    monitor: Option<String>,
    x: f64,
    y: f64,
    width: f64,
    height: f64,
    maximized: bool,
    // The FOCUSED item this window was showing, keyed per section so the window
    // restores to the exact conversation/project it was on (not the most-recent
    // one the user touched in another window): Chat → active conversation id,
    // Code → open project path, Kanban → active chat id, etc. Empty for sections
    // with no focusable item. Optional so older snapshots still deserialize.
    #[serde(default)]
    focus_id: Option<String>,
    // The Code/Create OPEN PROJECT path, captured alongside focus_id so a Code
    // window restores both its conversation AND its project. (Setting the active
    // Code conversation also re-opens that conversation's own project, but a
    // window with a project open and no conversation yet still needs this.)
    #[serde(default)]
    project_root: Option<String>,
    // The installed .aip app in front, when the window was showing an external
    // app instead of a built-in section (null for built-in sections). Captured
    // at quit so a window restores its external app too. Also used by the
    // "Open in New Window" dock right-click to prime a fresh window with an
    // external app — see open_shell_window / prime_window_section.
    #[serde(default)]
    external_app_id: Option<String>,
    // The Code|Create|Remix view toggle inside the Code section, captured
    // per-window so each window restores its own view (not the last-focused
    // window's). Null for non-Code sections / older snapshots. `view_mode` is
    // the current string; `create_mode` is the legacy boolean (still written so
    // a snapshot from this build stays readable if needed, and read as the
    // fallback for pre-Remix snapshots).
    #[serde(default)]
    create_mode: Option<bool>,
    #[serde(default)]
    view_mode: Option<String>,
}

/// The non-geometric part of a window's state — section + focused conversation/
/// project — pushed PROACTIVELY by the frontend on every change (not at quit
/// time). The frontend keeps this in sync continuously, so it's always current
/// when a quit lands. Rust then only has to grab each window's GEOMETRY at quit
/// (which it can do synchronously via the WebviewWindow handle — no IPC
/// round-trips, no race against the 1.5s quit deadline that killed the old
/// quit-time capture: 3 windows × 6 async IPCs each couldn't finish in time).
#[derive(Deserialize, Serialize, Clone, Default)]
#[serde(rename_all = "camelCase")]
struct WindowContext {
    section: String,
    #[serde(default)]
    focus_id: Option<String>,
    #[serde(default)]
    project_root: Option<String>,
    #[serde(default)]
    external_app_id: Option<String>,
    // The Code|Create|Remix view toggle inside the Code section. Tracked
    // PER-WINDOW (not a single shared localStorage key) so two windows — one in
    // Code, one in Create — each remember their own view on quit/reopen.
    // Optional so older snapshots still deserialize; view_mode is the string
    // form, create_mode the legacy boolean fallback.
    #[serde(default)]
    create_mode: Option<bool>,
    #[serde(default)]
    view_mode: Option<String>,
}

/// Process-wide buffers:
///   • CONTEXT_BUF — the frontend pushes section+focus here on every change,
///     keyed by window label. Always current, so a quit (even a hard one) can't
///     lose the focused conversation.
///   • WINDOW_STATE_BUF — the fully-assembled records (context + geometry),
///     written to the app-data file.
static CONTEXT_BUF: OnceLock<Mutex<HashMap<String, WindowContext>>> = OnceLock::new();
static WINDOW_STATE_BUF: OnceLock<Mutex<Vec<WindowStateRecord>>> = OnceLock::new();

fn context_buf() -> &'static Mutex<HashMap<String, WindowContext>> {
    CONTEXT_BUF.get_or_init(|| Mutex::new(HashMap::new()))
}

fn window_state_buf() -> &'static Mutex<Vec<WindowStateRecord>> {
    WINDOW_STATE_BUF.get_or_init(|| Mutex::new(Vec::new()))
}

const WINDOW_STATE_FILE: &str = "window-state.json";

// Push this window's section + focus from the frontend. Called PROACTIVELY
// (on every section/focus change), NOT at quit time — so the context is always
// current when a quit lands, with no IPC race against the quit deadline.
#[tauri::command]
fn set_window_context(window: tauri::Window, context: WindowContext) {
    if let Ok(mut buf) = context_buf().lock() {
        buf.insert(window.label().to_string(), context);
    }
}

// THIS window's last-pushed context, read back from the same process-wide buffer.
// `None` on a first launch (the page has not pushed anything yet). After a web
// view RELOAD — macOS ended its content process and Tauri reloaded it, which is
// not a relaunch, so the durable window-state file is long cleared — it still
// holds the section + chat + project this window was on, which is exactly what
// the reloaded page needs to land back where the user was (instead of the shared
// section key's last writer and the newest chat across every project). The
// window is identified by the invoking window itself, never by an argument.
#[tauri::command]
fn read_window_context(window: tauri::Window) -> Option<WindowContext> {
    context_buf().lock().ok().and_then(|buf| buf.get(window.label()).cloned())
}

// Called from flush_before_quit (after the acks resolve, BEFORE teardown):
// assemble each live window's record from its pushed context + the geometry
// we read DIRECTLY from the WebviewWindow handle (no frontend IPC, no race),
// then write the full set to the app-data file. This is why 3-window capture
// now completes: no async round-trips, just a synchronous read per window.
fn save_window_states(app: &tauri::AppHandle) {
    let mut records: Vec<WindowStateRecord> = Vec::new();
    let context = context_buf().lock().ok();
    for label in shell_window_labels(app) {
        let Some(win) = app.get_webview_window(&label) else { continue };
        let pos = win.outer_position().unwrap_or(tauri::PhysicalPosition::new(0, 0));
        let mut size = win.outer_size().unwrap_or(tauri::PhysicalSize::new(1180, 820));
        // A live window can report a 0x0 size in a degenerate state — e.g. the
        // invisible ghost left by an uncaptured primed record. Persisting 0x0
        // would make the next restore skip its resize (the hasValidGeometry
        // guard handles it, harmless) but writing honest geometry means a
        // window that was fine but momentarily 0x0 still restores at a real
        // size. Fall back to the documented default.
        if size.width == 0 || size.height == 0 {
            size = tauri::PhysicalSize::new(1180, 820);
        }
        let monitor = win.current_monitor().ok().flatten();
        let maximized = win.is_maximized().unwrap_or(false);
        let scale = monitor.as_ref().map(|m| m.scale_factor()).unwrap_or(1.0);
        let logical_pos = pos.to_logical::<f64>(scale);
        let logical_size = size.to_logical::<f64>(scale);
        let ctx = context
            .as_ref()
            .and_then(|c| c.get(&label))
            .cloned()
            .unwrap_or_default();
        records.push(WindowStateRecord {
            label: label.clone(),
            section: ctx.section,
            monitor: monitor.as_ref().and_then(|m| m.name()).map(|n| n.to_string()),
            x: logical_pos.x,
            y: logical_pos.y,
            width: logical_size.width,
            height: logical_size.height,
            maximized,
            focus_id: ctx.focus_id,
            project_root: ctx.project_root,
            external_app_id: ctx.external_app_id,
            create_mode: ctx.create_mode,
            view_mode: ctx.view_mode,
        });
    }
    drop(context);
    let json = serde_json::to_string(&records).unwrap_or_else(|_| "[]".to_string());
    if let Ok(mut buf) = window_state_buf().lock() {
        *buf = records;
    }
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        let _ = write_app_data(app, WINDOW_STATE_FILE.to_string(), json).await;
    });
}

// Read the saved window-state array (the leader calls this once on launch to
// decide which windows to reopen). Ok(None) when no snapshot exists yet (a
// fresh user or first run) — the frontend treats that as "just open main".
#[tauri::command]
async fn read_window_state(app: tauri::AppHandle) -> Result<Option<Vec<WindowStateRecord>>, String> {
    let Some(content) = read_app_data(app, WINDOW_STATE_FILE.to_string()).await? else {
        return Ok(None);
    };
    let records: Vec<WindowStateRecord> =
        serde_json::from_str(&content).map_err(|e| format!("Bad window-state JSON: {}", e))?;
    Ok(Some(records))
}

// Read ONE window's saved record by label. A freshly-reopened extra window
// calls this on its own boot to learn the section it should show — reading the
// DURABLE file instead of a localStorage override, which races the new webview's
// load (localStorage writes flush asynchronously; the new window could boot and
// read before the leader's priming write landed, so every extra window fell back
// to the shared section key and landed on the leader's section). The file is
// already written by the time we reopen windows, so this is race-free. Returns
// None if there's no snapshot or no entry for this label (a normal launch).
#[tauri::command]
async fn read_window_state_by_label(
    app: tauri::AppHandle,
    label: String,
) -> Result<Option<WindowStateRecord>, String> {
    let Some(content) = read_app_data(app, WINDOW_STATE_FILE.to_string()).await? else {
        return Ok(None);
    };
    let records: Vec<WindowStateRecord> =
        serde_json::from_str(&content).map_err(|e| format!("Bad window-state JSON: {}", e))?;
    Ok(records.into_iter().find(|r| r.label == label))
}

// Wipe the snapshot after a successful restore so a subsequent NORMAL launch
// (no prior multi-window session) doesn't reopen windows the user already
// closed. The leader calls this once its reopen sequence is committed.
#[tauri::command]
async fn clear_window_state(app: tauri::AppHandle) -> Result<(), String> {
    if let Ok(mut buf) = window_state_buf().lock() {
        buf.clear();
    }
    write_app_data(
        app,
        WINDOW_STATE_FILE.to_string(),
        "[]".to_string(),
    )
    .await
}

// ---------------------------------------------------------------------------
// Quit-flush handshake — make EVERY quit path flush conversation data first.
//
// The failure this prevents (it happened for real — "reinstalling the app
// deleted my last messages"): WKWebView commits localStorage to disk
// asynchronously, and the file backups in lib/appData.ts are write-throttled,
// so at the instant a quit lands, the newest conversation state can exist only
// in memory / in an uncommitted write. The old code gave the frontend a grace
// period ONLY on WindowEvent::CloseRequested (the red close button). On macOS,
// ⌘Q never fires that event: muda's predefined Quit item invokes the native
// `terminate:` selector, and tao has no applicationShouldTerminate handler, so
// the process tears down without the event loop ever seeing the quit — every
// ⌘Q was effectively a hard kill.
//
// The fix has three legs, all funneling through flush_before_quit():
//   1. The predefined Quit menu item is REPLACED with a custom one (id
//      "quit", accelerator ⌘Q) so quitting goes through on_menu_event — a
//      normal, running event loop — instead of `terminate:`.
//   2. WindowEvent::CloseRequested (red button) prevents the close, flushes,
//      then destroys the window.
//   3. RunEvent::ExitRequested (any other loop-visible exit) prevents the
//      exit, flushes, then exits for real.
// The handshake: emit "app-will-quit" → the frontend synchronously flushes
// every throttled localStorage save, awaits the file backups reaching disk,
// then invokes quit_flush_done → we add a short grace sleep for WKWebView's
// own async localStorage commit → proceed with the quit. The wait happens on
// a BACKGROUND thread (never block the main thread — webview IPC, including
// the ack itself, is delivered on it) and is capped by a timeout so a dead
// webview can never wedge the quit.
//
// Still uncovered (can't be intercepted without patching the ObjC app
// delegate): Dock right-click → Quit, AppleScript `quit`, logout/shutdown —
// those go straight through `terminate:`. The bounded-staleness backup
// throttle (lib/appData.ts) caps that loss at ~1s of a mid-stream reply.
//
// Phase 4 increment ① makes this MULTI-WINDOW-aware. The single ack became a
// per-window ack SET: a full quit (⌘Q / last-window close) waits for EVERY live
// shell window to flush; a NON-FINAL window close flushes just the one window
// that's closing (flush_before_window_close) WITHOUT process teardown, so the
// remaining windows keep running. See §A4 of the design doc.
// ---------------------------------------------------------------------------
#[derive(Default)]
struct QuitState {
    // Window labels that have acked their flush (recorded by quit_flush_done from
    // the invoking window's own label). Shared by both handshakes; each captures
    // its own expected set and waits for a superset.
    acked: Mutex<HashSet<String>>,
    // The FULL-QUIT flush finished (all acked or timeout) — quit events may now
    // pass through and actually exit the process.
    ready: AtomicBool,
    // A full-quit handshake is already underway; later full-quit requests just wait.
    started: AtomicBool,
}

// The frontend calls this (via notifyQuitFlushDone) once its flush completed.
// Tauri injects the invoking `window`, so the ack carries that window's label
// with no change to the JS call site — the per-window handshake keys on it.
#[tauri::command]
fn quit_flush_done(window: tauri::Window, state: tauri::State<QuitState>) {
    if let Ok(mut acked) = state.acked.lock() {
        acked.insert(window.label().to_string());
    }
}

// Restart the app cleanly (the in-app updater's relaunch — Phase 4 data-loss fix).
// The old path called plugin-process relaunch() with NO flush, so a stale window's
// state could win and pending SQLite writes were cut off mid-write. This routes
// the restart through the EXISTING full-quit handshake: flush EVERY live window
// (per-window acks + timeout + grace, identical to ⌘Q), tear down PTY/MCP, THEN
// relaunch. `flush_before_quit` sets `ready` before calling `then`, so the restart
// (an ExitRequested with RESTART_EXIT_CODE from AppHandle::restart, which exists in
// Tauri v2) passes the ExitRequested guard and the process re-launches instead of
// exiting. Invoked from relaunchApp() (src/lib/updateCheck.ts) after the update is
// downloaded + swapped in place. Returns immediately (the handshake runs on a
// background thread); the relaunch follows once the acks/timeout resolve.
#[tauri::command]
fn restart_app(app: tauri::AppHandle) {
    flush_before_quit(&app, |handle| handle.restart());
}

const QUIT_ACK_TIMEOUT_MS: u64 = 1500;
const QUIT_GRACE_MS: u64 = 250;
const WINDOW_CLOSE_ACK_TIMEOUT_MS: u64 = 1500;

// Full app quit: flush EVERY live shell window, then run process teardown and
// the caller's exit. Emits "app-will-quit" (broadcast) and waits until every
// window that was live at flush start has acked, OR one overall deadline. The
// windows flush in parallel off the single broadcast, so one bounded wait covers
// them all and one hung window can't push quit past the deadline (the old
// single-window behavior — one 1.5s cap — is preserved exactly for one window).
fn flush_before_quit(
    app: &tauri::AppHandle,
    then: impl FnOnce(&tauri::AppHandle) + Send + 'static,
) {
    let state = app.state::<QuitState>();
    if state.started.swap(true, Ordering::SeqCst) {
        // Another quit path already started the handshake; its `then` will
        // finish the job (all of them converge on the app exiting).
        return;
    }
    // Capture who we expect to hear from, and reset the ack set for this round.
    let expected = shell_window_labels(app);
    if let Ok(mut acked) = state.acked.lock() {
        acked.clear();
    }
    let _ = app.emit("app-will-quit", ());
    let handle = app.clone();
    std::thread::spawn(move || {
        let state = handle.state::<QuitState>();
        let start = std::time::Instant::now();
        loop {
            let all_acked = state
                .acked
                .lock()
                .map(|acked| expected.iter().all(|label| acked.contains(label)))
                .unwrap_or(true);
            if all_acked
                || start.elapsed() >= std::time::Duration::from_millis(QUIT_ACK_TIMEOUT_MS)
            {
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(10));
        }
        let acked_count = state.acked.lock().map(|a| a.len()).unwrap_or(0);
        eprintln!(
            "[chatoss] quit flush: {}/{} window(s) acked after {}ms",
            acked_count,
            expected.len(),
            start.elapsed().as_millis()
        );
        // 🔴 TEMP DEBUG
        eprintln!("[chatoss] saving window states (geometry from Rust, context from frontend)…");
        // Capture every live window's geometry DIRECTLY (no frontend IPC — the old
        // quit-time capture raced the 1.5s deadline and 2 of 3 windows never
        // finished their 6 async IPC round-trips). The context (section+focus)
        // was pushed continuously by the frontend, so it's already current.
        save_window_states(&handle);
        // The ack covers JS-side flushes; WKWebView's own localStorage disk
        // commit is async and uncontrollable from JS — give it a beat.
        std::thread::sleep(std::time::Duration::from_millis(QUIT_GRACE_MS));
        state.ready.store(true, Ordering::SeqCst);
        // Process teardown — the whole app is going away.
        if let Some(registry) = handle.try_state::<pty::PtyRegistry>() {
            pty::kill_all(&handle, registry.inner());
        }
        if let Some(registry) = handle.try_state::<pty::AppPtyRegistry>() {
            pty::kill_all_app_ptys(&handle, registry.inner());
        }
        mcp::shutdown_all();
        if let Some(registry) = handle.try_state::<process::ProcessRegistry>() {
            process::shutdown_all_processes(registry.inner());
        }
        // Belt-and-braces: drop the keep-awake sleep assertion. This is NOT the
        // mechanism — the assertion is in-process, so the OS releases it on any
        // exit including SIGKILL and a crash (that is the whole reason it isn't
        // a `caffeinate` child). Releasing here just makes it happen a moment
        // earlier, and covers the updater's restart path where the replacement
        // process starts before this one is fully reaped.
        power::release_all();
        // RC-4: checkpoint the WAL into the main db file LAST, right before
        // exit, so a clean quit never leaves a multi-MB -wal file behind (the
        // 13.9MB bug). The frontend's ack means every throttled SQLite write
        // has settled, and the teardown above is the last thing that could
        // trigger a write. checkpoint_and_close runs PRAGMA
        // wal_checkpoint(TRUNCATE) AND closes the connection — exit(0) never
        // runs destructors, so the close must be explicit (the last-connection
        // close is what removes the -wal/-shm files).
        if let Some(db_state) = handle.try_state::<db::DbState>() {
            match db::checkpoint_and_close(&db_state) {
                Ok((busy, log, checkpointed)) => {
                    eprintln!(
                        "[chatoss] quit: WAL checkpointed (busy={}, log={}, checkpointed={}) and connection closed",
                        busy, log, checkpointed
                    );
                }
                Err(e) => eprintln!("[chatoss] quit: WAL checkpoint failed: {}", e),
            }
        }
        then(&handle);
    });
}

// A window close (red button / ⌘W): flush just the one window that's closing,
// then run the caller's action (destroy the window). Unlike flush_before_quit
// this does NOT arm the global quit state and does NOT tear down PTYs/MCP — the
// app keeps running (with zero windows if this was the last one), so persistent
// terminal sessions stay alive and re-attachable. Rust broadcasts
// "window-will-close" carrying the closing window's label; only that window
// acts + acks (a default JS listen() has target Any, so a Tauri emit_to can't
// restrict delivery — the label in the payload is what scopes it). See
// src/App.tsx.
fn flush_before_window_close(window: &tauri::Window, then: impl FnOnce() + Send + 'static) {
    let app = window.app_handle().clone();
    let label = window.label().to_string();
    // Drop any stale ack for this label so we wait for a FRESH one.
    if let Ok(mut acked) = app.state::<QuitState>().acked.lock() {
        acked.remove(&label);
    }
    let _ = app.emit("window-will-close", label.clone());
    std::thread::spawn(move || {
        let state = app.state::<QuitState>();
        let start = std::time::Instant::now();
        loop {
            let acked = state
                .acked
                .lock()
                .map(|a| a.contains(&label))
                .unwrap_or(true);
            if acked
                || start.elapsed() >= std::time::Duration::from_millis(WINDOW_CLOSE_ACK_TIMEOUT_MS)
            {
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(10));
        }
        // Same WKWebView localStorage grace as the full-quit path.
        std::thread::sleep(std::time::Duration::from_millis(QUIT_GRACE_MS));
        then();
    });
}

// ── webview capability: an OS-enforced, allowlist-restricted web window ───────
// A .aip app with the "webview" capability can open a real top-level web-content
// window (not an iframe — so sites that refuse framing via X-Frame-Options load
// fine) pointed at a URL. The window's navigation is LOCKED to the app's
// webviewAllowlist here in Rust: on_navigation cancels any navigation to a host
// not on the list, so the allowlist is a true security boundary (a "firewall")
// that page JS can't escape. The child window is created under a fresh label not
// listed in any capability file, so it inherits NO Tauri IPC permissions — it's
// an ordinary sandboxed browser view.

#[derive(Deserialize)]
struct OpenWebviewReq {
    url: String,
    allow: Vec<String>,
    title: Option<String>,
    width: Option<f64>,
    height: Option<f64>,
}

#[derive(Deserialize)]
struct CloseWebviewReq {
    id: String,
}

// Normalize an allowlist entry (or URL) to a bare lowercase host: drop scheme,
// leading "www.", and any path/query/fragment/port.
fn webview_norm_host(entry: &str) -> String {
    let mut s = entry.trim().to_lowercase();
    if let Some(idx) = s.find("://") {
        s = s[idx + 3..].to_string();
    }
    if let Some(stripped) = s.strip_prefix("www.") {
        s = stripped.to_string();
    }
    for sep in ['/', '?', '#', ':'] {
        if let Some(idx) = s.find(sep) {
            s.truncate(idx);
        }
    }
    s
}

// Is `host` allowed by the allowlist — an exact host match or a subdomain of an
// allowed host (so "en.wikipedia.org" passes for "wikipedia.org")?
fn webview_host_allowed(host: &str, allow: &[String]) -> bool {
    let mut h = host.trim().to_lowercase();
    if let Some(stripped) = h.strip_prefix("www.") {
        h = stripped.to_string();
    }
    allow
        .iter()
        .map(|a| webview_norm_host(a))
        .filter(|a| !a.is_empty())
        .any(|a| h == a || h.ends_with(&format!(".{}", a)))
}

fn webview_url_allowed(url_str: &str, allow: &[String]) -> bool {
    match tauri::Url::parse(url_str) {
        Ok(u) => u.host_str().map(|h| webview_host_allowed(h, allow)).unwrap_or(false),
        Err(_) => false,
    }
}

static WEBVIEW_COUNTER: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

// Sync command → runs on the main thread, where window creation must happen on
// macOS. Returns the new window's label (its id) for close_webview.
#[tauri::command]
fn open_webview(app: tauri::AppHandle, req: OpenWebviewReq) -> Result<String, String> {
    if !(req.url.starts_with("http://") || req.url.starts_with("https://")) {
        return Err("webview.open needs an http(s) URL.".into());
    }
    let allow = req.allow.clone();
    if allow.iter().map(|a| webview_norm_host(a)).all(|a| a.is_empty()) {
        return Err("This app declared no webviewAllowlist, so no site can be opened.".into());
    }
    // Defense in depth (the bridge already checks): the initial URL must be allowed.
    if !webview_url_allowed(&req.url, &allow) {
        return Err(format!("Blocked by the app's webviewAllowlist: {} is not allowed.", req.url));
    }
    let url = tauri::Url::parse(&req.url).map_err(|e| format!("Bad URL: {e}"))?;
    let n = WEBVIEW_COUNTER.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    let label = format!("chatoss-webview-{n}");
    let title = req.title.unwrap_or_else(|| "ChatOSS".to_string());
    let allow_for_nav = allow.clone();

    let mut builder = WebviewWindowBuilder::new(&app, label.clone(), WebviewUrl::External(url))
        .title(title)
        // THE FIREWALL: return false to cancel a navigation. Any host not on the
        // allowlist (including links clicked inside a loaded page, and redirects)
        // is blocked by the OS before it loads.
        .on_navigation(move |u| u.host_str().map(|h| webview_host_allowed(h, &allow_for_nav)).unwrap_or(false));
    builder = match (req.width, req.height) {
        (Some(w), Some(h)) if w > 0.0 && h > 0.0 => builder.inner_size(w, h),
        _ => builder.inner_size(1000.0, 760.0),
    };
    builder.build().map_err(|e| format!("Could not open the web window: {e}"))?;
    Ok(label)
}

#[tauri::command]
fn close_webview(app: tauri::AppHandle, req: CloseWebviewReq) -> Result<(), String> {
    // Pop-out window (open_webview)?
    if let Some(win) = app.get_webview_window(&req.id) {
        win.close().map_err(|e| format!("Could not close the web window: {e}"))?;
        return Ok(());
    }
    // Embedded child webview (embed_webview, added via Window::add_child)?
    if let Some(wv) = app.webviews().get(&req.id) {
        wv.close().map_err(|e| format!("Could not close the embedded web view: {e}"))?;
    }
    Ok(())
}

// ── embedded webview (Phase 1): a web view mounted INSIDE the app window ───────
// Same allowlist + on_navigation firewall as open_webview, but rendered as a
// CHILD Webview positioned in the main window (Tauri `unstable` multi-webview via
// Window::add_child) rather than a separate window — so an app (e.g. PageCOW) can
// present real sites as in-app tabs. Position/size are LOGICAL pixels in the main
// window's coordinate space; the host bridge translates the app's iframe-local
// rect before calling this. The child gets a fresh label absent from every
// capabilities file → it inherits NO Tauri IPC (a plain browser view).
#[derive(Deserialize)]
struct EmbedWebviewReq {
    url: String,
    allow: Vec<String>,
    x: f64,
    y: f64,
    width: f64,
    height: f64,
}

// Emitted to the frontend as the embedded view loads pages, so an app can drive a
// URL bar + loading spinner + tab title. Routed to the owning app by `id`.
#[derive(Clone, Serialize)]
struct EmbeddedWebviewEvent {
    id: String,
    url: String,
    /// true when a page starts loading, false when it finishes.
    loading: bool,
}

#[tauri::command]
fn embed_webview(
    window: tauri::Window,
    app: tauri::AppHandle,
    req: EmbedWebviewReq,
) -> Result<String, String> {
    // Embedded child web views are hard-bound to the "main" window (add_child +
    // main-window-relative rect math), so a secondary shell window (main-2, …)
    // can't host them in this increment — refuse with a clear error rather than
    // paint the child into the WRONG window. Pop-out webview.open works from any
    // window. See the Phase 4 design doc §A4 (embeds are leader-window-only in v1).
    if window.label() != "main" {
        return Err("Embedded web views are only available in the main window in this version.".into());
    }
    if !(req.url.starts_with("http://") || req.url.starts_with("https://")) {
        return Err("webview.embed needs an http(s) URL.".into());
    }
    let allow = req.allow.clone();
    if allow.iter().map(|a| webview_norm_host(a)).all(|a| a.is_empty()) {
        return Err("This app declared no webviewAllowlist, so no site can be embedded.".into());
    }
    if !webview_url_allowed(&req.url, &allow) {
        return Err(format!("Blocked by the app's webviewAllowlist: {} is not allowed.", req.url));
    }
    let url = tauri::Url::parse(&req.url).map_err(|e| format!("Bad URL: {e}"))?;
    let window = app
        .get_window("main")
        .ok_or_else(|| "main window not found".to_string())?;
    let n = WEBVIEW_COUNTER.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    let label = format!("chatoss-embed-{n}");
    let allow_for_nav = allow.clone();
    let app_for_events = app.clone();
    // THE FIREWALL (verbatim from open_webview): any host off the allowlist is
    // cancelled by the OS before it loads — in-page clicks and redirects included.
    let builder = tauri::webview::WebviewBuilder::new(label.clone(), WebviewUrl::External(url))
        .on_navigation(move |u| u.host_str().map(|h| webview_host_allowed(h, &allow_for_nav)).unwrap_or(false))
        // Stream load start/finish + the committed URL to the frontend so the app
        // can render a URL bar, spinner, and tab title (covers redirects + clicks).
        .on_page_load(move |webview, payload| {
            let loading = matches!(payload.event(), tauri::webview::PageLoadEvent::Started);
            let _ = app_for_events.emit(
                "embedded-webview-event",
                EmbeddedWebviewEvent {
                    id: webview.label().to_string(),
                    url: payload.url().to_string(),
                    loading,
                },
            );
        });
    let w = if req.width > 0.0 { req.width } else { 800.0 };
    let h = if req.height > 0.0 { req.height } else { 600.0 };
    window
        .add_child(
            builder,
            tauri::LogicalPosition::new(req.x, req.y),
            tauri::LogicalSize::new(w, h),
        )
        .map_err(|e| format!("Could not embed the web view: {e}"))?;
    Ok(label)
}

// Reposition/resize an embedded child webview — the app calls this on scroll/
// resize to keep the view glued to its container (coordinates already translated
// to window logical px by the host bridge).
#[derive(Deserialize)]
struct SetEmbeddedBoundsReq {
    id: String,
    x: f64,
    y: f64,
    width: f64,
    height: f64,
}

#[tauri::command]
fn set_embedded_bounds(app: tauri::AppHandle, req: SetEmbeddedBoundsReq) -> Result<(), String> {
    if let Some(wv) = app.webviews().get(&req.id) {
        wv.set_position(tauri::LogicalPosition::new(req.x, req.y))
            .map_err(|e| format!("Could not move the embedded view: {e}"))?;
        let w = if req.width > 0.0 { req.width } else { 1.0 };
        let h = if req.height > 0.0 { req.height } else { 1.0 };
        wv.set_size(tauri::LogicalSize::new(w, h))
            .map_err(|e| format!("Could not resize the embedded view: {e}"))?;
    }
    Ok(())
}

// Navigate an embedded child webview to a new URL (for the app's URL bar / links).
// Re-validated against the allowlist here AND the on_navigation firewall still
// applies, so an app can never point an embedded view off its allowlist.
#[derive(Deserialize)]
struct NavigateEmbeddedReq {
    id: String,
    url: String,
    allow: Vec<String>,
}

#[tauri::command]
fn navigate_embedded(app: tauri::AppHandle, req: NavigateEmbeddedReq) -> Result<(), String> {
    if !(req.url.starts_with("http://") || req.url.starts_with("https://")) {
        return Err("webview.navigate needs an http(s) URL.".into());
    }
    if !webview_url_allowed(&req.url, &req.allow) {
        return Err(format!("Blocked by the app's webviewAllowlist: {} is not allowed.", req.url));
    }
    let url = tauri::Url::parse(&req.url).map_err(|e| format!("Bad URL: {e}"))?;
    if let Some(wv) = app.webviews().get(&req.id) {
        wv.navigate(url)
            .map_err(|e| format!("Could not navigate the embedded view: {e}"))?;
    }
    Ok(())
}

// History controls for an embedded view (back / forward / reload) for the app's
// browser toolbar. Done via injected JS in the child page — the on_navigation
// firewall still applies, so back/forward can only reach already-allowed URLs.
#[derive(Deserialize)]
struct EmbeddedHistoryReq {
    id: String,
    action: String,
}

#[tauri::command]
fn embedded_history(app: tauri::AppHandle, req: EmbeddedHistoryReq) -> Result<(), String> {
    let js = match req.action.as_str() {
        "back" => "history.back()",
        "forward" => "history.forward()",
        "reload" => "location.reload()",
        other => return Err(format!("unknown history action: {other}")),
    };
    if let Some(wv) = app.webviews().get(&req.id) {
        wv.eval(js).map_err(|e| format!("Could not run the history action: {e}"))?;
    }
    Ok(())
}

// ── notifications capability: OS notification banners ─────────────────────────
// A .aip app with the "notifications" capability calls
// window.chatoss.notifications.send({ title, body }); the bridge (capability-
// gated + prompt-approved in lib/approvals.ts) forwards to this command, which
// renders the banner via tauri-plugin-notification. There is no per-app OS
// boundary to enforce here (unlike webview's allowlist) — the security gate is
// ChatOSS's approval prompt — so this is a thin, honest pass-through. On macOS
// the first call requests ChatOSS.app's system notification permission.
#[derive(Deserialize)]
struct NotifyReq {
    title: String,
    body: Option<String>,
}

#[tauri::command]
fn notify(app: tauri::AppHandle, req: NotifyReq) -> Result<(), String> {
    use tauri_plugin_notification::{NotificationExt, PermissionState};
    let title = req.title.trim();
    if title.is_empty() {
        return Err("A notification needs a non-empty title.".into());
    }
    let notifier = app.notification();
    // Best-effort: request the macOS system permission if it isn't granted yet.
    // A denied permission simply means no banner appears (not an error we raise).
    if !matches!(notifier.permission_state(), Ok(PermissionState::Granted)) {
        let _ = notifier.request_permission();
    }
    let mut builder = notifier.builder().title(title);
    if let Some(body) = req.body.as_deref() {
        let body = body.trim();
        if !body.is_empty() {
            builder = builder.body(body);
        }
    }
    builder
        .show()
        .map_err(|e| format!("Could not show the notification: {e}"))?;
    Ok(())
}

// Clipboard read/write for .aip apps with the "clipboardRead" / "clipboardWrite"
// capabilities. Both are prompt-gated in ChatOSS's OWN approval layer (host-side,
// lib/clipboardApi.ts) — these commands are the thin pass-throughs the host calls
// only AFTER the user allowed it. The sandboxed app frame never reaches the plugin
// directly: app JS → postMessage bridge → host helper → invoke here. Split into two
// commands so an app can hold copy-out (`clipboardWrite`) without gaining read
// (which would expose whatever the user last copied, e.g. a password).
#[tauri::command]
fn clipboard_write_text(app: tauri::AppHandle, text: String) -> Result<(), String> {
    use tauri_plugin_clipboard_manager::ClipboardExt;
    app.clipboard()
        .write_text(text)
        .map_err(|e| format!("Could not write to the clipboard: {e}"))
}

#[tauri::command]
fn clipboard_read_text(app: tauri::AppHandle) -> Result<String, String> {
    use tauri_plugin_clipboard_manager::ClipboardExt;
    app.clipboard()
        .read_text()
        .map_err(|e| format!("Could not read the clipboard: {e}"))
}

// ── Global keyboard shortcuts ("globalShortcut") ──────────────────────────────
// System-wide hotkeys for a .aip app: they fire even when the app isn't focused.
// Manifest-declared + prompt-gated in ChatOSS's approval layer (lib/shortcutsApi.ts);
// these commands register/unregister the OS hotkey via the plugin. on_shortcut
// installs a per-accelerator handler that emits the fired accelerator to the
// frontend, which routes it to the app's callback. Fire on key-DOWN only.
// Map mac-flavored modifier tokens to the right OS key. global-hotkey treats
// `Cmd`/`Command`/`Super`/`Meta` as the WINDOWS key on Windows/Linux, and
// Win+<key> combos are mostly OS-reserved — so an .aip manifest written on a
// Mac would register a shortcut that can never fire. `CmdOrCtrl` is already
// portable and is left alone (it doesn't token-match below). Registration and
// unregistration both normalize, so the plugin always sees the same string,
// while the frontend keeps routing by the ORIGINAL accelerator it registered.
fn normalize_accelerator(accelerator: &str) -> String {
    #[cfg(target_os = "macos")]
    {
        accelerator.to_string()
    }
    #[cfg(not(target_os = "macos"))]
    {
        accelerator
            .split('+')
            .map(|token| {
                let t = token.trim();
                if t.eq_ignore_ascii_case("cmd")
                    || t.eq_ignore_ascii_case("command")
                    || t.eq_ignore_ascii_case("super")
                    || t.eq_ignore_ascii_case("meta")
                {
                    "Control".to_string()
                } else {
                    t.to_string()
                }
            })
            .collect::<Vec<_>>()
            .join("+")
    }
}

#[tauri::command]
fn register_global_shortcut(app: tauri::AppHandle, accelerator: String) -> Result<(), String> {
    use tauri_plugin_global_shortcut::{GlobalShortcutExt, ShortcutState};
    let accel = accelerator.clone();
    let os_accelerator = normalize_accelerator(&accelerator);
    app.global_shortcut()
        .on_shortcut(os_accelerator.as_str(), move |handle, _shortcut, event| {
            if event.state == ShortcutState::Pressed {
                let _ = handle.emit("global-shortcut://fired", accel.clone());
            }
        })
        .map_err(|e| format!("Could not register the shortcut \"{accelerator}\": {e}"))
}

#[tauri::command]
fn unregister_global_shortcut(app: tauri::AppHandle, accelerator: String) -> Result<(), String> {
    use tauri_plugin_global_shortcut::GlobalShortcutExt;
    app.global_shortcut()
        .unregister(normalize_accelerator(&accelerator).as_str())
        .map_err(|e| format!("Could not unregister the shortcut \"{accelerator}\": {e}"))
}

// ── Host HTTP capability ("hostHttp") — allowlist + SSRF-guarded fetch ────────
// External .aip apps run in a sandboxed iframe and are subject to CORS. An app
// that declared "hostHttp" can reach a REST/GraphQL backend with NO CORS — but
// ONLY the bare domains in its manifest `httpAllowlist` (same match as webview),
// and NEVER an internal/loopback/link-local/cloud-metadata address, even if an
// allowlisted domain resolves to one (SSRF defense). The allowlist is passed by
// the HOST bridge from the manifest, never from app args, so app JS can't widen it.

// Is this destination IP off-limits for an external app's fetch? Blocks loopback,
// private, link-local (incl. 169.254.169.254 cloud metadata), CGNAT, unspecified,
// documentation, reserved, multicast, and the IPv6 equivalents + IPv4-mapped IPv6.
// Uses only STABLE std methods (unstable is_shared/is_unique_local are re-derived
// with bit checks).
fn http_ip_blocked(ip: std::net::IpAddr) -> bool {
    use std::net::IpAddr;
    match ip {
        IpAddr::V4(v4) => {
            let o = v4.octets();
            v4.is_loopback()
                || v4.is_private()
                || v4.is_link_local()
                || v4.is_broadcast()
                || v4.is_documentation()
                || v4.is_unspecified()
                || o[0] == 0 // 0.0.0.0/8
                || (o[0] == 100 && (o[1] & 0xc0) == 64) // 100.64.0.0/10 CGNAT
                || o[0] >= 240 // 240.0.0.0/4 reserved (incl. 255.x)
        }
        IpAddr::V6(v6) => {
            if v6.is_loopback() || v6.is_unspecified() || v6.is_multicast() {
                return true;
            }
            // IPv4-mapped (::ffff:a.b.c.d) — re-check the embedded IPv4.
            if let Some(v4) = v6.to_ipv4_mapped() {
                return http_ip_blocked(IpAddr::V4(v4));
            }
            let s = v6.segments();
            (s[0] & 0xfe00) == 0xfc00 // fc00::/7 unique-local
                || (s[0] & 0xffc0) == 0xfe80 // fe80::/10 link-local
        }
    }
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct HttpReq {
    url: String,
    method: Option<String>,
    headers: Option<std::collections::HashMap<String, String>>,
    body: Option<String>,
    // The app's httpAllowlist — the HOST bridge fills this from the manifest, never
    // from app-supplied args, so app code cannot widen its own reach.
    allow: Vec<String>,
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct HttpResp {
    status: u16,
    headers: std::collections::HashMap<String, String>,
    body: String,
}

#[tauri::command]
async fn http_request(req: HttpReq) -> Result<HttpResp, String> {
    // 1) http/https only.
    let url = tauri::Url::parse(&req.url).map_err(|_| "Invalid URL.".to_string())?;
    let scheme = url.scheme().to_string();
    if scheme != "http" && scheme != "https" {
        return Err(format!("Only http/https URLs are allowed (got \"{scheme}\")."));
    }
    // 2) Host must be on the app's manifest httpAllowlist (bare domains; subdomains
    //    match — identical to webview). App JS can't widen this.
    if !webview_url_allowed(&req.url, &req.allow) {
        return Err(format!(
            "Blocked: {} is not on this app's httpAllowlist.",
            url.host_str().unwrap_or("(no host)")
        ));
    }
    let host = url.host_str().ok_or("URL has no host.")?.to_string();
    let port = url
        .port_or_known_default()
        .ok_or("URL has no port and no known default.")?;

    // 3) Resolve + SSRF guard. Pick the FIRST public IP; refuse if the host only
    //    resolves to blocked (internal) addresses. Resolution runs on the blocking
    //    pool (the app's existing spawn_blocking pattern) so the async runtime isn't
    //    stalled by a slow DNS lookup.
    let host_for_dns = host.clone();
    let resolved: Vec<std::net::SocketAddr> = tauri::async_runtime::spawn_blocking(move || {
        use std::net::ToSocketAddrs;
        (host_for_dns.as_str(), port)
            .to_socket_addrs()
            .map(|it| it.collect::<Vec<_>>())
    })
    .await
    .map_err(|e| format!("DNS lookup task failed: {e}"))?
    .map_err(|e| format!("Could not resolve {host}: {e}"))?;

    let pinned = resolved
        .into_iter()
        .find(|addr| !http_ip_blocked(addr.ip()))
        .ok_or_else(|| {
            format!("Refused: {host} resolves only to a private/loopback/link-local address (SSRF guard).")
        })?;

    // 4) Pin the connection to the vetted IP so a DNS rebind can't swap in an
    //    internal address between our check and reqwest's own resolution. TLS still
    //    validates the certificate against `host` (SNI), not the IP.
    let client = reqwest::Client::builder()
        .resolve_to_addrs(&host, &[pinned])
        // Redirects OFF: a 3xx could point off-allowlist or at an internal IP,
        // bypassing the checks above. The app gets the 3xx + Location back and can
        // re-request through this same guard if it wants to follow.
        .redirect(reqwest::redirect::Policy::none())
        .timeout(std::time::Duration::from_secs(30))
        .build()
        .map_err(|e| format!("Could not build the HTTP client: {e}"))?;

    // 5) Build + send.
    let method_str = req.method.as_deref().unwrap_or("GET").to_uppercase();
    let method = reqwest::Method::from_bytes(method_str.as_bytes())
        .map_err(|_| format!("Invalid HTTP method: {method_str}"))?;
    let mut builder = client.request(method, url.clone());
    if let Some(headers) = &req.headers {
        for (k, v) in headers {
            builder = builder.header(k.as_str(), v.as_str());
        }
    }
    if let Some(body) = req.body {
        builder = builder.body(body);
    }
    let resp = builder
        .send()
        .await
        .map_err(|e| format!("Request to {host} failed: {e}"))?;

    // 6) Cap the response (when advertised) + collect status/headers/body.
    if let Some(len) = resp.content_length() {
        if len > 25_000_000 {
            return Err("Response too large (over 25 MB).".into());
        }
    }
    let status = resp.status().as_u16();
    let mut headers = std::collections::HashMap::new();
    for (k, v) in resp.headers().iter() {
        // SECRET REDACTION: Set-Cookie values are credentials (session tokens).
        // The app has no cookie jar and no use for them; never hand them back.
        if k.as_str().eq_ignore_ascii_case("set-cookie") {
            continue;
        }
        if let Ok(s) = v.to_str() {
            headers.insert(k.as_str().to_string(), s.to_string());
        }
    }
    let body = resp
        .text()
        .await
        .map_err(|e| format!("Could not read the response body: {e}"))?;
    Ok(HttpResp {
        status,
        headers,
        body,
    })
}

// ── The Code AGENT's HTTP request tool (`agent_http_request`) ────────────────
// The built-in Code agent's raw HTTP capability: issue a real request and read
// the real response, so a provider-400 bug can be REPRODUCED instead of guessed
// at from error strings (the lesson of "Server tool request failed" — see
// lib/agentHttp.ts). NO allowlist here: this is the trusted built-in engine,
// never .aip app code, and the approval card is the gate. The SSRF guard below
// is identical to hostHttp's (public IPs only, pinned connection, no redirects),
// because the agent itself is promptable — never trust the caller, trust the
// boundary.

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct AgentHttpReq {
    url: String,
    method: Option<String>,
    headers: Option<std::collections::HashMap<String, String>>,
    body: Option<String>,
}

#[tauri::command]
async fn agent_http_request(req: AgentHttpReq) -> Result<HttpResp, String> {
    // 1) http/https only.
    let url = tauri::Url::parse(&req.url).map_err(|_| "Invalid URL.".to_string())?;
    let scheme = url.scheme().to_string();
    if scheme != "http" && scheme != "https" {
        return Err(format!("Only http/https URLs are allowed (got \"{scheme}\")."));
    }
    let host = url.host_str().ok_or("URL has no host.")?.to_string();
    let port = url
        .port_or_known_default()
        .ok_or("URL has no port and no known default.")?;

    // 2) Resolve + SSRF guard — same rules as the hostHttp bridge: pick the
    //    FIRST public IP; refuse if the host only resolves to blocked
    //    (internal) addresses.
    let host_for_dns = host.clone();
    let resolved: Vec<std::net::SocketAddr> = tauri::async_runtime::spawn_blocking(move || {
        use std::net::ToSocketAddrs;
        (host_for_dns.as_str(), port)
            .to_socket_addrs()
            .map(|it| it.collect::<Vec<_>>())
    })
    .await
    .map_err(|e| format!("DNS lookup task failed: {e}"))?
    .map_err(|e| format!("Could not resolve {host}: {e}"))?;

    let pinned = resolved
        .into_iter()
        .find(|addr| !http_ip_blocked(addr.ip()))
        .ok_or_else(|| {
            format!("Refused: {host} resolves only to a private/loopback/link-local address (SSRF guard).")
        })?;

    // 3) Pin the connection to the vetted IP (DNS-rebind guard), redirects OFF,
    //    bounded timeout + response size.
    let client = reqwest::Client::builder()
        .resolve_to_addrs(&host, &[pinned])
        .redirect(reqwest::redirect::Policy::none())
        .timeout(std::time::Duration::from_secs(30))
        .build()
        .map_err(|e| format!("Could not build the HTTP client: {e}"))?;

    // 4) Build + send.
    let method_str = req.method.as_deref().unwrap_or("GET").to_uppercase();
    let method = reqwest::Method::from_bytes(method_str.as_bytes())
        .map_err(|_| format!("Invalid HTTP method: {method_str}"))?;
    let mut builder = client.request(method, url.clone());
    if let Some(headers) = &req.headers {
        for (k, v) in headers {
            builder = builder.header(k.as_str(), v.as_str());
        }
    }
    if let Some(body) = req.body {
        builder = builder.body(body);
    }
    let resp = builder
        .send()
        .await
        .map_err(|e| format!("Request to {host} failed: {e}"))?;

    // 5) Cap the response (when advertised) + collect status/headers/body.
    if let Some(len) = resp.content_length() {
        if len > 25_000_000 {
            return Err("Response too large (over 25 MB).".into());
        }
    }
    let status = resp.status().as_u16();
    let mut headers = std::collections::HashMap::new();
    for (k, v) in resp.headers().iter() {
        if let Ok(s) = v.to_str() {
            headers.insert(k.as_str().to_string(), s.to_string());
        }
    }
    let body = resp
        .text()
        .await
        .map_err(|e| format!("Could not read the response body: {e}"))?;
    Ok(HttpResp {
        status,
        headers,
        body,
    })
}

// ── Open-external capability ("openExternal") — hand a URL to the default app ──
// An app that declared "openExternal" can open a URL in the user's default browser
// / mail client — but ONLY http/https (host on the manifest openExternalAllowlist)
// or mailto. NEVER file:// or a bare local path (which could launch an executable),
// and never an off-allowlist host. The allowlist is passed by the bridge from the
// manifest, never from app args. (shell().open passes a None scope — i.e. it does
// no scope check of its own — so the checks below ARE the security boundary.)
#[tauri::command]
#[allow(deprecated)] // Shell::open is deprecated in favor of tauri-plugin-opener;
                     // kept to avoid a new plugin/dep — the shell plugin is already
                     // set up, and our checks (not the plugin) are the boundary.
fn open_external(app: tauri::AppHandle, url: String, allow: Vec<String>) -> Result<(), String> {
    use tauri_plugin_shell::ShellExt;
    let parsed = tauri::Url::parse(&url).map_err(|_| "Invalid URL.".to_string())?;
    match parsed.scheme() {
        "http" | "https" => {
            let host = parsed.host_str().unwrap_or("");
            if !webview_host_allowed(host, &allow) {
                return Err(format!("Blocked: {host} is not on this app's openExternalAllowlist."));
            }
        }
        // mailto opens the user's mail composer (no host to exfiltrate to) — allowed.
        "mailto" => {}
        other => {
            return Err(format!(
                "Only http, https, and mailto links can be opened externally (got \"{other}\")."
            ));
        }
    }
    app.shell()
        .open(url, None)
        .map_err(|e| format!("Could not open the link: {e}"))
}

fn main() {
    // 🔴 Self-test mode (postmortem card 2): `--self-test` on argv boots a
    // diagnostics run instead of the app. Detected BEFORE any plugin runs,
    // because single-instance must NOT be registered in this mode — a release
    // gate (`ChatOSS.app/Contents/MacOS/chat-oss --self-test`) launched while
    // the user's ChatOSS is already running would otherwise be swallowed by
    // the running instance (it just focuses a window) and exit 0 having
    // tested nothing. See src-tauri/src/self_test.rs.
    let self_test_mode = self_test::self_test_requested();
    if self_test_mode {
        // 🔴 ISOLATE THE SELF-TEST'S DATA DIR FROM THE RUNNING APP'S. The gate is
        // routinely run while the user's ChatOSS is open (RELEASE.md step 2b),
        // and this process starts its own launch server. Both used to share
        // <app-data>/ChatOSS: the self-test's server overwrote the live app's
        // launch-server.json and then exited via std::process::exit, skipping
        // the clean-shutdown removal — so every gate run left the user's app
        // with a port file pointing at a dead port, and `chatoss launch` said
        // "ChatOSS isn't running" until the app was restarted (observed live
        // 2026-09-02). CHATOSS_DATA_DIR is the override the CLI already honors
        // (launch::chatoss_data_dir); the launch server honors it too, and the
        // spawned CLIs inherit this process env, so server + CLI agree on the
        // scratch location and the real port file is never touched. The dir
        // is wiped per run so a stale port file from a previous gate cannot be
        // discovered. (The self-test's scratch cwd, self-test-scratch, is a
        // sibling: it is wiped by self_test_scratch_dir mid-run, so the server
        // state must not live under it.)
        // Layout mirrors the real one — `<root>/ChatOSS` for the launch server
        // + CLI (CHATOSS_DATA_DIR), `<root>/chatoss.db` + `<root>/blobs` for the
        // content db (db.rs data_root takes the parent) — so every path helper
        // keeps its relative shape.
        let root = chat_oss::launch::chatoss_data_dir()
            .parent()
            .map(|parent| parent.join("self-test-data"))
            .unwrap_or_else(|| std::env::temp_dir().join("chatoss-self-test-data"));
        let _ = std::fs::remove_dir_all(&root);
        let data = root.join("ChatOSS");
        let _ = std::fs::create_dir_all(&data);
        std::env::set_var("CHATOSS_DATA_DIR", &data);
        eprintln!("[chatoss] self-test: isolated data root {}", root.display());
    }
    // The Tauri context is built ONCE and moved into whichever branch runs:
    // generate_context! embeds a `_EMBED_INFO_PLIST` symbol, so two macro
    // invocations in one crate collide at link time (cargo test hit exactly
    // that when the self-test branch added its own).
    let context = tauri::generate_context!();
    if !self_test_mode {
        // 🔴 Single-instance plugin — MUST be the first plugin registered (per
        // Tauri docs). On Linux + Windows a chatoss:// deep link launches a NEW
        // process; this plugin routes the URL (in argv) to the already-running
        // instance and fires `deep-link://new-url` there so the cloud sign-in
        // handoff reaches the real app. Without it the sign-in silently fails
        // on Linux/Windows (the URL goes to a throwaway second instance). The
        // `deep-link` feature makes the plugin forward deep-link URLs as events
        // instead of raw argv. macOS is a no-op (already routes to the running
        // app via RunEvent::Opened), but we compile it there so the feature
        // flag is uniform.
        //
        // `webview_restart::install` replaces Tauri's SILENT reload-on-web-process-death
        // (macOS) with one that records the restart so the page can tell the user —
        // and still reloads. A no-op on other platforms.
        webview_restart::install(tauri::Builder::default())
          .plugin(tauri_plugin_single_instance::init(|app, _argv, _cwd| {
              // A second instance was launched (e.g. the browser opened
              // chatoss://auth?code=…). The deep-link feature already fired the
              // `deep-link://new-url` event for any chatoss:// URL in argv, so
              // we just focus the main window to bring the app to the front.
              if let Some(window) = app.get_webview_window("main") {
                  let _ = window.set_focus();
                  let _ = window.unminimize();
              }
          }))
          .manage(pty::PtyRegistry::default())
          .manage(pty::AgentExecRegistry::default())
          .manage(pty::BackgroundExecRegistry::default())
          .manage(pty::AppPtyRegistry::default())
          .manage(process::ProcessRegistry::default())
          .manage(custom_chat::CustomChatRegistry::default())
          .manage(ProjectRoot::default())
          .manage(QuitState::default())
          .manage(db::DbState::default())
          // 🔴 The `chatoss launch` local model-redirect server's handles. MUST be
          // managed here: start_launch_server (setup) and the launch_server_status
          // command both resolve it as Tauri state, and Tauri runs `setup` inside
          // macOS's applicationDidFinishLaunching:, where a panic CANNOT unwind —
          // so a missing .manage() aborted the whole app at launch (SIGABRT,
          // "state() called before manage()"; shipped in v1.13.0–v1.14.1).
          .manage(chat_oss::launch::LaunchServerState::default())
          // app_db (sqlite capability) — per-app private SQLite connection cache.
          .manage(app_db::AppDbState::default())
          .manage(AppWatchers::default())
          // aip:// — serves installed .aip apps' files as real URLs (see aip.rs).
          .register_uri_scheme_protocol("aip", |ctx, request| {
              aip::protocol_response(ctx.app_handle(), request)
          })
          // Test hook: CHATOSS_TEST_QUIT_MS=<ms> quits through the SAME flush
          // handshake the ⌘Q menu item drives, after the given delay — so
          // automated checks can exercise the real quit path in the packaged
          // app (macOS accessibility permissions block scripted menu clicks).
          // Unset in normal use; completely inert then.
          .setup(|app| {
              if let Some(ms) = std::env::var("CHATOSS_TEST_QUIT_MS")
                  .ok()
                  .and_then(|v| v.parse::<u64>().ok())
              {
                  let handle = app.handle().clone();
                  std::thread::spawn(move || {
                      std::thread::sleep(std::time::Duration::from_millis(ms));
                      eprintln!("[chatoss] test hook: quitting via flush handshake");
                      flush_before_quit(&handle, |h| h.exit(0));
                  });
              }
              // RC-4 periodic maintenance: checkpoint the WAL every 5 minutes
              // (the RC-4 intent — the frontend's dbCheckpoint was never wired)
              // and sweep unreferenced blobs every 30 minutes (streaming
              // rewrites orphan the previous blob of a growing message). Runs
              // on a plain thread; the DbState mutex serializes it against
              // every db command, and a checkpoint of a busy WAL is a no-op.
              {
                  let handle = app.handle().clone();
                  std::thread::spawn(move || {
                      let mut ticks: u64 = 0;
                      loop {
                          std::thread::sleep(std::time::Duration::from_secs(5 * 60));
                          ticks += 1;
                          let Some(db_state) = handle.try_state::<db::DbState>() else {
                              continue;
                          };
                          if let Err(e) = db::with_db_sync(&db_state.0, &handle, |conn| {
                              db::checkpoint_wal(conn)?;
                              Ok(())
                          }) {
                              eprintln!("[chatoss] periodic WAL checkpoint failed: {}", e);
                          }
                          if ticks % 6 == 0 {
                              // Every 30 minutes: delete blobs no row references,
                              // and sweep stale scheduled-occurrence claim rows —
                              // bg_ran:: keys that useBackgroundTasks writes once
                              // per occurrence and that nothing ever deleted (they
                              // can't be dropped on fire: they ARE the cross-window
                              // dedupe guard, so they age out instead).
                              if let Err(e) = db::with_db_sync(&db_state.0, &handle, |conn| {
                                  let blobs = db::blobs_dir(&handle)?;
                                  let deleted = db::gc_blobs(conn, &blobs)?;
                                  if deleted > 0 {
                                      eprintln!("[chatoss] blob GC: deleted {} unreferenced blob(s)", deleted);
                                  }
                                  let now_ms = std::time::SystemTime::now()
                                      .duration_since(std::time::UNIX_EPOCH)
                                      .map(|d| d.as_millis() as i64)
                                      .unwrap_or(0);
                                  let claims = db::kv_purge_stale_claims(conn, now_ms)?;
                                  if claims > 0 {
                                      eprintln!("[chatoss] claim GC: swept {} stale bg_ran claim row(s)", claims);
                                  }
                                  Ok(())
                              }) {
                                  eprintln!("[chatoss] periodic blob GC failed: {}", e);
                              }
                          }
                      }
                  });
              }
              let _ = migrate_legacy_documents_data(&app.handle());
              // Persistent terminal sessions: mark sessions whose exit was never
              // recorded (killed by the previous run's teardown or a crash) as
              // interrupted, so list_terminal_sessions shows honest history.
              pty::reconcile_terminal_sessions(&app.handle());
              // RC-9: initialize per-app SQLite storage for every installed app
              // that declares the "sqlite" capability (creates the app-dbs
              // dirs, removes 0-byte uninitialized files — a 0-byte file is
              // "needs init", never an error).
              let _ = app_db::init_app_dbs(&app.handle());
              // 🔴 Register the chatoss:// scheme with the OS at runtime. On
              // macOS the scheme is baked into Info.plist at build time (no
              // runtime action needed), but on Linux + Windows the deep-link
              // plugin requires register_all() to write the OS registration
              // (a .desktop file on Linux, registry entries on Windows).
              // Without this, the browser has no handler for chatoss:// and
              // the cloud sign-in handoff silently fails — the app never
              // receives the chatoss://auth?code=… URL. Best-effort: a failure
              // (e.g. no writable applications dir) must not block app launch.
              #[cfg(any(windows, target_os = "linux"))]
              {
                  use tauri_plugin_deep_link::DeepLinkExt;
                  let _ = app.deep_link().register_all();
              }
              // macOS Dock-icon right-click → "New Window". Installed after the app
              // menu is built (the .menu() builder runs during build(), so it's
              // already attached here) and tao's NSApplicationDelegate exists; the
              // Dock item reuses the "new_window" on_menu_event arm. macOS-only,
              // best-effort (never fails setup). See src/dock_menu.rs.
              #[cfg(target_os = "macos")]
              dock_menu::install_dock_menu();
              // The `chatoss launch` local model-redirect server: always-on at
              // startup, bound to 127.0.0.1 only (see launch.rs for the design).
              // Best-effort — a bind failure must never block app startup.
              chat_oss::launch::start_launch_server(&app.handle());
              Ok(())
          })
          .plugin(tauri_plugin_shell::init())
          // 🔴 If a shell window's main frame ever lands on a public website (a link nobody
          // intercepted, a dropped URL, an "Open Link" menu pick), open it in the DEFAULT
          // browser and bring the window back to the app instead of leaving the user stuck
          // on a page with no back button. The frontend (lib/externalLinks.ts) prevents the
          // causes; this is the recovery. See nav_guard.rs for why it is on_page_load and
          // not on_navigation.
          .plugin(nav_guard::init(is_shell_window_label))
          .plugin(tauri_plugin_fs::init())
          .plugin(tauri_plugin_dialog::init())
          // chatoss:// custom URL scheme for the cloud-auth deep-link handoff
          // (see tauri.conf.json plugins.deep-link). The frontend listens for
          // `deep-link://new-url` events to capture chatoss://auth?code=… and
          // chatoss://auth/callback?code=… redirects from the browser.
          .plugin(tauri_plugin_deep_link::init())
          // In-app auto-update. The updater plugin drives the dock's Update
          // button: check() against plugins.updater.endpoints (a signed
          // updater.json on the public release channel), then
          // downloadAndInstall() verifies the artifact's minisign signature
          // against plugins.updater.pubkey and swaps the app in place. The
          // process plugin exposes relaunch() so the UI can restart into the
          // new version once install finishes. See src/lib/updateCheck.ts.
          .plugin(tauri_plugin_updater::Builder::new().build())
          .plugin(tauri_plugin_process::init())
          // OS notifications for .aip apps with the "notifications" capability
          // (the `notify` command below). Prompt-gated in ChatOSS's approval
          // layer; the plugin just renders the banner + owns the macOS system
          // notification permission.
          .plugin(tauri_plugin_notification::init())
          // System clipboard for .aip apps with the "clipboardRead"/"clipboardWrite"
          // capabilities (the `clipboard_read_text` / `clipboard_write_text` commands
          // above). Prompt-gated in ChatOSS's approval layer; the plugin just
          // reads/writes the OS clipboard from Rust.
          .plugin(tauri_plugin_clipboard_manager::init())
          // Global (system-wide) keyboard shortcuts for .aip apps with the
          // "globalShortcut" capability (register_global_shortcut below). Each
          // registration installs its own handler that emits the fired accelerator;
          // manifest-declared + prompt-gated in ChatOSS's approval layer.
          .plugin(tauri_plugin_global_shortcut::Builder::new().build())
          // decorum positions the macOS traffic lights and — crucially —
          // re-applies that position on every resize (its window delegate
          // hardcodes a 12,16 inset). Calling set_traffic_lights_inset here too
          // only stuck until the first resize, so the lights jumped. We let
          // decorum be the single source of truth and align our toolbar/title to
          // where it stably places them (~20px from the top); see App.css.
          .plugin(tauri_plugin_decorum::init())
          // Native "View → Toggle Sidebar (⌘B)" menu item. macOS routes ⌘
          // accelerators through the menu, and WKWebView often never delivers them
          // to a JS keydown listener (which works fine in a browser) — so the
          // shortcut MUST live in a native menu to be reliable in the packaged app.
          // Selecting it emits "toggle-sidebar"; the frontend toggles the sidebar of
          // whichever section is on screen (see App.tsx / KanbanSection.tsx).
          .menu(|handle| {
              let menu = Menu::default(handle)?;
              let toggle_sidebar = MenuItemBuilder::with_id("toggle_sidebar", "Toggle Sidebar")
                  .accelerator("CmdOrCtrl+B")
                  .build(handle)?;
              // "View → Toggle Terminal (⌘J)" — same reasoning as ⌘B: only fires
              // reliably in the packaged app as a native accelerator, and doubly so
              // here since the terminal itself (xterm.js) is a focus target that
              // would otherwise eat a JS keydown before it ever bubbled up. Code
              // section only — CodeSection.tsx is the sole listener, so the event
              // is a no-op while Chat/Kanban is on screen (that pane isn't mounted).
              let toggle_terminal = MenuItemBuilder::with_id("toggle_terminal", "Toggle Terminal")
                  .accelerator("CmdOrCtrl+J")
                  .build(handle)?;
              // "View → Toggle Changes (⇧⌘D)" / "Toggle Files (⇧⌘F)" — the Code
              // app's right-panel views, matching the Claude desktop app's
              // toolbar shortcuts (its "Changes" and "Files" tooltips). Same
              // reasoning as ⌘J: only a native accelerator is reliable in the
              // packaged app, and the drawer focuses the terminal/xterm, which
              // cancels keydowns before a JS listener could see them.
              let toggle_changes = MenuItemBuilder::with_id("toggle_changes", "Toggle Changes")
                  .accelerator("CmdOrCtrl+Shift+D")
                  .build(handle)?;
              let toggle_files = MenuItemBuilder::with_id("toggle_files", "Toggle Files")
                  .accelerator("CmdOrCtrl+Shift+F")
                  .build(handle)?;
              // "View → Zoom" group (⌘+/⌘-/⌘0). Same reasoning as ⌘B: ⌘-key
              // combos must live in a native menu to fire reliably in WKWebView.
              // The frontend (App.tsx) listens for zoom-in / zoom-out / zoom-reset
              // and applies getCurrentWebview().setZoom() — a native webview zoom
              // that scales EVERYTHING (text, layout, the dock) like a browser's
              // page zoom, which is exactly what screen-recording wants. On the
              // browser preview (no desktop bridge) the JS keydown handles it and
              // falls back to CSS `zoom` on documentElement.
              let zoom_in = MenuItemBuilder::with_id("zoom_in", "Zoom In")
                  .accelerator("CmdOrCtrl+Plus")
                  .build(handle)?;
              let zoom_out = MenuItemBuilder::with_id("zoom_out", "Zoom Out")
                  .accelerator("CmdOrCtrl+Minus")
                  .build(handle)?;
              let zoom_reset = MenuItemBuilder::with_id("zoom_reset", "Actual Size")
                  .accelerator("CmdOrCtrl+0")
                  .build(handle)?;
              let zoom_sep = PredefinedMenuItem::separator(handle)?;
              // Merge the toggles INTO the existing (macOS default) View submenu
              // instead of appending a SECOND "View" (which showed up as a duplicate
              // menu after Help). Same pattern as the File merge below. Fall back to
              // creating our own View only if the default somehow has none, so the
              // ⌘B/⌘J/⌘+/⌘-/⌘0 accelerators are never lost.
              let mut merged_into_view = false;
              if let Ok(items) = menu.items() {
                  for item in &items {
                      if let Some(submenu) = item.as_submenu() {
                          if submenu.text().map(|t| t.eq_ignore_ascii_case("view")).unwrap_or(false) {
                              let _ = submenu.append_items(&[
                                  &toggle_sidebar,
                                  &toggle_terminal,
                                  &toggle_changes,
                                  &toggle_files,
                                  &zoom_sep,
                                  &zoom_in,
                                  &zoom_out,
                                  &zoom_reset,
                              ]);
                              merged_into_view = true;
                          }
                      }
                  }
              }
              if !merged_into_view {
                  let view = SubmenuBuilder::new(handle, "View")
                      .item(&toggle_sidebar)
                      .item(&toggle_terminal)
                      .item(&toggle_changes)
                      .item(&toggle_files)
                      .item(&zoom_sep)
                      .item(&zoom_in)
                      .item(&zoom_out)
                      .item(&zoom_reset)
                      .build()?;
                  menu.append(&view)?;
              }

              // "Apps" menu — switch the app section (Code / Kanban / Chat / Models)
              // from the native menu bar. Selecting an item emits "switch-section"
              // with the section name; the frontend routes it to setSection (see
              // App.tsx). This mirrors the dock's DEFAULT order; users can reorder
              // the dock pills without changing this stable native-menu order.
              let section_chat = MenuItemBuilder::with_id("section_chat", "Chat").build(handle)?;
              let section_kanban = MenuItemBuilder::with_id("section_kanban", "Kanban").build(handle)?;
              let section_code = MenuItemBuilder::with_id("section_code", "Code").build(handle)?;
              let section_models = MenuItemBuilder::with_id("section_models", "Models").build(handle)?;
              let section_connect = MenuItemBuilder::with_id("section_connect", "Connect").build(handle)?;
              let section_auto = MenuItemBuilder::with_id("section_auto", "Auto").build(handle)?;
              let section_apps = MenuItemBuilder::with_id("section_apps", "Apps").build(handle)?;
              let section_docs = MenuItemBuilder::with_id("section_docs", "Docs").build(handle)?;
              let apps = SubmenuBuilder::new(handle, "Apps")
                  .item(&section_code)
                  .item(&section_kanban)
                  .item(&section_chat)
                  .item(&section_models)
                  .item(&section_connect)
                  .item(&section_auto)
                  .item(&section_apps)
                  .item(&section_docs)
                  .build()?;
              // Place Apps after the App/File/Edit/View group (index 4, before
              // Window); fall back to appending after Help if that order isn't present.
              if menu.insert(&apps, 4).is_err() {
                  let _ = menu.append(&apps);
              }

              // File → Export / Import ChatOSS Data. We append into the EXISTING File
              // submenu (from Menu::default — it already holds "Close Window") rather than
              // adding a second "File" menu. These move all chats/boards/code sessions
              // between machines as one JSON bundle; the JS side drives the native
              // save/open dialog on the emitted event (see App.tsx).
              // File → New Chat (⌘N). Like ⌘B, the accelerator must live in a native
              // menu to fire reliably in WKWebView; selecting it emits "new-chat" and
              // the frontend creates a chat in whichever section is on screen (in Code,
              // in the currently-open project) — see App.tsx.
              let new_chat_item = MenuItemBuilder::with_id("new_chat", "New Chat")
                  .accelerator("CmdOrCtrl+N")
                  .build(handle)?;
              // File → New Window (⌘⇧N) — NOT ⌘N (that's New Chat). Opens another
              // full ChatOSS shell window (label main-2, main-3, …) via open_main_window;
              // handled entirely Rust-side in on_menu_event (no frontend round-trip).
              // Phase 4 increment ①.
              let new_window_item = MenuItemBuilder::with_id("new_window", "New Window")
                  .accelerator("CmdOrCtrl+Shift+N")
                  .build(handle)?;
              let export_item =
                  MenuItemBuilder::with_id("export_data", "Export ChatOSS Data…").build(handle)?;
              let import_item =
                  MenuItemBuilder::with_id("import_data", "Import ChatOSS Data…").build(handle)?;
              if let Ok(items) = menu.items() {
                  for item in &items {
                      if let Some(submenu) = item.as_submenu() {
                          if submenu.text().map(|t| t.eq_ignore_ascii_case("file")).unwrap_or(false) {
                              let sep = PredefinedMenuItem::separator(handle)?;
                              let sep2 = PredefinedMenuItem::separator(handle)?;
                              let _ = submenu.prepend_items(&[&new_chat_item, &new_window_item, &sep2]);
                              let _ = submenu.append_items(&[&sep, &export_item, &import_item]);
                          }
                      }
                  }
              }

              // Replace the predefined Quit item with a custom one. The predefined
              // item maps to the native `terminate:` selector on macOS, which tears
              // the app down WITHOUT the event loop ever seeing it — so the
              // quit-flush handshake (see flush_before_quit) never ran on ⌘Q and
              // the last seconds of conversation writes could be lost. The custom
              // item keeps the same ⌘Q accelerator and menu position but emits a
              // normal "quit" menu event that on_menu_event routes through the
              // flush handshake before exiting.
              if let Some(app_menu) = menu.items().ok().and_then(|items| {
                  items.first().and_then(|i| i.as_submenu().cloned())
              }) {
                  if let Ok(app_items) = app_menu.items() {
                      for item in &app_items {
                          let is_quit = item
                              .as_predefined_menuitem()
                              .and_then(|p| p.text().ok())
                              .map(|t| t.starts_with("Quit"))
                              .unwrap_or(false);
                          if is_quit {
                              let _ = app_menu.remove(item);
                          }
                      }
                  }
                  // Desired app-name menu order (top→bottom):
                  //   About ChatOSS
                  //   ───
                  //   Settings…
                  //   Check for Updates…
                  //   ───
                  //   <everything else: Services, Hide, Hide Others, Quit>
                  // The default macOS app menu (Menu::default) is:
                  //   About(0) sep(1) Services(2) sep(3) Hide(4) HideOthers(5) sep(6) Quit(7)
                  // So About + the first separator already exist at 0/1. We insert
                  // Settings… and Check for Updates… after that separator (at 2/3),
                  // then a new separator at 4 (before Services, which shifts down).
                  // The predefined Quit (7) is removed and a custom one appended at
                  // the end so ⌘Q routes through the flush handshake.
                  let settings_item = MenuItemBuilder::with_id("open_settings", "Settings…")
                      .build(handle)?;
                  let check_updates_item =
                      MenuItemBuilder::with_id("check_for_updates", "Check for Updates…")
                          .build(handle)?;
                  let sep_before_services = PredefinedMenuItem::separator(handle)?;
                  // Insert in ascending index order so each lands where intended
                  // (insert shifts later items down by one).
                  let _ = app_menu.insert(&settings_item, 2);
                  let _ = app_menu.insert(&check_updates_item, 3);
                  let _ = app_menu.insert(&sep_before_services, 4);
                  let quit_item = MenuItemBuilder::with_id("quit", "Quit ChatOSS")
                      .accelerator("CmdOrCtrl+Q")
                      .build(handle)?;
                  let _ = app_menu.append(&quit_item);
                  // Startup diagnostic: if the predefined Quit somehow survived the
                  // removal above, ⌘Q would still hit the native `terminate:` item
                  // and bypass the flush handshake — make that visible.
                  if let Ok(app_items) = app_menu.items() {
                      let names: Vec<String> = app_items
                          .iter()
                          .filter_map(|i| {
                              i.as_menuitem()
                                  .and_then(|m| m.text().ok())
                                  .or_else(|| i.as_predefined_menuitem().and_then(|p| p.text().ok()))
                          })
                          .filter(|t| !t.is_empty())
                          .collect();
                      eprintln!("[chatoss] app menu items: {:?}", names);
                  }
              }
              Ok(menu)
          })
          .on_menu_event(|app, event| match event.id().as_ref() {
              // ⌘Q / app-menu Quit (the custom item above): flush conversation
              // data, then exit. The exit(0) re-enters RunEvent::ExitRequested
              // with QuitState.ready set, so it passes straight through.
              "quit" => {
                  flush_before_quit(app, |handle| handle.exit(0));
              }
              // Menu commands target the FOCUSED shell window only (Phase 4
              // increment ①) — see emit_menu_command / menu_target_label.
              "toggle_sidebar" => emit_menu_command(app, "toggle-sidebar", None),
              "toggle_terminal" => emit_menu_command(app, "toggle-terminal", None),
              "toggle_changes" => emit_menu_command(app, "toggle-changes", None),
              "toggle_files" => emit_menu_command(app, "toggle-files", None),
              "new_chat" => emit_menu_command(app, "new-chat", None),
              // View → Zoom In / Zoom Out / Actual Size (⌘+/⌘-/⌘0). The frontend
              // (App.tsx) owns the zoom level + the setZoom() call; these just
              // deliver the keystroke reliably from the native menu (see the
              // ⌘-shortcut gotcha — WKWebView doesn't reliably deliver ⌘-keydowns
              // to a JS listener).
              "zoom_in" => emit_menu_command(app, "zoom-in", None),
              "zoom_out" => emit_menu_command(app, "zoom-out", None),
              "zoom_reset" => emit_menu_command(app, "zoom-reset", None),
              // ⌘⇧N: open another full ChatOSS shell window (Phase 4 increment ①).
              // Window creation must run on the main thread (guaranteed here — menu
              // events are delivered on it).
              "new_window" => {
                  if let Err(e) = open_main_window(app, None) {
                      eprintln!("[chatoss] could not open a new window: {}", e);
                  }
              }
              "export_data" => emit_menu_command(app, "export-data", None),
              "import_data" => emit_menu_command(app, "import-data", None),
              "check_for_updates" => emit_menu_command(app, "check-for-updates", None),
              "open_settings" => emit_menu_command(app, "open-settings", None),
              "section_chat" => emit_menu_command(app, "switch-section", Some("chat")),
              "section_kanban" => emit_menu_command(app, "switch-section", Some("kanban")),
              "section_code" => emit_menu_command(app, "switch-section", Some("code")),
              "section_models" => emit_menu_command(app, "switch-section", Some("models")),
              "section_connect" => emit_menu_command(app, "switch-section", Some("connect")),
              "section_auto" => emit_menu_command(app, "switch-section", Some("auto")),
              "section_apps" => emit_menu_command(app, "switch-section", Some("apps")),
              "section_docs" => emit_menu_command(app, "switch-section", Some("docs")),
              _ => {}
          })
          // Window close (red button / ⌘W). Multi-window aware (Phase 4 ①):
          //   • A non-shell child web view (chatoss-webview-*/chatoss-embed-*)
          //     closes freely — it holds no unsaved state and isn't part of the
          //     handshake (previously the global handler would have run the full
          //     quit teardown on any such close; now it's correctly skipped).
          //   • A shell window with OTHER shell windows still open = a WINDOW
          //     close, not an app quit: flush just this window, then destroy it.
          //     No PTY/MCP teardown, no global quit — the app keeps running.
          //   • The LAST shell window = ALSO a window close now (persistent
          //     terminals): flush just this window, destroy it, and keep the
          //     PROCESS running — macOS convention, and it's what lets PTY
          //     sessions survive a window close (pty.rs persists their history
          //     for re-attach). The app quits only via ⌘Q / menu Quit (the
          //     flush_before_quit teardown path, which still kills PTYs/MCP).
          //     Clicking the Dock icon reopens a window (RunEvent::Reopen).
          // prevent_close() keeps the webview alive while the flush runs on a
          // background thread (never sleep on the main thread — it delivers the
          // emit + the frontend's ack IPC). See flush_before_quit /
          // flush_before_window_close for the full story.
          .on_window_event(|window, event| {
              if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                  // IPC-less child web views aren't part of the handshake.
                  if !is_shell_window_label(window.label()) {
                      return;
                  }
                  // Flush THIS window only, then destroy it. The process (and
                  // every PTY session) keeps running — window close is never an
                  // app quit anymore.
                  api.prevent_close();
                  let win = window.clone();
                  flush_before_window_close(window, move || {
                      let _ = win.destroy();
                  });
              }
          })
           .invoke_handler(tauri::generate_handler![
             list_directory,
             set_project_root,
             read_file,
              read_file_in_project,
              write_file,
              write_file_in_project,
              delete_file,
              delete_file_in_project,
              delete_path_in_project,
              storage::path_sizes,
              storage::scratch_prune,
              read_project_folder,
              create_dir,
              create_dir_in_project,
              delete_path,
              app_data_dir,
              read_app_data,
              write_app_data,
              read_safe_data,
              write_safe_data,
              delete_app_data,
              export_data,
              import_data,
              export_data_b64,
              import_data_b64,
              download_url,
              app_list_dir,
              app_watch_start,
              app_watch_stop,
              app_search,
              code_search::code_project_search,
              code_search::code_project_replace,
              db::db_list,
              db::db_get,
              db::db_get_tail,
              db::db_get_all,
              db::db_upsert,
              db::db_upsert_messages,
              db::db_patch_meta,
              db::db_delete,
              db::db_bulk_upsert,
              db::db_search,
              db::db_get_flag,
              db::db_set_flag,
              db::db_delete_flag,
              db::db_claim_flag,
              db::save_picked_roots,
              db::load_picked_roots,
              db::db_checkpoint,
              db::db_backup,
              db::db_last_backup,
              app_bundle::app_bundle_write,
              app_bundle::app_bundle_read,
              app_bundle::app_bundle_delete,
              append_log,
              exec_command,
              spawn_detached,
              git_list_branches,
              git_status,
              git_file_head,
              git_stage,
              git_unstage,
              git_discard,
              git_graph,
              git_commit,
              git_resolve_conflict,
              git_remote_url,
              git_checkout_branch,
              git_create_branch,
              git_worktree_list,
              git_worktree_add,
              git_worktree_remove,
              git_worktree_commit,
              git_merge_branch,
              git_delete_branch,
              reveal_in_finder,
              open_webview,
              close_webview,
              embed_webview,
              set_embedded_bounds,
              navigate_embedded,
              embedded_history,
              notify,
              clipboard_read_text,
              clipboard_write_text,
              http_request,
              agent_http_request,
              register_global_shortcut,
              unregister_global_shortcut,
              open_external,
              quit_flush_done,
              restart_app,
              open_shell_window,
              set_window_context,
              read_window_context,
              webview_restart::set_window_runs,
              webview_restart::take_webview_restart,
              read_window_state,
              read_window_state_by_label,
              clear_window_state,
              app_window::open_app_window,
              app_window::close_app_window,
              pty::pty_spawn,
              pty::pty_write,
              pty::pty_resize,
              pty::pty_kill,
              pty::agent_exec,
              pty::agent_kill,
              pty::agent_exec_background,
              pty::agent_exec_background_status,
              pty::terminal_spawn,
              pty::terminal_write,
              pty::terminal_key,
              pty::terminal_paste,
              pty::terminal_modes,
              pty::terminal_resize,
              pty::terminal_kill,
              pty::terminal_state,
              // persistent terminal sessions — sessions + output history survive
              // window close and app restart (see pty.rs "Persistent terminal
              // sessions" + db.rs terminal_sessions/terminal_output).
              pty::list_terminal_sessions,
              pty::attach_terminal_session,
              pty::kill_terminal_session,
              // Terminal session diagnostics (postmortem card 5): host counters,
              // webview-reported render stats, DEC modes, kill attribution.
              pty::terminal_session_stats,
              pty::terminal_report_stats,
              // Always-on webview error capture (postmortem card 1).
              debug::record_debug_error,
              debug::list_debug_errors,
              debug::clear_debug_errors,
              // Packaged-app self-test mode (postmortem card 2). Registered in
              // the normal app too so the webview's boot probe
              // (self_test_enabled) always answers — it returns false here and
              // the normal app boots unchanged. The self-test builder below
              // registers the same commands for the diagnostics run.
              self_test::self_test_enabled,
              self_test::self_test_cli_available,
              self_test::self_test_scratch_dir,
              self_test::self_test_report_path,
              self_test::self_test_finish,
              self_test::self_test_log,
              // A fresh dir with no trust history, for the suite's
              // genuinely-untrusted-dir check (gated on --self-test mode).
              self_test::self_test_untrusted_dir,
              custom_chat::custom_chat_stream,
              custom_chat::custom_chat_cancel,
              custom_chat::ollama_cloud_list,
              // The `chatoss launch` local model-redirect server (launch.rs):
              // status probe + PATH installer surfaced in Settings → Launch.
              chat_oss::launch::launch_server_status,
              chat_oss::launch::launch_install_cli,
              // Claude Code folder-trust seeding for Launch spawns — see
              // launch.rs's section header: every agent gets a fresh worktree
              // and the screen-level answer races the CLI's own redraw (two
              // answers, two Downs, the list wraps back onto "No, exit", Enter
              // quits the CLI). This seeds the CLI's own config before it
              // starts instead.
              chat_oss::launch::claude_trust_set,
              mcp::mcp_http_request,
              mcp::mcp_stdio_start,
              mcp::mcp_stdio_request,
              mcp::mcp_stdio_notify,
              mcp::mcp_stdio_stop,
              process::process_spawn,
              process::process_write,
              process::process_kill,
              secrets::secrets_set,
              secrets::secrets_get,
              secrets::secrets_delete,
              secrets::secrets_list,
              // app_db (sqlite capability) — per-app private SQLite databases
              // for .aip apps; each command re-verifies the app's installed
              // manifest declares "sqlite" (see src-tauri/src/app_db.rs).
              app_db::app_db_open,
              app_db::app_db_exec,
              app_db::app_db_query,
              app_db::app_db_close,
              // drive (ChatOSS Drive — window.chatoss.drive; see
              // docs/drive-design.md and src-tauri/src/drive.rs). Each
              // container is namespaced by `container_id` (an app's own
              // sanitized id, or the "_shared" sentinel for the cross-app
              // shared space) — capability gating (`drive` / `driveShared`)
              // happens at the bridge layer, same as app_db's sqlite check.
              drive::drive_list,
              drive::drive_stat,
              drive::drive_read_file,
              drive::drive_write_file,
              drive::drive_mkdir,
              drive::drive_move,
              drive::drive_copy,
              drive::drive_remove,
              drive::drive_usage,
              drive::drive_export_to,
              drive::drive_import_from,
              // ChatOSS Drive → the user's own cloud bucket (S3-compatible).
              drive_backup::drive_backup_get_config,
              drive_backup::drive_backup_save_config,
              drive_backup::drive_backup_clear_config,
              drive_backup::drive_backup_has_secret,
              drive_backup::drive_backup_test,
              drive_backup::drive_backup_status,
              drive_backup::drive_backup_run,
              // Keep-awake: the in-process OS sleep assertion (power.rs). The
              // frontend holds it automatically while agents work, plus a
              // manual pin in the Code sidebar.
              power::power_set_hold,
              power::power_status,
             ])
            .build(context)
            .expect("error while building ChatOSS")
            // Any loop-visible exit that didn't come through the custom Quit item
            // or a window close (e.g. a plugin or future code calling app.exit())
            // still gets the flush handshake. Our own post-flush exit(0) re-enters
            // here with `ready` set and passes through.
            .run(|app_handle, event| {
                if let tauri::RunEvent::ExitRequested { api, .. } = &event {
                    let state = app_handle.state::<QuitState>();
                    if !state.ready.load(Ordering::SeqCst) {
                        api.prevent_exit();
                        flush_before_quit(app_handle, |handle| handle.exit(0));
                    }
                }
                // macOS Dock-icon click with no windows open (window close no
                // longer quits the app — persistent terminal sessions keep
                // running in the background): reopen the main window.
                #[cfg(target_os = "macos")]
                if let tauri::RunEvent::Reopen { has_visible_windows, .. } = &event {
                    if !*has_visible_windows {
                        if let Err(e) = open_main_window(app_handle, None) {
                            eprintln!("[chatoss] could not reopen a window: {}", e);
                        }
                    }
                }
            });
    } else {
        // ── Self-test mode (postmortem card 2) — the real boot path ──────────
        //
        // A MINIMAL builder, on purpose. What it deliberately does NOT have:
        //   • the single-instance plugin — a release-gate run launched while
        //     the user's ChatOSS is already running must NOT be swallowed by
        //     the running instance (it would just focus a window and exit 0
        //     having tested nothing);
        //   • the conversation-store setup steps (migration, session
        //     reconcile, app-db init, the periodic maintenance thread) — this
        //     mode never touches user conversations;
        //   • the menu / quit-flush handshake — self_test_finish exits the
        //     process directly with the gate's code (tauri's .run() maps any
        //     pass-through ExitRequested to exit code 0 on macOS, so the
        //     normal handshake would silently turn a failing verdict green).
        //
        // What it DOES have: the state the self-test commands and the
        // terminal/debug commands the webview suite drives touch (a missing
        // .manage() would panic inside macOS's applicationDidFinishLaunching:,
        // where a panic cannot unwind — the v1.13.0 SIGABRT class), the
        // self-test + terminal + debug commands themselves, the launch server
        // (the suite's `chatoss launch <cli>` spawns health-check it before
        // booting — without it every live CLI dies instantly), and the suite
        // watchdog (a webview that never finishes — a broken bundle that
        // cannot even mount the diagnostics surface — fails the run instead of
        // hanging the release gate). The webview (main.tsx → SelfTestApp)
        // drives the suite and calls self_test_finish to write the report and
        // exit with the gate's code.
        tauri::Builder::default()
            .manage(pty::PtyRegistry::default())
            .manage(pty::AppPtyRegistry::default())
            .manage(db::DbState::default())
            .manage(QuitState::default())
            .manage(chat_oss::launch::LaunchServerState::default())
            .invoke_handler(tauri::generate_handler![
                self_test::self_test_enabled,
                self_test::self_test_cli_available,
                self_test::self_test_scratch_dir,
                self_test::self_test_report_path,
                self_test::self_test_finish,
                self_test::self_test_log,
                pty::terminal_spawn,
                pty::terminal_write,
                pty::terminal_key,
                pty::terminal_paste,
                pty::terminal_kill,
                // A PASSED live check deletes its own session row + output
                // blob (kill_terminal_session) so diagnostics never pile up
                // in the user's Terminal History; a FAILED check keeps them
                // as evidence.
                pty::kill_terminal_session,
                // The rest of the session surface the suite's spawnTerminalSession
                // handle can reach: modes() is the raw-mode readiness signal the
                // boot criterion needs, and the self-healing screen read falls
                // back to attach_terminal_session — an unregistered command there
                // rejected inside a swallowed catch, silently disabling the very
                // recovery path the postmortem is about.
                pty::terminal_modes,
                pty::terminal_resize,
                pty::terminal_state,
                pty::list_terminal_sessions,
                pty::attach_terminal_session,
                pty::terminal_session_stats,
                pty::terminal_report_stats,
                // The self-test's genuinely-untrusted-dir check seeds/clears
                // claude's own trust entry (lib/selfTest.ts —
                // runClaudeTrustCheck) before spawning, so it needs the same
                // command the Launch spawn path uses — plus the mint for a
                // path with no trust history (the scratch dir is in
                // ~/.claude.json as trusted from an earlier run).
                chat_oss::launch::claude_trust_set,
                self_test::self_test_untrusted_dir,
                debug::record_debug_error,
                debug::list_debug_errors,
                debug::clear_debug_errors,
            ])
            .setup(|app| {
                // The suite's live spawns go through `chatoss launch <cli>`,
                // which health-checks the local model-redirect server before
                // booting the CLI — start it here, same best-effort call as
                // the normal app.
                chat_oss::launch::start_launch_server(&app.handle());
                // The suite runs in the webview; the watchdog fails the run
                // if the webview never finishes (see self_test.rs).
                // Keep the webview's event loop warm so the suite's timers
                // (raceTimeout, the per-CLI caps, sleep polls) fire even though
                // this background-launched window is never frontmost — see
                // spawn_self_test_heartbeat. Without it the suite starves and
                // hangs to the watchdog.
                self_test::spawn_self_test_heartbeat(app.handle().clone());
                self_test::spawn_self_test_watchdog(app.handle().clone());
                Ok(())
            })
            .build(context)
            .expect("error while building ChatOSS self-test")
            .run(|_app_handle, _event| {});
    }
}
