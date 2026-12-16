// ---------------------------------------------------------------------------
// SQLite content store — the durable authority for ALL conversation content
// (Chat conversations + folders, Kanban boards + project folders, Kanban chats,
// Code chats). Replaces the JSON-file-backup + localStorage model, which had two
// scaling walls: every save rewrote the ENTIRE store (freezes at ~1GB), and
// localStorage has a hard ~5MB WebKit quota past which writes silently fail
// (the repeated 2026-07-02 data-loss bug).
//
// Design:
//   • One `items` table keyed (domain, id). Each row stores the full item JSON
//     in `data` plus a derived `meta` column — the item MINUS its heavy
//     `messages` array, PLUS a `messageCount`. `db_list` reads only `meta`, so
//     the sidebar loads without touching megabytes of transcript. The `meta`
//     column sits BEFORE `data` on purpose: SQLite reads row columns in order,
//     so fetching `meta` never walks `data`'s overflow pages.
//   • Writes are per-row upserts — saving a streamed token re-writes one
//     conversation, never the whole store.
//   • `db_patch_meta` merges sidebar-level edits (rename, pin, folder move)
//     into a row WITHOUT touching `messages` — that's what makes editing an
//     unloaded (lazily stubbed) conversation safe on the JS side.
//   • The `kv` table holds the one-time-migration flag (`content_migrated`).
//     The flag living IN the db is deliberate: deleting a corrupt db re-arms
//     the migration, which re-imports the frozen pre-sqlite JSON backups.
//
// The db file lives in Application Support (app_data_dir), which macOS never
// gates behind a TCC prompt — the Documents-permission prompt on launch is gone.
// ---------------------------------------------------------------------------

use rusqlite::{params, Connection};
use serde::Deserialize;
use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::AtomicBool;
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;
use tauri::Manager;

/// Lazily-opened connection, shared by every command. rusqlite's Connection is
/// Send (not Sync); the Mutex serializes all access, which is plenty — writes
/// are single-row upserts measured in microseconds.
///
/// 🔴 The Arc wrapper exists so async commands can run their DB work on the
/// BLOCKING pool (scripts/check-async-blocking.mjs enforces this — the
/// v1.9.14 launch-freeze class): the command clones the Arc out of Tauri's
/// `State` and moves it into the spawn_blocking closure. `DbState::default()`
/// construction sites are unchanged.
#[derive(Default)]
pub struct DbState(pub Arc<Mutex<Option<Connection>>>);

/// A clonable handle to the shared connection (the piece inside DbState).
pub type DbHandle = Arc<Mutex<Option<Connection>>>;

#[derive(Deserialize)]
pub struct BulkItem {
    pub id: String,
    pub data: String,
}

/// One message row for the incremental message-write path (db_upsert_messages).
/// `content` is the FULL message JSON (role/content/tool_calls/images/…).
#[derive(Deserialize, Clone)]
pub struct MessageRow {
    pub seq: i64,
    pub role: String,
    pub content: String,
}

/// The content-store domain holding installed .aip app records (shared with
/// app_db.rs / aip.rs / app_bundle.rs).
pub const EXTERNAL_APPS_DOMAIN: &str = "external_apps";
/// App-scoped private state (lib/scopedDataStore.ts) — oversized values are
/// offloaded to blobs/<sha256> with a `__chatoss_blob` pointer in the row.
const SCOPED_DATA_DOMAIN: &str = "scoped_data";
/// Kanban boards — card attachment image data URLs are offloaded to
/// blobs/<sha256> (a pointer object replaces the data URL in the card JSON) so
/// a board save never rewrites image bytes.
const KANBAN_BOARDS_DOMAIN: &str = "kanban_boards";

// ── Storage limits (RC-1) ────────────────────────────────────────────────────
// A single message larger than BLOB_THRESHOLD_BYTES is offloaded to
// blobs/<sha256> under the app data dir, leaving a pointer in the row — the
// 9.8MB-conversation freeze was one giant row re-serialized per token.
// The SAME threshold offloads oversized scoped_data values (Case 1) and kanban
// card attachment data URLs (Case 2).
pub const BLOB_THRESHOLD_BYTES: usize = 256 * 1024;
// Hard ceiling for ONE stored value: anything past it is truncated (and logged)
// rather than written whole — a runaway tool result must never grow a row
// without bound.
pub const MAX_STORED_VALUE_BYTES: usize = 32 * 1024 * 1024;
// The marker object stored in a message row's content column when the real
// payload lives in blobs/<sha256>.
const BLOB_POINTER_KEY: &str = "__chatoss_blob";

const SCHEMA: &str = "
CREATE TABLE IF NOT EXISTS items (
    domain     TEXT NOT NULL,
    id         TEXT NOT NULL,
    updated_at INTEGER NOT NULL DEFAULT 0,
    meta       TEXT NOT NULL,
    data       TEXT NOT NULL,
    PRIMARY KEY (domain, id)
);
CREATE TABLE IF NOT EXISTS kv (
    key   TEXT PRIMARY KEY,
    value TEXT NOT NULL
);
-- Messages split out of items.data (RC-1): one row per message, append-only
-- while streaming. `content` is the full message JSON, or a
-- {\"__chatoss_blob\":\"<sha256>\"} pointer when the payload was offloaded to
-- blobs/<sha256> under the app data dir. `domain` is part of the key because
-- conversation ids are only unique WITHIN a domain.
CREATE TABLE IF NOT EXISTS messages (
    domain          TEXT NOT NULL,
    conversation_id TEXT NOT NULL,
    seq             INTEGER NOT NULL,
    role            TEXT NOT NULL,
    content         TEXT NOT NULL,
    created_at      INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (domain, conversation_id, seq)
);
-- Persistent terminal (PTY) sessions — metadata + output history so a session
-- survives a full app restart (see pty.rs list/attach/kill commands). Output
-- chunks live in terminal_output (append-only, ordered by seq) so a chunk
-- append is a single-row INSERT, never a rewrite of the whole history.
CREATE TABLE IF NOT EXISTS terminal_sessions (
    id             TEXT PRIMARY KEY,
    command        TEXT NOT NULL,
    cwd            TEXT,
    app_id         TEXT,
    kind           TEXT NOT NULL,
    label          TEXT,
    created_at     INTEGER NOT NULL,
    last_active_at INTEGER NOT NULL,
    exit_code      INTEGER
);
CREATE TABLE IF NOT EXISTS terminal_output (
    session_id TEXT NOT NULL,
    seq        INTEGER NOT NULL,
    chunk      TEXT NOT NULL,
    PRIMARY KEY (session_id, seq)
);
-- Disk-backed terminal output (Case 3): one disk file per session
-- (blobs/terminal-<session-id>) holds the base64 history; this row tracks the
-- file's line (chunk) count + size so the cap check is O(1). The legacy
-- terminal_output chunk rows above are emptied by the boot migration and kept
-- only so the migration + a rollback read them.
CREATE TABLE IF NOT EXISTS terminal_output_files (
    session_id TEXT PRIMARY KEY,
    lines      INTEGER NOT NULL DEFAULT 0,
    size       INTEGER NOT NULL DEFAULT 0
);
-- Always-on webview error capture (postmortem card 1): every uncaught error /
-- unhandled rejection the webview sees, persisted so any agent can query it
-- (GET /debug/errors on the launch server, `chatoss debug errors`, the
-- Settings → Diagnostics pane, and the diagnose_terminal tool). Ring-buffered
-- to ~500 rows by debug_error_insert so a runaway error loop cannot grow the
-- db without bound.
CREATE TABLE IF NOT EXISTS debug_errors (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    message     TEXT NOT NULL,
    stack       TEXT,
    source      TEXT,
    app_version TEXT,
    created_at  INTEGER NOT NULL
);
-- Kill attribution for PTY sessions (postmortem card 5): WHO killed the
-- session, WHY, and when. One row per session (the LAST kill wins — a session
-- can only be killed once). Written by every kill site in pty.rs; read by
-- terminal_session_stats and the sessions list. Deleted with the session.
CREATE TABLE IF NOT EXISTS terminal_kills (
    session_id TEXT PRIMARY KEY,
    reason     TEXT NOT NULL,
    caller     TEXT,
    at_ms      INTEGER NOT NULL
);
-- ChatOSS Drive (docs/drive-design.md): the metadata index for the on-disk
-- drive/<appId>/… tree. Files on disk are the payload; this table is what
-- makes backup, search, quota and change notification possible without
-- walking the tree on every call — see drive.rs.
--   id     — '<appId>:<path>', stable so a re-write updates the SAME row
--            in place instead of leaving the old one behind.
--   app_id — container owner; '_shared' for the cross-app shared space.
--   path   — forward-slash, relative to the container root (never OS-native).
-- The backup_* columns have NO cloud code behind them yet — they are the
-- shape a future sync worker drains as `SELECT … WHERE backup_state =
-- 'queued' ORDER BY updated_at`, so shipping backup later needs a worker,
-- not a storage migration. `deleted_at` is a TOMBSTONE (not a DELETE): the
-- row survives a soft delete so a remote sync can tell \"deleted\" apart from
-- \"never backed up\" instead of resurrecting it.
CREATE TABLE IF NOT EXISTS drive_files (
    id               TEXT PRIMARY KEY,
    app_id           TEXT NOT NULL,
    path             TEXT NOT NULL,
    kind             TEXT NOT NULL,
    size             INTEGER NOT NULL,
    sha256           TEXT,
    mime             TEXT,
    created_at       INTEGER NOT NULL,
    updated_at       INTEGER NOT NULL,
    deleted_at       INTEGER,
    backup_state     TEXT NOT NULL DEFAULT 'local',
    backup_synced_at INTEGER,
    backup_sha256    TEXT,
    backup_error     TEXT,
    remote_id        TEXT
);
CREATE INDEX IF NOT EXISTS drive_files_app_path ON drive_files (app_id, path);
CREATE INDEX IF NOT EXISTS drive_files_backup   ON drive_files (backup_state, updated_at);
";

pub fn init_schema(conn: &Connection) -> Result<(), String> {
    // WAL keeps readers and the writer from blocking each other and survives a
    // crash mid-write; synchronous=NORMAL is the standard WAL pairing (durable
    // except sudden power loss, and never corrupts).
    conn.pragma_update(None, "journal_mode", "WAL")
        .map_err(|e| format!("Failed to enable WAL: {}", e))?;
    conn.pragma_update(None, "synchronous", "NORMAL")
        .map_err(|e| format!("Failed to set synchronous: {}", e))?;
    conn.busy_timeout(Duration::from_millis(5000))
        .map_err(|e| format!("Failed to set busy timeout: {}", e))?;
    conn.execute_batch(SCHEMA)
        .map_err(|e| format!("Failed to create schema: {}", e))?;
    Ok(())
}

/// Checkpoint the WAL back into the main db file (RC-4). TRUNCATE zeroes the
/// -wal file instead of leaving it at its high-water mark — the 13.9MB
/// uncheckpointed WAL after a clean quit. Safe to call any time; returns the
/// (busy, log, checkpointed) frame counts.
pub fn checkpoint_wal(conn: &Connection) -> Result<(i64, i64, i64), String> {
    conn.query_row("PRAGMA wal_checkpoint(TRUNCATE)", [], |row| {
        Ok((row.get(0)?, row.get(1)?, row.get(2)?))
    })
    .map_err(|e| format!("Failed to checkpoint WAL: {}", e))
}

/// Set by checkpoint_and_close (the quit path). Once the connection is closed
/// for shutdown, with_db_sync REFUSES instead of lazily re-opening: a late
/// fire-and-forget call from the dying webview (record_debug_error on an
/// unload-time error, a PTY reader thread's exit record) used to re-open the
/// db, re-run every migration and re-create the -wal/-shm files right before
/// exit — undoing the RC-4 checkpoint the quit path had just done.
static CLOSED: AtomicBool = AtomicBool::new(false);

/// Whether the poisoned-lock recovery has been logged yet — once per process,
/// so a closure that panics repeatedly cannot flood the log.
static POISON_LOGGED: AtomicBool = AtomicBool::new(false);

/// Lock the shared connection slot, RECOVERING a poisoned mutex. A panic inside
/// any funnel closure poisons the Mutex, and std's default is to fail every
/// later lock() — which here surfaced as "Content database lock was poisoned"
/// on every db command for the rest of the session: persistence silently
/// stopped. The connection itself is still valid after a panic (a rusqlite
/// Transaction rolls back on drop, a Statement is finalized on drop), so take
/// the guard back and keep going.
fn lock_db(db: &DbHandle) -> MutexGuard<'_, Option<Connection>> {
    match db.lock() {
        Ok(guard) => guard,
        Err(poisoned) => {
            if !POISON_LOGGED.swap(true, std::sync::atomic::Ordering::SeqCst) {
                eprintln!(
                    "[chatoss] db: recovering a poisoned lock — a previous db closure panicked; the connection is still valid (rusqlite transactions roll back on drop)"
                );
            }
            // Clear the flag too, so the recovery sticks instead of re-running
            // on every later lock (a fresh panic re-poisons, and is handled the
            // same way).
            db.clear_poison();
            poisoned.into_inner()
        }
    }
}

/// lock_db plus the shutdown gate — the entry every funnel call (with_db_sync,
/// and through it with_db) passes. Checked UNDER the lock so it is ordered with
/// checkpoint_and_close's store: a caller that got the lock first finishes its
/// closure; any caller arriving after the close sees the flag.
fn lock_db_for_use(db: &DbHandle) -> Result<MutexGuard<'_, Option<Connection>>, String> {
    let guard = lock_db(db);
    if CLOSED.load(std::sync::atomic::Ordering::SeqCst) {
        return Err("Content database is closed for shutdown".into());
    }
    Ok(guard)
}

/// Checkpoint the WAL (TRUNCATE) and CLOSE the shared connection (RC-4 quit
/// fix). Closing is what actually removes the -wal/-shm files: SQLite
/// checkpoints and deletes them when the LAST connection closes, and
/// `handle.exit(0)` → `std::process::exit` never runs destructors — so the
/// quit path must close explicitly. A busy checkpoint (another reader holds
/// the WAL) is retried briefly; the close's own checkpoint is the backstop.
/// Returns the checkpoint frame counts, or (0,0,0) when the connection was
/// never opened (nothing to checkpoint).
pub fn checkpoint_and_close(state: &DbState) -> Result<(i64, i64, i64), String> {
    let mut guard = lock_db(&state.0);
    // Flag the shutdown UNDER the lock, before taking the connection, so every
    // with_db_sync that acquires the lock after this point refuses instead of
    // lazily re-opening (see CLOSED). Set even when the connection was never
    // opened: a late caller would otherwise open it — migrations, -wal, -shm
    // and all — right before exit.
    CLOSED.store(true, std::sync::atomic::Ordering::SeqCst);
    let Some(conn) = guard.take() else {
        return Ok((0, 0, 0));
    };
    let mut counts = checkpoint_wal(&conn)?;
    // A busy result (another connection/reader holds the WAL) — retry a few
    // times; the frontend's writes settle within milliseconds of the ack.
    for _ in 0..5 {
        if counts.0 == 0 {
            break;
        }
        std::thread::sleep(Duration::from_millis(50));
        counts = checkpoint_wal(&conn)?;
    }
    // Drop the connection: the last-connection close checkpoints any remaining
    // frames and removes the -wal/-shm files.
    drop(conn);
    Ok(counts)
}

/// The app data dir's blobs/ folder (created on demand) — where oversized
/// payloads live: message content, scoped_data values, kanban attachment data
/// URLs (all content-addressed blobs/<sha256>), and per-session terminal output
/// logs (blobs/terminal-<session-id>).
/// The directory the content db and its blobs live in. Normally the platform
/// app-data dir. In `--self-test` mode it is the isolated root main.rs set up
/// (the parent of CHATOSS_DATA_DIR, mirroring the real `<app-data>/ChatOSS`
/// layout), so the release gate's db writes — terminal sessions, kill
/// attribution, the error-capture canary — never touch the user's chatoss.db,
/// its fresh db is migrated by THIS binary alone (never under a live, older
/// app), and its "zero captured errors" window cannot be polluted by errors the
/// user's running app records at the same time. Outside self-test mode the
/// env var is ignored here: a user who set CHATOSS_DATA_DIR for the CLI must
/// never find the APP looking for its conversations somewhere else.
fn data_root(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    if crate::self_test::self_test_enabled_cached() {
        if let Ok(dir) = std::env::var("CHATOSS_DATA_DIR") {
            if !dir.trim().is_empty() {
                let dir = PathBuf::from(dir);
                return Ok(dir.parent().map(Path::to_path_buf).unwrap_or(dir));
            }
        }
    }
    app.path()
        .app_data_dir()
        .map_err(|e| format!("Failed to resolve the Application Support directory: {}", e))
}

pub fn blobs_dir(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    let base = data_root(app)?;
    let dir = base.join("blobs");
    fs::create_dir_all(&dir).map_err(|e| format!("Failed to create {}: {}", dir.display(), e))?;
    Ok(dir)
}

fn open_db(app: &tauri::AppHandle) -> Result<Connection, String> {
    let base = data_root(app)?;
    fs::create_dir_all(&base).map_err(|e| format!("Failed to create {}: {}", base.display(), e))?;
    // 🔴 RC-5: the db runs in WAL mode — chatoss.db alone is NOT a consistent
    // copy (the newest pages live in chatoss.db-wal). NEVER copy chatoss.db by
    // itself: any copy path must take -wal and -shm too, or use the backup API
    // (db_backup → VACUUM INTO, one self-contained file).
    let path = base.join("chatoss.db");
    let conn =
        Connection::open(&path).map_err(|e| format!("Failed to open {}: {}", path.display(), e))?;
    init_schema(&conn)?;
    // RC-1 migration: move messages out of items.data into the messages table
    // (idempotent — a no-op once the flag is set, and re-runs safely after a
    // mid-migration crash because already-split rows are skipped).
    let blobs = base.join("blobs");
    fs::create_dir_all(&blobs).map_err(|e| format!("Failed to create {}: {}", blobs.display(), e))?;
    migrate_messages_split(&conn, &blobs)?;
    // RC-1 follow-up: offload oversized message rows the incremental streaming
    // path stored inline (the 9.6MB-message bug) — idempotent, flag-gated.
    migrate_messages_blob_offload(&conn, &blobs)?;
    // Cases 1–3: extend the blobs/ offload to scoped_data values, kanban card
    // attachments, and terminal-output history. Each is gated on its own kv
    // flag and idempotent, so a mid-migration crash converges on the next boot.
    migrate_scoped_data_offload(&conn, &blobs)?;
    migrate_kanban_attachments(&conn, &blobs)?;
    migrate_terminal_output_to_disk(&conn, &blobs)?;
    Ok(conn)
}

// Run `f` against the (lazily opened) shared connection — the SYNC core.
// Callers already on a plain thread (PTY reader threads, sync commands,
// spawn_blocking closures, the aip:// protocol handler) use this directly.
// Opening lazily — rather than in setup() — means a failure surfaces as a
// per-command error the frontend can react to, instead of aborting app
// startup. pub(crate) so the terminal session commands in pty.rs share this
// one connection.
pub(crate) fn with_db_sync<T>(
    db: &DbHandle,
    app: &tauri::AppHandle,
    f: impl FnOnce(&mut Connection) -> Result<T, String>,
) -> Result<T, String> {
    let mut guard = lock_db_for_use(db)?;
    if guard.is_none() {
        *guard = Some(open_db(app)?);
    }
    f(guard.as_mut().expect("connection just ensured"))
}

/// Run `f` against the (lazily opened) shared connection ON THE BLOCKING POOL.
///
/// 🔴 Every async command goes through here — a SQLite query is disk I/O, and
/// disk I/O on a tokio worker is the v1.9.14 launch-freeze class
/// (scripts/check-async-blocking.mjs fails the build on the raw shape). `f`
/// also receives the AppHandle so per-command path setup that touches the
/// filesystem (blobs_dir's mkdir) happens inside the closure too, not on the
/// worker.
pub(crate) async fn with_db<T: Send + 'static>(
    app: tauri::AppHandle,
    db: DbHandle,
    f: impl FnOnce(&mut Connection, &tauri::AppHandle) -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    tauri::async_runtime::spawn_blocking(move || {
        with_db_sync(&db, &app, |conn| f(conn, &app))
    })
    .await
    .map_err(|e| format!("db task failed: {}", e))?
}

/// Non-command read used by the aip:// protocol handler (same lazy-open path
/// as the db_* commands).
pub fn read_item(
    app: &tauri::AppHandle,
    state: &tauri::State<'_, DbState>,
    domain: &str,
    id: &str,
) -> Result<Option<String>, String> {
    let blobs = blobs_dir(app)?;
    with_db_sync(&state.0, app, |conn| get_item(conn, domain, id, Some(&blobs)))
}

// ── meta derivation ───────────────────────────────────────────────────────────

// Parse an item's JSON and derive what the row stores:
//   data       — the item, minus JS-side runtime flags (messagesLoaded/messageCount)
//                and minus the heavy `messages` array (it lives in the messages
//                table now — RC-1)
//   meta       — data minus the heavy `messages` array, plus messageCount
//   updated_at — item.updatedAt, falling back to createdAt, else 0
//   messages   — the extracted messages array (None when the item has none)
// Unparseable input (shouldn't happen — the frontend always sends JSON.stringify
// output) falls back to storing the raw string as both data and meta.
fn derive_row(raw: &str) -> (String, String, i64, Option<Vec<serde_json::Value>>) {
    let mut value: serde_json::Value = match serde_json::from_str(raw) {
        Ok(v) => v,
        Err(_) => return (raw.to_string(), raw.to_string(), 0, None),
    };
    let updated_at = value
        .get("updatedAt")
        .and_then(|x| x.as_i64())
        .or_else(|| value.get("createdAt").and_then(|x| x.as_i64()))
        .unwrap_or(0);
    let messages = value
        .get("messages")
        .and_then(|m| m.as_array())
        .cloned();
    let count = messages.as_ref().map(|m| m.len()).unwrap_or(0);
    if let Some(obj) = value.as_object_mut() {
        // Never persist the frontend's lazy-loading runtime flags, and never
        // persist the messages array in data — it lives in the messages table
        // (RC-1).
        obj.remove("messagesLoaded");
        obj.remove("messageCount");
        obj.remove("messages");
    }
    let data = value.to_string();
    let mut meta_value = value;
    if let Some(obj) = meta_value.as_object_mut() {
        obj.insert("messageCount".to_string(), (count as i64).into());
    }
    (data, meta_value.to_string(), updated_at, messages)
}

/// Overwrite a meta JSON's messageCount (used by the incremental message-write
/// path, whose item payload carries no messages array).
fn set_meta_message_count(meta: &str, count: i64) -> String {
    let mut value: serde_json::Value = match serde_json::from_str(meta) {
        Ok(v) => v,
        Err(_) => return meta.to_string(),
    };
    if let Some(obj) = value.as_object_mut() {
        obj.insert("messageCount".to_string(), count.into());
    }
    value.to_string()
}

// ── Blob offload (RC-1) ───────────────────────────────────────────────────────
// Any single message payload over BLOB_THRESHOLD_BYTES is written to
// blobs/<sha256> (content-addressed, so identical payloads share one file) and
// the row stores a pointer instead. Reads resolve the pointer transparently.

fn sha256_hex(bytes: &[u8]) -> String {
    use sha2::{Digest, Sha256};
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    let digest = hasher.finalize();
    digest.iter().map(|b| format!("{b:02x}")).collect()
}

fn write_blob(blobs: &Path, bytes: &[u8]) -> Result<String, String> {
    let sha = sha256_hex(bytes);
    let path = blobs.join(&sha);
    if !path.exists() {
        fs::write(&path, bytes).map_err(|e| format!("Failed to write blob {}: {}", path.display(), e))?;
    }
    Ok(sha)
}

fn read_blob(blobs: &Path, sha: &str) -> Result<Option<Vec<u8>>, String> {
    // The sha is hex from our own hasher — no traversal possible, but keep the
    // check anyway so a corrupt pointer can never escape the blobs dir.
    if !sha.chars().all(|c| c.is_ascii_hexdigit()) {
        return Ok(None);
    }
    let path = blobs.join(sha);
    match fs::read(&path) {
        Ok(bytes) => Ok(Some(bytes)),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(format!("Failed to read blob {}: {}", path.display(), e)),
    }
}

/// Prepare one message's stored content: offload past the blob threshold,
/// truncate past the hard ceiling (and log it). Returns the string to store.
fn guard_and_offload(content: &str, blobs: Option<&Path>) -> Result<String, String> {
    let mut stored = content.to_string();
    if stored.len() > MAX_STORED_VALUE_BYTES {
        eprintln!(
            "[chatoss] size guard: truncating a stored value of {} bytes to the {} byte ceiling",
            stored.len(),
            MAX_STORED_VALUE_BYTES
        );
        stored.truncate(MAX_STORED_VALUE_BYTES);
    }
    if stored.len() > BLOB_THRESHOLD_BYTES {
        if let Some(dir) = blobs {
            let sha = write_blob(dir, stored.as_bytes())?;
            return Ok(format!(r#"{{"{}":"{}"}}"#, BLOB_POINTER_KEY, sha));
        }
        // No blobs dir (unit tests) — store inline; the size guard still applies.
    }
    Ok(stored)
}

/// Resolve a stored message content back to the full message JSON: transparently
/// loads blob pointers, and tolerates a truncated (size-guarded) payload by
/// returning it as a raw-content message instead of failing the whole read.
fn resolve_content(stored: &str, blobs: Option<&Path>) -> String {
    let pointer: Option<String> = serde_json::from_str::<serde_json::Value>(stored)
        .ok()
        .and_then(|v| v.get(BLOB_POINTER_KEY).and_then(|s| s.as_str()).map(String::from));
    if let Some(sha) = pointer {
        if let Some(dir) = blobs {
            if let Ok(Some(bytes)) = read_blob(dir, &sha) {
                if let Ok(text) = String::from_utf8(bytes) {
                    return text;
                }
            }
        }
        // Blob missing/corrupt — return the pointer itself; the message is
        // unreadable but the conversation still loads.
        return stored.to_string();
    }
    stored.to_string()
}

/// Collect every blob sha referenced by a JSON string: the value itself may be
/// a `{"__chatoss_blob":"<sha>"}` pointer (message rows, scoped_data rows), or
/// pointers may be NESTED inside it (kanban attachment dataUrls). Walks the
/// parsed value recursively so one pass covers all three cases.
fn collect_blob_shas(json: &str, out: &mut HashSet<String>) {
    let Ok(value) = serde_json::from_str::<serde_json::Value>(json) else {
        return;
    };
    fn walk(value: &serde_json::Value, out: &mut HashSet<String>) {
        match value {
            serde_json::Value::Object(map) => {
                if let Some(sha) = map.get(BLOB_POINTER_KEY).and_then(|s| s.as_str()) {
                    out.insert(sha.to_string());
                }
                for v in map.values() {
                    walk(v, out);
                }
            }
            serde_json::Value::Array(arr) => {
                for v in arr {
                    walk(v, out);
                }
            }
            _ => {}
        }
    }
    walk(&value, out);
}

/// Delete blobs/<sha256> files no longer referenced by any row. Streaming
/// rewrites a growing message many times; each rewrite orphans the previous
/// blob (content-addressed, so every growth step is a new sha), and deleting
/// a conversation orphans its message blobs too. A sweep is what keeps blobs/
/// from accumulating gigabytes. Only hex-named files are considered — the
/// per-session terminal logs (blobs/terminal-<id>) are managed by the terminal
/// commands and never touched here. Returns the number of files deleted.
/// How long a scheduled-occurrence claim row is kept before it is swept. A claim
/// exists ONLY to stop a second window from firing the same occurrence, so it
/// stops being useful the moment that occurrence is comfortably in the past —
/// but it must outlive any clock skew or a machine that was asleep across the
/// window, hence a week rather than an hour.
pub const KV_CLAIM_RETAIN_MS: i64 = 7 * 24 * 60 * 60 * 1000;

/// Sweep stale `bg_ran::` scheduled-occurrence claims (see KV_CLAIM_RETAIN_MS).
///
/// 🔴 These rows were never deleted by anything. `useBackgroundTasks` writes one
/// per scheduled occurrence of every background task to claim it across windows
/// (`bg_ran::<record>::<task>::<occurrence>`), and unlike the sibling in-flight
/// spawn registry — which deletes its row on settle — nothing ever removed
/// these. A single hourly task therefore left ~8,760 rows a year, growing
/// without bound for the life of the install. They cannot be deleted on fire
/// (that is exactly the dedupe guard other windows read), so a TTL is the fix.
///
/// The prefix is matched with `substr`, NOT `LIKE`: `bg_ran::` contains `_`,
/// which is a LIKE single-character wildcard, so `LIKE 'bg_ran::%'` would also
/// match unrelated keys like `bgXran::…`. The stored value is the claim's epoch
/// ms as a string, so the age test casts it.
pub fn kv_purge_stale_claims(conn: &Connection, now_ms: i64) -> Result<usize, String> {
    const PREFIX: &str = "bg_ran::";
    let deleted = conn
        .execute(
            "DELETE FROM kv
             WHERE substr(key, 1, ?1) = ?2
               AND CAST(value AS INTEGER) > 0
               AND CAST(value AS INTEGER) < ?3",
            params![PREFIX.len() as i64, PREFIX, now_ms - KV_CLAIM_RETAIN_MS],
        )
        .map_err(|e| format!("Failed to purge stale claim flags: {}", e))?;
    Ok(deleted)
}

pub fn gc_blobs(conn: &Connection, blobs: &Path) -> Result<usize, String> {
    let mut referenced: HashSet<String> = HashSet::new();
    // Message rows: the content column is either the full JSON or a pointer.
    {
        let mut stmt = conn
            .prepare("SELECT content FROM messages WHERE content LIKE '%\"__chatoss_blob\"%'")
            .map_err(|e| format!("Failed to scan message pointers: {}", e))?;
        let rows = stmt
            .query_map([], |row| row.get::<_, String>(0))
            .map_err(|e| format!("Failed to read message pointers: {}", e))?;
        for row in rows {
            let content = row.map_err(|e| format!("Failed to read message row: {}", e))?;
            collect_blob_shas(&content, &mut referenced);
        }
    }
    // Item rows: scoped_data whole-value pointers + kanban attachment pointers.
    {
        let mut stmt = conn
            .prepare("SELECT data, meta FROM items WHERE data LIKE '%\"__chatoss_blob\"%' OR meta LIKE '%\"__chatoss_blob\"%'")
            .map_err(|e| format!("Failed to scan item pointers: {}", e))?;
        let rows = stmt
            .query_map([], |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)))
            .map_err(|e| format!("Failed to read item pointers: {}", e))?;
        for row in rows {
            let (data, meta) = row.map_err(|e| format!("Failed to read item row: {}", e))?;
            collect_blob_shas(&data, &mut referenced);
            collect_blob_shas(&meta, &mut referenced);
        }
    }
    // Walk the blobs dir; delete unreferenced content-addressed files.
    let mut deleted = 0usize;
    let entries = fs::read_dir(blobs).map_err(|e| format!("Failed to list {}: {}", blobs.display(), e))?;
    for entry in entries {
        let entry = entry.map_err(|e| format!("Failed to read blobs dir: {}", e))?;
        let name = entry.file_name().to_string_lossy().to_string();
        // Content-addressed blobs are 64 hex chars; terminal-<id> files are not.
        if name.len() != 64 || !name.chars().all(|c| c.is_ascii_hexdigit()) {
            continue;
        }
        if referenced.contains(&name) {
            continue;
        }
        if fs::remove_file(entry.path()).is_ok() {
            deleted += 1;
        }
    }
    Ok(deleted)
}

// ── Item-data blob offload (Cases 1 & 2) ──────────────────────────────────────
// Two more storage cases reuse the SAME blobs/<sha256> pattern, gated on the
// items.domain so the conversation domains (chat/code_chats/…) are untouched:
//   • scoped_data — a row's `data` value over BLOB_THRESHOLD_BYTES is offloaded
//     whole (a `{"__chatoss_blob":"<sha>"}` pointer sits in the column), and
//     reads resolve it transparently. The pointer has no `messages` key, so
//     get_item's messages re-attach must run on the RESOLVED value, not the
//     pointer.
//   • kanban_boards — each card attachment data URL is offloaded INDIVIDUALLY
//     (a pointer object replaces the data URL in the card JSON) so a board save
//     never rewrites image bytes. Reads walk the board and resolve the pointers
//     back to data URLs before the board reaches the UI (the Kanban store
//     preloads boards fully in memory via db_get_all).

/// Offload domain-specific large payloads in an item's raw JSON BEFORE meta
/// derivation, so both the `data` AND `meta` columns stay small (meta is derived
/// from the offloaded form). Conversation domains pass through unchanged.
fn offload_item_raw(domain: &str, raw: &str, blobs: Option<&Path>) -> Result<String, String> {
    match domain {
        SCOPED_DATA_DOMAIN => {
            // The whole value is the payload — reuse the message guard/offload
            // (truncate past the ceiling, offload past the threshold → pointer).
            guard_and_offload(raw, blobs)
        }
        KANBAN_BOARDS_DOMAIN => offload_board_attachments(raw, blobs),
        _ => Ok(raw.to_string()),
    }
}

/// Resolve domain-specific blob pointers in a stored items.data value back to
/// the full value, so reads return what the frontend expects. Conversation
/// domains pass through unchanged.
fn resolve_item_data(domain: &str, stored: &str, blobs: Option<&Path>) -> String {
    match domain {
        SCOPED_DATA_DOMAIN => resolve_content(stored, blobs),
        KANBAN_BOARDS_DOMAIN => resolve_board_attachments(stored, blobs),
        _ => stored.to_string(),
    }
}

/// Walk a board JSON, offloading each card attachment's data URL to
/// blobs/<sha256> and replacing it with a `{"__chatoss_blob":"<sha>"}` pointer
/// object. Every non-empty `data:` URL is offloaded (a board save must never
/// rewrite image bytes, however small); empty data URLs (large non-image files
/// store only name + empty dataUrl) and already-offloaded pointers are skipped.
/// Idempotent — re-running a pointer is a no-op.
fn offload_board_attachments(board_json: &str, blobs: Option<&Path>) -> Result<String, String> {
    let Some(dir) = blobs else {
        return Ok(board_json.to_string());
    };
    let mut board: serde_json::Value = match serde_json::from_str(board_json) {
        Ok(v) => v,
        Err(_) => return Ok(board_json.to_string()), // unparseable — store as-is
    };
    let mut changed = false;
    for att in iter_board_attachments_mut(&mut board) {
        if let Some(data_url) = att.get("dataUrl").and_then(|d| d.as_str()) {
            if !data_url.is_empty() && data_url.starts_with("data:") {
                let sha = write_blob(dir, data_url.as_bytes())?;
                att["dataUrl"] = serde_json::json!({ BLOB_POINTER_KEY: sha });
                changed = true;
            }
        }
    }
    if changed {
        Ok(board.to_string())
    } else {
        Ok(board_json.to_string())
    }
}

/// Resolve a board JSON's attachment pointer objects back to data URLs, so the
/// board renders identically. A missing/corrupt blob leaves the pointer in
/// place (the attachment is unreadable, but the board still loads).
fn resolve_board_attachments(board_json: &str, blobs: Option<&Path>) -> String {
    let Some(dir) = blobs else {
        return board_json.to_string();
    };
    let mut board: serde_json::Value = match serde_json::from_str(board_json) {
        Ok(v) => v,
        Err(_) => return board_json.to_string(),
    };
    let mut changed = false;
    for att in iter_board_attachments_mut(&mut board) {
        if let Some(sha) = att
            .get("dataUrl")
            .and_then(|d| d.get(BLOB_POINTER_KEY))
            .and_then(|s| s.as_str())
        {
            if let Ok(Some(bytes)) = read_blob(dir, sha) {
                if let Ok(text) = String::from_utf8(bytes) {
                    att["dataUrl"] = serde_json::Value::String(text);
                    changed = true;
                }
            }
        }
    }
    if changed {
        board.to_string()
    } else {
        board_json.to_string()
    }
}

/// Borrow every `card.attachments[*]` across a board's `columns[].cards[]`.
fn iter_board_attachments_mut(
    board: &mut serde_json::Value,
) -> Vec<&mut serde_json::Value> {
    let mut out = Vec::new();
    let Some(columns) = board.get_mut("columns").and_then(|c| c.as_array_mut()) else {
        return out;
    };
    for column in columns.iter_mut() {
        let Some(cards) = column.get_mut("cards").and_then(|c| c.as_array_mut()) else {
            continue;
        };
        for card in cards.iter_mut() {
            let Some(attachments) = card.get_mut("attachments").and_then(|a| a.as_array_mut())
            else {
                continue;
            };
            for att in attachments.iter_mut() {
                out.push(att);
            }
        }
    }
    out
}

// ── Message-row helpers (RC-1) ────────────────────────────────────────────────

/// Serialize one message JSON value into a MessageRow (role + full content),
/// applying the size guard + blob offload.
fn message_row_from_value(seq: i64, value: &serde_json::Value, blobs: Option<&Path>) -> Result<MessageRow, String> {
    let role = value
        .get("role")
        .and_then(|r| r.as_str())
        .unwrap_or("assistant")
        .to_string();
    let content = guard_and_offload(&value.to_string(), blobs)?;
    Ok(MessageRow { seq, role, content })
}

/// Write the CHANGED message rows only: rows whose stored content differs from
/// what's already persisted are upserted; rows past the new total are deleted.
/// This is what makes a streamed token a single small row write instead of a
/// whole-conversation rewrite.
fn write_message_rows(
    conn: &Connection,
    domain: &str,
    id: &str,
    messages: &[MessageRow],
    total: i64,
) -> Result<(), String> {
    // Existing stored contents, seq → content (for the diff).
    let mut existing: HashMap<i64, String> = HashMap::new();
    {
        let mut stmt = conn
            .prepare("SELECT seq, content FROM messages WHERE domain = ?1 AND conversation_id = ?2")
            .map_err(|e| format!("Failed to prepare message diff: {}", e))?;
        let rows = stmt
            .query_map(params![domain, id], |row| Ok((row.get::<_, i64>(0)?, row.get::<_, String>(1)?)))
            .map_err(|e| format!("Failed to read message rows: {}", e))?;
        for row in rows {
            let (seq, content) = row.map_err(|e| format!("Failed to read message row: {}", e))?;
            existing.insert(seq, content);
        }
    }
    for msg in messages {
        if existing.get(&msg.seq) == Some(&msg.content) {
            continue; // unchanged — no write
        }
        conn.execute(
            "INSERT INTO messages (domain, conversation_id, seq, role, content, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5, 0)
             ON CONFLICT(domain, conversation_id, seq) DO UPDATE SET
                 role = excluded.role,
                 content = excluded.content",
            params![domain, id, msg.seq, msg.role, msg.content],
        )
        .map_err(|e| format!("Failed to write message {}/{}#{}: {}", domain, id, msg.seq, e))?;
    }
    // Messages removed from the tail (prune/edit) — drop the orphaned rows.
    conn.execute(
        "DELETE FROM messages WHERE domain = ?1 AND conversation_id = ?2 AND seq >= ?3",
        params![domain, id, total],
    )
    .map_err(|e| format!("Failed to trim messages for {}/{}: {}", domain, id, e))?;
    Ok(())
}

/// Read a conversation's messages back, oldest first, as a JSON array of full
/// message objects (blob pointers resolved).
fn read_messages(conn: &Connection, domain: &str, id: &str, blobs: Option<&Path>) -> Result<serde_json::Value, String> {
    let mut stmt = conn
        .prepare(
            "SELECT seq, role, content FROM messages WHERE domain = ?1 AND conversation_id = ?2 ORDER BY seq ASC",
        )
        .map_err(|e| format!("Failed to prepare message read: {}", e))?;
    let rows = stmt
        .query_map(params![domain, id], |row| {
            Ok((row.get::<_, i64>(0)?, row.get::<_, String>(1)?, row.get::<_, String>(2)?))
        })
        .map_err(|e| format!("Failed to read messages for {}/{}: {}", domain, id, e))?;
    let mut out = Vec::new();
    for row in rows {
        let (_seq, role, stored) = row.map_err(|e| format!("Failed to read message row: {}", e))?;
        let resolved = resolve_content(&stored, blobs);
        out.push(message_value(&role, &resolved));
    }
    Ok(serde_json::Value::Array(out))
}

/// One stored message row → the JSON the frontend renders. Shared by the full read
/// and the tail read so the two can never disagree about a row.
fn message_value(role: &str, resolved: &str) -> serde_json::Value {
    match serde_json::from_str::<serde_json::Value>(resolved) {
        Ok(value) => value,
        // Size-guarded/truncated payload — keep it readable as a raw content
        // message rather than dropping the turn.
        Err(_) => serde_json::json!({ "role": role, "content": resolved }),
    }
}

/// How many EXTRA rows `get_tail` may pull past its budget to land on the start of a
/// turn (a `user` row). Bounded so an unbroken run of assistant rows cannot defeat
/// the budget — the tail would then just begin mid-turn, which the pane tolerates.
const TAIL_TURN_SNAP_MAX_ROWS: usize = 24;

/// The newest rows of a conversation as `{"total": N, "startSeq": S, "messages": [..]}`
/// — the cheap FIRST PAINT of a long chat while the full transcript is still being read.
///
/// 🔴 DISPLAY ONLY. The frontend renders this and nothing else: it never becomes the
/// conversation's `messages`, is never persisted, and is never what a request is built
/// from (`get_item` stays the one read that feeds the engine). That is why this can be
/// a partial view without any of the stub invariants being at risk.
///
/// The tail is the newest `max_messages` rows, cut short when `max_bytes` of resolved
/// payload is reached (the NEWEST row is always included, however large), then extended
/// back — at most `TAIL_TURN_SNAP_MAX_ROWS` rows — to the nearest `user` row so the
/// preview groups into the same turns the full transcript will. Reads newest-first and
/// stops early: a 600-message chat costs a handful of rows, not 600. Returns `None` when
/// the row does not exist; an old-format row (messages still inline in `data`) simply
/// has no message rows, so `messages` comes back empty and the caller falls back to the
/// full read. `total` is the conversation's row count, so `total - messages.len()` is how
/// many earlier messages the full read will add.
pub fn get_tail(
    conn: &Connection,
    domain: &str,
    id: &str,
    max_messages: usize,
    max_bytes: usize,
    blobs: Option<&Path>,
) -> Result<Option<String>, String> {
    let exists = conn
        .query_row(
            "SELECT 1 FROM items WHERE domain = ?1 AND id = ?2",
            params![domain, id],
            |_| Ok(()),
        )
        .map(|_| true)
        .or_else(|e| match e {
            rusqlite::Error::QueryReturnedNoRows => Ok(false),
            other => Err(format!("Failed to read {}/{}: {}", domain, id, other)),
        })?;
    if !exists {
        return Ok(None);
    }
    let total: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM messages WHERE domain = ?1 AND conversation_id = ?2",
            params![domain, id],
            |row| row.get(0),
        )
        .map_err(|e| format!("Failed to count messages for {}/{}: {}", domain, id, e))?;

    let max_messages = max_messages.max(1);
    let mut stmt = conn
        .prepare(
            "SELECT seq, role, content FROM messages WHERE domain = ?1 AND conversation_id = ?2 ORDER BY seq DESC",
        )
        .map_err(|e| format!("Failed to prepare tail read: {}", e))?;
    let rows = stmt
        .query_map(params![domain, id], |row| {
            Ok((row.get::<_, i64>(0)?, row.get::<_, String>(1)?, row.get::<_, String>(2)?))
        })
        .map_err(|e| format!("Failed to read tail of {}/{}: {}", domain, id, e))?;

    let mut newest_first: Vec<(i64, serde_json::Value)> = Vec::new();
    let mut bytes = 0usize;
    let mut snap_rows = 0usize;
    let mut earliest_is_user = false;
    for row in rows {
        let (seq, role, stored) = row.map_err(|e| format!("Failed to read tail row: {}", e))?;
        let over_budget = !newest_first.is_empty() && (newest_first.len() >= max_messages || bytes >= max_bytes);
        if over_budget {
            // Budget met — keep going ONLY until a turn starts (or the snap cap).
            if earliest_is_user || snap_rows >= TAIL_TURN_SNAP_MAX_ROWS {
                break;
            }
            snap_rows += 1;
        }
        let resolved = resolve_content(&stored, blobs);
        bytes += resolved.len();
        earliest_is_user = role == "user";
        newest_first.push((seq, message_value(&role, &resolved)));
    }
    newest_first.reverse();
    let start_seq = newest_first.first().map(|(seq, _)| *seq).unwrap_or(0);
    let messages: Vec<serde_json::Value> = newest_first.into_iter().map(|(_, value)| value).collect();
    Ok(Some(
        serde_json::json!({ "total": total, "startSeq": start_seq, "messages": messages }).to_string(),
    ))
}

// ── inner operations (plain &Connection, directly unit-testable) ─────────────

pub fn list_items(conn: &Connection, domain: &str) -> Result<Vec<String>, String> {
    let mut stmt = conn
        .prepare("SELECT meta FROM items WHERE domain = ?1 ORDER BY updated_at DESC")
        .map_err(|e| format!("Failed to prepare list: {}", e))?;
    let rows = stmt
        .query_map(params![domain], |row| row.get::<_, String>(0))
        .map_err(|e| format!("Failed to list {}: {}", domain, e))?;
    rows.collect::<Result<Vec<_>, _>>()
        .map_err(|e| format!("Failed to read {} rows: {}", domain, e))
}

/// The stored item data WITHOUT messages re-attached (cheap — used by
/// patch_item_meta so a sidebar edit never drags a 9.8MB transcript through
/// memory).
pub fn get_item_raw(conn: &Connection, domain: &str, id: &str) -> Result<Option<String>, String> {
    conn.query_row(
        "SELECT data FROM items WHERE domain = ?1 AND id = ?2",
        params![domain, id],
        |row| row.get::<_, String>(0),
    )
    .map(Some)
    .or_else(|e| match e {
        rusqlite::Error::QueryReturnedNoRows => Ok(None),
        other => Err(format!("Failed to read {}/{}: {}", domain, id, other)),
    })
}

/// The full item JSON, messages re-attached from the messages table. Rows still
/// in the OLD format (messages inside data — not yet migrated) are returned
/// as-is, so reads work for both formats during the transition.
pub fn get_item(conn: &Connection, domain: &str, id: &str, blobs: Option<&Path>) -> Result<Option<String>, String> {
    let raw = match get_item_raw(conn, domain, id)? {
        Some(raw) => raw,
        None => return Ok(None),
    };
    // Resolve a scoped_data whole-value pointer or kanban attachment pointers
    // BEFORE the messages logic — the pointer has no `messages` key, so
    // re-attach must run on the resolved value (the board reaches the UI with
    // its data URLs restored).
    let raw = resolve_item_data(domain, &raw, blobs);
    let mut value: serde_json::Value = match serde_json::from_str(&raw) {
        Ok(v) => v,
        Err(_) => return Ok(Some(raw)),
    };
    if value.get("messages").is_some() {
        return Ok(Some(raw)); // old format — messages already inline
    }
    let messages = read_messages(conn, domain, id, blobs)?;
    if let Some(obj) = value.as_object_mut() {
        obj.insert("messages".to_string(), messages);
    }
    Ok(Some(value.to_string()))
}

pub fn get_all_items(conn: &Connection, domain: &str) -> Result<Vec<String>, String> {
    let mut stmt = conn
        .prepare("SELECT data FROM items WHERE domain = ?1 ORDER BY updated_at DESC")
        .map_err(|e| format!("Failed to prepare get_all: {}", e))?;
    let rows = stmt
        .query_map(params![domain], |row| row.get::<_, String>(0))
        .map_err(|e| format!("Failed to read {}: {}", domain, e))?;
    rows.collect::<Result<Vec<_>, _>>()
        .map_err(|e| format!("Failed to read {} rows: {}", domain, e))
}

/// The stored meta's messageCount, when the row exists and carries one (used to
/// preserve the count when a payload without a messages key is written).
fn stored_meta_message_count(conn: &Connection, domain: &str, id: &str) -> Result<Option<i64>, String> {
    let raw: Option<String> = conn
        .query_row(
            "SELECT meta FROM items WHERE domain = ?1 AND id = ?2",
            params![domain, id],
            |row| row.get(0),
        )
        .map(Some)
        .or_else(|e| match e {
            rusqlite::Error::QueryReturnedNoRows => Ok(None),
            other => Err(format!("Failed to read meta for {}/{}: {}", domain, id, other)),
        })?;
    let Some(raw) = raw else { return Ok(None) };
    let value: serde_json::Value = serde_json::from_str(&raw).unwrap_or(serde_json::Value::Null);
    Ok(value.get("messageCount").and_then(|c| c.as_i64()))
}

/// The shared write core: upsert the item row (data WITHOUT messages), then
/// write only the CHANGED message rows. `messages`/`total` come either from the
/// incoming JSON (full upsert) or from the incremental message-write command.
/// A payload with NO messages key (a meta patch, a non-conversation domain)
/// leaves the messages table untouched.
fn upsert_item_parts(
    conn: &Connection,
    domain: &str,
    id: &str,
    raw: &str,
    messages: Option<&[MessageRow]>,
    total: Option<i64>,
    blobs: Option<&Path>,
) -> Result<(), String> {
    // Offload domain-specific large payloads (scoped_data whole value, kanban
    // card attachment data URLs) BEFORE meta derivation so both `data` AND
    // `meta` columns stay small. Conversation domains pass through unchanged.
    let raw = offload_item_raw(domain, raw, blobs)?;
    let (data, meta, updated_at, inline_messages) = derive_row(&raw);
    // RC-6: domains whose payloads never carry updatedAt/createdAt (scoped_data,
    // app_grants, external_apps, …) must still get a real updated_at — fall back
    // to now instead of persisting 0.
    let updated_at = if updated_at == 0 {
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_millis() as i64)
            .unwrap_or(0)
    } else {
        updated_at
    };
    // The message rows to write: the caller's incremental rows, the inline
    // array from a full upsert, or NONE (no messages key → don't touch).
    // BOTH paths run the size guard + blob offload: the incremental streaming
    // path used to store the rows verbatim, so a multi-MB streamed message
    // stayed inline and was rewritten on every flush (the 9.6MB-message bug).
    let rows: Option<Vec<MessageRow>> = match messages {
        Some(rows) => {
            let mut out = Vec::with_capacity(rows.len());
            for row in rows {
                out.push(MessageRow {
                    seq: row.seq,
                    role: row.role.clone(),
                    content: guard_and_offload(&row.content, blobs)?,
                });
            }
            Some(out)
        }
        None => match inline_messages {
            Some(arr) => {
                let mut out = Vec::new();
                for (i, value) in arr.iter().enumerate() {
                    out.push(message_row_from_value(i as i64, value, blobs)?);
                }
                Some(out)
            }
            None => None,
        },
    };
    let meta = match total {
        Some(count) => set_meta_message_count(&meta, count),
        None => {
            if rows.is_none() {
                // No messages key in the payload — preserve the stored count
                // (a meta patch must not zero the sidebar's messageCount).
                match stored_meta_message_count(conn, domain, id)? {
                    Some(count) => set_meta_message_count(&meta, count),
                    None => meta,
                }
            } else {
                meta
            }
        }
    };
    conn.execute(
        "INSERT INTO items (domain, id, updated_at, meta, data) VALUES (?1, ?2, ?3, ?4, ?5)
         ON CONFLICT(domain, id) DO UPDATE SET
             updated_at = excluded.updated_at,
             meta = excluded.meta,
             data = excluded.data",
        params![domain, id, updated_at, meta, data],
    )
    .map_err(|e| format!("Failed to save {}/{}: {}", domain, id, e))?;

    if let Some(rows) = rows {
        let count = total.unwrap_or(rows.len() as i64);
        write_message_rows(conn, domain, id, &rows, count)?;
    }
    Ok(())
}

pub fn upsert_item(conn: &Connection, domain: &str, id: &str, raw: &str, blobs: Option<&Path>) -> Result<(), String> {
    upsert_item_parts(conn, domain, id, raw, None, None, blobs)
}

/// The incremental streaming path (RC-1): the frontend sends the item WITHOUT
/// its messages plus only the CHANGED message rows, so a streamed token never
/// re-serializes the whole conversation.
pub fn upsert_item_messages(
    conn: &Connection,
    domain: &str,
    id: &str,
    item_raw: &str,
    messages: &[MessageRow],
    total: i64,
    blobs: Option<&Path>,
) -> Result<(), String> {
    upsert_item_parts(conn, domain, id, item_raw, Some(messages), Some(total), blobs)
}

// Merge sidebar-level fields (rename/pin/folder/unread…) into a stored item
// WITHOUT touching its `messages`. This backs meta edits on conversations whose
// messages the frontend hasn't loaded — a plain upsert of the stub would wipe
// the transcript. If the row doesn't exist (deleted out from under a stub), the
// patch becomes a new item with empty messages — upsert semantics, never an error.
pub fn patch_item_meta(conn: &Connection, domain: &str, id: &str, patch: &str, blobs: Option<&Path>) -> Result<(), String> {
    let mut patch_value: serde_json::Value =
        serde_json::from_str(patch).map_err(|e| format!("Invalid meta patch for {}/{}: {}", domain, id, e))?;
    if let Some(obj) = patch_value.as_object_mut() {
        // The patch must never carry messages (that's what upsert is for) or the
        // frontend's runtime flags.
        obj.remove("messages");
        obj.remove("messagesLoaded");
        obj.remove("messageCount");
    }
    // Read the RAW row (messages NOT re-attached) — a sidebar edit must not
    // drag a multi-MB transcript through memory just to rename it. Resolve any
    // domain-specific blob pointer first (scoped_data/kanban) so the patch
    // merges into the real value, not a pointer.
    let existing = get_item_raw(conn, domain, id)?;
    let existing = existing.map(|r| resolve_item_data(domain, &r, blobs));
    let merged = match existing {
        Some(current_raw) => {
            let mut current: serde_json::Value = serde_json::from_str(&current_raw)
                .unwrap_or_else(|_| serde_json::json!({}));
            if let (Some(cur), Some(patch_obj)) = (current.as_object_mut(), patch_value.as_object()) {
                for (key, value) in patch_obj {
                    cur.insert(key.clone(), value.clone());
                }
            }
            current.to_string()
        }
        None => {
            if let Some(obj) = patch_value.as_object_mut() {
                obj.entry("messages").or_insert_with(|| serde_json::json!([]));
            }
            patch_value.to_string()
        }
    };
    upsert_item(conn, domain, id, &merged, blobs)
}

pub fn delete_item(conn: &Connection, domain: &str, id: &str) -> Result<(), String> {
    conn.execute(
        "DELETE FROM items WHERE domain = ?1 AND id = ?2",
        params![domain, id],
    )
    .map_err(|e| format!("Failed to delete {}/{}: {}", domain, id, e))?;
    // The split-out messages go with the row (RC-1).
    conn.execute(
        "DELETE FROM messages WHERE domain = ?1 AND conversation_id = ?2",
        params![domain, id],
    )
    .map_err(|e| format!("Failed to delete messages for {}/{}: {}", domain, id, e))?;
    Ok(())
}

// One transaction for the whole batch — used by the one-time migration and by
// File → Import. All-or-nothing, so a crash mid-import never leaves half a domain.
pub fn bulk_upsert_items(conn: &mut Connection, domain: &str, items: &[BulkItem], blobs: Option<&Path>) -> Result<(), String> {
    let tx = conn
        .transaction()
        .map_err(|e| format!("Failed to start transaction: {}", e))?;
    for item in items {
        let raw = offload_item_raw(domain, &item.data, blobs)?;
        let (data, meta, updated_at, inline_messages) = derive_row(&raw);
        // RC-6: never persist updated_at = 0 — fall back to now.
        let updated_at = if updated_at == 0 {
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_millis() as i64)
                .unwrap_or(0)
        } else {
            updated_at
        };
        tx.execute(
            "INSERT INTO items (domain, id, updated_at, meta, data) VALUES (?1, ?2, ?3, ?4, ?5)
             ON CONFLICT(domain, id) DO UPDATE SET
                 updated_at = excluded.updated_at,
                 meta = excluded.meta,
                 data = excluded.data",
            params![domain, item.id, updated_at, meta, data],
        )
        .map_err(|e| format!("Failed to save {}/{}: {}", domain, item.id, e))?;
        if let Some(arr) = inline_messages {
            let mut rows = Vec::new();
            for (i, value) in arr.iter().enumerate() {
                rows.push(message_row_from_value(i as i64, value, blobs)?);
            }
            write_message_rows(&tx, domain, &item.id, &rows, rows.len() as i64)?;
        }
    }
    tx.commit().map_err(|e| format!("Failed to commit bulk save: {}", e))?;
    Ok(())
}

/// RC-1 migration: move messages out of items.data into the messages table.
/// Idempotent and data-preserving — rows already split (no messages in data)
/// are skipped, so a re-run after a mid-migration crash converges. The user's
/// existing rows are MOVED, never deleted: the same messages come back out of
/// get_item via the messages table (blob-offloaded when oversized).
pub fn migrate_messages_split(conn: &Connection, blobs: &Path) -> Result<(), String> {
    if get_flag(conn, "messages_split_v1")?.is_some() {
        return Ok(());
    }
    let mut stmt = conn
        .prepare("SELECT domain, id, data FROM items WHERE data LIKE '%\"messages\"%'")
        .map_err(|e| format!("Failed to scan for unsplit rows: {}", e))?;
    let rows = stmt
        .query_map([], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?, row.get::<_, String>(2)?))
        })
        .map_err(|e| format!("Failed to read unsplit rows: {}", e))?;
    let mut migrated = 0usize;
    for row in rows {
        let (domain, id, data) = row.map_err(|e| format!("Failed to read row: {}", e))?;
        let (new_data, meta, updated_at, inline_messages) = derive_row(&data);
        let Some(arr) = inline_messages else { continue };
        if arr.is_empty() {
            continue; // "messages":[] — nothing to move
        }
        let mut rows = Vec::new();
        for (i, value) in arr.iter().enumerate() {
            rows.push(message_row_from_value(i as i64, value, Some(blobs))?);
        }
        write_message_rows(conn, &domain, &id, &rows, rows.len() as i64)?;
        conn.execute(
            "UPDATE items SET data = ?1, meta = ?2, updated_at = ?3 WHERE domain = ?4 AND id = ?5",
            params![new_data, meta, updated_at, domain, id],
        )
        .map_err(|e| format!("Failed to update migrated row {}/{}: {}", domain, id, e))?;
        migrated += 1;
    }
    set_flag(conn, "messages_split_v1", "1")?;
    if migrated > 0 {
        eprintln!(
            "[chatoss] messages migration: split {} conversation row(s) into the messages table",
            migrated
        );
    }
    Ok(())
}

/// RC-1 follow-up migration: offload EXISTING oversized message rows to
/// blobs/<sha256>. The split migration offloaded oversized messages, but the
/// incremental streaming path (db_upsert_messages) stored rows verbatim — so a
/// multi-MB streamed message landed inline AFTER the split migration ran and
/// was rewritten on every flush. This moves those rows out: content over
/// BLOB_THRESHOLD_BYTES is written to blobs/<sha256> and the row stores a
/// pointer. Idempotent — gated on the `messages_blob_v1` kv flag, and rows
/// already carrying a pointer are skipped, so a re-run after a mid-migration
/// crash converges. Reads resolve the pointer transparently (resolve_content).
pub fn migrate_messages_blob_offload(conn: &Connection, blobs: &Path) -> Result<(), String> {
    if get_flag(conn, "messages_blob_v1")?.is_some() {
        return Ok(());
    }
    let mut stmt = conn
        .prepare("SELECT domain, conversation_id, seq, content FROM messages")
        .map_err(|e| format!("Failed to scan message rows: {}", e))?;
    let rows = stmt
        .query_map([], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, i64>(2)?,
                row.get::<_, String>(3)?,
            ))
        })
        .map_err(|e| format!("Failed to read message rows: {}", e))?;
    let mut migrated = 0usize;
    for row in rows {
        let (domain, id, seq, content) = row.map_err(|e| format!("Failed to read message row: {}", e))?;
        // Skip rows already offloaded (a pointer object in content).
        let already = serde_json::from_str::<serde_json::Value>(&content)
            .ok()
            .and_then(|v| v.get(BLOB_POINTER_KEY).is_some().then_some(()))
            .is_some();
        if already {
            continue;
        }
        if content.len() > BLOB_THRESHOLD_BYTES {
            let stored = guard_and_offload(&content, Some(blobs))?;
            conn.execute(
                "UPDATE messages SET content = ?1 WHERE domain = ?2 AND conversation_id = ?3 AND seq = ?4",
                params![stored, domain, id, seq],
            )
            .map_err(|e| format!("Failed to offload message {}/{}#{}: {}", domain, id, seq, e))?;
            migrated += 1;
        }
    }
    set_flag(conn, "messages_blob_v1", "1")?;
    if migrated > 0 {
        eprintln!(
            "[chatoss] messages blob migration: offloaded {} oversized message row(s) to blobs",
            migrated
        );
    }
    Ok(())
}

/// Case 1 migration: offload EXISTING oversized scoped_data rows to
/// blobs/<sha256>, replacing the `data` (and `meta`) column with a pointer.
/// Idempotent — gated on the `scoped_data_blob_v1` kv flag, and rows already
/// carrying a pointer (re-run after a mid-migration crash) are skipped. The
/// value is preserved byte-identically: get_all_items / get_item resolve the
/// pointer back to the exact stored JSON.
pub fn migrate_scoped_data_offload(conn: &Connection, blobs: &Path) -> Result<(), String> {
    if get_flag(conn, "scoped_data_blob_v1")?.is_some() {
        return Ok(());
    }
    let mut stmt = conn
        .prepare("SELECT id, data, meta FROM items WHERE domain = 'scoped_data'")
        .map_err(|e| format!("Failed to scan scoped_data rows: {}", e))?;
    let rows = stmt
        .query_map([], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
            ))
        })
        .map_err(|e| format!("Failed to read scoped_data rows: {}", e))?;
    let mut migrated = 0usize;
    for row in rows {
        let (id, data, _meta) = row.map_err(|e| format!("Failed to read scoped_data row: {}", e))?;
        // Skip rows already offloaded (a pointer object in data).
        let already = serde_json::from_str::<serde_json::Value>(&data)
            .ok()
            .and_then(|v| v.get(BLOB_POINTER_KEY).is_some().then_some(()))
            .is_some();
        if already {
            continue;
        }
        if data.len() > BLOB_THRESHOLD_BYTES {
            let sha = write_blob(blobs, data.as_bytes())?;
            let pointer = format!(r#"{{"{}":"{}"}}"#, BLOB_POINTER_KEY, sha);
            conn.execute(
                "UPDATE items SET data = ?1, meta = ?2 WHERE domain = 'scoped_data' AND id = ?3",
                params![pointer, pointer, id],
            )
            .map_err(|e| format!("Failed to offload scoped_data {}: {}", id, e))?;
            migrated += 1;
        }
    }
    set_flag(conn, "scoped_data_blob_v1", "1")?;
    if migrated > 0 {
        eprintln!(
            "[chatoss] scoped_data migration: offloaded {} oversized value(s) to blobs",
            migrated
        );
    }
    Ok(())
}

/// Case 2 migration: offload EXISTING inline kanban attachment data URLs to
/// blobs/<sha256>, replacing each with a pointer object in the board JSON.
/// Idempotent — gated on the `kanban_attachments_v1` kv flag, and the transform
/// skips already-offloaded pointers, so a re-run converges. Every attachment is
/// preserved: get_all_items / get_item resolve the pointers back to data URLs
/// so the board renders identically.
pub fn migrate_kanban_attachments(conn: &Connection, blobs: &Path) -> Result<(), String> {
    if get_flag(conn, "kanban_attachments_v1")?.is_some() {
        return Ok(());
    }
    let mut stmt = conn
        .prepare("SELECT id, data, meta, updated_at FROM items WHERE domain = 'kanban_boards'")
        .map_err(|e| format!("Failed to scan kanban boards: {}", e))?;
    let rows = stmt
        .query_map([], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
                row.get::<_, i64>(3)?,
            ))
        })
        .map_err(|e| format!("Failed to read kanban boards: {}", e))?;
    let mut migrated = 0usize;
    for row in rows {
        let (id, data, _meta, _updated_at) =
            row.map_err(|e| format!("Failed to read kanban board row: {}", e))?;
        let offloaded = offload_board_attachments(&data, Some(blobs))?;
        if offloaded != data {
            // Re-derive meta from the offloaded board so the meta column also
            // carries pointers (not inline image bytes).
            let (_, new_meta, _, _) = derive_row(&offloaded);
            conn.execute(
                "UPDATE items SET data = ?1, meta = ?2 WHERE domain = 'kanban_boards' AND id = ?3",
                params![offloaded, new_meta, id],
            )
            .map_err(|e| format!("Failed to offload kanban attachments for {}: {}", id, e))?;
            migrated += 1;
        }
    }
    set_flag(conn, "kanban_attachments_v1", "1")?;
    if migrated > 0 {
        eprintln!(
            "[chatoss] kanban migration: offloaded inline attachment(s) on {} board(s) to blobs",
            migrated
        );
    }
    Ok(())
}

/// Case 3 migration: move EXISTING sessions' chunk history from terminal_output
/// rows to per-session disk files (blobs/terminal-<id>), recording a size row
/// and clearing the chunk rows. Idempotent — gated on the
/// `terminal_output_disk_v1` kv flag, and a session with an existing disk file
/// (re-run after a mid-migration crash) is skipped. The history is preserved:
/// terminal_output_get reassembles the same chunks from disk (or, until the
/// migration runs, from the legacy chunk rows).
pub fn migrate_terminal_output_to_disk(conn: &Connection, blobs: &Path) -> Result<(), String> {
    if get_flag(conn, "terminal_output_disk_v1")?.is_some() {
        return Ok(());
    }
    // Every session with chunk rows (a session with none has no history to move).
    let mut stmt = conn
        .prepare("SELECT DISTINCT session_id FROM terminal_output")
        .map_err(|e| format!("Failed to scan terminal output sessions: {}", e))?;
    let session_ids: Vec<String> = stmt
        .query_map([], |row| row.get::<_, String>(0))
        .map_err(|e| format!("Failed to read terminal output sessions: {}", e))?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| format!("Failed to collect session ids: {}", e))?;
    drop(stmt);
    let mut migrated = 0usize;
    for session_id in session_ids {
        let file = terminal_output_file(blobs, &session_id);
        if file.exists() {
            continue; // already on disk (re-run after a crash)
        }
        let mut chunk_stmt = conn
            .prepare("SELECT chunk FROM terminal_output WHERE session_id = ?1 ORDER BY seq ASC")
            .map_err(|e| format!("Failed to prepare chunk read: {}", e))?;
        let chunks: Vec<String> = chunk_stmt
            .query_map(params![session_id], |row| row.get::<_, String>(0))
            .map_err(|e| format!("Failed to read chunks for {}: {}", session_id, e))?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| format!("Failed to collect chunks for {}: {}", session_id, e))?;
        drop(chunk_stmt);
        if chunks.is_empty() {
            continue;
        }
        let content: String = chunks.iter().map(|c| format!("{}\n", c)).collect();
        fs::write(&file, content.as_bytes())
            .map_err(|e| format!("Failed to write terminal output file for {}: {}", session_id, e))?;
        let lines = chunks.len() as i64;
        let size = content.len() as i64;
        conn.execute(
            "INSERT INTO terminal_output_files (session_id, lines, size)
             VALUES (?1, ?2, ?3)
             ON CONFLICT(session_id) DO UPDATE SET lines = ?2, size = ?3",
            params![session_id, lines, size],
        )
        .map_err(|e| format!("Failed to track migrated terminal output for {}: {}", session_id, e))?;
        // The chunk rows are now redundant — drop them so the db no longer holds
        // the history (the disk file is the source of truth).
        conn.execute(
            "DELETE FROM terminal_output WHERE session_id = ?1",
            params![session_id],
        )
        .map_err(|e| format!("Failed to clear legacy chunks for {}: {}", session_id, e))?;
        migrated += 1;
    }
    set_flag(conn, "terminal_output_disk_v1", "1")?;
    if migrated > 0 {
        eprintln!(
            "[chatoss] terminal migration: moved {} session(s) of output history to disk",
            migrated
        );
    }
    Ok(())
}

// Case-insensitive (ASCII) substring search over the full item JSON — backs the
// Chat sidebar's content search now that unopened conversations aren't in memory.
// With messages split into their own table (RC-1), the search must cover BOTH
// the item data and the messages table.
pub fn search_items(conn: &Connection, domain: &str, query: &str) -> Result<Vec<String>, String> {
    let escaped = query
        .replace('\\', "\\\\")
        .replace('%', "\\%")
        .replace('_', "\\_");
    let pattern = format!("%{}%", escaped);
    let mut stmt = conn
        .prepare(
            "SELECT id FROM items WHERE domain = ?1 AND (
                 data LIKE ?2 ESCAPE '\\'
                 OR id IN (SELECT conversation_id FROM messages WHERE domain = ?1 AND content LIKE ?2 ESCAPE '\\')
             )",
        )
        .map_err(|e| format!("Failed to prepare search: {}", e))?;
    let rows = stmt
        .query_map(params![domain, pattern], |row| row.get::<_, String>(0))
        .map_err(|e| format!("Failed to search {}: {}", domain, e))?;
    rows.collect::<Result<Vec<_>, _>>()
        .map_err(|e| format!("Failed to read search rows: {}", e))
}

pub fn get_flag(conn: &Connection, key: &str) -> Result<Option<String>, String> {
    conn.query_row("SELECT value FROM kv WHERE key = ?1", params![key], |row| {
        row.get::<_, String>(0)
    })
    .map(Some)
    .or_else(|e| match e {
        rusqlite::Error::QueryReturnedNoRows => Ok(None),
        other => Err(format!("Failed to read flag {}: {}", key, other)),
    })
}

pub fn set_flag(conn: &Connection, key: &str, value: &str) -> Result<(), String> {
    conn.execute(
        "INSERT INTO kv (key, value) VALUES (?1, ?2)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        params![key, value],
    )
    .map_err(|e| format!("Failed to write flag {}: {}", key, e))?;
    Ok(())
}

/// Atomically CLAIM a kv key: INSERT only if the row does not already exist.
/// Returns `true` iff THIS call inserted the row (the caller won the claim);
/// `false` if the key was already present (another caller claimed it first).
///
/// The single `INSERT … ON CONFLICT DO NOTHING` statement runs under
/// `with_db`'s Mutex, so concurrent callers — e.g. several ChatOSS OS windows
/// all firing the SAME scheduled automation at once — are serialized and
/// exactly one wins. This is the cross-window dedupe primitive the Auto +
/// background-task schedulers use so N open windows can't N-fire a daily
/// occurrence (the "daily task ran 4×" bug; the old per-window `nextRunAt` +
/// `isLeaderWindow` gate could not stop it because `isLeaderWindow` misreports
/// freshly-created extra windows as the leader during early boot — see
/// src/lib/windowState.rs `resolveWindowLabel`). The value of the FIRST
/// winning claim is kept; later losers do not overwrite it.
pub fn claim_flag(conn: &Connection, key: &str, value: &str) -> Result<bool, String> {
    let n = conn
        .execute(
            "INSERT INTO kv (key, value) VALUES (?1, ?2) ON CONFLICT(key) DO NOTHING",
            params![key, value],
        )
        .map_err(|e| format!("Failed to claim flag {}: {}", key, e))?;
    Ok(n == 1)
}

/// Delete a kv row. Idempotent — a missing key is success. Backs the
/// cross-session sub-agent in-flight registry's clear-on-settle (the registry
/// writes one row per spawn key and deletes it when the sub-agent settles, so
/// a settled sub-agent never blocks a fresh spawn).
pub fn delete_flag(conn: &Connection, key: &str) -> Result<(), String> {
    conn.execute("DELETE FROM kv WHERE key = ?1", params![key])
        .map_err(|e| format!("Failed to delete flag {}: {}", key, e))?;
    Ok(())
}

// ── Persistent terminal sessions (pty.rs list/attach/kill commands) ──────────
// Every spawned PTY session (the Code section's login shell AND .aip apps'
// terminal.spawn commands) records its metadata here and appends its output to
// terminal_output, so a session's history survives a full app restart. The
// `live` status is NOT stored — it is derived at command time from the in-memory
// registries (a row with exit_code NULL is either running right now or was
// interrupted by a previous run's teardown; reconcile_terminal_sessions marks
// the latter at startup).

/// One persisted session's metadata (output lives in terminal_output).
#[derive(Debug, Clone, PartialEq)]
pub struct TerminalSessionRow {
    pub id: String,
    pub command: String,
    pub cwd: Option<String>,
    pub app_id: Option<String>,
    /// "shell" (pty_spawn login shell) or "command" (terminal_spawn) — tells the
    /// frontend which event channel + write/resize/kill bridge to use on re-attach.
    pub kind: String,
    /// Optional human label for the sessions list (e.g. "Agent commands").
    pub label: Option<String>,
    pub created_at: i64,
    pub last_active_at: i64,
    pub exit_code: Option<i32>,
}

fn row_from_query(row: &rusqlite::Row<'_>) -> rusqlite::Result<TerminalSessionRow> {
    Ok(TerminalSessionRow {
        id: row.get(0)?,
        command: row.get(1)?,
        cwd: row.get(2)?,
        app_id: row.get(3)?,
        kind: row.get(4)?,
        label: row.get(5)?,
        created_at: row.get(6)?,
        last_active_at: row.get(7)?,
        exit_code: row.get(8)?,
    })
}

const TERMINAL_SESSION_COLS: &str =
    "id, command, cwd, app_id, kind, label, created_at, last_active_at, exit_code";

pub fn terminal_session_upsert(
    conn: &Connection,
    id: &str,
    command: &str,
    cwd: Option<&str>,
    app_id: Option<&str>,
    kind: &str,
    label: Option<&str>,
    created_at: i64,
) -> Result<(), String> {
    conn.execute(
        "INSERT INTO terminal_sessions (id, command, cwd, app_id, kind, label, created_at, last_active_at, exit_code)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?7, NULL)
         ON CONFLICT(id) DO UPDATE SET
             command = excluded.command,
             cwd = excluded.cwd,
             app_id = excluded.app_id,
             kind = excluded.kind,
             label = excluded.label",
        params![id, command, cwd, app_id, kind, label, created_at],
    )
    .map_err(|e| format!("Failed to record terminal session {}: {}", id, e))?;
    Ok(())
}

/// Stamp activity, but only when the stored value is more than `min_gap_ms`
/// stale — a busy session (keystrokes, streaming output) must not turn into a
/// write per byte.
pub fn terminal_session_touch(
    conn: &Connection,
    id: &str,
    now_ms: i64,
    min_gap_ms: i64,
) -> Result<(), String> {
    conn.execute(
        "UPDATE terminal_sessions SET last_active_at = ?1
         WHERE id = ?2 AND last_active_at < ?1 - ?3",
        params![now_ms, id, min_gap_ms],
    )
    .map_err(|e| format!("Failed to touch terminal session {}: {}", id, e))?;
    Ok(())
}

pub fn terminal_session_set_exit(conn: &Connection, id: &str, exit_code: i32) -> Result<(), String> {
    conn.execute(
        "UPDATE terminal_sessions SET exit_code = ?1 WHERE id = ?2",
        params![exit_code, id],
    )
    .map_err(|e| format!("Failed to record exit for terminal session {}: {}", id, e))?;
    Ok(())
}

/// Newest first (by last activity) — the order the sessions list shows.
pub fn terminal_session_list(conn: &Connection) -> Result<Vec<TerminalSessionRow>, String> {
    let mut stmt = conn
        .prepare(&format!(
            "SELECT {TERMINAL_SESSION_COLS} FROM terminal_sessions ORDER BY last_active_at DESC"
        ))
        .map_err(|e| format!("Failed to prepare terminal session list: {}", e))?;
    let rows = stmt
        .query_map([], row_from_query)
        .map_err(|e| format!("Failed to list terminal sessions: {}", e))?;
    rows.collect::<Result<Vec<_>, _>>()
        .map_err(|e| format!("Failed to read terminal session rows: {}", e))
}

pub fn terminal_session_get(
    conn: &Connection,
    id: &str,
) -> Result<Option<TerminalSessionRow>, String> {
    conn.query_row(
        &format!("SELECT {TERMINAL_SESSION_COLS} FROM terminal_sessions WHERE id = ?1"),
        params![id],
        row_from_query,
    )
    .map(Some)
    .or_else(|e| match e {
        rusqlite::Error::QueryReturnedNoRows => Ok(None),
        other => Err(format!("Failed to read terminal session {}: {}", id, other)),
    })
}

/// The disk file backing one session's terminal output: blobs/terminal-<id>.
/// Stores the base64 chunks newline-separated (each chunk is one line), so the
/// read path returns the SAME chunks the old chunk-rows did and `output` (the
/// chunks concatenated) is byte-identical to the pre-offload stream.
fn terminal_output_file(blobs: &Path, session_id: &str) -> PathBuf {
    blobs.join(format!("terminal-{}", session_id))
}

/// Delete a session's metadata AND its output log (the disk file, the size row,
/// and any legacy chunk rows from a pre-offload db). kill_terminal_session's
/// explicit cleanup.
pub fn terminal_session_delete(conn: &Connection, blobs: &Path, id: &str) -> Result<(), String> {
    let file = terminal_output_file(blobs, id);
    let _ = fs::remove_file(&file);
    conn.execute("DELETE FROM terminal_output_files WHERE session_id = ?1", params![id])
        .and_then(|_| conn.execute("DELETE FROM terminal_output WHERE session_id = ?1", params![id]))
        .and_then(|_| conn.execute("DELETE FROM terminal_sessions WHERE id = ?1", params![id]))
        .and_then(|_| conn.execute("DELETE FROM terminal_kills WHERE session_id = ?1", params![id]))
        .map_err(|e| format!("Failed to delete terminal session {}: {}", id, e))?;
    Ok(())
}

// ── Debug error capture (postmortem card 1) ─────────────────────────────────
// The always-on webview error log. debug.rs's Tauri commands are the only
// writers; the launch server's GET /debug/errors, the CLI's `chatoss debug
// errors`, and the Settings → Diagnostics pane all read through
// debug_error_list. Ring-buffered: the insert trims to DEBUG_ERRORS_MAX_ROWS
// so a runaway error loop (the exact failure the postmortem describes) can
// never grow the db without bound.

/// How many rows the debug_errors ring buffer keeps.
pub const DEBUG_ERRORS_MAX_ROWS: i64 = 500;

/// One captured webview error, newest first in the list.
#[derive(Debug, Clone, PartialEq)]
pub struct DebugErrorRow {
    pub id: i64,
    pub message: String,
    pub stack: Option<String>,
    pub source: Option<String>,
    pub app_version: Option<String>,
    pub created_at: i64,
}

/// Insert one captured error and trim the ring buffer to DEBUG_ERRORS_MAX_ROWS.
pub fn debug_error_insert(
    conn: &Connection,
    message: &str,
    stack: Option<&str>,
    source: Option<&str>,
    app_version: Option<&str>,
    created_at: i64,
) -> Result<(), String> {
    // Insert + trim in ONE transaction. As two autocommit statements, a reader
    // between them (the CLI's `chatoss debug errors` opens its own connection)
    // could see the ring over its cap, a crash between them left it that way
    // until the next insert, and it paid two fsyncs on exactly the hot path
    // this buffer exists for — a runaway error loop. unchecked_transaction
    // because this fn takes &Connection (the debug.rs tests hand one over):
    // the "unchecked" part only waives the compile-time single-transaction
    // guarantee `&mut` would give, which the funnel's mutex already provides.
    let tx = conn
        .unchecked_transaction()
        .map_err(|e| format!("Failed to record debug error: {}", e))?;
    tx.execute(
        "INSERT INTO debug_errors (message, stack, source, app_version, created_at)
         VALUES (?1, ?2, ?3, ?4, ?5)",
        params![message, stack, source, app_version, created_at],
    )
    .map_err(|e| format!("Failed to record debug error: {}", e))?;
    // Ring buffer: keep only the newest DEBUG_ERRORS_MAX_ROWS.
    tx.execute(
        "DELETE FROM debug_errors WHERE id NOT IN (
             SELECT id FROM debug_errors ORDER BY id DESC LIMIT ?1
         )",
        params![DEBUG_ERRORS_MAX_ROWS],
    )
    .map_err(|e| format!("Failed to trim debug error log: {}", e))?;
    tx.commit()
        .map_err(|e| format!("Failed to record debug error: {}", e))?;
    Ok(())
}

/// Recent captured errors, newest first, capped at `limit` (default 100).
pub fn debug_error_list(conn: &Connection, limit: i64) -> Result<Vec<DebugErrorRow>, String> {
    let mut stmt = conn
        .prepare(
            "SELECT id, message, stack, source, app_version, created_at
             FROM debug_errors ORDER BY id DESC LIMIT ?1",
        )
        .map_err(|e| format!("Failed to prepare debug error list: {}", e))?;
    let rows = stmt
        .query_map(params![limit], |row| {
            Ok(DebugErrorRow {
                id: row.get(0)?,
                message: row.get(1)?,
                stack: row.get(2)?,
                source: row.get(3)?,
                app_version: row.get(4)?,
                created_at: row.get(5)?,
            })
        })
        .map_err(|e| format!("Failed to list debug errors: {}", e))?;
    rows.collect::<Result<Vec<_>, _>>()
        .map_err(|e| format!("Failed to read debug error rows: {}", e))
}

/// Clear the whole debug error log (Settings → Diagnostics' Clear button).
pub fn debug_error_clear(conn: &Connection) -> Result<(), String> {
    conn.execute("DELETE FROM debug_errors", [])
        .map_err(|e| format!("Failed to clear debug error log: {}", e))?;
    Ok(())
}

// ── Terminal kill attribution (postmortem card 5) ───────────────────────────
// During the hunt an ad hoc kill-log instantly exposed the app's own reaper
// killing live agents. That log is now permanent: EVERY PTY kill site records
// who killed the session, why, and when, and terminal_session_stats reports it.

/// One recorded kill. `caller` is the code path (e.g. "terminal_kill",
/// "reaper: conversation deleted"); `reason` is the human-readable why.
#[derive(Debug, Clone, PartialEq)]
pub struct TerminalKillRow {
    pub session_id: String,
    pub reason: String,
    pub caller: Option<String>,
    pub at_ms: i64,
}

/// Record (or overwrite) the kill attribution for a session. The LAST kill
/// wins — a session can only be killed once, and a later record means an
/// earlier one raced and lost.
pub fn terminal_kill_record(
    conn: &Connection,
    session_id: &str,
    reason: &str,
    caller: Option<&str>,
    at_ms: i64,
) -> Result<(), String> {
    conn.execute(
        "INSERT INTO terminal_kills (session_id, reason, caller, at_ms)
         VALUES (?1, ?2, ?3, ?4)
         ON CONFLICT(session_id) DO UPDATE SET
             reason = excluded.reason,
             caller = excluded.caller,
             at_ms = excluded.at_ms",
        params![session_id, reason, caller, at_ms],
    )
    .map_err(|e| format!("Failed to record kill for terminal session {}: {}", session_id, e))?;
    Ok(())
}

/// The recorded kill attribution for a session, if any.
pub fn terminal_kill_get(conn: &Connection, session_id: &str) -> Result<Option<TerminalKillRow>, String> {
    conn.query_row(
        "SELECT session_id, reason, caller, at_ms FROM terminal_kills WHERE session_id = ?1",
        params![session_id],
        |row| {
            Ok(TerminalKillRow {
                session_id: row.get(0)?,
                reason: row.get(1)?,
                caller: row.get(2)?,
                at_ms: row.get(3)?,
            })
        },
    )
    .map(Some)
    .or_else(|e| match e {
        rusqlite::Error::QueryReturnedNoRows => Ok(None),
        other => Err(format!("Failed to read kill attribution for {}: {}", session_id, other)),
    })
}

// Cap the persisted log per session: a runaway `yes` must not grow the user's
// disk without bound. The trim keeps the newest ~128 chunks (~1MB at the 8KB
// read size), triggered once the line count reaches KEEP + TRIM_EVERY so the
// rewrite happens at most every 64 appends (mirroring the old chunk-row cadence).
const TERMINAL_OUTPUT_TRIM_EVERY: i64 = 64;
const TERMINAL_OUTPUT_KEEP_CHUNKS: i64 = 128;
const TERMINAL_OUTPUT_MAX_BYTES: i64 = 1_000_000;

/// Append one output chunk (base64, exactly as emitted to the frontend) to the
/// session's disk file, tracking the line count + size in the db row. The cap
/// keeps the newest ~128 chunks (lines): once the line count reaches KEEP +
/// TRIM_EVERY the file is rewritten to the newest KEEP lines — the same cadence
/// and retention the old chunk-row trim used.
pub fn terminal_output_append(
    conn: &Connection,
    blobs: &Path,
    session_id: &str,
    chunk: &str,
) -> Result<(), String> {
    let file = terminal_output_file(blobs, session_id);
    // Append the chunk as one line (base64 has no embedded newlines).
    let line = format!("{}\n", chunk);
    let appended = line.len() as i64;
    let append_to = fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(&file);
    use std::io::Write;
    match append_to {
        Ok(mut f) => f
            .write_all(line.as_bytes())
            .map_err(|e| format!("Failed to append terminal output for {}: {}", session_id, e))?,
        Err(e) => return Err(format!("Failed to open terminal output file for {}: {}", session_id, e)),
    }

    // Track lines + size in the db row (upsert, then read back the counts).
    conn.execute(
        "INSERT INTO terminal_output_files (session_id, lines, size)
         VALUES (?1, 1, ?2)
         ON CONFLICT(session_id) DO UPDATE SET
             lines = terminal_output_files.lines + 1,
             size  = terminal_output_files.size + ?2",
        params![session_id, appended],
    )
    .map_err(|e| format!("Failed to track terminal output for {}: {}", session_id, e))?;

    // Cap: once the line count reaches KEEP + TRIM_EVERY, rewrite to the newest
    // KEEP lines. Mirrors the old trim-every-64 / keep-128 chunk-row cadence so
    // a runaway `yes` can't grow the file without bound (the newest ~1MB stays).
    // A secondary byte-cap trigger fires when there are MORE than KEEP lines AND
    // the file exceeds TERMINAL_OUTPUT_MAX_BYTES (pathologically large chunks),
    // trimming to the newest KEEP — never below KEEP, so the tail always survives.
    let (lines, size): (i64, i64) = conn
        .query_row(
            "SELECT lines, size FROM terminal_output_files WHERE session_id = ?1",
            params![session_id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .unwrap_or((0, 0));
    if lines >= TERMINAL_OUTPUT_KEEP_CHUNKS + TERMINAL_OUTPUT_TRIM_EVERY
        || (size > TERMINAL_OUTPUT_MAX_BYTES && lines > TERMINAL_OUTPUT_KEEP_CHUNKS)
    {
        terminal_output_trim(conn, blobs, session_id, TERMINAL_OUTPUT_KEEP_CHUNKS)?;
    }
    Ok(())
}

/// Rewrite the session's disk file to its newest `keep` lines (chunks) and
/// update the tracked lines + size. The dropped oldest lines never come back.
fn terminal_output_trim(
    conn: &Connection,
    blobs: &Path,
    session_id: &str,
    keep: i64,
) -> Result<(), String> {
    let file = terminal_output_file(blobs, session_id);
    let content = fs::read_to_string(&file).unwrap_or_default();
    let lines: Vec<&str> = content.split('\n').filter(|l| !l.is_empty()).collect();
    if (lines.len() as i64) <= keep {
        // Nothing to drop — but still recompute the size so it stays accurate.
        let size = content.len() as i64;
        conn.execute(
            "UPDATE terminal_output_files SET lines = ?1, size = ?2 WHERE session_id = ?3",
            params![lines.len() as i64, size, session_id],
        )
        .map_err(|e| format!("Failed to update terminal output size for {}: {}", session_id, e))?;
        return Ok(());
    }
    let drop = lines.len() as i64 - keep;
    let kept: Vec<&str> = lines[(drop as usize)..].to_vec();
    let mut new_content = kept.join("\n");
    if !new_content.is_empty() {
        new_content.push('\n');
    }
    fs::write(&file, new_content.as_bytes())
        .map_err(|e| format!("Failed to trim terminal output file for {}: {}", session_id, e))?;
    let size = new_content.len() as i64;
    conn.execute(
        "UPDATE terminal_output_files SET lines = ?1, size = ?2 WHERE session_id = ?3",
        params![kept.len() as i64, size, session_id],
    )
    .map_err(|e| format!("Failed to update terminal output size for {}: {}", session_id, e))?;
    Ok(())
}

/// The full persisted log, oldest first, as base64 chunks — reassembled from
/// the session's disk file (one chunk per line). Concatenating the chunks
/// yields the same base64 stream the old chunk-rows did (each chunk's length is
/// a multiple of 4, so the concatenation is valid base64 for atob).
pub fn terminal_output_get(
    conn: &Connection,
    blobs: &Path,
    session_id: &str,
) -> Result<Vec<String>, String> {
    // If this session was never migrated (legacy chunk rows only), read those
    // instead so the boot-migration window never loses history.
    let migrated: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM terminal_output_files WHERE session_id = ?1",
            params![session_id],
            |row| row.get(0),
        )
        .unwrap_or(0);
    if migrated == 0 {
        let legacy: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM terminal_output WHERE session_id = ?1",
                params![session_id],
                |row| row.get(0),
            )
            .unwrap_or(0);
        if legacy > 0 {
            let mut stmt = conn
                .prepare("SELECT chunk FROM terminal_output WHERE session_id = ?1 ORDER BY seq ASC")
                .map_err(|e| format!("Failed to prepare output read for {}: {}", session_id, e))?;
            let rows = stmt
                .query_map(params![session_id], |row| row.get::<_, String>(0))
                .map_err(|e| format!("Failed to read output for {}: {}", session_id, e))?;
            return rows
                .collect::<Result<Vec<_>, _>>()
                .map_err(|e| format!("Failed to read output rows for {}: {}", session_id, e));
        }
    }
    let file = terminal_output_file(blobs, session_id);
    let content = fs::read_to_string(&file).unwrap_or_default();
    Ok(content
        .split('\n')
        .filter(|l| !l.is_empty())
        .map(String::from)
        .collect())
}

/// Startup reconcile: any session whose exit code was never recorded was killed
/// by the previous run's teardown (or a crash) — mark it interrupted so the
/// history is honest. Safe to run at startup only: the registries are empty
/// then, so no live session can be mis-marked.
pub fn terminal_sessions_mark_interrupted(conn: &Connection) -> Result<(), String> {
    conn.execute(
        "UPDATE terminal_sessions SET exit_code = -1 WHERE exit_code IS NULL",
        [],
    )
    .map_err(|e| format!("Failed to reconcile terminal sessions: {}", e))?;
    Ok(())
}

/// RC-9 session reaper: dead sessions (exit recorded) older than
/// TERMINAL_SESSION_RETAIN_MS are deleted (metadata + disk file + size row),
/// and the total session count is capped at TERMINAL_SESSION_MAX (oldest dead
/// first) so a long-lived install can't accumulate unbounded session history.
/// Live sessions (exit_code NULL) are never touched.
const TERMINAL_SESSION_RETAIN_MS: i64 = 30 * 24 * 60 * 60 * 1000; // 30 days
const TERMINAL_SESSION_MAX: i64 = 200;

/// Collect the ids of sessions that the next DELETE would remove, so their disk
/// files can be cleaned up alongside the rows.
fn terminal_sessions_to_reap(conn: &Connection, now_ms: i64) -> Result<Vec<String>, String> {
    let mut stmt = conn
        .prepare(
            "SELECT id FROM terminal_sessions
             WHERE exit_code IS NOT NULL AND last_active_at < ?1
             UNION
             SELECT id FROM terminal_sessions WHERE exit_code IS NOT NULL AND id IN (
                 SELECT id FROM terminal_sessions WHERE exit_code IS NOT NULL
                 ORDER BY last_active_at ASC LIMIT (
                     SELECT MAX(0, COUNT(*) - ?2) FROM terminal_sessions
                 )
             )",
        )
        .map_err(|e| format!("Failed to plan terminal session reap: {}", e))?;
    let rows = stmt
        .query_map(params![now_ms - TERMINAL_SESSION_RETAIN_MS, TERMINAL_SESSION_MAX], |row| {
            row.get::<_, String>(0)
        })
        .map_err(|e| format!("Failed to read reap plan: {}", e))?;
    rows.collect::<Result<Vec<_>, _>>()
        .map_err(|e| format!("Failed to collect reap ids: {}", e))
}

pub fn terminal_sessions_reap(conn: &Connection, blobs: &Path, now_ms: i64) -> Result<(), String> {
    // Gather the ids BEFORE deleting so their disk files go with them.
    let reap_ids = terminal_sessions_to_reap(conn, now_ms)?;
    // Delete dead sessions past the retention window (their output goes too).
    conn.execute(
        "DELETE FROM terminal_sessions WHERE exit_code IS NOT NULL AND last_active_at < ?1",
        params![now_ms - TERMINAL_SESSION_RETAIN_MS],
    )
    .map_err(|e| format!("Failed to reap old terminal sessions: {}", e))?;
    // Cap the total: drop the oldest DEAD sessions beyond the cap.
    let count: i64 = conn
        .query_row("SELECT COUNT(*) FROM terminal_sessions", [], |row| row.get(0))
        .map_err(|e| format!("Failed to count terminal sessions: {}", e))?;
    if count > TERMINAL_SESSION_MAX {
        conn.execute(
            "DELETE FROM terminal_sessions WHERE exit_code IS NOT NULL AND id IN (
                 SELECT id FROM terminal_sessions WHERE exit_code IS NOT NULL
                 ORDER BY last_active_at ASC LIMIT ?1)",
            params![count - TERMINAL_SESSION_MAX],
        )
        .map_err(|e| format!("Failed to cap terminal sessions: {}", e))?;
    }
    // Drop the disk files + size rows + any legacy chunk rows for the reaped
    // sessions, and any orphaned output left from a pre-offload db.
    for id in &reap_ids {
        let _ = fs::remove_file(terminal_output_file(blobs, id));
    }
    conn.execute(
        "DELETE FROM terminal_output_files WHERE session_id NOT IN (SELECT id FROM terminal_sessions)",
        [],
    )
    .map_err(|e| format!("Failed to reap orphaned terminal output files: {}", e))?;
    conn.execute(
        "DELETE FROM terminal_output WHERE session_id NOT IN (SELECT id FROM terminal_sessions)",
        [],
    )
    .map_err(|e| format!("Failed to reap orphaned terminal output: {}", e))?;
    // 🔴 …and the kill-attribution rows, which used to outlive their session
    // forever. terminal_kills is deleted eagerly ONLY by terminal_session_delete
    // (the explicit "delete this session" path). Every other kill route —
    // pty_kill, kill_all (app quit, shell PTYs) and kill_all_app_ptys (app quit,
    // .aip PTYs) — records the kill but deliberately leaves the session row alive
    // to be reaped later. So each Launch terminal still running at quit (a very
    // common case: "app quit" is one of the recorded reasons) left a
    // terminal_kills row that was orphaned the moment its session aged out of the
    // 30-day window or the 200-row cap. Rows are tiny, so this was slow unbounded
    // growth rather than a size problem — but it never stopped. Same orphan
    // predicate as the two cleanups above, so it also sweeps rows already leaked
    // by earlier versions.
    conn.execute(
        "DELETE FROM terminal_kills WHERE session_id NOT IN (SELECT id FROM terminal_sessions)",
        [],
    )
    .map_err(|e| format!("Failed to reap orphaned terminal kills: {}", e))?;
    Ok(())
}

// ── Tauri commands (thin wrappers; names mirror the desktop.ts bridge) ───────

#[tauri::command]
pub async fn db_list(
    app: tauri::AppHandle,
    state: tauri::State<'_, DbState>,
    domain: String,
) -> Result<Vec<String>, String> {
    with_db(app, state.0.clone(), move |conn, _| list_items(conn, &domain)).await
}

#[tauri::command]
pub async fn db_get(
    app: tauri::AppHandle,
    state: tauri::State<'_, DbState>,
    domain: String,
    id: String,
) -> Result<Option<String>, String> {
    with_db(app, state.0.clone(), move |conn, app| {
        let blobs = blobs_dir(app)?;
        get_item(conn, &domain, &id, Some(&blobs))
    })
    .await
}

/// The newest few messages of a conversation — the instant first paint of a long chat
/// (see `get_tail`). DISPLAY ONLY: never what the engine builds a request from.
/// Budgets are clamped here so a bad caller cannot turn it back into a full read.
#[tauri::command]
pub async fn db_get_tail(
    app: tauri::AppHandle,
    state: tauri::State<'_, DbState>,
    domain: String,
    id: String,
    max_messages: i64,
    max_bytes: i64,
) -> Result<Option<String>, String> {
    let max_messages = max_messages.clamp(1, 200) as usize;
    let max_bytes = max_bytes.clamp(0, 8 * 1024 * 1024) as usize;
    with_db(app, state.0.clone(), move |conn, app| {
        let blobs = blobs_dir(app)?;
        get_tail(conn, &domain, &id, max_messages, max_bytes, Some(&blobs))
    })
    .await
}

#[tauri::command]
pub async fn db_get_all(
    app: tauri::AppHandle,
    state: tauri::State<'_, DbState>,
    domain: String,
) -> Result<Vec<String>, String> {
    with_db(app, state.0.clone(), move |conn, app| {
        // Resolve scoped_data whole-value pointers and kanban attachment
        // pointers before the rows reach the UI (the Kanban store preloads
        // boards fully in memory here; scoped_data loads all keys here).
        let blobs = blobs_dir(app)?;
        let rows = get_all_items(conn, &domain)?;
        Ok(rows
            .into_iter()
            .map(|r| resolve_item_data(&domain, &r, Some(&blobs)))
            .collect())
    })
    .await
}

#[tauri::command]
pub async fn db_upsert(
    app: tauri::AppHandle,
    state: tauri::State<'_, DbState>,
    domain: String,
    id: String,
    data: String,
) -> Result<(), String> {
    with_db(app, state.0.clone(), move |conn, app| {
        let blobs = blobs_dir(app)?;
        upsert_item(conn, &domain, &id, &data, Some(&blobs))
    })
    .await
}

/// The incremental streaming write (RC-1): `item` is the conversation WITHOUT
/// its messages; `messages` are ONLY the changed rows; `total` is the new
/// message count. A streamed token writes one small row, never the whole
/// conversation.
#[tauri::command]
pub async fn db_upsert_messages(
    app: tauri::AppHandle,
    state: tauri::State<'_, DbState>,
    domain: String,
    id: String,
    item: String,
    messages: Vec<MessageRow>,
    total: i64,
) -> Result<(), String> {
    with_db(app, state.0.clone(), move |conn, app| {
        let blobs = blobs_dir(app)?;
        upsert_item_messages(conn, &domain, &id, &item, &messages, total, Some(&blobs))
    })
    .await
}

#[tauri::command]
pub async fn db_patch_meta(
    app: tauri::AppHandle,
    state: tauri::State<'_, DbState>,
    domain: String,
    id: String,
    patch: String,
) -> Result<(), String> {
    with_db(app, state.0.clone(), move |conn, app| {
        let blobs = blobs_dir(app)?;
        patch_item_meta(conn, &domain, &id, &patch, Some(&blobs))
    })
    .await
}

#[tauri::command]
pub async fn db_delete(
    app: tauri::AppHandle,
    state: tauri::State<'_, DbState>,
    domain: String,
    id: String,
) -> Result<(), String> {
    with_db(app, state.0.clone(), move |conn, _| delete_item(conn, &domain, &id)).await
}

#[tauri::command]
pub async fn db_bulk_upsert(
    app: tauri::AppHandle,
    state: tauri::State<'_, DbState>,
    domain: String,
    items: Vec<BulkItem>,
) -> Result<(), String> {
    with_db(app, state.0.clone(), move |conn, app| {
        let blobs = blobs_dir(app)?;
        bulk_upsert_items(conn, &domain, &items, Some(&blobs))
    })
    .await
}

#[tauri::command]
pub async fn db_search(
    app: tauri::AppHandle,
    state: tauri::State<'_, DbState>,
    domain: String,
    query: String,
) -> Result<Vec<String>, String> {
    with_db(app, state.0.clone(), move |conn, _| search_items(conn, &domain, &query)).await
}

// ── WAL checkpoint + backups (RC-4 / RC-5) ────────────────────────────────────

/// Checkpoint the WAL into the main db file (TRUNCATE zeroes the -wal file).
/// Called by the quit handshake and periodically by the frontend, so the WAL
/// can never sit at 13.9MB uncheckpointed after a clean quit again.
#[tauri::command]
pub async fn db_checkpoint(
    app: tauri::AppHandle,
    state: tauri::State<'_, DbState>,
) -> Result<(), String> {
    with_db(app, state.0.clone(), |conn, _| {
        checkpoint_wal(conn)?;
        Ok(())
    })
    .await
}

/// How many backups to keep (RC-5 rotation).
pub const BACKUP_KEEP: usize = 14;

/// Run a consistent backup via VACUUM INTO — ONE self-contained file, no -wal
/// dependency (copying chatoss.db alone is exactly the WAL-unsafe copy this
/// replaces). Rotates to the newest BACKUP_KEEP files. Returns the backup path.
pub fn run_backup(conn: &Connection, backups_dir: &Path) -> Result<String, String> {
    fs::create_dir_all(backups_dir)
        .map_err(|e| format!("Failed to create {}: {}", backups_dir.display(), e))?;
    let stamp = chrono::Utc::now().format("%Y-%m-%d").to_string();
    let path = backups_dir.join(format!("chatoss-{}.db", stamp));
    // VACUUM INTO refuses to overwrite an existing file — remove a same-day
    // backup first so the nightly run replaces it.
    if path.exists() {
        fs::remove_file(&path).map_err(|e| format!("Failed to replace {}: {}", path.display(), e))?;
    }
    conn.execute("VACUUM INTO ?1", params![path.to_string_lossy().to_string()])
        .map_err(|e| format!("Failed to back up the database: {}", e))?;
    // Rotate: keep the newest BACKUP_KEEP, drop the rest.
    let mut backups: Vec<PathBuf> = fs::read_dir(backups_dir)
        .map_err(|e| format!("Failed to list backups: {}", e))?
        .filter_map(|entry| entry.ok().map(|e| e.path()))
        .filter(|p| {
            p.file_name()
                .and_then(|n| n.to_str())
                .map(|n| n.starts_with("chatoss-") && n.ends_with(".db"))
                .unwrap_or(false)
        })
        .collect();
    backups.sort();
    while backups.len() > BACKUP_KEEP {
        if let Some(oldest) = backups.first() {
            let _ = fs::remove_file(oldest);
            backups.remove(0);
        }
    }
    Ok(path.to_string_lossy().to_string())
}

/// The newest backup's mtime (ms epoch), or null when none exists — the
/// Settings "last backup" line.
pub fn last_backup_at(backups_dir: &Path) -> Option<i64> {
    let mut newest: Option<(i64, PathBuf)> = None;
    let entries = fs::read_dir(backups_dir).ok()?;
    for entry in entries.flatten() {
        let path = entry.path();
        let name = path.file_name().and_then(|n| n.to_str()).unwrap_or("");
        if !(name.starts_with("chatoss-") && name.ends_with(".db")) {
            continue;
        }
        if let Ok(meta) = entry.metadata() {
            if let Ok(modified) = meta.modified() {
                if let Ok(ms) = modified.duration_since(std::time::UNIX_EPOCH) {
                    let ms = ms.as_millis() as i64;
                    if newest.as_ref().map(|(t, _)| ms > *t).unwrap_or(true) {
                        newest = Some((ms, path));
                    }
                }
            }
        }
    }
    newest.map(|(t, _)| t)
}

#[tauri::command]
pub async fn db_backup(
    app: tauri::AppHandle,
    state: tauri::State<'_, DbState>,
) -> Result<String, String> {
    // The backups path only depends on the app-data dir, but VACUUM INTO is a
    // full-database copy — resolve the path INSIDE the closure so nothing disk
    // touching runs on the worker (check-async-blocking).
    with_db(app, state.0.clone(), move |conn, app| {
        let base = app
            .path()
            .app_data_dir()
            .map_err(|e| format!("Failed to resolve the Application Support directory: {}", e))?;
        let backups = base.join("Backups");
        run_backup(conn, &backups)
    })
    .await
}

#[tauri::command]
pub async fn db_last_backup(
    app: tauri::AppHandle,
) -> Result<Option<i64>, String> {
    // Directory scan (fs::read_dir + metadata) — blocking pool, like every
    // other disk-touching async command (check-async-blocking).
    tauri::async_runtime::spawn_blocking(move || {
        let base = app
            .path()
            .app_data_dir()
            .map_err(|e| format!("Failed to resolve the Application Support directory: {}", e))?;
        Ok(last_backup_at(&base.join("Backups")))
    })
    .await
    .map_err(|e| format!("db_last_backup task failed: {}", e))?
}

#[tauri::command]
pub async fn db_get_flag(
    app: tauri::AppHandle,
    state: tauri::State<'_, DbState>,
    key: String,
) -> Result<Option<String>, String> {
    with_db(app, state.0.clone(), move |conn, _| get_flag(conn, &key)).await
}

#[tauri::command]
pub async fn db_set_flag(
    app: tauri::AppHandle,
    state: tauri::State<'_, DbState>,
    key: String,
    value: String,
) -> Result<(), String> {
    with_db(app, state.0.clone(), move |conn, _| set_flag(conn, &key, &value)).await
}

/// Atomically claim a kv flag across all windows. Returns true iff this call
/// created the row (the caller won the claim), false if it already existed.
/// Backs the Auto + background-task schedulers' cross-window run dedupe. See
/// `claim_flag`.
#[tauri::command]
pub async fn db_claim_flag(
    app: tauri::AppHandle,
    state: tauri::State<'_, DbState>,
    key: String,
    value: String,
) -> Result<bool, String> {
    with_db(app, state.0.clone(), move |conn, _| claim_flag(conn, &key, &value)).await
}

#[tauri::command]
pub async fn db_delete_flag(
    app: tauri::AppHandle,
    state: tauri::State<'_, DbState>,
    key: String,
) -> Result<(), String> {
    with_db(app, state.0.clone(), move |conn, _| delete_flag(conn, &key)).await
}

// ── Picked-roots persistence for .aip apps (headless file access) ─────────────
// A .aip app's `files.*` is confined to folders the user picked via
// `files.pickFolder()`. Those roots live in the JS bridge's in-memory
// `pickedRoots` set, which dies with the session — so a HEADLESS background
// session (no window, fresh bridge) started with NO roots can't touch the
// folders the user already picked, even though the user already consented.
//
// These two commands persist the picked roots per app under the kv table so a
// fresh headless session can seed its `pickedRoots` from them on boot. The keys
// are HOST-written only — an app can never add roots headless (`pickFolder` is
// window-only), so restoring previously-picked roots is consent-preserving:
// the user picked each root through a native dialog in a prior visible run.
// See lib/appBridge.ts buildAppBridge (seed pickedRoots) + savePickedRoots.
//
// The value is a JSON array of absolute path strings; an empty/missing value is
// an empty list (a fresh app, or one whose pick was never persisted).

/// Persist this app's picked roots (a JSON array of absolute paths). Called
/// fire-and-forget after every successful `files.pickFolder`. Overwrites the
/// whole list each time (the bridge sends `Array.from(pickedRoots)`).
#[tauri::command]
pub async fn save_picked_roots(
    app: tauri::AppHandle,
    state: tauri::State<'_, DbState>,
    app_id: String,
    roots: Vec<String>,
) -> Result<(), String> {
    let key = format!("picked_roots:{}", app_id);
    let value = serde_json::to_string(&roots).map_err(|e| format!("Failed to encode picked roots: {}", e))?;
    with_db(app, state.0.clone(), move |conn, _| set_flag(conn, &key, &value)).await
}

/// Load this app's persisted picked roots. Returns an empty Vec when the app has
/// none yet (fresh app) or the stored value is unparseable (treated as none — a
/// corrupt row never blocks file access, it just drops to the empty set).
#[tauri::command]
pub async fn load_picked_roots(
    app: tauri::AppHandle,
    state: tauri::State<'_, DbState>,
    app_id: String,
) -> Result<Vec<String>, String> {
    let key = format!("picked_roots:{}", app_id);
    let raw = with_db(app, state.0.clone(), move |conn, _| get_flag(conn, &key)).await?;
    match raw {
        Some(raw) => serde_json::from_str::<Vec<String>>(&raw)
            .map_err(|e| format!("Failed to decode picked roots: {}", e)),
        None => Ok(Vec::new()),
    }
}

// ---------------------------------------------------------------------------
// Tests — an in-memory db exercising the exact invariants the frontend's lazy
// loading depends on: meta never contains messages, patch_item_meta never
// destroys them, bulk upsert is transactional, search finds message content.
// ---------------------------------------------------------------------------
#[cfg(test)]
mod db_tests {
    use super::*;

    fn test_conn() -> Connection {
        let conn = Connection::open_in_memory().expect("open in-memory db");
        // WAL doesn't apply in-memory; run the schema DDL directly.
        conn.execute_batch(SCHEMA).expect("create schema");
        conn
    }

    const CONVO: &str = r#"{"id":"c1","title":"Hello","updatedAt":111,"createdAt":100,"messages":[{"role":"user","content":"hi there"},{"role":"assistant","content":"hello!"}]}"#;

    #[test]
    fn upsert_strips_messages_from_meta_and_counts_them() {
        let conn = test_conn();
        upsert_item(&conn, "chat", "c1", CONVO, None).unwrap();

        let metas = list_items(&conn, "chat").unwrap();
        assert_eq!(metas.len(), 1);
        let meta: serde_json::Value = serde_json::from_str(&metas[0]).unwrap();
        assert_eq!(meta.get("messages"), None, "meta must not carry messages");
        assert_eq!(meta["messageCount"], 2);
        assert_eq!(meta["title"], "Hello");

        // Full data is intact (re-attached from the messages table).
        let data = get_item(&conn, "chat", "c1", None).unwrap().unwrap();
        let full: serde_json::Value = serde_json::from_str(&data).unwrap();
        assert_eq!(full["messages"].as_array().unwrap().len(), 2);
        assert_eq!(full["messages"][0]["content"], "hi there");
    }

    #[test]
    fn upsert_strips_runtime_flags_from_data() {
        let conn = test_conn();
        let with_flags = r#"{"id":"c2","updatedAt":5,"messagesLoaded":true,"messageCount":9,"messages":[]}"#;
        upsert_item(&conn, "chat", "c2", with_flags, None).unwrap();
        let data = get_item(&conn, "chat", "c2", None).unwrap().unwrap();
        let full: serde_json::Value = serde_json::from_str(&data).unwrap();
        assert_eq!(full.get("messagesLoaded"), None);
        assert_eq!(full.get("messageCount"), None);
    }

    #[test]
    fn patch_meta_preserves_messages() {
        let conn = test_conn();
        upsert_item(&conn, "chat", "c1", CONVO, None).unwrap();

        // Rename via a stub-shaped patch (carries runtime flags + empty messages —
        // exactly what a lazily-stubbed sidebar item looks like).
        let patch = r#"{"id":"c1","title":"Renamed","updatedAt":222,"messages":[],"messagesLoaded":false,"messageCount":2}"#;
        patch_item_meta(&conn, "chat", "c1", patch, None).unwrap();

        let data = get_item(&conn, "chat", "c1", None).unwrap().unwrap();
        let full: serde_json::Value = serde_json::from_str(&data).unwrap();
        assert_eq!(full["title"], "Renamed");
        assert_eq!(
            full["messages"].as_array().unwrap().len(),
            2,
            "patching meta must never touch messages"
        );

        // Meta reflects the rename and the (recomputed) count.
        let metas = list_items(&conn, "chat").unwrap();
        let meta: serde_json::Value = serde_json::from_str(&metas[0]).unwrap();
        assert_eq!(meta["title"], "Renamed");
        assert_eq!(meta["messageCount"], 2);
    }

    #[test]
    fn patch_meta_on_missing_row_creates_item_with_empty_messages() {
        let conn = test_conn();
        patch_item_meta(&conn, "chat", "ghost", r#"{"id":"ghost","title":"New","updatedAt":1}"#, None).unwrap();
        let data = get_item(&conn, "chat", "ghost", None).unwrap().unwrap();
        let full: serde_json::Value = serde_json::from_str(&data).unwrap();
        assert_eq!(full["title"], "New");
        assert_eq!(full["messages"].as_array().unwrap().len(), 0);
    }

    #[test]
    fn list_orders_by_updated_at_desc_and_delete_removes() {
        let conn = test_conn();
        upsert_item(&conn, "chat", "old", r#"{"id":"old","updatedAt":1,"messages":[]}"#, None).unwrap();
        upsert_item(&conn, "chat", "new", r#"{"id":"new","updatedAt":9,"messages":[]}"#, None).unwrap();
        let metas = list_items(&conn, "chat").unwrap();
        let first: serde_json::Value = serde_json::from_str(&metas[0]).unwrap();
        assert_eq!(first["id"], "new");

        delete_item(&conn, "chat", "new").unwrap();
        assert_eq!(list_items(&conn, "chat").unwrap().len(), 1);
        assert_eq!(get_item(&conn, "chat", "new", None).unwrap(), None);
    }

    #[test]
    fn domains_are_isolated() {
        let conn = test_conn();
        upsert_item(&conn, "chat", "x", r#"{"id":"x","updatedAt":1,"messages":[]}"#, None).unwrap();
        assert_eq!(list_items(&conn, "code_chats").unwrap().len(), 0);
    }

    #[test]
    fn bulk_upsert_writes_all_rows() {
        let mut conn = test_conn();
        let items: Vec<BulkItem> = (0..50)
            .map(|i| BulkItem {
                id: format!("c{}", i),
                data: format!(r#"{{"id":"c{}","updatedAt":{},"messages":[{{"role":"user","content":"m{}"}}]}}"#, i, i, i),
            })
            .collect();
        bulk_upsert_items(&mut conn, "code_chats", &items, None).unwrap();
        assert_eq!(list_items(&conn, "code_chats").unwrap().len(), 50);
        // Re-running converges (idempotent per id).
        bulk_upsert_items(&mut conn, "code_chats", &items, None).unwrap();
        assert_eq!(list_items(&conn, "code_chats").unwrap().len(), 50);
    }

    #[test]
    fn search_finds_message_content_and_escapes_wildcards() {
        let conn = test_conn();
        upsert_item(&conn, "chat", "c1", CONVO, None).unwrap();
        upsert_item(&conn, "chat", "c2", r#"{"id":"c2","updatedAt":2,"messages":[{"role":"user","content":"100% coverage"}]}"#, None).unwrap();

        let hits = search_items(&conn, "chat", "hi there").unwrap();
        assert_eq!(hits, vec!["c1".to_string()]);

        // A literal % must not act as a wildcard.
        let hits = search_items(&conn, "chat", "100% cov").unwrap();
        assert_eq!(hits, vec!["c2".to_string()]);
        let miss = search_items(&conn, "chat", "100% zzz").unwrap();
        assert!(miss.is_empty());

        // ASCII case-insensitive, matching the old in-memory toLowerCase search.
        let hits = search_items(&conn, "chat", "HELLO").unwrap();
        assert_eq!(hits, vec!["c1".to_string()]); // matches c1's title "Hello" + message "hello!"
    }

    #[test]
    fn flags_roundtrip() {
        let conn = test_conn();
        assert_eq!(get_flag(&conn, "content_migrated").unwrap(), None);
        set_flag(&conn, "content_migrated", "2026-07-02").unwrap();
        assert_eq!(
            get_flag(&conn, "content_migrated").unwrap(),
            Some("2026-07-02".to_string())
        );
        set_flag(&conn, "content_migrated", "later").unwrap();
        assert_eq!(get_flag(&conn, "content_migrated").unwrap(), Some("later".to_string()));
    }

    #[test]
    fn delete_flag_removes_the_row_and_is_idempotent() {
        let conn = test_conn();
        // The cross-session sub-agent in-flight registry writes one row per
        // spawn key and deletes it on settle — the delete must remove the row
        // and tolerate a missing one (a repeated clear is success).
        set_flag(&conn, "subagent_inflight:task:x|/repo", "{}").unwrap();
        assert!(get_flag(&conn, "subagent_inflight:task:x|/repo").unwrap().is_some());
        delete_flag(&conn, "subagent_inflight:task:x|/repo").unwrap();
        assert_eq!(get_flag(&conn, "subagent_inflight:task:x|/repo").unwrap(), None);
        // Idempotent: deleting an already-missing key is success, not an error.
        delete_flag(&conn, "subagent_inflight:task:x|/repo").unwrap();
        // Other keys are untouched.
        set_flag(&conn, "content_migrated", "2026-07-02").unwrap();
        delete_flag(&conn, "subagent_inflight:task:x|/repo").unwrap();
        assert_eq!(get_flag(&conn, "content_migrated").unwrap(), Some("2026-07-02".to_string()));
    }

    #[test]
    fn claim_flag_is_atomic_first_window_wins() {
        let conn = test_conn();
        // The Auto scheduler dedupes a scheduled occurrence across N open
        // windows with one claim per (automationId, occurrence) key. The claim
        // is a single INSERT … ON CONFLICT DO NOTHING under with_db's Mutex, so
        // concurrent callers are serialized and exactly one wins. Simulate the
        // 4 windows that produced the "daily task ran 4×" bug: all claim the
        // SAME occurrence key; only the first may fire.
        let key = "auto_ran::auto-1::2024-08-20";
        let mut wins = 0;
        for i in 0..4 {
            if claim_flag(&conn, key, &format!("win{i}")).unwrap() {
                wins += 1;
            }
        }
        assert_eq!(wins, 1, "exactly one of the 4 windows wins the claim");
        // The winner's value is kept; later losers did not overwrite it.
        assert_eq!(get_flag(&conn, key).unwrap().as_deref(), Some("win0"));
        // A different occurrence (the next day) is a fresh key → claimable.
        assert!(claim_flag(&conn, "auto_ran::auto-1::2024-08-21", "win0b").unwrap());
        // A different automation on the same day is independent → claimable.
        assert!(claim_flag(&conn, "auto_ran::auto-2::2024-08-20", "win2").unwrap());
        // Re-claiming an already-claimed key always loses.
        assert!(!claim_flag(&conn, key, "toolate").unwrap());
    }

    // ── Picked-roots persistence for .aip apps (headless file access) ──────────
    // save_picked_roots / load_picked_roots store a per-app JSON array of
    // absolute paths under the kv table (key "picked_roots:<app_id>"). This
    // test exercises the exact encoding + key format the commands use, against
    // the same set_flag/get_flag helpers, so a regression in the round-trip
    // fails here instead of in a headless .aip session that can't find its roots.

    #[test]
    fn picked_roots_roundtrip_per_app() {
        let conn = test_conn();
        let app_id = "com.example.coder";
        let key = format!("picked_roots:{}", app_id);

        // A fresh app has no persisted roots → load returns an empty Vec (the
        // command's None branch). Simulate it: get_flag is None → empty list.
        assert_eq!(get_flag(&conn, &key).unwrap(), None);

        // Persist two roots (the command serializes via serde_json::to_string).
        let roots = vec![
            "/Users/me/projects/app".to_string(),
            "/Users/me/Documents/notes".to_string(),
        ];
        let value = serde_json::to_string(&roots).unwrap();
        set_flag(&conn, &key, &value).unwrap();

        // Load round-trips the exact list (the command deserializes via
        // serde_json::from_str::<Vec<String>>).
        let raw = get_flag(&conn, &key).unwrap().unwrap();
        let decoded: Vec<String> = serde_json::from_str(&raw).unwrap();
        assert_eq!(decoded, roots);

        // Roots are isolated per app — a different app_id is a different key.
        let other_key = format!("picked_roots:com.example.other");
        assert_eq!(get_flag(&conn, &other_key).unwrap(), None);

        // Overwriting (a re-pick after adding a root) replaces the whole list,
        // not appends — the bridge sends Array.from(pickedRoots) each time.
        let updated = vec!["/Users/me/projects/app".to_string(), "/new/root".to_string()];
        let updated_value = serde_json::to_string(&updated).unwrap();
        set_flag(&conn, &key, &updated_value).unwrap();
        let raw2 = get_flag(&conn, &key).unwrap().unwrap();
        let decoded2: Vec<String> = serde_json::from_str(&raw2).unwrap();
        assert_eq!(decoded2, updated);
        assert_eq!(decoded2.len(), 2, "replaced, not appended");
    }

    #[test]
    fn picked_roots_empty_list_is_valid() {
        let conn = test_conn();
        let key = "picked_roots:com.example.empty";
        // An empty array is a valid value (an app that cleared its picks).
        set_flag(&conn, key, "[]").unwrap();
        let raw = get_flag(&conn, key).unwrap().unwrap();
        let decoded: Vec<String> = serde_json::from_str(&raw).unwrap();
        assert!(decoded.is_empty(), "an empty JSON array decodes to an empty Vec");
    }

    // ── Persistent terminal sessions ──────────────────────────────────────────

    #[test]
    fn terminal_session_roundtrip_and_list_order() {
        let conn = test_conn();
        terminal_session_upsert(&conn, "s1", "zsh -l", Some("/proj"), None, "shell", None, 100).unwrap();
        terminal_session_upsert(&conn, "s2", "codex", None, Some("term-coder"), "command", None, 200).unwrap();

        let rows = terminal_session_list(&conn).unwrap();
        assert_eq!(rows.len(), 2);
        // Newest first by last_active_at (== created_at until touched).
        assert_eq!(rows[0].id, "s2");
        assert_eq!(rows[0].app_id.as_deref(), Some("term-coder"));
        assert_eq!(rows[0].kind, "command");
        assert_eq!(rows[0].exit_code, None);
        assert_eq!(rows[1].id, "s1");
        assert_eq!(rows[1].cwd.as_deref(), Some("/proj"));
        assert_eq!(rows[1].kind, "shell");

        let got = terminal_session_get(&conn, "s1").unwrap().unwrap();
        assert_eq!(got.command, "zsh -l");
        assert_eq!(terminal_session_get(&conn, "ghost").unwrap(), None);
    }

    #[test]
    fn terminal_output_appends_in_order_and_concatenates() {
        let conn = test_conn();
        let blobs = temp_dir("term-appends");
        terminal_session_upsert(&conn, "s1", "zsh -l", None, None, "shell", None, 1).unwrap();
        terminal_output_append(&conn, &blobs, "s1", "aGVs").unwrap(); // "hel"
        terminal_output_append(&conn, &blobs, "s1", "bG8=").unwrap(); // "lo"
        let chunks = terminal_output_get(&conn, &blobs, "s1").unwrap();
        assert_eq!(chunks, vec!["aGVs".to_string(), "bG8=".to_string()]);
        // Concatenated base64 decodes to the original stream ("hello").
        assert_eq!(chunks.concat(), "aGVsbG8=");
        let _ = fs::remove_dir_all(&blobs);
    }

    #[test]
    fn terminal_output_trims_oldest_chunks_beyond_cap() {
        let conn = test_conn();
        let blobs = temp_dir("term-cap");
        terminal_session_upsert(&conn, "s1", "zsh -l", None, None, "shell", None, 1).unwrap();
        // 200 chunks of 8KB base64 ≈ 1.6MB — over the cap, so the oldest
        // chunks must be trimmed while the newest survive (the disk file keeps
        // the newest ~128 chunks once the line count reaches KEEP + TRIM_EVERY).
        let chunk = "A".repeat(8192);
        for _ in 0..200 {
            terminal_output_append(&conn, &blobs, "s1", &chunk).unwrap();
        }
        let chunks = terminal_output_get(&conn, &blobs, "s1").unwrap();
        assert!(chunks.len() < 200, "oldest chunks must be trimmed: {}", chunks.len());
        assert!(chunks.len() >= 128, "newest chunks must survive: {}", chunks.len());
        // The surviving tail is the END of the stream (order preserved).
        assert_eq!(chunks.last().unwrap(), &chunk);
        let _ = fs::remove_dir_all(&blobs);
    }

    #[test]
    fn terminal_session_touch_is_throttled_and_exit_recorded() {
        let conn = test_conn();
        terminal_session_upsert(&conn, "s1", "zsh -l", None, None, "shell", None, 100).unwrap();
        // Within the gap: no update.
        terminal_session_touch(&conn, "s1", 100 + 4_000, 5_000).unwrap();
        assert_eq!(terminal_session_get(&conn, "s1").unwrap().unwrap().last_active_at, 100);
        // Past the gap: updates.
        terminal_session_touch(&conn, "s1", 100 + 6_000, 5_000).unwrap();
        assert_eq!(terminal_session_get(&conn, "s1").unwrap().unwrap().last_active_at, 6_100);

        terminal_session_set_exit(&conn, "s1", 0).unwrap();
        assert_eq!(terminal_session_get(&conn, "s1").unwrap().unwrap().exit_code, Some(0));
    }

    #[test]
    fn terminal_session_delete_removes_metadata_and_output() {
        let conn = test_conn();
        let blobs = temp_dir("term-delete");
        terminal_session_upsert(&conn, "s1", "zsh -l", None, None, "shell", None, 1).unwrap();
        terminal_output_append(&conn, &blobs, "s1", "aGVs").unwrap();
        // The disk file exists while the session lives.
        assert!(blobs.join("terminal-s1").exists(), "disk file must exist after append");
        terminal_session_delete(&conn, &blobs, "s1").unwrap();
        assert_eq!(terminal_session_get(&conn, "s1").unwrap(), None);
        assert!(terminal_output_get(&conn, &blobs, "s1").unwrap().is_empty());
        // The disk file is cleaned up with the session.
        assert!(!blobs.join("terminal-s1").exists(), "disk file must be deleted with the session");
        let _ = fs::remove_dir_all(&blobs);
    }

    // 🔴 Regression: bg_ran:: claim rows were never deleted by anything — one per
    // scheduled occurrence of every background task, forever. Not deletable on
    // fire (they ARE the cross-window dedupe guard), so a TTL is the fix.
    #[test]
    fn kv_purge_drops_only_stale_claim_rows() {
        let conn = test_conn();
        let now = 10 * KV_CLAIM_RETAIN_MS;
        // Stale: claimed longer ago than the retention window.
        set_flag(&conn, "bg_ran::rec1::task1::occ1", &(now - KV_CLAIM_RETAIN_MS - 1).to_string()).unwrap();
        // Fresh: still inside the window — other windows may still read it.
        set_flag(&conn, "bg_ran::rec1::task1::occ2", &(now - 1_000).to_string()).unwrap();
        // An unrelated flag must never be touched, however old.
        set_flag(&conn, "some.other.flag", "1").unwrap();
        // 🔴 `_` is a LIKE wildcard, so a LIKE-based prefix match would also eat
        // this key. substr-based matching must leave it alone.
        set_flag(&conn, "bgXran::rec1::task1::occ1", "1").unwrap();

        let deleted = kv_purge_stale_claims(&conn, now).unwrap();
        assert_eq!(deleted, 1, "exactly the one stale claim is swept");
        assert_eq!(get_flag(&conn, "bg_ran::rec1::task1::occ1").unwrap(), None, "stale claim gone");
        assert!(get_flag(&conn, "bg_ran::rec1::task1::occ2").unwrap().is_some(), "fresh claim kept");
        assert!(get_flag(&conn, "some.other.flag").unwrap().is_some(), "unrelated flag untouched");
        assert!(
            get_flag(&conn, "bgXran::rec1::task1::occ1").unwrap().is_some(),
            "the LIKE-wildcard lookalike must survive — prefix matching is substr, not LIKE",
        );

        // Idempotent: a second sweep with nothing stale deletes nothing.
        assert_eq!(kv_purge_stale_claims(&conn, now).unwrap(), 0, "second sweep is a no-op");
    }

    // 🔴 Regression: a kill-attribution row outlived its session FOREVER.
    // terminal_kills is deleted eagerly only by terminal_session_delete (the
    // explicit "delete this session" path). Every other kill route — pty_kill,
    // kill_all (app quit, shell PTYs), kill_all_app_ptys (app quit, .aip PTYs) —
    // records the kill but leaves the session row alive to be reaped later. So
    // every Launch terminal still running at quit left a row that was orphaned
    // the moment its session aged out, and nothing ever deleted it.
    #[test]
    fn reap_deletes_orphaned_terminal_kill_rows() {
        let conn = test_conn();
        let blobs = temp_dir("term-kill-reap");
        terminal_session_upsert(&conn, "s1", "codex", None, None, "command", None, 1).unwrap();
        terminal_session_set_exit(&conn, "s1", 143).unwrap();
        terminal_kill_record(&conn, "s1", "app quit", Some("kill_all"), 2).unwrap();
        assert!(
            terminal_kill_get(&conn, "s1").unwrap().is_some(),
            "the kill row exists before the reap",
        );

        // Age the session past the 30-day retention window, then reap.
        terminal_sessions_reap(&conn, &blobs, 1 + TERMINAL_SESSION_RETAIN_MS + 1_000).unwrap();

        assert_eq!(
            terminal_session_get(&conn, "s1").unwrap(),
            None,
            "the session itself is reaped",
        );
        assert!(
            terminal_kill_get(&conn, "s1").unwrap().is_none(),
            "its kill-attribution row must be reaped too, not orphaned forever",
        );
        let _ = fs::remove_dir_all(&blobs);
    }

    #[test]
    fn startup_reconcile_marks_unrecorded_exits_interrupted() {
        let conn = test_conn();
        terminal_session_upsert(&conn, "s1", "zsh -l", None, None, "shell", None, 1).unwrap();
        terminal_session_upsert(&conn, "s2", "codex", None, None, "command", None, 2).unwrap();
        terminal_session_set_exit(&conn, "s2", 7).unwrap();
        terminal_sessions_mark_interrupted(&conn).unwrap();
        assert_eq!(terminal_session_get(&conn, "s1").unwrap().unwrap().exit_code, Some(-1));
        // A recorded exit is untouched.
        assert_eq!(terminal_session_get(&conn, "s2").unwrap().unwrap().exit_code, Some(7));
    }

    // ── RC-1: messages table + blob offload + migration ───────────────────────

    /// A temp dir for blob/backup tests (each test gets its own subdir).
    fn temp_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("chatoss-db-test-{}-{}", std::process::id(), tag));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).expect("create temp dir");
        dir
    }

    #[test]
    fn messages_split_into_table_and_reattached_on_read() {
        let conn = test_conn();
        upsert_item(&conn, "chat", "c1", CONVO, None).unwrap();

        // The item row no longer carries messages; the messages table does.
        let raw = get_item_raw(&conn, "chat", "c1").unwrap().unwrap();
        let raw_value: serde_json::Value = serde_json::from_str(&raw).unwrap();
        assert_eq!(raw_value.get("messages"), None, "data must not carry messages after split");
        let count: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM messages WHERE domain = 'chat' AND conversation_id = 'c1'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(count, 2);

        // get_item re-attaches them in order.
        let data = get_item(&conn, "chat", "c1", None).unwrap().unwrap();
        let full: serde_json::Value = serde_json::from_str(&data).unwrap();
        let msgs = full["messages"].as_array().unwrap();
        assert_eq!(msgs.len(), 2);
        assert_eq!(msgs[0]["role"], "user");
        assert_eq!(msgs[1]["content"], "hello!");
    }

    // ── get_tail: the instant first paint of a long chat ─────────────────────

    /// Store a conversation through the REAL upsert path so its rows land in the
    /// messages table exactly as the app writes them. `rows` = (role, content).
    fn seed_conversation(conn: &Connection, blobs: Option<&Path>, id: &str, rows: &[(&str, String)]) {
        let messages: Vec<serde_json::Value> = rows
            .iter()
            .enumerate()
            .map(|(i, (role, content))| serde_json::json!({ "id": format!("m{}", i), "role": role, "content": content }))
            .collect();
        let item = serde_json::json!({ "id": id, "title": "T", "updatedAt": 1, "messages": messages });
        upsert_item(conn, "chat", id, &item.to_string(), blobs).unwrap();
    }

    /// `u`/`a` alternating, user first: u0 a1 u2 a3 …
    fn alternating(count: usize) -> Vec<(&'static str, String)> {
        (0..count)
            .map(|i| (if i % 2 == 0 { "user" } else { "assistant" }, format!("body {}", i)))
            .collect()
    }

    fn tail(conn: &Connection, id: &str, max_messages: usize, max_bytes: usize, blobs: Option<&Path>) -> serde_json::Value {
        let raw = get_tail(conn, "chat", id, max_messages, max_bytes, blobs).unwrap().expect("row exists");
        serde_json::from_str(&raw).unwrap()
    }

    fn tail_ids(value: &serde_json::Value) -> Vec<String> {
        value["messages"]
            .as_array()
            .unwrap()
            .iter()
            .map(|m| m["id"].as_str().unwrap().to_string())
            .collect()
    }

    #[test]
    fn tail_returns_the_newest_messages_oldest_first_with_the_total() {
        let conn = test_conn();
        seed_conversation(&conn, None, "c1", &alternating(40));
        // 6 requested; m34 is a user row (even index) so no snapping is needed.
        let value = tail(&conn, "c1", 6, usize::MAX, None);
        assert_eq!(value["total"], 40);
        assert_eq!(tail_ids(&value), vec!["m34", "m35", "m36", "m37", "m38", "m39"]);
        assert_eq!(value["startSeq"], 34);
        assert_eq!(value["messages"][5]["content"], "body 39", "the newest message is last");
    }

    #[test]
    fn tail_snaps_back_to_the_start_of_a_turn() {
        let conn = test_conn();
        seed_conversation(&conn, None, "c1", &alternating(40));
        // 5 requested lands on m35 (an assistant row): the tail must pull ONE more row
        // so it opens with the user prompt m34 instead of a headless reply.
        let value = tail(&conn, "c1", 5, usize::MAX, None);
        assert_eq!(tail_ids(&value).first().unwrap(), "m34", "the tail starts on a user row");
        assert_eq!(value["messages"].as_array().unwrap().len(), 6);
        assert_eq!(value["messages"][0]["role"], "user");
    }

    #[test]
    fn tail_snap_is_bounded_so_a_long_assistant_run_cannot_defeat_the_budget() {
        let conn = test_conn();
        // One user prompt, then 100 assistant rows (an unbroken agentic run).
        let mut rows = vec![("user", "go".to_string())];
        rows.extend((0..100).map(|i| ("assistant", format!("step {}", i))));
        seed_conversation(&conn, None, "c1", &rows);
        let value = tail(&conn, "c1", 5, usize::MAX, None);
        let len = value["messages"].as_array().unwrap().len();
        assert_eq!(len, 5 + TAIL_TURN_SNAP_MAX_ROWS, "5 budgeted + at most the snap cap, never all 101");
        assert_eq!(value["total"], 101);
    }

    #[test]
    fn tail_byte_budget_always_includes_the_newest_message_however_large() {
        let conn = test_conn();
        let mut rows = alternating(10);
        rows[9] = ("assistant", "z".repeat(5_000));
        seed_conversation(&conn, None, "c1", &rows);
        // A 100-byte budget is blown by the newest message alone — it is still returned,
        // and the tail then snaps back to its user prompt (m8) and stops.
        let value = tail(&conn, "c1", 50, 100, None);
        assert_eq!(tail_ids(&value), vec!["m8", "m9"]);
        assert_eq!(value["messages"][1]["content"].as_str().unwrap().len(), 5_000);
    }

    #[test]
    fn tail_byte_budget_stops_before_dragging_in_a_pile_of_old_big_messages() {
        let conn = test_conn();
        // 30 turns of ~2KB each; a 6KB budget must read a few turns, not all 60 rows.
        let rows: Vec<(&str, String)> = (0..60)
            .map(|i| (if i % 2 == 0 { "user" } else { "assistant" }, "y".repeat(1_000)))
            .collect();
        seed_conversation(&conn, None, "c1", &rows);
        let value = tail(&conn, "c1", 200, 6_000, None);
        let len = value["messages"].as_array().unwrap().len();
        assert!(len >= 6 && len <= 8, "about 6KB of ~1KB rows (+ snap), got {}", len);
        assert_eq!(value["total"], 60);
        assert_eq!(value["messages"][0]["role"], "user");
    }

    #[test]
    fn tail_of_a_short_conversation_is_all_of_it() {
        let conn = test_conn();
        seed_conversation(&conn, None, "c1", &alternating(4));
        let value = tail(&conn, "c1", 24, 1_000_000, None);
        assert_eq!(tail_ids(&value), vec!["m0", "m1", "m2", "m3"]);
        assert_eq!(value["total"], 4);
        assert_eq!(value["startSeq"], 0);
    }

    #[test]
    fn tail_of_a_missing_row_is_none_and_of_an_empty_conversation_is_empty() {
        let conn = test_conn();
        assert!(get_tail(&conn, "chat", "ghost", 10, 1_000, None).unwrap().is_none());
        seed_conversation(&conn, None, "empty", &[]);
        let value = tail(&conn, "empty", 10, 1_000, None);
        assert_eq!(value["total"], 0);
        assert_eq!(value["messages"].as_array().unwrap().len(), 0);
    }

    #[test]
    fn tail_is_scoped_to_its_own_domain_and_conversation() {
        let conn = test_conn();
        seed_conversation(&conn, None, "c1", &alternating(6));
        seed_conversation(&conn, None, "c2", &[("user", "other".to_string())]);
        // The same id in ANOTHER domain must not leak in (ids are only unique per domain).
        upsert_item(
            &conn,
            "code_chats",
            "c1",
            r#"{"id":"c1","updatedAt":1,"messages":[{"id":"x","role":"user","content":"code"}]}"#,
            None,
        )
        .unwrap();
        let value = tail(&conn, "c1", 50, usize::MAX, None);
        assert_eq!(value["total"], 6);
        assert!(tail_ids(&value).iter().all(|id| id.starts_with('m')));
    }

    #[test]
    fn tail_resolves_blob_pointers_like_the_full_read() {
        let conn = test_conn();
        let blobs = temp_dir("tail-blob");
        let big = "x".repeat(BLOB_THRESHOLD_BYTES + 1_000);
        let rows = vec![("user", "q".to_string()), ("assistant", big.clone())];
        seed_conversation(&conn, Some(&blobs), "c1", &rows);
        // Sanity: the big message really was offloaded (the row is a pointer).
        let stored: String = conn
            .query_row(
                "SELECT content FROM messages WHERE domain = 'chat' AND conversation_id = 'c1' AND seq = 1",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert!(stored.contains(BLOB_POINTER_KEY), "the big message must be offloaded for this test to mean anything");
        let value = tail(&conn, "c1", 10, usize::MAX, Some(&blobs));
        assert_eq!(value["messages"][1]["content"].as_str().unwrap(), big.as_str(), "the pointer is resolved");
        let _ = fs::remove_dir_all(&blobs);
    }

    #[test]
    fn tail_is_exactly_a_suffix_of_the_full_read() {
        // The strongest parity check: whatever the budgets, the preview's messages are
        // byte-for-byte the LAST rows of what get_item returns — it can never show text
        // the full transcript will not.
        let conn = test_conn();
        let blobs = temp_dir("tail-suffix");
        let mut rows = alternating(30);
        rows[11] = ("assistant", "q".repeat(BLOB_THRESHOLD_BYTES + 10)); // an offloaded one
        rows[27] = ("assistant", "quote \" and \\ and \n newline and ünïcode ✓".to_string());
        seed_conversation(&conn, Some(&blobs), "c1", &rows);
        let full: serde_json::Value =
            serde_json::from_str(&get_item(&conn, "chat", "c1", Some(&blobs)).unwrap().unwrap()).unwrap();
        let all = full["messages"].as_array().unwrap();
        for (max_messages, max_bytes) in [(1usize, 0usize), (3, 50), (7, usize::MAX), (12, 1_000), (30, usize::MAX), (500, usize::MAX)] {
            let value = tail(&conn, "c1", max_messages, max_bytes, Some(&blobs));
            let part = value["messages"].as_array().unwrap();
            assert!(!part.is_empty());
            assert_eq!(part.as_slice(), &all[all.len() - part.len()..], "tail({}, {}) is a suffix", max_messages, max_bytes);
            assert_eq!(value["total"].as_u64().unwrap() as usize, all.len());
            assert_eq!(
                value["startSeq"].as_u64().unwrap() as usize,
                all.len() - part.len(),
                "startSeq is the index of the first returned message"
            );
        }
        let _ = fs::remove_dir_all(&blobs);
    }

    #[test]
    fn tail_keeps_a_corrupt_row_readable_exactly_like_the_full_read() {
        let conn = test_conn();
        seed_conversation(&conn, None, "c1", &alternating(4));
        // A size-guarded/truncated payload that is no longer valid JSON.
        conn.execute(
            "UPDATE messages SET content = ?1 WHERE domain = 'chat' AND conversation_id = 'c1' AND seq = 3",
            params!["{\"role\":\"assistant\",\"content\":\"cut off mid-"],
        )
        .unwrap();
        let value = tail(&conn, "c1", 10, usize::MAX, None);
        assert_eq!(value["messages"][3]["role"], "assistant");
        assert!(value["messages"][3]["content"].as_str().unwrap().contains("cut off mid-"));
        let full: serde_json::Value =
            serde_json::from_str(&get_item(&conn, "chat", "c1", None).unwrap().unwrap()).unwrap();
        assert_eq!(value["messages"][3], full["messages"][3]);
    }

    #[test]
    fn tail_never_writes_anything() {
        // Display-only means READ-only: the preview must leave the stored transcript
        // exactly as it found it.
        let conn = test_conn();
        seed_conversation(&conn, None, "c1", &alternating(12));
        let before: i64 = conn.query_row("SELECT COUNT(*) FROM messages", [], |r| r.get(0)).unwrap();
        let _ = tail(&conn, "c1", 3, 100, None);
        let after: i64 = conn.query_row("SELECT COUNT(*) FROM messages", [], |r| r.get(0)).unwrap();
        assert_eq!(before, after);
        let full = get_item(&conn, "chat", "c1", None).unwrap().unwrap();
        let parsed: serde_json::Value = serde_json::from_str(&full).unwrap();
        assert_eq!(parsed["messages"].as_array().unwrap().len(), 12);
    }

    #[test]
    fn main_rs_registers_the_tail_command() {
        // A command defined but never put in generate_handler! fails at RUNTIME with
        // "Command db_get_tail not found" — and the frontend then silently skips the
        // preview, so nothing would ever flag it. Pin the registration here.
        let main_rs = include_str!("main.rs").replace("\r\n", "\n");
        assert!(
            main_rs.contains("db::db_get_tail,"),
            "main.rs must register db::db_get_tail in generate_handler!"
        );
    }

    #[test]
    fn migration_moves_old_format_rows_and_is_idempotent() {
        let conn = test_conn();
        let blobs = temp_dir("migration");
        // Insert a row in the OLD format (messages inline in data) — exactly
        // what the user's pre-update database looks like.
        conn.execute(
            "INSERT INTO items (domain, id, updated_at, meta, data) VALUES ('chat', 'old1', 5, '{}', ?1)",
            params![CONVO],
        )
        .unwrap();

        migrate_messages_split(&conn, &blobs).unwrap();

        // The row's data no longer carries messages; the messages table does.
        let raw = get_item_raw(&conn, "chat", "old1").unwrap().unwrap();
        assert!(!raw.contains("\"messages\""), "migrated data must not carry messages");
        let count: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM messages WHERE domain = 'chat' AND conversation_id = 'old1'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(count, 2, "both messages moved to the messages table");

        // The full read is byte-for-byte equivalent content.
        let data = get_item(&conn, "chat", "old1", Some(&blobs)).unwrap().unwrap();
        let full: serde_json::Value = serde_json::from_str(&data).unwrap();
        assert_eq!(full["messages"].as_array().unwrap().len(), 2);
        assert_eq!(full["messages"][1]["content"], "hello!");

        // Idempotent: a re-run (flag set) changes nothing.
        migrate_messages_split(&conn, &blobs).unwrap();
        let count: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM messages WHERE domain = 'chat' AND conversation_id = 'old1'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(count, 2, "re-running the migration must not duplicate rows");

        let _ = fs::remove_dir_all(&blobs);
    }

    #[test]
    fn migration_offloads_a_9_6mb_assistant_message_to_a_blob_and_roundtrips() {
        let conn = test_conn();
        let blobs = temp_dir("bigmsg");
        // The user's real fixture: a conversation whose assistant message is
        // ~9.6MB of text. The migration must move it to blobs/<sha256> and the
        // read must return the identical content.
        let big = "x".repeat(9_600_000);
        let old_format = format!(
            r#"{{"id":"big","title":"Big","updatedAt":7,"messages":[{{"role":"user","content":"go"}},{{"role":"assistant","content":"{}"}}]}}"#,
            big
        );
        conn.execute(
            "INSERT INTO items (domain, id, updated_at, meta, data) VALUES ('code_chats', 'big', 7, '{}', ?1)",
            params![old_format],
        )
        .unwrap();

        migrate_messages_split(&conn, &blobs).unwrap();

        // The oversized message is a blob pointer, not inline.
        let stored: String = conn
            .query_row(
                "SELECT content FROM messages WHERE domain = 'code_chats' AND conversation_id = 'big' AND seq = 1",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert!(
            stored.contains(BLOB_POINTER_KEY),
            "the 9.6MB message must be offloaded to a blob, got {} bytes inline",
            stored.len()
        );
        // The blob file exists and holds the payload.
        let pointer: serde_json::Value = serde_json::from_str(&stored).unwrap();
        let sha = pointer[BLOB_POINTER_KEY].as_str().unwrap();
        assert!(blobs.join(sha).exists(), "blob file must exist on disk");

        // The read roundtrips the full 9.6MB content.
        let data = get_item(&conn, "code_chats", "big", Some(&blobs)).unwrap().unwrap();
        let full: serde_json::Value = serde_json::from_str(&data).unwrap();
        let msgs = full["messages"].as_array().unwrap();
        assert_eq!(msgs.len(), 2);
        assert_eq!(msgs[1]["content"].as_str().unwrap().len(), 9_600_000);
        assert_eq!(msgs[1]["content"].as_str().unwrap(), big.as_str());

        let _ = fs::remove_dir_all(&blobs);
    }

    #[test]
    fn incremental_message_write_only_touches_changed_rows() {
        let conn = test_conn();
        upsert_item(&conn, "chat", "c1", CONVO, None).unwrap();

        // Stream a token: send the item WITHOUT messages + only the changed
        // last message. The first message row must not be rewritten.
        let item = r#"{"id":"c1","title":"Hello","updatedAt":222}"#;
        let changed = vec![MessageRow {
            seq: 1,
            role: "assistant".to_string(),
            content: r#"{"role":"assistant","content":"hello, world!"}"#.to_string(),
        }];
        upsert_item_messages(&conn, "chat", "c1", item, &changed, 2, None).unwrap();

        let data = get_item(&conn, "chat", "c1", None).unwrap().unwrap();
        let full: serde_json::Value = serde_json::from_str(&data).unwrap();
        let msgs = full["messages"].as_array().unwrap();
        assert_eq!(msgs.len(), 2);
        assert_eq!(msgs[0]["content"], "hi there", "unchanged message must survive");
        assert_eq!(msgs[1]["content"], "hello, world!");

        // Meta's messageCount reflects the total, not the changed count.
        let metas = list_items(&conn, "chat").unwrap();
        let meta: serde_json::Value = serde_json::from_str(&metas[0]).unwrap();
        assert_eq!(meta["messageCount"], 2);
    }

    #[test]
    fn size_guard_truncates_a_value_past_the_ceiling() {
        let conn = test_conn();
        // A message past MAX_STORED_VALUE_BYTES must be truncated, not stored
        // whole (and the read must still return a message, not fail).
        let huge = "y".repeat(MAX_STORED_VALUE_BYTES + 1000);
        let raw = format!(
            r#"{{"id":"huge","updatedAt":1,"messages":[{{"role":"assistant","content":"{}"}}]}}"#,
            huge
        );
        upsert_item(&conn, "chat", "huge", &raw, None).unwrap();

        let stored: String = conn
            .query_row(
                "SELECT content FROM messages WHERE domain = 'chat' AND conversation_id = 'huge' AND seq = 0",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert!(
            stored.len() <= MAX_STORED_VALUE_BYTES,
            "stored value must be truncated to the ceiling ({} > {})",
            stored.len(),
            MAX_STORED_VALUE_BYTES
        );
        // The read still works (truncated payload degrades to a raw message).
        let data = get_item(&conn, "chat", "huge", None).unwrap().unwrap();
        let full: serde_json::Value = serde_json::from_str(&data).unwrap();
        assert_eq!(full["messages"].as_array().unwrap().len(), 1);
    }

    #[test]
    fn delete_removes_split_messages_too() {
        let conn = test_conn();
        upsert_item(&conn, "chat", "c1", CONVO, None).unwrap();
        delete_item(&conn, "chat", "c1").unwrap();
        let count: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM messages WHERE domain = 'chat' AND conversation_id = 'c1'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(count, 0, "deleting an item must delete its message rows");
    }

    // ── RC-6: updated_at never 0 ───────────────────────────────────────────────

    #[test]
    fn updated_at_falls_back_to_now_never_zero() {
        let conn = test_conn();
        // scoped_data/app_grants/external_apps payloads carry no updatedAt —
        // the row must still get a real timestamp.
        upsert_item(&conn, "scoped_data", "app::key", r#"{"key":"app::key","value":42}"#, None).unwrap();
        let ts: i64 = conn
            .query_row(
                "SELECT updated_at FROM items WHERE domain = 'scoped_data' AND id = 'app::key'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert!(ts > 0, "updated_at must never be 0");
    }

    // ── RC-5: VACUUM INTO backups + rotation ───────────────────────────────────

    #[test]
    fn backup_writes_one_consistent_file_and_rotates() {
        let mut conn = test_conn();
        upsert_item(&conn, "chat", "c1", CONVO, None).unwrap();
        let backups = temp_dir("backups");

        let path = run_backup(&conn, &backups).unwrap();
        assert!(Path::new(&path).exists(), "backup file must exist");
        // The backup is a real, self-contained SQLite db (no -wal dependency).
        // 🔴 SCOPED so the handle is dropped before the second run_backup below
        // replaces this same file. Windows refuses to replace a file that is
        // still open ("The process cannot access the file because it is being
        // used by another process", os error 32), so a leaked reader here made
        // the test — not the code — fail on Windows only.
        {
            let backup_conn = Connection::open(&path).unwrap();
            let count: i64 = backup_conn
                .query_row("SELECT COUNT(*) FROM items", [], |row| row.get(0))
                .unwrap();
            assert_eq!(count, 1, "backup must contain the row");
        }

        // Rotation: more than BACKUP_KEEP files → oldest dropped.
        for i in 0..(BACKUP_KEEP + 5) {
            let extra = backups.join(format!("chatoss-2020-01-{:02}.db", i + 1));
            fs::write(&extra, b"x").unwrap();
        }
        run_backup(&conn, &backups).unwrap();
        let kept = fs::read_dir(&backups)
            .unwrap()
            .filter_map(|e| e.ok())
            .filter(|e| {
                e.file_name()
                    .to_str()
                    .map(|n| n.starts_with("chatoss-") && n.ends_with(".db"))
                    .unwrap_or(false)
            })
            .count();
        assert!(kept <= BACKUP_KEEP, "rotation must cap backups at {} (kept {})", BACKUP_KEEP, kept);
        assert!(last_backup_at(&backups).is_some());

        let _ = fs::remove_dir_all(&backups);
    }

    // ── RC-4: WAL checkpoint ────────────────────────────────────────────────────

    #[test]
    fn checkpoint_truncates_the_wal() {
        let dir = temp_dir("checkpoint");
        let path = dir.join("chatoss.db");
        let conn = Connection::open(&path).unwrap();
        init_schema(&conn).unwrap();
        upsert_item(&conn, "chat", "c1", CONVO, None).unwrap();
        // WAL mode: the write sits in the -wal file until checkpointed.
        let wal = dir.join("chatoss.db-wal");
        assert!(wal.exists(), "WAL file must exist after a write");
        assert!(fs::metadata(&wal).unwrap().len() > 0, "the WAL must hold the write's frames");

        let (busy, _log, _checkpointed) = checkpoint_wal(&conn).unwrap();
        assert_eq!(busy, 0, "no other connection holds the WAL");
        // NOTE: TRUNCATE mode resets the WAL before reporting its counters, so
        // SQLite reports log=0/checkpointed=0 here — the real assertions are
        // the two below: the frames MOVED into the main db and the -wal file
        // was zeroed (the 13.9MB uncheckpointed-WAL bug).
        let size = fs::metadata(&wal).map(|m| m.len()).unwrap_or(0);
        assert_eq!(size, 0, "TRUNCATE must zero the -wal file (was the 13.9MB bug)");
        // The frames must have MOVED into the main db, not been dropped.
        let check = Connection::open(&path).unwrap();
        let n: i64 = check
            .query_row("SELECT COUNT(*) FROM items", [], |r| r.get(0))
            .unwrap();
        assert_eq!(n, 1, "the checkpointed write must be readable from the main db");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn checkpoint_and_close_zeroes_the_wal_and_closes_the_connection() {
        // The quit path (RC-4): checkpoint_and_close must checkpoint the WAL
        // AND drop the connection — exit(0) never runs destructors, so the
        // explicit close is what removes the -wal/-shm files.
        let dir = temp_dir("checkpoint-close");
        let path = dir.join("chatoss.db");
        let state = DbState::default();
        {
            let mut guard = state.0.lock().unwrap();
            let conn = Connection::open(&path).unwrap();
            init_schema(&conn).unwrap();
            upsert_item(&conn, "chat", "c1", CONVO, None).unwrap();
            *guard = Some(conn);
        }
        let wal = dir.join("chatoss.db-wal");
        assert!(wal.exists(), "WAL file must exist after a write");
        assert!(fs::metadata(&wal).unwrap().len() > 0, "the WAL must hold the write's frames");

        let (busy, _log, _checkpointed) = checkpoint_and_close(&state).unwrap();
        assert_eq!(busy, 0, "no other connection holds the WAL");
        // The connection is closed: the -wal (and -shm) files are gone, and
        // the frames moved into the main db.
        assert!(!wal.exists(), "closing the last connection must remove the -wal file");
        assert!(!dir.join("chatoss.db-shm").exists(), "closing the last connection must remove the -shm file");
        let check = Connection::open(&path).unwrap();
        let n: i64 = check
            .query_row("SELECT COUNT(*) FROM items", [], |r| r.get(0))
            .unwrap();
        assert_eq!(n, 1, "the checkpointed write must be readable from the main db");
        // The state is empty now — a second call is a no-op, not an error.
        let again = checkpoint_and_close(&state).unwrap();
        assert_eq!(again, (0, 0, 0), "a closed db checkpoints nothing");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn funnel_refuses_to_reopen_after_checkpoint_and_close() {
        // The quit path's late-caller bug: a fire-and-forget record_debug_error
        // (or a PTY reader's exit record) arriving after checkpoint_and_close
        // used to lazily RE-OPEN the db — migrations, -wal, -shm and all —
        // right before exit. lock_db_for_use is the gate every with_db_sync
        // call (and, through it, with_db) passes; with_db_sync itself needs an
        // AppHandle for the lazy open, which a unit test cannot build.
        let dir = temp_dir("closed-for-shutdown");
        let path = dir.join("chatoss.db");
        let state = DbState::default();
        {
            let conn = Connection::open(&path).unwrap();
            init_schema(&conn).unwrap();
            *state.0.lock().unwrap() = Some(conn);
        }
        checkpoint_and_close(&state).unwrap();
        let err = lock_db_for_use(&state.0).err();
        assert_eq!(err.as_deref(), Some("Content database is closed for shutdown"));
        assert!(
            !dir.join("chatoss.db-wal").exists(),
            "the refused call must not have re-created the WAL"
        );
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn funnel_recovers_a_poisoned_lock() {
        // A panic inside one funnel closure used to fail EVERY later db call
        // with "Content database lock was poisoned" — persistence silently
        // stopped for the rest of the session. Poison the mutex the way a
        // panicking closure does (panic while holding the guard), then prove
        // lock_db still hands out a usable guard and clears the poison.
        // (lock_db, not lock_db_for_use: the shutdown flag is process-global
        // and the checkpoint_and_close tests may have set it in parallel.)
        let state = DbState::default();
        {
            let conn = Connection::open_in_memory().unwrap();
            conn.execute_batch(SCHEMA).unwrap();
            *state.0.lock().unwrap() = Some(conn);
        }
        let db = state.0.clone();
        let panicked = std::thread::spawn(move || {
            let _guard = db.lock().unwrap();
            // resume_unwind unwinds exactly like panic! (the guard's Drop sees
            // thread::panicking() and poisons) but skips the panic hook, so the
            // test suite's output stays free of a scary "thread panicked" line.
            std::panic::resume_unwind(Box::new("intentional test panic: poison the content-db lock"));
        })
        .join();
        assert!(panicked.is_err(), "the helper thread must have panicked");
        assert!(state.0.is_poisoned(), "a panic while holding the guard poisons the mutex");
        let mut guard = lock_db(&state.0);
        let conn = guard.as_mut().expect("the connection survives the panic");
        let n: i64 = conn.query_row("SELECT COUNT(*) FROM items", [], |r| r.get(0)).unwrap();
        assert_eq!(n, 0, "the recovered connection still answers queries");
        drop(guard);
        assert!(!state.0.is_poisoned(), "recovery clears the poison so plain lock() works again");
    }

    // ── RC-1 follow-up: message blob offload (save path + migration + GC) ────

    #[test]
    fn incremental_message_path_offloads_oversized_content_and_reads_back() {
        // The streaming path (db_upsert_messages) used to store rows verbatim —
        // a multi-MB streamed message stayed inline and was rewritten on every
        // flush. Now the incremental path offloads past the threshold too.
        let conn = test_conn();
        let blobs = temp_dir("msg-incr");
        let big = "x".repeat(BLOB_THRESHOLD_BYTES + 1000);
        let item = r#"{"id":"c1","title":"T","updatedAt":1}"#;
        let rows = vec![MessageRow {
            seq: 0,
            role: "assistant".to_string(),
            content: format!(r#"{{"role":"assistant","content":"{}"}}"#, big),
        }];
        upsert_item_messages(&conn, "chat", "c1", item, &rows, 1, Some(&blobs)).unwrap();

        // The stored row is a pointer, not the inline payload.
        let stored: String = conn
            .query_row(
                "SELECT content FROM messages WHERE domain = 'chat' AND conversation_id = 'c1' AND seq = 0",
                [],
                |row| row.get(0),
            )
            .unwrap();
        let pointer: serde_json::Value = serde_json::from_str(&stored).unwrap();
        let sha = pointer[BLOB_POINTER_KEY].as_str().unwrap();
        assert!(blobs.join(sha).exists(), "blob file must exist on disk");
        assert!(stored.len() < 200, "the row must store a pointer, not the payload");

        // The read resolves the pointer back to the exact message.
        let data = get_item(&conn, "chat", "c1", Some(&blobs)).unwrap().unwrap();
        let full: serde_json::Value = serde_json::from_str(&data).unwrap();
        assert_eq!(full["messages"][0]["content"].as_str().unwrap(), big.as_str());

        // A small message stays inline (no pointer, no blob).
        let small_rows = vec![MessageRow {
            seq: 1,
            role: "user".to_string(),
            content: r#"{"role":"user","content":"hi"}"#.to_string(),
        }];
        upsert_item_messages(&conn, "chat", "c1", item, &small_rows, 2, Some(&blobs)).unwrap();
        let stored_small: String = conn
            .query_row(
                "SELECT content FROM messages WHERE domain = 'chat' AND conversation_id = 'c1' AND seq = 1",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(stored_small, r#"{"role":"user","content":"hi"}"#);
        let _ = fs::remove_dir_all(&blobs);
    }

    #[test]
    fn messages_blob_migration_moves_existing_oversized_rows_and_is_idempotent() {
        // The user's live db: a 9.6MB message stored inline by the old
        // streaming path. The migration must move it to blobs/<sha256>.
        let conn = test_conn();
        let blobs = temp_dir("msg-migrate");
        // The conversation row exists (the old streaming path wrote the item
        // and the message row separately).
        upsert_item(&conn, "code_chats", "c9", r#"{"id":"c9","title":"T","updatedAt":1}"#, None).unwrap();
        let big = "y".repeat(BLOB_THRESHOLD_BYTES + 5000);
        let inline = format!(r#"{{"role":"assistant","content":"{}"}}"#, big);
        conn.execute(
            "INSERT INTO messages (domain, conversation_id, seq, role, content, created_at)
             VALUES ('code_chats', 'c9', 0, 'assistant', ?1, 0)",
            params![inline],
        )
        .unwrap();

        migrate_messages_blob_offload(&conn, &blobs).unwrap();

        let stored: String = conn
            .query_row(
                "SELECT content FROM messages WHERE domain = 'code_chats' AND conversation_id = 'c9' AND seq = 0",
                [],
                |row| row.get(0),
            )
            .unwrap();
        let pointer: serde_json::Value = serde_json::from_str(&stored).unwrap();
        let sha = pointer[BLOB_POINTER_KEY].as_str().unwrap();
        assert!(blobs.join(sha).exists(), "the migration must write the blob file");
        assert!(stored.len() < 200, "the row must store a pointer after the migration");

        // The read resolves the pointer back to the exact message.
        let data = get_item(&conn, "code_chats", "c9", Some(&blobs)).unwrap().unwrap();
        let full: serde_json::Value = serde_json::from_str(&data).unwrap();
        assert_eq!(full["messages"][0]["content"].as_str().unwrap(), big.as_str());

        // Idempotent: a re-run (flag set) changes nothing.
        migrate_messages_blob_offload(&conn, &blobs).unwrap();
        let stored_again: String = conn
            .query_row(
                "SELECT content FROM messages WHERE domain = 'code_chats' AND conversation_id = 'c9' AND seq = 0",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(stored_again, stored, "a re-run must not rewrite the row");
        let _ = fs::remove_dir_all(&blobs);
    }

    #[test]
    fn gc_blobs_deletes_unreferenced_files_and_keeps_live_ones() {
        let conn = test_conn();
        let blobs = temp_dir("msg-gc");
        // A live message blob (referenced by a row).
        let big = "z".repeat(BLOB_THRESHOLD_BYTES + 100);
        let item = r#"{"id":"c1","title":"T","updatedAt":1}"#;
        let rows = vec![MessageRow {
            seq: 0,
            role: "assistant".to_string(),
            content: format!(r#"{{"role":"assistant","content":"{}"}}"#, big),
        }];
        upsert_item_messages(&conn, "chat", "c1", item, &rows, 1, Some(&blobs)).unwrap();
        // An orphaned content-addressed blob (a streaming rewrite's leftover).
        let orphan = write_blob(&blobs, b"orphaned payload".repeat(1000).as_slice()).unwrap();
        assert!(blobs.join(&orphan).exists());
        // A terminal log file — never touched by the GC.
        let term = blobs.join("terminal-s1");
        fs::write(&term, b"terminal history").unwrap();

        let deleted = gc_blobs(&conn, &blobs).unwrap();
        assert_eq!(deleted, 1, "exactly the orphaned blob is deleted");
        assert!(!blobs.join(&orphan).exists(), "the orphaned blob must be gone");
        assert!(term.exists(), "terminal-* files are never GC'd");
        // The live blob survives.
        let stored: String = conn
            .query_row(
                "SELECT content FROM messages WHERE domain = 'chat' AND conversation_id = 'c1' AND seq = 0",
                [],
                |row| row.get(0),
            )
            .unwrap();
        let pointer: serde_json::Value = serde_json::from_str(&stored).unwrap();
        let sha = pointer[BLOB_POINTER_KEY].as_str().unwrap();
        assert!(blobs.join(sha).exists(), "the referenced blob must survive the GC");
        let _ = fs::remove_dir_all(&blobs);
    }

    // ── Case 1: scoped_data items.data blob offload + migration ──────────────

    #[test]
    fn scoped_data_offloads_oversized_value_and_reads_back_byte_identical() {
        let conn = test_conn();
        let blobs = temp_dir("scoped-write");
        // A scoped_data value OVER the threshold: the row's `data` becomes a
        // blob pointer, and the read resolves it back to the exact value.
        let big = "x".repeat(BLOB_THRESHOLD_BYTES + 1000);
        let value = format!(
            r#"{{"key":"app::k","value":"{}","updatedAt":12345}}"#,
            big
        );
        upsert_item(&conn, "scoped_data", "app::k", &value, Some(&blobs)).unwrap();

        // The stored `data` is a pointer, not the inline value.
        let stored = get_item_raw(&conn, "scoped_data", "app::k").unwrap().unwrap();
        let pointer: serde_json::Value = serde_json::from_str(&stored).unwrap();
        let sha = pointer[BLOB_POINTER_KEY].as_str().unwrap();
        assert!(blobs.join(sha).exists(), "blob file must exist on disk");

        // db_get resolves the pointer → byte-identical value.
        let got = get_item(&conn, "scoped_data", "app::k", Some(&blobs)).unwrap().unwrap();
        let parsed: serde_json::Value = serde_json::from_str(&got).unwrap();
        assert_eq!(parsed["key"], "app::k");
        assert_eq!(parsed["value"].as_str().unwrap(), big.as_str());

        // A value UNDER the threshold stays inline (no pointer).
        upsert_item(&conn, "scoped_data", "app::small", r#"{"key":"app::small","value":"hi"}"#, Some(&blobs)).unwrap();
        let small = get_item_raw(&conn, "scoped_data", "app::small").unwrap().unwrap();
        assert!(!small.contains(BLOB_POINTER_KEY), "small scoped_data stays inline");
        let _ = fs::remove_dir_all(&blobs);
    }

    #[test]
    fn scoped_data_migration_offloads_existing_oversized_row_and_is_idempotent() {
        let conn = test_conn();
        let blobs = temp_dir("scoped-migrate");
        // Insert an EXISTING oversized scoped_data row (pre-offload db shape:
        // the full value inline in `data`, no pointer).
        let big = "y".repeat(BLOB_THRESHOLD_BYTES + 5000);
        let value = format!(r#"{{"key":"app::k","value":"{}","updatedAt":7}}"#, big);
        conn.execute(
            "INSERT INTO items (domain, id, updated_at, meta, data) VALUES ('scoped_data', 'app::k', 7, '{}', ?1)",
            params![value],
        )
        .unwrap();

        migrate_scoped_data_offload(&conn, &blobs).unwrap();

        // The row's `data` is now a pointer; the blob holds the value.
        let stored = get_item_raw(&conn, "scoped_data", "app::k").unwrap().unwrap();
        let pointer: serde_json::Value = serde_json::from_str(&stored).unwrap();
        let sha = pointer[BLOB_POINTER_KEY].as_str().unwrap();
        assert!(blobs.join(sha).exists(), "migration must write the blob");

        // The read is byte-identical to the original value.
        let got = get_item(&conn, "scoped_data", "app::k", Some(&blobs)).unwrap().unwrap();
        let parsed: serde_json::Value = serde_json::from_str(&got).unwrap();
        assert_eq!(parsed["value"].as_str().unwrap(), big.as_str());

        // Idempotent: a re-run (flag set) changes nothing.
        migrate_scoped_data_offload(&conn, &blobs).unwrap();
        let stored2 = get_item_raw(&conn, "scoped_data", "app::k").unwrap().unwrap();
        assert_eq!(stored, stored2, "re-running the migration must not change the row");
        let _ = fs::remove_dir_all(&blobs);
    }

    // ── Case 2: kanban card attachment blob offload + migration ───────────────

    /// A board with one card carrying two image attachments (data URLs).
    fn board_with_attachments(image_a: &str, image_b: &str) -> String {
        serde_json::json!({
            "id": "b1", "name": "Board", "createdAt": 1, "updatedAt": 2,
            "columns": [{
                "id": "col1", "name": "Todo",
                "cards": [{
                    "id": "card1", "title": "Card", "createdAt": 1, "updatedAt": 2,
                    "attachments": [
                        { "id": "a1", "name": "pic1.png", "dataUrl": image_a },
                        { "id": "a2", "name": "pic2.png", "dataUrl": image_b }
                    ]
                }]
            }]
        })
        .to_string()
    }

    #[test]
    fn kanban_attachments_offload_and_roundtrip_identically() {
        let conn = test_conn();
        let blobs = temp_dir("kanban-write");
        let img1 = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
        let img2 = "data:image/jpeg;base64,/9j/4AAQSkZJRgABAQEAYABgAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/2wBDAQkJCQwLDBgNDRgyIRwhMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjL/wAARCAABAAEDASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDBAIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6KSs5PSYnKStLLDk5OSY5Ozs8PTs7Ozs7Ozs7Ozs=";
        let board = board_with_attachments(img1, img2);

        upsert_item(&conn, "kanban_boards", "b1", &board, Some(&blobs)).unwrap();

        // The stored `data` carries pointer objects (NOT the inline data URLs).
        let stored = get_item_raw(&conn, "kanban_boards", "b1").unwrap().unwrap();
        assert!(!stored.contains("data:image"), "inline data URLs must be offloaded out of the row");
        assert!(stored.contains(BLOB_POINTER_KEY), "the row must carry blob pointers");
        // Two distinct blob files exist (one per attachment image).
        let blob_count = fs::read_dir(&blobs).unwrap()
            .filter_map(|e| e.ok())
            .filter(|e| e.file_name().to_str().map(|n| n.len() == 64).unwrap_or(false))
            .count();
        assert_eq!(blob_count, 2, "one blob file per attachment");

        // The read resolves the pointers back → the board renders identically.
        let got = get_item(&conn, "kanban_boards", "b1", Some(&blobs)).unwrap().unwrap();
        let round: serde_json::Value = serde_json::from_str(&got).unwrap();
        let atts = round["columns"][0]["cards"][0]["attachments"].as_array().unwrap();
        assert_eq!(atts.len(), 2, "every attachment is preserved");
        assert_eq!(atts[0]["dataUrl"].as_str().unwrap(), img1);
        assert_eq!(atts[1]["dataUrl"].as_str().unwrap(), img2);
        let _ = fs::remove_dir_all(&blobs);
    }

    #[test]
    fn kanban_attachments_migration_offloads_existing_inline_board() {
        let conn = test_conn();
        let blobs = temp_dir("kanban-migrate");
        let img = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
        let board = board_with_attachments(img, img);
        // Insert an EXISTING board with inline attachments (pre-offload shape).
        conn.execute(
            "INSERT INTO items (domain, id, updated_at, meta, data) VALUES ('kanban_boards', 'b1', 2, '{}', ?1)",
            params![board],
        )
        .unwrap();

        migrate_kanban_attachments(&conn, &blobs).unwrap();

        // The row no longer holds the inline data URL; the read restores it.
        let stored = get_item_raw(&conn, "kanban_boards", "b1").unwrap().unwrap();
        assert!(!stored.contains("data:image"), "migration must offload inline attachments");
        let got = get_item(&conn, "kanban_boards", "b1", Some(&blobs)).unwrap().unwrap();
        let round: serde_json::Value = serde_json::from_str(&got).unwrap();
        let atts = round["columns"][0]["cards"][0]["attachments"].as_array().unwrap();
        assert_eq!(atts.len(), 2);
        assert_eq!(atts[0]["dataUrl"].as_str().unwrap(), img);
        assert_eq!(atts[1]["dataUrl"].as_str().unwrap(), img);

        // Idempotent: a re-run (flag set) changes nothing.
        migrate_kanban_attachments(&conn, &blobs).unwrap();
        let stored2 = get_item_raw(&conn, "kanban_boards", "b1").unwrap().unwrap();
        assert_eq!(stored, stored2);
        let _ = fs::remove_dir_all(&blobs);
    }

    // ── Case 3: terminal_output disk-backed history + migration ───────────────

    #[test]
    fn terminal_output_append_writes_disk_file_and_get_resolves_it() {
        let conn = test_conn();
        let blobs = temp_dir("term-append");
        terminal_session_upsert(&conn, "s1", "zsh -l", None, None, "shell", None, 1).unwrap();
        terminal_output_append(&conn, &blobs, "s1", "aGVs").unwrap();
        terminal_output_append(&conn, &blobs, "s1", "bG8=").unwrap();
        // A disk file exists for the session.
        assert!(blobs.join("terminal-s1").exists(), "per-session disk file must exist");
        // The db row tracks the line count.
        let lines: i64 = conn
            .query_row(
                "SELECT lines FROM terminal_output_files WHERE session_id = 's1'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(lines, 2);
        // get reassembles the chunks from disk (byte-identical output).
        let chunks = terminal_output_get(&conn, &blobs, "s1").unwrap();
        assert_eq!(chunks.concat(), "aGVsbG8=");
        let _ = fs::remove_dir_all(&blobs);
    }

    #[test]
    fn terminal_output_migration_moves_existing_chunks_to_disk_and_is_idempotent() {
        let conn = test_conn();
        let blobs = temp_dir("term-migrate");
        terminal_session_upsert(&conn, "s1", "zsh -l", None, None, "shell", None, 1).unwrap();
        // Insert EXISTING chunk rows (pre-offload shape: append-only chunk rows).
        conn.execute(
            "INSERT INTO terminal_output (session_id, seq, chunk) VALUES ('s1', 1, 'aGVs')",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO terminal_output (session_id, seq, chunk) VALUES ('s1', 2, 'bG8=')",
            [],
        )
        .unwrap();
        // Before migration, get reads the legacy chunk rows.
        assert_eq!(
            terminal_output_get(&conn, &blobs, "s1").unwrap().concat(),
            "aGVsbG8="
        );

        migrate_terminal_output_to_disk(&conn, &blobs).unwrap();

        // The history moved to disk; the chunk rows are cleared.
        assert!(blobs.join("terminal-s1").exists(), "migration must write the disk file");
        let legacy: i64 = conn
            .query_row("SELECT COUNT(*) FROM terminal_output WHERE session_id = 's1'", [], |row| row.get(0))
            .unwrap();
        assert_eq!(legacy, 0, "legacy chunk rows must be cleared");
        // The read from disk is identical (preserved history).
        assert_eq!(
            terminal_output_get(&conn, &blobs, "s1").unwrap().concat(),
            "aGVsbG8="
        );

        // Idempotent: a re-run (flag set, no chunk rows) changes nothing.
        migrate_terminal_output_to_disk(&conn, &blobs).unwrap();
        assert_eq!(
            terminal_output_get(&conn, &blobs, "s1").unwrap().concat(),
            "aGVsbG8="
        );
        let _ = fs::remove_dir_all(&blobs);
    }

    #[test]
    fn terminal_output_delete_cleans_up_the_disk_file() {
        let conn = test_conn();
        let blobs = temp_dir("term-del2");
        terminal_session_upsert(&conn, "s1", "zsh -l", None, None, "shell", None, 1).unwrap();
        terminal_output_append(&conn, &blobs, "s1", "aGVs").unwrap();
        assert!(blobs.join("terminal-s1").exists());
        terminal_session_delete(&conn, &blobs, "s1").unwrap();
        assert!(!blobs.join("terminal-s1").exists(), "delete must remove the disk file");
        // The size row is gone too.
        let n: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM terminal_output_files WHERE session_id = 's1'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(n, 0);
        let _ = fs::remove_dir_all(&blobs);
    }
}
