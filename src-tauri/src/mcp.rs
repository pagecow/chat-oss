// ---------------------------------------------------------------------------
// MCP (Model Context Protocol) transport bridge for the Connect app.
//
// The webview cannot talk to arbitrary MCP servers itself (WKWebView enforces
// CORS on cross-origin fetches, and it can't spawn processes), so both MCP
// transports live here and the JS protocol client (lib/mcp.ts) drives them:
//
//   • HTTP (Streamable HTTP): mcp_http_request proxies one JSON-RPC POST and
//     returns status/content-type/body + the Mcp-Session-Id response header.
//     The JS side owns the protocol (initialize → notifications/initialized →
//     tools/list → tools/call) and parses JSON or SSE-framed response bodies.
//   • stdio: mcp_stdio_start spawns the server process (e.g. `npx some-mcp`)
//     with piped stdin/stdout and a reader thread that files every JSON-RPC
//     *response* by its id; mcp_stdio_request writes one request line and
//     polls for its response id (requests and responses may interleave with
//     server-initiated notifications, which are ignored). Sessions are kept in
//     a global registry and killed on mcp_stdio_stop or app exit.
//
// GUI apps launch with a minimal PATH (/usr/bin:/bin:…) that misses Homebrew
// and nvm installs, so stdio spawns augment PATH with the usual install
// locations — same reason detectOllamaInstalled checks absolute paths.
// ---------------------------------------------------------------------------

use serde::Serialize;
use std::collections::HashMap;
use std::io::{BufRead, BufReader, Write};
use std::process::{Child, Command, Stdio};
#[cfg(target_os = "windows")]
use std::os::windows::process::CommandExt;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct McpHttpResponse {
    status: u16,
    content_type: String,
    body: String,
    /// The Mcp-Session-Id response header, when the server issued one (the
    /// Streamable HTTP spec's session handshake on initialize).
    session_id: Option<String>,
}

#[tauri::command]
pub async fn mcp_http_request(
    url: String,
    body: String,
    headers: HashMap<String, String>,
    timeout_ms: Option<u64>,
) -> Result<McpHttpResponse, String> {
    let client = reqwest::Client::builder()
        .timeout(Duration::from_millis(timeout_ms.unwrap_or(60_000)))
        .build()
        .map_err(|e| format!("HTTP client error: {}", e))?;

    let mut req = client
        .post(&url)
        .header("Content-Type", "application/json")
        // Streamable HTTP servers may answer with a plain JSON body or an SSE
        // stream; advertise both so either is acceptable.
        .header("Accept", "application/json, text/event-stream")
        .body(body);
    for (k, v) in &headers {
        req = req.header(k.as_str(), v.as_str());
    }

    let resp = req.send().await.map_err(|e| format!("Request failed: {}", e))?;
    let status = resp.status().as_u16();
    let content_type = resp
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_string();
    let session_id = resp
        .headers()
        .get("mcp-session-id")
        .and_then(|v| v.to_str().ok())
        .map(|s| s.to_string());
    let body = resp.text().await.map_err(|e| format!("Failed to read response: {}", e))?;

    Ok(McpHttpResponse {
        status,
        content_type,
        body,
        session_id,
    })
}

// ── stdio sessions ───────────────────────────────────────────────────────────

struct StdioSession {
    child: Child,
    stdin: std::process::ChildStdin,
    /// JSON-RPC responses filed by id (as its JSON string, e.g. `"3"` or `3`).
    responses: Arc<Mutex<HashMap<String, String>>>,
}

type StdioRegistry = Mutex<HashMap<String, StdioSession>>;

fn stdio_registry() -> &'static StdioRegistry {
    static REGISTRY: OnceLock<StdioRegistry> = OnceLock::new();
    REGISTRY.get_or_init(|| Mutex::new(HashMap::new()))
}

/// PATH with the usual dev-tool install locations appended, so `npx`/`uvx`
/// resolve even under the minimal GUI-launch PATH (a macOS/Linux problem —
/// Windows GUI apps inherit the full user PATH, but npm's global bin and the
/// WinGet links dir are appended defensively there too). NOTE: the separator
/// is ':' on Unix and ';' on Windows, and the home var is HOME vs USERPROFILE
/// — using the Unix forms on Windows corrupts the child's PATH.
fn augmented_path() -> String {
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

/// Resolve an extension-less program name against PATH + PATHEXT on Windows.
/// Rust's `Command::new("npx")` only ever tries `npx.exe` there — but the
/// npm/pnpm/yarn shims are `.cmd` files, so stdio MCP servers configured the
/// documented way (`npx -y <server>`) fail with NotFound unless the `.cmd` is
/// found explicitly (std then runs it via cmd.exe with hardened quoting).
/// Returns the input unchanged when it already has an extension, contains a
/// path separator, nothing matches (spawn surfaces the real error), or on
/// macOS/Linux.
fn resolve_program(command: &str, path_env: &str) -> String {
    if !cfg!(target_os = "windows") {
        return command.to_string();
    }
    let has_sep = command.contains('/') || command.contains('\\');
    let has_ext = std::path::Path::new(command).extension().is_some();
    if has_sep || has_ext {
        return command.to_string();
    }
    for dir in path_env.split(';').filter(|d| !d.trim().is_empty()) {
        for ext in [".exe", ".cmd", ".bat", ".com"] {
            let candidate = std::path::Path::new(dir).join(format!("{}{}", command, ext));
            if candidate.is_file() {
                return candidate.to_string_lossy().to_string();
            }
        }
    }
    command.to_string()
}

#[tauri::command]
pub fn mcp_stdio_start(
    command: String,
    args: Vec<String>,
    env: HashMap<String, String>,
) -> Result<String, String> {
    let path_env = augmented_path();
    let program = resolve_program(&command, &path_env);
    let mut cmd = Command::new(&program);
    cmd.args(&args)
        .env("PATH", path_env)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        // Many stdio servers log to stderr; don't let it block or leak into the
        // JSON-RPC channel.
        .stderr(Stdio::null());
    for (k, v) in &env {
        cmd.env(k, v);
    }
    // No console window on Windows — an MCP server is long-lived, so without
    // this flag it parks a black console on screen for the whole session.
    #[cfg(target_os = "windows")]
    cmd.creation_flags(0x0800_0000);

    let mut child = cmd
        .spawn()
        .map_err(|e| format!("Failed to start `{}`: {}", command, e))?;
    let stdin = child.stdin.take().ok_or("Failed to open the server's stdin")?;
    let stdout = child.stdout.take().ok_or("Failed to open the server's stdout")?;

    let responses: Arc<Mutex<HashMap<String, String>>> = Arc::new(Mutex::new(HashMap::new()));
    let responses_for_reader = Arc::clone(&responses);

    // Reader thread: file every server → client RESPONSE by its JSON-RPC id.
    // Notifications / server-initiated requests (no id, or a `method` with an
    // id we never issued) are dropped — the JS client doesn't use them yet.
    std::thread::spawn(move || {
        let reader = BufReader::new(stdout);
        for line in reader.lines() {
            let Ok(line) = line else { break };
            let trimmed = line.trim();
            if trimmed.is_empty() {
                continue;
            }
            let Ok(value) = serde_json::from_str::<serde_json::Value>(trimmed) else {
                continue;
            };
            // A response has an `id` and either `result` or `error` (never `method`).
            if value.get("method").is_none() {
                if let Some(id) = value.get("id") {
                    let key = id.to_string();
                    if let Ok(mut map) = responses_for_reader.lock() {
                        map.insert(key, trimmed.to_string());
                    }
                }
            }
        }
    });

    let id = uuid::Uuid::new_v4().to_string();
    stdio_registry().lock().map_err(|_| "MCP registry poisoned")?.insert(
        id.clone(),
        StdioSession {
            child,
            stdin,
            responses,
        },
    );
    Ok(id)
}

/// Write one JSON-RPC request line and wait for the response with the same id.
/// `request_id` must be the JSON-encoded id used inside `payload` (e.g. `3`).
#[tauri::command]
pub async fn mcp_stdio_request(
    session: String,
    payload: String,
    request_id: String,
    timeout_ms: Option<u64>,
) -> Result<String, String> {
    // The stdin write is a blocking pipe write — a wedged child with a full
    // pipe must not stall a tokio worker, so the write happens on the blocking
    // pool too (check-async-blocking: the v1.9.14 launch-freeze class).
    let responses = {
        let request = format!("{}\n", payload);
        tauri::async_runtime::spawn_blocking(move || {
            let mut registry = stdio_registry().lock().map_err(|_| "MCP registry poisoned")?;
            let entry = registry
                .get_mut(&session)
                .ok_or("This MCP server session is no longer running — reconnect it.")?;
            entry
                .stdin
                .write_all(request.as_bytes())
                .and_then(|_| entry.stdin.flush())
                .map_err(|e| format!("Failed to write to the MCP server: {}", e))?;
            Ok::<_, String>(Arc::clone(&entry.responses))
        })
        .await
        .map_err(|e| format!("MCP write failed: {}", e))??
    };

    let timeout = Duration::from_millis(timeout_ms.unwrap_or(60_000));
    let deadline = Instant::now() + timeout;
    // Poll off the main thread; MCP request volume is tiny (a handful per
    // agent turn) so a 25ms poll is plenty and keeps this dependency-free.
    tauri::async_runtime::spawn_blocking(move || loop {
        if let Ok(mut map) = responses.lock() {
            if let Some(line) = map.remove(&request_id) {
                return Ok(line);
            }
        }
        if Instant::now() >= deadline {
            return Err("Timed out waiting for the MCP server's response.".to_string());
        }
        std::thread::sleep(Duration::from_millis(25));
    })
    .await
    .map_err(|e| format!("MCP wait failed: {}", e))?
}

/// Write one JSON-RPC notification line (no response expected).
#[tauri::command]
pub fn mcp_stdio_notify(session: String, payload: String) -> Result<(), String> {
    let mut registry = stdio_registry().lock().map_err(|_| "MCP registry poisoned")?;
    let entry = registry
        .get_mut(&session)
        .ok_or("This MCP server session is no longer running — reconnect it.")?;
    entry
        .stdin
        .write_all(format!("{}\n", payload).as_bytes())
        .and_then(|_| entry.stdin.flush())
        .map_err(|e| format!("Failed to write to the MCP server: {}", e))
}

#[tauri::command]
pub fn mcp_stdio_stop(session: String) {
    if let Ok(mut registry) = stdio_registry().lock() {
        if let Some(mut entry) = registry.remove(&session) {
            let _ = entry.child.kill();
            let _ = entry.child.wait();
        }
    }
}

/// Kill every stdio MCP server (called on app exit so no orphans linger).
pub fn shutdown_all() {
    if let Ok(mut registry) = stdio_registry().lock() {
        for (_, mut entry) in registry.drain() {
            let _ = entry.child.kill();
            let _ = entry.child.wait();
        }
    }
}
