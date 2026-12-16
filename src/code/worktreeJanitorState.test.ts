// Tests for what the worktree janitor remembers between runs (src/code/worktreeJanitorState.ts).
//
// Run: npx tsx src/code/worktreeJanitorState.test.ts
//
// The throttle is what keeps the background sweep from scanning a big repo on every project
// switch; "claim the slot BEFORE scanning" is what keeps the Code and Create engines (each
// mounts a worktree hook) from both scanning at once; and none of it may ever throw.

import assert from 'node:assert/strict';
import {
    JANITOR_MIN_INTERVAL_MS,
    JANITOR_RECHECK_MS,
    JANITOR_STATE_KEY,
    lastRun,
    markStarted,
    saveRun,
    shouldRunAuto,
    toStoredRun,
    type StorageLike,
} from './worktreeJanitorState';
import type { JanitorReport } from './worktreeJanitor';

const memory = (initial: Record<string, string> = {}): StorageLike & { data: Map<string, string> } => {
    const data = new Map(Object.entries(initial));
    return { data, getItem: (k) => data.get(k) ?? null, setItem: (k, v) => void data.set(k, v) };
};

const report = (over: Partial<JanitorReport> = {}): JanitorReport => ({
    root: '/work/proj',
    at: 5_000_000,
    removed: [
        { path: '/work/proj/.chatoss/worktrees/pr-1-review', name: 'pr-1-review', branch: null, kind: 'review', reason: 'idle', bytes: 3 * 1024 ** 3 },
        { path: '/work/proj/.chatoss/worktrees/chatoss-x', name: 'chatoss-x', branch: 'chatoss/x', kind: 'chat', reason: 'merged', bytes: null },
    ],
    deletedBranches: [{ branch: 'chatoss/x', sha: 'a'.repeat(40), reason: 'merged' }],
    kept: [{ path: '/p/a', name: 'a', branch: null, reason: 'used today' }],
    keptBranches: [],
    foreignCount: 2,
    clearedChatIds: [],
    errors: [],
    ...over,
});

console.log('throttle');
{
    const store = memory();
    const t0 = 1_000_000_000;
    assert.equal(shouldRunAuto(store, '/work/proj', t0), true, 'a project never swept runs');
    markStarted(store, '/work/proj', t0);
    assert.equal(shouldRunAuto(store, '/work/proj', t0 + 1000), false, 'a sweep claimed a moment ago blocks a second one (the other engine)');
    assert.equal(shouldRunAuto(store, '/work/proj', t0 + JANITOR_MIN_INTERVAL_MS - 1), false, 'still inside the interval');
    assert.equal(shouldRunAuto(store, '/work/proj', t0 + JANITOR_MIN_INTERVAL_MS), true, 'and due again at the interval');
    assert.equal(shouldRunAuto(store, '/work/other', t0 + 1000), true, 'each project has its own clock');
    assert.equal(shouldRunAuto(store, '/work/proj', t0 - 5_000), true, 'a clock that went BACKWARDS must not stall the sweep forever');
    // The same project spelled two ways on Windows is one project.
    const win = memory();
    markStarted(win, 'C:\\Work\\Proj', t0);
    assert.equal(shouldRunAuto(win, 'c:/work/proj/', t0 + 1000), false, 'Windows spellings share a key');
}

console.log('last run');
{
    const store = memory();
    markStarted(store, '/work/proj', 4_999_999);
    saveRun(store, '/work/proj', report(), 'auto');
    const run = lastRun(store, '/work/proj');
    assert.ok(run, 'a saved run is read back');
    assert.equal(run?.removedCount, 2);
    assert.equal(run?.freedBytes, 3 * 1024 ** 3, 'freed bytes sum the sizes that were known');
    assert.equal(run?.deletedBranchCount, 1);
    assert.deepEqual(run?.deletedBranches, [{ branch: 'chatoss/x', sha: 'a'.repeat(40) }], 'the tip is kept so a deletion can be undone');
    assert.equal(run?.foreignCount, 2);
    assert.equal(run?.mode, 'auto');
    assert.equal(lastRun(store, '/work/never'), null);
    // saving a run does not reset the throttle's start time
    assert.equal(shouldRunAuto(store, '/work/proj', 5_000_000), false);
    // the stored form is capped
    const many = report({ removed: Array.from({ length: 80 }, (_, i) => ({ path: `/p/${i}`, name: `w${i}`, branch: null, kind: 'chat' as const, reason: '', bytes: 1 })) });
    const stored = toStoredRun(many, 'manual');
    assert.equal(stored.removed.length, 20, 'the list is capped…');
    assert.equal(stored.removedCount, 80, '…but the count is exact');
    assert.equal(stored.freedBytes, 80);
}

console.log('damage never throws');
{
    for (const bad of ['not json', '[]', 'null', '"x"', '{"/work/proj":"oops"}', '{"/work/proj":{"startedAt":"yesterday"}}', '{"/work/proj":{"startedAt":5,"run":{"at":"x"}}}']) {
        const store = memory({ [JANITOR_STATE_KEY]: bad });
        assert.equal(typeof shouldRunAuto(store, '/work/proj', 10), 'boolean', `shouldRunAuto survives ${bad}`);
        assert.equal(lastRun(store, '/work/proj'), null, `lastRun survives ${bad}`);
        markStarted(store, '/work/proj', 10);
        saveRun(store, '/work/proj', report(), 'auto');
    }
    const throwing: StorageLike = {
        getItem: () => {
            throw new Error('SecurityError');
        },
        setItem: () => {
            throw new Error('QuotaExceededError');
        },
    };
    assert.equal(shouldRunAuto(throwing, '/work/proj', 10), true, 'unreadable state means "run" (once more than needed, never never)');
    markStarted(throwing, '/work/proj', 10);
    saveRun(throwing, '/work/proj', report(), 'auto');
    assert.equal(lastRun(throwing, '/work/proj'), null);
    assert.equal(shouldRunAuto(null, '/work/proj', 10), true);
    markStarted(undefined, '/work/proj', 10);
    saveRun(null, '/work/proj', report(), 'auto');
    assert.equal(lastRun(undefined, '/work/proj'), null);
}

console.log('bounded');
{
    const store = memory();
    for (let i = 0; i < 60; i++) markStarted(store, `/work/p${i}`, 1_000 + i);
    const kept = Object.keys(JSON.parse(store.data.get(JANITOR_STATE_KEY) ?? '{}')).length;
    assert.equal(kept, 40, 'at most 40 projects are remembered');
    assert.equal(shouldRunAuto(store, '/work/p59', 1_100), false, 'the newest survive');
}

console.log('re-check cadence');
{
    assert.ok(JANITOR_RECHECK_MS > 0 && JANITOR_RECHECK_MS <= JANITOR_MIN_INTERVAL_MS, 'an open app asks at least as often as the throttle allows a run');
    // Simulate an app left open for three days: it asks every JANITOR_RECHECK_MS, and the throttle lets a run through
    // once per JANITOR_MIN_INTERVAL_MS — the sweep keeps happening without a project being re-opened.
    const store = memory();
    let runs = 0;
    for (let t = 0; t <= 3 * 24 * 3_600_000; t += JANITOR_RECHECK_MS) {
        if (shouldRunAuto(store, '/work/proj', t)) {
            markStarted(store, '/work/proj', t);
            runs += 1;
        }
    }
    assert.equal(runs, 13, 'three days open = a run every six hours (t=0, then 12 more: 6h … 72h)');
}

console.log('\nAll worktreeJanitorState tests passed.');
