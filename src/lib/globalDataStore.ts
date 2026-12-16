// The Global Data Store — shared public state, keyed by namespace, readable by
// ALL apps. Built-in apps write directly (pre-approved). External apps write
// via requestSet, which surfaces an approval prompt citing the app's manifest
// dataStoreRequests.
//
// Architecture: module-level singleton + useSyncExternalStore (same pattern as
// mcpRuntime.ts / approvals.ts). Persists to SQLite domain global_data. Each
// row carries ownership metadata: which app wrote it, when, approved-by.
//
// See docs/architecture.md §2.1.

import { useSyncExternalStore } from 'react';
import { dbGetAll, dbUpsert, hasDesktopBridge } from './desktop';
import { requestApproval, hasAlwaysGrant } from './approvals';
import { broadcastSingleton, onSingletonChanged } from './singletonSync';

const DOMAIN = 'global_data';

// ── Types ────────────────────────────────────────────────────────────────────

export interface GlobalDataEntry {
    key: string;
    value: unknown;
    /** Which app last wrote this key. */
    writtenBy: string;
    /** When it was written (ms epoch). */
    writtenAt: number;
    /** Who approved the write ('builtin' for pre-approved, or a grant decision). */
    approvedBy: string;
}

interface StoredRow {
    key: string;
    value: unknown;
    writtenBy: string;
    writtenAt: number;
    approvedBy: string;
}

// ── In-memory cache + subscription ───────────────────────────────────────────

const cache = new Map<string, GlobalDataEntry>();
const listeners = new Set<() => void>();
let loaded = false;

const notify = (): void => {
    for (const listener of listeners) listener();
};

const subscribe = (listener: () => void): (() => void) => {
    listeners.add(listener);
    return () => listeners.delete(listener);
};

/** Non-React subscription (the app bridge's data.onChanged uses this). */
export const subscribeGlobalData = (listener: () => void): (() => void) => subscribe(listener);

const getSnapshot = (): Map<string, GlobalDataEntry> => cache;

/** Load all entries from SQLite on first use. Idempotent. */
export const initGlobalDataStore = async (): Promise<void> => {
    if (loaded) return;
    loaded = true;
    if (!hasDesktopBridge()) return;
    try {
        const rows = await dbGetAll(DOMAIN);
        for (const row of rows) {
            try {
                const parsed = JSON.parse(row) as StoredRow;
                if (parsed && typeof parsed.key === 'string') {
                    cache.set(parsed.key, {
                        key: parsed.key,
                        value: parsed.value,
                        writtenBy: parsed.writtenBy,
                        writtenAt: parsed.writtenAt,
                        approvedBy: parsed.approvedBy,
                    });
                }
            } catch {
                // skip malformed
            }
        }
        notify();
    } catch {
        // desktop bridge may be unavailable in browser preview
    }
};

/** Reload the whole store from SQLite (cross-window sync — another window wrote a
 *  key). Swaps the cache after the read and notifies. */
const reloadGlobalData = async (): Promise<void> => {
    if (!hasDesktopBridge()) return;
    try {
        const rows = await dbGetAll(DOMAIN);
        cache.clear();
        for (const row of rows) {
            try {
                const parsed = JSON.parse(row) as StoredRow;
                if (parsed && typeof parsed.key === 'string') {
                    cache.set(parsed.key, {
                        key: parsed.key,
                        value: parsed.value,
                        writtenBy: parsed.writtenBy,
                        writtenAt: parsed.writtenAt,
                        approvedBy: parsed.approvedBy,
                    });
                }
            } catch {
                // skip malformed
            }
        }
        loaded = true;
    } catch {
        // leave the last-known cache on a read error
    }
    notify();
};

onSingletonChanged('globalData', () => void reloadGlobalData());

// ── Persistence ──────────────────────────────────────────────────────────────

const persist = async (entry: GlobalDataEntry): Promise<void> => {
    if (!hasDesktopBridge()) return;
    const row: StoredRow = {
        key: entry.key,
        value: entry.value,
        writtenBy: entry.writtenBy,
        writtenAt: entry.writtenAt,
        approvedBy: entry.approvedBy,
    };
    try {
        await dbUpsert(DOMAIN, entry.key, JSON.stringify(row));
    } catch {
        // non-fatal — the in-memory cache still serves reads
    }
};

// ── Public API ───────────────────────────────────────────────────────────────

/** Read a key. Any app may read — the store is public. Returns undefined if absent. */
export const globalDataGet = (key: string): unknown => cache.get(key)?.value;

/** Read a full entry (with ownership metadata). */
export const globalDataGetEntry = (key: string): GlobalDataEntry | undefined => cache.get(key);

/** Read ALL keys (a snapshot copy). */
export const globalDataGetAll = (): GlobalDataEntry[] => [...cache.values()];

/**
 * Write a key — for BUILT-IN apps (pre-approved). External apps must use
 * requestSet instead.
 */
export const globalDataSet = async (key: string, value: unknown, appId: string): Promise<void> => {
    const entry: GlobalDataEntry = {
        key,
        value,
        writtenBy: appId,
        writtenAt: Date.now(),
        approvedBy: 'builtin',
    };
    cache.set(key, entry);
    notify();
    await persist(entry);
    broadcastSingleton('globalData');
};

/**
 * EPHEMERAL publish — for BUILT-IN apps (pre-approved), the high-frequency
 * sibling of globalDataSet.
 *
 * 🔴 Notifies this window's subscribers and updates the in-memory cache (so a
 * late subscriber can still read the last value) with NO SQLite write and NO
 * cross-window broadcast. That is the whole point: token streaming published
 * progress through globalDataSet, so a 5,000-token turn meant ~5,000 Tauri
 * invokes, ~5,000 SQLite upserts and ~5,000 cross-window reload broadcasts.
 * Use this for transient streams (agent tokens, progress); globalDataSet stays
 * the durable path. An ephemeral value is NOT persisted, so it does not survive
 * a reload of the store (a cross-window write clears the cache and re-reads
 * SQLite) — never publish state something must be able to recover later.
 */
export const globalDataPublish = (key: string, value: unknown, appId: string): void => {
    cache.set(key, {
        key,
        value,
        writtenBy: appId,
        writtenAt: Date.now(),
        // Never written to SQLite, so this metadata is informational only —
        // 'ephemeral' marks it as "this entry has no durable row".
        approvedBy: 'ephemeral',
    });
    notify();
};

/** The approval gate shared by requestSet + requestPublish: a prior 'always'
 *  grant skips the prompt, otherwise the user decides. Returns false only on an
 *  explicit denial. */
const ensureDataStoreGrant = async (
    key: string,
    appId: string,
    appName: string,
    justification: { what: string; why: string },
): Promise<boolean> => {
    const alreadyGranted = await hasAlwaysGrant(appId, 'dataStore', key);
    if (alreadyGranted) return true;
    const decision = await requestApproval({
        appId,
        appName,
        capability: 'dataStore',
        scope: key,
        what: justification.what,
        why: justification.why,
    });
    return decision !== 'denied';
};

/**
 * Request an EPHEMERAL publish — for EXTERNAL apps. Same approval rules as
 * requestSet (declared key + grant), same no-IO semantics as globalDataPublish.
 */
export const globalDataRequestPublish = async (
    key: string,
    value: unknown,
    appId: string,
    appName: string,
    justification: { what: string; why: string },
): Promise<boolean> => {
    const granted = await ensureDataStoreGrant(key, appId, appName, justification);
    if (!granted) return false;
    globalDataPublish(key, value, appId);
    return true;
};

/**
 * Request to write a key — for EXTERNAL apps. Surfaces an approval prompt
 * citing the app's manifest dataStoreRequests. Returns true if the write
 * succeeded, false if denied.
 *
 * @param justification  The { what, why } from the manifest entry for this key.
 */
export const globalDataRequestSet = async (
    key: string,
    value: unknown,
    appId: string,
    appName: string,
    justification: { what: string; why: string },
): Promise<boolean> => {
    const granted = await ensureDataStoreGrant(key, appId, appName, justification);
    if (!granted) return false;

    const entry: GlobalDataEntry = {
        key,
        value,
        writtenBy: appId,
        writtenAt: Date.now(),
        approvedBy: 'user',
    };
    cache.set(key, entry);
    notify();
    await persist(entry);
    broadcastSingleton('globalData');
    return true;
};

/** Delete a key. Only the app that owns it (or a built-in) may delete. */
export const globalDataDelete = async (key: string): Promise<void> => {
    const entry = cache.get(key);
    if (!entry) return;
    cache.delete(key);
    notify();
    if (hasDesktopBridge()) {
        const { dbDelete } = await import('./desktop');
        try {
            await dbDelete(DOMAIN, key);
        } catch {
            // non-fatal
        }
    }
    broadcastSingleton('globalData');
};

// ── React hook ───────────────────────────────────────────────────────────────

/** React hook: subscribe to the Global Data Store. Re-renders on any change. */
export const useGlobalData = (): Map<string, GlobalDataEntry> =>
    useSyncExternalStore(subscribe, getSnapshot, getSnapshot);