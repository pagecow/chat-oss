// A tiny leading+trailing throttle for a "save the whole thing" write.
//
// Why this exists: the three chat engines keep localStorage as their source of truth
// and re-persist the ENTIRE conversations array on every state change. During a long
// streaming turn that's hundreds of writes/second (one per token), each re-serializing
// the whole array — which balloons WKWebView's localStorage WAL to hundreds of MB and
// slows every write. This coalesces those bursts: `save` writes at most once per
// `intervalMs` (leading edge immediately, then a single trailing write carrying the
// latest value), while `flush` writes right now and cancels any pending trailing write.
//
// The write itself (JSON.stringify + setItem) only runs when a write actually happens
// (~1/sec), not on every coalesced call — so the per-token cost drops to a cheap clock
// comparison.

export interface ThrottledSave<T> {
    // Coalesced write: persist now if at least `intervalMs` has elapsed since the last
    // write, otherwise schedule a single trailing write with this (latest) value.
    save: (value: T) => void;
    // Immediate write: persist right now and cancel any pending trailing write. Use at a
    // durability boundary (e.g. a turn completing) so a completed unit is never left
    // sitting in the throttle window.
    flush: (value: T) => void;
    // Write the value sitting in the throttle window right now, if there is one. No-op
    // when nothing is pending (the last save already hit the leading edge). This is the
    // "app is about to die" flush — see flushAllPendingSaves.
    flushPending: () => void;
}

// Every ThrottledSave ever created, so the quit path can flush ALL of them at once.
// Instances live for the app's lifetime (the persist hooks never unmount), so there is
// deliberately no unregister.
const registry = new Set<() => void>();

// Flush the pending value of every live ThrottledSave. Called when the app is about to
// quit/hide so no state is left sitting in a throttle window — for the localStorage
// savers the write is synchronous, so by the time this returns the data is handed to
// the browser's store.
export function flushAllPendingSaves(): void {
    for (const flushPending of registry) flushPending();
}

export function createThrottledSave<T>(write: (value: T) => void, intervalMs = 1000): ThrottledSave<T> {
    let lastWriteAt = 0;
    let timer: ReturnType<typeof setTimeout> | null = null;
    // The latest value waiting for the trailing write (null = nothing pending). Boxed so
    // a legitimately-null/undefined T is still distinguishable from "no pending write".
    let pending: { value: T } | null = null;

    const commit = (value: T): void => {
        lastWriteAt = Date.now();
        write(value);
    };

    const clearTimer = (): void => {
        if (timer !== null) {
            clearTimeout(timer);
            timer = null;
        }
    };

    const save = (value: T): void => {
        const elapsed = Date.now() - lastWriteAt;
        if (elapsed >= intervalMs) {
            // Window is open — write immediately (leading edge) and drop any pending one.
            clearTimer();
            pending = null;
            commit(value);
            return;
        }
        // Inside the window — remember the latest value and make sure exactly one trailing
        // write is scheduled for when the window closes. Later saves in the same window
        // just refresh `pending` (the timer keeps its original deadline).
        pending = { value };
        if (timer === null) {
            timer = setTimeout(() => {
                timer = null;
                if (pending) {
                    const { value: latest } = pending;
                    pending = null;
                    commit(latest);
                }
            }, intervalMs - elapsed);
        }
    };

    const flush = (value: T): void => {
        clearTimer();
        pending = null;
        commit(value);
    };

    const flushPending = (): void => {
        if (!pending) return;
        const { value } = pending;
        clearTimer();
        pending = null;
        commit(value);
    };

    registry.add(flushPending);
    return { save, flush, flushPending };
}
