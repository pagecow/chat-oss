// process.rs — the pipe-based subprocess API for .aip apps (window.chatoss.process).
//
// Complements the PTY-based terminal.spawn: MCP stdio servers and other
// long-running subprocess PROTOCOLS speak line-delimited JSON over plain
// pipes, not a terminal. A PTY adds line discipline (echo, CRLF translation,
// signal semantics) that corrupts such protocols; pipes are the correct
// transport. So this is a PARALLEL registry (ProcessRegistry) with its own
// commands (process_spawn/process_write/process_kill) and event channels:
//
//   chatoss://process-data/<id>    payload: base64 stdout chunk
//   chatoss://process-stderr/<id>  payload: base64 stderr chunk
//   chatoss://process-exit/<id>    payload: i32 exit code (null on signal/kill)
//
// Like terminal.spawn, each session gets dedicated reader threads (stdout +
// stderr) so a blocking read never stalls the async runtime, and the child is
// killed on app quit (process_shutdown_all) so no orphans linger.

use std::collections::HashMap;
use std::io::{BufReader, Read, Write};
use std::process::{Child, Command, Stdio};
use std::sync::Mutex;
use std::thread;

#[cfg(target_os = "windows")]
use std::os::windows::process::CommandExt;

use base64::Engine as _;
use serde::Deserialize;
use tauri::{AppHandle, Emitter, Manager, State};

pub struct ProcessSession {
    child: Child,
    stdin: std::process::ChildStdin,
}

#[derive(Default)]
pub struct ProcessRegistry(pub Mutex<HashMap<String, ProcessSession>>);

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProcessSpawnReq {
    cmd: String,
    #[serde(default)]
    args: Vec<String>,
    cwd: Option<String>,
    #[serde(default)]
    env: HashMap<String, String>,
}

// ── Program resolution (shared with pty.rs) ──────────────────────────────────
// 🔴 A GUI app inherits a MINIMAL PATH on macOS (launchd's, not the user's
// shell's) and Windows programs are not always `.exe`. Both facts break the
// documented use case of this API — `process.spawn('npx', ['-y', '<server>'])`
// for an MCP stdio server — unless the PATH is augmented and the program is
// resolved against PATH+PATHEXT first. mcp.rs's mcp_stdio_start has had that
// treatment since the Windows audit; process_spawn and terminal_spawn skipped
// it, so the same `npx` line worked in Connect and failed from an .aip app.
//
// These two functions are the shared implementation. They are `pub(crate)` so
// pty.rs uses the SAME logic instead of a third copy; mcp.rs still carries its
// own private pair (that file is not ours to edit) — deduping it against these
// is a follow-up.

/// PATH with the usual dev-tool install locations appended, so `npx`/`uvx`
/// resolve even under the minimal GUI-launch PATH. NOTE: the separator is ':'
/// on Unix and ';' on Windows, and the home var is HOME vs USERPROFILE — using
/// the Unix forms on Windows corrupts the child's PATH.
pub(crate) fn augmented_path() -> String {
    if cfg!(target_os = "windows") {
        let mut path = std::env::var("PATH").unwrap_or_default();
        let mut extras: Vec<String> = Vec::new();
        if let Ok(appdata) = std::env::var("APPDATA") {
            extras.push(format!("{}\\npm", appdata));
        }
        if let Ok(local) = std::env::var("LOCALAPPDATA") {
            extras.push(format!("{}\\Microsoft\\WinGet\\Links", local));
        }
        if let Ok(profile) = std::env::var("USERPROFILE") {
            extras.push(format!("{}\\.local\\bin", profile));
            // 🔴 Where Settings → Launch → "Install chatoss command" writes its
            // `chatoss.cmd` shim (launch.rs launch_install_cli). A GUI app's
            // PATH is fixed at login, so without this a terminal agent the app
            // spawns — `chatoss launch <cli>` — could not find a freshly
            // installed command until the user signed out and back in.
            extras.push(format!("{}\\.chatoss\\bin", profile));
        }
        for extra in extras {
            if !path.split(';').any(|p| p.eq_ignore_ascii_case(&extra)) {
                if !path.is_empty() {
                    path.push(';');
                }
                path.push_str(&extra);
            }
        }
        return path;
    }
    let base = std::env::var("PATH").unwrap_or_else(|_| "/usr/bin:/bin:/usr/sbin:/sbin".into());
    let home = std::env::var("HOME").unwrap_or_default();
    let extras = [
        "/usr/local/bin".to_string(),
        "/opt/homebrew/bin".to_string(),
        format!("{}/.local/bin", home),
        format!("{}/.volta/bin", home),
        format!("{}/.nvm/current/bin", home),
        // Anthropic/OpenAI CLI installers put the binary here (claude, codex).
        format!("{}/.bun/bin", home),
        format!("{}/.cargo/bin", home),
        // 🔴 OpenCode's own installer puts the binary in ~/.opencode/bin — NOT in
        // ~/.local/bin like the claude/codex installers. Missing it meant a
        // packaged GUI app (which inherits launchd's minimal PATH) could not find
        // `opencode` at all, and the failure was badly misleading: Launch mode
        // reported "Install the OpenCode CLI" for a CLI the user HAD installed,
        // and the orchestrator then silently ran a different one. claude/codex
        // worked purely because their installer happens to use a directory that
        // was already on this list.
        format!("{}/.opencode/bin", home),
    ];
    let mut path = base;
    for extra in extras {
        if !extra.is_empty() && !path.split(':').any(|p| p == extra) {
            path.push(':');
            path.push_str(&extra);
        }
    }
    path
}

/// The extensions Windows treats as executable, in the order we try them.
/// (`.cmd`/`.bat` matter most: npm/pnpm/yarn ship their shims as `.cmd`, so
/// `npx`, `claude` and friends are `.cmd` files there.)
pub(crate) const WINDOWS_EXE_EXTS: [&str; 4] = [".exe", ".cmd", ".bat", ".com"];

/// PATH-search core, platform-parameterised so it is testable on any OS: look
/// for `command` (plus each extension in `exts`) in each `path_env` entry split
/// on `sep`. Returns the first hit. `exts` is empty on Unix (an extension-less
/// binary is the norm there).
pub(crate) fn find_in_path(command: &str, path_env: &str, sep: char, exts: &[&str]) -> Option<String> {
    for dir in path_env.split(sep).filter(|d| !d.trim().is_empty()) {
        let base = std::path::Path::new(dir).join(command);
        if base.is_file() {
            return Some(base.to_string_lossy().to_string());
        }
        for ext in exts {
            let candidate = std::path::Path::new(dir).join(format!("{}{}", command, ext));
            if candidate.is_file() {
                return Some(candidate.to_string_lossy().to_string());
            }
        }
    }
    None
}

/// Resolve a bare program name against PATH (+ PATHEXT-style extensions on
/// Windows). Rust's `Command::new("npx")` only ever tries `npx.exe` there — but
/// the npm/pnpm/yarn shims are `.cmd` files, so a stdio server configured the
/// documented way (`npx -y <server>`) fails with NotFound unless the `.cmd` is
/// found explicitly. On Unix it still resolves to an ABSOLUTE path, which is
/// what makes the augmented PATH reach a child that inherits the GUI's minimal
/// one. Returns the input unchanged when it already contains a path separator
/// or nothing matches (the spawn then surfaces the real OS error).
pub(crate) fn resolve_program(command: &str, path_env: &str) -> String {
    let trimmed = command.trim();
    if trimmed.is_empty() || trimmed.contains('/') || trimmed.contains('\\') {
        return command.to_string();
    }
    if cfg!(target_os = "windows") {
        // An explicit extension still needs the PATH search (Rust searches PATH
        // itself, but only the process PATH — not our augmented one).
        find_in_path(trimmed, path_env, ';', &WINDOWS_EXE_EXTS).unwrap_or_else(|| command.to_string())
    } else {
        find_in_path(trimmed, path_env, ':', &[]).unwrap_or_else(|| command.to_string())
    }
}

/// Spawn an arbitrary command with piped stdin/stdout/stderr (NO PTY — the
/// pipe-based sibling of terminal_spawn, for MCP stdio servers and subprocess
/// protocols). Returns the session id.
#[tauri::command]
pub fn process_spawn(
    app: AppHandle,
    state: State<ProcessRegistry>,
    req: ProcessSpawnReq,
) -> Result<String, String> {
    // Same resolution as mcp_stdio_start: augment PATH, then resolve the
    // program against it (PATHEXT on Windows). Without this, the API's own
    // documented example — process.spawn('npx', ['-y', '<mcp-server>']) —
    // fails on Windows (npx is npx.cmd) and in the packaged macOS app (which
    // inherits launchd's minimal PATH, not the user's shell PATH).
    // `.cmd`/`.bat` shims need no special casing here: std::process::Command
    // runs those through cmd.exe itself, with hardened quoting.
    let path_env = augmented_path();
    let program = resolve_program(&req.cmd, &path_env);
    let mut cmd = Command::new(&program);
    cmd.args(&req.args)
        .env("PATH", &path_env)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    if let Some(cwd) = req.cwd.as_ref().filter(|c| !c.trim().is_empty()) {
        cmd.current_dir(cwd);
    }
    // The app's own env wins over ours (including PATH, deliberately — an app
    // that sets PATH means it).
    for (k, v) in &req.env {
        cmd.env(k, v);
    }
    // No console window on Windows — a long-lived subprocess shouldn't park a
    // black console on screen (same flag as mcp_stdio_start).
    #[cfg(target_os = "windows")]
    cmd.creation_flags(0x0800_0000);

    let mut child = cmd
        .spawn()
        .map_err(|e| format!("Failed to start `{}`: {}", req.cmd, e))?;
    let stdin = child.stdin.take().ok_or("Failed to open the process's stdin")?;
    let stdout = child.stdout.take().ok_or("Failed to open the process's stdout")?;
    let stderr = child.stderr.take().ok_or("Failed to open the process's stderr")?;

    let id = uuid::Uuid::new_v4().to_string();

    // Reader threads: stream stdout + stderr as base64 chunks (multi-byte
    // UTF-8 straddling a read boundary survives), then report the exit code.
    let stdout_app = app.clone();
    let stdout_id = id.clone();
    thread::spawn(move || {
        let mut reader = BufReader::new(stdout);
        let mut buf = [0u8; 8192];
        loop {
            match reader.read(&mut buf) {
                Ok(0) => break,
                Ok(n) => {
                    let encoded = base64::engine::general_purpose::STANDARD.encode(&buf[..n]);
                    if stdout_app
                        .emit(&format!("chatoss://process-data/{stdout_id}"), encoded)
                        .is_err()
                    {
                        break;
                    }
                }
                Err(_) => break,
            }
        }
    });

    let stderr_app = app.clone();
    let stderr_id = id.clone();
    thread::spawn(move || {
        let mut reader = BufReader::new(stderr);
        let mut buf = [0u8; 8192];
        loop {
            match reader.read(&mut buf) {
                Ok(0) => break,
                Ok(n) => {
                    let encoded = base64::engine::general_purpose::STANDARD.encode(&buf[..n]);
                    if stderr_app
                        .emit(&format!("chatoss://process-stderr/{stderr_id}"), encoded)
                        .is_err()
                    {
                        break;
                    }
                }
                Err(_) => break,
            }
        }
    });

    // Exit watcher: wait for the child, emit the code, remove the session.
    let exit_app = app.clone();
    let exit_id = id.clone();
    thread::spawn(move || {
        let code = wait_for_exit(&exit_app, &exit_id);
        let _ = exit_app.emit(&format!("chatoss://process-exit/{exit_id}"), code);
        if let Some(registry) = exit_app.try_state::<ProcessRegistry>() {
            registry.0.lock().unwrap().remove(&exit_id);
        }
    });

    state
        .0
        .lock()
        .map_err(|_| "Process registry lock was poisoned".to_string())?
        .insert(id.clone(), ProcessSession { child, stdin });
    Ok(id)
}

/// Wait for a session's child to exit (try_wait first, then a bounded wait).
fn wait_for_exit(app: &AppHandle, id: &str) -> Option<i32> {
    let child_opt = app
        .try_state::<ProcessRegistry>()
        .and_then(|reg| reg.0.lock().unwrap().get_mut(id).map(|h| h.child.try_wait()));
    if let Some(Ok(Some(status))) = child_opt {
        return Some(status.code().unwrap_or(-1));
    }
    for _ in 0..50 {
        thread::sleep(std::time::Duration::from_millis(20));
        let child_opt = app
            .try_state::<ProcessRegistry>()
            .and_then(|reg| reg.0.lock().unwrap().get_mut(id).map(|h| h.child.try_wait()));
        if let Some(Ok(Some(status))) = child_opt {
            return Some(status.code().unwrap_or(-1));
        }
    }
    None
}

/// Write raw bytes to a session's stdin (base64-framed so binary payloads
/// survive the JSON invoke boundary).
#[tauri::command]
pub fn process_write(state: State<ProcessRegistry>, id: String, data_b64: String) -> Result<(), String> {
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(data_b64.as_bytes())
        .map_err(|e| format!("Invalid base64 payload: {}", e))?;
    let mut registry = state.0.lock().map_err(|_| "Process registry lock was poisoned".to_string())?;
    let entry = registry
        .get_mut(&id)
        .ok_or("This process session is no longer running.")?;
    entry
        .stdin
        .write_all(&bytes)
        .and_then(|_| entry.stdin.flush())
        .map_err(|e| format!("Failed to write to the process: {}", e))
}

/// Kill a session and clean up. The exit watcher emits the exit event.
#[tauri::command]
pub fn process_kill(state: State<ProcessRegistry>, id: String) -> Result<(), String> {
    if let Some(mut entry) = state.0.lock().unwrap().remove(&id) {
        let _ = entry.child.kill();
        let _ = entry.child.wait();
    }
    Ok(())
}

/// Kill every live process session — called on app quit so no subprocesses
/// (MCP servers, dev servers, …) are orphaned.
pub fn shutdown_all_processes(registry: &ProcessRegistry) {
    let mut map = registry.0.lock().unwrap();
    for (_, mut entry) in map.drain() {
        let _ = entry.child.kill();
        let _ = entry.child.wait();
    }
}

// ── Tests ────────────────────────────────────────────────────────────────────
// The PATH/PATHEXT resolution is the part that has to be right on a platform
// this repo cannot run: it is therefore split into a platform-parameterised
// core (find_in_path) that a Mac CAN exercise with Windows arguments.

#[cfg(test)]
mod process_resolution_tests {
    use super::*;
    use std::sync::atomic::{AtomicU64, Ordering};

    fn temp_dir(label: &str) -> std::path::PathBuf {
        static COUNTER: AtomicU64 = AtomicU64::new(0);
        let n = COUNTER.fetch_add(1, Ordering::SeqCst);
        let dir = std::env::temp_dir().join(format!(
            "chatoss-resolve-{}-{}-{}",
            label,
            std::process::id(),
            n
        ));
        std::fs::create_dir_all(&dir).expect("create temp dir");
        dir
    }

    // 🔴 The Windows case, run with Windows arguments on any OS: npm ships its
    // shims as `.cmd`, so `npx` is only findable through PATHEXT. This is the
    // exact reason process.spawn('npx', …) — the API's documented MCP-stdio use
    // case — failed on Windows.
    #[test]
    fn finds_a_cmd_shim_through_the_windows_extension_list() {
        let dir = temp_dir("win");
        std::fs::write(dir.join("npx.cmd"), "@echo off").unwrap();
        let empty = temp_dir("win-empty");
        let path_env = format!("{};{}", empty.display(), dir.display());
        let found = find_in_path("npx", &path_env, ';', &WINDOWS_EXE_EXTS)
            .expect("npx.cmd must be found via PATHEXT");
        assert_eq!(found, dir.join("npx.cmd").to_string_lossy());
    }

    #[test]
    fn prefers_an_exact_name_then_the_extension_order() {
        let dir = temp_dir("order");
        std::fs::write(dir.join("tool.bat"), "x").unwrap();
        std::fs::write(dir.join("tool.exe"), "x").unwrap();
        let path_env = dir.display().to_string();
        // .exe comes before .bat in WINDOWS_EXE_EXTS.
        assert_eq!(
            find_in_path("tool", &path_env, ';', &WINDOWS_EXE_EXTS).unwrap(),
            dir.join("tool.exe").to_string_lossy(),
        );
        // An extension-less file in an earlier dir wins outright.
        let first = temp_dir("order-first");
        std::fs::write(first.join("tool"), "x").unwrap();
        let path_env = format!("{};{}", first.display(), dir.display());
        assert_eq!(
            find_in_path("tool", &path_env, ';', &WINDOWS_EXE_EXTS).unwrap(),
            first.join("tool").to_string_lossy(),
        );
    }

    // Unix-only: a Windows temp path contains a drive letter, so a ':'-split
    // PATH is meaningless there (and would make this test panic).
    #[cfg(unix)]
    #[test]
    fn unix_search_uses_colons_and_no_extensions() {
        let dir = temp_dir("unix");
        std::fs::write(dir.join("claude"), "#!/bin/sh").unwrap();
        // A `.cmd` sibling must NOT be picked up on Unix.
        std::fs::write(dir.join("codex.cmd"), "x").unwrap();
        let path_env = format!("  :{}", dir.display());
        assert_eq!(
            find_in_path("claude", &path_env, ':', &[]).unwrap(),
            dir.join("claude").to_string_lossy(),
            "empty/blank PATH entries are skipped, not joined against"
        );
        assert!(find_in_path("codex", &path_env, ':', &[]).is_none());
    }

    #[test]
    fn missing_program_resolves_to_itself_so_the_os_error_surfaces() {
        let dir = temp_dir("missing");
        assert!(find_in_path("nope", &dir.display().to_string(), ':', &[]).is_none());
        assert_eq!(resolve_program("nope-xyz", &dir.display().to_string()), "nope-xyz");
    }

    #[test]
    fn a_path_qualified_program_is_never_rewritten() {
        assert_eq!(resolve_program("/usr/bin/env", "/nowhere"), "/usr/bin/env");
        assert_eq!(
            resolve_program("C:\\tools\\thing.exe", "/nowhere"),
            "C:\\tools\\thing.exe"
        );
        assert_eq!(resolve_program("./local", "/nowhere"), "./local");
    }

    #[cfg(unix)]
    #[test]
    fn resolves_a_bare_name_to_an_absolute_path_on_unix() {
        // /bin/sh exists on every unix — the augmented PATH is useless unless
        // the resolved program is absolute, because the child inherits the
        // GUI's minimal PATH, not ours.
        assert_eq!(resolve_program("sh", "/bin:/usr/bin"), "/bin/sh");
    }

    #[test]
    fn augmented_path_appends_the_dev_tool_dirs() {
        let path = augmented_path();
        assert!(!path.is_empty());
        if cfg!(target_os = "windows") {
            assert!(path.contains(';') || !path.contains(':'), "windows PATH is ;-separated");
            // The `chatoss.cmd` shim "Install chatoss command" writes must be
            // findable from a terminal the app spawns, without a re-login.
            if let Ok(profile) = std::env::var("USERPROFILE") {
                let shim_dir = format!("{}\\.chatoss\\bin", profile);
                assert!(
                    path.split(';').any(|p| p.eq_ignore_ascii_case(&shim_dir)),
                    "missing {shim_dir} (the chatoss.cmd shim): {}",
                    path
                );
            }
        } else {
            assert!(path.contains("/usr/local/bin"), "missing /usr/local/bin: {}", path);
            assert!(path.contains("/opt/homebrew/bin"), "missing homebrew: {}", path);
            // Every coding CLI Launch mode can start must be findable from a
            // packaged GUI app. claude/codex install into ~/.local/bin; opencode
            // installs into ~/.opencode/bin, which was missing and made Launch
            // report an installed CLI as "not installed".
            assert!(path.contains("/.local/bin"), "missing ~/.local/bin (claude, codex): {}", path);
            assert!(path.contains("/.opencode/bin"), "missing ~/.opencode/bin (opencode): {}", path);
            // Idempotent: the same dir is never appended twice.
            assert_eq!(
                path.split(':').filter(|p| *p == "/opt/homebrew/bin").count(),
                1
            );
        }
    }
}
