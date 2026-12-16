//! macOS Dock-icon right-click menu → "New Window".
//!
//! macOS asks the running app for its Dock menu by sending `applicationDockMenu:`
//! to the `NSApplicationDelegate`. There is **no** framework path to this in our
//! stack (verified against the vendored sources, 2026):
//!   * Tauri 2.11.5 has only `set_dock_visibility` — no set-dock-menu, and it seals
//!     the `NSMenu` behind a `pub(crate)` `inner()` (`tauri/src/menu/menu.rs`).
//!   * muda 0.19.3 has `init_for_nsapp` (menubar), `set_as_windows_menu_for_nsapp`,
//!     and `set_as_help_menu_for_nsapp` — but nothing for the Dock.
//!   * tao 0.35.3 owns the `NSApplicationDelegate` (`TaoAppDelegateParent`) and does
//!     NOT implement `applicationDockMenu:`.
//!
//! So we install it by hand: build the menu with **muda** (so a click flows through
//! muda's process-global `fireMenuItemAction:` → Tauri's single `MenuEvent` handler
//! → our existing `on_menu_event`, keyed by item id — see the `"new_window"` arm in
//! main.rs), and add the `applicationDockMenu:` method to tao's live delegate class
//! with objc2's runtime, returning that menu's `NSMenu`.
//!
//! Because the menu's one item id is `"new_window"` — the SAME id the File-menu
//! item uses — the Dock click reuses the exact `open_main_window` path with zero
//! extra dispatch wiring.
//!
//! 🔴 Verification: this is code-walk verified against the vendored objc2 0.6.4 /
//! objc2-app-kit 0.3.2 / muda 0.19.3 / tao 0.35.3 sources and `cargo check`; a real
//! Dock right-click cannot be exercised in the build/CI environment, so the runtime
//! behavior should be confirmed manually once on a packaged build.

use std::ffi::c_void;
use std::sync::atomic::{AtomicPtr, Ordering};

use muda::{ContextMenu, Menu, MenuItem};
use objc2::ffi::{class_addMethod, object_getClass};
use objc2::rc::Retained;
use objc2::runtime::{AnyClass, AnyObject, Imp, Sel};
use objc2::{sel, MainThreadMarker};
use objc2_app_kit::NSApplication;

// The Dock menu's `NSMenu` pointer, published once at install and read by the
// `applicationDockMenu:` IMP (both on the main thread). The muda `Menu` that owns
// this `NSMenu` (and its item's target/action + id mapping) is leaked so it lives
// for the whole process — a Dock menu is a one-time, app-lifetime object.
static DOCK_MENU: AtomicPtr<c_void> = AtomicPtr::new(std::ptr::null_mut());

// `applicationDockMenu:` — Cocoa calls this on the app delegate to build the Dock
// right-click menu. We hand back the muda `NSMenu`; its item carries muda's
// `fireMenuItemAction:`, so selecting it fires the global `MenuEvent` that Tauri
// routes into `on_menu_event`. Encoding "@@:@": returns id; args (self, _cmd,
// NSApplication* sender).
extern "C" fn application_dock_menu(
    _this: *mut AnyObject,
    _cmd: Sel,
    _sender: *mut AnyObject,
) -> *mut c_void {
    DOCK_MENU.load(Ordering::Acquire)
}

/// Build the Dock menu and attach `applicationDockMenu:` to tao's delegate class.
/// Call once during `setup` (main thread, after the app menu is built). Best-effort:
/// every failure path logs and returns without panicking, so a runtime quirk can
/// never take down launch — worst case the Dock simply has no custom menu.
pub fn install_dock_menu() {
    let Some(mtm) = MainThreadMarker::new() else {
        eprintln!("[chatoss] dock menu: not on the main thread; skipping");
        return;
    };

    // Build with muda so the item routes through Tauri's `on_menu_event`.
    let menu = Menu::new();
    let new_window = MenuItem::with_id("new_window", "New Window", true, None);
    if let Err(e) = menu.append(&new_window) {
        eprintln!("[chatoss] dock menu: could not build menu: {e}");
        return;
    }
    // Publish the NSMenu pointer, then leak the muda wrappers so the NSMenu, its
    // NSMenuItem (target = itself, action = fireMenuItemAction:), and muda's id
    // mapping all outlive this call.
    DOCK_MENU.store(menu.ns_menu().cast(), Ordering::Release);
    std::mem::forget(menu);
    std::mem::forget(new_window);

    // Add applicationDockMenu: to tao's live delegate class. Getting the class off
    // the actual delegate instance (rather than by name) keeps this robust if tao
    // renames the class.
    let app = NSApplication::sharedApplication(mtm);
    let Some(delegate) = app.delegate() else {
        eprintln!("[chatoss] dock menu: no app delegate yet; skipping");
        return;
    };
    let delegate_ptr: *const AnyObject = Retained::as_ptr(&delegate).cast();
    let class = unsafe { object_getClass(delegate_ptr) } as *mut AnyClass;
    if class.is_null() {
        eprintln!("[chatoss] dock menu: delegate class unavailable; skipping");
        return;
    }

    // The typed IMP → the opaque `Imp` (`unsafe extern "C-unwind" fn()`) that
    // class_addMethod takes. Same-size fn-pointer transmute; the fn never unwinds.
    let imp: Imp = unsafe {
        std::mem::transmute::<
            extern "C" fn(*mut AnyObject, Sel, *mut AnyObject) -> *mut c_void,
            Imp,
        >(application_dock_menu)
    };
    let added = unsafe { class_addMethod(class, sel!(applicationDockMenu:), imp, c"@@:@".as_ptr()) };
    if !added.as_bool() {
        // NO only if the class already responds to the selector — harmless (ours or
        // a future tao/Tauri implementation is in place).
        eprintln!("[chatoss] dock menu: applicationDockMenu: was already present");
    }
}
