// Unit tests for the PR-review checkout helpers (src/lib/reviewCheckouts.ts).
//
// Run: npx tsx src/lib/reviewCheckouts.test.ts
//
// The invariants that matter: ONLY the exact layout `pr_checkout` makes is recognised
// (a person's own worktree that happens to be called pr-5-review is never claimed),
// the lease store tolerates every kind of damage (a lease is a hint — losing one must
// never break a review), and a Windows path matches its lease however it is spelled.

import assert from 'node:assert/strict';
import {
    REVIEW_LEASE_STORAGE_KEY,
    dropLeasesExcept,
    leaseFor,
    parseReviewCheckoutPath,
    readLeases,
    touchLease,
    type LeaseStorage,
} from './reviewCheckouts';

const memoryStorage = (initial: Record<string, string> = {}): LeaseStorage & { data: Map<string, string> } => {
    const data = new Map(Object.entries(initial));
    return {
        data,
        getItem: (key) => data.get(key) ?? null,
        setItem: (key, value) => {
            data.set(key, value);
        },
    };
};

console.log('parseReviewCheckoutPath — only the layout pr_checkout creates');
{
    assert.deepEqual(parseReviewCheckoutPath('/work/app/.chatoss/worktrees/pr-85-review'), { number: 85 });
    assert.deepEqual(parseReviewCheckoutPath('/work/app/.chatoss/worktrees/pr-85-review/'), { number: 85 }, 'a trailing slash is fine');
    assert.deepEqual(parseReviewCheckoutPath('C:\\work\\app\\.chatoss\\worktrees\\pr-7-review'), { number: 7 }, 'a Windows path with backslashes');
    assert.deepEqual(parseReviewCheckoutPath('C:/work/app/.chatoss/worktrees/pr-7-review'), { number: 7 }, 'and with forward slashes');
    assert.equal(parseReviewCheckoutPath('/work/app/.chatoss/worktrees/chatoss-app-ab12cd34'), null, 'a chat worktree is not a review checkout');
    assert.equal(parseReviewCheckoutPath('/work/app/worktrees/pr-85-review'), null, 'it must sit under .chatoss/worktrees');
    assert.equal(parseReviewCheckoutPath('/work/app/.chatoss/other/pr-85-review'), null, 'the parent folder must be exactly worktrees');
    assert.deepEqual(parseReviewCheckoutPath('/work/app/.chatoss/worktrees/pr-85-review-convo-1'), { number: 85 }, 'a parallel reviewer checkout is recognised for cleanup');
    assert.equal(parseReviewCheckoutPath('/work/app/.chatoss/worktrees/pr-85-review-COPY'), null, 'only the lowercase conversation-safe suffix is claimed');
    assert.equal(parseReviewCheckoutPath('/work/app/.chatoss/worktrees/pr--review'), null, 'a number is required');
    assert.equal(parseReviewCheckoutPath('/work/app/.chatoss/worktrees/pr-0-review'), null, 'PR numbers start at 1');
    assert.equal(parseReviewCheckoutPath('/work/app/.chatoss/worktrees/pr-85abc-review'), null, 'digits only');
    assert.equal(parseReviewCheckoutPath('pr-85-review'), null, 'a bare folder name has no .chatoss parent');
    assert.equal(parseReviewCheckoutPath(''), null, 'empty');
    assert.deepEqual(
        parseReviewCheckoutPath('/work/app/.chatoss/worktrees/chatoss-app-1/.chatoss/worktrees/pr-3-review'),
        { number: 3 },
        'a NESTED review checkout (made by the old nesting bug) is still recognised, so it can be cleaned up',
    );
}

console.log('leases — touch / read / lookup');
{
    const storage = memoryStorage();
    assert.deepEqual(readLeases(storage), {}, 'an empty store has no leases');
    touchLease(storage, '/work/app/.chatoss/worktrees/pr-85-review', 'a'.repeat(40), 1_000);
    touchLease(storage, '/work/app/.chatoss/worktrees/pr-90-review', 'b'.repeat(40), 2_000);
    const leases = readLeases(storage);
    assert.equal(Object.keys(leases).length, 2, 'two checkouts, two leases');
    assert.deepEqual(leaseFor(leases, '/work/app/.chatoss/worktrees/pr-85-review'), { at: 1_000, sha: 'a'.repeat(40) });
    touchLease(storage, '/work/app/.chatoss/worktrees/pr-85-review', 'c'.repeat(40), 5_000);
    assert.deepEqual(leaseFor(readLeases(storage), '/work/app/.chatoss/worktrees/pr-85-review'), { at: 5_000, sha: 'c'.repeat(40) }, 'touching again refreshes the same lease');
    assert.equal(Object.keys(readLeases(storage)).length, 2, 'and does not add a second one');
    assert.equal(leaseFor(readLeases(storage), '/work/app/.chatoss/worktrees/pr-1-review'), null, 'an unknown checkout has no lease');

    // The same Windows location, spelled three ways, is ONE lease.
    const win = memoryStorage();
    touchLease(win, 'C:\\Work\\App\\.chatoss\\worktrees\\pr-7-review', 'd'.repeat(40), 9_000);
    for (const spelling of ['C:/Work/App/.chatoss/worktrees/pr-7-review', 'c:/work/app/.chatoss/worktrees/pr-7-review', 'C:\\Work\\App\\.chatoss\\worktrees\\pr-7-review\\']) {
        assert.equal(leaseFor(readLeases(win), spelling)?.at, 9_000, `Windows spelling ${spelling} finds the lease`);
    }
}

console.log('leases — damage never throws');
{
    assert.deepEqual(readLeases(null), {}, 'no storage');
    assert.deepEqual(readLeases(undefined), {}, 'undefined storage');
    assert.deepEqual(readLeases(memoryStorage({ [REVIEW_LEASE_STORAGE_KEY]: 'not json {' })), {}, 'corrupt JSON');
    assert.deepEqual(readLeases(memoryStorage({ [REVIEW_LEASE_STORAGE_KEY]: '[1,2,3]' })), {}, 'an array');
    assert.deepEqual(readLeases(memoryStorage({ [REVIEW_LEASE_STORAGE_KEY]: '"text"' })), {}, 'a string');
    assert.deepEqual(readLeases(memoryStorage({ [REVIEW_LEASE_STORAGE_KEY]: 'null' })), {}, 'null');
    const mixed = memoryStorage({
        [REVIEW_LEASE_STORAGE_KEY]: JSON.stringify({ good: { at: 5, sha: 'x' }, noAt: { sha: 'x' }, badAt: { at: 'soon', sha: 'x' }, nan: { at: null, sha: 'x' }, noSha: { at: 1 }, junk: 7 }),
    });
    assert.deepEqual(Object.keys(readLeases(mixed)), ['good'], 'malformed entries are dropped, good ones survive');

    const throwingGet: LeaseStorage = {
        getItem: () => {
            throw new Error('SecurityError');
        },
        setItem: () => undefined,
    };
    assert.deepEqual(readLeases(throwingGet), {}, 'a throwing getItem is "no leases"');
    touchLease(throwingGet, '/a/.chatoss/worktrees/pr-1-review', 'e'.repeat(40), 1);

    const throwingSet: LeaseStorage = {
        getItem: () => null,
        setItem: () => {
            throw new Error('QuotaExceededError');
        },
    };
    touchLease(throwingSet, '/a/.chatoss/worktrees/pr-1-review', 'e'.repeat(40), 1);
    dropLeasesExcept(throwingSet, []);
    touchLease(null, '/a/.chatoss/worktrees/pr-1-review', 'e'.repeat(40), 1);
    dropLeasesExcept(undefined, []);
}

console.log('leases — the store stays bounded and tracks what is on disk');
{
    const storage = memoryStorage();
    for (let i = 1; i <= 260; i++) touchLease(storage, `/p/.chatoss/worktrees/pr-${i}-review`, 'f'.repeat(40), i * 1_000);
    const leases = readLeases(storage);
    assert.equal(Object.keys(leases).length, 200, 'capped at 200 leases');
    assert.ok(leaseFor(leases, '/p/.chatoss/worktrees/pr-260-review'), 'the NEWEST survive the cap');
    assert.equal(leaseFor(leases, '/p/.chatoss/worktrees/pr-1-review'), null, 'the oldest are the ones dropped');

    const small = memoryStorage();
    touchLease(small, '/p/.chatoss/worktrees/pr-1-review', '1'.repeat(40), 1);
    touchLease(small, '/p/.chatoss/worktrees/pr-2-review', '2'.repeat(40), 2);
    touchLease(small, '/p/.chatoss/worktrees/pr-3-review', '3'.repeat(40), 3);
    dropLeasesExcept(small, ['/p/.chatoss/worktrees/pr-2-review']);
    assert.deepEqual(Object.keys(readLeases(small)), ['/p/.chatoss/worktrees/pr-2-review'], 'leases for checkouts that no longer exist are forgotten');
    const before = small.data.get(REVIEW_LEASE_STORAGE_KEY);
    dropLeasesExcept(small, ['/p/.chatoss/worktrees/pr-2-review']);
    assert.equal(small.data.get(REVIEW_LEASE_STORAGE_KEY), before, 'nothing to forget → nothing rewritten');
}

console.log('\nAll reviewCheckouts tests passed.');
