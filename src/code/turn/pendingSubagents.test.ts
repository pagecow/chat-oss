// Unit tests for the orchestrator's "are any sub-agents still working?" scan.
//
// Run: npx tsx src/code/turn/pendingSubagents.test.ts
//
// This was three hand-rolled copies in useChat.ts that had drifted apart
// (only one folded in the ids spawned this turn). The union of all three id
// sources is the whole point — each one alone has a window where it misses a
// live sub-agent, and a missed sub-agent means the orchestrator does the work
// itself instead of waiting.

import { scanSubagents, waitingLabel } from './pendingSubagents';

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
const sorted = (ids: string[]) => JSON.stringify([...ids].sort());

console.log('scanSubagents — the three id sources are unioned, never trusted alone');
{
    // Registry only: the orchestrator's own list of what it spawned.
    const fromRegistry = scanSubagents({
        orchestratorId: 'orch',
        registry: [{ id: 'a' }, { id: 'b' }],
        conversations: [],
        runStatusById: { a: 'running' },
    });
    eq(sorted(fromRegistry.all), sorted(['a', 'b']), 'registry ids are included');
    eq(sorted(fromRegistry.pending), sorted(['a']), 'only the running one is pending');

    // Conversations only: the registry ref is a render behind, but a conversation
    // stamped with this orchestrator's id is visible synchronously.
    const fromConversations = scanSubagents({
        orchestratorId: 'orch',
        registry: undefined,
        conversations: [
            { id: 'c', orchestratorId: 'orch' },
            { id: 'other', orchestratorId: 'someone-else' },
            { id: 'orch' },
            // How a persisted, never-orchestrated conversation actually spells it.
            { id: 'plain', orchestratorId: null },
        ],
        runStatusById: { c: 'running', other: 'running', plain: 'running' },
    });
    eq(sorted(fromConversations.all), sorted(['c']), 'a missing registry is not fatal');
    assert(!fromConversations.all.includes('other'), "another orchestrator's sub-agent is excluded");
    assert(!fromConversations.all.includes('orch'), 'the orchestrator itself is not its own sub-agent');
    assert(!fromConversations.all.includes('plain'), 'orchestratorId: null is not a sub-agent');

    // Spawned-this-turn only: the drift this module exists to close. Neither the
    // registry nor the conversation list has caught up yet.
    const fromSpawned = scanSubagents({
        orchestratorId: 'orch',
        registry: [],
        conversations: [],
        spawnedThisTurn: ['fresh'],
        runStatusById: { fresh: 'running' },
    });
    eq(sorted(fromSpawned.pending), sorted(['fresh']), 'an id spawned this turn counts immediately');

    // All three, overlapping — the same sub-agent must not be double-counted.
    const union = scanSubagents({
        orchestratorId: 'orch',
        registry: [{ id: 'a' }, { id: 'dup' }],
        conversations: [{ id: 'dup', orchestratorId: 'orch' }, { id: 'b', orchestratorId: 'orch' }],
        spawnedThisTurn: ['dup', 'c'],
        runStatusById: { a: 'running', b: 'running', c: 'running', dup: 'running' },
    });
    eq(sorted(union.all), sorted(['a', 'b', 'c', 'dup']), 'overlapping sources deduplicate');
    eq(union.pending.length, 4, 'all four are running');
}

console.log('scanSubagents — only "running" parks the orchestrator');
{
    const scan = scanSubagents({
        orchestratorId: 'orch',
        registry: [{ id: 'run' }, { id: 'ask' }, { id: 'done' }],
        conversations: [],
        // 'awaiting' is deliberately NOT pending: a sub-agent's questions and
        // command approvals auto-answer (nobody is watching it), so parking the
        // orchestrator on one would hang the orchestration forever.
        runStatusById: { run: 'running', ask: 'awaiting' },
    });
    eq(sorted(scan.pending), sorted(['run']), "'awaiting' and terminal ids are not pending");
    eq(scan.all.length, 3, 'all three are still known sub-agents');
}

console.log('scanSubagents — a registry-terminal sub-agent is not pending even if runStatusById lags');
{
    // The user clicked Stop: the registry is stamped 'stopped' synchronously, but
    // runStatusById still says 'running' because the aborted turn's finally hasn't
    // run yet (async). Without the registry check the stopped sub-agent would be
    // counted as pending, keeping the orchestrator parked and the "Waiting for N…"
    // indicator stuck on the old count.
    const scan = scanSubagents({
        orchestratorId: 'orch',
        registry: [
            { id: 'live', status: 'running' },
            { id: 'stopped', status: 'stopped' },
            { id: 'failed', status: 'failed' },
            { id: 'settled', status: 'done' },
        ],
        conversations: [],
        runStatusById: { live: 'running', stopped: 'running', failed: 'running', settled: 'running' },
    });
    eq(sorted(scan.all), sorted(['live', 'stopped', 'failed', 'settled']), 'all four are known');
    eq(sorted(scan.pending), sorted(['live']), 'only the genuinely-running one is pending');
}

console.log('scanSubagents — nothing spawned at all');
{
    const empty = scanSubagents({
        orchestratorId: 'orch',
        registry: undefined,
        conversations: [{ id: 'orch' }],
        runStatusById: {},
    });
    eq(empty.all.length, 0, 'no sub-agents');
    eq(empty.pending.length, 0, 'nothing to wait for');
}

console.log('waitingLabel — pluralisation');
{
    eq(waitingLabel(1), 'Waiting for 1 sub-agent…', 'singular');
    eq(waitingLabel(2), 'Waiting for 2 sub-agents…', 'plural');
}

if (failures > 0) {
    console.error(`\n${failures} assertion(s) failed`);
    process.exit(1);
}
console.log('\nAll pendingSubagents tests passed.');
