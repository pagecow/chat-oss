// 🎼 THE INCIDENT THIS PINS (owner-reported, 2026-10-19, second Mac): three parallel
// orchestrator sub-agents died together when macOS killed the window's web content
// process. v1.29.1 fixed WHERE the user lands afterwards; this file is the follow-up it
// left open — the orchestration itself.
//
// What a reload destroys is everything the auto-resume lived on: `pendingSubagentsRef`
// (which sub-agents the orchestrator is parked on), every run status, the watched
// snapshot. What survives is SQLite: the sub-agent conversations, each with the
// in-flight assistant message written ~1/s while it streamed — partial text and a
// `turnLive` that every NORMAL turn end clears. So after a reload:
//   • the decision engine has nothing to decide on (empty pending list) → the
//     orchestrator idles forever, and only "did you finish?" wakes it;
//   • the registry re-derive stamps every sub-agent `done`, and check_subagent's text
//     classifier says `done` too (the dead turn has prose and no failure marker) →
//     a sub-agent that was cut off mid-edit is reported as FINISHED.
//
// This test simulates that reload end to end on the pure modules and fails on the
// code before this change: reloadRecovery.ts did not exist, there was no durable
// record of what the orchestrator was parked on, and nothing could tell a dead turn
// from a finished one. Run: npx tsx src/code/turn/reloadRecovery.test.ts

import { readFileSync } from 'node:fs';
import { planOrchestratorResume } from './resumeSettle';
import { scanSubagents } from './pendingSubagents';
import {
    INTERRUPTED_CUT_OFF_PHRASE,
    MAX_AUTO_RECOVERIES,
    backendStateFor,
    buildInterruptedBatch,
    finalizeInterruptedContent,
    finalizeInterruptedMessages,
    interruptedNote,
    isInterruptedText,
    isOwnerDead,
    makeSubagentWait,
    markRegistryInterrupted,
    markRegistryRunning,
    orchestratorRecoveryNote,
    planRecovery,
    recoveryMessageId,
    subagentFate,
    subagentResumeMessage,
    type RecoveryConversation,
    type RunOwner,
} from './reloadRecovery';
import type { SubagentRef } from '../../lib/orchestratorTools';
import { createAsserts } from './testContext';

const { assert, eq, includes, done } = createAsserts();

// ── The world as persisted at the instant the page died ──────────────────────────
const PAGE_THAT_DIED: RunOwner = { win: 'main', epoch: 'epoch-before-the-reload' };
const PAGE_AFTER_RELOAD: RunOwner = { win: 'main', epoch: 'epoch-after-the-reload' };
const NOW = 1_760_000_000_000;

const turnLive = { start: NOW - 60_000, tools: 7, tokens: 12_000 };

const subagent = (id: string, over: Partial<RecoveryConversation> = {}): RecoveryConversation => ({
    id,
    orchestratorId: 'orch',
    messages: [
        { id: `${id}-u`, role: 'user', content: `Do the ${id} task` },
        { id: `${id}-a`, role: 'assistant', content: `⚙ \`read_file\` — src/${id}.ts\n\nI am part way through ${id}…`, turnLive },
    ],
    ...over,
});

const finishedSubagent = (id: string): RecoveryConversation =>
    subagent(id, {
        messages: [
            { id: `${id}-u`, role: 'user', content: `Do the ${id} task` },
            { id: `${id}-a`, role: 'assistant', content: `Done — ${id} is implemented and merged.` },
        ],
    });

const orchestrator = (ids: string[], over: { recoveries?: number; owner?: RunOwner } = {}) => ({
    id: 'orch',
    subagentWait: makeSubagentWait({ ids, at: NOW - 90_000, owner: over.owner ?? PAGE_THAT_DIED, recoveries: over.recoveries }),
});

const world = (...subs: RecoveryConversation[]): RecoveryConversation[] => [
    { id: 'orch', messages: [{ id: 'o1', role: 'assistant', content: '_Waiting for 3 sub-agents…_' }] },
    ...subs,
];

const READY = { restartedThisWindow: true, backend: 'ready' as const };

// ── 1. who owns a park, and is that owner dead? ──────────────────────────────────
console.log('owner liveness — only a PROVABLY dead owner is ever recovered');
{
    eq(isOwnerDead(PAGE_THAT_DIED, PAGE_AFTER_RELOAD), true, 'this window, an earlier page → my dead predecessor');
    eq(isOwnerDead(PAGE_AFTER_RELOAD, PAGE_AFTER_RELOAD), false, 'this window, THIS page → it is alive, never touch it');
    const elsewhere: RunOwner = { win: 'main-2', epoch: 'x' };
    eq(isOwnerDead(elsewhere, PAGE_AFTER_RELOAD, new Set(['main', 'main-2'])), false, 'another window that still exists → its run is alive');
    eq(isOwnerDead(elsewhere, PAGE_AFTER_RELOAD), false, 'liveness of other windows unknown → leave it alone (never guess a run dead)');
    eq(isOwnerDead(elsewhere, PAGE_AFTER_RELOAD, new Set(['main'])), true, 'another window that no longer exists → its run died with it');
}

// ── 2. is a sub-agent finished, or cut off? ──────────────────────────────────────
console.log('subagentFate — a turn that never ended is not a finished one');
{
    eq(subagentFate(subagent('A')), 'interrupted', 'last assistant message still carries turnLive → the turn died');
    eq(subagentFate(finishedSubagent('C')), 'settled', 'a turn that ended cleared turnLive → settled');
    eq(subagentFate(undefined), 'missing', 'a deleted conversation is missing, not done');
    eq(subagentFate(subagent('S', { messagesLoaded: false, messages: [] })), 'unloaded', 'a sidebar stub cannot be judged — never assumed settled');
    eq(subagentFate(subagent('E', { messages: [] })), 'empty', 'no messages at all: it never started, so there is nothing to continue');
    const finalised = subagent('F', {
        messages: [
            { id: 'u', role: 'user', content: 'task' },
            { id: 'a', role: 'assistant', content: `half done\n\n${interruptedNote('reload')}` },
        ],
    });
    eq(subagentFate(finalised), 'interrupted', 'a dead turn that was already finalised is STILL interrupted (a second reload must not forget it)');
    const continuedAndFinished = subagent('G', {
        messages: [
            { id: 'u', role: 'user', content: 'task' },
            { id: 'a', role: 'assistant', content: `half done\n\n${interruptedNote('reload')}` },
            { id: 'u2', role: 'user', content: subagentResumeMessage('reload') },
            { id: 'a2', role: 'assistant', content: 'All done now.' },
        ],
    });
    eq(subagentFate(continuedAndFinished), 'settled', 'once it was continued and finished, only its LAST turn counts');
}

// ── 3. THE REPRO ─────────────────────────────────────────────────────────────────
console.log('THE REPRO: a reload with a parked orchestrator and dead sub-agents');
{
    const conversations = world(subagent('A'), subagent('B'), finishedSubagent('C'));
    const batch = orchestrator(['A', 'B', 'C']);

    // What the engine had before this change: after the reload its in-memory pending
    // list is EMPTY, so the resume decision has nothing to decide — the orchestrator
    // never hears a word and idles until the user types "did you finish?".
    const before = planOrchestratorResume({
        pendingByOrch: {},
        runStatusById: {},
        registryByOrch: {},
        watched: {},
        liveRuns: new Set<string>(),
        stuckRespawning: new Set<string>(),
    });
    eq(Object.keys(before.perOrch).length, 0, 'BEFORE: an empty pending list resumes nothing — the orchestrator is stranded');

    // …and the registry re-derive stamped every sub-agent done, so a status read lied.
    const scan = scanSubagents({ orchestratorId: 'orch', registry: undefined, conversations, runStatusById: {} });
    eq(scan.pending.length, 0, 'BEFORE: after a reload no sub-agent counts as pending (all idle) — dead ones included');

    // THE FIX: the park was written down, so the reloaded page can find it again.
    const plan = planRecovery({ orchestrator: batch, conversations, me: PAGE_AFTER_RELOAD, ...READY });
    eq(plan.action, 'continue', 'a reload of the owning window continues the interrupted sub-agents automatically');
    eq(plan.interrupted.join(','), 'A,B', 'the two cut-off sub-agents are detected as interrupted');
    eq(plan.settled.join(','), 'C', 'the one that finished before the page died stays settled');
    eq(plan.cause, 'reload', 'and the cause is named');

    // The engine re-parks the orchestrator on what is running again (A and B); C is
    // already settled. The ORIGINAL decision engine then takes it from there.
    const reparked = plan.interrupted;
    const whileRunning = planOrchestratorResume({
        pendingByOrch: { orch: reparked },
        runStatusById: { A: 'running', B: 'running' },
        registryByOrch: { orch: [{ id: 'A', status: 'running' }, { id: 'B', status: 'running' }] },
        watched: {},
        liveRuns: new Set<string>(),
        stuckRespawning: new Set<string>(),
    });
    eq(whileRunning.perOrch.orch, 'wait', 'AFTER: the continued sub-agents are running, so the orchestrator waits for them');
    const whenSettled = planOrchestratorResume({
        pendingByOrch: { orch: reparked },
        runStatusById: {},
        registryByOrch: { orch: [{ id: 'A', status: 'done' }, { id: 'B', status: 'done' }] },
        watched: { A: 'running', B: 'running' },
        liveRuns: new Set<string>(),
        stuckRespawning: new Set<string>(),
    });
    eq(whenSettled.perOrch.orch, 'resume', 'AFTER: when they finish, the orchestrator is resumed (merge + the finished signal) — nobody types "did you finish?"');

    // And the dead turns are never reported done: the finalised message reads stopped.
    const dead = interruptedNote('reload');
    assert(dead.startsWith('_Stopped._'), 'the note STARTS with the engine\'s own stop marker, so check_subagent / the transcript / the settle path all classify the sub-agent stopped, not done');
    assert(isInterruptedText(`half a thought\n\n${dead}`), 'and the interruption is recognisable afterwards (so the signal can say "interrupted", not just "stopped")');
    assert(!isInterruptedText('_Stopped._'), 'a plain user Stop is NOT an interruption');
}

// ── 4. policy: when to act, and when only to ask ─────────────────────────────────
console.log('policy — automatic only where it is safe; otherwise a card, never silence');
{
    const conversations = world(subagent('A'), subagent('B'), finishedSubagent('C'));
    const batch = orchestrator(['A', 'B', 'C']);

    const relaunch = planRecovery({ orchestrator: batch, conversations, me: PAGE_AFTER_RELOAD, restartedThisWindow: false, backend: 'ready' });
    eq(relaunch.action, 'offer', 'a cold relaunch (not a web-view restart) offers a Resume card instead of starting agents the user did not ask for');
    eq(relaunch.cause, 'relaunch', 'and says it was a relaunch');

    const spent = planRecovery({ orchestrator: orchestrator(['A', 'B'], { recoveries: MAX_AUTO_RECOVERIES }), conversations, me: PAGE_AFTER_RELOAD, ...READY });
    eq(spent.action, 'offer', 'after the automatic budget is spent (a batch that keeps killing the page) it asks instead of looping');
    const oneLeft = planRecovery({ orchestrator: orchestrator(['A', 'B'], { recoveries: MAX_AUTO_RECOVERIES - 1 }), conversations, me: PAGE_AFTER_RELOAD, ...READY });
    eq(oneLeft.action, 'continue', 'one short of the budget still continues automatically');

    eq(planRecovery({ orchestrator: batch, conversations, me: PAGE_AFTER_RELOAD, restartedThisWindow: true, backend: 'checking' }).action, 'wait', 'the model backend is still being probed → wait; never start a turn with an unresolved model list (it would run with no tools)');
    eq(planRecovery({ orchestrator: batch, conversations, me: PAGE_AFTER_RELOAD, restartedThisWindow: true, backend: 'unavailable' }).action, 'offer', 'backend down → a card, which still works once it is back');

    const alive = planRecovery({ orchestrator: orchestrator(['A', 'B', 'C'], { owner: PAGE_AFTER_RELOAD }), conversations, me: PAGE_AFTER_RELOAD, ...READY });
    eq(alive.action, 'none', 'a park this very page owns is alive — never "recovered"');
    const otherWindow = planRecovery({ orchestrator: orchestrator(['A', 'B', 'C'], { owner: { win: 'main-2', epoch: 'q' } }), conversations, me: PAGE_AFTER_RELOAD, liveWindows: new Set(['main', 'main-2']), ...READY });
    eq(otherWindow.action, 'none', 'a park running in ANOTHER live window is never touched');

    const allFinished = world(finishedSubagent('A'), finishedSubagent('B'), finishedSubagent('C'));
    const rearm = planRecovery({ orchestrator: orchestrator(['A', 'B', 'C']), conversations: allFinished, me: PAGE_AFTER_RELOAD, ...READY });
    eq(rearm.action, 'rearm', 'every sub-agent finished before the page died but the orchestrator never heard: just re-arm the auto-resume (merge + signal)');
    const offerWhenClosed = planRecovery({ orchestrator: orchestrator(['A', 'B', 'C']), conversations: allFinished, me: PAGE_AFTER_RELOAD, restartedThisWindow: false, backend: 'ready' });
    eq(offerWhenClosed.action, 'offer', 'but after a relaunch even that waits for the user (it would merge into their repo at launch)');

    const withUnloaded = world(subagent('A'), subagent('B', { messagesLoaded: false, messages: [] }));
    eq(planRecovery({ orchestrator: orchestrator(['A', 'B']), conversations: withUnloaded, me: PAGE_AFTER_RELOAD, ...READY }).action, 'wait', 'a stub among the sub-agents means "not hydrated yet", never "settled"');

    const withMissing = world(subagent('A'));
    const missing = planRecovery({ orchestrator: orchestrator(['A', 'GONE']), conversations: withMissing, me: PAGE_AFTER_RELOAD, ...READY });
    eq(missing.missing.join(','), 'GONE', 'a deleted sub-agent is reported missing');
    eq(missing.interrupted.join(','), 'A', 'and does not stop the others from being continued');

    const nothingLeft = planRecovery({ orchestrator: orchestrator(['GONE']), conversations: world(), me: PAGE_AFTER_RELOAD, ...READY });
    eq(nothingLeft.action, 'none', 'a batch whose sub-agents were all deleted has nothing to recover');

    const empty = world(subagent('E', { messages: [] }));
    const emptyPlan = planRecovery({ orchestrator: orchestrator(['E']), conversations: empty, me: PAGE_AFTER_RELOAD, ...READY });
    eq(emptyPlan.interrupted.length, 0, 'a sub-agent that never produced a message cannot be "continued" (there are no instructions to continue)');
    eq(emptyPlan.action, 'rearm', 'it settles as failed-to-start through the normal path');
}

// ── 5. the durable record ────────────────────────────────────────────────────────
console.log('makeSubagentWait — what is written down at park time');
{
    const wait = makeSubagentWait({ ids: ['A', 'B', 'A'], at: NOW, owner: PAGE_THAT_DIED });
    eq(wait.ids.join(','), 'A,B', 'ids are de-duplicated, in order');
    eq(wait.recoveries, 0, 'a fresh park has been recovered zero times');
    eq(makeSubagentWait({ ids: ['A'], at: NOW, owner: PAGE_THAT_DIED, recoveries: 1 }).recoveries, 1, 'a recovery re-parks with its own count carried forward');
    eq(JSON.parse(JSON.stringify(wait)).owner.epoch, PAGE_THAT_DIED.epoch, 'it survives a JSON round trip (it lives in SQLite)');
}

// ── 6. backend readiness (the "no tools" trap) ───────────────────────────────────
console.log('backendStateFor — never start a turn on a model list that has not loaded');
{
    const base = {
        installedModels: new Map([['qwen3:30b', true], ['fresh:7b', false]]) as ReadonlyMap<string, boolean>,
        isCloud: (m: string) => m.startsWith('cloud::'),
        isCustom: (m: string) => m.startsWith('userkey::'),
    };
    eq(backendStateFor(['qwen3:30b'], { ...base, ollamaState: 'checking' }), 'checking', 'ollama still probing → checking');
    eq(backendStateFor(['qwen3:30b'], { ...base, ollamaState: 'online' }), 'ready', 'online, installed and its capabilities loaded → ready');
    eq(backendStateFor(['fresh:7b'], { ...base, ollamaState: 'online' }), 'checking', 'online and installed but its capabilities have not loaded yet (the /api/show enrichment) → checking: a turn now would run with NO TOOLS');
    eq(backendStateFor(['qwen3:30b'], { ...base, ollamaState: 'offline' }), 'unavailable', 'offline → unavailable');
    eq(backendStateFor(['gone:7b'], { ...base, ollamaState: 'online' }), 'unavailable', 'online but the model is no longer installed → unavailable');
    eq(backendStateFor(['cloud::x', 'userkey::y'], { ...base, ollamaState: 'offline' }), 'ready', 'cloud / BYOK models do not need the local daemon');
    eq(backendStateFor(['cloud::x', 'qwen3:30b'], { ...base, ollamaState: 'checking' }), 'checking', 'one local model still being checked holds the whole batch');
    eq(backendStateFor([], { ...base, ollamaState: 'offline' }), 'ready', 'nothing to run → nothing to wait for');
}

// ── 7. the words the user and the models read ────────────────────────────────────
console.log('texts');
{
    includes(interruptedNote('reload'), INTERRUPTED_CUT_OFF_PHRASE, 'the reload note carries the recognisable phrase');
    includes(interruptedNote('relaunch'), INTERRUPTED_CUT_OFF_PHRASE, 'so does the relaunch note');
    includes(interruptedNote('reload'), 'reloaded', 'the reload note says what happened');
    includes(interruptedNote('relaunch'), 'closed', 'the relaunch note says what happened');
    const resume = subagentResumeMessage('reload');
    includes(resume, 'did NOT fail', 'the continue message tells the sub-agent it did nothing wrong');
    includes(resume, 'git status', 'and to check its worktree before assuming anything (a command may have been cut off mid-way)');
    includes(resume, 'do not redo', 'and not to redo what is already on disk');

    const plan = planRecovery({ orchestrator: orchestrator(['A', 'B', 'C']), conversations: world(subagent('A'), subagent('B'), finishedSubagent('C')), me: PAGE_AFTER_RELOAD, ...READY });
    const note = orchestratorRecoveryNote(plan, new Map([['A', 'Add parser tests'], ['B', 'Fix the gauge'], ['C', 'Bump version']]));
    includes(note, '2 sub-agents', 'the orchestrator transcript note counts what was interrupted');
    includes(note, 'Add parser tests', 'and names them');
    assert(note.split('\n\n').length <= 3, 'in a short block (it sits under the parking note)');
    assert(!/undefined|NaN|\[object/.test(note), 'with no template leftovers');
    const one = orchestratorRecoveryNote({ ...plan, interrupted: ['A'], settled: [], ids: ['A'] }, new Map([['A', 'Add parser tests']]));
    includes(one, '1 sub-agent ', 'singular is singular');
}

// ── 8. applying the verdict to stored data ──────────────────────────────────────
console.log('finalising a dead turn — the stored transcript must stop claiming it is live');
{
    const dead = subagent('A').messages;
    const out = finalizeInterruptedMessages(dead.map((m) => ({ ...m, runningTool: m.role === 'assistant' ? { name: 'run_command' } : undefined })), 'reload');
    const last = out[out.length - 1];
    assert(last.turnLive === undefined && last.runningTool === undefined, 'the stale turnLive and runningTool are cleared (a "Working…" ghost must not outlive its process)');
    assert(last.content.startsWith('⚙ `read_file`') && isInterruptedText(last.content), 'the partial prose is KEPT and the note is appended after it');
    eq(out[0].content, 'Do the A task', 'the user message is untouched');
    eq(subagentFate({ id: 'A', messages: out }), 'interrupted', 'a finalised dead turn still reads interrupted (so a second reload keeps the verdict)');
    const again = finalizeInterruptedMessages(out, 'reload');
    eq(again[again.length - 1].content, last.content, 'finalising twice appends the note once');
    eq(finalizeInterruptedContent('', 'relaunch'), interruptedNote('relaunch'), 'an empty partial becomes just the note');
    eq(finalizeInterruptedMessages([{ id: 'u', role: 'user' as const, content: 'x' }], 'reload').length, 1, 'with no assistant message there is nothing to finalise (and nothing is invented)');
    eq(dead[dead.length - 1].turnLive !== undefined, true, 'the input array is not mutated');
}

console.log('markRegistryInterrupted — a dead sub-agent is never left reading done');
{
    const entry = (id: string, status: SubagentRef['status']): SubagentRef => ({ id, task: `task ${id}`, model: 'm', branch: `b-${id}`, worktree: true, status, summary: null, startedAt: 1, endedAt: 2 });
    const record = { orch: [entry('A', 'done'), entry('B', 'done'), entry('C', 'done')], other: [entry('Z', 'done')] };
    const after = markRegistryInterrupted(record, 'orch', ['A', 'B'], () => null, NOW);
    eq(after.orch.map((e) => `${e.id}:${e.status}:${e.interrupted ?? false}`).join(' '), 'A:stopped:true B:stopped:true C:done:false', 'the re-derive stamped everything done; the interrupted ones are corrected, the finished one is not');
    eq(after.other[0].status, 'done', 'another orchestrator is untouched');
    eq(record.orch[0].status, 'done', 'the input record is not mutated');
    const fromScratch = markRegistryInterrupted({}, 'orch', ['A'], (id) => entry(id, 'running'), NOW);
    eq(fromScratch.orch[0].status, 'stopped', 'a sub-agent the registry did not know yet is added, already stopped');
    eq(fromScratch.orch[0].interrupted, true, 'and flagged');
    eq(markRegistryInterrupted({}, 'orch', ['A'], () => null, NOW).orch.length, 0, 'an id with no conversation is not invented');
}

console.log('buildInterruptedBatch — the card the user sees');
{
    const plan = planRecovery({ orchestrator: orchestrator(['A', 'B', 'C']), conversations: world(subagent('A'), subagent('B'), finishedSubagent('C')), me: PAGE_AFTER_RELOAD, restartedThisWindow: false, backend: 'ready' });
    const batch = buildInterruptedBatch(plan, new Map([['A', 'Add parser tests'], ['B', 'Fix the gauge'], ['C', 'Bump version']]), NOW);
    eq(batch.ids.join(','), 'A,B', 'Resume continues exactly the interrupted sub-agents');
    eq(batch.tasks.map((t) => `${t.task}:${t.state}`).join(' | '), 'Add parser tests:interrupted | Fix the gauge:interrupted | Bump version:finished', 'every sub-agent of the batch is listed with its state, so the user sees what survived');
    eq(batch.status, 'pending', 'a new card is pending');
    eq(batch.cause, 'relaunch', 'and records why');
    eq(JSON.parse(JSON.stringify(batch)).at, NOW, 'it survives a JSON round trip (the message is persisted)');
}

console.log('markRegistryRunning — the registry must never say done while the wait is armed');
{
    const entry = (id: string, status: SubagentRef['status'], interrupted = false): SubagentRef => ({ id, task: `task ${id}`, model: 'm', branch: null, worktree: false, status, summary: null, startedAt: 1, endedAt: 2, ...(interrupted ? { interrupted: true } : {}) });
    const record = { orch: [entry('A', 'done'), entry('B', 'stopped', true), entry('C', 'done')] };
    const after = markRegistryRunning(record, 'orch', ['A', 'B'], () => null, NOW);
    eq(after.orch.map((e) => `${e.id}:${e.status}:${e.endedAt}:${e.interrupted ?? false}`).join(' '), 'A:running:null:false B:running:null:false C:done:2:false', 'the continued ones read running (endedAt cleared, interrupted dropped); the finished one is left alone');
    eq(record.orch[1].status, 'stopped', 'the input is not mutated');
    eq(markRegistryRunning({}, 'orch', ['A'], (id) => entry(id, 'done', true), NOW).orch[0].status, 'running', 'an unknown sub-agent is added already running');
    eq(markRegistryRunning({}, 'orch', ['A'], (id) => entry(id, 'done', true), NOW).orch[0].interrupted, undefined, 'without the interrupted flag');
    eq(after.orch[0].startedAt, NOW, 'the continued run gets its OWN clock (startedAt = now): the 20-minute time-box nudge keys on it, and an agent that was down for hours must not be told to "wrap up" the instant it resumes');
    eq(after.orch[2].startedAt, 1, 'a sub-agent that was not continued keeps its original start');
}

console.log('recoveryMessageId — two windows recovering one park must not both write the card');
{
    const wait = makeSubagentWait({ ids: ['A'], at: NOW, owner: PAGE_THAT_DIED });
    eq(recoveryMessageId(wait), recoveryMessageId(JSON.parse(JSON.stringify(wait))), 'derived from the park record, so it is the same in every window and across a JSON round trip');
    assert(recoveryMessageId(wait) !== recoveryMessageId({ ...wait, at: NOW + 1 }), 'and a different park gets a different id');
}

// ── WIRING GUARDS ────────────────────────────────────────────────────────────────
// The pure rules above can be perfect and the user still be stranded, because the ways
// this breaks are in the WIRING — and none of them is visible to tsc: the park never
// written down, the record erased too early (before the minutes-long settle finishes),
// the sub-agents started in an order that lets the auto-resume fire on them mid-start,
// a stale history handed to runTurn (which REPLACES the transcript), the restart verdict
// never published. The hook cannot be imported in a bare tsx process, so these are
// source guards (the `launch::tests::main_rs_manages_launch_server_state` trick), each
// MUTATION-CHECKED: break the source, watch the guard fail, restore.
console.log('wiring guards: the engine actually uses the rules');
{
    const read = (relative: string): string => readFileSync(new URL(relative, import.meta.url), 'utf8').replace(/\r\n/g, '\n');
    const engine = read('../useChat.ts');
    const app = read('../../App.tsx');
    const paneMessage = read('../pane/PaneMessage.tsx');
    const storage = read('../storage.ts');
    const slice = (source: string, from: string, to: string): string => {
        const start = source.indexOf(from);
        assert(start !== -1, `found "${from.slice(0, 48)}…"`);
        const end = source.indexOf(to, start + from.length);
        return source.slice(start, end === -1 ? undefined : end);
    };

    // 1. The park is written down, by the park itself.
    const park = slice(engine, 'const parkOnSubagents = (pendingIds: string[]) => {', 'const turnStartedAt = Date.now();');
    assert(/pendingSubagentsRef\.current\[conversationId\] = pendingIds;/.test(park), 'parkOnSubagents still sets the in-memory wait');
    assert(/subagentWait: makeSubagentWait\(\{[\s\S]{0,260}owner: runOwnerRef\.current/.test(park), 'and writes the DURABLE record with this page as its owner (without it a restart finds nothing to recover)');
    assert(/recoveries: sameBatch \? \(prior\?\.recoveries \?\? 0\) : 0/.test(park), 're-parking the SAME batch carries the recovery count (the crash-loop bound must survive an intermission turn)');

    // 2. The record ends exactly where the wait ends — and NOT at the resume decision.
    const stopBody = slice(engine, 'const stop = useCallback((id?: string) => {', '    // Self-heal orphaned run status.');
    assert(/clearSubagentWait\(target\);/.test(stopBody), 'Stop ends the durable wait (a record left behind would have the next boot "recover" a batch the user abandoned)');
    const queuedNow = slice(engine, 'const sendQueuedNow = useCallback(', '    // Send a follow-up');
    assert(/clearSubagentWait\(targetConvoId\);/.test(queuedNow), 'a queued message jumping the line ends it too');
    const resumeEffect = slice(engine, 'const decision = planOrchestratorResume({', '    // 🎼 TIME-BOX NUDGE');
    const beforeDelivery = resumeEffect.slice(0, resumeEffect.indexOf('const liveConvo = conversationsRef.current.find((entry) => entry.id === orchId);'));
    assert(!/clearSubagentWait\(/.test(beforeDelivery), 'the resume DECISION does not erase the record: the settle (probes, merges, the verify gate) takes minutes, and a page that dies inside it must still find the batch');
    const afterDelivery = resumeEffect.slice(resumeEffect.indexOf('const liveConvo = conversationsRef.current.find((entry) => entry.id === orchId);'));
    assert((afterDelivery.match(/clearSubagentWait\(orchId\);/g) ?? []).length === 2, 'it is erased where the finished signal is DELIVERED — once for the queued path, once for the injected turn');
    assert(/clearSubagentWait\(orchId\);\s*setResumePhase\(\{ orchestratorId: orchId, phase: 'synthesizing' \}\);/.test(afterDelivery), 'the injected path erases it immediately before the resumed turn starts');

    // 3. Boot: identity, the restart verdict, the live windows — once.
    const boot = slice(engine, 'const me = await resolveRunOwner();', 'const resumeInterruptedBatch = useCallback(');
    assert(/runOwnerRef\.current = me;/.test(boot), 'the boot effect installs the AUTHORITATIVE owner (the sync window label can be cached wrong in a fresh window)');
    assert(/await Promise\.all\(\[liveWindowLabels\(\), whenWebviewRestartKnown\(\)\]\)/.test(boot), 'and waits for the live window list and for the restart verdict before deciding');
    assert(/recoveryBootRef\.current = \{ me, liveWindows, restarted: restart !== null, at: Date\.now\(\) \};/.test(boot), 'a restart record means "this window reloaded under the user"; its absence means a relaunch (a card, never silent agents)');
    assert(/\}, \[\]\);\s*\/\/ The backend settled/.test(boot), 'the boot effect runs once (empty deps)');
    assert(/\}, \[chat\.ollamaState, chat\.models\]\);/.test(boot), 'and a backend change retries whatever was waiting on it');

    // 4. A live owner is never recovered.
    const recoverOne = slice(engine, 'const recoverOrchestrator = useCallback(', 'const recoverParkedOrchestrators = useCallback(');
    assert(/!isOwnerDead\(wait\.owner, boot\.me, boot\.liveWindows\)\) return;/.test(recoverOne), 'a park whose owner is alive (this page, or another live window) returns before any hydration or work');
    assert(/restartedThisWindow: boot\.restarted/.test(recoverOne) && /planRecovery\(\{/.test(recoverOne), 'the verdict comes from the pure planner');
    assert(/backend === 'checking' && Date\.now\(\) - boot\.at > RECOVERY_BACKEND_DEADLINE_MS\) backend = 'unavailable'/.test(recoverOne), 'a backend that never settles is abandoned for a card at the deadline');
    assert(/model\.capabilities !== undefined/.test(recoverOne), 'a local model counts as ready only once its capabilities loaded (runTurn derives toolsEnabled from them: too early and the sub-agent has NO TOOLS)');

    // 5. The continuation order — the race this prevents is the auto-resume firing on a sub-agent that is "about to run".
    const cont = slice(engine, 'const continueInterruptedSubagents = useCallback(', 'const recoverOrchestrator = useCallback(');
    const order = ['markRegistryRunning(orchestratorSubagentsRef.current', "setRunStatus(id, 'running')", 'reparkOrchestrator(orchestratorId, started, recoveries)', 'runTurnRef.current?.(entry.id'].map((needle) => cont.indexOf(needle));
    assert(order.every((at) => at !== -1) && order.every((at, i) => i === 0 || at > order[i - 1]), 'registry running → statuses running → wait armed → turns started (a terminal registry entry outranks a live "running" in the completion gate, so any other order resumes the orchestrator on sub-agents mid-start)');
    assert(/finalizeInterruptedMessages\(loaded, cause\)/.test(cont) && /entry\.history/.test(cont), 'the turn is handed the FINALISED history (runTurn replaces the transcript with it — a patch applied to state alone would be overwritten by the stale snapshot)');
    assert(/mode: 'auto'/.test(cont) && /entry\.model \? \{ model: entry\.model \}/.test(cont), 'as the same Auto-mode sub-agent on its own model (runTurn would otherwise use the ACTIVE chat\'s model)');
    assert(/runsRef\.current\.has\(id\) \|\| runStatusByIdRef\.current\[id\]\) continue;/.test(cont), 'a sub-agent that is already live is never given a second concurrent turn');
    assert(/setRunStatus\(entry\.id, null\);/.test(cont), 'a turn that fails to start does not leave its sub-agent "running" forever');
    assert(/if \(started\.length === 0\) clearSubagentWait\(orchestratorId\);/.test(recoverOne), 'a continue that could start nothing erases the dead record (or every boot and backend change would "recover" the same nothing again)');

    // 6. The settle path says interrupted, and the classifiers still key on the stop marker the note starts with.
    assert(/interrupted: isInterruptedText\(checked\?\.lastAssistant \?\? ''\)/.test(engine), 'the finished signal names an interrupted sub-agent as interrupted');
    assert(/status === 'stopped' && isInterruptedText\(lastText\)\s*\? interruptedDetail\(subId\)/.test(engine), 'and so does the failure reason handed to the orchestrator');
    assert((engine.match(/text\.includes\('_Stopped\._'\)/g) ?? []).length >= 3, 'check_subagent, the transcript status and the continue-candidate scan still classify by the stop marker — the interruption note starts with it, so a dead turn reads stopped, never done');

    // 7. The restart verdict reaches the engines.
    assert(/publishWebviewRestart\(record\)/.test(app) && /publishWebviewRestart\(null\)/.test(app), 'App publishes Rust\'s answer (and null when asking failed)');
    assert(app.indexOf('const restartRecord = takeWebviewRestart()') !== -1 && app.indexOf('const restartRecord = takeWebviewRestart()') < app.indexOf('const live = await readLiveWindowContext();'), 'it asks FIRST — before the restore work, so the engines are not left waiting on a slow window restore');
    assert(/const restart = await restartRecord;/.test(app), 'and the notice dialog reuses that one answer (Rust hands it over only once per boot)');

    // 8. The card is rendered, and survives a restart.
    assert(/message\.interruptedBatch && engine\.activeConversationId/.test(paneMessage) && /<InterruptedBatchCard/.test(paneMessage), 'PaneMessage renders the Resume card for a message carrying interruptedBatch');
    assert(!/interruptedBatch/.test(storage), 'stripRunState leaves it alone — the card must still be there after another restart (its buttons work from persisted state)');
    assert(/resumeInterruptedBatch,\s*dismissInterruptedBatch,/.test(engine), 'the engine exposes both card actions');
    assert((engine.match(/recoveryMessageId\(wait\)/g) ?? []).length === 3, 'all three recovery notices carry the DERIVED id (a minted one would let two windows each write the card)');
    assert(/if \(messageId && conversation\.messages\.some\(\(entry\) => entry\.id === messageId\)\) return conversation;/.test(engine), 'and appending is idempotent on it');
}

done('reloadRecovery');
