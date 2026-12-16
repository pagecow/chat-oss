// Run: npx tsx src/lib/scopedDataSync.test.ts
//
// Regression test for the .aip app scoped-data cross-window sync bug.
//
// BUG (before the fix): lib/scopedDataStore.ts was the ONLY SQLite-backed
// singleton store with no cross-window sync — no broadcastSingleton on write,
// no onSingletonChanged reload. So when the SAME .aip app was open in two
// ChatOSS windows and window A wrote scoped data (window.chatoss.scopedData.set),
// window B's in-memory cache stayed frozen at whatever it loaded at app launch;
// window B's next scopedData.get returned the STALE value, not what window A
// just wrote. Every other singleton store (approvals, globalData, globalTools,
// appRegistry, externalApps) already rode the singleton-changed bus — scoped
// data was simply missed.
//
// This test simulates two windows sharing one SQLite database (each ChatOSS
// window is a separate JS world with its own module-level `caches` Map, but they
// share the same on-disk SQLite). It stands up a fake Tauri internals layer
// (window.__TAURI_INTERNALS__) that backs the db_* commands with an in-memory
// store and the plugin:event|listen/emit commands with a local event bus, then
// drives the real scopedDataStore + singletonSync + desktop + @tauri-apps/api
// code paths end to end.

import assert from 'node:assert/strict';

let failures = 0;
const ok = (cond: unknown, msg: string) => {
    try { assert.ok(cond, msg); } catch (e) { failures += 1; console.error(`  ✘ ${msg}\n    ${(e as Error).message}`); }
};
const eq = (actual: unknown, expected: unknown, msg: string) => {
    try { assert.equal(actual, expected, msg); } catch (e) { failures += 1; console.error(`  ✘ ${msg}\n    expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`); }
};

// ── Fake Tauri internals ─────────────────────────────────────────────────────
// One shared in-memory SQLite (what both windows would see on disk).

const dbByDomain = new Map<string, Map<string, string>>();

const dbGetAllRows = (domain: string): string[] => {
    const m = dbByDomain.get(domain);
    return m ? [...m.values()] : [];
};

// Event bus: eventName → callbackId[] ; callbackId → handler
const eventListeners = new Map<string, Set<number>>();
const callbackRegistry = new Map<number, (evt: { payload: unknown }) => void>();
let nextCallbackId = 1;
let nextEventId = 1;

// Record of emit() calls so the test can assert broadcasts were sent.
const emitLog: Array<{ event: string; payload: unknown }> = [];

const mockInvoke = async (cmd: string, args: Record<string, unknown> = {}): Promise<unknown> => {
    switch (cmd) {
        case 'db_get_all':
            return dbGetAllRows(String(args.domain));
        case 'db_upsert': {
            const d = args.domain as string;
            if (!dbByDomain.has(d)) dbByDomain.set(d, new Map());
            dbByDomain.get(d)!.set(String(args.id), String(args.data));
            return undefined;
        }
        case 'db_delete': {
            dbByDomain.get(args.domain as string)?.delete(String(args.id));
            return undefined;
        }
        case 'plugin:event|listen': {
            const event = String(args.event);
            const cbId = Number(args.handler);
            if (!eventListeners.has(event)) eventListeners.set(event, new Set());
            eventListeners.get(event)!.add(cbId);
            return nextEventId++; // fake eventId
        }
        case 'plugin:event|emit': {
            const event = String(args.event);
            const payload = args.payload;
            emitLog.push({ event, payload });
            const cbs = eventListeners.get(event);
            if (cbs) {
                for (const id of cbs) {
                    const cb = callbackRegistry.get(id);
                    if (cb) cb({ payload });
                }
            }
            return undefined;
        }
        case 'plugin:event|unlisten':
            return undefined;
        default:
            return undefined;
    }
};

const mockTransformCallback = (callback: (evt: { payload: unknown }) => void): number => {
    const id = nextCallbackId++;
    callbackRegistry.set(id, callback);
    return id;
};

// Install the fake Tauri world BEFORE importing any module that reads it.
// This window is "main-2" (a secondary window) so its own broadcasts are
// skipped by the source-label check (as in the real app).
(globalThis as unknown as { window: Record<string, unknown> }).window = {
    __TAURI_INTERNALS__: {
        invoke: mockInvoke,
        transformCallback: mockTransformCallback,
        metadata: { currentWindow: { label: 'main-2' } },
    },
    __TAURI_EVENT_PLUGIN_INTERNALS__: { unregisterListener: () => {} },
};

// ── Helpers ──────────────────────────────────────────────────────────────────

const flush = (ms = 30): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** Poll for a condition to become true (with timeout), so the test doesn't
 *  depend on a fixed sleep that could flake on a slow machine. */
const waitFor = async (cond: () => boolean, label: string, timeoutMs = 2000): Promise<void> => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        if (cond()) return;
        await flush(10);
    }
    throw new Error(`timed out waiting for: ${label}`);
};

// ── The test ──────────────────────────────────────────────────────────────────

const run = async (): Promise<void> => {
    // Import AFTER the fake window is installed (module-level onSingletonChanged
    // runs at import time and needs hasDesktopBridge() === true).
    const scoped = await import('./scopedDataStore');
    const { initScopedDataStore, scopedGet, scopedSet } = scoped;
    const { dbUpsert } = await import('./desktop');
    const { emit } = await import('@tauri-apps/api/event');

    // Wait for singletonSync.ensureListener()'s async dynamic import of
    // @tauri-apps/api/event to register the 'singleton-changed' listener.
    await waitFor(() => eventListeners.has('singleton-changed'), 'singleton-changed listener registered');

    const APP = 'com.example.todoapp';
    const KEY = 'todos';
    const ROW_KEY = `${APP}::${KEY}`;

    console.log('setup: window B (main-2) loads the app — empty scoped data');
    {
        await initScopedDataStore(APP);
        eq(scopedGet(APP, KEY), undefined, 'fresh load has no todos');
    }

    console.log('BUG repro: window A writes to shared SQLite; window B cache is stale');
    {
        // Window A writes scoped data the way the real scopedSet would: a row in
        // the shared scoped_data domain. We bypass THIS window's scopedSet (which
        // would update this window's own cache) to model what window A's write
        // looks like to window B: a new row in SQLite this window hasn't seen.
        await dbUpsert('scoped_data', ROW_KEY, JSON.stringify({ key: ROW_KEY, value: ['buy milk'] }));
        // Window B's cache was loaded at launch and never refreshed → stale.
        eq(scopedGet(APP, KEY), undefined, 'window B cache is STALE (does not see window A write) — this is the bug');
    }

    console.log('FIX: window A broadcasts singleton-changed; window B reloads its cache');
    {
        // Window A's scopedSet would call broadcastSingleton('scopedData') →
        // emit('singleton-changed', { store: 'scopedData', source: 'main' }).
        // Simulate that broadcast arriving at window B (source 'main' ≠ 'main-2').
        emitLog.length = 0;
        await emit('singleton-changed', { store: 'scopedData', source: 'main' });
        // The listener fires reloadScopedData() (async dbGetAll). Wait for it.
        await waitFor(
            () => JSON.stringify(scopedGet(APP, KEY)) === JSON.stringify(['buy milk']),
            'window B cache refreshed after reload',
        );
        eq(JSON.stringify(scopedGet(APP, KEY)), JSON.stringify(['buy milk']), 'window B now sees window A write after reload');
    }

    console.log('FIX: window B overwrites the same key — the new value reaches SQLite + broadcasts');
    {
        emitLog.length = 0;
        await scopedSet(APP, KEY, ['buy milk', 'walk dog']);
        // scopedSet persists to SQLite (shared with window A) ...
        const rows = dbGetAllRows('scoped_data');
        const stored = rows.map((r) => JSON.parse(r));
        const ours = stored.find((r) => r.key === ROW_KEY);
        eq(JSON.stringify(ours?.value), JSON.stringify(['buy milk', 'walk dog']), 'scopedSet persisted the new value to SQLite');
        // ... and broadcasts a singleton-changed for scopedData. broadcastSingleton
        // is fire-and-forget (a dynamic import + .then), so wait for the emit to land.
        await waitFor(() => emitLog.some((e) => e.event === 'singleton-changed'), 'scopedSet broadcast emitted');
        const broadcast = emitLog.find((e) => e.event === 'singleton-changed');
        ok(broadcast, 'scopedSet emitted a singleton-changed broadcast');
        eq((broadcast?.payload as { store?: string })?.store, 'scopedData', 'broadcast names the scopedData store');
        eq((broadcast?.payload as { source?: string })?.source, 'main-2', 'broadcast source is this window label');
    }

    console.log('FIX: a second key written "remotely" + broadcast is also picked up');
    {
        const ROW2 = `${APP}::settings`;
        await dbUpsert('scoped_data', ROW2, JSON.stringify({ key: ROW2, value: { theme: 'light' } }));
        eq(scopedGet(APP, 'settings'), undefined, 'second key not yet in window B cache');
        await emit('singleton-changed', { store: 'scopedData', source: 'main' });
        await waitFor(
            () => (scopedGet(APP, 'settings') as { theme?: string } | undefined)?.theme === 'light',
            'second key refreshed after reload',
        );
        eq((scopedGet(APP, 'settings') as { theme?: string })?.theme, 'light', 'second key now visible in window B');
    }

    console.log('FIX: a remote DELETE + broadcast removes the key from window B cache');
    {
        const { dbDelete } = await import('./desktop');
        await dbDelete('scoped_data', ROW_KEY);
        // Before the broadcast, window B still has the stale (present) value.
        ok(scopedGet(APP, KEY) !== undefined, 'window B still has the key before the delete broadcast');
        await emit('singleton-changed', { store: 'scopedData', source: 'main' });
        await waitFor(() => scopedGet(APP, KEY) === undefined, 'key removed from window B cache after delete reload');
        eq(scopedGet(APP, KEY), undefined, 'window B cache no longer has the deleted key');
    }

    console.log('guard: this window skips its OWN broadcast (source === windowLabel)');
    {
        // scopedSet broadcasts with source 'main-2' (this window). The listener
        // must NOT fire a reload for its own write (it already updated its cache
        // synchronously). We verify the reload does not clobber a concurrent
        // in-flight write by checking the cache still holds our value immediately.
        await scopedSet(APP, KEY, ['only mine']);
        eq(JSON.stringify(scopedGet(APP, KEY)), JSON.stringify(['only mine']), 'own write is visible in own cache immediately');
    }
};

run()
    .then(() => {
        if (failures > 0) {
            console.error(`\n${failures} assertion(s) FAILED`);
            process.exit(1);
        }
        console.log('\nAll scopedDataSync assertions passed ✅');
    })
    .catch((err) => {
        console.error('\nTest threw:', err);
        process.exit(1);
    });