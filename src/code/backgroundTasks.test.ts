// Unit tests for the background-task registry (src/code/backgroundTasks.ts).
//
// Run: npx tsx src/code/backgroundTasks.test.ts
//
// The registry is the durable-execution backbone: run_command's
// run_in_background path starts a task here, the Rust done event updates it,
// and the engine's wake effect delivers each completion EXACTLY once. The
// invariants that matter: start → running → complete → notification fires;
// failure exit codes are captured; a notification is never delivered twice;
// and the revision counter (the wake effect's re-run trigger) bumps on every
// mutation.

import assert from 'node:assert/strict';
import {
    BackgroundTaskRegistry,
    backgroundTaskWakeContext,
    backgroundTaskWakeMessage,
    findDuplicateBackgroundTask,
    normalizeBackgroundCommand,
    type BackgroundTask,
} from './backgroundTasks';

const start = (registry: BackgroundTaskRegistry, taskId: string, conversationId = 'convo-1') =>
    registry.start({ taskId, conversationId, command: 'npm run build', cwd: '/repo', startedAtMs: 1000 });

console.log('backgroundTasks — start → running → complete → notification fires');
{
    const registry = new BackgroundTaskRegistry();
    const task = start(registry, 'task-1');
    assert.equal(task.status, 'running', 'a new task starts running');
    assert.equal(task.exitCode, null, 'no exit code while running');
    assert.equal(registry.get('task-1')?.status, 'running', 'the task is retrievable by id');
    assert.equal(registry.pendingNotifications().length, 0, 'a running task does not notify');
    assert.equal(registry.hasRunning(), true, 'hasRunning sees it');

    const updated = registry.update('task-1', { status: 'completed', output: 'built ok', exitCode: 0, finishedAtMs: 5000 });
    assert.equal(updated?.status, 'completed', 'the done event flips it to completed');
    assert.equal(updated?.exitCode, 0, 'the exit code is captured');
    assert.equal(updated?.output, 'built ok', 'the output is captured');
    assert.equal(registry.hasRunning(), false, 'hasRunning clears once it completes');

    const pending = registry.pendingNotifications();
    assert.equal(pending.length, 1, 'a completed task is pending notification');
    assert.equal(pending[0]?.taskId, 'task-1', 'and it is the right task');

    registry.markNotified('task-1');
    assert.equal(registry.pendingNotifications().length, 0, 'markNotified consumes the notification');
    registry.markNotified('task-1');
    assert.equal(registry.pendingNotifications().length, 0, 'markNotified is idempotent — never delivered twice');
}

console.log('backgroundTasks — failure exit codes are captured');
{
    const registry = new BackgroundTaskRegistry();
    start(registry, 'task-fail');
    registry.update('task-fail', { status: 'completed', output: 'error: boom', exitCode: 2, finishedAtMs: 2000 });
    const task = registry.get('task-fail');
    assert.equal(task?.status, 'completed', 'a non-zero exit is still "completed" (the code says what happened)');
    assert.equal(task?.exitCode, 2, 'the failure exit code is captured');
    assert.equal(task?.output, 'error: boom', 'the failure output is captured');
    const message = backgroundTaskWakeMessage(task as BackgroundTask);
    assert.ok(message.includes('exit code 2'), 'the wake message names the failure exit code');
    assert.ok(message.includes('check_background_task'), 'the wake message points at the check tool');
}

console.log('backgroundTasks — timed_out / cancelled / failed statuses');
{
    const registry = new BackgroundTaskRegistry();
    start(registry, 't1');
    start(registry, 't2');
    start(registry, 't3');
    registry.update('t1', { status: 'timed_out', exitCode: -1, finishedAtMs: 2000 });
    registry.update('t2', { status: 'cancelled', exitCode: -1, finishedAtMs: 2000 });
    registry.update('t3', { status: 'failed', exitCode: null, finishedAtMs: 2000 });
    assert.equal(registry.pendingNotifications().length, 3, 'every terminal status notifies');
    assert.ok(backgroundTaskWakeMessage(registry.get('t1') as BackgroundTask).includes('TIMED OUT'), 'timed_out is named');
    assert.ok(backgroundTaskWakeMessage(registry.get('t2') as BackgroundTask).includes('CANCELLED'), 'cancelled is named');
    assert.ok(backgroundTaskWakeMessage(registry.get('t3') as BackgroundTask).includes('FAILED'), 'failed is named');
}

console.log('backgroundTasks — per-conversation scoping and removal');
{
    const registry = new BackgroundTaskRegistry();
    start(registry, 'a', 'convo-1');
    start(registry, 'b', 'convo-2');
    assert.equal(registry.listForConversation('convo-1').length, 1, 'listForConversation scopes to the starter');
    assert.equal(registry.listForConversation('convo-1')[0]?.taskId, 'a', 'and returns the right task');
    registry.remove('a');
    assert.equal(registry.get('a'), undefined, 'remove drops the task');
    assert.equal(registry.list().length, 1, 'the other task survives');
}

console.log('backgroundTasks — the revision counter bumps on every mutation');
{
    const registry = new BackgroundTaskRegistry();
    const before = registry.revision;
    start(registry, 'r1');
    assert.ok(registry.revision > before, 'start bumps the revision');
    const afterStart = registry.revision;
    registry.update('r1', { status: 'completed', exitCode: 0, finishedAtMs: 2000 });
    assert.ok(registry.revision > afterStart, 'update bumps the revision');
    const afterUpdate = registry.revision;
    registry.markNotified('r1');
    assert.ok(registry.revision > afterUpdate, 'markNotified bumps the revision');
    const afterMark = registry.revision;
    registry.markNotified('r1');
    assert.equal(registry.revision, afterMark, 'a no-op markNotified does not bump');
}

console.log('\nbackgroundTasks — registry tests passed.');

// ── Duplicate detection + wake context (the 2026-09-08 double-build) ────────
//
// The v1.20.1 release started the SAME `npm run tauri build` background task
// twice in one session (a hidden resumed turn re-ran it) and the two builds
// raced on the same target dir; later the notarize step was re-run by a
// hidden resumed turn after the visible turn had already completed it. These
// lock the two pure halves of the fix: refuse an identical RUNNING command in
// the same cwd, and give every wake turn the conversation's whole
// background-task state so it never re-does work.

console.log('backgroundTasks — duplicate detection refuses an identical running command');
{
    const registry = new BackgroundTaskRegistry();
    registry.start({
        taskId: 'build-1',
        conversationId: 'convo-1',
        command: 'npm run tauri build -- --target universal-apple-darwin',
        cwd: '/repo',
        startedAtMs: 1000,
    });
    // Whitespace differences must not defeat the comparison.
    const duplicate = findDuplicateBackgroundTask(
        registry,
        'npm   run tauri build\n  -- --target universal-apple-darwin',
        '/repo',
    );
    assert.equal(duplicate?.taskId, 'build-1', 'the same command (whitespace-normalized) in the same cwd is a duplicate');
    assert.equal(
        findDuplicateBackgroundTask(registry, 'npm run tauri build -- --target universal-apple-darwin', '/other-repo'),
        undefined,
        'the same command in a DIFFERENT cwd is a different task',
    );
    assert.equal(
        findDuplicateBackgroundTask(registry, 'npm test', '/repo'),
        undefined,
        'a different command is never a duplicate',
    );
    // A FINISHED identical task is not a duplicate — a legitimate re-run
    // (after fixing an error) must still be allowed.
    registry.update('build-1', { status: 'completed', exitCode: 0, finishedAtMs: 5000 });
    assert.equal(
        findDuplicateBackgroundTask(registry, 'npm run tauri build -- --target universal-apple-darwin', '/repo'),
        undefined,
        'a finished task no longer blocks a re-run',
    );
    // …but a still-RUNNING one does, even after other tasks came and went.
    registry.start({
        taskId: 'build-2',
        conversationId: 'convo-2',
        command: 'npm run tauri build -- --target universal-apple-darwin',
        cwd: '/repo',
        startedAtMs: 6000,
    });
    assert.equal(
        findDuplicateBackgroundTask(registry, 'npm run tauri build -- --target universal-apple-darwin', '/repo')?.taskId,
        'build-2',
        'a running identical task in ANOTHER conversation is still a duplicate — the race is on the files, not the chat',
    );
    registry.start({
        taskId: 'build-3',
        conversationId: 'convo-1',
        command: 'npm run tauri build -- --target universal-apple-darwin',
        cwd: '/repo',
        startedAtMs: 7000,
    });
    const sameConvo = findDuplicateBackgroundTask(registry, 'npm run tauri build -- --target universal-apple-darwin', '/repo');
    assert.ok(sameConvo && sameConvo.status === 'running', 'a running identical task in the SAME conversation is the duplicate');
    assert.ok(
        sameConvo?.taskId === 'build-2' || sameConvo?.taskId === 'build-3',
        'either running copy is reported — the point is that a duplicate EXISTS',
    );
}

console.log('backgroundTasks — normalizeBackgroundCommand collapses whitespace');
{
    assert.equal(normalizeBackgroundCommand('  npm   run build\n\t--prod  '), 'npm run build --prod', 'runs of whitespace collapse to single spaces');
    assert.equal(normalizeBackgroundCommand(''), '', 'an empty command stays empty');
}

console.log('backgroundTasks — the wake context names running and finished tasks');
{
    const registry = new BackgroundTaskRegistry();
    assert.equal(backgroundTaskWakeContext(registry, 'convo-1'), '', 'no tasks → no context block');
    registry.start({ taskId: 'a', conversationId: 'convo-1', command: 'npm run build', cwd: '/repo', startedAtMs: 1000 });
    registry.start({ taskId: 'b', conversationId: 'convo-1', command: 'npm test', cwd: '/repo', startedAtMs: 2000 });
    registry.update('a', { status: 'completed', exitCode: 0, finishedAtMs: 3000 });
    const context = backgroundTaskWakeContext(registry, 'convo-1');
    assert.ok(context.includes('b: RUNNING — npm test'), 'a running task is named RUNNING');
    assert.ok(context.includes('a: finished (exit 0) — npm run build'), 'a finished task is named with its exit code');
    assert.ok(context.includes('do NOT start a duplicate'), 'the context tells the agent not to duplicate running work');
    assert.ok(context.includes('do NOT re-run one that already finished'), '…and not to re-run finished work');
    assert.ok(context.indexOf('b: RUNNING') < context.indexOf('a: finished'), 'most recent first');
    // Other conversations' tasks never leak into this conversation's wake.
    registry.start({ taskId: 'c', conversationId: 'convo-2', command: 'rm -rf /', cwd: '/repo', startedAtMs: 4000 });
    assert.ok(!backgroundTaskWakeContext(registry, 'convo-1').includes('rm -rf'), 'another conversation\u2019s tasks are excluded');
    // The cap: more than 10 tasks keeps only the 10 most recent.
    for (let i = 0; i < 12; i += 1) {
        registry.start({ taskId: `pad-${i}`, conversationId: 'convo-1', command: `echo ${i}`, cwd: '/repo', startedAtMs: 10000 + i });
    }
    const capped = backgroundTaskWakeContext(registry, 'convo-1');
    assert.ok(!capped.includes('a: finished'), 'the oldest task falls off the capped list');
    assert.ok(capped.includes('pad-11'), 'the newest task is kept');
}

// ═════════════════════════════════════════════════════════════════════════════
// THE REACTIVE MIRROR + THE TOP-RIGHT "Background work" CONTAINER
//
// 🔴 The bug these lock: the engine holds the registry in a `useRef`, which does
// NOT re-render, so a multi-minute background command was completely invisible —
// the owner thought the conversation was broken. The fix is a subscription (so no
// call site can be forgotten) plus a pile of pure display decisions. Both halves
// are asserted here: the subscription behaviourally, and the engine/CodeSection
// wiring against the SHIPPED source (a hook that drags in React + the Tauri
// bridge + the DB layer cannot be imported in a bare tsx process — the precedent
// is subagentRevive.test.ts).
// ═════════════════════════════════════════════════════════════════════════════

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createAsserts } from './turn/testContext';
import {
    backgroundTaskLabel,
    backgroundTaskStatusLabel,
    cornerStackTops,
    countVisibleBackgroundTasks,
    formatBackgroundElapsed,
    isBackgroundTaskFinished,
    isBackgroundTaskVisible,
    selectBackgroundTaskPanel,
    CORNER_CHIPS_TOP,
    CORNER_STACK_GAP,
} from './backgroundTasks';

const { assert: ok, eq, includes, done } = createAsserts();

const task = (over: Partial<BackgroundTask> = {}): BackgroundTask => ({
    taskId: 't',
    conversationId: 'convo-1',
    command: 'npm run build',
    cwd: '/repo',
    status: 'running',
    output: '',
    exitCode: null,
    startedAtMs: 1000,
    finishedAtMs: null,
    notified: false,
    ...over,
});

// ── 1. The subscription (why no mutation site can be missed) ─────────────────

console.log('\nbackgroundTasks — the registry notifies subscribers on EVERY mutation');
{
    const registry = new BackgroundTaskRegistry();
    let fired = 0;
    const stop = registry.subscribe(() => {
        fired += 1;
    });
    eq(fired, 0, 'subscribing does not itself notify');
    start(registry, 'sub-1');
    eq(fired, 1, 'start notifies');
    registry.update('sub-1', { output: 'partial' });
    eq(fired, 2, 'update notifies');
    registry.update('nope', { output: 'x' });
    eq(fired, 2, 'an update on an unknown id is not a mutation');
    registry.update('sub-1', { status: 'completed', exitCode: 0, finishedAtMs: 4000 });
    eq(fired, 3, 'the done-event update notifies');
    registry.markNotified('sub-1');
    eq(fired, 4, 'markNotified notifies');
    registry.markNotified('sub-1');
    eq(fired, 4, 'a no-op markNotified does not notify');
    registry.remove('sub-1');
    eq(fired, 5, 'remove notifies');
    registry.remove('sub-1');
    eq(fired, 5, 'removing a gone task does not notify');
    stop();
    start(registry, 'sub-2');
    eq(fired, 5, 'unsubscribe actually detaches (a stale React effect must not leak)');
}

console.log('backgroundTasks — a broken or self-detaching subscriber cannot corrupt the registry');
{
    const registry = new BackgroundTaskRegistry();
    let second = 0;
    registry.subscribe(() => {
        throw new Error('a subscriber blew up');
    });
    registry.subscribe(() => {
        second += 1;
    });
    const created = start(registry, 'boom');
    eq(created.status, 'running', 'the mutation still applied despite a throwing subscriber');
    eq(second, 1, 'the remaining subscribers still ran');

    // A listener that unsubscribes DURING the notify (React cleanup racing a
    // mutation) must fire exactly once and not throw.
    const r2 = new BackgroundTaskRegistry();
    let selfFired = 0;
    const off = r2.subscribe(() => {
        selfFired += 1;
        off();
    });
    start(r2, 'self');
    start(r2, 'self-2');
    eq(selfFired, 1, 'a self-unsubscribing listener fires once and does not throw');

    // 🔴 bump() must iterate a SNAPSHOT of the listener set. A listener that
    // subscribes during a notify (two engine instances, or a remount landing
    // mid-mutation) would otherwise be picked up by the in-flight loop — at
    // best a double-fire, at worst an unbounded one.
    const r3 = new BackgroundTaskRegistry();
    let lateFired = 0;
    let armed = false;
    r3.subscribe(() => {
        if (armed) return;
        armed = true;
        r3.subscribe(() => {
            lateFired += 1;
        });
    });
    start(r3, 'grow');
    eq(lateFired, 0, 'a listener added DURING a notify does not fire in that same pass');
    start(r3, 'grow-2');
    eq(lateFired, 1, '…but it does fire on the next mutation');
}

console.log('backgroundTasks — 🔴 STRUCTURAL: "revision bumped ⇒ subscribers notified", for every method');
{
    // Every public surface of the registry is driven here. A NEW mutator that
    // bumps the revision without notifying (i.e. that does not funnel through
    // bump()) fails this — which is the whole reason the UI mirror can be a
    // subscription instead of five remembered call sites.
    const seed = (registry: BackgroundTaskRegistry) =>
        registry.start({ taskId: 'probe', conversationId: 'c', command: 'x', cwd: null, startedAtMs: 1 });
    const drivers: Record<string, (registry: BackgroundTaskRegistry) => void> = {
        subscribe: (r) => void r.subscribe(() => {})(),
        start: (r) => void r.start({ taskId: 'fresh', conversationId: 'c', command: 'y', cwd: null, startedAtMs: 2 }),
        update: (r) => void r.update('probe', { status: 'completed', exitCode: 0, finishedAtMs: 9 }),
        get: (r) => void r.get('probe'),
        list: (r) => void r.list(),
        listForConversation: (r) => void r.listForConversation('c'),
        pendingNotifications: (r) => void r.pendingNotifications(),
        markNotified: (r) => void r.markNotified('probe'),
        remove: (r) => void r.remove('probe'),
        hasRunning: (r) => void r.hasRunning(),
        hasRunningForConversation: (r) => void r.hasRunningForConversation('c'),
        // Private at the type level, present at runtime — drive it directly so
        // the funnel itself is covered rather than only its callers.
        bump: (r) => void (r as unknown as { bump: () => void }).bump(),
    };
    const methods = Object.getOwnPropertyNames(BackgroundTaskRegistry.prototype).filter(
        (name) => name !== 'constructor' && name !== 'revision',
    );
    for (const name of methods) {
        const driver = drivers[name];
        ok(
            typeof driver === 'function',
            `every registry method is driven by this test — "${name}" is not (add it, and decide whether it must notify)`,
        );
        if (typeof driver !== 'function') continue;
        const registry = new BackgroundTaskRegistry();
        seed(registry);
        let notified = false;
        registry.subscribe(() => {
            notified = true;
        });
        const before = registry.revision;
        driver(registry);
        eq(
            notified,
            registry.revision !== before,
            `${name}: the revision changed exactly when subscribers were notified`,
        );
    }
    eq(methods.length, Object.keys(drivers).length, 'the driver table has no stale entries either');
}

console.log('backgroundTasks — 🔴 the revision is bumped in exactly ONE place');
{
    const source = readFileSync(join(process.cwd(), 'src/code/backgroundTasks.ts'), 'utf8');
    // Kept-string control: if the read/path is wrong, EVERY check below would
    // pass vacuously on an empty string. A check that cannot fail is not a check.
    includes(source, 'export class BackgroundTaskRegistry', 'control: the shipped registry source was actually read');
    eq(
        (source.match(/this\.rev \+= 1/g) ?? []).length,
        1,
        'only bump() touches this.rev — a mutator that bumps it directly would wake the engine while leaving the UI mirror stale',
    );
    includes(source, 'private bump(): void', 'the single funnel is bump()');
}

// ── 2. Which tasks earn a row, and when the container exists at all ──────────

console.log('backgroundTasks — visibility: running always shows; a delivered completion resolves out');
{
    eq(isBackgroundTaskVisible(task()), true, 'a running task always shows');
    eq(isBackgroundTaskVisible(task({ status: 'completed', exitCode: 0, notified: false })), true, 'a finished-but-undelivered task still shows');
    eq(isBackgroundTaskVisible(task({ status: 'completed', exitCode: 0, notified: true })), false, 'once the agent has been told, the row resolves out');
    eq(isBackgroundTaskVisible(task({ status: 'running', notified: true })), true, 'a running task shows even if somehow marked notified');
    for (const status of ['timed_out', 'cancelled', 'failed'] as const) {
        eq(isBackgroundTaskVisible(task({ status, notified: true })), false, `a delivered ${status} task resolves out`);
        eq(isBackgroundTaskFinished(status), true, `${status} counts as finished`);
    }
    eq(isBackgroundTaskFinished('running'), false, 'running is not finished');
}

console.log('backgroundTasks — the container is invisible when there is nothing to show');
{
    const empty = selectBackgroundTaskPanel([], { conversationId: 'convo-1', nowMs: 5000 });
    eq(empty.visible, false, 'no tasks ⇒ no container (never an empty shell over the transcript)');
    eq(empty.cards.length, 0, 'and no rows');
    const allDelivered = selectBackgroundTaskPanel(
        [task({ taskId: 'a', status: 'completed', exitCode: 0, notified: true, finishedAtMs: 2000 })],
        { conversationId: 'convo-1', nowMs: 5000 },
    );
    eq(allDelivered.visible, false, 'a conversation whose only task was already reported ⇒ no container');
    const other = selectBackgroundTaskPanel([task({ taskId: 'a', conversationId: 'convo-2' })], {
        conversationId: 'convo-1',
        nowMs: 5000,
    });
    eq(other.visible, false, "another chat's task does not paint over this one");
    eq(
        selectBackgroundTaskPanel([task({ taskId: 'a', conversationId: 'convo-2' })], { conversationId: null, nowMs: 5000 }).visible,
        true,
        'conversationId: null includes every task',
    );
}

console.log('backgroundTasks — the render gate agrees with the panel, always');
{
    const tasks = [
        task({ taskId: 'a', startedAtMs: 1000 }),
        task({ taskId: 'b', startedAtMs: 2000, status: 'completed', exitCode: 0, finishedAtMs: 2500 }),
        task({ taskId: 'c', startedAtMs: 3000, status: 'completed', exitCode: 0, finishedAtMs: 3500, notified: true }),
        task({ taskId: 'd', startedAtMs: 4000, conversationId: 'convo-2' }),
        task({ taskId: 'e', startedAtMs: 5000 }),
        task({ taskId: 'f', startedAtMs: 6000 }),
        task({ taskId: 'g', startedAtMs: 7000 }),
    ];
    const panel = selectBackgroundTaskPanel(tasks, { conversationId: 'convo-1', nowMs: 10_000 });
    eq(
        countVisibleBackgroundTasks(tasks, 'convo-1'),
        panel.cards.length,
        'the CodeSection render gate and the container can never disagree about "is there anything to show"',
    );
    eq(countVisibleBackgroundTasks(tasks, 'convo-2'), 1, 'the gate scopes to the conversation too');
    eq(countVisibleBackgroundTasks(tasks, null), 6, 'null scope counts every undelivered/running task');
    eq(countVisibleBackgroundTasks([], 'convo-1'), 0, 'no tasks ⇒ gate closed');
}

console.log('backgroundTasks — ordering is stable, and every task earns a row (the list scrolls)');
{
    const tasks = [
        task({ taskId: 'later', startedAtMs: 5000 }),
        task({ taskId: 'first', startedAtMs: 1000 }),
        task({ taskId: 'zz-tie', startedAtMs: 3000 }),
        task({ taskId: 'aa-tie', startedAtMs: 3000 }),
    ];
    const panel = selectBackgroundTaskPanel(tasks, { conversationId: 'convo-1', nowMs: 9000 });
    eq(
        panel.cards.map((card) => card.taskId).join(','),
        'first,aa-tie,zz-tie,later',
        'oldest first, ties broken by id — rows must not reorder under the cursor as tasks finish',
    );
    eq(panel.runningCount, 4, 'the header count is the number still running');

    // 🔴 NO ROW CAP: every visible task earns a row and the list scrolls —
    // a "+N more" line hid tasks the user could not reach.
    const many = Array.from({ length: 9 }, (_, i) => task({ taskId: `t${i}`, startedAtMs: 1000 + i }));
    const uncapped = selectBackgroundTaskPanel(many, { conversationId: 'convo-1', nowMs: 9000 });
    eq(uncapped.cards.length, 9, 'all nine tasks earn a row — none are hidden behind a "+N more" line');
    eq(uncapped.runningCount, 9, 'the running count covers every row');
}

// ── 3. What each row says ────────────────────────────────────────────────────

console.log('backgroundTasks — status wording and tone (a non-zero exit is NOT "done")');
{
    eq(backgroundTaskStatusLabel(task()).statusLabel, 'running', 'running');
    eq(backgroundTaskStatusLabel(task()).tone, 'running', 'running tone');
    const okDone = backgroundTaskStatusLabel(task({ status: 'completed', exitCode: 0 }));
    eq(okDone.statusLabel, 'done', 'exit 0 reads "done"');
    eq(okDone.tone, 'ok', 'exit 0 is the ok tone');
    const failed = backgroundTaskStatusLabel(task({ status: 'completed', exitCode: 2 }));
    eq(failed.statusLabel, 'exit 2', 'a non-zero exit names the code');
    eq(failed.tone, 'error', '…and is the error tone — "completed" must never claim a failed build worked');
    eq(backgroundTaskStatusLabel(task({ status: 'timed_out', exitCode: -1 })).statusLabel, 'timed out', 'timed out');
    eq(backgroundTaskStatusLabel(task({ status: 'timed_out' })).tone, 'error', 'timed out is an error');
    eq(backgroundTaskStatusLabel(task({ status: 'cancelled', exitCode: -1 })).statusLabel, 'cancelled', 'cancelled');
    eq(backgroundTaskStatusLabel(task({ status: 'failed' })).statusLabel, 'failed to start', 'failed to start');
    eq(backgroundTaskStatusLabel(task({ status: 'completed', exitCode: null }).valueOf() as BackgroundTask).statusLabel, 'exit ?', 'a missing exit code degrades legibly');
}

console.log('backgroundTasks — the stall watcher: a silent task says so, then stops');
{
    // A RUNNING task the watcher flagged must not spin silently — the row
    // says "possibly stalled" (the user must not have to ask what is going on).
    const flagged = backgroundTaskStatusLabel(task({ status: 'running', stalled: true }));
    eq(flagged.statusLabel, 'possibly stalled', 'a flagged running task reads "possibly stalled"');
    eq(flagged.tone, 'error', '…with the error tone (alert glyph), not the running spinner tone');
    // The automatic stop arrives as status "stalled" through the done path.
    const stopped = backgroundTaskStatusLabel(task({ status: 'stalled', exitCode: -1 }));
    eq(stopped.statusLabel, 'stopped — stalled', 'the auto-stopped task says why it stopped');
    eq(stopped.tone, 'error', '…as an error');
    // The wake message tells the agent the same thing.
    const wake = backgroundTaskWakeMessage(task({ status: 'stalled', exitCode: -1 }));
    ok(wake.includes('STALLED (stopped automatically'), 'the wake message names the stall');
    // The card carries how long the task has been silent.
    const panel = selectBackgroundTaskPanel(
        [task({ taskId: 'silent', status: 'running', stalled: true, lastOutputAtMs: 10_000 })],
        { conversationId: 'convo-1', nowMs: 760_000 },
    );
    const card = panel.cards.find((c) => c.taskId === 'silent');
    eq(card?.stalled, true, 'the card flags the stall');
    eq(card?.stallElapsedLabel, '12m 30s', 'and says how long the task has been silent');
    eq(
        selectBackgroundTaskPanel([task({ taskId: 'quiet' })], { conversationId: 'convo-1', nowMs: 5000 }).cards[0]
            ?.stallElapsedLabel,
        null,
        'an unflagged task has no stall label',
    );
}

console.log('backgroundTasks — elapsed time: ticks while running, freezes when finished');
{
    const panel = selectBackgroundTaskPanel(
        [
            task({ taskId: 'live', startedAtMs: 1000 }),
            task({ taskId: 'over', startedAtMs: 1000, status: 'completed', exitCode: 0, finishedAtMs: 4000 }),
        ],
        { conversationId: 'convo-1', nowMs: 100_000 },
    );
    const live = panel.cards.find((card) => card.taskId === 'live');
    const over = panel.cards.find((card) => card.taskId === 'over');
    eq(live?.elapsedMs, 99_000, 'a running task measures against now');
    eq(over?.elapsedMs, 3000, "a finished task's clock stops at finishedAtMs");
    eq(over?.elapsedLabel, '3s', 'and its label freezes with it');
    eq(live?.running, true, 'running is flagged for the spinner');
    eq(over?.running, false, 'a finished row shows no spinner');

    // A clock that jumped backwards must not render "-4s".
    eq(
        selectBackgroundTaskPanel([task({ startedAtMs: 9000 })], { conversationId: 'convo-1', nowMs: 5000 }).cards[0]?.elapsedLabel,
        '0s',
        'a backwards clock clamps to 0s',
    );
}

console.log('backgroundTasks — elapsed formatting');
{
    eq(formatBackgroundElapsed(0), '0s', 'zero');
    eq(formatBackgroundElapsed(999), '0s', 'sub-second floors');
    eq(formatBackgroundElapsed(42_000), '42s', 'seconds');
    eq(formatBackgroundElapsed(59_999), '59s', 'just under a minute');
    eq(formatBackgroundElapsed(60_000), '1m 00s', 'the minute boundary is zero-padded (no "1m 0s" jitter)');
    eq(formatBackgroundElapsed(185_000), '3m 05s', 'minutes and seconds');
    eq(formatBackgroundElapsed(3_599_000), '59m 59s', 'just under an hour');
    eq(formatBackgroundElapsed(3_600_000), '1h 00m', 'the hour boundary');
    eq(formatBackgroundElapsed(3_840_000), '1h 04m', 'hours and minutes');
    eq(formatBackgroundElapsed(-5000), '0s', 'negative clamps');
}

console.log('backgroundTasks — the row label is one recognisable line');
{
    eq(backgroundTaskLabel('npm run build'), 'npm run build', 'a short command is untouched');
    eq(
        backgroundTaskLabel('psql   -c\n  "VACUUM FULL"'),
        'psql -c "VACUUM FULL"',
        'newlines and whitespace runs collapse — a heredoc must not blow the row height apart',
    );
    const long = backgroundTaskLabel('a'.repeat(200));
    ok(long.length <= 40, `a long command is truncated to the row width (got ${long.length})`);
    ok(long.endsWith('…'), 'and says so with an ellipsis');
    eq(backgroundTaskLabel('cargo test --all', 8), 'cargo t…', 'the width is overridable');
    eq(backgroundTaskLabel('   '), '', 'a blank command degrades to a blank label, not a crash');

    const panel = selectBackgroundTaskPanel([task({ command: 'x'.repeat(120) })], { conversationId: 'convo-1', nowMs: 2000 });
    eq(panel.cards[0]?.command.length, 120, 'the FULL command survives on the card for the expanded detail');
    ok((panel.cards[0]?.label.length ?? 0) <= 40, 'while the row label stays short');
}

// ── 4. The top-right corner stack: chips → background → orchestrator ─────────

console.log('backgroundTasks — 🔴 the background container can NEVER overlap the OrchestratorBar');
{
    for (const baseTop of [44, 56]) {
        for (const chipsHeight of [0, 30, 118, 400]) {
            for (const backgroundHeight of [1, 28, 96, 640]) {
                const { backgroundTop, orchTop } = cornerStackTops({ baseTop, chipsHeight, backgroundHeight });
                const label = `base ${baseTop} / chips ${chipsHeight} / bg ${backgroundHeight}`;
                ok(orchTop !== undefined, `${label}: the orchestrator gets an explicit top once the container exists`);
                ok(
                    (orchTop ?? 0) >= backgroundTop + backgroundHeight,
                    `${label}: the orchestrator starts at or below the container's bottom edge (${orchTop} vs ${backgroundTop + backgroundHeight})`,
                );
                ok(
                    (orchTop ?? 0) === backgroundTop + backgroundHeight + CORNER_STACK_GAP,
                    `${label}: …with exactly the gap between them`,
                );
                if (chipsHeight > 0) {
                    ok(
                        backgroundTop >= CORNER_CHIPS_TOP + chipsHeight,
                        `${label}: the container also clears the proposed-task chips`,
                    );
                }
            }
        }
    }
}

console.log('backgroundTasks — the corner stack preserves the pre-existing chips behaviour exactly');
{
    // Before this change CodeSection computed `orchTopOffset = hasChips ? 40 +
    // chipsHeight + 8 : undefined`. With no background container that must be
    // bit-for-bit what still happens, or the orchestrator bar moves for no reason.
    for (const chipsHeight of [22, 61, 140]) {
        const { orchTop } = cornerStackTops({ baseTop: 44, chipsHeight, backgroundHeight: 0 });
        eq(orchTop, 40 + chipsHeight + 8, `chips only (${chipsHeight}px): the old formula, unchanged`);
    }
    const none = cornerStackTops({ baseTop: 44, chipsHeight: 0, backgroundHeight: 0 });
    eq(none.orchTop, undefined, 'nothing in the corner ⇒ the orchestrator keeps its CSS default position');
    eq(none.backgroundTop, 44, 'and the container would sit at the corner base');
    eq(
        cornerStackTops({ baseTop: 56, chipsHeight: 0, backgroundHeight: 0 }).backgroundTop,
        56,
        'the sidebar-collapsed base is honoured (the titlebar is taller)',
    );
    // A negative measurement (a detached node) must read as ABSENT, not be
    // added in — otherwise a card is pulled off the top of the window.
    const negative = cornerStackTops({ baseTop: 44, chipsHeight: -10, backgroundHeight: -10 });
    eq(negative.backgroundTop, 44, 'a negative chips height is treated as absent, not subtracted');
    eq(negative.orchTop, undefined, 'a negative container height is treated as absent too');
    eq(
        cornerStackTops({ baseTop: 44, chipsHeight: 0, backgroundHeight: 0 }).backgroundTop,
        44,
        'a zero height is absent as well (the card is not rendered)',
    );
    eq(
        cornerStackTops({ baseTop: 44, chipsHeight: 0, backgroundHeight: 40, gap: 2, chipsTop: 10 }).orchTop,
        86,
        'gap and chipsTop are overridable for tests/layout tweaks',
    );
}

// ── 5. The wiring tsc cannot see ─────────────────────────────────────────────

console.log('backgroundTasks — the ENGINE actually mirrors the registry reactively');
{
    const hook = readFileSync(join(process.cwd(), 'src/code/useChat.ts'), 'utf8');
    const REF_DECL = 'const backgroundTasksRef = useRef(new BackgroundTaskRegistry());';
    // Kept-string control — without this every assertion below could pass
    // vacuously against the wrong file.
    includes(hook, REF_DECL, 'control: the engine still owns the registry in a ref');

    // Isolate: the mirror must sit WITH the registry declaration, not "somewhere
    // in an 8,000-line file" where an unrelated match could pass by accident.
    // The window runs to the refresh callback (the next engine const after the
    // two mirrors), so comment growth between the declaration and the mirror
    // cannot silently push the mirror out of view — the old fixed 3,000-char
    // window did exactly that (the mirror sits 3,148 chars past the ref once the
    // stop-suppression/wake-in-flight refs landed between them).
    const REFRESH = 'const refreshBackgroundTask = useCallback(';
    const mirror = hook.slice(hook.indexOf(REF_DECL), hook.indexOf(REFRESH) + REFRESH.length);
    ok(
        /backgroundTasksRef\.current/.test(mirror) && /\.subscribe\(sync\)/.test(mirror),
        '🔴 the engine SUBSCRIBES to the registry — a ref cannot re-render, so without this no UI can ever see a background task',
    );
    includes(mirror, 'setBackgroundTaskList(', '…and mirrors it into React state');
    ok(/\.list\(\)\.map\(\(task\) => \(\{ \.\.\.task \}\)\)/.test(mirror), '…snapshotting COPIES, so a re-render sees new identities');

    // The user-facing "check on it" must reuse check_background_task's own
    // authority (the Rust registry), not a new IPC path.
    includes(hook, REFRESH, 'the engine exposes a refresh');
    const refresh = hook.slice(hook.indexOf(REFRESH), hook.indexOf(REFRESH) + 1600);
    includes(refresh, 'agentExecBackgroundStatus(taskId)', 'refresh reads Rust — the same authority check_background_task uses');
    includes(refresh, 'registry.update(taskId', '…reconciles the JS registry (the recovery for a lost done event)');
    includes(refresh, 'setDurableWakeTick(', '…and re-arms the wake so the agent is told too');
    ok(!/markNotified/.test(refresh), 'refresh must NOT consume the notification — the agent has not been told yet');

    // Exposed on the engine contract, or the container has nothing to render.
    ok(/\n        backgroundTasks: backgroundTaskList,/.test(hook), 'the engine exposes the reactive list');
    ok(/\n        refreshBackgroundTask,/.test(hook), 'the engine exposes refreshBackgroundTask');
    ok(/\n        stopBackgroundTask,/.test(hook), 'the engine exposes stopBackgroundTask');
}

// ── 6. Stop is FINAL, and a wake turn cannot be raced ───────────────────────
//
// The 2026-09-09 report: a conversation stopped mid-wait re-opened itself when
// its background task finished (sidebar dot back, composer flipped to Stop),
// and the wake effect could inject a second turn while its own first wake turn
// was still being set up. Both are wiring bugs tsc cannot see, pinned here.

console.log('backgroundTasks — Stop is final: suppression + hold + wake all read the same set');
{
    const hook = readFileSync(join(process.cwd(), 'src/code/useChat.ts'), 'utf8');
    includes(hook, 'const stoppedWakesRef = useRef<Set<string>>(new Set());', 'control: the suppression set exists');

    // (1) stop() writes the set — and consumes the notifications of RUNNING
    // work too (a still-running task completing later was the re-open path).
    const STOP = 'const stop = useCallback(';
    includes(hook, STOP, 'control: the stop callback exists');
    const stopFn = hook.slice(hook.indexOf(STOP), hook.indexOf(STOP) + 4200);
    includes(stopFn, 'stoppedWakesRef.current.add(target);', 'Stop marks the conversation wake-suppressed');
    ok(
        /for \(const task of backgroundTasksRef\.current\.listForConversation\(target\)\) \{\s*\n\s*backgroundTasksRef\.current\.markNotified\(task\.taskId\);/.test(stopFn),
        'Stop consumes the notifications of ALL tasks (running included) — the old finished-only sweep let a late completion re-open the chat',
    );
    ok(
        /for \(const monitor of monitorsRef\.current\.listForConversation\(target\)\) \{\s*\n\s*monitorsRef\.current\.markNotified\(monitor\.id\);/.test(stopFn),
        'Stop consumes the notifications of all monitors likewise',
    );

    // (2) The wait-for-background hold releases for a stopped conversation —
    // otherwise the sidebar kept the working dot and the composer kept the
    // Stop button after Stop.
    const HOLD = 'const waitingOnBackground =';
    includes(hook, HOLD, 'control: the hold computation exists');
    const hold = hook.slice(hook.indexOf(HOLD), hook.indexOf(HOLD) + 400);
    includes(hold, '!stoppedWakesRef.current.has(conversationId)', 'the hold is skipped for a stopped conversation');

    // (3) The wake effect drops late completions for a stopped conversation.
    const WAKE = '// ⏳ DURABLE WAKE';
    includes(hook, WAKE, 'control: the durable-wake effect exists');
    const wake = hook.slice(hook.indexOf(WAKE), hook.indexOf(WAKE) + 10000);
    ok(
        (wake.match(/stoppedWakesRef\.current\.has\(/g) ?? []).length >= 3,
        'the wake effect checks the suppression in BOTH the task and the monitor branch (plus the pre-start guard)',
    );
    ok(
        /if \(stoppedWakesRef\.current\.has\(conversationId\)\) return null;/.test(wake),
        'a wake turn claimed BEFORE Stop lands is dropped at start — Stop beats the registration window',
    );

    // (4) A USER turn lifts the suppression (and sweeps stale monitors), so
    // the conversation is not dead forever.
    ok(
        /if \(!options\?\.hiddenUserMessage && options\?\.mode !== 'launch'\) \{\s*\n\s*stoppedWakesRef\.current\.delete\(conversationId\);/.test(hook),
        'a user-initiated turn lifts the suppression — engine plumbing (hidden/launch turns) never does',
    );

    // (5) The in-flight guard: a claimed wake cannot be raced by a second
    // effect run during ensureLoaded (runsRef gains the id only inside the
    // async runTurn).
    includes(hook, 'const wakeInFlightRef = useRef<Set<string>>(new Set());', 'control: the in-flight set exists');
    ok(
        (wake.match(/wakeInFlightRef\.current\.has\(/g) ?? []).length >= 2,
        'both wake branches skip an in-flight wake',
    );
    ok(
        (wake.match(/wakeInFlightRef\.current\.add\(conversationId\);/g) ?? []).length === 2,
        'both wake branches claim the slot at injection',
    );
    ok(
        (wake.match(/wakeInFlightRef\.current\.delete\(conversationId\);\s*\n\s*setDurableWakeTick\(\(tick\) => tick \+ 1\);/g) ?? []).length === 2,
        'both .finally blocks release the claim AND re-bump the tick, so a completion that arrived during the wake turn is still delivered',
    );

    // (6) reconcileRunStatus must not resurrect a stopped conversation's
    // held status on a pane re-mount.
    const RECONCILE = 'const reconcileRunStatus = useCallback(';
    includes(hook, RECONCILE, 'control: reconcileRunStatus exists');
    const reconcile = hook.slice(hook.indexOf(RECONCILE), hook.indexOf(RECONCILE) + 2600);
    includes(reconcile, '!stoppedWakesRef.current.has(id)', 'the pane re-mount guard exempts stopped conversations');
}

console.log('backgroundTasks — monitors have a reactive mirror and a named wait row');
{
    const hook = readFileSync(join(process.cwd(), 'src/code/useChat.ts'), 'utf8');
    const REF_DECL = 'const monitorsRef = useRef(new MonitorRegistry());';
    includes(hook, REF_DECL, 'control: the engine owns the monitor registry in a ref');
    // Same content-anchored window as the task mirror above: the mirrors must sit
    // with the registry declaration, but a fixed char window rots as comments
    // grow between them. Runs to the refresh callback, the next engine const.
    const REFRESH = 'const refreshBackgroundTask = useCallback(';
    const mirror = hook.slice(hook.indexOf(REF_DECL), hook.indexOf(REFRESH) + REFRESH.length);
    ok(
        /monitorsRef\.current/.test(mirror) && /\.subscribe\(sync\)/.test(mirror),
        '🔴 the engine SUBSCRIBES to the monitor registry — without this no UI can ever see a monitor (the bare-"Working…" bug)',
    );
    includes(mirror, 'setMonitorList(', '…and mirrors it into React state');
    ok(/\n        monitors: monitorList,/.test(hook), 'the engine exposes the reactive monitor list on its contract');

    const pane = readFileSync(join(process.cwd(), 'src/code/CodeChatPane.tsx'), 'utf8');
    includes(pane, 'import { monitorWaitLabel } from \'./monitor\';', 'control: the pane imports the label helper');
    includes(pane, 'const monitorsRunning = useMemo(', 'the pane derives this conversation\'s running monitors');
    includes(pane, 'monitorsRunning.length > 0', '…and renders the wait row for monitor-only waits');
    includes(pane, '<MonitorWait label={monitorWaitLabel(monitorsRunning, Date.now())} />', '…with the condition + remaining time in the label');

    const tools = readFileSync(join(process.cwd(), 'src/code/codeAgentTools.ts'), 'utf8');
    includes(tools, "export const CANCEL_BACKGROUND_TASK_NAME = 'cancel_background_task';", 'the cancel_background_task tool is defined');
    includes(tools, "export const CANCEL_MONITOR_NAME = 'cancel_monitor';", 'the cancel_monitor tool is defined');
    includes(tools, 'CANCEL_BACKGROUND_TASK_TOOL,', '…and advertised to the agent');
    includes(tools, 'CANCEL_MONITOR_TOOL,', '…likewise for monitors');
}

console.log('backgroundTasks — CodeSection stacks the container ABOVE the OrchestratorBar');
{
    const section = readFileSync(join(process.cwd(), 'src/code/CodeSection.tsx'), 'utf8');
    includes(section, "import OrchestratorBar from './OrchestratorBar';", 'control: CodeSection still renders the orchestrator bar');
    includes(section, "import BackgroundTasksBar from './BackgroundTasksBar';", 'CodeSection renders the background container');

    const STACK = 'cornerStackTops({';
    includes(section, STACK, 'the corner arithmetic comes from the tested helper, not from inline maths');
    ok(
        /const \{ backgroundTop: bgTasksTop, orchTop: orchTopOffset \} = cornerStackTops\(\{/.test(section),
        '🔴 BOTH tops come from the SAME call — that is what makes the no-overlap property above hold in the app',
    );
    const stack = section.slice(section.indexOf(STACK), section.indexOf(STACK) + 400);
    ok(
        /chipsHeight: hasProposedTasks \? taskChipsHeight : 0,/.test(stack),
        "the stack is fed the chips' real measured height",
    );
    ok(
        /backgroundHeight: bgTaskCount > 0 \? bgTasksHeight : 0,/.test(stack),
        "🔴 …and the background container's real measured height — hard-coding this to 0 is exactly how the orchestrator ends up underneath it",
    );
    includes(section, 'topOffset={orchTopOffset}', 'the orchestrator bar is still fed the offset');
    includes(section, 'top={bgTasksTop}', 'and the container is fed its own top');

    // The height must be measured off THIS element. The file has a second
    // ResizeObserver (the task chips), so isolate the background one's block —
    // a bare "new ResizeObserver" search would pass on the chips' observer.
    const MEASURE = 'const bgTasksRef = useRef<HTMLDivElement>(null);';
    includes(section, MEASURE, 'the container has its own height probe ref');
    const measure = section.slice(section.indexOf(MEASURE), section.indexOf(MEASURE) + 900);
    includes(measure, 'setBgTasksHeight(el.offsetHeight)', 'the height is MEASURED, not estimated (rows expand to show output)');
    includes(measure, 'new ResizeObserver(measure)', '…and re-measured when the card resizes');
    includes(measure, 'ro.observe(el)', '…on the container element itself');
    includes(measure, 'setBgTasksHeight(0)', '…and reset to 0 when the container unmounts, so the orchestrator moves back up');

    includes(section, 'countVisibleBackgroundTasks(', 'the render gate uses the same pure predicate as the container');
    ok(
        /bgTaskCount > 0 && !rightOpen && \(\s*\n\s*<BackgroundTasksBar/.test(section),
        'the container is not rendered at all when idle, and not while the right drawer is open',
    );

    // The user's rule (backlog card), now covering BOTH corner cards: the
    // proposed-task chips AND the background container must hide whenever the
    // right drawer opens — its Terminal tab is exactly what they covered.
    // Hiding = unmounting, and the measured height must drop to 0 WITH it (the
    // stack stays `hasProposedTasks ? taskChipsHeight : 0` /
    // `bgTaskCount > 0 ? bgTasksHeight : 0`, so the collapse is what keeps the
    // card below from leaving a ghost gap under the titlebar).
    includes(
        section,
        'activeEngine.proposedTasks.length > 0 && !ideMode && !rightOpen && (',
        'the Code chips are gated off in IDE view and while the right drawer is open',
    );
    includes(
        section,
        '}, [activeEngine.proposedTasks.length, rightOpen]);',
        '🔴 the chip-height effect re-runs when the drawer opens/closes, so the unmounted container measures 0',
    );
    includes(
        section,
        'view === \'chat\' && !fullScreen && !ideMode && bgTaskCount > 0 && !rightOpen && (',
        '🔴 the background container is gated off in IDE view and while the right drawer is open',
    );
    includes(
        section,
        '}, [bgTaskCount, rightOpen]);',
        '🔴 the background height effect re-runs when the drawer opens/closes, so the unmounted container measures 0',
    );
    ok(
        /const el = taskChipsRef\.current;\s*\n\s*if \(!el\) \{\s*\n\s*setTaskChipsHeight\(0\);/.test(section),
        'control: the chips effect still resets the height to 0 when the container is gone',
    );

    // The .aip-app chips mirror the same rule in the Code section.
    const appShell = readFileSync(join(process.cwd(), 'src/App.tsx'), 'utf8');
    includes(
        appShell,
        "!(section === 'code' && code.rightSidebarOpen) && <TaskChips />",
        'the .aip-app chips hide with the Code drawer too (same corner, same rule)',
    );
}

console.log('backgroundTasks — per-conversation running check + quiet wake instruction');
{
    const registry = new BackgroundTaskRegistry();
    registry.start({ taskId: 't1', conversationId: 'convo-a', command: 'npm test', cwd: null, startedAtMs: 0 });
    registry.start({ taskId: 't2', conversationId: 'convo-b', command: 'npm run build', cwd: null, startedAtMs: 0 });
    assert.equal(registry.hasRunningForConversation('convo-a'), true, 'a conversation with a running task reports running');
    assert.equal(registry.hasRunningForConversation('convo-b'), true, '…and so does the other');
    assert.equal(registry.hasRunningForConversation('convo-c'), false, 'a conversation with no tasks reports idle');
    registry.update('t1', { status: 'completed', exitCode: 0, finishedAtMs: 1000 });
    assert.equal(registry.hasRunningForConversation('convo-a'), false, 'a finished task no longer counts as running');
    assert.equal(registry.hasRunningForConversation('convo-b'), true, '…while the other conversation still runs');

    const wake = backgroundTaskWakeMessage(registry.get('t1') as BackgroundTask);
    assert.ok(wake.includes('⏳'), 'the wake message carries the quiet-ack instruction');
    assert.ok(wake.includes('HIDDEN from the user'), '…and says the follow-up is hidden');
}

console.log('backgroundTasks — the "Check now" button re-reads live partial output');
{
    const bar = readFileSync(join(process.cwd(), 'src/code/BackgroundTasksBar.tsx'), 'utf8');
    includes(bar, "onClick={() => void runAction(card.taskId, onRefresh)}", 'the Check now button still wires to the engine refresh');
    includes(bar, 'Check now re-reads the status and any output captured so far', 'the running-task note explains what Check now does');
    ok(
        !/delivered when it finishes/.test(bar),
        '🔴 the note must NOT claim output is only delivered at finish — Rust publishes partial output while running, and that claim is what made the button look dead',
    );
}

console.log('backgroundTasks — the stall watcher: silent tasks are flagged, then auto-stopped');
{
    const chat = readFileSync(join(process.cwd(), 'src/code/useChat.ts'), 'utf8');
    includes(
        chat,
        "listen<{ taskId: string; lastOutputAtMs: number }>('agent-exec-background://stalled'",
        'the engine listens for the Rust stall event',
    );
    includes(chat, 'stalled: true', '…and flags the row');
    ok(
        /it deliberately does NOT wake the agent/.test(chat),
        'the stall warning does not wake the agent (the auto-stop arrives through the done path)',
    );
    const bar = readFileSync(join(process.cwd(), 'src/code/BackgroundTasksBar.tsx'), 'utf8');
    includes(bar, 'bgtasks-detail-note--warn', 'the detail view renders the stall warning');
    includes(bar, 'stopped automatically after 30 minutes of', '…and says the task will be stopped automatically');
    const css = readFileSync(join(process.cwd(), 'src/code/BackgroundTasksBar.css'), 'utf8');
    includes(css, '.bgtasks-detail-note--warn', 'the warning is styled (warn color, not a muted footnote)');
}

console.log('backgroundTasks — the list scrolls and pins to the newest task (no "+N more")');
{
    const bar = readFileSync(join(process.cwd(), 'src/code/BackgroundTasksBar.tsx'), 'utf8');
    ok(!bar.includes('bgtasks-more'), 'the "+N more" footer is gone — every task earns a row');
    includes(bar, 'ref={listRef} onScroll={handleListScroll}', 'the list is a scroll container with a scroll handler');
    includes(bar, 'list.scrollTop = list.scrollHeight', 'the list scrolls to the bottom');
    includes(bar, 'const isNewTask = ids.some((id) => !prev.includes(id))', 'a NEW task is detected by id');
    includes(bar, 'if (isNewTask) setPinnedToBottom(true)', 'a new task re-pins the list to the bottom');
    includes(bar, 'setPinnedToBottom(list.scrollTop + list.clientHeight >= list.scrollHeight - 4)', 'scrolling up unpins (with sub-pixel slack)');
    const css = readFileSync(join(process.cwd(), 'src/code/BackgroundTasksBar.css'), 'utf8');
    includes(css, '.bgtasks-list', 'the list styles exist');
    ok(/overflow-y:\s*auto/.test(css), 'the list scrolls vertically inside the card');
}

console.log('backgroundTasks — the wait rows are reachable: hasLiveTurn vs the held status');
{
    // The 2026-09-09 report: a turn that ended while a monitor was still
    // running looked STOPPED — the wait-for-background hold keeps the status
    // 'running', so the pane's wait rows (gated on !isStreaming) could never
    // render and the user saw a bare Working… spinner with no explanation.
    // The fix: a live-turn signal (hasLiveTurn) that the hold does NOT keep
    // set, gating both the spinner and the wait rows.
    const hook = readFileSync(join(process.cwd(), 'src/code/useChat.ts'), 'utf8');
    const pane = readFileSync(join(process.cwd(), 'src/code/CodeChatPane.tsx'), 'utf8');
    const types = readFileSync(join(process.cwd(), 'src/code/codeEngineTypes.ts'), 'utf8');

    includes(types, 'hasLiveTurn: boolean;', 'the engine contract declares hasLiveTurn');
    includes(hook, 'hasLiveTurn: activeConversationId ? liveTurnIds.has(activeConversationId) : false,', 'the engine exposes hasLiveTurn for the active conversation');
    includes(hook, 'const [liveTurnIds, setLiveTurnIds] = useState<ReadonlySet<string>>(() => new Set());', 'the live-turn mirror is React STATE — a ref read could not re-render the pane');
    ok(
        /runsRef\.current\.set\(conversationId, \{ abort: controller \}\);\s*\n\s*\/\/ The live-turn mirror[\s\S]{0,200}setLiveTurnIds\(\(prev\) => \(prev\.has\(conversationId\) \? prev : new Set\(prev\)\.add\(conversationId\)\)\);/.test(
            hook,
        ),
        'the mirror is added exactly where the run is claimed (before the first await)',
    );
    ok(
        /if \(ownedEntry\) \{\s*\n\s*runsRef\.current\.delete\(conversationId\);\s*\n\s*setLiveTurnIds\(\(prev\) => \{[\s\S]{0,200}next\.delete\(conversationId\);[\s\S]{0,120}return next;\s*\n\s*\}\);\s*\n\s*\}/.test(
            hook,
        ),
        '🔴 the mirror is cleared under the SAME ownership guard as runsRef — an older turn\u2019s finally can never clear a newer turn\u2019s entry',
    );

    // The pane: the spinner requires a LIVE turn, and the wait rows require a
    // SETTLED turn — both keyed on hasLiveTurn, never on the held status.
    ok(
        /\(engine\.isStreaming && engine\.hasLiveTurn\)/.test(pane),
        'the Working… spinner renders only while a turn is actually live (the hold no longer fakes it)',
    );
    ok(
        /!engine\.hasLiveTurn && !remoteActive && backgroundRunning\.length > 0/.test(pane),
        'the background-task wait row renders when the turn is settled — reachable despite the held status',
    );
    ok(
        /!engine\.hasLiveTurn && !remoteActive && monitorsRunning\.length > 0/.test(pane),
        'the monitor wait row renders when the turn is settled — the "agent stopped instead of waiting" fix',
    );
    ok(
        !/!engine\.isStreaming && !remoteActive/.test(pane),
        '🔴 no wait row may gate on !isStreaming anymore — the hold keeps it true and made the rows dead code',
    );
}

console.log('backgroundTasks — fired-while-live completions are delivered at turn end');
{
    // A monitor/task that fires while the turn is LIVE is skipped by the wake
    // effect (runsRef guard). When the turn then ends under the hold (another
    // monitor still running), runStatusById does NOT change — so the effect's
    // dep never re-fired and the result sat stranded until the NEXT completion
    // (or forever, if the remaining monitor was cancelled). The finally must
    // re-arm the wake when this conversation is owed a delivery.
    const hook = readFileSync(join(process.cwd(), 'src/code/useChat.ts'), 'utf8');
    const FINALLY = '// ⏳ Deliver completions that fired while THIS turn was live.';
    includes(hook, FINALLY, 'control: the turn-end delivery bump exists');
    const bump = hook.slice(hook.indexOf(FINALLY), hook.indexOf(FINALLY) + 1200);
    ok(
        /backgroundTasksRef\.current\.pendingNotifications\(\)\.some\(\(task\) => task\.conversationId === conversationId\)/.test(
            bump,
        ),
        'the bump checks pending TASK notifications for this conversation',
    );
    ok(
        /monitorsRef\.current\.pendingNotifications\(\)\.some\(\(monitor\) => monitor\.conversationId === conversationId\)/.test(
            bump,
        ),
        '…and pending MONITOR notifications',
    );
    includes(bump, 'setDurableWakeTick((tick) => tick + 1);', '…and re-arms the wake effect so the owed results are delivered now');
    ok(
        /runsRef is already cleared above/.test(bump),
        'the bump lands AFTER the runsRef clear — the wake effect\u2019s live-turn guard passes',
    );
}

// ── 7. Duplicate spawns are refused, and wake turns see the task state ──────
//
// The v1.20.1 release bug: the SAME `npm run tauri build` background task was
// started twice in one session (a hidden resumed turn re-ran it) and the two
// builds raced on the same target dir; later the notarize step was re-run by
// a hidden resumed turn after the visible turn had already completed it.
// These pin the engine wiring: execCommandBackground refuses an identical
// RUNNING command in the same cwd BEFORE the Rust spawn, and both wake
// branches append the conversation's background-task context so a resumed
// turn sees what is already running / finished.

console.log('backgroundTasks — the engine refuses a duplicate background spawn');
{
    const hook = readFileSync(join(process.cwd(), 'src/code/useChat.ts'), 'utf8');
    const SPAWN = 'execCommandBackground: async (command: string, cwd: string | null) => {';
    includes(hook, SPAWN, 'control: the background spawn executor exists');
    const spawn = hook.slice(hook.indexOf(SPAWN), hook.indexOf(SPAWN) + 2400);
    ok(
        /findDuplicateBackgroundTask\(backgroundTasksRef\.current, command, effectiveCwd\)/.test(spawn),
        'the spawn checks the registry for an identical running command in the same cwd',
    );
    ok(
        /throw new Error\(\s*`An identical background task is already running/.test(spawn),
        'a duplicate is REFUSED with a readable error naming the existing task',
    );
    ok(
        /check_background_task \(task_id "\$\{duplicate\.taskId\}"\)/.test(spawn),
        'the refusal points the model at the existing task instead of retrying',
    );
    const dupIndex = spawn.indexOf('findDuplicateBackgroundTask');
    const spawnIndex = spawn.indexOf('agentExecBackground({');
    ok(dupIndex > 0 && spawnIndex > dupIndex, 'the duplicate check runs BEFORE the Rust spawn — never after');
}

console.log('backgroundTasks — wake turns carry the conversation\u2019s task state');
{
    const hook = readFileSync(join(process.cwd(), 'src/code/useChat.ts'), 'utf8');
    const WAKE = '// ⏳ DURABLE WAKE';
    const wake = hook.slice(hook.indexOf(WAKE), hook.indexOf(WAKE) + 10000);
    ok(
        (wake.match(/backgroundTaskWakeContext\(backgroundTasksRef\.current, conversationId\)/g) ?? []).length === 2,
        'BOTH wake branches (task and monitor) append the background-task context',
    );
    ok(
        /tasks\.map\(\(task\) => backgroundTaskWakeMessage\(task\)\)\.join\('\\n\\n---\\n\\n'\) \+\s*\n\s*backgroundTaskWakeContext/.test(
            wake,
        ),
        'the task wake message is the per-task text PLUS the context block',
    );
    ok(
        /monitors\.map\(\(monitor\) => monitorWakeMessage\(monitor\)\)\.join\('\\n\\n---\\n\\n'\) \+\s*\n\s*backgroundTaskWakeContext/.test(
            wake,
        ),
        'the monitor wake message likewise',
    );
}

// ── 8. Wake continuations are stamped and rendered as background work ───────
//
// The 2026-09-09 report: while the user was typing, a background-task resume
// rendered as a SECOND conversation running above their input. The fix stamps
// the wake turn's assistant reply `wakeContinuation` and the pane renders it
// with a "Background work" badge + label — a continuation of THIS
// conversation, never a new one.

console.log('backgroundTasks — wake replies are stamped as continuations');
{
    const hook = readFileSync(join(process.cwd(), 'src/code/useChat.ts'), 'utf8');
    ok(
        /\.\.\.\(options\?\.hiddenUserMessage \? \{ wakeContinuation: true \} : \{\}\)/.test(hook),
        'runTurn stamps the assistant reply of a hidden wake turn with wakeContinuation',
    );
    const pane = readFileSync(join(process.cwd(), 'src/code/pane/PaneMessage.tsx'), 'utf8');
    ok(
        /className=\{`msg assistant\$\{message\.wakeContinuation \? ' wake' : ''\}`\}/.test(pane),
        'the pane adds a wake class to continuation bubbles',
    );
    ok(
        /message\.wakeContinuation && <span className="msg-wake-tag">Background work<\/span>/.test(pane),
        'the pane badges continuation bubbles "Background work"',
    );
    ok(
        /message\.wakeContinuation\s*\n\s*\? 'Background work…'/.test(pane),
        'the live working indicator reads "Background work…" for a wake turn — never a bare "Working…"',
    );
    const css = readFileSync(join(process.cwd(), 'src/code/code.css'), 'utf8');
    ok(/\.msg\.wake \{/.test(css), 'the wake treatment is styled');
    ok(/\.msg-wake-tag \{/.test(css), 'the badge is styled');
}

// ── 9. Stalled-completion sweep — a done event the JS side missed is
// reconciled from Rust automatically ──────────────────────────────────────────
//
// The 2026-09-09 field report: background `gh run watch` tasks intermittently
// stalled with no output when the CI run finished quickly. The done-listener
// reconciliation (pendingDone + refresh + check_background_task) covers the
// cases where the USER or the MODEL acts — but nothing re-checked a RUNNING
// row whose done event was lost, so the row sat "running" forever with no wake.
// The sweep re-checks every RUNNING row against Rust (the authority) on every
// registry mutation, and reconciles a terminal status WITHOUT markNotified so
// the wake effect delivers the completion to the agent.

console.log('backgroundTasks — the stalled-completion sweep reconciles lost done events');
{
    const hook = readFileSync(join(process.cwd(), 'src/code/useChat.ts'), 'utf8');
    // The sweep exists and re-checks RUNNING rows against the Rust registry.
    includes(
        hook,
        'STALLED-COMPLETION RECONCILIATION SWEEP',
        'the sweep is documented in the hook',
    );
    includes(
        hook,
        "backgroundTasksRef.current.list().filter((task) => task.status === 'running')",
        'the sweep collects every RUNNING row',
    );
    // A terminal status from Rust reconciles the JS entry and bumps the wake
    // tick — but does NOT markNotified (the wake effect must deliver it).
    ok(
        /const running = backgroundTasksRef\.current\.list\(\)\.filter\(\(task\) => task\.status === 'running'\);[\s\S]*?if \(rust\.status === 'running'\) continue;[\s\S]*?backgroundTasksRef\.current\.update\(task\.taskId[\s\S]*?setDurableWakeTick\(\(tick\) => tick \+ 1\);/.test(
            hook,
        ),
        'a terminal status reconciles the row and bumps the durable wake tick',
    );
    ok(
        !/\.markNotified\(/.test(hook.slice(hook.indexOf('STALLED-COMPLETION RECONCILIATION SWEEP'), hook.indexOf('STALLED-COMPLETION RECONCILIATION SWEEP') + 3000)),
        'the sweep never markNotified — the wake effect delivers the completion',
    );
    // The sweep re-runs on every registry mutation (the revision is the dep).
    ok(
        /\}, \[registryRevision\]\);/.test(
            hook.slice(hook.indexOf('STALLED-COMPLETION RECONCILIATION SWEEP'), hook.indexOf('STALLED-COMPLETION RECONCILIATION SWEEP') + 3200),
        ),
        'the sweep re-arms on the registry revision — every mutation re-checks RUNNING rows',
    );
    // The mirror publishes the revision (the sweep cannot re-arm without it).
    includes(hook, 'setRegistryRevision(registry.revision)', 'the reactive mirror publishes the registry revision');
}

console.log('engine-started turns run on THEIR conversation\'s model (v1.35.0)');
{
    const hook = readFileSync(join(process.cwd(), 'src/code/useChat.ts'), 'utf8');
    // 🔴 A wake / queued drain / sub-agent follow-up passes no model; `activeModel` is the chat
    // ON SCREEN. Real data: deepseek chats woken on ergo and the reverse.
    ok(
        /const ownModel = conversationsRef\.current\.find\(\(conversation\) => conversation\.id === conversationId\)\?\.model;\s*\n\s*const hasTransientModel = [^\n]+;\s*\n\s*const model = options\?\.model \?\? \(hasTransientModel \? options\?\.transientModel : undefined\) \?\? ownModel \?\? chat\.modelName;/.test(hook),
        'runTurn resolves the model as options → the conversation\'s own → the default model',
    );
    ok(!/const model = options\?\.model \?\? (ownModel \?\? )?activeModel;/.test(hook), 'no fallback reaches the on-screen chat\'s model (activeModel)');
    // The polling guard is per turn and sees every call.
    ok(/const backgroundPollGuard = new BackgroundPollGuard\(\);/.test(hook), 'one polling guard per turn');
    ok(/backgroundPollGuard\.noteCall\(toolName\);/.test(hook) && /pollGuard: backgroundPollGuard,/.test(hook), 'it sees every tool call and reaches check_background_task');
}

done('backgroundTasks surfacing');
