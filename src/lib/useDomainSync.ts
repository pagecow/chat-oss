// Cross-window content sync for one SQLite domain (Phase 4 increment ②).
//
// Companion to useDbPersist: where that WRITES a store's items to SQLite (and,
// after the write settles, broadcasts a `content-changed` event — see lib/db.ts
// commitDomain), this hook RECEIVES those broadcasts from OTHER windows and folds
// them into this window's store. Every SQLite-backed content store wires both, so
// two open windows stay in sync at save-boundary granularity.
//
// The heavy lifting (reload the row, keep lazy domains as stubs, reseed this
// window's baseline with the same object reference it puts into state) lives in
// lib/db.ts reconcileDomainChange — this is a thin React wrapper that subscribes
// on mount and unsubscribes on unmount (one listener per store per window, so no
// double-listen leaks). Off-desktop (browser preview, no Tauri bridge) it no-ops:
// no events are ever emitted, so the reconcile never runs.

import { useEffect, useRef } from 'react';
import { reconcileDomainChange, subscribeContentChanged } from './db';
import { hasDesktopBridge } from './desktop';

export interface DomainSyncOpts {
    /** Lazy-stub domain (the conversation domains): non-loaded items stay stubs. */
    lazy?: boolean;
    /** True while THIS window is actively streaming id — its full-row replace is
     *  skipped (the local mid-stream copy is newer; its own throttled saves
     *  broadcast outward). Read fresh on each event via a ref, so passing a new
     *  closure each render is fine and never re-subscribes. */
    isLocallyHot?: (id: string) => boolean;
}

/** Keep a store's id-keyed array in sync with writes from other windows. */
export function useDomainSync<T extends { id: string }>(
    domain: string,
    setItems: (updater: (prev: T[]) => T[]) => void,
    opts?: DomainSyncOpts,
): void {
    const setItemsRef = useRef(setItems);
    setItemsRef.current = setItems;
    const optsRef = useRef(opts);
    optsRef.current = opts;

    useEffect(() => {
        if (!hasDesktopBridge()) return; // single-window browser preview: nothing to sync
        const unsubscribe = subscribeContentChanged(domain, (upserted, deleted) => {
            void reconcileDomainChange<T>(domain, upserted, deleted, {
                setItems: (updater) => setItemsRef.current(updater),
                lazy: optsRef.current?.lazy,
                isLocallyHot: optsRef.current?.isLocallyHot,
            });
        });
        return unsubscribe;
        // domain is stable for a store's lifetime; setItems/opts are read via refs.
    }, [domain]);
}
