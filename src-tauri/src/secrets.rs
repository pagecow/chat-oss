// secrets.rs — OS-keychain-backed secrets for .aip apps (window.chatoss.secrets).
//
// Server keys and tokens (Connect's Server Keys section, Stripe keys, …) must
// never live in localStorage or SQLite where any webview script could read
// them. The OS keychain is the right home: macOS Keychain, Windows Credential
// Manager, Linux Secret Service (via the keyring crate).
//
// Namespacing: the keychain account is `<appId>::<name>` — the appId comes from
// the HOST (the bridge), never from app args, so an app can only ever touch its
// OWN secrets. Values never cross SQLite; only the NAME LIST is persisted
// (names aren't secret) in the `app_secrets` domain so list() works (keyring
// has no enumerate API).
//
// On Linux without a running Secret Service, keyring errors — the bridge
// surfaces that error to the app (documented limitation).

use keyring::Entry;
use tauri::{AppHandle, State};

use crate::db::{self, DbState};

const SERVICE: &str = "com.chatoss.desktop";
const NAMES_DOMAIN: &str = "app_secrets";

fn account(app_id: &str, name: &str) -> String {
    format!("{app_id}::{name}")
}

/// The persisted name list for one app (names only — never values).
fn read_names(app: &AppHandle, state: &State<'_, DbState>, app_id: &str) -> Vec<String> {
    match db::read_item(app, state, NAMES_DOMAIN, app_id) {
        Ok(Some(row)) => serde_json::from_str::<Vec<String>>(&row).unwrap_or_default(),
        _ => Vec::new(),
    }
}

fn write_names(app: &AppHandle, state: &State<'_, DbState>, app_id: &str, names: &[String]) {
    let _ = db::with_db_sync(&state.0, app, |conn| {
        db::upsert_item(conn, NAMES_DOMAIN, app_id, &serde_json::to_string(names).unwrap_or_default(), None)
    });
}

/// Store a secret under a name (per-app namespaced). Overwrites an existing
/// value under the same name.
#[tauri::command]
pub fn secrets_set(
    app: AppHandle,
    state: State<DbState>,
    app_id: String,
    name: String,
    value: String,
) -> Result<(), String> {
    let name = name.trim();
    if name.is_empty() {
        return Err("secrets.set needs a non-empty name.".into());
    }
    let entry = Entry::new(SERVICE, &account(&app_id, name))
        .map_err(|e| format!("Could not open the keychain: {e}"))?;
    entry
        .set_password(&value)
        .map_err(|e| format!("Could not store the secret: {e}"))?;
    let mut names = read_names(&app, &state, &app_id);
    if !names.iter().any(|n| n == name) {
        names.push(name.to_string());
        write_names(&app, &state, &app_id, &names);
    }
    Ok(())
}

/// Read a secret back. Returns an error when nothing is stored under the name.
#[tauri::command]
pub fn secrets_get(app_id: String, name: String) -> Result<String, String> {
    let entry = Entry::new(SERVICE, &account(&app_id, name.trim()))
        .map_err(|e| format!("Could not open the keychain: {e}"))?;
    entry.get_password().map_err(|e| match e {
        keyring::Error::NoEntry => format!("No secret stored under \"{}\".", name.trim()),
        other => format!("Could not read the secret: {other}"),
    })
}

/// Delete a secret (idempotent — deleting a missing name succeeds).
#[tauri::command]
pub fn secrets_delete(
    app: AppHandle,
    state: State<DbState>,
    app_id: String,
    name: String,
) -> Result<(), String> {
    let name = name.trim();
    let entry = Entry::new(SERVICE, &account(&app_id, name))
        .map_err(|e| format!("Could not open the keychain: {e}"))?;
    match entry.delete_credential() {
        Ok(()) => {}
        Err(keyring::Error::NoEntry) => {}
        Err(e) => return Err(format!("Could not delete the secret: {e}")),
    }
    let mut names = read_names(&app, &state, &app_id);
    names.retain(|n| n != name);
    write_names(&app, &state, &app_id, &names);
    Ok(())
}

/// List the names this app has stored (names only — never values).
#[tauri::command]
pub fn secrets_list(app: AppHandle, state: State<DbState>, app_id: String) -> Result<Vec<String>, String> {
    Ok(read_names(&app, &state, &app_id))
}
