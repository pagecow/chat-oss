// ⏳🔴 REGRESSION — a queued user message must never be REPLACED by a
// background-task-finished wake.
//
// THE INCIDENT (real, 2026-10-15, conversation 1792063119379-0ea7ab5d6e01a8,
// found in the live app DB):
//
//   The owner queued a message while a long turn ran ("…i asked for 'beta' text
//   to be removed … i want Agent Notify to be instructed to encourage the user
//   to action…"). As that turn ended, two background tasks finished in the same
//   instant. runTurn's finally bumped the durable-wake tick (deliver the owed
//   completions) and, a macrotask later, drained the queued message into its own
//   follow-up turn. Between those two moments the wake effect ran: the ending
//   turn had just cleared runsRef, so the wake's guard read the conversation as
//   idle, claimed it and injected its hidden wake turn. The drain's guard only
//   checked the orchestrator/background holds — none of which knew about the
//   injected wake — so BOTH turns started.
//
//   runTurn writes `messages: [...history, userMessage, assistantMessage]` —
//   a REPLACEMENT from a history snapshot. The wake turn's snapshot predated the
//   drain's write, so its write erased the queued user message and its reply:
//   the stored transcript has the wake user turns (seq 4/6/8/10, hidden) and no
//   trace of the queued message anywhere — the owner had to ask "did you not
//   get my last message?". The queued turn kept running invisibly (it created
//   the `fix/agent-notify-out-of-beta` worktree and started a build whose
//   completion wake landed in this same conversation, where the agent could not
//   tell where it came from).
//
// WHAT THIS TEST PINS:
//   (1) THE INCIDENT ORDER, through the SHIPPED gate (`planNextTurn`): a live
//       turn + a queued message → nothing may start; the task finishing as the
//       turn ends → the wake goes FIRST and the drain HOLDS (the queue is not
//       cleared, the message is not dropped);
//   (2) the broken order is genuine — with the old rule (only the orchestrator
//       /background holds), the drain fires and the wake's replace-write erases
//       the queued message from the transcript (reproduced, not asserted from
//       memory);
//   (3) after the wake turn ends, the drain fires: the queued message is a
//       VISIBLE (non-hidden) user turn — it survives quietTurns' render filter
//       — and the wake turn's output is in the model context the queued turn
//       starts from;
//   (4) the REVERSE order is safe too: a drain that claims first blocks the
//       wake effect (guard reads runsRef + both claim refs), the completion
//       stays pending and is delivered when the drain turn ends — with the
//       queued turn replayed in the wake turn's model context;
//   (5) THE ENGINE WIRING, asserted against the shipped useChat.ts source:
//       the drain's gate + claim, the claim release at registration, and the
//       wake effect's guards reading the drain claim.
//
// Run: npx tsx src/code/turn/nextTurnGate.test.ts

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { planNextTurn, type NextTurnGateInput } from './nextTurnGate';
import { BackgroundTaskRegistry } from '../backgroundTasks';
import { MonitorRegistry } from '../monitor';
import { drainQueuedContent } from '../midTurnSend';
import { visibleMessages } from '../quietTurns';
import { buildHistoryTurns, type HistoryMessage } from '../../lib/history';
import { createAsserts } from './testContext';
import type { ChatMessage } from '../../components/ChatPanel';

const { assert, eq, includes, done } = createAsserts();

// ---------------------------------------------------------------------------
// The incident's cast, modelled on the engine's four synchronous facts:
//   liveRun  = runsRef.current.has(conversationId)
//   wakeC    = wakeInFlightRef.current.has(conversationId)
//   drainC   = drainInFlightRef.current.has(conversationId)
//   pending  = a terminal, undelivered task/monitor notification for THIS chat
// plus the queue itself.
// ---------------------------------------------------------------------------
const QUEUED_TEXT =
    'remove the "beta" text from all sites (Agent Notify is out of beta) and instruct the agent to encourage action on blank-slate first messages';

const state = (over: Partial<NextTurnGateInput> = {}): NextTurnGateInput => ({
    hasLiveRun: false,
    wakeClaimed: false,
    drainClaimed: false,
    wakePending: false,
    hasQueuedMessages: false,
    ...over,
});

/** The wake effect's guard, as shipped: it skips while a run is live or ANY
 *  start is claimed (runsRef + both claim refs — source-pinned in (5)). */
const wakeGuardBlocks = (s: NextTurnGateInput): boolean =>
    s.hasLiveRun || s.wakeClaimed || s.drainClaimed;

/** runTurn's write, verbatim in shape: `messages: [...history, user, assistant]`. */
const turnWrite = (history: ChatMessage[], content: string, hidden: boolean): ChatMessage[] => {
    const user = {
        id: `u-${content.slice(0, 12)}`,
        role: 'user' as const,
        content,
        ...(hidden ? { hidden: true } : {}),
    } as ChatMessage;
    const assistant = { id: `a-${content.slice(0, 12)}`, role: 'assistant' as const, content: '' } as ChatMessage;
    return [...history, user, assistant];
};

/** `ChatMessage` → the model-context shape `buildHistoryTurns` consumes. */
const asHistory = (messages: ChatMessage[]): HistoryMessage[] =>
    messages.map((message) => ({
        role: message.role,
        content: message.content,
        hidden: message.hidden,
        replayTurns: message.replayTurns,
    }));

// ---------------------------------------------------------------------------
// (1) THE INCIDENT ORDER, on the shipped gate.
// ---------------------------------------------------------------------------
console.log('(1) the incident timeline — the wake goes first, the queue HOLDS');
{
    // The long turn is running; the owner's message is queued behind it. The
    // queue holds the message (it is VISIBLE in the queued strip) and no turn
    // may start.
    const midTurn = state({ hasLiveRun: true, hasQueuedMessages: true });
    eq(planNextTurn(midTurn), 'wait', 'a live turn owns the conversation — nothing starts, the message stays queued');

    // THE RACE INSTANT: the turn ends (runsRef cleared, status still running)
    // and a background task reaches a terminal state in the same window. The
    // wake effect has not run yet (the notification is still pending).
    const raceInstant = state({ wakePending: true, hasQueuedMessages: true });
    eq(planNextTurn(raceInstant), 'wake', 'an undelivered completion takes the next slot — the drain HOLDS');
    assert(
        planNextTurn(raceInstant) !== 'drain',
        'the queued message is NOT drained in the race instant (the old code drained here — see (2))',
    );

    // The wake effect claims and injects; its turn registers (runsRef set) while
    // the claim is still nominally held for the registration window.
    const wakeRunning = state({ hasLiveRun: true, wakeClaimed: true, hasQueuedMessages: true });
    eq(planNextTurn(wakeRunning), 'wait', 'the wake turn is live — the drain holds for its whole run');
    assert(wakeGuardBlocks(state({ wakeClaimed: true })), 'the wake guard blocks a second start while the injection is claimed');

    // The wake turn ends. Its claim was released at registration (the shipped
    // release point), its runsRef entry is deleted in its own finally, and its
    // finally drains the queue: nothing is live, nothing is claimed, nothing is
    // pending — only the queued message is left.
    const afterWake = state({ hasQueuedMessages: true });
    eq(planNextTurn(afterWake), 'drain', 'after the wake turn ends the queue drains into its own turn');

    // The drained turn carries the owner's message in full (the shared drain
    // contract) and writes it as a VISIBLE user turn — quietTurns' render
    // filter keeps it.
    const drained = drainQueuedContent([{ id: 'q1', content: QUEUED_TEXT }]);
    eq(drained.content, QUEUED_TEXT, 'the queued message reaches the drained turn intact');
    const transcript = turnWrite([], drained.content, false);
    eq(
        visibleMessages(transcript).filter((message) => message.role === 'user').length,
        1,
        'the queued user turn RENDERS (not hidden, not dropped)',
    );
    eq(visibleMessages(transcript)[0]?.content, QUEUED_TEXT, 'and it renders the owner’s exact text');
}

// ---------------------------------------------------------------------------
// (2) THE BUG, reproduced — the old rule (no wake awareness) loses the message.
//
// Before the gate, the drain's guard was:
//     queue.length > 0 && !waitingOnSubagents && !resumingSubagents && !waitingOnBackground
// — none of which is true in the race instant (the task has FINISHED, so
// waitingOnBackground is false). Both starters fire and the wake's
// replace-write (its history snapshot predates the drain's write) wipes the
// queued message. Reproduced here on the same transcript model.
// ---------------------------------------------------------------------------
console.log('(2) the broken order — the wake’s replace-write erases the queued message (the bug)');
{
    const historyBefore = [{ id: 'u0', role: 'user', content: 'earlier ask', timestamp: 0 } as ChatMessage];
    // The drain fires first (old rule) → the queued turn is written…
    const afterDrain = turnWrite(historyBefore, QUEUED_TEXT, false);
    eq(
        visibleMessages(afterDrain).filter((message) => message.content === QUEUED_TEXT).length,
        1,
        'the queued turn starts visible…',
    );
    // …then the wake turn fires with the history snapshot captured BEFORE that
    // write (the wake effect hydrated during the window) and REPLACES messages.
    const wakeSnapshot = historyBefore; // captured before the drain's write
    const afterWakeWrite = turnWrite(wakeSnapshot, 'Background task finished — npm test', true);
    eq(
        visibleMessages(afterWakeWrite).filter((message) => message.content === QUEUED_TEXT).length,
        0,
        '…and the wake turn’s replace-write ERASES it — the incident, reproduced',
    );
    assert(
        afterDrain.some((message) => message.content === QUEUED_TEXT) &&
            !afterWakeWrite.some((message) => message.content === QUEUED_TEXT) &&
            afterWakeWrite.some((message) => message.content.startsWith('Background task finished')),
        'the queued user+assistant pair is REPLACED by the wake pair — the stored transcript keeps no trace of the message',
    );
}

// ---------------------------------------------------------------------------
// (3) REVERSE ORDER — the drain claims first; the wake waits and is delivered
//     at the drain turn's end, with the queued work in its model context.
// ---------------------------------------------------------------------------
console.log('(3) reverse order — the drain claims first, the wake is delivered after it');
{
    // Nothing live, nothing claimed, nothing pending: the drain may start now.
    eq(planNextTurn(state({ hasQueuedMessages: true })), 'drain', 'an idle conversation drains the queue');
    // It claims SYNCHRONOUSLY before its (async) turn start.
    const draining = state({ drainClaimed: true });
    assert(wakeGuardBlocks(draining), 'the wake effect’s guard sees the drain claim — no rival injection');
    // A completion arriving in that window stays PENDING (never consumed by a
    // skipped injection)…
    const withPending = state({ drainClaimed: true, wakePending: true });
    assert(wakeGuardBlocks(withPending), 'the completion waits while the drain turn is being set up');
    // …the drain turn registers, the claim is released, and a completion that
    // arrives while the turn RUNS is skipped by runsRef (the shipped retry).
    const drainLive = state({ hasLiveRun: true, wakePending: true });
    assert(wakeGuardBlocks(drainLive), 'a completion during the drain turn waits for its end');
    // At the drain turn's end the wake fires. Its history is the LIVE
    // transcript (ensureLoaded reads the current messages), so the queued turn
    // is in the model context the wake turn starts from.
    const queuedTurn: ChatMessage[] = turnWrite([], QUEUED_TEXT, false);
    const replayed = buildHistoryTurns(asHistory(queuedTurn));
    assert(
        replayed.some((turn) => turn.content === QUEUED_TEXT),
        'the wake turn’s model context CONTAINS the queued message — the interruption is seen with the work in front of it',
    );
    eq(planNextTurn(state({ wakePending: true })), 'wake', 'and the wake takes the slot at that point');
}

// ---------------------------------------------------------------------------
// (4) THE REAL REGISTRIES feed the gate — `wakePending` is terminal AND
//     unnotified, so a RUNNING task can never make the drain hold for the
//     wrong reason (that case is the engine's `waitingOnBackground` hold).
// ---------------------------------------------------------------------------
console.log('(4) the registries: pending means terminal AND undelivered');
{
    const tasks = new BackgroundTaskRegistry();
    tasks.start({ taskId: 't1', conversationId: 'c1', command: 'npm test', cwd: null, startedAtMs: 1 });
    eq(tasks.pendingNotifications().length, 0, 'a RUNNING task is not a pending wake (the wait-for-background hold covers it)');
    const tasksPendingFor = (conversationId: string): boolean =>
        tasks.pendingNotifications().some((task) => task.conversationId === conversationId);
    eq(
        planNextTurn(state({ wakePending: tasksPendingFor('c1'), hasQueuedMessages: true })),
        'drain',
        'a running task alone does not hold the drain (waitingOnBackground is the engine-side hold for that)',
    );
    tasks.update('t1', { status: 'completed', exitCode: 0, finishedAtMs: 2 });
    eq(tasksPendingFor('c1'), true, 'the completion is pending until delivered');
    eq(
        planNextTurn(state({ wakePending: tasksPendingFor('c1'), hasQueuedMessages: true })),
        'wake',
        'once terminal, the completion outranks the queue',
    );
    eq(
        planNextTurn(state({ wakePending: tasksPendingFor('c2'), hasQueuedMessages: true })),
        'drain',
        'another conversation’s completion never holds THIS conversation’s queue',
    );
    tasks.markNotified('t1');
    eq(tasksPendingFor('c1'), false, 'delivered → no longer pending');
    eq(planNextTurn(state({ wakePending: tasksPendingFor('c1'), hasQueuedMessages: true })), 'drain', 'and the drain proceeds');

    // The monitor registry feeds the same input on the engine side.
    const monitors = new MonitorRegistry();
    const monitor = monitors.start({
        id: 'm1',
        conversationId: 'c1',
        projectRoot: '/repo',
        condition: { kind: 'file_exists', path: 'tmp/scratch/build.log' },
        intervalMs: 1000,
        timeoutMs: 60_000,
        startedAtMs: 1,
    });
    eq(monitors.pendingNotifications().length, 0, 'a running monitor is not a pending wake');
    monitors.finish(monitor.id, 'timed_out', 'no match within 60000ms');
    eq(
        planNextTurn(
            state({
                wakePending: monitors.pendingNotifications().some((m) => m.conversationId === 'c1'),
                hasQueuedMessages: true,
            }),
        ),
        'wake',
        'a timed-out monitor counts as a pending wake too — the gate is fed by BOTH registries',
    );
}

// ---------------------------------------------------------------------------
// (5) THE ENGINE WIRING — asserted against the shipped useChat.ts source
//     (importing the hook would pull in React + the Tauri bridge + the DB).
// ---------------------------------------------------------------------------
console.log('(5) useChat.ts wiring');
{
    const hook = readFileSync(join(process.cwd(), 'src/code/useChat.ts'), 'utf8');

    // The gate is imported and the drain claim exists.
    includes(hook, "from './turn/nextTurnGate'", 'the gate is imported from turn/nextTurnGate');
    includes(hook, 'const drainInFlightRef = useRef<Set<string>>(new Set());', 'the drain claim ref exists alongside wakeInFlightRef');
    includes(hook, 'const wakeInFlightRef = useRef<Set<string>>(new Set());', 'control: the wake claim ref is still there');

    // THE DRAIN: it consults the gate and claims the slot before firing.
    const DRAIN = 'const nextTurn = planNextTurn({';
    includes(hook, DRAIN, 'the drain consults the shipped gate');
    const drain = hook.slice(hook.indexOf(DRAIN), hook.indexOf(DRAIN) + 2800);
    includes(drain, 'hasLiveRun: runsRef.current.has(conversationId)', 'the gate reads the LIVE run ref');
    includes(drain, 'wakeClaimed: wakeInFlightRef.current.has(conversationId)', '…the wake claim');
    includes(drain, 'pendingNotifications().some((task) => task.conversationId === conversationId)', '…pending TASK notifications');
    includes(drain, 'pendingNotifications().some((monitor) => monitor.conversationId === conversationId)', '…pending MONITOR notifications');
    includes(drain, "nextTurn === 'drain'", 'the drain only fires on the gate’s drain verdict');
    includes(drain, 'drainInFlightRef.current.add(conversationId);', 'the drain CLAIMS the slot before its async turn start');
    includes(drain, 'allHidden ? { hiddenUserMessage: true } : undefined', 'control: the all-hidden queue still drains as a hidden turn');
    assert(
        drain.indexOf("nextTurn === 'drain'") < drain.indexOf('drainInFlightRef.current.add(conversationId);') &&
            drain.indexOf('drainInFlightRef.current.add(conversationId);') < drain.indexOf('runTurnRef.current?.('),
        'order inside the drain: gate verdict → claim → start the turn',
    );

    // THE RELEASE: both claims die the moment the turn registers — from then on
    // runsRef is the guard. (Without this, the drain would see the wake’s claim
    // held during the wake turn’s own finally and defer forever.)
    const REG = 'runsRef.current.set(conversationId, { abort: controller });';
    includes(hook, REG, 'control: the registration line exists');
    const reg = hook.slice(hook.indexOf(REG), hook.indexOf(REG) + 1200);
    const wakeRelease = reg.indexOf('wakeInFlightRef.current.delete(conversationId);');
    const drainRelease = reg.indexOf('drainInFlightRef.current.delete(conversationId);');
    assert(wakeRelease !== -1 && drainRelease !== -1, 'BOTH start claims are released at registration');
    assert(wakeRelease !== -1 && drainRelease !== -1 && wakeRelease < drainRelease, '…right after runsRef.set, wake claim first');

    // THE WAKE GUARDS: both branches skip while a drain start is claimed.
    const WAKE = '// ⏳ DURABLE WAKE';
    includes(hook, WAKE, 'control: the durable-wake effect exists');
    const wake = hook.slice(hook.indexOf(WAKE), hook.indexOf(WAKE) + 10000);
    eq((wake.match(/drainInFlightRef\.current\.has\(/g) ?? []).length, 2, 'both wake branches read the drain claim');
    assert(
        /runsRef\.current\.has\(task\.conversationId\) \|\|\s*wakeInFlightRef\.current\.has\(task\.conversationId\) \|\|\s*drainInFlightRef\.current\.has\(task\.conversationId\)/.test(
            wake,
        ) &&
            /runsRef\.current\.has\(monitor\.conversationId\) \|\|\s*wakeInFlightRef\.current\.has\(monitor\.conversationId\) \|\|\s*drainInFlightRef\.current\.has\(monitor\.conversationId\)/.test(
                wake,
            ),
        'the guard is runsRef || wake claim || drain claim in BOTH the task and the monitor branch',
    );
    // The wake effect's own claim/release shape is untouched (backgroundTasks
    // .test.ts pins it in full; this is the control for THIS test).
    eq((wake.match(/wakeInFlightRef\.current\.add\(conversationId\);/g) ?? []).length, 2, 'control: both wake branches still claim at injection');

    // THE SEND PATH: a message typed during the window queues — the same
    // replacement would otherwise hit a direct send.
    const SEND_GUARD = 'runsRef.current.has(activeConversation.id)';
    includes(hook, SEND_GUARD, 'control: the send path still checks the live run');
    const send = hook.slice(hook.indexOf(SEND_GUARD), hook.indexOf(SEND_GUARD) + 500);
    includes(send, 'wakeInFlightRef.current.has(activeConversation.id)', 'a send during a claimed wake start queues');
    includes(send, 'drainInFlightRef.current.has(activeConversation.id)', '…and during a claimed drain start too');

    // THE BAIL: a runTurn that can never register must not leak the claim.
    const BAIL = 'not found in conversationsRef';
    includes(hook, BAIL, 'control: the missing-conversation bail exists');
    const bail = hook.slice(hook.indexOf(BAIL), hook.indexOf(BAIL) + 900);
    includes(bail, 'wakeInFlightRef.current.delete(conversationId);', 'the bail releases the wake claim');
    includes(bail, 'drainInFlightRef.current.delete(conversationId);', '…and the drain claim');
}

// ---------------------------------------------------------------------------
// (6) THE REDIRECT — the up arrow on a queued message ("Send now — interrupt the
//     current response"), the THIRD turn starter (owner report, 2026-11-19).
//
//     THE FAILURE, reproduced in the live app: a background command finished at
//     the same moment the owner clicked the queued chip's ↑. sendQueuedNow
//     aborted the turn, cleared the queue and suspended on ensureLoaded — with
//     NO claim, so the wake effect (guard: runsRef || wakeInFlight ||
//     drainInFlight) read the chat as idle. Its hidden turn hydrated from
//     conversationsRef, which still held the PRE-redirect transcript (the ref
//     lags state by a render), and runTurn REPLACES messages with its snapshot:
//     the interrupting user message was erased, the redirect's own reply was
//     dropped ("patchMessage: … this turn's output is being dropped"), and the
//     agent carried on with the previous task — its context looking, to the
//     model, as if it had been compacted.
// ---------------------------------------------------------------------------
console.log('(6) the redirect (↑ on a queued message) — it must claim the next-turn slot');
{
    const INTERRUPT = 'BREAKING QUESTION: answer me now';
    const historyBefore = [{ id: 'u0', role: 'user', content: 'SLOWBG start a background command', timestamp: 0 } as ChatMessage];

    // The redirect is itself a claimed start: from the click until its runTurn
    // registers, the wake effect must see it and hold the completion.
    const redirectClaimed = state({ drainClaimed: true, wakePending: true, hasQueuedMessages: false });
    assert(wakeGuardBlocks(redirectClaimed), 'the wake guard blocks while the redirect holds the next-turn claim');
    eq(planNextTurn(redirectClaimed), 'wait', 'and nothing else may start on that conversation');

    // The fix in one line: the claim is what stops the erasure. Reproduce both
    // orders on the same transcript model.
    const afterRedirect = turnWrite(historyBefore, INTERRUPT, false);
    eq(
        visibleMessages(afterRedirect).filter((message) => message.content === INTERRUPT).length,
        1,
        'the redirect writes the interrupting message as a VISIBLE user turn…',
    );
    // WITH the claim the wake cannot run yet, so its stale snapshot is never written.
    // WITHOUT it (the shipped bug) the wake's replace-write erases the interrupt:
    const staleSnapshot = historyBefore; // hydrated before the redirect's write
    const afterWakeWrite = turnWrite(staleSnapshot, 'Background task finished — sleep 999', true);
    eq(
        visibleMessages(afterWakeWrite).filter((message) => message.content === INTERRUPT).length,
        0,
        '…and without the claim the wake’s stale replace-write ERASES it (the incident, reproduced)',
    );

    // With the claim the completion is not lost either: the redirect turn ends, the
    // wake is delivered next, and the interrupting message is in ITS model context.
    const wakeAfterRedirect = turnWrite(afterRedirect, 'Background task finished — sleep 999', true);
    eq(
        buildHistoryTurns(asHistory(wakeAfterRedirect))
            .filter((turn) => typeof turn.content === 'string' && turn.content.includes(INTERRUPT)).length,
        1,
        'the deferred wake turn replays the interrupting message in its history',
    );

    // ── the engine wiring, against the shipped source ────────────────────────
    const hook = readFileSync(join(process.cwd(), 'src/code/useChat.ts'), 'utf8');
    const START = 'const sendQueuedNow = useCallback(';
    includes(hook, START, 'control: sendQueuedNow exists');
    const redirect = hook.slice(hook.indexOf(START), hook.indexOf(START) + 9000);
    const claimAt = redirect.indexOf('drainInFlightRef.current.add(targetConvoId);');
    const abortAt = redirect.indexOf('run?.abort.abort();');
    const awaitAt = redirect.indexOf('await ensureLoaded(targetConvoId);');
    assert(claimAt !== -1, 'the redirect CLAIMS the next-turn slot (drainInFlightRef) — the wake effect reads it');
    assert(claimAt !== -1 && abortAt !== -1 && claimAt < abortAt, 'the claim is taken BEFORE the abort');
    assert(claimAt !== -1 && awaitAt !== -1 && claimAt < awaitAt, '…and before the FIRST await — a claim after a suspension is the race again');
    eq(
        (redirect.match(/drainInFlightRef\.current\.delete\(targetConvoId\);/g) ?? []).length >= 2,
        true,
        'every exit that never registers releases the claim (ensureLoaded failure + rejected turn)',
    );
    includes(redirect, 'redirectingRef.current.delete(targetConvoId);', 'a failed start drops the redirect marker too, so run status cannot stay stuck');
    includes(redirect, "console.error('[chatoss] queued-message redirect turn failed'", 'a rejected redirect turn is never an unobserved promise');
}

done('nextTurnGate — queued message vs background-finished wake');
