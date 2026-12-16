// Run: npx tsx src/lib/launchAutoMerge.test.ts
//
// The engine-auto-merge decision (lib/launchAutoMerge.ts). Worth pinning
// precisely because the real trigger is expensive and unrepeatable: a live
// coding CLI finishing a real turn against the user's own paid models. The
// 2026-09-03 postmortem is what put this decision in the engine at all — the
// orchestrator used to read each agent's transcript and call
// merge_terminal_agent itself, which was 46% of its tool calls that session.

import assert from 'node:assert/strict';
import { shouldAutoMerge, type AutoMergeInput } from './launchAutoMerge';

/** A finished agent with everything in place — the one case that merges. */
const finished = (over: Partial<AutoMergeInput> = {}): AutoMergeInput => ({
    status: 'idle',
    previousStatus: 'working',
    branch: 'launch/fix-thing',
    worktreePath: '/repo/.chatoss/worktrees/launch-fix-thing',
    autoMergeRunning: false,
    taskSubmitted: true,
    armed: true,
    ...over,
});

assert.equal(shouldAutoMerge(finished()), true, 'a working agent that goes idle is merged');

// ── 0. ARMED — the transition guard is not enough on its own ─────────────────
// 🔴 `previousStatus !== 'idle'` stops a STATIONARY idle card re-merging every
// tick, but a status that OSCILLATES re-enters idle over and over, and it does:
// the quiet clock switches sources whenever a repaint arrives and the debounced
// screen read goes stale, so a parked agent flips working→idle→working. The user
// watched "Auto-merged into main when it finished." reappear again and again
// under two terminals — one `git merge` of an already-merged branch per cycle.
// A merge disarms; only a SEND (more work) re-arms.
assert.equal(
    shouldAutoMerge(finished({ armed: false })),
    false,
    'an agent already auto-merged is NOT merged again when it re-enters idle',
);
assert.equal(
    shouldAutoMerge(finished({ armed: true })),
    true,
    'and it IS merged again once something has been sent to it',
);

// ── 1. The TRANSITION, not the status ────────────────────────────────────────
// 🔴 The status ticker re-derives every agent's status every 400ms. Keyed on the
// status alone, an idle card would be committed and merged ~150 times a minute.
assert.equal(
    shouldAutoMerge(finished({ previousStatus: 'idle' })),
    false,
    'an agent that was ALREADY idle is not re-merged on the next tick',
);
// A second round IS wanted after the agent goes back to work — that is a
// follow-up turn's new work, and the transition is what re-arms it.
assert.equal(
    shouldAutoMerge(finished({ previousStatus: 'working' })),
    true,
    'idle again AFTER working merges the follow-up turn\'s work',
);
assert.equal(shouldAutoMerge(finished({ previousStatus: 'starting' })), true, 'starting → idle counts as finishing');
assert.equal(
    shouldAutoMerge(finished({ previousStatus: 'needs-input' })),
    true,
    'an agent that was answered and then finished is merged',
);

// ── 2. Only a finished agent ─────────────────────────────────────────────────
// Merging a WORKING agent captures half-written files and reads as success —
// the failure the manual merge tool has always refused, kept here too.
for (const status of ['working', 'starting', 'needs-input', 'error-loop', 'degenerate', 'exited'] as const) {
    assert.equal(
        shouldAutoMerge(finished({ status, previousStatus: 'working' })),
        false,
        `${status} is not a completion signal`,
    );
}
// 🔴 `exited` deserves a word: a crashed or killed agent may well hold real work,
// but it did NOT report a finished turn, so the engine does not merge it silently.
// It stays the orchestrator's explicit call via merge_terminal_agent — which is
// why that tool still exists.

// ── 3. Nothing to merge from ─────────────────────────────────────────────────
assert.equal(
    shouldAutoMerge(finished({ branch: null })),
    false,
    'an agent in the main checkout has no branch of its own to merge',
);
assert.equal(
    shouldAutoMerge(finished({ worktreePath: null })),
    false,
    'a worktree already removed cannot hold anything new',
);

// ── 4. No concurrent merges ──────────────────────────────────────────────────
// Two `git merge` runs in one checkout race; git serializes nothing itself, so
// the loser just fails (the same reason worktree creation is queued).
assert.equal(
    shouldAutoMerge(finished({ autoMergeRunning: true })),
    false,
    'an agent already mid-merge is not merged again',
);

// ── 5. Never on behalf of an agent that never got its task ───────────────────
// The status machine returns `starting` for "quiet and nothing submitted", so
// this should be unreachable — which is exactly why it is asserted: committing
// and merging a worktree for an agent that did nothing is the worst outcome
// available, and a future change to the status rules must fail here.
assert.equal(
    shouldAutoMerge(finished({ taskSubmitted: false })),
    false,
    'an agent that never received its task is never merged',
);

console.log('All launchAutoMerge tests passed.');
