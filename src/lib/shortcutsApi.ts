// shortcutsApi — the host half of window.chatoss.shortcuts.
//
// A "globalShortcut" app registers system-wide keyboard shortcuts that fire even
// when the app isn't focused. The accelerators an app MAY register are bounded by
// its manifest `shortcuts` list (checked in the bridge); the FIRST registration of
// each accelerator is prompt-gated in the approval layer (a system-wide hotkey is a
// real OS effect worth a heads-up). The OS registration lives in Rust
// (register_global_shortcut); a single plugin handler emits the fired accelerator
// on `global-shortcut://fired`, which the module-level listener below routes to the
// registering app's callback.
//
// Lifecycle: the bridge unregisters an app's shortcuts on dispose() (its callback
// target — the app iframe — is gone once the session ends), so a shortcut only
// fires while the app is open. Background/scheduled execution is a later phase.

import { invoke } from '@tauri-apps/api/core';
import { listen, type UnlistenFn } from '@tauri-apps/api/event';
import { hasDesktopBridge } from './desktop';
import { requestApproval } from './approvals';

export interface ShortcutAppContext {
    appId: string;
    appName: string;
    builtIn?: boolean;
}

type ShortcutCallback = () => void;

// accelerator → the callback of the app that registered it. The OS allows one
// registration per accelerator, so a second app trying the same one gets an error
// from Rust (no key collision here).
const handlers = new Map<string, ShortcutCallback>();
let listenerStarted = false;
let unlistenFn: UnlistenFn | undefined;

const ensureListener = async (): Promise<void> => {
    if (listenerStarted || !hasDesktopBridge()) return;
    listenerStarted = true;
    unlistenFn = await listen<string>('global-shortcut://fired', (event) => {
        const cb = handlers.get(event.payload);
        if (!cb) return;
        try {
            cb();
        } catch {
            // an app callback throwing must not break the event stream
        }
    });
};

/**
 * Register a system-wide shortcut on behalf of an app. External apps are
 * approval-gated (capability "globalShortcut", scoped per accelerator); built-ins
 * are pre-approved. Returns true if registered, false if the user denied. Rejects
 * off-desktop, on an empty accelerator, or if the OS registration fails (e.g. the
 * accelerator is already taken).
 */
export const registerShortcut = async (
    accelerator: string,
    ctx: ShortcutAppContext,
    callback: ShortcutCallback,
): Promise<boolean> => {
    if (!hasDesktopBridge()) {
        throw new Error('Global shortcuts need the ChatOSS desktop app.');
    }
    const accel = String(accelerator ?? '').trim();
    if (!accel) {
        throw new Error('shortcuts.register needs an accelerator.');
    }

    if (!ctx.builtIn) {
        const decision = await requestApproval({
            appId: ctx.appId,
            appName: ctx.appName,
            capability: 'globalShortcut',
            scope: accel,
            what: `Register the global shortcut ${accel}`,
            why: 'The app wants a system-wide keyboard shortcut — it fires even when the app is not focused.',
        });
        if (decision === 'denied') return false;
    }

    await ensureListener();
    handlers.set(accel, callback);
    try {
        await invoke('register_global_shortcut', { accelerator: accel });
    } catch (err) {
        handlers.delete(accel);
        throw err;
    }
    return true;
};

/** Unregister a shortcut and drop its callback. Safe to call for one that isn't
 *  registered. */
export const unregisterShortcut = async (accelerator: string): Promise<void> => {
    const accel = String(accelerator ?? '').trim();
    handlers.delete(accel);
    if (!hasDesktopBridge()) return;
    try {
        await invoke('unregister_global_shortcut', { accelerator: accel });
    } catch {
        // non-fatal — the callback is already dropped, so a stale OS registration
        // (if any) would just no-op through the empty handler map.
    }
    void unlistenFn; // retained for the session; the runtime tears the webview down on quit
};
