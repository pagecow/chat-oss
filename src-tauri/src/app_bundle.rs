// App bundles on disk (RC-7).
//
// Installed .aip apps used to store ALL their source files as base64 inside
// one SQLite row (domain `external_apps`) — Term Coder's row carried all 16
// source files inline, and every install/update rewrote the whole blob. Now
// the files live on disk under
//
//   <app-data-dir>/app-bundles/<app-id>/<version>/<path>
//
// and the row stores only a `bundleVersion` pointer. The JS side
// (lib/externalApps.ts) writes the bundle at install/update time and keeps an
// in-memory cache so the synchronous appFolderFor() still works; the aip://
// protocol handler (aip.rs) reads files straight from disk when the record
// carries a bundleVersion. Existing rows with inline `files` are migrated by
// the JS side on boot (write to disk, replace with the pointer).

use base64::Engine;
use serde::{Deserialize, Serialize};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use tauri::Manager;

/// One file of a bundle: a relative path + base64 bytes.
#[derive(Deserialize, Serialize)]
pub struct BundleFile {
    pub path: String,
    pub content_b64: String,
}

/// `app_id` / `version` are used verbatim as directory names, so each must be a
/// single, safe path component — a "version" of `../../other-app` would place
/// (and later DELETE) a bundle outside this app's own directory. Real ids look
/// like `com.chatoss.notes` and real versions like `1.2.3`; nothing legitimate
/// carries a separator.
fn sanitize_component(kind: &str, value: &str) -> Result<(), String> {
    let bad = value.trim().is_empty()
        || value.contains('/')
        || value.contains('\\')
        || value == "."
        || value == ".."
        || value.contains('\0');
    if bad {
        return Err(format!("Invalid bundle {} \"{}\".", kind, value));
    }
    Ok(())
}

/// The on-disk directory for one (app, version) bundle.
pub fn bundle_dir(app: &tauri::AppHandle, app_id: &str, version: &str) -> Result<PathBuf, String> {
    sanitize_component("app id", app_id)?;
    sanitize_component("version", version)?;
    let base = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("Failed to resolve the Application Support directory: {}", e))?;
    Ok(base.join("app-bundles").join(app_id).join(version))
}

/// A bundle path must be a relative path with no "..", no absolute prefix and
/// no empty segments — that is what keeps an app inside its own bundle
/// directory. Subdirectories ARE allowed (`assets/icon.png`): write_bundle
/// creates them and read_bundle walks them.
///
/// 🔴 Returns the path in its CANONICAL bundle spelling: forward slashes. A
/// bundle-relative path is a KEY (it is what `aip://` URLs, the zip entries and
/// the JS cache are keyed by), not an OS path — and on Windows the producer of
/// those keys is a `Path` walk, so `read_project_folder` hands us
/// `assets\icon.png`. Rejecting backslashes (the old behaviour) made publishing
/// or installing any app with a subfolder fail on Windows only; normalising
/// here accepts both spellings and stores one.
fn sanitize_path(path: &str) -> Result<String, String> {
    let normalized = path.replace('\\', "/");
    if normalized.is_empty() || normalized.starts_with('/') || normalized.contains('\0') {
        return Err(format!("Invalid bundle path \"{}\".", path));
    }
    // A Windows drive-relative or drive-absolute spelling ("C:/x", "C:x") is
    // never a bundle key.
    if normalized.len() >= 2 && normalized.as_bytes()[1] == b':' {
        return Err(format!("Invalid bundle path \"{}\".", path));
    }
    if normalized
        .split('/')
        .any(|seg| seg.is_empty() || seg == ".." || seg == ".")
    {
        return Err(format!("Invalid bundle path \"{}\".", path));
    }
    Ok(normalized)
}

/// The scratch directory write_bundle stages into before the swap. Sits NEXT TO
/// the real bundle dir (same filesystem, so the final `fs::rename` is atomic)
/// and is unique per (version, process, call).
///
/// 🔴 This used to be `dir.with_extension(format!("tmp-{pid}"))`, which REPLACES
/// the last component's extension: `…/app/1.2.3` became `…/app/1.2.tmp-<pid>`,
/// i.e. NOT per-version — installing 1.2.3 and 1.2.4 concurrently staged into
/// the same directory, and the second call's `remove_dir_all` deleted the
/// first's half-written files. `with_file_name` keeps the whole version.
fn staging_dir(dir: &Path) -> PathBuf {
    static COUNTER: AtomicU64 = AtomicU64::new(0);
    let n = COUNTER.fetch_add(1, Ordering::SeqCst);
    let version = dir
        .file_name()
        .map(|n| n.to_string_lossy().to_string())
        .unwrap_or_else(|| "bundle".to_string());
    dir.with_file_name(format!(".{}.tmp-{}-{}", version, std::process::id(), n))
}

/// Write a whole bundle to disk (replacing any previous copy of this version).
pub fn write_bundle(
    app: &tauri::AppHandle,
    app_id: &str,
    version: &str,
    files: &[BundleFile],
) -> Result<(), String> {
    let dir = bundle_dir(app, app_id, version)?;
    write_bundle_at(&dir, files)
}

/// write_bundle's core, against an explicit directory — the AppHandle only ever
/// supplies that directory, so keeping the filesystem work here is what makes
/// the round-trip (subdirectories included) unit-testable.
fn write_bundle_at(dir: &Path, files: &[BundleFile]) -> Result<(), String> {
    if let Some(parent) = dir.parent() {
        fs::create_dir_all(parent)
            .map_err(|e| format!("Failed to create {}: {}", parent.display(), e))?;
    }
    // Replace atomically-ish: write to a temp dir, then swap. A failed write
    // must never leave a half-written bundle that a later read trusts.
    let tmp = staging_dir(dir);
    if tmp.exists() {
        fs::remove_dir_all(&tmp).map_err(|e| format!("Failed to clear {}: {}", tmp.display(), e))?;
    }
    fs::create_dir_all(&tmp).map_err(|e| format!("Failed to create {}: {}", tmp.display(), e))?;
    for file in files {
        let clean = sanitize_path(&file.path)?;
        let path = tmp.join(&clean);
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent)
                .map_err(|e| format!("Failed to create {}: {}", parent.display(), e))?;
        }
        let bytes = base64::engine::general_purpose::STANDARD
            .decode(&file.content_b64)
            .map_err(|e| format!("Corrupt base64 for \"{}\": {}", file.path, e))?;
        fs::write(&path, bytes).map_err(|e| format!("Failed to write {}: {}", path.display(), e))?;
    }
    if dir.exists() {
        fs::remove_dir_all(dir).map_err(|e| format!("Failed to replace {}: {}", dir.display(), e))?;
    }
    fs::rename(&tmp, dir).map_err(|e| format!("Failed to move bundle into {}: {}", dir.display(), e))?;
    Ok(())
}

/// Read one file from a bundle (raw bytes). None when the bundle or file is
/// missing. Used by the aip:// protocol handler.
pub fn read_bundle_file(
    app: &tauri::AppHandle,
    app_id: &str,
    version: &str,
    path: &str,
) -> Result<Option<Vec<u8>>, String> {
    let clean = sanitize_path(path)?;
    let dir = bundle_dir(app, app_id, version)?;
    let full = dir.join(&clean);
    match fs::read(&full) {
        Ok(bytes) => Ok(Some(bytes)),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(format!("Failed to read {}: {}", full.display(), e)),
    }
}

/// Read a whole bundle back as base64 files (for the JS cache + re-export).
pub fn read_bundle(
    app: &tauri::AppHandle,
    app_id: &str,
    version: &str,
) -> Result<Vec<BundleFile>, String> {
    let dir = bundle_dir(app, app_id, version)?;
    read_bundle_at(&dir)
}

/// read_bundle's core, against an explicit directory (see write_bundle_at).
///
/// 🔴 Walks SUBDIRECTORIES. The old version `continue`d on every directory with
/// the comment "nested dirs are not written by write_bundle" — but write_bundle
/// creates the parents of any `assets/icon.png` key, so an installed app with a
/// subfolder lost every file in it on the next launch (the JS cache is rebuilt
/// from this call), leaving the app broken with no error anywhere. Keys are
/// forward-slash joined (the canonical bundle spelling — see sanitize_path), so
/// the result is byte-identical on Windows.
fn read_bundle_at(dir: &Path) -> Result<Vec<BundleFile>, String> {
    let mut out = Vec::new();
    // (absolute dir, its bundle-relative prefix — "" at the top).
    let mut stack: Vec<(PathBuf, String)> = vec![(dir.to_path_buf(), String::new())];
    while let Some((abs, prefix)) = stack.pop() {
        let entries = match fs::read_dir(&abs) {
            Ok(entries) => entries,
            // A missing bundle is not an error (the caller treats it as "no
            // bundle yet"); a missing SUBDIR mid-walk can only mean a
            // concurrent delete, so skip it rather than fail the whole read.
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                if prefix.is_empty() {
                    return Ok(out);
                }
                continue;
            }
            Err(e) => return Err(format!("Failed to list {}: {}", abs.display(), e)),
        };
        for entry in entries.flatten() {
            let path = entry.path();
            let name = match path.file_name().and_then(|n| n.to_str()) {
                Some(name) => name.to_string(),
                // Non-UTF-8 names can't be bundle keys at all (they'd never
                // round-trip through the JS side) — skip, don't fail.
                None => continue,
            };
            let key = if prefix.is_empty() {
                name
            } else {
                format!("{}/{}", prefix, name)
            };
            // file_type() from read_dir does NOT follow symlinks, so a symlink
            // is neither a dir nor a file here — it is skipped, which is what
            // we want (write_bundle never creates one).
            let file_type = match entry.file_type() {
                Ok(t) => t,
                Err(_) => continue,
            };
            if file_type.is_dir() {
                stack.push((path, key));
                continue;
            }
            if !file_type.is_file() {
                continue;
            }
            let bytes =
                fs::read(&path).map_err(|e| format!("Failed to read {}: {}", path.display(), e))?;
            out.push(BundleFile {
                path: key,
                content_b64: base64::engine::general_purpose::STANDARD.encode(bytes),
            });
        }
    }
    // Deterministic order: fs::read_dir order is arbitrary, and this list is
    // re-zipped on export (a stable order keeps exports diffable).
    out.sort_by(|a, b| a.path.cmp(&b.path));
    Ok(out)
}

/// Delete one (app, version) bundle. Idempotent — a missing bundle is success.
pub fn delete_bundle(app: &tauri::AppHandle, app_id: &str, version: &str) -> Result<(), String> {
    let dir = bundle_dir(app, app_id, version)?;
    match fs::remove_dir_all(&dir) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(format!("Failed to delete {}: {}", dir.display(), e)),
    }
}

// ── Tauri commands ────────────────────────────────────────────────────────────

#[tauri::command]
pub async fn app_bundle_write(
    app: tauri::AppHandle,
    app_id: String,
    version: String,
    files: Vec<BundleFile>,
) -> Result<(), String> {
    // Bundle writes zip the whole app folder on disk — blocking pool
    // (check-async-blocking: the v1.9.14 launch-freeze class).
    tauri::async_runtime::spawn_blocking(move || write_bundle(&app, &app_id, &version, &files))
        .await
        .map_err(|e| format!("app_bundle_write task failed: {}", e))?
}

#[tauri::command]
pub async fn app_bundle_read(
    app: tauri::AppHandle,
    app_id: String,
    version: String,
) -> Result<Vec<BundleFile>, String> {
    // Same: a bundle read is a folder-wide unzip on disk.
    tauri::async_runtime::spawn_blocking(move || read_bundle(&app, &app_id, &version))
        .await
        .map_err(|e| format!("app_bundle_read task failed: {}", e))?
}

#[tauri::command]
pub async fn app_bundle_delete(
    app: tauri::AppHandle,
    app_id: String,
    version: String,
) -> Result<(), String> {
    // Same: recursive directory delete on disk.
    tauri::async_runtime::spawn_blocking(move || delete_bundle(&app, &app_id, &version))
        .await
        .map_err(|e| format!("app_bundle_delete task failed: {}", e))?
}

// ── Tests ──────────────────────────────────────────────────────────────────────

#[cfg(test)]
mod app_bundle_tests {
    use super::*;
    use std::sync::atomic::AtomicU64;

    fn temp_bundle_dir(version: &str) -> PathBuf {
        static COUNTER: AtomicU64 = AtomicU64::new(0);
        let n = COUNTER.fetch_add(1, Ordering::SeqCst);
        std::env::temp_dir()
            .join(format!("chatoss-bundle-test-{}-{}", std::process::id(), n))
            .join("com.example.app")
            .join(version)
    }

    fn b64(s: &str) -> String {
        base64::engine::general_purpose::STANDARD.encode(s.as_bytes())
    }

    #[test]
    fn sanitize_rejects_traversal_and_absolute_paths() {
        assert_eq!(sanitize_path("main.js").unwrap(), "main.js");
        assert_eq!(sanitize_path("assets/icon.png").unwrap(), "assets/icon.png");
        assert!(sanitize_path("../escape.js").is_err());
        assert!(sanitize_path("a/../../b").is_err());
        assert!(sanitize_path("/etc/passwd").is_err());
        assert!(sanitize_path("").is_err());
        assert!(sanitize_path("a//b").is_err());
    }

    // 🔴 The Windows boundary: read_project_folder builds relative paths with a
    // `Path` walk, so on Windows a subfolder key arrives as `assets\icon.png`.
    // Rejecting it (the old behaviour) hard-failed publish/install of ANY app
    // with a subfolder there — and no Mac-only test run could ever see it,
    // hence these explicit backslash cases.
    #[test]
    fn sanitize_normalizes_windows_style_separators() {
        assert_eq!(sanitize_path("assets\\icon.png").unwrap(), "assets/icon.png");
        assert_eq!(sanitize_path("a\\b\\c.js").unwrap(), "a/b/c.js");
        assert_eq!(sanitize_path("a\\b/c.js").unwrap(), "a/b/c.js");
        // Traversal must still be rejected in the Windows spelling.
        assert!(sanitize_path("..\\escape.js").is_err());
        assert!(sanitize_path("a\\..\\..\\b").is_err());
        assert!(sanitize_path("\\etc\\passwd").is_err());
        assert!(sanitize_path("a\\\\b").is_err());
        // Drive-qualified paths are never bundle keys.
        assert!(sanitize_path("C:\\Windows\\system32").is_err());
        assert!(sanitize_path("C:/Windows").is_err());
    }

    #[test]
    fn app_id_and_version_must_be_single_components() {
        assert!(sanitize_component("version", "1.2.3").is_ok());
        assert!(sanitize_component("app id", "com.example.app").is_ok());
        assert!(sanitize_component("version", "../../etc").is_err());
        assert!(sanitize_component("version", "..").is_err());
        assert!(sanitize_component("app id", "a\\b").is_err());
        assert!(sanitize_component("app id", "  ").is_err());
    }

    // 🔴 The bug this test exists for: read_bundle used to skip every directory
    // ("nested dirs are not written by write_bundle" — they are), so an
    // installed app with a subfolder lost those files on the next launch.
    #[test]
    fn write_then_read_round_trips_subdirectories() {
        let dir = temp_bundle_dir("1.2.3");
        let files = vec![
            BundleFile { path: "index.html".into(), content_b64: b64("<html>") },
            BundleFile { path: "assets/icon.svg".into(), content_b64: b64("<svg/>") },
            BundleFile { path: "assets/deep/nested/data.json".into(), content_b64: b64("{}") },
        ];
        write_bundle_at(&dir, &files).expect("write");

        let back = read_bundle_at(&dir).expect("read");
        let keys: Vec<&str> = back.iter().map(|f| f.path.as_str()).collect();
        assert_eq!(
            keys,
            vec!["assets/deep/nested/data.json", "assets/icon.svg", "index.html"],
            "every file including the nested ones must come back, sorted"
        );
        let nested = back.iter().find(|f| f.path == "assets/deep/nested/data.json").unwrap();
        assert_eq!(nested.content_b64, b64("{}"), "nested content survives the round trip");
    }

    // A Windows-spelled key must land in a real subdirectory and come back with
    // the canonical forward-slash key.
    #[test]
    fn write_accepts_a_windows_spelled_key_and_reads_it_back_canonically() {
        let dir = temp_bundle_dir("2.0.0");
        write_bundle_at(
            &dir,
            &[BundleFile { path: "assets\\icon.svg".into(), content_b64: b64("<svg/>") }],
        )
        .expect("write");
        assert!(dir.join("assets").join("icon.svg").is_file(), "written into a real subdir");
        let back = read_bundle_at(&dir).expect("read");
        assert_eq!(back.len(), 1);
        assert_eq!(back[0].path, "assets/icon.svg");
    }

    #[test]
    fn read_bundle_at_reports_a_missing_bundle_as_empty() {
        let dir = temp_bundle_dir("9.9.9");
        assert!(read_bundle_at(&dir).unwrap().is_empty());
    }

    #[test]
    fn write_bundle_replaces_the_previous_copy() {
        let dir = temp_bundle_dir("3.0.0");
        write_bundle_at(&dir, &[BundleFile { path: "old.js".into(), content_b64: b64("1") }]).unwrap();
        write_bundle_at(&dir, &[BundleFile { path: "new.js".into(), content_b64: b64("2") }]).unwrap();
        let keys: Vec<String> = read_bundle_at(&dir).unwrap().into_iter().map(|f| f.path).collect();
        assert_eq!(keys, vec!["new.js"], "the old file is gone, not merged");
    }

    // 🔴 FIX: `with_extension("tmp-<pid>")` mangled the version out of the
    // staging directory name — "1.2.3" and "1.2.4" both staged into
    // "1.2.tmp-<pid>", so two concurrent updates of one app clobbered each
    // other mid-write.
    #[test]
    fn staging_dir_is_per_version_and_unique() {
        let a = staging_dir(Path::new("/x/com.example.app/1.2.3"));
        let b = staging_dir(Path::new("/x/com.example.app/1.2.4"));
        let a_name = a.file_name().unwrap().to_string_lossy().to_string();
        let b_name = b.file_name().unwrap().to_string_lossy().to_string();
        assert!(a_name.starts_with(".1.2.3.tmp-"), "keeps the whole version: {}", a_name);
        assert!(b_name.starts_with(".1.2.4.tmp-"), "keeps the whole version: {}", b_name);
        assert_ne!(a, b, "different versions never share a staging dir");
        assert_eq!(a.parent(), Path::new("/x/com.example.app/1.2.3").parent());
        // Two calls for the SAME version (concurrent updates) must differ too.
        assert_ne!(
            staging_dir(Path::new("/x/com.example.app/1.2.3")),
            staging_dir(Path::new("/x/com.example.app/1.2.3")),
        );
    }
}
