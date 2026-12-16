// The aip:// asset protocol — serves installed .aip apps' files as REAL URLs.
//
//   aip://<app-id>/<path>     e.g.  aip://com.example.notepad/main.js
//
// The webview loads an app's iframe from aip://<id>/<entry>; every relative
// reference (script src, stylesheet, <img>, fetch('data.json')) then resolves
// through this handler — no inlining, no reference rewriting, streaming-sized
// assets all work. Files come straight from the SQLite content store (domain
// `external_apps`, one row per app id; the row JSON carries `files` as
// path → base64). App ids are enforced lowercase at install because they
// become URL hosts.
//
// Every text/html response gets the window.chatoss bridge proxy injected as
// its FIRST head script (the same appBridgeProxy.js source the browser-preview
// srcdoc path inlines — include_str! keeps it one file, two consumers).
//
// CORS: responses carry Access-Control-Allow-Origin: * because the sandboxed
// iframe (no allow-same-origin) fetches from an opaque origin.

use base64::Engine;
use std::borrow::Cow;
use tauri::Manager;

/// The bridge proxy source, shared verbatim with lib/appRuntime.ts (?raw).
const BRIDGE_PROXY_JS: &str = include_str!("../../src/lib/appBridgeProxy.js");

/// Default app theme CSS, injected into every aip:// HTML response so
/// generated apps automatically support light/dark mode.
const APP_THEME_CSS: &str = include_str!("../../src/lib/appTheme.css");

/// 🔴 The PLATFORM COMPONENT STYLESHEET. This is what makes an installed .aip
/// app look like a ChatOSS app rather than an unstyled document: the shell and
/// sidebar layout, the type scale, buttons, inputs, the composer card, message
/// bubbles — everything the tokens above only supply colours for.
///
/// It was missing here while lib/appRuntime.ts's srcdoc path injected it, which
/// meant an app looked right in the Create app's live PREVIEW and then rendered
/// as serif text with a collapsed layout once PUBLISHED. Both load paths must
/// inject the same three things in the same order (bridge → tokens → components)
/// or "works in preview, broken when installed" comes straight back.
const APP_UI_CSS: &str = include_str!("../../src/lib/appUi.css");

/// Applies the host's light/dark choice inside the frame and keeps it in sync.
/// Mirrors lib/appRuntime.ts's APP_THEME_SYNC_SCRIPT, minus the baked-in initial
/// value: Rust cannot know the current theme at serve time, so this installs the
/// listener and PINGS the host for it (appRuntime's message handler answers a
/// `themeRequest`). Without this the aip:// path could never follow the host
/// theme at all — appTheme.css's tokens key off `data-theme`, and nothing was
/// stamping it.
const APP_THEME_SYNC_JS: &str = r#"(function(){
  try {
    var MARK='v1';
    var root = document.documentElement;
    var apply = function(t){ if (t === 'light' || t === 'dark') root.setAttribute('data-theme', t); };
    window.addEventListener('message', function(e){
      try { var m = e && e.data; if (m && m.__chatoss === MARK && m.theme) apply(m.theme); } catch(err){}
    });
    try { parent.postMessage({ __chatoss: MARK, themeRequest: true }, '*'); } catch(err){}
  } catch(e){}
})();"#;

/// xterm.js assets for the terminal.mount widget. A .aip app's sandboxed
/// iframe has no access to the host's node_modules, so the OS injects these
/// into every app frame (alongside the bridge proxy). The proxy's
/// terminal.mount() reads window.__chatossXtermAssets to create a real
/// terminal view bound to a spawn() session. Mirrors the Vite ?raw path in
/// lib/terminalAssets.ts — same files, two consumers.
const XTERM_JS: &str = include_str!("../../node_modules/@xterm/xterm/lib/xterm.js");
const XTERM_CSS: &str = include_str!("../../node_modules/@xterm/xterm/css/xterm.css");
const ADDON_FIT_JS: &str = include_str!("../../node_modules/@xterm/addon-fit/lib/addon-fit.js");

const DOMAIN: &str = "external_apps";

fn mime_for(path: &str) -> &'static str {
    let ext = path.rsplit('.').next().unwrap_or("").to_ascii_lowercase();
    match ext.as_str() {
        "html" | "htm" => "text/html; charset=utf-8",
        "js" | "mjs" => "text/javascript; charset=utf-8",
        "css" => "text/css; charset=utf-8",
        "json" => "application/json; charset=utf-8",
        "txt" | "md" => "text/plain; charset=utf-8",
        "svg" => "image/svg+xml",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "ico" => "image/x-icon",
        "woff" => "font/woff",
        "woff2" => "font/woff2",
        "ttf" => "font/ttf",
        "otf" => "font/otf",
        "wasm" => "application/wasm",
        "pdf" => "application/pdf",
        "mp3" => "audio/mpeg",
        "wav" => "audio/wav",
        "mp4" => "video/mp4",
        _ => "application/octet-stream",
    }
}

fn respond(status: u16, mime: &str, body: Vec<u8>) -> tauri::http::Response<Cow<'static, [u8]>> {
    tauri::http::Response::builder()
        .status(status)
        .header("Content-Type", mime)
        .header("Access-Control-Allow-Origin", "*")
        // Records change on reinstall/update — never cache.
        .header("Cache-Control", "no-store")
        .body(Cow::Owned(body))
        .expect("static response parts are valid")
}

fn not_found(msg: &str) -> tauri::http::Response<Cow<'static, [u8]>> {
    respond(404, "text/plain; charset=utf-8", msg.as_bytes().to_vec())
}

/// Inject the bridge proxy as the first script in an HTML document, so
/// window.chatoss exists before any app code runs. Also injects a default
/// light/dark theme stylesheet so generated apps inherit ChatOSS variables,
/// and the xterm.js assets (for terminal.mount) as window.__chatossXtermAssets.
fn inject_bridge(html: String) -> String {
    let bridge_tag = format!("<script data-chatoss-bridge>\n{}\n</script>", BRIDGE_PROXY_JS);
    let theme_sync_tag = format!(
        "<script data-chatoss-theme-sync>\n{}\n</script>",
        APP_THEME_SYNC_JS
    );
    let theme_tag = format!("<style data-chatoss-theme>\n{}\n</style>", APP_THEME_CSS);
    let ui_tag = format!("<style data-chatoss-ui>\n{}\n</style>", APP_UI_CSS);
    // xterm assets for terminal.mount — the proxy reads window.__chatossXtermAssets
    // lazily (only when an app mounts a terminal). The sources are JSON-escaped so
    // the 490KB of UMD JS round-trips safely inside the script body.
    let xterm_assets = format!(
        "<script data-chatoss-xterm-assets>\nwindow.__chatossXtermAssets = {};\n</script>",
        serde_json::json!({
            "js": XTERM_JS,
            "css": XTERM_CSS,
            "fit": ADDON_FIT_JS,
        })
    );
    // Order matters and must match appRuntime.ts: bridge first (so window.chatoss
    // exists before any app code), then the theme sync, then the TOKENS, then the
    // COMPONENTS. The app's own stylesheet appears later in its <head>, so an app
    // can still override any platform rule.
    let tags = format!(
        "{}\n{}\n{}\n{}\n{}",
        bridge_tag, theme_sync_tag, theme_tag, ui_tag, xterm_assets
    );
    if let Some(pos) = html.to_ascii_lowercase().find("<head") {
        // Insert right after the closing '>' of the <head …> tag.
        if let Some(end) = html[pos..].find('>') {
            let at = pos + end + 1;
            let mut out = String::with_capacity(html.len() + tags.len() + 1);
            out.push_str(&html[..at]);
            out.push('\n');
            out.push_str(&tags);
            out.push_str(&html[at..]);
            return out;
        }
    }
    format!("{}\n{}", tags, html)
}

/// Simple percent-decoding for URL paths (zip entries may contain spaces).
fn percent_decode(path: &str) -> String {
    let bytes = path.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let Ok(byte) = u8::from_str_radix(&path[i + 1..i + 3], 16) {
                out.push(byte);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// Handle one aip:// request.
pub fn protocol_response(
    app: &tauri::AppHandle,
    request: tauri::http::Request<Vec<u8>>,
) -> tauri::http::Response<Cow<'static, [u8]>> {
    let uri = request.uri();
    let app_id = match uri.host() {
        Some(host) if !host.is_empty() => host.to_string(),
        _ => return not_found("Missing app id in aip:// URL."),
    };
    let raw_path = uri.path().trim_start_matches('/');
    let path = percent_decode(raw_path);
    if path.is_empty() {
        return not_found("Missing file path in aip:// URL.");
    }
    // Belt-and-suspenders: zip paths are flat keys, never parent-relative.
    if path.split('/').any(|seg| seg == "..") {
        return not_found("Invalid path.");
    }

    // Read the app record from the content store (lazily opens the db like
    // every db_* command does).
    let state = app.state::<crate::db::DbState>();
    let row = match crate::db::read_item(app, &state, DOMAIN, &app_id) {
        Ok(Some(row)) => row,
        Ok(None) => return not_found("No installed app with that id."),
        Err(err) => return respond(503, "text/plain; charset=utf-8", err.into_bytes()),
    };

    let record: serde_json::Value = match serde_json::from_str(&row) {
        Ok(value) => value,
        Err(_) => return respond(500, "text/plain; charset=utf-8", b"Corrupt app record.".to_vec()),
    };
    // RC-7: files live on disk under app-bundles/<id>/<version>/ when the
    // record carries a bundleVersion pointer; legacy rows still carry inline
    // base64 `files` (migrated by the JS side on boot).
    let bytes: Vec<u8> = if let Some(version) = record.get("bundleVersion").and_then(|v| v.as_str()) {
        match crate::app_bundle::read_bundle_file(app, &app_id, version, &path) {
            Ok(Some(bytes)) => bytes,
            Ok(None) => return not_found("That file is not in this app."),
            Err(err) => return respond(503, "text/plain; charset=utf-8", err.into_bytes()),
        }
    } else {
        let b64 = match record.get("files").and_then(|files| files.get(&path)).and_then(|v| v.as_str()) {
            Some(b64) => b64,
            None => return not_found("That file is not in this app."),
        };
        match base64::engine::general_purpose::STANDARD.decode(b64) {
            Ok(bytes) => bytes,
            Err(_) => return respond(500, "text/plain; charset=utf-8", b"Corrupt file data.".to_vec()),
        }
    };

    let mime = mime_for(&path);
    if mime.starts_with("text/html") {
        let html = inject_bridge(String::from_utf8_lossy(&bytes).into_owned());
        return respond(200, mime, html.into_bytes());
    }
    respond(200, mime, bytes)
}

#[cfg(test)]
mod aip_inject_tests {
    use super::*;

    /// 🔴 LOAD-PATH PARITY. An installed app is served by THIS module (aip://),
    /// while the Create app's live preview is assembled by
    /// lib/appRuntime.ts's `assembleAppHtml` (srcdoc). Both must inject the same
    /// things or an app "works in preview, breaks when published" — which is
    /// exactly what happened when appUi.css was injected only by the srcdoc
    /// path: the published app rendered as serif text with a collapsed layout,
    /// because it got the colour tokens and none of the components.
    #[test]
    fn every_html_response_gets_the_full_platform_payload() {
        let out = inject_bridge("<html><head><title>t</title></head><body></body></html>".into());
        for marker in [
            "data-chatoss-bridge",      // window.chatoss must exist first
            "data-chatoss-theme-sync",  // stamps data-theme + follows host changes
            "data-chatoss-theme",       // the colour tokens
            "data-chatoss-ui",          // the COMPONENT stylesheet
            "data-chatoss-xterm-assets" // terminal.mount
        ] {
            assert!(out.contains(marker), "aip:// response is missing {}", marker);
        }
    }

    #[test]
    fn the_component_stylesheet_is_actually_there_not_just_its_tag() {
        let out = inject_bridge("<html><head></head><body></body></html>".into());
        // A real class from appUi.css, and the [hidden] guard every .aip app
        // depends on (author `display` rules otherwise beat the UA rule and the
        // app opens under its own stuck modals).
        assert!(out.contains(".app-shell"), "appUi.css content is missing");
        assert!(out.contains("[hidden]"), "the [hidden] guard is missing");
    }

    #[test]
    fn injection_order_puts_the_bridge_first_and_components_after_tokens() {
        let out = inject_bridge("<html><head></head><body></body></html>".into());
        let at = |needle: &str| out.find(needle).unwrap_or(usize::MAX);
        assert!(at("data-chatoss-bridge") < at("data-chatoss-theme-sync"));
        // Tokens before components: the components reference the tokens. Match
        // the FULL tags — "data-chatoss-theme" is a prefix of
        // "data-chatoss-theme-sync", so a bare substring search finds the wrong
        // one and this assertion silently tests nothing.
        assert!(at("<style data-chatoss-theme>") < at("<style data-chatoss-ui>"));
    }

    #[test]
    fn a_document_with_no_head_still_gets_the_payload() {
        let out = inject_bridge("<body>hi</body>".into());
        assert!(out.contains("data-chatoss-ui"), "headless document lost the components");
    }
}
