// A window's web view restarting under it — recorded, explained, and survivable.
//
// 🔴 THE FAILURE THIS EXISTS FOR (2026-10, "it switched me to a new project"). On
// macOS each window's web content lives in a SEPARATE process that the OS may
// kill — memory pressure, a crash — and Tauri's default reaction to that
// (`tauri-runtime-wry`, macOS) is a SILENT `webview.reload()`: one `log::debug!`
// line and nothing else. Everything JavaScript-side dies at that instant: every
// running agent turn, every parked orchestrator waiting on its sub-agents (the
// auto-resume lived in memory), the terminal views. The page then boots again as
// if it were a fresh launch — and a fresh launch with several windows open
// restores the WRONG things: the section from the one localStorage key every
// window shares (last writer wins — the window that was in Kanban), and the
// "active chat" as the most recently updated one across ALL projects (a
// sub-agent's, in some other repo). To the user: three agents stopped, the app
// jumped to another project, and later the Code window turned into Kanban, with
// no message saying anything happened.
//
// This module is the native half of the fix:
//   • it installs our own web-content-process-terminate hook (macOS only; the
//     hook replaces Tauri's default, so it RELOADS itself) that records the
//     restart per window label;
//   • it keeps each window's last-reported list of running chats, so the record
//     can say WHAT was interrupted;
//   • `take_webview_restart` hands the record to the reloaded page exactly once,
//     which turns it into a notice for the user (lib/webviewRestart.ts).
// The page's own view state (section, chat, project) comes back through
// `read_window_context` in main.rs, which reads the same process-wide buffer the
// quit-time window-state save has always used.
//
// Process memory only, on purpose: a restart of the whole app starts over (the
// durable window-state file covers that path), and nothing here needs to outlive
// the process. The bookkeeping is a plain struct so the unit tests drive it
// without a window.

use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::sync::{Mutex, OnceLock};

/// One chat that was running (or parked waiting on others) when the page died,
/// as last reported by the window — display data only.
#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WindowRun {
    /// The app section that owns it ("code", "chat", "kanban", …).
    pub section: String,
    pub id: String,
    pub title: String,
    /// "running" | "awaiting".
    pub status: String,
}

/// What the reloaded page is told about its predecessor dying.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WebviewRestart {
    /// When the process died, ms since the Unix epoch.
    pub at_ms: u64,
    /// How many times THIS window has restarted since the app launched (1 = the first).
    pub count: u32,
    /// Everything this window had running, as last reported — now interrupted.
    pub runs: Vec<WindowRun>,
}

/// The bookkeeping. One per process (below); constructed bare in tests.
#[derive(Default)]
pub struct Registry {
    runs: HashMap<String, Vec<WindowRun>>,
    restarts: HashMap<String, WebviewRestart>,
    counts: HashMap<String, u32>,
}

impl Registry {
    /// The window reports what it has running (replaces its previous report).
    pub fn set_runs(&mut self, label: &str, runs: Vec<WindowRun>) {
        if runs.is_empty() {
            self.runs.remove(label);
        } else {
            self.runs.insert(label.to_string(), runs);
        }
    }

    /// The window's web content process died. Snapshots what was running, bumps the
    /// per-window counter, and clears the run list (the reloaded page re-reports).
    // (Only the macOS hook calls this outside tests — the other platforms never
    // see their web view die this way — hence the allow.)
    #[cfg_attr(not(any(target_os = "macos", test)), allow(dead_code))]
    pub fn record(&mut self, label: &str, at_ms: u64) -> WebviewRestart {
        let count = self.counts.entry(label.to_string()).or_insert(0);
        *count += 1;
        let restart = WebviewRestart {
            at_ms,
            count: *count,
            runs: self.runs.remove(label).unwrap_or_default(),
        };
        self.restarts.insert(label.to_string(), restart.clone());
        restart
    }

    /// Hand the pending restart to the reloaded page — once.
    pub fn take(&mut self, label: &str) -> Option<WebviewRestart> {
        self.restarts.remove(label)
    }
}

static REGISTRY: OnceLock<Mutex<Registry>> = OnceLock::new();

fn registry() -> &'static Mutex<Registry> {
    REGISTRY.get_or_init(|| Mutex::new(Registry::default()))
}

#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// The window reports which chats it has running or parked. Called by the page
/// whenever that set changes; best-effort, fire-and-forget.
#[tauri::command]
pub fn set_window_runs(window: tauri::Window, runs: Vec<WindowRun>) {
    if let Ok(mut reg) = registry().lock() {
        reg.set_runs(window.label(), runs);
    }
}

/// The reloaded page asks, once per boot, whether it is the product of a web view
/// restart. `None` on a normal launch, a quit-and-relaunch, or a plain user reload.
#[tauri::command]
pub fn take_webview_restart(window: tauri::Window) -> Option<WebviewRestart> {
    registry().lock().ok().and_then(|mut reg| reg.take(window.label()))
}

/// Install the termination hook on the app builder. macOS only — the hook does not
/// exist on other platforms (their web views do not die this way). Because setting
/// ANY hook replaces Tauri's default reload, ours must reload too, or the window
/// would be left blank.
pub fn install<R: tauri::Runtime>(builder: tauri::Builder<R>) -> tauri::Builder<R> {
    #[cfg(target_os = "macos")]
    {
        builder.on_web_content_process_terminate(|webview| {
            let label = webview.label().to_string();
            let restart = match registry().lock() {
                Ok(mut reg) => reg.record(&label, now_ms()),
                Err(_) => WebviewRestart { at_ms: now_ms(), count: 0, runs: Vec::new() },
            };
            eprintln!(
                "[chatoss] the web content process of window '{}' terminated (restart #{}, {} chat(s) interrupted) — reloading it",
                label,
                restart.count,
                restart.runs.len()
            );
            if let Err(error) = webview.reload() {
                eprintln!("[chatoss] could not reload window '{}' after its web process died: {}", label, error);
            }
        })
    }
    #[cfg(not(target_os = "macos"))]
    {
        builder
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn run(id: &str) -> WindowRun {
        WindowRun { section: "code".into(), id: id.into(), title: format!("chat {id}"), status: "running".into() }
    }

    #[test]
    fn a_restart_carries_what_was_running() {
        let mut reg = Registry::default();
        reg.set_runs("main", vec![run("a"), run("b")]);
        let restart = reg.record("main", 1_700_000_000_000);
        assert_eq!(restart.count, 1);
        assert_eq!(restart.at_ms, 1_700_000_000_000);
        assert_eq!(restart.runs.iter().map(|r| r.id.as_str()).collect::<Vec<_>>(), ["a", "b"]);
    }

    #[test]
    fn the_page_gets_the_restart_exactly_once() {
        let mut reg = Registry::default();
        reg.record("main", 5);
        assert!(reg.take("main").is_some());
        assert!(reg.take("main").is_none(), "a second boot must not be told about the same restart");
    }

    #[test]
    fn a_normal_boot_is_told_nothing() {
        let mut reg = Registry::default();
        reg.set_runs("main", vec![run("a")]);
        assert!(reg.take("main").is_none(), "running chats alone are not a restart");
    }

    #[test]
    fn windows_are_independent() {
        let mut reg = Registry::default();
        reg.set_runs("main", vec![run("a")]);
        reg.set_runs("main-2", vec![run("z")]);
        let restart = reg.record("main-2", 9);
        assert_eq!(restart.runs[0].id, "z", "a window's restart reports only its own chats");
        assert!(reg.take("main").is_none(), "the other window was not restarted");
        // …and the survivor's report is untouched.
        let later = reg.record("main", 10);
        assert_eq!(later.runs[0].id, "a");
    }

    #[test]
    fn the_counter_is_per_window_and_keeps_counting() {
        let mut reg = Registry::default();
        assert_eq!(reg.record("main", 1).count, 1);
        assert_eq!(reg.record("main", 2).count, 2);
        assert_eq!(reg.record("main-2", 3).count, 1);
    }

    #[test]
    fn a_new_report_replaces_the_old_and_an_empty_one_clears_it() {
        let mut reg = Registry::default();
        reg.set_runs("main", vec![run("a"), run("b")]);
        reg.set_runs("main", vec![run("c")]);
        reg.set_runs("main-2", vec![run("z")]);
        reg.set_runs("main-2", vec![]);
        assert_eq!(reg.record("main", 1).runs.len(), 1);
        assert!(reg.record("main-2", 2).runs.is_empty(), "everything finished before the page died: nothing was interrupted");
    }

    #[test]
    fn the_run_list_does_not_leak_into_the_next_restart() {
        let mut reg = Registry::default();
        reg.set_runs("main", vec![run("a")]);
        reg.record("main", 1);
        // The reloaded page has not re-reported yet when it dies again.
        assert!(reg.record("main", 2).runs.is_empty(), "the first restart's runs were consumed by it");
    }

    #[test]
    fn the_wire_shape_is_camel_case() {
        let json = serde_json::to_value(WebviewRestart { at_ms: 7, count: 2, runs: vec![run("a")] }).unwrap();
        assert_eq!(json["atMs"], 7);
        assert_eq!(json["count"], 2);
        assert_eq!(json["runs"][0]["section"], "code");
        let parsed: WindowRun = serde_json::from_str(r#"{"section":"chat","id":"x","title":"T","status":"awaiting"}"#).unwrap();
        assert_eq!(parsed.status, "awaiting");
    }
}
