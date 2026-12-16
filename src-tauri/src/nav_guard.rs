// 🔴 The main frame of a ChatOSS shell window must NEVER be a public website.
//
// ChatOSS is one single-page app in one webview. If its main frame ever navigates to a website — a link nobody
// intercepted, a URL dropped on the window, a "Open Link" context-menu pick, a `location =` in some future
// code — the whole UI is replaced by that page, WKWebView has no back button, and the user is stuck (reported
// 2026-10-22 from a link in a Code conversation).
//
// (Two ways out are covered: a PUBLIC WEBSITE, which is also opened in the default browser, and a LOCAL FILE —
// dropping a file on a window makes WKWebView load it into the main frame — which is only sent back. The
// website path was run in a real WKWebView; the file path is unit-tested only, because a programmatic
// navigate(file://…) is refused by WKWebView and only a real drop can show it. See AGENTS.md.)
//
// The frontend stops the CAUSES (lib/externalLinks.ts: a capture-phase guard over every anchor, middle-click and
// window.open; appBridgeProxy.js: the same inside the sandboxed .aip app frames). This module is the net UNDER
// them: whatever the cause, when a shell window's main frame commits a public http(s) page we
//   1. open that URL in the user's DEFAULT browser (what the click should have done), and
//   2. send the window back to the app page it was on.
// The page the user was on is gone either way (a navigation tears the app down); this only makes sure they land
// back in a running ChatOSS — it is a recovery, not a feature, and it logs when it fires.
//
// WHY NOT `on_navigation` (cancel the navigation before it starts): wry's navigation handler gets only the URL
// — no frame information — and WKWebView reports SUBFRAME navigations to it too. Cancelling external hosts
// there would blank every iframe that legitimately embeds a website (an .aip app may embed https sites by
// design; the Create preview too). `on_page_load` is reported for the MAIN frame only (macOS didCommit/didFinish,
// WebView2 ContentLoading/NavigationCompleted, WebKitGTK load-changed Committed/Finished — wry 0.55.1), which is exactly the thing that must never
// leave the app.
//
// Scope: only the shell windows (`main`, `main-N`, `main-app-N` — every one of them runs the ChatOSS frontend in
// its main frame). The IPC-less child web views the `webview` capability opens (chatoss-webview-*,
// chatoss-embed-*) are SUPPOSED to show websites and are never touched.
//
// 🔴 What counts as "a public website" is deliberately narrow, because a false positive would send the app's own
// page away from itself: http(s) AND a host that is not localhost / *.localhost (tauri.localhost, ipc.localhost,
// asset.localhost and the dev server) AND not a loopback / unspecified IP. The app's own origins are tauri://
// (macOS, Linux) and http(s)://tauri.localhost (Windows), so none of them can match. A circuit breaker stops the
// recovery after 3 hits in 10 seconds so a classification bug can never become a navigation loop.

use std::collections::HashMap;
use std::net::IpAddr;
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

use tauri::plugin::{Builder, TauriPlugin};
use tauri::webview::PageLoadEvent;
use tauri::{Manager, Runtime, Url, Webview};

/// Is `url` a public web page — somewhere the ChatOSS UI must never be?
pub fn is_external_web_url(url: &Url) -> bool {
    if !matches!(url.scheme(), "http" | "https") {
        return false;
    }
    let Some(host) = url.host_str() else {
        return false;
    };
    let host = host
        .trim_matches(|c| c == '[' || c == ']')
        .trim_end_matches('.')
        .to_ascii_lowercase();
    if host.is_empty() || host == "localhost" || host.ends_with(".localhost") {
        return false;
    }
    if let Ok(ip) = host.parse::<IpAddr>() {
        return !(ip.is_loopback() || ip.is_unspecified());
    }
    true
}

/// How a shell window's main frame can have left the app.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Escape {
    /// A public http(s) page: open it in the default browser, send the window home.
    PublicWebsite,
    /// A local file (a file dropped on the window): nothing to open, just send the window home.
    LocalFile,
}

/// Is `url` somewhere the main frame of a shell window must never be?
pub fn escape_of(url: &Url) -> Option<Escape> {
    if url.scheme() == "file" {
        return Some(Escape::LocalFile);
    }
    if is_external_web_url(url) {
        return Some(Escape::PublicWebsite);
    }
    None
}

/// The page-load events the hook cares about (a mirror of tauri's `PageLoadEvent`, so the policy below needs no webview).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PageEvent {
    /// The main frame COMMITTED a new page (macOS didCommit, WebView2 ContentLoading, WebKitGTK load-changed Committed).
    Started,
    /// The page finished loading.
    Finished,
}

/// What the hook does for one page-load event.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Decision {
    Ignore,
    /// An app page finished loading: remember it as the window's way home.
    RememberHome,
    /// The main frame left the app: bring it back.
    Recover(Escape),
}

/// The hook's WHOLE policy, pure so it can be tested without a webview (the closure in `init` only acts on the answer).
pub fn decide(is_shell_window: bool, event: PageEvent, url: &Url) -> Decision {
    if !is_shell_window {
        return Decision::Ignore; // chatoss-webview-* / chatoss-embed-* are SUPPOSED to show websites
    }
    match (event, escape_of(url)) {
        (PageEvent::Started, Some(escape)) => Decision::Recover(escape),
        (PageEvent::Finished, None) => Decision::RememberHome, // never remember an escape URL as "home"
        _ => Decision::Ignore,
    }
}

/// `scheme://host` — all the log ever says about a page the user was sent to (a full URL can carry tokens).
fn describe(url: &Url) -> String {
    match url.host_str() {
        Some(host) => format!("{}://{}", url.scheme(), host),
        None => format!("{}:", url.scheme()),
    }
}

/// The circuit breaker: true when another recovery is allowed (fewer than 3 in the last 10 seconds). Records `now`.
fn allow_recovery(history: &mut Vec<Instant>, now: Instant) -> bool {
    history.retain(|at| now.duration_since(*at) < Duration::from_secs(10));
    if history.len() >= 3 {
        return false;
    }
    history.push(now);
    true
}

/// Per shell window: the last app page it finished loading (where to send it back to).
fn homes() -> &'static Mutex<HashMap<String, Url>> {
    static HOMES: OnceLock<Mutex<HashMap<String, Url>>> = OnceLock::new();
    HOMES.get_or_init(|| Mutex::new(HashMap::new()))
}
fn recoveries() -> &'static Mutex<HashMap<String, Vec<Instant>>> {
    static RECOVERIES: OnceLock<Mutex<HashMap<String, Vec<Instant>>>> = OnceLock::new();
    RECOVERIES.get_or_init(|| Mutex::new(HashMap::new()))
}

#[allow(deprecated)] // Shell::open is deprecated in favor of tauri-plugin-opener; the shell plugin is already set up (see open_external in main.rs).
fn open_in_default_browser<R: Runtime>(webview: &Webview<R>, url: &Url) {
    use tauri_plugin_shell::ShellExt;
    if let Err(error) = webview.app_handle().shell().open(url.to_string(), None) {
        eprintln!("[chatoss] nav-guard: could not open {} in the default browser: {error}", describe(url));
    }
}

fn recover<R: Runtime>(webview: &Webview<R>, external: &Url, escape: Escape) {
    let label = webview.label().to_string();
    let allowed = {
        let mut all = recoveries().lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        allow_recovery(all.entry(label.clone()).or_default(), Instant::now())
    };
    if !allowed {
        eprintln!("[chatoss] nav-guard: {label} keeps leaving the app ({}) — giving up so this cannot loop", describe(external));
        return;
    }
    let what = describe(external);
    match escape {
        Escape::PublicWebsite => eprintln!("[chatoss] nav-guard: the {label} window navigated to {what} — opening it in the default browser and returning to the app"),
        Escape::LocalFile => eprintln!("[chatoss] nav-guard: the {label} window navigated to a local file — returning to the app"),
    }
    let home = homes()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .get(&label)
        .cloned();
    // Off the delegate callback's stack: this hook is called from inside the web view's own navigation
    // delegate, and starting another navigation (or spawning the browser) from in there is asking for
    // re-entrancy trouble. A short-lived thread does both a moment later.
    let webview = webview.clone();
    let external = external.clone();
    std::thread::spawn(move || {
        std::thread::sleep(Duration::from_millis(30));
        if escape == Escape::PublicWebsite {
            open_in_default_browser(&webview, &external);
        }
        let sent_home = match home {
            Some(home) => webview.navigate(home).is_ok(),
            None => false,
        };
        if !sent_home {
            // No remembered app page (cannot happen after the first load): step back in the history instead.
            let _ = webview.eval("history.back()");
        }
    });
}

/// The plugin. `is_shell_label` is main.rs's `is_shell_window_label` (kept there: the quit handshake and the
/// capabilities glob key on the same notion of "a shell window").
pub fn init<R: Runtime>(is_shell_label: fn(&str) -> bool) -> TauriPlugin<R> {
    Builder::new("nav-guard")
        .on_page_load(move |webview, payload| {
            let event = match payload.event() {
                PageLoadEvent::Started => PageEvent::Started,
                PageLoadEvent::Finished => PageEvent::Finished,
            };
            let url = payload.url();
            match decide(is_shell_label(webview.label()), event, url) {
                Decision::Ignore => {}
                Decision::RememberHome => {
                    homes()
                        .lock()
                        .unwrap_or_else(|poisoned| poisoned.into_inner())
                        .insert(webview.label().to_string(), url.clone());
                }
                Decision::Recover(escape) => recover(webview, url, escape),
            }
        })
        .build()
}

#[cfg(test)]
mod nav_guard_tests {
    use super::*;

    fn external(url: &str) -> bool {
        is_external_web_url(&Url::parse(url).unwrap())
    }

    #[test]
    fn public_websites_are_external() {
        for url in [
            "https://example.com",
            "http://example.com/x?y=1#z",
            "https://www.nativenotify.com/docs",
            "https://sub.example.co.uk/a",
            "http://192.168.1.10:3000/",
            "https://[2001:db8::1]/",
            "https://EXAMPLE.COM./trailing-dot",
            // look-alikes of the app's own hosts are still public sites
            "https://localhost.example.com/",
            "https://evil-localhost.com/",
            "https://tauri.localhost.evil.com/",
            "https://notlocalhost/",
        ] {
            assert!(external(url), "{url} must count as a public website");
        }
    }

    #[test]
    fn the_apps_own_pages_are_never_external() {
        for url in [
            // macOS / Linux release origin
            "tauri://localhost/",
            "tauri://localhost/index.html",
            // Windows release origin (http or https scheme)
            "http://tauri.localhost/",
            "https://tauri.localhost/index.html",
            "http://ipc.localhost/",
            "http://asset.localhost/x.png",
            // dev servers
            "http://localhost:5173/",
            "http://127.0.0.1:1420/",
            "http://[::1]:8080/",
            "http://0.0.0.0:3000/",
            "http://LOCALHOST:3000/",
            "http://app.localhost/",
            // schemes that are not web pages
            "about:blank",
            "blob:tauri://localhost/abc-123",
            "data:text/html,hello",
            "aip://app.example/index.html",
            "chatoss-file:///src/a.ts",
            "asset://localhost/x",
        ] {
            assert!(!external(url), "{url} must NOT count as a public website — flagging it would send the app away from itself");
        }
    }

    #[test]
    fn a_dropped_file_is_an_escape_but_is_never_opened_in_a_browser() {
        let parse = |u: &str| Url::parse(u).unwrap();
        assert_eq!(escape_of(&parse("file:///Users/me/x.html")), Some(Escape::LocalFile));
        assert_eq!(escape_of(&parse("file:///")), Some(Escape::LocalFile));
        assert_eq!(escape_of(&parse("https://example.com/")), Some(Escape::PublicWebsite));
        for own in ["tauri://localhost/", "http://tauri.localhost/", "https://tauri.localhost/", "http://localhost:5173/", "about:blank", "blob:tauri://localhost/x", "data:text/html,x", "aip://app/index.html"] {
            assert_eq!(escape_of(&parse(own)), None, "{own} is the app's own page");
        }
    }

    #[test]
    fn the_hooks_policy_for_every_event() {
        let url = |u: &str| Url::parse(u).unwrap();
        let public = url("https://example.com/x");
        let file = url("file:///Users/me/x.html");
        let app = url("tauri://localhost/index.html");
        let dev = url("http://localhost:5173/");
        // a SHELL window's main frame that commits a page outside the app is brought back
        assert_eq!(decide(true, PageEvent::Started, &public), Decision::Recover(Escape::PublicWebsite));
        assert_eq!(decide(true, PageEvent::Started, &file), Decision::Recover(Escape::LocalFile));
        // …its own pages are left alone, and a FINISHED app page is remembered as home
        assert_eq!(decide(true, PageEvent::Started, &app), Decision::Ignore);
        assert_eq!(decide(true, PageEvent::Started, &dev), Decision::Ignore);
        assert_eq!(decide(true, PageEvent::Finished, &app), Decision::RememberHome);
        assert_eq!(decide(true, PageEvent::Finished, &dev), Decision::RememberHome);
        // an escape URL is NEVER remembered as home (the way home would be the website itself)
        assert_eq!(decide(true, PageEvent::Finished, &public), Decision::Ignore);
        assert_eq!(decide(true, PageEvent::Finished, &file), Decision::Ignore);
        // a window that is NOT a shell window (a `webview`-capability pop-out, an embedded child) is never touched
        for event in [PageEvent::Started, PageEvent::Finished] {
            for u in [&public, &file, &app] {
                assert_eq!(decide(false, event, u), Decision::Ignore, "non-shell window, {event:?} {u}");
            }
        }
    }

    #[test]
    fn logs_never_carry_the_path_or_query() {
        let line = describe(&Url::parse("https://accounts.example.com/oauth?code=SECRET&state=x#frag").unwrap());
        assert_eq!(line, "https://accounts.example.com");
        assert!(!line.contains("SECRET"));
        assert_eq!(describe(&Url::parse("file:///Users/me/x.html").unwrap()), "file:");
    }

    #[test]
    fn the_circuit_breaker_stops_a_loop() {
        let start = Instant::now();
        let mut history = Vec::new();
        assert!(allow_recovery(&mut history, start));
        assert!(allow_recovery(&mut history, start + Duration::from_secs(1)));
        assert!(allow_recovery(&mut history, start + Duration::from_secs(2)));
        assert!(!allow_recovery(&mut history, start + Duration::from_secs(3)), "a 4th hit inside 10s is refused");
        assert!(!allow_recovery(&mut history, start + Duration::from_secs(9)), "still inside the window");
        assert!(allow_recovery(&mut history, start + Duration::from_secs(13)), "the window slides — an old burst is forgotten");
    }
}
