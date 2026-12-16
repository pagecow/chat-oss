// Floating .aip app windows — an installed app in its OWN dock-free OS window.
//
// ─── WHAT THIS IS ───────────────────────────────────────────────────────────
// By default an installed .aip app opens INSIDE the main ChatOSS window:
// AppRuntimeView mounts it over the section content and the bottom app dock
// stays visible. An app whose whole point is to be small and always to hand (a
// terminal, a calculator, a clock) declares
//
//     "window": { "floating": true, "width": 720, "height": 460 }
//
// in its app.json, and its dock pill then opens it as its own OS window —
// dock-free, sized by the manifest, optionally always-on-top — the way a
// Terminal window behaves on a Mac.
//
// ─── 🔴 THE SANDBOX IS NOT WIDENED (read this before changing anything here) ─
// An app window is a NORMAL ChatOSS shell window: the same full frontend the
// "New Window" (⌘⇧N) command opens, booting straight into the .aip app, with
// the bottom dock unrendered. The app itself still runs in the SAME
// `sandbox="allow-scripts"` iframe, driven by the SAME postMessage bridge, with
// the SAME declared capabilities and the SAME approval gates it has inline.
// Moving an app into its own window grants it NOTHING — which is exactly why
// `window` is a manifest declaration and NOT a capability: there is no new
// reach to approve. Two consequences to preserve:
//   • The window's label MUST stay under `main-` (see APP_WINDOW_LABEL_PREFIX)
//     so it keeps the capabilities glob ["main", "main-*"] and nothing more.
//   • There is no `window.chatoss.*` method that opens one. App JS cannot ask
//     for a window, cannot pick its geometry, and cannot make itself
//     always-on-top: `open_app_window` takes an APP ID and re-derives the whole
//     spec from the INSTALLED manifest in SQLite — the same posture as the
//     webview/http allowlists, which are read from the manifest and never from
//     app arguments.
//
// ─── QUIT / CLOSE ───────────────────────────────────────────────────────────
// Because the label is `main-app-N`, main.rs's `is_shell_window_label()` counts
// an app window as a shell window, so it takes part in BOTH handshakes
// unchanged: `flush_before_window_close` when it is closed on its own, and
// `flush_before_quit`'s expected-ack set on ⌘Q. Nothing here bypasses either —
// `close_app_window` deliberately goes through `Window::close()` (which raises
// CloseRequested) rather than `destroy()`, so the flush still runs.
//
// ─── PERSISTENCE ────────────────────────────────────────────────────────────
// An app window's position + size are remembered PER APP ID in
// <app-data>/ChatOSS/app-windows.json, written from this module's own
// per-window event hook (Moved/Resized, throttled; forced on blur + close). Per
// APP, not per window label, because that is the promise the user experiences:
// "my terminal comes back where I left it", not "the third window I opened
// comes back". main.rs's window-state.json keeps its own label-keyed record for
// the section + open app (so a restart reopens the right app), and this file
// supplies the geometry.

use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};
use tauri::{Manager, WebviewWindowBuilder};

/// Label prefix for a floating app window.
///
/// 🔴 MUST stay inside `main-*`. Two things key on it and both break silently
/// otherwise: `src-tauri/capabilities/default.capabilities.json`'s
/// `"windows": ["main", "main-*"]` (a label outside the glob gets NO Tauri IPC,
/// so the app bridge cannot work at all), and main.rs's
/// `is_shell_window_label()` (a label outside it is excluded from the
/// quit-flush handshake, so unsaved content is lost on quit). Mirrored on the
/// JS side by `APP_WINDOW_LABEL_PREFIX` in src/lib/appWindowMode.ts.
pub const APP_WINDOW_LABEL_PREFIX: &str = "main-app-";

/// The content-store domain holding installed .aip records (same rows aip.rs
/// serves files from and app_db.rs authorizes against).
const EXTERNAL_APPS_DOMAIN: &str = "external_apps";

/// Where remembered app-window geometry lives, under the ChatOSS data root.
const GEOMETRY_FILE: &str = "app-windows.json";

/// main.rs's durable per-window record file. We upsert the new window's
/// section + open app into it so the booting webview's
/// `consumeRestoredSection()` lands straight on the app.
const WINDOW_STATE_FILE: &str = "window-state.json";

/// Mirrors main.rs's `APP_DATA_SUBDIR` (which is the source of truth); both
/// files above live in that folder, so this must not drift.
const APP_DATA_SUBDIR: &str = "ChatOSS";

// Geometry bounds + defaults. 🔴 Kept identical to src/lib/appManifest.ts
// (APP_WINDOW_MIN_DIM / APP_WINDOW_MAX_DIM / DEFAULT_APP_WINDOW_*) — the TS side
// validates at install, this side re-validates and clamps at open time, so a
// record hand-edited on disk still cannot produce a 12x12 always-on-top sliver.
pub const APP_WINDOW_MIN_DIM: f64 = 200.0;
pub const APP_WINDOW_MAX_DIM: f64 = 8000.0;
const DEFAULT_WIDTH: f64 = 720.0;
const DEFAULT_HEIGHT: f64 = 480.0;
const DEFAULT_MIN_WIDTH: f64 = 320.0;
const DEFAULT_MIN_HEIGHT: f64 = 240.0;
const MAX_TITLE_CHARS: usize = 120;

/// Longest app id we will look up (ids are reverse-DNS; anything longer is junk).
const MAX_APP_ID_LEN: usize = 128;

/// How often a drag/resize may hit the disk. The cache is updated on every
/// event; the file write is throttled (and forced on blur/close).
const GEOMETRY_WRITE_THROTTLE: Duration = Duration::from_millis(500);

// ---------------------------------------------------------------------------
// The manifest's `window` block
// ---------------------------------------------------------------------------

/// The resolved window spec — every optional field filled in and clamped. This
/// is what the window is actually built with.
#[derive(Debug, Clone, PartialEq)]
pub struct AppWindowSpec {
    pub width: f64,
    pub height: f64,
    pub min_width: f64,
    pub min_height: f64,
    pub always_on_top: bool,
    pub decorations: bool,
    pub resizable: bool,
    pub skip_taskbar: bool,
    pub title: String,
}

fn clamp_dim(value: f64) -> f64 {
    if !value.is_finite() {
        return DEFAULT_WIDTH;
    }
    value.round().clamp(APP_WINDOW_MIN_DIM, APP_WINDOW_MAX_DIM)
}

fn num_or(value: Option<&serde_json::Value>, fallback: f64) -> f64 {
    value.and_then(|v| v.as_f64()).filter(|n| n.is_finite()).unwrap_or(fallback)
}

fn bool_or(value: Option<&serde_json::Value>, fallback: bool) -> bool {
    value.and_then(|v| v.as_bool()).unwrap_or(fallback)
}

/// Resolve a stored `window` block (arbitrary JSON) into the geometry a window
/// is built with.
///
/// 🔴 NEVER fails and never trusts the record. `validate_window_decl` below is
/// the strict gate that reports a bad declaration to the user; this function is
/// the last line of defence behind it, so a field of the wrong type falls back
/// to its default and an out-of-range number is clamped rather than becoming a
/// window the user cannot see, hit or close. Mirrors `resolveAppWindow` in
/// src/lib/appManifest.ts.
pub fn resolve_window_spec(decl: &serde_json::Value, app_name: &str) -> AppWindowSpec {
    let get = |key: &str| decl.get(key);
    let width = clamp_dim(num_or(get("width"), DEFAULT_WIDTH));
    let height = clamp_dim(num_or(get("height"), DEFAULT_HEIGHT));
    let title = get("title")
        .and_then(|v| v.as_str())
        .map(|s| s.trim())
        .filter(|s| !s.is_empty())
        .unwrap_or(app_name)
        .trim();
    let title = if title.is_empty() { "App" } else { title };
    AppWindowSpec {
        width,
        height,
        // A minimum bigger than the initial size would open the window LARGER
        // than the app asked for, so the min never exceeds the size.
        min_width: clamp_dim(num_or(get("minWidth"), DEFAULT_MIN_WIDTH)).min(width),
        min_height: clamp_dim(num_or(get("minHeight"), DEFAULT_MIN_HEIGHT)).min(height),
        always_on_top: bool_or(get("alwaysOnTop"), false),
        // 🔴 Decorations default to TRUE. An undecorated window has no system
        // close button, so the default has to be the one that always has a way
        // out of it (the app's own titlebar × covers the undecorated case).
        decorations: bool_or(get("decorations"), true),
        resizable: bool_or(get("resizable"), true),
        skip_taskbar: bool_or(get("skipTaskbar"), false),
        title: title.chars().take(MAX_TITLE_CHARS).collect(),
    }
}

/// Strict validation of a stored `window` block — the Rust mirror of
/// `validateManifest`'s window rules in src/lib/appManifest.ts. Returns the
/// readable errors (empty = fine). Unknown keys are TOLERATED on purpose (an
/// older build must not refuse an app that declares a newer field).
pub fn validate_window_decl(decl: &serde_json::Value) -> Vec<String> {
    let mut errors: Vec<String> = Vec::new();
    if !decl.is_object() {
        errors.push(
            "\"window\" must be an object (e.g. { \"floating\": true, \"width\": 720, \"height\": 460 }).".to_string(),
        );
        return errors;
    }
    if !decl.get("floating").map(|v| v.is_boolean()).unwrap_or(false) {
        errors.push(
            "\"window\".floating is required and must be a boolean (true = open in its own floating window, false = inline in the main window).".to_string(),
        );
    }
    let mut dim = |field: &str| {
        if let Some(value) = decl.get(field) {
            let ok = value
                .as_f64()
                .map(|n| n.is_finite() && n >= APP_WINDOW_MIN_DIM && n <= APP_WINDOW_MAX_DIM)
                .unwrap_or(false);
            if !ok {
                errors.push(format!(
                    "\"window\".{} must be a number between {} and {} (logical pixels).",
                    field, APP_WINDOW_MIN_DIM as i64, APP_WINDOW_MAX_DIM as i64
                ));
            }
        }
    };
    dim("width");
    dim("height");
    dim("minWidth");
    dim("minHeight");
    for (min_field, size_field) in [("minWidth", "width"), ("minHeight", "height")] {
        if let (Some(min), Some(size)) = (
            decl.get(min_field).and_then(|v| v.as_f64()),
            decl.get(size_field).and_then(|v| v.as_f64()),
        ) {
            if min > size {
                errors.push(format!(
                    "\"window\".{} ({}) cannot be larger than \"window\".{} ({}).",
                    min_field, min, size_field, size
                ));
            }
        }
    }
    for field in ["alwaysOnTop", "decorations", "resizable", "skipTaskbar"] {
        if let Some(value) = decl.get(field) {
            if !value.is_boolean() {
                errors.push(format!("\"window\".{} must be a boolean when present.", field));
            }
        }
    }
    if let Some(title) = decl.get("title") {
        let ok = title
            .as_str()
            .map(|s| !s.trim().is_empty() && s.chars().count() <= MAX_TITLE_CHARS)
            .unwrap_or(false);
        if !ok {
            errors.push(format!(
                "\"window\".title must be a non-empty string of at most {} characters when present (defaults to the app's name).",
                MAX_TITLE_CHARS
            ));
        }
    }
    errors
}

/// Does this stored manifest ask to open in its own floating window? Mirrors
/// `floatingWindowSpecOf` in src/lib/appManifest.ts, including the `supersedes`
/// exclusion: an app that replaces a built-in owns a section slot in the MAIN
/// window and therefore cannot float.
pub fn declares_floating_window(manifest: &serde_json::Value) -> bool {
    let Some(decl) = manifest.get("window") else { return false };
    if !decl.is_object() || decl.get("floating").and_then(|v| v.as_bool()) != Some(true) {
        return false;
    }
    let supersedes_something = manifest
        .get("supersedes")
        .and_then(|v| v.as_array())
        .map(|list| list.iter().any(|entry| entry.as_str().map(|s| !s.trim().is_empty()).unwrap_or(false)))
        .unwrap_or(false);
    !supersedes_something
}

// ---------------------------------------------------------------------------
// Ids, paths, process-wide state
// ---------------------------------------------------------------------------

/// An app id is used here as a JSON key and as a lookup into the content store,
/// never as a path component — but it still has to be bounded and boring, so a
/// junk id can't bloat the geometry file or smuggle anything into a message.
fn sanitize_app_id(app_id: &str) -> Result<String, String> {
    let trimmed = app_id.trim();
    if trimmed.is_empty() {
        return Err("No app id was given.".to_string());
    }
    if trimmed.len() > MAX_APP_ID_LEN {
        return Err(format!("App id is too long (max {} characters).", MAX_APP_ID_LEN));
    }
    if !trimmed
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || c == '.' || c == '_' || c == '-')
    {
        return Err("App id may contain only letters, digits, '.', '_' and '-'.".to_string());
    }
    Ok(trimmed.to_string())
}

/// The ChatOSS data folder (created on demand). Mirrors main.rs's
/// `app_data_root`; both files this module owns live here.
fn data_root(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    let base = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("Failed to resolve the application data directory: {}", e))?;
    let dir = base.join(APP_DATA_SUBDIR);
    std::fs::create_dir_all(&dir).map_err(|e| format!("Failed to create {}: {}", dir.display(), e))?;
    Ok(dir)
}

/// Monotonic label counter. The first app window is `main-app-2` (matching
/// main.rs's MAIN_WINDOW_COUNTER convention of starting the extras at 2); any
/// number whose window is somehow still live is skipped.
static APP_WINDOW_COUNTER: AtomicU64 = AtomicU64::new(2);

/// appId → live window label, so clicking a floating app's dock pill a second
/// time FOCUSES its window instead of opening another one.
static OPEN_APP_WINDOWS: OnceLock<Mutex<HashMap<String, String>>> = OnceLock::new();

fn open_app_windows() -> &'static Mutex<HashMap<String, String>> {
    OPEN_APP_WINDOWS.get_or_init(|| Mutex::new(HashMap::new()))
}

// ---------------------------------------------------------------------------
// Remembered geometry (increment ④)
// ---------------------------------------------------------------------------

/// One app's remembered window frame, in LOGICAL px (the same units
/// window-state.json uses, so a monitor scale change can't shrink a window).
#[derive(Deserialize, Serialize, Clone, Copy, Debug, PartialEq)]
pub struct SavedGeometry {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

/// Is a remembered frame usable? A 0x0 (or absurd) record is treated as "no
/// memory" — the same rule `hasValidGeometry` applies on the JS side, and the
/// reason a degenerate record can never restore an invisible ghost window.
pub fn geometry_is_usable(geometry: &SavedGeometry) -> bool {
    [geometry.x, geometry.y, geometry.width, geometry.height]
        .iter()
        .all(|value| value.is_finite())
        && geometry.width >= APP_WINDOW_MIN_DIM
        && geometry.height >= APP_WINDOW_MIN_DIM
        && geometry.width <= APP_WINDOW_MAX_DIM
        && geometry.height <= APP_WINDOW_MAX_DIM
}

static GEOMETRY_CACHE: OnceLock<Mutex<HashMap<String, SavedGeometry>>> = OnceLock::new();
static GEOMETRY_LOADED: OnceLock<()> = OnceLock::new();
static GEOMETRY_LAST_WRITE: OnceLock<Mutex<Option<Instant>>> = OnceLock::new();

fn geometry_cache() -> &'static Mutex<HashMap<String, SavedGeometry>> {
    GEOMETRY_CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

/// Read app-windows.json into the cache once per process. A missing or corrupt
/// file is simply "no memories" — never an error the user sees.
fn load_geometry(app: &tauri::AppHandle) {
    if GEOMETRY_LOADED.get().is_some() {
        return;
    }
    let _ = GEOMETRY_LOADED.set(());
    let Ok(root) = data_root(app) else { return };
    let Ok(text) = std::fs::read_to_string(root.join(GEOMETRY_FILE)) else { return };
    let Ok(parsed) = serde_json::from_str::<HashMap<String, SavedGeometry>>(&text) else { return };
    if let Ok(mut cache) = geometry_cache().lock() {
        for (app_id, geometry) in parsed {
            if geometry_is_usable(&geometry) {
                cache.insert(app_id, geometry);
            }
        }
    }
}

/// Write the cache to disk on a background thread (atomically: temp file +
/// rename, like main.rs's write_app_data, so a crash mid-write can't truncate
/// it). `force` bypasses the throttle — used on blur and on close, where this
/// is the last chance to record where the user left the window.
fn flush_geometry(app: &tauri::AppHandle, force: bool) {
    if !force {
        let Ok(mut last) = GEOMETRY_LAST_WRITE.get_or_init(|| Mutex::new(None)).lock() else { return };
        if let Some(at) = *last {
            if at.elapsed() < GEOMETRY_WRITE_THROTTLE {
                return;
            }
        }
        *last = Some(Instant::now());
    } else if let Ok(mut last) = GEOMETRY_LAST_WRITE.get_or_init(|| Mutex::new(None)).lock() {
        *last = Some(Instant::now());
    }
    let Ok(cache) = geometry_cache().lock() else { return };
    let Ok(json) = serde_json::to_string_pretty(&*cache) else { return };
    drop(cache);
    let app = app.clone();
    std::thread::spawn(move || {
        let Ok(root) = data_root(&app) else { return };
        let target = root.join(GEOMETRY_FILE);
        let tmp = root.join(format!(".{}.tmp", GEOMETRY_FILE));
        if std::fs::write(&tmp, json.as_bytes()).is_err() {
            return;
        }
        if std::fs::rename(&tmp, &target).is_err() {
            let _ = std::fs::remove_file(&tmp);
        }
    });
}

/// Read `window`'s current frame and remember it for `app_id`.
fn remember_geometry(app: &tauri::AppHandle, app_id: &str, label: &str, force: bool) {
    let Some(win) = app.get_webview_window(label) else { return };
    let Ok(position) = win.outer_position() else { return };
    let Ok(size) = win.outer_size() else { return };
    // Logical px, so a window remembered on a 2x display reopens the same
    // apparent size on a 1x one.
    let scale = win.scale_factor().unwrap_or(1.0);
    let logical_position = position.to_logical::<f64>(scale);
    let logical_size = size.to_logical::<f64>(scale);
    let geometry = SavedGeometry {
        x: logical_position.x,
        y: logical_position.y,
        width: logical_size.width,
        height: logical_size.height,
    };
    if !geometry_is_usable(&geometry) {
        return;
    }
    if let Ok(mut cache) = geometry_cache().lock() {
        if cache.get(app_id) == Some(&geometry) && !force {
            return;
        }
        cache.insert(app_id.to_string(), geometry);
    }
    flush_geometry(app, force);
}

// ---------------------------------------------------------------------------
// window-state.json priming (so the new window boots into the app)
// ---------------------------------------------------------------------------

/// Upsert `{ label, section, externalAppId }` into main.rs's window-state.json
/// so the booting webview's `consumeRestoredSection()` opens the app straight
/// away instead of falling back to the shared section key.
///
/// Done with serde_json::Value rather than a copy of main.rs's
/// `WindowStateRecord` on purpose: the record gains fields over time (focusId,
/// projectRoot, createMode… ), and a Value round-trip preserves every other
/// window's record verbatim instead of silently dropping what this module does
/// not know about. Written SYNCHRONOUSLY before the window is built, so the new
/// webview cannot possibly read the file before the record is there.
fn prime_window_record(
    app: &tauri::AppHandle,
    label: &str,
    section: &str,
    external_app_id: &str,
) -> Result<(), String> {
    let root = data_root(app)?;
    let path = root.join(WINDOW_STATE_FILE);
    let mut records: Vec<serde_json::Value> = std::fs::read_to_string(&path)
        .ok()
        .and_then(|text| serde_json::from_str::<Vec<serde_json::Value>>(&text).ok())
        .unwrap_or_default();
    // 🔴 Every field main.rs's WindowStateRecord requires must be present, or
    // read_window_state fails for the WHOLE array ("Bad window-state JSON") and
    // every window loses its restore. The geometry placeholders are 0 on
    // purpose: hasValidGeometry (src/lib/windowGeometry.ts) reads 0x0 as "no
    // geometry" and leaves the window at the size Rust created it with.
    let record = serde_json::json!({
        "label": label,
        "section": section,
        "monitor": serde_json::Value::Null,
        "x": 0.0,
        "y": 0.0,
        "width": 0.0,
        "height": 0.0,
        "maximized": false,
        "externalAppId": external_app_id,
    });
    match records
        .iter()
        .position(|r| r.get("label").and_then(|v| v.as_str()) == Some(label))
    {
        Some(index) => {
            if let Some(existing) = records[index].as_object_mut() {
                existing.insert("section".to_string(), serde_json::json!(section));
                existing.insert("externalAppId".to_string(), serde_json::json!(external_app_id));
            } else {
                records[index] = record;
            }
        }
        None => records.push(record),
    }
    let json = serde_json::to_string(&records).map_err(|e| format!("Failed to encode window state: {}", e))?;
    let tmp = root.join(format!(".{}.tmp", WINDOW_STATE_FILE));
    std::fs::write(&tmp, json.as_bytes()).map_err(|e| format!("Failed to write {}: {}", tmp.display(), e))?;
    std::fs::rename(&tmp, &path).map_err(|e| {
        let _ = std::fs::remove_file(&tmp);
        format!("Failed to finalize {}: {}", path.display(), e)
    })
}

// ---------------------------------------------------------------------------
// The commands
// ---------------------------------------------------------------------------

/// Look the app up in the content store and return `(display name, window
/// declaration)`. The manifest in SQLite is the ONLY source for the window
/// spec — never an argument from the caller — so app JS (and a compromised
/// renderer) cannot invent geometry, always-on-top or a taskbar-hidden window.
fn window_decl_of(app: &tauri::AppHandle, app_id: &str) -> Result<(String, serde_json::Value), String> {
    let state = app.state::<crate::db::DbState>();
    let row = crate::db::read_item(app, &state, EXTERNAL_APPS_DOMAIN, app_id)?
        .ok_or_else(|| format!("App \"{}\" is not installed.", app_id))?;
    let record: serde_json::Value =
        serde_json::from_str(&row).map_err(|_| format!("Corrupt app record for \"{}\".", app_id))?;
    let manifest = record
        .get("manifest")
        .ok_or_else(|| format!("App \"{}\" has no manifest.", app_id))?;
    if !declares_floating_window(manifest) {
        return Err(format!("App \"{}\" did not declare a floating window.", app_id));
    }
    let name = manifest
        .get("name")
        .and_then(|v| v.as_str())
        .unwrap_or(app_id)
        .to_string();
    let decl = manifest.get("window").cloned().unwrap_or(serde_json::Value::Null);
    let errors = validate_window_decl(&decl);
    if !errors.is_empty() {
        return Err(format!(
            "App \"{}\" has an invalid \"window\" declaration: {}",
            app_id,
            errors.join(" ")
        ));
    }
    Ok((name, decl))
}

/// Open (or focus) `app_id` in its own floating, dock-free window.
///
/// `section` is the built-in section the app's window sits on top of — the same
/// backdrop `open_shell_window` takes for the "Open in New Window" path. It is
/// never visible (the app overlay covers it), but the frontend needs SOME
/// section mounted, and carrying the caller's current one keeps a restored
/// window consistent with the rest of the app.
///
/// Returns the window's label. Synchronous on purpose: WebviewWindowBuilder must
/// run on the main thread and Tauri dispatches sync commands there (exactly how
/// main.rs's open_shell_window does it).
#[tauri::command]
pub fn open_app_window(
    app: tauri::AppHandle,
    app_id: String,
    section: Option<String>,
) -> Result<String, String> {
    let app_id = sanitize_app_id(&app_id)?;
    let (name, decl) = window_decl_of(&app, &app_id)?;
    let spec = resolve_window_spec(&decl, &name);

    // Already open? Focus it — a second click on the dock pill must raise the
    // window the user already has, not litter the screen with duplicates.
    let existing = open_app_windows()
        .lock()
        .ok()
        .and_then(|map| map.get(&app_id).cloned());
    if let Some(label) = existing {
        if let Some(win) = app.get_webview_window(&label) {
            let _ = win.unminimize();
            let _ = win.show();
            let _ = win.set_focus();
            return Ok(label);
        }
        // Stale entry (the window is gone) — fall through and open a fresh one.
        if let Ok(mut map) = open_app_windows().lock() {
            map.remove(&app_id);
        }
    }

    // Clone the MAIN window's config so an app window can never drift from
    // ChatOSS's own look (background colour, macOS overlay title bar, hidden
    // title, dragDropEnabled …), then override only what makes it a floating
    // app window. Same technique as main.rs's open_main_window.
    let mut config = app
        .config()
        .app
        .windows
        .iter()
        .find(|w| w.label == "main")
        .cloned()
        .ok_or_else(|| "main window config not found".to_string())?;

    let label = loop {
        let n = APP_WINDOW_COUNTER.fetch_add(1, Ordering::Relaxed);
        let candidate = format!("{}{}", APP_WINDOW_LABEL_PREFIX, n);
        if app.get_webview_window(&candidate).is_none() {
            break candidate;
        }
    };

    config.label = label.clone();
    config.title = spec.title.clone();
    config.width = spec.width;
    config.height = spec.height;
    // 🔴 The main window's minWidth/minHeight are 720x560 — leaving them would
    // silently refuse every small window the manifest asks for.
    config.min_width = Some(spec.min_width);
    config.min_height = Some(spec.min_height);
    config.resizable = spec.resizable;
    config.decorations = spec.decorations;
    config.always_on_top = spec.always_on_top;
    config.skip_taskbar = spec.skip_taskbar;
    config.maximized = false;
    config.fullscreen = false;

    // Increment ④: reopen where the user left it. A remembered frame overrides
    // the manifest's initial size — the user resized it on purpose.
    load_geometry(&app);
    let remembered = geometry_cache()
        .lock()
        .ok()
        .and_then(|cache| cache.get(&app_id).copied())
        .filter(geometry_is_usable);
    match remembered {
        Some(geometry) => {
            config.width = geometry.width;
            config.height = geometry.height;
            config.x = Some(geometry.x);
            config.y = Some(geometry.y);
            config.center = false;
        }
        None => {
            config.x = None;
            config.y = None;
            config.center = true;
        }
    }

    // Prime the durable record BEFORE the webview exists, so its boot-time
    // read can't lose the race.
    let backdrop = section.as_deref().unwrap_or("chat");
    if let Err(err) = prime_window_record(&app, &label, backdrop, &app_id) {
        eprintln!("[chatoss] app window: could not prime window state: {}", err);
    }

    let window = WebviewWindowBuilder::from_config(&app, &config)
        .map_err(|e| format!("Could not configure the app window: {e}"))?
        .build()
        .map_err(|e| format!("Could not open the app window: {e}"))?;

    if let Ok(mut map) = open_app_windows().lock() {
        map.insert(app_id.clone(), label.clone());
    }

    // Per-window geometry hook (increment ④). Scoped to THIS window, so it adds
    // nothing to main.rs's global handler and cannot affect other windows.
    // CloseRequested is observed, never intercepted — main.rs's global handler
    // still runs the flush-then-destroy handshake.
    let handle = app.clone();
    let hook_id = app_id.clone();
    let hook_label = label.clone();
    window.on_window_event(move |event| match event {
        tauri::WindowEvent::Moved(_) | tauri::WindowEvent::Resized(_) => {
            remember_geometry(&handle, &hook_id, &hook_label, false);
        }
        // Blur and close are the two moments where this is the LAST chance to
        // record the frame (⌘Q never reaches this window's own close path), so
        // they force the write past the throttle.
        tauri::WindowEvent::Focused(false) | tauri::WindowEvent::CloseRequested { .. } => {
            remember_geometry(&handle, &hook_id, &hook_label, true);
        }
        tauri::WindowEvent::Destroyed => {
            if let Ok(mut map) = open_app_windows().lock() {
                if map.get(&hook_id).map(|l| l == &hook_label).unwrap_or(false) {
                    map.remove(&hook_id);
                }
            }
        }
        _ => {}
    });

    Ok(label)
}

/// Close THIS app window. Used by the × in the app's own titlebar, which is the
/// only way out of an undecorated window.
///
/// 🔴 Goes through `close()` (raising CloseRequested), never `destroy()`, so
/// main.rs's window-close flush handshake still runs and the window's unsaved
/// state is persisted exactly as the red button would persist it. Refuses on a
/// non-app window so the command can never be used to close the main shell.
#[tauri::command]
pub fn close_app_window(window: tauri::Window) -> Result<(), String> {
    if !window.label().starts_with(APP_WINDOW_LABEL_PREFIX) {
        return Err("close_app_window only closes floating app windows.".to_string());
    }
    window
        .close()
        .map_err(|e| format!("Could not close the app window: {e}"))
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn manifest_with(window: serde_json::Value) -> serde_json::Value {
        json!({ "id": "com.example.term", "name": "Term Coder", "capabilities": ["terminal"], "window": window })
    }

    // 🔴 The invariant the whole feature rests on: no declaration = no window.
    #[test]
    fn no_window_block_means_inline() {
        let manifest = json!({ "id": "com.example.term", "name": "Term Coder" });
        assert!(!declares_floating_window(&manifest));
        assert!(!declares_floating_window(&manifest_with(json!({ "floating": false }))));
        assert!(!declares_floating_window(&manifest_with(json!("yes"))));
        assert!(!declares_floating_window(&manifest_with(json!([]))));
        assert!(!declares_floating_window(&manifest_with(json!({}))));
    }

    #[test]
    fn a_floating_declaration_is_recognized() {
        assert!(declares_floating_window(&manifest_with(json!({ "floating": true }))));
        assert!(declares_floating_window(&manifest_with(
            json!({ "floating": true, "width": 720, "height": 460 })
        )));
    }

    // A superseding app owns a built-in's slot in the MAIN window, so it can
    // never also be a floating window (validateManifest rejects the pair; this
    // is the never-trust-the-record half).
    #[test]
    fn supersedes_wins_over_floating() {
        let mut manifest = manifest_with(json!({ "floating": true }));
        manifest["supersedes"] = json!(["code"]);
        assert!(!declares_floating_window(&manifest));
        manifest["supersedes"] = json!([]);
        assert!(declares_floating_window(&manifest));
    }

    #[test]
    fn defaults_match_the_documented_ones() {
        let spec = resolve_window_spec(&json!({ "floating": true }), "Term Coder");
        assert_eq!(spec.width, DEFAULT_WIDTH);
        assert_eq!(spec.height, DEFAULT_HEIGHT);
        assert_eq!(spec.min_width, DEFAULT_MIN_WIDTH);
        assert_eq!(spec.min_height, DEFAULT_MIN_HEIGHT);
        assert!(!spec.always_on_top);
        // Decorations default TRUE — an undecorated window has no system close
        // button, so the default must always leave a way out.
        assert!(spec.decorations);
        assert!(spec.resizable);
        assert!(!spec.skip_taskbar);
        assert_eq!(spec.title, "Term Coder");
    }

    #[test]
    fn a_declared_spec_is_carried_through() {
        let spec = resolve_window_spec(
            &json!({
                "floating": true, "width": 640, "height": 400, "minWidth": 300, "minHeight": 200,
                "alwaysOnTop": true, "decorations": false, "resizable": false, "skipTaskbar": true,
                "title": "Terminal"
            }),
            "Term Coder",
        );
        assert_eq!(spec.width, 640.0);
        assert_eq!(spec.height, 400.0);
        assert_eq!(spec.min_width, 300.0);
        assert_eq!(spec.min_height, 200.0);
        assert!(spec.always_on_top);
        assert!(!spec.decorations);
        assert!(!spec.resizable);
        assert!(spec.skip_taskbar);
        assert_eq!(spec.title, "Terminal");
    }

    // 🔴 The last line of defence: a hand-edited record must never become a
    // window the user cannot see, hit or close.
    #[test]
    fn a_junk_record_is_clamped_not_obeyed() {
        let spec = resolve_window_spec(
            &json!({
                "floating": true, "width": 5, "height": -3, "minWidth": 99999, "minHeight": 99999,
                "alwaysOnTop": "yes", "decorations": 0, "title": ""
            }),
            "Term Coder",
        );
        assert_eq!(spec.width, APP_WINDOW_MIN_DIM);
        assert_eq!(spec.height, APP_WINDOW_MIN_DIM);
        assert!(spec.min_width <= spec.width);
        assert!(spec.min_height <= spec.height);
        // Wrong-typed booleans fall back to their defaults rather than to false.
        assert!(!spec.always_on_top);
        assert!(spec.decorations);
        // An empty title falls back to the app name, never to an empty window title.
        assert_eq!(spec.title, "Term Coder");

        let huge = resolve_window_spec(&json!({ "floating": true, "width": 99999, "height": 99999 }), "X");
        assert_eq!(huge.width, APP_WINDOW_MAX_DIM);
        assert_eq!(huge.height, APP_WINDOW_MAX_DIM);

        let nameless = resolve_window_spec(&json!({ "floating": true }), "");
        assert_eq!(nameless.title, "App");

        let long = resolve_window_spec(&json!({ "floating": true, "title": "x".repeat(400) }), "X");
        assert_eq!(long.title.chars().count(), MAX_TITLE_CHARS);
    }

    #[test]
    fn validation_mirrors_the_typescript_rules() {
        assert!(validate_window_decl(&json!({ "floating": true })).is_empty());
        assert!(validate_window_decl(&json!({ "floating": false })).is_empty());
        // Forward compatible: an unknown key must not fail an install.
        assert!(validate_window_decl(&json!({ "floating": true, "vibrancy": "dark" })).is_empty());

        let not_object = validate_window_decl(&json!("yes"));
        assert_eq!(not_object.len(), 1);
        assert!(not_object[0].contains("must be an object"));

        assert!(validate_window_decl(&json!({}))[0].contains("floating"));
        assert!(validate_window_decl(&json!({ "floating": "true" }))[0].contains("floating"));

        for bad in [json!(12), json!(0), json!(-400), json!(99999), json!("720")] {
            let errors = validate_window_decl(&json!({ "floating": true, "width": bad }));
            assert!(
                errors.iter().any(|e| e.contains("\"window\".width")),
                "width {bad} should be rejected, got {errors:?}"
            );
        }
        // The extremes of the accepted range are accepted.
        assert!(validate_window_decl(
            &json!({ "floating": true, "width": APP_WINDOW_MIN_DIM, "height": APP_WINDOW_MAX_DIM })
        )
        .is_empty());

        let contradiction = validate_window_decl(&json!({ "floating": true, "width": 400, "minWidth": 900 }));
        assert!(contradiction.iter().any(|e| e.contains("cannot be larger than")));

        for field in ["alwaysOnTop", "decorations", "resizable", "skipTaskbar"] {
            let mut decl = json!({ "floating": true });
            decl[field] = json!("yes");
            let errors = validate_window_decl(&decl);
            assert!(
                errors.iter().any(|e| e.contains(field)),
                "{field} should have to be a boolean, got {errors:?}"
            );
        }

        assert!(validate_window_decl(&json!({ "floating": true, "title": "" }))[0].contains("title"));
        assert!(validate_window_decl(&json!({ "floating": true, "title": 7 }))[0].contains("title"));
        assert!(
            validate_window_decl(&json!({ "floating": true, "title": "x".repeat(MAX_TITLE_CHARS + 1) }))[0]
                .contains("title")
        );
    }

    // 🔴 Both globs that make a shell window work at all key on this prefix:
    // the capabilities file's ["main", "main-*"] (IPC — without it the app
    // bridge is dead) and main.rs's is_shell_window_label (the quit-flush
    // handshake — without it a close loses unsaved content).
    /// The two source-level facts an app window depends on, as a predicate — so
    /// the tests below can prove the check DETECTS its regression by running it
    /// against a mutated copy of the source (a check that cannot fail is not a
    /// check). See AGENTS.md golden rule #11.
    fn shell_window_glob_intact(capabilities: &str, main_rs: &str) -> bool {
        capabilities.contains("main-*")
            && main_rs.contains("label == \"main\" || label.starts_with(\"main-\")")
    }

    fn commands_registered(main_rs: &str) -> bool {
        main_rs.contains("mod app_window;")
            && main_rs.contains("app_window::open_app_window")
            && main_rs.contains("app_window::close_app_window")
    }

    #[test]
    fn the_label_prefix_stays_a_shell_window() {
        assert!(APP_WINDOW_LABEL_PREFIX.starts_with("main-"));
        let label = format!("{}2", APP_WINDOW_LABEL_PREFIX);
        assert!(label == "main" || label.starts_with("main-"));
        let capabilities = include_str!("../capabilities/default.capabilities.json");
        let main_rs = include_str!("main.rs");
        assert!(
            shell_window_glob_intact(capabilities, main_rs),
            "an app window needs BOTH the main-* capability glob (IPC for the bridge) and \
             is_shell_window_label's main- prefix (the quit-flush handshake)"
        );
        // Prove the check fails when either half is removed.
        assert!(!shell_window_glob_intact(&capabilities.replace("main-*", "main"), main_rs));
        assert!(!shell_window_glob_intact(
            capabilities,
            &main_rs.replace("label.starts_with(\"main-\")", "false")
        ));
    }

    // Both commands must be registered, or clicking a floating app's dock pill
    // fails with "command not found" at runtime — invisible to tsc and cargo.
    #[test]
    fn main_rs_registers_the_app_window_commands() {
        let main_rs = include_str!("main.rs");
        assert!(
            commands_registered(main_rs),
            "main.rs must declare `mod app_window;` and register both commands in generate_handler!"
        );
        // Prove the check fails for each individual omission.
        assert!(!commands_registered(&main_rs.replace("mod app_window;", "")));
        assert!(!commands_registered(&main_rs.replace("app_window::open_app_window", "")));
        assert!(!commands_registered(&main_rs.replace("app_window::close_app_window", "")));
    }

    #[test]
    fn app_ids_are_bounded_and_boring() {
        assert_eq!(sanitize_app_id("com.example.term").unwrap(), "com.example.term");
        assert_eq!(sanitize_app_id("  dev-app_1  ").unwrap(), "dev-app_1");
        assert!(sanitize_app_id("").is_err());
        assert!(sanitize_app_id("   ").is_err());
        assert!(sanitize_app_id("../../etc/passwd").is_err());
        assert!(sanitize_app_id("app/../other").is_err());
        assert!(sanitize_app_id(&"x".repeat(MAX_APP_ID_LEN + 1)).is_err());
    }

    #[test]
    fn a_degenerate_remembered_frame_is_ignored() {
        let usable = SavedGeometry { x: 120.0, y: 80.0, width: 720.0, height: 460.0 };
        assert!(geometry_is_usable(&usable));
        // A 0x0 record is the "primed but never captured" case — restoring it
        // would leave a live but invisible, unraisable ghost window.
        assert!(!geometry_is_usable(&SavedGeometry { x: 0.0, y: 0.0, width: 0.0, height: 0.0 }));
        assert!(!geometry_is_usable(&SavedGeometry { x: 0.0, y: 0.0, width: 10.0, height: 460.0 }));
        assert!(!geometry_is_usable(&SavedGeometry {
            x: f64::NAN,
            y: 0.0,
            width: 720.0,
            height: 460.0
        }));
        assert!(!geometry_is_usable(&SavedGeometry { x: 0.0, y: 0.0, width: 99999.0, height: 460.0 }));
        // A negative position IS valid — a window on a display left of the primary.
        assert!(geometry_is_usable(&SavedGeometry { x: -1800.0, y: -200.0, width: 720.0, height: 460.0 }));
    }

    #[test]
    fn geometry_round_trips_through_json() {
        let mut map: HashMap<String, SavedGeometry> = HashMap::new();
        map.insert(
            "com.example.term".to_string(),
            SavedGeometry { x: -12.5, y: 44.0, width: 700.0, height: 420.0 },
        );
        let json = serde_json::to_string(&map).unwrap();
        let back: HashMap<String, SavedGeometry> = serde_json::from_str(&json).unwrap();
        assert_eq!(back, map);
        // A corrupt file must degrade to "no memories", never to a panic.
        assert!(serde_json::from_str::<HashMap<String, SavedGeometry>>("{oops").is_err());
    }
}
