// App-scoped data store — private state per app that does NOT enter the Global
// Data Store. An app's manifest declares scopedDataKeys; the runtime gives it a
// private sandboxed store backed by SQLite with per-app-id namespacing.
//
// Domain: scoped_data. Row id = `${appId}::${key}`. Scoped data is NEVER
// readable by other apps and NEVER advertised globally.
//
// Cross-window sync: the SAME .aip app can be open in several ChatOSS windows
// at once (each window a separate JS world with its own `caches` Map). A write
// in one window persists to the shared SQLite and broadcasts a
// `singleton-changed { store: 'scopedData' }`; every OTHER window reloads its
// loaded apps' caches from SQLite so the next `scopedGet` returns the fresh
// value. This mirrors the other singleton stores (see lib/singletonSync.ts) —
// the only difference is scoped data has no notify() seam, so the reload just
// refreshes the cache (apps poll `get`; there is no `onChanged` for scoped data).
//
// See docs/architecture.md §3.1.

import { dbUpsert, dbDelete, dbGetAll, hasDesktopBridge } from './desktop';
import { broadcastSingleton, onSingletonChanged } from './singletonSync';

const DOMAIN = 'scoped_data';
const KEY_PREFIX = (appId: string) => `${appId}::`;

// In-memory cache per app: appId → Map(key → value)
const caches = new Map<string, Map<string, unknown>>();
const loadedApps = new Set<string>();

const getCache = (appId: string): Map<string, unknown> => {
    let cache = caches.get(appId);
    if (!cache) {
        cache = new Map();
        caches.set(appId, cache);
    }
    return cache;
};

/** Load all scoped data for an app from SQLite. Idempotent per app. */
export const initScopedDataStore = async (appId: string): Promise<void> => {
    if (loadedApps.has(appId)) return;
    loadedApps.add(appId);
    if (!hasDesktopBridge()) return;
    const cache = getCache(appId);
    try {
        const rows = await dbGetAll(DOMAIN);
        const prefix = KEY_PREFIX(appId);
        for (const row of rows) {
            // dbGetAll returns the `data` column (JSON). The row id is NOT
            // returned by dbGetAll, so we parse the JSON which includes the key.
            try {
                const parsed = JSON.parse(row) as { key: string; value: unknown };
                if (parsed && typeof parsed.key === 'string' && parsed.key.startsWith(prefix)) {
                    cache.set(parsed.key.slice(prefix.length), parsed.value);
                }
            } catch {
                // skip malformed
            }
        }
    } catch {
        // desktop bridge may be unavailable
    }
};

/** Reload every LOADED app's scoped-data cache from SQLite (cross-window sync —
 *  another window wrote a key). Apps not yet loaded are skipped: their first
 *  `initScopedDataStore` call will read fresh from SQLite anyway, so there is no
 *  stale cache to repair. The broadcast carries no app id, so we reload all
 *  loaded apps (cheap — scoped data is small per app). */
const reloadScopedData = async (): Promise<void> => {
    if (!hasDesktopBridge()) return;
    if (loadedApps.size === 0) return; // nothing loaded yet — init reads fresh
    try {
        const rows = await dbGetAll(DOMAIN);
        for (const appId of loadedApps) {
            const cache = getCache(appId);
            cache.clear();
            const prefix = KEY_PREFIX(appId);
            for (const row of rows) {
                try {
                    const parsed = JSON.parse(row) as { key: string; value: unknown };
                    if (parsed && typeof parsed.key === 'string' && parsed.key.startsWith(prefix)) {
                        cache.set(parsed.key.slice(prefix.length), parsed.value);
                    }
                } catch {
                    // skip malformed
                }
            }
        }
    } catch {
        // leave the last-known cache on a read error
    }
};

onSingletonChanged('scopedData', () => void reloadScopedData());

// ── Public API (scoped to the calling app) ───────────────────────────────────

export const scopedGet = (appId: string, key: string): unknown => {
    return getCache(appId).get(key);
};

export const scopedSet = async (appId: string, key: string, value: unknown): Promise<void> => {
    getCache(appId).set(key, value);
    if (!hasDesktopBridge()) return;
    const rowKey = KEY_PREFIX(appId) + key;
    try {
        // RC-6: carry updatedAt so the row's updated_at is never 0 (Rust also
        // falls back to now — defense in depth).
        await dbUpsert(DOMAIN, rowKey, JSON.stringify({ key: rowKey, value, updatedAt: Date.now() }));
    } catch {
        // non-fatal
    }
    broadcastSingleton('scopedData');
};

export const scopedDelete = async (appId: string, key: string): Promise<void> => {
    getCache(appId).delete(key);
    if (!hasDesktopBridge()) return;
    try {
        await dbDelete(DOMAIN, KEY_PREFIX(appId) + key);
    } catch {
        // non-fatal
    }
    broadcastSingleton('scopedData');
};

/** Get all scoped data for an app (for the bridge's manifest/debug surface). */
export const scopedGetAll = (appId: string): Record<string, unknown> => {
    const result: Record<string, unknown> = {};
    for (const [key, value] of getCache(appId)) {
        result[key] = value;
    }
    return result;
};

/**
 * List the keys currently stored for an app's scope. Enumerates the in-memory
 * cache (which initScopedDataStore populated from SQLite on app launch and
 * scopedSet/scopedDelete keep in sync). Returns the bare keys (without the
 * appId:: namespace prefix). Works offline (no desktop bridge) from the cache.
 */
export const scopedListKeys = (appId: string): string[] => {
    return Array.from(getCache(appId).keys());
};