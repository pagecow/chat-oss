// App windows: a .aip app running in its OWN floating, dock-free OS window.
//
// 🔴 WHAT AN APP WINDOW IS (and, just as importantly, what it is not).
//
// An app window is a normal ChatOSS SHELL window — the same full app the
// "New Window" (⌘⇧N) command opens — with two differences:
//   1. its Tauri label is `main-app-<n>` instead of `main-<n>`, and
//   2. every window whose label says so renders NO app dock (AppDock returns
//      null), so the app fills the whole window like a Terminal window on a Mac.
// The app itself still runs in the SAME `sandbox="allow-scripts"` iframe, driven
// by the SAME bridge, with the SAME declared capabilities it has inline. Moving
// an app into its own window grants it nothing — which is why `window` is a
// manifest declaration and NOT a capability. See docs/architecture.md.
//
// 🔴 WHY THE LABEL CARRIES THE MODE. The dock has to know, on its FIRST render,
// whether to render at all. Every other per-window fact (section, focused item,
// the app to open) is read ASYNCHRONOUSLY from window-state.json, which is fine
// for content but would make the dock flash in and out on every app-window
// launch. The label is available synchronously from the Tauri internals global
// (windowRole.windowLabel()) before the first paint, so it is the one channel
// that can gate chrome without a flash.
//
// 🔴 THE PREFIX MUST STAY UNDER `main-`. Two load-bearing things key on it:
//   • src-tauri/capabilities/default.capabilities.json grants ChatOSS's IPC to
//     the windows glob ["main", "main-*"] — a label outside that glob gets NO
//     IPC and the app bridge cannot work at all; and
//   • main.rs's is_shell_window_label() ("main" || starts_with("main-")) is what
//     puts a window in the quit-flush handshake and the window-close flush.
// `main-app-<n>` is inside both by construction, and cannot collide with the
// `main-<n>` labels open_shell_window mints (nothing parses the suffix as a
// number).

import { windowLabel } from './windowRole';

/** Label prefix for a floating .aip app window. Inside the `main-*` capability
 *  glob (so the shell keeps its IPC) and inside is_shell_window_label (so it
 *  still flushes on close/quit) — see the header. Mirrored in Rust by
 *  app_window.rs's APP_WINDOW_LABEL_PREFIX. */
export const APP_WINDOW_LABEL_PREFIX = 'main-app-';

/** Is `label` a floating .aip app window (as opposed to the main window, a
 *  ⌘⇧N shell, or an IPC-less child web view)? */
export const isAppWindowLabel = (label: string): boolean =>
    typeof label === 'string' && label.startsWith(APP_WINDOW_LABEL_PREFIX) && label.length > APP_WINDOW_LABEL_PREFIX.length;

/** Is THIS window a floating app window — i.e. must the host chrome (the bottom
 *  app dock) stay unrendered? Synchronous and stable for the window's lifetime,
 *  so it is safe to branch a component's whole render on it. Always false in the
 *  browser preview (no Tauri label ⇒ 'main'). */
export const isAppWindowChrome = (): boolean => isAppWindowLabel(windowLabel());
