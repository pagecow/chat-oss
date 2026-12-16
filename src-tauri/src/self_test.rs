// ── Packaged-app self-test mode (postmortem card 2) ──────────────────────────
//
// The two-day OpenCode freeze shipped through FOUR releases that were each
// "verified" while the primary repro was still red — because the only
// end-to-end verifier was the user, re-testing every shipped build by hand
// (docs/opencode-terminal-freeze-postmortem.md, backlog card 2). This module
// is the Rust half of the fix: launching the app binary with `--self-test`
// boots a diagnostics mode that runs the real terminal pipeline against the
// failing configuration and exits nonzero on any failure, so releases are
// SYMPTOM-verified before they ship instead of component-verified.
//
// What lives here (the webview half is src/selftest/SelfTestApp.tsx +
// src/lib/selfTest.ts):
//   • `--self-test` detection on plain process argv (before any plugin runs —
//     single-instance must NOT be registered in this mode, or a release-gate
//     run alongside the user's running ChatOSS would be silently swallowed by
//     the running instance and exit 0 having tested nothing);
//   • `self_test_enabled` — the webview asks this at boot (main.tsx) to decide
//     whether to mount the diagnostics surface instead of the normal app;
//   • `self_test_cli_available` — is a coding CLI on the (augmented) PATH the
//     real spawn would use? A missing CLI is a SKIP with a note, never a hang;
//   • `self_test_scratch_dir` — a scratch folder under the app data dir for the
//     live spawns (the self-test NEVER touches user conversations, so the CLIs
//     boot in an isolated empty dir, not a user project);
//   • `self_test_finish` — write the JSON report to
//     <app-data-dir>/self-test-report.json, print the human summary to stdout,
//     tear the PTYs down, and EXIT with the suite's code so scripts/CI can
//     gate on it;
//   • the suite WATCHDOG — if the webview never finishes (a broken bundle that
//     can't even mount the diagnostics surface, a wedged step), this thread
//     exits nonzero after SELF_TEST_WATCHDOG_MS so the release gate fails
//     instead of hanging forever.
//
// 🔴 Reaper-safety is a hard requirement and lives on the webview side
// (src/lib/selfTest.ts): the self-test spawns through the real launch pipeline
// under a diagnostics session identity (`chatoss-self-test:`), and the
// useCodeChat reaper treats that identity as exempt — during the hunt, probes
// whose conversation ids weren't real conversations were disposed in <1s.
//
// 🔴 Nothing in this mode touches user conversations: main.rs gates the
// conversation-store setup steps (migration, session reconcile, app-db init,
// the periodic maintenance thread) off in self-test mode, and the webview
// never calls initContentStore. The only db writes are the ones the always-on
// error capture makes — which is the evidence the report counts.

use serde::Deserialize;
use tauri::{AppHandle, Emitter, Manager};

/// Was the binary launched with `--self-test`? Read ONCE at startup (main) —
/// plain argv scan, no Tauri involved, so it can gate plugin registration
/// before the builder runs.
pub fn self_test_requested() -> bool {
    // args_os, not args: this runs first thing in main() on EVERY launch, and
    // std::env::args() panics on a non-UTF-8 argument (a Linux .desktop %u/%f
    // launch can carry one). A non-UTF-8 arg is simply not the flag.
    std::env::args_os()
        .skip(1)
        .any(|arg| arg.to_str().map(|s| s.trim() == "--self-test").unwrap_or(false))
}

/// Cached answer for `self_test_enabled` (the flag cannot change mid-run).
pub(crate) fn self_test_enabled_cached() -> bool {
    static ENABLED: std::sync::OnceLock<bool> = std::sync::OnceLock::new();
    *ENABLED.get_or_init(self_test_requested)
}

/// The webview's boot probe: are we in diagnostics mode? (main.tsx mounts
/// SelfTestApp instead of App and skips initContentStore when this is true.)
#[tauri::command]
pub fn self_test_enabled() -> bool {
    self_test_enabled_cached()
}

/// Is `name` (a bare program name like `opencode` / `claude` / `codex` /
/// `chatoss`) resolvable on the SAME augmented PATH the real spawn path uses
/// (process.rs augmented_path + resolve_program — the packaged GUI app inherits
/// launchd's minimal PATH, so this is the only resolution that tells the
/// truth)? A missing CLI is reported so the suite can SKIP it with a note.
/// SYNC on purpose: a fast metadata walk, and sync commands run off the tokio
/// workers (out of the check-async-blocking defect class by design).
#[tauri::command]
pub fn self_test_cli_available(name: String) -> bool {
    let path_env = crate::process::augmented_path();
    crate::process::resolve_program(&name, &path_env)
        != name
}

/// Print one progress line to the SAME stdout the launching script inherits
/// (self_test_finish's summary lines land there too) — ONLY in --self-test
/// mode, so this can never leak a line into a normal user's console. Called
/// by SelfTestApp's `log()` on every `[check]`/`[cli]`/`[fixture]` line so
/// scripts/run-self-test.sh and CI see live progress.
///
/// 🔴 THE GAP THIS CLOSES. Before this command existed, `log()` wrote ONLY to
/// the webview's own DOM (`setLines`) — a hang anywhere in the suite (the
/// Claude folder-trust dialog stall that motivated this whole rework) left
/// the launching script's stdout completely silent for the full 10 minutes
/// until the Rust watchdog fired, with no way to tell which CLI, or which
/// step of which CLI, it was stuck on.
#[tauri::command]
pub fn self_test_log(line: String) {
    if self_test_enabled_cached() {
        println!("[self-test] {}", line);
    }
}

/// The report file name inside the app data dir (macOS:
/// ~/Library/Application Support/com.chatoss.desktop/self-test-report.json).
/// The release gate (scripts/run-self-test.sh + RELEASE.md) and the webview
/// both name this file; a silent rename would break the gate — see the test.
pub const SELF_TEST_REPORT_FILE: &str = "self-test-report.json";

/// The scratch folder the live CLI spawns boot in (wiped + recreated on every
/// `self_test_scratch_dir` call so the fresh-dir trust paths stay
/// deterministic — see `self_test_scratch_dir`).
pub const SELF_TEST_SCRATCH_DIR: &str = "self-test-scratch";

/// The absolute path of the report file under an already-resolved app data
/// dir. Pure — the command below and the tests both use it.
pub fn report_path_for(app_data_dir: &std::path::Path) -> std::path::PathBuf {
    app_data_dir.join(SELF_TEST_REPORT_FILE)
}

/// The absolute path of the scratch dir under an already-resolved app data
/// dir. Pure — same reasoning as `report_path_for`.
pub fn scratch_dir_for(app_data_dir: &std::path::Path) -> std::path::PathBuf {
    app_data_dir.join(SELF_TEST_SCRATCH_DIR)
}

/// The scratch working directory for the live CLI spawns, created on demand:
/// `<app-data-dir>/self-test-scratch`. The self-test never opens a user
/// project, so each run's CLIs boot in this isolated folder (created fresh per
/// run so a fresh-dir trust dialog path stays deterministic). Returns the
/// absolute path, or an error string the report records as a step failure.
#[tauri::command]
pub fn self_test_scratch_dir(app: AppHandle) -> Result<String, String> {
    let base = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("Failed to resolve the Application Support directory: {}", e))?;
    // Wipe any previous run so every CLI sees a FRESH directory (claude's
    // folder-trust gate and codex's first-run banners are per-directory).
    let dir = scratch_dir_for(&base);
    if dir.exists() {
        let _ = std::fs::remove_dir_all(&dir);
    }
    std::fs::create_dir_all(&dir)
        .map_err(|e| format!("Failed to create {}: {}", dir.display(), e))?;
    Ok(dir.to_string_lossy().to_string())
}

/// A brand-new, genuinely UNTRUSTED directory for the folder-trust check in
/// the live suite (lib/selfTest.ts — runClaudeTrustCheck).
///
/// 🔴 WHY THIS IS NOT THE SCRATCH DIR. `self_test_scratch_dir` wipes and
/// recreates its FOLDER, but Claude Code's trust acceptance lives in
/// ~/.claude.json, keyed by path — and a previous self-test run's dialog was
/// answered there, so the scratch path has been TRUSTED in the CLI's config
/// ever since (verified on the owner's machine: `self-test-scratch` is a
/// `hasTrustDialogAccepted: true` entry while the folder itself is recreated
/// every run). The old suite therefore never exercised the trust dialog at
/// all, which is exactly how the live bug — every fresh WORKTREE spawn dying
/// at the dialog — shipped through the gate. This command hands out a path
/// that cannot have a trust history: a fresh name under the system TEMP dir,
/// whose whole ancestry is never in a user's claude config, wiped per run so
/// even a repeated name starts clean.
#[tauri::command]
pub fn self_test_untrusted_dir() -> Result<String, String> {
    if !self_test_enabled_cached() {
        return Err("self_test_untrusted_dir is only available in --self-test mode.".to_string());
    }
    let base = std::env::temp_dir().join("chatoss-self-test-untrusted");
    if base.exists() {
        let _ = std::fs::remove_dir_all(&base);
    }
    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let dir = base.join(format!("dir-{}-{}", std::process::id(), stamp));
    std::fs::create_dir_all(&dir).map_err(|e| format!("Failed to create {}: {}", dir.display(), e))?;
    Ok(dir.to_string_lossy().to_string())
}

/// The absolute path the JSON report will be written to — surfaced so the
/// suite (and the human summary) can name it before the run finishes.
#[tauri::command]
pub fn self_test_report_path(app: AppHandle) -> Result<String, String> {
    let base = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("Failed to resolve the Application Support directory: {}", e))?;
    Ok(report_path_for(&base).to_string_lossy().to_string())
}

/// One finish request from the webview suite.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SelfTestFinishReq {
    /// The full JSON report, already serialized by the webview.
    pub report_json: String,
    /// Human summary lines, printed to stdout (the packaged app inherits the
    /// launching script's stdout, so a release gate sees them live).
    pub summary_lines: Vec<String>,
    /// The process exit code: 0 = every check passed, nonzero = a failure
    /// scripts and CI gate on.
    pub exit_code: i32,
}

/// Terminate the app in self-test mode: persist the report, print the summary,
/// tear down every PTY, checkpoint the db, and exit with the suite's code.
///
/// 🔴 THE GATE'S EXIT CODE EXITS THE PROCESS DIRECTLY (`std::process::exit`),
/// not via `app.exit(code)`: tauri's `.run()` on macOS maps ANY pass-through
/// ExitRequested to `ControlFlow::Exit` (= exit code 0) — tao only honors
/// `ExitWithCode`, and nothing in the tauri 2.11 run path sets it from
/// `AppHandle::exit` — so a nonzero verdict would silently become a green
/// release gate, the exact "exit 0 having tested nothing" failure this mode
/// exists to prevent. `QuitState.ready` is still armed first so the run-loop
/// guard in main.rs can tell this deliberate exit apart from a premature one.
///
/// This deliberately does NOT run the normal quit-flush handshake (the
/// self-test never loaded user conversations, so there is nothing to flush —
/// and flush_before_quit's re-exit is hardcoded exit(0), which would clobber
/// the verdict). The teardown (kill all PTYs + WAL checkpoint) is the same
/// hygiene the normal quit path performs. `std::process::exit` skips
/// destructors, so the checkpoint must happen BEFORE it.
#[tauri::command]
pub async fn self_test_finish(app: AppHandle, req: SelfTestFinishReq) -> Result<(), String> {
    // The command is registered in the NORMAL app too (so the boot probe's
    // sibling commands always resolve), but it kills every PTY and EXITS THE
    // PROCESS — outside a `--self-test` run that is a stray webview call
    // taking the user's app down, never a verdict. Refuse.
    if !self_test_enabled_cached() {
        return Err("self_test_finish is only available in --self-test mode".to_string());
    }
    // All the disk/process work on the blocking pool (check-async-blocking:
    // the v1.9.14 launch-freeze class — fs + child kills never run on a tokio
    // worker). finish_and_exit never returns: every path ends in
    // std::process::exit, so a step that fails (an unwritable report dir, a
    // poisoned registry lock) exits 1 instead of returning Err to a webview
    // that has nothing left to do — which used to leave a FINISHED run hanging
    // until the 10-minute watchdog, then failing an all-pass report.
    let joined = tauri::async_runtime::spawn_blocking(move || finish_and_exit(app, req)).await;
    // Reaching here means the blocking task PANICKED before it could exit.
    // Fail closed rather than hang the gate.
    eprintln!("[chatoss] self-test: the finish task panicked ({:?}) — exiting 1", joined.err());
    std::process::exit(1)
}

/// The finish sequence, as a Result so one `?` chain covers every step; the
/// caller turns Err into exit 1. Returns the gate's exit code.
fn finish_steps(app: &AppHandle, req: &SelfTestFinishReq) -> Result<i32, String> {
    let base = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("Failed to resolve the Application Support directory: {}", e))?;
    let report_path = report_path_for(&base);

    // 1) The report — written BEFORE anything else, so even an exit crash
    //    leaves the evidence on disk.
    std::fs::write(&report_path, req.report_json.as_bytes())
        .map_err(|e| format!("Failed to write {}: {}", report_path.display(), e))?;

    // 2) The human summary on stdout (the launching script inherits it).
    for line in &req.summary_lines {
        println!("{}", line);
    }
    println!("[chatoss] self-test report: {}", report_path.display());

    // 3) Process teardown — the same hygiene the normal quit performs:
    //    kill every PTY (the suite closes its own agents, this is the
    //    belt-and-braces for a step that failed mid-flight) and checkpoint
    //    the WAL (the error-capture writes touched the db).
    if let Some(registry) = app.try_state::<crate::pty::PtyRegistry>() {
        crate::pty::kill_all(app, registry.inner());
    }
    if let Some(registry) = app.try_state::<crate::pty::AppPtyRegistry>() {
        crate::pty::kill_all_app_ptys(app, registry.inner());
    }
    if let Some(db_state) = app.try_state::<crate::db::DbState>() {
        if let Err(e) = crate::db::checkpoint_and_close(&db_state) {
            eprintln!("[chatoss] self-test: WAL checkpoint failed: {}", e);
        }
    }

    // 4) The gate's code. `gate_exit_code` re-derives the verdict FROM THE
    //    PERSISTED REPORT, so a webview bug can never report failure-free JSON
    //    but exit 0 (the report is the evidence; the process code must not
    //    disagree with it).
    let code = gate_exit_code(&req.report_json, req.exit_code);
    if code != req.exit_code {
        eprintln!(
            "[chatoss] self-test: report contradicts the requested exit code {} — exiting {} (the report is the verdict)",
            req.exit_code, code
        );
    }
    Ok(code)
}

/// Run the finish steps and exit with the verdict — or with 1 if any step
/// failed. Never returns (see self_test_finish).
fn finish_and_exit(app: AppHandle, req: SelfTestFinishReq) {
    let code = match finish_steps(&app, &req) {
        Ok(code) => code,
        Err(e) => {
            eprintln!("[chatoss] self-test: finishing the run failed — {} — exiting 1", e);
            1
        }
    };
    // `ready` arms the run-loop guard + the watchdog stand-down: this exit is
    // the suite's own deliberate finish. try_state — a missing QuitState must
    // not turn the exit into a panic.
    if let Some(quit) = app.try_state::<crate::QuitState>() {
        quit.ready.store(true, std::sync::atomic::Ordering::SeqCst);
    }
    eprintln!("[chatoss] self-test exiting with code {}", code);
    std::process::exit(code)
}

// ── The suite verdict, re-derived from the persisted report ──────────────────
//
// The webview computes the exit code from its own step results, but the
// process code is what scripts/CI gate on — so it is re-derived here from the
// report JSON that was just written to disk. A report whose JSON cannot be
// parsed is ITSELF a failure (exit nonzero, never the requested code): the
// gate must never pass on evidence it cannot read.
//
// The rule (mirrored by suiteExitCode in src/lib/selfTest.ts — keep both in
// sync; selfTest.test.ts + this module's tests pin both halves):
//   • any `fail` or `timeout` verdict, in `checks`, `clis` or `fixtures` →
//     nonzero (`checks` holds the suite's positive controls — the error-capture
//     canary — and its own crash record; `fixtures` is always empty in a
//     current report — see below — but a fail/timeout there would still count);
//   • zero `pass` verdicts among the live `clis` → nonzero (a run where every
//     CLI was skipped — nothing installed, or `chatoss` missing — must not
//     exit 0 "having tested nothing"; the report records the skips and the
//     release is gated on a machine that can actually verify);
//   • otherwise the webview's requested code stands.
//
// There is deliberately NO zero-fixture-pass rule anymore. The in-app golden
// CLI boot-fixture replay was removed from the webview suite (2026-09-02): a
// real gate run proved it cannot run in the packaged gate at all — the gate
// launches its WKWebView in the background, a non-frontmost WKWebView
// throttles the timers the replay's only progress signal (xterm's
// timer-gated write callbacks) depends on, and the run starved on the very
// first fixture past the 10-minute watchdog. That coverage is now delegated
// entirely to scripts/prod-parity-repro.mjs (the BUILT bundle in headless
// Chromium — a release.yml + windows-check.yml gate) and
// src/lib/cliBootFixtures.test.ts, both of which run outside a backgrounded
// WKWebView and are a STRONGER check for the original bug besides. Keep this
// in sync with `suiteExitCode` in src/lib/selfTest.ts, which drops the
// identical rule for the identical reason.

/// Does the verdict string mark a failed check? ('timeout' is a failure — a
/// hang is a FAIL, never a wait-forever.)
fn verdict_is_failure(verdict: &str) -> bool {
    verdict == "fail" || verdict == "timeout"
}

/// Collect every verdict in one section (`clis` / `fixtures`) of the report.
fn section_verdicts(report: &serde_json::Value, section: &str) -> Vec<String> {
    report
        .get(section)
        .and_then(|entries| entries.as_array())
        .map(|entries| {
            entries
                .iter()
                .filter_map(|entry| entry.get("verdict").and_then(|v| v.as_str()))
                .map(str::to_string)
                .collect()
        })
        .unwrap_or_default()
}

/// The gate's exit code, re-derived from the report JSON (see the block doc).
/// Pure — the command above and the tests both use it.
pub fn gate_exit_code(report_json: &str, requested: i32) -> i32 {
    let Ok(report) = serde_json::from_str::<serde_json::Value>(report_json) else {
        // Unparseable report = failure, whatever the webview asked for.
        return if requested != 0 { requested } else { 1 };
    };
    let checks = section_verdicts(&report, "checks");
    let clis = section_verdicts(&report, "clis");
    let fixtures = section_verdicts(&report, "fixtures");
    if checks
        .iter()
        .chain(clis.iter())
        .chain(fixtures.iter())
        .any(|v| verdict_is_failure(v))
    {
        return 1;
    }
    if !clis.iter().any(|v| v == "pass") {
        return 1;
    }
    requested
}

// ── The suite watchdog ───────────────────────────────────────────────────────
//
// The suite runs IN THE WEBVIEW — so a bundle that cannot even mount the
// diagnostics surface (a chunk that fails to load, a boot-time exception)
// never calls self_test_finish, never writes a report, and would leave the
// release-gate script waiting forever. The watchdog turns that into a
// deterministic FAILURE: if QuitState.ready is not armed within the budget,
// exit nonzero. The webview's own steps are all time-boxed well below this;
// the watchdog only catches the failure classes ABOVE the webview's reach.

/// How long the whole suite may take before the watchdog fails the run.
/// The slowest legitimate path is three live CLI spawns, each bounded by the
/// launch pipeline's own step budgets (45s boot + ~18s submit verify + spawn
/// cap) plus this suite's paint poll — about five minutes worst case; the
/// margin covers a slow machine without letting a genuinely hung run sit
/// through the night.
pub const SELF_TEST_WATCHDOG_MS: u64 = 10 * 60 * 1000;
/// How often the watchdog checks whether the suite finished.
const SELF_TEST_WATCHDOG_POLL_MS: u64 = 15_000;

/// Pure watchdog decision: should the run be failed NOW? A ready-armed suite
/// is finishing on its own (never reaped); the budget is measured from suite
/// start. Returns Some(reason) when the run must be failed.
pub fn watchdog_should_fail(ready_armed: bool, elapsed_ms: u128, limit_ms: u64) -> Option<&'static str> {
    if ready_armed {
        return None;
    }
    if elapsed_ms >= limit_ms as u128 {
        return Some("the suite did not finish within its time budget");
    }
    None
}

/// Start the watchdog thread (called from the self-test builder's setup, i.e.
/// once, at Ready). Exits the process nonzero if the suite never finishes —
/// see the block doc above.
/// How often the heartbeat wakes the webview. 50ms keeps every setTimeout in
/// the suite (raceTimeout, the per-CLI/per-step caps, sleep polls) firing
/// within ~50ms of its deadline.
const SELF_TEST_HEARTBEAT_MS: u64 = 50;

/// 🔴 KEEP THE WEBVIEW EVENT LOOP WARM. The self-test is launched in the
/// BACKGROUND (`chat-oss --self-test &`), so its WKWebView window is never
/// frontmost, and macOS throttles a non-frontmost window's timers so hard that
/// setTimeout effectively stops firing (the postmortem's "WKWebView throttles
/// timers" lesson). The suite is almost all timer-driven — raceTimeout, the
/// per-CLI cap, sleep polls, and xterm's own write-completion callbacks — so it
/// STALLED: the live phase only survived when incoming PTY output happened to
/// wake the loop, and a run with a quiet CLI, or the fixture replay (pure
/// in-webview computation), hung to the 10-minute watchdog with no report.
///
/// A native `emit` runs the webview's event-dispatch JS on the main thread even
/// when the window is occluded, and that turn of the run loop drains any
/// setTimeout whose deadline has passed. Emitting a tiny event every 50ms
/// therefore keeps the whole suite's timers alive regardless of window focus —
/// the environment-independent fix, so the gate does not depend on stealing
/// focus (which a background launch cannot guarantee and CI could never do).
/// The webview needs no listener; the dispatch itself is what wakes the loop.
pub fn spawn_self_test_heartbeat(app: AppHandle) {
    std::thread::spawn(move || loop {
        std::thread::sleep(std::time::Duration::from_millis(SELF_TEST_HEARTBEAT_MS));
        // Stop once the suite has armed its own finish (about to exit); the
        // process exits anyway, so a missed beat here cannot wedge anything.
        let done = app
            .try_state::<crate::QuitState>()
            .map(|state| state.ready.load(std::sync::atomic::Ordering::SeqCst))
            .unwrap_or(false);
        if done {
            return;
        }
        // An unhandled event is fine — delivering it is what runs JS and drains
        // ready timers. Ignore errors (a torn-down webview just ends the run).
        let _ = app.emit("self-test://heartbeat", ());
    });
}

pub fn spawn_self_test_watchdog(app: AppHandle) {
    std::thread::spawn(move || {
        let started = std::time::Instant::now();
        loop {
            std::thread::sleep(std::time::Duration::from_millis(SELF_TEST_WATCHDOG_POLL_MS));
            // try_state + conservative read: a missing QuitState means the
            // finish command could never have run either — treat that as
            // "not armed" and let the budget decide, rather than panicking
            // the watchdog thread (which would silently disable the guard).
            let ready_armed = app
                .try_state::<crate::QuitState>()
                .map(|state| state.ready.load(std::sync::atomic::Ordering::SeqCst))
                .unwrap_or(false);
            if let Some(reason) =
                watchdog_should_fail(ready_armed, started.elapsed().as_millis(), SELF_TEST_WATCHDOG_MS)
            {
                eprintln!(
                    "[chatoss] self-test: FAILING the run — {} (limit {} minutes, no report was written)",
                    reason,
                    SELF_TEST_WATCHDOG_MS / 60_000
                );
                std::process::exit(1);
            }
            if ready_armed {
                // The suite is exiting on its own; this thread can go.
                return;
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn flag_scan_matches_only_the_exact_flag() {
        // The decision is a pure argv scan; lock it via the same predicate the
        // real startup uses (a helper is used because std::env::args cannot be
        // swapped in a test, but the matching rule can).
        assert!(self_test_flag_in(&["/Applications/ChatOSS.app/Contents/MacOS/chat-oss", "--self-test"]));
        assert!(self_test_flag_in(&["chat-oss", "--self-test", "--foo"]));
        assert!(!self_test_flag_in(&["chat-oss"]));
        assert!(!self_test_flag_in(&["chat-oss", "--self-test=1"]));
        assert!(!self_test_flag_in(&["chat-oss", "--self-test-mode"]));
    }

    fn self_test_flag_in(argv: &[&str]) -> bool {
        // Same predicate shape as self_test_requested (args_os → to_str → trim).
        argv.iter()
            .skip(1)
            .map(|a| std::ffi::OsString::from(a))
            .any(|arg| arg.to_str().map(|s| s.trim() == "--self-test").unwrap_or(false))
    }

    #[test]
    fn report_file_name_is_stable() {
        // The release gate (scripts/run-self-test.sh + RELEASE.md) and the
        // webview both name this file; a silent rename would break the gate.
        assert_eq!(SELF_TEST_REPORT_FILE, "self-test-report.json");
    }

    #[test]
    fn report_and_scratch_paths_live_under_the_app_data_dir() {
        // Pure path composition: both artifacts must land inside the app data
        // dir the rest of the app resolves (app.path().app_data_dir()).
        let base = std::path::Path::new("/Users/demo/Library/Application Support/com.chatoss.desktop");
        let report = report_path_for(base);
        let scratch = scratch_dir_for(base);
        assert_eq!(
            report,
            base.join("self-test-report.json"),
            "the report path must follow how the app resolves its data dir"
        );
        assert_eq!(scratch, base.join("self-test-scratch"));
        assert!(report.starts_with(base));
        assert!(scratch.starts_with(base));
        assert_eq!(report_path_for(base).file_name().unwrap().to_string_lossy(), SELF_TEST_REPORT_FILE);
    }

    // ── gate_exit_code: the verdict is re-derived from the report ──────────
    // The report shape mirrors the webview suite (src/lib/selfTest.ts): a
    // `clis` array and a `fixtures` array, each entry carrying a `verdict`.

    fn report(clis: &[(&str, &str)], fixtures: &[(&str, &str)]) -> String {
        let cli_json = clis
            .iter()
            .map(|(name, verdict)| serde_json::json!({ "cli": name, "verdict": verdict }))
            .collect::<Vec<_>>();
        let fixture_json = fixtures
            .iter()
            .map(|(name, verdict)| serde_json::json!({ "fixture": name, "verdict": verdict }))
            .collect::<Vec<_>>();
        serde_json::json!({
            "schema": "chatoss-self-test-report-v1",
            "clis": cli_json,
            "fixtures": fixture_json,
        })
        .to_string()
    }

    #[test]
    fn gate_exit_code_passes_only_when_a_live_cli_really_passed() {
        // All live CLIs pass → the requested code stands (a passing fixture,
        // if the section happens to carry one, is not required — see below).
        assert_eq!(
            gate_exit_code(
                &report(&[("opencode", "pass"), ("claude", "pass")], &[("wedged", "pass")]),
                0
            ),
            0
        );
        // A skip is not a failure, but it is not a pass either.
        assert_eq!(
            gate_exit_code(&report(&[("opencode", "skip"), ("claude", "pass")], &[("wedged", "pass")]), 0),
            0,
            "one live pass keeps the gate green"
        );
        // Fixtures are no longer required at all: the in-app fixture replay
        // was removed from the webview suite (2026-09-02 — a backgrounded
        // WKWebView throttles the timers it depends on; see this function's
        // doc comment), so `report.fixtures` is always `[]` in a real run now.
        // An empty fixtures array, or one holding only skips, must NOT fail
        // the gate by itself.
        assert_eq!(
            gate_exit_code(&report(&[("opencode", "pass")], &[]), 0),
            0,
            "an empty fixtures section is no longer a failure — fixtures are delegated to prod-parity"
        );
        assert_eq!(
            gate_exit_code(&report(&[("opencode", "pass")], &[("wedged", "skip")]), 0),
            0,
            "a skipped fixture is no longer required to be a pass"
        );
        // A failed positive control (the error-capture canary) fails the run.
        let with_checks = serde_json::json!({
            "schema": "chatoss-self-test-report-v1",
            "checks": [{ "check": "error-capture", "verdict": "fail" }],
            "clis": [{ "cli": "opencode", "verdict": "pass" }],
            "fixtures": [{ "fixture": "wedged", "verdict": "pass" }],
        })
        .to_string();
        assert_eq!(gate_exit_code(&with_checks, 0), 1, "a failed check fails the gate");
    }

    #[test]
    fn gate_exit_code_fails_on_any_fail_or_timeout_verdict() {
        assert_eq!(gate_exit_code(&report(&[("opencode", "fail")], &[]), 0), 1);
        // A timeout is a failure, never a wait-forever.
        assert_eq!(gate_exit_code(&report(&[("opencode", "timeout")], &[]), 0), 1);
        // A fixture that IS present and failed still fails the run, even when
        // every live CLI passed — fixtures are no longer REQUIRED (see the
        // test above), but a fail/timeout entry, if one is ever present, is
        // still a fail/timeout like any other section's.
        assert_eq!(
            gate_exit_code(&report(&[("opencode", "pass")], &[("opencode-wedged-session", "fail")]), 0),
            1
        );
        // The webview's own nonzero verdict is preserved (1 stays 1).
        assert_eq!(gate_exit_code(&report(&[("opencode", "fail")], &[]), 1), 1);
    }

    #[test]
    fn gate_exit_code_fails_when_nothing_was_actually_tested() {
        // Every live CLI skipped (nothing installed / `chatoss` missing): the
        // gate must not exit 0 "having tested nothing", regardless of the
        // (now-optional) fixtures section. The report records WHY; the code
        // fails.
        assert_eq!(
            gate_exit_code(&report(&[("opencode", "skip"), ("claude", "skip"), ("codex", "skip")], &[]), 0),
            1
        );
        // An EMPTY live phase is the same sin.
        assert_eq!(gate_exit_code(&report(&[], &[("wedged", "pass")]), 0), 1);
    }

    #[test]
    fn gate_exit_code_fails_closed_on_an_unparseable_report() {
        // A report the gate cannot read is itself a failure — never the
        // requested code.
        assert_eq!(gate_exit_code("{not json", 0), 1);
        assert_eq!(gate_exit_code("{not json", 1), 1);
        // A well-formed report with NO verdict sections at all (a webview bug
        // that wrote an empty report) also fails: zero live passes.
        assert_eq!(gate_exit_code(&serde_json::json!({"schema": "x"}).to_string(), 0), 1);
    }

    // ── the watchdog's step-timeout decision ───────────────────────────────

    #[test]
    fn watchdog_fails_only_after_the_budget_and_never_on_a_finished_suite() {
        // Before the budget: keep waiting (a hang becomes a FAIL only at the
        // deadline — never a wait-forever, and never an early kill).
        assert!(watchdog_should_fail(false, 0, 10_000).is_none());
        assert!(watchdog_should_fail(false, 9_999, 10_000).is_none());
        // At/after the budget with the suite still unfinished: fail with the
        // reason the gate prints.
        assert_eq!(
            watchdog_should_fail(false, 10_000, 10_000),
            Some("the suite did not finish within its time budget")
        );
        assert!(watchdog_should_fail(false, 60_000, 10_000).is_some());
        // A suite that armed `ready` is exiting on its own — NEVER reaped,
        // even if its own exit raced past the budget.
        assert!(watchdog_should_fail(true, 60_000, 10_000).is_none());
    }
}