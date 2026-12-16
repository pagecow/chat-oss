// Unit tests for queueWorktreeGit — the serialization around `git worktree add`.
//
// Run: npx tsx src/code/worktreeGitQueue.test.ts
//
// Why this exists: Orchestrate spawns sub-agents back-to-back and each one creates
// a worktree, so several `git worktree add` runs overlap on ONE repo. git takes
// repo-wide locks (.git/index.lock, .git/worktrees) and does NOT queue on them —
// the loser fails outright, its sub-agent silently falls back to the main checkout,
// and it then collides with its siblings in a single working tree. So the two
// properties below are load-bearing, not stylistic:
//
//   1. operations never overlap, no matter how they're interleaved by the caller
//   2. a FAILING operation cannot wedge the queue for the rest of the session
//      (createWorktree's whole failure mode is "fall back and keep going")

import { queueWorktreeGit } from './useWorktreeOps';

let failures = 0;
const eq = (label: string, got: unknown, want: unknown): void => {
    const ok = JSON.stringify(got) === JSON.stringify(want);
    if (!ok) failures += 1;
    console.log(`  ${ok ? '✓' : '✗'} ${label} (got ${JSON.stringify(got)}, want ${JSON.stringify(want)})`);
};

const tick = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

async function run(): Promise<void> {
    console.log('queueWorktreeGit — concurrent worktree creation is a queue, not a race');

    // Every operation records enter/exit. If any two overlapped, the log would
    // interleave (enter-a, enter-b, …) instead of pairing up.
    const log: string[] = [];
    const op = (name: string, ms: number) => async (): Promise<string> => {
        log.push(`enter-${name}`);
        await tick(ms);
        log.push(`exit-${name}`);
        return name;
    };

    // Fire all three WITHOUT awaiting in between — exactly how a batch of spawns
    // hits this — and give the first one the longest duration so a broken queue
    // would obviously interleave.
    const results = await Promise.all([
        queueWorktreeGit(op('a', 30)),
        queueWorktreeGit(op('b', 5)),
        queueWorktreeGit(op('c', 1)),
    ]);

    eq('each operation resolves to its own value', results, ['a', 'b', 'c']);
    eq('operations never overlap', log, [
        'enter-a', 'exit-a',
        'enter-b', 'exit-b',
        'enter-c', 'exit-c',
    ]);

    // A failure must reject to ITS caller and leave the queue usable. The old
    // hazard: chaining with .then(op) alone propagates the rejection down the
    // shared chain, so every later worktree creation in the session dies too.
    const boom = queueWorktreeGit(async () => {
        throw new Error("Unable to create '.git/index.lock': File exists");
    });
    let rejected = '';
    try {
        await boom;
    } catch (err) {
        rejected = (err as Error).message;
    }
    eq('the failing operation rejects to its own caller', rejected.includes('index.lock'), true);

    const afterFailure = await queueWorktreeGit(async () => 'still-working');
    eq('a failure does not wedge the queue', afterFailure, 'still-working');

    // Ordering is preserved across a failure too (the next op waits for the
    // failed one to settle, it doesn't jump ahead of it).
    const order: string[] = [];
    const first = queueWorktreeGit(async () => {
        await tick(10);
        order.push('failing');
        throw new Error('nope');
    });
    const second = queueWorktreeGit(async () => {
        order.push('following');
        return 'ok';
    });
    await Promise.allSettled([first, second]);
    eq('a following operation waits for the failing one to settle', order, ['failing', 'following']);

    if (failures > 0) {
        console.log(`\n${failures} assertion(s) failed`);
        process.exitCode = 1;
        return;
    }
    console.log('\nAll queueWorktreeGit tests passed.');
}

void run();
