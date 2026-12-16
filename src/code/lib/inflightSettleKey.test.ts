// Tests for the two cross-session-registry fixes in the dedupe review:
//
//   1. inflightSettleKey — the settle path clears the EXACT key the spawn
//      wrote (stamped on the conversation at spawn), instead of recomputing
//      it from settle-time inputs that can drift. The two observed drifts:
//        • a card_id passed WITHOUT an @-attached board: the spawn wrote
//          `card:X` (the key is built from the spawn's cardId) but the old
//          settle recomputation used the card link — which is only recorded
//          when a board IS attached — and produced `task:…|root`, so the
//          real `card:X` row survived until stale (~2h) and blocked a
//          legitimate re-spawn with the same cardId.
//        • an orchestrator running in a worktree: the spawn wrote the
//          worktree path as the root, while createWorktree corrected the
//          sub-agent's projectRoot to the main checkout, so the settle
//          recomputation used a different root.
//   2. isRespawnOfEntry — a resume_of/repair_of spawn is a DELIBERATE
//      re-spawn of the previous attempt; the previous attempt's OWN registry
//      entry must not hand its id back (the auto-resume effect's
//      checkSubagent loop that clears it is gated by the intermission guard,
//      so during an intermission turn the dead entry is still there and
//      would silently block the resume). An entry for a DIFFERENT sub-agent
//      still blocks.
//
// Run: npx tsx src/code/lib/inflightSettleKey.test.ts

import {
    inflightEntryBlocksSpawn,
    inflightSettleKey,
    isRespawnOfEntry,
    subagentRegistryKey,
} from './subagentNameKey';
import {
    clearInflightSpawn,
    INFLIGHT_LS_PREFIX,
    readInflightSpawn,
    writeInflightSpawn,
} from './subagentSpawnRegistry';
import { createAsserts } from '../turn/testContext';

const { eq, done } = createAsserts();

// A minimal localStorage stand-in so the registry's browser-preview fallback
// can be exercised in a bare tsx process (same pattern as
// subagentNameKey.test.ts).
const lsStore = new Map<string, string>();
Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: {
        getItem: (key: string) => lsStore.get(key) ?? null,
        setItem: (key: string, value: string) => void lsStore.set(key, value),
        removeItem: (key: string) => void lsStore.delete(key),
    },
});

console.log('inflightSettleKey — the stamped key is authoritative, even when the recomputed inputs drift');
{
    // Drift case 1: the spawn wrote `card:X` (card_id passed, no @-attached
    // board → the card link was never recorded), but the settle-time inputs
    // recompute `task:…|root`. The stamped key must win so the REAL row is
    // cleared.
    const writeKey = subagentRegistryKey({ cardId: 'card-1', task: 'Fix parser', projectRoot: '/repo' });
    eq(writeKey, 'card:card-1', 'the spawn-time key is the card id');
    const settle = inflightSettleKey(
        {
            inflightRegistryKey: writeKey,
            orchestratorTask: 'Fix parser',
            title: 'Fix parser',
            projectRoot: '/repo',
        },
        null, // the card link was never recorded (no attached board)
    );
    eq(settle, 'card:card-1', 'the settle key is the STAMPED key, not the drifted recomputation');
}
{
    // Drift case 2: the orchestrator ran in a worktree, so the spawn wrote the
    // worktree path as the root; createWorktree corrected the sub-agent's
    // projectRoot to the main checkout. The stamped key must win.
    const writeKey = subagentRegistryKey({
        task: 'Fix parser',
        projectRoot: '/repo/.chatoss/worktrees/chat-oss-abc123',
    });
    const settle = inflightSettleKey(
        {
            inflightRegistryKey: writeKey,
            orchestratorTask: 'Fix parser',
            title: 'Fix parser',
            projectRoot: '/repo', // corrected by createWorktree
        },
        null,
    );
    eq(settle, writeKey, 'the settle key is the STAMPED key, not the corrected-root recomputation');
}
{
    // Legacy conversations (spawned before the stamp existed) fall back to the
    // recomputed key — same behavior as before the fix.
    const settle = inflightSettleKey(
        { orchestratorTask: 'Fix parser', title: 'Fix parser', projectRoot: '/repo' },
        'card-9',
    );
    eq(settle, 'card:card-9', 'a legacy conversation with a recorded card link recomputes the card key');
    const cardless = inflightSettleKey(
        { orchestratorTask: 'Fix parser', title: 'Fix parser', projectRoot: '/repo' },
        null,
    );
    eq(cardless, 'task:fix parser|/repo', 'a legacy card-less conversation recomputes the title|root key');
}

console.log('inflightSettleKey — the card_id-without-board drift is fixed end-to-end (write → settle → read)');
{
    // The exact incident shape: spawn with card_id but no @-attached board.
    const writeKey = subagentRegistryKey({ cardId: 'card-1', task: 'Fix parser', projectRoot: '/repo' });
    await writeInflightSpawn(writeKey, {
        subAgentId: 'sub-1',
        orchestratorConversationId: 'orch-1',
        task: 'Fix parser',
        startedAt: Date.now(),
        status: 'running',
    });
    // The OLD settle recomputation (card link missing → null cardId) would
    // have cleared a DIFFERENT key and left this row alive:
    const drifted = subagentRegistryKey({ cardId: null, task: 'Fix parser', projectRoot: '/repo' });
    eq(drifted, 'task:fix parser|/repo', 'the old recomputation drifted to the title|root key');
    eq(drifted === writeKey, false, 'the drifted key is NOT the written key — that was the bug');
    // The NEW settle path clears the stamped key:
    await clearInflightSpawn(
        inflightSettleKey(
            { inflightRegistryKey: writeKey, orchestratorTask: 'Fix parser', title: 'Fix parser', projectRoot: '/repo' },
            null,
        ),
    );
    eq(await readInflightSpawn(writeKey), null, 'the REAL row is cleared — a re-spawn with the same cardId is not blocked');
    eq(lsStore.get(INFLIGHT_LS_PREFIX + writeKey), undefined, 'the row is gone from storage');
}

console.log('isRespawnOfEntry — the previous attempt\'s own entry never blocks its resume/repair');
{
    const entry = { subAgentId: 'sub-dead-1' };
    eq(isRespawnOfEntry(entry, 'sub-dead-1', undefined), true, 'resume_of pointing at the entry\'s own sub-agent is exempt');
    eq(isRespawnOfEntry(entry, undefined, 'sub-dead-1'), true, 'repair_of pointing at the entry\'s own sub-agent is exempt');
    eq(isRespawnOfEntry(entry, 'sub-dead-1', 'sub-weak-1'), true, 'either match exempts (resume_of wins over repair_of)');
    eq(isRespawnOfEntry(entry, 'sub-other', undefined), false, 'a resume_of of a DIFFERENT sub-agent does not exempt');
    eq(isRespawnOfEntry(entry, undefined, 'sub-other'), false, 'a repair_of of a DIFFERENT sub-agent does not exempt');
    eq(isRespawnOfEntry(entry, undefined, undefined), false, 'a plain re-issue is not exempt — it must still dedupe');
}

console.log('isRespawnOfEntry — the full dedupe decision: block a plain re-issue, allow the resume');
{
    const key = subagentRegistryKey({ task: 'Settings → Local Servers: Ollama download link', projectRoot: '/repo' });
    await writeInflightSpawn(key, {
        subAgentId: 'sub-dead-1',
        orchestratorConversationId: 'orch-1',
        task: 'Settings → Local Servers: Ollama download link',
        startedAt: Date.now(),
        status: 'running',
    });
    // A plain re-issue (no resume_of) collides and gets the existing id back —
    // the dedupe the registry exists for.
    const plain = await readInflightSpawn(key);
    eq(plain?.subAgentId, 'sub-dead-1', 'a plain re-issue sees the in-flight entry');
    eq(isRespawnOfEntry(plain ?? { subAgentId: '' }, undefined, undefined), false, 'and is NOT exempt — it dedupes to the existing id');
    // A resume_of of THAT sub-agent is exempt — the spawn proceeds and the new
    // entry overwrites the dead one.
    eq(isRespawnOfEntry(plain ?? { subAgentId: '' }, 'sub-dead-1', undefined), true, 'the resume of the dead attempt is exempt');
    await writeInflightSpawn(key, {
        subAgentId: 'sub-resumed-2',
        orchestratorConversationId: 'orch-1',
        task: 'Settings → Local Servers: Ollama download link',
        startedAt: Date.now(),
        status: 'running',
    });
    const after = await readInflightSpawn(key);
    eq(after?.subAgentId, 'sub-resumed-2', 'the resume spawn overwrote the dead entry under the same key');
    await clearInflightSpawn(key);
}

console.log('inflightEntryBlocksSpawn — the full block decision folds in the session-local active state');
{
    const entry = { subAgentId: 'sub-dead-1' };
    // A plain re-issue always blocks.
    eq(inflightEntryBlocksSpawn(entry, { resumeTargetActive: false }), true, 'no resume/repair → block');
    // A resume of a DIFFERENT sub-agent blocks (that one is in flight).
    eq(inflightEntryBlocksSpawn(entry, { resumeOf: 'sub-other', resumeTargetActive: false }), true, 'resume of a different sub-agent → block');
    // A resume of the entry's own sub-agent, now DEAD (session-local state
    // cleared) → do NOT block: the resume proceeds.
    eq(inflightEntryBlocksSpawn(entry, { resumeOf: 'sub-dead-1', resumeTargetActive: false }), false, 'resume of the dead attempt → allow');
    eq(inflightEntryBlocksSpawn(entry, { repairOf: 'sub-dead-1', resumeTargetActive: false }), false, 'repair of the settled attempt → allow');
    // A resume of the entry's own sub-agent that is STILL RUNNING → block: the
    // orchestrator misjudged, and handing the live id back is the right answer.
    eq(inflightEntryBlocksSpawn(entry, { resumeOf: 'sub-dead-1', resumeTargetActive: true }), true, 'resume of a still-running sub-agent → block');
    eq(inflightEntryBlocksSpawn(entry, { repairOf: 'sub-dead-1', resumeTargetActive: true }), true, 'repair of a still-running sub-agent → block');
}

done('inflightSettleKey + isRespawnOfEntry');
