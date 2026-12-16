// 🎼 Regression test for the Orchestrate auto-resume/settle DECISION + the
// post-merge verification gate timeout.
//
// THE BUG (real repro from a live session): the orchestrator spawned 2
// sub-agents and parked. Both finished and their worktrees WERE auto-merged
// into the parent branch (merge commits existed in git log), but the engine
// never resumed the orchestrator's turn with the finished-status signal — it
// sat idle for ~1 hour until the user messaged it manually.
//
// This test pins BOTH fixes:
//   (1) planOrchestratorResume — the decision ALWAYS returns 'resume' when all
//       of an orchestrator's sub-agents have settled, regardless of how the
//       orchestrator's previous turn ended (the old path only fired when the
//       turn had ended in the specific "parked" state). The intermission race
//       (all settle while the orchestrator is mid-turn) returns 'intermission'
//       so the finally re-arms — the resume is never lost.
//   (2) runVerifyGate / withTimeout — the post-merge gate's execCommand (Rust
//       exec_command → std::process::Command::output()) has NO timeout, so a
//       hanging verify command (npm test / tsc that never returns) blocked
//       the resume FOREVER after the merges already landed. The gate now caps
//       the run; on timeout it reports "timed out" and the resume proceeds.
//
// Run: npx tsx src/code/turn/resumeSettle.test.ts

import {
    planOrchestratorResume,
    effectiveStatus,
    withTimeout,
    runVerifyGate,
    formatVerifyReport,
    VERIFY_GATE_TIMEOUT_MS,
    type ResumeSettleInput,
} from './resumeSettle';
import { createAsserts } from './testContext';

const { assert, eq, includes, done } = createAsserts();

// ---------------------------------------------------------------------------
// Helpers to build the pure-decision input. Statuses mirror SubagentStatus.
// ---------------------------------------------------------------------------
type RS = Record<string, string | undefined>;

const input = (over: Partial<ResumeSettleInput>): ResumeSettleInput => ({
    pendingByOrch: {},
    runStatusById: {},
    registryByOrch: {},
    watched: {},
    liveRuns: new Set<string>(),
    stuckRespawning: new Set<string>(),
    ...over,
});

// ---------------------------------------------------------------------------
// (1) THE DECISION: all sub-agents settled → 'resume'.
// The orchestrator spawned 2 sub-agents and parked (pendingSubagentsRef set).
// Both finish (runStatusById null). The orchestrator has no live run. The
// decision MUST say 'resume' — this is the case that was lost in the repro.
// ---------------------------------------------------------------------------
console.log('all settled + orchestrator parked → resume');
{
    const res = planOrchestratorResume(
        input({
            pendingByOrch: { orch: ['A', 'B'] },
            runStatusById: {} as RS, // both finished — neither key present
            registryByOrch: { orch: [{ id: 'A', status: 'done' }, { id: 'B', status: 'done' }] },
            watched: { A: 'running', B: 'running' }, // snapshot from when they were running
        }),
    );
    eq(res.anyWatchedChanged, true, 'both sub-agents moved running→done');
    eq(res.perOrch.orch, 'resume', 'all settled + no live run → resume');
    eq(res.watchedNext.A, 'done', 'snapshot updated to done for A');
    eq(res.watchedNext.B, 'done', 'snapshot updated to done for B');
}

// The same outcome regardless of how the orchestrator's turn ended: even with
// NO registry entries (the orchestrator never called check_subagent), a null
// run-status still reads as 'done' and the decision still resumes. This is the
// "regardless of how the turn ended" guarantee — the resume does not depend on
// the orchestrator having stamped any particular state.
console.log('all settled + empty registry → still resume (no turn-state dependency)');
{
    const res = planOrchestratorResume(
        input({
            pendingByOrch: { orch: ['A', 'B'] },
            runStatusById: {} as RS,
            registryByOrch: {}, // nothing stamped
            watched: { A: 'running', B: 'running' },
        }),
    );
    eq(res.perOrch.orch, 'resume', 'a null run-status is done even with no registry');
}

// ---------------------------------------------------------------------------
// (2) THE INTERMISSION RACE: all settle WHILE the orchestrator is mid-turn
// (the user messaged it, or its own auto-verify is still running). The
// decision returns 'intermission' — do NOT fire a second concurrent turn. The
// orchestrator's finally re-arms the decision (deletes the watched snapshot)
// so the next scan sees the reset as a change and fires the resume. This is
// suspect (c) from the bug report, and the test pins that the resume is not
// lost — it is deferred, and the snapshot update survives so the re-arm works.
// ---------------------------------------------------------------------------
console.log('all settle while orchestrator mid-turn → intermission (deferred, not lost)');
{
    const res = planOrchestratorResume(
        input({
            pendingByOrch: { orch: ['A', 'B'] },
            runStatusById: {} as RS,
            registryByOrch: { orch: [{ id: 'A', status: 'done' }, { id: 'B', status: 'done' }] },
            watched: { A: 'running', B: 'running' },
            liveRuns: new Set(['orch']), // the orchestrator has a live run
        }),
    );
    eq(res.perOrch.orch, 'intermission', 'deferred — the finally re-arms, never lost');
    // 🔴 The watched snapshot is STILL updated to 'done' even though we defer.
    // This is what lets the re-arm work: the finally deletes these entries, the
    // next scan sees undefined→'done' as a CHANGE and fires the resume. If the
    // snapshot were NOT updated here, the re-arm's delete would be a no-op and
    // the resume would be lost forever — the exact bug.
    eq(res.watchedNext.A, 'done', 'snapshot still updates on intermission (re-arm depends on it)');
    eq(res.watchedNext.B, 'done', 'snapshot still updates on intermission (re-arm depends on it)');
}

// After the intermission turn ends, the finally re-arms: it deletes the
// watched entries. The NEXT decision run sees undefined→'done' as a change and
// resumes. Simulate that: watched is now {} (deleted), all settled, no live run.
console.log('re-arm after intermission ends → resume fires (snapshot reset detected as a change)');
{
    const res = planOrchestratorResume(
        input({
            pendingByOrch: { orch: ['A', 'B'] },
            runStatusById: {} as RS,
            registryByOrch: { orch: [{ id: 'A', status: 'done' }, { id: 'B', status: 'done' }] },
            watched: {}, // re-arm deleted the entries
            liveRuns: new Set<string>(), // the orchestrator's turn ended
        }),
    );
    eq(res.anyWatchedChanged, true, 'the deleted snapshot reads as a change (undefined→done)');
    eq(res.perOrch.orch, 'resume', 're-arm recovers the deferred resume');
}

// ---------------------------------------------------------------------------
// (3) One sub-agent still running → 'wait' (do not resume early).
// ---------------------------------------------------------------------------
console.log('one sub-agent still running → wait');
{
    const res = planOrchestratorResume(
        input({
            pendingByOrch: { orch: ['A', 'B'] },
            runStatusById: { A: undefined, B: 'running' } as RS, // B still going
            registryByOrch: { orch: [{ id: 'A', status: 'done' }, { id: 'B', status: 'running' }] },
            watched: { A: 'running', B: 'running' },
        }),
    );
    eq(res.perOrch.orch, 'wait', 'do not resume while a sub-agent is running');
    // A moved (running→done) so the snapshot updates; B did not.
    eq(res.watchedNext.A, 'done', 'A is recorded done');
    eq(res.watchedNext.B, undefined, 'B did not move (still running)');
}

// ---------------------------------------------------------------------------
// (4) The anyWatchedChanged optimization gate: an unrelated runStatusById flip
// must NOT re-fire the (relatively expensive) allDone scan. Only a WATCHED
// sub-agent moving counts.
// ---------------------------------------------------------------------------
console.log('unrelated status flip does not re-trigger the scan');
{
    const res = planOrchestratorResume(
        input({
            pendingByOrch: { orch: ['A', 'B'] },
            runStatusById: { A: 'running', B: 'running', unrelated: 'running' } as RS,
            registryByOrch: { orch: [{ id: 'A', status: 'running' }, { id: 'B', status: 'running' }] },
            watched: { A: 'running', B: 'running' }, // nothing we watch moved
        }),
    );
    eq(res.anyWatchedChanged, false, 'no watched sub-agent changed');
    eq(res.perOrch.orch, 'wait', 'short-circuits to wait');
}

// ---------------------------------------------------------------------------
// (5) effectiveStatus — the registry folds in the synchronous stop/check stamp
// while runStatusById lags. A stopped sub-agent whose run-status still says
// 'running' counts as settled; without this the orchestrator parked forever.
// ---------------------------------------------------------------------------
console.log('effectiveStatus — registry terminal overrides a lagging running status');
{
    eq(effectiveStatus('A', 'orch', { A: 'running' }, { orch: [{ id: 'A', status: 'stopped' }] }), 'stopped', 'registry stopped wins over running run-status');
    eq(effectiveStatus('A', 'orch', { A: 'running' }, { orch: [{ id: 'A', status: 'done' }] }), 'done', 'registry done wins over running run-status');
    eq(effectiveStatus('A', 'orch', { A: 'running' }, { orch: [{ id: 'A', status: 'running' }] }), 'running', 'registry running stays running');
    eq(effectiveStatus('A', 'orch', {} as RS, {}), 'done', 'no run-status + no registry → done (settled)');
    eq(effectiveStatus('A', 'orch', { A: 'awaiting' }, {}), 'awaiting', 'awaiting passes through (treated as settled downstream)');
}

// ---------------------------------------------------------------------------
// (6) A sub-agent being respawned is NOT done — counting it would resume the
// orchestrator before the retry lands.
// ---------------------------------------------------------------------------
console.log('a respawning sub-agent is not done');
{
    const res = planOrchestratorResume(
        input({
            pendingByOrch: { orch: ['A', 'B'] },
            runStatusById: {} as RS, // both null (the old id was stopped)
            registryByOrch: { orch: [{ id: 'A', status: 'done' }, { id: 'B', status: 'stopped' }] },
            watched: { A: 'running', B: 'running' },
            stuckRespawning: new Set(['B']), // B is being respawned
        }),
    );
    eq(res.perOrch.orch, 'wait', 'do not resume while a sub-agent is respawning');
}

// ---------------------------------------------------------------------------
// (7) TWO orchestrators pending at once — the decision is per-orchestrator and
// one settling does not clear the other's wait. (Spreading a stale snapshot
// here used to restore the other orchestrator's just-cleared entry.)
// ---------------------------------------------------------------------------
console.log('two orchestrators — per-orchestrator decision, independent');
{
    const res = planOrchestratorResume(
        input({
            pendingByOrch: { orch1: ['A'], orch2: ['B'] },
            runStatusById: { B: 'running' } as RS, // B is genuinely still running
            registryByOrch: {
                orch1: [{ id: 'A', status: 'done' }],
                orch2: [{ id: 'B', status: 'running' }],
            },
            watched: { A: 'running', B: 'running' },
        }),
    );
    eq(res.perOrch.orch1, 'resume', 'orch1 all settled → resume');
    eq(res.perOrch.orch2, 'wait', 'orch2 still has a running sub-agent → wait');
}

// ===========================================================================
// (8) THE GATE TIMEOUT — the second half of the fix.
// runVerifyGate caps the verify command so a hanging `npm test` / `tsc` can
// never block the resume forever (the exact repro: merges landed, then the
// gate hung and the resume signal was never delivered).
// ===========================================================================

console.log('withTimeout — a value that resolves before the cap wins');
{
    const res = await withTimeout(Promise.resolve('ok'), 1000);
    eq(res.kind, 'value', 'resolves → value');
    if (res.kind === 'value') eq(res.value, 'ok', 'the value passes through');
}

console.log('withTimeout — a promise that never settles times out');
{
    const res = await withTimeout(new Promise<string>(() => {}), 50);
    eq(res.kind, 'timeout', 'a never-settling promise → timeout');
}

console.log('runVerifyGate — a normal run reports pass/fail');
{
    const outcome = await runVerifyGate(
        async () => ({ stdout: 'tsc ran', stderr: '', exit_code: 0 }),
        'npx tsc --noEmit',
        '/repo',
    );
    eq(outcome.kind, 'ran', 'a completing run is reported');
    if (outcome.kind === 'ran') {
        eq(outcome.exitCode, 0, 'exit code passes through');
        eq(outcome.stdout, 'tsc ran', 'stdout passes through');
    }
}

console.log('runVerifyGate — a FAILED run (exit 1) reports the failure');
{
    const outcome = await runVerifyGate(
        async () => ({ stdout: '', stderr: 'error TS1234', exit_code: 1 }),
        'npx tsc --noEmit',
        '/repo',
    );
    eq(outcome.kind, 'ran', 'a failing-but-completing run is still "ran"');
    if (outcome.kind === 'ran') eq(outcome.exitCode, 1, 'the failing exit code passes through');
    includes(formatVerifyReport(outcome, 'npx tsc --noEmit'), 'FAILED', 'the report says FAILED');
}

console.log('runVerifyGate — a HANGING verify command times out (the bug)');
{
    // A verify command that never returns — the repro. The gate MUST time out
    // so the resume signal can still be delivered.
    const outcome = await runVerifyGate(
        async () => new Promise<{ stdout: string; stderr: string; exit_code: number }>(() => {}),
        'npm test',
        '/repo',
        50, // short cap for the test
    );
    eq(outcome.kind, 'timedOut', 'a hanging verify times out instead of blocking forever');
    if (outcome.kind === 'timedOut') eq(outcome.ms, 50, 'the cap is reported');
    includes(
        formatVerifyReport(outcome, 'npm test'),
        'TIMED OUT',
        'the report tells the orchestrator the gate timed out (so it can re-run)',
    );
}

console.log('runVerifyGate — a thrown verify command reports the error');
{
    const outcome = await runVerifyGate(
        async () => {
            throw new Error('spawn ENOENT');
        },
        'npx tsc --noEmit',
        '/repo',
    );
    eq(outcome.kind, 'error', 'a thrown run is reported as an error (not a hang)');
    if (outcome.kind === 'error') includes(outcome.message, 'ENOENT', 'the error message passes through');
}

console.log('VERIFY_GATE_TIMEOUT_MS — a finite, generous cap (not infinite)');
{
    assert(VERIFY_GATE_TIMEOUT_MS > 60_000, 'generous enough for a real test suite');
    assert(VERIFY_GATE_TIMEOUT_MS < Number.POSITIVE_INFINITY, 'finite — a hang can never block forever');
}

done('resumeSettle');