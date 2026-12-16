// gitCache — single-flight + TTL cache + concurrency cap for gitListBranches.
//
// The v1.9.14 launch freeze: 11-14 simultaneous git calls (git symbolic-ref,
// git rev-parse, git for-each-ref) spawned at launch, never exited, and the
// UI thread blocked awaiting them. The Rust side now bounds every git call
// (hard timeout + process-group kill) and runs it off the async runtime; this
// module is the JS half of the fix — it makes sure the frontend never fires
// a storm of identical git calls in the first place:
//
//   • single-flight — concurrent identical calls (same repo root) share ONE
//     promise instead of each spawning their own git processes;
//   • TTL cache — a successful result is reused for a short window (~5s), so
//     the branch pollers that fire on every mount/turn don't re-run git;
//   • concurrency cap — at most `maxConcurrent` git calls are in flight
//     globally; the rest queue, so a slow repo can't pile up processes.
//
// A failed call is NOT cached (the entry is dropped) so the next caller
// retries instead of sharing a rejection.

import { gitListBranches, type BranchInfo } from './desktop';

export type { BranchInfo };

export interface GitBranchFetcher {
    (root?: string | null): Promise<BranchInfo>;
}

export interface GitCacheOptions {
    /** How long a successful result stays fresh (default 5000ms). */
    ttlMs?: number;
    /** Global cap on in-flight git calls (default 2). */
    maxConcurrent?: number;
    /** The underlying fetcher (defaults to the real gitListBranches). */
    fetcher?: GitBranchFetcher;
    /** Clock, injectable for tests (defaults to Date.now). */
    now?: () => number;
}

export interface GitBranchCache {
    /** Fetch branch info for a repo root, cached + single-flight + capped. */
    list(root?: string | null): Promise<BranchInfo>;
    /**
     * The last SUCCESSFUL branch info for a root, synchronously, with NO TTL —
     * for seeding UI state (stale-while-revalidate) so the branch pill renders
     * instantly on a project/conversation switch instead of blanking to the
     * "…" placeholder while list() re-fetches. `list()` still revalidates and
     * overwrites this on success; in-app branch mutations call invalidate(),
     * which also drops this entry. Undefined when the root has never resolved.
     */
    peek(root?: string | null): BranchInfo | undefined;
    /** Drop the cached entry for a root (call after a branch mutation). */
    invalidate(root?: string | null): void;
    /** Drop every cached entry. */
    clear(): void;
    /** How many git calls are currently in flight (tests/telemetry). */
    activeCount(): number;
}

export function createGitBranchCache(options: GitCacheOptions = {}): GitBranchCache {
    const ttlMs = options.ttlMs ?? 5000;
    const maxConcurrent = options.maxConcurrent ?? 2;
    const fetcher = options.fetcher ?? gitListBranches;
    const now = options.now ?? Date.now;

    interface Entry {
        promise: Promise<BranchInfo>;
        expiresAt: number;
    }

    const cache = new Map<string, Entry>();
    // Last-good results — unlike the TTL entries above, these never expire on
    // their own: peek() serves them instantly so UI can render the branch
    // while a revalidation fetch is still in flight. invalidate()/clear()
    // drop them, and a FAILED fetch never overwrites them.
    const lastGood = new Map<string, BranchInfo>();
    let active = 0;
    const queue: Array<() => void> = [];

    const release = (): void => {
        active -= 1;
        const next = queue.shift();
        if (next) next();
    };

    const acquire = (): Promise<void> => {
        if (active < maxConcurrent) {
            active += 1;
            return Promise.resolve();
        }
        return new Promise<void>((resolve) => {
            // The queued caller takes the slot when it is handed one — the
            // slot count must increment HERE (not in acquire's fast path),
            // or the counter drifts negative as queued calls settle.
            queue.push(() => {
                active += 1;
                resolve();
            });
        });
    };

    const list = (root?: string | null): Promise<BranchInfo> => {
        const key = root ?? '';
        const hit = cache.get(key);
        if (hit && hit.expiresAt > now()) {
            return hit.promise; // single-flight: concurrent identical calls share one promise
        }
        const promise = (async () => {
            await acquire();
            try {
                const result = await fetcher(root);
                lastGood.set(key, result);
                return result;
            } finally {
                release();
            }
        })();
        cache.set(key, { promise, expiresAt: now() + ttlMs });
        // A failed call must not poison the cache — drop the entry so the next
        // caller retries instead of sharing the rejection.
        promise.catch(() => {
            if (cache.get(key)?.promise === promise) cache.delete(key);
        });
        return promise;
    };

    const peek = (root?: string | null): BranchInfo | undefined => lastGood.get(root ?? '');

    const invalidate = (root?: string | null): void => {
        cache.delete(root ?? '');
        lastGood.delete(root ?? '');
    };

    const clear = (): void => {
        cache.clear();
        lastGood.clear();
    };

    return { list, peek, invalidate, clear, activeCount: () => active };
}

// The process-wide default cache every caller shares (one queue + one cache
// across all Code/Create engine instances, like useWorktreeOps' git chain).
const defaultCache = createGitBranchCache();

/** gitListBranches with single-flight + TTL + a global concurrency cap. */
export const cachedGitListBranches = (root?: string | null): Promise<BranchInfo> =>
    defaultCache.list(root);

/**
 * The last successful branch info for a root, synchronously and with NO TTL —
 * seed UI from this so the branch pill shows instantly on a conversation or
 * project switch, then call cachedGitListBranches to revalidate in the
 * background (stale-while-revalidate). Undefined until the root has resolved
 * once; dropped by invalidateGitBranches (which all in-app branch mutations
 * call).
 */
export const peekCachedBranches = (root?: string | null): BranchInfo | undefined =>
    defaultCache.peek(root);

/** Drop the cached branch info for a root (call after checkout/create/delete). */
export const invalidateGitBranches = (root?: string | null): void =>
    defaultCache.invalidate(root);
