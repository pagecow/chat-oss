// Per-app SQLite databases for .aip apps with the "sqlite" capability.
//
// An app that declares "sqlite" in its manifest gets its own PRIVATE database
// files under
//
//   <app-data-dir>/app-dbs/<app-id>/<name>.db
//
// (the same Application Support base the content store uses — see db.rs).
// Files are strictly per-app: the app id is part of the path, so no app can
// open another app's database. Names are sanitized ([a-zA-Z0-9_-] only, no
// path separators, no "..") so an app can never escape its own directory.
//
// ENFORCEMENT: every command first verifies the app's INSTALLED manifest (the
// `external_apps` content-store record — the same record aip.rs reads) declares
// "sqlite", and rejects otherwise. The JS bridge checks the same thing
// (capOff in appBridge.ts), but this Rust check is the boundary app JS cannot
// bypass: even a forged invoke() from the sandboxed frame is refused here.
//
// 🔴 IN-DEVELOPMENT APPS: an app that has NO installed record is a *previewed*
// app (the Create app's live preview mounts the on-disk folder with
// forceInline — src/apps/CreatePreview.tsx — so nothing was installed yet).
// There is no record to consult, so requiring one made sqlite unavailable to
// exactly the app the user is building. Such an app is allowed, and its
// database is namespaced by its (sanitized) app id like everyone else's — see
// authorize_app_db for why that cannot reach an installed app's data.
//
// Connections are cached per (app_id, name) in AppDbState; `close` drops the
// cached handle (the file itself persists — that's the point of a database).

use base64::Engine;
use rusqlite::{params_from_iter, types::Value as SqlValue, Connection};
use std::collections::HashMap;
use std::fs;
use std::time::Duration;
use tauri::Manager;

const DOMAIN: &str = "external_apps";
const MAX_NAME_LEN: usize = 64;
const MAX_APP_ID_LEN: usize = 128;

/// Cached open connections, keyed by (app_id, name). rusqlite's Connection is
/// Send (not Sync); the Mutex serializes access, which is plenty — app queries
/// are short and per-app. The Arc wrapper (like DbState) lets async commands
/// move the map into spawn_blocking — see with_app_db.
#[derive(Default)]
pub struct AppDbState(pub std::sync::Arc<std::sync::Mutex<HashMap<(String, String), Connection>>>);

/// A clonable handle to the cached-connection map (the piece inside AppDbState).
pub type AppDbHandle = std::sync::Arc<std::sync::Mutex<HashMap<(String, String), Connection>>>;

/// Lock the connection cache, RECOVERING a poisoned mutex — same reasoning as
/// db.rs::lock_db: a panic inside one app's closure must not turn every later
/// app-db call into "App database lock was poisoned" for the rest of the
/// session. The cached Connections are still valid after a panic (rusqlite
/// rolls an open Transaction back on drop).
fn lock_app_dbs(dbs: &AppDbHandle) -> std::sync::MutexGuard<'_, HashMap<(String, String), Connection>> {
    match dbs.lock() {
        Ok(guard) => guard,
        Err(poisoned) => {
            // Logged once per process so a repeatedly panicking app cannot
            // flood the log.
            static LOGGED: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);
            if !LOGGED.swap(true, std::sync::atomic::Ordering::SeqCst) {
                eprintln!(
                    "[chatoss] app_db: recovering a poisoned lock — a previous app-db closure panicked; the connections are still valid (rusqlite transactions roll back on drop)"
                );
            }
            dbs.clear_poison();
            poisoned.into_inner()
        }
    }
}

/// Validate a database name: non-empty, ≤64 chars, [a-zA-Z0-9_-] only. This is
/// what keeps an app inside its own directory — no '/', '\\', '..', or anything
/// else that could reach a path outside <app-data-dir>/app-dbs/<app-id>/.
fn sanitize_name(name: &str) -> Result<String, String> {
    if name.is_empty() {
        return Err("Database name must not be empty.".to_string());
    }
    if name.len() > MAX_NAME_LEN {
        return Err(format!(
            "Database name is too long (max {} characters).",
            MAX_NAME_LEN
        ));
    }
    if !name
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
    {
        return Err(
            "Database name may contain only letters, digits, '_' and '-'.".to_string(),
        );
    }
    Ok(name.to_string())
}

/// Validate an app id: non-empty, ≤128 chars, [a-zA-Z0-9._-] only, no leading
/// '.' and no ".." anywhere. 🔴 This is load-bearing NOW that an app with no
/// installed record is allowed (previewed apps — see authorize_app_db): the app
/// id becomes the directory name under app-dbs/, so an id like ".." or
/// "../../Library" would escape the per-app namespace. Installed ids (reverse
/// DNS, e.g. "com.chatoss.engine") all pass.
fn sanitize_app_id(app_id: &str) -> Result<String, String> {
    if app_id.is_empty() {
        return Err("App id must not be empty.".to_string());
    }
    if app_id.len() > MAX_APP_ID_LEN {
        return Err(format!(
            "App id is too long (max {} characters).",
            MAX_APP_ID_LEN
        ));
    }
    if app_id.starts_with('.') || app_id.contains("..") {
        return Err("App id may not contain \"..\" or start with '.'.".to_string());
    }
    if !app_id
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-' || c == '.')
    {
        return Err(
            "App id may contain only letters, digits, '.', '_' and '-'.".to_string(),
        );
    }
    Ok(app_id.to_string())
}

/// The on-disk path for an app's database file.
fn db_path(app: &tauri::AppHandle, app_id: &str, name: &str) -> Result<std::path::PathBuf, String> {
    let base = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("Failed to resolve the Application Support directory: {}", e))?;
    Ok(base.join("app-dbs").join(app_id).join(format!("{}.db", name)))
}

/// Authorize a database call for `app_id`, and return the sanitized id used as
/// the directory name.
///
/// For an INSTALLED app the rule is unchanged and strict: its `external_apps`
/// content-store record (the same record aip.rs reads to serve the app's files)
/// must declare "sqlite", or the call is refused. That is the boundary app JS
/// cannot bypass.
///
/// 🔴 For an app with NO installed record the call is ALLOWED. That app is the
/// Create app's live preview of a folder on disk (`forceInline`, never
/// installed), and refusing it made sqlite unavailable to the very app the user
/// is building. Isolation is unharmed: the database still lives under
/// app-dbs/<sanitized app id>/, every INSTALLED app id keeps the capability
/// check above, and sanitize_app_id keeps an id from walking out of app-dbs/ —
/// so an unknown id can only ever reach its own fresh directory, never another
/// app's data.
fn authorize_app_db(app: &tauri::AppHandle, app_id: &str) -> Result<String, String> {
    let clean_id = sanitize_app_id(app_id)?;
    let state = app.state::<crate::db::DbState>();
    let row = crate::db::read_item(app, &state, DOMAIN, &clean_id)?;
    let Some(row) = row else {
        // Not installed → in-development / previewed app (see above).
        return Ok(clean_id);
    };
    let record: serde_json::Value = serde_json::from_str(&row)
        .map_err(|_| format!("Corrupt app record for \"{}\".", clean_id))?;
    let declared = record
        .get("manifest")
        .and_then(|m| m.get("capabilities"))
        .and_then(|c| c.as_array())
        .map(|caps| caps.iter().any(|c| c.as_str() == Some("sqlite")))
        .unwrap_or(false);
    if !declared {
        return Err(format!(
            "App \"{}\" has not declared the sqlite capability.",
            clean_id
        ));
    }
    Ok(clean_id)
}

/// Open (or return the cached) connection for (app_id, name), then run `f`
/// against it. The capability check + name sanitization run on EVERY call, so
/// a cached handle can't outlive the app's permission.
///
/// 🔴 ASYNC FUNNEL (check-async-blocking: the v1.9.14 launch-freeze class):
/// SQLite open/query/close is disk I/O and must never sit on a tokio worker.
/// The cached-connection map lives in AppDbState behind an Arc so the command
/// can clone the Arc out of Tauri's State and move it into spawn_blocking.
///
/// RC-9: a 0-byte database file is "needs init", NEVER an error — Term Coder's
/// per-app db was 0 bytes with no tables after its failed update. A 0-byte
/// file holds no data to preserve, so it is removed and reopened fresh; the
/// app's own CREATE TABLE statements then run against a clean database.
async fn with_app_db<T: Send + 'static>(
    app: tauri::AppHandle,
    dbs: AppDbHandle,
    app_id: String,
    name: String,
    f: impl FnOnce(&Connection) -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let clean_id = authorize_app_db(&app, &app_id)?;
        let clean = sanitize_name(&name)?;
        let key = (clean_id.clone(), clean.clone());
        let mut guard = lock_app_dbs(&dbs);
        if !guard.contains_key(&key) {
            let path = db_path(&app, &clean_id, &clean)?;
            if let Some(parent) = path.parent() {
                fs::create_dir_all(parent)
                    .map_err(|e| format!("Failed to create {}: {}", parent.display(), e))?;
            }
            // RC-9: a 0-byte file is an uninitialized database — remove it and
            // open fresh (SQLite writes a proper header on first use).
            if let Ok(meta) = fs::metadata(&path) {
                if meta.len() == 0 {
                    let _ = fs::remove_file(&path);
                }
            }
            let conn = Connection::open(&path)
                .map_err(|e| format!("Failed to open {}: {}", path.display(), e))?;
            conn.busy_timeout(Duration::from_millis(5000))
                .map_err(|e| format!("Failed to set busy timeout: {}", e))?;
            guard.insert(key.clone(), conn);
        }
        let conn = guard.get(&key).expect("connection just ensured");
        f(conn)
    })
    .await
    .map_err(|e| format!("app database task failed: {}", e))?
}

/// RC-9: initialize per-app database storage for every installed app that
/// declares the "sqlite" capability — at grant/install time and on every boot.
/// Creates the app's app-dbs directory and removes any 0-byte database files
/// (a 0-byte file is "needs init", never an error). Idempotent.
pub fn init_app_dbs(app: &tauri::AppHandle) -> Result<(), String> {
    let state = app.state::<crate::db::DbState>();
    let rows = crate::db::with_db_sync(&state.0, app, |conn| {
        crate::db::get_all_items(conn, crate::db::EXTERNAL_APPS_DOMAIN)
    })?;
    for row in rows {
        let record: serde_json::Value = match serde_json::from_str(&row) {
            Ok(v) => v,
            Err(_) => continue,
        };
        let app_id = match record.get("id").and_then(|v| v.as_str()) {
            Some(id) => id,
            None => continue,
        };
        // Defensive: the same id sanitization every command applies, so a
        // corrupt record can't make us mkdir outside app-dbs/.
        let Ok(app_id) = sanitize_app_id(app_id) else {
            continue;
        };
        let declares_sqlite = record
            .get("manifest")
            .and_then(|m| m.get("capabilities"))
            .and_then(|c| c.as_array())
            .map(|caps| caps.iter().any(|c| c.as_str() == Some("sqlite")))
            .unwrap_or(false);
        if !declares_sqlite {
            continue;
        }
        let base = app
            .path()
            .app_data_dir()
            .map_err(|e| format!("Failed to resolve the Application Support directory: {}", e))?;
        let dir = base.join("app-dbs").join(&app_id);
        fs::create_dir_all(&dir).map_err(|e| format!("Failed to create {}: {}", dir.display(), e))?;
        // Remove 0-byte database files (uninitialized — see with_app_db).
        if let Ok(entries) = fs::read_dir(&dir) {
            for entry in entries.flatten() {
                let path = entry.path();
                if path.extension().and_then(|e| e.to_str()) != Some("db") {
                    continue;
                }
                if let Ok(meta) = fs::metadata(&path) {
                    if meta.len() == 0 {
                        let _ = fs::remove_file(&path);
                    }
                }
            }
        }
    }
    Ok(())
}

// ── JSON ↔ SQLite value conversion ───────────────────────────────────────────

fn json_to_sql(v: &serde_json::Value) -> SqlValue {
    match v {
        serde_json::Value::Null => SqlValue::Null,
        serde_json::Value::Bool(b) => SqlValue::Integer(i64::from(*b)),
        serde_json::Value::Number(n) => {
            if let Some(i) = n.as_i64() {
                SqlValue::Integer(i)
            } else {
                SqlValue::Real(n.as_f64().unwrap_or(0.0))
            }
        }
        serde_json::Value::String(s) => SqlValue::Text(s.clone()),
        // Arrays/objects have no SQLite scalar — stringify them (an app passing
        // one as a parameter gets back what JSON.stringify would have sent).
        other => SqlValue::Text(other.to_string()),
    }
}

fn sql_to_json(v: SqlValue) -> serde_json::Value {
    match v {
        SqlValue::Null => serde_json::Value::Null,
        SqlValue::Integer(i) => serde_json::Value::Number(i.into()),
        SqlValue::Real(f) => serde_json::Number::from_f64(f)
            .map(serde_json::Value::Number)
            .unwrap_or(serde_json::Value::Null),
        SqlValue::Text(s) => serde_json::Value::String(s),
        // Blobs cross the bridge as base64 (the same convention the File API uses).
        SqlValue::Blob(b) => serde_json::Value::String(
            base64::engine::general_purpose::STANDARD.encode(b),
        ),
    }
}

// ── Parameter binding (ONE implementation, shared by exec + query) ───────────

/// Turn the JSON `params` array from the bridge into positionally-bound SQLite
/// values. `None` (and JSON null) mean "no parameters".
///
/// 🔴 exec() and query() MUST bind identically — they are two halves of the
/// same contract (write with '?' placeholders, read the row back with '?'
/// placeholders). They diverged once: app_db_exec ignored parameters entirely
/// (`conn.execute(&sql, [])`) while the bridge, the docs and four shipped .aip
/// apps all passed them, so every parameterised write failed on placeholder
/// count — which is why the Auto app's atomic-claim dedupe
/// (INSERT … ON CONFLICT DO NOTHING with three '?') could never fire. Keep this
/// the single binding site so they cannot diverge again.
fn bind_params(params: Option<&serde_json::Value>) -> Result<Vec<SqlValue>, String> {
    match params {
        None | Some(serde_json::Value::Null) => Ok(Vec::new()),
        Some(serde_json::Value::Array(items)) => Ok(items.iter().map(json_to_sql).collect()),
        Some(_) => Err("params must be a JSON array.".to_string()),
    }
}

/// Run DDL/DML against `conn` with positional parameters. Returns the affected
/// row count. Split out of the command so the tests below can exercise the real
/// binding path against an in-memory connection.
fn exec_sql(
    conn: &Connection,
    sql: &str,
    params: Option<&serde_json::Value>,
) -> Result<u64, String> {
    let bound = bind_params(params)?;
    let affected = conn
        .execute(sql, params_from_iter(bound.iter()))
        .map_err(|e| format!("SQL error: {}", e))?;
    Ok(affected as u64)
}

/// Run a row-returning statement against `conn` with positional parameters.
/// Rows come back as objects keyed by column name.
fn query_sql(
    conn: &Connection,
    sql: &str,
    params: Option<&serde_json::Value>,
) -> Result<Vec<serde_json::Map<String, serde_json::Value>>, String> {
    let bound = bind_params(params)?;
    let mut stmt = conn.prepare(sql).map_err(|e| format!("SQL error: {}", e))?;
    let column_names: Vec<String> = stmt.column_names().iter().map(|c| c.to_string()).collect();
    let mut rows = stmt
        .query(params_from_iter(bound.iter()))
        .map_err(|e| format!("SQL error: {}", e))?;
    let mut out = Vec::new();
    while let Some(row) = rows.next().map_err(|e| format!("SQL error: {}", e))? {
        let mut obj = serde_json::Map::new();
        for (i, col) in column_names.iter().enumerate() {
            let value: SqlValue = row
                .get(i)
                .map_err(|e| format!("Failed to read column \"{}\": {}", col, e))?;
            obj.insert(col.clone(), sql_to_json(value));
        }
        out.push(obj);
    }
    Ok(out)
}

// ── Tauri commands ────────────────────────────────────────────────────────────

/// Open (or create) the app's database `<name>`. Returns the sanitized name —
/// a non-null result so the bridge proxy can hand the app its handle.
#[tauri::command]
pub async fn app_db_open(
    app: tauri::AppHandle,
    state: tauri::State<'_, AppDbState>,
    app_id: String,
    name: String,
) -> Result<String, String> {
    let clean = sanitize_name(&name)?;
    with_app_db(app, state.0.clone(), app_id, name, |_| Ok(())).await?;
    Ok(clean)
}

/// Run DDL/DML (CREATE TABLE, INSERT, UPDATE, DELETE, …). `params` is a JSON
/// array of values bound positionally ('?' placeholders) — the same shape and
/// the same binding code query() uses. Returns the affected row count.
#[tauri::command]
pub async fn app_db_exec(
    app: tauri::AppHandle,
    state: tauri::State<'_, AppDbState>,
    app_id: String,
    name: String,
    sql: String,
    params: Option<serde_json::Value>,
) -> Result<u64, String> {
    with_app_db(app, state.0.clone(), app_id, name, move |conn| {
        exec_sql(conn, &sql, params.as_ref())
    })
    .await
}

/// Run a parameterized SELECT (or any statement that returns rows). `params`
/// is a JSON array of values bound positionally ('?' placeholders). Returns
/// rows as an array of objects keyed by column name.
#[tauri::command]
pub async fn app_db_query(
    app: tauri::AppHandle,
    state: tauri::State<'_, AppDbState>,
    app_id: String,
    name: String,
    sql: String,
    params: Option<serde_json::Value>,
) -> Result<Vec<serde_json::Map<String, serde_json::Value>>, String> {
    with_app_db(app, state.0.clone(), app_id, name, move |conn| {
        query_sql(conn, &sql, params.as_ref())
    })
    .await
}

/// Drop the cached connection for (app_id, name). The database FILE persists —
/// close() only releases the handle (and any WAL/lock state). Idempotent.
#[tauri::command]
pub async fn app_db_close(
    app: tauri::AppHandle,
    state: tauri::State<'_, AppDbState>,
    app_id: String,
    name: String,
) -> Result<(), String> {
    // authorize_app_db reads the app's installed record from SQLite — run it
    // on the blocking pool like every other DB touch (check-async-blocking).
    let dbs = state.0.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let clean_id = authorize_app_db(&app, &app_id)?;
        let clean = sanitize_name(&name)?;
        let mut guard = lock_app_dbs(&dbs);
        guard.remove(&(clean_id, clean));
        Ok(())
    })
    .await
    .map_err(|e| format!("app_db_close task failed: {}", e))?
}

// ---------------------------------------------------------------------------
// Tests — the parameter binding + the two name/id sanitizers, the invariants a
// .aip app's storage depends on. `exec_sql`/`query_sql` are the SAME functions
// the Tauri commands call (only the AppHandle plumbing is stripped), so a
// regression in binding fails here.
// ---------------------------------------------------------------------------
#[cfg(test)]
mod app_db_tests {
    use super::*;

    fn test_conn() -> Connection {
        let conn = Connection::open_in_memory().expect("open in-memory db");
        exec_sql(
            &conn,
            "CREATE TABLE claims (id TEXT PRIMARY KEY, owner TEXT, at INTEGER)",
            None,
        )
        .expect("create table");
        conn
    }

    fn json(text: &str) -> serde_json::Value {
        serde_json::from_str(text).expect("valid JSON")
    }

    #[test]
    fn exec_binds_positional_params() {
        let conn = test_conn();
        let affected = exec_sql(
            &conn,
            "INSERT INTO claims (id, owner, at) VALUES (?, ?, ?)",
            Some(&json(r#"["task-1","agent-a",1755000000000]"#)),
        )
        .expect("parameterised insert must bind its params");
        assert_eq!(affected, 1);

        let rows = query_sql(
            &conn,
            "SELECT id, owner, at FROM claims WHERE id = ?",
            Some(&json(r#"["task-1"]"#)),
        )
        .expect("select");
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0]["id"], "task-1");
        assert_eq!(rows[0]["owner"], "agent-a");
        assert_eq!(rows[0]["at"], 1755000000000_i64);
    }

    #[test]
    fn exec_without_params_still_works() {
        // The pre-fix call shape (no params at all) must keep working.
        let conn = test_conn();
        let affected = exec_sql(
            &conn,
            "INSERT INTO claims (id, owner, at) VALUES ('lit', 'none', 0)",
            None,
        )
        .expect("literal insert");
        assert_eq!(affected, 1);
    }

    #[test]
    fn exec_atomic_claim_dedupe_fires() {
        // The Auto app's atomic claim: three '?' + ON CONFLICT DO NOTHING. The
        // second insert must affect 0 rows — that 0 IS the dedupe signal, and it
        // was unreachable while exec dropped its params (the statement failed on
        // placeholder count instead).
        let conn = test_conn();
        let sql = "INSERT INTO claims (id, owner, at) VALUES (?, ?, ?) ON CONFLICT(id) DO NOTHING";
        let first = exec_sql(&conn, sql, Some(&json(r#"["run-7","agent-a",1]"#))).expect("first claim");
        let second = exec_sql(&conn, sql, Some(&json(r#"["run-7","agent-b",2]"#))).expect("second claim");
        assert_eq!(first, 1, "the first claim wins");
        assert_eq!(second, 0, "a duplicate claim affects no rows");

        let rows = query_sql(&conn, "SELECT owner FROM claims WHERE id = ?", Some(&json(r#"["run-7"]"#)))
            .expect("select");
        assert_eq!(rows[0]["owner"], "agent-a", "the winner keeps the row");
    }

    #[test]
    fn exec_and_query_bind_the_same_json_types() {
        let conn = Connection::open_in_memory().expect("open in-memory db");
        exec_sql(&conn, "CREATE TABLE t (a, b, c, d, e)", None).expect("create");
        exec_sql(
            &conn,
            "INSERT INTO t (a, b, c, d, e) VALUES (?, ?, ?, ?, ?)",
            Some(&json(r#"["text", 42, 1.5, true, null]"#)),
        )
        .expect("insert mixed types");
        let rows = query_sql(&conn, "SELECT a, b, c, d, e FROM t", None).expect("select");
        assert_eq!(rows[0]["a"], "text");
        assert_eq!(rows[0]["b"], 42);
        assert_eq!(rows[0]["c"], 1.5);
        assert_eq!(rows[0]["d"], 1, "JSON booleans bind as 0/1");
        assert_eq!(rows[0]["e"], serde_json::Value::Null);

        // A bound value round-trips through a WHERE clause too (same binder).
        let found = query_sql(&conn, "SELECT a FROM t WHERE b = ?", Some(&json("[42]"))).expect("where");
        assert_eq!(found.len(), 1);
    }

    #[test]
    fn params_must_be_an_array() {
        let conn = test_conn();
        let err = exec_sql(&conn, "SELECT 1", Some(&json(r#"{"id":"x"}"#))).unwrap_err();
        assert!(err.contains("params must be a JSON array"), "got: {}", err);
        assert!(bind_params(Some(&json("null"))).unwrap().is_empty());
        assert!(bind_params(None).unwrap().is_empty());
    }

    #[test]
    fn placeholder_mismatch_is_a_clear_sql_error() {
        let conn = test_conn();
        let err = exec_sql(
            &conn,
            "INSERT INTO claims (id, owner, at) VALUES (?, ?, ?)",
            Some(&json(r#"["only-one"]"#)),
        )
        .unwrap_err();
        assert!(err.starts_with("SQL error:"), "got: {}", err);
    }

    #[test]
    fn sanitize_name_keeps_an_app_inside_its_own_directory() {
        assert_eq!(sanitize_name("notes").unwrap(), "notes");
        assert_eq!(sanitize_name("my_db-2").unwrap(), "my_db-2");
        assert!(sanitize_name("").is_err());
        assert!(sanitize_name("../../secrets").is_err());
        assert!(sanitize_name("a/b").is_err());
        assert!(sanitize_name("a\\b").is_err());
        assert!(sanitize_name("has space").is_err());
        assert!(sanitize_name(&"x".repeat(MAX_NAME_LEN + 1)).is_err());
    }

    #[test]
    fn sanitize_app_id_rejects_traversal() {
        // Real ids (reverse DNS) pass…
        assert_eq!(
            sanitize_app_id("com.chatoss.engine").unwrap(),
            "com.chatoss.engine"
        );
        assert_eq!(sanitize_app_id("dev-app_1").unwrap(), "dev-app_1");
        // …and anything that could leave app-dbs/<id>/ does not. 🔴 This is the
        // guard that makes allowing an un-installed (previewed) app id safe.
        assert!(sanitize_app_id("").is_err());
        assert!(sanitize_app_id("..").is_err());
        assert!(sanitize_app_id(".").is_err());
        assert!(sanitize_app_id("../../Library").is_err());
        assert!(sanitize_app_id("a/b").is_err());
        assert!(sanitize_app_id("a\\b").is_err());
        assert!(sanitize_app_id("com..evil").is_err());
        assert!(sanitize_app_id(&"x".repeat(MAX_APP_ID_LEN + 1)).is_err());
    }
}
