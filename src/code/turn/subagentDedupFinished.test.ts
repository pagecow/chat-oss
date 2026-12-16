// 🔴 Regression test for the sub-agent spawn dedup matching FINISHED sub-agents.
//
// The bug (observed in a Create app session): the orchestrator spawned
// "Bump version to 1.18.1", it FINISHED, then the orchestrator tried to spawn
// "Bump version to 1.18.2". The spawn system's continue-previous-sub-agent
// heuristic used a FUZZY title match (titlesSimilar) against the FINISHED
// 1.18.1 sub-agent — "Bump version to 1.18.2" shares the significant words
// "bump" and "version" with "Bump version to 1.18.1" — so it "continued" the
// finished sub-agent (sent 1.18.2 as a follow-up) instead of spawning a fresh
// sub-agent. From the orchestrator's perspective no new sub-agent was created
// (fresh:false), and the behaviour repeated even after the title was varied.
//
// The contract this test pins: a FINISHED sub-agent must NEVER block a new
// spawn with a DIFFERENT task identity. The continue-previous path may only
// route to a finished sub-agent when the new task is EXACTLY (normalized) the
// same task — never on a fuzzy/similarity match. Meanwhile the dedup helpers
// that gate the RUNNING case (isActiveSpawnStatus, the registry key) keep
// their existing behaviour so a genuinely in-flight duplicate still dedupes.
//
// Run: npx tsx src/code/turn/subagentDedupFinished.test.ts

import {
    shouldContinueSubagent,
    estimateTokenCount,
    CONTINUE_TOKEN_CAP,
    type ContinueCandidate,
} from './continueSubagent';
import { isActiveSpawnStatus, normalizeSubagentTaskTitle, subagentRegistryKey } from '../lib/subagentNameKey';
import { createAsserts } from './testContext';

const { eq, done } = createAsserts();

const NOW = 1_000_000_000_000;

const finishedCandidate = (over: Partial<ContinueCandidate> = {}): ContinueCandidate => ({
    id: 'sub-1181',
    task: 'Bump version to 1.18.1',
    status: 'done',
    lastActiveAt: NOW - 1000, // finished ~1s ago — well within the recency window
    tokenCount: 5_000,
    ...over,
});

// ---------------------------------------------------------------------------
// THE BUG: a finished "Bump version to 1.18.1" must NOT block a new
// "Bump version to 1.18.2" spawn. The two are DIFFERENT tasks (different
// version numbers) that merely share the generic words "bump" / "version".
// A fresh sub-agent must be spawned.
// ---------------------------------------------------------------------------
console.log('finished 1.18.1 + new 1.18.2 → spawn fresh (NOT continued)');
{
    const decision = shouldContinueSubagent({
        newTask: 'Bump version to 1.18.2',
        newInstructions: 'Bump the app version to 1.18.2 in package.json and tauri.conf.json.',
        candidates: [finishedCandidate()],
        now: NOW,
    });
    eq(decision.continue, false, 'a finished sub-agent with a different title never blocks a new spawn');
    eq(decision.subId, undefined, 'no sub-agent id is handed back — the engine spawns fresh');
}

// The same failure with an even more generic shared-word title: "Bump version
// to 1.18.2" vs a finished "Bump version to 1.18.1". Normalized, the version
// digits differ, so the identities are different.
console.log('normalized identities differ → spawn fresh');
{
    eq(
        normalizeSubagentTaskTitle('Bump version to 1.18.2'),
        'bump version to 1 18 2',
        '1.18.2 normalizes with the dots stripped',
    );
    eq(
        normalizeSubagentTaskTitle('Bump version to 1.18.1'),
        'bump version to 1 18 1',
        '1.18.1 normalizes with the dots stripped',
    );
    eq(
        normalizeSubagentTaskTitle('Bump version to 1.18.2') === normalizeSubagentTaskTitle('Bump version to 1.18.1'),
        false,
        'the two version-bump titles are DIFFERENT identities after normalization',
    );
}

// Even a totally different rewording ("Bump to 1.18.2") that still shares the
// generic word "bump" must not be swallowed by the finished 1.18.1 sub-agent.
console.log('finished 1.18.1 + reworded new "Bump to 1.18.2" → spawn fresh');
{
    const decision = shouldContinueSubagent({
        newTask: 'Bump to 1.18.2',
        newInstructions: 'Bump to 1.18.2.',
        candidates: [finishedCandidate()],
        now: NOW,
    });
    eq(decision.continue, false, 'a reworded but different task is not a continuation of the finished one');
}

// A finished sub-agent must not block even when the new task is "simple"
// (short instructions) — simplicity only matters once the identity is an
// exact match, not as a license to fuzzy-match a different task.
console.log('finished 1.18.1 + simple new 1.18.2 → still spawn fresh');
{
    const decision = shouldContinueSubagent({
        newTask: 'Bump version to 1.18.2',
        newInstructions: 'Bump to 1.18.2.', // well under the simple-instructions cap
        complexity: 'low',
        candidates: [finishedCandidate()],
        now: NOW,
    });
    eq(decision.continue, false, 'simplicity never rescues a non-matching finished sub-agent');
}

// A FAILED or STOPPED finished sub-agent must also never block — those are
// retries (resume_of / repair_of), not continuations.
console.log('failed/stopped sub-agents never block a new spawn');
{
    const failed = shouldContinueSubagent({
        newTask: 'Bump version to 1.18.2',
        newInstructions: 'Bump to 1.18.2.',
        complexity: 'low',
        candidates: [finishedCandidate({ status: 'failed' })],
        now: NOW,
    });
    eq(failed.continue, false, 'a failed sub-agent never blocks');
    const stopped = shouldContinueSubagent({
        newTask: 'Bump version to 1.18.2',
        newInstructions: 'Bump to 1.18.2.',
        complexity: 'low',
        candidates: [finishedCandidate({ status: 'stopped' })],
        now: NOW,
    });
    eq(stopped.continue, false, 'a stopped sub-agent never blocks');
}

// ---------------------------------------------------------------------------
// THE FIX PRESERVES: an EXACT (normalized) re-issue of a finished task CAN
// still continue — that is the legitimate same-task follow-up case the
// continue-previous feature exists for (the orchestrator re-issues the same
// task and the finished sub-agent's context is worth keeping). This is NOT
// the bug: the bug is a DIFFERENT title matching.
// ---------------------------------------------------------------------------
console.log('exact (normalized) re-issue of a finished task → may continue');
{
    // Same title, slightly different surface form (arrow vs space) that
    // normalizes to the SAME identity — this is a genuine same-task re-issue.
    const decision = shouldContinueSubagent({
        newTask: 'Bump version to 1.18.1', // exact same task, already finished
        newInstructions: 'Bump to 1.18.1 again, the publish failed.',
        candidates: [finishedCandidate()],
        now: NOW,
    });
    eq(decision.continue, true, 'an exact same-task re-issue still continues (keeps context)');
    eq(decision.subId, 'sub-1181', 'it continues the matching finished sub-agent');
}

console.log('near-identical surface form that normalizes to the same task → may continue');
{
    // "Settings → Local Servers…" and "Settings Local Servers…" normalize to
    // the SAME string — a genuine same-task re-issue across surface forms.
    const decision = shouldContinueSubagent({
        newTask: 'Settings Local Servers: Ollama download link',
        newInstructions: 'Fix the Ollama download link.',
        complexity: 'low',
        candidates: [
            finishedCandidate({
                id: 'sub-settings',
                task: 'Settings → Local Servers: Ollama download link',
            }),
        ],
        now: NOW,
    });
    eq(decision.continue, true, 'a normalized-equal re-issue (different surface form) still continues');
    eq(decision.subId, 'sub-settings', 'it continues the matching finished sub-agent');
}

// ---------------------------------------------------------------------------
// RUNNING DUPLICATES STILL DEDUP. The continue-previous path only ever sees
// FINISHED sub-agents (the engine skips running/awaiting ones before building
// candidates). The RUNNING-duplicate dedup is a separate path gated by
// isActiveSpawnStatus — this asserts those helpers still treat only
// running/awaiting as in flight, so a genuinely in-flight duplicate is still
// handed back (fresh:false) instead of double-spawned.
// ---------------------------------------------------------------------------
console.log('isActiveSpawnStatus — only running/awaiting is in flight (running dedup preserved)');
{
    eq(isActiveSpawnStatus('running'), true, 'running is active — a running duplicate still dedupes');
    eq(isActiveSpawnStatus('awaiting'), true, 'awaiting is active — a parked duplicate still dedupes');
    eq(isActiveSpawnStatus('done'), false, 'done never blocks');
    eq(isActiveSpawnStatus('failed'), false, 'failed never blocks');
    eq(isActiveSpawnStatus('stopped'), false, 'stopped never blocks');
}

console.log('subagentRegistryKey — different version bumps are different keys (no cross-session collision)');
{
    const key1181 = subagentRegistryKey({ task: 'Bump version to 1.18.1', projectRoot: '/repo' });
    const key1182 = subagentRegistryKey({ task: 'Bump version to 1.18.2', projectRoot: '/repo' });
    eq(key1181, 'task:bump version to 1 18 1|/repo', '1.18.1 has its own registry key');
    eq(key1182, 'task:bump version to 1 18 2|/repo', '1.18.2 has a different registry key');
    eq(key1181 === key1182, false, 'the two version bumps do NOT collide in the cross-session registry');
}

// Sanity: estimateTokenCount is used by the simple-instructions branch.
console.log('estimateTokenCount — sanity');
{
    eq(estimateTokenCount('Bump to 1.18.2.') > 0, true, 'a short instruction is non-zero tokens');
    eq(estimateTokenCount('Bump to 1.18.2.') < 500, true, 'and well under the simple cap (so the simple branch is exercised above)');
    eq(500 <= CONTINUE_TOKEN_CAP, true, 'the simple cap is below the conversation cap');
}

done('subagentDedupFinished');