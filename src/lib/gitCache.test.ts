// Run: npx tsx src/lib/gitCache.test.ts
//
// Locks the three guarantees of the git branch cache (the JS half of the
// v1.9.14 launch-freeze fix):
//   1. single-flight — concurrent identical calls share ONE fetcher run;
//   2. TTL — a fresh result is reused, an expired one re-fetches;
//   3. concurrency cap — at most `maxConcurrent` fetches are in flight
//      globally; the rest queue.
// Plus: a rejection is never cached (the next caller retries), and
// invalidate() drops the entry.

import assert from 'node:assert/strict';
import { createGitBranchCache, type BranchInfo } from './gitCache';

let failures = 0;
const ok = (cond: unknown, msg: string) => {
    try {
        assert.ok(cond, msg);
    } catch (err) {
        failures += 1;
        console.error(`  ✗ ${msg}`);
        console.error('    ' + (err as Error).message);
    }
};
const eq = (actual: unknown, expected: unknown, msg: string) => {
    try {
        assert.equal(actual, expected, msg);
    } catch (err) {
        failures += 1;
        console.error(`  ✗ ${msg}`);
        console.error('    ' + (err as Error).message);
    }
};

const info = (current: string): BranchInfo => ({ current, detached: false, branches: [current] });

const tick = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

const run = async () => {
    console.log('gitCache — single-flight, TTL, and the global concurrency cap');

    // ── 1. single-flight: concurrent identical calls share one fetcher run ──
    {
        let calls = 0;
        const cache = createGitBranchCache({
            fetcher: async () => {
                calls += 1;
                await tick(20);
                return info('main');
            },
        });
        const [a, b, c] = await Promise.all([
            cache.list('/repo'),
            cache.list('/repo'),
            cache.list('/repo'),
        ]);
        eq(calls, 1, 'three concurrent identical calls run the fetcher ONCE');
        eq(a.current, 'main', 'all callers get the shared result');
        eq(b.current, 'main', 'all callers get the shared result');
        eq(c.current, 'main', 'all callers get the shared result');
        eq(cache.activeCount(), 0, 'the slot is released after the flight');
    }

    // ── 2. TTL: fresh results are reused, expired ones re-fetch ──
    {
        let calls = 0;
        let clock = 0;
        const cache = createGitBranchCache({
            ttlMs: 100,
            now: () => clock,
            fetcher: async () => {
                calls += 1;
                return info('main');
            },
        });
        await cache.list('/repo');
        await cache.list('/repo');
        eq(calls, 1, 'a call inside the TTL window is served from the cache');

        clock += 101; // TTL expired
        await cache.list('/repo');
        eq(calls, 2, 'a call after the TTL re-fetches');
    }

    // ── 3. concurrency cap: at most maxConcurrent fetches in flight ──
    {
        let inFlight = 0;
        let peak = 0;
        const cache = createGitBranchCache({
            maxConcurrent: 2,
            fetcher: async () => {
                inFlight += 1;
                peak = Math.max(peak, inFlight);
                await tick(15);
                inFlight -= 1;
                return info('main');
            },
        });
        await Promise.all([
            cache.list('/r1'),
            cache.list('/r2'),
            cache.list('/r3'),
            cache.list('/r4'),
            cache.list('/r5'),
        ]);
        eq(peak, 2, 'five concurrent calls never exceed the cap of 2');
        eq(cache.activeCount(), 0, 'all slots are released');
    }

    // ── 4. a rejection is never cached — the next caller retries ──
    {
        let calls = 0;
        const cache = createGitBranchCache({
            fetcher: async () => {
                calls += 1;
                if (calls === 1) throw new Error('GIT_TIMEOUT: git did not finish within 10s');
                return info('main');
            },
        });
        let rejected = '';
        try {
            await cache.list('/repo');
        } catch (err) {
            rejected = (err as Error).message;
        }
        ok(rejected.includes('GIT_TIMEOUT'), 'the failure reaches its caller');
        const retry = await cache.list('/repo');
        eq(retry.current, 'main', 'the retry re-fetches instead of sharing the rejection');
        eq(calls, 2, 'the failed entry was dropped from the cache');
    }

    // ── 5. invalidate() drops the entry; different roots are independent ──
    {
        let calls = 0;
        const cache = createGitBranchCache({
            fetcher: async (root) => {
                calls += 1;
                return info(root ?? 'main');
            },
        });
        await cache.list('/a');
        await cache.list('/b');
        eq(calls, 2, 'different roots are cached independently');
        cache.invalidate('/a');
        await cache.list('/a');
        eq(calls, 3, 'invalidate() forces a re-fetch for that root');
        await cache.list('/b');
        eq(calls, 3, 'the other root stays cached');
    }

    // ── 6. peek(): the stale-while-revalidate seed for the branch pill ──
    // The pill seeds from peek() so a conversation/project switch never
    // blank-loads ("…") while list() re-fetches (fix for the branch pill
    // showing "…" for seconds on machines with slow git process spawns).
    {
        let clock = 0;
        let calls = 0;
        const cache = createGitBranchCache({
            ttlMs: 100,
            now: () => clock,
            fetcher: async () => {
                calls += 1;
                await tick(20);
                return info(`b${calls}`);
            },
        });
        eq(cache.peek('/repo'), undefined, 'peek is undefined before the first success');

        await cache.list('/repo');
        eq(cache.peek('/repo')?.current, 'b1', 'peek returns the last success inside the TTL');

        clock += 101; // TTL expired — a list() here would re-fetch…
        eq(cache.peek('/repo')?.current, 'b1', 'peek still serves the stale value after TTL expiry');

        const revalidation = cache.list('/repo'); // in flight, not yet resolved
        await tick(5);
        eq(cache.peek('/repo')?.current, 'b1', 'peek serves the old value while revalidating');
        await revalidation;
        eq(cache.peek('/repo')?.current, 'b2', 'peek reflects the refreshed value afterwards');

        // A failed fetch must not clear last-good: the pill keeps the stale branch.
        let failing = 0;
        const cache2 = createGitBranchCache({
            ttlMs: 0,
            fetcher: async () => {
                failing += 1;
                if (failing > 1) throw new Error('GIT_TIMEOUT: git did not finish within 10s');
                return info('main');
            },
        });
        await cache2.list('/repo');
        await cache2.list('/repo').catch(() => {});
        eq(cache2.peek('/repo')?.current, 'main', 'peek survives a failed revalidation');

        cache2.invalidate('/repo');
        eq(cache2.peek('/repo'), undefined, 'invalidate() drops the last-good entry');
    }

    if (failures > 0) {
        console.error(`\n${failures} assertion(s) failed.`);
        process.exit(1);
    }
    console.log('\nAll gitCache tests passed.');
};

void run();
