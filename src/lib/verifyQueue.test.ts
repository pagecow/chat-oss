// Unit tests for the heavy-verification gate.
//
// Run: npx tsx src/lib/verifyQueue.test.ts
//
// Two things need pinning. First the CLASSIFIER: gating a cheap command
// serializes work for nothing, and missing a real test runner defeats the whole
// point — and both failures are invisible at runtime (you just get a slow, or an
// overloaded, machine). Second the SEMAPHORE's release discipline: a leaked or
// double-counted slot permanently changes the ceiling for the rest of the
// session, which is exactly the kind of bug that only shows up as "why is
// everything queued behind nothing?" hours later.

import assert from 'node:assert/strict';
import {
    acquireVerifySlot,
    isHeavyVerifyCommand,
    verifyQueueState,
    verifySlotLimit,
} from './verifyQueue';

let failures = 0;
const check = (name: string, fn: () => void | Promise<void>): Promise<void> =>
    Promise.resolve()
        .then(fn)
        .then(
            () => console.log(`  ok  ${name}`),
            (err) => {
                failures += 1;
                console.error(`FAIL  ${name}\n      ${err instanceof Error ? err.message : String(err)}`);
            },
        );

const deferred = (): { promise: Promise<void>; resolve: () => void } => {
    let resolve!: () => void;
    const promise = new Promise<void>((r) => {
        resolve = r;
    });
    return { promise, resolve };
};

async function main(): Promise<void> {
    // A semaphore bug shows up as a HANG, not a failed assertion, so cap the whole
    // run — a wedged queue should fail loudly in seconds, not sit until the caller's
    // timeout kills it with no output.
    const watchdog = setTimeout(() => {
        console.error('FAIL  timed out — a slot was never granted (queue is wedged).');
        process.exit(1);
    }, 20000);
    watchdog.unref?.();

    // ── The classifier ──────────────────────────────────────────────────────
    await check('type-checks and test runners are heavy', () => {
        for (const cmd of [
            'npx tsc --noEmit',
            'npm run typecheck',
            'npx vitest run',
            'npm test',
            'pnpm run build',
            'yarn e2e',
            'npx playwright test',
            'cargo test',
            'cargo clippy --all-targets',
            'go test ./...',
            'pytest -q',
            'npx tsx src/lib/outputGuard.test.ts',
            'npx vite build',
        ]) {
            assert.equal(isHeavyVerifyCommand(cmd), true, `should be heavy: ${cmd}`);
        }
    });

    await check('ordinary inspection commands are NOT gated', () => {
        for (const cmd of [
            'git status --porcelain',
            'git diff --name-only main...HEAD',
            'ls -la src',
            'grep -rn "foo" src',
            'cat package.json',
            'node -p process.arch',
            'npm install',
            'npm ci',
            'echo hello > file.txt',
            'mkdir -p src/new',
        ]) {
            assert.equal(isHeavyVerifyCommand(cmd), false, `should NOT be heavy: ${cmd}`);
        }
    });

    // Installing a test runner is not RUNNING one. The runner patterns match a
    // bare tool name anywhere in the string, so without an explicit
    // package-management exclusion these get gated and an install queues behind
    // other agents' test suites.
    await check('installing a test runner is not a verification run', () => {
        for (const cmd of [
            'npm install --save-dev vitest',
            'npm i -D jest',
            'yarn add --dev playwright',
            'pnpm add vitest',
            'bun add -d vitest',
            'npm uninstall jest',
            'npm update vitest',
        ]) {
            assert.equal(isHeavyVerifyCommand(cmd), false, `should NOT be heavy: ${cmd}`);
        }
    });

    // …but the exclusion must not punch a hole in the real cases.
    await check('the install exclusion does not swallow genuine runs', () => {
        for (const cmd of ['npm test', 'npm run test', 'npx vitest run', 'npm run build']) {
            assert.equal(isHeavyVerifyCommand(cmd), true, `should still be heavy: ${cmd}`);
        }
    });

    await check('slot limit is at least 1 and never above the cap', () => {
        const limit = verifySlotLimit();
        assert.ok(limit >= 1, `limit should be >= 1, got ${limit}`);
        assert.ok(limit <= 3, `limit should be <= 3, got ${limit}`);
    });

    // ── The semaphore ───────────────────────────────────────────────────────
    await check('a slot is accounted for while held and returned on release', async () => {
        const before = verifyQueueState().active;
        const slot = await acquireVerifySlot();
        assert.equal(verifyQueueState().active, before + 1, 'active should rise while held');
        slot.release();
        assert.equal(verifyQueueState().active, before, 'active should return to baseline');
    });

    await check('double release cannot inflate the ceiling', async () => {
        const before = verifyQueueState().active;
        const slot = await acquireVerifySlot();
        slot.release();
        slot.release();
        slot.release();
        assert.equal(verifyQueueState().active, before, 'repeat releases must be no-ops');
    });

    await check('demand over the limit queues, then drains as slots free', async () => {
        const limit = verifySlotLimit();
        const held: { release: () => void }[] = [];
        for (let i = 0; i < limit; i += 1) held.push(await acquireVerifySlot());
        assert.equal(verifyQueueState().active, limit, 'should be saturated');

        // One more must NOT proceed while every slot is taken.
        let granted = false;
        const gate = deferred();
        void acquireVerifySlot().then((slot) => {
            granted = true;
            held.push(slot);
            gate.resolve();
        });
        await new Promise((r) => setTimeout(r, 20));
        assert.equal(granted, false, 'the over-limit waiter must block');
        assert.equal(verifyQueueState().waiting, 1, 'it should be queued');

        // Freeing one slot hands it to the waiter.
        held.shift()!.release();
        await gate.promise;
        assert.equal(granted, true, 'the waiter should be granted a freed slot');

        for (const slot of held) slot.release();
        assert.equal(verifyQueueState().active, 0, 'everything released');
        assert.equal(verifyQueueState().waiting, 0, 'nothing left queued');
    });

    await check('waiters are granted in FIFO order', async () => {
        const limit = verifySlotLimit();
        const held: { release: () => void }[] = [];
        for (let i = 0; i < limit; i += 1) held.push(await acquireVerifySlot());

        const order: number[] = [];
        const waiters = [0, 1, 2].map((i) =>
            acquireVerifySlot().then((slot) => {
                order.push(i);
                return slot;
            }),
        );
        await new Promise((r) => setTimeout(r, 20));
        assert.equal(order.length, 0, 'nothing should be granted while saturated');

        // Drain by CASCADE: free one slot to wake the head of the queue, then hand
        // that same slot straight to the next waiter. Releasing only the initial
        // holders would deadlock whenever there are more waiters than slots (with a
        // limit of 2, the third waiter would never be granted) — which is exactly
        // how the first version of this test hung instead of failing.
        for (let i = 0; i < waiters.length; i += 1) {
            if (i === 0) held.shift()!.release();
            const slot = await waiters[i];
            slot.release();
        }
        assert.deepEqual(order, [0, 1, 2], 'should drain in arrival order');

        for (const slot of held) slot.release();
        assert.equal(verifyQueueState().active, 0, 'all slots returned');
        assert.equal(verifyQueueState().waiting, 0, 'nothing left queued');
    });

    clearTimeout(watchdog);
    if (failures > 0) {
        console.error(`\n${failures} check(s) failed.`);
        process.exit(1);
    }
    console.log('\nAll verifyQueue checks passed.');
}

void main();
