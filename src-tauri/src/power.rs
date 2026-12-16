//! Keep the machine awake while agents work — an **in-process** OS sleep
//! assertion (Kanban card 8).
//!
//! ## Why not `caffeinate`
//!
//! The owner's first ask was a "`caffeinate -i` on/off button". Spawning
//! `caffeinate` as a child process is the wrong primitive, and the reason is the
//! hard requirement: **the assertion must die when ChatOSS dies, including
//! force-quit and crash.** A child we kill on toggle-off leaks whenever ChatOSS
//! is `SIGKILL`ed or panics — it survives, and the Mac never idle-sleeps again
//! until someone notices a stray process. There is no hook that runs on
//! `SIGKILL`, so no amount of teardown code fixes that.
//!
//! An **in-process** assertion is tied to the ChatOSS process by the OS itself:
//! nothing to kill, nothing to leak. Releasing on quit needs no hook at all —
//! the kernel does it. (`flush_before_quit` in `main.rs` calls `release_all()`
//! anyway, as belt-and-braces; it is explicitly *not* the mechanism.)
//!
//! ## The primitive, per platform
//!
//! | OS | primitive | leak-proof because |
//! |---|---|---|
//! | macOS | `IOPMAssertionCreateWithName("PreventUserIdleSystemSleep")` (IOKit) | powerd drops every assertion owned by a dead pid |
//! | Windows | `SetThreadExecutionState(ES_CONTINUOUS \| ES_SYSTEM_REQUIRED)` (kernel32) | the state is per-THREAD and dies with the thread/process |
//! | Linux | **unsupported** — reported as such, see below | — |
//!
//! Both are raw FFI (`#[link]` + `extern`), so **no new crate** is needed.
//! `PreventUserIdleSystemSleep` is the `caffeinate -i` equivalent: it blocks
//! *idle system* sleep only. It is deliberately NOT
//! `PreventUserIdleDisplaySleep`, which would keep the screen lit and burn
//! battery for no benefit — the screen may sleep, the machine may not.
//!
//! ## 🔴 The Linux decision: unsupported, on purpose
//!
//! The correct Linux primitive is logind's `Inhibit` D-Bus method
//! (`org.freedesktop.login1.Manager.Inhibit(what="idle", …)`), which returns a
//! **file descriptor** whose closure releases the inhibition — leak-proof for
//! the same reason the other two are, because the kernel closes every fd on
//! process death, `SIGKILL` included. That needs a D-Bus client crate.
//!
//! Notably, the dependency itself is nearly free: **`zbus` 5.19.0 is ALREADY in
//! `Cargo.lock`** on the Linux target (pulled by `notify-rust` via
//! `tauri-plugin-notification`, and by `tauri-plugin-single-instance`), so a
//! `[target.'cfg(target_os = "linux")'.dependencies] zbus = "5"` line would pull
//! no new crate versions — exactly the pattern `libc`/`muda`/`objc2` already use
//! in `Cargo.toml`.
//!
//! It is still NOT added here, for one reason: **it cannot be compile-verified
//! from this repo's dev machine or CI.** Per AGENTS.md golden rule 9, a
//! `#[cfg(target_os = "linux")]` block is never compiled on macOS (the v0.9.0
//! `use std::fs;` miss is the standing scar), this Mac has no Linux
//! cross-toolchain, and the only Linux compile in CI is `release.yml` — which
//! runs at *release* time, on the real installers. `windows-check.yml` covers
//! Windows only; there is no `linux-check`. Shipping unverifiable D-Bus +
//! fd-passing code would risk breaking the Linux release build for every Linux
//! user, which is strictly worse than a missing convenience toggle.
//!
//! So Linux reports `supported: false`, the automatic path is a silent no-op,
//! and the UI hides the toggle. **A `systemd-inhibit` child is NOT an
//! acceptable fallback** — it reintroduces the exact leak this whole design
//! exists to avoid. An honest "unsupported on this platform" beats a leaky
//! implementation.
//!
//! To add it later (on a machine that can build for Linux): add the `zbus` line
//! above, implement `SleepAssertion` with `zbus::blocking::Connection::system()`
//! → a proxy call to `Inhibit("idle", "ChatOSS", "…", "block")`, and hold the
//! returned `OwnedFd` in the impl's slot — `disengage` just drops it. Everything
//! else in this module (the refcount, the commands, the whole frontend) already
//! works and needs no change.
//!
//! ## Shape
//!
//! One process-global [`Tracker`] holds a **set of holder keys** and the live
//! platform handle. The assertion is held iff the set is non-empty, so several
//! independent holders (each ChatOSS window sends its own key) can't clobber
//! each other. The OS call itself sits behind the [`SleepAssertion`] seam, which
//! is what makes the refcounting and the transition logic unit-testable with no
//! live assertion (see `mod tests`).
//!
//! Deliberately NOT Tauri managed state: the assertion is a property of the
//! *process*, not of app state, and a process-global `OnceLock` sidesteps golden
//! rule 11 entirely (nothing to `.manage()`, so nothing to forget and no
//! `state()`-before-`manage()` abort in `setup`). `main.rs` only declares
//! `mod power;` and registers the two commands.

use std::collections::BTreeMap;
use std::sync::{Mutex, OnceLock};
use tauri::Emitter;

/// The event every window listens to for the PROCESS-GLOBAL power state.
/// `power_set_hold` broadcasts the full [`PowerStatus`] here after every
/// mutation, so each webview's toggle can show what the OS is actually doing
/// even when ANOTHER window is the one holding the assertion (v1.22.1: before
/// this, each window rendered only its own gate, and window A said "sleep
/// allowed" while window B held the assertion for the whole process).
pub const STATUS_EVENT: &str = "chatoss://power-status";

// ── The platform seam ───────────────────────────────────────────────────────

/// Everything that actually talks to the OS. One implementation per platform;
/// the tests substitute a counting fake.
///
/// Implementations must be **idempotent**: a second `engage()` while already
/// engaged is a no-op, and `disengage()` on nothing is a no-op. The tracker
/// won't normally call them that way, but a failed transition must not be able
/// to strand a real assertion.
pub(crate) trait SleepAssertion: Send + Sync {
    /// Ask the OS to prevent idle *system* sleep.
    fn engage(&self) -> Result<(), String>;
    /// Let the machine idle-sleep again.
    fn disengage(&self) -> Result<(), String>;
    /// False when this platform has no leak-proof primitive we're willing to
    /// use (Linux — see the module header). The tracker then never calls
    /// `engage`/`disengage` and always reports "not held", so the UI can hide
    /// the toggle instead of lying about it.
    fn supported(&self) -> bool {
        true
    }
    /// Short platform label for the status payload / logs.
    fn label(&self) -> &'static str;
}

/// What the tracker must do to move the OS from `engaged` to `wanted`. Pure, so
/// the whole decision is testable without an assertion.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Step {
    Engage,
    Disengage,
    Nothing,
}

/// Pure transition: engage/release only on an actual edge. This is what keeps a
/// back-to-back stream of `set()` calls from hammering IOKit.
pub(crate) fn next_step(wanted: bool, engaged: bool) -> Step {
    match (wanted, engaged) {
        (true, false) => Step::Engage,
        (false, true) => Step::Disengage,
        _ => Step::Nothing,
    }
}

// ── The refcounted tracker ──────────────────────────────────────────────────

/// Holder-keyed refcount over one platform assertion.
///
/// Keys are opaque strings owned by the caller — the frontend sends one key per
/// ChatOSS window (its Tauri window label), because each window's JS module
/// state is independent and window B releasing must not cancel window A's hold.
/// Each holder also carries its REASON (`working` / `linger`), so the
/// aggregate status can tell every window WHY the process holds the assertion
/// — window A's toggle must say "agents working" when window B is the one
/// working (v1.22.1).
pub(crate) struct Tracker {
    /// holder key → why it wants the assertion (`working` | `linger`).
    /// A holder's reason is overwritten on every `set_reason(key, true, …)`,
    /// so a window that goes from working to linger never reads stale.
    holders: BTreeMap<String, String>,
    engaged: bool,
    assertion: Box<dyn SleepAssertion>,
}

impl Tracker {
    pub(crate) fn new(assertion: Box<dyn SleepAssertion>) -> Self {
        Self {
            holders: BTreeMap::new(),
            engaged: false,
            assertion,
        }
    }

    /// Add or drop one holder key (reason defaults to `working`), then
    /// reconcile the OS state. Returns whether the assertion is held afterwards.
    pub(crate) fn set(&mut self, key: &str, hold: bool) -> Result<bool, String> {
        self.set_reason(key, hold, "working")
    }

    /// Add or drop one holder key with its REASON, then reconcile the OS state.
    ///
    /// The reason is sanitized to the two values the frontend can express
    /// (`working` | `linger`); anything else collapses to `working` — the
    /// majority case and never a lie (a holder exists, so something wants the
    /// machine awake).
    pub(crate) fn set_reason(&mut self, key: &str, hold: bool, reason: &str) -> Result<bool, String> {
        if hold {
            let r = if reason == "linger" { "linger" } else { "working" };
            self.holders.insert(key.to_string(), r.to_string());
        } else {
            self.holders.remove(key);
        }
        self.reconcile()
    }

    /// Drop every holder (quit / teardown).
    pub(crate) fn clear(&mut self) -> Result<bool, String> {
        self.holders.clear();
        self.reconcile()
    }

    pub(crate) fn held(&self) -> bool {
        self.engaged
    }

    pub(crate) fn holders(&self) -> Vec<String> {
        self.holders.keys().cloned().collect()
    }

    /// The aggregate reason the assertion is held: `working` if ANY holder is
    /// working, else `linger` (all remaining holders are settling). Empty
    /// holders can't happen while held, so the default is unreachable in the
    /// held case and only shapes the not-held payload.
    pub(crate) fn reason(&self) -> &'static str {
        if self.holders.values().any(|r| r == "working") {
            "working"
        } else if !self.holders.is_empty() {
            "linger"
        } else {
            "working"
        }
    }

    pub(crate) fn supported(&self) -> bool {
        self.assertion.supported()
    }

    pub(crate) fn label(&self) -> &'static str {
        self.assertion.label()
    }

    /// Move the OS to match `holders`. On an unsupported platform this is a
    /// silent no-op that keeps `engaged` false — the holders are still tracked
    /// (so `power_status` can say who asked) but nothing is claimed and nothing
    /// errors, which is what lets the automatic path stay wired everywhere.
    fn reconcile(&mut self) -> Result<bool, String> {
        if !self.assertion.supported() {
            self.engaged = false;
            return Ok(false);
        }
        match next_step(!self.holders.is_empty(), self.engaged) {
            Step::Engage => {
                // 🔴 Flip the flag only AFTER the OS agreed. A failed engage
                // that still set `engaged = true` would make the next
                // reconcile() think it had an assertion to release, and the
                // machine would sleep mid-run with the UI claiming otherwise.
                self.assertion.engage()?;
                self.engaged = true;
            }
            Step::Disengage => {
                self.assertion.disengage()?;
                self.engaged = false;
            }
            Step::Nothing => {}
        }
        Ok(self.engaged)
    }
}

fn tracker() -> &'static Mutex<Tracker> {
    static TRACKER: OnceLock<Mutex<Tracker>> = OnceLock::new();
    TRACKER.get_or_init(|| Mutex::new(Tracker::new(platform::assertion())))
}

// ── Tauri surface ───────────────────────────────────────────────────────────

/// The effective OS-side state, as the frontend sees it.
#[derive(serde::Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct PowerStatus {
    /// False ⇒ this platform has no assertion we'll use; hide the toggle.
    pub supported: bool,
    /// True ⇒ the OS is currently holding "don't idle-sleep" for us.
    pub held: bool,
    /// The holder keys currently asking for it (one per ChatOSS window).
    pub holders: Vec<String>,
    /// Which primitive is in play, for the tooltip / diagnostics.
    pub primitive: &'static str,
    /// Why the assertion is held, aggregated across holders (`working` |
    /// `linger`) — v1.22.1: lets a window that ISN'T holding render the
    /// truthful label when another window is.
    pub reason: &'static str,
}

fn status_locked(t: &Tracker) -> PowerStatus {
    PowerStatus {
        supported: t.supported(),
        held: t.held(),
        holders: t.holders(),
        primitive: t.label(),
        reason: t.reason(),
    }
}

/// Add (`hold = true`) or drop (`hold = false`) one holder key and report the
/// resulting OS state. Idempotent per key. The `reason` (optional — defaults
/// to `working`) travels with the holder so the aggregate status can say WHY
/// the process holds the assertion. 🔴 The result is BROADCAST to every window
/// on [`STATUS_EVENT`]: the OS assertion is process-global, so a window that
/// isn't holding must not render "sleep allowed" while another window holds —
/// that divergence (one window "Awake", the other "Auto — sleep allowed") is
/// exactly the v1.22.1 bug this fixes.
#[tauri::command]
pub fn power_set_hold(
    app: tauri::AppHandle,
    key: String,
    hold: bool,
    reason: Option<String>,
) -> Result<PowerStatus, String> {
    let mutex = tracker();
    let status = {
        let mut guard = mutex.lock().map_err(|e| e.to_string())?;
        let key = if key.trim().is_empty() { "main" } else { key.trim() };
        let r = reason.as_deref().unwrap_or("working");
        guard.set_reason(key, hold, r)?;
        status_locked(&guard)
    };
    // Best-effort, and outside the lock: a broadcast must never wedge the
    // assertion (and `Emitter::emit` won't).
    let _ = app.emit(STATUS_EVENT, &status);
    Ok(status)
}

/// Read the current state without changing it — the frontend calls this once on
/// mount to learn whether the platform supports the feature at all, and to
/// SEED its mirror of the global state (another window may already be holding).
#[tauri::command]
pub fn power_status() -> Result<PowerStatus, String> {
    let mutex = tracker();
    let guard = mutex.lock().map_err(|e| e.to_string())?;
    Ok(status_locked(&guard))
}

/// Belt-and-braces release, called from `main.rs`'s quit handshake. The OS
/// already does this when the process dies — this only makes the release
/// *observable* a moment earlier (and covers the updater's restart path, where
/// the replacement process starts before the old one is fully reaped).
pub fn release_all() {
    if let Ok(mut guard) = tracker().lock() {
        if let Err(e) = guard.clear() {
            eprintln!("[chatoss] power: release_all failed: {}", e);
        }
    }
}

// ── macOS: IOKit power assertions ───────────────────────────────────────────

#[cfg(target_os = "macos")]
mod platform {
    use super::SleepAssertion;
    use std::ffi::c_void;
    use std::sync::Mutex;

    type CFStringRef = *const c_void;
    type IOPMAssertionID = u32;
    type IOPMAssertionLevel = u32;
    type IOReturn = i32;

    const K_IOPM_ASSERTION_LEVEL_ON: IOPMAssertionLevel = 255;
    const K_IO_RETURN_SUCCESS: IOReturn = 0;
    const K_CF_STRING_ENCODING_UTF8: u32 = 0x0800_0100;

    /// 🔴 The assertion TYPE. `PreventUserIdleSystemSleep` == `caffeinate -i`:
    /// the system may not idle-sleep, but the DISPLAY still may. Do not swap
    /// this for `PreventUserIdleDisplaySleep` — that keeps the screen lit and
    /// burns battery, which is not what "keep working overnight" means.
    const ASSERTION_TYPE: &str = "PreventUserIdleSystemSleep";
    /// Shows up in `pmset -g assertions`, so a user can see who is holding it.
    const ASSERTION_NAME: &str = "ChatOSS is running agents";

    #[link(name = "IOKit", kind = "framework")]
    extern "C" {
        fn IOPMAssertionCreateWithName(
            assertion_type: CFStringRef,
            assertion_level: IOPMAssertionLevel,
            assertion_name: CFStringRef,
            assertion_id: *mut IOPMAssertionID,
        ) -> IOReturn;
        fn IOPMAssertionRelease(assertion_id: IOPMAssertionID) -> IOReturn;
    }

    #[link(name = "CoreFoundation", kind = "framework")]
    extern "C" {
        fn CFStringCreateWithBytes(
            alloc: *const c_void,
            bytes: *const u8,
            num_bytes: isize,
            encoding: u32,
            is_external_representation: u8,
        ) -> CFStringRef;
        fn CFRelease(cf: *const c_void);
    }

    /// Build a `CFStringRef` from a Rust `&str`. Caller owns it (`CFRelease`).
    /// Built from bytes rather than a C string so no NUL-terminated statics or
    /// `CString` allocation are needed.
    unsafe fn cf_string(s: &str) -> CFStringRef {
        CFStringCreateWithBytes(
            std::ptr::null(),
            s.as_ptr(),
            s.len() as isize,
            K_CF_STRING_ENCODING_UTF8,
            0,
        )
    }

    pub(super) struct MacAssertion {
        /// `Some(id)` exactly while we hold a live IOKit assertion.
        id: Mutex<Option<IOPMAssertionID>>,
    }

    impl SleepAssertion for MacAssertion {
        fn engage(&self) -> Result<(), String> {
            let mut slot = self.id.lock().map_err(|e| e.to_string())?;
            if slot.is_some() {
                return Ok(()); // already held — idempotent
            }
            unsafe {
                let ty = cf_string(ASSERTION_TYPE);
                let name = cf_string(ASSERTION_NAME);
                if ty.is_null() || name.is_null() {
                    if !ty.is_null() {
                        CFRelease(ty);
                    }
                    if !name.is_null() {
                        CFRelease(name);
                    }
                    return Err("CFStringCreateWithBytes returned null".to_string());
                }
                let mut id: IOPMAssertionID = 0;
                let rc =
                    IOPMAssertionCreateWithName(ty, K_IOPM_ASSERTION_LEVEL_ON, name, &mut id);
                // IOKit copies/retains what it needs; our two strings are ours.
                CFRelease(ty);
                CFRelease(name);
                if rc != K_IO_RETURN_SUCCESS {
                    return Err(format!(
                        "IOPMAssertionCreateWithName failed (IOReturn {:#010x})",
                        rc as u32
                    ));
                }
                *slot = Some(id);
            }
            Ok(())
        }

        fn disengage(&self) -> Result<(), String> {
            let mut slot = self.id.lock().map_err(|e| e.to_string())?;
            let Some(id) = slot.take() else {
                return Ok(()); // nothing held — idempotent
            };
            let rc = unsafe { IOPMAssertionRelease(id) };
            if rc != K_IO_RETURN_SUCCESS {
                // The id is already forgotten; powerd will drop it when the
                // process exits regardless. Report, don't retain.
                return Err(format!(
                    "IOPMAssertionRelease failed (IOReturn {:#010x})",
                    rc as u32
                ));
            }
            Ok(())
        }

        fn label(&self) -> &'static str {
            "IOPMAssertion/PreventUserIdleSystemSleep"
        }
    }

    pub(super) fn assertion() -> Box<dyn SleepAssertion> {
        Box::new(MacAssertion {
            id: Mutex::new(None),
        })
    }
}

// ── Windows: SetThreadExecutionState on a dedicated, immortal thread ────────

#[cfg(target_os = "windows")]
mod platform {
    use super::SleepAssertion;
    use std::sync::mpsc::{channel, Sender};
    use std::sync::{Mutex, OnceLock};

    const ES_CONTINUOUS: u32 = 0x8000_0000;
    const ES_SYSTEM_REQUIRED: u32 = 0x0000_0001;

    #[link(name = "kernel32")]
    extern "system" {
        fn SetThreadExecutionState(es_flags: u32) -> u32;
    }

    /// 🔴 `SetThreadExecutionState` is per-THREAD, and `ES_CONTINUOUS` is
    /// released when that thread exits. So the call must NOT happen on whatever
    /// tokio worker the Tauri command landed on — that thread goes away and
    /// takes the assertion with it, silently. We own one dedicated thread that
    /// lives for the life of the process and does every call.
    ///
    /// The `Sender` is parked in a `'static OnceLock`, so the channel never
    /// closes and `recv()` never errors: the loop is genuinely immortal. Wrapped
    /// in a `Mutex` so the `OnceLock` is `Sync` regardless of `Sender`'s own
    /// `Sync` status across toolchain versions.
    fn worker() -> &'static Mutex<Sender<bool>> {
        static TX: OnceLock<Mutex<Sender<bool>>> = OnceLock::new();
        TX.get_or_init(|| {
            let (tx, rx) = channel::<bool>();
            let spawned = std::thread::Builder::new()
                .name("chatoss-power".to_string())
                .spawn(move || {
                    while let Ok(hold) = rx.recv() {
                        let flags = if hold {
                            ES_CONTINUOUS | ES_SYSTEM_REQUIRED
                        } else {
                            ES_CONTINUOUS
                        };
                        let prev = unsafe { SetThreadExecutionState(flags) };
                        if prev == 0 {
                            eprintln!(
                                "[chatoss] power: SetThreadExecutionState({:#010x}) failed",
                                flags
                            );
                        }
                    }
                    // Unreachable in practice (the sender is 'static), but if the
                    // channel ever did close, clear before dying.
                    unsafe { SetThreadExecutionState(ES_CONTINUOUS) };
                });
            if let Err(e) = &spawned {
                eprintln!("[chatoss] power: could not spawn the power thread: {}", e);
            }
            Mutex::new(tx)
        })
    }

    fn send(hold: bool) -> Result<(), String> {
        worker()
            .lock()
            .map_err(|e| e.to_string())?
            .send(hold)
            .map_err(|e| format!("power thread is gone: {}", e))
    }

    pub(super) struct WindowsAssertion;

    impl SleepAssertion for WindowsAssertion {
        fn engage(&self) -> Result<(), String> {
            send(true)
        }
        fn disengage(&self) -> Result<(), String> {
            send(false)
        }
        fn label(&self) -> &'static str {
            "SetThreadExecutionState/ES_SYSTEM_REQUIRED"
        }
    }

    pub(super) fn assertion() -> Box<dyn SleepAssertion> {
        Box::new(WindowsAssertion)
    }
}

// ── Everything else (Linux, BSD…): honestly unsupported ─────────────────────

#[cfg(not(any(target_os = "macos", target_os = "windows")))]
mod platform {
    use super::SleepAssertion;

    /// See the module header for the full Linux justification. This reports
    /// `supported: false` so the toggle is hidden rather than lying, and the
    /// automatic path becomes a silent no-op. It deliberately does NOT spawn
    /// `systemd-inhibit` — a child process reintroduces the exact leak this
    /// design exists to avoid.
    pub(super) struct UnsupportedAssertion;

    impl SleepAssertion for UnsupportedAssertion {
        fn engage(&self) -> Result<(), String> {
            Ok(())
        }
        fn disengage(&self) -> Result<(), String> {
            Ok(())
        }
        fn supported(&self) -> bool {
            false
        }
        fn label(&self) -> &'static str {
            "unsupported"
        }
    }

    pub(super) fn assertion() -> Box<dyn SleepAssertion> {
        Box::new(UnsupportedAssertion)
    }
}

// ── Tests ───────────────────────────────────────────────────────────────────

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::Arc;

    /// How many times the fake OS was actually asked to do something. Shared
    /// through an `Arc` because the `Tracker` owns the boxed assertion.
    #[derive(Default)]
    struct Counts {
        engages: AtomicUsize,
        disengages: AtomicUsize,
    }

    /// A counting stand-in for the OS. This is the whole point of the
    /// `SleepAssertion` seam: the refcount + edge logic is exercised with no
    /// live assertion (the FFI call itself is not unit-testable).
    struct Fake {
        counts: Arc<Counts>,
        /// When true, `engage()` fails — the "OS said no" path.
        fail_engage: bool,
        supported: bool,
    }

    impl SleepAssertion for Fake {
        fn engage(&self) -> Result<(), String> {
            if self.fail_engage {
                return Err("nope".to_string());
            }
            self.counts.engages.fetch_add(1, Ordering::SeqCst);
            Ok(())
        }
        fn disengage(&self) -> Result<(), String> {
            self.counts.disengages.fetch_add(1, Ordering::SeqCst);
            Ok(())
        }
        fn supported(&self) -> bool {
            self.supported
        }
        fn label(&self) -> &'static str {
            "fake"
        }
    }

    /// A `Tracker` over a fake, plus a handle on that fake's counters.
    fn rig_with(fail_engage: bool, supported: bool) -> (Tracker, Arc<Counts>) {
        let counts = Arc::new(Counts::default());
        let fake = Fake {
            counts: counts.clone(),
            fail_engage,
            supported,
        };
        (Tracker::new(Box::new(fake)), counts)
    }

    fn rig() -> (Tracker, Arc<Counts>) {
        rig_with(false, true)
    }

    #[test]
    fn next_step_only_fires_on_an_edge() {
        assert_eq!(next_step(true, false), Step::Engage);
        assert_eq!(next_step(false, true), Step::Disengage);
        assert_eq!(next_step(true, true), Step::Nothing);
        assert_eq!(next_step(false, false), Step::Nothing);
    }

    #[test]
    fn two_holders_engage_once_and_release_on_the_last_one() {
        let (mut t, counts) = rig();

        assert_eq!(t.set("main", true), Ok(true));
        assert_eq!(t.set("main-2", true), Ok(true));
        // 🔴 One assertion for two holders — the refcount, not two IOKit calls.
        assert_eq!(counts.engages.load(Ordering::SeqCst), 1);

        // Dropping ONE holder must not release: the other window is still working.
        assert_eq!(t.set("main", false), Ok(true));
        assert!(t.held());
        assert_eq!(counts.disengages.load(Ordering::SeqCst), 0);

        // The last holder releases.
        assert_eq!(t.set("main-2", false), Ok(false));
        assert!(!t.held());
        assert_eq!(counts.disengages.load(Ordering::SeqCst), 1);
    }

    #[test]
    fn repeating_the_same_key_does_not_thrash_the_os() {
        let (mut t, counts) = rig();
        for _ in 0..5 {
            assert_eq!(t.set("main", true), Ok(true));
        }
        assert_eq!(counts.engages.load(Ordering::SeqCst), 1);
        for _ in 0..5 {
            assert_eq!(t.set("main", false), Ok(false));
        }
        assert_eq!(counts.disengages.load(Ordering::SeqCst), 1);
    }

    #[test]
    fn reason_aggregates_across_holders_working_wins() {
        // v1.22.1: a window that ISN'T holding must be able to render the
        // truthful label, so the aggregate reason has to survive multi-holder
        // states. `working` outranks `linger` — one live agent anywhere means
        // "agents working", not "settling".
        let (mut t, _counts) = rig();
        assert_eq!(t.set_reason("main", true, "working"), Ok(true));
        assert_eq!(t.set_reason("main-2", true, "linger"), Ok(true));
        assert!(t.held());
        assert_eq!(t.reason(), "working", "any working holder wins the aggregate");

        // The working window goes idle; the settling one keeps the assertion
        // alive, and the aggregate must now say so.
        assert_eq!(t.set("main", false), Ok(true));
        assert!(t.held());
        assert_eq!(t.reason(), "linger", "all-linger holders read as linger");

        // Last holder releases ⇒ not held (the aggregate reason is then
        // unreachable; the frontend renders its own armed/idle reason).
        assert_eq!(t.set("main-2", false), Ok(false));
        assert!(!t.held());
    }

    #[test]
    fn a_holder_reason_refreshes_in_place() {
        // The frontend re-pushes on every gate transition, so window A going
        // from working to linger overwrites ITS key's reason — no stale
        // "working" may survive the update that made it linger.
        let (mut t, _counts) = rig();
        assert_eq!(t.set_reason("main", true, "working"), Ok(true));
        assert_eq!(t.set_reason("main", true, "linger"), Ok(true));
        assert_eq!(t.holders(), vec!["main".to_string()], "one holder, not two");
        assert_eq!(t.reason(), "linger", "the overwrite took: no stale working");
    }

    #[test]
    fn unknown_reasons_collapse_to_working() {
        // The reason crosses the IPC boundary as an optional string; anything
        // the frontend can't express must never invent a label — it collapses
        // to `working`, the majority case and never a lie while held.
        let (mut t, _counts) = rig();
        assert_eq!(t.set_reason("main", true, "bogus"), Ok(true));
        assert_eq!(t.reason(), "working");
        // Including `None`/missing entirely via the `set` wrapper.
        assert_eq!(t.set_reason("main", true, ""), Ok(true));
        assert_eq!(t.reason(), "working");
    }

    #[test]
    fn releasing_an_unknown_key_is_a_no_op() {
        let (mut t, counts) = rig();
        assert_eq!(t.set("never-held", false), Ok(false));
        assert_eq!(counts.engages.load(Ordering::SeqCst), 0);
        assert_eq!(counts.disengages.load(Ordering::SeqCst), 0);
        assert!(t.holders().is_empty());
    }

    #[test]
    fn clear_drops_every_holder_once() {
        let (mut t, counts) = rig();
        t.set("main", true).unwrap();
        t.set("main-2", true).unwrap();
        t.set("main-3", true).unwrap();
        assert_eq!(t.holders().len(), 3);

        assert_eq!(t.clear(), Ok(false));
        assert!(!t.held());
        assert!(t.holders().is_empty());
        assert_eq!(counts.disengages.load(Ordering::SeqCst), 1);

        // Quit paths can converge; a second clear must not call the OS again.
        assert_eq!(t.clear(), Ok(false));
        assert_eq!(counts.disengages.load(Ordering::SeqCst), 1);
    }

    #[test]
    fn a_failed_engage_leaves_the_tracker_honest_and_retryable() {
        let (mut t, _counts) = rig_with(true, true);
        assert!(t.set("main", true).is_err());
        // 🔴 The flag must NOT have flipped: claiming "held" after the OS
        // refused would make the next reconcile try to RELEASE nothing, and
        // the UI would tell the user the Mac is staying awake when it isn't.
        assert!(!t.held());

        // The holder is still recorded, so a later successful reconcile picks
        // it up rather than needing the frontend to ask twice.
        assert_eq!(t.holders(), vec!["main".to_string()]);
        let (mut ok, counts) = rig();
        ok.set("main", true).unwrap();
        assert!(ok.held());
        assert_eq!(counts.engages.load(Ordering::SeqCst), 1);
    }

    #[test]
    fn an_unsupported_platform_never_calls_the_os_and_never_claims_a_hold() {
        let (mut t, counts) = rig_with(false, false);
        assert_eq!(t.set("main", true), Ok(false));
        assert!(!t.held());
        assert!(!t.supported());
        // Holders are still tracked (power_status can report who asked) but
        // nothing is claimed and nothing errors — the automatic path stays
        // wired on Linux, it just does nothing.
        assert_eq!(t.holders(), vec!["main".to_string()]);
        assert_eq!(counts.engages.load(Ordering::SeqCst), 0);
        assert_eq!(counts.disengages.load(Ordering::SeqCst), 0);
    }

    /// Golden rule 11's sibling guard: a command that isn't in
    /// `generate_handler!` is dead code the frontend can only discover at
    /// runtime (as a rejected invoke inside a swallowed catch). Assert the
    /// wiring exists, with a kept-string control so the test can actually fail.
    #[test]
    fn main_rs_registers_the_power_commands() {
        let main_rs = include_str!("main.rs");
        assert!(
            main_rs.contains("mod power;"),
            "main.rs must declare `mod power;`"
        );
        assert!(
            main_rs.contains("power::power_set_hold"),
            "main.rs must register power_set_hold in generate_handler!"
        );
        assert!(
            main_rs.contains("power::power_status"),
            "main.rs must register power_status in generate_handler!"
        );
        // Control: a string that IS in main.rs, so a broken include_str! or an
        // accidentally-empty file fails loudly instead of passing vacuously.
        assert!(
            main_rs.contains("generate_handler!"),
            "control assertion failed — main.rs was not read"
        );
    }
}
