// The `chatoss launch` feature: a LOCAL model-redirect server + a `chatoss` CLI.
//
// `chatoss launch opencode|claude|codex` (like `ollama run <model>`) starts
// one of the supported coding CLIs with its model provider pointed at a local
// HTTP server owned by the ChatOSS desktop app, so the CLI's requests run
// through whichever model the user picked in ChatOSS:
//   (a) a local Ollama model  (the daemon's OpenAI-compatible /v1 endpoint)
//   (b) a ChatOSS cloud model (the signed-in chatoss.ai proxy → OpenRouter)
//   (c) a bring-your-own API-key model (Settings → API Keys providers)
//
// WHY A SERVER: each CLI speaks a fixed provider dialect (claude talks the
// Anthropic Messages API; codex/opencode talk OpenAI Chat Completions), while
// the backing model may speak either — and may need secrets (the Supabase
// session token, the user's provider keys) that must never be handed to the
// CLI process. A loopback-only proxy solves all three at once:
//   • The CLI only ever sees http://127.0.0.1:<port> and a dummy token.
//   • The server rewrites the model id per backing kind (e.g. it strips the
//     "anthropic/" prefix the chatoss.ai /v1/messages route expects) and
//     attaches the right Authorization/x-api-key headers itself.
//   • Both API dialects are served on the same port (POST /v1/chat/completions
//     AND POST /v1/messages), with wire translation between them when the
//     backing model speaks the other dialect (see launch_translate.rs).
//
// ENDPOINTS (127.0.0.1 only — connections from non-loopback peers are refused):
//   GET  /                     — tiny JSON info page
//   GET  /health               — {"ok":true} liveness probe (the CLI uses this)
//   GET  /v1/models            — the resolved model (aliases: the alias id the
//                                CLIs pass + the upstream id), so `codex`'s and
//                                opencode's model pickers see one model
//   POST /v1/chat/completions  — OpenAI Chat Completions (+ SSE streaming)
//   POST /v1/messages          — Anthropic Messages (+ SSE streaming)
//   POST /launch/configure     — the CLI handshake: sets/clears the --model
//                                override for this launch; with `effort`, also
//                                registers THIS launch under a fresh handle
//                                (returned as `launch`) that carries its own
//                                reasoning effort on every request
// DISCOVERY: the server writes {"port":N} to launch-server.json in the
// ChatOSS app-data dir; the CLI reads it and health-checks before launching.
//
// MODEL CHOICE: `--model <id>` per launch (POSTed to /launch/configure); with
// no flag the server follows the user's ChatOSS picker default — the frontend
// exports it to launch-default-model.json (see src/lib/launchServer.ts + the
// App.tsx export effects). The server RE-READS its config files on every
// request, so mid-session Settings changes are picked up immediately.
//
// REASONING EFFORT: `--effort <level>` per launch (card 11). The launch server
// applies the provider's reasoning parameter at the request seam
// (apply_reasoning_effort); the launch's OWN choice beats the model→effort map
// (launch-effort.json, Settings → Launch tiers), which stays the default for
// launches that did not pick one. Per-launch choices live under the handle the
// server mints (launch-launches.json) so two agents on the same model can think
// at different depths.
//
// SECRETS: provider API keys and the cloud session token are read from the
// app's existing stores (custom-providers.json / cloud-session.json — the same
// files lib/apiKeys.ts / lib/cloud.ts use) and used ONLY in upstream request
// headers. They are never returned to a client, never logged, and the CLI
// process never sees them.

use std::collections::{HashMap, HashSet};
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{IpAddr, TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tauri::Manager;

use crate::launch_translate::{
    anthropic_error_body, anthropic_error_frame, anthropic_event_failure, anthropic_request_to_openai,
    openai_chunk_failure, openai_error_chunk, openai_error_object, openai_request_to_anthropic,
    responses_request_to_openai, AnthropicToOpenai, OpenaiToAnthropic, OpenaiToResponses, StreamFailure,
};

// ─────────────────────────────────────────────────────────────────────────────
// Constants
// ─────────────────────────────────────────────────────────────────────────────

/// The ChatOSS web app — the same origin lib/cloud.ts hardcodes.
pub const CLOUD_BASE_URL: &str = "https://chatoss.ai";
const CLOUD_CHAT_PATH: &str = "/api/chat";
const ANTHROPIC_MESSAGES_PATH: &str = "/v1/messages";

/// The OpenAI **Responses** API path — the third dialect this server speaks, and
/// the only one Codex will speak.
///
/// 🔴 Codex 0.149+ REFUSES `wire_api = "chat"`; it exits telling you to set
/// "responses". So without this route a Codex terminal agent boots, accepts its
/// task, and then dies on its first model call with `unexpected status 404 Not
/// Found: Unknown path /v1/responses` — a URL and no explanation, inside a
/// terminal, to a user who asked for a coding agent. No backing model speaks
/// Responses either, so serve_responses translates BOTH ways through
/// chat-completions.
const RESPONSES_PATH: &str = "/v1/responses";
const DEFAULT_OLLAMA_HOST: &str = "http://localhost:11434";
/// Mirrors App.tsx's DEFAULT_MODEL (`gemma4:12b`).
pub const DEFAULT_MODEL_ID: &str = "gemma4:12b";
/// The dummy bearer token handed to the CLIs (they send it back; the server
/// ignores incoming Authorization — the boundary is the loopback interface).
pub const LOCAL_TOKEN: &str = "chatoss-local";
/// The model id the CLIs are told to use when the backing model is NOT an
/// anthropic/* cloud id (the server remaps it to the real backing model, and
/// advertises it via /v1/models so pickers show one entry).
pub const MODEL_ALIAS: &str = "chatoss-model";

const PORT_FILE: &str = "launch-server.json";
const MODEL_OVERRIDE_FILE: &str = "launch-model.json";
const DEFAULT_MODEL_FILE: &str = "launch-default-model.json";
const OLLAMA_HOST_FILE: &str = "launch-ollama-host.json";
const PROVIDERS_FILE: &str = "custom-providers.json";
const SESSION_FILE: &str = "cloud-session.json";
/// The user's ChatOSS model list, exported by the frontend (Rust can't read
/// localStorage, where the saved-cloud shortlist lives) — see
/// exportLaunchModelCatalog in src/lib/launchServer.ts. Recent-first, which is
/// the order the CLI picker and the per-target provider configs use.
const MODELS_FILE: &str = "launch-models.json";
/// Model id → reasoning effort, written by the app from Settings → Launch's
/// complexity tiers. See apply_reasoning_effort.
const EFFORT_FILE: &str = "launch-effort.json";

/// Cloud (OpenRouter) creators banned platform-wide — mirrors
/// BANNED_AUTHOR_PREFIXES in lib/cloud.ts (owner decision, v0.7.6; narrowed
/// to xAI only on the owner's later instruction).
const BANNED_AUTHOR_PREFIXES: [&str; 1] = ["x-ai/"];

/// The canonical launch targets — one per coding CLI, and each id IS its binary
/// name on PATH (postmortem card 14: an id that drifts from its binary silently
/// breaks availability checks — the old `claude-code` id probed PATH for a
/// binary that does not exist while the real binary is `claude`). The
/// `chatoss` CLI, the launch server, and the webview catalog (src/lib/
/// launchTools.ts) all read this invariant; launchCliIdInvariant.test.ts pins
/// the two sides to each other.
pub const LAUNCH_TARGETS: [&str; 3] = ["opencode", "claude", "codex"];

/// Legacy spellings still ACCEPTED wherever a target id can be typed
/// (`chatoss launch claude-code` keeps working). An alias resolves onto its
/// canonical id at parse time, so everything downstream — availability
/// checks, install hints, labels, wiring — only ever sees the canonical form.
pub const LAUNCH_TARGET_ALIASES: [(&str, &str); 1] = [("claude-code", "claude")];

/// Canonicalize a launch target: a legacy alias maps onto its canonical id, a
/// canonical id passes through. Pure — the CLI parser and the tests both use it.
pub fn canonicalize_target(raw: &str) -> &str {
    if let Some((_, canonical)) = LAUNCH_TARGET_ALIASES.iter().find(|(alias, _)| *alias == raw) {
        return canonical;
    }
    raw
}

// ─────────────────────────────────────────────────────────────────────────────
// App-data locations
// ─────────────────────────────────────────────────────────────────────────────

/// Where the launch server keeps its files (port file, per-launch registry,
/// the frontend's exported picker config). Normally the app's own
/// `<app-data>/ChatOSS`, the folder the app_data_* commands export into. A
/// non-empty CHATOSS_DATA_DIR overrides it — and it MUST win here for the same
/// reason it wins in chatoss_data_dir(): the `chatoss` CLI discovers the port
/// file through that function, so the two sides only agree when they honor
/// the same variable (`env_override` is that variable's value, passed in so
/// the rule is unit-testable).
///
/// 🔴 The packaged `--self-test` gate is why this exists. It boots a full app
/// — launch server included — in the SAME data dir as the user's running
/// ChatOSS, overwrote the live app's launch-server.json with its own port,
/// then left via process::exit, skipping run_server's clean-shutdown removal:
/// after every gate run `chatoss launch` said "ChatOSS isn't running" until
/// the user restarted the app. main.rs points CHATOSS_DATA_DIR at an isolated
/// dir in self-test mode, and this is what makes the server follow it.
pub fn launch_server_data_dir(env_override: Option<String>, app_data_dir: &Path) -> PathBuf {
    match env_override.filter(|dir| !dir.trim().is_empty()) {
        Some(dir) => chatoss_data_dir_with(Some(dir)),
        None => app_data_dir.join("ChatOSS"),
    }
}

/// The ChatOSS app-data subfolder used by the app_data_* commands
/// (main.rs: app_data_dir()/ChatOSS) — WITHOUT a Tauri AppHandle, as the CLI
/// needs it. Falls back to the conventional per-OS location; CHATOSS_DATA_DIR
/// overrides (used by tests).
pub fn chatoss_data_dir() -> PathBuf {
    chatoss_data_dir_with(std::env::var("CHATOSS_DATA_DIR").ok())
}

/// chatoss_data_dir with the CHATOSS_DATA_DIR value passed in, so the override
/// rule is unit-testable without touching the process environment (tests run
/// on parallel threads; an env write would race every other test reading it).
fn chatoss_data_dir_with(env_override: Option<String>) -> PathBuf {
    if let Some(dir) = env_override {
        if !dir.trim().is_empty() {
            return PathBuf::from(dir);
        }
    }
    let home = std::env::var("HOME").unwrap_or_default();
    #[cfg(target_os = "macos")]
    {
        PathBuf::from(home).join("Library/Application Support/com.chatoss.desktop/ChatOSS")
    }
    #[cfg(target_os = "linux")]
    {
        let data_root = std::env::var("XDG_DATA_HOME")
            .ok()
            .filter(|v| !v.trim().is_empty())
            .map(PathBuf::from)
            .unwrap_or_else(|| PathBuf::from(&home).join(".local/share"));
        data_root.join("com.chatoss.desktop/ChatOSS")
    }
    #[cfg(windows)]
    {
        let appdata = std::env::var("APPDATA").unwrap_or_default();
        PathBuf::from(appdata).join("com.chatoss.desktop\\ChatOSS")
    }
}

fn read_app_file(dir: &Path, name: &str) -> Option<String> {
    let path = dir.join(name);
    let content = std::fs::read_to_string(path).ok()?;
    let trimmed = content.trim();
    if trimmed.is_empty() {
        None
    } else {
        Some(trimmed.to_string())
    }
}

/// Parse a JSON string scalar (`"gemma4:12b"`) — the format the frontend
/// export effects write. Returns None for anything else.
fn parse_json_string(raw: &str) -> Option<String> {
    let value: Value = serde_json::from_str(raw).ok()?;
    value.as_str().map(|s| s.to_string()).filter(|s| !s.is_empty())
}

// ─────────────────────────────────────────────────────────────────────────────
// Model resolution
// ─────────────────────────────────────────────────────────────────────────────

/// A Settings → API Keys provider row, as stored by lib/apiKeys.ts
/// (custom-providers.json, camelCase).
#[derive(Debug, Clone, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct CustomProviderEntry {
    pub id: String,
    #[serde(default)]
    pub label: String,
    #[serde(default)]
    pub base_url: String,
    #[serde(default)]
    pub api_key: String,
    #[serde(default)]
    pub models: Vec<String>,
    #[serde(default)]
    pub local: Option<bool>,
}

/// Everything model resolution needs, read fresh from disk per request (so
/// Settings changes apply without a restart or push wiring).
#[derive(Debug, Clone, Default)]
pub struct ModelSources {
    /// The Ollama daemon URL from Settings → Local Servers ("" → default).
    pub ollama_host: String,
    /// The user's own OpenAI-compatible providers.
    pub providers: Vec<CustomProviderEntry>,
    /// The signed-in cloud session's access token ("" = signed out).
    pub cloud_token: String,
}

pub fn read_model_sources(dir: &Path) -> ModelSources {
    let ollama_host = read_app_file(dir, OLLAMA_HOST_FILE)
        .and_then(|raw| parse_json_string(&raw))
        .unwrap_or_default();
    let providers = read_app_file(dir, PROVIDERS_FILE)
        .and_then(|raw| serde_json::from_str::<Vec<CustomProviderEntry>>(&raw).ok())
        .unwrap_or_default();
    let cloud_token = read_app_file(dir, SESSION_FILE)
        .and_then(|raw| {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct Session {
                #[serde(default)]
                access_token: String,
            }
            serde_json::from_str::<Session>(&raw).ok().map(|s| s.access_token)
        })
        .unwrap_or_default();
    ModelSources { ollama_host, providers, cloud_token }
}

/// One row of the user's ChatOSS model picker, as exported to
/// launch-models.json by the frontend. `id` is the real ChatOSS id (an Ollama
/// tag, an OpenRouter "vendor/model", or "userkey::<providerId>::<model>");
/// `label` is what the coding CLI should DISPLAY.
#[derive(Debug, Clone, Deserialize, Serialize, PartialEq)]
pub struct CatalogModel {
    pub id: String,
    #[serde(default)]
    pub label: String,
    #[serde(default)]
    pub provider: String,
    /// The model's real context window in tokens, when known. `#[serde(default)]`
    /// so a catalog written by an older frontend build (which never had this
    /// field) still parses. 🔴 Almost always None on the way IN — the frontend
    /// does not export this today — and that is fine: `/v1/models` and the
    /// generated CLI configs fill it in themselves (see `ollama_context_length`)
    /// rather than trusting a stale exported number. Never invent one here: a
    /// wrong context window is worse than an absent one (see the codex
    /// "Defaulting to fallback metadata" postmortem in launch.rs's module docs).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub context_length: Option<u64>,
}

impl CatalogModel {
    /// The name a CLI shows for this model. Falls back to the raw id so a
    /// catalog written by an older app version still reads sensibly.
    pub fn display(&self) -> &str {
        if self.label.trim().is_empty() {
            &self.id
        } else {
            &self.label
        }
    }
}

/// The id a coding CLI is given for a model. Real ChatOSS ids contain "/" and
/// "::" (OpenRouter ids, userkey ids), which collide with the `provider/model`
/// syntax opencode/codex parse — so the CLI-facing handle is a slug, and the
/// server maps it back through the catalog (see `requested_model_id`).
/// Deterministic and stable: the same id always yields the same slug.
pub fn model_slug(id: &str) -> String {
    let mut out = String::with_capacity(id.len());
    let mut last_dash = false;
    for ch in id.trim().chars() {
        let keep = ch.is_ascii_alphanumeric() || ch == '.' || ch == '-' || ch == '_';
        if keep {
            out.push(ch.to_ascii_lowercase());
            last_dash = false;
        } else {
            // ":" / "/" / "::" / spaces all collapse to a single "-".
            if !last_dash && !out.is_empty() {
                out.push('-');
                last_dash = true;
            }
        }
    }
    let trimmed = out.trim_matches('-').to_string();
    if trimmed.is_empty() {
        MODEL_ALIAS.to_string()
    } else {
        trimmed
    }
}

/// The user's exported model list (recent-first). Empty when the app has never
/// written it (older app, or a fresh profile) — callers fall back to the single
/// picker default, which is exactly the pre-v1.14.3 behavior.
pub fn read_model_catalog(dir: &Path) -> Vec<CatalogModel> {
    let Some(raw) = read_app_file(dir, MODELS_FILE) else {
        return Vec::new();
    };
    let parsed: Value = match serde_json::from_str(raw.trim()) {
        Ok(v) => v,
        Err(_) => return Vec::new(),
    };
    // Accept both the wrapped { version, models: [...] } shape and a bare array.
    let list = parsed
        .get("models")
        .cloned()
        .unwrap_or(parsed);
    let mut models: Vec<CatalogModel> = serde_json::from_value(list).unwrap_or_default();
    // Drop blanks and de-dupe by id, keeping the first (most recent) position.
    let mut seen: Vec<String> = Vec::new();
    models.retain(|m| {
        let id = m.id.trim();
        if id.is_empty() || seen.iter().any(|s| s == id) {
            return false;
        }
        seen.push(id.to_string());
        true
    });
    models
}

/// (handle, requested id) pairs already logged this process — so a sub-agent
/// tool that retries the same unresolvable id every turn does not spam stderr
/// once per request. See requested_model_id's per-launch fallback step.
fn logged_model_fallbacks() -> &'static Mutex<HashSet<String>> {
    static LOGGED: std::sync::OnceLock<Mutex<HashSet<String>>> = std::sync::OnceLock::new();
    LOGGED.get_or_init(|| Mutex::new(HashSet::new()))
}

/// Which backing model a CLI request means. The client-sent id wins (that is
/// how switching models INSIDE the CLI — opencode's `/models`, codex's
/// `/model` — reaches us), falling back to the ChatOSS picker default when the
/// client sent nothing or the legacy `chatoss-model` alias.
pub fn requested_model_id(body_model: Option<&str>, dir: &Path, fallback: &str) -> String {
    let raw = body_model.unwrap_or("").trim();
    // opencode sends "<provider>/<model>"; strip our own provider prefix.
    let raw = raw.strip_prefix("chatoss/").unwrap_or(raw);
    if raw.is_empty() || raw == MODEL_ALIAS {
        return fallback.to_string();
    }
    // A slug (or an exact id) from the exported catalog → the real id.
    for entry in read_model_catalog(dir) {
        if entry.id == raw || model_slug(&entry.id) == raw {
            return entry.id;
        }
    }
    // 🔴 The slug of the PICKER DEFAULT itself. `chatoss launch --model <id>` hands
    // the CLI `model_slug(id)` (claude_code_model_arg) and the CLI sends that slug
    // back on every request. When the id is NOT in the exported catalog — a model
    // pinned by hand that the app never listed, or a fresh profile with no catalog
    // at all — the loop above misses, and treating the slug as a literal id then
    // fails resolution ("gemma4-12b" is not an Ollama tag). The fallback IS the
    // model the CLI was launched with, so its slug means the fallback.
    if raw == model_slug(fallback) {
        return fallback.to_string();
    }
    // 🔴 Per-launch fallback (postmortem): a spawned CLI's OWN sub-agent tool
    // can ask for a VENDOR model id, not a chatoss-l-* handle — Claude Code's
    // Task tool resolved "sonnet" to a literal "claude-sonnet-5" and sent THAT
    // as `model`, matching nothing above. Measured: that sub-agent died in 6
    // seconds (`API Error: 502 HTTP 404: model 'claude-sonnet-5' not found`),
    // and its parent then polled the dead sub-agent's transcript 275 times over
    // 39.7 minutes waiting for output that would never arrive.
    //
    // There is no reliable way to know WHICH launch a handle-less request
    // belongs to — every launched CLI shares this one server and the same
    // dummy bearer token (LOCAL_TOKEN; the boundary is the loopback interface,
    // not per-launch auth) — so this is a best-effort substitute, not a
    // targeted one: the most recent launch (by `created`, which a live agent's
    // requests re-stamp) that actually pins a concrete model. A
    // working-but-not-the-one-it-asked-for model beats a
    // guaranteed 404 for a sub-agent call. Logged once per (handle, requested
    // id) so the substitution is visible rather than silent.
    //
    // 🔴 …AND ONLY FOR AN ID THAT COULD NEVER BE A CHATOSS MODEL. Without this
    // guard the fallback SHADOWS the literal passthrough at the bottom of this
    // function, which is load-bearing: a hand-picked `--model <tag>` that is a
    // real Ollama model the app never exported reaches the daemon by being
    // passed through verbatim. In Launch mode some launch is essentially always
    // live, so an unguarded fallback would redirect that request to a DIFFERENT
    // agent's model every time — a model nobody chose, which is the exact thing
    // the passthrough comment below refuses to do.
    //
    // The discriminator is the id's SHAPE, and it is reliable in the direction
    // that matters. Every ChatOSS model id carries a separator: an Ollama tag is
    // `family:tag`, an OpenRouter id is `vendor/model`, an own-key id is
    // `provider::model`. What a CLI's sub-agent tool invents has neither —
    // `claude-sonnet-5`, `sonnet`, `gpt-5-codex`, `o3` are bare vendor names
    // that no ChatOSS picker can produce. So: substitute for the shapeless
    // vendor name (which was going to 404 regardless), pass through anything
    // that could be a real model id (which might well work).
    //
    // Residual, accepted: a bare Ollama name with an implicit `:latest`
    // (`--model llama3`) is shapeless too, so it can be redirected. It is a
    // narrow case — the picker exports tags, and `model_slug(fallback)` is
    // already handled above — and unlike the previous behaviour it is the only
    // one left rather than every uncatalogued pin.
    let vendor_shaped = !raw.contains(':') && !raw.contains('/');
    let launch_fallback = if vendor_shaped {
        read_launch_records(dir)
            .into_iter()
            .filter(|record| !record.model.trim().is_empty())
            .max_by_key(|record| record.created)
    } else {
        None
    };
    if let Some(record) = launch_fallback {
        let log_key = format!("{}\u{0}{raw}", record.handle);
        if logged_model_fallbacks().lock().unwrap().insert(log_key) {
            eprintln!(
                "[chatoss] launch server: model \"{raw}\" is not a chatoss-l-* handle and matches \
                 no catalog model — falling back to the most recently launched model \
                 (\"{}\") instead of 404ing upstream. If this came from a sub-agent tool, it is now \
                 running on a substitute model, not the one it asked for.",
                record.model
            );
        }
        return record.model;
    }
    // Unknown id AND no live launch to fall back to: treat it as a literal
    // ChatOSS id so `--model <id>` passthrough keeps working even with no
    // catalog exported and nothing launched yet — same as before this fallback
    // existed. Deliberately NOT the picker default: a silent global default
    // would route a model nobody chose. (A per-launch HANDLE never gets here —
    // requested_launch intercepts the prefix, because a handle is not a model
    // name and must not reach an upstream as one.)
    raw.to_string()
}

/// Mirror of lib/apiKeys.ts `isCloudModelName`'s OpenRouter branch: a "/" with
/// no ":" is an OpenRouter id (Ollama tags are "family:tag").
pub fn is_cloud_proxy_id(id: &str) -> bool {
    let trimmed = id.trim();
    trimmed.contains('/') && !trimmed.contains(':')
}

/// Cloud ids whose creator is banned platform-wide (lib/cloud.ts parity).
pub fn is_banned_cloud_id(id: &str) -> bool {
    let trimmed = id.trim().trim_start_matches('~');
    BANNED_AUTHOR_PREFIXES.iter().any(|prefix| trimmed.starts_with(prefix))
}

/// Mirror of lib/apiKeys.ts `normalizeHost`: accept "localhost:11434",
/// "http://host:port", … → a URL with scheme and no trailing slash.
pub fn normalize_host(value: &str) -> String {
    let trimmed = value.trim().trim_end_matches('/');
    if trimmed.is_empty() {
        return DEFAULT_OLLAMA_HOST.to_string();
    }
    if trimmed.starts_with("http://") || trimmed.starts_with("https://") {
        trimmed.to_string()
    } else {
        format!("http://{}", trimmed)
    }
}

/// Mirror of lib/apiKeys.ts `endpointUrl`: base + "/chat/completions" unless
/// the base already ends with that path. Trailing slashes trimmed.
pub fn openai_endpoint_url(base_url: &str) -> String {
    let base = base_url.trim().trim_end_matches('/');
    if base.to_ascii_lowercase().ends_with("/chat/completions") {
        base.to_string()
    } else {
        format!("{}/chat/completions", base)
    }
}

/// The base URL an Anthropic-wire client should use (it appends /v1/messages):
/// strip trailing slashes and a trailing "/v1" so "https://api.anthropic.com/v1"
/// (how people usually paste it into Settings) still works.
pub fn normalize_anthropic_base(base_url: &str) -> String {
    let base = base_url.trim().trim_end_matches('/');
    if let Some(stripped) = base.strip_suffix("/v1") {
        stripped.trim_end_matches('/').to_string()
    } else {
        base.to_string()
    }
}

/// True when a provider's base URL targets Anthropic's own API (its
/// OpenAI-compat chat endpoint also works, but native Messages works better
/// for Claude models with thinking/tools).
pub fn is_anthropic_native_base(base_url: &str) -> bool {
    let host = base_url
        .trim()
        .trim_start_matches("https://")
        .trim_start_matches("http://")
        .split('/')
        .next()
        .unwrap_or("")
        .to_ascii_lowercase();
    host == "api.anthropic.com" || host.ends_with(".anthropic.com")
}

/// One fully-resolved backing model: where to send the request, what model id
/// and credentials to use, and which wire dialect the upstream speaks.
#[derive(Debug, Clone, PartialEq)]
pub struct Resolved {
    /// The original full id (userkey::…, vendor/model, family:tag).
    pub id: String,
    /// The model id to send upstream.
    pub upstream_model: String,
    /// "ollama" | "cloud" | "custom".
    pub kind: &'static str,
    /// Upstream speaks the Anthropic Messages wire (vs OpenAI Chat).
    pub anthropic_wire: bool,
    /// The full chat/completions URL for OpenAI-wire upstreams.
    pub openai_url: String,
    /// The base URL for Anthropic-wire upstreams (server appends /v1/messages).
    pub anthropic_base: String,
    /// The bearer credential for the upstream ("" = none).
    pub api_key: String,
    /// Human-readable backing description.
    pub provider_label: String,
}

/// The key in EFFORT_FILE that holds the user's DEFAULT effort (Settings →
/// Agents → "Default effort level"). No model id can be "*", so it cannot
/// collide with a real entry.
pub const DEFAULT_EFFORT_KEY: &str = "*";

/// The reasoning effort configured for one model, or None: the model's own
/// entry first (a Settings → Launch tier), then the user's default effort.
///
/// 🔴 The default is what makes "no effort chosen" mean "the Settings default"
/// EVERYWHERE, instead of "no reasoning parameter at all" — which is what a
/// hand-typed `chatoss launch`, or an agent whose per-launch handle was lost,
/// used to get. Launch mode's own agents always carry an explicit per-launch
/// effort now (see resolveTerminalModelEffort), so this is the fallback only.
///
/// Read per request (like every other config file here) so a Settings edit takes
/// effect immediately with no restart. A value that is not a real level is
/// ignored rather than forwarded — injecting it would 400 every request.
pub fn effort_for_model(dir: &Path, model_id: &str) -> Option<String> {
    let raw = read_app_file(dir, EFFORT_FILE)?;
    let parsed: Value = serde_json::from_str(raw.trim()).ok()?;
    let level_at = |key: &str| {
        parsed
            .get(key)
            .and_then(Value::as_str)
            .map(|level| level.trim().to_string())
            .filter(|level| valid_effort(level))
    };
    level_at(model_id).or_else(|| level_at(DEFAULT_EFFORT_KEY))
}

/// The four reasoning levels ChatOSS knows (the same set as the ThinkLevel
/// selector). A per-launch effort MUST be one of these — an unknown level is a
/// typo, and guessing one changes how the model thinks for every request of
/// the session.
pub fn valid_effort(level: &str) -> bool {
    matches!(level.trim(), "low" | "medium" | "high" | "max")
}

// ─────────────────────────────────────────────────────────────────────────────
// Per-launch effort (postmortem card 11)
//
// 🔴 The model→effort map (EFFORT_FILE) is the DEFAULT, not the decision. It is
// keyed by model, so two agents launched on the SAME model with different
// intended efforts (Settings → Launch's tiers can map two tiers onto one model)
// collide — the map keeps only the highest tier's effort. Each launched agent
// now carries its OWN effort: `chatoss launch --effort <level>` registers a
// per-launch record with the server and points the coding CLI at a per-launch
// model HANDLE, so the effort travels with every request that agent makes and
// is applied by the launch server at the request seam (apply_reasoning_effort).
// The map remains the fallback for agents launched with no effort (a hand-typed
// `chatoss launch`, or a tier with a model but no effort).
// ─────────────────────────────────────────────────────────────────────────────

/// The app-data file holding the per-launch registry: every launch that asked
/// for its own reasoning effort, keyed by the model handle the coding CLI was
/// told to use. Re-read per request, like every other config file.
const LAUNCHES_FILE: &str = "launch-launches.json";
/// The prefix of a per-launch model handle ("chatoss-l-<token>"). Slug-safe
/// (model_slug keeps [a-z0-9._-]), so it survives every CLI's model argument.
const LAUNCH_HANDLE_PREFIX: &str = "chatoss-l-";
/// How long a per-launch record stays valid. A launched agent can sit at its
/// prompt for hours and still needs its handle on the next turn, so the first
/// cut's small count-based cap (64, oldest-first) evicted LIVE agents whenever
/// a burst of launches happened — each evicted agent's handle then resolved to
/// nothing. Age is the honest signal: a launch UNUSED for a day is a finished
/// session's leftover (a live agent's requests re-stamp its record — see
/// refresh_launch_record — so "age" is time since last use).
const LAUNCH_RECORD_TTL_MS: u64 = 24 * 60 * 60 * 1000;
/// The hard ceiling AFTER the age prune, so a runaway launcher (a loop that
/// registers a launch per request) still cannot grow the file without bound
/// within one day. Comfortably above any real fleet of concurrent agents.
const MAX_LAUNCH_RECORDS: usize = 512;

/// Serializes every writer of the per-launch registry. The registry is a
/// whole-file read-modify-write and each connection runs on its own thread, so
/// two overlapping /launch/configure calls (two agents launched at once — the
/// normal Orchestrate case) each read the same old list and the later write
/// dropped the earlier agent's record: a handle the server had just minted,
/// unknown to every later request, and that agent broken for its whole
/// session. Readers stay lock-free — write_launch_records swaps the file in
/// atomically, so a reader never observes a half-written one.
static LAUNCH_RECORDS_LOCK: Mutex<()> = Mutex::new(());

/// Epoch millis now (0 if the clock is before the epoch — see is_recent_launch).
fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// Whether a record is young enough to serve: created within the TTL. A record
/// with no timestamp (created == 0: a hand-edited file, or a clock before the
/// epoch) has an UNKNOWN age, and an unknown age must not evict a possibly-live
/// agent — the hard cap still bounds those.
fn is_recent_launch(record: &LaunchRecord, now_ms: u64) -> bool {
    record.created == 0 || now_ms.saturating_sub(record.created) <= LAUNCH_RECORD_TTL_MS
}

/// Should a record that was just RESOLVED have its `created` re-stamped? Only
/// past half the TTL: the registry is a whole-file rewrite and requested_launch
/// runs on every request of every agent, so a young record is never rewritten.
/// An unknown age (0) stays unknown — it is never evicted by age anyway. Pure.
fn launch_record_needs_refresh(record: &LaunchRecord, now_ms: u64) -> bool {
    record.created != 0 && now_ms.saturating_sub(record.created) > LAUNCH_RECORD_TTL_MS / 2
}

/// Re-stamp a live agent's record so retention runs by LAST USE, not by
/// creation (see requested_launch). Held under LAUNCH_RECORDS_LOCK like every
/// writer, and re-checked there: another request may have refreshed it since
/// the caller's lock-free read.
fn refresh_launch_record(dir: &Path, handle: &str, now_ms: u64) {
    let _guard = LAUNCH_RECORDS_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let mut records = read_launch_records(dir);
    let Some(record) = records.iter_mut().find(|record| record.handle == handle) else {
        return;
    };
    if !launch_record_needs_refresh(record, now_ms) {
        return;
    }
    record.created = now_ms;
    write_launch_records_locked(dir, &records);
}

/// Apply the retention rule in place: drop stale records first, then — only if
/// still over the hard cap — the oldest of the rest (records are appended in
/// creation order, so the front is always the oldest).
fn prune_launch_records(records: &mut Vec<LaunchRecord>, now_ms: u64) {
    records.retain(|record| is_recent_launch(record, now_ms));
    if records.len() > MAX_LAUNCH_RECORDS {
        let excess = records.len() - MAX_LAUNCH_RECORDS;
        records.drain(0..excess);
    }
}

/// One registered launch: the model handle it owns, what it resolves to, and
/// the effort the user chose for it.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct LaunchRecord {
    /// The model handle the coding CLI was told to use.
    pub handle: String,
    /// The backing ChatOSS model id ("" = follow the picker default per
    /// request, so a launch without --model tracks the app's default model).
    #[serde(default)]
    pub model: String,
    /// One of low | medium | high | max.
    pub effort: String,
    /// Epoch millis; drives the age-based retention (prune_launch_records).
    /// Set at registration and RE-STAMPED while the agent keeps using its
    /// handle (refresh_launch_record), so it reads as "last active".
    #[serde(default)]
    pub created: u64,
}

/// Read the per-launch registry. Tolerates absence, garbage, and both shapes
/// ever written ({version, launches} and a bare array); drops blank handles.
pub fn read_launch_records(dir: &Path) -> Vec<LaunchRecord> {
    let Some(raw) = read_app_file(dir, LAUNCHES_FILE) else {
        return Vec::new();
    };
    let parsed: Value = match serde_json::from_str(raw.trim()) {
        Ok(v) => v,
        Err(_) => return Vec::new(),
    };
    let list = parsed.get("launches").cloned().unwrap_or(parsed);
    let mut records: Vec<LaunchRecord> = serde_json::from_value(list).unwrap_or_default();
    // A record needs a handle and an effort. `model` may be blank — that is the
    // "follow the picker default" launch, not a corrupt row.
    records.retain(|record| !record.handle.trim().is_empty() && !record.effort.trim().is_empty());
    records
}

/// Persist the per-launch registry (best-effort, like every config write here:
/// the app must keep serving requests even when the disk write fails).
pub fn write_launch_records(dir: &Path, records: &[LaunchRecord]) {
    let _guard = LAUNCH_RECORDS_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    write_launch_records_locked(dir, records);
}

/// The write itself; the caller holds LAUNCH_RECORDS_LOCK. Split out because
/// std's Mutex is not re-entrant: register_launch must hold the lock across its
/// whole read-modify-write, so it cannot go through the locking wrapper.
fn write_launch_records_locked(dir: &Path, records: &[LaunchRecord]) {
    let _ = std::fs::create_dir_all(dir);
    let target = dir.join(LAUNCHES_FILE);
    // 🔴 Write a temp sibling, then rename over the target. requested_launch
    // re-reads this file on EVERY chat request from every agent, so a plain
    // fs::write (truncate, then fill) has a window in which a reader sees an
    // empty or partial file, serde fails, and the request resolves as if the
    // registry were empty — the agent's handle "vanishes" for that turn.
    // rename() swaps the whole file in at once, on Unix and Windows alike. The
    // name is unique per write so two processes on one dir cannot collide.
    let tmp = dir.join(format!(".{LAUNCHES_FILE}.{}.tmp", uuid::Uuid::new_v4().simple()));
    let payload = json!({ "version": 1, "launches": records }).to_string();
    if std::fs::write(&tmp, payload).is_err() {
        let _ = std::fs::remove_file(&tmp);
        return;
    }
    if rename_over(&tmp, &target).is_err() {
        let _ = std::fs::remove_file(&tmp);
    }
}

/// fs::rename replaces an existing target on both Unix and Windows, but on
/// Windows it can fail transiently while another process (an AV scanner, a
/// reader that just opened the file) still holds the old target — so retry a
/// few times there, like main.rs's rename_with_retry. Elsewhere the first
/// answer is final.
fn rename_over(from: &Path, to: &Path) -> std::io::Result<()> {
    let mut last_err = None;
    for attempt in 0..3u64 {
        match std::fs::rename(from, to) {
            Ok(()) => return Ok(()),
            Err(e) => {
                last_err = Some(e);
                if !cfg!(target_os = "windows") {
                    break;
                }
                if attempt < 2 {
                    std::thread::sleep(Duration::from_millis(20 * (attempt + 1)));
                }
            }
        }
    }
    Err(last_err.expect("rename_over: at least one attempt is made"))
}

/// Register one launch and return its fresh model handle. The handle is
/// minted HERE (not by the CLI) so the server can guarantee it is unique
/// against the registry it owns — a caller-supplied token could collide with a
/// live launch and silently merge two agents into one effort.
pub fn register_launch(dir: &Path, model: &str, effort: &str) -> String {
    // Held across the WHOLE read-modify-write (see LAUNCH_RECORDS_LOCK): the
    // read, the uniqueness check, the prune and the write are one transaction.
    let _guard = LAUNCH_RECORDS_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let mut records = read_launch_records(dir);
    let handle = loop {
        // uuid v4: 128 bits of entropy, hex-encoded — a collision with a live
        // launch is not a realistic failure, and the loop still guarantees it.
        let token = uuid::Uuid::new_v4().simple().to_string();
        let handle = format!("{LAUNCH_HANDLE_PREFIX}{token}");
        if !records.iter().any(|record| record.handle == handle) {
            break handle;
        }
    };
    let created = now_ms();
    records.push(LaunchRecord {
        handle: handle.clone(),
        model: model.trim().to_string(),
        effort: effort.trim().to_string(),
        created,
    });
    // Retention runs on every registration so the file cannot grow without
    // bound across months of launches: stale records first, then the hard cap.
    prune_launch_records(&mut records, created);
    write_launch_records_locked(dir, &records);
    handle
}

/// Which backing model + effort a CLI request means, including the per-launch
/// layer: a registered handle resolves to its own model AND its own effort,
/// falling back to the old slug/default resolution (with no per-launch effort)
/// for anything else.
#[derive(Debug, Clone, PartialEq)]
pub struct RequestedLaunch {
    /// The backing model id to resolve.
    pub model: String,
    /// The effort chosen for THIS launch, if any. Beats the model→effort map.
    pub effort: Option<String>,
}

pub fn requested_launch(body_model: Option<&str>, dir: &Path, fallback: &str) -> RequestedLaunch {
    let raw = body_model.unwrap_or("").trim();
    // opencode sends "<provider>/<model>"; strip our own provider prefix.
    let raw = raw.strip_prefix("chatoss/").unwrap_or(raw);
    if !raw.is_empty() {
        if let Some(record) = read_launch_records(dir).into_iter().find(|record| record.handle == raw) {
            // 🔴 Retention is by LAST USE. It was by creation time alone, so an
            // agent alive past LAUNCH_RECORD_TTL_MS lost its record at the next
            // registration's prune and silently switched to the fallback model
            // with no per-launch effort — a day-long session just got worse,
            // with nothing to say why.
            let now = now_ms();
            if launch_record_needs_refresh(&record, now) {
                refresh_launch_record(dir, &record.handle, now);
            }
            // An empty model means "whatever the picker default is right now" —
            // a launch with only --effort tracks the app's default model.
            let model = if record.model.trim().is_empty() {
                fallback.to_string()
            } else {
                record.model.clone()
            };
            let effort = record.effort.trim().to_string();
            return RequestedLaunch {
                model,
                effort: if effort.is_empty() { None } else { Some(effort) },
            };
        }
        // 🔴 A handle-shaped id with NO record is a lost launch (its record was
        // evicted, the registry was wiped, the app-data dir moved) — never a
        // model name. Forwarding it upstream as one meant "model not found" on
        // every turn for the rest of that agent's session: the agent looked
        // connected and failed on each message. Degrade to the picker default
        // with no per-launch effort so the agent keeps working, and log the
        // handle — it is the only trace of why this agent's effort choice
        // silently stopped applying.
        if raw.starts_with(LAUNCH_HANDLE_PREFIX) {
            eprintln!(
                "[chatoss] launch server: unknown launch handle \"{raw}\" (no record in {LAUNCHES_FILE}); \
                 serving the default model {fallback} with no per-launch effort"
            );
            return RequestedLaunch { model: fallback.to_string(), effort: None };
        }
    }
    RequestedLaunch {
        model: requested_model_id(body_model, dir, fallback),
        effort: None,
    }
}

/// The effort that applies to ONE request: the per-launch choice wins, the
/// model→effort map is the fallback. Pure; unit-tested.
pub fn resolve_effort(dir: &Path, launch: &RequestedLaunch) -> Option<String> {
    if let Some(level) = launch.effort.as_deref().filter(|level| !level.trim().is_empty()) {
        return Some(level.to_string());
    }
    effort_for_model(dir, &launch.model)
}

/// Add the provider's own reasoning parameter to an upstream request body.
/// Returns the top-level key it added, so a rejection can take exactly that
/// back out (see send_openai_upstream), or None when it added nothing.
///
/// 🔴 SCOPE IS DELIBERATE — only `ollama` and `cloud`, each with a field verified
/// against the endpoint THIS server calls. `custom` (the user's own
/// OpenAI-compatible providers) and the Anthropic wire are deliberately SKIPPED:
/// their reasoning shapes vary per vendor. Settings → Launch says so in the field
/// hint. Extend this only with a mapping verified against a real endpoint.
///
/// 🔴 OLLAMA IS `reasoning_effort`, NOT `think` — and `think` was inert for as long
/// as this function existed. `think` is the NATIVE /api/chat field (lib/ollama.ts
/// uses it there), but this server talks to Ollama's OpenAI-compatible
/// /v1/chat/completions, which silently IGNORES `think`: verified against Ollama
/// 0.34.1, where `/api/chat` rejects `think:"bogus"` before it even looks the
/// model up while `/v1/chat/completions` does not notice it at all, and instead
/// validates `reasoning_effort` ("must be minimal, low, medium, high, xhigh,
/// ultra, max, or none"). So every Ollama-backed terminal agent — local models
/// AND `:cloud` ones like glm-5.3:cloud — ran with NO effort, whatever Settings
/// said. ChatOSS's four levels are all valid there.
///
/// A model that refuses the field (a non-thinking model: "does not support
/// thinking"; an older Ollama that predates "max") no longer 400s the session:
/// the upstream send retries once without it and remembers the model.
///
/// Never overwrites a field the CLI set itself: a coding CLI that already asked
/// for a specific reasoning configuration outranks our default.
pub fn apply_reasoning_effort(body: &mut Value, kind: &str, effort: &str) -> Option<&'static str> {
    let level = effort.trim();
    if level.is_empty() {
        return None;
    }
    match kind {
        "ollama" => {
            let already_set = ["reasoning_effort", "reasoning", "think"]
                .iter()
                .any(|key| body.get(*key).is_some());
            if already_set {
                return None;
            }
            body["reasoning_effort"] = Value::String(level.to_string());
            Some("reasoning_effort")
        }
        // The ChatOSS cloud proxy speaks OpenRouter's reasoning object — the same
        // shape lib/cloud.ts sends it for every cloud chat.
        "cloud" => {
            if body.get("reasoning").is_some() || body.get("reasoning_effort").is_some() {
                return None;
            }
            body["reasoning"] = json!({ "effort": level });
            Some("reasoning")
        }
        _ => None,
    }
}

/// Models whose upstream refused an injected reasoning parameter this session
/// (keyed by ChatOSS model id). Checked before injecting, so a model that cannot
/// take one pays for the refusal once, not on every request of every agent.
fn reasoning_refused_models() -> &'static Mutex<HashSet<String>> {
    static REFUSED: std::sync::OnceLock<Mutex<HashSet<String>>> = std::sync::OnceLock::new();
    REFUSED.get_or_init(|| Mutex::new(HashSet::new()))
}

fn reasoning_refused(model_id: &str) -> bool {
    reasoning_refused_models()
        .lock()
        .map(|set| set.contains(model_id))
        .unwrap_or(false)
}

/// Apply the effort that governs this request, unless this model already
/// refused one this session. Returns the key added (see apply_reasoning_effort).
fn inject_reasoning_effort(
    body: &mut Value,
    resolved: &Resolved,
    effort: Option<String>,
) -> Option<&'static str> {
    let effort = effort?;
    if reasoning_refused(&resolved.id) {
        return None;
    }
    apply_reasoning_effort(body, resolved.kind, &effort)
}

/// Does an upstream error say it refused the REASONING parameter (rather than
/// the request)? Deliberately phrased around the words a refusal of that field
/// must use — Ollama's "does not support thinking" / "invalid reasoning value",
/// OpenRouter's reasoning messages — so a context overflow or a bad tool schema
/// never triggers a pointless second request. Pure; unit-tested.
pub fn is_reasoning_rejection(detail: &str) -> bool {
    let lower = detail.to_ascii_lowercase();
    ["reasoning", "think", "effort"].iter().any(|word| lower.contains(word))
}

/// Why an OpenAI-wire upstream call did not produce a usable response.
enum UpstreamFailure {
    /// The provider could not be reached at all.
    Transport(reqwest::Error),
    /// The provider answered with an error status (detail already extracted).
    Status { status: u16, detail: String },
}

/// Send an OpenAI-wire request, degrading past a refused reasoning parameter.
///
/// 🔴 THE RETRY LADDER this server used to lack — the reason apply_reasoning_effort
/// had to stay so narrow. When WE added a reasoning field (`injected`) and the
/// upstream refuses it with a 400/422 about reasoning, the field is removed and
/// the request is sent ONCE more. Only a retry that then SUCCEEDS marks the model,
/// because that is the proof the field was the problem; lib/cloud.ts's
/// includeReasoning ladder is the same idea on the in-app path. A field the CLI
/// set itself is never touched — `injected` is only ever what we added.
async fn send_openai_upstream(
    resolved: &Resolved,
    body: &mut Value,
    injected: Option<&'static str>,
) -> Result<reqwest::Response, UpstreamFailure> {
    let response = build_openai_upstream(resolved, body)
        .send()
        .await
        .map_err(UpstreamFailure::Transport)?;
    if response.status().is_success() {
        return Ok(response);
    }
    let status = response.status().as_u16();
    let detail = upstream_error_detail(response).await;
    let Some(key) = injected else {
        return Err(UpstreamFailure::Status { status, detail });
    };
    if !matches!(status, 400 | 422) || !is_reasoning_rejection(&detail) {
        return Err(UpstreamFailure::Status { status, detail });
    }
    if let Some(object) = body.as_object_mut() {
        object.remove(key);
    }
    let retry = build_openai_upstream(resolved, body)
        .send()
        .await
        .map_err(UpstreamFailure::Transport)?;
    if retry.status().is_success() {
        eprintln!(
            "[chatoss] launch server: {} refused `{key}` ({detail}); serving it without a reasoning parameter from now on",
            resolved.id
        );
        if let Ok(mut refused) = reasoning_refused_models().lock() {
            refused.insert(resolved.id.clone());
        }
        return Ok(retry);
    }
    let status = retry.status().as_u16();
    let detail = upstream_error_detail(retry).await;
    Err(UpstreamFailure::Status { status, detail })
}

/// Ask an OpenAI-wire upstream to report token usage on a streaming request.
///
/// 🔴 WHY THIS EXISTS. A 2026-08 postmortem: spawned CLIs identify their model
/// by a synthetic `chatoss-l-<hash>` handle, so `assistant.usage` /
/// `token_count` events are the CLI's ONLY signal that its own context is
/// growing — every Claude Code `assistant.usage` block and all 405 Codex
/// `token_count` events in that run reported `input_tokens: 0`, so no CLI ever
/// compacted and Codex ran a single 37-minute turn straight into `prompt too
/// long`. Part of the cause: the OpenAI wire only emits a `usage` object on the
/// FINAL streamed chunk, and only when the request carries
/// `stream_options.include_usage: true`. The Anthropic→OpenAI direction
/// already sets this (`anthropic_request_to_openai`, launch_translate.rs) —
/// this is the same fix for the native OpenAI-wire and Responses-wire request
/// paths (opencode, codex), which built their upstream body straight from the
/// client's own JSON and never added it.
///
/// SCOPE mirrors `apply_reasoning_effort` exactly: skip `custom` (the user's
/// own OpenAI-compatible endpoint). `stream_options` is a standard field, but
/// this server has no per-vendor proof it is accepted there the way it is for
/// `ollama` and `cloud`'s own endpoints, and no retry-without-it ladder — a
/// strict custom server 400ing on an unrecognized field would break every
/// request of the session, not just usage reporting.
///
/// Never overwrites a value the CLI set itself (including an explicit
/// `include_usage: false`) — same rule as `apply_reasoning_effort`.
pub fn apply_include_usage(body: &mut Value, kind: &str) {
    if kind == "custom" {
        return;
    }
    if body.get("stream").and_then(Value::as_bool) != Some(true) {
        return;
    }
    if body.pointer("/stream_options/include_usage").is_some() {
        return;
    }
    if !body.get("stream_options").map(Value::is_object).unwrap_or(false) {
        body["stream_options"] = json!({});
    }
    body["stream_options"]["include_usage"] = Value::Bool(true);
}

/// Resolve a model id against the current sources. Pure; fully unit-tested.
pub fn resolve_model(id: &str, sources: &ModelSources) -> Result<Resolved, String> {
    let id = id.trim();
    if id.is_empty() {
        return Err("No model is selected. Pick a model in ChatOSS first, or pass --model <id>.".to_string());
    }

    // (c) Bring-your-own API-key provider: userkey::<providerId>::<model>.
    if let Some(rest) = id.strip_prefix("userkey::") {
        let (provider_id, model) = rest
            .split_once("::")
            .ok_or_else(|| format!("\"{id}\" is not a valid API-key model id."))?;
        if provider_id.is_empty() || model.is_empty() {
            return Err(format!("\"{id}\" is not a valid API-key model id."));
        }
        let provider = sources.providers.iter().find(|p| p.id == provider_id).ok_or_else(|| {
            format!("The API-key provider for \"{id}\" no longer exists. Re-add it in Settings → API Keys, or pick another model.")
        })?;
        if !provider.models.iter().any(|m| m == model) {
            let label = provider.label.trim();
            return Err(format!("\"{model}\" is not listed on the \"{label}\" provider anymore."));
        }
        let anthropic_native = is_anthropic_native_base(&provider.base_url);
        return Ok(Resolved {
            id: id.to_string(),
            upstream_model: model.to_string(),
            kind: "custom",
            anthropic_wire: anthropic_native,
            openai_url: openai_endpoint_url(&provider.base_url),
            anthropic_base: if anthropic_native {
                normalize_anthropic_base(&provider.base_url)
            } else {
                String::new()
            },
            api_key: provider.api_key.clone(),
            provider_label: if provider.label.trim().is_empty() {
                "API key".to_string()
            } else {
                provider.label.clone()
            },
        });
    }

    // (b) ChatOSS cloud model (OpenRouter id like "anthropic/claude-sonnet-4-5").
    // ALWAYS routed through the web app's OpenAI-wire /api/chat proxy — the
    // same proven path streamCloudChat() uses in the desktop app — so the
    // server translates for Anthropic-wire clients (claude) instead of
    // depending on a native Anthropic route existing on the web app.
    if is_cloud_proxy_id(id) {
        if is_banned_cloud_id(id) {
            return Err(format!("Model \"{id}\" is not available on ChatOSS."));
        }
        if sources.cloud_token.is_empty() {
            return Err(
                "This is a ChatOSS cloud model — sign in to ChatOSS (Settings → Sign in) to use it.".to_string(),
            );
        }
        return Ok(Resolved {
            id: id.to_string(),
            upstream_model: id.to_string(),
            kind: "cloud",
            anthropic_wire: false,
            openai_url: format!("{CLOUD_BASE_URL}{CLOUD_CHAT_PATH}"),
            anthropic_base: CLOUD_BASE_URL.to_string(),
            api_key: sources.cloud_token.clone(),
            provider_label: "ChatOSS cloud".to_string(),
        });
    }

    // (a) Local Ollama model (family:tag, incl. Ollama ":cloud" tags which the
    // signed-in daemon proxies natively).
    let host = normalize_host(if sources.ollama_host.is_empty() {
        DEFAULT_OLLAMA_HOST
    } else {
        &sources.ollama_host
    });
    Ok(Resolved {
        id: id.to_string(),
        upstream_model: id.to_string(),
        kind: "ollama",
        anthropic_wire: false,
        openai_url: format!("{}/v1/chat/completions", host),
        anthropic_base: String::new(),
        api_key: String::new(),
        provider_label: host,
    })
}

/// The --model override wins; then the exported picker default; then the
/// hard-coded default (mirrors App.tsx DEFAULT_MODEL).
pub fn effective_model_id(override_model: Option<&str>, default_model: Option<&str>) -> String {
    override_model
        .filter(|m| !m.trim().is_empty())
        .or(default_model.filter(|m| !m.trim().is_empty()))
        .unwrap_or(DEFAULT_MODEL_ID)
        .trim()
        .to_string()
}

// ─────────────────────────────────────────────────────────────────────────────
// Shared server state + bootstrap
// ─────────────────────────────────────────────────────────────────────────────

/// Managed Tauri state: the live server handles.
#[derive(Default)]
pub struct LaunchServerState {
    running: Arc<AtomicBool>,
    port: Arc<Mutex<Option<u16>>>,
    quit: Arc<AtomicBool>,
    model_override: Arc<Mutex<Option<String>>>,
}

/// Everything a connection thread needs (cloned per thread; no AppHandle — the
/// data dir is resolved once at startup so tests and the launch_e2e example
/// can construct this directly).
#[derive(Clone)]
pub struct SharedServer {
    pub data_dir: PathBuf,
    /// The app's main SQLite db (chatoss.db) — read by GET /debug/errors
    /// (postmortem card 1). A separate connection from the app's own: the
    /// server runs on its own thread, and WAL mode allows concurrent readers.
    pub db_path: PathBuf,
    pub model_override: Arc<Mutex<Option<String>>>,
    pub running: Arc<AtomicBool>,
}

/// Owned, 'static handles back into the managed LaunchServerState (a
/// tauri::State borrow can't cross a thread boundary).
#[derive(Clone)]
struct ServerHandles {
    running: Arc<AtomicBool>,
    port: Arc<Mutex<Option<u16>>>,
    quit: Arc<AtomicBool>,
}

impl SharedServer {
    fn effective_id(&self) -> String {
        let override_model = self.model_override.lock().unwrap().clone();
        let default_model = read_app_file(&self.data_dir, DEFAULT_MODEL_FILE)
            .and_then(|raw| parse_json_string(&raw));
        effective_model_id(override_model.as_deref(), default_model.as_deref())
    }
}

/// Start the local launch server (called once from Tauri setup). Always-on at
/// app startup: binding a loopback socket is free, and the CLI must find the
/// server whenever the user runs `chatoss launch` — a lazy start would need a
/// second process to poke the app, which is exactly what the CLI can't do.
/// Failures never block app startup (best-effort, logged).
pub fn start_launch_server(app: &tauri::AppHandle) {
    let dir = match app.path().app_data_dir() {
        // CHATOSS_DATA_DIR wins (self-test isolation) — see launch_server_data_dir.
        Ok(base) => launch_server_data_dir(std::env::var("CHATOSS_DATA_DIR").ok(), &base),
        Err(e) => {
            eprintln!("[chatoss] launch server: could not resolve the app-data dir: {e}");
            return;
        }
    };
    if let Err(e) = std::fs::create_dir_all(&dir) {
        eprintln!("[chatoss] launch server: could not create {}: {e}", dir.display());
        return;
    }
    // 🔴 try_state, never state(). `state()` PANICS when the type was never
    // `.manage()`d, and Tauri runs `setup` inside macOS's
    // applicationDidFinishLaunching:, where a panic cannot unwind — so that
    // panic aborts the entire app at launch instead of surfacing an error.
    // Exactly that shipped in v1.13.0–v1.14.1 (SIGABRT before the window drew).
    // Self-heal so the launch server still works even if the registration in
    // main.rs is ever dropped again (e.g. by a bad merge).
    if app.try_state::<LaunchServerState>().is_none() {
        eprintln!(
            "[chatoss] launch server: LaunchServerState was not managed; registering it now \
             (main.rs should .manage() it)"
        );
        app.manage(LaunchServerState::default());
    }
    let Some(state) = app.try_state::<LaunchServerState>() else {
        eprintln!("[chatoss] launch server: could not resolve LaunchServerState; not starting");
        return;
    };
    let shared = SharedServer {
        data_dir: dir,
        // The db lives in the app-data dir itself (db.rs open_db), one level
        // above the launch server's ChatOSS/ subfolder.
        db_path: app
            .path()
            .app_data_dir()
            .map(|base| base.join("chatoss.db"))
            .unwrap_or_default(),
        model_override: state.model_override.clone(),
        running: state.running.clone(),
    };
    let handles = ServerHandles {
        running: state.running.clone(),
        port: state.port.clone(),
        quit: state.quit.clone(),
    };
    std::thread::spawn(move || run_server(shared, Some(handles)));
}

fn run_server(shared: SharedServer, handles: Option<ServerHandles>) {
    let listener = match TcpListener::bind(("127.0.0.1", 0)) {
        Ok(l) => l,
        Err(e) => {
            eprintln!("[chatoss] launch server: could not bind 127.0.0.1: {e}");
            return;
        }
    };
    let port = match listener.local_addr() {
        Ok(addr) => addr.port(),
        Err(_) => return,
    };
    if let Some(handles) = &handles {
        *handles.port.lock().unwrap() = Some(port);
        handles.running.store(true, Ordering::SeqCst);
    }
    shared.running.store(true, Ordering::SeqCst);
    // Persist the port (both the app-data dir and the CLI's fallback path —
    // identical in a normal install; both writes are best-effort).
    let payload = json!({ "port": port }).to_string();
    let _ = std::fs::write(shared.data_dir.join(PORT_FILE), &payload);
    if let Some(alt) = cli_fallback_dir(&shared.data_dir) {
        let _ = std::fs::write(alt.join(PORT_FILE), &payload);
    }
    eprintln!("[chatoss] launch server listening on http://127.0.0.1:{port}");

    // Accept loop with a short poll so an app quit can stop us promptly.
    if listener.set_nonblocking(true).is_err() {
        // Fall back to blocking accepts; the thread dies with the process.
        loop {
            match listener.accept() {
                Ok((stream, _)) => spawn_connection(stream, shared.clone()),
                Err(_) => break,
            }
        }
        return;
    }
    loop {
        if let Some(handles) = &handles {
            if handles.quit.load(Ordering::SeqCst) {
                break;
            }
        }
        match listener.accept() {
            Ok((stream, _)) => spawn_connection(stream, shared.clone()),
            Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                std::thread::sleep(Duration::from_millis(200));
            }
            Err(_) => std::thread::sleep(Duration::from_millis(200)),
        }
    }
    if let Some(handles) = &handles {
        handles.running.store(false, Ordering::SeqCst);
        *handles.port.lock().unwrap() = None;
    }
    shared.running.store(false, Ordering::SeqCst);
    let _ = std::fs::remove_file(shared.data_dir.join(PORT_FILE));
}

/// If the server's data dir differs from the CLI's conventional discovery
/// path, the CLI needs the port file THERE too. With CHATOSS_DATA_DIR set both
/// sides resolve to the override (launch_server_data_dir), so this is None and
/// an isolated server (the self-test gate) never writes into the real app's dir.
fn cli_fallback_dir(server_dir: &Path) -> Option<PathBuf> {
    let fallback = chatoss_data_dir();
    if fallback != server_dir {
        let _ = std::fs::create_dir_all(&fallback);
        Some(fallback)
    } else {
        None
    }
}

/// Serve one accepted connection on its own thread. Public so the launch_e2e
/// example runs the PRODUCTION accept path instead of a hand-rolled copy (the
/// copy is how the O_NONBLOCK flake below came back once already).
pub fn spawn_connection(stream: TcpStream, shared: SharedServer) {
    // 🔴 CLEAR O_NONBLOCK ON THE ACCEPTED SOCKET. The listener is non-blocking so
    // the accept loop can poll for an app quit — and on macOS/BSD (unlike Linux)
    // an accepted socket INHERITS O_NONBLOCK from its listener. handle_connection
    // then does ordinary blocking reads/writes, so any read that arrives a moment
    // early returns WouldBlock, the handler treats it as a malformed request and
    // returns, and the socket is dropped with unread bytes still queued — which
    // makes the kernel send RST. The client sees "Connection reset by peer" on a
    // request the server never even parsed.
    //
    // It is timing-dependent, so it reads as a flaky test (it was: ~5-8% of full
    // `cargo test` runs, across three different launch-server tests) — but the
    // SAME code path serves real coding CLIs, where the symptom is a request that
    // resets for no visible reason.
    let _ = stream.set_nonblocking(false);
    std::thread::spawn(move || {
        let _ = handle_connection(stream, shared);
    });
}

// ─────────────────────────────────────────────────────────────────────────────
// HTTP plumbing (std-only; no server crate)
// ─────────────────────────────────────────────────────────────────────────────

#[derive(Debug, Clone, PartialEq)]
pub struct HttpRequest {
    pub method: String,
    pub path: String,
    pub headers: std::collections::HashMap<String, String>,
    pub body: Vec<u8>,
}

/// Parse one HTTP/1.1 request (request line + headers + Content-Length body).
/// Bodies are capped at 128 MB (model requests can be large — codebases in
/// context — but not unbounded).
pub fn read_http_request<R: Read>(reader: &mut R) -> std::io::Result<HttpRequest> {
    const MAX_BODY: usize = 128 * 1024 * 1024;
    let mut buf = String::new();
    // Request line.
    let mut line_reader = BufReader::new(reader);
    read_line(&mut line_reader, &mut buf)?;
    let request_line = buf.trim_end().to_string();
    if request_line.is_empty() {
        return Err(std::io::Error::new(std::io::ErrorKind::UnexpectedEof, "empty request"));
    }
    let mut parts = request_line.split_whitespace();
    let method = parts.next().unwrap_or("").to_uppercase();
    let path = parts.next().unwrap_or("").to_string();
    let mut headers = std::collections::HashMap::new();
    loop {
        buf.clear();
        read_line(&mut line_reader, &mut buf)?;
        let line = buf.trim_end();
        if line.is_empty() {
            break;
        }
        if let Some((name, value)) = line.split_once(':') {
            headers.insert(name.trim().to_ascii_lowercase(), value.trim().to_string());
        }
    }
    let content_length: usize = headers
        .get("content-length")
        .and_then(|v| v.parse().ok())
        .unwrap_or(0);
    if content_length > MAX_BODY {
        return Err(std::io::Error::new(std::io::ErrorKind::InvalidData, "body too large"));
    }
    let mut body = vec![0u8; content_length];
    if content_length > 0 {
        line_reader.read_exact(&mut body)?;
    }
    Ok(HttpRequest { method, path, headers, body })
}

fn read_line<'a, R: Read>(reader: &mut BufReader<&'a mut R>, buf: &mut String) -> std::io::Result<()> {
    buf.clear();
    reader.read_line(buf).map(|_| ())
}

/// A one-shot HTTP/1.1 chunked-encoding SSE writer (Connection: close).
pub struct SseWriter<'a> {
    stream: &'a mut TcpStream,
    pending: String,
}

impl<'a> SseWriter<'a> {
    pub fn new(stream: &'a mut TcpStream) -> Self {
        SseWriter { stream, pending: String::new() }
    }

    /// Write the response head for an SSE body.
    ///
    /// 🔴 `Transfer-Encoding: chunked` is what makes the body's framing REAL. The
    /// body has always been written as HTTP/1.1 chunks (hex size lines, the
    /// `0\r\n\r\n` last-chunk) but the head never said so, so every client read a
    /// close-delimited body: the size lines arrived as SSE text (lenient parsers
    /// skipped them — and a size line landing between a passthrough event's
    /// `event:` and `data:` lines split that event), and a stream the server cut
    /// off mid-answer was indistinguishable from one that finished. With the
    /// header, a body that ends without its last-chunk is a transfer ERROR the
    /// client cannot mistake for a completion (see the serve_* failure paths).
    pub fn write_head(&mut self, status: u16) -> std::io::Result<()> {
        let reason = status_reason(status);
        self.stream.write_all(
            format!(
                "HTTP/1.1 {status} {reason}\r\nContent-Type: text/event-stream\r\nCache-Control: no-cache\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n"
            )
            .as_bytes(),
        )
    }

    /// Write one SSE frame (already ends with a newline) as a chunk, batched
    /// with any pending frames (one syscall per flush, not per token).
    pub fn write_frame(&mut self, frame: &str) -> std::io::Result<()> {
        self.pending.push_str(frame);
        if self.pending.len() >= 32 * 1024 {
            return self.flush_pending();
        }
        Ok(())
    }

    /// Flush buffered frames; no-op when nothing is pending.
    pub fn flush(&mut self) -> std::io::Result<()> {
        self.flush_pending()
    }

    fn flush_pending(&mut self) -> std::io::Result<()> {
        if self.pending.is_empty() {
            return Ok(());
        }
        self.stream.write_all(format!("{:x}\r\n", self.pending.len()).as_bytes())?;
        self.stream.write_all(self.pending.as_bytes())?;
        self.stream.write_all(b"\r\n")?;
        self.pending.clear();
        self.stream.flush()
    }

    /// End the chunked body (flush any pending frames first).
    pub fn finish(&mut self) -> std::io::Result<()> {
        self.flush_pending()?;
        self.stream.write_all(b"0\r\n\r\n")?;
        self.stream.flush()
    }
}

fn status_reason(status: u16) -> &'static str {
    match status {
        200 => "OK",
        400 => "Bad Request",
        403 => "Forbidden",
        404 => "Not Found",
        405 => "Method Not Allowed",
        429 => "Too Many Requests",
        500 => "Internal Server Error",
        502 => "Bad Gateway",
        _ => "Error",
    }
}

fn write_json_response(stream: &mut TcpStream, status: u16, body: &Value) {
    let payload = body.to_string();
    let _ = write!(
        stream,
        "HTTP/1.1 {status} {}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{payload}",
        status_reason(status),
        payload.len(),
    );
    let _ = stream.flush();
}

/// Accumulates raw bytes and yields complete `\n`-terminated lines (SSE
/// upstreams stream raw byte chunks, not lines).
#[derive(Default)]
pub struct LineBuf {
    buf: Vec<u8>,
}

impl LineBuf {
    pub fn push(&mut self, bytes: &[u8]) -> Vec<String> {
        let mut lines = Vec::new();
        for &b in bytes {
            self.buf.push(b);
            if b == b'\n' {
                let line = String::from_utf8_lossy(&self.buf).into_owned();
                self.buf.clear();
                lines.push(line);
            }
        }
        lines
    }
    /// Any trailing bytes without a terminating newline (flush at EOF).
    pub fn flush(&mut self) -> Option<String> {
        if self.buf.is_empty() {
            None
        } else {
            let line = String::from_utf8_lossy(&self.buf).into_owned();
            self.buf.clear();
            Some(line)
        }
    }
}

/// The JSON payload of one SSE `data:` line; None for anything else (event
/// names, comments, blank lines, the `[DONE]` sentinel, unparseable data).
fn sse_data_json(line: &str) -> Option<Value> {
    let data = line.strip_prefix("data:")?.trim();
    if data.is_empty() || data == "[DONE]" {
        return None;
    }
    serde_json::from_str(data).ok()
}

/// A chat-completions passthrough line that reports a failure (see
/// openai_chunk_failure). Only a line that literally contains `"error"` is
/// parsed at all — the passthrough otherwise forwards bytes untouched, and most
/// lines are token deltas.
fn passthrough_line_failure(line: &str) -> Option<StreamFailure> {
    if !line.contains("\"error\"") {
        return None;
    }
    sse_data_json(line).as_ref().and_then(openai_chunk_failure)
}

// ─────────────────────────────────────────────────────────────────────────────
// Routing
// ─────────────────────────────────────────────────────────────────────────────

/// Read the recent debug_errors rows straight from chatoss.db (postmortem
/// card 1). Err = the log could not be read, with the reason — kept DISTINCT
/// from "no errors captured": this endpoint exists to make failures visible,
/// and answering an empty list for a locked, missing or pre-table db was a
/// false "all clear" from the one place agents look for evidence.
fn read_debug_errors_from_db(db_path: &Path) -> Result<Vec<Value>, String> {
    // 🔴 READ_ONLY, never the default READ_WRITE|CREATE: a request that lands
    // before the app has ever created its db must not leave a stray,
    // schema-less chatoss.db behind for db.rs to open later. NO_MUTEX: this
    // connection lives and dies on one thread.
    let conn = rusqlite::Connection::open_with_flags(
        db_path,
        rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY | rusqlite::OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )
    .map_err(|e| format!("could not open {}: {e}", db_path.display()))?;
    // The app writes this db from its own connection; wait briefly on a lock
    // instead of reporting SQLITE_BUSY as "no errors".
    conn.busy_timeout(Duration::from_millis(1000))
        .map_err(|e| format!("could not set the busy timeout: {e}"))?;
    let mut stmt = conn
        .prepare(
            "SELECT id, message, stack, source, app_version, created_at
             FROM debug_errors ORDER BY id DESC LIMIT 100",
        )
        .map_err(|e| format!("could not query debug_errors: {e}"))?;
    let rows = stmt
        .query_map([], |row| {
            Ok(json!({
                "id": row.get::<_, i64>(0)?,
                "message": row.get::<_, String>(1)?,
                "stack": row.get::<_, Option<String>>(2)?,
                "source": row.get::<_, Option<String>>(3)?,
                "appVersion": row.get::<_, Option<String>>(4)?,
                "createdAt": row.get::<_, i64>(5)?,
            }))
        })
        .map_err(|e| format!("could not read debug_errors: {e}"))?;
    rows.collect::<Result<Vec<Value>, _>>()
        .map_err(|e| format!("could not read a debug_errors row: {e}"))
}

/// Is a Host header one of this server's own loopback names — `127.0.0.1`,
/// `localhost` or `[::1]`, with an optional numeric port? Pure.
pub fn is_loopback_host(value: &str) -> bool {
    let host = value.trim();
    let (name, port) = match host.strip_prefix('[') {
        // An IPv6 literal is bracketed in a Host header: `[::1]` / `[::1]:8080`.
        Some(rest) => {
            let Some((inner, after)) = rest.split_once(']') else { return false };
            let port = match after {
                "" => None,
                _ => match after.strip_prefix(':') {
                    Some(port) => Some(port),
                    None => return false,
                },
            };
            (inner, port)
        }
        None => match host.split_once(':') {
            Some((name, port)) => (name, Some(port)),
            None => (host, None),
        },
    };
    if let Some(port) = port {
        if port.is_empty() || port.len() > 5 || !port.bytes().all(|b| b.is_ascii_digit()) {
            return false;
        }
    }
    name == "127.0.0.1" || name == "::1" || name.eq_ignore_ascii_case("localhost")
}

/// Why a request must be refused before it is routed (see handle_connection):
/// it came from a web page (any `Origin` header, `null` included), or it is
/// addressed to a name that is not this machine's loopback (DNS rebinding), or
/// it names no host at all. None = serve it. Pure.
pub fn foreign_request_rejection(headers: &HashMap<String, String>) -> Option<String> {
    if headers.contains_key("origin") {
        return Some(
            "The ChatOSS local server does not accept requests from web pages (the request carried an Origin header)."
                .to_string(),
        );
    }
    match headers.get("host") {
        Some(host) if is_loopback_host(host) => None,
        Some(host) => Some(format!(
            "The ChatOSS local server only answers requests addressed to 127.0.0.1, localhost or [::1] (this one was addressed to \"{}\").",
            host.chars().take(120).collect::<String>()
        )),
        None => Some("The ChatOSS local server requires a Host header.".to_string()),
    }
}

/// Serve ONE accepted connection. Public so the launch_e2e example (and the
/// integration tests) can drive the exact production request path without a
/// Tauri app.
pub fn handle_connection(mut stream: TcpStream, shared: SharedServer) -> std::io::Result<()> {
    // 🔴 FIRST, before any read: clear O_NONBLOCK on this socket. On macOS/BSD
    // an accepted socket inherits the flag from a non-blocking listener (the
    // postmortem's "Connection reset by peer" flake — see spawn_connection,
    // which clears it too). This function is pub, and the launch_e2e example
    // once fed it sockets straight from its own non-blocking accept loop,
    // re-creating exactly that bug outside production. Living here, the fix
    // holds for every caller, present and future.
    let _ = stream.set_nonblocking(false);
    // Refuse non-loopback peers (the listener binds 127.0.0.1; this is
    // defense-in-depth against socket rebinding).
    if let Ok(peer) = stream.peer_addr() {
        if !matches!(peer.ip(), IpAddr::V4(v4) if v4.is_loopback()) {
            write_json_response(
                &mut stream,
                403,
                &json!({ "error": { "message": "The ChatOSS local server only accepts connections from this machine." } }),
            );
            return Ok(());
        }
    }
    let _ = stream.set_read_timeout(Some(Duration::from_secs(600)));
    let _ = stream.set_write_timeout(Some(Duration::from_secs(600)));
    let mut read_half = stream.try_clone()?;
    let request = match read_http_request(&mut read_half) {
        Ok(req) => req,
        Err(e) => {
            write_json_response(
                &mut stream,
                400,
                &json!({ "error": { "message": format!("Malformed request: {e}") } }),
            );
            return Ok(());
        }
    };
    // 🔴 Loopback is not the whole boundary: a WEB PAGE runs on this machine
    // too. Any site the user visits can fire a no-cors "simple" POST (text/plain
    // body — which this server parses as JSON whatever the content-type) at
    // http://127.0.0.1:<port>/v1/…, spending the user's cloud session or API
    // keys, or rewrite /launch/configure; and via DNS rebinding a page can READ
    // the answers too. Browsers always send Origin on those cross-site requests
    // and the rebound name as Host, and no real client of this server sends
    // either: captured from codex 0.153.4 — `host: 127.0.0.1:<port>`, no Origin
    // (it does send `originator`, hence the exact header name); the chatoss CLI
    // sends `Host: 127.0.0.1:{port}`; the app itself talks to this server over
    // Tauri commands, never fetch.
    if let Some(reason) = foreign_request_rejection(&request.headers) {
        write_json_response(&mut stream, 403, &json!({ "error": { "message": reason, "type": "permission_error" } }));
        return Ok(());
    }
    let path = request.path.split('?').next().unwrap_or("").to_string();
    match (request.method.as_str(), path.as_str()) {
        ("GET", "/") => {
            write_json_response(
                &mut stream,
                200,
                &json!({
                    "name": "ChatOSS local model server",
                    "docs": "https://chatoss.ai",
                    "endpoints": ["/v1/chat/completions", "/v1/messages", "/v1/responses", "/v1/models", "/health"],
                }),
            );
        }
        ("GET", "/health") => {
            write_json_response(&mut stream, 200, &json!({ "ok": true }));
        }
        // Card 1: the always-on webview error log, queryable by any agent
        // (`curl http://127.0.0.1:<port>/debug/errors`). Opens its OWN
        // short-lived read-only connection to chatoss.db — WAL allows
        // concurrent readers, and the server thread must never touch the app's
        // shared DbState. When the log cannot be read the answer is still 200
        // (the endpoint worked) but carries `unavailable: <reason>`, so a
        // caller can tell "none captured" from "could not read".
        ("GET", "/debug/errors") => {
            let body = match read_debug_errors_from_db(&shared.db_path) {
                Ok(errors) => json!({ "errors": errors }),
                Err(reason) => json!({ "errors": [], "unavailable": reason }),
            };
            write_json_response(&mut stream, 200, &body);
        }
        ("GET", "/v1/models") => {
            // Advertise EVERY ChatOSS model (recent-first), so a `/models`
            // browser inside the CLI lists the user's real models instead of a
            // single opaque "ChatOSS model" row. The legacy alias stays last so
            // an older config that pinned it keeps resolving.
            let id = shared.effective_id();
            let sources = read_model_sources(&shared.data_dir);
            // 🔴 context_length / max_context_window_tokens: SAME number under two
            // keys (harmless duplication — different CLIs read different keys off
            // a /v1/models row), sourced live from Ollama per entry and cached for
            // the process (see ollama_context_length), OMITTED when unknown. This
            // is what lets a CLI browsing /models directly — rather than through
            // its generated config — still self-manage its context.
            let ollama_host = normalize_host(if sources.ollama_host.is_empty() {
                DEFAULT_OLLAMA_HOST
            } else {
                &sources.ollama_host
            });
            let mut data: Vec<Value> = tauri::async_runtime::block_on(async {
                let mut rows = Vec::new();
                for entry in read_model_catalog(&shared.data_dir) {
                    let mut row = json!({
                        "id": model_slug(&entry.id),
                        "object": "model",
                        "created": 0,
                        "owned_by": "chatoss",
                        "name": entry.display(),
                        "chatoss_id": entry.id,
                    });
                    if let Ok(resolved) = resolve_model(&entry.id, &sources) {
                        if resolved.kind == "ollama" {
                            if let Some(len) = ollama_context_length(&ollama_host, &resolved.upstream_model).await {
                                row["context_length"] = json!(len);
                                row["max_context_window_tokens"] = json!(len);
                            }
                        }
                    }
                    rows.push(row);
                }
                rows
            });
            let alias_aliases = match resolve_model(&id, &sources) {
                Ok(resolved) => json!([MODEL_ALIAS, resolved.upstream_model, resolved.id]),
                Err(_) => json!([MODEL_ALIAS]),
            };
            // 🔴 Registered per-launch handles are advertised too, self-describing
            // ("<model> · reasoning <level>"): a CLI that validates its --model
            // against this list (or a user browsing /models inside the CLI) must
            // find the handle the launcher told the agent to use, and it must
            // say WHY it is there rather than surfacing an opaque id.
            // Only handles still inside the retention window: a stale record (an
            // old session's leftover the next registration will prune) must not
            // keep churning the model list of every CLI that reloads it.
            let catalog = read_model_catalog(&shared.data_dir);
            let now = now_ms();
            for record in read_launch_records(&shared.data_dir)
                .into_iter()
                .filter(|record| is_recent_launch(record, now))
            {
                let label = if record.model.trim().is_empty() {
                    "ChatOSS model".to_string()
                } else {
                    catalog
                        .iter()
                        .find(|entry| entry.id == record.model)
                        .map(|entry| entry.display().to_string())
                        .unwrap_or_else(|| record.model.clone())
                };
                data.push(json!({
                    "id": record.handle,
                    "object": "model",
                    "created": 0,
                    "owned_by": "chatoss",
                    "name": format!("{label} · reasoning {}", record.effort),
                    "chatoss_id": record.model,
                }));
            }
            data.push(json!({
                "id": MODEL_ALIAS,
                "object": "model",
                "created": 0,
                "owned_by": "chatoss",
                "name": "ChatOSS model",
                "aliases": alias_aliases,
            }));
            write_json_response(&mut stream, 200, &json!({ "object": "list", "data": data }));
        }
        // The `chatoss launch` picker's model list: the user's ChatOSS models
        // (recent-first) plus which one is currently the picker default.
        ("GET", "/launch/models") => {
            let selected = shared.effective_id();
            let models: Vec<Value> = read_model_catalog(&shared.data_dir)
                .into_iter()
                .map(|entry| {
                    json!({
                        "id": entry.id,
                        "label": entry.display(),
                        "provider": entry.provider,
                        "slug": model_slug(&entry.id),
                    })
                })
                .collect();
            write_json_response(
                &mut stream,
                200,
                &json!({ "models": models, "selected": selected }),
            );
        }
        ("POST", "/v1/chat/completions") => {
            let shared = shared.clone();
            tauri::async_runtime::block_on(async move {
                serve_chat_completions(stream, request, shared).await;
            });
        }
        ("POST", "/v1/messages") => {
            let shared = shared.clone();
            tauri::async_runtime::block_on(async move {
                serve_messages(stream, request, shared).await;
            });
        }
        ("POST", RESPONSES_PATH) => {
            let shared = shared.clone();
            tauri::async_runtime::block_on(async move {
                serve_responses(stream, request, shared).await;
            });
        }
        ("POST", "/launch/configure") => {
            // The launch request. Schema (postmortem card 11):
            //   { "model": string | null, "effort": "low|medium|high|max" | null }
            // `model` pins the picker default (the legacy behaviour). `effort`
            // — when present — additionally registers THIS launch under a
            // fresh per-launch handle, returned as `launch` in the response:
            // the caller tells the coding CLI to use that handle as its model
            // id, so the agent carries its own effort on every request instead
            // of inheriting the model→effort map. The map stays the fallback.
            let body: Value = serde_json::from_slice(&request.body).unwrap_or(Value::Null);
            let model = body.get("model").and_then(Value::as_str).map(|s| s.trim().to_string()).filter(|s| !s.is_empty());
            let effort = body
                .get("effort")
                .and_then(Value::as_str)
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty());
            // 🔴 An unknown effort level is a typo, never a guess: answering it
            // would silently change how the model reasons for the whole session.
            if let Some(level) = effort.as_deref().filter(|level| !valid_effort(level)) {
                write_json_response(
                    &mut stream,
                    400,
                    &json!({
                        "error": {
                            "message": format!("\"{level}\" is not a reasoning effort. Use low, medium, high, or max."),
                            "type": "invalid_request_error"
                        }
                    }),
                );
                return Ok(());
            }
            *shared.model_override.lock().unwrap() = model.clone();
            let _ = std::fs::create_dir_all(&shared.data_dir);
            let _ = std::fs::write(
                shared.data_dir.join(MODEL_OVERRIDE_FILE),
                json!(model).to_string(),
            );
            // "" = "follow the picker default": a launch that chose an effort
            // but no model tracks the app's default model per request.
            let launch = effort.map(|level| {
                let handle = register_launch(&shared.data_dir, model.as_deref().unwrap_or(""), &level);
                (handle, level)
            });
            let mut status = tauri::async_runtime::block_on(status_body(&shared));
            if let Some((handle, level)) = &launch {
                status["launch"] = json!(handle);
                status["launchEffort"] = json!(level);
            }
            write_json_response(&mut stream, 200, &status);
        }
        (method, _) if method != "GET" && method != "POST" => {
            write_json_response(&mut stream, 405, &json!({ "error": { "message": format!("Method {method} not allowed.") } }));
        }
        _ => {
            write_json_response(&mut stream, 404, &json!({ "error": { "message": format!("Unknown path {}", request.path) } }));
        }
    }
    Ok(())
}

async fn status_body(shared: &SharedServer) -> Value {
    let id = shared.effective_id();
    let sources = read_model_sources(&shared.data_dir);
    let host = normalize_host(if sources.ollama_host.is_empty() {
        DEFAULT_OLLAMA_HOST
    } else {
        &sources.ollama_host
    });
    let override_model = shared.model_override.lock().unwrap().clone();
    let mut body = json!({
        "running": true,
        "model": id,
        "modelOverride": override_model,
        "ollamaHost": host,
    });
    // 🔴 This is the ONLY channel `chatoss launch`'s CLI process has for the
    // model's real context window: that process is a separate binary that only
    // ever talks to this server over plain HTTP (see cli_main/http_roundtrip),
    // so it has no ModelSources/resolve_model of its own. cli_main reads
    // `contextLength` back out of THIS response and hands it to
    // codex_config_toml / opencode_config. Only sourced for Ollama (see
    // ollama_context_length) and omitted entirely when unknown — never guessed.
    if let Ok(resolved) = resolve_model(&id, &sources) {
        if resolved.kind == "ollama" {
            if let Some(context_length) = ollama_context_length(&host, &resolved.upstream_model).await {
                body["contextLength"] = json!(context_length);
            }
        }
    }
    body
}

// ─────────────────────────────────────────────────────────────────────────────
// Upstream plumbing
// ─────────────────────────────────────────────────────────────────────────────

fn shared_client() -> &'static reqwest::Client {
    static CLIENT: std::sync::OnceLock<reqwest::Client> = std::sync::OnceLock::new();
    CLIENT.get_or_init(|| reqwest::Client::builder().build().unwrap_or_default())
}

fn context_length_cache() -> &'static Mutex<HashMap<String, Option<u64>>> {
    static CACHE: std::sync::OnceLock<Mutex<HashMap<String, Option<u64>>>> = std::sync::OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

/// Ask a local Ollama daemon for a model's real context window, once per
/// process (mirrors `src/lib/ollama.ts`'s `getModelInfo` — same endpoint, same
/// field, same "cache once, never re-derive" policy).
///
/// 🔴 WHY THIS EXISTS. A 2026-08 postmortem: Codex logged "Model metadata for
/// chatoss-l-… not found. Defaulting to fallback metadata" and declared a
/// context window of 258,400 tokens while the real model was overflowing near
/// 1,048,576 — the CLI had no idea how much room it actually had, never
/// compacted, and ran a single 37-minute turn straight into `prompt too long`.
/// Ollama's own daemon knows the real number; a proxy that can ask for it and
/// doesn't is the reason the CLI had to guess.
///
/// Cached PER (host, model) for the life of the process — a failed or unknown
/// lookup is cached as `None` too, so a daemon that is down does not turn every
/// `/v1/models` or launch into a repeated round trip. `None` is returned (never
/// a guessed number) when the daemon is unreachable, the model is unknown to
/// it, or the response has no `*.context_length` key — a wrong context window
/// is worse than an absent one.
pub async fn ollama_context_length(host: &str, model: &str) -> Option<u64> {
    let key = format!("{host}\u{0}{model}");
    if let Some(cached) = context_length_cache().lock().unwrap().get(&key) {
        return *cached;
    }
    let value = fetch_ollama_context_length(host, model).await;
    context_length_cache().lock().unwrap().insert(key, value);
    value
}

async fn fetch_ollama_context_length(host: &str, model: &str) -> Option<u64> {
    let url = format!("{}/api/show", host.trim_end_matches('/'));
    // 🔴 A short, explicit timeout — NOT shared_client()'s default (unbounded,
    // correctly so for real chat completions, which can legitimately run
    // minutes). This probe rides on the CRITICAL PATH of `/launch/configure`,
    // which `chatoss launch` waits on synchronously before it will even spawn
    // the coding CLI: an Ollama daemon that accepts the connection but never
    // answers (a stuck/overloaded daemon, not a down one — a down one fails
    // fast on connection refused already) would otherwise hang the ENTIRE
    // launch, exactly the kind of silent hang this whole feature set exists to
    // stop CLIs from causing. A missed context window is recoverable; a launch
    // that never starts is not.
    let response = shared_client()
        .post(&url)
        .json(&json!({ "model": model }))
        .timeout(Duration::from_secs(3))
        .send()
        .await
        .ok()?;
    if !response.status().is_success() {
        return None;
    }
    let body: Value = response.json().await.ok()?;
    context_length_from_show_response(&body)
}

/// Pull `model_info["<arch>.context_length"]` out of an Ollama `/api/show`
/// body. Split out from the HTTP call so the parsing itself is pure and
/// unit-tested. Prefers the key namespaced by `general.architecture` (the same
/// preference order as `src/lib/ollama.ts`'s `getModelInfo`); falls back to any
/// `*.context_length` key so a model whose architecture string does not match
/// its own key still resolves. Requires a positive value — Ollama would not
/// report a real model at 0 tokens, so a 0 or negative reading means the field
/// was probably present but not what we think it is.
fn context_length_from_show_response(body: &Value) -> Option<u64> {
    let info = body.get("model_info")?.as_object()?;
    let arch = info.get("general.architecture").and_then(Value::as_str).unwrap_or("");
    let preferred = format!("{arch}.context_length");
    let value = if !arch.is_empty() {
        info.get(&preferred).and_then(Value::as_u64).or_else(|| {
            info.iter().find_map(|(k, v)| if k.ends_with(".context_length") { v.as_u64() } else { None })
        })
    } else {
        info.iter().find_map(|(k, v)| if k.ends_with(".context_length") { v.as_u64() } else { None })
    };
    value.filter(|n| *n > 0)
}

/// Build the upstream POST for an OpenAI-wire request, attaching the right
/// auth headers per backing kind. Never sends keys to anything but the
/// resolved upstream URL.
fn build_openai_upstream(resolved: &Resolved, body: &Value) -> reqwest::RequestBuilder {
    let builder = shared_client().post(&resolved.openai_url).json(body);
    match resolved.kind {
        "custom" => {
            if !resolved.api_key.trim().is_empty() {
                builder.header("Authorization", format!("Bearer {}", resolved.api_key))
            } else {
                builder
            }
        }
        "cloud" => builder
            .header("Authorization", format!("Bearer {}", resolved.api_key))
            .header("x-chatoss-app", "desktop"),
        _ => builder,
    }
}

/// Build the upstream POST for an Anthropic-wire request. Both x-api-key and
/// authorization are sent (Anthropic's own API reads x-api-key; the chatoss.ai
/// cloud passthrough authenticates with the Supabase bearer).
fn build_anthropic_upstream(resolved: &Resolved, url: &str, body: &Value) -> reqwest::RequestBuilder {
    shared_client()
        .post(url)
        .json(body)
        .header("Content-Type", "application/json")
        .header("anthropic-version", "2023-06-01")
        .header("x-api-key", &resolved.api_key)
        .header("authorization", format!("Bearer {}", resolved.api_key))
}

/// A bounded, readable message from an upstream error body (never dumps a
/// whole HTML page into a CLI). Takes ownership: `text()` consumes the
/// response, and the callers never use it again.
async fn upstream_error_detail(response: reqwest::Response) -> String {
    let status = response.status().as_u16();
    let content_type = response
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_ascii_lowercase();
    let body = response.text().await.unwrap_or_default();
    let detail = if content_type.contains("text/html") {
        String::new()
    } else {
        // Prefer an embedded JSON error message over the raw body.
        let parsed: Option<Value> = serde_json::from_str(body.trim()).ok();
        parsed
            .and_then(|v| {
                v.pointer("/error/message")
                    .and_then(Value::as_str)
                    .or_else(|| v.get("message").and_then(Value::as_str))
                    .map(|s| s.to_string())
            })
            .unwrap_or_else(|| body.trim().to_string())
    };
    let bounded: String = detail.chars().take(600).collect();
    if bounded.is_empty() {
        format!("HTTP {status}")
    } else {
        format!("HTTP {status}: {bounded}")
    }
}

/// Phrases that mean "the prompt no longer fits the context window," however
/// the upstream labelled the response. Matched case-insensitively against
/// `detail` — the postmortem strings verbatim (`prompt too long` is Ollama's
/// own wording; the other three are common OpenAI-compatible phrasings).
const CONTEXT_OVERFLOW_PHRASES: [&str; 4] =
    ["prompt too long", "exceeded max context", "context window", "too many tokens"];

/// Turn an upstream failure into the (status, body) this server sends back.
///
/// 🔴 WHY THIS EXISTS. Every one of the six call sites below used to hardcode
/// HTTP 502 regardless of the real upstream status — so a fatal upstream `400
/// prompt too long` reached Codex as a retryable 502, and Codex retried the
/// same 1M-token prompt ~71 times with no backoff (the run that burned an
/// 8-agent quota in 51 minutes). A coding CLI's retry ladder decides "retry"
/// vs "give up and compact" from the status code, so the real one has to
/// survive the trip through this proxy.
///
/// Pure; takes the status BEFORE the body is consumed (the caller must read
/// `response.status()` before handing `response` to `upstream_error_detail`,
/// which takes it by value) and the already-bounded `detail` text
/// `upstream_error_detail` produced.
///
/// - Forwards the upstream status verbatim when it is a real 4xx/5xx; falls
///   back to 502 only when there is no upstream status at all (a transport
///   failure never reaches this function) or the upstream sent something
///   outside 400..=599 (a redirect etc. — not a status a JSON error body can
///   honestly represent).
/// - A context-overflow phrase in `detail` FORCES 400 / invalid_request_error
///   even if the upstream mislabelled it (some upstreams report an overflow as
///   a 500) — a context overflow must never look retryable.
/// - Otherwise the `type` is chosen from the final status so a CLI's retry
///   ladder can act on it: 429 → rate_limit_error, 401/403 →
///   authentication_error, 400/413/422 → invalid_request_error, else
///   api_error (unchanged from today's behavior).
pub fn upstream_error_response(status: Option<u16>, detail: &str) -> (u16, Value) {
    let lower = detail.to_ascii_lowercase();
    if CONTEXT_OVERFLOW_PHRASES.iter().any(|phrase| lower.contains(phrase)) {
        return (400, json!({ "message": detail, "type": "invalid_request_error" }));
    }
    let forwarded = status.filter(|s| (400..=599).contains(s)).unwrap_or(502);
    let error_type = match forwarded {
        429 => "rate_limit_error",
        401 | 403 => "authentication_error",
        400 | 413 | 422 => "invalid_request_error",
        _ => "api_error",
    };
    (forwarded, json!({ "message": detail, "type": error_type }))
}

// ─────────────────────────────────────────────────────────────────────────────
// POST /v1/chat/completions
// ─────────────────────────────────────────────────────────────────────────────

async fn serve_chat_completions(mut stream: TcpStream, request: HttpRequest, shared: SharedServer) {
    let body: Value = match serde_json::from_slice(&request.body) {
        Ok(v) => v,
        Err(_) => {
            write_json_response(
                &mut stream,
                400,
                &json!({ "error": { "message": "The request body is not valid JSON.", "type": "invalid_request_error" } }),
            );
            return;
        }
    };
    // The model the CLI asked for wins over the picker default — that is what
    // makes switching models INSIDE the CLI (opencode `/models`, codex
    // `/model`) actually change the backing model. Falls back to the picker
    // default for an empty id or the legacy `chatoss-model` alias. A
    // per-launch HANDLE additionally carries that launch's own effort.
    let launch_request = requested_launch(
        body.get("model").and_then(Value::as_str),
        &shared.data_dir,
        &shared.effective_id(),
    );
    let id = launch_request.model.clone();
    let sources = read_model_sources(&shared.data_dir);
    let resolved = match resolve_model(&id, &sources) {
        Ok(r) => r,
        Err(message) => {
            write_json_response(&mut stream, 400, &json!({ "error": { "message": message, "type": "invalid_request_error" } }));
            return;
        }
    };

    if resolved.anthropic_wire {
        // OpenAI in → Anthropic upstream: translate the request, stream back
        // translated chunks (aggregate them when the client asked for JSON).
        let upstream_body = openai_request_to_anthropic(&body, &resolved.upstream_model);
        let url = format!("{}{}", resolved.anthropic_base, ANTHROPIC_MESSAGES_PATH);
        let response = match build_anthropic_upstream(&resolved, &url, &upstream_body).send().await {
            Ok(r) => r,
            Err(e) => {
                write_json_response(&mut stream, 502, &json!({ "error": { "message": format!("Could not reach the model provider: {e}"), "type": "api_error" } }));
                return;
            }
        };
        if !response.status().is_success() {
            let upstream_status = response.status().as_u16();
            let detail = upstream_error_detail(response).await;
            let (status, error) = upstream_error_response(Some(upstream_status), &detail);
            write_json_response(&mut stream, status, &json!({ "error": error }));
            return;
        }
        let wants_stream = body.get("stream").and_then(Value::as_bool).unwrap_or(false);
        let mut translator = AnthropicToOpenai::new(&id);
        let mut writer_opt: Option<SseWriter> = None;
        if wants_stream {
            let mut writer = SseWriter::new(&mut stream);
            if writer.write_head(200).is_err() {
                return;
            }
            let _ = writer.flush();
            writer_opt = Some(writer);
        }
        // 🔴 A broken stream is a FAILURE, never a finished answer — see
        // "Mid-stream failures" in launch_translate.rs.
        let mut failure: Option<StreamFailure> = None;
        let mut line_buf = LineBuf::default();
        let mut byte_stream = response.bytes_stream();
        use futures_util::StreamExt;
        'read: while let Some(chunk) = byte_stream.next().await {
            let bytes = match chunk {
                Ok(b) => b,
                Err(e) => {
                    failure = Some(StreamFailure::transport(e));
                    break;
                }
            };
            for line in line_buf.push(&bytes) {
                let Some(event) = sse_data_json(&line) else { continue };
                if let Some(upstream_failure) = anthropic_event_failure(&event) {
                    failure = Some(upstream_failure);
                    break 'read;
                }
                for frame in translator.feed(&event) {
                    if let Some(writer) = writer_opt.as_mut() {
                        if writer.write_frame(&frame).is_err() {
                            return;
                        }
                    }
                }
            }
            // Flush per upstream network chunk so the CLI sees tokens promptly.
            if let Some(writer) = writer_opt.as_mut() {
                if writer.flush().is_err() {
                    return;
                }
            }
        }
        if failure.is_none() {
            if let Some(event) = line_buf.flush().as_deref().and_then(sse_data_json) {
                failure = anthropic_event_failure(&event);
                if failure.is_none() {
                    for frame in translator.feed(&event) {
                        if let Some(writer) = writer_opt.as_mut() {
                            if writer.write_frame(&frame).is_err() {
                                return;
                            }
                        }
                    }
                }
            }
        }
        if let Some(failure) = failure {
            match writer_opt.as_mut() {
                // chat-completions' failure: an error chunk, no finish chunk, no
                // [DONE], and the chunked body deliberately left UNTERMINATED
                // (no writer.finish()) so the transfer itself fails.
                Some(writer) => {
                    let _ = writer.write_frame(&openai_error_chunk(&failure));
                    let _ = writer.flush();
                }
                None => write_json_response(&mut stream, 502, &json!({ "error": openai_error_object(&failure) })),
            }
            return;
        }
        let closing = translator.finish();
        if let Some(writer) = writer_opt.as_mut() {
            for frame in closing {
                if writer.write_frame(&frame).is_err() {
                    return;
                }
            }
            let _ = writer.finish();
        } else {
            // Non-streaming client: aggregate into a full chat.completion.
            write_json_response(&mut stream, 200, &translator.completion());
        }
        return;
    }

    // OpenAI in → OpenAI upstream: rewrite the model id and passthrough.
    let mut upstream_body = body.clone();
    upstream_body["model"] = Value::String(resolved.upstream_model.clone());
    let injected = inject_reasoning_effort(
        &mut upstream_body,
        &resolved,
        resolve_effort(&shared.data_dir, &launch_request),
    );
    // 🔴 opencode speaks this dialect directly (no translator sits between the
    // client and this upstream body), so this is the one native-OpenAI-wire
    // request path that never got `stream_options.include_usage` — see
    // apply_include_usage.
    apply_include_usage(&mut upstream_body, resolved.kind);
    let wants_stream = upstream_body.get("stream").and_then(Value::as_bool).unwrap_or(false);
    let response = match send_openai_upstream(&resolved, &mut upstream_body, injected).await {
        Ok(r) => r,
        Err(UpstreamFailure::Transport(e)) => {
            write_json_response(&mut stream, 502, &json!({ "error": { "message": format!("Could not reach the model provider: {e}"), "type": "api_error" } }));
            return;
        }
        Err(UpstreamFailure::Status { status: upstream_status, detail }) => {
            let (status, error) = upstream_error_response(Some(upstream_status), &detail);
            write_json_response(&mut stream, status, &json!({ "error": error }));
            return;
        }
    };
    let upstream_content_type = response
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("application/json")
        .to_string();
    let is_sse = upstream_content_type.contains("text/event-stream");
    if !wants_stream || !is_sse {
        // Plain JSON passthrough (with the model id rewritten).
        let mut payload: Value = match response.json::<Value>().await {
            Ok(v) => v,
            Err(e) => {
                write_json_response(&mut stream, 502, &json!({ "error": { "message": format!("Upstream returned a malformed response: {e}"), "type": "api_error" } }));
                return;
            }
        };
        if let Some(obj) = payload.as_object_mut() {
            obj.insert("model".to_string(), Value::String(id.clone()));
        }
        write_json_response(&mut stream, 200, &payload);
        return;
    }
    // SSE passthrough: forward each upstream line as its own chunk.
    let mut writer = SseWriter::new(&mut stream);
    if writer.write_head(200).is_err() {
        return;
    }
    let _ = writer.flush();
    // 🔴 Forwarding bytes is not the same as forwarding the OUTCOME: a broken
    // upstream used to end in writer.finish() — a clean end of body — so the CLI
    // saw a well-formed stream stop and took the fragment as its answer.
    let mut failure: Option<StreamFailure> = None;
    let mut line_buf = LineBuf::default();
    let mut byte_stream = response.bytes_stream();
    use futures_util::StreamExt;
    'read: while let Some(chunk) = byte_stream.next().await {
        let bytes = match chunk {
            Ok(b) => b,
            Err(e) => {
                failure = Some(StreamFailure::transport(e));
                break;
            }
        };
        for line in line_buf.push(&bytes) {
            if let Some(upstream_failure) = passthrough_line_failure(&line) {
                failure = Some(upstream_failure);
                break 'read;
            }
            if writer.write_frame(&line).is_err() {
                return;
            }
        }
        // Flush per upstream network chunk so the CLI sees tokens promptly.
        if writer.flush().is_err() {
            return;
        }
    }
    if failure.is_none() {
        if let Some(tail) = line_buf.flush() {
            failure = passthrough_line_failure(&tail);
            if failure.is_none() {
                let _ = writer.write_frame(&tail);
            }
        }
    }
    match failure {
        // The leading "\n" ends any event the upstream left half-forwarded (a
        // `data:` line whose blank line never came), so the error chunk is parsed
        // on its own rather than glued onto it. Then NO writer.finish(): the
        // chunked body stays unterminated and the transfer itself fails.
        Some(failure) => {
            let _ = writer.write_frame(&format!("\n{}", openai_error_chunk(&failure)));
            let _ = writer.flush();
        }
        None => {
            let _ = writer.finish();
        }
    }
}

// ─────────────────────────────────────────────────────────────────────────────
// POST /v1/messages
// ─────────────────────────────────────────────────────────────────────────────

async fn serve_messages(mut stream: TcpStream, request: HttpRequest, shared: SharedServer) {
    let anthropic_error = |stream: &mut TcpStream, status: u16, message: String| {
        write_json_response(
            stream,
            status,
            &json!({ "type": "error", "error": { "type": "api_error", "message": message } }),
        );
    };
    let body: Value = match serde_json::from_slice(&request.body) {
        Ok(v) => v,
        Err(_) => {
            anthropic_error(&mut stream, 400, "The request body is not valid JSON.".to_string());
            return;
        }
    };
    // The model the CLI asked for wins over the picker default — that is what
    // makes switching models INSIDE the CLI (opencode `/models`, codex
    // `/model`) actually change the backing model. Falls back to the picker
    // default for an empty id or the legacy `chatoss-model` alias. A
    // per-launch HANDLE additionally carries that launch's own effort.
    let launch_request = requested_launch(
        body.get("model").and_then(Value::as_str),
        &shared.data_dir,
        &shared.effective_id(),
    );
    let id = launch_request.model.clone();
    let sources = read_model_sources(&shared.data_dir);
    let resolved = match resolve_model(&id, &sources) {
        Ok(r) => r,
        Err(message) => {
            write_json_response(
                &mut stream,
                400,
                &json!({ "type": "error", "error": { "type": "invalid_request_error", "message": message } }),
            );
            return;
        }
    };
    let wants_stream = body.get("stream").and_then(Value::as_bool).unwrap_or(false);

    if resolved.anthropic_wire {
        // Anthropic in → Anthropic upstream: rewrite the model and passthrough.
        let mut upstream_body = body.clone();
        upstream_body["model"] = Value::String(resolved.upstream_model.clone());
        let url = format!("{}{}", resolved.anthropic_base, ANTHROPIC_MESSAGES_PATH);
        let response = match build_anthropic_upstream(&resolved, &url, &upstream_body).send().await {
            Ok(r) => r,
            Err(e) => {
                anthropic_error(&mut stream, 502, format!("Could not reach the model provider: {e}"));
                return;
            }
        };
        if !response.status().is_success() {
            let upstream_status = response.status().as_u16();
            let detail = upstream_error_detail(response).await;
            let (status, error) = upstream_error_response(Some(upstream_status), &detail);
            write_json_response(&mut stream, status, &json!({ "type": "error", "error": error }));
            return;
        }
        let upstream_content_type = response
            .headers()
            .get(reqwest::header::CONTENT_TYPE)
            .and_then(|v| v.to_str().ok())
            .unwrap_or("application/json")
            .to_string();
        let is_sse = upstream_content_type.contains("text/event-stream");
        if is_sse {
            let mut writer = SseWriter::new(&mut stream);
            if writer.write_head(200).is_err() {
                return;
            }
            let _ = writer.flush();
            // An upstream `type:"error"` event is forwarded as-is — it already IS
            // this dialect's failure signal. What the loop must not do is answer a
            // broken connection with a clean end of body.
            let mut failure: Option<StreamFailure> = None;
            let mut line_buf = LineBuf::default();
            let mut byte_stream = response.bytes_stream();
            use futures_util::StreamExt;
            while let Some(chunk) = byte_stream.next().await {
                let bytes = match chunk {
                    Ok(b) => b,
                    Err(e) => {
                        failure = Some(StreamFailure::transport(e));
                        break;
                    }
                };
                for line in line_buf.push(&bytes) {
                    if writer.write_frame(&line).is_err() {
                        return;
                    }
                }
                if writer.flush().is_err() {
                    return;
                }
            }
            match failure {
                // The leading "\n" ends any event left half-forwarded, so the
                // error event is not glued onto it (see the chat passthrough).
                Some(failure) => {
                    let _ = writer.write_frame(&format!("\n{}", anthropic_error_frame(&failure)));
                }
                None => {
                    if let Some(tail) = line_buf.flush() {
                        let _ = writer.write_frame(&tail);
                    }
                }
            }
            let _ = writer.finish();
        } else {
            let payload: Value = match response.json::<Value>().await {
                Ok(v) => v,
                Err(e) => {
                    anthropic_error(&mut stream, 502, format!("Upstream returned a malformed response: {e}"));
                    return;
                }
            };
            write_json_response(&mut stream, 200, &payload);
        }
        return;
    }

    // Anthropic in → OpenAI upstream: translate the request, stream back
    // translated events (aggregate them when the client asked for JSON).
    //
    // 🔴 The effort applies HERE too, and this is the combination that matters
    // most in practice: Claude Code (an Anthropic-wire client) driving a ChatOSS
    // cloud or local Ollama model. Missing it would have made the setting work for
    // OpenCode/Codex and silently do nothing for Claude Code — the CLI most people
    // reach for first.
    let mut upstream_body = anthropic_request_to_openai(&body, &resolved.upstream_model);
    let injected = inject_reasoning_effort(
        &mut upstream_body,
        &resolved,
        resolve_effort(&shared.data_dir, &launch_request),
    );
    let response = match send_openai_upstream(&resolved, &mut upstream_body, injected).await {
        Ok(r) => r,
        Err(UpstreamFailure::Transport(e)) => {
            anthropic_error(&mut stream, 502, format!("Could not reach the model provider: {e}"));
            return;
        }
        Err(UpstreamFailure::Status { status: upstream_status, detail }) => {
            let (status, error) = upstream_error_response(Some(upstream_status), &detail);
            write_json_response(&mut stream, status, &json!({ "type": "error", "error": error }));
            return;
        }
    };
    let mut translator = OpenaiToAnthropic::new(&id);
    let mut writer_opt: Option<SseWriter> = None;
    if wants_stream {
        let mut writer = SseWriter::new(&mut stream);
        if writer.write_head(200).is_err() {
            return;
        }
        let _ = writer.flush();
        writer_opt = Some(writer);
    }
    // 🔴 A broken stream is a FAILURE, never a finished answer: finish() below
    // writes message_stop with stop_reason end_turn, which Claude Code reads as
    // "the turn is complete" — see "Mid-stream failures" in launch_translate.rs.
    let mut failure: Option<StreamFailure> = None;
    let mut line_buf = LineBuf::default();
    let mut byte_stream = response.bytes_stream();
    use futures_util::StreamExt;
    'read: while let Some(chunk) = byte_stream.next().await {
        let bytes = match chunk {
            Ok(b) => b,
            Err(e) => {
                failure = Some(StreamFailure::transport(e));
                break;
            }
        };
        for line in line_buf.push(&bytes) {
            let Some(openai_chunk) = sse_data_json(&line) else { continue };
            if let Some(upstream_failure) = openai_chunk_failure(&openai_chunk) {
                failure = Some(upstream_failure);
                break 'read;
            }
            for frame in translator.feed(&openai_chunk) {
                if let Some(writer) = writer_opt.as_mut() {
                    if writer.write_frame(&frame).is_err() {
                        return;
                    }
                }
            }
        }
        // Flush per upstream network chunk so the CLI sees tokens promptly.
        if let Some(writer) = writer_opt.as_mut() {
            if writer.flush().is_err() {
                return;
            }
        }
    }
    if failure.is_none() {
        if let Some(openai_chunk) = line_buf.flush().as_deref().and_then(sse_data_json) {
            failure = openai_chunk_failure(&openai_chunk);
            if failure.is_none() {
                for frame in translator.feed(&openai_chunk) {
                    if let Some(writer) = writer_opt.as_mut() {
                        if writer.write_frame(&frame).is_err() {
                            return;
                        }
                    }
                }
            }
        }
    }
    if let Some(failure) = failure {
        match writer_opt.as_mut() {
            // Anthropic's documented mid-stream failure: `event: error`, and NO
            // message_stop. The body then ends cleanly, as the real API's does.
            Some(writer) => {
                let _ = writer.write_frame(&anthropic_error_frame(&failure));
                let _ = writer.finish();
            }
            None => write_json_response(&mut stream, 502, &anthropic_error_body(&failure)),
        }
        return;
    }
    let closing = translator.finish();
    if let Some(writer) = writer_opt.as_mut() {
        for frame in closing {
            if writer.write_frame(&frame).is_err() {
                return;
            }
        }
        let _ = writer.finish();
    } else {
        // Non-streaming client: aggregate into a full Anthropic message.
        write_json_response(&mut stream, 200, &translator.message());
    }
}

// ─────────────────────────────────────────────────────────────────────────────
// POST /v1/responses
// ─────────────────────────────────────────────────────────────────────────────
//
// 🔴 Codex 0.149+ speaks ONLY this dialect. It refuses `wire_api = "chat"` and
// exits telling you to set "responses", so without this route a Codex terminal
// agent boots, accepts its task, and dies on its first model call with
// `unexpected status 404 Not Found: Unknown path /v1/responses`.
//
// No backing model speaks Responses, so this translates BOTH ways: the request
// down to chat-completions (see responses_request_to_openai) and the streamed
// chunks back up into Responses SSE items (OpenaiToResponses). An Anthropic-wire
// model goes through the same chat-completions middle: Responses → chat →
// Anthropic upstream → chat → Responses, which is why AnthropicToOpenai's frames
// are parsed back into chunk objects below rather than a second translator being
// written for the pair.
async fn serve_responses(mut stream: TcpStream, request: HttpRequest, shared: SharedServer) {
    let body: Value = match serde_json::from_slice(&request.body) {
        Ok(v) => v,
        Err(_) => {
            write_json_response(
                &mut stream,
                400,
                &json!({ "error": { "message": "The request body is not valid JSON.", "type": "invalid_request_error" } }),
            );
            return;
        }
    };
    let launch_request = requested_launch(
        body.get("model").and_then(Value::as_str),
        &shared.data_dir,
        &shared.effective_id(),
    );
    let id = launch_request.model.clone();
    let sources = read_model_sources(&shared.data_dir);
    let resolved = match resolve_model(&id, &sources) {
        Ok(r) => r,
        Err(message) => {
            write_json_response(&mut stream, 400, &json!({ "error": { "message": message, "type": "invalid_request_error" } }));
            return;
        }
    };
    let wants_stream = body.get("stream").and_then(Value::as_bool).unwrap_or(false);

    // Responses → chat-completions. The upstream never sees the Responses shape.
    let mut upstream_body = responses_request_to_openai(&body, &resolved.upstream_model);
    // 🔴 A Responses client asks for SSE; the upstream request must ask for it
    // too, or there is nothing to translate incrementally and the CLI sits on a
    // silent socket until the whole completion lands.
    upstream_body["stream"] = Value::Bool(true);

    let mut translator = OpenaiToResponses::new(&id);
    let mut writer_opt: Option<SseWriter> = None;
    // 🔴 Set by either branch when the upstream breaks mid-stream; the tail then
    // sends `response.failed` instead of `response.completed` (see "Mid-stream
    // failures" in launch_translate.rs).
    let mut failure: Option<StreamFailure> = None;

    // A closure would need &mut on both the writer and the translator, so the
    // send loop is written out per branch below. `chunks` is the one shared shape:
    // an OpenAI chat-completion chunk object, whatever produced it.
    macro_rules! emit {
        ($frames:expr) => {
            for frame in $frames {
                if let Some(writer) = writer_opt.as_mut() {
                    if writer.write_frame(&frame).is_err() {
                        return;
                    }
                }
            }
        };
    }

    // 🔴 Announce the response the moment the upstream has ACCEPTED the request
    // (called right after each branch's SSE head). Waiting for the first content
    // delta meant Codex saw no bytes at all for the whole prefill plus however
    // long a thinking model reasoned (reasoning deltas are dropped), which at high
    // effort ran into its stream idle timeout. See OpenaiToResponses::start and
    // the idle timeout codex_config_toml sets.
    macro_rules! announce {
        () => {
            emit!(translator.start());
            if let Some(writer) = writer_opt.as_mut() {
                if writer.flush().is_err() {
                    return;
                }
            }
        };
    }

    if resolved.anthropic_wire {
        // Responses → chat → Anthropic upstream → chat → Responses.
        let anthropic_body = openai_request_to_anthropic(&upstream_body, &resolved.upstream_model);
        let url = format!("{}{}", resolved.anthropic_base, ANTHROPIC_MESSAGES_PATH);
        let response = match build_anthropic_upstream(&resolved, &url, &anthropic_body).send().await {
            Ok(r) => r,
            Err(e) => {
                write_json_response(&mut stream, 502, &json!({ "error": { "message": format!("Could not reach the model provider: {e}"), "type": "api_error" } }));
                return;
            }
        };
        if !response.status().is_success() {
            let upstream_status = response.status().as_u16();
            let detail = upstream_error_detail(response).await;
            let (status, error) = upstream_error_response(Some(upstream_status), &detail);
            write_json_response(&mut stream, status, &json!({ "error": error }));
            return;
        }
        if wants_stream {
            let mut writer = SseWriter::new(&mut stream);
            if writer.write_head(200).is_err() {
                return;
            }
            let _ = writer.flush();
            writer_opt = Some(writer);
        }
        announce!();
        let mut mid = AnthropicToOpenai::new(&id);
        let mut line_buf = LineBuf::default();
        let mut byte_stream = response.bytes_stream();
        use futures_util::StreamExt;
        'read: while let Some(chunk) = byte_stream.next().await {
            let bytes = match chunk {
                Ok(b) => b,
                Err(e) => {
                    failure = Some(StreamFailure::transport(e));
                    break;
                }
            };
            for line in line_buf.push(&bytes) {
                let Some(event) = sse_data_json(&line) else { continue };
                if let Some(upstream_failure) = anthropic_event_failure(&event) {
                    failure = Some(upstream_failure);
                    break 'read;
                }
                for openai_frame in mid.feed(&event) {
                    for openai_chunk in chunks_in_frame(&openai_frame) {
                        emit!(translator.feed(&openai_chunk));
                    }
                }
            }
            if let Some(writer) = writer_opt.as_mut() {
                if writer.flush().is_err() {
                    return;
                }
            }
        }
        if failure.is_none() {
            for openai_frame in mid.finish() {
                for openai_chunk in chunks_in_frame(&openai_frame) {
                    emit!(translator.feed(&openai_chunk));
                }
            }
        }
    } else {
        // Responses → chat → OpenAI-wire upstream.
        let injected = inject_reasoning_effort(
            &mut upstream_body,
            &resolved,
            resolve_effort(&shared.data_dir, &launch_request),
        );
        // 🔴 codex speaks ONLY this path (Responses-wire) — this request body
        // is built fresh by responses_request_to_openai and never gets
        // `stream_options.include_usage`, so codex's token_count events read
        // input_tokens: 0 for the whole session. See apply_include_usage.
        apply_include_usage(&mut upstream_body, resolved.kind);
        let response = match send_openai_upstream(&resolved, &mut upstream_body, injected).await {
            Ok(r) => r,
            Err(UpstreamFailure::Transport(e)) => {
                write_json_response(&mut stream, 502, &json!({ "error": { "message": format!("Could not reach the model provider: {e}"), "type": "api_error" } }));
                return;
            }
            Err(UpstreamFailure::Status { status: upstream_status, detail }) => {
                let (status, error) = upstream_error_response(Some(upstream_status), &detail);
                write_json_response(&mut stream, status, &json!({ "error": error }));
                return;
            }
        };
        if wants_stream {
            let mut writer = SseWriter::new(&mut stream);
            if writer.write_head(200).is_err() {
                return;
            }
            let _ = writer.flush();
            writer_opt = Some(writer);
        }
        announce!();
        let mut line_buf = LineBuf::default();
        let mut byte_stream = response.bytes_stream();
        use futures_util::StreamExt;
        'read: while let Some(chunk) = byte_stream.next().await {
            let bytes = match chunk {
                Ok(b) => b,
                Err(e) => {
                    failure = Some(StreamFailure::transport(e));
                    break;
                }
            };
            for line in line_buf.push(&bytes) {
                let Some(openai_chunk) = sse_data_json(&line) else { continue };
                if let Some(upstream_failure) = openai_chunk_failure(&openai_chunk) {
                    failure = Some(upstream_failure);
                    break 'read;
                }
                emit!(translator.feed(&openai_chunk));
            }
            if let Some(writer) = writer_opt.as_mut() {
                if writer.flush().is_err() {
                    return;
                }
            }
        }
        if failure.is_none() {
            if let Some(openai_chunk) = line_buf.flush().as_deref().and_then(sse_data_json) {
                failure = openai_chunk_failure(&openai_chunk);
                if failure.is_none() {
                    emit!(translator.feed(&openai_chunk));
                }
            }
        }
    }

    // A broken upstream ends in `response.failed` — never `response.completed`,
    // which made Codex accept the fragment as its finished turn (and Launch then
    // auto-merged half-done work). The body ends cleanly after it: codex 0.153.4
    // reconnects and retries on this event (verified in isolation).
    if let Some(failure) = failure {
        match writer_opt.as_mut() {
            Some(writer) => {
                for frame in translator.fail(&failure) {
                    if writer.write_frame(&frame).is_err() {
                        return;
                    }
                }
                let _ = writer.finish();
            }
            None => write_json_response(&mut stream, 502, &json!({ "error": openai_error_object(&failure) })),
        }
        return;
    }

    // 🔴 finish() runs on EVERY completion path. The Responses stream is an item
    // protocol: an `output_item.added` with no matching `.done`, or a stream with
    // no `response.completed`, leaves the client waiting for an item that never
    // arrives — a hang, not an error.
    let closing = translator.finish();
    if let Some(writer) = writer_opt.as_mut() {
        for frame in closing {
            if writer.write_frame(&frame).is_err() {
                return;
            }
        }
        let _ = writer.finish();
    } else {
        write_json_response(&mut stream, 200, &translator.completion());
    }
}

/// Parse the chat-completion chunk objects out of an OpenAI SSE frame string.
/// AnthropicToOpenai emits ready-to-send `data: {…}` frames; this route needs the
/// objects back so they can be fed to the Responses translator.
fn chunks_in_frame(frame: &str) -> Vec<Value> {
    frame
        .lines()
        .filter_map(|line| line.strip_prefix("data:"))
        .map(str::trim)
        .filter(|data| !data.is_empty() && *data != "[DONE]")
        .filter_map(|data| serde_json::from_str::<Value>(data).ok())
        .collect()
}

// ─────────────────────────────────────────────────────────────────────────────
// Tauri commands (Settings → Launch surfaces these)
// ─────────────────────────────────────────────────────────────────────────────

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LaunchStatus {
    pub running: bool,
    pub port: Option<u16>,
    pub model: Option<String>,
    pub model_override: Option<String>,
    pub ollama_host: String,
}

#[tauri::command]
pub fn launch_server_status(app: tauri::AppHandle, state: tauri::State<LaunchServerState>) -> LaunchStatus {
    let running = state.running.load(Ordering::SeqCst);
    let port = *state.port.lock().unwrap();
    let model_override = state.model_override.lock().unwrap().clone();
    if !running {
        return LaunchStatus {
            running: false,
            port: None,
            model: None,
            model_override: None,
            ollama_host: String::new(),
        };
    }
    let dir = app.path().app_data_dir().map(|base| base.join("ChatOSS")).ok();
    let sources = dir.as_deref().map(read_model_sources).unwrap_or_default();
    let host = normalize_host(if sources.ollama_host.is_empty() {
        DEFAULT_OLLAMA_HOST
    } else {
        &sources.ollama_host
    });
    let default_model = dir
        .as_deref()
        .and_then(|d| read_app_file(d, DEFAULT_MODEL_FILE))
        .and_then(|raw| parse_json_string(&raw));
    let model = effective_model_id(model_override.as_deref(), default_model.as_deref());
    LaunchStatus {
        running: true,
        port,
        model: Some(model),
        model_override,
        ollama_host: host,
    }
}

/// Best-effort: ensure a bundled binary carries the executable bit. The
/// universal-build lipo step once produced a mode-0600 chatoss inside
/// ChatOSS.app, so "Install chatoss command" symlinked a binary the user
/// could not execute (v1.14.0). Repairs the mode at install time; no-op when
/// the bit is already set. Errors are swallowed by the caller — install
/// proceeds and the user gets the manual `sudo` hint.
#[cfg(unix)]
fn ensure_executable(path: &std::path::Path) -> std::io::Result<()> {
    use std::os::unix::fs::PermissionsExt;
    let meta = std::fs::metadata(path)?;
    let mut perms = meta.permissions();
    if perms.mode() & 0o111 == 0 {
        perms.set_mode(0o755);
        std::fs::set_permissions(path, perms)?;
    }
    Ok(())
}

/// The bundled CLI's file name for a platform's executable suffix. Pure, so
/// both platforms' answers are testable anywhere.
fn bundled_cli_file_name_for(exe_suffix: &str) -> String {
    format!("chatoss{exe_suffix}")
}

/// The bundled `chatoss` CLI's file name next to the app executable on THIS
/// platform. 🔴 Tauri bundles every [[bin]] of this crate with the platform's
/// executable suffix, so on Windows it is `chatoss.exe` — and
/// launch_install_cli looked for a bare `chatoss`, found nothing, and "Install
/// chatoss command" failed on every Windows install with "not bundled in this
/// build".
pub fn bundled_cli_file_name() -> String {
    bundled_cli_file_name_for(std::env::consts::EXE_SUFFIX)
}

/// Make the `chatoss` command available on PATH. macOS/Linux: a symlink in
/// /usr/local/bin (fallback ~/.local/bin). Windows: a .cmd shim in
/// %USERPROFILE%\.chatoss\bin (process.rs's augmented_path lists that dir, so a
/// terminal the app spawns finds it at once) with a PATH hint in the returned
/// message for the user's own shells.
#[tauri::command]
pub fn launch_install_cli() -> Result<String, String> {
    let exe = std::env::current_exe().map_err(|e| format!("Could not locate the ChatOSS binary: {e}"))?;
    let dir = exe
        .parent()
        .ok_or_else(|| "Could not locate the ChatOSS binary folder.".to_string())?;
    let cli = dir.join(bundled_cli_file_name());
    if !cli.exists() {
        return Err(format!(
            "The chatoss CLI is not bundled in this build (expected it next to {} — rebuild the app with both binaries).",
            exe.display()
        ));
    }

    // Defense in depth: some build paths produced a non-executable chatoss
    // inside the bundle (lipo output mode), which made the installed command
    // unusable. Best-effort repair before linking (see ensure_executable).
    #[cfg(unix)]
    let _ = ensure_executable(&cli);

    #[cfg(unix)]
    {
        let candidates = [
            PathBuf::from("/usr/local/bin"),
            std::env::var("HOME")
                .map(|h| PathBuf::from(h).join(".local/bin"))
                .unwrap_or_else(|_| PathBuf::from("/usr/local/bin")),
        ];
        let mut last_err = String::new();
        for target_dir in candidates {
            let target = target_dir.join("chatoss");
            if target_dir.join("chatoss").exists() {
                // Replace only our own previous installs (a symlink or the
                // same target); never clobber a foreign binary.
                let meta = std::fs::symlink_metadata(&target);
                let is_symlink = matches!(meta, Ok(m) if m.file_type().is_symlink());
                if !is_symlink {
                    last_err = format!("{} already exists and is not a ChatOSS install — not overwriting it.", target.display());
                    continue;
                }
                let _ = std::fs::remove_file(&target);
            } else if let Err(e) = std::fs::create_dir_all(&target_dir) {
                last_err = format!("Could not create {}: {e}", target_dir.display());
                continue;
            }
            #[cfg(target_os = "macos")]
            let link_result = std::os::unix::fs::symlink(&cli, &target);
            #[cfg(not(target_os = "macos"))]
            let link_result = std::os::unix::fs::symlink(&cli, &target);
            match link_result {
                Ok(()) => return Ok(format!("Installed {} → {}.", target.display(), cli.display())),
                Err(e) => last_err = format!("Could not create {}: {e}", target.display()),
            }
        }
        Err(format!(
            "Could not install the chatoss command automatically ({last_err}). Try: sudo ln -s {} /usr/local/bin/chatoss",
            cli.display()
        ))
    }

    #[cfg(windows)]
    {
        let home = std::env::var("USERPROFILE").map_err(|_| "Could not resolve your user folder.".to_string())?;
        let bin_dir = PathBuf::from(&home).join(".chatoss").join("bin");
        std::fs::create_dir_all(&bin_dir).map_err(|e| format!("Could not create {}: {e}", bin_dir.display()))?;
        let shim = bin_dir.join("chatoss.cmd");
        let content = format!("@echo off\r\n\"{}\" %*\r\n", cli.display());
        std::fs::write(&shim, content).map_err(|e| format!("Could not write {}: {e}", shim.display()))?;
        Ok(format!(
            "Installed {}. Add {} to your PATH to use the chatoss command.",
            shim.display(),
            bin_dir.display()
        ))
    }
}

// ─────────────────────────────────────────────────────────────────────────────
// Claude Code folder-trust seeding (Launch worktrees)
// ─────────────────────────────────────────────────────────────────────────────
//
// 🔴 WHY THIS EXISTS. Every Launch agent gets a FRESH git worktree, and Claude
// Code shows its folder-trust dialog the first time it runs in a directory it
// has never seen — so every single claude spawn hit the dialog. The app's
// fallback is to answer it on the CLI's screen (lib/launchTrust.ts), but that
// is a RACE against a redrawing TUI: the dialog's list WRAPS (down, down is
// back on "No, exit"), two answers fired concurrently send two Downs, and the
// follow-up Enter QUITS the CLI with code 1 — reproduced live, twice, on
// 2.1.272 (one `[down, enter]` grants trust; a duplicated one kills the
// spawn). Racing a TUI is inherently fragile, so trust is seeded in the CLI's
// own config BEFORE it starts: deterministic, no dialog, no race. The screen
// answer stays as the fallback for everything this cannot cover (a locked or
// unreadable config file, a CLI whose config format drifts, first-ever runs).
//
// The storage is ~/.claude.json:
//     { "projects": { "<canonical cwd>": { "hasTrustDialogAccepted": true, … } } }
// — keyed by the CANONICAL path (verified live: a spawn with cwd
// /var/folders/… recorded /private/var/folders/…), which is why
// `trust_targets` canonicalizes. Only that one flag is touched; the rest of
// the entry (and the file) is preserved byte-for-byte as far as JSON can
// round-trip. The file is left UNTOUCHED when nothing needs to change — the
// common case once a folder is trusted — so a running claude's own concurrent
// rewrites of its config are not raced for no reason.

/// The user's home directory. Same resolution as launch_install_cli (HOME on
/// macOS/Linux, USERPROFILE on Windows).
fn home_dir() -> Option<PathBuf> {
    std::env::var_os("HOME")
        .or_else(|| std::env::var_os("USERPROFILE"))
        .map(PathBuf::from)
        .filter(|p| !p.as_os_str().is_empty())
}

/// Canonicalize if possible (dunce strips Windows' \\?\ prefix, which Claude
/// Code would never write), else keep the path as given. A worktree exists by
/// the time this runs, but a future caller clearing a not-yet-created dir must
/// still get a sane answer rather than an error.
fn canonical_or_given(path: &Path) -> PathBuf {
    std::fs::canonicalize(path)
        .map(|p| dunce::simplified(&p).to_path_buf())
        .unwrap_or_else(|_| path.to_path_buf())
}

/// Every directory whose trust entry should be set for a spawn in `cwd`:
/// `cwd` itself plus its ancestors up to and including `root` (the project
/// root; the worktree lives under `.chatoss/worktrees/<name>` inside it).
///
/// 🔴 The EXACT cwd is what Claude Code checks — ancestors are cheap insurance
/// for the versions that walk upward, and they are the same paths the user's
/// own manual workaround seeded. Deduplicated, order preserved.
fn trust_targets(cwd: &Path, root: Option<&Path>) -> Vec<PathBuf> {
    let cwd = canonical_or_given(cwd);
    let mut targets = vec![cwd.clone()];
    if let Some(root) = root {
        let root = canonical_or_given(root);
        if cwd.starts_with(&root) {
            for ancestor in cwd.ancestors().skip(1) {
                targets.push(ancestor.to_path_buf());
                if ancestor == root {
                    break;
                }
            }
        } else {
            targets.push(root);
        }
    }
    let mut seen = HashSet::new();
    targets.retain(|p| seen.insert(p.clone()));
    targets
}

/// Set (or clear) `projects[path].hasTrustDialogAccepted` for every target in
/// an already-parsed config document. Returns how many entries actually
/// CHANGED — 0 means the file can be left untouched. Pure: no I/O.
fn set_trusted(doc: &mut Value, targets: &[String], accepted: bool) -> u32 {
    let Some(top) = doc.as_object_mut() else {
        return 0;
    };
    let projects = top.entry("projects").or_insert_with(|| json!({}));
    let Some(projects) = projects.as_object_mut() else {
        return 0;
    };
    let mut changed = 0u32;
    let mut drop_empty: Vec<String> = Vec::new();
    for path in targets {
        let entry = projects.entry(path.clone()).or_insert_with(|| json!({}));
        let Some(entry) = entry.as_object_mut() else {
            continue;
        };
        if accepted {
            if entry.get("hasTrustDialogAccepted") != Some(&Value::Bool(true)) {
                entry.insert("hasTrustDialogAccepted".to_string(), Value::Bool(true));
                changed += 1;
            }
        } else if entry.remove("hasTrustDialogAccepted").is_some() {
            changed += 1;
            if entry.is_empty() {
                drop_empty.push(path.clone());
            }
        }
    }
    for path in drop_empty {
        projects.remove(&path);
    }
    changed
}

/// The testable core: read-modify-write one config file. See the section
/// header for the contract (untouched when nothing changes; atomic rename;
/// malformed files are an error, never clobbered).
fn claude_trust_set_at(config_path: &Path, cwd: &str, root: Option<&str>, accepted: bool) -> Result<u32, String> {
    // Seeding covers the cwd AND its ancestors (insurance for versions that
    // walk upward); CLEARING is surgical — only the exact directory is made
    // untrusted again. Clearing ancestors too would revoke a user's existing
    // trust for their real project just because a throwaway worktree under it
    // was cleared (the self-test clears its own temp dirs; nothing else should
    // ever feel that).
    let targets = if accepted {
        trust_targets(Path::new(cwd), root.map(Path::new))
    } else {
        vec![canonical_or_given(Path::new(cwd))]
    };
    let target_strings: Vec<String> = targets.iter().map(|p| p.to_string_lossy().into_owned()).collect();

    let mut doc: Value = match std::fs::read_to_string(config_path) {
        Ok(raw) if !raw.trim().is_empty() => serde_json::from_str(&raw).map_err(|e| {
            format!(
                "{} is not valid JSON ({e}) — leaving it untouched for the CLI to repair.",
                config_path.display()
            )
        })?,
        _ => json!({}),
    };
    if !doc.is_object() {
        return Err(format!("{} is not a JSON object — leaving it untouched.", config_path.display()));
    }
    if doc.get("projects").map(|p| !p.is_object()).unwrap_or(false) {
        return Err(format!(
            "{}'s \"projects\" is not an object — leaving it untouched.",
            config_path.display()
        ));
    }

    let changed = set_trusted(&mut doc, &target_strings, accepted);
    if changed == 0 {
        return Ok(0);
    }

    let text = serde_json::to_string_pretty(&doc).map_err(|e| format!("Could not serialise the trust config: {e}"))?;
    let tmp = PathBuf::from(format!("{}.chatoss-tmp-{}", config_path.display(), std::process::id()));
    std::fs::write(&tmp, text).map_err(|e| format!("Could not write {}: {e}", tmp.display()))?;
    // 🔴 rename_over, never delete-then-rename. The Windows arm used to delete
    // ~/.claude.json first (on the belief that fs::rename cannot replace a file
    // there — it can), which opened a window in which a RUNNING Claude Code
    // reading its config found none. rename_over swaps the file in whole on both
    // platforms, and retries the transient failures Windows reports while
    // another process still holds the old file.
    rename_over(&tmp, config_path).map_err(|e| {
        let _ = std::fs::remove_file(&tmp);
        format!("Could not replace {}: {e}", config_path.display())
    })?;
    Ok(changed)
}

/// Seed (or clear) Claude Code's folder-trust acceptance for a Launch spawn's
/// working directory, so the CLI starts without showing its trust dialog.
///
/// Called from the Launch spawn path BEFORE the PTY starts (useLaunchTerminals)
/// and from the packaged self-test. Best-effort by contract: any error here is
/// swallowed by the caller — the screen-level answer in lib/launchTrust.ts is
/// still the fallback. `accepted` is true for seeding and false for clearing
/// (the self-test uses clearing to guarantee a genuinely untrusted directory).
/// Returns how many project entries changed; 0 = nothing needed to change.
#[tauri::command]
pub fn claude_trust_set(cwd: String, root: Option<String>, accepted: bool) -> Result<u32, String> {
    let home = home_dir().ok_or_else(|| "Could not resolve the user's home directory.".to_string())?;
    claude_trust_set_at(&home.join(".claude.json"), &cwd, root.as_deref(), accepted)
}

// ─────────────────────────────────────────────────────────────────────────────
// The `chatoss` CLI (second [[bin]] target; see src/chatoss_cli/main.rs)
// ─────────────────────────────────────────────────────────────────────────────

#[derive(Debug, Clone, PartialEq)]
pub struct CliArgs {
    pub target: String,
    pub model: Option<String>,
    /// The per-launch reasoning effort (card 11). None = follow the model→effort
    /// map the app exports from Settings → Launch.
    pub effort: Option<String>,
    /// Everything unrecognized — forwarded to the CLI verbatim.
    pub extra: Vec<String>,
    /// `--auto-approve-all`: run the agent with NO approval prompts at all.
    ///
    /// 🔴 Consumed by the launcher, never forwarded. It exists for opencode,
    /// which is the one target that takes no CLI permission flag of its own (an
    /// invented one exits before the TUI starts, the way a removed codex flag
    /// once did) — its permissions live in the config this launcher generates.
    /// Without the flag that config asks before running commands, which is what
    /// a person typing `chatoss launch opencode` in their own terminal wants and
    /// what Launch now defaults to; ChatOSS passes it only when the user has
    /// turned on Settings → Launch → "Auto-approve everything terminal agents
    /// ask". claude and codex express the same choice through their own flags.
    pub auto_approve_all: bool,
}

pub fn cli_help() -> String {
    format!(
        "chatoss — launch coding CLIs through ChatOSS models\n\n\
         Usage:\n  \
         chatoss launch <target> [--model <id>] [--effort <low|medium|high|max>] [--auto-approve-all] [extra args…] [-- <target args…>]\n  \
         chatoss debug errors\n\n\
         Supported targets:\n  \
         opencode      — the OpenCode CLI (https://opencode.ai)\n  \
         claude        — the Claude Code CLI (https://claude.com/claude-code)\n  \
         codex         — the OpenAI Codex CLI (https://developers.openai.com/codex)\n\n\
         Each target id is the binary name on PATH. claude-code still works\n\
         as an alias for claude.\n  \
         Run it without --model and a picker opens on your ChatOSS models\n\
         (most recently used first): \u{2191}/\u{2193} to move, enter to select.\n\
         Pass --model <id> to skip the picker and launch with that model.\n\
         --effort pins THIS launch's reasoning effort (low/medium/high/max),\n\
         overriding the model default from Settings \u{2192} Launch's tiers — so two\n\
         agents on the same model can think at different depths.\n\
         Once running, the CLI's own model list (opencode /models, codex\n\
         /model) shows your ChatOSS models too, so you can switch in place.\n\
         --auto-approve-all runs opencode with NO approval prompts (it has no\n\
         flag of its own, so this is written into the config chatoss generates).\n\
         Without it opencode asks before running commands. claude and codex take\n\
         their own bypass flags — pass those after `--`.\n\
         Anything after `--` is passed to the target CLI untouched — use it for\n\
         the target's own flags, even ones named like ours (--model, --effort).\n\n\
         `chatoss debug errors` prints the app's captured webview errors\n\
         (newest first) — the always-on error log from the desktop app.\n\n\
         The ChatOSS desktop app must be running (it hosts the local server).\n\
         Install the command from ChatOSS → Settings → Launch.\n"
    )
}

/// The per-launch effort `--effort` accepts. Reuses valid_effort so the CLI and
/// the server agree on the set; a typo fails HERE, before any picker or server
/// roundtrip — never as a silent default mid-session.
fn parse_effort_value(value: &str) -> Result<String, String> {
    let level = value.trim().to_ascii_lowercase();
    if valid_effort(&level) {
        Ok(level)
    } else {
        Err(format!(
            "\"{value}\" is not a reasoning effort. Use --effort low, medium, high, or max."
        ))
    }
}

/// Parse `chatoss [launch] <target> [--model <id>] [--effort <level>] [extra…]
/// [-- <target args…>]`. Err = show help.
pub fn parse_cli_args(argv: &[String]) -> Result<CliArgs, String> {
    let mut rest: Vec<String> = argv.iter().skip(1).cloned().collect();
    if rest.first().map(|s| s.as_str()) == Some("launch") {
        rest.remove(0);
    }
    // Everything after a literal `--` belongs to the target CLI, so chatoss's
    // own option parsing — this help scan included — stops there. Without the
    // separator every --effort/--model in argv was ours, so a target's
    // same-named flag (claude's own --effort, say) could never be forwarded.
    if rest.iter().take_while(|a| *a != "--").any(|a| a == "--help" || a == "-h") {
        return Err(cli_help());
    }
    let Some(first) = rest.first().cloned() else {
        return Err(cli_help());
    };
    // Card 14: the canonical ids ARE the binary names, and the legacy alias
    // ('claude-code' → 'claude') is still accepted — anything a user's fingers
    // or an old script typed keeps working. CliArgs.target is always CANONICAL
    // after this, so availability checks (target_binary) and per-target wiring
    // never see the alias.
    if !LAUNCH_TARGETS.contains(&first.as_str())
        && !LAUNCH_TARGET_ALIASES.iter().any(|(alias, _)| *alias == first.as_str())
    {
        return Err(format!(
            "{}\nUnknown target \"{}\". Supported targets: opencode, claude, codex.",
            cli_help(),
            first
        ));
    }
    let target = canonicalize_target(&first).to_string();
    rest.remove(0);
    let mut model: Option<String> = None;
    let mut effort: Option<String> = None;
    let mut auto_approve_all = false;
    let mut extra: Vec<String> = Vec::new();
    let mut i = 0;
    while i < rest.len() {
        let arg = rest[i].as_str();
        // The separator itself is consumed (write `-- --` to forward a literal
        // one); the remainder goes through verbatim, unparsed.
        if arg == "--" {
            extra.extend(rest[i + 1..].iter().cloned());
            break;
        }
        if arg == "--model" {
            let Some(value) = rest.get(i + 1) else {
                return Err(format!("--model needs a model id (e.g. --model gemma4:12b)."));
            };
            model = Some(value.clone());
            i += 2;
            continue;
        }
        if let Some(value) = arg.strip_prefix("--model=") {
            if value.is_empty() {
                return Err("--model needs a model id (e.g. --model gemma4:12b).".to_string());
            }
            model = Some(value.to_string());
            i += 1;
            continue;
        }
        if arg == "--effort" {
            let Some(value) = rest.get(i + 1) else {
                return Err("--effort needs a level: --effort low|medium|high|max.".to_string());
            };
            effort = Some(parse_effort_value(value)?);
            i += 2;
            continue;
        }
        if let Some(value) = arg.strip_prefix("--effort=") {
            effort = Some(parse_effort_value(value)?);
            i += 1;
            continue;
        }
        if arg == "--auto-approve-all" {
            auto_approve_all = true;
            i += 1;
            continue;
        }
        extra.push(rest[i].clone());
        i += 1;
    }
    Ok(CliArgs { target, model, effort, extra, auto_approve_all })
}

/// The binary name for each target on PATH. 🔴 id == binary (card 14): every
/// canonical target resolves to ITSELF here — the invariant the webview catalog
/// is pinned against (launchCliIdInvariant.test.ts). The legacy alias is still
/// accepted so any caller holding the old spelling resolves the real binary.
pub fn target_binary(target: &str) -> &'static str {
    match target {
        "claude" | "claude-code" => "claude",
        "codex" => "codex",
        "opencode" => "opencode",
        _ => "",
    }
}

/// Where to install each target from (the error hint when it's missing).
/// The alias is accepted for the same reason as in target_binary.
pub fn target_install_hint(target: &str) -> &'static str {
    match target {
        "opencode" => "Install OpenCode: npm install -g opencode-ai (or see https://opencode.ai/docs/install/)",
        "claude" | "claude-code" => {
            "Install Claude Code: npm install -g @anthropic-ai/claude-code (or see https://claude.com/claude-code)"
        }
        "codex" => "Install Codex: npm install -g @openai/codex (or see https://developers.openai.com/codex)",
        _ => "",
    }
}

/// Find an executable on PATH (mirrors `which`). Windows checks the usual
/// extensions; Unix requires an executable bit.
pub fn find_on_path(bin: &str) -> Option<PathBuf> {
    let path_var = std::env::var("PATH").ok()?;
    let separator = if cfg!(windows) { ';' } else { ':' };
    #[cfg(windows)]
    let exts: [&str; 4] = [".exe", ".cmd", ".bat", ""];
    #[cfg(not(windows))]
    let exts: [&str; 1] = [""];
    for dir in path_var.split(separator) {
        for ext in exts {
            let candidate = Path::new(dir).join(format!("{bin}{ext}"));
            if !candidate.is_file() {
                continue;
            }
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                let Ok(meta) = std::fs::metadata(&candidate) else { continue };
                if meta.permissions().mode() & 0o111 == 0 {
                    continue;
                }
            }
            return Some(candidate);
        }
    }
    None
}

/// The model id each target's CLI is told to use. The server resolves the
/// BACKING model itself (from the --model override or the ChatOSS picker
/// default) — the id the client sends is just a stable handle, so every target
/// gets the same alias the /v1/models endpoint advertises.
pub fn claude_code_model_arg(model_id: &str) -> String {
    let slug = model_slug(model_id);
    if model_id.trim().is_empty() {
        MODEL_ALIAS.to_string()
    } else {
        slug
    }
}

pub fn codex_model_arg(model_id: &str) -> String {
    claude_code_model_arg(model_id)
}

pub fn opencode_model_arg(model_id: &str) -> String {
    format!("chatoss/{}", claude_code_model_arg(model_id))
}

/// Claude Code's OWN model choices — each env var pins one of them. Every name
/// verified to exist in the installed claude 2.1.272 binary (`strings`), not
/// taken from docs: the four alias defaults its model picker and sub-agent
/// definitions resolve through (`opus`/`sonnet`/`haiku`/`fable`), the Task
/// sub-agent model, and the small/fast model its background calls use.
pub const CLAUDE_CODE_MODEL_ENV: [&str; 6] = [
    "ANTHROPIC_DEFAULT_OPUS_MODEL",
    "ANTHROPIC_DEFAULT_SONNET_MODEL",
    "ANTHROPIC_DEFAULT_HAIKU_MODEL",
    "ANTHROPIC_DEFAULT_FABLE_MODEL",
    "CLAUDE_CODE_SUBAGENT_MODEL",
    "ANTHROPIC_SMALL_FAST_MODEL",
];

/// claude env: ANTHROPIC_BASE_URL + ANTHROPIC_AUTH_TOKEN (the token is a
/// dummy — the boundary is loopback; the server attaches real credentials),
/// plus every CLAUDE_CODE_MODEL_ENV pinned to `model_arg` — the same id the CLI
/// gets as `--model` — plus the model's real context window when it is known
/// (`context_window`, the same number codex gets as `model_context_window`).
///
/// 🔴 Without the model env, Claude Code's own calls — Task sub-agents on
/// opus/sonnet/haiku, Haiku background calls — arrived with VENDOR model ids.
/// Those match no ChatOSS model, so requested_model_id's vendor-name fallback
/// sent them to the most recently REGISTERED launch: another agent's model,
/// provider and effort. Every Claude Code call now names this launch's own
/// model (its per-launch handle, when it has one).
///
/// 🔴 CLAUDE_CODE_MAX_CONTEXT_TOKENS: Claude Code knows no window for a model id
/// it does not recognise, so it assumed 200k for every launch — and its
/// auto-compact kept a session within THAT, whatever the model really holds
/// (it prints a notice saying so and naming this variable). Read from the
/// 2.1.272 bundle: the variable is honoured only for non-Claude model ids,
/// which every launch's handle or slug is. Only set when known — a wrong
/// window is worse than Claude Code's own fallback.
pub fn claude_code_env(base_url: &str, model_arg: &str, context_window: Option<u64>) -> Vec<(String, String)> {
    let mut env = vec![
        ("ANTHROPIC_BASE_URL".to_string(), base_url.to_string()),
        ("ANTHROPIC_AUTH_TOKEN".to_string(), LOCAL_TOKEN.to_string()),
    ];
    env.extend(CLAUDE_CODE_MODEL_ENV.iter().map(|key| (key.to_string(), model_arg.to_string())));
    if let Some(window) = context_window.filter(|window| *window > 0) {
        env.push((CLAUDE_CODE_CONTEXT_WINDOW_ENV.to_string(), window.to_string()));
    }
    env
}

/// The env var Claude Code reads a model's context window from (see
/// claude_code_env).
pub const CLAUDE_CODE_CONTEXT_WINDOW_ENV: &str = "CLAUDE_CODE_MAX_CONTEXT_TOKENS";

/// codex env: the custom provider's env_key. codex reads provider config from
/// $CODEX_HOME/config.toml (set per-launch to a ChatOSS-owned dir so the
/// user's own ~/.codex config is never touched).
pub fn codex_env() -> Vec<(String, String)> {
    vec![("OPENAI_API_KEY".to_string(), LOCAL_TOKEN.to_string())]
}

/// How long codex may wait between two SSE events of one response before it
/// gives up and reconnects. See the 🔴 note in codex_config_toml.
pub const CODEX_STREAM_IDLE_TIMEOUT_MS: u64 = 30 * 60 * 1000;

/// The file name an older build wrote a model catalog into, inside the launch's
/// CODEX_HOME. Never written now (see codex_config_toml); cli_main deletes a
/// leftover so nothing can point codex back at it.
const LEGACY_CODEX_MODEL_CATALOG_FILE: &str = "launch-model-catalog.json";

/// `context_window`: the launched model's real context window, when known (see
/// status_body) — written as `model_context_window`, never guessed.
pub fn codex_config_toml(base_url_root: &str, model_id: &str, context_window: Option<u64>) -> String {
    // 🔴 `wire_api = "responses"` is stated explicitly, and it is NOT a free
    // choice. Codex 0.149.1 REFUSES `wire_api = "chat"` outright — it exits with
    // «How to fix: set `wire_api = "responses"` in your provider config» — so
    // Codex now speaks only the OpenAI Responses API, on POST /v1/responses.
    // This server serves the chat-completions and Anthropic dialects; see
    // RESPONSES_PATH for what a Codex agent gets told when it calls the model,
    // and AGENTS.md for why implementing a third dialect is its own piece of work
    // rather than part of a fix. Spelling the key out means the config says what
    // Codex actually requires instead of leaning on a default that has changed
    // once already.
    //
    // 🔴 THE CONTEXT WINDOW IS `model_context_window`, AND NEVER A MODEL CATALOG.
    // An earlier build declared it through a `model_catalog_json` file, whose
    // entry had to carry `base_instructions` — written as "" — and that "" WIPED
    // CODEX'S SYSTEM PROMPT. Verified against codex-cli 0.153.4 run in isolation
    // against a capture server: with no catalog the request's `instructions` is
    // codex's own 16,979-character prompt; with that catalog the `instructions`
    // field is simply absent, so every Codex agent ran with no system prompt at
    // all. Omitting `base_instructions` is not an option either (codex refuses to
    // start: "missing both `base_instructions` and
    // `model_messages.instructions_template`"). A top-level `model_context_window`
    // gives codex the same real window (131,072 → token_count reports 124,518,
    // exactly what the catalog produced) and leaves the prompt alone. The
    // price is codex's cosmetic "Model metadata for … not found. Defaulting to
    // fallback metadata" warning at startup, which lib/launchStatus.ts already
    // knows is benign.
    //
    // 🔴 `stream_idle_timeout_ms` (a [model_providers.<id>] key in 0.153.4) is how
    // long codex waits between SSE events before it gives up on a response and
    // RECONNECTS — re-sending the whole request while the abandoned generation
    // keeps running upstream. Reasoning deltas cannot be expressed on the
    // Responses side (launch_translate.rs drops them), so a thinking model at
    // high effort streams NOTHING Codex can see for as long as it thinks, which
    // can outlast codex's default. Verified the key is honoured in isolation:
    // 3000 → "idle timeout waiting for SSE" after ~3s of silence and five full
    // re-POSTs; unset → it waited. 30 minutes covers any real think; a dead
    // upstream still fails fast, because the server now reports it as
    // response.failed (see serve_responses).
    let context_line = match context_window {
        Some(window) => format!("model_context_window = {window}\n"),
        None => String::new(),
    };
    format!(
        "# Generated by the ChatOSS `chatoss launch` CLI — safe to delete.\n\
         model = \"{model}\"\n\
         model_provider = \"chatoss\"\n\
         {context_line}\n\
         [model_providers.chatoss]\n\
         name = \"ChatOSS\"\n\
         base_url = \"{base}/v1\"\n\
         env_key = \"OPENAI_API_KEY\"\n\
         wire_api = \"responses\"\n\
         stream_idle_timeout_ms = {idle}\n",
        model = codex_model_arg(model_id),
        base = base_url_root.trim_end_matches('/'),
        idle = CODEX_STREAM_IDLE_TIMEOUT_MS,
    )
}

/// opencode provider config (OPENCODE_CONFIG points at this file per-launch —
/// the user's own ~/.config/opencode is never touched).
///
/// `selected` is the model the user picked (shown in opencode's status line);
/// `catalog` is every ChatOSS model, registered under the provider so
/// opencode's `/models` lists the user's real models — and its own "Recent"
/// section fills in as they switch — instead of one opaque "ChatOSS model" row.
/// `selected_label` names `selected` in that list: the raw id for a plain
/// model, or "<model> · reasoning <level>" when selected is a per-launch
/// handle (card 11) — opencode validates `model` against this map, so the
/// handle the launcher pins MUST be listed, and it must say what it is.
pub fn opencode_config(
    base_url_root: &str,
    selected: &str,
    catalog: &[CatalogModel],
    selected_label: &str,
    auto_approve_all: bool,
) -> String {
    let mut models = serde_json::Map::new();
    for entry in catalog {
        models.insert(
            model_slug(&entry.id),
            json!({ "name": entry.display() }),
        );
    }
    // Always keep the selected model present, even if the catalog is empty or
    // stale (older app build, or a model picked via --model that isn't saved).
    if !selected.trim().is_empty() {
        models
            .entry(model_slug(selected))
            .or_insert_with(|| json!({ "name": selected_label }));
    }
    if models.is_empty() {
        models.insert(MODEL_ALIAS.to_string(), json!({ "name": "ChatOSS model" }));
    }
    json!({
        "$schema": "https://opencode.ai/config.json",
        "model": opencode_model_arg(selected),
        "provider": {
            "chatoss": {
                "npm": "@ai-sdk/openai-compatible",
                "name": "ChatOSS",
                "options": {
                    "baseURL": format!("{}/v1", base_url_root.trim_end_matches('/')),
                },
                "models": Value::Object(models),
            },
        },
        // 🔴 A launched agent must NEVER block on a human approval it cannot
        // see — a Launch sub-agent sits headless behind the terminal-agent
        // panel, so an unanswered opencode permission prompt just hangs; one
        // did for 21 real minutes in a postmortem run. opencode is the one CLI
        // Launch gives NO CLI auto-approval flag (`permissionFlags` in
        // src/lib/launchCommand.ts returns [] for it on purpose — an invented
        // flag would kill the session at startup the same way a removed codex
        // flag once did), so this config block is the ONLY lever: it pre-allows
        // every tool that just does work. `task` is deliberately left unset —
        // opencode's own default applies to nested sub-agent dispatch (see
        // `resolve_model`'s per-launch fallback, which is what keeps a
        // sub-agent's own model request from 404ing).
        //
        // Keys and the ask|allow|deny enum verified against the INSTALLED
        // opencode 1.18.27's own published schema (https://opencode.ai/config.json,
        // fetched 2026-09-03) — $defs.PermissionConfig lists exactly: read,
        // edit, glob, grep, list, bash, task, external_directory, todowrite,
        // question, webfetch, websearch, lsp, doom_loop, skill. Not inferred
        // from docs or memory.
        "permission": {
            "read": "allow",
            "edit": "allow",
            "glob": "allow",
            "grep": "allow",
            "list": "allow",
            // 🔴 The ONE tool whose answer is the user's, not ours. Everything
            // above just reads or edits inside the agent's own throwaway
            // worktree; `bash` runs arbitrary commands on their machine. It was
            // unconditionally "allow", which made every opencode agent a full
            // bypass nobody had opted into. It now follows the same switch
            // claude and codex get through their flags: ask by default (a person
            // who typed `chatoss launch opencode` is sitting right there, and a
            // headless Launch agent's request is surfaced to the user through
            // the orchestrator), allow only on --auto-approve-all.
            "bash": if auto_approve_all { "allow" } else { "ask" },
            "external_directory": "allow",
            "todowrite": "allow",
            "webfetch": "allow",
            "websearch": "allow",
            "lsp": "allow",
            "skill": "allow",
        },
    })
    .to_string()
}

/// Read the local server's port from the launch-server.json discovery file.
pub fn discover_server_port() -> Result<u16, String> {
    let path = chatoss_data_dir().join(PORT_FILE);
    let raw = std::fs::read_to_string(&path)
        .map_err(|_| "ChatOSS isn't running (no local server). Open the ChatOSS app first.".to_string())?;
    let parsed: Value =
        serde_json::from_str(raw.trim()).map_err(|_| "ChatOSS's local server info is unreadable — restart the app.".to_string())?;
    let port = parsed
        .get("port")
        .and_then(Value::as_u64)
        .and_then(|p| u16::try_from(p).ok())
        .ok_or_else(|| "ChatOSS's local server info is unreadable — restart the app.".to_string())?;
    Ok(port)
}

fn http_roundtrip(stream: &mut TcpStream, request: String) -> std::io::Result<(u16, String)> {
    stream.write_all(request.as_bytes())?;
    stream.flush()?;
    let mut buffer = Vec::new();
    let mut reader = BufReader::new(stream.try_clone()?);
    reader.read_to_end(&mut buffer)?;
    let text = String::from_utf8_lossy(&buffer).into_owned();
    let status = text
        .lines()
        .next()
        .and_then(|line| line.split_whitespace().nth(1))
        .and_then(|code| code.parse::<u16>().ok())
        .unwrap_or(0);
    let body = text
        .split_once("\r\n\r\n")
        .map(|(_, body)| body.to_string())
        .unwrap_or_default();
    Ok((status, body))
}

/// Human name for a target, used in the picker title. The alias is accepted for
/// the same reason as in target_binary.
pub fn target_label(target: &str) -> &'static str {
    match target {
        "opencode" => "OpenCode",
        "claude" | "claude-code" => "Claude Code",
        "codex" => "Codex",
        _ => "your CLI",
    }
}

/// Ask the running app for the user's ChatOSS models (recent-first). An older
/// app build has no /launch/models route, so a 404 / parse failure yields an
/// empty catalog and the caller silently keeps the old single-default behavior.
fn fetch_launch_catalog(port: u16) -> Option<Vec<CatalogModel>> {
    let request = format!(
        "GET /launch/models HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\n\r\n"
    );
    let (status, body) = std::net::TcpStream::connect(("127.0.0.1", port))
        .and_then(|mut conn| http_roundtrip(&mut conn, request))
        .ok()?;
    if status != 200 {
        return None;
    }
    let parsed: Value = serde_json::from_str(body.trim()).ok()?;
    let models = parsed.get("models")?.clone();
    serde_json::from_value::<Vec<CatalogModel>>(models).ok()
}

/// `chatoss debug errors` — print the app's captured webview errors (newest
/// first) by reading GET /debug/errors from the local server. The desktop app
/// must be running (it hosts the server).
fn cli_debug_errors(argv: &[String]) -> i32 {
    let sub = argv.get(2).map(|s| s.as_str()).unwrap_or("");
    if sub != "errors" {
        eprintln!("chatoss: unknown debug subcommand \"{sub}\".\n\nUsage: chatoss debug errors");
        return 2;
    }
    let port = match discover_server_port() {
        Ok(port) => port,
        Err(message) => {
            eprintln!("chatoss: {message}");
            return 1;
        }
    };
    let request = format!(
        "GET /debug/errors HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\n\r\n"
    );
    let (status, body) = match std::net::TcpStream::connect(("127.0.0.1", port))
        .and_then(|mut conn| http_roundtrip(&mut conn, request))
    {
        Ok(result) => result,
        Err(_) => {
            eprintln!("chatoss: ChatOSS isn't running. Open the ChatOSS app first — it hosts the local model server.");
            return 1;
        }
    };
    if status != 200 {
        eprintln!("chatoss: the ChatOSS local server rejected the request ({status}). Is the app up to date?");
        return 1;
    }
    let parsed: Value = match serde_json::from_str(&body) {
        Ok(value) => value,
        Err(_) => {
            eprintln!("chatoss: the server returned an unreadable response.");
            return 1;
        }
    };
    // "Could not read the log" is not "no errors": say why, and fail, so a
    // script cannot mistake a locked or missing db for a clean run.
    if let Some(reason) = parsed.get("unavailable").and_then(Value::as_str) {
        eprintln!("chatoss: the app's error log could not be read — {reason}");
        return 1;
    }
    let errors = parsed.get("errors").and_then(Value::as_array).cloned().unwrap_or_default();
    if errors.is_empty() {
        println!("No captured webview errors.");
        return 0;
    }
    println!("{} captured webview error{} (newest first):", errors.len(), if errors.len() == 1 { "" } else { "s" });
    for error in errors {
        let message = error.get("message").and_then(Value::as_str).unwrap_or("(no message)");
        let source = error.get("source").and_then(Value::as_str).unwrap_or("unknown");
        let created = error.get("createdAt").and_then(Value::as_i64).unwrap_or(0);
        println!("- [{source}] {message} (at {created})");
        if let Some(stack) = error.get("stack").and_then(Value::as_str) {
            for line in stack.lines().take(6) {
                println!("    {line}");
            }
        }
    }
    0
}

/// The CLI entrypoint (called by the chatoss [[bin]] main). Returns a process
/// exit code.
pub fn cli_main(argv: Vec<String>) -> i32 {
    // `chatoss debug errors` — print the app's captured webview errors
    // (postmortem card 1). Reads them from the local server's
    // GET /debug/errors, so the desktop app must be running.
    if argv.get(1).map(|s| s.as_str()) == Some("debug") {
        return cli_debug_errors(&argv);
    }
    let args = match parse_cli_args(&argv) {
        Ok(args) => args,
        Err(help) => {
            print!("{help}");
            return 2;
        }
    };

    // 1) The ChatOSS app must be running (it hosts the local server).
    let port = match discover_server_port() {
        Ok(port) => port,
        Err(message) => {
            eprintln!("chatoss: {message}");
            return 1;
        }
    };
    let base = format!("http://127.0.0.1:{port}");

    // 1b) Which model? `--model <id>` pins one non-interactively. Otherwise open
    // the picker on the user's ChatOSS models (the same list, recent-first, as
    // the app's model selector) — `ollama launch`'s interaction. If the app has
    // never exported a catalog (older build / fresh profile) we fall through
    // with no override, i.e. the pre-v1.14.3 behavior: the picker default.
    let catalog = fetch_launch_catalog(port).unwrap_or_default();
    let chosen: Option<String> = match args.model.clone() {
        Some(pinned) => Some(pinned),
        None => {
            if catalog.is_empty() {
                None
            } else {
                let items: Vec<crate::launch_picker::PickerItem> = catalog
                    .iter()
                    .map(|entry| crate::launch_picker::PickerItem {
                        id: entry.id.clone(),
                        label: entry.display().to_string(),
                        provider: entry.provider.clone(),
                    })
                    .collect();
                let title = format!("Select a ChatOSS model for {}", target_label(&args.target));
                match crate::launch_picker::pick_model(&title, &items) {
                    Ok(Some(index)) => Some(catalog[index].id.clone()),
                    Ok(None) => {
                        eprintln!("chatoss: cancelled — no model selected.");
                        return 130;
                    }
                    Err(message) => {
                        eprintln!("chatoss: {message}");
                        return 1;
                    }
                }
            }
        }
    };

    // 1c) Post the launch request. `--model` pins the picker default; `--effort`
    // (card 11) additionally registers THIS launch, and the server answers with
    // a per-launch model HANDLE the coding CLI will use as its model id — so
    // this agent's effort travels on every request it makes. No --effort → the
    // request is the legacy { model } shape and the model→effort map applies.
    let configure_body = json!({ "model": chosen, "effort": args.effort });
    let configure_request = format!(
        "POST /launch/configure HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
        configure_body.to_string().len(),
        configure_body.to_string(),
    );
    let (status, body) = match std::net::TcpStream::connect(("127.0.0.1", port))
        .and_then(|mut conn| http_roundtrip(&mut conn, configure_request))
    {
        Ok(result) => result,
        Err(_) => {
            eprintln!("chatoss: ChatOSS isn't running. Open the ChatOSS app first — it hosts the local model server.");
            return 1;
        }
    };
    if status != 200 {
        eprintln!("chatoss: the ChatOSS local server rejected the launch ({status}). Is the app up to date?");
        return 1;
    }
    let parsed_response: Value = serde_json::from_str::<Value>(&body).unwrap_or(Value::Null);
    let model = parsed_response
        .get("model")
        .and_then(Value::as_str)
        .map(|s| s.to_string())
        .unwrap_or_default();
    let launch_handle: Option<String> = parsed_response
        .get("launch")
        .and_then(Value::as_str)
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    // 🔴 This CLI process is a separate binary from the app that hosts the
    // local server — it has no ModelSources of its own, so the model's real
    // context window (when known) has to ride back on THIS response. See
    // status_body/ollama_context_length. None for a non-Ollama model or an
    // unreachable daemon — never guessed.
    let context_length: Option<u64> = parsed_response.get("contextLength").and_then(Value::as_u64);
    // 🔴 An --effort the server did not answer with a handle is never a guess:
    // an older app build ignores the field. Say so and continue WITHOUT the
    // per-launch override (the model→effort map still applies), so the agent
    // still runs — the user was told, the effort was not silently invented.
    if args.effort.is_some() && launch_handle.is_none() {
        eprintln!(
            "chatoss: this ChatOSS build does not support --effort yet; using the model's configured effort instead. Update ChatOSS and re-launch for a per-launch effort."
        );
    }

    // 2) The target CLI must be installed.
    let bin_name = target_binary(&args.target);
    let Some(cli_path) = find_on_path(bin_name) else {
        eprintln!("chatoss: \"{bin_name}\" is not installed or not on your PATH.");
        eprintln!("{}", target_install_hint(&args.target));
        return 1;
    };

    // 3) Build the per-target provider wiring. When the launch registered a
    //    handle, the CLI is told to use THE HANDLE as its model id (it resolves
    //    to this launch's model + effort on every request); otherwise the
    //    model's slug, as before.
    let model_arg = launch_handle.clone().unwrap_or_else(|| model.clone());
    // What the config files should SHOW for it: the handle is opaque, so label
    // it with the model's display name plus the effort the user chose.
    let shown_model = catalog
        .iter()
        .find(|entry| entry.id == model)
        .map(|entry| entry.display().to_string())
        .unwrap_or_else(|| model.clone());
    let model_arg_label = match (&launch_handle, &args.effort) {
        (Some(_), Some(level)) => format!("{shown_model} · reasoning {level}"),
        _ => shown_model.clone(),
    };

    let data_dir = chatoss_data_dir();
    let _ = std::fs::create_dir_all(&data_dir);

    let mut command;
    match args.target.as_str() {
        "claude" => {
            let claude_model = claude_code_model_arg(&model_arg);
            command = std::process::Command::new(&cli_path);
            command.args(["--model".to_string(), claude_model.clone()]).args(&args.extra);
            for (key, value) in claude_code_env(&base, &claude_model, context_length) {
                command.env(key, value);
            }
        }
        "codex" => {
            let codex_home = data_dir.join("launch-codex-home");
            let _ = std::fs::create_dir_all(&codex_home);
            // The real context window rides in config.toml as
            // `model_context_window`, only when it is actually known — a WRONG
            // number is worse than codex's own fallback. This is the fix for
            // codex running a turn straight into `prompt too long` without
            // knowing it was close. 🔴 NOT a model_catalog_json: that file's
            // `base_instructions` wiped codex's system prompt (see
            // codex_config_toml), so an older build's leftover is removed too.
            let _ = std::fs::remove_file(codex_home.join(LEGACY_CODEX_MODEL_CATALOG_FILE));
            let _ = std::fs::write(
                codex_home.join("config.toml"),
                codex_config_toml(&base, &model_arg, context_length),
            );
            command = std::process::Command::new(&cli_path);
            command.args(&args.extra);
            for (key, value) in codex_env() {
                command.env(key, value);
            }
            command.env("CODEX_HOME", &codex_home);
        }
        "opencode" => {
            let config_path = data_dir.join("launch-opencode-config.json");
            let _ = std::fs::write(
                &config_path,
                opencode_config(&base, &model_arg, &catalog, &model_arg_label, args.auto_approve_all),
            );
            command = std::process::Command::new(&cli_path);
            command.args(&args.extra);
            command.env("OPENCODE_CONFIG", &config_path);
        }
        _ => unreachable!("parse_cli_args validated the target"),
    }
    // 🔴 Do NOT set NO_COLOR here. It was set unconditionally from the very first
    // commit of `chatoss launch`, with no stated reason, and it is why every
    // coding CLI rendered as flat white text inside ChatOSS while the same
    // command in Terminal.app came out in colour. Nothing depends on the output
    // being colourless: every heuristic in the app (prompt detection, trust-gate
    // matching, task verification, the degenerate-output detector) reads the
    // RENDERED screen out of a terminal emulator, which turns SGR codes into cell
    // attributes and hands back plain text either way.
    let shown = catalog
        .iter()
        .find(|entry| entry.id == model)
        .map(|entry| entry.display().to_string())
        .unwrap_or_else(|| model.clone());
    // Say the effort too — a launch that asked for one is a choice the user (or
    // the engine that spawned this agent) made, and the launch line is the one
    // place it is visible from the terminal the agent runs in.
    let effort_note = args
        .effort
        .as_deref()
        .map(|level| format!(", effort: {level}"))
        .unwrap_or_default();
    println!(
        "chatoss: launching {} through ChatOSS (model: {shown}{effort_note})",
        cli_path.display()
    );
    match command.status() {
        Ok(status) => status.code().unwrap_or(0),
        Err(e) => {
            eprintln!("chatoss: could not start {}: {e}", cli_path.display());
            1
        }
    }
}

// ─────────────────────────────────────────────────────────────────────────────
// Tests
// ─────────────────────────────────────────────────────────────────────────────

#[cfg(test)]
mod tests {
    use super::*;

    /// This file's own source, for the tests that pin how a function is written.
    /// 🔴 Line endings normalised: a Windows checkout is CRLF, so a guard that
    /// splits on "\n}\n" (or any multi-line needle) found nothing there and
    /// failed only on the Windows CI.
    fn launch_source() -> String {
        include_str!("launch.rs").replace("\r\n", "\n")
    }

    fn arg_list(items: &[&str]) -> Vec<String> {
        let mut out = vec!["chatoss".to_string()];
        out.extend(items.iter().map(|s| s.to_string()));
        out
    }

    // ── install-time exec-bit repair ───────────────────────────────────────
    // Regression (fixed for v1.14.1): the universal-build lipo step produced
    // a mode-0600 chatoss inside ChatOSS.app — the shipped CLI could not be
    // executed, and the installed `chatoss` command failed with "permission
    // denied". ensure_executable must repair exactly that file mode, and
    // leave already-executable files untouched.
    #[test]
    #[cfg(unix)]
    fn ensure_executable_repairs_mode_600_bundled_cli() {
        use std::io::Write as _;
        use std::os::unix::fs::PermissionsExt;
        let dir = std::env::temp_dir().join(format!("chatoss-exec-bit-{}", std::process::id()));
        std::fs::create_dir_all(&dir).expect("create temp dir");
        let file = dir.join("chatoss");
        {
            let mut f = std::fs::File::create(&file).expect("create file");
            f.write_all(b"#!/bin/sh\n").expect("write file");
        }
        // The exact failing mode observed in the shipped v1.14.0 bundle.
        std::fs::set_permissions(&file, std::fs::Permissions::from_mode(0o600))
            .expect("set the failing 0600 mode");
        ensure_executable(&file).expect("repair the exec bit");
        let mode = std::fs::metadata(&file).unwrap().permissions().mode();
        assert_ne!(mode & 0o111, 0, "exec bit restored (mode {mode:o})");

        // Already-executable files keep their mode untouched.
        std::fs::set_permissions(&file, std::fs::Permissions::from_mode(0o755)).expect("set 755");
        ensure_executable(&file).expect("no-op for executable files");
        let mode_after = std::fs::metadata(&file).unwrap().permissions().mode();
        assert_eq!(mode_after & 0o777, 0o755, "mode preserved when already executable");

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    #[cfg(unix)]
    fn ensure_executable_missing_file_is_an_error() {
        let missing = std::env::temp_dir().join("chatoss-ensure-executable-missing");
        assert!(ensure_executable(&missing).is_err());
    }

    // ── the bundled CLI's file name (item 3) ───────────────────────────────
    // 🔴 On Windows the bundled binary is `chatoss.exe`; launch_install_cli
    // checked for `chatoss`, so "Install chatoss command" could never succeed
    // there. The Windows arm is #[cfg(windows)] and never compiles on a Mac, so
    // the name is a pure function both platforms' answers can be tested with.
    #[test]
    fn the_bundled_cli_is_found_by_its_platform_file_name() {
        assert_eq!(bundled_cli_file_name_for(".exe"), "chatoss.exe", "Windows");
        assert_eq!(bundled_cli_file_name_for(""), "chatoss", "macOS / Linux");
        assert_eq!(bundled_cli_file_name(), format!("chatoss{}", std::env::consts::EXE_SUFFIX));
        #[cfg(not(windows))]
        assert_eq!(bundled_cli_file_name(), "chatoss");
        // launch_install_cli resolves the binary through it — which is ALSO the
        // path the Windows .cmd shim runs — and nowhere by a hard-coded name.
        let src = launch_source();
        let body = src.split_once("pub fn launch_install_cli()").expect("launch_install_cli").1;
        let body = body.split_once("\n}\n").expect("its body").0;
        assert!(body.contains("let cli = dir.join(bundled_cli_file_name());"), "{body}");
        // (The unix SYMLINK is still named `chatoss` — that name is the command
        // the user types, not the bundled file's.)
        assert!(!body.contains("let cli = dir.join(\"chatoss\")"), "no hard-coded binary name: {body}");
        assert!(body.contains("\"@echo off\\r\\n\\\"{}\\\" %*\\r\\n\", cli.display()"), "the shim runs `cli`: {body}");
    }

    // ── managed-state registration ─────────────────────────────────────────
    // 🔴 Regression (v1.13.0 – v1.14.1 crashed instantly on launch, SIGABRT):
    // LaunchServerState was never `.manage()`d, so start_launch_server's
    // `app.state()` panicked with "state() called before manage()". Tauri runs
    // `setup` inside macOS's applicationDidFinishLaunching:, an extern "C"
    // callback a panic cannot unwind out of — so it aborted the whole app
    // before the window drew. Two invariants keep that dead: main.rs registers
    // the state, and this module never fetches it with the panicking `state()`.

    // ── data-dir isolation (CHATOSS_DATA_DIR) ──────────────────────────────
    // 🔴 The packaged --self-test gate boots a full app in the SAME data dir as
    // the user's running ChatOSS; its launch server overwrote the live app's
    // launch-server.json and exited via process::exit (no clean-shutdown
    // removal), so after every gate run `chatoss launch` said "ChatOSS isn't
    // running" until the app was restarted. main.rs isolates the self-test via
    // CHATOSS_DATA_DIR; the server must follow it — to the same place the CLI
    // already resolves through chatoss_data_dir().

    #[test]
    fn launch_server_data_dir_honors_chatoss_data_dir() {
        let app_dir = PathBuf::from("app-data");
        // No override (or a blank one) → the app's own ChatOSS/ subfolder, where
        // the frontend's app_data_* exports land.
        assert_eq!(launch_server_data_dir(None, &app_dir), app_dir.join("ChatOSS"));
        assert_eq!(launch_server_data_dir(Some("  ".to_string()), &app_dir), app_dir.join("ChatOSS"));
        // An override → the port file resolves UNDER it, exactly where the CLI's
        // discover_server_port looks (same function as chatoss_data_dir).
        let isolated = std::env::temp_dir().join("chatoss-self-test-data");
        let override_value = isolated.to_string_lossy().into_owned();
        let dir = launch_server_data_dir(Some(override_value.clone()), &app_dir);
        assert_eq!(dir, isolated);
        assert!(dir.join(PORT_FILE).starts_with(&isolated));
        assert_eq!(dir.join(PORT_FILE), chatoss_data_dir_with(Some(override_value)).join(PORT_FILE));
        // And start_launch_server actually feeds the variable in (the resolver
        // alone proves nothing if the server never calls it).
        let src = launch_source();
        let body = src
            .split_once("pub fn start_launch_server")
            .expect("start_launch_server is defined in this file")
            .1;
        let body = body.split_once("\nfn run_server").map_or(body, |(b, _)| b);
        assert!(
            body.contains("launch_server_data_dir(std::env::var(\"CHATOSS_DATA_DIR\")"),
            "start_launch_server must resolve its dir through launch_server_data_dir with CHATOSS_DATA_DIR"
        );
    }

    #[test]
    fn main_rs_manages_launch_server_state() {
        let main_rs = include_str!("main.rs");
        let managed = main_rs
            .lines()
            .filter(|l| l.contains(".manage("))
            .any(|l| l.contains("LaunchServerState"));
        assert!(
            managed,
            "main.rs must `.manage(chat_oss::launch::LaunchServerState::default())` — without it \
             start_launch_server cannot resolve its state and the app aborts at launch"
        );
    }

    #[test]
    fn start_launch_server_never_uses_panicking_state() {
        let src = launch_source();
        let body = src
            .split_once("pub fn start_launch_server")
            .expect("start_launch_server is defined in this file")
            .1;
        let body = body.split_once("\nfn run_server").map_or(body, |(b, _)| b);
        assert!(
            !body.contains("app.state()") && !body.contains("app.state::<"),
            "start_launch_server must resolve state with try_state, never state(): state() panics \
             when the type was not managed, and a panic in Tauri setup aborts the app on macOS"
        );
        assert!(
            body.contains("try_state"),
            "start_launch_server must resolve LaunchServerState via try_state"
        );
    }

    // ── CLI arg parsing ────────────────────────────────────────────────────

    #[test]
    fn cli_parse_no_args_shows_help() {
        let result = parse_cli_args(&arg_list(&[]));
        assert!(result.is_err());
        let help = result.unwrap_err();
        // The help lists the canonical targets — each id IS a binary name — and
        // still teaches the legacy alias so old commands keep reading as valid.
        assert!(help.contains("opencode") && help.contains("claude") && help.contains("codex"));
        assert!(help.contains("claude-code"), "the help must mention the claude-code alias");
    }

    #[test]
    fn cli_parse_unknown_target_shows_help() {
        let result = parse_cli_args(&arg_list(&["launch", "cursor"]));
        assert!(result.is_err());
        let help = result.unwrap_err();
        assert!(help.contains("Unknown target \"cursor\""));
        assert!(help.contains("opencode"));
    }

    #[test]
    fn cli_parse_valid_targets() {
        for target in LAUNCH_TARGETS {
            let args = parse_cli_args(&arg_list(&["launch", target])).unwrap();
            assert_eq!(args.target, target);
            assert_eq!(args.model, None);
            assert!(args.extra.is_empty());
        }
    }

    // ── the legacy alias (card 14: id == binary, alias kept) ────────────────
    // `chatoss launch claude-code` MUST keep working — the id was renamed to
    // the binary name, and every surface that ever accepted the old spelling
    // (typed commands, saved scripts) resolves it onto the canonical id.

    #[test]
    fn cli_parse_accepts_the_legacy_claude_code_alias() {
        for spelling in ["launch claude-code", "claude-code"] {
            let argv: Vec<String> = std::iter::once("chatoss".to_string())
                .chain(spelling.split_whitespace().map(str::to_string))
                .collect();
            let args = parse_cli_args(&argv).unwrap();
            assert_eq!(args.target, "claude", "{spelling} canonicalizes to the claude id");
            // The alias resolves the REAL binary, the install hint, and the
            // label — never a "claude-code binary is missing" dead end.
            assert_eq!(target_binary(&args.target), "claude");
            assert_eq!(target_binary("claude-code"), "claude");
            assert!(!target_install_hint("claude-code").is_empty());
            assert_eq!(target_label("claude-code"), "Claude Code");
        }
        // And without the optional `launch` keyword, the alias still works.
        let args = parse_cli_args(&arg_list(&["claude-code", "--model", "gemma4:12b"])).unwrap();
        assert_eq!(args.target, "claude");
        assert_eq!(args.model.as_deref(), Some("gemma4:12b"));
    }

    #[test]
    fn cli_parse_model_flag_and_extra_args() {
        let args = parse_cli_args(&arg_list(&["launch", "claude", "--model", "gemma4:12b", "--continue"]))
            .unwrap();
        assert_eq!(args.target, "claude");
        assert_eq!(args.model.as_deref(), Some("gemma4:12b"));
        assert_eq!(args.extra, vec!["--continue".to_string()]);
        // --model=VALUE form
        let args = parse_cli_args(&arg_list(&["launch", "codex", "--model=anthropic/claude-sonnet-4-5"]))
            .unwrap();
        assert_eq!(args.model.as_deref(), Some("anthropic/claude-sonnet-4-5"));
    }

    #[test]
    fn cli_parse_target_without_launch_keyword_also_works() {
        // `chatoss opencode` — the keyword is optional sugar.
        let args = parse_cli_args(&arg_list(&["opencode"])).unwrap();
        assert_eq!(args.target, "opencode");
    }

    #[test]
    fn cli_parse_model_without_value_is_an_error() {
        assert!(parse_cli_args(&arg_list(&["launch", "codex", "--model"])).is_err());
    }

    // ── id == binary (card 14) ──────────────────────────────────────────────
    // The invariant that motivated the rename: an id that drifts from its
    // binary silently breaks availability checks (the old `claude-code` id
    // probed PATH for a binary named `claude-code` that never exists while the
    // real binary is `claude`). Every canonical target must resolve to ITSELF
    // on PATH, and every alias must resolve to a canonical id — never a dead
    // end. The webview half of this invariant lives in
    // src/lib/launchCliIdInvariant.test.ts, which reads this file and pins
    // the two catalogs to each other.

    #[test]
    fn every_launch_target_id_is_its_binary_name() {
        for target in LAUNCH_TARGETS {
            assert_eq!(
                target_binary(target),
                target,
                "launch id \"{target}\" must be its own binary name (card 14: id == binary)"
            );
            assert!(!target_install_hint(target).is_empty(), "\"{target}\" needs an install hint");
            assert_ne!(target_label(target), "your CLI", "\"{target}\" needs a label");
        }
    }

    #[test]
    fn every_launch_target_alias_resolves_to_a_canonical_target() {
        for (alias, canonical) in LAUNCH_TARGET_ALIASES {
            assert_ne!(alias, canonical, "an alias is never its own canonical id");
            assert!(
                LAUNCH_TARGETS.contains(&canonical),
                "alias \"{alias}\" points at unknown canonical \"{canonical}\""
            );
            assert_eq!(target_binary(alias), target_binary(canonical));
            assert_eq!(canonicalize_target(alias), canonical);
            assert_eq!(canonicalize_target(canonical), canonical);
        }
    }

    // ── --effort (card 11: per-launch effort) ─────────────────────────────

    #[test]
    fn cli_parse_effort_flag_both_forms() {
        let args = parse_cli_args(&arg_list(&["launch", "opencode", "--effort", "max", "--model", "gemma4:12b"]))
            .unwrap();
        assert_eq!(args.effort.as_deref(), Some("max"));
        assert_eq!(args.model.as_deref(), Some("gemma4:12b"));
        // --effort=VALUE form, and case-insensitive levels.
        let args = parse_cli_args(&arg_list(&["launch", "codex", "--effort=HIGH"])).unwrap();
        assert_eq!(args.effort.as_deref(), Some("high"));
        // Absent → None: the model→effort map applies, exactly as before.
        let args = parse_cli_args(&arg_list(&["launch", "claude"])).unwrap();
        assert_eq!(args.effort, None);
    }

    #[test]
    fn cli_parse_effort_unknown_level_is_an_error_not_a_guess() {
        // 🔴 A typo like "hig" must fail at the argv — before the picker, before
        // the server — never round to a silent default that changes how the
        // model reasons for the whole session.
        let result = parse_cli_args(&arg_list(&["launch", "opencode", "--effort", "hig"]));
        assert!(result.is_err());
        assert!(result.unwrap_err().contains("not a reasoning effort"));
        assert!(parse_cli_args(&arg_list(&["launch", "codex", "--effort"])).is_err());
        assert!(parse_cli_args(&arg_list(&["launch", "codex", "--effort="])).is_err());
    }

    #[test]
    fn cli_help_documents_the_effort_flag() {
        assert!(cli_help().contains("--effort"), "the help must teach the flag");
        assert!(cli_help().contains("`--`"), "the help must teach the pass-through separator");
    }

    #[test]
    fn cli_parse_stops_at_double_dash_and_forwards_the_rest_verbatim() {
        // 🔴 `--` ends chatoss's own options. Before it existed every --effort and
        // --model in argv was consumed as OURS, so a target CLI's same-named flag
        // (claude's own --effort, say) could never reach it.
        let args = parse_cli_args(&arg_list(&[
            "launch", "claude", "--effort", "high", "--", "--effort", "low", "--model", "opus", "-h",
        ]))
        .unwrap();
        assert_eq!(args.effort.as_deref(), Some("high"), "ours, before the separator");
        assert_eq!(args.model, None, "--model after -- is the target's, not ours");
        assert_eq!(args.extra, vec!["--effort", "low", "--model", "opus", "-h"]);
        // The separator itself is consumed; a second one is forwarded literally.
        let args = parse_cli_args(&arg_list(&["launch", "codex", "--", "--", "x"])).unwrap();
        assert_eq!(args.extra, vec!["--", "x"]);
        // Unknown args before it stay extra too, in argv order; an invalid effort
        // AFTER it is not ours to validate.
        let args = parse_cli_args(&arg_list(&[
            "launch", "opencode", "--verbose", "--model=gemma4:12b", "--", "--effort=bogus",
        ]))
        .unwrap();
        assert_eq!(args.model.as_deref(), Some("gemma4:12b"));
        assert_eq!(args.extra, vec!["--verbose", "--effort=bogus"]);
        // --help before -- is ours (Err = show help); after -- it is the target's.
        assert!(parse_cli_args(&arg_list(&["launch", "codex", "--help", "--"])).is_err());
        assert_eq!(
            parse_cli_args(&arg_list(&["launch", "codex", "--", "--help"])).unwrap().extra,
            vec!["--help"]
        );
    }

    // ── Per-target env/config construction ────────────────────────────────

    #[test]
    fn claude_code_env_points_anthropic_base_url_at_local_server() {
        let handle = "chatoss-l-0123456789abcdef0123456789abcdef";
        let env = claude_code_env("http://127.0.0.1:49152", handle, None);
        assert_eq!(
            env,
            vec![
                ("ANTHROPIC_BASE_URL".to_string(), "http://127.0.0.1:49152".to_string()),
                ("ANTHROPIC_AUTH_TOKEN".to_string(), "chatoss-local".to_string()),
                // 🔴 Item 5: Claude Code's own model choices are pinned to THIS
                // launch's model. Without them a Task sub-agent or a Haiku
                // background call arrived with a vendor id and was served by
                // whichever agent launched LAST — its model, provider, effort.
                ("ANTHROPIC_DEFAULT_OPUS_MODEL".to_string(), handle.to_string()),
                ("ANTHROPIC_DEFAULT_SONNET_MODEL".to_string(), handle.to_string()),
                ("ANTHROPIC_DEFAULT_HAIKU_MODEL".to_string(), handle.to_string()),
                ("ANTHROPIC_DEFAULT_FABLE_MODEL".to_string(), handle.to_string()),
                ("CLAUDE_CODE_SUBAGENT_MODEL".to_string(), handle.to_string()),
                ("ANTHROPIC_SMALL_FAST_MODEL".to_string(), handle.to_string()),
            ]
        );
        // Whatever this launch's model is, every one of its model vars says it.
        let env = claude_code_env("http://127.0.0.1:1", "gemma4-12b", None);
        for key in CLAUDE_CODE_MODEL_ENV {
            let value = env.iter().find(|(k, _)| k == key).map(|(_, v)| v.as_str());
            assert_eq!(value, Some("gemma4-12b"), "{key}");
        }
        // And the value is exactly what `--model` gets (cli_main passes both the
        // same claude_code_model_arg), which the server resolves per request.
        let src = launch_source();
        let claude_arm = src.split_once("        \"claude\" => {\n            let claude_model").expect("cli_main's claude arm").1;
        let claude_arm = claude_arm.split_once("        \"codex\" => {").expect("…up to the codex arm").0;
        assert!(claude_arm.contains("claude_code_env(&base, &claude_model, context_length)"), "{claude_arm}");
        assert!(claude_arm.contains("\"--model\".to_string(), claude_model.clone()"), "{claude_arm}");
    }

    #[test]
    fn claude_code_env_carries_the_models_real_context_window_only_when_known() {
        let window_of = |env: &[(String, String)]| {
            env.iter().find(|(key, _)| key == CLAUDE_CODE_CONTEXT_WINDOW_ENV).map(|(_, value)| value.clone())
        };
        // Known: Claude Code auto-compacts against the model's window, not an
        // assumed 200k.
        assert_eq!(
            window_of(&claude_code_env("http://127.0.0.1:1", "gemma4-12b", Some(131_072))),
            Some("131072".to_string())
        );
        // Unknown (a cloud model, a daemon that is down) or nonsense: absent, so
        // Claude Code keeps its own fallback — never a guessed number.
        assert_eq!(window_of(&claude_code_env("http://127.0.0.1:1", "gemma4-12b", None)), None);
        assert_eq!(window_of(&claude_code_env("http://127.0.0.1:1", "gemma4-12b", Some(0))), None);
        // The name is the one the 2.1.272 bundle reads — not a paraphrase.
        assert_eq!(CLAUDE_CODE_CONTEXT_WINDOW_ENV, "CLAUDE_CODE_MAX_CONTEXT_TOKENS");
    }

    // ── The CLI-facing model handle ─────────────────────────────────────────
    // v1.14.3: each target is now told the SELECTED model (as a slug), not one
    // opaque "chatoss-model" alias, so the CLI's status line and its /models
    // browser show the user's real model names. The alias survives only as the
    // empty-selection fallback (and the server still resolves it).
    #[test]
    fn model_arg_is_a_slug_of_the_selected_model() {
        assert_eq!(claude_code_model_arg("gemma4:12b"), "gemma4-12b");
        assert_eq!(claude_code_model_arg("userkey::p-1::glm-4.7"), "userkey-p-1-glm-4.7");
        assert_eq!(
            claude_code_model_arg("anthropic/claude-sonnet-4-5"),
            "anthropic-claude-sonnet-4-5"
        );
        // No selection → the legacy alias (the server maps it to the default).
        assert_eq!(claude_code_model_arg(""), MODEL_ALIAS);
        assert_eq!(codex_model_arg("glm-5.3-flash:cloud"), "glm-5.3-flash-cloud");
        assert_eq!(
            opencode_model_arg("glm-5.3-flash:cloud"),
            "chatoss/glm-5.3-flash-cloud"
        );
    }

    // A slug must never contain the characters opencode/codex use to split
    // "provider/model", or the CLI would address the wrong provider.
    #[test]
    fn model_slug_strips_path_and_tag_separators() {
        for id in [
            "gemma4:12b",
            "anthropic/claude-sonnet-4-5",
            "userkey::p-1::glm-4.7",
            "glm-5.3-flash:cloud",
            "vendor/family:tag",
        ] {
            let slug = model_slug(id);
            assert!(!slug.contains('/'), "{id} → {slug} still has a slash");
            assert!(!slug.contains(':'), "{id} → {slug} still has a colon");
            assert!(!slug.is_empty(), "{id} produced an empty slug");
            assert_eq!(slug, model_slug(id), "slug must be deterministic");
        }
        // Distinct ids must not collide onto one slug.
        assert_ne!(model_slug("a/b"), model_slug("a/c"));
        // Degenerate input still yields a usable handle.
        assert_eq!(model_slug("///"), MODEL_ALIAS);
        assert_eq!(model_slug(""), MODEL_ALIAS);
    }

    #[test]
    fn codex_config_toml_targets_local_server_v1() {
        let toml = codex_config_toml("http://127.0.0.1:49152", "glm-5.3-flash:cloud", None);
        assert!(toml.contains("model_provider = \"chatoss\""));
        // 🔴 Codex 0.149.1 REFUSES wire_api = "chat" — it exits telling you to set
        // "responses". Verified against the real CLI. Stating the key explicitly
        // means the config says what Codex requires rather than relying on a
        // default that has already changed once.
        assert!(toml.contains("wire_api = \"responses\""), "got: {toml}");
        assert!(!toml.contains("wire_api = \"chat\""), "chat is rejected by codex 0.149+");
        assert!(toml.contains("base_url = \"http://127.0.0.1:49152/v1\""));
        assert!(toml.contains("env_key = \"OPENAI_API_KEY\""));
        // The selected model, not the opaque alias.
        assert!(toml.contains("model = \"glm-5.3-flash-cloud\""), "got: {toml}");
        // No context length known → no context-window line at all (never a
        // guessed number; codex falls back to its own metadata as it always did).
        assert!(!toml.contains("model_context_window"), "got: {toml}");
        // base_url never keeps a trailing slash from a root with one
        let toml = codex_config_toml("http://127.0.0.1:49152/", "gemma4:12b", None);
        assert!(toml.contains("base_url = \"http://127.0.0.1:49152/v1\""));
    }

    #[test]
    fn codex_config_toml_declares_the_context_window_without_a_model_catalog() {
        // 🔴 Item 2: the window used to ride in a model_catalog_json file whose
        // `base_instructions: ""` WIPED codex's system prompt — verified against
        // codex-cli 0.153.4 in isolation (with the catalog the request carried
        // no `instructions` at all; without it, codex's 16,979-char prompt). A
        // top-level `model_context_window` gives codex the same window
        // (token_count reported 124,518 of 131,072 either way) and leaves the
        // prompt alone.
        let toml = codex_config_toml("http://127.0.0.1:49152", "gemma4:12b", Some(131072));
        assert!(toml.contains("\nmodel_context_window = 131072\n"), "got: {toml}");
        assert!(
            toml.find("model_context_window").unwrap() < toml.find("[model_providers.chatoss]").unwrap(),
            "a TOP-LEVEL key — inside the provider table it would mean nothing: {toml}"
        );
        assert!(!toml.contains("model_catalog_json"), "never a catalog again: {toml}");
        assert!(!toml.contains("base_instructions"), "{toml}");
        assert!(toml.contains("model = \"gemma4-12b\""), "got: {toml}");
    }

    #[test]
    fn codex_config_toml_gives_a_thinking_model_a_generous_stream_idle_timeout() {
        // 🔴 Item 4: reasoning cannot be forwarded on the Responses side, so a
        // thinking model streams nothing Codex can see while it thinks; past the
        // idle timeout codex RECONNECTS and re-sends the whole request while the
        // first generation keeps running upstream. `stream_idle_timeout_ms` is a
        // [model_providers.<id>] key in codex 0.153.4 (verified in isolation: 3000
        // → "idle timeout waiting for SSE" after ~3s and five re-POSTs).
        let toml = codex_config_toml("http://127.0.0.1:49152", "gemma4:12b", None);
        let table = toml.find("[model_providers.chatoss]").expect("the provider table");
        let key = toml.find("stream_idle_timeout_ms = 1800000\n").expect("the idle timeout");
        assert!(key > table, "it belongs to the provider table: {toml}");
        assert_eq!(CODEX_STREAM_IDLE_TIMEOUT_MS, 1_800_000);
    }

    #[test]
    fn codex_config_toml_is_exactly_the_document_verified_against_codex() {
        // This exact text (port aside) was run through codex-cli 0.153.4 in an
        // isolated CODEX_HOME against a capture server: accepted, full system
        // prompt sent, the declared window honoured. Change it only with a
        // re-run of that check.
        let toml = codex_config_toml("http://127.0.0.1:49152", "chatoss-l-0123456789abcdef0123456789abcdef", Some(131072));
        assert_eq!(
            toml,
            "# Generated by the ChatOSS `chatoss launch` CLI — safe to delete.\n\
             model = \"chatoss-l-0123456789abcdef0123456789abcdef\"\n\
             model_provider = \"chatoss\"\n\
             model_context_window = 131072\n\
             \n\
             [model_providers.chatoss]\n\
             name = \"ChatOSS\"\n\
             base_url = \"http://127.0.0.1:49152/v1\"\n\
             env_key = \"OPENAI_API_KEY\"\n\
             wire_api = \"responses\"\n\
             stream_idle_timeout_ms = 1800000\n"
        );
    }

    #[test]
    fn codex_env_sets_the_provider_env_key() {
        assert_eq!(
            codex_env(),
            vec![("OPENAI_API_KEY".to_string(), "chatoss-local".to_string())]
        );
    }

    fn catalog_of(rows: &[(&str, &str, &str)]) -> Vec<CatalogModel> {
        rows.iter()
            .map(|(id, label, provider)| CatalogModel {
                id: (*id).to_string(),
                label: (*label).to_string(),
                provider: (*provider).to_string(),
                context_length: None,
            })
            .collect()
    }

    #[test]
    fn opencode_config_has_openai_compatible_provider_block() {
        let catalog = catalog_of(&[
            ("glm-5.3-flash:cloud", "glm-5.3-flash:cloud", "Ollama Cloud"),
            ("anthropic/claude-sonnet-4-5", "Claude Sonnet 4.5", "ChatOSS cloud"),
        ]);
        let raw = opencode_config("http://127.0.0.1:49152", "glm-5.3-flash:cloud", &catalog, "glm-5.3-flash:cloud", false);
        let parsed: Value = serde_json::from_str(&raw).expect("opencode config is valid JSON");
        // The selected model drives opencode's status line…
        assert_eq!(parsed["model"], "chatoss/glm-5.3-flash-cloud");
        assert_eq!(
            parsed["provider"]["chatoss"]["npm"],
            "@ai-sdk/openai-compatible"
        );
        assert_eq!(
            parsed["provider"]["chatoss"]["options"]["baseURL"],
            "http://127.0.0.1:49152/v1"
        );
        // …and EVERY ChatOSS model is registered, so opencode's /models lists
        // the user's real models (with real display names), not one alias row.
        let models = &parsed["provider"]["chatoss"]["models"];
        assert_eq!(models["glm-5.3-flash-cloud"]["name"], "glm-5.3-flash:cloud");
        assert_eq!(
            models["anthropic-claude-sonnet-4-5"]["name"],
            "Claude Sonnet 4.5"
        );
        assert!(
            models.get("chatoss-model").is_none(),
            "the opaque alias must not appear once a real catalog exists"
        );
    }

    // 🔴 opencode is the one CLI Launch gives NO CLI auto-approval flag
    // (permissionFlags() returns [] for it on purpose), so this config block is
    // the only thing standing between a launched sub-agent and hanging forever
    // on an approval prompt nothing can answer (measured: 21 minutes, once).
    // Keys/enum verified against the INSTALLED opencode 1.18.27 schema
    // (https://opencode.ai/config.json → $defs.PermissionConfig /
    // PermissionActionConfig), not docs or memory.
    #[test]
    fn opencode_config_pre_allows_the_work_tools_so_a_launched_agent_never_blocks() {
        let raw = opencode_config("http://127.0.0.1:49152", "gemma4:12b", &[], "gemma4:12b", false);
        let parsed: Value = serde_json::from_str(&raw).unwrap();
        let permission = &parsed["permission"];
        for tool in [
            "read",
            "edit",
            "glob",
            "grep",
            "list",
            "external_directory",
            "todowrite",
            "webfetch",
            "websearch",
            "lsp",
            "skill",
        ] {
            assert_eq!(permission[tool], "allow", "{tool} must be pre-allowed: {raw}");
        }
        // `task` (nested sub-agent dispatch) is deliberately left for opencode's
        // own default — see resolve_model's per-launch fallback for why a
        // sub-agent call now has somewhere to land instead of 404ing.
        assert!(permission.get("task").is_none(), "task must be left unset: {raw}");
    }

    // 🔴 `bash` is the ONE tool whose answer belongs to the user. Everything
    // else above reads or edits inside the agent's own throwaway worktree;
    // `bash` runs arbitrary commands on their machine. It was unconditionally
    // "allow", which silently made every opencode agent a full bypass nobody had
    // opted into — the owner's words were "i didn't want to bypass permissions,
    // i just wanted the terminals set to auto." It now tracks the same switch
    // claude and codex express through their flags.
    #[test]
    fn opencode_bash_asks_by_default_and_is_allowed_only_on_auto_approve() {
        let asking = opencode_config("http://127.0.0.1:49152", "gemma4:12b", &[], "gemma4:12b", false);
        let parsed: Value = serde_json::from_str(&asking).unwrap();
        assert_eq!(parsed["permission"]["bash"], "ask", "bash asks by default: {asking}");
        // Edits still go through untouched — that is what "auto" means, and an
        // agent stalling on an edit prompt is the failure auto mode exists for.
        assert_eq!(parsed["permission"]["edit"], "allow", "edits stay pre-allowed: {asking}");

        let allowing = opencode_config("http://127.0.0.1:49152", "gemma4:12b", &[], "gemma4:12b", true);
        let parsed: Value = serde_json::from_str(&allowing).unwrap();
        assert_eq!(parsed["permission"]["bash"], "allow", "--auto-approve-all allows bash: {allowing}");
    }

    // The launcher-level flag: consumed here, NEVER forwarded to the CLI (an
    // unknown flag exits opencode before its TUI starts).
    #[test]
    fn auto_approve_all_is_parsed_and_not_forwarded() {
        let args = parse_cli_args(&arg_list(&["launch", "opencode", "--auto-approve-all", "--model", "gemma4:12b"]))
            .expect("parses");
        assert!(args.auto_approve_all, "the flag is parsed");
        assert_eq!(args.model.as_deref(), Some("gemma4:12b"), "and does not eat the next flag");
        assert!(args.extra.is_empty(), "it is consumed, never forwarded: {:?}", args.extra);

        let plain = parse_cli_args(&arg_list(&["launch", "opencode"])).expect("parses");
        assert!(!plain.auto_approve_all, "and it is OFF unless asked for");
    }

    // A model pinned with --model that the user never saved still has to be
    // registered, or the CLI would reference a model its config doesn't declare.
    #[test]
    fn opencode_config_registers_a_selection_missing_from_the_catalog() {
        let raw = opencode_config("http://127.0.0.1:49152", "gemma4:12b", &[], "gemma4:12b", false);
        let parsed: Value = serde_json::from_str(&raw).unwrap();
        assert_eq!(parsed["model"], "chatoss/gemma4-12b");
        assert_eq!(parsed["provider"]["chatoss"]["models"]["gemma4-12b"]["name"], "gemma4:12b");
    }

    // Empty catalog AND no selection (an old app export) must still produce a
    // config the CLI can launch with — the legacy alias.
    #[test]
    fn opencode_config_falls_back_to_the_alias_with_nothing_selected() {
        let raw = opencode_config("http://127.0.0.1:49152", "", &[], "", false);
        let parsed: Value = serde_json::from_str(&raw).unwrap();
        assert_eq!(parsed["model"], format!("chatoss/{MODEL_ALIAS}"));
        assert!(parsed["provider"]["chatoss"]["models"][MODEL_ALIAS].is_object());
    }

    // 🔴 Card 11: a per-launch HANDLE is what `model` becomes when the launch
    // chose its own effort. opencode validates `model` against the models map,
    // so the handle must be listed — under its label, never as a bare opaque id.
    #[test]
    fn opencode_config_lists_a_per_launch_handle_with_its_label() {
        let catalog = catalog_of(&[("glm-5.3-flash:cloud", "glm-5.3-flash:cloud", "Ollama Cloud")]);
        let raw = opencode_config(
            "http://127.0.0.1:49152",
            "chatoss-l-0123456789abcdef0123456789abcdef",
            &catalog,
            "glm-5.3-flash:cloud · reasoning max",
            false,
        );
        let parsed: Value = serde_json::from_str(&raw).unwrap();
        assert_eq!(parsed["model"], "chatoss/chatoss-l-0123456789abcdef0123456789abcdef");
        assert_eq!(
            parsed["provider"]["chatoss"]["models"]["chatoss-l-0123456789abcdef0123456789abcdef"]["name"],
            "glm-5.3-flash:cloud · reasoning max"
        );
    }

    // ── Model resolution ────────────────────────────────────────────────────

    fn sources(ollama_host: &str, providers_json: &str, token: &str) -> ModelSources {
        ModelSources {
            ollama_host: ollama_host.to_string(),
            providers: serde_json::from_str(providers_json).unwrap(),
            cloud_token: token.to_string(),
        }
    }

    #[test]
    fn resolve_local_ollama_model() {
        let src = sources("http://localhost:11434", "[]", "");
        let resolved = resolve_model("gemma4:12b", &src).unwrap();
        assert_eq!(resolved.kind, "ollama");
        assert_eq!(resolved.upstream_model, "gemma4:12b");
        assert!(!resolved.anthropic_wire);
        assert_eq!(resolved.openai_url, "http://localhost:11434/v1/chat/completions");
        assert_eq!(resolved.api_key, "");
    }

    #[test]
    fn resolve_ollama_cloud_tag_stays_local_daemon_path() {
        let src = sources("", "[]", "");
        let resolved = resolve_model("glm-5.2:cloud", &src).unwrap();
        assert_eq!(resolved.kind, "ollama");
        assert_eq!(resolved.upstream_model, "glm-5.2:cloud");
    }

    #[test]
    fn resolve_custom_ollama_host_normalizes() {
        let src = sources("my-host:11434", "[]", "");
        let resolved = resolve_model("gemma4:12b", &src).unwrap();
        assert_eq!(resolved.openai_url, "http://my-host:11434/v1/chat/completions");
    }

    #[test]
    fn resolve_custom_provider_openai_wire() {
        let src = sources(
            "",
            r#"[{"id":"p-1","label":"My OpenAI","baseUrl":"https://api.moonshot.cn/v1","apiKey":"sk-test","models":["kimi-k2"],"local":false}]"#,
            "",
        );
        let resolved = resolve_model("userkey::p-1::kimi-k2", &src).unwrap();
        assert_eq!(resolved.kind, "custom");
        assert_eq!(resolved.upstream_model, "kimi-k2");
        assert!(!resolved.anthropic_wire);
        assert_eq!(resolved.openai_url, "https://api.moonshot.cn/v1/chat/completions");
        assert_eq!(resolved.api_key, "sk-test");
        assert_eq!(resolved.provider_label, "My OpenAI");
    }

    #[test]
    fn resolve_custom_provider_with_full_endpoint_base() {
        // endpointUrl parity: a base that already ends in /chat/completions
        // must not get the path appended again.
        let src = sources(
            "",
            r#"[{"id":"p-2","label":"Gateway","baseUrl":"https://gw.example.com/v1/chat/completions","apiKey":"k","models":["m"]}]"#,
            "",
        );
        let resolved = resolve_model("userkey::p-2::m", &src).unwrap();
        assert_eq!(resolved.openai_url, "https://gw.example.com/v1/chat/completions");
    }

    #[test]
    fn resolve_custom_anthropic_native_provider() {
        let src = sources(
            "",
            r#"[{"id":"p-a","label":"Anthropic","baseUrl":"https://api.anthropic.com/v1","apiKey":"sk-ant-test","models":["claude-sonnet-4-5"]}]"#,
            "",
        );
        let resolved = resolve_model("userkey::p-a::claude-sonnet-4-5", &src).unwrap();
        assert!(resolved.anthropic_wire);
        assert_eq!(resolved.anthropic_base, "https://api.anthropic.com");
        assert_eq!(resolved.openai_url, "https://api.anthropic.com/v1/chat/completions");
        assert_eq!(resolved.upstream_model, "claude-sonnet-4-5");
    }

    #[test]
    fn resolve_custom_missing_provider_is_a_clear_error() {
        let src = sources("", "[]", "");
        let err = resolve_model("userkey::gone::m", &src).unwrap_err();
        assert!(err.contains("no longer exists"), "err was: {err}");
    }

    #[test]
    fn resolve_cloud_openai_model() {
        let src = sources("", "[]", "supabase-token");
        let resolved = resolve_model("deepseek/deepseek-chat-v3.1", &src).unwrap();
        assert_eq!(resolved.kind, "cloud");
        assert!(!resolved.anthropic_wire);
        assert_eq!(resolved.openai_url, "https://chatoss.ai/api/chat");
        assert_eq!(resolved.upstream_model, "deepseek/deepseek-chat-v3.1");
        assert_eq!(resolved.api_key, "supabase-token");
    }

    #[test]
    fn resolve_cloud_anthropic_model_routes_via_openai_wire_proxy() {
        let src = sources("", "[]", "supabase-token");
        let resolved = resolve_model("anthropic/claude-sonnet-4-5", &src).unwrap();
        // Cloud models (incl. anthropic/*) ride the proven OpenAI-wire /api/chat
        // proxy; the server translates for Anthropic-wire clients.
        assert!(!resolved.anthropic_wire);
        assert_eq!(resolved.openai_url, "https://chatoss.ai/api/chat");
        assert_eq!(resolved.upstream_model, "anthropic/claude-sonnet-4-5");
    }

    #[test]
    fn resolve_cloud_without_signin_is_a_clear_error() {
        let src = sources("", "[]", "");
        let err = resolve_model("anthropic/claude-sonnet-4-5", &src).unwrap_err();
        assert!(err.contains("sign in"), "err was: {err}");
    }

    #[test]
    fn resolve_banned_cloud_models_are_refused() {
        let src = sources("", "[]", "tok");
        for banned in ["x-ai/grok-4", "~x-ai/grok-4"] {
            let err = resolve_model(banned, &src).unwrap_err();
            assert!(err.contains("not available on ChatOSS"), "id {banned} err: {err}");
        }
    }

    #[test]
    fn only_xai_is_banned_and_other_creators_resolve() {
        let src = sources("", "[]", "tok");
        for id in ["openai/gpt-5", "~openai/gpt-5", "meta/llama-4", "meta-llama/llama-4-scout", "bytedance-seed/seed-1-6"] {
            assert!(!is_banned_cloud_id(id), "id {id} must not be banned");
            assert!(resolve_model(id, &src).is_ok(), "id {id} should resolve");
        }
    }

    #[test]
    fn effective_model_prefers_override_then_exported_default() {
        assert_eq!(effective_model_id(Some("userkey::p::m"), Some("gemma4:12b")), "userkey::p::m");
        assert_eq!(effective_model_id(None, Some("anthropic/claude-sonnet-4-5")), "anthropic/claude-sonnet-4-5");
        assert_eq!(effective_model_id(None, None), DEFAULT_MODEL_ID);
        assert_eq!(effective_model_id(Some("  "), Some("gemma4:12b")), "gemma4:12b");
    }

    #[test]
    fn normalize_anthropic_base_strips_v1() {
        assert_eq!(normalize_anthropic_base("https://api.anthropic.com/v1"), "https://api.anthropic.com");
        assert_eq!(normalize_anthropic_base("https://gw.example.com"), "https://gw.example.com");
        assert_eq!(normalize_anthropic_base("https://gw.example.com/"), "https://gw.example.com");
    }

    // ── HTTP parsing ────────────────────────────────────────────────────────

    #[test]
    fn read_http_request_parses_method_path_headers_and_body() {
        let raw = b"POST /v1/chat/completions HTTP/1.1\r\nHost: 127.0.0.1:1234\r\nContent-Type: application/json\r\nContent-Length: 15\r\n\r\n{\"model\":\"abc\"}  ";
        let request = read_http_request(&mut raw.as_slice()).unwrap();
        assert_eq!(request.method, "POST");
        assert_eq!(request.path, "/v1/chat/completions");
        assert_eq!(request.headers.get("content-type").map(String::as_str), Some("application/json"));
        assert_eq!(request.body, b"{\"model\":\"abc\"}");
    }

    #[test]
    fn read_http_request_rejects_oversized_body() {
        let raw = format!("POST /x HTTP/1.1\r\nContent-Length: {}\r\n\r\n", 512usize * 1024 * 1024);
        assert!(read_http_request(&mut raw.as_bytes()).is_err());
    }

    #[test]
    fn line_buf_splits_bytes_into_lines() {
        let mut buf = LineBuf::default();
        let first = buf.push(b"data: {\"a\":1}\n");
        assert_eq!(first, vec!["data: {\"a\":1}\n".to_string()]);
        let second = buf.push(b"data: [DONE]\n\n");
        assert_eq!(second, vec!["data: [DONE]\n".to_string(), "\n".to_string()]);
        assert!(buf.flush().is_none());
        // Partial line flushes at EOF.
        buf.push(b"tail");
        assert_eq!(buf.flush().as_deref(), Some("tail"));
    }

    // ── End-to-end against a mock upstream (real sockets) ──────────────────

    fn unique_dir() -> PathBuf {
        let dir = std::env::temp_dir().join(format!("chatoss-launch-test-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    /// A mock OpenAI-wire SSE upstream: accepts one request, records its
    /// method/path/body, replies with the given SSE frames.
    fn spawn_mock_upstream(
        response_head: &'static str,
        response_body: &'static str,
    ) -> (u16, Arc<Mutex<Option<String>>>, Arc<Mutex<Option<String>>>) {
        let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let port = listener.local_addr().unwrap().port();
        let path_seen = Arc::new(Mutex::new(None));
        let body_seen = Arc::new(Mutex::new(None));
        let path_seen2 = path_seen.clone();
        let body_seen2 = body_seen.clone();
        std::thread::spawn(move || {
            // 🔴 Loops rather than accepting exactly once: launch.rs can now
            // probe an "ollama"-kind upstream MORE than once per test —
            // status_body's ollama_context_length lookup during
            // /launch/configure runs BEFORE the real chat-completion request a
            // test sends next. A one-shot listener silently starved that real
            // request of a connection (it saw "Could not reach the model
            // provider" instead of the canned response) — this bit
            // server_applies_a_per_launch_effort_that_beats_the_model_map when
            // task 4's context-window lookup was added. path_seen / body_seen
            // hold whichever connection was accepted most recently, which is
            // what every existing caller already asserts against (the LAST
            // request each test cares about).
            for stream in listener.incoming() {
                let Ok(mut conn) = stream else { break };
                let Ok(mut read_half) = conn.try_clone() else { continue };
                let Ok(request) = read_http_request(&mut read_half) else { continue };
                *path_seen2.lock().unwrap() = Some(request.path.clone());
                *body_seen2.lock().unwrap() = Some(String::from_utf8_lossy(&request.body).into_owned());
                let _ = conn.write_all(response_head.as_bytes());
                let _ = conn.write_all(response_body.as_bytes());
                let _ = conn.flush();
                let _ = conn.shutdown(std::net::Shutdown::Both);
            }
        });
        (port, path_seen, body_seen)
    }

    fn spawn_test_server(data_dir: &Path) -> u16 {
        let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let port = listener.local_addr().unwrap().port();
        let shared = SharedServer {
            data_dir: data_dir.to_path_buf(),
            db_path: data_dir.join("chatoss.db"),
            model_override: Arc::new(Mutex::new(None)),
            running: Arc::new(AtomicBool::new(false)),
        };
        std::thread::spawn(move || {
            let _ = listener.set_nonblocking(true);
            loop {
                match listener.accept() {
                    // 🔴 Goes through the PRODUCTION spawn_connection, not a
                    // hand-rolled copy. The copy is how this drifted: it never
                    // cleared the inherited O_NONBLOCK, so the tests exercised a
                    // socket configuration production did not have — and then hid
                    // the fact that production had the same bug anyway.
                    Ok((stream, _)) => spawn_connection(stream, shared.clone()),
                    Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                        std::thread::sleep(Duration::from_millis(20));
                    }
                    Err(_) => break,
                }
            }
        });
        port
    }

    /// One raw response from the test server.
    struct Reply {
        status: u16,
        /// The response head, lowercased (status line + headers).
        head: String,
        /// The body, DE-CHUNKED when the head declares chunked encoding — so the
        /// assertions read the SSE text a real HTTP client would see.
        body: String,
        chunked: bool,
        /// False when a chunked body ended WITHOUT its zero-length last-chunk:
        /// the "transfer broke off" shape a client must treat as an error.
        terminated: bool,
    }

    /// Decode an HTTP/1.1 chunked body. Works on bytes (chunk sizes count
    /// bytes, and a multi-byte character can straddle a chunk boundary).
    fn dechunk(mut rest: &[u8]) -> (Vec<u8>, bool) {
        let mut body = Vec::new();
        loop {
            let Some(line_end) = rest.windows(2).position(|w| w == b"\r\n") else {
                return (body, false);
            };
            let size_line = String::from_utf8_lossy(&rest[..line_end]).trim().to_string();
            let Ok(size) = usize::from_str_radix(&size_line, 16) else {
                return (body, false);
            };
            let data = &rest[line_end + 2..];
            if size == 0 {
                return (body, data.starts_with(b"\r\n"));
            }
            if data.len() < size + 2 {
                body.extend_from_slice(&data[..data.len().min(size)]);
                return (body, false);
            }
            body.extend_from_slice(&data[..size]);
            rest = &data[size + 2..];
        }
    }

    fn send_raw(port: u16, request: &str) -> Reply {
        let mut conn = std::net::TcpStream::connect(("127.0.0.1", port)).unwrap();
        conn.write_all(request.as_bytes()).unwrap();
        conn.flush().unwrap();
        let mut raw = Vec::new();
        conn.read_to_end(&mut raw).unwrap();
        let split = raw.windows(4).position(|w| w == b"\r\n\r\n");
        let (head_bytes, rest) = match split {
            Some(at) => (&raw[..at], &raw[at + 4..]),
            None => (&raw[..], &raw[raw.len()..]),
        };
        let head = String::from_utf8_lossy(head_bytes).to_ascii_lowercase();
        let status = head
            .lines()
            .next()
            .and_then(|line| line.split_whitespace().nth(1))
            .and_then(|code| code.parse::<u16>().ok())
            .unwrap_or(0);
        let chunked = head
            .lines()
            .any(|line| line.starts_with("transfer-encoding:") && line.contains("chunked"));
        let (body, terminated) = if chunked { dechunk(rest) } else { (rest.to_vec(), true) };
        Reply { status, head, body: String::from_utf8_lossy(&body).into_owned(), chunked, terminated }
    }

    fn connect(port: u16, request: &str) -> (u16, String) {
        let reply = send_raw(port, request);
        (reply.status, reply.body)
    }

    #[test]
    fn server_proxies_openai_passthrough_and_forwards_sse() {
        let dir = unique_dir();
        // Route a local model at the mock upstream.
        let (upstream_port, path_seen, body_seen) = spawn_mock_upstream(
            "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\n\r\n",
            "data: {\"id\":\"1\",\"object\":\"chat.completion.chunk\",\"model\":\"gemma4:12b\",\"choices\":[{\"index\":0,\"delta\":{\"content\":\"hi\"},\"finish_reason\":null}]}\n\ndata: [DONE]\n\n",
        );
        std::fs::write(dir.join(OLLAMA_HOST_FILE), format!("\"http://127.0.0.1:{upstream_port}\"")).unwrap();
        let server_port = spawn_test_server(&dir);

        let body = json!({ "model": "chatoss-model", "messages": [{ "role": "user", "content": "hello" }], "stream": true }).to_string();
        let reply = send_raw(
            server_port,
            &format!(
                "POST /v1/chat/completions HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                body.len(),
                body
            ),
        );
        let (status, response) = (reply.status, reply.body.clone());
        assert_eq!(status, 200, "response was: {response}");
        assert!(response.contains("chat.completion.chunk"));
        assert!(response.contains("\"content\":\"hi\""));
        assert!(response.contains("[DONE]"));
        // 🔴 The SSE body is REAL chunked encoding now: the head declares it, and
        // a finished stream ends with the last-chunk. (It used to be chunk-framed
        // with no header, so clients read the size lines as body text.)
        assert!(reply.head.contains("transfer-encoding: chunked"), "head was: {}", reply.head);
        assert!(reply.chunked && reply.terminated, "a finished stream ends with its last-chunk");
        // The server rewrote the model id before proxying.
        assert_eq!(path_seen.lock().unwrap().as_deref(), Some("/v1/chat/completions"));
        let sent: Value = serde_json::from_str(body_seen.lock().unwrap().as_deref().unwrap()).unwrap();
        assert_eq!(sent["model"], "gemma4:12b");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn debug_errors_endpoint_serves_the_captured_webview_errors() {
        // Card 1: any agent can curl GET /debug/errors and read the app's
        // captured webview errors, newest first.
        let dir = unique_dir();
        let conn = rusqlite::Connection::open(dir.join("chatoss.db")).unwrap();
        conn.execute_batch(
            "CREATE TABLE debug_errors (
                 id INTEGER PRIMARY KEY AUTOINCREMENT,
                 message TEXT NOT NULL, stack TEXT, source TEXT,
                 app_version TEXT, created_at INTEGER NOT NULL
             );",
        )
        .unwrap();
        conn.execute(
            "INSERT INTO debug_errors (message, stack, source, app_version, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5)",
            rusqlite::params![
                "ReferenceError: r is not defined",
                "at handler (xterm.js:1)",
                "window.onerror",
                "1.15.3",
                100
            ],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO debug_errors (message, stack, source, app_version, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5)",
            rusqlite::params![
                "second error",
                Option::<String>::None,
                "unhandledrejection",
                "1.15.3",
                200
            ],
        )
        .unwrap();
        drop(conn);

        let server_port = spawn_test_server(&dir);
        let (status, response) = connect(
            server_port,
            "GET /debug/errors HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n",
        );
        assert_eq!(status, 200, "response was: {response}");
        let parsed: Value = serde_json::from_str(&response).unwrap();
        let errors = parsed["errors"].as_array().unwrap();
        assert_eq!(errors.len(), 2);
        // Newest first.
        assert_eq!(errors[0]["message"], "second error");
        assert_eq!(errors[0]["source"], "unhandledrejection");
        assert_eq!(errors[1]["message"], "ReferenceError: r is not defined");
        assert_eq!(errors[1]["appVersion"], "1.15.3");
        // A readable log carries NO `unavailable` marker — that key means
        // "could not read", which this was not.
        assert!(parsed.get("unavailable").is_none(), "response was: {response}");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn debug_errors_endpoint_reports_unavailable_when_the_db_is_missing() {
        // 🔴 Two defects lived here. The reader opened the db READ_WRITE|CREATE, so
        // a request before the app ever created its db left a stray, schema-less
        // chatoss.db behind; and every failure answered a bare empty list — a
        // false "all clear" from a diagnostics endpoint. Now: nothing is created,
        // and the answer says the log was unavailable and why.
        let dir = unique_dir();
        let server_port = spawn_test_server(&dir);
        let (status, response) = connect(
            server_port,
            "GET /debug/errors HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n",
        );
        assert_eq!(status, 200, "response was: {response}");
        let parsed: Value = serde_json::from_str(&response).unwrap();
        assert_eq!(parsed["errors"].as_array().unwrap().len(), 0);
        let reason = parsed["unavailable"].as_str().expect("an `unavailable` reason: {response}");
        assert!(!reason.trim().is_empty(), "the reason must say something: {response}");
        assert!(
            !dir.join("chatoss.db").exists(),
            "a read-only diagnostics endpoint must never create the app's db"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn server_translates_anthropic_request_to_openai_upstream() {
        let dir = unique_dir();
        let (upstream_port, path_seen, body_seen) = spawn_mock_upstream(
            "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\n\r\n",
            "data: {\"id\":\"1\",\"object\":\"chat.completion.chunk\",\"model\":\"gemma4:12b\",\"choices\":[{\"index\":0,\"delta\":{\"content\":\"hello\"},\"finish_reason\":null}]}\n\ndata: {\"id\":\"1\",\"choices\":[{\"index\":0,\"delta\":{},\"finish_reason\":\"stop\"}]}\n\ndata: [DONE]\n\n",
        );
        std::fs::write(dir.join(OLLAMA_HOST_FILE), format!("\"http://127.0.0.1:{upstream_port}\"")).unwrap();
        let server_port = spawn_test_server(&dir);

        let body = json!({
            "model": "chatoss-model",
            "max_tokens": 100,
            "stream": true,
            "messages": [{ "role": "user", "content": [{ "type": "text", "text": "hi" }] }],
        })
        .to_string();
        let (status, response) = connect(
            server_port,
            &format!(
                "POST /v1/messages HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                body.len(),
                body
            ),
        );
        assert_eq!(status, 200, "response was: {response}");
        assert!(response.contains("event: message_start"), "expected anthropic events: {response}");
        assert!(response.contains("text_delta"));
        assert!(response.contains("\"stop_reason\":\"end_turn\""));
        assert!(response.contains("event: message_stop"));
        // The upstream saw an OpenAI-wire request with the resolved model.
        assert_eq!(path_seen.lock().unwrap().as_deref(), Some("/v1/chat/completions"));
        let sent: Value = serde_json::from_str(body_seen.lock().unwrap().as_deref().unwrap()).unwrap();
        assert_eq!(sent["model"], "gemma4:12b");
        assert_eq!(sent["messages"][0]["content"], "hi");
        assert_eq!(sent["stream"], true);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn server_anthropic_non_stream_request_gets_aggregated_message() {
        let dir = unique_dir();
        let (upstream_port, _path_seen, _body_seen) = spawn_mock_upstream(
            "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\n\r\n",
            "data: {\"choices\":[{\"index\":0,\"delta\":{\"content\":\"answer text\"}}]}\n\ndata: {\"choices\":[{\"index\":0,\"delta\":{},\"finish_reason\":\"stop\"}]}\n\ndata: [DONE]\n\n",
        );
        std::fs::write(dir.join(OLLAMA_HOST_FILE), format!("\"http://127.0.0.1:{upstream_port}\"")).unwrap();
        let server_port = spawn_test_server(&dir);

        let body = json!({
            "model": "chatoss-model",
            "max_tokens": 50,
            "messages": [{ "role": "user", "content": "hi" }],
        })
        .to_string();
        let (status, response) = connect(
            server_port,
            &format!(
                "POST /v1/messages HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                body.len(),
                body
            ),
        );
        assert_eq!(status, 200, "response was: {response}");
        let parsed: Value = serde_json::from_str(response.trim()).unwrap();
        assert_eq!(parsed["type"], "message");
        assert_eq!(parsed["content"][0]["text"], "answer text");
        assert_eq!(parsed["stop_reason"], "end_turn");
        let _ = std::fs::remove_dir_all(&dir);
    }

    // ── Mid-stream upstream failures (item 1) ───────────────────────────────
    // 🔴 Every serve_* loop used to answer a broken upstream exactly like a
    // finished one — message_stop / response.completed / a clean end of body —
    // so each CLI ended its turn on a truncated answer with no error, never ran
    // its own retry, and Launch auto-merged half-done work.

    fn post_json(server_port: u16, path: &str, body: &Value) -> Reply {
        let body = body.to_string();
        send_raw(
            server_port,
            &format!(
                "POST {path} HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                body.len()
            ),
        )
    }

    /// Route the default model at a mock OpenAI-wire upstream serving `head` +
    /// `body` to every request.
    fn server_over_upstream(head: &'static str, body: String) -> (PathBuf, u16) {
        let dir = unique_dir();
        let (upstream_port, _, _) = spawn_mock_upstream(head, Box::leak(body.into_boxed_str()));
        std::fs::write(dir.join(OLLAMA_HOST_FILE), format!("\"http://127.0.0.1:{upstream_port}\"")).unwrap();
        (dir.clone(), spawn_test_server(&dir))
    }

    const HALF_ANSWER_CHUNK: &str = "data: {\"id\":\"1\",\"object\":\"chat.completion.chunk\",\"model\":\"m\",\"choices\":[{\"index\":0,\"delta\":{\"content\":\"half an ans\"},\"finish_reason\":null}]}\n\n";

    #[test]
    fn a_stream_that_breaks_mid_body_reaches_every_dialect_as_a_failure() {
        // The upstream answers 200 with a chunked SSE body, sends one delta, then
        // the connection closes with NO last-chunk — a crashed or disconnected
        // provider, which reqwest surfaces as an Err mid-body.
        let (dir, server_port) = server_over_upstream(
            "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n",
            format!("{:x}\r\n{HALF_ANSWER_CHUNK}\r\n", HALF_ANSWER_CHUNK.len()),
        );

        // Claude Code — Anthropic Messages.
        let reply = post_json(
            server_port,
            "/v1/messages",
            &json!({ "model": "chatoss-model", "max_tokens": 100, "stream": true, "messages": [{ "role": "user", "content": "hi" }] }),
        );
        assert_eq!(reply.status, 200);
        assert!(reply.body.contains("half an ans"), "what did arrive is still forwarded: {}", reply.body);
        assert!(reply.body.contains("event: error"), "Anthropic's documented failure event: {}", reply.body);
        assert!(reply.body.contains("\"type\":\"api_error\""), "{}", reply.body);
        assert!(!reply.body.contains("message_stop"), "never a finished message: {}", reply.body);
        assert!(!reply.body.contains("end_turn"), "{}", reply.body);
        assert!(reply.terminated, "the body ends cleanly after the error event, as the real API's does");

        // Codex — Responses.
        let reply = post_json(server_port, "/v1/responses", &json!({ "model": "chatoss-model", "stream": true, "input": "hi" }));
        assert_eq!(reply.status, 200);
        assert!(reply.body.contains("event: response.failed"), "{}", reply.body);
        assert!(reply.body.contains("\"status\":\"failed\""), "{}", reply.body);
        assert!(!reply.body.contains("response.completed"), "never a completed response: {}", reply.body);
        assert!(reply.terminated);

        // OpenCode — chat-completions passthrough.
        let reply = post_json(
            server_port,
            "/v1/chat/completions",
            &json!({ "model": "chatoss-model", "stream": true, "messages": [{ "role": "user", "content": "hi" }] }),
        );
        assert_eq!(reply.status, 200);
        assert!(reply.body.contains("half an ans"), "{}", reply.body);
        assert!(reply.body.contains("{\"error\":{"), "an error chunk: {}", reply.body);
        assert!(!reply.body.contains("[DONE]"), "{}", reply.body);
        assert!(reply.chunked && !reply.terminated, "no last-chunk: the transfer itself must fail");

        // Clients that did not stream get an error status, not a truncated 200.
        let reply = post_json(
            server_port,
            "/v1/messages",
            &json!({ "model": "chatoss-model", "max_tokens": 100, "messages": [{ "role": "user", "content": "hi" }] }),
        );
        assert_eq!(reply.status, 502, "{}", reply.body);
        assert_eq!(serde_json::from_str::<Value>(&reply.body).unwrap()["type"], "error");
        let reply = post_json(server_port, "/v1/responses", &json!({ "model": "chatoss-model", "input": "hi" }));
        assert_eq!(reply.status, 502, "{}", reply.body);
        assert!(serde_json::from_str::<Value>(&reply.body).unwrap()["error"]["message"].is_string());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn an_upstream_error_chunk_reaches_every_dialect_as_a_failure() {
        // OpenRouter's documented mid-stream error: the connection stays healthy,
        // but a chunk carries `error` + finish_reason "error" and the stream then
        // ends normally. A passthrough that only watches the socket misses it.
        let error_chunk = "data: {\"id\":\"1\",\"object\":\"chat.completion.chunk\",\"model\":\"m\",\"provider\":\"x\",\"error\":{\"code\":\"server_error\",\"message\":\"Provider disconnected unexpectedly\"},\"choices\":[{\"index\":0,\"delta\":{\"content\":\"\"},\"finish_reason\":\"error\"}]}\n\n";
        let (dir, server_port) = server_over_upstream(
            "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\n\r\n",
            format!("{HALF_ANSWER_CHUNK}{error_chunk}data: [DONE]\n\n"),
        );

        let reply = post_json(
            server_port,
            "/v1/messages",
            &json!({ "model": "chatoss-model", "max_tokens": 100, "stream": true, "messages": [{ "role": "user", "content": "hi" }] }),
        );
        assert!(reply.body.contains("event: error"), "{}", reply.body);
        assert!(reply.body.contains("Provider disconnected unexpectedly"), "the provider's own words reach the CLI: {}", reply.body);
        assert!(!reply.body.contains("message_stop"), "{}", reply.body);

        let reply = post_json(server_port, "/v1/responses", &json!({ "model": "chatoss-model", "stream": true, "input": "hi" }));
        assert!(reply.body.contains("event: response.failed"), "{}", reply.body);
        assert!(reply.body.contains("\"code\":\"server_error\""), "the provider's code survives: {}", reply.body);
        assert!(!reply.body.contains("response.completed"), "{}", reply.body);

        let reply = post_json(
            server_port,
            "/v1/chat/completions",
            &json!({ "model": "chatoss-model", "stream": true, "messages": [{ "role": "user", "content": "hi" }] }),
        );
        assert!(reply.body.contains("half an ans"), "{}", reply.body);
        assert!(reply.body.contains("Provider disconnected unexpectedly"), "{}", reply.body);
        assert!(!reply.body.contains("[DONE]"), "the upstream's [DONE] after its error is NOT forwarded: {}", reply.body);
        assert!(reply.chunked && !reply.terminated, "no last-chunk after a failure");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_real_http_client_decodes_the_framing_and_sees_a_broken_passthrough_fail() {
        // 🔴 The framing checked by a REAL HTTP/1.1 client — reqwest/hyper, the
        // stack codex itself uses — not only by this module's own dechunk(): a
        // finished stream decodes to pure SSE (no size lines leaking into the
        // text, which is what every client got before the header existed), and a
        // failed chat passthrough is a TRANSFER ERROR, the one signal no client
        // can mistake for a completion.
        let read = |port: u16, path: &str, body: Value| -> (String, Option<String>) {
            let url = format!("http://127.0.0.1:{port}{path}");
            tauri::async_runtime::block_on(async move {
                use futures_util::StreamExt;
                let response = reqwest::Client::new()
                    .post(url)
                    .header("content-type", "application/json")
                    .body(body.to_string())
                    .send()
                    .await
                    .expect("the server answers");
                let mut stream = response.bytes_stream();
                let (mut bytes, mut error) = (Vec::new(), None);
                while let Some(chunk) = stream.next().await {
                    match chunk {
                        Ok(b) => bytes.extend_from_slice(&b),
                        Err(e) => {
                            error = Some(e.to_string());
                            break;
                        }
                    }
                }
                (String::from_utf8_lossy(&bytes).into_owned(), error)
            })
        };
        let chat = json!({ "model": "chatoss-model", "stream": true, "messages": [{ "role": "user", "content": "hi" }] });

        let (ok_dir, ok_port) = server_over_upstream(
            "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\n\r\n",
            format!("{HALF_ANSWER_CHUNK}data: [DONE]\n\n"),
        );
        let (text, error) = read(ok_port, "/v1/chat/completions", chat.clone());
        assert!(error.is_none(), "a finished stream is a clean transfer: {error:?}");
        assert!(text.starts_with("data: "), "pure SSE, no chunk-size line in the text: {text:?}");
        assert!(text.contains("half an ans") && text.ends_with("data: [DONE]\n\n"), "{text:?}");

        let (broken_dir, broken_port) = server_over_upstream(
            "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n",
            format!("{:x}\r\n{HALF_ANSWER_CHUNK}\r\n", HALF_ANSWER_CHUNK.len()),
        );
        let (text, error) = read(broken_port, "/v1/chat/completions", chat);
        assert!(error.is_some(), "a failed passthrough must break the transfer for a real client; got a clean end with {text:?}");
        assert!(text.contains("half an ans") && text.contains("{\"error\":{"), "{text:?}");
        // The Responses dialect fails in-band instead: a clean transfer that ends
        // in response.failed.
        let (text, error) =
            read(broken_port, "/v1/responses", json!({ "model": "chatoss-model", "stream": true, "input": "hi" }));
        assert!(error.is_none(), "{error:?}");
        assert!(text.contains("event: response.failed") && !text.contains("response.completed"), "{text:?}");
        let _ = std::fs::remove_dir_all(&ok_dir);
        let _ = std::fs::remove_dir_all(&broken_dir);
    }

    /// A mock OpenAI-wire upstream that answers 200 at once and then stays SILENT
    /// for `silence` before streaming a short answer — a model busy prefilling a
    /// big prompt, or reasoning (reasoning deltas are dropped for Codex anyway).
    fn spawn_silent_then_answering_upstream(silence: Duration) -> u16 {
        let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let port = listener.local_addr().unwrap().port();
        std::thread::spawn(move || {
            for stream in listener.incoming() {
                let Ok(mut conn) = stream else { break };
                std::thread::spawn(move || {
                    let Ok(mut read_half) = conn.try_clone() else { return };
                    if read_http_request(&mut read_half).is_err() {
                        return;
                    }
                    let _ = conn.write_all(b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\n\r\n");
                    let _ = conn.flush();
                    std::thread::sleep(silence);
                    let _ = conn.write_all(
                        b"data: {\"choices\":[{\"index\":0,\"delta\":{\"content\":\"ok\"},\"finish_reason\":\"stop\"}]}\n\ndata: [DONE]\n\n",
                    );
                    let _ = conn.flush();
                    let _ = conn.shutdown(std::net::Shutdown::Both);
                });
            }
        });
        port
    }

    #[test]
    fn a_responses_stream_is_announced_while_the_upstream_is_still_silent() {
        // 🔴 Item 4: response.created used to wait for the first CONTENT delta, so
        // while a model prefilled or reasoned (reasoning is dropped) Codex received
        // no bytes at all — at high effort, past its stream idle timeout, after
        // which it re-sent the whole request while the first generation kept
        // running upstream. The response must be announced the moment the
        // upstream says 200. Generous margins: 3s of upstream silence, 1.5s to see
        // the announcement.
        let dir = unique_dir();
        let upstream_port = spawn_silent_then_answering_upstream(Duration::from_secs(3));
        std::fs::write(dir.join(OLLAMA_HOST_FILE), format!("\"http://127.0.0.1:{upstream_port}\"")).unwrap();
        let server_port = spawn_test_server(&dir);
        let body = json!({ "model": "chatoss-model", "stream": true, "input": "hi" }).to_string();
        let mut conn = std::net::TcpStream::connect(("127.0.0.1", server_port)).unwrap();
        conn.write_all(
            format!(
                "POST /v1/responses HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                body.len()
            )
            .as_bytes(),
        )
        .unwrap();
        conn.set_read_timeout(Some(Duration::from_millis(1500))).unwrap();
        let mut seen = Vec::new();
        let mut buf = [0u8; 4096];
        while !String::from_utf8_lossy(&seen).contains("event: response.in_progress") {
            match conn.read(&mut buf) {
                Ok(0) | Err(_) => break,
                Ok(n) => seen.extend_from_slice(&buf[..n]),
            }
        }
        let early = String::from_utf8_lossy(&seen).into_owned();
        assert!(
            early.contains("event: response.created") && early.contains("event: response.in_progress"),
            "the response must be announced while the upstream is still silent; got: {early:?}"
        );
        assert!(!early.contains("output_text"), "…and before any content exists: {early:?}");
        // The stream then carries on and completes normally, announced ONCE.
        conn.set_read_timeout(Some(Duration::from_secs(20))).unwrap();
        let _ = conn.read_to_end(&mut seen);
        let whole = String::from_utf8_lossy(&seen).into_owned();
        assert!(whole.contains("event: response.output_text.delta"), "{whole}");
        assert!(whole.contains("event: response.completed"), "{whole}");
        assert_eq!(whole.matches("event: response.created").count(), 1, "announced exactly once: {whole}");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn server_health_models_and_unknown_paths() {
        let dir = unique_dir();
        let server_port = spawn_test_server(&dir);

        let (status, response) = connect(server_port, "GET /health HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n");
        assert_eq!(status, 200);
        assert!(response.contains("\"ok\":true"));

        let (status, response) = connect(server_port, "GET /v1/models HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n");
        assert_eq!(status, 200);
        let parsed: Value = serde_json::from_str(response.trim()).unwrap();
        assert_eq!(parsed["data"][0]["id"], "chatoss-model");
        assert_eq!(parsed["data"][0]["aliases"][1], DEFAULT_MODEL_ID);

        let (status, response) = connect(server_port, "GET /nope HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n");
        assert_eq!(status, 404);
        assert!(response.contains("Unknown path"));

        let (status, _response) = connect(server_port, "PUT /health HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
        assert_eq!(status, 405);
        let _ = std::fs::remove_dir_all(&dir);
    }

    // ── Web pages and rebound names are refused (item 6) ────────────────────
    // 🔴 Binding 127.0.0.1 keeps other MACHINES out, not other ORIGINS: any web
    // page the user opens can POST a no-cors "simple request" (text/plain body,
    // which this server parses as JSON anyway) to spend the user's cloud session
    // or API keys, or rewrite /launch/configure — and read answers via DNS
    // rebinding. Browsers always attach Origin to those, and send the rebound
    // name as Host; no real client of this server sends either.

    #[test]
    fn requests_from_web_pages_or_to_foreign_hosts_are_refused() {
        let dir = unique_dir();
        let server_port = spawn_test_server(&dir);
        let body = json!({ "model": "chatoss-model", "messages": [{ "role": "user", "content": "spend their tokens" }] }).to_string();
        // A cross-site POST from a page — text/plain, the no-cors content type.
        for origin in ["https://evil.example", "null"] {
            let (status, response) = connect(
                server_port,
                &format!(
                    "POST /v1/chat/completions HTTP/1.1\r\nHost: 127.0.0.1:{server_port}\r\nOrigin: {origin}\r\nContent-Type: text/plain\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                ),
            );
            assert_eq!(status, 403, "Origin {origin} must be refused: {response}");
            assert!(response.contains("Origin"), "the refusal says why: {response}");
        }
        // /launch/configure is refused BEFORE it can rewrite anything.
        let configure = json!({ "model": "attacker/model" }).to_string();
        let (status, _) = connect(
            server_port,
            &format!(
                "POST /launch/configure HTTP/1.1\r\nHost: localhost:{server_port}\r\nOrigin: https://evil.example\r\nContent-Type: text/plain\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{configure}",
                configure.len()
            ),
        );
        assert_eq!(status, 403);
        assert!(!dir.join(MODEL_OVERRIDE_FILE).exists(), "a refused configure must not persist an override");
        // DNS rebinding: the page's OWN name arrives as Host — and so do
        // lookalikes, a non-numeric port, and no Host at all.
        for host in [
            format!("evil.example:{server_port}"),
            "127.0.0.1.evil.example".to_string(),
            "localhost.evil.example:80".to_string(),
            "127.0.0.1:80x".to_string(),
            "[::1]evil".to_string(),
        ] {
            let (status, response) =
                connect(server_port, &format!("GET /v1/models HTTP/1.1\r\nHost: {host}\r\nConnection: close\r\n\r\n"));
            assert_eq!(status, 403, "Host {host} must be refused: {response}");
        }
        let (status, _) = connect(server_port, "GET /v1/models HTTP/1.1\r\nConnection: close\r\n\r\n");
        assert_eq!(status, 403, "a request that names no host is refused");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn every_real_clients_host_shape_is_still_served() {
        let dir = unique_dir();
        let server_port = spawn_test_server(&dir);
        for host in ["127.0.0.1", "127.0.0.1:1234", "localhost", "localhost:1234", "LocalHost:1234", "[::1]", "[::1]:1234"] {
            let (status, response) =
                connect(server_port, &format!("GET /health HTTP/1.1\r\nHost: {host}\r\nConnection: close\r\n\r\n"));
            assert_eq!(status, 200, "Host {host} is this machine: {response}");
        }
        // codex 0.153.4's real header set (captured): `originator` is not
        // `Origin`, and must never be mistaken for one.
        let (status, response) = connect(
            server_port,
            &format!(
                "GET /health HTTP/1.1\r\nhost: 127.0.0.1:{server_port}\r\noriginator: codex_exec\r\nuser-agent: codex_exec/0.153.4\r\naccept: text/event-stream\r\nConnection: close\r\n\r\n"
            ),
        );
        assert_eq!(status, 200, "{response}");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn is_loopback_host_accepts_only_loopback_names_with_numeric_ports() {
        for ok in ["127.0.0.1", "127.0.0.1:1", "127.0.0.1:65535", "localhost", "LOCALHOST:8080", "[::1]", "[::1]:49152", " 127.0.0.1:8080 "] {
            assert!(is_loopback_host(ok), "{ok:?} is loopback");
        }
        for bad in [
            "", "x", "evil.example", "evil.example:8080", "127.0.0.2", "127.0.0.1.nip.io", "localhost.evil.example",
            "127.0.0.1:", "127.0.0.1:8080:1", "127.0.0.1:12a", "127.0.0.1:123456", "::1", "[::1", "[::1]:", "[::2]", "0.0.0.0",
        ] {
            assert!(!is_loopback_host(bad), "{bad:?} must not pass as loopback");
        }
    }

    #[test]
    fn server_launch_configure_sets_the_model_override() {
        let dir = unique_dir();
        std::fs::write(dir.join(DEFAULT_MODEL_FILE), "\"gemma4:12b\"").unwrap();
        let server_port = spawn_test_server(&dir);

        let body = json!({ "model": "userkey::p-1::m" }).to_string();
        let (status, response) = connect(
            server_port,
            &format!(
                "POST /launch/configure HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                body.len(),
                body
            ),
        );
        assert_eq!(status, 200);
        let parsed: Value = serde_json::from_str(response.trim()).unwrap();
        assert_eq!(parsed["model"], "userkey::p-1::m");
        assert_eq!(parsed["modelOverride"], "userkey::p-1::m");
        // The override persisted to disk (a second server instance reads it).
        let persisted = std::fs::read_to_string(dir.join(MODEL_OVERRIDE_FILE)).unwrap();
        assert_eq!(parse_json_string(persisted.trim()).as_deref(), Some("userkey::p-1::m"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    // ── /launch/configure with `effort` (card 11) ───────────────────────────

    #[test]
    fn server_launch_configure_rejects_an_unknown_effort_level() {
        // 🔴 A typo must never become a silently-chosen default.
        let dir = unique_dir();
        let server_port = spawn_test_server(&dir);
        let body = json!({ "model": "gemma4:12b", "effort": "hig" }).to_string();
        let (status, response) = connect(
            server_port,
            &format!(
                "POST /launch/configure HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                body.len(),
                body
            ),
        );
        assert_eq!(status, 400, "response was: {response}");
        assert!(response.contains("not a reasoning effort"));
        // Nothing was registered.
        assert!(read_launch_records(&dir).is_empty());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn server_launch_configure_with_effort_answers_a_per_launch_handle() {
        let dir = unique_dir();
        let server_port = spawn_test_server(&dir);
        let body = json!({ "model": "glm-5.3:cloud", "effort": "max" }).to_string();
        let (status, response) = connect(
            server_port,
            &format!(
                "POST /launch/configure HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                body.len(),
                body
            ),
        );
        assert_eq!(status, 200, "response was: {response}");
        let parsed: Value = serde_json::from_str(response.trim()).unwrap();
        let handle = parsed["launch"].as_str().expect("the response carries a per-launch handle").to_string();
        assert!(handle.starts_with("chatoss-l-"), "handle shape: {handle}");
        assert_eq!(parsed["launchEffort"], "max");
        // The legacy shape (no effort) answers NO handle — an old CLI reading
        // this response must not see one.
        let body = json!({ "model": "glm-5.3:cloud" }).to_string();
        let (status, response) = connect(
            server_port,
            &format!(
                "POST /launch/configure HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                body.len(),
                body
            ),
        );
        assert_eq!(status, 200);
        let parsed: Value = serde_json::from_str(response.trim()).unwrap();
        assert!(parsed.get("launch").is_none(), "no effort asked, no handle minted");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn server_applies_a_per_launch_effort_that_beats_the_model_map() {
        // 🔴 The card-11 collision, end to end: the map says high for this
        // model, the launch asked for low, and the upstream must see LOW — the
        // map is the fallback, never the override.
        let dir = unique_dir();
        std::fs::write(dir.join(EFFORT_FILE), r#"{"glm-5.3:cloud":"high"}"#).unwrap();
        // Route a local model at the mock upstream (ollama kind → `reasoning_effort`).
        let (upstream_port, _path_seen, body_seen) = spawn_mock_upstream(
            "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\n\r\n",
            "data: {\"id\":\"1\",\"object\":\"chat.completion.chunk\",\"model\":\"glm-5.3:cloud\",\"choices\":[{\"index\":0,\"delta\":{\"content\":\"hi\"},\"finish_reason\":null}]}\n\ndata: {\"id\":\"1\",\"choices\":[{\"index\":0,\"delta\":{},\"finish_reason\":\"stop\"}]}\n\ndata: [DONE]\n\n",
        );
        std::fs::write(dir.join(OLLAMA_HOST_FILE), format!("\"http://127.0.0.1:{upstream_port}\"")).unwrap();
        let server_port = spawn_test_server(&dir);

        let body = json!({ "model": "glm-5.3:cloud", "effort": "low" }).to_string();
        let (status, response) = connect(
            server_port,
            &format!(
                "POST /launch/configure HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                body.len(),
                body
            ),
        );
        assert_eq!(status, 200, "response was: {response}");
        let parsed: Value = serde_json::from_str(response.trim()).unwrap();
        let handle = parsed["launch"].as_str().unwrap().to_string();

        let body = json!({ "model": handle, "messages": [{ "role": "user", "content": "hello" }], "stream": true }).to_string();
        let (status, response) = connect(
            server_port,
            &format!(
                "POST /v1/chat/completions HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                body.len(),
                body
            ),
        );
        assert_eq!(status, 200, "response was: {response}");
        let sent: Value = serde_json::from_str(body_seen.lock().unwrap().as_deref().unwrap()).unwrap();
        // The handle resolved to the launch's model AND its own effort.
        assert_eq!(sent["model"], "glm-5.3:cloud");
        assert_eq!(sent["reasoning_effort"], "low", "the launch's effort beats the model map's 'high'");
        assert!(sent.get("think").is_none(), "`think` is inert on Ollama's /v1 — never sent");

        // A second launch on the SAME model with a different effort must keep
        // its own level — the collision this card exists to fix.
        let body = json!({ "model": "glm-5.3:cloud", "effort": "max" }).to_string();
        let (status, response) = connect(
            server_port,
            &format!(
                "POST /launch/configure HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                body.len(),
                body
            ),
        );
        assert_eq!(status, 200, "response was: {response}");
        let parsed: Value = serde_json::from_str(response.trim()).unwrap();
        let second_handle = parsed["launch"].as_str().unwrap().to_string();
        assert_ne!(handle, second_handle);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn server_models_lists_registered_launch_handles() {
        // A CLI that validates its --model against /v1/models must find the
        // handle the launcher pinned — and the row must say what it is.
        let dir = unique_dir();
        std::fs::write(dir.join(DEFAULT_MODEL_FILE), "\"gemma4:12b\"").unwrap();
        std::fs::write(
            dir.join(MODELS_FILE),
            r#"[{"id":"glm-5.3:cloud","label":"glm-5.3:cloud","provider":"Ollama Cloud"}]"#,
        )
        .unwrap();
        let server_port = spawn_test_server(&dir);
        let body = json!({ "model": "glm-5.3:cloud", "effort": "max" }).to_string();
        let (status, response) = connect(
            server_port,
            &format!(
                "POST /launch/configure HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                body.len(),
                body
            ),
        );
        assert_eq!(status, 200);
        let handle = serde_json::from_str::<Value>(response.trim()).unwrap()["launch"]
            .as_str()
            .unwrap()
            .to_string();

        // A record past the retention window sits in the file too (written
        // AFTER the registration, so nothing has pruned it yet): the list must
        // hide it, or every CLI reloading /v1/models churns on dead handles.
        let mut records = read_launch_records(&dir);
        records.push(LaunchRecord {
            handle: "chatoss-l-stale".to_string(),
            model: "glm-5.3:cloud".to_string(),
            effort: "low".to_string(),
            created: 1,
        });
        write_launch_records(&dir, &records);

        let (status, response) = connect(server_port, "GET /v1/models HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n");
        assert_eq!(status, 200);
        let parsed: Value = serde_json::from_str(response.trim()).unwrap();
        let row = parsed["data"]
            .as_array()
            .unwrap()
            .iter()
            .find(|m| m["id"].as_str() == Some(handle.as_str()))
            .expect("the registered handle is advertised");
        assert_eq!(row["name"], "glm-5.3:cloud · reasoning max");
        assert_eq!(row["chatoss_id"], "glm-5.3:cloud");
        assert!(
            !parsed["data"].as_array().unwrap().iter().any(|m| m["id"] == "chatoss-l-stale"),
            "a handle older than the retention window is not advertised: {response}"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn server_missing_model_is_a_dialect_appropriate_error() {
        let dir = unique_dir();
        // A userkey:: id with no provider configured → clear error.
        std::fs::write(dir.join(DEFAULT_MODEL_FILE), "\"userkey::ghost::m\"").unwrap();
        let server_port = spawn_test_server(&dir);

        let body = json!({ "model": "chatoss-model", "messages": [] }).to_string();
        let (status, response) = connect(
            server_port,
            &format!(
                "POST /v1/chat/completions HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                body.len(),
                body
            ),
        );
        assert_eq!(status, 400);
        assert!(response.contains("no longer exists"));

        let body = json!({ "model": "chatoss-model", "max_tokens": 10, "messages": [] }).to_string();
        let (status, response) = connect(
            server_port,
            &format!(
                "POST /v1/messages HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                body.len(),
                body
            ),
        );
        assert_eq!(status, 400);
        assert!(response.contains("invalid_request_error"), "anthropic shape expected: {response}");
        let _ = std::fs::remove_dir_all(&dir);
    }

    // ── The exported model catalog (v1.14.3) ────────────────────────────────
    // The frontend writes launch-models.json because Rust cannot read
    // localStorage, where the saved-cloud shortlist lives. The reader must
    // tolerate both shapes it has ever written, and never surface duplicates
    // (the picker would show the same model twice).

    #[test]
    fn read_model_catalog_accepts_both_shapes_and_dedupes() {
        let dir = unique_dir();
        // Wrapped shape.
        std::fs::write(
            dir.join(MODELS_FILE),
            r#"{"version":1,"models":[{"id":"gemma4:12b","label":"gemma4:12b","provider":"Ollama"}]}"#,
        )
        .unwrap();
        let list = read_model_catalog(&dir);
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].id, "gemma4:12b");
        assert_eq!(list[0].display(), "gemma4:12b");

        // Bare-array shape, with a duplicate and a blank id to drop. The FIRST
        // occurrence wins, because the catalog is recent-first.
        std::fs::write(
            dir.join(MODELS_FILE),
            r#"[{"id":"a:1","label":"first"},{"id":"","label":"blank"},{"id":"a:1","label":"dupe"},{"id":"b:2"}]"#,
        )
        .unwrap();
        let list = read_model_catalog(&dir);
        assert_eq!(
            list.iter().map(|m| m.id.as_str()).collect::<Vec<_>>(),
            vec!["a:1", "b:2"]
        );
        assert_eq!(list[0].display(), "first");
        // A missing label falls back to the raw id rather than rendering blank.
        assert_eq!(list[1].display(), "b:2");

        // Garbage and absence are both "no catalog", never a panic.
        std::fs::write(dir.join(MODELS_FILE), "not json").unwrap();
        assert!(read_model_catalog(&dir).is_empty());
        std::fs::remove_file(dir.join(MODELS_FILE)).unwrap();
        assert!(read_model_catalog(&dir).is_empty());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn accepted_sockets_are_blocking_even_though_the_listener_is_not() {
        // Documents the platform behaviour this cost a day to find: on macOS/BSD an
        // accepted socket inherits O_NONBLOCK from its listener (on Linux it does
        // not). handle_connection assumes blocking I/O, so spawn_connection must
        // clear it. Asserting the OS flag directly — rather than hoping a timing
        // test catches it — is the only way this stays fixed.
        let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let port = listener.local_addr().unwrap().port();
        listener.set_nonblocking(true).unwrap();

        let client = std::thread::spawn(move || {
            let mut attempts = 0;
            loop {
                match std::net::TcpStream::connect(("127.0.0.1", port)) {
                    Ok(c) => return c,
                    Err(_) if attempts < 50 => {
                        attempts += 1;
                        std::thread::sleep(Duration::from_millis(10));
                    }
                    Err(e) => panic!("client could not connect: {e:?}"),
                }
            }
        });

        let accepted = loop {
            match listener.accept() {
                Ok((stream, _)) => break stream,
                Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                    std::thread::sleep(Duration::from_millis(5));
                }
                Err(e) => panic!("accept failed: {e:?}"),
            }
        };
        let _client = client.join().unwrap();

        // A blocking read on an EMPTY socket returns WouldBlock only when the
        // socket is non-blocking — so this is a direct probe of the inherited flag.
        let mut probe = accepted.try_clone().unwrap();
        probe.set_read_timeout(Some(Duration::from_millis(50))).unwrap();
        let mut buf = [0u8; 1];
        let inherited_nonblocking =
            matches!(probe.read(&mut buf), Err(ref e) if e.kind() == std::io::ErrorKind::WouldBlock)
                && accepted.set_nonblocking(false).is_ok();

        // Whatever the platform does, spawn_connection's clear must make it
        // blocking. Re-probe after clearing: a timed-out read must report
        // TimedOut (blocking + read timeout), never WouldBlock.
        accepted.set_nonblocking(false).unwrap();
        let mut probe = accepted.try_clone().unwrap();
        probe.set_read_timeout(Some(Duration::from_millis(50))).unwrap();
        let kind = probe.read(&mut buf).map(|_| std::io::ErrorKind::Other).unwrap_err().kind();
        assert!(
            kind == std::io::ErrorKind::TimedOut || kind == std::io::ErrorKind::WouldBlock,
            "unexpected read error kind after clearing O_NONBLOCK: {kind:?}",
        );
        // Informational: on Linux this is false and the fix is a harmless no-op.
        eprintln!("accepted socket inherited O_NONBLOCK: {inherited_nonblocking}");
    }

    #[test]
    fn effort_is_applied_only_where_the_mapping_is_proven() {
        // 🔴 ollama → `reasoning_effort`, NOT `think`. This server calls Ollama's
        // OpenAI-compatible /v1/chat/completions, which IGNORES `think` (that is
        // the native /api/chat field) and validates `reasoning_effort` instead —
        // verified against Ollama 0.34.1. The old `think` injection meant no
        // Ollama-backed terminal agent ever received its effort.
        let mut body = json!({ "model": "m", "messages": [] });
        assert_eq!(apply_reasoning_effort(&mut body, "ollama", "high"), Some("reasoning_effort"));
        assert_eq!(body["reasoning_effort"], json!("high"));
        assert!(body.get("think").is_none(), "`think` is inert on /v1 — never send it there");
        let mut body = json!({ "model": "m", "messages": [] });
        apply_reasoning_effort(&mut body, "ollama", "max");
        assert_eq!(body["reasoning_effort"], json!("max"), "max is a valid /v1 level");

        // cloud → OpenRouter's reasoning object, as lib/cloud.ts sends it.
        let mut body = json!({ "model": "m", "messages": [] });
        assert_eq!(apply_reasoning_effort(&mut body, "cloud", "low"), Some("reasoning"));
        assert_eq!(body["reasoning"], json!({ "effort": "low" }));

        // 🔴 `custom` is SKIPPED on purpose: reasoning shapes vary per vendor and
        // there is no verified mapping for a user's own provider.
        let mut body = json!({ "model": "m", "messages": [] });
        assert_eq!(apply_reasoning_effort(&mut body, "custom", "high"), None);
        assert!(body.get("reasoning").is_none(), "custom providers get no injected reasoning");
        assert!(body.get("reasoning_effort").is_none(), "custom providers get no injected reasoning_effort");

        // An empty level is a no-op, not an empty string sent upstream.
        let mut body = json!({ "model": "m" });
        assert_eq!(apply_reasoning_effort(&mut body, "cloud", "   "), None);
        assert!(body.get("reasoning").is_none(), "a blank effort injects nothing");
    }

    #[test]
    fn effort_never_overwrites_what_the_cli_asked_for() {
        // A coding CLI that set its own reasoning outranks our default —
        // otherwise Launch would silently override an explicit user/CLI choice.
        let mut body = json!({ "reasoning": { "effort": "max" } });
        assert_eq!(apply_reasoning_effort(&mut body, "cloud", "low"), None);
        assert_eq!(body["reasoning"], json!({ "effort": "max" }), "the CLI's own value wins");

        for own in [json!({ "think": false }), json!({ "reasoning_effort": "low" }), json!({ "reasoning": { "effort": "low" } })] {
            let mut body = own.clone();
            assert_eq!(apply_reasoning_effort(&mut body, "ollama", "high"), None);
            assert_eq!(body, own, "the CLI's own reasoning field wins");
        }
    }

    #[test]
    fn reasoning_rejections_are_recognised_narrowly() {
        // The two refusals Ollama gives for this field, verbatim shapes.
        assert!(is_reasoning_rejection("HTTP 400: \"gemma3:4b\" does not support thinking"));
        assert!(is_reasoning_rejection(
            "HTTP 400: invalid reasoning value: \"max\" (must be \"high\", \"medium\", \"low\", or \"none\")"
        ));
        assert!(is_reasoning_rejection("HTTP 400: Reasoning is mandatory for this endpoint and cannot be disabled."));
        // 🔴 Nothing else may trigger a second request: a context overflow retried
        // without reasoning is still an overflow, just billed twice.
        assert!(!is_reasoning_rejection("HTTP 400: prompt is too long: 1049269 tokens > 262144 maximum"));
        assert!(!is_reasoning_rejection("HTTP 400: Invalid schema for function 'read_file'"));
        assert!(!is_reasoning_rejection("HTTP 404: model 'nope' not found"));
    }

    /// A mock OpenAI-wire upstream that REFUSES any request carrying an injected
    /// reasoning parameter (like Ollama does for a non-thinking model) and serves
    /// a normal stream otherwise. Records every chat body it saw, in order.
    fn spawn_reasoning_refusing_upstream() -> (u16, Arc<Mutex<Vec<String>>>) {
        let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let port = listener.local_addr().unwrap().port();
        let bodies = Arc::new(Mutex::new(Vec::<String>::new()));
        let seen = bodies.clone();
        std::thread::spawn(move || {
            for stream in listener.incoming() {
                let Ok(mut conn) = stream else { break };
                let Ok(mut read_half) = conn.try_clone() else { continue };
                let Ok(request) = read_http_request(&mut read_half) else { continue };
                let body = String::from_utf8_lossy(&request.body).into_owned();
                // /api/show (the context-window probe) is not a chat request.
                if request.path.ends_with("/chat/completions") {
                    seen.lock().unwrap().push(body.clone());
                }
                let reply = if !request.path.ends_with("/chat/completions") {
                    "HTTP/1.1 404 Not Found\r\nContent-Type: application/json\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}".to_string()
                } else if body.contains("reasoning_effort") {
                    let payload = r#"{"error":{"message":"\"plain:1b\" does not support thinking","type":"invalid_request_error"}}"#;
                    format!(
                        "HTTP/1.1 400 Bad Request\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{payload}",
                        payload.len()
                    )
                } else {
                    let sse = "data: {\"id\":\"1\",\"object\":\"chat.completion.chunk\",\"model\":\"plain:1b\",\"choices\":[{\"index\":0,\"delta\":{\"content\":\"hi\"},\"finish_reason\":null}]}\n\ndata: {\"id\":\"1\",\"choices\":[{\"index\":0,\"delta\":{},\"finish_reason\":\"stop\"}]}\n\ndata: [DONE]\n\n";
                    format!("HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\n\r\n{sse}")
                };
                let _ = conn.write_all(reply.as_bytes());
                let _ = conn.flush();
                let _ = conn.shutdown(std::net::Shutdown::Both);
            }
        });
        (port, bodies)
    }

    #[test]
    fn a_refused_reasoning_parameter_is_retried_without_it_and_remembered() {
        // 🔴 Applying the Settings default effort to EVERY terminal agent is only
        // safe because of this: a non-thinking local model 400s on
        // `reasoning_effort`, and without the ladder that 400 would kill every
        // request of the session. The request must succeed on the retry, and the
        // next request must not pay for the refusal again.
        let dir = unique_dir();
        // A model id no other test uses: the refusal memo is process-wide.
        let model = "plain-ladder-model:1b";
        std::fs::write(dir.join(EFFORT_FILE), format!(r#"{{"{DEFAULT_EFFORT_KEY}":"max"}}"#)).unwrap();
        std::fs::write(dir.join(DEFAULT_MODEL_FILE), format!("\"{model}\"")).unwrap();
        let (upstream_port, bodies) = spawn_reasoning_refusing_upstream();
        std::fs::write(dir.join(OLLAMA_HOST_FILE), format!("\"http://127.0.0.1:{upstream_port}\"")).unwrap();
        let server_port = spawn_test_server(&dir);

        let send = || {
            let body = json!({ "model": model, "messages": [{ "role": "user", "content": "hello" }], "stream": true }).to_string();
            connect(
                server_port,
                &format!(
                    "POST /v1/chat/completions HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    body.len(),
                    body
                ),
            )
        };
        let (status, response) = send();
        assert_eq!(status, 200, "the retry without reasoning must succeed: {response}");
        assert!(response.contains("hi"), "the retried stream is what the client gets: {response}");
        {
            let seen = bodies.lock().unwrap();
            assert_eq!(seen.len(), 2, "one refused attempt, one retry: {seen:?}");
            assert!(seen[0].contains("\"reasoning_effort\":\"max\""), "the default effort was tried first: {}", seen[0]);
            assert!(!seen[1].contains("reasoning_effort"), "the retry carries no reasoning field: {}", seen[1]);
        }
        // Remembered: the next request goes straight through, with no refusal.
        let (status, _) = send();
        assert_eq!(status, 200);
        let seen = bodies.lock().unwrap();
        assert_eq!(seen.len(), 3, "no second refusal for a model already known to refuse: {seen:?}");
        assert!(!seen[2].contains("reasoning_effort"));
        drop(seen);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn include_usage_is_injected_for_a_streaming_ollama_or_cloud_request() {
        let mut body = json!({ "model": "m", "messages": [], "stream": true });
        apply_include_usage(&mut body, "ollama");
        assert_eq!(body["stream_options"], json!({ "include_usage": true }));

        let mut body = json!({ "model": "m", "messages": [], "stream": true });
        apply_include_usage(&mut body, "cloud");
        assert_eq!(body["stream_options"], json!({ "include_usage": true }));
    }

    #[test]
    fn include_usage_is_skipped_for_custom_non_streaming_or_already_set() {
        // 🔴 `custom` is SKIPPED for the same reason apply_reasoning_effort skips
        // it: no per-vendor proof stream_options is accepted, no
        // retry-without-it ladder, and a strict server 400ing on it would break
        // every request of the session.
        let mut body = json!({ "model": "m", "stream": true });
        apply_include_usage(&mut body, "custom");
        assert!(body.get("stream_options").is_none(), "custom providers get no injected stream_options");

        // Non-streaming requests never get it — the field is meaningless there.
        let mut body = json!({ "model": "m", "stream": false });
        apply_include_usage(&mut body, "ollama");
        assert!(body.get("stream_options").is_none());
        let mut body = json!({ "model": "m" });
        apply_include_usage(&mut body, "ollama");
        assert!(body.get("stream_options").is_none());

        // The CLI's own choice (including an explicit `false`) always wins.
        let mut body = json!({ "stream": true, "stream_options": { "include_usage": false } });
        apply_include_usage(&mut body, "ollama");
        assert_eq!(body["stream_options"], json!({ "include_usage": false }), "the CLI's own value wins");
    }

    #[test]
    fn include_usage_preserves_other_stream_options_fields() {
        let mut body = json!({ "stream": true, "stream_options": { "some_other_field": 1 } });
        apply_include_usage(&mut body, "ollama");
        assert_eq!(body["stream_options"], json!({ "some_other_field": 1, "include_usage": true }));
    }

    #[test]
    fn upstream_error_response_forwards_real_client_and_server_errors() {
        // 🔴 The postmortem: six call sites hardcoded 502 regardless of the real
        // upstream status, so a fatal `400 prompt too long` reached Codex as a
        // retryable 502 and it retried the same 1M-token prompt ~71 times.
        let (status, body) = upstream_error_response(Some(400), "HTTP 400: bad request shape");
        assert_eq!(status, 400);
        assert_eq!(body["type"], "invalid_request_error");
        assert_eq!(body["message"], "HTTP 400: bad request shape");

        let (status, body) = upstream_error_response(Some(413), "HTTP 413: payload too large");
        assert_eq!(status, 413);
        assert_eq!(body["type"], "invalid_request_error");

        let (status, body) = upstream_error_response(Some(422), "HTTP 422: unprocessable");
        assert_eq!(status, 422);
        assert_eq!(body["type"], "invalid_request_error");

        let (status, body) = upstream_error_response(Some(429), "HTTP 429: slow down");
        assert_eq!(status, 429);
        assert_eq!(body["type"], "rate_limit_error");

        let (status, body) = upstream_error_response(Some(401), "HTTP 401: no key");
        assert_eq!(status, 401);
        assert_eq!(body["type"], "authentication_error");

        let (status, body) = upstream_error_response(Some(403), "HTTP 403: forbidden");
        assert_eq!(status, 403);
        assert_eq!(body["type"], "authentication_error");

        // A real, unrecognized 5xx is forwarded verbatim, not flattened to 502.
        let (status, body) = upstream_error_response(Some(503), "HTTP 503: overloaded");
        assert_eq!(status, 503);
        assert_eq!(body["type"], "api_error");
        let (status, _) = upstream_error_response(Some(500), "HTTP 500: internal error");
        assert_eq!(status, 500);
    }

    #[test]
    fn upstream_error_response_falls_back_to_502_only_with_no_real_status() {
        // No status at all (a transport failure) → 502, the honest "we don't
        // know" answer.
        let (status, body) = upstream_error_response(None, "connection reset");
        assert_eq!(status, 502);
        assert_eq!(body["type"], "api_error");

        // A status outside 400..=599 (e.g. a redirect a JSON error body cannot
        // honestly represent) also falls back to 502 rather than being forwarded.
        let (status, _) = upstream_error_response(Some(304), "HTTP 304");
        assert_eq!(status, 502);
    }

    #[test]
    fn upstream_error_response_forces_400_on_a_context_overflow_phrase_even_if_mislabelled() {
        // 🔴 A context overflow must NEVER look retryable, even when the
        // upstream itself mislabels it (some report it as a 500).
        for (upstream_status, phrase) in [
            (Some(500u16), "prompt too long"),
            (Some(500), "PROMPT TOO LONG"), // case-insensitive
            (None, "exceeded max context"),
            (Some(503), "the context window for this model"),
            (Some(400), "too many tokens in the request"),
        ] {
            let detail = format!("HTTP {}: {phrase}", upstream_status.unwrap_or(0));
            let (status, body) = upstream_error_response(upstream_status, &detail);
            assert_eq!(status, 400, "phrase {phrase:?} must force 400, got {status}");
            assert_eq!(body["type"], "invalid_request_error", "phrase {phrase:?} must force invalid_request_error");
            // The real message still survives — it is the only place the detail lives.
            assert_eq!(body["message"], detail);
        }
    }

    #[test]
    fn context_length_from_show_response_prefers_the_architecture_key() {
        // Real /api/show shape (trimmed): model_info carries the context length
        // namespaced by architecture, per src/lib/ollama.ts's getModelInfo.
        let body = json!({
            "model_info": {
                "general.architecture": "gemma4",
                "gemma4.context_length": 131072,
                "gemma4.attention.head_count": 16,
            }
        });
        assert_eq!(context_length_from_show_response(&body), Some(131072));
    }

    #[test]
    fn context_length_from_show_response_falls_back_to_any_context_length_key() {
        // No general.architecture (or it does not match) — fall back to
        // whatever *.context_length key IS there, same as the TS reference.
        let body = json!({ "model_info": { "llama.context_length": 8192 } });
        assert_eq!(context_length_from_show_response(&body), Some(8192));
    }

    #[test]
    fn context_length_from_show_response_omits_rather_than_guesses() {
        // 🔴 "a wrong context window is worse than none" — every one of these
        // must come back None, never a fabricated 0 or a wrong key's value.
        assert_eq!(context_length_from_show_response(&json!({})), None, "no model_info at all");
        assert_eq!(context_length_from_show_response(&json!({ "model_info": {} })), None, "empty model_info");
        assert_eq!(
            context_length_from_show_response(&json!({ "model_info": { "general.architecture": "gemma4" } })),
            None,
            "architecture known but no context_length key anywhere"
        );
        assert_eq!(
            context_length_from_show_response(&json!({ "model_info": { "gemma4.context_length": 0 } })),
            None,
            "a reported 0 is not a real context window"
        );
        assert_eq!(
            context_length_from_show_response(&json!({ "model_info": { "gemma4.context_length": "131072" } })),
            None,
            "a string instead of a number must not be coerced"
        );
    }

    #[test]
    fn effort_for_model_reads_the_exported_map() {
        let dir = unique_dir();
        std::fs::write(
            dir.join(EFFORT_FILE),
            r#"{"deepseek-v4-pro:cloud":"max","glm-5.3-flash:cloud":"low"}"#,
        )
        .unwrap();
        assert_eq!(effort_for_model(&dir, "deepseek-v4-pro:cloud").as_deref(), Some("max"));
        assert_eq!(effort_for_model(&dir, "glm-5.3-flash:cloud").as_deref(), Some("low"));
        // A model with no mapping and no exported default, and a missing file,
        // both mean "no effort" — nothing the user chose.
        assert_eq!(effort_for_model(&dir, "some-other-model"), None);
        assert_eq!(effort_for_model(&unique_dir(), "deepseek-v4-pro:cloud"), None);
    }

    #[test]
    fn effort_for_model_falls_back_to_the_users_default_effort() {
        // Settings → Agents → "Default effort level" is exported under "*". A
        // model's own tier entry still wins; every other model gets the default
        // instead of no reasoning parameter at all.
        let dir = unique_dir();
        std::fs::write(
            dir.join(EFFORT_FILE),
            format!(r#"{{"glm-5.3-flash:cloud":"low","{DEFAULT_EFFORT_KEY}":"max"}}"#),
        )
        .unwrap();
        assert_eq!(effort_for_model(&dir, "glm-5.3-flash:cloud").as_deref(), Some("low"), "the tier entry wins");
        assert_eq!(effort_for_model(&dir, "some-other-model").as_deref(), Some("max"), "everything else: the default");
        // A corrupt level is ignored, never forwarded — it would 400 every request.
        std::fs::write(dir.join(EFFORT_FILE), r#"{"m":"hig","*":"bogus"}"#).unwrap();
        assert_eq!(effort_for_model(&dir, "m"), None);
        assert_eq!(effort_for_model(&dir, "other"), None);
        let _ = std::fs::remove_dir_all(&dir);
    }

    // ── Per-launch effort (card 11) ─────────────────────────────────────────
    // The model→effort map collides when two launched agents share a model;
    // each launch now carries its own effort under its own handle.

    #[test]
    fn register_launch_mints_unique_handles_and_persists() {
        let dir = unique_dir();
        let first = register_launch(&dir, "glm-5.3:cloud", "low");
        let second = register_launch(&dir, "glm-5.3:cloud", "max");
        assert!(first.starts_with(LAUNCH_HANDLE_PREFIX), "handle is a slug-safe prefix: {first}");
        assert_ne!(first, second, "two launches on the SAME model get DIFFERENT handles");
        let records = read_launch_records(&dir);
        assert_eq!(records.len(), 2);
        assert_eq!(records[0].handle, first);
        assert_eq!(records[0].model, "glm-5.3:cloud");
        assert_eq!(records[0].effort, "low");
        assert_eq!(records[1].effort, "max");
        // Round-trips through the file (a hand-run agent outlives app restarts).
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn register_launch_prunes_oldest_records_beyond_the_cap() {
        // The hard cap is the SECOND rule (after the age prune, which drops
        // nothing here — every record is seconds old); it exists so a runaway
        // launcher cannot grow the file without bound within one day.
        let dir = unique_dir();
        for i in 0..(MAX_LAUNCH_RECORDS + 5) {
            register_launch(&dir, &format!("m{i}"), "low");
        }
        let records = read_launch_records(&dir);
        assert_eq!(records.len(), MAX_LAUNCH_RECORDS, "the registry stays bounded");
        assert_eq!(records.first().unwrap().model, "m5", "the OLDEST records were dropped");
        assert_eq!(records.last().unwrap().model, format!("m{}", MAX_LAUNCH_RECORDS + 4));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn prune_launch_records_drops_stale_records_before_the_cap() {
        // 🔴 The first cut kept the newest 64, oldest-first — and evicted LIVE
        // agents' handles, because an agent sits at its prompt for hours while
        // other launches happen. Age is the rule now: >24h goes first, the cap
        // only bounds what is left.
        let record = |model: &str, created: u64| LaunchRecord {
            handle: format!("chatoss-l-{model}"),
            model: model.to_string(),
            effort: "low".to_string(),
            created,
        };
        let now = 10 * LAUNCH_RECORD_TTL_MS;
        let mut records = vec![
            record("stale", now - LAUNCH_RECORD_TTL_MS - 1),
            record("edge", now - LAUNCH_RECORD_TTL_MS),
            record("unknown-age", 0),
            record("fresh", now),
        ];
        prune_launch_records(&mut records, now);
        let kept: Vec<&str> = records.iter().map(|r| r.model.as_str()).collect();
        // A missing timestamp is an UNKNOWN age, and unknown must not evict a
        // possibly-live agent.
        assert_eq!(kept, vec!["edge", "unknown-age", "fresh"]);

        // Stale records go BEFORE the cap counts: 600 records, 100 of them stale,
        // leaves 500 — under the cap, so no live record is touched.
        let mut records: Vec<LaunchRecord> = (0..600)
            .map(|i| record(&format!("m{i}"), if i < 100 { 1 } else { now }))
            .collect();
        prune_launch_records(&mut records, now);
        assert_eq!(records.len(), 500);
        assert_eq!(records.first().unwrap().model, "m100");

        // Over the cap with everything fresh: the oldest of the rest go.
        let mut records: Vec<LaunchRecord> = (0..600).map(|i| record(&format!("m{i}"), now)).collect();
        prune_launch_records(&mut records, now);
        assert_eq!(records.len(), MAX_LAUNCH_RECORDS);
        assert_eq!(records.first().unwrap().model, format!("m{}", 600 - MAX_LAUNCH_RECORDS));
    }

    #[test]
    fn a_launch_record_in_use_is_kept_alive_by_its_own_requests() {
        // 🔴 Item 10: retention ran on CREATION time, so an agent alive for more
        // than a day lost its record at the next registration and silently fell
        // back to the default model with no per-launch effort. A record resolved
        // past half its TTL is now re-stamped: retention runs by LAST USE.
        let dir = unique_dir();
        let now = now_ms();
        let record = |handle: &str, created: u64| LaunchRecord {
            handle: handle.to_string(),
            model: "glm-5.3:cloud".to_string(),
            effort: "max".to_string(),
            created,
        };
        let stale = now - LAUNCH_RECORD_TTL_MS - 60_000; // the next prune would drop it
        let young = now - LAUNCH_RECORD_TTL_MS / 2 + 60_000; // under half the TTL
        write_launch_records(
            &dir,
            &[
                record("chatoss-l-busy", stale),
                record("chatoss-l-idle", stale),
                record("chatoss-l-young", young),
                record("chatoss-l-unknown", 0),
            ],
        );
        // The busy agent (and the young one, and the unknown-age one) make requests.
        assert_eq!(
            requested_launch(Some("chatoss-l-busy"), &dir, "fallback:1"),
            RequestedLaunch { model: "glm-5.3:cloud".to_string(), effort: Some("max".to_string()) },
            "resolution itself is unchanged"
        );
        requested_launch(Some("chatoss/chatoss-l-young"), &dir, "fallback:1");
        requested_launch(Some("chatoss-l-unknown"), &dir, "fallback:1");
        let created = |handle: &str| {
            read_launch_records(&dir).into_iter().find(|r| r.handle == handle).map(|r| r.created)
        };
        assert!(created("chatoss-l-busy").unwrap() >= now, "a record in use past half its TTL is re-stamped");
        assert_eq!(created("chatoss-l-idle"), Some(stale), "an unused record keeps its age");
        assert_eq!(created("chatoss-l-young"), Some(young), "a young record is NOT rewritten on every request");
        assert_eq!(created("chatoss-l-unknown"), Some(0), "an unknown age stays unknown (never evicted by age)");
        // The next registration's prune: the busy agent keeps its handle.
        register_launch(&dir, "gemma4:12b", "low");
        assert!(created("chatoss-l-busy").is_some(), "the live agent survives the prune");
        assert!(created("chatoss-l-idle").is_none(), "the unused one is pruned");
        // The boundary: strictly past half the TTL.
        assert!(!launch_record_needs_refresh(&record("h", now - LAUNCH_RECORD_TTL_MS / 2), now));
        assert!(launch_record_needs_refresh(&record("h", now - LAUNCH_RECORD_TTL_MS / 2 - 1), now));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn register_launch_survives_concurrent_registrations() {
        // 🔴 Two agents launched at once (Orchestrate does exactly this) hit
        // /launch/configure on two connection threads. Without the registry
        // lock each thread read the same old list and the later write dropped
        // the earlier record — a handle the server had JUST minted, gone; that
        // agent then failed "model not found" on every turn. Every handle must
        // survive, and the atomic write must leave no temp siblings behind.
        let dir = unique_dir();
        let threads: Vec<_> = (0..16)
            .map(|i| {
                let dir = dir.clone();
                std::thread::spawn(move || {
                    (0..4)
                        .map(|j| register_launch(&dir, &format!("m{i}-{j}"), "low"))
                        .collect::<Vec<String>>()
                })
            })
            .collect();
        let mut minted: Vec<String> = threads.into_iter().flat_map(|t| t.join().unwrap()).collect();
        minted.sort();
        let mut stored: Vec<String> = read_launch_records(&dir).into_iter().map(|r| r.handle).collect();
        stored.sort();
        assert_eq!(stored.len(), 64, "every concurrent registration was kept");
        assert_eq!(stored, minted, "exactly the minted handles, no more, no less");
        let leftovers: Vec<String> = std::fs::read_dir(&dir)
            .unwrap()
            .filter_map(|e| e.ok())
            .map(|e| e.file_name().to_string_lossy().into_owned())
            .filter(|name| name != LAUNCHES_FILE)
            .collect();
        assert!(leftovers.is_empty(), "temp files left behind: {leftovers:?}");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn read_launch_records_tolerates_absence_garbage_and_both_shapes() {
        let dir = unique_dir();
        // Absent → empty, never a panic.
        assert!(read_launch_records(&dir).is_empty());
        // Wrapped shape.
        std::fs::write(
            dir.join(LAUNCHES_FILE),
            r#"{"version":1,"launches":[{"handle":"chatoss-l-a","model":"m","effort":"high","created":1}]}"#,
        )
        .unwrap();
        assert_eq!(read_launch_records(&dir).len(), 1);
        // Bare array, with a blank-effort row dropped (a blank effort is not a
        // choice — inventing one would change the model's behaviour).
        std::fs::write(
            dir.join(LAUNCHES_FILE),
            r#"[{"handle":"chatoss-l-a","model":"m","effort":"high","created":1},{"handle":"chatoss-l-b","model":"m","effort":"  "},{"handle":"","effort":"low"}]"#,
        )
        .unwrap();
        let records = read_launch_records(&dir);
        assert_eq!(records.len(), 1);
        assert_eq!(records[0].handle, "chatoss-l-a");
        // Garbage → empty.
        std::fs::write(dir.join(LAUNCHES_FILE), "not json").unwrap();
        assert!(read_launch_records(&dir).is_empty());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn requested_launch_resolves_a_handle_to_its_own_model_and_effort() {
        let dir = unique_dir();
        let handle = register_launch(&dir, "glm-5.3:cloud", "max");
        // The handle (with opencode's provider prefix too) resolves to the
        // launch's own model AND effort.
        assert_eq!(
            requested_launch(Some(&handle), &dir, "fallback:1"),
            RequestedLaunch { model: "glm-5.3:cloud".to_string(), effort: Some("max".to_string()) }
        );
        assert_eq!(
            requested_launch(Some(&format!("chatoss/{handle}")), &dir, "fallback:1"),
            RequestedLaunch { model: "glm-5.3:cloud".to_string(), effort: Some("max".to_string()) }
        );
        // Anything else falls back to the legacy slug/default resolution with
        // NO per-launch effort.
        assert_eq!(
            requested_launch(Some("chatoss-model"), &dir, "fallback:1"),
            RequestedLaunch { model: "fallback:1".to_string(), effort: None }
        );
        assert_eq!(
            requested_launch(None, &dir, "fallback:1"),
            RequestedLaunch { model: "fallback:1".to_string(), effort: None }
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn requested_launch_unknown_handle_degrades_to_the_default_model() {
        // 🔴 A handle-shaped id with no record (evicted, wiped registry, moved
        // app-data dir) used to fall through to the literal-id passthrough and
        // reach the upstream as a model name → "model not found" on EVERY turn
        // of that agent's session. It must resolve to the server's default
        // model, with no per-launch effort — the agent keeps working.
        let dir = unique_dir();
        let known = register_launch(&dir, "glm-5.3:cloud", "max");
        let lost = format!("{LAUNCH_HANDLE_PREFIX}0123456789abcdef0123456789abcdef");
        assert_ne!(lost, known);
        assert_eq!(
            requested_launch(Some(&lost), &dir, "gemma4:12b"),
            RequestedLaunch { model: "gemma4:12b".to_string(), effort: None },
            "a lost handle must never reach upstream as a model name"
        );
        // opencode's provider prefix on top of it, and a registry that is
        // entirely absent (fresh profile), follow the same rule.
        assert_eq!(requested_launch(Some(&format!("chatoss/{lost}")), &dir, "gemma4:12b").model, "gemma4:12b");
        let empty = unique_dir();
        assert_eq!(
            requested_launch(Some(&lost), &empty, "gemma4:12b"),
            RequestedLaunch { model: "gemma4:12b".to_string(), effort: None }
        );
        // The KNOWN handle is untouched by the rule.
        assert_eq!(requested_launch(Some(&known), &dir, "gemma4:12b").effort.as_deref(), Some("max"));
        let _ = std::fs::remove_dir_all(&dir);
        let _ = std::fs::remove_dir_all(&empty);
    }

    #[test]
    fn requested_launch_without_a_model_tracks_the_picker_default() {
        // `chatoss launch opencode --effort low` (no --model): the launch pins
        // the EFFORT, the MODEL follows the app's current picker default.
        let dir = unique_dir();
        let handle = register_launch(&dir, "", "low");
        assert_eq!(
            requested_launch(Some(&handle), &dir, "gemma4:12b").model,
            "gemma4:12b"
        );
        // A later default-model change reaches the launch on its next request.
        assert_eq!(
            requested_launch(Some(&handle), &dir, "qwen3.5:9b").model,
            "qwen3.5:9b"
        );
        assert_eq!(
            requested_launch(Some(&handle), &dir, "gemma4:12b").effort.as_deref(),
            Some("low")
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn resolve_effort_prefers_the_launch_over_the_model_map() {
        let dir = unique_dir();
        // The SAME model in the map AND in a launch: the launch wins. This is
        // the exact collision card 11 fixes — two agents on one model used to
        // share the map's single entry.
        std::fs::write(dir.join(EFFORT_FILE), r#"{"glm-5.3:cloud":"high"}"#).unwrap();
        let low = register_launch(&dir, "glm-5.3:cloud", "low");
        let asked = requested_launch(Some(&low), &dir, "fallback:1");
        assert_eq!(resolve_effort(&dir, &asked).as_deref(), Some("low"));
        // No per-launch effort → the map is the fallback.
        let plain = requested_launch(Some("glm-5.3:cloud"), &dir, "fallback:1");
        assert_eq!(resolve_effort(&dir, &plain).as_deref(), Some("high"));
        // Neither the launch nor the map has an opinion → nothing is injected.
        // A FRESH dir with no registered launch: "some-other-model" would
        // otherwise trip requested_model_id's per-launch fallback (task 6) and
        // resolve to this dir's OWN "glm-5.3:cloud" launch instead of staying
        // unresolved — see requested_model_id_resolution_order_… for that
        // behavior on its own.
        let empty_dir = unique_dir();
        let bare = requested_launch(Some("some-other-model"), &empty_dir, "fallback:1");
        assert_eq!(resolve_effort(&empty_dir, &bare), None);
        let _ = std::fs::remove_dir_all(&dir);
        let _ = std::fs::remove_dir_all(&empty_dir);
    }

    // 🔴 This is what makes switching models INSIDE the CLI work: the id the
    // client sends must beat the picker default, via slug or exact id.
    #[test]
    fn requested_model_id_prefers_the_client_model() {
        let dir = unique_dir();
        std::fs::write(
            dir.join(MODELS_FILE),
            r#"[{"id":"glm-5.3-flash:cloud"},{"id":"anthropic/claude-sonnet-4-5"}]"#,
        )
        .unwrap();

        // A slug maps back to the real id…
        assert_eq!(
            requested_model_id(Some("glm-5.3-flash-cloud"), &dir, "fallback:1"),
            "glm-5.3-flash:cloud"
        );
        // …including through opencode's "provider/model" prefix.
        assert_eq!(
            requested_model_id(Some("chatoss/anthropic-claude-sonnet-4-5"), &dir, "fallback:1"),
            "anthropic/claude-sonnet-4-5"
        );
        // An exact id passes through.
        assert_eq!(
            requested_model_id(Some("glm-5.3-flash:cloud"), &dir, "fallback:1"),
            "glm-5.3-flash:cloud"
        );
        // The legacy alias and an empty model both mean "use the app default".
        assert_eq!(requested_model_id(Some(MODEL_ALIAS), &dir, "fallback:1"), "fallback:1");
        assert_eq!(requested_model_id(Some("chatoss/chatoss-model"), &dir, "fallback:1"), "fallback:1");
        assert_eq!(requested_model_id(Some(""), &dir, "fallback:1"), "fallback:1");
        assert_eq!(requested_model_id(None, &dir, "fallback:1"), "fallback:1");
        // An id the catalog doesn't know is still honored verbatim, so
        // `--model <id>` works with no catalog exported at all.
        assert_eq!(
            requested_model_id(Some("qwen3.5:9b"), &dir, "fallback:1"),
            "qwen3.5:9b"
        );
        // 🔴 The slug of the FALLBACK resolves to the fallback even when the catalog
        // does not list it: `--model qwen3.5:9b` launches the CLI with the slug
        // "qwen3.5-9b", which is not a resolvable id on its own — every request from
        // that session used to fail resolution.
        assert_eq!(
            requested_model_id(Some("qwen3.5-9b"), &dir, "qwen3.5:9b"),
            "qwen3.5:9b"
        );
        assert_eq!(
            requested_model_id(Some("chatoss/qwen3.5-9b"), &dir, "qwen3.5:9b"),
            "qwen3.5:9b"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    // 🔴 Card: a spawned CLI's own sub-agent tool can ask for a vendor model id
    // ("claude-sonnet-5") instead of our chatoss-l-* handle — Claude Code's Task
    // tool resolved a model shorthand to a literal id and sent that. Without a
    // fallback that request 404s upstream (measured: the sub-agent died in 6
    // seconds, its parent polled the dead transcript 275 times over 39.7
    // minutes). Full resolution order: exact catalog hit → alias → per-launch
    // fallback → 404 (unresolved literal passthrough, which eventually 404s at
    // the upstream — see resolve_model).
    #[test]
    fn requested_model_id_resolution_order_catalog_then_alias_then_per_launch_then_literal() {
        let dir = unique_dir();
        std::fs::write(dir.join(MODELS_FILE), r#"[{"id":"glm-5.3-flash:cloud"}]"#).unwrap();

        // No launch registered yet: an unresolvable vendor id stays a literal
        // passthrough exactly like before this fallback existed ("keep the
        // 404" — no silent global-default routing).
        assert_eq!(requested_model_id(Some("claude-sonnet-5"), &dir, "fallback:1"), "claude-sonnet-5");

        // One launch registered with a real pinned model: the unresolvable id
        // now falls back to THAT model instead of a literal passthrough.
        let _older = register_launch(&dir, "gemma4:12b", "low");
        assert_eq!(requested_model_id(Some("claude-sonnet-5"), &dir, "fallback:1"), "gemma4:12b");

        // Exact catalog hits and aliases still win over the per-launch
        // fallback — it is the LAST resort, not a shortcut.
        assert_eq!(
            requested_model_id(Some("glm-5.3-flash:cloud"), &dir, "fallback:1"),
            "glm-5.3-flash:cloud",
            "an exact catalog hit must not be redirected to the per-launch fallback"
        );
        assert_eq!(
            requested_model_id(Some("fallback-1"), &dir, "fallback:1"),
            "fallback:1",
            "the fallback's own slug must not be redirected to the per-launch fallback"
        );

        // A second, newer launch: the fallback follows the MOST RECENT launch,
        // not the first one registered (register_launch's `created` orders it).
        std::thread::sleep(std::time::Duration::from_millis(5));
        let _newer = register_launch(&dir, "deepseek-v4-pro:cloud", "high");
        assert_eq!(requested_model_id(Some("claude-sonnet-5"), &dir, "fallback:1"), "deepseek-v4-pro:cloud");

        // A launch with NO pinned model ("" = follow the picker default) carries
        // no useful substitute and must be skipped in favor of one that does.
        std::thread::sleep(std::time::Duration::from_millis(5));
        let _no_model = register_launch(&dir, "", "medium");
        assert_eq!(
            requested_model_id(Some("claude-sonnet-5"), &dir, "fallback:1"),
            "deepseek-v4-pro:cloud",
            "a launch with no pinned model must not become the fallback"
        );

        // 🔴 THE SHAPE GUARD — the fallback must not shadow the literal
        // passthrough. An id that COULD be a real ChatOSS model is passed
        // through verbatim even with launches live, because a hand-picked
        // `--model <tag>` the app never exported reaches the daemon that way
        // and redirecting it would run a model the user did not choose. Every
        // ChatOSS id shape carries a separator; what a CLI's sub-agent tool
        // invents does not.
        assert_eq!(
            requested_model_id(Some("my-private-model:v3"), &dir, "fallback:1"),
            "my-private-model:v3",
            "an Ollama-shaped tag (family:tag) is passed through, never redirected"
        );
        assert_eq!(
            requested_model_id(Some("some-vendor/some-model"), &dir, "fallback:1"),
            "some-vendor/some-model",
            "an OpenRouter-shaped id (vendor/model) is passed through, never redirected"
        );
        assert_eq!(
            requested_model_id(Some("openai::gpt-9"), &dir, "fallback:1"),
            "openai::gpt-9",
            "an own-key id (provider::model) is passed through, never redirected"
        );
        // …while the shapeless vendor names a sub-agent tool actually emits DO
        // get the substitute, since they were going to 404 regardless.
        for invented in ["sonnet", "o3", "gpt-5-codex", "claude-opus-4-1"] {
            assert_eq!(
                requested_model_id(Some(invented), &dir, "fallback:1"),
                "deepseek-v4-pro:cloud",
                "a bare vendor name is substituted rather than 404ed"
            );
        }

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn server_launch_models_lists_the_catalog() {
        let dir = unique_dir();
        std::fs::write(dir.join(DEFAULT_MODEL_FILE), "\"gemma4:12b\"").unwrap();
        std::fs::write(
            dir.join(MODELS_FILE),
            r#"[{"id":"glm-5.3-flash:cloud","label":"glm-5.3-flash:cloud","provider":"Ollama Cloud"},{"id":"userkey::p-1::glm-4.7","label":"GLM 4.7","provider":"My provider"}]"#,
        )
        .unwrap();
        let server_port = spawn_test_server(&dir);

        let (status, response) = connect(
            server_port,
            "GET /launch/models HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n",
        );
        assert_eq!(status, 200);
        let parsed: Value = serde_json::from_str(response.trim()).unwrap();
        assert_eq!(parsed["selected"], "gemma4:12b");
        assert_eq!(parsed["models"][0]["id"], "glm-5.3-flash:cloud");
        assert_eq!(parsed["models"][0]["slug"], "glm-5.3-flash-cloud");
        assert_eq!(parsed["models"][0]["provider"], "Ollama Cloud");
        assert_eq!(parsed["models"][1]["label"], "GLM 4.7");
        assert_eq!(parsed["models"][1]["slug"], "userkey-p-1-glm-4.7");

        // /v1/models advertises every catalog model (so an in-CLI /models
        // browser lists them), with the legacy alias kept last.
        let (status, response) = connect(
            server_port,
            "GET /v1/models HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n",
        );
        assert_eq!(status, 200);
        let parsed: Value = serde_json::from_str(response.trim()).unwrap();
        let ids: Vec<&str> = parsed["data"]
            .as_array()
            .unwrap()
            .iter()
            .map(|m| m["id"].as_str().unwrap())
            .collect();
        assert_eq!(ids, vec!["glm-5.3-flash-cloud", "userkey-p-1-glm-4.7", MODEL_ALIAS]);
        assert_eq!(parsed["data"][0]["name"], "glm-5.3-flash:cloud");
        assert_eq!(parsed["data"][0]["chatoss_id"], "glm-5.3-flash:cloud");
        let _ = std::fs::remove_dir_all(&dir);
    }

    // ── Claude Code folder-trust seeding ─────────────────────────────────────
    //
    // The live failure these lock in: every Launch spawn runs claude in a FRESH
    // worktree, claude shows its folder-trust dialog, and the app's screen-level
    // answer RACES the dialog's own redraw — two concurrent answers send two
    // Downs, the two-item list WRAPS back onto "No, exit", and the follow-up
    // Enter quits the CLI with code 1 (reproduced live on claude 2.1.272;
    // pre-seeding hasTrustDialogAccepted was verified to skip the dialog
    // entirely). The seed is the deterministic half of that fix; these tests pin
    // the file surgery, not the CLI.

    fn unique_config_path(tag: &str) -> std::path::PathBuf {
        std::env::temp_dir().join(format!(
            "chatoss-trust-test-{}-{}-{}.json",
            tag,
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ))
    }

    #[test]
    fn trust_targets_walk_up_to_the_project_root() {
        // Paths that do not exist still resolve (canonicalize falls back to the
        // given path), so this is deterministic without touching the disk.
        let cwd = Path::new("/proj/.chatoss/worktrees/agent-fix");
        let root = Path::new("/proj");
        let targets = trust_targets(cwd, Some(root));
        let rendered: Vec<String> = targets.iter().map(|p| p.to_string_lossy().into_owned()).collect();
        assert_eq!(rendered[0], "/proj/.chatoss/worktrees/agent-fix", "the exact cwd is first — the entry Claude Code checks");
        assert!(rendered.contains(&"/proj/.chatoss/worktrees".to_string()), "the worktrees folder is seeded");
        assert!(rendered.contains(&"/proj/.chatoss".to_string()), "the .chatoss folder is seeded");
        assert!(rendered.contains(&"/proj".to_string()), "and the project root itself");
        assert_eq!(
            rendered.iter().filter(|p| *p == "/proj").count(),
            1,
            "deduplicated — the walk stops AT the root, it does not repeat it"
        );

        // No root: only the cwd (never random system directories).
        let solo = trust_targets(cwd, None);
        assert_eq!(solo.len(), 1, "without a root, only the cwd is touched");
        assert_eq!(solo[0], Path::new("/proj/.chatoss/worktrees/agent-fix"));
    }

    #[test]
    fn set_trusted_flips_only_the_flag() {
        let mut doc = json!({
            "projects": {
                "/proj/.chatoss/worktrees/a": { "allowedTools": [], "hasTrustDialogAccepted": false }
            },
            "otherTopLevel": 7
        });
        let targets = vec!["/proj/.chatoss/worktrees/a".to_string(), "/proj".to_string()];
        let changed = set_trusted(&mut doc, &targets, true);
        assert_eq!(changed, 2, "both the existing entry's flag and the new root entry change");
        assert_eq!(doc["projects"]["/proj/.chatoss/worktrees/a"]["hasTrustDialogAccepted"], true);
        assert_eq!(
            doc["projects"]["/proj/.chatoss/worktrees/a"]["allowedTools"],
            json!([]),
            "the rest of the entry survives untouched"
        );
        assert_eq!(doc["otherTopLevel"], 7, "and so does the rest of the file");

        // Idempotent: nothing changes a second time → the caller writes nothing.
        assert_eq!(set_trusted(&mut doc, &targets, true), 0, "already trusted is a no-op");

        // Clearing removes only the flag; an entry left empty is dropped.
        assert_eq!(set_trusted(&mut doc, &vec!["/proj".to_string()], false), 1);
        assert!(doc["projects"].get("/proj").is_none(), "an entry that only held the flag is removed entirely");
    }

    #[test]
    fn claude_trust_set_at_seeds_then_clears_the_config_file() {
        let path = unique_config_path("seed");
        std::fs::write(
            &path,
            r#"{ "projects": { "/proj": { "allowedTools": [], "hasTrustDialogAccepted": true } } }"#,
        )
        .unwrap();
        let cwd = "/proj/.chatoss/worktrees/agent-a";
        let root = Some("/proj");

        // Seed: the cwd entry is CREATED; the file's other entries survive.
        let changed = claude_trust_set_at(&path, cwd, root, true).unwrap();
        assert!(changed >= 1, "at least the fresh worktree entry is new");
        let doc: Value = serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
        assert_eq!(doc["projects"][cwd]["hasTrustDialogAccepted"], true);
        assert_eq!(doc["projects"]["/proj"]["allowedTools"], json!([]), "existing entries untouched");

        // Second seed: nothing to change — and critically the caller can leave
        // the file alone (no write racing a running claude's own rewrites).
        assert_eq!(claude_trust_set_at(&path, cwd, root, true).unwrap(), 0, "idempotent");

        // Clear: the flag goes for the EXACT directory ("genuinely untrusted"
        // for the self-test) while the project root's trust is untouched —
        // clearing is surgical, never a walk up the tree.
        assert!(claude_trust_set_at(&path, cwd, root, false).unwrap() >= 1);
        let doc: Value = serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
        assert!(doc["projects"][cwd].get("hasTrustDialogAccepted").is_none(), "the flag is gone");
        assert_eq!(doc["projects"]["/proj"]["hasTrustDialogAccepted"], true, "other paths' trust is untouched");

        // A malformed config is an ERROR, never clobbered.
        std::fs::write(&path, "{ not json").unwrap();
        assert!(claude_trust_set_at(&path, cwd, root, true).is_err(), "malformed JSON must not be overwritten");
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "{ not json");

        let _ = std::fs::remove_file(&path);
    }

    #[test]
    fn claude_trust_set_at_replaces_the_config_without_ever_deleting_it() {
        // 🔴 Item 11: the Windows arm deleted ~/.claude.json and THEN renamed the
        // temp file over it — a window in which a running Claude Code found no
        // config. That arm is #[cfg(windows)] and never compiles here, so the
        // guard reads the source: one atomic replace (rename_over, which retries
        // on Windows), and no delete of the target on any platform.
        let src = launch_source();
        let body = src.split_once("fn claude_trust_set_at(").expect("claude_trust_set_at").1;
        let body = body.split_once("\n}\n").expect("its body").0;
        assert!(body.contains("rename_over(&tmp, config_path)"), "{body}");
        assert!(!body.contains("remove_file(config_path)"), "never delete the live config: {body}");
        assert!(!body.contains("std::fs::rename("), "no bare rename either — rename_over retries on Windows: {body}");
    }

}
