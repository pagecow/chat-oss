// Persist a content domain's items to SQLite through the dirty-diff domain saver
// (lib/db.ts): only conversations whose object reference changed are upserted,
// removed ids are deleted — never a whole-store rewrite. Coalesces to ~1/sec
// while `streaming` (per-token state changes) and writes immediately the moment
// it isn't, exactly like the old useStreamingPersist policy.
//
// Off-desktop (browser preview — no SQLite bridge) it falls back to the caller's
// localStorage writer, through the same throttle so a streaming turn doesn't
// re-serialize the whole array per token there either.
//
// Replaces the useStreamingPersist + useBackupPersist pair at every content
// call site (App.tsx chat, useKanbanChat, useKanbanStore, useChat).

import { useEffect, useRef } from 'react';
import { saveDomain } from './db';
import { hasDesktopBridge } from './desktop';
import { createThrottledSave, type ThrottledSave } from './throttleSave';

export function useDbPersist<T>(
    domain: string,
    items: readonly T[],
    streaming: boolean,
    browserFallback?: (items: readonly T[]) => void,
): void {
    const fallbackRef = useRef(browserFallback);
    fallbackRef.current = browserFallback;

    // One throttle instance for the fallback path, for the component's lifetime.
    const fallbackThrottleRef = useRef<ThrottledSave<readonly T[]> | null>(null);
    if (fallbackThrottleRef.current === null) {
        fallbackThrottleRef.current = createThrottledSave<readonly T[]>((value) => fallbackRef.current?.(value));
    }
    const fallbackThrottle = fallbackThrottleRef.current;

    useEffect(() => {
        if (hasDesktopBridge()) {
            saveDomain(domain, items as readonly unknown[], streaming);
            return;
        }
        if (streaming) fallbackThrottle.save(items);
        else fallbackThrottle.flush(items);
    }, [domain, items, streaming, fallbackThrottle]);
}
