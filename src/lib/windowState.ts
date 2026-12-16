// Window-state snapshot + restore (Phase 4 — reopen windows after update).
//
// See src-tauri/src/main.rs (save_window_state / read_window_state /
// clear_window_state / open_shell_window) for the Rust side and the design in
// docs/native-surfaces-phase4-multiwindow-sidecars.md.
//
// The in-app updater restarts the whole process; on relaunch Tauri recreates
// ONLY the config "main" window, so every extra shell (main-2, …) the user had
// open is gone. This module makes an update feel like a continuation:
//   • captureWindowState() — called by EACH window in the existing
//     `app-will-quit` flush handshake (App.tsx). Queries this window's geometry
//     + active section + monitor and merges it into the shared app-data file.
//   • restoreWindowsIfNeeded() — called ONCE on leader launch (App.tsx). Reads
//     the saved records and, for each beyond the first, opens a shell window,
//     moves it to its saved screen/position, and the new window reads its OWN
//     section + focused item from the durable file on boot. The FIRST window
//     (this one, the leader) just re-applies its own saved position/section/focus.
//   • clear after a delay so a later normal launch doesn't reopen closed windows.
//
// Each record also carries the window's FOCUSED item (Chat active conversation,
// Code open project, Kanban active chat) so a window returns to the exact
// conversation/project it was on — not the most-recent one another window
// touched. App.tsx suppresses the shared SECTION_KEY write-back until each
// window's restore resolves, so a booting window can't stomp the shared key
// (and other windows' restores) with the stale last-window value.
//
// Screen safety: a window saved on a display that's gone at restore time (e.g.
// an unplugged external monitor) falls back to the primary monitor with a small
// cascade offset, so a window NEVER opens off-screen.

import { invoke } from '@tauri-apps/api/core';
import { hasDesktopBridge } from './desktop';
import { hasValidGeometry } from './windowGeometry';
import { isAppWindowLabel } from './appWindowMode';
import type { WebviewRestart, WindowRun } from './webviewRestart';


export interface WindowStateRecord {
    label: string;
    section: string;
    monitor: string | null;
    x: number;
    y: number;
    width: number;
    height: number;
    maximized: boolean;
    // The FOCUSED item this window was showing, so it restores to the exact
    // conversation/project it was on (not the most-recent one another window
    // touched): Chat → active conversation id, Code → open project path,
    // Kanban → active chat id. Null for sections with no focusable item.
    focusId?: string | null;
    // The Code/Create open project path, saved alongside focusId so a Code window
    // restores its project as well as its conversation.
    projectRoot?: string | null;
    // The installed .aip app in front when this window was showing an external
    // app (null for built-in sections). Saved at quit so a window restores its
    // external app too, and primed by openWindowInSection so a fresh "Open in New
    // Window" window boots straight into the .aip app.
    externalAppId?: string | null;
    // The Code|Create|Remix view this window was showing inside the Code
    // section, tracked per-window (not the shared localStorage key) so each
    // window restores its own view. Null for non-Code sections / older snapshots.
    // `viewMode` is the current string ('code' | 'create' | 'remix'); the legacy
    // `createMode` boolean is still written (and read as a fallback) so snapshots
    // from before the Remix tab still restore correctly.
    createMode?: boolean | null;
    viewMode?: string | null;
}

// The AUTHORITATIVE window label, read from the async Tauri window API.
//
// 🔴 Do NOT use windowRole's windowLabel() here. That reads the SYNC
// `__TAURI_INTERNALS__.metadata.currentWindow.label` global and falls back to
// 'main' when it isn't populated — which is exactly what happens in a
// FRESHLY-CREATED window during early boot. Every reopened extra window
// therefore reported itself as 'main', hit the leader early-return below, and
// skipped its own restore entirely: the leader restored (Kanban) while both
// extras kept the stale shared section key (Chat, twice). getCurrentWindow()
// resolves the real label ('main-2', 'main-3', …) so extras restore correctly.
async function resolveWindowLabel(): Promise<string> {
    try {
        const { getCurrentWindow } = await import('@tauri-apps/api/window');
        const label = getCurrentWindow().label;
        return typeof label === 'string' && label.length > 0 ? label : 'main';
    } catch {
        return 'main';
    }
}

// True iff THIS window is the leader, decided on the authoritative async label.
// The sync isLeaderWindow() can misreport a freshly-created extra window as the
// leader during early boot (see resolveWindowLabel), which would make an extra
// window run the leader's reopen path and skip its own section restore.
export async function isLeaderWindowAsync(): Promise<boolean> {
    return (await resolveWindowLabel()) === 'main';
}

// ── Proactive context push (per-window, on every change) ───────────────────

// Push this window's section + focused item + open project to Rust NOW — not at
// quit time. Rust stores it in a process-wide buffer keyed by label; when a
// quit lands, Rust reads each window's geometry DIRECTLY from the WebviewWindow
// handle (no frontend IPC) and merges it with this pushed context. This is the
// fix for the capture race: 3 windows × 6 async IPCs each couldn't finish inside
// the 1.5s quit deadline, so only 1 of 3 records ever made it to the file.
// No-op off-desktop (browser preview). Best-effort: a failure is retried on the
// next change and can't affect the quit handshake.
export async function setWindowContext(
    section: string,
    focusId: string | null,
    projectRoot: string | null,
    externalAppId: string | null = null,
    createMode: boolean | null = null,
    viewMode: string | null = null,
): Promise<void> {
    if (!hasDesktopBridge()) return;
    try {
        await invoke('set_window_context', {
            context: {
                section,
                focusId: focusId ?? null,
                projectRoot: projectRoot ?? null,
                externalAppId: externalAppId ?? null,
                createMode: createMode ?? null,
                viewMode: viewMode ?? null,
            },
        });
    } catch {
        // Best-effort — retried on the next change. Don't throw; callers run this
        // fire-and-forget.
    }
}

// ── Surviving a web-view restart (reload ≠ relaunch) ────────────────────────
//
// 🔴 On macOS the OS can kill a window's web content process (memory pressure, a
// crash) and Tauri then reloads the page. That is NOT a relaunch: the durable
// window-state file above is long cleared, so a bare reload used to boot as a
// brand-new launch — the section from the one localStorage key EVERY window shares
// (the last writer's, i.e. another window's), and the active chat as the newest
// across ALL projects. A user running agents in a Code window with Kanban open
// beside it came back to a different project, or to Kanban. The fix is that Rust
// still has this window's last-pushed context in process memory (the same buffer
// the quit save reads), so the reloaded page reads it back FIRST.
// See src-tauri/src/webview_restart.rs for the whole story.

/** THIS window's section + chat + project as it last reported them, or null on a first
 *  launch (nothing pushed yet) / off-desktop. Fresher than the durable file by
 *  construction — the file is written at quit, from a previous process. */
export async function readLiveWindowContext(): Promise<RestoredFocus | null> {
    if (!hasDesktopBridge()) return null;
    try {
        const context = await invoke<{
            section?: string | null;
            focusId?: string | null;
            projectRoot?: string | null;
            externalAppId?: string | null;
            createMode?: boolean | null;
            viewMode?: string | null;
        } | null>('read_window_context');
        if (!context || typeof context.section !== 'string' || context.section.length === 0) return null;
        return {
            section: context.section,
            focusId: context.focusId ?? null,
            projectRoot: context.projectRoot ?? null,
            externalAppId: context.externalAppId ?? null,
            createMode: context.createMode ?? null,
            viewMode: context.viewMode ?? null,
        };
    } catch {
        return null;
    }
}

/** Tell Rust which chats this window has running or parked, so a web-view restart can
 *  say what it interrupted. Fire-and-forget; best-effort. */
export async function setWindowRuns(runs: WindowRun[]): Promise<void> {
    if (!hasDesktopBridge()) return;
    try {
        await invoke('set_window_runs', { runs });
    } catch {
        // Best-effort — re-reported on the next change.
    }
}

/** Was this boot the product of the web view restarting? Rust hands the record over
 *  exactly once; null on a normal launch, a quit-and-relaunch, or a plain reload. */
export async function takeWebviewRestart(): Promise<WebviewRestart | null> {
    if (!hasDesktopBridge()) return null;
    try {
        return (await invoke<WebviewRestart | null>('take_webview_restart')) ?? null;
    } catch {
        return null;
    }
}

// ── "Open in New Window" (dock right-click) ─────────────────────────────────

// Open a NEW full ChatOSS shell window pre-switched to `section` (a built-in
// app) or `externalAppId` (an installed .aip app). Backed by the Rust
// `open_shell_window` command, which mints a fresh shell label (main-2, …) and
// primes the durable window-state file with a record for that label carrying
// the requested section — so the booting webview's consumeRestoredSection()
// reads it on boot and lands on the right app, instead of the stale shared
// section key. No-op off-desktop (browser preview has no multi-window).
//
// `section` is the built-in section to show. When opening an external .aip app
// instead, pass the section it would hide behind (e.g. 'chat') PLUS
// `externalAppId`; the frontend restore opens the external app on top of that
// section. Returns the new window's label, or null off-desktop / on failure.
export async function openWindowInSection(
    section: string,
    externalAppId?: string | null,
): Promise<string | null> {
    if (!hasDesktopBridge()) return null;
    try {
        const label = await invoke<string>('open_shell_window', {
            savedLabel: null,
            section,
            externalAppId: externalAppId ?? null,
        });
        // Focus the new window so it comes to the front (matches the "New Window"
        // menu behavior, which builds the window focused). Best-effort.
        try {
            const { WebviewWindow } = await import('@tauri-apps/api/webviewWindow');
            const win = await WebviewWindow.getByLabel(label);
            if (win) await win.setFocus();
        } catch {
            /* focus is best-effort */
        }
        return label;
    } catch {
        return null;
    }
}

// ── Floating .aip app windows ───────────────────────────────────────────────

// Open (or focus) an installed .aip app in its OWN floating, dock-free window,
// when its manifest declares `"window": { "floating": true, … }`. Backed by the
// Rust `open_app_window` command (src-tauri/src/app_window.rs), which mints a
// `main-app-N` label, re-derives the whole window spec from the INSTALLED
// manifest in SQLite (never from an argument, so app JS cannot ask for a window
// or pick its geometry), applies the geometry the user last left it at, and
// primes the durable window record so the new window boots straight into the
// app. `section` is the built-in section the app's overlay sits on top of — the
// same backdrop openWindowInSection takes; it is never visible.
//
// Returns the new window's label, or null off-desktop / when the app did not
// declare a floating window — in which case the caller opens it INLINE, exactly
// as before. See src/lib/appWindowMode.ts for what an app window is (and what
// it deliberately is not).
export async function openAppWindow(appId: string, section: string): Promise<string | null> {
    if (!hasDesktopBridge()) return null;
    try {
        const label = await invoke<string>('open_app_window', { appId, section });
        try {
            const { WebviewWindow } = await import('@tauri-apps/api/webviewWindow');
            const win = await WebviewWindow.getByLabel(label);
            if (win) await win.setFocus();
        } catch {
            /* focus is best-effort (Rust already focuses an existing window) */
        }
        return label;
    } catch (err) {
        // A refusal is expected and non-fatal: the app may not declare a window
        // (or may declare an invalid one), and the caller falls back to inline.
        console.warn('[chatoss] open_app_window refused:', err);
        return null;
    }
}

// Close THIS floating app window (the × in the app's own titlebar — the only
// way out of an undecorated one). Goes through Rust so the close raises
// CloseRequested and main.rs's per-window flush handshake still runs.
export async function closeCurrentAppWindow(): Promise<void> {
    if (!hasDesktopBridge()) return;
    try {
        await invoke('close_app_window');
    } catch {
        /* the window is going away either way; nothing useful to do here */
    }
}

// ── Restore (leader-only, on launch) ────────────────────────────────────────

// If a previous session left a multi-window snapshot, reopen the extra windows
// and re-seat every window on the screen + position + section it was on. The
// leader (this window) applies its own record directly; each additional record
// opens a fresh shell window and reads its own section from the durable file on
// boot. Returns the leader's saved section + focused item (or null to leave the
// existing default untouched). No-op off-desktop / non-leader / no snapshot.
export interface RestoredFocus {
    section: string;
    focusId: string | null;
    projectRoot: string | null;
    externalAppId: string | null;
    // The Code|Create|Remix view this window was showing inside the Code
    // section, so each window restores its own view (null for non-Code sections
    // / snapshots that predate the per-window tracking). `viewMode` is the
    // current string; createMode is the legacy boolean fallback.
    createMode: boolean | null;
    viewMode: string | null;
}
export async function restoreWindowsIfNeeded(): Promise<RestoredFocus | null> {
    if (!hasDesktopBridge() || !(await isLeaderWindowAsync())) return null;
    try {
        const records = await invoke<WindowStateRecord[] | null>('read_window_state');
        if (!records || records.length === 0) {
            return null;
        }
        // Find the LEADER's record (label 'main') by label, NOT by array order —
        // the capture order is whichever window's async geometry query resolved
        // first, which isn't deterministic. The rest are extras to reopen.
        const leader = records.find((r) => r.label === 'main') ?? records[0];
        // Sort extras by label so the reopened windows mint in the SAME order the
        // labels were originally assigned (main-2, main-3, …). open_shell_window
        // hands out labels monotonically from 2, so opening in label order keeps
        // each saved record's geometry/section paired with the matching new label
        // — otherwise a main-3 record opened before main-2 would land on main-2 and
        // the windows would swap screens/sections.
        const extras = records
            .filter((r) => r !== leader)
            .sort((a, b) => a.label.localeCompare(b.label, undefined, { numeric: true }));
        // applyLeaderRecord is async (it queries monitors + moves the window),
        // so AWAIT it — otherwise the leader's saved section is a Promise and
        // never applied (App.tsx would receive a Promise, not a string). It also
        // races the extra-window loop if left un-awaited.
        const leaderSection = await applyLeaderRecord(leader, 0);
        // Reopen each extra window in order, then position it. Each reopened
        // window reads its OWN section from the durable file on boot (see
        // consumeRestoredSection below) — NOT from a localStorage override,
        // which races the new webview's load. A per-window CASCADE offset
        // (down-right by index) is added so restored windows don't reopen
        // exactly stacked on each other — without it, windows saved at
        // overlapping positions hide behind the front one and the user can't
        // tell more than one is open.
        let cascadeIdx = 1;
        for (const rec of extras) {
            // Skip a record whose window is somehow already live (defensive).
            try {
                const { getAllWindows } = await import('@tauri-apps/api/window');
                const live = await getAllWindows();
                if (live.some((w) => w.label === rec.label)) continue;
            } catch {
                /* fall through and try to open */
            }
            // A floating .aip app window must come back as ONE: reopening it
            // through open_shell_window would rebuild it from the MAIN window's
            // config — decorated, not always-on-top, and floored at the main
            // window's 720x560 minimum, so a small terminal window would
            // silently return as a large ordinary shell. Route it back through
            // open_app_window, which re-derives the spec from the manifest and
            // re-applies the geometry the user left it at (so no positioning
            // pass is needed here either).
            if (isAppWindowLabel(rec.label) && rec.externalAppId) {
                await openAppWindow(rec.externalAppId, rec.section);
                continue;
            }
            await openAndPositionWindow(rec, cascadeIdx);
            cascadeIdx += 1;
        }
        // Re-focus the LEADER (this window) AFTER reopening the extras. Each
        // extra calls setFocus() as it opens, so without this the LAST extra
        // would end up frontmost and the leader — the window the user clicked
        // Update on — would be buried behind it. Putting focus back on the
        // leader makes the post-update result match what the user had in front
        // before the relaunch. Best-effort: a failure doesn't affect restore.
        try {
            const { getCurrentWindow } = await import('@tauri-apps/api/window');
            await getCurrentWindow().setFocus();
        } catch {
            /* best-effort */
        }
        // DEFER the snapshot wipe: the reopened windows read the file on their
        // OWN boot, which lags this loop by a webview-load + first-render. Wiping
        // now would empty the file before a late-booting window could read its
        // section. Wait so every extra window has had a chance to consume its
        // record, THEN clear (a later NORMAL launch shouldn't reopen windows the
        // user already closed).
        //
        // 🔴 20s, not 4s. An extra window has to load its webview, mount, resolve
        // its real label and THEN read the file — several awaits behind a full app
        // boot, which on a large content store (hundreds of conversations) does not
        // reliably finish in 4 seconds. A window that misses the wipe finds no
        // record, falls back to the SHARED localStorage key, and lands on the
        // last-focused window's view — which is precisely how two windows both
        // reopened in Create. Erring long is cheap (the file is rewritten on the
        // next quit anyway); erring short silently loses per-window state.
        setTimeout(() => {
            invoke('clear_window_state').catch(() => undefined);
        }, 20000);
        return leaderSection != null
            ? {
                  section: leaderSection,
                  focusId: leader.focusId ?? null,
                  projectRoot: leader.projectRoot ?? null,
                  externalAppId: leader.externalAppId ?? null,
                  createMode: leader.createMode ?? null,
                  viewMode: leader.viewMode ?? null,
              }
            : null;
    } catch {
        return null;
    }
}

// Apply the leader's saved record to THIS window: re-seat on its monitor (or
// fall back to primary), set size, and return the section it should show. The
// section is returned (not applied here) so App.tsx can route it through its own
// setSection — this module deliberately doesn't import React state.
async function applyLeaderRecord(rec: WindowStateRecord, cascadeIndex: number): Promise<string | null> {
    // Position the window best-effort, but ALWAYS return the saved section —
    // a positioning failure (e.g. the monitor is gone) must NOT discard the
    // section. The old code returned null on ANY positioning error, which made
    // the leader fall back to the stale shared section key and lose its saved
    // section entirely (that's the "1 Kanban + 2 Chat" bug: the extras restored
    // correctly but the leader's section was null'd by a maximize/position
    // error).
    try {
        const { getCurrentWindow, availableMonitors, LogicalPosition, LogicalSize } = await import(
            '@tauri-apps/api/window'
        );
        const win = getCurrentWindow();
        const target = await resolveTargetPosition(rec, await availableMonitors(), cascadeIndex);
        if (rec.maximized) {
            await win.maximize();
        } else {
            // Only RESIZE to the saved geometry when it's real (finite, positive
            // w/h). A 0x0 record is a primed placeholder (open_shell_window)
            // that was never overwritten by save_window_states — which happens
            // when the quit bypassed flush_before_quit (Dock right-click -> Quit,
            // AppleScript `quit`, logout — straight through `terminate:`).
            // Applying 0x0 here produced a live but invisible, unraisable ghost
            // window. Skip the resize and the window keeps the size Tauri
            // created it at (then we seat it on-screen).
            if (hasValidGeometry(rec)) {
                await win.setSize(new LogicalSize(rec.width, rec.height));
            }
            await win.setPosition(new LogicalPosition(target.x, target.y));
        }
    } catch {
        // Best-effort positioning — the section is still valid even if we
        // couldn't move the window to its saved spot.
    }
    return rec.section;
}

// Open one extra shell window and move it to its saved screen/position. The
// window's SECTION is NOT set here — the new window reads its own saved record
// from the durable window-state file on boot (consumeRestoredSection below),
// which avoids the localStorage-write-flush race that left every extra window
// on the leader's section. We DO still pass the saved label so the reopened
// window's `windowLabel()` matches the record it'll look up.
async function openAndPositionWindow(rec: WindowStateRecord, cascadeIndex: number): Promise<void> {
    try {
        // Pass the SAVED label so the reopened window's label matches its saved
        // record. Without this, open_shell_window mints a fresh label from the
        // process-local counter (main-2, main-3, …) which resets to 2 every
        // launch — so a window saved as "main-4" would reopen as "main-2" and
        // read_window_state_by_label('main-2') would return null (no such
        // record), dropping the section restore entirely.
        const label = await invoke<string>('open_shell_window', { savedLabel: rec.label });
        const { availableMonitors, LogicalPosition, LogicalSize } = await import(
            '@tauri-apps/api/window'
        );
        // Wait for the new window to exist before positioning it. It's created
        // synchronously in Rust, but the webview list needs a tick to reflect it.
        const { WebviewWindow } = await import('@tauri-apps/api/webviewWindow');
        const started = Date.now();
        let win = await WebviewWindow.getByLabel(label);
        while (!win && Date.now() - started < 2000) {
            await new Promise((r) => setTimeout(r, 50));
            win = await WebviewWindow.getByLabel(label);
        }
        if (!win) return;
        const target = await resolveTargetPosition(rec, await availableMonitors(), cascadeIndex);
        if (rec.maximized) {
            await win.maximize();
        } else {
            // See applyLeaderRecord: never resize a window to a 0x0 primed/
            // uncaptured record — it would create an invisible ghost. Keep the
            // window's creation size and just seat it on-screen.
            if (hasValidGeometry(rec)) {
                await win.setSize(new LogicalSize(rec.width, rec.height));
            }
            await win.setPosition(new LogicalPosition(target.x, target.y));
        }
        await win.setFocus();
    } catch {
        // Best-effort per window; one failure shouldn't abort the rest. The
        // window still boots and will read its section from the file itself.
    }
}

// Re-seat a window on its saved monitor if that monitor still exists; otherwise
// fall back to the primary monitor with a cascade offset so a window saved on a
// now-disconnected display never opens off-screen. A per-window CASCADE offset
// (index × step, down-right) is ALWAYS applied — even when the saved monitor is
// present — so restored windows that were saved at overlapping positions don't
// reopen exactly stacked on each other (the user couldn't tell more than one
// window was open). The leader is index 0 (no offset); extras are 1, 2, …
// Returns a logical {x, y}.
const CASCADE_STEP_X = 32; // logical px down-right per window
const CASCADE_STEP_Y = 32;
async function resolveTargetPosition(
    rec: WindowStateRecord,
    monitors: { name: string | null; position: { toLogical: (s: number) => { x: number; y: number } }; scaleFactor: number }[],
    cascadeIndex: number,
): Promise<{ x: number; y: number }> {
    const cascadeX = cascadeIndex * CASCADE_STEP_X;
    const cascadeY = cascadeIndex * CASCADE_STEP_Y;
    const saved = rec.monitor ? monitors.find((m) => m.name === rec.monitor) : null;
    if (saved) {
        // The saved x/y is absolute (relative to the full desktop). Keep it as-is
        // when the same monitor is present — it already encodes the screen offset
        // — but ADD the cascade so overlapping saved positions stagger apart.
        return { x: rec.x + cascadeX, y: rec.y + cascadeY };
    }
    // Monitor gone: place on the primary (monitors[0]) with a cascade offset.
    const primary = monitors[0];
    if (!primary) return { x: rec.x + cascadeX, y: rec.y + cascadeY };
    const origin = primary.position.toLogical(primary.scaleFactor);
    return { x: origin.x + 40 + cascadeX, y: origin.y + 40 + cascadeY };
}

// ── Section read (every reopened window, on boot) ───────────────────────────

// A freshly-reopened window calls this on its own mount to learn which section
// + focused item it was showing before the quit. It reads THIS window's saved
// record from the durable window-state file by label (the file was written before
// the windows were reopened, so this is race-free — unlike the old localStorage
// override, whose async flush could land after the new webview already booted
// and fell back to the shared section key, landing every window on the leader's
// section). Returns null when this window wasn't reopened by restore (a normal
// launch, or the leader) so the caller falls back to its usual loadSection().
// Off-desktop → null.
export async function consumeRestoredSection(): Promise<RestoredFocus | null> {
    if (!hasDesktopBridge()) return null;
    try {
        // Resolve the REAL label asynchronously — the sync windowLabel() reports
        // 'main' in a freshly-created window before its metadata global is
        // populated, which made every extra window skip its restore.
        const label = await resolveWindowLabel();
        const record = await invoke<WindowStateRecord | null>('read_window_state_by_label', { label });
        return record
            ? {
                  section: record.section,
                  focusId: record.focusId ?? null,
                  projectRoot: record.projectRoot ?? null,
                  externalAppId: record.externalAppId ?? null,
                  createMode: record.createMode ?? null,
                  viewMode: record.viewMode ?? null,
              }
            : null;
    } catch {
        return null;
    }
}