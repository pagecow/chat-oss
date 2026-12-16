// Pins the continue-previous-sub-agent decision — the pure heuristic that routes
// a new task to an existing finished sub-agent conversation instead of
// spawning fresh. Scoped to the pure module so it does not touch the shared
// orchestrationHandlers.test.ts / spawnSubagents.test.ts other sub-agents may
// edit.
//
// Run: npx tsx src/code/turn/continueSubagent.test.ts
//
// 🔴 The continue match is EXACT (normalized-title equality), NOT fuzzy
// similarity. A finished sub-agent is continued only when the new task is the
// SAME identity (a re-issue, or a surface-form variant like "Settings → Local
// Servers" vs "Settings Local Servers" that normalizes equal). A DIFFERENT
// task — even one that shares generic words ("Bump version to 1.18.2" vs the
// finished "Bump version to 1.18.1") — spawns fresh so a finished sub-agent
// never blocks a new spawn. See subagentDedupFinished.test.ts for the
// regression that pinned this.

import {
    CONTINUE_RECENT_WINDOW_MS,
    CONTINUE_TOKEN_CAP,
    estimateTokenCount,
    shouldContinueSubagent,
    type ContinueCandidate,
} from './continueSubagent';
import { normalizeSubagentTaskTitle } from '../lib/subagentNameKey';
import { createAsserts } from './testContext';

const { eq, done } = createAsserts();

const NOW = 1_000_000_000_000;

// The candidate the continue decision is offered. Its task is the SAME as the
// new task by default so the exact-identity match succeeds and the other gates
// (recency / size / status) are what the tests vary.
const candidate = (over: Partial<ContinueCandidate> = {}): ContinueCandidate => ({
    id: 'sub-1',
    task: 'Add jest tests for parser.ts',
    status: 'done',
    lastActiveAt: NOW - 1000,
    tokenCount: 10_000,
    ...over,
});

console.log('normalizeSubagentTaskTitle — the exact-identity match the decision uses');
{
    eq(
        normalizeSubagentTaskTitle('Settings → Local Servers: Ollama download link'),
        normalizeSubagentTaskTitle('Settings Local Servers: Ollama download link'),
        'surface-form variants that normalize equal are the SAME task',
    );
    eq(
        normalizeSubagentTaskTitle('Bump version to 1.18.2') === normalizeSubagentTaskTitle('Bump version to 1.18.1'),
        false,
        'different version bumps are DIFFERENT identities (shared words do not make them the same)',
    );
}

console.log('estimateTokenCount — ~4 chars per token');
{
    eq(estimateTokenCount(''), 0, 'empty string is 0 tokens');
    eq(estimateTokenCount('abcd'), 1, '4 chars is 1 token');
    eq(estimateTokenCount('abcde'), 2, '5 chars rounds up to 2 tokens');
}

console.log('shouldContinueSubagent — continues a same-task, simple re-issue');
{
    const decision = shouldContinueSubagent({
        newTask: 'Add jest tests for parser.ts', // exact same task, already finished
        newInstructions: 'Add the missing edge-case tests.',
        complexity: 'low',
        candidates: [candidate()],
        now: NOW,
    });
    eq(decision.continue, true, 'same task + simple → continue');
    eq(decision.subId, 'sub-1', 'continues the matching sub-agent');
}

console.log('shouldContinueSubagent — a surface-form variant of the same task continues');
{
    const decision = shouldContinueSubagent({
        newTask: 'Settings Local Servers: Ollama download link', // normalizes equal to the candidate's "→" form
        newInstructions: 'Fix the link.',
        complexity: 'low',
        candidates: [candidate({ id: 'sub-settings', task: 'Settings → Local Servers: Ollama download link' })],
        now: NOW,
    });
    eq(decision.continue, true, 'a normalized-equal surface-form variant is the same task → continue');
    eq(decision.subId, 'sub-settings', 'continues the matching sub-agent');
}

console.log('shouldContinueSubagent — a DIFFERENT task never continues (spawns fresh)');
{
    // Shares the word "parser" with the finished candidate but is a different
    // task identity — must spawn fresh, not continue the finished one.
    const decision = shouldContinueSubagent({
        newTask: 'Fix the parser bug',
        newInstructions: 'Fix the off-by-one in the parser.',
        complexity: 'low',
        candidates: [candidate()],
        now: NOW,
    });
    eq(decision.continue, false, 'a different task (even one sharing a word) spawns fresh');
}

// A genuinely long instruction set — over SIMPLE_INSTRUCTIONS_TOKEN_CAP tokens —
// so the "simple" branch is off and only the token-cap branch can fire.
const LONG_INSTRUCTIONS = 'x'.repeat(2500);

console.log('shouldContinueSubagent — continues a same task when the previous conversation is small');
{
    const decision = shouldContinueSubagent({
        newTask: 'Add jest tests for parser.ts', // exact same task
        newInstructions: LONG_INSTRUCTIONS,
        complexity: 'high',
        candidates: [candidate({ tokenCount: 50_000 })],
        now: NOW,
    });
    eq(decision.continue, true, 'same task + under token cap → continue even when not simple');
}

console.log('shouldContinueSubagent — does NOT continue a same task when the previous conversation is large and not simple');
{
    const decision = shouldContinueSubagent({
        newTask: 'Add jest tests for parser.ts', // exact same task
        newInstructions: LONG_INSTRUCTIONS,
        complexity: 'high',
        candidates: [candidate({ tokenCount: CONTINUE_TOKEN_CAP + 1 })],
        now: NOW,
    });
    eq(decision.continue, false, 'same task but large and not simple → fresh spawn');
}

console.log('shouldContinueSubagent — does NOT continue a stale (old) sub-agent');
{
    const decision = shouldContinueSubagent({
        newTask: 'Add jest tests for parser.ts', // exact same task, but finished too long ago
        newInstructions: 'Add them.',
        complexity: 'low',
        candidates: [candidate({ lastActiveAt: NOW - CONTINUE_RECENT_WINDOW_MS - 1 })],
        now: NOW,
    });
    eq(decision.continue, false, 'finished too long ago → fresh spawn');
}

console.log('shouldContinueSubagent — does NOT continue a failed/stopped sub-agent');
{
    // Same task identity so the status gate is what is being tested (not a
    // title mismatch): only a 'done' sub-agent is continuable.
    const failed = shouldContinueSubagent({
        newTask: 'Add jest tests for parser.ts',
        newInstructions: 'Add them.',
        complexity: 'low',
        candidates: [candidate({ status: 'failed' })],
        now: NOW,
    });
    eq(failed.continue, false, 'failed sub-agent is not continuable');
    const stopped = shouldContinueSubagent({
        newTask: 'Add jest tests for parser.ts',
        newInstructions: 'Add them.',
        complexity: 'low',
        candidates: [candidate({ status: 'stopped' })],
        now: NOW,
    });
    eq(stopped.continue, false, 'stopped sub-agent is not continuable');
}

console.log('shouldContinueSubagent — picks the most recent of several same-task candidates');
{
    const decision = shouldContinueSubagent({
        newTask: 'Add jest tests for parser.ts', // matches both candidates' task
        newInstructions: 'Add them.',
        complexity: 'low',
        candidates: [
            candidate({ id: 'sub-old', lastActiveAt: NOW - 20_000 }),
            candidate({ id: 'sub-new', lastActiveAt: NOW - 100 }),
        ],
        now: NOW,
    });
    eq(decision.continue, true, 'continues when any candidate matches');
    eq(decision.subId, 'sub-new', 'the freshest matching sub-agent wins');
}

console.log('shouldContinueSubagent — short instructions count as simple without complexity');
{
    const decision = shouldContinueSubagent({
        newTask: 'Add jest tests for parser.ts', // exact same task
        newInstructions: 'Add the missing edge-case tests.',
        complexity: undefined,
        candidates: [candidate({ tokenCount: CONTINUE_TOKEN_CAP + 1 })],
        now: NOW,
    });
    eq(decision.continue, true, 'short instructions are simple even with no complexity and a large prior conversation');
}

console.log('shouldContinueSubagent — empty candidates never continue');
{
    const decision = shouldContinueSubagent({
        newTask: 'Add jest tests for parser.ts',
        newInstructions: 'Add them.',
        complexity: 'low',
        candidates: [],
        now: NOW,
    });
    eq(decision.continue, false, 'no candidates → fresh spawn');
}

done('continueSubagent');