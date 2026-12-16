// Cross-window sync for the notify()-seam singleton stores (Phase 4 increment ③).
//
// The content domains (chat/kanban/code/… conversations, boards, automations,
// background-task state) sync through lib/db.ts's `content-changed` bus. This is
// the sibling bus for the module-level SINGLETON stores that persist to SQLite
// (or, for the app registry, localStorage) and expose a notify() seam: approval
// grants + trust, the Global Data Store, the Global Tools Store, the app
// registry, installed external apps, and the MCP connections
// (mcp-connections.json, src/lib/mcpRuntime.ts). The app-scoped data store
// (lib/scopedDataStore.ts) rides the same bus for cache invalidation even
// though it has no notify() seam — apps poll `scopedData.get`, so what matters
// is that another window's write refreshes THIS window's in-memory cache before
// the next read.
//
// The shape mirrors the content bus: after a window's own write persists it
// broadcasts `singleton-changed {store, source}`; every OTHER window (skipping
// its own emits by label) RELOADS that store from its durable backing into the
// module cache and fires the store's existing notify(), so React re-renders and
// — crucially for security — the SYNCHRONOUS read paths (isCapabilityEnabled the
// app bridge calls) see the change on the next call.
//
// One global listener for the whole app, registered on first subscribe. Off-desktop
// (browser preview) everything no-ops: no emits, no listener.

import { windowLabel } from './windowRole';
import { hasDesktopBridge } from './desktop';

export type SingletonStore =
    | 'approvals'
    | 'globalData'
    | 'globalTools'
    | 'appRegistry'
    | 'externalApps'
    | 'scopedData'
    // Remix workspace records (lib/remix.ts, persisted to localStorage) — a
    // window that doesn't reload them treats a remixed app as plain and its
    // Update button overwrites the remix.
    | 'remixes'
    | 'mcp';

interface SingletonChangedEvent {
    store: SingletonStore;
    source: string; // origin window label — receivers skip their own
}

const handlers = new Map<SingletonStore, Set<() => void>>();
let listenerStarted = false;

const ensureListener = (): void => {
    if (listenerStarted || !hasDesktopBridge()) return;
    listenerStarted = true;
    void import('@tauri-apps/api/event')
        .then(({ listen }) =>
            listen<SingletonChangedEvent>('singleton-changed', (event) => {
                const payload = event.payload;
                if (!payload || payload.source === windowLabel()) return; // our own write
                const set = handlers.get(payload.store);
                if (!set) return;
                for (const handler of set) handler();
            }),
        )
        .catch(() => {});
};

/** Register a reload handler for a singleton store, fired when ANOTHER window
 *  broadcasts a change to it. Modules call this once at load. Returns an
 *  unsubscribe (rarely needed — these stores live for the app's lifetime). */
export const onSingletonChanged = (store: SingletonStore, handler: () => void): (() => void) => {
    ensureListener();
    let set = handlers.get(store);
    if (!set) {
        set = new Set();
        handlers.set(store, set);
    }
    set.add(handler);
    return () => {
        set?.delete(handler);
    };
};

/** Broadcast that THIS window changed a singleton store (the durable write has
 *  already happened). Other windows reload + re-render. No-op off-desktop. */
export const broadcastSingleton = (store: SingletonStore): void => {
    if (!hasDesktopBridge()) return;
    void import('@tauri-apps/api/event')
        .then(({ emit }) => emit('singleton-changed', { store, source: windowLabel() } satisfies SingletonChangedEvent))
        .catch(() => {
            // best-effort; a missed emit only delays a cross-window refresh
        });
};
