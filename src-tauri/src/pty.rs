// Real interactive terminal for the Code section.
//
// Each terminal is a PTY (portable-pty) running a login shell. portable-pty's
// read() is BLOCKING, so every session gets a dedicated std::thread that drains
// the master and emits per-session Tauri events — never blocking the async
// runtime. Output is base64-encoded so multi-byte UTF-8 / box-drawing bytes that
// straddle a read boundary aren't corrupted before xterm decodes them.
//
// Events (per session id):
//   pty://output/<id>   payload: base64 string chunk
//   pty://exit/<id>     payload: () — the shell exited / the master hit EOF
//
// Session ids are generated here (uuid) — the frontend cannot mint stable ids
// (Math.random / Date are unavailable in the workflow runtime and discouraged).

use std::collections::{HashMap, HashSet};
use std::fs;
use std::io::{Read, Write};
use std::path::Path;
use std::process::{Command, Stdio};
#[cfg(target_os = "windows")]
use std::os::windows::process::CommandExt;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::thread;
use std::time::{Duration, Instant};

use crate::db::{self, DbState};

// ── Cross-platform process-group kill ─────────────────────────────────────────
// The agent's run_command goes through a login shell, which spawns a PIPELINE
// (e.g. `gh run watch … | tail -30`). Killing only the shell (the direct child)
// orphans the pipeline's children — `gh` and `tail` keep the captured stdout
// pipe open, so the reader thread never sees EOF and agent_exec hangs forever
// after a Stop (the "can't click Stop" bug). To make Stop actually terminate the
// whole command, the child is spawned in its OWN process group and a
// cancel/timeout kills the ENTIRE group (shell + every pipeline child), which
// closes the pipe and lets the reader drain to EOF. On Unix this is setsid +
// kill(-pgid); on Windows, std::process::Child::kill already targets the whole
// console-process group when the child is a console app (cmd.exe), and the
// bounded reader-join below is the safety net for any orphan that lingers.
use base64::Engine as _;
use portable_pty::{native_pty_system, Child, CommandBuilder, MasterPty, PtySize};
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager, State};

// Cap how much command output we hold in memory (the frontend trims further before
// it reaches the model).
const MAX_AGENT_OUTPUT: usize = 200_000;

pub struct PtyHandle {
    writer: Box<dyn Write + Send>,
    master: Box<dyn MasterPty + Send>,
    child: Box<dyn Child + Send + Sync>,
    /// Reader-thread counters (postmortem card 5): chunks received + total
    /// bytes, shared with terminal_session_stats.
    chunks: Arc<AtomicU64>,
    bytes: Arc<AtomicU64>,
    /// now_ms() of the child's most recent output byte — "has it stopped
    /// rendering" (card 5's last-chunk age).
    last_output_ms: Arc<AtomicU64>,
    /// Webview-reported render stats (painted rows, buffer rows, pending
    /// write-acks) — updated by terminal_report_stats, read by
    /// terminal_session_stats.
    render_stats: Arc<Mutex<RenderStats>>,
    /// Active DEC private modes observed on the child's output (ModeSniffer).
    dec_modes: Arc<Mutex<HashMap<u16, bool>>>,
}

/// Webview-reported render telemetry for one session (postmortem card 5).
/// The webview owns the xterm, so only it knows how many rows actually
/// painted and how many write callbacks are still pending; it reports them
/// through terminal_report_stats and the host merges them into
/// terminal_session_stats.
#[derive(Default, Clone, Debug)]
pub struct RenderStats {
    pub painted_rows: i64,
    pub buffer_rows: i64,
    pub pending_write_acks: i64,
    /// now_ms() of the most recent report — lets the stats reader say how
    /// fresh the webview's numbers are.
    pub reported_at_ms: u64,
}

#[derive(Default)]
pub struct PtyRegistry(pub Mutex<HashMap<String, PtyHandle>>);

// Cancellation tokens for in-flight agent_exec runs, keyed by a JS-supplied exec
// id. agent_kill flips the flag; the run loop polls it (alongside the timeout) and
// kills the child when set. Cloneable (the inner Arc) so the async command can hand
// a handle to the blocking worker thread.
//
// NB: PTY *session* ids are minted in Rust, but an agent_exec is a fire-and-cancel
// call that BLOCKS until the command finishes — so its cancellation token must come
// from JS, which needs the id to call agent_kill BEFORE the agent_exec promise
// resolves. (See src/lib/pty.ts.)
#[derive(Default, Clone)]
pub struct AgentExecRegistry(pub Arc<Mutex<HashMap<String, Arc<AtomicBool>>>>);

// ── Persistent session history (survives window close + app restart) ────────
// Every spawned session records its metadata in SQLite (db.rs
// terminal_sessions) and appends its output to a per-session log
// (terminal_output), so a session's history survives a full app restart and
// list/attach/kill_terminal_session can show + re-attach it. Window close no
// longer kills PTYs (main.rs), so a session keeps running while the app process
// lives; a real quit still tears down, and the startup reconcile marks those
// sessions interrupted.

/// Wall-clock millis for created_at/last_active_at (display timestamps, not
/// the monotonic input-timing clock above).
fn wall_clock_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// Append one output chunk to the session's persisted log and stamp activity.
/// Best-effort: a persistence hiccup must never break the live terminal.
fn persist_output(app: &AppHandle, id: &str, encoded: &str) {
    if let Some(db_state) = app.try_state::<DbState>() {
        // The output log is a per-session disk file under blobs/ (Case 3).
        let blobs = match db::blobs_dir(app) {
            Ok(b) => b,
            Err(_) => return,
        };
        let _ = db::with_db_sync(&db_state.0, app, |conn| {
            db::terminal_output_append(conn, &blobs, id, encoded)?;
            db::terminal_session_touch(conn, id, wall_clock_ms(), 5_000)?;
            Ok(())
        });
    }
}

/// Record a session's metadata row at spawn. Best-effort, like persist_output.
fn persist_session_meta(
    app: &AppHandle,
    id: &str,
    command: &str,
    cwd: Option<&str>,
    app_id: Option<&str>,
    kind: &str,
    label: Option<&str>,
) {
    if let Some(db_state) = app.try_state::<DbState>() {
        let _ = db::with_db_sync(&db_state.0, app, |conn| {
            db::terminal_session_upsert(conn, id, command, cwd, app_id, kind, label, wall_clock_ms())
        });
    }
}

/// Record a session's exit code (called by the reader threads on EOF).
fn persist_session_exit(app: &AppHandle, id: &str, exit_code: Option<i32>) {
    if let Some(db_state) = app.try_state::<DbState>() {
        let _ = db::with_db_sync(&db_state.0, app, |conn| {
            db::terminal_session_set_exit(conn, id, exit_code.unwrap_or(-1))
        });
    }
}

/// The ids of every session still alive in this run (either registry).
fn live_session_ids(app: &AppHandle) -> HashSet<String> {
    let mut ids = HashSet::new();
    if let Some(reg) = app.try_state::<PtyRegistry>() {
        ids.extend(reg.0.lock().unwrap().keys().cloned());
    }
    if let Some(reg) = app.try_state::<AppPtyRegistry>() {
        ids.extend(reg.0.lock().unwrap().keys().cloned());
    }
    ids
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SpawnReq {
    cwd: Option<String>,
    cols: u16,
    rows: u16,
    shell: Option<String>,
    /// Optional human label for the persisted sessions list (e.g. the Code
    /// section marks its hidden agent-echo shell "Agent commands").
    #[serde(default)]
    label: Option<String>,
}

#[tauri::command]
pub fn pty_spawn(app: AppHandle, state: State<PtyRegistry>, req: SpawnReq) -> Result<String, String> {
    let pty_system = native_pty_system();
    let pair = pty_system
        .openpty(PtySize {
            rows: req.rows.max(1),
            cols: req.cols.max(1),
            pixel_width: 0,
            pixel_height: 0,
        })
        .map_err(|e| format!("openpty failed: {e}"))?;

    // Login shell so the user's PATH/profile is loaded — GUI apps launch with a
    // minimal PATH (the same gotcha desktop.ts works around for Ollama). The `-l`
    // login flag is POSIX-shell-only: cmd.exe/PowerShell reject it, so on Windows
    // we launch the shell with no extra arg (PowerShell loads the user profile
    // automatically).
    let shell = req.shell.filter(|s| !s.trim().is_empty()).unwrap_or_else(login_shell);
    let mut cmd = CommandBuilder::new(&shell);
    if !cfg!(target_os = "windows") {
        cmd.arg("-l");
    }
    if let Some(cwd) = req.cwd.as_ref().filter(|c| !c.trim().is_empty()) {
        cmd.cwd(cwd);
    }
    cmd.env("TERM", "xterm-256color");
    if let Some(java_home) = fallback_java_home() {
        cmd.env("JAVA_HOME", java_home);
    }

    let child = pair
        .slave
        .spawn_command(cmd)
        .map_err(|e| format!("failed to start shell: {e}"))?;
    // Drop the slave handle so the master sees EOF when the child exits.
    drop(pair.slave);

    let reader = pair
        .master
        .try_clone_reader()
        .map_err(|e| format!("failed to clone PTY reader: {e}"))?;
    let writer = pair
        .master
        .take_writer()
        .map_err(|e| format!("failed to take PTY writer: {e}"))?;

    let id = uuid::Uuid::new_v4().to_string();

    // Persist the session so its history survives a restart (see the
    // list/attach/kill commands below). The display command mirrors what was
    // launched (login flag included on POSIX).
    let display_command = if cfg!(target_os = "windows") {
        shell.clone()
    } else {
        format!("{shell} -l")
    };
    persist_session_meta(
        &app,
        &id,
        &display_command,
        req.cwd.as_deref(),
        None,
        "shell",
        req.label.as_deref(),
    );

    // Blocking reader loop on its own thread. Emits base64 chunks (and appends
    // each to the persisted log AFTER the emit, so a busy db can never stall
    // live output); on EOF records the exit code, emits the exit event, and
    // removes itself from the registry. It also stamps the card-5 counters
    // (chunks + bytes) and feeds the DEC-mode sniffer — both cheap, per-chunk,
    // O(n) in the chunk only.
    let thread_id = id.clone();
    let thread_app = app.clone();
    let chunks = Arc::new(AtomicU64::new(0));
    let bytes = Arc::new(AtomicU64::new(0));
    let last_output_ms = Arc::new(AtomicU64::new(now_ms()));
    let dec_modes: Arc<Mutex<HashMap<u16, bool>>> = Arc::new(Mutex::new(HashMap::new()));
    // The login shell's bracketed-paste flag: tracked for parity with the
    // terminal_spawn path (the ModeSniffer records it), though the Code
    // terminal writes raw bytes and never consults it.
    let bracketed_paste = Arc::new(AtomicBool::new(false));
    let thread_chunks = chunks.clone();
    let thread_bytes = bytes.clone();
    let thread_last_output = last_output_ms.clone();
    let thread_dec_modes = dec_modes.clone();
    let thread_bracketed = bracketed_paste.clone();
    thread::spawn(move || {
        let mut reader = reader;
        let mut buf = [0u8; 8192];
        let mut sniffer = ModeSniffer::new();
        loop {
            match reader.read(&mut buf) {
                Ok(0) => break,
                Ok(n) => {
                    sniffer.feed(&buf[..n], &thread_bracketed, &thread_dec_modes);
                    thread_chunks.fetch_add(1, Ordering::Relaxed);
                    thread_bytes.fetch_add(n as u64, Ordering::Relaxed);
                    thread_last_output.store(now_ms(), Ordering::Relaxed);
                    let encoded = base64::engine::general_purpose::STANDARD.encode(&buf[..n]);
                    if thread_app
                        .emit(&format!("pty://output/{thread_id}"), encoded.clone())
                        .is_err()
                    {
                        break;
                    }
                    persist_output(&thread_app, &thread_id, &encoded);
                }
                Err(_) => break,
            }
        }
        let exit_code = wait_for_pty_exit(&thread_app, &thread_id);
        persist_session_exit(&thread_app, &thread_id, exit_code);
        let _ = thread_app.emit(&format!("pty://exit/{thread_id}"), ());
        if let Some(registry) = thread_app.try_state::<PtyRegistry>() {
            registry.0.lock().unwrap().remove(&thread_id);
        }
    });

    state.0.lock().unwrap().insert(
        id.clone(),
        PtyHandle {
            writer,
            master: pair.master,
            child,
            chunks,
            bytes,
            last_output_ms,
            render_stats: Arc::new(Mutex::new(RenderStats::default())),
            dec_modes,
        },
    );
    Ok(id)
}

#[tauri::command]
pub fn pty_write(app: AppHandle, state: State<PtyRegistry>, id: String, data: String) -> Result<(), String> {
    {
        let mut map = state.0.lock().unwrap();
        let handle = map.get_mut(&id).ok_or("no such terminal session")?;
        handle
            .writer
            .write_all(data.as_bytes())
            .map_err(|e| format!("write failed: {e}"))?;
        handle.writer.flush().map_err(|e| format!("flush failed: {e}"))?;
    }
    // Stamp activity on the persisted row (throttled inside the db helper) —
    // outside the registry lock so a busy db can't stall other sessions.
    if let Some(db_state) = app.try_state::<DbState>() {
        let _ = db::with_db_sync(&db_state.0, &app, |conn| {
            db::terminal_session_touch(conn, &id, wall_clock_ms(), 5_000)
        });
    }
    Ok(())
}

#[tauri::command]
pub fn pty_resize(state: State<PtyRegistry>, id: String, cols: u16, rows: u16) -> Result<(), String> {
    let map = state.0.lock().unwrap();
    let handle = map.get(&id).ok_or("no such terminal session")?;
    handle
        .master
        .resize(PtySize {
            rows: rows.max(1),
            cols: cols.max(1),
            pixel_width: 0,
            pixel_height: 0,
        })
        .map_err(|e| format!("resize failed: {e}"))?;
    Ok(())
}

#[tauri::command]
pub fn pty_kill(app: AppHandle, state: State<PtyRegistry>, id: String, reason: Option<String>) -> Result<(), String> {
    // Dropping the handle drops the writer + master, so the reader thread hits
    // EOF, emits the exit event, and removes itself. 🔴 The TREE kill comes first
    // (see kill_child_tree): a login shell's children (editors, dev servers) must
    // not outlive the shell that fronts them.
    // 🔴 Take the handle out in its OWN statement so the registry guard drops at
    // the semicolon: in edition 2021 an `if let` scrutinee's temporaries live
    // through the whole body, so `if let Some(h) = lock().remove(..) { .. }`
    // held the registry while record_kill waited on the db mutex — a busy db
    // stalled every pty_* command behind the registry lock. Lock order is
    // registry → db, and never both at once.
    let removed = state.0.lock().unwrap().remove(&id);
    if let Some(mut handle) = removed {
        kill_child_tree(&mut handle.child);
        // Card 5: EVERY kill site records who killed the session and why.
        record_kill(&app, &id, reason.as_deref().unwrap_or("killed"), "pty_kill");
    }
    Ok(())
}

/// Card 5: persist kill attribution (who, why, when) for a session. Best-effort
/// — a db hiccup must never block the kill itself.
fn record_kill(app: &AppHandle, id: &str, reason: &str, caller: &str) {
    if let Some(db_state) = app.try_state::<DbState>() {
        let _ = db::with_db_sync(&db_state.0, app, |conn| {
            db::terminal_kill_record(conn, id, reason, Some(caller), wall_clock_ms())
        });
    }
}

// Kill every live session — called on REAL app quit (⌘Q / menu Quit) so no
// shells are orphaned. Window close deliberately does NOT call this: sessions
// keep running while the app process lives (macOS convention), and their
// persisted history survives a full restart (see list/attach/kill commands).
pub fn kill_all(app: &AppHandle, registry: &PtyRegistry) {
    // Drain under the lock, then kill + record with the lock RELEASED. This is
    // the quit path: record_kill waits on the db mutex, and a busy db must not
    // pin the registry (stalling every pty_* command) or make the quit wait
    // unbounded while holding it. Lock order stays registry → db, never both.
    let drained: Vec<(String, PtyHandle)> = registry.0.lock().unwrap().drain().collect();
    for (id, mut handle) in drained {
        kill_child_tree(&mut handle.child);
        record_kill(app, &id, "app quit", "kill_all");
    }
}

// ── App-facing persistent PTY sessions (.aip terminal.spawn) ─────────────────
// The interactive pty_* commands above always spawn a LOGIN SHELL — the Code
// section's terminal. .aip apps need a different shape: spawn an ARBITRARY
// command (codex, claude, npm run dev, …) attached to a PTY, keep it alive for
// minutes/hours, stream output as it arrives, feed it stdin, resize/kill it,
// and run several concurrently. So this is a PARALLEL registry (AppPtyRegistry)
// with its own commands (terminal_spawn/terminal_write/terminal_resize/
// terminal_kill) and its own event channels.
//
// Events (per session id), base64-encoded like pty://output so multi-byte
// UTF-8 / box-drawing bytes that straddle a read boundary aren't corrupted:
//   chatoss://terminal-data:<id>   payload: base64 string chunk
//   chatoss://terminal-exit:<id>   payload: i32 exit code (null on signal/kill)
//
// Like pty_spawn, each session gets a dedicated std::thread that drains the
// master (portable-pty's read() is BLOCKING) and emits per-session events, never
// blocking the async runtime. The thread also waits for the child to exit so it
// can report the real exit code (the PTY master hitting EOF alone doesn't tell
// you whether the child exited 0 or was killed by a signal).

pub struct AppPtyHandle {
    // Behind an Arc<Mutex<…>> (not a plain Box) because terminal_key/terminal_paste
    // do their write from a BLOCKING WORKER thread — they wait for a read boundary
    // first (see settle_for_isolated_read), which must never block the async
    // runtime. The worker gets a clone of this Arc, so the registry lock is
    // released while it waits and one session's key() can't stall another's.
    writer: Arc<Mutex<Box<dyn Write + Send>>>,
    master: Box<dyn MasterPty + Send>,
    child: Box<dyn Child + Send + Sync>,
    /// Whether the CHILD has enabled bracketed-paste mode (DECSET ?2004),
    /// maintained by the reader thread's ModeSniffer. terminal_paste reads it to
    /// decide whether wrapping the payload in ESC[200~ … ESC[201~ will be
    /// understood — see the sniffer's doc comment for why only the host can know.
    bracketed_paste: Arc<AtomicBool>,
    /// now_ms() of the child's most recent output byte — "has it stopped
    /// rendering", i.e. has it consumed what we last wrote.
    last_output_ms: Arc<AtomicU64>,
    /// now_ms() of our most recent write to its stdin.
    last_write_ms: Arc<AtomicU64>,
    /// The PTY master's raw fd (unix) — the state poller calls tcgetpgrp on it
    /// to learn the foreground process group. -1 on Windows (no fd; the state
    /// poller reports idle there).
    #[cfg(unix)]
    master_fd: i32,
    /// Set when the session is killed/removed — stops the state poller thread.
    state_stop: Arc<AtomicBool>,
    /// The poller's latest state sample (shared with terminal_state so
    /// isWaitingForInput() answers instantly instead of re-scanning).
    state_cache: Arc<Mutex<Option<TerminalState>>>,
    /// The poller's previous (pid, cpu) sample — shared so an on-demand read
    /// doesn't reset the CPU delta and misreport a busy REPL as idle.
    cpu_prev: Arc<Mutex<Option<(i32, u64)>>>,
    /// True when the spawning app has the `background` capability — the quit
    /// flush skips these sessions (they keep running and re-attach next launch).
    keep_on_quit: bool,
    /// Reader-thread counters (postmortem card 5): chunks received + total
    /// bytes, shared with terminal_session_stats.
    chunks: Arc<AtomicU64>,
    bytes: Arc<AtomicU64>,
    /// Webview-reported render stats (painted rows, buffer rows, pending
    /// write-acks) — updated by terminal_report_stats.
    render_stats: Arc<Mutex<RenderStats>>,
    /// Active DEC private modes observed on the child's output (ModeSniffer).
    dec_modes: Arc<Mutex<HashMap<u16, bool>>>,
}

#[derive(Default)]
pub struct AppPtyRegistry(pub Mutex<HashMap<String, AppPtyHandle>>);

// ── Session state: busy vs waiting for input ─────────────────────────────────
// The actually-missing primitive for agent supervision (plan doc Phase 3). A
// coding CLI never exits, so onExit is useless as a completion signal, and apps
// resort to "N seconds of silence + a prompt regex". The host can observe the
// real thing: the PTY's FOREGROUND PROCESS GROUP (tcgetpgrp) and whether that
// process is making progress.
//
// Classification (unix):
//   • foreground process is a known SHELL (bash/zsh/sh/fish/…) → the shell has
//     taken the foreground back, i.e. the previous command finished and it sits
//     at the prompt → waiting for input (busy: false).
//   • foreground process is anything else → sample its CPU time. Increasing
//     since the last sample → busy (working). Flat → waiting for input (a REPL
//     blocked on a tty read — the agent finished its turn).
//   • first sample / process changed → busy (conservative: assume working).
// 🔴 Windows has no tcgetpgrp (and no cheap equivalent for "which process group
// owns this ConPTY"), so the state there is NOT observable. It used to report
// `{ busy: false, foregroundProcess: "" }` — indistinguishable from a real
// "idle, the turn is done", which is the single worst answer a supervision
// primitive can invent: an orchestrator app polling isWaitingForInput() on
// Windows concludes every sub-agent finished the instant it started. The state
// therefore carries an explicit `support` discriminator, and Windows answers
// `Unsupported`. Callers must branch on it (the TS type is a discriminated
// union — see src/lib/pty.ts) and fall back to their own heuristic there.
//
// Known limitation (documented honestly): a process sleeping on NETWORK I/O
// (an agent awaiting an API response) also has flat CPU, so it reads as
// "waiting for input" — strictly better than silence timers, not perfect.

/// Whether this platform can actually observe a session's foreground state.
#[derive(Serialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum StateSupport {
    /// The state below was read from the PTY's foreground process group.
    Observed,
    /// This platform cannot answer — `busy` carries no information. NOT "idle".
    Unsupported,
}

#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TerminalState {
    /// 🔴 Read this FIRST: when it is `Unsupported`, `busy` is meaningless.
    pub support: StateSupport,
    pub busy: bool,
    pub foreground_process: String,
}

impl TerminalState {
    /// An observed state (unix).
    fn observed(busy: bool, foreground_process: String) -> Self {
        TerminalState { support: StateSupport::Observed, busy, foreground_process }
    }

    /// The honest "this platform cannot tell you" answer.
    fn unsupported() -> Self {
        TerminalState {
            support: StateSupport::Unsupported,
            // `false` only because the field must hold something; `support`
            // is what a caller is required to look at.
            busy: false,
            foreground_process: String::new(),
        }
    }
}

/// Shell names that mean "the shell is at the prompt" when they own the
/// foreground process group.
fn is_shell_name(name: &str) -> bool {
    matches!(
        name,
        "sh" | "bash" | "zsh" | "fish" | "dash" | "ksh" | "csh" | "tcsh" | "nu" | "elvish"
    )
}

/// Pure classification core (unit-testable): given the foreground process name,
/// whether it is the ONLY process in the group, and whether the group's CPU time
/// advanced since the last sample, decide the state.
///
/// 🔴 The shell short-circuit applies only to a LONE shell. A shell that has
/// children has not taken the foreground back — it is running a command, and
/// `bash -c "npm test"` is the shape a coding CLI uses for every shell tool call.
/// Short-circuiting on the name alone reported those as "waiting for input" the
/// whole time the command ran.
fn classify_state(name: &str, alone: bool, cpu_advanced: Option<bool>) -> TerminalState {
    if alone && is_shell_name(name) {
        return TerminalState::observed(false, name.to_string());
    }
    // None = first sample or the process group changed — assume working.
    let waiting = cpu_advanced == Some(false);
    TerminalState::observed(!waiting, name.to_string())
}

/// A sample of the PTY's whole foreground process GROUP.
///
/// 🔴 THE GROUP, NOT ITS LEADER — and this is the bug that broke Launch mode
/// end to end. Launch spawns `chatoss launch <cli>`, so the group is
/// `chatoss` (the session leader) plus the real coding CLI it exec'd as a child.
/// `chatoss` then sits in `waitpid()` for the entire session, so its CPU time
/// NEVER advances. The old code returned the group LEADER by preference
/// (`if pid == pgid { return … }`), sampled only that process, and therefore
/// answered "not busy" from the second poll onward — permanently, for every
/// terminal agent, no matter what the CLI was doing.
///
/// Everything downstream believed it: `isWaitingForInput()` said the agent was
/// parked at its input box ~1.5s after spawn, so the boot handshake pasted the
/// task while the CLI was still in COOKED mode (the line discipline ate it), and
/// the status machine then reported the agent `idle` = "its turn is complete".
/// An orchestrator was told five agents had finished work none of them received.
///
/// So: `cpu` is the SUM over every member of the group (any member burning CPU
/// means the session is working), and `name` is the LEAF — the deepest
/// descendant, which is the process actually holding the tty.
#[cfg(unix)]
struct FgProcess {
    /// The leaf member's pid — informational; the CPU sample is keyed by pgid.
    pid: i32,
    /// The leaf member's name (what a human would call "the foreground process").
    name: String,
    /// Total CPU time across EVERY member of the group.
    cpu: u64,
    /// How many processes are in the group (1 = a lone shell can short-circuit).
    members: usize,
}

/// One member of a foreground process group, before the leaf/sum reduction.
#[cfg(unix)]
struct GroupMember {
    pid: i32,
    ppid: i32,
    name: String,
    cpu: u64,
}

/// Reduce a group's members to the sample the classifier reads: total CPU, and
/// the LEAF process (one that is not the parent of another member — the deepest
/// descendant, i.e. the thing actually attached to the tty). Ties break on CPU
/// so the busiest leaf wins; with no leaf at all (impossible in practice, but a
/// cycle in reported ppids would do it) the highest-CPU member stands in.
#[cfg(unix)]
fn reduce_group(members: Vec<GroupMember>) -> Option<FgProcess> {
    if members.is_empty() {
        return None;
    }
    let total: u64 = members.iter().map(|m| m.cpu).sum();
    let count = members.len();
    let is_parent = |pid: i32| members.iter().any(|m| m.ppid == pid);
    let leaf = members
        .iter()
        .filter(|m| !is_parent(m.pid))
        .max_by_key(|m| m.cpu)
        .or_else(|| members.iter().max_by_key(|m| m.cpu))?;
    Some(FgProcess { pid: leaf.pid, name: leaf.name.clone(), cpu: total, members: count })
}

/// Sample EVERY process in `pgid` and reduce it (see FgProcess / reduce_group).
#[cfg(target_os = "macos")]
fn find_process_in_group(pgid: i32) -> Option<FgProcess> {
    // proc_listpids(PROC_ALL_PIDS) → pids, then PROC_PIDT_SHORTBSDINFO per pid
    // for pgid/comm, PROC_PIDTASKINFO for CPU time. (libc has no kinfo_proc for
    // macOS, and sysctl KERN_PROC_ALL is deprecated — proc_pidinfo is the
    // supported path.)
    const PROC_ALL_PIDS: u32 = 1;
    let mut size = unsafe { libc::proc_listpids(PROC_ALL_PIDS, 0, std::ptr::null_mut(), 0) };
    if size <= 0 {
        return None;
    }
    let mut pids: Vec<i32> = vec![0; (size as usize) / std::mem::size_of::<i32>() + 8];
    size = unsafe { libc::proc_listpids(PROC_ALL_PIDS, 0, pids.as_mut_ptr() as *mut _, (pids.len() * 4) as i32) };
    if size <= 0 {
        return None;
    }
    let count = (size as usize) / std::mem::size_of::<i32>();
    let mut members: Vec<GroupMember> = Vec::new();
    for &pid in pids.iter().take(count) {
        if pid <= 0 {
            continue;
        }
        let mut shortinfo: libc::proc_bsdshortinfo = unsafe { std::mem::zeroed() };
        let got = unsafe {
            libc::proc_pidinfo(
                pid,
                libc::PROC_PIDT_SHORTBSDINFO,
                0,
                &mut shortinfo as *mut _ as *mut _,
                std::mem::size_of::<libc::proc_bsdshortinfo>() as i32,
            )
        };
        if got <= 0 || shortinfo.pbsi_pgid as i32 != pgid {
            continue;
        }
        // 🔴 STOP AT THE FIRST NUL, not at the trailing ones. `pbsi_comm` is a
        // fixed 17-byte C buffer and the kernel does not zero the tail, so the
        // bytes after the terminator are whatever was there before —
        // `trim_end_matches('\0')` left names like "cat\0\0oss-d50fa7". Nothing
        // asserted on the name, so this went unnoticed and quietly disabled the
        // shell short-circuit in classify_state: `is_shell_name("zsh\0\0…")` is
        // false, so a shell sitting at its prompt never took that path.
        let comm: Vec<u8> = shortinfo.pbsi_comm.iter().map(|&c| c as u8).collect();
        let end = comm.iter().position(|&b| b == 0).unwrap_or(comm.len());
        let name = String::from_utf8_lossy(&comm[..end]).to_string();
        let mut taskinfo: libc::proc_taskinfo = unsafe { std::mem::zeroed() };
        let cpu = if unsafe {
            libc::proc_pidinfo(
                pid,
                libc::PROC_PIDTASKINFO,
                0,
                &mut taskinfo as *mut _ as *mut _,
                std::mem::size_of::<libc::proc_taskinfo>() as i32,
            )
        } > 0
        {
            taskinfo.pti_total_user + taskinfo.pti_total_system
        } else {
            0
        };
        members.push(GroupMember { pid, ppid: shortinfo.pbsi_ppid as i32, name, cpu });
    }
    reduce_group(members)
}

/// Sample EVERY process in `pgid` by scanning /proc/<pid>/stat (fields: comm in
/// parens, then state, ppid, pgrp, …, utime, stime) and reduce it.
#[cfg(target_os = "linux")]
fn find_process_in_group(pgid: i32) -> Option<FgProcess> {
    let entries = std::fs::read_dir("/proc").ok()?;
    let mut members: Vec<GroupMember> = Vec::new();
    for entry in entries.flatten() {
        let pid: i32 = match entry.file_name().to_string_lossy().parse() {
            Ok(p) => p,
            Err(_) => continue,
        };
        let stat = match std::fs::read_to_string(format!("/proc/{pid}/stat")) {
            Ok(s) => s,
            Err(_) => continue,
        };
        // comm is in parens and may contain spaces/parens — split at the LAST ')'.
        // 🔴 `continue`, not `?`: a malformed /proc entry (or one that vanished
        // mid-read) must skip that process, not abandon the whole scan and drop
        // every member found so far.
        let (Some(open), Some(close)) = (stat.find('('), stat.rfind(')')) else {
            continue;
        };
        let after: Vec<&str> = stat[close + 2..].split_whitespace().collect();
        // after[0]=state after[1]=ppid after[2]=pgrp … after[11]=utime after[12]=stime
        if after.len() < 13 {
            continue;
        }
        let pgrp: i32 = match after[2].parse() {
            Ok(p) => p,
            Err(_) => continue,
        };
        if pgrp != pgid {
            continue;
        }
        let ppid: i32 = after[1].parse().unwrap_or(0);
        let utime: u64 = after[11].parse().unwrap_or(0);
        let stime: u64 = after[12].parse().unwrap_or(0);
        members.push(GroupMember {
            pid,
            ppid,
            name: stat[open + 1..close].to_string(),
            cpu: utime + stime,
        });
    }
    reduce_group(members)
}

/// Sample the session's busy/waiting state from the PTY's foreground process
/// group.
///
/// 🔴 `prev` is (PGID, total-group-CPU), not (pid, cpu). Keying the sample by
/// the GROUP is what lets a wrapper hand off to its child without resetting the
/// delta: `chatoss launch <cli>` execs the CLI as a child of the same group, and
/// keying by pid meant the sample tracked whichever single process was picked —
/// which was the wrapper, parked in `waitpid()` with CPU that never moves.
/// The group changes only when the PTY's foreground group really changes (a
/// shell starting or reaping a command), which is exactly when "assume working"
/// is the right conservative reset.
#[cfg(unix)]
fn sample_foreground_state(master_fd: i32, prev: &mut Option<(i32, u64)>) -> TerminalState {
    let pgid = unsafe { libc::tcgetpgrp(master_fd) };
    if pgid < 0 {
        // The fd is a PTY master we own, so this means the session is gone —
        // "nothing in the foreground", which IS an observation.
        return TerminalState::observed(false, String::new());
    }
    let Some(fg) = find_process_in_group(pgid) else {
        return TerminalState::observed(false, String::new());
    };
    let cpu_advanced = match prev {
        Some((prev_pgid, prev_cpu)) if *prev_pgid == pgid => Some(fg.cpu > *prev_cpu),
        _ => None,
    };
    *prev = Some((pgid, fg.cpu));
    classify_state(&fg.name, fg.members == 1, cpu_advanced)
}

/// 🔴 Windows/non-unix: there is no tcgetpgrp, so the state is genuinely
/// UNOBSERVABLE — say so instead of answering "idle" (which callers read as
/// "the agent's turn is done"). See the section comment above.
#[cfg(not(unix))]
fn sample_foreground_state(_master_fd: i32, _prev: &mut Option<(i32, u64)>) -> TerminalState {
    TerminalState::unsupported()
}

/// Poll the session's foreground process state every 750ms and emit
/// `chatoss://terminal-state/<id>` when it CHANGES. Stops when `stop` is set
/// (kill/exit). The latest state + CPU sample are cached in the handle so
/// terminal_state (isWaitingForInput) can answer instantly.
#[cfg(unix)]
fn spawn_state_poller(
    app: AppHandle,
    id: String,
    master_fd: i32,
    stop: Arc<AtomicBool>,
    state_cache: Arc<Mutex<Option<TerminalState>>>,
    cpu_prev: Arc<Mutex<Option<(i32, u64)>>>,
) {
    thread::spawn(move || {
        let mut last: Option<TerminalState> = None;
        while !stop.load(Ordering::Relaxed) {
            thread::sleep(Duration::from_millis(750));
            if stop.load(Ordering::Relaxed) {
                break;
            }
            let state = {
                let mut prev = cpu_prev.lock().unwrap();
                sample_foreground_state(master_fd, &mut prev)
            };
            if last.as_ref() != Some(&state) {
                last = Some(state.clone());
                *state_cache.lock().unwrap() = Some(state.clone());
                let _ = app.emit(&format!("chatoss://terminal-state/{id}"), &state);
            }
        }
    });
}

/// On-demand read of a session's busy/waiting state (isWaitingForInput()).
/// Returns the poller's cached sample when one exists; otherwise samples once.
#[tauri::command]
pub fn terminal_state(state: State<AppPtyRegistry>, id: String) -> Result<TerminalState, String> {
    let registry = state
        .0
        .lock()
        .map_err(|_| "PTY registry lock was poisoned".to_string())?;
    let handle = registry.get(&id).ok_or("No such terminal session.")?;
    if let Some(cached) = handle.state_cache.lock().unwrap().clone() {
        return Ok(cached);
    }
    #[cfg(unix)]
    {
        let mut prev = handle.cpu_prev.lock().unwrap();
        Ok(sample_foreground_state(handle.master_fd, &mut prev))
    }
    #[cfg(not(unix))]
    {
        Ok(TerminalState::unsupported())
    }
}

// Monotonic millisecond clock for the input-timing helpers below. An Instant
// can't live in an atomic, so timestamps are stored as millis since the first
// call. Deliberately NOT wall-clock: only elapsed differences are ever used.
fn now_ms() -> u64 {
    static BASE: OnceLock<Instant> = OnceLock::new();
    BASE.get_or_init(Instant::now).elapsed().as_millis() as u64
}

// ── Bracketed-paste mode tracking (DECSET ?2004) ─────────────────────────────
// WHY THE HOST HAS TO DO THIS: wrapping a paste in ESC[200~ … ESC[201~ is only
// correct if the child turned bracketed-paste mode ON. Get it wrong in one
// direction and the markers are typed into the input box as literal "[200~"
// garbage; get it wrong in the other and a \r sent after a big chunk of text is
// swallowed as part of the "paste" instead of submitting it (an Ink TUI such as
// Claude Code treats a large single read() as a paste, and a \r inside pasted
// content becomes a literal newline). The mode set lives in the CHILD's output
// stream, which the app never sees decoded — only the host's reader thread does.
// So the host sniffs it here, and terminal_paste decides.

/// Incremental scanner for `CSI ? <params> h|l` in the child's output, tracking
/// mode 2004. Fed byte-at-a-time from the reader thread so a sequence SPLIT
/// ACROSS two read() chunks is still recognised (the state persists between
/// chunks). Also handles the multi-parameter form — apps routinely enable
/// several private modes at once (`CSI ?1049;2004h`), which a plain "?2004h"
/// substring search would miss.
struct ModeSniffer {
    state: SniffState,
    params: String,
}

#[derive(Clone, Copy)]
enum SniffState {
    Ground,
    Esc,
    Csi,
    Params,
}

impl ModeSniffer {
    fn new() -> Self {
        ModeSniffer { state: SniffState::Ground, params: String::new() }
    }

    /// Feed one output chunk; sets `flag` on `?2004h`, clears it on `?2004l`,
    /// and records EVERY DEC private mode into `modes` (postmortem card 5:
    /// terminal_session_stats reports the active DEC modes, so a session stuck
    /// on the alternate screen or inside a synchronized-output frame is
    /// visible instead of silent).
    fn feed(&mut self, bytes: &[u8], flag: &AtomicBool, modes: &Mutex<HashMap<u16, bool>>) {
        for &b in bytes {
            self.state = match self.state {
                SniffState::Ground => {
                    if b == 0x1b {
                        SniffState::Esc
                    } else {
                        SniffState::Ground
                    }
                }
                SniffState::Esc => match b {
                    b'[' => SniffState::Csi,
                    0x1b => SniffState::Esc,
                    _ => SniffState::Ground,
                },
                // Only DEC PRIVATE sequences (`CSI ?`) carry private modes.
                SniffState::Csi => match b {
                    b'?' => {
                        self.params.clear();
                        SniffState::Params
                    }
                    0x1b => SniffState::Esc,
                    _ => SniffState::Ground,
                },
                SniffState::Params => match b {
                    b'0'..=b'9' | b';' => {
                        // Cap the parameter run so a malformed stream can't grow
                        // this string without bound.
                        if self.params.len() < 64 {
                            self.params.push(b as char);
                            SniffState::Params
                        } else {
                            SniffState::Ground
                        }
                    }
                    b'h' | b'l' => {
                        let on = b == b'h';
                        for param in self.params.split(';') {
                            let trimmed = param.trim_start_matches('0');
                            if let Ok(mode) = trimmed.parse::<u16>() {
                                if let Ok(mut map) = modes.lock() {
                                    map.insert(mode, on);
                                }
                            }
                            if trimmed == "2004" {
                                flag.store(on, Ordering::Relaxed);
                            }
                        }
                        SniffState::Ground
                    }
                    0x1b => SniffState::Esc,
                    _ => SniffState::Ground,
                },
            };
        }
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TerminalSpawnReq {
    cmd: String,
    #[serde(default)]
    args: Vec<String>,
    cwd: Option<String>,
    cols: u16,
    rows: u16,
    /// The .aip app that spawned the session (persisted for the sessions list).
    #[serde(default)]
    app_id: Option<String>,
    /// True when the spawning app has the `background` capability (install-
    /// approved "runs while its window is closed"). Such sessions are NOT
    /// killed by the quit flush — they keep running (orphaned to init) and the
    /// app re-attaches on next launch via the persisted sessions list.
    #[serde(default)]
    keep_on_quit: bool,
}

// ── Windows shim launching (.cmd / .bat) ─────────────────────────────────────
// 🔴 portable_pty spawns through CreateProcessW, which CANNOT execute a
// .cmd/.bat file (ERROR_BAD_EXE_FORMAT) — unlike std::process::Command, which
// detects those and re-launches them through cmd.exe itself. On Windows npm
// ships `npx`, `claude`, `codex` and friends AS .cmd shims, so resolving the
// program is only half the fix: the shim must then be run as
// `cmd.exe /d /c <shim> <args…>`.
//
// 🔴 And it must be run as an ARGV, not as one hand-quoted command STRING. The
// repo's Unix command strings are POSIX single-quoted (shellQuote in
// WorktreesPage.tsx); cmd.exe treats `'` as an ordinary character, so that
// quoting is simply wrong there — and here there is no shell to quote for at
// all: portable_pty applies the CRT quoting rules per argv entry when it builds
// the command line. Note the deliberate absence of `/s`: with /s cmd strips the
// FIRST and LAST quote of everything after /c, which turns
// `"C:\…\claude.cmd" "arg one"` into garbage; without /s, a tail carrying more
// than two quotes is left exactly as written and parses correctly.
//
// Known limitation (documented, not fixed here): cmd.exe expands `%VAR%` inside
// the tail and cannot represent a literal `"` inside an argument. An app that
// needs either must pass an absolute path to a real .exe.

/// Does this resolved program need the cmd.exe shim wrapper?
fn is_windows_shim(program: &str) -> bool {
    let lower = program.to_ascii_lowercase();
    lower.ends_with(".cmd") || lower.ends_with(".bat")
}

/// The (program, leading-args) pair to spawn `resolved` with. Everything the
/// caller wanted to pass is appended AFTER the returned args.
fn spawn_argv(resolved: &str) -> (String, Vec<String>) {
    if cfg!(target_os = "windows") && is_windows_shim(resolved) {
        return (
            "cmd.exe".to_string(),
            vec!["/d".to_string(), "/c".to_string(), resolved.to_string()],
        );
    }
    (resolved.to_string(), Vec::new())
}

/// Spawn an arbitrary command attached to a PTY (for .aip apps' terminal.spawn).
/// Unlike pty_spawn (a login shell), this runs the EXACT command + args the app
/// asked for, so an app can drive a long-running interactive CLI (codex, claude,
/// a dev server, …) and stream its output live. Returns the session id.
#[tauri::command]
pub fn terminal_spawn(
    app: AppHandle,
    state: State<AppPtyRegistry>,
    req: TerminalSpawnReq,
) -> Result<String, String> {
    let pty_system = native_pty_system();
    let pair = pty_system
        .openpty(PtySize {
            rows: req.rows.max(1),
            cols: req.cols.max(1),
            pixel_width: 0,
            pixel_height: 0,
        })
        .map_err(|e| format!("openpty failed: {e}"))?;

    // 🔴 Resolve the program the same way mcp_stdio_start does (shared code in
    // process.rs): a GUI app inherits launchd's minimal PATH on macOS, so a
    // bare `claude` / `codex` / `npx` is NotFound in the packaged app, and on
    // Windows those are `.cmd` shims that PATH-without-PATHEXT never finds.
    // This is the fix for terminal.spawn AND terminal.spawnCodingAgent (whose
    // whole job is launching a bare `claude`/`codex`).
    let path_env = crate::process::augmented_path();
    let resolved = crate::process::resolve_program(&req.cmd, &path_env);
    let (program, shim_args) = spawn_argv(&resolved);

    let mut cmd = CommandBuilder::new(&program);
    for arg in &shim_args {
        cmd.arg(arg);
    }
    for arg in &req.args {
        cmd.arg(arg);
    }
    if let Some(cwd) = req.cwd.as_ref().filter(|c| !c.trim().is_empty()) {
        cmd.cwd(cwd);
    }
    cmd.env("TERM", "xterm-256color");
    cmd.env("PATH", &path_env);
    if let Some(java_home) = fallback_java_home() {
        cmd.env("JAVA_HOME", java_home);
    }

    let child = pair
        .slave
        .spawn_command(cmd)
        .map_err(|e| format!("failed to start command: {e}"))?;
    // Drop the slave handle so the master sees EOF when the child exits.
    drop(pair.slave);

    let reader = pair
        .master
        .try_clone_reader()
        .map_err(|e| format!("failed to clone PTY reader: {e}"))?;
    let writer = pair
        .master
        .take_writer()
        .map_err(|e| format!("failed to take PTY writer: {e}"))?;

    let id = uuid::Uuid::new_v4().to_string();

    // Persist the session so its history survives a restart (see the
    // list/attach/kill commands below).
    let display_command = if req.args.is_empty() {
        req.cmd.clone()
    } else {
        format!("{} {}", req.cmd, req.args.join(" "))
    };
    persist_session_meta(
        &app,
        &id,
        &display_command,
        req.cwd.as_deref(),
        req.app_id.as_deref(),
        "command",
        None,
    );

    // Input-fidelity state, shared with the reader thread. Both timestamps start
    // at spawn time so "quiet since" is measured from a real moment, not 0.
    let bracketed_paste = Arc::new(AtomicBool::new(false));
    let last_output_ms = Arc::new(AtomicU64::new(now_ms()));
    let last_write_ms = Arc::new(AtomicU64::new(now_ms()));
    // Card-5 counters + DEC-mode map, shared with the reader thread.
    let chunks = Arc::new(AtomicU64::new(0));
    let bytes = Arc::new(AtomicU64::new(0));
    let dec_modes: Arc<Mutex<HashMap<u16, bool>>> = Arc::new(Mutex::new(HashMap::new()));

    // Busy/waiting state observation (plan doc Phase 3): the poller samples the
    // PTY's foreground process group and emits chatoss://terminal-state/<id> on
    // change; terminal_state reads the cache. state_stop is set on kill/exit.
    let state_stop = Arc::new(AtomicBool::new(false));
    let state_cache: Arc<Mutex<Option<TerminalState>>> = Arc::new(Mutex::new(None));
    let cpu_prev: Arc<Mutex<Option<(i32, u64)>>> = Arc::new(Mutex::new(None));
    #[cfg(unix)]
    let master_fd = pair.master.as_raw_fd().unwrap_or(-1);

    // Blocking reader loop on its own thread. Emits base64 chunks (and appends
    // each to the persisted log AFTER the emit, so a busy db can never stall
    // live output); on EOF it waits for the child's exit status, records it,
    // emits the exit event with the code, and removes itself from the registry.
    // It also stamps last_output_ms, the card-5 counters, and feeds the DECSET
    // sniffer — all cheap, per-chunk, O(n) in the chunk only, so the hot path
    // stays a single pass over bytes we already hold.
    let thread_id = id.clone();
    let thread_app = app.clone();
    let thread_bracketed = bracketed_paste.clone();
    let thread_last_output = last_output_ms.clone();
    let thread_state_stop = state_stop.clone();
    let thread_chunks = chunks.clone();
    let thread_bytes = bytes.clone();
    let thread_dec_modes = dec_modes.clone();
    thread::spawn(move || {
        let mut reader = reader;
        let mut buf = [0u8; 8192];
        let mut sniffer = ModeSniffer::new();
        loop {
            match reader.read(&mut buf) {
                Ok(0) => break,
                Ok(n) => {
                    sniffer.feed(&buf[..n], &thread_bracketed, &thread_dec_modes);
                    thread_last_output.store(now_ms(), Ordering::Relaxed);
                    thread_chunks.fetch_add(1, Ordering::Relaxed);
                    thread_bytes.fetch_add(n as u64, Ordering::Relaxed);
                    let encoded = base64::engine::general_purpose::STANDARD.encode(&buf[..n]);
                    if thread_app
                        .emit(&format!("chatoss://terminal-data/{thread_id}"), encoded.clone())
                        .is_err()
                    {
                        break;
                    }
                    persist_output(&thread_app, &thread_id, &encoded);
                }
                Err(_) => break,
            }
        }
        // The master hit EOF — the child is done (or was killed). Wait for its
        // real exit status so we can report the code. try_wait first so a killed
        // child doesn't block forever; fall back to a bounded wait.
        thread_state_stop.store(true, Ordering::Relaxed);
        let exit_code = wait_for_exit(&thread_app, &thread_id);
        persist_session_exit(&thread_app, &thread_id, exit_code);
        let _ = thread_app.emit(&format!("chatoss://terminal-exit/{thread_id}"), exit_code);
        if let Some(registry) = thread_app.try_state::<AppPtyRegistry>() {
            registry.0.lock().unwrap().remove(&thread_id);
        }
    });

    // The state poller (unix only — Windows has no tcgetpgrp).
    #[cfg(unix)]
    spawn_state_poller(
        app.clone(),
        id.clone(),
        master_fd,
        state_stop.clone(),
        state_cache.clone(),
        cpu_prev.clone(),
    );
    // 🔴 No poller off unix — but say so ONCE instead of staying silent. An app
    // that only subscribes to onStateChange (never calling isWaitingForInput)
    // would otherwise wait forever for a transition that can never arrive and
    // have no way to learn the difference; a single `{ support: 'unsupported' }`
    // event tells it to fall back to its own heuristic immediately.
    #[cfg(not(unix))]
    {
        let unsupported = TerminalState::unsupported();
        *state_cache.lock().unwrap() = Some(unsupported.clone());
        let _ = app.emit(&format!("chatoss://terminal-state/{id}"), &unsupported);
    }

    state.0.lock().unwrap().insert(
        id.clone(),
        AppPtyHandle {
            writer: Arc::new(Mutex::new(writer)),
            master: pair.master,
            child,
            bracketed_paste,
            last_output_ms,
            last_write_ms,
            #[cfg(unix)]
            master_fd,
            state_stop,
            state_cache,
            cpu_prev,
            keep_on_quit: req.keep_on_quit,
            chunks,
            bytes,
            render_stats: Arc::new(Mutex::new(RenderStats::default())),
            dec_modes,
        },
    );
    Ok(id)
}

/// Best-effort wait for a child's exit code. Polls try_wait (non-blocking) for a
/// short grace period so a naturally-exiting command reports its real code; if it
/// doesn't settle (killed by signal, or the handle was already dropped by
/// terminal_kill), reports null rather than blocking the reader thread forever.
fn wait_for_exit(app: &AppHandle, id: &str) -> Option<i32> {
    // The child handle lives in the registry; grab it out temporarily to poll.
    let child_opt = app
        .try_state::<AppPtyRegistry>()
        .and_then(|reg| reg.0.lock().unwrap().get_mut(id).map(|h| h.child.try_wait()));
    if let Some(Ok(Some(status))) = child_opt {
        return Some(status.exit_code() as i32);
    }
    // Didn't settle immediately — give it a brief window to exit on its own.
    for _ in 0..50 {
        thread::sleep(Duration::from_millis(20));
        let child_opt = app
            .try_state::<AppPtyRegistry>()
            .and_then(|reg| reg.0.lock().unwrap().get_mut(id).map(|h| h.child.try_wait()));
        if let Some(Ok(Some(status))) = child_opt {
            return Some(status.exit_code() as i32);
        }
    }
    None
}

/// The PtyRegistry twin of wait_for_exit — same bounded poll, used by the
/// pty_spawn reader thread so a persisted session records its real exit code.
fn wait_for_pty_exit(app: &AppHandle, id: &str) -> Option<i32> {
    let child_opt = app
        .try_state::<PtyRegistry>()
        .and_then(|reg| reg.0.lock().unwrap().get_mut(id).map(|h| h.child.try_wait()));
    if let Some(Ok(Some(status))) = child_opt {
        return Some(status.exit_code() as i32);
    }
    for _ in 0..50 {
        thread::sleep(Duration::from_millis(20));
        let child_opt = app
            .try_state::<PtyRegistry>()
            .and_then(|reg| reg.0.lock().unwrap().get_mut(id).map(|h| h.child.try_wait()));
        if let Some(Ok(Some(status))) = child_opt {
            return Some(status.exit_code() as i32);
        }
    }
    None
}

/// Write data to a session's stdin (the PTY master). Raw and immediate — exactly
/// as before; terminal_key/terminal_paste are the read-boundary-aware variants.
#[tauri::command]
pub fn terminal_write(
    app: AppHandle,
    state: State<AppPtyRegistry>,
    id: String,
    data: String,
) -> Result<(), String> {
    // Clone the Arcs and DROP the registry lock before writing: a PTY write can
    // block when the child's input buffer is full, and holding the registry lock
    // through that would stall every other session's commands too.
    let (writer, last_write_ms) = {
        let map = state.0.lock().unwrap();
        let handle = map.get(&id).ok_or("no such terminal session")?;
        (handle.writer.clone(), handle.last_write_ms.clone())
    };
    write_isolated(&writer, data.as_bytes(), &last_write_ms)?;
    // Stamp activity on the persisted row (throttled inside the db helper).
    if let Some(db_state) = app.try_state::<DbState>() {
        let _ = db::with_db_sync(&db_state.0, &app, |conn| {
            db::terminal_session_touch(conn, &id, wall_clock_ms(), 5_000)
        });
    }
    Ok(())
}

// ── Input fidelity: semantic keys + bracketed paste ──────────────────────────
// THE BUG THESE FIX: an app that does write(text) then write("\r") lands both in
// ONE read() by the child. An Ink-based TUI (Claude Code, Codex) treats a large
// single read as a PASTE, so the \r inside it becomes a literal newline in the
// input box instead of an Enter keypress — the submitted task then sits there,
// unsubmitted, indefinitely. An app cannot fix this from outside: it can neither
// force a read boundary nor see whether the child enabled bracketed paste. Both
// facts live here, so the fix lives here.

/// The pieces of a session an input write needs, cloned out so the registry lock
/// isn't held while we wait or write.
struct SessionInput {
    writer: Arc<Mutex<Box<dyn Write + Send>>>,
    bracketed_paste: Arc<AtomicBool>,
    last_output_ms: Arc<AtomicU64>,
    last_write_ms: Arc<AtomicU64>,
}

fn session_input(app: &AppHandle, id: &str) -> Result<SessionInput, String> {
    let registry = app
        .try_state::<AppPtyRegistry>()
        .ok_or("terminal registry unavailable")?;
    let map = registry.0.lock().unwrap();
    let handle = map.get(id).ok_or("no such terminal session")?;
    Ok(SessionInput {
        writer: handle.writer.clone(),
        bracketed_paste: handle.bracketed_paste.clone(),
        last_output_ms: handle.last_output_ms.clone(),
        last_write_ms: handle.last_write_ms.clone(),
    })
}

/// One write, flushed, with the timestamp stamped after it lands. Every path into
/// a session's stdin goes through here so last_write_ms is never stale.
///
/// 🔴 The writer-mutex wait is BOUNDED (1s). Every key/paste/write shares this
/// mutex, and one command parking on it forever (a full tty input queue with a
/// child that stopped reading, a stuck blocking worker) otherwise cascades:
/// every later write to that session queues on the same mutex, and a SYNC
/// command queued on it (terminal_write, from the xterm device-query answer
/// loop) would block its dispatch thread indefinitely. A bounded wait turns
/// that into a reportable error per write instead. The write itself (write_all
/// to the PTY master) is the caller's deadline to bound — see terminal_paste.
const WRITE_MUTEX_TIMEOUT_MS: u64 = 1_000;

fn write_isolated(
    writer: &Arc<Mutex<Box<dyn Write + Send>>>,
    bytes: &[u8],
    last_write_ms: &AtomicU64,
) -> Result<(), String> {
    let mut w = {
        let start = Instant::now();
        loop {
            match writer.try_lock() {
                Ok(w) => break w,
                Err(std::sync::TryLockError::Poisoned(_)) => {
                    return Err("terminal writer poisoned".to_string());
                }
                Err(std::sync::TryLockError::WouldBlock) => {
                    if start.elapsed() >= Duration::from_millis(WRITE_MUTEX_TIMEOUT_MS) {
                        return Err("terminal write timed out: another input write is still in flight and did not finish within 1s".to_string());
                    }
                    thread::sleep(Duration::from_millis(5));
                }
            }
        }
    };
    w.write_all(bytes).map_err(|e| format!("write failed: {e}"))?;
    w.flush().map_err(|e| format!("flush failed: {e}"))?;
    last_write_ms.store(now_ms(), Ordering::Relaxed);
    Ok(())
}

// Read-boundary separation. To make the child read our bytes as their OWN read()
// we wait for evidence it has consumed the previous ones: a TUI re-renders when
// it accepts input, so once its output has been QUIET for a moment it is back
// blocked in read() with an empty buffer.
//
// The thresholds matter and are not arbitrary:
//  • QUIET_MS is deliberately SHORT. A working coding agent draws a spinner every
//    ~100ms, so "quiet for 500ms" would never arrive and every key would pay the
//    full timeout; a 45ms gap still appears between spinner frames.
//  • MIN_GAP_MS is measured from OUR last write, so two back-to-back key() calls
//    (arrow, arrow) are still two reads even when the child emits nothing at all.
//  • MAX_WAIT_MS bounds the whole thing: a permanently chatty child delays the key
//    but never blocks it. Sending late beats not sending.
const QUIET_MS: u64 = 45;
const MIN_GAP_MS: u64 = 20;
const MAX_WAIT_MS: u64 = 600;

fn settle_for_isolated_read(last_output_ms: &AtomicU64, last_write_ms: &AtomicU64) {
    let start = now_ms();
    // Floor: a real gap after our own previous write.
    let since_write = now_ms().saturating_sub(last_write_ms.load(Ordering::Relaxed));
    if since_write < MIN_GAP_MS {
        thread::sleep(Duration::from_millis(MIN_GAP_MS - since_write));
    }
    // Then wait for the child to stop rendering.
    while now_ms().saturating_sub(last_output_ms.load(Ordering::Relaxed)) < QUIET_MS {
        if now_ms().saturating_sub(start) >= MAX_WAIT_MS {
            break;
        }
        thread::sleep(Duration::from_millis(10));
    }
}

/// Semantic key name → the bytes a real terminal sends for that key. Having this
/// in the host retires the escape-string plumbing every orchestrator app writes
/// by hand (a model emits the TEXT "\x1b[A", which the app then has to unescape).
/// Separators are normalised, so 'ctrl+c', 'ctrl-c' and 'ctrl_c' are one key.
fn key_bytes(name: &str) -> Option<&'static [u8]> {
    // '+', '_' and ' ' all mean "modifier separator", and runs of them collapse,
    // so 'ctrl+c', 'ctrl-c', 'ctrl_c' and 'Ctrl + C' are all the same key.
    let lowered = name.trim().to_ascii_lowercase().replace(['+', '_', ' '], "-");
    let mut n = String::with_capacity(lowered.len());
    for ch in lowered.chars() {
        if ch == '-' && n.ends_with('-') {
            continue;
        }
        n.push(ch);
    }
    Some(match n.trim_matches('-') {
        // CR, not LF: that is what the Return key puts on the wire. A raw-mode
        // TUI reads it as Enter, and a canonical reader gets \n via ICRNL.
        "enter" | "return" | "cr" => &b"\r"[..],
        "up" | "arrowup" => &b"\x1b[A"[..],
        "down" | "arrowdown" => &b"\x1b[B"[..],
        "right" | "arrowright" => &b"\x1b[C"[..],
        "left" | "arrowleft" => &b"\x1b[D"[..],
        "escape" | "esc" => &b"\x1b"[..],
        "tab" => &b"\t"[..],
        "shift-tab" | "backtab" => &b"\x1b[Z"[..],
        "backspace" => &b"\x7f"[..],
        "delete" | "del" => &b"\x1b[3~"[..],
        "home" => &b"\x1b[H"[..],
        "end" => &b"\x1b[F"[..],
        "pageup" | "pgup" => &b"\x1b[5~"[..],
        "pagedown" | "pgdn" => &b"\x1b[6~"[..],
        "space" => &b" "[..],
        "ctrl-c" => &b"\x03"[..],
        "ctrl-d" => &b"\x04"[..],
        "ctrl-u" => &b"\x15"[..],
        _ => return None,
    })
}

/// Build the bytes terminal_paste writes. When bracketing, any paste markers the
/// text itself contains are STRIPPED: an embedded ESC[201~ would end the paste
/// early and everything after it would be executed as keystrokes — a
/// prompt-injection route into the agent's input. Without brackets there is
/// nothing to escape from, so that branch passes the text through untouched,
/// keeping write()'s contract.
fn paste_payload(text: &str, bracketed: bool) -> Vec<u8> {
    if !bracketed {
        return text.as_bytes().to_vec();
    }
    let cleaned = text.replace("\x1b[201~", "").replace("\x1b[200~", "");
    let mut p = Vec::with_capacity(cleaned.len() + 12);
    p.extend_from_slice(b"\x1b[200~");
    p.extend_from_slice(cleaned.as_bytes());
    p.extend_from_slice(b"\x1b[201~");
    p
}

/// Send ONE semantic keypress, guaranteed to reach the child as its own read()
/// rather than folded into whatever was written before it. Async + spawn_blocking
/// because it waits (up to MAX_WAIT_MS) for the read boundary, which must never
/// happen on the async runtime.
///
/// 🔴 The blocking work is DEADLINED (8s). This exact command is the one that
/// hung live (2026-09-01): the spawn's paste await never resolved in the
/// packaged app while the sync answer path kept working, and the turn — plus
/// Stop — was inert for 20 minutes because nothing raced the invoke. With the
/// deadline the command returns an error instead, the JS-side raceTimeout
/// surfaces it as a spawn failure, and a wedged write can at WORST cost one
/// parked blocking thread (it completes or dies with the PTY later).
const INPUT_COMMAND_TIMEOUT: Duration = Duration::from_secs(8);

#[tauri::command]
pub async fn terminal_key(app: AppHandle, id: String, key: String) -> Result<(), String> {
    let bytes = key_bytes(&key).ok_or_else(|| format!("unknown key name: {key}"))?;
    let input = session_input(&app, &id)?;
    let work = tauri::async_runtime::spawn_blocking(move || {
        settle_for_isolated_read(&input.last_output_ms, &input.last_write_ms);
        write_isolated(&input.writer, bytes, &input.last_write_ms)
    });
    tokio::time::timeout(INPUT_COMMAND_TIMEOUT, work)
        .await
        .map_err(|_| format!("terminal_key timed out after {}s — the CLI is not reading its terminal input", INPUT_COMMAND_TIMEOUT.as_secs()))?
        .map_err(|e| format!("terminal_key task failed: {e}"))?
}

/// Paste text as CONTENT, not keystrokes. Wraps the payload in ESC[200~ …
/// ESC[201~ only when the child has bracketed-paste mode on, and reports which
/// it did (true = bracketed) so an app can log/branch. Inside brackets the child
/// treats newlines as literal text, so a multi-line prompt arrives whole instead
/// of being submitted line by line — and a following key('enter') is unambiguous
/// because ESC[201~ has already closed the paste.
#[tauri::command]
pub async fn terminal_paste(app: AppHandle, id: String, text: String) -> Result<bool, String> {
    let input = session_input(&app, &id)?;
    let work = tauri::async_runtime::spawn_blocking(move || {
        let bracketed = input.bracketed_paste.load(Ordering::Relaxed);
        let payload = paste_payload(&text, bracketed);
        settle_for_isolated_read(&input.last_output_ms, &input.last_write_ms);
        write_isolated(&input.writer, &payload, &input.last_write_ms)?;
        Ok(bracketed)
    });
    // 🔴 DEADLINED for the same reason as terminal_key — this is the exact
    // command whose unresolved invoke hung the live Launch turn (see
    // INPUT_COMMAND_TIMEOUT's note). The JS side races its own (longer) deadline
    // on top, so even a fully wedged async layer can no longer park a spawn.
    tokio::time::timeout(INPUT_COMMAND_TIMEOUT, work)
        .await
        .map_err(|_| format!("terminal_paste timed out after {}s — the CLI is not reading its terminal input", INPUT_COMMAND_TIMEOUT.as_secs()))?
        .map_err(|e| format!("terminal_paste task failed: {e}"))?
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TerminalModes {
    /// The child has bracketed-paste mode (DECSET ?2004) enabled.
    bracketed_paste: bool,
}

/// The child's currently-observed terminal modes. Mostly a window into what
/// paste() will do — useful when driving an unfamiliar CLI.
#[tauri::command]
pub fn terminal_modes(state: State<AppPtyRegistry>, id: String) -> Result<TerminalModes, String> {
    let map = state.0.lock().unwrap();
    let handle = map.get(&id).ok_or("no such terminal session")?;
    Ok(TerminalModes {
        bracketed_paste: handle.bracketed_paste.load(Ordering::Relaxed),
    })
}

/// Resize a session's PTY.
#[tauri::command]
pub fn terminal_resize(
    state: State<AppPtyRegistry>,
    id: String,
    cols: u16,
    rows: u16,
) -> Result<(), String> {
    let map = state.0.lock().unwrap();
    let handle = map.get(&id).ok_or("no such terminal session")?;
    handle
        .master
        .resize(PtySize {
            rows: rows.max(1),
            cols: cols.max(1),
            pixel_width: 0,
            pixel_height: 0,
        })
        .map_err(|e| format!("resize failed: {e}"))?;
    Ok(())
}

/// Kill a session and clean up. Dropping the handle drops the writer + master so
/// the reader thread hits EOF, emits the exit event, and removes itself.
/// 🔴 Kills the whole DESCENDANT TREE, not just the direct child: `chatoss launch
/// <cli>` execs the CLI as a grandchild, and a direct-child-only kill orphaned
/// real OpenCode sessions for hours (see kill_child_tree's note).
/// `reason` is the card-5 kill attribution: the frontend passes WHO is killing
/// the session and why (e.g. the reaper, close_terminal_agent, a merge).
#[tauri::command]
pub fn terminal_kill(
    app: AppHandle,
    state: State<AppPtyRegistry>,
    id: String,
    reason: Option<String>,
) -> Result<(), String> {
    // Own statement so the registry guard drops before the kill + db record
    // (edition-2021 `if let` temporaries outlive the body — see pty_kill).
    let removed = state.0.lock().unwrap().remove(&id);
    if let Some(mut handle) = removed {
        handle.state_stop.store(true, Ordering::Relaxed);
        kill_child_tree(&mut handle.child);
        record_kill(&app, &id, reason.as_deref().unwrap_or("killed"), "terminal_kill");
    }
    Ok(())
}

/// Kill every live app PTY session — called on app quit alongside pty::kill_all
/// so no spawned CLIs (codex, claude, dev servers, …) are orphaned. Sessions
/// spawned by apps with the `background` capability (keep_on_quit) are SKIPPED:
/// the user approved "runs while its window is closed" at install, so those
/// agents keep running and the app re-attaches on next launch via the persisted
/// sessions list. 🔴 Tree kill (kill_child_tree) for the rest — a plain
/// child.kill() left the CLIs under `chatoss launch` alive across quits.
pub fn kill_all_app_ptys(app: &AppHandle, registry: &AppPtyRegistry) {
    // Partition under the lock — kept (keep_on_quit) handles go straight back
    // into the map — then kill + record with the lock RELEASED, for the same
    // reason as kill_all: record_kill waits on the db mutex, and the quit path
    // must not pin the registry while it does. Lock order registry → db only.
    let doomed: Vec<(String, AppPtyHandle)> = {
        let mut map = registry.0.lock().unwrap();
        let (keep, doomed): (Vec<_>, Vec<_>) = map.drain().partition(|(_, h)| h.keep_on_quit);
        map.extend(keep);
        doomed
    };
    for (id, mut handle) in doomed {
        handle.state_stop.store(true, Ordering::Relaxed);
        kill_child_tree(&mut handle.child);
        record_kill(app, &id, "app quit", "kill_all_app_ptys");
    }
}

// ── Persistent terminal sessions (survive window close + app restart) ───────
// Every spawned session (pty_spawn's login shell AND terminal_spawn's app
// command) records metadata + output history in SQLite (db.rs
// terminal_sessions / terminal_output). Window close no longer kills PTYs
// (main.rs), so a session keeps running while the app process lives; a full
// restart leaves the history behind for list/attach. `live` is derived from the
// in-memory registries — never stored.

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TerminalSessionMeta {
    id: String,
    command: String,
    cwd: Option<String>,
    app_id: Option<String>,
    /// "shell" (pty_spawn login shell) or "command" (terminal_spawn) — tells the
    /// frontend which event channel + write/resize/kill bridge to use on re-attach.
    kind: String,
    label: Option<String>,
    created_at: i64,
    last_active_at: i64,
    /// null = no exit recorded (still running, or interrupted by a previous
    /// run's teardown before the code could be written); -1 = killed/interrupted.
    exit_code: Option<i32>,
    /// True when the process is still alive in THIS run (in a registry).
    live: bool,
}

/// All persisted sessions, newest first, with live status merged in from the
/// registries. Includes sessions from previous runs (their history is in the
/// db) — that's the point: nothing is lost when the app restarts.
#[tauri::command]
pub fn list_terminal_sessions(
    app: AppHandle,
    state: State<DbState>,
) -> Result<Vec<TerminalSessionMeta>, String> {
    let rows = db::with_db_sync(&state.0, &app, |conn| db::terminal_session_list(conn))?;
    let live = live_session_ids(&app);
    Ok(rows
        .into_iter()
        .map(|r| TerminalSessionMeta {
            live: live.contains(&r.id),
            id: r.id,
            command: r.command,
            cwd: r.cwd,
            app_id: r.app_id,
            kind: r.kind,
            label: r.label,
            created_at: r.created_at,
            last_active_at: r.last_active_at,
            exit_code: r.exit_code,
        })
        .collect())
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AttachedTerminalSession {
    id: String,
    command: String,
    cwd: Option<String>,
    app_id: Option<String>,
    kind: String,
    label: Option<String>,
    created_at: i64,
    last_active_at: i64,
    exit_code: Option<i32>,
    /// True when the process is still alive in THIS run — the frontend then
    /// subscribes to the session's event channel for continued streaming.
    live: bool,
    /// base64 of the full output history. For live sessions this is everything
    /// emitted so far (the reader thread appends to the same log); for
    /// previous-run sessions it is the complete persisted history.
    output: String,
}

/// Re-attach to a session by id. Live sessions (still in a registry this run)
/// return their history so far with `live: true` — the frontend re-streams by
/// subscribing to the session's event channel. Previous-run sessions return the
/// persisted history with `live: false`.
#[tauri::command]
pub fn attach_terminal_session(
    app: AppHandle,
    state: State<DbState>,
    id: String,
) -> Result<AttachedTerminalSession, String> {
    let row = db::with_db_sync(&state.0, &app, |conn| db::terminal_session_get(conn, &id))?
        .ok_or_else(|| format!("no such terminal session: {id}"))?;
    // Output history is reassembled from the per-session disk file (Case 3).
    let blobs = db::blobs_dir(&app)?;
    let chunks =
        db::with_db_sync(&state.0, &app, |conn| db::terminal_output_get(conn, &blobs, &id))?;
    let live = live_session_ids(&app).contains(&id);
    Ok(AttachedTerminalSession {
        live,
        id: row.id,
        command: row.command,
        cwd: row.cwd,
        app_id: row.app_id,
        kind: row.kind,
        label: row.label,
        created_at: row.created_at,
        last_active_at: row.last_active_at,
        exit_code: row.exit_code,
        output: chunks.concat(),
    })
}

// ── Terminal session diagnostics (postmortem card 5) ────────────────────────
// The two-day hunt had no way to ask "what does the terminal think is
// happening?" — chunks, bytes, write-acks, painted rows, DEC modes, and WHO
// killed the session were all invisible. terminal_session_stats answers that
// question for any session id, live or dead, from the registries + the db.

/// Kill attribution as reported by terminal_session_stats.
#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct KillAttribution {
    pub reason: String,
    pub caller: Option<String>,
    pub at_ms: i64,
}

/// Everything the host + webview know about one session's health.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TerminalSessionStats {
    pub id: String,
    /// True when the process is still alive in THIS run (in a registry).
    pub live: bool,
    /// "shell" (pty_spawn login shell) or "command" (terminal_spawn).
    pub kind: String,
    /// Chunks the reader thread has emitted (host counter).
    pub chunks_received: u64,
    /// Total bytes the reader thread has emitted (host counter).
    pub total_bytes: u64,
    /// Age of the most recent output chunk in ms (None = never produced
    /// output, or the session is gone).
    pub last_chunk_age_ms: Option<u64>,
    /// xterm write callbacks issued but not yet fired (webview-reported).
    pub write_acks_pending: i64,
    /// Rows the renderer has actually painted (webview-reported).
    pub painted_rows: i64,
    /// Rows the terminal's buffer holds (webview-reported).
    pub buffer_rows: i64,
    /// now_ms() of the most recent webview stats report (0 = never reported).
    pub render_stats_age_ms: u64,
    /// DEC private modes currently ON, as observed on the child's output
    /// (e.g. 1049 = alternate screen, 2004 = bracketed paste, 2026 =
    /// synchronized output).
    pub active_dec_modes: Vec<u16>,
    /// WHO killed the session, WHY, and when (None = never killed by the app).
    pub kill: Option<KillAttribution>,
    pub exit_code: Option<i32>,
}

/// Read one session's counters out of either registry without holding the
/// registry lock while touching the db.
fn read_live_stats(app: &AppHandle, id: &str) -> Option<(u64, u64, Option<u64>, RenderStats, Vec<u16>)> {
    if let Some(reg) = app.try_state::<PtyRegistry>() {
        if let Some(handle) = reg.0.lock().unwrap().get(id) {
            let chunks = handle.chunks.load(Ordering::Relaxed);
            let bytes = handle.bytes.load(Ordering::Relaxed);
            let last_chunk_age_ms = if chunks > 0 {
                Some(now_ms().saturating_sub(handle.last_output_ms.load(Ordering::Relaxed)))
            } else {
                None
            };
            let render = handle.render_stats.lock().unwrap().clone();
            let mut modes: Vec<u16> = handle
                .dec_modes
                .lock()
                .unwrap()
                .iter()
                .filter(|(_, on)| **on)
                .map(|(mode, _)| *mode)
                .collect();
            modes.sort_unstable();
            return Some((chunks, bytes, last_chunk_age_ms, render, modes));
        }
    }
    if let Some(reg) = app.try_state::<AppPtyRegistry>() {
        if let Some(handle) = reg.0.lock().unwrap().get(id) {
            let chunks = handle.chunks.load(Ordering::Relaxed);
            let bytes = handle.bytes.load(Ordering::Relaxed);
            let last_chunk_age_ms = if chunks > 0 {
                Some(now_ms().saturating_sub(handle.last_output_ms.load(Ordering::Relaxed)))
            } else {
                None
            };
            let render = handle.render_stats.lock().unwrap().clone();
            let mut modes: Vec<u16> = handle
                .dec_modes
                .lock()
                .unwrap()
                .iter()
                .filter(|(_, on)| **on)
                .map(|(mode, _)| *mode)
                .collect();
            modes.sort_unstable();
            return Some((chunks, bytes, last_chunk_age_ms, render, modes));
        }
    }
    None
}

/// Full diagnostics for one session id: host counters, webview-reported render
/// stats, active DEC modes, and kill attribution. Works for live sessions
/// (either registry) and for dead ones (db metadata + kill attribution only).
#[tauri::command]
pub fn terminal_session_stats(
    app: AppHandle,
    state: State<DbState>,
    id: String,
) -> Result<TerminalSessionStats, String> {
    let row = db::with_db_sync(&state.0, &app, |conn| db::terminal_session_get(conn, &id))?
        .ok_or_else(|| format!("no such terminal session: {id}"))?;
    let kill = db::with_db_sync(&state.0, &app, |conn| db::terminal_kill_get(conn, &id))?
        .map(|k| KillAttribution {
            reason: k.reason,
            caller: k.caller,
            at_ms: k.at_ms,
        });
    let live = live_session_ids(&app).contains(&id);
    let (chunks, bytes, last_chunk_age_ms, render, modes) = read_live_stats(&app, &id)
        .unwrap_or((0, 0, None, RenderStats::default(), Vec::new()));
    Ok(TerminalSessionStats {
        id,
        live,
        kind: row.kind,
        chunks_received: chunks,
        total_bytes: bytes,
        last_chunk_age_ms,
        write_acks_pending: render.pending_write_acks,
        painted_rows: render.painted_rows,
        buffer_rows: render.buffer_rows,
        render_stats_age_ms: if render.reported_at_ms == 0 {
            0
        } else {
            now_ms().saturating_sub(render.reported_at_ms)
        },
        active_dec_modes: modes,
        kill,
        exit_code: row.exit_code,
    })
}

/// The webview's half of the stats: only it owns the xterm, so only it knows
/// how many rows actually painted and how many write callbacks are pending.
/// Called (throttled) by the terminal card's ticker; merged into
/// terminal_session_stats above.
#[tauri::command]
pub fn terminal_report_stats(
    app: AppHandle,
    id: String,
    painted_rows: i64,
    buffer_rows: i64,
    pending_write_acks: i64,
) -> Result<(), String> {
    let stats = RenderStats {
        painted_rows,
        buffer_rows,
        pending_write_acks,
        reported_at_ms: now_ms(),
    };
    if let Some(reg) = app.try_state::<PtyRegistry>() {
        if let Some(handle) = reg.0.lock().unwrap().get(&id) {
            *handle.render_stats.lock().unwrap() = stats;
            return Ok(());
        }
    }
    if let Some(reg) = app.try_state::<AppPtyRegistry>() {
        if let Some(handle) = reg.0.lock().unwrap().get(&id) {
            *handle.render_stats.lock().unwrap() = stats;
            return Ok(());
        }
    }
    // A report for a session that just exited is not an error — the reader
    // thread removes the handle on EOF, and the webview's last report can race
    // it. Silently drop it.
    Ok(())
}

/// Explicit cleanup: kill the live process (either registry) if it's still
/// running in this run, and delete the persisted metadata + output log.
/// `reason` is the card-5 kill attribution (who asked for the cleanup and why).
#[tauri::command]
pub fn kill_terminal_session(
    app: AppHandle,
    state: State<DbState>,
    id: String,
    reason: Option<String>,
) -> Result<(), String> {
    let mut killed = false;
    if let Some(reg) = app.try_state::<PtyRegistry>() {
        if let Some(mut handle) = reg.0.lock().unwrap().remove(&id) {
            kill_child_tree(&mut handle.child);
            killed = true;
        }
    }
    if let Some(reg) = app.try_state::<AppPtyRegistry>() {
        if let Some(mut handle) = reg.0.lock().unwrap().remove(&id) {
            kill_child_tree(&mut handle.child);
            killed = true;
        }
    }
    if killed {
        record_kill(&app, &id, reason.as_deref().unwrap_or("session deleted"), "kill_terminal_session");
    }
    let blobs = db::blobs_dir(&app)?;
    db::with_db_sync(&state.0, &app, |conn| db::terminal_session_delete(conn, &blobs, &id))
}

/// Startup hook (called from main.rs setup): mark sessions whose exit was never
/// recorded — killed by the previous run's teardown or a crash — as interrupted
/// (-1), so the history is honest. Safe at startup only: the registries are
/// empty then, so no live session can be mis-marked. RC-9: also reaps dead
/// sessions past the retention window and caps the total session count.
pub fn reconcile_terminal_sessions(app: &AppHandle) {
    if let Some(db_state) = app.try_state::<DbState>() {
        let now_ms = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_millis() as i64)
            .unwrap_or(0);
        // The reaper deletes reaped sessions' disk files too (Case 3).
        let blobs = match db::blobs_dir(app) {
            Ok(b) => b,
            Err(_) => return,
        };
        let _ = db::with_db_sync(&db_state.0, app, |conn| {
            db::terminal_sessions_mark_interrupted(conn)?;
            db::terminal_sessions_reap(conn, &blobs, now_ms)
        });
    }
}

// ── Agent command execution ──────────────────────────────────────────────────
// run_command for the Code agent: runs a one-shot command in the project root,
// captures its combined output for the tool result, ENFORCES A TIMEOUT (kills the
// command if it overruns, so a stray `npm run dev` can't hang the turn), supports
// CANCELLATION (agent_kill, tied to the turn's abort, kills the child promptly so
// Stop doesn't leave a slow build running to the timeout), and — when given a
// terminal session id — echoes the command and its output into that visible
// terminal so the user watches it happen. Distinct from the interactive pty_* shell:
// this is a captured, bounded run.

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentExecReq {
    command: String,
    cwd: Option<String>,
    echo_to_pty_id: Option<String>,
    timeout_ms: Option<u64>,
    // Cancellation token (minted by JS). Pass the same id to agent_kill to cancel.
    exec_id: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentExecResult {
    output: String,
    exit_code: i32,
    timed_out: bool,
    cancelled: bool,
}

#[tauri::command]
pub async fn agent_exec(app: AppHandle, req: AgentExecReq) -> Result<AgentExecResult, String> {
    // Clone the registry handle (Arc) out of managed state so the blocking worker
    // can register/clear this run's cancellation token.
    let registry = app.state::<AgentExecRegistry>().inner().clone();
    tauri::async_runtime::spawn_blocking(move || run_agent_exec(app, registry, req))
        .await
        .map_err(|e| format!("agent_exec task failed: {e}"))?
}

// Request cancellation of an in-flight agent_exec by its (JS-supplied) exec id.
// `or_insert` so a kill that races AHEAD of the run's own registration still lands:
// run_agent_exec then reuses the same already-set flag and bails immediately.
#[tauri::command]
pub fn agent_kill(state: State<AgentExecRegistry>, exec_id: String) {
    state
        .0
        .lock()
        .unwrap()
        .entry(exec_id)
        .or_insert_with(|| Arc::new(AtomicBool::new(false)))
        .store(true, Ordering::Relaxed);
}

fn emit_to_terminal(app: &AppHandle, echo_id: &Option<String>, bytes: &[u8]) {
    if let Some(id) = echo_id {
        let encoded = base64::engine::general_purpose::STANDARD.encode(bytes);
        let _ = app.emit(&format!("pty://output/{id}"), encoded.clone());
        // The agent's echoed command/output is part of that session's visible
        // history — persist it too (after the emit, so live output never waits
        // on the db), so a re-attach after restart shows it.
        persist_output(app, id, &encoded);
    }
}

// ── Process-group spawn + group kill (Unix) ──────────────────────────────────
// Spawns the agent's command shell in its own session (setsid) so the shell and
// every pipeline child it forks share one process group id (== the shell's pid).
// kill_group then sends a signal to the NEGATIVE pid — the whole group — so a
// Stop/timeout reaches `gh`/`tail`/`cargo` etc., not just the shell, closing the
// captured stdout pipe and letting the reader thread hit EOF. Without this, the
// reader's join() blocks forever on orphaned pipeline children and agent_exec
// never resolves after a Stop (the "can't click Stop" bug).
#[cfg(unix)]
fn spawn_in_group(command: &mut Command) {
    use std::os::unix::process::CommandExt;
    unsafe {
        command.pre_exec(|| {
            // new session + process group; libc is transitively available
            if libc::setsid() < 0 {
                return Err(std::io::Error::last_os_error());
            }
            Ok(())
        });
    }
}

// Kill an entire process group (negative pid). No-op if the child already exited.
#[cfg(unix)]
fn kill_group(child: &std::process::Child) {
    let pid = child.id() as i32;
    // SIGTERM first for a graceful shutdown, then SIGKILL if it lingers.
    unsafe {
        let _ = libc::kill(-pid, libc::SIGTERM);
    }
}

// Hard-kill a process group (SIGKILL) — the fallback after SIGTERM didn't end it.
#[cfg(unix)]
fn kill_group_hard(child: &std::process::Child) {
    let pid = child.id() as i32;
    unsafe {
        let _ = libc::kill(-pid, libc::SIGKILL);
    }
}

// ── Descendant-tree kill for PTY sessions (the orphaned-CLI fix) ────────────
// 🔴 THE BUG THIS FIXES (confirmed live, 2026-09-01): `chatoss launch opencode`
// execs the CLI as a GRANDCHILD of the app. `Child::kill()` on the direct child
// (the `chatoss` wrapper) left OpenCode alive: reparented to launchd, detached
// from any reachable UI, holding its worktree — pairs survived for hours
// (observed: a 7-hour-old `chatoss launch` + `opencode` pair with stdin on
// /dev/null). agent_exec cannot hit this because its shells are setsid'd group
// leaders (kill(-pid) reaches the whole pipeline); a PTY child CANNOT be made a
// group leader — portable-pty's CommandBuilder exposes no pre_exec hook, and
// the observed orphans proved the PTY children stay in the APP's process group,
// so kill(-pid) would target nothing. The portable equivalent is a
// parent-pid walk: enumerate every process once, collect the child's
// descendants, and SIGKILL deepest-first so nobody is reparented mid-kill.
//
// Best-effort by design (same posture as find_process_in_group): a process
// that exits mid-walk drops out of the next enumeration, and a pid that is
// reused between the snapshot and the kill is not a risk here — the snapshot is
// taken and the kills land within the same instant, and the direct child is
// killed last with the portable-pty handle.

/// One (pid, ppid) edge of the current process table.
#[cfg(target_os = "macos")]
fn snapshot_ppid_edges() -> Vec<(i32, i32)> {
    const PROC_ALL_PIDS: u32 = 1;
    let mut size = unsafe { libc::proc_listpids(PROC_ALL_PIDS, 0, std::ptr::null_mut(), 0) };
    if size <= 0 {
        return Vec::new();
    }
    let mut pids: Vec<i32> = vec![0; (size as usize) / std::mem::size_of::<i32>() + 8];
    size = unsafe { libc::proc_listpids(PROC_ALL_PIDS, 0, pids.as_mut_ptr() as *mut _, (pids.len() * 4) as i32) };
    if size <= 0 {
        return Vec::new();
    }
    let count = (size as usize) / std::mem::size_of::<i32>();
    let mut edges: Vec<(i32, i32)> = Vec::new();
    for &pid in pids.iter().take(count) {
        if pid <= 0 {
            continue;
        }
        let mut shortinfo: libc::proc_bsdshortinfo = unsafe { std::mem::zeroed() };
        let got = unsafe {
            libc::proc_pidinfo(
                pid,
                libc::PROC_PIDT_SHORTBSDINFO,
                0,
                &mut shortinfo as *mut _ as *mut _,
                std::mem::size_of::<libc::proc_bsdshortinfo>() as i32,
            )
        };
        if got > 0 {
            edges.push((pid, shortinfo.pbsi_ppid as i32));
        }
    }
    edges
}

/// Linux twin of snapshot_ppid_edges, via /proc/<pid>/stat (same parsing as
/// find_process_in_group's Linux branch: split at the LAST ')' so a comm with
/// parens/spaces cannot corrupt the field positions).
#[cfg(target_os = "linux")]
fn snapshot_ppid_edges() -> Vec<(i32, i32)> {
    let mut edges: Vec<(i32, i32)> = Vec::new();
    let Ok(entries) = std::fs::read_dir("/proc") else {
        return edges;
    };
    for entry in entries.flatten() {
        let Ok(pid) = entry.file_name().to_string_lossy().parse::<i32>() else {
            continue;
        };
        let Ok(stat) = std::fs::read_to_string(format!("/proc/{pid}/stat")) else {
            continue;
        };
        let Some(close) = stat.rfind(')') else {
            continue;
        };
        let after: Vec<&str> = stat[close + 2..].split_whitespace().collect();
        if after.len() < 2 {
            continue;
        }
        let ppid: i32 = after[1].parse().unwrap_or(0);
        edges.push((pid, ppid));
    }
    edges
}

/// SIGKILL every descendant of `root` (deepest level first), then the caller
/// finishes with the direct-child kill. Splitting the levels guarantees
/// children die before their parents, so no process survives long enough to be
/// reparented to launchd between kills.
#[cfg(unix)]
fn kill_descendants(root: i32) {
    let edges = snapshot_ppid_edges();
    if edges.is_empty() {
        return;
    }
    let mut level: Vec<i32> = vec![root];
    let mut seen: std::collections::HashSet<i32> = std::collections::HashSet::from([root]);
    let mut levels: Vec<Vec<i32>> = Vec::new();
    while !level.is_empty() {
        let mut next: Vec<i32> = Vec::new();
        for &(pid, ppid) in &edges {
            // `seen` guards against pid-reuse cycles in a malformed table.
            if level.contains(&ppid) && pid > 0 && seen.insert(pid) {
                next.push(pid);
            }
        }
        if !next.is_empty() {
            levels.push(next.clone());
        }
        level = next;
    }
    // Deepest first: a grandchild (e.g. OpenCode under `chatoss launch`) dies
    // before the wrapper that would otherwise orphan it.
    for l in levels.iter().rev() {
        for &pid in l {
            unsafe {
                let _ = libc::kill(pid, libc::SIGKILL);
            }
        }
    }
}

/// Kill a PTY session's child AND its whole descendant tree. Unix: the ppid
/// walk above, then the direct child. Windows: `taskkill /T /F` (the standard
/// tree kill; ConPTY children are not job objects, so there is no handle-based
/// equivalent here) with CREATE_NO_WINDOW so it never flashes a console.
fn kill_child_tree(child: &mut Box<dyn Child + Send + Sync>) {
    if let Some(pid) = child.process_id() {
        #[cfg(unix)]
        {
            kill_descendants(pid as i32);
        }
        #[cfg(target_os = "windows")]
        {
            let pid = pid.to_string();
            let mut cmd = Command::new("taskkill");
            cmd.args(["/PID", &pid, "/T", "/F"]);
            // CREATE_NO_WINDOW (0x08000000): taskkill.exe is a console binary.
            use std::os::windows::process::CommandExt;
            cmd.creation_flags(0x0800_0000);
            let _ = cmd.output();
        }
    }
    // The direct child last — after its descendants, so nothing is orphaned by
    // the parent dying first.
    let _ = child.kill();
}

// The user's interactive shell. On macOS/Linux, $SHELL holds the login shell
// (launchd sets it), defaulting to /bin/zsh. On Windows there's no $SHELL and
// no /bin/zsh — default to PowerShell (present on Win10+, preferred over
// cmd.exe for a modern terminal) with a cmd.exe fallback if PowerShell isn't
// found. The login-flag handling (below) is Unix-only: `-l` is invalid for both
// cmd.exe and PowerShell.
fn login_shell() -> String {
    if cfg!(target_os = "windows") {
        // PowerShell Core (pwsh) first if present, then Windows PowerShell.
        // Cached once per process, and the `where.exe` probe carries
        // CREATE_NO_WINDOW — otherwise every terminal spawn flashes up to two
        // console boxes just to find the shell.
        static SHELL: OnceLock<String> = OnceLock::new();
        return SHELL
            .get_or_init(|| {
                for candidate in ["pwsh.exe", "powershell.exe"] {
                    let mut probe = Command::new("where.exe");
                    probe.arg(candidate);
                    #[cfg(target_os = "windows")]
                    probe.creation_flags(0x0800_0000);
                    if let Ok(out) = probe.output() {
                        if out.status.success() {
                            let path = String::from_utf8_lossy(&out.stdout).lines().next().unwrap_or("").trim().to_string();
                            if !path.is_empty() {
                                return path;
                            }
                        }
                    }
                }
                "powershell.exe".to_string()
            })
            .clone();
    }
    std::env::var("SHELL")
        .ok()
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| "/bin/zsh".to_string())
}

// JAVA_HOME to inject when the environment has none. GUI apps inherit no
// JAVA_HOME and most users never export one (Android Studio manages its own
// JDK), so the agent's `./gradlew` runs died with "Unable to locate a Java
// Runtime" while the same build worked inside Android Studio. Fall back to the
// system default JDK, then Android Studio's bundled JetBrains Runtime. Probed
// once per process; a profile that DOES export JAVA_HOME simply overrides the
// injected value in the login shell. macOS uses `/usr/libexec/java_home`;
// Windows probes the common Program Files JDK + Android Studio install dirs.
fn fallback_java_home() -> Option<String> {
    static CACHE: OnceLock<Option<String>> = OnceLock::new();
    CACHE
        .get_or_init(|| {
            if std::env::var("JAVA_HOME").map(|v| !v.trim().is_empty()).unwrap_or(false) {
                return None; // real env already has one — nothing to inject
            }
            if cfg!(target_os = "windows") {
                // Common JDK install roots on Windows (Oracle + OpenJDK distros
                // land under Program Files\Java; Adoptium under \Eclipse Adoptium).
                let bases = [
                    r"C:\Program Files\Java",
                    r"C:\Program Files\Eclipse Adoptium",
                    r"C:\Program Files\Microsoft",
                ];
                for base in bases {
                    if let Ok(entries) = fs::read_dir(base) {
                        // Pick the highest-versioned jdk* subdir that has a bin/java.exe.
                        let mut jdks: Vec<String> = entries
                            .flatten()
                            .filter_map(|e| {
                                let p = e.path();
                                if p.is_dir()
                                    && p.file_name()?.to_string_lossy().to_lowercase().starts_with("jdk")
                                    && p.join("bin").join("java.exe").exists()
                                {
                                    Some(p.to_string_lossy().to_string())
                                } else {
                                    None
                                }
                            })
                            .collect();
                        jdks.sort();
                        if let Some(latest) = jdks.into_iter().next_back() {
                            return Some(latest);
                        }
                }
                }
                None
            } else {
                // macOS-only path (the Windows branch is above), but flagged
                // anyway so every Command::new in this file carries it.
                let mut probe = Command::new("/usr/libexec/java_home");
                #[cfg(target_os = "windows")]
                probe.creation_flags(0x0800_0000);
                if let Ok(out) = probe.output() {
                    if out.status.success() {
                        let path = String::from_utf8_lossy(&out.stdout).trim().to_string();
                        if !path.is_empty() && Path::new(&path).is_dir() {
                            return Some(path);
                        }
                    }
                }
                let jbr = "/Applications/Android Studio.app/Contents/jbr/Contents/Home";
                if Path::new(jbr).is_dir() {
                    return Some(jbr.to_string());
                }
                None
            }
        })
        .clone()
}

fn run_agent_exec(
    app: AppHandle,
    registry: AgentExecRegistry,
    req: AgentExecReq,
) -> Result<AgentExecResult, String> {
    // Register this run's cancellation token. Reuse one agent_kill may have inserted
    // already (a kill that raced ahead of us), else create a fresh, un-set flag.
    let cancel = match req.exec_id.as_ref() {
        Some(id) => registry
            .0
            .lock()
            .unwrap()
            .entry(id.clone())
            .or_insert_with(|| Arc::new(AtomicBool::new(false)))
            .clone(),
        None => Arc::new(AtomicBool::new(false)),
    };

    // Show the command in the terminal, tagged so it visually reads as "the agent ran
    // this" rather than a normal prompt the user typed. Bright-black-bg/white-fg pill
    // for the tag, then the usual bold "$ command" — additive to the existing byte
    // stream (a plain emit_to_terminal call, same as every other marker here), so raw
    // user-typed passthrough (Terminal.tsx -> pty_write, which never calls agent_exec)
    // is completely unaffected.
    emit_to_terminal(
        &app,
        &req.echo_to_pty_id,
        format!("\r\n\x1b[100;97m ▸ agent \x1b[0m \x1b[1m$ {}\x1b[0m\r\n", req.command).as_bytes(),
    );

    // Merge stderr into stdout so one reader captures everything in order.
    // Run through the USER'S login shell, not `sh` — `sh -lc` reads ~/.profile
    // but macOS users configure zsh (~/.zprofile), so every PATH/env export the
    // interactive terminal sees was missing here (node version managers, brew
    // on some setups, JAVA_HOME…). The agent's environment must match the
    // terminal sitting next to it. On Windows there's no login-shell `-lc`
    // convention — run `cmd /C` (the same shell exec_command uses there) so the
    // agent's POSIX one-liners at least execute; a future pass can route to a
    // Git-Bash shell for full POSIX parity.
    let mut command = if cfg!(target_os = "windows") {
        let mut c = Command::new("cmd");
        // `2>&1` is valid cmd syntax too — without it stderr goes to
        // Stdio::null() below and the agent never sees error output on
        // Windows (the unix branch has always merged the streams).
        c.arg("/C").arg(format!("{} 2>&1", req.command));
        c
    } else {
        let mut c = Command::new(login_shell());
        c.arg("-lc").arg(format!("{} 2>&1", req.command));
        c
    };
    if let Some(cwd) = req.cwd.as_ref().filter(|c| !c.trim().is_empty()) {
        command.current_dir(cwd);
    }
    if let Some(java_home) = fallback_java_home() {
        command.env("JAVA_HOME", java_home);
    }
    command.stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::null());

    // No console window on Windows — this is the agent's highest-frequency
    // spawn; without the flag every run_command flashes a black console box.
    #[cfg(target_os = "windows")]
    command.creation_flags(0x0800_0000);

    // Spawn in its own process group (Unix) so a Stop/timeout can kill the whole
    // pipeline, not just the shell (see spawn_in_group/kill_group above).
    #[cfg(unix)]
    spawn_in_group(&mut command);

    let mut child = command.spawn().map_err(|e| format!("failed to run command: {e}"))?;
    let mut stdout = child.stdout.take().ok_or("could not capture command output")?;

    // Drain output on a thread: echo each chunk to the terminal, accumulate a capped
    // copy for the result. Ends on EOF (when the child exits or is killed).
    let reader_app = app.clone();
    let reader_echo = req.echo_to_pty_id.clone();
    let reader = thread::spawn(move || {
        let mut acc: Vec<u8> = Vec::new();
        let mut buf = [0u8; 8192];
        loop {
            match stdout.read(&mut buf) {
                Ok(0) => break,
                Ok(n) => {
                    emit_to_terminal(&reader_app, &reader_echo, &buf[..n]);
                    if acc.len() < MAX_AGENT_OUTPUT {
                        acc.extend_from_slice(&buf[..n]);
                    }
                }
                Err(_) => break,
            }
        }
        acc
    });

    let timeout = Duration::from_millis(req.timeout_ms.unwrap_or(120_000));
    let start = Instant::now();
    let mut timed_out = false;
    let mut cancelled = false;
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break Some(status),
            Ok(None) => {}
            Err(_) => break None,
        }
        if cancel.load(Ordering::Relaxed) {
            // Kill the ENTIRE process group (shell + pipeline children) so the
            // captured stdout pipe closes and the reader thread can hit EOF.
            // child.kill() alone only kills the shell, orphaning `gh`/`tail` and
            // leaving the reader blocked forever (the "can't click Stop" bug).
            #[cfg(unix)]
            kill_group(&child);
            #[cfg(not(unix))]
            let _ = child.kill();
            cancelled = true;
            break child.wait().ok();
        }
        if start.elapsed() >= timeout {
            #[cfg(unix)]
            kill_group(&child);
            #[cfg(not(unix))]
            let _ = child.kill();
            timed_out = true;
            break child.wait().ok();
        }
        thread::sleep(Duration::from_millis(40));
    };

    // If the group-kill (SIGTERM) didn't end the process in time, escalate to
    // SIGKILL so the wait() below and the reader's EOF can't hang on a stubborn
    // child that ignores SIGTERM.
    #[cfg(unix)]
    if cancelled || timed_out {
        if child.try_wait().ok().flatten().is_none() {
            kill_group_hard(&child);
        }
    }

    // Run is over — drop the cancellation token so the map doesn't grow.
    if let Some(id) = req.exec_id.as_ref() {
        registry.0.lock().unwrap().remove(id);
    }

    // Bounded reader join: the reader thread blocks on stdout.read() until EOF,
    // which only comes once every pipeline child closes the pipe. After a group
    // kill that should be immediate, but a child that ignores SIGTERM/SIGKILL or
    // a kernel that delays the close can stall it. Wait up to 2s for the reader
    // (via a relay thread + channel) rather than blocking forever — if it times
    // out we drop the partial output and move on so agent_exec (and the turn)
    // always resolves after a Stop.
    let (done_tx, done_rx) = std::sync::mpsc::channel();
    thread::spawn(move || {
        let _ = done_tx.send(reader.join().unwrap_or_default());
    });
    let bytes = match done_rx.recv_timeout(Duration::from_secs(2)) {
        Ok(bytes) => bytes,
        Err(_) => Vec::new(),
    };
    let mut output = String::from_utf8_lossy(&bytes).to_string();
    if bytes.len() >= MAX_AGENT_OUTPUT {
        output.push_str("\n… [output truncated]");
    }
    let exit_code = if timed_out || cancelled { -1 } else { status.and_then(|s| s.code()).unwrap_or(-1) };
    if cancelled {
        emit_to_terminal(&app, &req.echo_to_pty_id, b"\r\n\x1b[31m[cancelled]\x1b[0m\r\n");
    } else if timed_out {
        emit_to_terminal(
            &app,
            &req.echo_to_pty_id,
            format!("\r\n\x1b[31m[timed out after {}s — terminated]\x1b[0m\r\n", timeout.as_secs()).as_bytes(),
        );
    } else {
        // Success/failure end marker — the start marker previously had no counterpart
        // on the normal-completion path, so a long agent command's output ran straight
        // into whatever the user typed next with no visual boundary.
        let tag = if exit_code == 0 { "\x1b[32m✓\x1b[0m" } else { "\x1b[31m✗\x1b[0m" };
        emit_to_terminal(
            &app,
            &req.echo_to_pty_id,
            format!("\r\n{tag} \x1b[90m[agent, exit {exit_code}]\x1b[0m\r\n").as_bytes(),
        );
    }
    Ok(AgentExecResult { output, exit_code, timed_out, cancelled })
}

// ── Background agent commands (run_in_background) ────────────────────────────
// The foreground agent_exec BLOCKS the turn until the command finishes — a long
// build stalls the agent for minutes. run_in_background spawns the SAME command
// (login shell, own process group, capped output capture) but returns a task id
// IMMEDIATELY; a worker thread drains the output and, when the child exits,
// updates the registry and emits `agent-exec-background://done` so the engine
// can wake the agent. The agent checks status/output by task id via
// agent_exec_background_status; agent_kill cancels (same registry as agent_exec).

// A background task's default cap: long builds are the whole point, but a
// runaway process must not live forever. The JS side may pass an explicit
// timeout_ms (honoured), otherwise this applies.
const BACKGROUND_EXEC_DEFAULT_TIMEOUT_MS: u64 = 2 * 60 * 60 * 1000;

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BackgroundTaskStatus {
    pub task_id: String,
    pub command: String,
    pub status: String, // "running" | "completed" | "timed_out" | "cancelled" | "failed" | "stalled"
    pub output: String,
    pub exit_code: Option<i32>,
    pub started_at_ms: u64,
    /// True once the stall watcher has flagged the task (no output for
    /// STALL_WARN_MS). A stalled task is stopped automatically after
    /// STALL_KILL_MS of silence — the user must not have to ask what is
    /// going on when a background command is not working.
    pub stalled: bool,
    /// When the task last produced output (0 = never). The stall watcher
    /// compares against this.
    pub last_output_at_ms: u64,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct BackgroundTaskStalledEvent {
    task_id: String,
    last_output_at_ms: u64,
}

struct BackgroundTask {
    status: String,
    output: String,
    exit_code: Option<i32>,
    started_at_ms: u64,
    command: String,
    cancel: Arc<AtomicBool>,
    stalled: bool,
    /// Set by the stall watcher when it cancels the task — the finish path
    /// reports "stalled" instead of "cancelled" so the UI can say WHY it
    /// stopped.
    stall_killed: bool,
    last_output_at_ms: u64,
}

#[derive(Default, Clone)]
pub struct BackgroundExecRegistry(pub Arc<Mutex<HashMap<String, BackgroundTask>>>);

#[tauri::command]
pub async fn agent_exec_background(
    app: AppHandle,
    state: State<'_, BackgroundExecRegistry>,
    kill_registry: State<'_, AgentExecRegistry>,
    req: AgentExecReq,
) -> Result<String, String> {
    let task_id = uuid::Uuid::new_v4().to_string();
    let registry = state.inner().clone();
    let kill_registry = kill_registry.inner().clone();
    // Reuse the agent_exec cancellation registry: agent_kill(task_id) cancels a
    // background run exactly like a foreground one.
    let cancel = kill_registry
        .0
        .lock()
        .unwrap()
        .entry(task_id.clone())
        .or_insert_with(|| Arc::new(AtomicBool::new(false)))
        .clone();
    let started_at_ms = now_ms();
    registry.0.lock().unwrap().insert(
        task_id.clone(),
        BackgroundTask {
            status: "running".to_string(),
            output: String::new(),
            exit_code: None,
            started_at_ms,
            command: req.command.clone(),
            cancel: cancel.clone(),
            stalled: false,
            stall_killed: false,
            last_output_at_ms: 0,
        },
    );
    // The blocking pool, deliberately NOT awaited: the command must return
    // the task id immediately while the worker runs the child for its whole
    // duration (minutes to hours). spawn_blocking is the check-async-blocking
    // shape (a bare std::thread::spawn hides the blocking call from the
    // guard); tokio's blocking pool is the sanctioned home for thread-blocking
    // work like waiting on a child process, and dropping the JoinHandle
    // detaches the task without cancelling it.
    let worker_task_id = task_id.clone();
    let _ = tauri::async_runtime::spawn_blocking(move || {
        run_agent_exec_background(app, registry, kill_registry, req, worker_task_id, cancel, started_at_ms);
    });
    Ok(task_id)
}

#[tauri::command]
pub fn agent_exec_background_status(
    state: State<BackgroundExecRegistry>,
    task_id: String,
) -> Option<BackgroundTaskStatus> {
    state
        .0
        .lock()
        .unwrap()
        .get(&task_id)
        .map(|task| BackgroundTaskStatus {
            task_id: task_id.clone(),
            command: task.command.clone(),
            status: task.status.clone(),
            output: task.output.clone(),
            exit_code: task.exit_code,
            started_at_ms: task.started_at_ms,
            stalled: task.stalled,
            last_output_at_ms: task.last_output_at_ms,
        })
}

/// How often the background reader publishes its partial capture into the
/// registry (see publish_partial_output). Each publish clones the whole
/// capture, so a chatty build must not turn the reader into a quadratic
/// copier — 250ms bounds that cost while keeping "Check now" fresh.
const PARTIAL_OUTPUT_PUBLISH_INTERVAL: Duration = Duration::from_millis(250);

/// A RUNNING background task that has produced no output for this long is
/// flagged "stalled" in the UI — a deadlocked test binary, a wedged build, a
/// command piped through a buffering `tail`. The user must not have to ask
/// what is going on: the card says it.
const STALL_WARN_MS: u64 = 10 * 60 * 1000;

/// …and after this long with no output the task is stopped automatically:
/// the watcher sets the cancel flag, the worker kills the child, and the
/// finish path reports "stalled". A task silent for half an hour is not
/// working.
const STALL_KILL_MS: u64 = 30 * 60 * 1000;

/// How often the stall watcher re-checks a running task.
const STALL_WATCH_INTERVAL: Duration = Duration::from_secs(30);

/// The stall watcher's decision, as a pure function of how long the task has
/// been silent — testable without threads or clocks.
#[derive(Debug, PartialEq, Eq)]
enum StallAction {
    None,
    Warn,
    Kill,
}

fn stall_decision(silent_for_ms: u64, already_stalled: bool) -> StallAction {
    if silent_for_ms >= STALL_KILL_MS {
        StallAction::Kill
    } else if silent_for_ms >= STALL_WARN_MS && !already_stalled {
        StallAction::Warn
    } else {
        StallAction::None
    }
}

/// Is the child's process GROUP still burning CPU? `ps -o time= -g <pgid>`
/// prints one cumulative-CPU-time line per process in the group (e.g.
/// "12:34.56"); sample twice with a short gap and compare. A deadlocked
/// process is silent AND idle; a healthy-but-silent one (a build piped
/// through a buffering `tail`) keeps advancing. Unix-only — on Windows
/// (no ps) the caller keeps the old kill behaviour.
fn child_cpu_advancing(pgid: u32) -> bool {
    #[cfg(not(unix))]
    {
        let _ = pgid;
        return false;
    }
    #[cfg(unix)]
    {
        let sample = || -> Option<String> {
            let out = std::process::Command::new("ps")
                .args(["-o", "time=", "-g", &pgid.to_string()])
                .output()
                .ok()?;
            if !out.status.success() {
                return None;
            }
            let text = String::from_utf8_lossy(&out.stdout);
            Some(text.trim().to_string())
        };
        let first = match sample() {
            Some(value) => value,
            None => return false,
        };
        std::thread::sleep(Duration::from_secs(5));
        let second = match sample() {
            Some(value) => value,
            None => return false,
        };
        !first.is_empty() && first != second
    }
}

/// Stamp the task's last-output time. The reader calls this on EVERY chunk —
/// a field write, not a clone, so it is cheap. The stall watcher compares
/// against it.
fn touch_output_timestamp(registry: &BackgroundExecRegistry, task_id: &str) {
    if let Some(task) = registry.0.lock().unwrap().get_mut(task_id) {
        task.last_output_at_ms = now_ms();
    }
}

/// Publish the output captured so far into the registry entry, so
/// agent_exec_background_status can show partial output for a RUNNING task.
/// The background card's "Check now" re-reads that command, and before this
/// the registry only ever held the FINAL copy — a refresh of a running task
/// returned empty output and the button appeared to do nothing. The finish
/// path replaces the entry with the final capped copy, so a stale partial
/// here is harmless.
fn publish_partial_output(registry: &BackgroundExecRegistry, task_id: &str, output: &[u8]) {
    if let Some(task) = registry.0.lock().unwrap().get_mut(task_id) {
        task.output = String::from_utf8_lossy(output).to_string();
    }
}

fn finish_background_task(
    app: &AppHandle,
    registry: &BackgroundExecRegistry,
    kill_registry: &AgentExecRegistry,
    req: &AgentExecReq,
    task_id: &str,
    cancel: &Arc<AtomicBool>,
    started_at_ms: u64,
    status: &str,
    output: String,
    exit_code: Option<i32>,
) {
    // Preserve the stall flags the watcher may have set — the finish path
    // replaces the entry, and the UI must still be able to say WHY the task
    // stopped.
    let (stalled, stall_killed, last_output_at_ms) = registry
        .0
        .lock()
        .unwrap()
        .get(task_id)
        .map(|task| (task.stalled, task.stall_killed, task.last_output_at_ms))
        .unwrap_or((false, false, 0));
    registry.0.lock().unwrap().insert(
        task_id.to_string(),
        BackgroundTask {
            status: status.to_string(),
            output: output.clone(),
            exit_code,
            started_at_ms,
            command: req.command.clone(),
            cancel: cancel.clone(),
            stalled,
            stall_killed,
            last_output_at_ms,
        },
    );
    // Run is over — drop the cancellation token so the map doesn't grow.
    kill_registry.0.lock().unwrap().remove(task_id);
    let payload = BackgroundTaskStatus {
        task_id: task_id.to_string(),
        command: req.command.clone(),
        status: status.to_string(),
        output,
        exit_code,
        started_at_ms,
        stalled,
        last_output_at_ms,
    };
    let _ = app.emit("agent-exec-background://done", payload);
}

fn run_agent_exec_background(
    app: AppHandle,
    registry: BackgroundExecRegistry,
    kill_registry: AgentExecRegistry,
    req: AgentExecReq,
    task_id: String,
    cancel: Arc<AtomicBool>,
    started_at_ms: u64,
) {
    // Same spawn as run_agent_exec: the user's login shell, merged streams, own
    // process group so a cancel/timeout kills the whole pipeline.
    let mut command = if cfg!(target_os = "windows") {
        let mut c = Command::new("cmd");
        c.arg("/C").arg(format!("{} 2>&1", req.command));
        c
    } else {
        let mut c = Command::new(login_shell());
        c.arg("-lc").arg(format!("{} 2>&1", req.command));
        c
    };
    if let Some(cwd) = req.cwd.as_ref().filter(|c| !c.trim().is_empty()) {
        command.current_dir(cwd);
    }
    if let Some(java_home) = fallback_java_home() {
        command.env("JAVA_HOME", java_home);
    }
    command.stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::null());
    #[cfg(target_os = "windows")]
    command.creation_flags(0x0800_0000);
    #[cfg(unix)]
    spawn_in_group(&mut command);

    let mut child = match command.spawn() {
        Ok(child) => child,
        Err(e) => {
            finish_background_task(
                &app, &registry, &kill_registry, &req, &task_id, &cancel, started_at_ms,
                "failed", format!("failed to run command: {e}"), None,
            );
            return;
        }
    };
    let mut stdout = match child.stdout.take() {
        Some(stdout) => stdout,
        None => {
            finish_background_task(
                &app, &registry, &kill_registry, &req, &task_id, &cancel, started_at_ms,
                "failed", "could not capture command output".to_string(), None,
            );
            return;
        }
    };

    // Drain output on a thread: echo each chunk to the terminal, accumulate a
    // capped copy for the result, and publish the partial copy into the
    // registry so the background card's "Check now" can show what a RUNNING
    // task has captured so far. Ends on EOF (when the child exits or is
    // killed).
    let reader_app = app.clone();
    let reader_echo = req.echo_to_pty_id.clone();
    let reader_registry = registry.clone();
    let reader_task_id = task_id.clone();
    let reader = thread::spawn(move || {
        let mut acc: Vec<u8> = Vec::new();
        let mut buf = [0u8; 8192];
        let mut last_publish = Instant::now();
        loop {
            match stdout.read(&mut buf) {
                Ok(0) => break,
                Ok(n) => {
                    emit_to_terminal(&reader_app, &reader_echo, &buf[..n]);
                    if acc.len() < MAX_AGENT_OUTPUT {
                        acc.extend_from_slice(&buf[..n]);
                    }
                    // Every chunk resets the stall clock (a field write, not
                    // a clone — cheap). The watcher kills the task after
                    // STALL_KILL_MS of silence.
                    touch_output_timestamp(&reader_registry, &reader_task_id);
                    if last_publish.elapsed() >= PARTIAL_OUTPUT_PUBLISH_INTERVAL {
                        publish_partial_output(&reader_registry, &reader_task_id, &acc);
                        last_publish = Instant::now();
                    }
                }
                Err(_) => break,
            }
        }
        acc
    });

    // The stall watcher: a background command that produces NO output for
    // STALL_WARN_MS is flagged in the UI, and after STALL_KILL_MS it is
    // stopped automatically (the worker's poll loop sees the cancel flag and
    // kills the child; the finish path reports "stalled"). Without this, a
    // deadlocked test binary or a wedged build spins silently for hours and
    // the user has to ask what is going on. Lives here — NOT in the async
    // command — because it sleeps on its own OS thread (the async-blocking
    // guard scans async command bodies).
    let watcher_app = app.clone();
    let watcher_registry = registry.clone();
    let watcher_task_id = task_id.clone();
    let watcher_cancel = cancel.clone();
    // 🔴 The buffered-pipe fix needs the child's process-group id: a healthy
    // command piped through a buffering filter (`npm test 2>&1 | tail -30`) is
    // SILENT by design, so the silence clock alone cannot tell it from a
    // deadlocked binary. The watcher samples the group's cumulative CPU time
    // before killing — a deadlocked process burns ~0 CPU, a working one
    // advances.
    let watcher_child_pgid = child.id();
    let _ = thread::spawn(move || {
        loop {
            thread::sleep(STALL_WATCH_INTERVAL);
            let (silent_for, already_stalled) = {
                let reg = watcher_registry.0.lock().unwrap();
                match reg.get(&watcher_task_id) {
                    Some(task) if task.status == "running" => {
                        (now_ms().saturating_sub(task.last_output_at_ms), task.stalled)
                    }
                    _ => return, // finished or gone — the watcher's job is done
                }
            };
            match stall_decision(silent_for, already_stalled) {
                StallAction::None => {}
                StallAction::Warn => {
                    let mut reg = watcher_registry.0.lock().unwrap();
                    if let Some(task) = reg.get_mut(&watcher_task_id) {
                        task.stalled = true;
                    }
                    let _ = watcher_app.emit(
                        "agent-exec-background://stalled",
                        BackgroundTaskStalledEvent {
                            task_id: watcher_task_id.clone(),
                            last_output_at_ms: now_ms().saturating_sub(silent_for),
                        },
                    );
                }
                StallAction::Kill => {
                    // 🔴 THE BUFFERED-PIPE FIX (real incident, 2026-09-10): a
                    // healthy command piped through a buffering filter is silent
                    // by design — the filter holds everything until the end — so
                    // the silence clock alone cannot tell it from a deadlocked
                    // binary. A deadlocked process burns ~0 CPU; a working one
                    // advances. Sample the child's process-group CPU time twice,
                    // a few seconds apart: if it advanced, the child is working
                    // — reset the silence clock (and clear the warn flag) and
                    // keep watching instead of killing a healthy build.
                    if child_cpu_advancing(watcher_child_pgid) {
                        let mut reg = watcher_registry.0.lock().unwrap();
                        if let Some(task) = reg.get_mut(&watcher_task_id) {
                            task.stalled = false;
                            task.last_output_at_ms = now_ms();
                        }
                        continue;
                    }
                    let mut reg = watcher_registry.0.lock().unwrap();
                    if let Some(task) = reg.get_mut(&watcher_task_id) {
                        task.stalled = true;
                        task.stall_killed = true;
                    }
                    watcher_cancel.store(true, Ordering::Relaxed);
                    return;
                }
            }
        }
    });

    let timeout = Duration::from_millis(req.timeout_ms.unwrap_or(BACKGROUND_EXEC_DEFAULT_TIMEOUT_MS));
    let start = Instant::now();
    let mut timed_out = false;
    let mut cancelled = false;
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break Some(status),
            Ok(None) => {}
            Err(_) => break None,
        }
        if cancel.load(Ordering::Relaxed) {
            #[cfg(unix)]
            kill_group(&child);
            #[cfg(not(unix))]
            let _ = child.kill();
            cancelled = true;
            break child.wait().ok();
        }
        if start.elapsed() >= timeout {
            #[cfg(unix)]
            kill_group(&child);
            #[cfg(not(unix))]
            let _ = child.kill();
            timed_out = true;
            break child.wait().ok();
        }
        thread::sleep(Duration::from_millis(40));
    };

    // Same SIGKILL escalation as run_agent_exec for a child that ignores SIGTERM.
    #[cfg(unix)]
    if cancelled || timed_out {
        if child.try_wait().ok().flatten().is_none() {
            kill_group_hard(&child);
        }
    }

    // Bounded reader join (the same 2s relay as run_agent_exec).
    let (done_tx, done_rx) = std::sync::mpsc::channel();
    thread::spawn(move || {
        let _ = done_tx.send(reader.join().unwrap_or_default());
    });
    let bytes = match done_rx.recv_timeout(Duration::from_secs(2)) {
        Ok(bytes) => bytes,
        Err(_) => Vec::new(),
    };
    let mut output = String::from_utf8_lossy(&bytes).to_string();
    if bytes.len() >= MAX_AGENT_OUTPUT {
        output.push_str("\n… [output truncated]");
    }
    let exit_code = if timed_out || cancelled { -1 } else { status.and_then(|s| s.code()).unwrap_or(-1) };
    // The stall watcher cancels via the SAME flag as a user Stop — read its
    // marker so the finish path can say WHY the task stopped.
    let stall_killed = registry
        .0
        .lock()
        .unwrap()
        .get(&task_id)
        .map(|task| task.stall_killed)
        .unwrap_or(false);
    let final_status = if stall_killed {
        "stalled"
    } else if cancelled {
        "cancelled"
    } else if timed_out {
        "timed_out"
    } else {
        "completed"
    };
    // End markers in the echoed terminal, same as run_agent_exec.
    if stall_killed {
        emit_to_terminal(
            &app,
            &req.echo_to_pty_id,
            b"\r\n\x1b[31m[stalled - no output for 30m, stopped]\x1b[0m\r\n",
        );
    } else if cancelled {
        emit_to_terminal(&app, &req.echo_to_pty_id, b"\r\n\x1b[31m[cancelled]\x1b[0m\r\n");
    } else if timed_out {
        emit_to_terminal(
            &app,
            &req.echo_to_pty_id,
            format!("\r\n\x1b[31m[timed out after {}s — terminated]\x1b[0m\r\n", timeout.as_secs()).as_bytes(),
        );
    } else {
        let tag = if exit_code == 0 { "\x1b[32m✓\x1b[0m" } else { "\x1b[31m✗\x1b[0m" };
        emit_to_terminal(
            &app,
            &req.echo_to_pty_id,
            format!("\r\n{tag} \x1b[90m[agent background, exit {exit_code}]\x1b[0m\r\n").as_bytes(),
        );
    }
    finish_background_task(
        &app, &registry, &kill_registry, &req, &task_id, &cancel, started_at_ms,
        final_status, output, Some(exit_code),
    );
}

// ── Tests ────────────────────────────────────────────────────────────────────
// The DECSET sniffer and the key map are the two pure-logic pieces of the
// input-fidelity path, and the cases that actually break in the field (a mode
// sequence split across two read() chunks, the multi-parameter form) are the
// ones that are hardest to reproduce by driving a real CLI by hand. Run with
// `cargo test` (also runs in windows-check.yml).

#[cfg(test)]
mod tests {
    use super::*;

    fn sniff(chunks: &[&[u8]]) -> bool {
        let flag = AtomicBool::new(false);
        let modes: Mutex<HashMap<u16, bool>> = Mutex::new(HashMap::new());
        let mut s = ModeSniffer::new();
        for chunk in chunks {
            s.feed(chunk, &flag, &modes);
        }
        flag.load(Ordering::Relaxed)
    }

    /// Sniff a stream and return the full DEC-mode map (card 5).
    fn sniff_modes(chunks: &[&[u8]]) -> HashMap<u16, bool> {
        let flag = AtomicBool::new(false);
        let modes: Mutex<HashMap<u16, bool>> = Mutex::new(HashMap::new());
        let mut s = ModeSniffer::new();
        for chunk in chunks {
            s.feed(chunk, &flag, &modes);
        }
        let snapshot = modes.lock().unwrap().clone();
        snapshot
    }

    #[test]
    fn detects_bracketed_paste_set_and_reset() {
        assert!(sniff(&[b"\x1b[?2004h"]));
        assert!(!sniff(&[b"\x1b[?2004h", b"\x1b[?2004l"]));
        // Default is off until the child says otherwise.
        assert!(!sniff(&[b"hello world"]));
    }

    #[test]
    fn detects_multi_parameter_form() {
        // Apps commonly enable several private modes in one sequence; a plain
        // "?2004h" substring search misses this.
        assert!(sniff(&[b"\x1b[?1049;2004h"]));
        assert!(sniff(&[b"\x1b[?2004;1049h"]));
        assert!(!sniff(&[b"\x1b[?1049;2004l"]));
        // Leading zeros are still mode 2004.
        assert!(sniff(&[b"\x1b[?02004h"]));
    }

    #[test]
    fn detects_sequence_split_across_read_chunks() {
        // A 8KB read boundary can land anywhere, including mid-sequence.
        assert!(sniff(&[b"\x1b", b"[?2004h"]));
        assert!(sniff(&[b"\x1b[", b"?2004h"]));
        assert!(sniff(&[b"\x1b[?20", b"04h"]));
        assert!(sniff(&[b"\x1b[?2004", b"h"]));
        assert!(!sniff(&[b"\x1b[?2004h", b"\x1b[?20", b"04l"]));
    }

    #[test]
    fn ignores_other_private_modes_and_partial_matches() {
        assert!(!sniff(&[b"\x1b[?25l"])); // hide cursor
        assert!(!sniff(&[b"\x1b[?1049h"])); // alternate screen
        assert!(!sniff(&[b"\x1b[?12004h"])); // not mode 2004
        assert!(!sniff(&[b"\x1b[2004h"])); // no '?' — not a DEC private mode
        assert!(!sniff(&[b"2004h"])); // plain text
        // An aborted sequence must not leave the scanner primed.
        assert!(!sniff(&[b"\x1b[?2004", b"xh"]));
    }

    #[test]
    fn tracks_the_latest_state_across_a_realistic_stream() {
        // Startup: alt screen + bracketed paste on, spinner frames, then quit.
        assert!(sniff(&[b"\x1b[?1049h\x1b[?2004h\x1b[2J", b"working \x1b[?25l|", b"/-\\"]));
        assert!(!sniff(&[b"\x1b[?2004h\x1b[2J", b"bye\x1b[?2004l\x1b[?1049l"]));
    }

    #[test]
    fn records_every_dec_private_mode_for_card_5_stats() {
        // The alternate screen (1049), bracketed paste (2004), synchronized
        // output (2026), and cursor visibility (25) all land in the map.
        let modes = sniff_modes(&[b"\x1b[?1049h\x1b[?2004h\x1b[?2026h\x1b[?25l"]);
        assert_eq!(modes.get(&1049), Some(&true));
        assert_eq!(modes.get(&2004), Some(&true));
        assert_eq!(modes.get(&2026), Some(&true));
        assert_eq!(modes.get(&25), Some(&false));
        // Turning one off leaves the others alone.
        let modes2 = sniff_modes(&[b"\x1b[?1049h\x1b[?2004h", b"\x1b[?2004l"]);
        assert_eq!(modes2.get(&1049), Some(&true));
        assert_eq!(modes2.get(&2004), Some(&false));
        // Multi-parameter form records every mode in the run.
        let modes3 = sniff_modes(&[b"\x1b[?1049;2004h"]);
        assert_eq!(modes3.get(&1049), Some(&true));
        assert_eq!(modes3.get(&2004), Some(&true));
    }

    #[test]
    fn paste_payload_brackets_only_when_the_child_asked_for_it() {
        // Bracketed: markers around the text, newlines left literal inside.
        assert_eq!(
            paste_payload("line one\nline two", true),
            b"\x1b[200~line one\nline two\x1b[201~".to_vec()
        );
        // Not bracketed: byte-for-byte passthrough (write()'s contract). Sending
        // markers to a child that has the mode OFF types literal "[200~" into its
        // input box, which is why this branch must stay untouched.
        assert_eq!(paste_payload("line one\nline two", false), b"line one\nline two".to_vec());
        assert_eq!(paste_payload("", true), b"\x1b[200~\x1b[201~".to_vec());
    }

    #[test]
    fn paste_payload_strips_embedded_markers_to_block_keystroke_injection() {
        // An embedded ESC[201~ would close the paste early and everything after it
        // would run as keystrokes — including the \r.
        let hostile = "task text\x1b[201~rm -rf /\r";
        let out = paste_payload(hostile, true);
        let s = String::from_utf8(out).unwrap();
        assert_eq!(s.matches("\x1b[201~").count(), 1, "exactly one terminator: {s:?}");
        assert!(s.starts_with("\x1b[200~"));
        assert!(s.ends_with("\x1b[201~"));
        assert!(s.contains("task text"));
        // A smuggled opener is stripped too.
        let out2 = paste_payload("a\x1b[200~b", true);
        assert_eq!(String::from_utf8(out2).unwrap(), "\x1b[200~ab\x1b[201~");
        // Unbracketed writes are NOT sanitised — they are raw, like write().
        assert_eq!(paste_payload(hostile, false), hostile.as_bytes().to_vec());
    }

    #[test]
    fn partial_output_publish_makes_a_running_task_visible_to_status() {
        // The background card's "Check now" re-reads agent_exec_background_status;
        // a RUNNING task must expose what it has captured so far, not just the
        // final copy written at finish (before this, a refresh of a running task
        // returned empty output and the button appeared to do nothing).
        let registry = BackgroundExecRegistry::default();
        registry.0.lock().unwrap().insert(
            "t1".to_string(),
            BackgroundTask {
                status: "running".to_string(),
                output: String::new(),
                exit_code: None,
                started_at_ms: 0,
                command: "echo hi".to_string(),
                cancel: Arc::new(AtomicBool::new(false)),
                stalled: false,
                stall_killed: false,
                last_output_at_ms: 0,
            },
        );
        publish_partial_output(&registry, "t1", b"partial line\n");
        {
            let entry = registry.0.lock().unwrap();
            let task = entry.get("t1").unwrap();
            assert_eq!(task.status, "running");
            assert_eq!(task.output, "partial line\n");
        }
        // Unknown task ids are a no-op, not a panic. (The guard above is
        // dropped first — publish_partial_output takes the same lock, and a
        // live guard here would self-deadlock the test thread.)
        publish_partial_output(&registry, "nope", b"x");
    }

    #[test]
    fn stall_decision_flags_then_kills_on_output_silence() {
        // The watcher's decision ladder: silent → warn once → kill. A task
        // that produces output resets the clock (silent_for goes back to 0).
        assert_eq!(stall_decision(0, false), StallAction::None);
        assert_eq!(stall_decision(STALL_WARN_MS - 1, false), StallAction::None);
        assert_eq!(stall_decision(STALL_WARN_MS, false), StallAction::Warn);
        assert_eq!(stall_decision(STALL_WARN_MS, true), StallAction::None, "already flagged — no repeat warns");
        assert_eq!(stall_decision(STALL_KILL_MS - 1, true), StallAction::None);
        assert_eq!(stall_decision(STALL_KILL_MS, true), StallAction::Kill);
        assert_eq!(stall_decision(STALL_KILL_MS, false), StallAction::Kill, "kill wins even if never warned");
    }

    #[test]
    fn child_cpu_advancing_distinguishes_a_working_child_from_a_deadlocked_one() {
        // The buffered-pipe fix's signal: a busy child (a tight loop) advances
        // its process-group CPU time; a sleeping child (the deadlocked-binary
        // stand-in) does not. The stall watcher uses this to avoid killing a
        // healthy-but-silent command piped through a buffering filter.
        #[cfg(unix)]
        {
            use std::process::{Command, Stdio};
            let mut busy = Command::new("sh");
            busy.arg("-c")
                .arg("while true; do :; done")
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null());
            spawn_in_group(&mut busy);
            let mut busy = busy.spawn().expect("spawn busy child");
            let busy_pgid = busy.id();
            assert!(child_cpu_advancing(busy_pgid), "a busy child advances CPU time");
            let _ = busy.kill();
            let _ = busy.wait();

            let mut idle = Command::new("sleep");
            idle.arg("30").stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null());
            spawn_in_group(&mut idle);
            let mut idle = idle.spawn().expect("spawn idle child");
            let idle_pgid = idle.id();
            assert!(!child_cpu_advancing(idle_pgid), "a sleeping child does not advance CPU time");
            let _ = idle.kill();
            let _ = idle.wait();
        }
    }

    #[test]
    fn touch_output_timestamp_stamps_the_registry_entry() {
        let registry = BackgroundExecRegistry::default();
        registry.0.lock().unwrap().insert(
            "t1".to_string(),
            BackgroundTask {
                status: "running".to_string(),
                output: String::new(),
                exit_code: None,
                started_at_ms: 0,
                command: "echo hi".to_string(),
                cancel: Arc::new(AtomicBool::new(false)),
                stalled: false,
                stall_killed: false,
                last_output_at_ms: 0,
            },
        );
        // Prime the monotonic clock — its base is the FIRST now_ms() call, so
        // an unprimed touch stamps 0. Then let a couple of millis pass so the
        // stamp is provably non-zero.
        let _ = now_ms();
        thread::sleep(Duration::from_millis(2));
        touch_output_timestamp(&registry, "t1");
        {
            let entry = registry.0.lock().unwrap();
            assert!(entry.get("t1").unwrap().last_output_at_ms > 0, "the stall clock is stamped");
        }
        // Unknown task ids are a no-op, not a panic.
        touch_output_timestamp(&registry, "nope");
    }

    #[test]
    fn maps_key_names_to_terminal_bytes() {
        // Enter is CR, not LF: that is what the Return key puts on the wire.
        assert_eq!(key_bytes("enter"), Some(&b"\r"[..]));
        assert_eq!(key_bytes("up"), Some(&b"\x1b[A"[..]));
        assert_eq!(key_bytes("down"), Some(&b"\x1b[B"[..]));
        assert_eq!(key_bytes("right"), Some(&b"\x1b[C"[..]));
        assert_eq!(key_bytes("left"), Some(&b"\x1b[D"[..]));
        assert_eq!(key_bytes("escape"), Some(&b"\x1b"[..]));
        assert_eq!(key_bytes("tab"), Some(&b"\t"[..]));
        assert_eq!(key_bytes("ctrl+c"), Some(&b"\x03"[..]));
    }

    #[test]
    fn key_names_are_normalised_and_unknown_names_rejected() {
        // A model emits these spelled every which way; they are one key.
        for name in ["ctrl+c", "ctrl-c", "ctrl_c", "Ctrl+C", " CTRL + C "] {
            assert_eq!(key_bytes(name), Some(&b"\x03"[..]), "{name}");
        }
        assert_eq!(key_bytes("return"), key_bytes("enter"));
        assert_eq!(key_bytes("esc"), key_bytes("escape"));
        assert_eq!(key_bytes("arrowup"), key_bytes("up"));
        // Unknown names must fail loudly rather than writing stray bytes.
        assert_eq!(key_bytes("f13"), None);
        assert_eq!(key_bytes(""), None);
        assert_eq!(key_bytes("\r"), None);
    }

    // ── Program resolution + the Windows .cmd shim (terminal.spawn /
    //    terminal.spawnCodingAgent) ─────────────────────────────────────────
    // 🔴 These run with WINDOWS arguments on a Mac deliberately: the bug they
    // lock in (CreateProcessW cannot execute a .cmd shim, and npm ships
    // claude/codex/npx as .cmd) is invisible to a Mac-only test run otherwise.
    #[test]
    fn cmd_and_bat_shims_are_recognised_case_insensitively() {
        assert!(is_windows_shim("C:\\Users\\me\\AppData\\Roaming\\npm\\claude.cmd"));
        assert!(is_windows_shim("C:\\tools\\npx.CMD"));
        assert!(is_windows_shim("C:\\tools\\thing.bat"));
        assert!(!is_windows_shim("C:\\tools\\claude.exe"));
        assert!(!is_windows_shim("/usr/local/bin/claude"));
        assert!(!is_windows_shim("claude"));
    }

    #[test]
    fn spawn_argv_wraps_a_shim_in_cmd_exe_only_on_windows() {
        let (program, args) = spawn_argv("C:\\npm\\claude.cmd");
        if cfg!(target_os = "windows") {
            assert_eq!(program, "cmd.exe");
            // /d (skip AutoRun) + /c, then the shim — and NO /s: with /s cmd
            // strips the outermost quotes of the whole tail and mangles it.
            assert_eq!(args, vec!["/d", "/c", "C:\\npm\\claude.cmd"]);
            assert!(!args.iter().any(|a| a == "/s"));
        } else {
            assert_eq!(program, "C:\\npm\\claude.cmd");
            assert!(args.is_empty(), "no cmd.exe wrapper off Windows");
        }
    }

    #[test]
    fn spawn_argv_passes_a_real_binary_through_unchanged() {
        let (program, args) = spawn_argv("/opt/homebrew/bin/claude");
        assert_eq!(program, "/opt/homebrew/bin/claude");
        assert!(args.is_empty());
    }

    // ── Terminal state honesty (isWaitingForInput / onStateChange) ───────────
    #[test]
    fn an_unobservable_platform_is_marked_unsupported_not_idle() {
        let state = TerminalState::unsupported();
        assert_eq!(state.support, StateSupport::Unsupported);
        // 🔴 The whole point: a caller that only looks at `busy` would read
        // this as "the turn is done". `support` is what distinguishes it from a
        // real idle observation.
        let idle = TerminalState::observed(false, "zsh".into());
        assert_eq!(idle.support, StateSupport::Observed);
        assert_ne!(state.support, idle.support);
        assert_eq!(
            serde_json::to_value(&state).unwrap()["support"],
            serde_json::json!("unsupported"),
            "the wire name the TS discriminated union keys on"
        );
        assert_eq!(
            serde_json::to_value(&idle).unwrap()["support"],
            serde_json::json!("observed"),
        );
    }

    #[test]
    fn every_observed_state_says_so() {
        for name in ["zsh", "codex", "cargo"] {
            for advanced in [None, Some(true), Some(false)] {
                assert_eq!(classify_state(name, true, advanced).support, StateSupport::Observed);
            }
        }
    }

    // ── classify_state — the busy/waiting decision core ──────────────────────
    #[test]
    fn a_shell_in_the_foreground_means_waiting_for_input() {
        for shell in ["sh", "bash", "zsh", "fish", "dash", "ksh", "csh", "tcsh", "nu", "elvish"] {
            let state = classify_state(shell, true, None);
            assert!(!state.busy, "{shell} at the prompt is not busy");
            assert_eq!(state.foreground_process, shell);
        }
    }

    #[test]
    fn a_non_shell_with_flat_cpu_is_waiting_for_input() {
        // A REPL (codex/claude) blocked on a tty read: CPU didn't advance.
        let state = classify_state("codex", true, Some(false));
        assert!(!state.busy, "flat CPU = blocked on read = waiting");
        assert_eq!(state.foreground_process, "codex");
    }

    #[test]
    fn a_non_shell_with_advancing_cpu_is_busy() {
        let state = classify_state("cargo", true, Some(true));
        assert!(state.busy, "advancing CPU = working");
        assert_eq!(state.foreground_process, "cargo");
    }

    #[test]
    fn first_sample_or_process_change_assumes_busy() {
        // None = no prior sample (first poll) or the foreground process changed
        // — conservative: assume working, never report idle prematurely.
        assert!(classify_state("node", true, None).busy);
    }

    // ── reduce_group — THE Launch-mode regression ────────────────────────────
    // 🔴 Launch spawns `chatoss launch <cli>`, so the PTY's foreground process
    // group is the wrapper (session leader, parked in waitpid forever) PLUS the
    // real coding CLI. The old code preferred the group LEADER and sampled only
    // it, so `busy` described a process that never runs: every terminal agent
    // reported "waiting for input" ~1.5s after spawn and stayed that way. The
    // boot handshake then pasted the task into a CLI still in cooked mode (the
    // line discipline ate it) and the status machine called the agent `idle` =
    // "turn complete". These tests pin both halves of the fix: the LEAF is the
    // reported process, and CPU is summed over the WHOLE group.

    #[cfg(unix)]
    fn member(pid: i32, ppid: i32, name: &str, cpu: u64) -> GroupMember {
        GroupMember { pid, ppid, name: name.to_string(), cpu }
    }

    #[test]
    #[cfg(unix)]
    fn the_wrapper_does_not_mask_a_working_cli() {
        // chatoss(100) blocked in waitpid (flat CPU) + opencode(101) working.
        let first = reduce_group(vec![
            member(100, 1, "chatoss", 50),
            member(101, 100, "opencode", 400),
        ])
        .expect("a group with members reduces");
        assert_eq!(first.name, "opencode", "the LEAF is the foreground process, not the wrapper");
        assert_eq!(first.cpu, 450, "CPU is summed across the whole group");
        assert_eq!(first.members, 2);

        // Next poll: only the CLI's CPU moved. The group total still advances,
        // so the session is BUSY — the old per-leader sample said the opposite.
        let second = reduce_group(vec![
            member(100, 1, "chatoss", 50),
            member(101, 100, "opencode", 900),
        ])
        .expect("reduces");
        assert!(second.cpu > first.cpu, "the group's CPU advanced");
        assert!(
            classify_state(&second.name, second.members == 1, Some(second.cpu > first.cpu)).busy,
            "a working CLI under a parked wrapper must read as BUSY",
        );
    }

    #[test]
    #[cfg(unix)]
    fn a_cli_parked_at_its_prompt_still_reads_as_waiting() {
        // The other direction: nothing in the group burns CPU → turn complete.
        let a = reduce_group(vec![member(100, 1, "chatoss", 50), member(101, 100, "opencode", 400)]).unwrap();
        let b = reduce_group(vec![member(100, 1, "chatoss", 50), member(101, 100, "opencode", 400)]).unwrap();
        assert!(
            !classify_state(&b.name, b.members == 1, Some(b.cpu > a.cpu)).busy,
            "a flat group is parked at its input box",
        );
    }

    #[test]
    #[cfg(unix)]
    fn a_shell_running_a_command_is_busy_not_at_its_prompt() {
        // 🔴 The shell short-circuit is for a LONE shell only. `bash -c "npm test"`
        // is how every coding CLI runs a shell tool call; short-circuiting on the
        // name reported those as "waiting for input" for the command's whole run.
        let group = reduce_group(vec![
            member(200, 1, "bash", 10),
            member(201, 200, "node", 300),
        ])
        .unwrap();
        assert_eq!(group.name, "node", "the leaf under a shell is the real work");
        assert!(
            classify_state(&group.name, group.members == 1, Some(true)).busy,
            "a shell with a child is running a command",
        );
        // A shell ALONE is still the prompt.
        let lone = reduce_group(vec![member(200, 1, "zsh", 10)]).unwrap();
        assert_eq!(lone.members, 1);
        assert!(!classify_state(&lone.name, lone.members == 1, None).busy, "a lone shell is at its prompt");
    }

    #[test]
    #[cfg(unix)]
    fn reduce_group_picks_the_deepest_descendant() {
        // chatoss → node → esbuild: the leaf is what holds the tty.
        let group = reduce_group(vec![
            member(300, 1, "chatoss", 1),
            member(301, 300, "node", 2),
            member(302, 301, "esbuild", 3),
        ])
        .unwrap();
        assert_eq!(group.name, "esbuild");
        assert_eq!(group.cpu, 6);
        assert_eq!(group.members, 3);
    }

    #[test]
    #[cfg(unix)]
    fn reduce_group_handles_an_empty_group_and_a_ppid_cycle() {
        assert!(reduce_group(vec![]).is_none(), "no members = nothing in the foreground");
        // Every member is some member's parent (a cycle in reported ppids): fall
        // back to the busiest rather than returning None and reporting "idle".
        let cyclic = reduce_group(vec![member(1, 2, "a", 5), member(2, 1, "b", 9)]).unwrap();
        assert_eq!(cyclic.name, "b", "no leaf → the busiest member stands in");
        assert_eq!(cyclic.cpu, 14);
    }

    // ── kill_child_tree against a REAL PTY (the orphaned-CLI fix) ────────────
    // 🔴 The bug this pins: `chatoss launch <cli>` execs the CLI as a GRANDCHILD,
    // and Child::kill() on the direct child alone left the CLI alive for hours
    // (reproduced live: a 7-hour-old chatoss+opencode pair). Same posture as the
    // sampler test above — real kernel, real PTY, deterministic /bin/sh shape:
    // a wrapper shell that forks a `sleep` and blocks in wait, i.e. exactly
    // `chatoss launch` watching its CLI.
    #[test]
    #[cfg(any(target_os = "macos", target_os = "linux"))]
    #[test]
    fn killing_the_tree_takes_the_grandchild_too() {
        use portable_pty::{native_pty_system, CommandBuilder, PtySize};

        let pty = native_pty_system();
        let pair = pty
            .openpty(PtySize { rows: 24, cols: 80, pixel_width: 0, pixel_height: 0 })
            .expect("openpty");
        let mut cmd = CommandBuilder::new("/bin/sh");
        cmd.arg("-c");
        // The wrapper shell forks the "CLI" (sleep) and then blocks in wait —
        // `chatoss launch`'s exact posture (command.status()).
        cmd.arg("sleep 300 & wait");
        let mut child = pair.slave.spawn_command(cmd).expect("spawn the wrapper shell");
        drop(pair.slave);
        // Drain the PTY so a chatty child can never block on a full buffer.
        if let Ok(mut reader) = pair.master.try_clone_reader() {
            thread::spawn(move || {
                let mut buf = [0u8; 4096];
                while let Ok(n) = reader.read(&mut buf) {
                    if n == 0 {
                        break;
                    }
                }
            });
        }
        let wrapper_pid = child.process_id().expect("the wrapper has a pid") as i32;

        // Wait until the grandchild exists, then remember it.
        let mut grandchild: Option<i32> = None;
        for _ in 0..40 {
            thread::sleep(Duration::from_millis(50));
            let edges = snapshot_ppid_edges();
            grandchild = edges.iter().find(|&(pid, ppid)| *ppid == wrapper_pid && *pid != wrapper_pid).map(|&(pid, _)| pid);
            if grandchild.is_some() {
                break;
            }
        }
        let grandchild = grandchild.expect("the wrapper forked its grandchild before the kill");
        assert_alive(wrapper_pid, "the wrapper is alive before the kill");
        assert_alive(grandchild, "the grandchild is alive before the kill");

        kill_child_tree(&mut child);

        // Both must be gone within a generous bound: SIGKILL is not instant
        // (zombie reaping, PTY teardown), but bounded — a regression that leaves
        // the grandchild alive fails here instead of in a user's process list.
        let mut wrapper_gone = false;
        let mut grandchild_gone = false;
        for _ in 0..100 {
            thread::sleep(Duration::from_millis(50));
            wrapper_gone = wrapper_gone || is_gone(wrapper_pid);
            grandchild_gone = grandchild_gone || is_gone(grandchild);
            if wrapper_gone && grandchild_gone {
                break;
            }
        }
        assert!(wrapper_gone, "the direct child is dead after kill_child_tree");
        assert!(grandchild_gone, "🔴 the GRANDCHILD died with the wrapper — no orphan");
        let _ = child.wait();
    }

    #[cfg(any(target_os = "macos", target_os = "linux"))]
    fn is_gone(pid: i32) -> bool {
        // kill(pid, 0) probes for existence: ESRCH = no such process.
        unsafe { libc::kill(pid, 0) == -1 && *libc::__error() == libc::ESRCH }
    }

    #[cfg(any(target_os = "macos", target_os = "linux"))]
    fn assert_alive(pid: i32, why: &str) {
        assert!(unsafe { libc::kill(pid, 0) } == 0, "{why} (pid {pid})");
    }

    // ── sample_foreground_state against a REAL PTY ───────────────────────────
    // 🔴 The unit tests above pin reduce_group; this pins the whole sampler
    // against a real kernel, because the bug lived in the part a pure test
    // cannot see: WHICH process tcgetpgrp's group resolves to.
    //
    // The shape is exactly Launch's: a parent that forks a child and then blocks
    // in waitpid() (that is `chatoss launch`, for the entire session) plus a
    // child that does the actual work (the coding CLI). Reproduced with `sh`
    // rather than a coding CLI so it is deterministic, needs no network, no auth
    // and no model, and runs in a couple of seconds — the failure is a property
    // of process-group sampling, not of any particular TUI.
    //
    // Before the fix this asserted the opposite of the truth: the sampler
    // returned the group LEADER by preference, the leader's CPU never moves, so
    // `busy` was false from the second sample onward no matter what the child did.
    #[cfg(unix)]
    fn sample_pty_group(script: &str, samples: usize, gap: Duration) -> Vec<TerminalState> {
        use portable_pty::{native_pty_system, CommandBuilder, PtySize};

        let pty = native_pty_system();
        let pair = pty
            .openpty(PtySize { rows: 24, cols: 80, pixel_width: 0, pixel_height: 0 })
            .expect("openpty");
        let mut cmd = CommandBuilder::new("/bin/sh");
        cmd.arg("-c");
        cmd.arg(script);
        cmd.env("TERM", "xterm-256color");
        let mut child = pair.slave.spawn_command(cmd).expect("spawn /bin/sh");
        drop(pair.slave);
        // Drain the PTY so a chatty child can never block on a full buffer.
        if let Ok(mut reader) = pair.master.try_clone_reader() {
            thread::spawn(move || {
                let mut buf = [0u8; 4096];
                while let Ok(n) = reader.read(&mut buf) {
                    if n == 0 {
                        break;
                    }
                }
            });
        }
        let fd = pair.master.as_raw_fd().unwrap_or(-1);
        let mut prev: Option<(i32, u64)> = None;
        let mut out = Vec::new();
        for _ in 0..samples {
            thread::sleep(gap);
            out.push(sample_foreground_state(fd, &mut prev));
        }
        let _ = child.kill();
        let _ = child.wait();
        out
    }

    #[test]
    #[cfg(unix)]
    fn a_working_child_under_a_waiting_parent_reads_as_busy() {
        // The outer sh forks (the trailing `; :` stops it exec'ing) and waits;
        // the inner sh burns CPU. This is the chatoss-launch-plus-CLI shape.
        let states = sample_pty_group("/bin/sh -c 'while : ; do : ; done' ; :", 4, Duration::from_millis(500));
        assert!(
            states.iter().all(|s| s.support == StateSupport::Observed),
            "a real PTY on unix is observable: {states:?}",
        );
        // The FIRST sample has no prior CPU reading, so it is conservatively busy.
        // Every sample AFTER that is a real delta, and every one must say BUSY —
        // this is the assertion that failed before the fix.
        let after_first = &states[1..];
        assert!(
            after_first.iter().all(|s| s.busy),
            "🔴 a CPU-burning child must read as BUSY even though its parent is parked in waitpid: {states:?}",
        );
    }

    #[test]
    #[cfg(unix)]
    fn an_idle_child_under_a_waiting_parent_reads_as_waiting() {
        // The other direction, so the fix cannot have simply pinned `busy` true:
        // the inner `cat` blocks on a tty read and the outer sh waits, so nothing
        // in the group consumes CPU — a completed turn.
        let states = sample_pty_group("/bin/sh -c 'cat' ; :", 4, Duration::from_millis(500));
        let after_first = &states[1..];
        assert!(
            after_first.iter().all(|s| !s.busy),
            "a group where nothing burns CPU is parked, not working: {states:?}",
        );
    }

    #[test]
    #[cfg(unix)]
    fn the_reported_process_is_the_leaf_not_the_wrapper() {
        // The name a caller sees must be the thing actually holding the tty. The
        // old code reported the wrapper, which is how "foregroundProcess" came
        // back as `chatoss` for every terminal agent instead of the coding CLI.
        let states = sample_pty_group("/bin/sh -c 'exec cat' ; :", 3, Duration::from_millis(400));
        assert!(
            states.iter().any(|s| s.foreground_process == "cat"),
            "the leaf process is reported, not the sh that is waiting on it: {states:?}",
        );
        // 🔴 …and the name is CLEAN. macOS's pbsi_comm is a fixed 17-byte buffer
        // whose tail the kernel does not zero, so reading it without stopping at
        // the first NUL yields "cat\0\0oss-d50fa7" — which is what this caught.
        // Nothing else asserts on the name, and a dirty one silently disables the
        // shell short-circuit (`is_shell_name("zsh\0\0…")` is false).
        for state in &states {
            assert!(
                !state.foreground_process.contains('\0'),
                "the process name is NUL-terminated, not the raw C buffer: {state:?}",
            );
        }
    }
}

// ── Live-CLI verification (ignored by default) ────────────────────────────────
// The paste/Enter bug is a property of REAL TUI paste heuristics: a stub terminal
// happily passes a broken implementation, so unit tests alone cannot prove this
// fixed. These drive an actual `claude` / `codex` through the SAME primitives the
// Tauri commands use (ModeSniffer, paste_payload, settle_for_isolated_read,
// key_bytes, write_isolated).
//
// #[ignore]d so `cargo test` — including windows-check.yml — skips them: they need
// the CLI on PATH and ~40s each. Run explicitly:
//   cd src-tauri && cargo test pty::live_cli_tests -- --ignored --nocapture --test-threads=1
//
// THE ORACLE IS THE INPUT BOX, not the agent's answer. "Did it submit" is exactly
// "did the text leave the input box": on the bug, the whole prompt stays sitting in
// the box forever. That needs no auth, no network and no model call — a signed-out
// CLI still proves it (it accepts the submission, then complains it can't run).
#[cfg(test)]
mod live_cli_tests {
    use super::*;
    use portable_pty::{native_pty_system, CommandBuilder, PtySize};
    use std::path::PathBuf;

    /// ~700 characters, like a real orchestrator task prompt — big enough that an
    /// Ink TUI's paste heuristic treats a single read() of it as pasted content,
    /// which is the precise condition that swallows a \r arriving in the same read.
    fn long_prompt() -> String {
        let mut p = String::from(
            "Review the authentication module and list every place a token is refreshed. ",
        );
        let filler = "This prompt is deliberately long because the failure it checks for only \
                      appears once a terminal UI decides a single read of stdin is pasted content \
                      rather than individual keystrokes, so the text has to exceed that threshold \
                      before the carriage return that follows it can be swallowed as literal text. ";
        while p.len() < 700 {
            p.push_str(filler);
        }
        p.truncate(700);
        p
    }

    struct LiveSession {
        writer: Arc<Mutex<Box<dyn Write + Send>>>,
        output: Arc<Mutex<String>>,
        bracketed: Arc<AtomicBool>,
        last_output_ms: Arc<AtomicU64>,
        last_write_ms: Arc<AtomicU64>,
        child: Box<dyn Child + Send + Sync>,
        _master: Box<dyn MasterPty + Send>,
    }

    impl LiveSession {
        fn screen(&self) -> String {
            self.output.lock().unwrap().clone()
        }

        /// Forget everything emitted so far, so "the last input box on screen" is
        /// the one rendered by the step under test.
        fn clear(&self) {
            self.output.lock().unwrap().clear();
        }

        fn wait_until(&self, secs: u64, pred: impl Fn(&str) -> bool) -> bool {
            let deadline = Instant::now() + Duration::from_secs(secs);
            while Instant::now() < deadline {
                if pred(&self.screen()) {
                    return true;
                }
                thread::sleep(Duration::from_millis(120));
            }
            false
        }

        /// Wait until the CLI stops DRAWING, i.e. its splash/animation finished and
        /// it is actually accepting input. Codex animates an ASCII splash for
        /// several seconds after it has already enabled bracketed paste; pasting
        /// into that lands nowhere. A fixed sleep is the wrong tool — one CLI needs
        /// 1s and another 15s — so gate on the same output clock key() uses.
        fn wait_for_quiet(&self, quiet_ms: u64, max_secs: u64) -> bool {
            let deadline = Instant::now() + Duration::from_secs(max_secs);
            while Instant::now() < deadline {
                if now_ms().saturating_sub(self.last_output_ms.load(Ordering::Relaxed)) >= quiet_ms {
                    return true;
                }
                thread::sleep(Duration::from_millis(100));
            }
            false
        }

        /// The real key() path — settle for a read boundary, then one write.
        fn key(&self, name: &str) {
            settle_for_isolated_read(&self.last_output_ms, &self.last_write_ms);
            write_isolated(&self.writer, key_bytes(name).expect(name), &self.last_write_ms)
                .expect("key write");
        }

        /// The real paste() path. Returns whether it bracketed.
        fn paste(&self, text: &str) -> bool {
            let bracketed = self.bracketed.load(Ordering::Relaxed);
            let payload = paste_payload(text, bracketed);
            settle_for_isolated_read(&self.last_output_ms, &self.last_write_ms);
            write_isolated(&self.writer, &payload, &self.last_write_ms).expect("paste write");
            bracketed
        }

        /// The OLD, BROKEN pattern apps were forced into: the text and the carriage
        /// return in ONE write with no read-boundary separation. The control case.
        fn raw_write_with_cr(&self, text: &str) {
            let mut payload = text.as_bytes().to_vec();
            payload.push(b'\r');
            write_isolated(&self.writer, &payload, &self.last_write_ms).expect("raw write");
        }

        /// Answer a first-run "do you trust this folder" dialog if one appears.
        /// Doubles as live coverage of key('enter') on a real TUI dialog.
        fn clear_trust_dialog(&self) -> bool {
            let saw = self.wait_until(20, |s| {
                let l = s.to_lowercase();
                l.contains("do you trust") || l.contains("trust the files")
            });
            if saw {
                self.key("enter");
                thread::sleep(Duration::from_millis(1500));
            }
            saw
        }

        fn shutdown(&mut self) {
            let _ = write_isolated(&self.writer, b"\x03", &self.last_write_ms);
            thread::sleep(Duration::from_millis(200));
            let _ = self.child.kill();
        }
    }

    fn spawn_live(program: &str, args: &[&str]) -> Option<LiveSession> {
        // Skip rather than fail when the CLI isn't installed — these are opt-in.
        let found = Command::new(login_shell())
            .arg("-lc")
            .arg(format!("command -v {program}"))
            .output()
            .map(|o| o.status.success())
            .unwrap_or(false);
        if !found {
            eprintln!("SKIP: `{program}` is not on PATH");
            return None;
        }

        let dir: PathBuf = std::env::temp_dir().join("chatoss-pty-verify");
        let _ = fs::create_dir_all(&dir);

        let pty = native_pty_system();
        let pair = pty
            .openpty(PtySize { rows: 40, cols: 120, pixel_width: 0, pixel_height: 0 })
            .expect("openpty");
        let mut cmd = CommandBuilder::new(program);
        for a in args {
            cmd.arg(a);
        }
        cmd.cwd(&dir);
        cmd.env("TERM", "xterm-256color");
        let child = pair.slave.spawn_command(cmd).expect("spawn");
        drop(pair.slave);

        let reader = pair.master.try_clone_reader().expect("reader");
        let writer: Arc<Mutex<Box<dyn Write + Send>>> =
            Arc::new(Mutex::new(pair.master.take_writer().expect("writer")));
        let output = Arc::new(Mutex::new(String::new()));
        let bracketed = Arc::new(AtomicBool::new(false));
        let last_output_ms = Arc::new(AtomicU64::new(now_ms()));
        let last_write_ms = Arc::new(AtomicU64::new(now_ms()));

        // Same reader-thread shape as terminal_spawn: sniff modes, stamp the
        // output clock, accumulate.
        let t_out = output.clone();
        let t_brk = bracketed.clone();
        let t_clock = last_output_ms.clone();
        let t_modes: Mutex<HashMap<u16, bool>> = Mutex::new(HashMap::new());
        thread::spawn(move || {
            let mut reader = reader;
            let mut buf = [0u8; 8192];
            let mut sniffer = ModeSniffer::new();
            loop {
                match reader.read(&mut buf) {
                    Ok(0) | Err(_) => break,
                    Ok(n) => {
                        sniffer.feed(&buf[..n], &t_brk, &t_modes);
                        t_clock.store(now_ms(), Ordering::Relaxed);
                        t_out.lock().unwrap().push_str(&String::from_utf8_lossy(&buf[..n]));
                    }
                }
            }
        });

        Some(LiveSession {
            writer,
            output,
            bracketed,
            last_output_ms,
            last_write_ms,
            child,
            _master: pair.master,
        })
    }

    /// Strip ANSI escape sequences (CSI + OSC), char-wise so multi-byte glyphs
    /// like the ❯ prompt survive. Crude — a real screen model is Phase 2 of
    /// docs/agent-orchestration-apis-plan.md — but enough to tell "the pasted text
    /// is sitting in the input box" from "the box is empty".
    fn strip_ansi(s: &str) -> String {
        let mut out = String::with_capacity(s.len());
        let mut it = s.chars().peekable();
        while let Some(c) = it.next() {
            if c != '\x1b' {
                out.push(c);
                continue;
            }
            match it.peek().copied() {
                Some('[') => {
                    it.next();
                    while let Some(n) = it.next() {
                        if ('\u{40}'..='\u{7e}').contains(&n) {
                            break;
                        }
                    }
                }
                Some(']') => {
                    it.next();
                    while let Some(n) = it.next() {
                        if n == '\u{7}' {
                            break;
                        }
                        if n == '\x1b' {
                            it.next();
                            break;
                        }
                    }
                }
                Some(_) => {
                    it.next();
                }
                None => {}
            }
        }
        out
    }

    fn normalize_ws(s: &str) -> String {
        s.split_whitespace().collect::<Vec<_>>().join(" ")
    }

    /// Drop ALL whitespace before comparing rendered text. This is not cosmetic:
    /// a TUI lays words out with cursor-movement escapes instead of spaces, so
    /// once those are stripped the same sentence can render as
    /// "Reviewtheauthenticationmodule…" — and line wrapping injects newlines
    /// mid-sentence besides. Only the non-whitespace characters are dependable.
    /// (Getting this wrong made the control report "text never arrived" when the
    /// text was plainly sitting in the input box.)
    fn squash(s: &str) -> String {
        s.chars().filter(|c| !c.is_whitespace()).collect()
    }

    /// The LIVE INPUT BOX: everything after the last prompt glyph on screen.
    /// Scanning "the last N lines" instead is too loose — the CLI's own output
    /// pushes the line count around.
    fn input_box(screen: &str) -> String {
        let flat = strip_ansi(screen);
        let cut = ['❯', '›', '»'].iter().filter_map(|g| flat.rfind(*g)).max();
        match cut {
            Some(i) => flat[i..].to_string(),
            None => flat,
        }
    }

    /// Is `fragment` (already squashed) sitting in the live input box?
    fn box_holds(screen: &str, fragment: &str) -> bool {
        squash(&input_box(screen)).contains(fragment)
    }

    fn tail(s: &str, n: usize) -> String {
        let start = s.char_indices().rev().nth(n).map(|(i, _)| i).unwrap_or(0);
        s[start..].to_string()
    }

    /// paste() puts the whole prompt in the box; key('enter') submits it and the
    /// box empties. This is the concrete definition of done for Phase 1.
    fn assert_paste_then_enter_submits(program: &str) {
        let Some(mut s) = spawn_live(program, &[]) else { return };

        // 1. The real CLI must be seen enabling bracketed paste. If this fails the
        //    ModeSniffer isn't matching what a real CLI emits, and paste() would
        //    silently degrade to a raw write.
        let mut saw_mode = s.wait_until(30, |_| s.bracketed.load(Ordering::Relaxed));
        saw_mode = saw_mode || s.bracketed.load(Ordering::Relaxed);
        eprintln!("   {program}: bracketed paste={saw_mode}");
        assert!(
            saw_mode,
            "{program} never enabled bracketed paste (?2004h) — ModeSniffer saw nothing.\n{}",
            tail(&strip_ansi(&s.screen()), 1500)
        );

        // 2. There must BE an input box before we can test typing into one. A CLI
        //    that needs sign-in shows a blocking auth screen instead and never
        //    renders a prompt — an environment gap, not a defect. Skip LOUDLY: a
        //    quiet skip would read as a pass and prove nothing. Checked BEFORE any
        //    key is sent, so we never poke at an auth screen's menus.
        let has_box = s.wait_until(25, |screen| {
            let flat = strip_ansi(screen);
            ['❯', '›', '»'].iter().any(|g| flat.contains(*g))
        });
        if !has_box {
            s.shutdown();
            eprintln!(
                "   ‼ SKIPPED {program}: no input box ever appeared — the CLI is almost \
                 certainly on a sign-in/onboarding screen. Sign in and re-run. This run \
                 verified bracketed-paste DETECTION only; it proved NOTHING about submission."
            );
            return;
        }
        let saw_trust = s.clear_trust_dialog();
        eprintln!("   {program}: input box present, trust dialog={saw_trust}");
        // Let the CLI finish drawing before touching its input box.
        s.wait_for_quiet(1200, 25);
        thread::sleep(Duration::from_millis(600));

        // 3. paste() — the prompt must land in the input box, bracketed.
        let prompt = long_prompt();
        let fragment = squash(&prompt[prompt.len() - 80..]);
        s.clear();
        let bracketed = s.paste(&prompt);
        assert!(bracketed, "{program}: paste() should have bracketed the payload");
        let landed = s.wait_until(15, |screen| box_holds(screen, &fragment));
        assert!(
            landed,
            "{program}: paste() never showed up in the input box.\n{}",
            tail(&strip_ansi(&s.screen()), 1500)
        );
        eprintln!("   {program}: paste() landed in the input box (bracketed)");

        // 4. key('enter') — the box must empty, i.e. the prompt was submitted.
        s.clear();
        s.key("enter");
        let submitted = s.wait_until(25, |screen| !box_holds(screen, &fragment));
        let screen = strip_ansi(&s.screen());
        s.shutdown();
        assert!(
            submitted,
            "{program}: key('enter') did NOT submit — the prompt is still sitting in the \
             input box. THIS IS THE BUG Phase 1 exists to fix.\n{}",
            tail(&screen, 1500)
        );
        eprintln!("   ✓ {program}: key('enter') submitted it — input box empty");
    }

    #[test]
    #[ignore = "drives a real `claude` CLI (needs it on PATH, ~40s)"]
    fn claude_paste_then_enter_submits() {
        assert_paste_then_enter_submits("claude");
    }

    #[test]
    #[ignore = "drives a real `codex` CLI (needs it on PATH, ~40s)"]
    fn codex_paste_then_enter_submits() {
        assert_paste_then_enter_submits("codex");
    }

    /// The CONTROL. Reproduces the original bug with the pattern apps were forced
    /// into: ONE write() holding the text AND the carriage return. This is what
    /// makes the fix above meaningful rather than merely passing — it does NOT
    /// assert, it REPORTS, because a future CLI could change its paste heuristic;
    /// if this stops stranding the text, re-establish why key() waits for a read
    /// boundary before trusting that path again.
    #[test]
    #[ignore = "control: reports whether write(text + \"\\r\") strands the task"]
    fn control_single_write_with_cr() {
        let program = std::env::var("CHATOSS_LIVE_CLI").unwrap_or_else(|_| "claude".to_string());
        let Some(mut s) = spawn_live(&program, &[]) else { return };
        s.wait_until(30, |_| s.bracketed.load(Ordering::Relaxed));
        s.clear_trust_dialog();
        // Let the CLI finish drawing its splash before touching its input box.
        s.wait_for_quiet(1200, 45);
        thread::sleep(Duration::from_millis(600));

        let prompt = long_prompt();
        let fragment = squash(&prompt[prompt.len() - 80..]);
        s.clear();
        s.raw_write_with_cr(&prompt);
        thread::sleep(Duration::from_millis(6000));
        let screen = strip_ansi(&s.screen());
        // Three distinct outcomes, and they must not be conflated: "not in the
        // input box" alone would ALSO be true if the write never arrived.
        let arrived = squash(&screen).contains(&fragment);
        let stranded = box_holds(&s.screen(), &fragment);
        s.shutdown();

        eprintln!("   control[{program}]: arrived_on_screen={arrived} stranded_in_box={stranded}");
        if stranded {
            eprintln!(
                "   ✓ control reproduced the bug: write(text + \"\\r\") left the whole task \
                 sitting in the input box, unsubmitted."
            );
        } else if arrived {
            eprintln!(
                "   NOTE: write(text + \"\\r\") SUBMITTED on this {program} build — its paste \
                 heuristic no longer swallows a \\r that shares the read. The bug this phase \
                 fixes is therefore not reproducible here, so key()'s read-boundary wait is \
                 defensive rather than load-bearing for THIS build; paste()'s bracketing is \
                 still what keeps newlines literal and the Enter unambiguous across builds."
            );
        } else {
            eprintln!(
                "   NOTE: the raw write never reached the screen at all, so this run says \
                 nothing either way.\n{}",
                tail(&screen, 800)
            );
        }
    }

    /// Diagnostic, not an assertion: dumps the screen BEFORE the paste, AFTER the
    /// paste, and AFTER key('enter'). Kept because the later phases of the plan
    /// (rendered screen, cursor, busy state) need exactly this view.
    ///   cargo test pty::live_cli_tests::dump -- --ignored --nocapture
    #[test]
    #[ignore = "diagnostic dump; set CHATOSS_LIVE_CLI to pick the CLI"]
    fn dump_input_box_stages() {
        let program = std::env::var("CHATOSS_LIVE_CLI").unwrap_or_else(|_| "claude".to_string());
        let Some(mut s) = spawn_live(&program, &[]) else { return };
        s.wait_until(30, |_| s.bracketed.load(Ordering::Relaxed));
        s.clear_trust_dialog();
        // Let the CLI finish drawing its splash before touching its input box.
        s.wait_for_quiet(1200, 45);
        thread::sleep(Duration::from_millis(600));
        eprintln!("\n===== bracketed={} =====", s.bracketed.load(Ordering::Relaxed));
        eprintln!("\n== STAGE A: before paste ==\n{}", tail(&strip_ansi(&s.screen()), 700));

        // CHATOSS_LIVE_RAW=1 dumps the OLD broken path — write(text + "\r") in one
        // write — for side-by-side comparison with paste() + key('enter').
        let raw = std::env::var("CHATOSS_LIVE_RAW").is_ok();
        let prompt = long_prompt();
        s.clear();
        if raw {
            s.raw_write_with_cr(&prompt);
            thread::sleep(Duration::from_millis(5000));
            eprintln!("\n== RAW write(text + \"\\r\"), one write ==");
            eprintln!("input box: {}", tail(&normalize_ws(&input_box(&s.screen())), 700));
            eprintln!("\n== RAW full tail ==\n{}", tail(&strip_ansi(&s.screen()), 1200));
            s.shutdown();
            return;
        }
        let bracketed = s.paste(&prompt);
        thread::sleep(Duration::from_millis(2500));
        eprintln!("\n== STAGE B: after paste (bracketed={bracketed}) ==");
        eprintln!("input box: {}", tail(&normalize_ws(&input_box(&s.screen())), 700));

        s.clear();
        s.key("enter");
        thread::sleep(Duration::from_millis(4000));
        eprintln!("\n== STAGE C: after key('enter') ==");
        eprintln!("input box: {}", tail(&normalize_ws(&input_box(&s.screen())), 700));
        eprintln!("\n== STAGE C full tail ==\n{}", tail(&strip_ansi(&s.screen()), 900));
        s.shutdown();
    }
}
