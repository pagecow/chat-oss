// Run: npx tsx src/code/subagentRevive.test.ts
//
// 🔴 Locks the "a running sub-agent is never registry-terminal" rule AND the
// fact that useChat's runTurn actually applies it. The bug: the ⏹ Stopped
// marker was sticky — stopSubagent stamps `status: 'stopped'` synchronously and
// nothing un-stamped it, so a re-messaged / resumed sub-agent rendered
// "⏹ Stopped" and SubAgentTranscript's `!stopped` gate suppressed the "Working…"
// spinner for the whole new run.
//
// This imports the SHIPPED reviveSubagentRegistry (never a re-implementation),
// and reads the SHIPPED useChat.ts / SubAgentTranscript.tsx sources to
// assert the wiring — the hook itself cannot be imported in a bare tsx process
// (React + the Tauri bridge + the DB layer come with it), and the wiring is the
// half a pure unit test cannot see.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { reviveSubagentRegistry, isTerminalSubagentStatus } from './subagentRevive';
import type { SubagentRef, SubagentStatus } from '../lib/orchestratorTools';

const ref = (id: string, status: SubagentStatus, endedAt: number | null = 1000): SubagentRef => ({
    id,
    task: 'do a thing',
    model: 'anthropic/claude-opus-4',
    branch: null,
    worktree: false,
    status,
    summary: 'a previous summary',
    startedAt: 500,
    endedAt,
});

// ── The pure rule ─────────────────────────────────────────────────────────────

{
    // The exact reported bug: stopped → re-messaged → must read running.
    const before = { orch1: [ref('sub-a', 'stopped')] };
    const after = reviveSubagentRegistry(before, 'sub-a');
    assert.equal(after.orch1[0].status, 'running', 'a stopped sub-agent revives to running');
    assert.equal(after.orch1[0].endedAt, null, 'endedAt is cleared — the run has not ended');
    assert.equal(after.orch1[0].startedAt, 500, 'startedAt is preserved (it orders the bar nodes)');
    assert.equal(after.orch1[0].summary, 'a previous summary', 'the previous summary survives');
    assert.notEqual(before.orch1[0], after.orch1[0], 'the entry is copied, never mutated in place');
    assert.equal(before.orch1[0].status, 'stopped', 'the input record is not mutated');
}

{
    // 🔴 An interrupted sub-agent (turn cut off by a web-view restart — turn/reloadRecovery.ts)
    // is registry `stopped` + `interrupted`. The moment a new turn starts on it, it is
    // running and is NOT interrupted any more: a surviving flag would label a healthy run.
    const interrupted: SubagentRef = { ...ref('sub-i', 'stopped'), interrupted: true };
    const after = reviveSubagentRegistry({ o: [interrupted] }, 'sub-i');
    assert.equal(after.o[0].status, 'running', 'an interrupted sub-agent revives to running');
    assert.equal('interrupted' in after.o[0], false, 'and loses the interrupted flag entirely (not just set false)');
    assert.equal(interrupted.interrupted, true, 'the input entry is not mutated');
}

{
    // 'failed' and 'done' are terminal too — a resumed/continued sub-agent must
    // not keep either marker while it runs.
    for (const status of ['failed', 'done'] as SubagentStatus[]) {
        const after = reviveSubagentRegistry({ o: [ref('s', status)] }, 's');
        assert.equal(after.o[0].status, 'running', `${status} revives to running`);
    }
}

{
    // Non-terminal statuses are left completely alone.
    for (const status of ['running', 'awaiting'] as SubagentStatus[]) {
        const before = { o: [ref('s', status, null)] };
        const after = reviveSubagentRegistry(before, 's');
        assert.equal(after, before, `${status} is untouched and the record identity is preserved`);
    }
}

{
    // 🔴 Identity: nothing to revive ⇒ the SAME reference back, so calling this on
    // every single turn start cannot force a re-render.
    const before = { o: [ref('other', 'stopped')] };
    assert.equal(reviveSubagentRegistry(before, 'sub-a'), before, 'unrelated ids return the same record');
    const empty: Record<string, SubagentRef[]> = {};
    assert.equal(reviveSubagentRegistry(empty, 'sub-a'), empty, 'an empty registry returns the same record');
}

{
    // Only the named sub-agent is revived; its siblings keep their real statuses,
    // and untouched orchestrator lists keep their array identity.
    const otherList = [ref('sub-c', 'done')];
    const before = {
        orch1: [ref('sub-a', 'stopped'), ref('sub-b', 'failed')],
        orch2: otherList,
    };
    const after = reviveSubagentRegistry(before, 'sub-a');
    assert.equal(after.orch1[0].status, 'running');
    assert.equal(after.orch1[1].status, 'failed', 'a sibling is not revived');
    assert.equal(after.orch2, otherList, 'an untouched list keeps its identity');
}

{
    // Defensive: a duplicate entry for one sub-agent under a second orchestrator
    // must not keep the stale marker alive (SubAgentTranscript stops at the FIRST
    // match, whichever orchestrator that is).
    const after = reviveSubagentRegistry(
        { a: [ref('dup', 'stopped')], b: [ref('dup', 'stopped')] },
        'dup',
    );
    assert.equal(after.a[0].status, 'running');
    assert.equal(after.b[0].status, 'running', 'every entry for the id is revived');
}

assert.equal(isTerminalSubagentStatus('stopped'), true);
assert.equal(isTerminalSubagentStatus('running'), false);
assert.equal(isTerminalSubagentStatus('awaiting'), false);

// ── The wiring (the half that actually shipped broken) ────────────────────────

const hook = readFileSync(join(process.cwd(), 'src/code/useChat.ts'), 'utf8');

assert.ok(
    /import \{[^}]*reviveSubagentRegistry[^}]*\} from '\.\/subagentRevive'/.test(hook),
    'useChat.ts must import reviveSubagentRegistry',
);

// 🔴 The revive must sit at runTurn's ONE turn-start stamp. Every path that runs
// a turn on an existing sub-agent conversation (message_subagent, the
// spawn_subagent continue path, the queued-message drain in a previous turn's
// finally) funnels through it; a revive in any single caller would leave the
// others broken.
// Anchor on runTurn's AbortController (unique in the file) and look back at the
// turn-start block — the other `setRunStatus(conversationId, 'running')` calls in
// this hook are mid-turn askUser restores, not turn starts.
const turnOwn = hook.indexOf('const controller = new AbortController();');
assert.ok(turnOwn > 0, "runTurn's AbortController anchor is gone — re-point this test");
const region = hook.slice(Math.max(0, turnOwn - 2400), turnOwn);
assert.ok(
    region.includes("setRunStatus(conversationId, 'running');"),
    "runTurn's turn-start setRunStatus(conversationId, 'running') is gone",
);
assert.ok(
    region.includes('reviveSubagentRegistry('),
    'runTurn must revive the registry at turn start — without it the ⏹ Stopped marker is sticky again',
);
// Both halves: the synchronous ref stamp (read by listSubagents + the
// "Waiting for N sub-agents…" count in the same tick) and the state update the
// bar/transcript render from.
assert.ok(
    /orchestratorSubagentsRef\.current = reviveSubagentRegistry\(/.test(region),
    'the revive must stamp orchestratorSubagentsRef synchronously (it lags a render)',
);
assert.ok(
    /setOrchestratorSubagents\(\(prev\) => reviveSubagentRegistry\(prev, conversationId\)\)/.test(region),
    'the revive must also flow into orchestratorSubagents state',
);

// The consumer's gate is what the revive protects: if the transcript stopped
// deriving `stopped` from the registry ref, this whole fix would be dead code.
const transcript = readFileSync(join(process.cwd(), 'src/code/SubAgentTranscript.tsx'), 'utf8');
assert.ok(
    transcript.includes("const stopped = refStatus === 'stopped'"),
    'SubAgentTranscript still derives the ⏹ marker from the registry status',
);
assert.ok(
    transcript.includes("const running = status === 'running' && !stopped"),
    'SubAgentTranscript still suppresses the spinner on a stopped sub-agent',
);

console.log('subagentRevive.test.ts — all assertions passed');
