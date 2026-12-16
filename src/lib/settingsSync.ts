// Cross-window sync for the localStorage-backed USER SETTINGS (multi-window,
// v0.7.x). Sibling to lib/db.ts's `content-changed` (conversations/boards),
// lib/singletonSync.ts's `singleton-changed` (approvals/global stores/registry),
// and lib/runStatusSync.ts (live run badges).
//
// The settings themselves live either in App.tsx React state (the theme, the
// Settings-modal object, the default model) or in a small module store (the
// saved-model shortlist, the hidden cloud models, the dock order). All of them
// persist to localStorage, whose backing file IS shared across windows — but
// nothing told the OTHER windows to re-read it, so flipping the theme (or any
// setting) in one window left the rest stale.
//
// Shape mirrors `singleton-changed`: after a window's own write has PERSISTED to
// localStorage, the USER-ACTION site broadcasts `setting-changed {key, source}`;
// every OTHER window (skipping its own emits by label) RE-READS that key from
// localStorage and applies it (React state + any derived attribute/effect).
//
// Loop-proof by construction: broadcasts fire ONLY at the user-action sites, and
// receivers apply through the plain state setters / store reloads — never back
// through a broadcast site — so applying a remote value can't echo out. No flags.
//
// One global listener for the whole app, registered on first subscribe.
// Off-desktop (browser preview) everything no-ops: no emits, no listener.

import { windowLabel } from './windowRole';
import { hasDesktopBridge } from './desktop';

export type SyncedSetting = 'theme' | 'settings' | 'model' | 'savedModels' | 'hiddenCloudModels' | 'sectionOrder';

interface SettingChangedEvent {
    key: SyncedSetting;
    source: string; // origin window label — receivers skip their own
}

const handlers = new Map<SyncedSetting, Set<() => void>>();
let listenerStarted = false;

const ensureListener = (): void => {
    if (listenerStarted || !hasDesktopBridge()) return;
    listenerStarted = true;
    void import('@tauri-apps/api/event')
        .then(({ listen }) =>
            listen<SettingChangedEvent>('setting-changed', (event) => {
                const payload = event.payload;
                if (!payload || payload.source === windowLabel()) return; // our own write
                const set = handlers.get(payload.key);
                if (!set) return;
                for (const handler of set) handler();
            }),
        )
        .catch(() => {});
};

/** Register a reload handler for a synced setting, fired when ANOTHER window
 *  broadcasts a change to it. Returns an unsubscribe. */
export const onSettingChanged = (key: SyncedSetting, handler: () => void): (() => void) => {
    ensureListener();
    let set = handlers.get(key);
    if (!set) {
        set = new Set();
        handlers.set(key, set);
    }
    set.add(handler);
    return () => {
        set?.delete(handler);
    };
};

/** Broadcast that THIS window changed a setting. Call it at the USER-ACTION site,
 *  AFTER the localStorage write has happened, so other windows re-read the fresh
 *  value. No-op off-desktop. */
export const broadcastSetting = (key: SyncedSetting): void => {
    if (!hasDesktopBridge()) return;
    void import('@tauri-apps/api/event')
        .then(({ emit }) => emit('setting-changed', { key, source: windowLabel() } satisfies SettingChangedEvent))
        .catch(() => {
            // best-effort; a missed emit only delays a cross-window refresh
        });
};
