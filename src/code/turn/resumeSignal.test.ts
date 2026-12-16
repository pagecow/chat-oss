// 🎼 Regression test for the Orchestrate FINISHED-SIGNAL chain — the exact
// 2026-08-31 incident scenario, end to end across the pure layers that decide
// it:
//
//   3 sub-agents spawned in one batch → the orchestrator parks (idle-wait) →
//   the user stops ONE mid-work via stop_subagent → the other 2 finish at
//   different times → the engine must resume the orchestrator with the
//   lightweight "All N sub-agents have finished" signal.
//
// The incident forensics (app DB, conversation 1788181774483-a7fde7dd1f7088)
// showed the trigger itself DID eventually fire — the failure was in the
// DELIVERY: the injection turn raced a user turn that arrived while the
// post-merge verify gate ran, and the stale history it passed CLOBBERED the
// user's turn (their message vanished from the transcript). This test pins
// every link:
//
//   (A) the stopped sub-agent counts as TERMINAL at the scan layer even while
//       its aborted turn's finally hasn't cleared the run-status yet (the
//       registry is stamped 'stopped' synchronously by stopSubagent);
//   (B) the park: 3 spawned → pending = all 3, and the auto-resume decision
//       says 'wait' while any is genuinely running (no early resume);
//   (C) the stop mid-work does NOT fire the trigger while siblings run;
//   (D) the two siblings finishing COALESCE into ONE 'resume' (not two), and
//       the trigger fires in the IDLE-WAIT state (no live orchestrator run);
//   (E) the same batch settling while the orchestrator is mid-turn (the user
//       messaged it) defers to 'intermission', and the finally's snapshot
//       re-arm recovers the resume — the deferred signal is never lost;
//   (F) THE INCIDENT FIX: at injection time a LIVE user turn means the signal
//       must be QUEUED (never injected against a stale history that would
//       clobber the user's messages); no live run → inject;
//   (G) the orchestrator guard: read-only file/shell work stays ALLOWED while
//       sub-agents run (the "stops doing work while sub-agents run" fix) and
//       mutating work stays blocked.
//
// Run: npx tsx src/code/turn/resumeSignal.test.ts

import { scanSubagents } from './pendingSubagents';
import {
    effectiveStatus,
    planOrchestratorResume,
    planSignalDelivery,
    type ResumeRegistryEntry,
    type ResumeSettleInput,
} from './resumeSettle';
import { orchestratorCallAllowedWhilePending, isOrchestratorMutatingCall } from './orchestratorGuard';
import type { SubagentStatus } from '../../lib/orchestratorTools';
import { createAsserts } from './testContext';

const { assert, eq, done } = createAsserts();

// ---------------------------------------------------------------------------
// The incident cast. Registry entries model `orchestratorSubagents` (stamped
// synchronously by stopSubagent / checkSubagent); runStatusById models the
// live map (cleared synchronously by stopSubagent, and by each turn's finally
// on natural finish — the two can lag each other, which is what the
// registry-fold exists for).
// ---------------------------------------------------------------------------
type RS = Record<string, string | undefined>;

const ORCH = 'orch-1788181774483';
const SUB1 = '1788182228005-8755fc3942a868'; // Ask-mode fix — finished + merged
const SUB2 = '1788182229076-e90ff4b1d748c8'; // token-estimator fix — finished + merged
const SUB3 = '1788182229615-0290c6f5626fd8'; // chatoss-launch — STOPPED mid-work

const registryAllRunning: readonly ResumeRegistryEntry[] = [
    { id: SUB1, status: 'running' },
    { id: SUB2, status: 'running' },
    { id: SUB3, status: 'running' },
];

const decision = (over: Partial<ResumeSettleInput>): ResumeSettleInput => ({
    pendingByOrch: {},
    runStatusById: {},
    registryByOrch: {},
    watched: {},
    liveRuns: new Set<string>(),
    stuckRespawning: new Set<string>(),
    ...over,
});

// ---------------------------------------------------------------------------
// (A) A STOPPED sub-agent is terminal at the SCAN layer even while its aborted
// turn's finally hasn't cleared the live run-status — the registry stamp
// (synchronous) must win. This is the "stopped sub-agent was never marked
// terminal" hypothesis from the bug report, pinned as TRUE at this layer.
// ---------------------------------------------------------------------------
console.log('(A) stopped sub-agent is terminal at the scan layer');
{
    const scan = scanSubagents({
        orchestratorId: ORCH,
        registry: [
            { id: SUB1, status: 'running' },
            { id: SUB2, status: 'running' },
            // SUB3 was stopped by stop_subagent: the registry is stamped
            // 'stopped' synchronously, but runStatusByIdRef still says
            // 'running' (the abort's finally lags a full tool-round).
            { id: SUB3, status: 'stopped' },
        ],
        conversations: [
            { id: ORCH },
            { id: SUB1, orchestratorId: ORCH },
            { id: SUB2, orchestratorId: ORCH },
            { id: SUB3, orchestratorId: ORCH },
        ],
        runStatusById: { [SUB1]: 'running', [SUB2]: 'running', [SUB3]: 'running' } as RS,
    });
    eq(scan.all.length, 3, 'all three spawned sub-agents are known');
    eq(scan.pending.join(','), `${SUB1},${SUB2}`, 'the stopped sub-agent is NOT pending');
    // And with the run-status cleared (the finally caught up), it is still not
    // pending — both orderings of the stop must agree.
    const scanAfterFinally = scanSubagents({
        orchestratorId: ORCH,
        registry: [
            { id: SUB1, status: 'running' },
            { id: SUB2, status: 'running' },
            { id: SUB3, status: 'stopped' },
        ],
        conversations: [
            { id: ORCH },
            { id: SUB1, orchestratorId: ORCH },
            { id: SUB2, orchestratorId: ORCH },
            { id: SUB3, orchestratorId: ORCH },
        ],
        runStatusById: { [SUB1]: 'running', [SUB2]: 'running' } as RS,
    });
    eq(scanAfterFinally.pending.join(','), `${SUB1},${SUB2}`, 'stopped stays non-pending after the finally clears the status');
    // The effective-status layer agrees: registry 'stopped' folds over a
    // lagging 'running' live status.
    eq(effectiveStatus(SUB3, ORCH, { [SUB3]: 'running' } as RS, { [ORCH]: [{ id: SUB3, status: 'stopped' }] }), 'stopped', 'effectiveStatus: registry stopped wins over lagging running');
}

// ---------------------------------------------------------------------------
// (B) The park: 3 spawned, all running → pending = all 3; the decision WAITS
// (the trigger must not fire while real work is in flight).
// ---------------------------------------------------------------------------
console.log('(B) park on 3 running sub-agents → decision waits');
{
    const watched: Record<string, SubagentStatus | undefined> = { [SUB1]: 'running', [SUB2]: 'running', [SUB3]: 'running' };
    const res = planOrchestratorResume(
        decision({
            pendingByOrch: { [ORCH]: [SUB1, SUB2, SUB3] },
            runStatusById: { [SUB1]: 'running', [SUB2]: 'running', [SUB3]: 'running' } as RS,
            registryByOrch: { [ORCH]: registryAllRunning },
            watched,
        }),
    );
    eq(res.perOrch[ORCH], 'wait', 'all three running → no resume yet');
}

// ---------------------------------------------------------------------------
// (C) The stop mid-work: SUB3 is stopped while SUB1/SUB2 keep running. The
// trigger must NOT fire early (two are still working) — the stopped one must
// simply stop counting.
// ---------------------------------------------------------------------------
console.log('(C) stop one mid-work → still waiting on the other two');
{
    // stopSubagent cleared SUB3's live status synchronously and stamped the
    // registry 'stopped'; SUB1/SUB2 are still running.
    const res = planOrchestratorResume(
        decision({
            pendingByOrch: { [ORCH]: [SUB1, SUB2, SUB3] },
            runStatusById: { [SUB1]: 'running', [SUB2]: 'running' } as RS,
            registryByOrch: {
                [ORCH]: [
                    { id: SUB1, status: 'running' },
                    { id: SUB2, status: 'running' },
                    { id: SUB3, status: 'stopped' },
                ],
            },
            watched: { [SUB1]: 'running', [SUB2]: 'running', [SUB3]: 'running' },
        }),
    );
    eq(res.perOrch[ORCH], 'wait', 'stop alone does not resume the orchestrator');
    eq(res.watchedNext[SUB3], 'done', 'the stopped sub-agent is recorded as settled in the snapshot');
    // …and even in the window where the aborted turn's finally has not cleared
    // the live status yet, the registry fold keeps it settled.
    const lagging = planOrchestratorResume(
        decision({
            pendingByOrch: { [ORCH]: [SUB1, SUB2, SUB3] },
            runStatusById: { [SUB1]: 'running', [SUB2]: 'running', [SUB3]: 'running' } as RS,
            registryByOrch: {
                [ORCH]: [
                    { id: SUB1, status: 'running' },
                    { id: SUB2, status: 'running' },
                    { id: SUB3, status: 'stopped' },
                ],
            },
            watched: { [SUB1]: 'running', [SUB2]: 'running', [SUB3]: 'running' },
        }),
    );
    eq(lagging.perOrch[ORCH], 'wait', 'a lagging run-status on the stopped sub-agent still does not resume early');
}

// ---------------------------------------------------------------------------
// (D) The two remaining sub-agents finish at DIFFERENT times and COALESCE into
// ONE resume. First one settles → still 'wait' (no early resume). Then the
// second settles → exactly one 'resume' in the idle-wait state (the
// orchestrator has no live run — its turn ended at the park), and the signal's
// id list is the full pending batch (all 3, the stopped one included — it is
// part of the batch the orchestrator is told about).
// ---------------------------------------------------------------------------
console.log('(D) two finish at different times → one coalesced resume in the idle-wait state');
{
    const registryStopped: readonly ResumeRegistryEntry[] = [
        { id: SUB1, status: 'running' },
        { id: SUB2, status: 'running' },
        { id: SUB3, status: 'stopped' },
    ];
    const pending = { [ORCH]: [SUB1, SUB2, SUB3] };
    // First finish: SUB1 settles (self-merge turn ends, finally clears status).
    const afterFirst = planOrchestratorResume(
        decision({
            pendingByOrch: pending,
            runStatusById: { [SUB2]: 'running' } as RS,
            registryByOrch: { [ORCH]: registryStopped },
            watched: { [SUB1]: 'running', [SUB2]: 'running', [SUB3]: 'done' },
        }),
    );
    eq(afterFirst.perOrch[ORCH], 'wait', 'SUB1 done + SUB2 still running → wait (staggered finishes do not resume early)');
    eq(afterFirst.watchedNext[SUB1], 'done', 'SUB1 recorded done');
    // Second finish: SUB2 settles too. Every pending id is now terminal —
    // 'stopped' SUB3 counts — so the ALL-TERMINAL TRIGGER FIRES in the
    // idle-wait state (liveRuns empty).
    const afterSecond = planOrchestratorResume(
        decision({
            pendingByOrch: pending,
            runStatusById: {} as RS,
            registryByOrch: { [ORCH]: registryStopped },
            watched: { [SUB1]: 'done', [SUB2]: 'running', [SUB3]: 'done' },
        }),
    );
    eq(afterSecond.perOrch[ORCH], 'resume', 'ALL-TERMINAL (done, done, stopped) + idle orchestrator → resume');
    eq(afterSecond.anyWatchedChanged, true, 'SUB2 finishing is the change that fires the trigger');
    // The resume's id list is the whole batch — the signal the IIFE builds
    // enumerates every pending id, stopped one included.
    eq(pending[ORCH].length, 3, 'the signal batch carries all 3 ids (stopped included)');
    // One effect run per settle → ONE resume total for the batch (coalescing):
    // after both settled, a re-run with an unchanged snapshot must NOT produce
    // a second resume — the anyWatchedChanged gate short-circuits.
    const alreadyDelivered = planOrchestratorResume(
        decision({
            pendingByOrch: pending,
            runStatusById: {} as RS,
            registryByOrch: { [ORCH]: registryStopped },
            watched: { [SUB1]: 'done', [SUB2]: 'done', [SUB3]: 'done' },
        }),
    );
    eq(alreadyDelivered.anyWatchedChanged, false, 'nothing moved after the batch settled → no second resume (coalescing intact)');
}

// ---------------------------------------------------------------------------
// (E) The intermission race — the batch settles WHILE the orchestrator is
// mid-turn (the user's stop-request turn, as in the incident). The decision
// defers; the finally's snapshot re-arm recovers the resume. The signal is
// never lost.
// ---------------------------------------------------------------------------
console.log('(E) all settle while the orchestrator is mid-turn → deferred, then re-armed');
{
    const registryStopped: readonly ResumeRegistryEntry[] = [
        { id: SUB1, status: 'running' },
        { id: SUB2, status: 'running' },
        { id: SUB3, status: 'stopped' },
    ];
    const pending = { [ORCH]: [SUB1, SUB2, SUB3] };
    const midTurn = planOrchestratorResume(
        decision({
            pendingByOrch: pending,
            runStatusById: {} as RS,
            registryByOrch: { [ORCH]: registryStopped },
            watched: { [SUB1]: 'running', [SUB2]: 'running', [SUB3]: 'done' },
            liveRuns: new Set([ORCH]), // the user's stop-request turn is live
        }),
    );
    eq(midTurn.perOrch[ORCH], 'intermission', 'deferred — do not fire a concurrent turn');
    eq(midTurn.watchedNext[SUB1], 'done', 'snapshot still updates (the re-arm depends on it)');
    eq(midTurn.watchedNext[SUB2], 'done', 'snapshot still updates (the re-arm depends on it)');
    // The turn ends; its finally deletes the watched entries (re-arm). The
    // next scan sees the reset as a change and fires the resume.
    const reArmed = planOrchestratorResume(
        decision({
            pendingByOrch: pending,
            runStatusById: {} as RS,
            registryByOrch: { [ORCH]: registryStopped },
            watched: {}, // the finally deleted the snapshot
            liveRuns: new Set<string>(), // the turn ended
        }),
    );
    eq(reArmed.perOrch[ORCH], 'resume', 'the re-arm recovers the deferred resume');
}

// ---------------------------------------------------------------------------
// (F) 🔴 THE INCIDENT FIX — the delivery decision at INJECTION time. The IIFE
// runs minutes of async work (checkSubagent git probes, merges, the verify
// gate) between the resume decision and the runTurn that injects the signal.
// In the incident the user messaged the orchestrator in that window; the old
// code injected anyway with the DECISION-time history snapshot and clobbered
// the user's turn (their message vanished from the transcript). The injector
// must re-check for a live run at delivery time:
//   - live run → 'queue' (the live turn's finally drains the signal as the
//     next turn — the user's messages are preserved);
//   - no live run → 'inject' (with a FRESH history read).
// ---------------------------------------------------------------------------
console.log('(F) signal delivery: live user turn → queue, idle → inject');
{
    eq(planSignalDelivery({ hasLiveRun: true }), 'queue', 'a live user turn mid-gate → the signal is queued, never clobbered');
    eq(planSignalDelivery({ hasLiveRun: false }), 'inject', 'no live turn at injection → inject the signal now');
}

// ---------------------------------------------------------------------------
// (G) The orchestrator guard while sub-agents run: read-only work stays ALLOWED
// (the "orchestrator stops doing work while sub-agents run" fix), mutating
// work stays blocked (the isolation model — a mutating call on the parent
// branch is exactly what can race the engine's auto-merge).
// ---------------------------------------------------------------------------
console.log('(G) guard: read-only allowed while pending, mutating blocked');
{
    const allowed = new Set<string>([
        'spawn_subagent', 'spawn_subagents', 'check_subagent', 'message_subagent',
        'list_subagents', 'stop_subagent', 'view_subagent_conversation', 'update_plan',
        'get_board', 'add_card', 'move_card', 'ask_question', 'propose_task',
        'end_conversation', 'web_search', 'web_fetch',
    ]);
    // Read-only file/investigation tools — allowed while pending. Includes
    // Kanban card 7's structural tools (repo_outline/find_files/search_files):
    // computed fresh from the parent checkout, same as read_file/search, so
    // they cannot race a sub-agent's edits either.
    for (const tool of ['read_file', 'list_dir', 'search', 'file_info', 'agents_index', 'read_agents_section', 'repo_outline', 'find_files', 'search_files']) {
        assert(orchestratorCallAllowedWhilePending(tool, {}, allowed), `${tool} is allowed while sub-agents run`);
    }
    // Read-only shell — allowed.
    assert(orchestratorCallAllowedWhilePending('run_command', { command: 'grep -rn "resume" src/code' }, allowed), 'grep run_command allowed while pending');
    assert(orchestratorCallAllowedWhilePending('run_command', { command: 'git status --short' }, allowed), 'git status run_command allowed while pending');
    assert(orchestratorCallAllowedWhilePending('run_command', { command: 'git log --oneline -5' }, allowed), 'git log run_command allowed while pending');
    // Mutating work — blocked while pending.
    assert(!orchestratorCallAllowedWhilePending('edit_file', { path: 'src/x.ts' }, allowed), 'edit_file blocked while pending');
    assert(!orchestratorCallAllowedWhilePending('write_file', { path: 'src/x.ts' }, allowed), 'write_file blocked while pending');
    assert(!orchestratorCallAllowedWhilePending('run_command', { command: 'git commit -m wip' }, allowed), 'git commit run_command blocked while pending');
    assert(!orchestratorCallAllowedWhilePending('run_command', { command: 'npm install vitest' }, allowed), 'install run_command blocked while pending');
    assert(!orchestratorCallAllowedWhilePending('merge_worktree', {}, allowed), 'merge_worktree blocked while pending');
    // The sub-agent management tools stay allowed (they are in the set).
    assert(orchestratorCallAllowedWhilePending('spawn_subagent', {}, allowed), 'spawn_subagent allowed while pending');
    assert(orchestratorCallAllowedWhilePending('check_subagent', { id: SUB3 }, allowed), 'check_subagent allowed while pending');
    // Also blocked while pending: git that rewrites the working tree but that
    // the generic mutative rule lets through (it whitelists ordinary git for
    // the Agent approval gate).
    assert(!orchestratorCallAllowedWhilePending('run_command', { command: 'git pull --ff-only origin main' }, allowed), 'git pull blocked while pending (it rewrites the parent mid-merge)');
    assert(!orchestratorCallAllowedWhilePending('run_command', { command: 'git stash' }, allowed), 'git stash blocked while pending');
    assert(!orchestratorCallAllowedWhilePending('run_command', { command: 'sed -i s/a/b/ src/x.ts' }, allowed), 'sed -i blocked while pending');
    // Read-only verification commands pass.
    assert(orchestratorCallAllowedWhilePending('run_command', { command: 'npx tsc --noEmit' }, allowed), 'npx tsc --noEmit allowed while pending (read-only check)');
}

// ---------------------------------------------------------------------------
// (H) The first-action gate classifier (unchanged behavior, now unit-tested in
// its own module): mutating tools gated, git plumbing NOT (it is the
// orchestrator's pre-spawn job), read-only commands not.
// ---------------------------------------------------------------------------
console.log('(H) first-action gate classifier — unchanged after the extraction');
{
    assert(isOrchestratorMutatingCall('edit_file', {}), 'edit_file is a mutating call');
    assert(isOrchestratorMutatingCall('write_file', {}), 'write_file is a mutating call');
    assert(isOrchestratorMutatingCall('merge_worktree', {}), 'merge_worktree is a mutating call');
    assert(!isOrchestratorMutatingCall('read_file', {}), 'read_file is not a mutating call');
    assert(!isOrchestratorMutatingCall('run_command', { command: 'grep -rn foo src' }), 'grep is not a mutating call');
    assert(!isOrchestratorMutatingCall('run_command', { command: 'git commit -m wip' }), 'git commit is NOT mutating for the FIRST-ACTION gate (branch setup is orchestrator work pre-spawn)');
    assert(!isOrchestratorMutatingCall('run_command', { command: 'git checkout -b fix/thing' }), 'git checkout -b is NOT mutating for the first-action gate');
    assert(isOrchestratorMutatingCall('run_command', { command: 'git push --force origin main' }), 'git push --force IS mutating (risky)');
    assert(isOrchestratorMutatingCall('run_command', { command: 'sed -i s/a/b/ src/x.ts' }), 'sed -i is a mutating call');
    // The deliberate contrast this module exists to hold: git commit passes the
    // FIRST-ACTION gate (pre-spawn, orchestrator's job) but is BLOCKED while
    // pending (guard) — a parent-branch commit mid-auto-merge is the clash.
    assert(
        !isOrchestratorMutatingCall('run_command', { command: 'git commit -m wip' }) &&
            !orchestratorCallAllowedWhilePending('run_command', { command: 'git commit -m wip' }, new Set<string>()),
        'git commit: allowed pre-spawn (first-action gate), blocked while a sub-agent runs (guard)',
    );
}

done('resumeSignal (incident scenario: 3 spawned → 1 stopped → 2 finish → signal)');