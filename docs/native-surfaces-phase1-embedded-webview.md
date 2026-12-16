# Phase 1 — Embedded web views (the flagship)

**Status:** in progress. Owner approved proceeding (2026-07-22).
**Companion to:** [`native-surfaces-roadmap.md`](./native-surfaces-roadmap.md), [`…-phase0-trust-model.md`](./native-surfaces-phase0-trust-model.md).

## Goal

Let an app render **real websites inside its own layout** — not the pop-out OS window `webview.open` already gives, but web views mounted at a pixel rectangle *within the app*, so a browser app (PageCOW) can present them as **in-app tabs with its own chrome (tab strip, URL bar, back/forward)**.

**Division of responsibility (owner's framing):** ChatOSS is the OS; it provides a **bare positioned web surface** and a navigation-event stream. The **app builds the browser UI** (tabs, URL bar, controls) in its own DOM and drives the surface via the bridge. ChatOSS itself grows no browser chrome.

## Mechanism

- **Tauri `unstable` multi-webview** (`Window::add_child`): the main ChatOSS window hosts child `Webview`s positioned in physical pixels. Enabling it = `tauri = { features = ["unstable"] }` (app-wide; the roadmap accepted this risk).
- **Security reuse (verbatim):** the child webview's navigation is locked to the manifest `webviewAllowlist` via the same Rust `on_navigation` firewall as pop-out `webview`. Same capability (`webview`), same allowlist, same boundary — app JS can't widen it. The child gets a fresh label absent from every capabilities file → **no Tauri IPC** (a plain browser view).

## API (extends the existing `webview` capability — no new manifest field)

An app already declaring `"webview"` + `"webviewAllowlist"` gains:

| Method | Purpose |
|---|---|
| `webview.embed({ url, rect })` → `{ id }` | Mount a web view at `rect` (the app's **iframe-local CSS px**: `{x,y,width,height}`). |
| `webview.setBounds({ id, rect })` | Reposition/resize (call on scroll/resize to keep it glued). |
| `webview.navigate({ id, url })` | Load a URL (allowlist-checked). |
| `webview.goBack/goForward/reload({ id })` | History controls for the app's URL bar. |
| `webview.close({ id })` | Close (works for embedded children **and** pop-out windows). |
| `webview.on(id, cb)` | Stream `{ type: 'navigation'\|'title'\|'loading', url?, title?, loading? }` so the app renders its tab title + URL bar + spinner. |

**Coordinate translation (the hard part):** the app passes a rect in **its own sandboxed-iframe viewport** coordinates. The app can't know where its iframe sits in the OS window (cross-origin sandbox), so **the host bridge translates**: window physical px = (app-iframe on-screen offset + rect) × devicePixelRatio. The runtime hands the bridge a resolver for the app iframe's current on-screen rect.

## Known WKWebView risks (from the roadmap — expect hardware iteration)

- The native child webview **does not clip to the DOM** — it floats *above* app chrome, can't have rounded corners, and nothing (menus, modals) can overlay it. PageCOW must reserve a clear rectangle for it.
- It must be **re-positioned every time** its container scrolls/resizes (ResizeObserver + scroll listener → `setBounds`).
- **WKWebView positions differently than Chrome**, so the Vite/browser preview cannot validate any of this — every increment needs the packaged app on real hardware.

## Increments (each: build → install → owner tests on hardware)

1. **Unstable probe** ⟵ *first.* Enable `unstable`; add a Rust `embed_webview` (`add_child` + firewall) + `webview.embed`/`close`. Mount a view at a **fixed** rect loading an allowlisted site, triggered from the self-test app. **Goal: confirm a real web view renders *inside* the ChatOSS window on this Mac.** If `unstable` multi-webview doesn't work here, we learn it now — before building the rest.
2. **App-controlled positioning:** coordinate translation (iframe-local → window px) + `setBounds`, glued via ResizeObserver/scroll so it tracks a container `<div>` the app owns.
3. **Navigation stream + controls:** `webview.on` events (url/title/loading) + `navigate`/`goBack`/`goForward`/`reload` for the app's URL bar.
4. **Rebuild PageCOW** as real in-app tabs (tab strip + URL bar + nav), each tab an embedded view — the end-to-end proof.

## Non-goals (deferred)

Multiple app windows (Phase 4), background/hidden webviews (Phase 3). This is foreground, in-window, app-driven only.
