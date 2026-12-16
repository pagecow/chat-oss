// "Bring your own API key" chat streaming (Settings → API Keys).
//
// When the user selects one of their OWN provider models, the chat must reach
// that provider's OpenAI-compatible endpoint directly (with the user's key) —
// NOT the chatoss.ai proxy. Doing that fetch from the webview would hit CORS for
// many providers (OpenAI, Anthropic, …), so the request is proxied through Rust,
// which has no CORS restrictions. Rust is a dumb byte-pipe here: it POSTs and
// re-emits the raw SSE response bytes; the JS side (lib/customChat.ts) does all
// the OpenAI SSE parsing, reusing the same delta logic the cloud path uses.
//
// Events (per JS-supplied request id):
//   custom-chat://data/<id>   payload: base64 chunk of the raw response body
//   custom-chat://end/<id>    payload: () — the stream finished cleanly
//   custom-chat://err/<id>    payload: String — a network/HTTP error message
//
// Base64 (like pty.rs) so a multi-byte UTF-8 sequence split across a network read
// isn't corrupted before the JS TextDecoder reassembles it. Cancellation mirrors
// agent_exec: a JS-supplied id maps to an AtomicBool the streaming loop polls, so
// Stop aborts a slow/hung response promptly.

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

use base64::Engine as _;
use futures_util::StreamExt;
use serde::Deserialize;
use tauri::{AppHandle, Emitter, Manager, State};

// Cancellation tokens for in-flight custom-chat streams, keyed by the JS-supplied
// request id. custom_chat_cancel flips the flag; the streaming loop polls it.
// Cloneable inner Arc so the async command can hold a handle while it streams.
#[derive(Default, Clone)]
pub struct CustomChatRegistry(pub Arc<Mutex<HashMap<String, Arc<AtomicBool>>>>);

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CustomChatReq {
    // JS-minted id, also used to cancel (custom_chat_cancel) before this resolves.
    req_id: String,
    // Fully-assembled endpoint (base_url + /chat/completions), built in JS.
    url: String,
    // The user's provider key, sent as `Authorization: Bearer <api_key>`.
    api_key: String,
    // The OpenAI chat-completions request body (model, messages, stream:true, …).
    body: serde_json::Value,
}

fn emit_data(app: &AppHandle, req_id: &str, bytes: &[u8]) {
    let encoded = base64::engine::general_purpose::STANDARD.encode(bytes);
    let _ = app.emit(&format!("custom-chat://data/{req_id}"), encoded);
}

// Stream a chat completion from a user-configured OpenAI-compatible endpoint,
// re-emitting the raw response bytes to the frontend. Returns Ok(()) once the
// stream ends (the JS side keys off the `end` event); an Err both emits an `err`
// event AND rejects the promise so the caller notices either way.
#[tauri::command]
pub async fn custom_chat_stream(app: AppHandle, req: CustomChatReq) -> Result<(), String> {
    // Register (or reuse, if a cancel raced ahead) this run's cancellation token.
    let registry = app.state::<CustomChatRegistry>().inner().clone();
    let cancel = registry
        .0
        .lock()
        .unwrap()
        .entry(req.req_id.clone())
        .or_insert_with(|| Arc::new(AtomicBool::new(false)))
        .clone();

    let req_id = req.req_id.clone();
    let result: Result<(), String> = async {
        let client = reqwest::Client::new();
        let mut request = client
            .post(&req.url)
            .header("Content-Type", "application/json")
            .json(&req.body);
        // Local servers (KoboldCPP, LM Studio, llama.cpp, …) are typically
        // keyless — a literal "Bearer " (empty key) header trips strict
        // parsers, so only send auth when a key actually exists.
        if !req.api_key.trim().is_empty() {
            request = request.header("Authorization", format!("Bearer {}", req.api_key));
        }
        let response = request
            .send()
            .await
            .map_err(|e| format!("Could not reach the endpoint: {e}"))?;

        let status = response.status();
        if !status.is_success() {
            let code = status.as_u16();
            // Grab the declared content-type BEFORE consuming the body.
            let content_type = response
                .headers()
                .get(reqwest::header::CONTENT_TYPE)
                .and_then(|v| v.to_str().ok())
                .unwrap_or("")
                .to_ascii_lowercase();
            let body = response.text().await.unwrap_or_default();
            // A web page (typically a site's 404) instead of a JSON API response
            // almost always means the Base URL points at a site root, not the API
            // endpoint (e.g. "https://ollama.com" instead of "https://ollama.com/v1").
            // Do NOT dump the whole HTML page into the chat — return a short, fixable
            // message. Sniff the body too, since some servers mislabel the type.
            let looks_html = content_type.contains("text/html") || {
                let head = body
                    .trim_start()
                    .chars()
                    .take(64)
                    .collect::<String>()
                    .to_ascii_lowercase();
                head.starts_with("<!doctype html") || head.starts_with("<html")
            };
            if looks_html {
                return Err(format!(
                    "The endpoint returned a web page (HTTP {code}), not an API response. \
                     Check the Base URL in Settings → API Keys — an OpenAI-compatible \
                     endpoint usually ends in /v1 (e.g. https://ollama.com/v1)."
                ));
            }
            // A real JSON/text error body carries the reason (bad key, unknown model,
            // rate limit, …) — surface it, but bounded so a huge body can't flood the
            // transcript.
            let detail = body.trim();
            const MAX_DETAIL: usize = 600;
            let detail = if detail.chars().count() > MAX_DETAIL {
                format!("{}…", detail.chars().take(MAX_DETAIL).collect::<String>())
            } else {
                detail.to_string()
            };
            return Err(if detail.is_empty() {
                format!("HTTP {code}")
            } else {
                format!("HTTP {code}: {detail}")
            });
        }

        let mut stream = response.bytes_stream();
        while let Some(chunk) = stream.next().await {
            if cancel.load(Ordering::Relaxed) {
                break;
            }
            match chunk {
                Ok(bytes) => emit_data(&app, &req_id, &bytes),
                Err(e) => return Err(format!("Stream interrupted: {e}")),
            }
        }
        Ok(())
    }
    .await;

    // Clear the cancellation token now the run is over.
    registry.0.lock().unwrap().remove(&req.req_id);

    match result {
        Ok(()) => {
            let _ = app.emit(&format!("custom-chat://end/{}", req.req_id), ());
            Ok(())
        }
        Err(message) => {
            let _ = app.emit(&format!("custom-chat://err/{}", req.req_id), message.clone());
            Err(message)
        }
    }
}

// List an Ollama Cloud account's models with a manual API key: GET
// {base_url}/api/tags with `Authorization: Bearer <api_key>`, returning the raw
// JSON body for the JS side (lib/ollamaCloud.ts) to parse. Proxied through Rust
// to dodge webview CORS (ollama.com won't send CORS headers for tauri://). Used
// only for the manual-key path — the signed-in local daemon lists via its own
// (unauthenticated, same-origin) endpoints instead.
#[tauri::command]
pub async fn ollama_cloud_list(base_url: String, api_key: String) -> Result<String, String> {
    let url = format!("{}/api/tags", base_url.trim_end_matches('/'));
    let client = reqwest::Client::new();
    let response = client
        .get(&url)
        .header("Authorization", format!("Bearer {api_key}"))
        .send()
        .await
        .map_err(|e| format!("Could not reach Ollama Cloud: {e}"))?;
    let status = response.status();
    if !status.is_success() {
        let detail = response.text().await.unwrap_or_default();
        let detail = detail.trim();
        return Err(if detail.is_empty() {
            format!("HTTP {}", status.as_u16())
        } else {
            format!("HTTP {}: {}", status.as_u16(), detail.chars().take(300).collect::<String>())
        });
    }
    response.text().await.map_err(|e| e.to_string())
}

// Request cancellation of an in-flight custom_chat_stream by its (JS-supplied) id.
// `or_insert` so a cancel that races AHEAD of the stream's own registration still
// lands — the stream then reuses the already-set flag and stops immediately.
#[tauri::command]
pub fn custom_chat_cancel(state: State<CustomChatRegistry>, req_id: String) {
    state
        .0
        .lock()
        .unwrap()
        .entry(req_id)
        .or_insert_with(|| Arc::new(AtomicBool::new(false)))
        .store(true, Ordering::Relaxed);
}
