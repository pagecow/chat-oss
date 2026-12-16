// ── Always-on webview error capture (postmortem card 1) ─────────────────────
//
// The two-day OpenCode freeze hunt ended the moment a production build had
// `window.addEventListener('error')` armed: the ReferenceError that wedged
// every terminal was named in ONE probe run. Before that, nothing in the app
// surfaced it — xterm swallows write callbacks that never fire, and the
// webview's console never reaches `tauri dev` stdout.
//
// This module is the durable half of the fix: the frontend's global listeners
// (src/lib/errorCapture.ts) persist every uncaught error / unhandled rejection
// through `record_debug_error` into the app's SQLite (db.rs debug_errors,
// ring-buffered to ~500 rows). The log is then queryable from three places:
//   • GET /debug/errors on the local launch server (launch.rs) — any agent
//     can curl it;
//   • `chatoss debug errors` (the CLI, launch.rs cli_main);
//   • Settings → Diagnostics (the pane) and the diagnose_terminal tool.
//
// 🔴 The collector must never crash the app itself: every command here is
// best-effort against the shared DbState (try_state, never state() — see the
// launch-server lesson in launch.rs), and the frontend side wraps its invoke
// in a catch. A broken debug log must never be able to take the app down.

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, State};

use crate::db::{self, DbState};

/// One error the webview reported. `source` is the capture channel
/// ("window.onerror", "unhandledrejection", "error-boundary", or a named
/// internal reporter like "write-ack-watchdog").
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DebugErrorReq {
    pub message: String,
    #[serde(default)]
    pub stack: Option<String>,
    #[serde(default)]
    pub source: Option<String>,
    #[serde(default)]
    pub app_version: Option<String>,
}

/// One stored error, newest first in the list.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DebugErrorEntry {
    pub id: i64,
    pub message: String,
    pub stack: Option<String>,
    pub source: Option<String>,
    pub app_version: Option<String>,
    pub created_at: i64,
}

/// Persist one captured webview error. Best-effort: a db hiccup must never
/// break the webview that reported it.
///
/// All three commands here are ASYNC and go through the with_db funnel: a
/// sync Tauri command runs on the main thread on macOS, so a busy content db
/// (a multi-second VACUUM, a large Drive import) would freeze the UI for as
/// long as the command waited on the lock — and this one fires from the error
/// path, exactly when the app is already struggling.
#[tauri::command]
pub async fn record_debug_error(
    app: AppHandle,
    state: State<'_, DbState>,
    req: DebugErrorReq,
) -> Result<(), String> {
    let message = req.message.trim().to_string();
    if message.is_empty() {
        return Ok(());
    }
    let created_at = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0);
    db::with_db(app, state.0.clone(), move |conn, _app| {
        db::debug_error_insert(
            conn,
            &message,
            req.stack.as_deref(),
            req.source.as_deref(),
            req.app_version.as_deref(),
            created_at,
        )
    })
    .await
}

/// Recent captured errors, newest first. `limit` caps the result (default 100).
#[tauri::command]
pub async fn list_debug_errors(
    app: AppHandle,
    state: State<'_, DbState>,
    limit: Option<u32>,
) -> Result<Vec<DebugErrorEntry>, String> {
    let limit = limit.unwrap_or(100).min(500) as i64;
    let rows = db::with_db(app, state.0.clone(), move |conn, _app| db::debug_error_list(conn, limit)).await?;
    Ok(rows
        .into_iter()
        .map(|r| DebugErrorEntry {
            id: r.id,
            message: r.message,
            stack: r.stack,
            source: r.source,
            app_version: r.app_version,
            created_at: r.created_at,
        })
        .collect())
}

/// Clear the whole debug error log (Settings → Diagnostics' Clear button).
#[tauri::command]
pub async fn clear_debug_errors(app: AppHandle, state: State<'_, DbState>) -> Result<(), String> {
    db::with_db(app, state.0.clone(), |conn, _app| db::debug_error_clear(conn)).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use rusqlite::Connection;

    fn test_conn() -> Connection {
        let conn = Connection::open_in_memory().unwrap();
        db::init_schema(&conn).unwrap();
        conn
    }

    #[test]
    fn insert_and_list_are_newest_first() {
        let conn = test_conn();
        db::debug_error_insert(&conn, "first", None, Some("window.onerror"), None, 1).unwrap();
        db::debug_error_insert(&conn, "second", Some("stack2"), Some("unhandledrejection"), None, 2).unwrap();
        let rows = db::debug_error_list(&conn, 100).unwrap();
        assert_eq!(rows.len(), 2);
        assert_eq!(rows[0].message, "second");
        assert_eq!(rows[0].stack.as_deref(), Some("stack2"));
        assert_eq!(rows[1].message, "first");
        assert_eq!(rows[1].source.as_deref(), Some("window.onerror"));
    }

    #[test]
    fn ring_buffer_trims_to_500() {
        let conn = test_conn();
        for i in 0..(db::DEBUG_ERRORS_MAX_ROWS + 50) {
            db::debug_error_insert(&conn, &format!("error {i}"), None, None, None, i).unwrap();
        }
        let rows = db::debug_error_list(&conn, 1000).unwrap();
        assert_eq!(rows.len() as i64, db::DEBUG_ERRORS_MAX_ROWS);
        // The OLDEST rows were trimmed; the newest survive.
        assert_eq!(rows[0].message, format!("error {}", db::DEBUG_ERRORS_MAX_ROWS + 49));
        assert_eq!(rows.last().unwrap().message, "error 50");
    }

    #[test]
    fn clear_empties_the_log() {
        let conn = test_conn();
        db::debug_error_insert(&conn, "boom", None, None, None, 1).unwrap();
        db::debug_error_clear(&conn).unwrap();
        assert!(db::debug_error_list(&conn, 100).unwrap().is_empty());
    }

    #[test]
    fn kill_attribution_last_kill_wins_and_deletes_with_session() {
        let conn = test_conn();
        db::terminal_kill_record(&conn, "s1", "user closed", Some("terminal_kill"), 10).unwrap();
        db::terminal_kill_record(&conn, "s1", "reaper", Some("reaper"), 20).unwrap();
        let row = db::terminal_kill_get(&conn, "s1").unwrap().unwrap();
        assert_eq!(row.reason, "reaper");
        assert_eq!(row.caller.as_deref(), Some("reaper"));
        assert_eq!(row.at_ms, 20);
        assert!(db::terminal_kill_get(&conn, "missing").unwrap().is_none());
    }
}
