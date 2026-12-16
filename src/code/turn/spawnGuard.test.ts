// Unit tests for the Orchestrate spawn guard (Bug B): the pure decision
// helper that stops an orchestrator turn from ending while planned "Task …"
// steps were never spawned.
//
// Run: npx tsx src/code/turn/spawnGuard.test.ts
//
// The engine wiring (useChat.ts) can't run outside a live React hook +
// Tauri bridge, but the decision it makes at the turn-end path can — same
// rationale as pendingSubagents.test.ts / stuckLoop.test.ts.

import {
    countUnsentTaskSteps,
    isSpawnIntentStep,
    SPAWN_GUARD_MAX_CONTINUATIONS,
    spawnGuardDecision,
    type SpawnGuardStep,
} from './spawnGuard';

let failures = 0;
const assert = (cond: boolean, label: string) => {
    if (cond) {
        console.log(`  ✓ ${label}`);
    } else {
        failures += 1;
        console.error(`  ✗ ${label}`);
    }
};
const eq = (actual: unknown, expected: unknown, label: string) =>
    assert(
        actual === expected,
        `${label} (got ${JSON.stringify(actual)}, want ${JSON.stringify(expected)})`,
    );

const step = (label: string, status: string): SpawnGuardStep => ({ label, status });

console.log('isSpawnIntentStep — only in_progress "Task …" steps are spawn-intent');
{
    eq(isSpawnIntentStep(step('Task 1: Fix the gate', 'in_progress')), true, 'in_progress Task step');
    eq(isSpawnIntentStep(step('Task 2: Fix the guard', 'running')), true, 'internal "running" spelling counts');
    eq(isSpawnIntentStep(step('  Task 3: padded label', 'in_progress')), true, 'leading whitespace is trimmed');
    eq(isSpawnIntentStep(step('Task 1: Fix the gate', 'completed')), false, 'completed Task step is not spawn-intent');
    eq(isSpawnIntentStep(step('Task 1: Fix the gate', 'pending')), false, 'pending Task step is not spawn-intent');
    eq(isSpawnIntentStep(step('Git commit', 'in_progress')), false, 'non-Task in_progress step is ignored');
    eq(isSpawnIntentStep(step('Cut full release', 'in_progress')), false, 'release step is ignored');
    eq(isSpawnIntentStep(step('task 1: lowercase', 'in_progress')), false, 'lowercase "task" is not a Task step');
}

console.log('countUnsentTaskSteps — planned in_progress Task steps minus spawns');
{
    const steps = [
        step('Task 1: A', 'in_progress'),
        step('Task 2: B', 'in_progress'),
        step('Task 3: C', 'in_progress'),
        step('Git commit', 'in_progress'),
        step('Task 4: D', 'completed'),
    ];
    eq(countUnsentTaskSteps(steps, 1), 2, '3 planned, 1 spawned → 2 unsent');
    eq(countUnsentTaskSteps(steps, 3), 0, '3 planned, 3 spawned → 0 unsent');
    eq(countUnsentTaskSteps(steps, 5), 0, 'more spawns than planned → 0 (never negative)');
    eq(countUnsentTaskSteps(undefined, 0), 0, 'no plan → 0');
    eq(countUnsentTaskSteps([], 0), 0, 'empty plan → 0');
    eq(countUnsentTaskSteps([step('Git commit', 'in_progress')], 0), 0, 'only non-Task steps → 0');
}

console.log('spawnGuardDecision — force-continue only when unsent Task steps remain');
{
    const planned = [
        step('Task 1: A', 'in_progress'),
        step('Task 2: B', 'in_progress'),
        step('Task 3: C', 'in_progress'),
    ];
    // No Task steps → don't force.
    const noTasks = spawnGuardDecision({ steps: [step('Git commit', 'in_progress')], spawnCount: 0, forcedContinuations: 0 });
    eq(noTasks.forceContinue, false, 'no Task steps → no force');
    eq(noTasks.capReached, false, 'no Task steps → no cap note');
    // All spawned → don't force.
    const allSpawned = spawnGuardDecision({ steps: planned, spawnCount: 3, forcedContinuations: 0 });
    eq(allSpawned.forceContinue, false, 'all spawned → no force');
    eq(allSpawned.unsentTaskSteps, 0, 'all spawned → 0 unsent');
    // Non-Task in_progress steps ignored.
    const mixed = spawnGuardDecision({
        steps: [...planned, step('Git commit', 'in_progress'), step('Cut full release', 'in_progress')],
        spawnCount: 3,
        forcedContinuations: 0,
    });
    eq(mixed.forceContinue, false, 'non-Task in_progress steps are ignored');
    // 3 planned, 1 spawned → force with a message naming the shortfall.
    const short = spawnGuardDecision({ steps: planned, spawnCount: 1, forcedContinuations: 0 });
    eq(short.forceContinue, true, '1 of 3 spawned → force');
    eq(short.unsentTaskSteps, 2, '2 unsent');
    eq(short.capReached, false, 'cap not reached');
    assert(short.message?.includes('2 unsent Task steps') === true, 'message names the unsent count');
    assert(short.message?.includes('only spawned 1 sub-agent') === true, 'message names the spawn count');
    assert(short.message?.includes('spawn_subagent') === true, 'message names the tool to call');
    // Singular wording.
    const one = spawnGuardDecision({ steps: [step('Task 1: A', 'in_progress')], spawnCount: 0, forcedContinuations: 0 });
    assert(one.message?.includes('1 unsent Task step') === true, 'singular step wording');
    assert(one.message?.includes('only spawned 0 sub-agents') === true, 'zero spawns wording');
}

console.log('spawnGuardDecision — loop-safety cap');
{
    const planned = [step('Task 1: A', 'in_progress'), step('Task 2: B', 'in_progress')];
    // Under the cap → force.
    const under = spawnGuardDecision({ steps: planned, spawnCount: 0, forcedContinuations: SPAWN_GUARD_MAX_CONTINUATIONS - 1 });
    eq(under.forceContinue, true, 'one below the cap → force');
    // At the cap → don't force, report the cap.
    const atCap = spawnGuardDecision({ steps: planned, spawnCount: 0, forcedContinuations: SPAWN_GUARD_MAX_CONTINUATIONS });
    eq(atCap.forceContinue, false, 'at the cap → no force (never loop forever)');
    eq(atCap.capReached, true, 'cap reached is reported');
    eq(atCap.unsentTaskSteps, 2, 'unsent count still reported at the cap');
    eq(atCap.message, undefined, 'no continuation message at the cap');
    // Over the cap → same.
    const over = spawnGuardDecision({ steps: planned, spawnCount: 0, forcedContinuations: 99 });
    eq(over.forceContinue, false, 'over the cap → no force');
    eq(over.capReached, true, 'over the cap → cap reached');
    // A custom cap is honored.
    const custom = spawnGuardDecision({ steps: planned, spawnCount: 0, forcedContinuations: 1, maxContinuations: 1 });
    eq(custom.forceContinue, false, 'custom cap honored');
    eq(custom.capReached, true, 'custom cap reached');
    // The default cap is 3.
    eq(SPAWN_GUARD_MAX_CONTINUATIONS, 3, 'default cap is 3');
}

if (failures > 0) {
    console.error(`spawnGuard.test.ts: ${failures} failure(s)`);
    process.exit(1);
}
console.log('spawnGuard.test.ts: all assertions passed');
