// 🎼 Regression test for the "orchestrator parks on a stale 'running'" HANG.
//
// THE BUG (real repro, 2026-09-04, a deepseek-v4-pro:cloud orchestrator session).
// Two sub-agents finished within ~1s of each other. The engine's wake-up notice
// CONTRADICTED ITSELF — the header said every agent was done, but one agent's
// per-line status still read `running`:
//
//     All 2 sub-agents have finished. Their conversation ids and statuses:
//
//     - 1788534674494-20ad7112b40298: Add pruneIndieInbox cron … — running
//     - 1788534675124-fd410f99a7cbf8: Prod DB: add created_at … — done
//
// The orchestrator trusts the per-line status (the delegator doctrine has it
// deliberately NOT re-read sub-agent transcripts, so the notice is its ONLY view
// of reality), announced "Waiting for 1 sub-agent to finish", and parked FOREVER
// — the all-finished wake-up is the batch's TERMINAL event, so nothing ever
// resumed the run. Only a user message unblocked it. The sub-agent tree in the UI
// showed BOTH agents done, so the underlying store was correct; only the rendered
// status string was stale.
//
// ROOT CAUSE — TWO SOURCES OF TRUTH.
//   • The completion GATE (planOrchestratorResume) resolves each status through
//     `effectiveStatus`, which deliberately folds the REGISTRY into the live
//     run-status: the registry is stamped SYNCHRONOUSLY by stopSubagent /
//     checkSubagent, while `runStatusById` only clears once the finished turn's
//     `finally` runs (async — it can lag a full tool-round). So a sub-agent whose
//     registry says `done` counts as settled even while runStatusById still says
//     `running`. That is why the gate correctly fired 'resume'.
//   • The NOTICE LINE went through checkSubagent, which did its OWN
//     registry-BLIND read — `const live = runStatusByIdRef.current[subId]; if
//     (live === 'running') status = 'running'`. Same sub-agent, two answers.
//
// Hence: gate says all-finished (registry-aware) while the line says running
// (registry-blind). The window is exactly the lag between the registry stamp and
// runStatusById clearing — which is why it takes two agents finishing ~1s apart.
//
// WHAT THIS TEST PINS:
//   (1) The divergence is real — the old registry-blind rule and `effectiveStatus`
//       genuinely disagree on the incident's state (documents the bug).
//   (2) checkSubagent now resolves status through `effectiveStatus`, the SAME
//       function the gate uses — asserted against the SHIPPED useChat.ts
//       source, because that hook cannot be imported here (React + Tauri bridge).
//   (3) Belt-and-braces: the notice can no longer contradict its own header. Even
//       if a non-terminal status reached the composer, the emitted text contains
//       no `running`.
//
// Run: npx tsx src/code/turn/finishedSignalStale.test.ts

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
    effectiveStatus,
    finishedStatusLabel,
    composeFinishedSignalHeader,
    composeFinishedStatusLine,
} from './resumeSettle';
import type { SubagentStatus } from '../../lib/orchestratorTools';
import { createAsserts } from './testContext';

const { assert, eq, includes, done } = createAsserts();

// ---------------------------------------------------------------------------
// (1) THE DIVERGENCE — the incident's exact state, both ways of reading it.
//
// The last agent to finish: its registry entry is already stamped `done` (the
// synchronous stamp) but runStatusById still says `running` (the lagging async
// clear). This is the ~1s window the two agents' near-simultaneous finish opened.
// ---------------------------------------------------------------------------
console.log('the incident state — registry says done, runStatusById still says running');
{
    const runStatusById = { late: 'running', early: undefined } as Record<string, string | undefined>;
    const registryByOrch = { orch: [{ id: 'late', status: 'done' as const }, { id: 'early', status: 'done' as const }] };

    // The GATE's view — registry folded in. This is why it fired 'resume'.
    eq(
        effectiveStatus('late', 'orch', runStatusById, registryByOrch),
        'done',
        'the gate resolves the lagging agent as done (registry wins)',
    );

    // The OLD notice-line view — registry-blind, exactly the shipped rule that
    // produced the contradictory text. Reproduced locally so the disagreement is
    // demonstrated, not asserted from memory.
    const registryBlindStatus = (subId: string): string => {
        const live = runStatusById[subId];
        if (live === 'running') return 'running';
        if (live === 'awaiting') return 'awaiting';
        return 'done';
    };
    eq(registryBlindStatus('late'), 'running', 'the old registry-blind read says running — the stale line');
    assert(
        registryBlindStatus('late') !== effectiveStatus('late', 'orch', runStatusById, registryByOrch),
        'the two readings genuinely DISAGREE — this is the hang, not a cosmetic glitch',
    );
}

// ---------------------------------------------------------------------------
// (2) THE REAL FIX — checkSubagent must resolve through effectiveStatus.
//
// Asserted against the shipped source: importing useChat.ts here would pull
// in React, the Tauri bridge and the DB layer. Same approach as
// src/code/subagentRevive.test.ts, which pins its invariant the same way.
// ---------------------------------------------------------------------------
console.log('checkSubagent resolves status through the gate\'s own effectiveStatus');
{
    const hook = readFileSync(join(process.cwd(), 'src/code/useChat.ts'), 'utf8');

    // Isolate checkSubagent's body so a match elsewhere in this 8k-line hook
    // cannot make the assertion pass by accident.
    const start = hook.indexOf('const checkSubagent = useCallback(');
    assert(start !== -1, 'checkSubagent is still declared as a useCallback in useChat.ts');
    // The next top-level `const … = useCallback(` after it bounds the body.
    const nextDecl = hook.indexOf('= useCallback(', start + 40);
    const body = hook.slice(start, nextDecl === -1 ? start + 8000 : nextDecl);

    // The invariant is WHERE `live` comes from, not what is done with it: the
    // `if (live === 'running')` branch is still correct and still present — what
    // had to change is that `live` is now the RESOLVED (registry-aware) verdict
    // instead of a bare runStatusById lookup.
    assert(
        /const live = effectiveStatus\(/.test(body),
        '`live` is assigned from effectiveStatus — the gate\'s own resolver',
    );
    assert(
        !/const live = runStatusByIdRef\.current\[/.test(body),
        'the registry-BLIND `const live = runStatusByIdRef.current[subId]` read is GONE',
    );
    // It must feed effectiveStatus the REFS, not the render-time state — the
    // orchestrator's turn closure captured a stale runStatusById at creation, and
    // reading state here would reintroduce a different staleness bug.
    includes(body, 'runStatusByIdRef.current', 'it reads the live run-status REF, not captured state');
    includes(body, 'orchestratorSubagentsRef.current', 'it reads the live registry REF, not captured state');

    // The notice composer must use the shared helpers, not a hand-rolled string —
    // otherwise the clamp in (3) is dead code (a handler reading nothing is dead
    // code; the header and the line must both come from resumeSettle.ts).
    includes(hook, 'composeFinishedSignalHeader(', 'the notice header comes from the shared composer');
    includes(hook, 'composeFinishedStatusLine(', 'the notice status lines come from the shared composer');
}

// ---------------------------------------------------------------------------
// (3) BELT-AND-BRACES — the notice cannot contradict its own header.
//
// The card's requirement: "given a batch where the last agent's completion and
// the mirror update land out of order, the emitted text must not contain
// `running` when the header says all finished." Asserted on the composed string.
// ---------------------------------------------------------------------------
console.log('the composed notice never says running under an all-finished header');
{
    // A batch that reached the all-finished gate, but whose last entry still
    // carries a non-terminal status (the out-of-order landing).
    const entries: { subId: string; task: string; status: SubagentStatus }[] = [
        { subId: 'late', task: 'Add pruneIndieInbox cron + created_at column', status: 'running' },
        { subId: 'early', task: 'Prod DB: add created_at, backfill, vacuum', status: 'done' },
    ];

    const notice = [
        composeFinishedSignalHeader(entries.length),
        '',
        entries.map(composeFinishedStatusLine).join('\n'),
    ].join('\n');

    includes(notice, 'All 2 sub-agents have finished', 'the header still reads as the all-finished notice');
    assert(
        !/\brunning\b/.test(notice),
        'the emitted text contains NO `running` — the self-contradiction is impossible',
    );
    // And the clamped agent is still listed (clamping must not drop the line).
    includes(notice, 'late', 'the clamped agent is still listed');
    includes(notice, 'Add pruneIndieInbox cron', 'its task name survives the clamp');
}

console.log('finishedStatusLabel — terminal statuses pass through, running is clamped');
{
    eq(finishedStatusLabel('done'), 'done', 'done passes through');
    eq(finishedStatusLabel('failed'), 'failed', 'failed passes through');
    eq(finishedStatusLabel('stopped'), 'stopped', 'stopped passes through');
    // 'awaiting' is SETTLED for gating purposes (a sub-agent has no user to
    // answer it), so it keeps its actionable phrasing rather than being clamped.
    includes(
        finishedStatusLabel('awaiting'),
        'message_subagent',
        'awaiting keeps its actionable instruction (it is settled, not running)',
    );
    eq(finishedStatusLabel('running'), 'done', 'running is clamped to its terminal value');
}

console.log('singular/plural header wording');
{
    includes(composeFinishedSignalHeader(1), 'All 1 sub-agent has finished', 'singular reads correctly');
    includes(composeFinishedSignalHeader(3), 'All 3 sub-agents have finished', 'plural reads correctly');
}

// ---------------------------------------------------------------------------
// (4) MERGE-COVERAGE FIX (real incident, 2026-09-10): the pending list can
// lose a finished sub-agent (an aborted orchestrator turn clears it
// wholesale), and a sub-agent that dropped out is then NEVER merged — its
// worktree (possibly with UNCOMMITTED work) sits on disk forever and its
// work is silently lost. The resume batch must fold in every TERMINAL
// registry entry that still has a worktree on disk, so the merge loop covers
// the whole registry, not just the pending snapshot.
// ---------------------------------------------------------------------------
console.log('the resume batch merges terminal registry entries with a worktree, not just the pending list');
{
    const hook = readFileSync(join(process.cwd(), 'src/code/useChat.ts'), 'utf8');

    includes(hook, 'const mergeIds = [...subIds, ...extraIds];', 'the merge list is the pending list UNION the registry extras');
    includes(hook, 'orchestratorSubagentsRef.current[orchId]', 'the extras come from the durable registry, not the pending snapshot');
    includes(hook, "entry.status !== 'done' &&", 'only terminal statuses qualify (a running sub-agent is never merged)');
    includes(hook, 'Boolean(convo?.worktreePath)', 'only entries that still HAVE a worktree on disk qualify (idempotent — already-merged ones are skipped)');
    includes(hook, 'composeFinishedSignalHeader(mergeIds.length)', 'the finished signal counts the union, so a recovered sub-agent is listed');
    includes(hook, 'mergeIds.map(async (subId) => {', 'the status probes cover the union too');
    includes(hook, 'for (const [mergeIndex, subId] of mergeIds.entries()) {', 'the serialized merge loop covers the union');
}

// ---------------------------------------------------------------------------
// (5) HIDDEN QUEUED SIGNAL (real incident, 2026-09-10): when the finished
// signal is QUEUED (the orchestrator has a live run at injection time), it
// used to render in the user's queued-message strip — the user had to press
// send on the engine's own signal. The signal is now stamped hidden: the
// strip does not render it, and the drain fires it as a hidden follow-up
// turn (TurnOptions.hiddenUserMessage).
// ---------------------------------------------------------------------------
console.log('a queued finished signal is hidden from the user and drains as a hidden follow-up');
{
    const hook = readFileSync(join(process.cwd(), 'src/code/useChat.ts'), 'utf8');
    const types = readFileSync(join(process.cwd(), 'src/code/codeEngineTypes.ts'), 'utf8');
    const strip = readFileSync(join(process.cwd(), 'src/code/pane/QueuedMessages.tsx'), 'utf8');

    includes(hook, 'const queuedSignal: QueuedMessage = { id: createId(), content: resumeMessage, hidden: true };', 'the queued finished signal is stamped hidden');
    includes(types, 'hidden?: boolean;', 'QueuedMessage carries the hidden flag');
    includes(strip, "messages.filter((message) => !message.hidden)", 'the queued strip filters hidden messages out (the user never sees or sends them)');
    includes(hook, "const allHidden = queue.every((msg) => msg.hidden === true);", 'the drain detects an all-hidden queue');
    includes(hook, 'allHidden ? { hiddenUserMessage: true } : undefined', 'an all-hidden queue drains as a hidden follow-up turn');
}

done('finishedSignalStale');
