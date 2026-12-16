// ChatOSS Drive — window.chatoss.drive's storage layer.
//
// See docs/drive-design.md (the approved design; implement THAT, this file
// does not redesign it). Short version: Drive is ChatOSS-managed storage, a
// sibling of app-dbs/ and app-bundles/ under the app data directory —
//
//   <app-data-dir>/drive/<appId>/…       one container per app
//   <app-data-dir>/drive/_shared/…       the cross-app shared space
//   <app-data-dir>/drive/.trash/<appId>/<deletedAtMillis>/…   soft-deleted files
//
// and the metadata index lives in chatoss.db's `drive_files` table (schema in
// db.rs) — files on disk are the payload, the row is what makes quota, backup
// and change notification possible without walking the tree.
//
// PATH SAFETY — the same three rules app_bundle.rs already enforces for
// bundle paths, reused rather than re-derived per the design:
//   1. The container id is sanitised before it becomes a directory name
//      (mirrors app_db.rs::sanitize_app_id — that function is private to its
//      module, so this file mirrors it byte-for-byte rather than changing its
//      visibility, which is outside this file's ownership).
//   2. A drive path is a KEY, not an OS path: relative, forward-slash, no
//      "..", no absolute prefix, no empty segments — canonicalised to
//      forward slashes exactly as app_bundle.rs::sanitize_path does (mirrored
//      for the same reason: that function is private too). A Windows `Path`
//      walk produces `notes\todo.md`; normalising it here is what keeps a
//      subfolder write from failing on Windows only.
//   3. Every resolved absolute path is re-checked against the container root
//      BEFORE any I/O (confine_to_container) — belt AND braces: sanitising
//      the input and confining the output are two independent defences.
//
// METADATA — every mutating call upserts the drive_files row in the same step
// as the file write (see write_file_core / mkdir_core / move_core /
// copy_core / remove_core). `backup_state` is 'local' today (no cloud backup
// exists yet); `backup_state_for_new_write` is the ONE place that decision is
// made, so wiring in a real "backup enabled" setting later is a one-line
// change, not a hunt through every call site.

use base64::Engine;
use rusqlite::{params, Connection, OptionalExtension};
use std::fs;
use std::path::{Component, Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};
use tauri::Manager;

// ── Limits (docs/drive-design.md §4) ────────────────────────────────────────
// 🔴 NO SIZE OR COUNT QUOTAS. Drive is storage on the USER'S OWN DISK — it costs
// the project nothing, so a per-file cap, a per-container cap and a per-directory
// cap were all arbitrary ceilings that could only ever refuse a write the user's
// disk would happily have taken. They are gone deliberately. The only thing that
// bounds a write now is the disk itself, and a real ENOSPC surfaces as the OS
// error rather than as an invented quota message.
//
// The two limits BELOW are not quotas — they are path-safety bounds that keep a
// container from walking out of itself or building a path the OS cannot store.
// Do not "simplify" them away.
pub const MAX_PATH_LEN: usize = 1024;
pub const MAX_DEPTH: usize = 32;
const MAX_CONTAINER_ID_LEN: usize = 128;

/// The literal container id for the cross-app shared space
/// (`drive/_shared/…`, gated on the `driveShared` capability at the bridge
/// layer — this file only knows it as one more container id).
pub const SHARED_CONTAINER: &str = "_shared";

// 🔴 No cloud code exists yet (see drive-design.md §3) — this is the ONE
// place that decides whether a fresh write is 'local' or 'queued'. Flipping
// it to a real "backup enabled" setting later does not touch any call site.
const BACKUP_ENABLED_TODAY: bool = false;
fn backup_state_for_new_write() -> &'static str {
    if BACKUP_ENABLED_TODAY {
        "queued"
    } else {
        "local"
    }
}

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

// ── Serialisable results ─────────────────────────────────────────────────────

#[derive(serde::Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct DriveEntry {
    pub name: String,
    pub path: String,
    pub kind: String, // "file" | "dir"
    pub size: i64,
    pub mime: Option<String>,
    pub created_at: i64,
    pub updated_at: i64,
    pub backup_state: String,
}

#[derive(serde::Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct DriveWriteResult {
    pub path: String,
    pub size: i64,
    pub sha256: String,
}

#[derive(serde::Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct DrivePathResult {
    pub path: String,
}

#[derive(serde::Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct DriveRemovedResult {
    pub removed: i64,
}

#[derive(serde::Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct DriveUsageResult {
    pub bytes: i64,
    pub files: i64,
    pub quota_bytes: Option<i64>,
}

#[derive(serde::Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct DriveBytesResult {
    pub bytes: i64,
}

// ── Path safety ──────────────────────────────────────────────────────────────

/// Validate a container id: non-empty, ≤128 chars, [A-Za-z0-9._-] only, no
/// leading '.' and no ".." anywhere — OR the literal `_shared` sentinel for
/// the cross-app shared space.
///
/// 🔴 Mirrors app_db.rs::sanitize_app_id exactly (that function is private to
/// app_db.rs, and this file's ownership does not extend to changing its
/// visibility — see the module doc comment). Keep the two in sync if either
/// changes: this is the same guarantee app_db.rs relies on — the container id
/// becomes a directory name, so an id like ".." or "../../Library" would
/// escape drive/ entirely.
fn sanitize_container_id(id: &str) -> Result<String, String> {
    if id == SHARED_CONTAINER {
        return Ok(id.to_string());
    }
    if id.is_empty() {
        return Err("Drive container id must not be empty.".to_string());
    }
    if id.len() > MAX_CONTAINER_ID_LEN {
        return Err(format!(
            "Drive container id is too long (max {} characters).",
            MAX_CONTAINER_ID_LEN
        ));
    }
    if id.starts_with('.') || id.contains("..") {
        return Err("Drive container id may not contain \"..\" or start with '.'.".to_string());
    }
    if !id
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-' || c == '.')
    {
        return Err(
            "Drive container id may contain only letters, digits, '.', '_' and '-'.".to_string(),
        );
    }
    Ok(id.to_string())
}

/// Validate + canonicalise a drive path: a relative, forward-slash KEY with no
/// "..", no absolute prefix, no empty segments, ≤1024 chars, ≤32 deep.
///
/// 🔴 Mirrors app_bundle.rs::sanitize_path's normalisation exactly (private to
/// that module — see the module doc comment): backslashes are NORMALISED, not
/// rejected, because on Windows a `Path` walk producing a relative key hands
/// us `notes\todo.md`, and rejecting that spelling is the bug that made
/// publishing/writing anything with a subfolder fail on Windows only.
fn sanitize_drive_path(path: &str) -> Result<String, String> {
    let normalized = path.replace('\\', "/");
    if normalized.is_empty() {
        return Err("No drive path was given.".to_string());
    }
    if normalized.contains('\0') || normalized.starts_with('/') {
        return Err(format!("Invalid drive path \"{}\".", path));
    }
    // A Windows drive-relative or drive-absolute spelling ("C:/x", "C:x") is
    // never a drive key.
    if normalized.len() >= 2 && normalized.as_bytes()[1] == b':' {
        return Err(format!("Invalid drive path \"{}\".", path));
    }
    let segments: Vec<&str> = normalized.split('/').collect();
    if segments
        .iter()
        .any(|seg| seg.is_empty() || *seg == "." || *seg == "..")
    {
        return Err(format!("Invalid drive path \"{}\".", path));
    }
    if normalized.len() > MAX_PATH_LEN {
        return Err(format!(
            "Drive path is {} characters, past the {} character limit: \"{}\".",
            normalized.len(),
            MAX_PATH_LEN,
            path
        ));
    }
    if segments.len() > MAX_DEPTH {
        return Err(format!(
            "Drive path is {} levels deep, past the {} level limit: \"{}\".",
            segments.len(),
            MAX_DEPTH,
            path
        ));
    }
    Ok(normalized)
}

/// Same as `sanitize_drive_path`, but an empty (or omitted) path is allowed
/// and means "the container root" — the shape `list()`/`stat()`-style root
/// calls need.
fn sanitize_drive_path_allow_root(path: Option<&str>) -> Result<String, String> {
    match path {
        None => Ok(String::new()),
        Some(p) if p.trim().is_empty() => Ok(String::new()),
        Some(p) => sanitize_drive_path(p),
    }
}

/// The on-disk root all drive containers live under: `<app-data-dir>/drive`.
pub fn drive_root_dir(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    let base = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("Failed to resolve the Application Support directory: {}", e))?;
    Ok(base.join("drive"))
}

pub fn container_dir(drive_root: &Path, container_id: &str) -> PathBuf {
    drive_root.join(container_id)
}

fn trash_root_dir(drive_root: &Path) -> PathBuf {
    drive_root.join(".trash")
}

/// Belt AND braces: `clean_rel` is already sanitised (no "..", no absolute
/// prefix, no empty segments — see sanitize_drive_path), but this
/// INDEPENDENTLY re-verifies the resolved absolute path stays inside
/// `container_root` before any I/O runs, exactly like main.rs's
/// confine_to_root does for the `files` namespace. Two defences, so a bug in
/// either one alone still can't escape the container.
fn confine_to_container(container_root: &Path, clean_rel: &str) -> Result<PathBuf, String> {
    fs::create_dir_all(container_root)
        .map_err(|e| format!("Failed to create {}: {}", container_root.display(), e))?;
    let canon_root = fs::canonicalize(container_root)
        .map(|p| dunce::simplified(&p).to_path_buf())
        .map_err(|e| format!("Failed to resolve {}: {}", container_root.display(), e))?;
    let mut resolved = canon_root.clone();
    if !clean_rel.is_empty() {
        for seg in clean_rel.split('/') {
            // Second, independent gate: every appended component must be a
            // single plain (Normal) path component — never "..", ".", a root,
            // or a Windows prefix — even if sanitize_drive_path had a bug.
            let mut components = Path::new(seg).components();
            match (components.next(), components.next()) {
                (Some(Component::Normal(_)), None) => {}
                _ => return Err(format!("Invalid drive path segment \"{}\".", seg)),
            }
            resolved.push(seg);
        }
    }
    if !resolved.starts_with(&canon_root) {
        return Err(format!(
            "Drive path \"{}\" resolves outside its container.",
            clean_rel
        ));
    }
    Ok(resolved)
}

fn sha256_hex(bytes: &[u8]) -> String {
    use sha2::{Digest, Sha256};
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    let digest = hasher.finalize();
    digest.iter().map(|b| format!("{b:02x}")).collect()
}

/// The parent "directory key" of a drive path — everything before the last
/// '/', or "" for a top-level (container-root) entry.
fn parent_of(path: &str) -> &str {
    match path.rfind('/') {
        Some(i) => &path[..i],
        None => "",
    }
}

fn file_name_of(path: &str) -> &str {
    match path.rfind('/') {
        Some(i) => &path[i + 1..],
        None => path,
    }
}

fn row_id(container_id: &str, path: &str) -> String {
    format!("{}:{}", container_id, path)
}

// ── drive_files row ↔ DriveEntry ─────────────────────────────────────────────

struct FileRow {
    path: String,
    kind: String,
    size: i64,
    sha256: Option<String>,
    mime: Option<String>,
    created_at: i64,
    updated_at: i64,
    backup_state: String,
}

fn row_to_entry(row: &FileRow) -> DriveEntry {
    DriveEntry {
        name: file_name_of(&row.path).to_string(),
        path: row.path.clone(),
        kind: row.kind.clone(),
        size: row.size,
        mime: row.mime.clone(),
        created_at: row.created_at,
        updated_at: row.updated_at,
        backup_state: row.backup_state.clone(),
    }
}

fn select_active_rows(conn: &Connection, container_id: &str) -> Result<Vec<FileRow>, String> {
    let mut stmt = conn
        .prepare(
            "SELECT path, kind, size, sha256, mime, created_at, updated_at, backup_state
             FROM drive_files WHERE app_id = ?1 AND deleted_at IS NULL",
        )
        .map_err(|e| format!("SQL error: {}", e))?;
    let rows = stmt
        .query_map(params![container_id], |r| {
            Ok(FileRow {
                path: r.get(0)?,
                kind: r.get(1)?,
                size: r.get(2)?,
                sha256: r.get(3)?,
                mime: r.get(4)?,
                created_at: r.get(5)?,
                updated_at: r.get(6)?,
                backup_state: r.get(7)?,
            })
        })
        .map_err(|e| format!("SQL error: {}", e))?;
    let mut out = Vec::new();
    for row in rows {
        out.push(row.map_err(|e| format!("SQL error: {}", e))?);
    }
    Ok(out)
}

fn select_one(conn: &Connection, container_id: &str, path: &str) -> Result<Option<FileRow>, String> {
    conn.query_row(
        "SELECT path, kind, size, sha256, mime, created_at, updated_at, backup_state
         FROM drive_files WHERE id = ?1 AND deleted_at IS NULL",
        params![row_id(container_id, path)],
        |r| {
            Ok(FileRow {
                path: r.get(0)?,
                kind: r.get(1)?,
                size: r.get(2)?,
                sha256: r.get(3)?,
                mime: r.get(4)?,
                created_at: r.get(5)?,
                updated_at: r.get(6)?,
                backup_state: r.get(7)?,
            })
        },
    )
    .optional()
    .map_err(|e| format!("SQL error: {}", e))
}

/// Insert-or-update ONE drive_files row in the same step as the file write —
/// `created_at` is preserved across an overwrite (the INSERT sets it, the
/// ON CONFLICT branch deliberately omits it from the SET list).
fn upsert_row(
    conn: &Connection,
    container_id: &str,
    path: &str,
    kind: &str,
    size: i64,
    sha256: Option<&str>,
    mime: Option<&str>,
) -> Result<(), String> {
    let now = now_ms();
    conn.execute(
        "INSERT INTO drive_files
            (id, app_id, path, kind, size, sha256, mime, created_at, updated_at, deleted_at, backup_state)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?8, NULL, ?9)
         ON CONFLICT(id) DO UPDATE SET
            kind = excluded.kind,
            size = excluded.size,
            sha256 = excluded.sha256,
            mime = excluded.mime,
            updated_at = excluded.updated_at,
            deleted_at = NULL,
            backup_state = excluded.backup_state",
        params![
            row_id(container_id, path),
            container_id,
            path,
            kind,
            size,
            sha256,
            mime,
            now,
            backup_state_for_new_write(),
        ],
    )
    .map_err(|e| format!("SQL error: {}", e))?;
    Ok(())
}

/// Upsert a 'dir' row for every ANCESTOR of `path` that doesn't already have
/// one — so `list()` on a parent directory that was only ever reached via a
/// nested write (e.g. writeFile("reports/q1.csv") with no prior mkdir) still
/// shows "reports". Idempotent: an existing ancestor row is left untouched.
fn ensure_ancestor_dirs(conn: &Connection, container_id: &str, path: &str) -> Result<(), String> {
    let segments: Vec<&str> = path.split('/').collect();
    if segments.len() <= 1 {
        return Ok(());
    }
    let mut prefix = String::new();
    for seg in &segments[..segments.len() - 1] {
        if !prefix.is_empty() {
            prefix.push('/');
        }
        prefix.push_str(seg);
        let exists = select_one(conn, container_id, &prefix)?.is_some();
        if !exists {
            upsert_row(conn, container_id, &prefix, "dir", 0, None, None)?;
        }
    }
    Ok(())
}

fn container_usage_bytes(conn: &Connection, container_id: &str) -> Result<i64, String> {
    conn.query_row(
        "SELECT COALESCE(SUM(size), 0) FROM drive_files
         WHERE app_id = ?1 AND deleted_at IS NULL AND kind = 'file'",
        params![container_id],
        |r| r.get(0),
    )
    .map_err(|e| format!("SQL error: {}", e))
}

fn entries_in_dir(conn: &Connection, container_id: &str, parent: &str) -> Result<i64, String> {
    // Small-scale by construction: a directory listing is bounded by
    // how large any one directory can grow, so counting in Rust rather than a
    // bespoke SQL prefix expression keeps parent_of()'s definition in ONE
    // place instead of two (Rust here, SQL elsewhere) that could drift apart.
    let rows = select_active_rows(conn, container_id)?;
    Ok(rows.iter().filter(|r| parent_of(&r.path) == parent).count() as i64)
}

// ── Core operations (AppHandle-free — this is what the unit tests exercise) ──

fn list_core(conn: &Connection, container_id: &str, dir_path: &str) -> Result<Vec<DriveEntry>, String> {
    let rows = select_active_rows(conn, container_id)?;
    let mut out: Vec<DriveEntry> = rows
        .iter()
        .filter(|r| parent_of(&r.path) == dir_path)
        .map(row_to_entry)
        .collect();
    out.sort_by(|a, b| a.name.cmp(&b.name));
    Ok(out)
}

fn stat_core(conn: &Connection, container_id: &str, path: &str) -> Result<Option<DriveEntry>, String> {
    Ok(select_one(conn, container_id, path)?.as_ref().map(row_to_entry))
}

fn read_file_core(container_root: &Path, path: &str, binary: bool) -> Result<String, String> {
    let target = confine_to_container(container_root, path)?;
    let bytes = fs::read(&target).map_err(|e| format!("Failed to read \"{}\": {}", path, e))?;
    if binary {
        Ok(base64::engine::general_purpose::STANDARD.encode(bytes))
    } else {
        String::from_utf8(bytes).map_err(|_| {
            format!(
                "\"{}\" is not valid UTF-8 text — read it with {{ binary: true }} instead.",
                path
            )
        })
    }
}

/// Decode the wire `contents` (base64 when `binary`, raw UTF-8 text
/// otherwise) into bytes, THEN write + index them. Split from the command so
/// tests can drive it with a plain in-memory connection + temp dir.
fn write_file_core(
    conn: &Connection,
    drive_root: &Path,
    container_id: &str,
    path: &str,
    bytes: &[u8],
    mime: Option<&str>,
) -> Result<DriveWriteResult, String> {
    let clean = sanitize_drive_path(path)?;
    let container_root = container_dir(drive_root, container_id);
    let target = confine_to_container(&container_root, &clean)?;
    if let Some(parent) = target.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("Failed to create {}: {}", parent.display(), e))?;
    }
    fs::write(&target, bytes).map_err(|e| format!("Failed to write \"{}\": {}", clean, e))?;
    let sha = sha256_hex(bytes);

    ensure_ancestor_dirs(conn, container_id, &clean)?;
    upsert_row(conn, container_id, &clean, "file", bytes.len() as i64, Some(&sha), mime)?;

    Ok(DriveWriteResult {
        path: clean,
        size: bytes.len() as i64,
        sha256: sha,
    })
}

fn mkdir_core(conn: &Connection, drive_root: &Path, container_id: &str, path: &str) -> Result<DrivePathResult, String> {
    let clean = sanitize_drive_path(path)?;
    let container_root = container_dir(drive_root, container_id);
    let target = confine_to_container(&container_root, &clean)?;
    fs::create_dir_all(&target).map_err(|e| format!("Failed to create {}: {}", target.display(), e))?;
    ensure_ancestor_dirs(conn, container_id, &clean)?;
    upsert_row(conn, container_id, &clean, "dir", 0, None, None)?;
    Ok(DrivePathResult { path: clean })
}

/// Rewrite every drive_files row rooted at `old_prefix` (the row itself plus
/// any descendants) onto `new_prefix`, preserving every other column —
/// `fs::rename` moves the bytes for a whole subtree in one syscall, so the
/// index has to follow with a matching bulk prefix rename or list()/stat()
/// would point at paths that no longer exist on disk.
fn rename_rows_with_prefix(
    conn: &Connection,
    container_id: &str,
    old_prefix: &str,
    new_prefix: &str,
) -> Result<i64, String> {
    let rows = select_active_rows(conn, container_id)?;
    let affected: Vec<&FileRow> = rows
        .iter()
        .filter(|r| r.path == old_prefix || r.path.starts_with(&format!("{}/", old_prefix)))
        .collect();
    for row in &affected {
        let suffix = &row.path[old_prefix.len()..]; // "" or "/rest/of/path"
        let new_path = format!("{}{}", new_prefix, suffix);
        conn.execute(
            "DELETE FROM drive_files WHERE id = ?1",
            params![row_id(container_id, &row.path)],
        )
        .map_err(|e| format!("SQL error: {}", e))?;
        upsert_row(
            conn,
            container_id,
            &new_path,
            &row.kind,
            row.size,
            row.sha256.as_deref(),
            row.mime.as_deref(),
        )?;
    }
    Ok(affected.len() as i64)
}

fn move_core(
    conn: &Connection,
    drive_root: &Path,
    container_id: &str,
    from: &str,
    to: &str,
) -> Result<DrivePathResult, String> {
    let clean_from = sanitize_drive_path(from)?;
    let clean_to = sanitize_drive_path(to)?;
    let container_root = container_dir(drive_root, container_id);
    let abs_from = confine_to_container(&container_root, &clean_from)?;
    if !abs_from.exists() {
        return Err(format!("No such drive path \"{}\".", clean_from));
    }
    let abs_to = confine_to_container(&container_root, &clean_to)?;
    if let Some(parent) = abs_to.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("Failed to create {}: {}", parent.display(), e))?;
    }
    fs::rename(&abs_from, &abs_to).map_err(|e| format!("Failed to move \"{}\" to \"{}\": {}", clean_from, clean_to, e))?;
    ensure_ancestor_dirs(conn, container_id, &clean_to)?;
    rename_rows_with_prefix(conn, container_id, &clean_from, &clean_to)?;
    Ok(DrivePathResult { path: clean_to })
}

fn copy_core(
    conn: &Connection,
    drive_root: &Path,
    container_id: &str,
    from: &str,
    to: &str,
) -> Result<DrivePathResult, String> {
    let clean_from = sanitize_drive_path(from)?;
    let clean_to = sanitize_drive_path(to)?;
    let container_root = container_dir(drive_root, container_id);
    let abs_from = confine_to_container(&container_root, &clean_from)?;
    let meta = fs::symlink_metadata(&abs_from).map_err(|e| format!("No such drive path \"{}\": {}", clean_from, e))?;

    if meta.is_dir() {
        // Stack-based walk (mirrors app_bundle.rs::read_bundle_at) so a copy
        // of a container with 32 levels of nesting doesn't recurse the stack.
        let mut stack: Vec<String> = vec![String::new()]; // relative-to-from suffixes
        while let Some(suffix) = stack.pop() {
            let src_rel = if suffix.is_empty() {
                clean_from.clone()
            } else {
                format!("{}/{}", clean_from, suffix)
            };
            let src_abs = confine_to_container(&container_root, &src_rel)?;
            let dst_rel = if suffix.is_empty() {
                clean_to.clone()
            } else {
                format!("{}/{}", clean_to, suffix)
            };
            let entries = fs::read_dir(&src_abs).map_err(|e| format!("Failed to list {}: {}", src_abs.display(), e))?;
            for entry in entries.flatten() {
                let name = match entry.file_name().into_string() {
                    Ok(n) => n,
                    Err(_) => continue, // non-UTF-8 name can't be a drive key
                };
                let child_suffix = if suffix.is_empty() { name.clone() } else { format!("{}/{}", suffix, name) };
                let child_src_rel = format!("{}/{}", src_rel, name);
                let ft = match entry.file_type() {
                    Ok(t) => t,
                    Err(_) => continue,
                };
                if ft.is_dir() {
                    let child_dst_rel = format!("{}/{}", dst_rel, name);
                    mkdir_core(conn, drive_root, container_id, &child_dst_rel)?;
                    stack.push(child_suffix);
                } else if ft.is_file() {
                    let child_dst_rel = format!("{}/{}", dst_rel, name);
                    let child_src_abs = confine_to_container(&container_root, &child_src_rel)?;
                    let bytes = fs::read(&child_src_abs)
                        .map_err(|e| format!("Failed to read \"{}\": {}", child_src_rel, e))?;
                    let mime = select_one(conn, container_id, &child_src_rel)?.and_then(|r| r.mime);
                    write_file_core(conn, drive_root, container_id, &child_dst_rel, &bytes, mime.as_deref())?;
                }
            }
        }
        Ok(DrivePathResult { path: clean_to })
    } else {
        let bytes = fs::read(&abs_from).map_err(|e| format!("Failed to read \"{}\": {}", clean_from, e))?;
        let mime = select_one(conn, container_id, &clean_from)?.and_then(|r| r.mime);
        write_file_core(conn, drive_root, container_id, &clean_to, &bytes, mime.as_deref())?;
        Ok(DrivePathResult { path: clean_to })
    }
}

fn remove_core(
    conn: &Connection,
    drive_root: &Path,
    container_id: &str,
    path: &str,
    permanent: bool,
) -> Result<DriveRemovedResult, String> {
    let clean = sanitize_drive_path(path)?;
    let container_root = container_dir(drive_root, container_id);
    let abs = confine_to_container(&container_root, &clean)?;
    if !abs.exists() {
        return Ok(DriveRemovedResult { removed: 0 });
    }

    let rows = select_active_rows(conn, container_id)?;
    let affected: Vec<&FileRow> = rows
        .iter()
        .filter(|r| r.path == clean || r.path.starts_with(&format!("{}/", clean)))
        .collect();
    let removed = affected.len().max(1) as i64;

    if permanent {
        if abs.is_dir() {
            fs::remove_dir_all(&abs).map_err(|e| format!("Failed to delete \"{}\": {}", clean, e))?;
        } else {
            fs::remove_file(&abs).map_err(|e| format!("Failed to delete \"{}\": {}", clean, e))?;
        }
        conn.execute(
            "DELETE FROM drive_files WHERE app_id = ?1 AND (path = ?2 OR path LIKE ?3)",
            params![container_id, clean, format!("{}/%", clean)],
        )
        .map_err(|e| format!("SQL error: {}", e))?;
    } else {
        let now = now_ms();
        let trash_target = trash_root_dir(drive_root).join(container_id).join(now.to_string());
        fs::create_dir_all(&trash_target).map_err(|e| format!("Failed to create {}: {}", trash_target.display(), e))?;
        let trash_dest = trash_target.join(file_name_of(&clean));
        fs::rename(&abs, &trash_dest).map_err(|e| format!("Failed to move \"{}\" to trash: {}", clean, e))?;
        conn.execute(
            "UPDATE drive_files SET deleted_at = ?1
             WHERE app_id = ?2 AND deleted_at IS NULL AND (path = ?3 OR path LIKE ?4)",
            params![now, container_id, clean, format!("{}/%", clean)],
        )
        .map_err(|e| format!("SQL error: {}", e))?;
    }

    Ok(DriveRemovedResult { removed })
}

fn usage_core(conn: &Connection, container_id: &str) -> Result<DriveUsageResult, String> {
    let bytes = container_usage_bytes(conn, container_id)?;
    let files: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM drive_files WHERE app_id = ?1 AND deleted_at IS NULL AND kind = 'file'",
            params![container_id],
            |r| r.get(0),
        )
        .map_err(|e| format!("SQL error: {}", e))?;
    Ok(DriveUsageResult {
        bytes,
        files,
        // No quota: Drive is bounded by the user's disk, not by us.
        quota_bytes: None,
    })
}

// ── Tauri commands ────────────────────────────────────────────────────────────

#[tauri::command]
pub async fn drive_list(
    app: tauri::AppHandle,
    state: tauri::State<'_, crate::db::DbState>,
    container_id: String,
    path: Option<String>,
) -> Result<Vec<DriveEntry>, String> {
    let clean_id = sanitize_container_id(&container_id)?;
    let clean_path = sanitize_drive_path_allow_root(path.as_deref())?;
    crate::db::with_db(app, state.0.clone(), move |conn, _| list_core(conn, &clean_id, &clean_path)).await
}

#[tauri::command]
pub async fn drive_stat(
    app: tauri::AppHandle,
    state: tauri::State<'_, crate::db::DbState>,
    container_id: String,
    path: String,
) -> Result<Option<DriveEntry>, String> {
    let clean_id = sanitize_container_id(&container_id)?;
    let clean_path = sanitize_drive_path(&path)?;
    crate::db::with_db(app, state.0.clone(), move |conn, _| stat_core(conn, &clean_id, &clean_path)).await
}

#[tauri::command]
pub async fn drive_read_file(
    app: tauri::AppHandle,
    container_id: String,
    path: String,
    binary: Option<bool>,
) -> Result<String, String> {
    // File read on the blocking pool (check-async-blocking: the v1.9.14 class).
    tauri::async_runtime::spawn_blocking(move || {
        let clean_id = sanitize_container_id(&container_id)?;
        let clean_path = sanitize_drive_path(&path)?;
        let root = drive_root_dir(&app)?;
        let container_root = container_dir(&root, &clean_id);
        read_file_core(&container_root, &clean_path, binary.unwrap_or(false))
    })
    .await
    .map_err(|e| format!("drive_read_file task failed: {}", e))?
}

#[tauri::command]
pub async fn drive_write_file(
    app: tauri::AppHandle,
    state: tauri::State<'_, crate::db::DbState>,
    container_id: String,
    path: String,
    contents: String,
    binary: Option<bool>,
    mime: Option<String>,
) -> Result<DriveWriteResult, String> {
    let clean_id = sanitize_container_id(&container_id)?;
    let bytes = if binary.unwrap_or(false) {
        base64::engine::general_purpose::STANDARD
            .decode(&contents)
            .map_err(|e| format!("Corrupt base64 for \"{}\": {}", path, e))?
    } else {
        contents.into_bytes()
    };
    crate::db::with_db(app, state.0.clone(), move |conn, app| {
        let root = drive_root_dir(app)?;
        write_file_core(conn, &root, &clean_id, &path, &bytes, mime.as_deref())
    })
    .await
}

#[tauri::command]
pub async fn drive_mkdir(
    app: tauri::AppHandle,
    state: tauri::State<'_, crate::db::DbState>,
    container_id: String,
    path: String,
) -> Result<DrivePathResult, String> {
    let clean_id = sanitize_container_id(&container_id)?;
    crate::db::with_db(app, state.0.clone(), move |conn, app| {
        let root = drive_root_dir(app)?;
        mkdir_core(conn, &root, &clean_id, &path)
    })
    .await
}

#[tauri::command]
pub async fn drive_move(
    app: tauri::AppHandle,
    state: tauri::State<'_, crate::db::DbState>,
    container_id: String,
    from: String,
    to: String,
) -> Result<DrivePathResult, String> {
    let clean_id = sanitize_container_id(&container_id)?;
    crate::db::with_db(app, state.0.clone(), move |conn, app| {
        let root = drive_root_dir(app)?;
        move_core(conn, &root, &clean_id, &from, &to)
    })
    .await
}

#[tauri::command]
pub async fn drive_copy(
    app: tauri::AppHandle,
    state: tauri::State<'_, crate::db::DbState>,
    container_id: String,
    from: String,
    to: String,
) -> Result<DrivePathResult, String> {
    let clean_id = sanitize_container_id(&container_id)?;
    crate::db::with_db(app, state.0.clone(), move |conn, app| {
        let root = drive_root_dir(app)?;
        copy_core(conn, &root, &clean_id, &from, &to)
    })
    .await
}

#[tauri::command]
pub async fn drive_remove(
    app: tauri::AppHandle,
    state: tauri::State<'_, crate::db::DbState>,
    container_id: String,
    path: String,
    permanent: Option<bool>,
) -> Result<DriveRemovedResult, String> {
    let clean_id = sanitize_container_id(&container_id)?;
    crate::db::with_db(app, state.0.clone(), move |conn, app| {
        let root = drive_root_dir(app)?;
        remove_core(conn, &root, &clean_id, &path, permanent.unwrap_or(false))
    })
    .await
}

#[tauri::command]
pub async fn drive_usage(
    app: tauri::AppHandle,
    state: tauri::State<'_, crate::db::DbState>,
    container_id: String,
) -> Result<DriveUsageResult, String> {
    let clean_id = sanitize_container_id(&container_id)?;
    crate::db::with_db(app, state.0.clone(), move |conn, _| usage_core(conn, &clean_id)).await
}

/// Copy one file OUT of its drive container to an arbitrary absolute path on
/// the user's real disk. `destAbsolutePath` is NOT re-confined here — per
/// docs/drive-design.md §4 this needs the `fileAccess` capability, and that
/// capability's own root-confinement (the `files` namespace's picked-root
/// model) is the layer responsible for proving the destination is somewhere
/// the user actually granted. This command trusts its caller the same way
/// app_bundle.rs trusts an already-authorized bundle path.
#[tauri::command]
pub async fn drive_export_to(
    app: tauri::AppHandle,
    container_id: String,
    path: String,
    dest_absolute_path: String,
) -> Result<DriveBytesResult, String> {
    // Read + write of arbitrary-size files: blocking pool (check-async-blocking).
    tauri::async_runtime::spawn_blocking(move || {
        let clean_id = sanitize_container_id(&container_id)?;
        let clean_path = sanitize_drive_path(&path)?;
        let root = drive_root_dir(&app)?;
        let container_root = container_dir(&root, &clean_id);
        let abs = confine_to_container(&container_root, &clean_path)?;
        let bytes = fs::read(&abs).map_err(|e| format!("Failed to read \"{}\": {}", clean_path, e))?;
        let dest = PathBuf::from(&dest_absolute_path);
        if let Some(parent) = dest.parent() {
            fs::create_dir_all(parent).map_err(|e| format!("Failed to create {}: {}", parent.display(), e))?;
        }
        fs::write(&dest, &bytes).map_err(|e| format!("Failed to write {}: {}", dest.display(), e))?;
        Ok(DriveBytesResult { bytes: bytes.len() as i64 })
    })
    .await
    .map_err(|e| format!("drive_export_to task failed: {}", e))?
}

/// Copy one file INTO a drive container from an arbitrary absolute path.
/// `srcAbsolutePath` is expected (per docs/drive-design.md §4) to already be
/// inside a root the user picked — the same trust boundary as
/// `drive_export_to`, mirrored.
#[tauri::command]
pub async fn drive_import_from(
    app: tauri::AppHandle,
    state: tauri::State<'_, crate::db::DbState>,
    container_id: String,
    src_absolute_path: String,
    path: String,
) -> Result<DriveWriteResult, String> {
    let clean_id = sanitize_container_id(&container_id)?;
    // The source read runs on the blocking pool but OUTSIDE the db funnel:
    // `fs::read` inside a with_db closure held the single global content-db
    // mutex for the whole read, so a multi-GB import stalled every other db
    // user — including main-thread sync commands such as pty_write. Read
    // first, then take the lock only for the short write_file_core step — the
    // same shape drive_backup_run uses (check-async-blocking).
    let db = state.0.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let bytes = fs::read(&src_absolute_path)
            .map_err(|e| format!("Failed to read {}: {}", src_absolute_path, e))?;
        let root = drive_root_dir(&app)?;
        crate::db::with_db_sync(&db, &app, |conn| {
            write_file_core(conn, &root, &clean_id, &path, &bytes, None)
        })
    })
    .await
    .map_err(|e| format!("drive_import_from task failed: {}", e))?
}

// ---------------------------------------------------------------------------
// Tests — path safety, per-app isolation, soft delete, sha256/size, quotas.
// All run against a plain in-memory Connection (crate::db::init_schema
// creates the real drive_files table) and a temp directory, so no AppHandle
// is needed — the same pattern as app_bundle.rs/app_db.rs's own test modules.
// ---------------------------------------------------------------------------
#[cfg(test)]
mod drive_tests {
    use super::*;
    use std::sync::atomic::{AtomicU64, Ordering};

    fn test_conn() -> Connection {
        let conn = Connection::open_in_memory().expect("open in-memory db");
        crate::db::init_schema(&conn).expect("create schema");
        conn
    }

    fn temp_drive_root() -> PathBuf {
        static COUNTER: AtomicU64 = AtomicU64::new(0);
        let n = COUNTER.fetch_add(1, Ordering::SeqCst);
        let dir = std::env::temp_dir().join(format!("chatoss-drive-test-{}-{}", std::process::id(), n));
        fs::create_dir_all(&dir).expect("create temp drive root");
        dir
    }

    // ── sanitize_drive_path: traversal, absolute, empty segments, backslash ──

    #[test]
    fn sanitize_drive_path_rejects_traversal_and_absolute_paths() {
        assert_eq!(sanitize_drive_path("notes.txt").unwrap(), "notes.txt");
        assert_eq!(sanitize_drive_path("reports/q1.csv").unwrap(), "reports/q1.csv");
        assert!(sanitize_drive_path("../escape.txt").is_err());
        assert!(sanitize_drive_path("a/../../b").is_err());
        assert!(sanitize_drive_path("/etc/passwd").is_err());
        assert!(sanitize_drive_path("").is_err());
        assert!(sanitize_drive_path("a//b").is_err(), "empty segment must be rejected");
        assert!(sanitize_drive_path("./notes.txt").is_err());
    }

    // 🔴 The Windows boundary app_bundle.rs already fixed once: a Windows
    // `Path` walk hands relative keys back with backslashes, and REJECTING
    // that spelling (instead of normalising it) is what broke publishing any
    // app with a subfolder on Windows only — no Mac-only test run ever saw it.
    #[test]
    fn sanitize_drive_path_normalizes_windows_style_separators() {
        assert_eq!(sanitize_drive_path("reports\\q1.csv").unwrap(), "reports/q1.csv");
        assert_eq!(sanitize_drive_path("a\\b\\c.txt").unwrap(), "a/b/c.txt");
        assert_eq!(sanitize_drive_path("a\\b/c.txt").unwrap(), "a/b/c.txt");
        assert!(sanitize_drive_path("..\\escape.txt").is_err());
        assert!(sanitize_drive_path("a\\..\\..\\b").is_err());
        assert!(sanitize_drive_path("\\etc\\passwd").is_err());
        assert!(sanitize_drive_path("C:\\Windows\\system32").is_err());
        assert!(sanitize_drive_path("C:/Windows").is_err());
    }

    #[test]
    fn sanitize_drive_path_enforces_length_and_depth_limits() {
        let long = "a".repeat(MAX_PATH_LEN + 1);
        let err = sanitize_drive_path(&long).unwrap_err();
        assert!(err.contains(&MAX_PATH_LEN.to_string()), "names the limit: {}", err);

        let deep = (0..MAX_DEPTH + 1).map(|i| format!("d{}", i)).collect::<Vec<_>>().join("/");
        let err = sanitize_drive_path(&deep).unwrap_err();
        assert!(err.contains(&MAX_DEPTH.to_string()), "names the depth limit: {}", err);

        // At the limits, both succeed.
        let ok_depth = (0..MAX_DEPTH).map(|i| format!("d{}", i)).collect::<Vec<_>>().join("/");
        assert!(sanitize_drive_path(&ok_depth).is_ok());
    }

    #[test]
    fn sanitize_container_id_rejects_traversal_and_accepts_shared() {
        assert_eq!(sanitize_container_id("com.chatoss.notes").unwrap(), "com.chatoss.notes");
        assert_eq!(sanitize_container_id(SHARED_CONTAINER).unwrap(), "_shared");
        assert!(sanitize_container_id("").is_err());
        assert!(sanitize_container_id("..").is_err());
        assert!(sanitize_container_id("../../Library").is_err());
        assert!(sanitize_container_id("a/b").is_err());
        assert!(sanitize_container_id("a\\b").is_err());
        assert!(sanitize_container_id(&"x".repeat(MAX_CONTAINER_ID_LEN + 1)).is_err());
    }

    // ── confine_to_container: the independent second gate ───────────────────

    #[test]
    fn there_are_no_size_or_count_quotas() {
        // 🔴 Drive is the user's own disk, so a per-file / per-container /
        // per-directory cap could only ever refuse a write the disk would have
        // taken. This test exists so a future "let's add a sane default limit"
        // change has to delete it deliberately.
        let conn = test_conn();
        let root = temp_drive_root();
        // A file far past the old 100 MB per-file cap.
        let big = vec![7u8; 120 * 1024 * 1024];
        let res = write_file_core(&conn, &root, "com.example.app", "big.bin", &big, None)
            .expect("a 120 MB write must succeed — there is no per-file cap");
        assert_eq!(res.size, big.len() as i64);
        // More entries in one directory than the old 4096 cap allowed.
        for i in 0..4200 {
            write_file_core(&conn, &root, "com.example.app", &format!("many/f{}.txt", i), b"x", None)
                .expect("a directory must not have an entry cap");
        }
        // usage() reports no quota at all.
        let usage = usage_core(&conn, "com.example.app").unwrap();
        assert!(usage.quota_bytes.is_none(), "usage must not advertise a quota");
    }

    #[test]
    fn confine_to_container_keeps_a_clean_path_inside_the_root() {
        let root = temp_drive_root();
        let resolved = confine_to_container(&root, "a/b/c.txt").unwrap();
        // 🔴 Compare against the SIMPLIFIED canonical root, exactly as
        // confine_to_container does. On Windows fs::canonicalize returns a UNC
        // extended path (\\?\C:\...) while dunce::simplified strips it back to
        // C:\... — so a raw canonicalize here fails a prefix check that the
        // production code passes. The confinement gate is correct; this
        // assertion was comparing two different spellings of the same root.
        let canon_root = dunce::simplified(&fs::canonicalize(&root).unwrap()).to_path_buf();
        assert!(
            resolved.starts_with(&canon_root),
            "resolved {} must sit under {}",
            resolved.display(),
            canon_root.display()
        );
        assert!(resolved.ends_with("a/b/c.txt") || resolved.to_string_lossy().replace('\\', "/").ends_with("a/b/c.txt"));
    }

    #[test]
    fn confine_to_container_rejects_a_component_that_slipped_past_sanitize() {
        let root = temp_drive_root();
        // Simulate a hypothetical sanitizer bug: a raw ".." reaching this gate
        // directly must still be refused here, independently.
        assert!(confine_to_container(&root, "../escape").is_err());
        assert!(confine_to_container(&root, "a/../b").is_err());
    }

    // ── per-app isolation ─────────────────────────────────────────────────

    #[test]
    fn per_app_isolation_app_a_cannot_reach_app_bs_container() {
        let conn = test_conn();
        let root = temp_drive_root();
        write_file_core(&conn, &root, "com.example.a", "secret.txt", b"only A's", None).expect("write for A");

        // B's list() of its own root sees nothing of A's.
        let b_listing = list_core(&conn, "com.example.b", "").expect("list B");
        assert!(b_listing.is_empty(), "B's container starts empty");

        // B's stat() on the SAME relative path resolves to A's row only via
        // A's own (app_id, path) key — B's query is scoped to its own app_id.
        let b_stat = stat_core(&conn, "com.example.b", "secret.txt").expect("stat B");
        assert!(b_stat.is_none(), "B cannot see A's file through the metadata index");

        // And physically: B's container directory never received A's bytes.
        let b_container = container_dir(&root, "com.example.b");
        assert!(!b_container.join("secret.txt").exists(), "B's directory on disk has no such file");
    }

    // ── sha256 / size recorded ────────────────────────────────────────────

    #[test]
    fn write_records_sha256_and_size() {
        let conn = test_conn();
        let root = temp_drive_root();
        let result = write_file_core(&conn, &root, "com.example.app", "hello.txt", b"hello world", Some("text/plain")).unwrap();
        assert_eq!(result.size, 11);
        assert_eq!(result.sha256, sha256_hex(b"hello world"));

        let stat = stat_core(&conn, "com.example.app", "hello.txt").unwrap().expect("row exists");
        assert_eq!(stat.size, 11);
        assert_eq!(stat.kind, "file");
        assert_eq!(stat.mime.as_deref(), Some("text/plain"));

        let on_disk = fs::read(container_dir(&root, "com.example.app").join("hello.txt")).unwrap();
        assert_eq!(on_disk, b"hello world");
    }

    #[test]
    fn write_populates_ancestor_dir_rows_for_listing() {
        let conn = test_conn();
        let root = temp_drive_root();
        write_file_core(&conn, &root, "com.example.app", "reports/q1/summary.csv", b"a,b,c", None).unwrap();
        let root_listing = list_core(&conn, "com.example.app", "").unwrap();
        assert_eq!(root_listing.len(), 1);
        assert_eq!(root_listing[0].name, "reports");
        assert_eq!(root_listing[0].kind, "dir");

        let nested_listing = list_core(&conn, "com.example.app", "reports").unwrap();
        assert_eq!(nested_listing[0].name, "q1");
    }

    // ── soft delete: tombstone + .trash file ────────────────────────────────

    #[test]
    fn soft_delete_produces_a_tombstone_and_a_trash_file() {
        let conn = test_conn();
        let root = temp_drive_root();
        write_file_core(&conn, &root, "com.example.app", "note.txt", b"keep me", None).unwrap();

        let result = remove_core(&conn, &root, "com.example.app", "note.txt", false).unwrap();
        assert_eq!(result.removed, 1);

        // The row is a TOMBSTONE, not gone: deleted_at is set, but the row
        // survives (select_one filters deleted_at IS NULL, so it must now be
        // invisible there, while a raw query still finds it).
        assert!(stat_core(&conn, "com.example.app", "note.txt").unwrap().is_none(), "soft-deleted file is hidden from stat()");
        let deleted_at: Option<i64> = conn
            .query_row(
                "SELECT deleted_at FROM drive_files WHERE id = 'com.example.app:note.txt'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert!(deleted_at.is_some(), "deleted_at must be set — a tombstone, not a DELETE");

        // The original location is empty…
        assert!(!container_dir(&root, "com.example.app").join("note.txt").exists());
        // …and the bytes moved into .trash/<appId>/…, not vanished.
        let trash_app_dir = trash_root_dir(&root).join("com.example.app");
        let found = fs::read_dir(&trash_app_dir)
            .unwrap()
            .flatten()
            .flat_map(|bucket| fs::read_dir(bucket.path()).unwrap().flatten())
            .any(|f| f.file_name() == "note.txt" && fs::read(f.path()).unwrap() == b"keep me");
        assert!(found, "the trashed file must exist under .trash/<appId>/… with its original bytes");
    }

    #[test]
    fn permanent_remove_deletes_the_row_and_the_file_with_no_trash() {
        let conn = test_conn();
        let root = temp_drive_root();
        write_file_core(&conn, &root, "com.example.app", "gone.txt", b"bye", None).unwrap();
        let result = remove_core(&conn, &root, "com.example.app", "gone.txt", true).unwrap();
        assert_eq!(result.removed, 1);
        let row_count: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM drive_files WHERE id = 'com.example.app:gone.txt'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(row_count, 0, "a permanent purge removes the row entirely, no tombstone");
        assert!(!container_dir(&root, "com.example.app").join("gone.txt").exists());
        let trash_app_dir = trash_root_dir(&root).join("com.example.app");
        assert!(!trash_app_dir.exists(), "a permanent purge must not leave a trash copy");
    }

    #[test]
    fn removing_a_missing_path_is_a_no_op_not_an_error() {
        let conn = test_conn();
        let root = temp_drive_root();
        let result = remove_core(&conn, &root, "com.example.app", "never-existed.txt", false).unwrap();
        assert_eq!(result.removed, 0);
    }

    // ── quota refusal names the limit ──────────────────────────────────────




    // ── move / copy round-trip the metadata + bytes together ────────────────

    #[test]
    fn move_updates_both_the_file_and_its_row() {
        let conn = test_conn();
        let root = temp_drive_root();
        write_file_core(&conn, &root, "com.example.app", "a.txt", b"payload", None).unwrap();
        let result = move_core(&conn, &root, "com.example.app", "a.txt", "b/a.txt").unwrap();
        assert_eq!(result.path, "b/a.txt");
        assert!(!container_dir(&root, "com.example.app").join("a.txt").exists());
        assert!(container_dir(&root, "com.example.app").join("b").join("a.txt").exists());
        assert!(stat_core(&conn, "com.example.app", "a.txt").unwrap().is_none());
        let moved = stat_core(&conn, "com.example.app", "b/a.txt").unwrap().expect("row followed the move");
        assert_eq!(moved.size, 7);
    }

    #[test]
    fn copy_duplicates_bytes_and_creates_a_new_row() {
        let conn = test_conn();
        let root = temp_drive_root();
        write_file_core(&conn, &root, "com.example.app", "a.txt", b"payload", None).unwrap();
        copy_core(&conn, &root, "com.example.app", "a.txt", "copy.txt").unwrap();
        assert!(container_dir(&root, "com.example.app").join("a.txt").exists(), "the source survives a copy");
        assert!(container_dir(&root, "com.example.app").join("copy.txt").exists());
        let original = stat_core(&conn, "com.example.app", "a.txt").unwrap().unwrap();
        let copy = stat_core(&conn, "com.example.app", "copy.txt").unwrap().unwrap();
        assert_eq!(original.size, copy.size);
    }

    #[test]
    fn usage_reports_bytes_and_files_and_no_quota() {
        let conn = test_conn();
        let root = temp_drive_root();
        write_file_core(&conn, &root, "com.example.app", "a.txt", b"12345", None).unwrap();
        write_file_core(&conn, &root, "com.example.app", "b.txt", b"1234567890", None).unwrap();
        let usage = usage_core(&conn, "com.example.app").unwrap();
        assert_eq!(usage.bytes, 15);
        assert_eq!(usage.files, 2);
        assert!(usage.quota_bytes.is_none(), "there is no quota to report");
    }
}
