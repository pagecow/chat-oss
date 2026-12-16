// Unit tests for the durable-execution handlers
// (src/code/turn/backgroundHandlers.ts).
//
// Run: npx tsx src/code/turn/backgroundHandlers.test.ts
//
// check_background_task, monitor and append_memory are the engine-side half of
// the postmortem's gap-4 affordances. The invariants that matter: every branch
// owes the model EXACTLY ONE tool result; the monitor clamps its interval and
// timeout and never blocks the turn; append_memory formats a timestamped
// section and writes it back; and read-only turns are refused with the
// switch-to-Agent banner.

import {
    formatBackgroundTaskResult,
    handleAppendMemory,
    handleCancelBackgroundTask,
    handleCancelMonitor,
    handleCheckBackgroundTask,
    handleMonitor,
    type BackgroundToolContext,
} from './backgroundHandlers';
import { BackgroundTaskRegistry } from '../backgroundTasks';
import { BackgroundPollGuard, POLL_END_TURN_AT, POLL_STOPPED_RESULT, STILL_RUNNING_HINT } from './backgroundPollGuard';
import { MonitorRegistry, monitorTick, type MonitorSpec } from '../monitor';
import { createAsserts, expectOneResult, makeContext, type FakeContextOptions } from './testContext';

const { assert, eq, includes, done } = createAsserts();

interface Wiring {
    tasks?: BackgroundTaskRegistry;
    monitors?: MonitorRegistry;
    memory?: string | null;
    memoryThrows?: string;
}

const build = (options: FakeContextOptions, wiring: Wiring = {}) => {
    const { ctx, rec } = makeContext(options);
    const tasks = wiring.tasks ?? new BackgroundTaskRegistry();
    const monitors = wiring.monitors ?? new MonitorRegistry();
    const started: MonitorSpec[] = [];
    const writes: string[] = [];
    const full: BackgroundToolContext = {
        ...ctx,
        backgroundTasks: () => tasks,
        monitors: () => monitors,
        startMonitor: (spec) => {
            const monitor = monitors.start({
                id: `mon-${started.length + 1}`,
                conversationId: spec.conversationId,
                projectRoot: ctx.projectRoot,
                condition: { kind: 'file_exists', path: 'x' },
                intervalMs: spec.intervalMs,
                timeoutMs: spec.timeoutMs,
                startedAtMs: 0,
            });
            started.push(monitor);
            return monitor;
        },
        readMemory: async () => {
            if (wiring.memoryThrows) throw new Error(wiring.memoryThrows);
            return wiring.memory ?? null;
        },
        writeMemory: async (content) => {
            writes.push(content);
        },
    };
    return { ctx: full, rec, tasks, monitors, started, writes };
};

console.log('check_background_task — status and output by task id');
{
    const tasks = new BackgroundTaskRegistry();
    tasks.start({ taskId: 'task-1', conversationId: 'convo-1', command: 'npm run build', cwd: '/repo', startedAtMs: 0 });
    const { ctx, rec } = build({ toolName: 'check_background_task', args: { task_id: 'task-1' } }, { tasks });
    eq(await handleCheckBackgroundTask(ctx), 'next', 'a known task returns next');
    expectOneResult(rec, 'check_background_task', eq, 'known task');
    includes(rec.results[0]?.content ?? '', 'running', 'a running task reports running');
    includes(rec.results[0]?.content ?? '', 'npm run build', 'and names the command');

    tasks.update('task-1', { status: 'completed', output: 'built ok', exitCode: 0, finishedAtMs: 1000 });
    const { ctx: ctx2, rec: rec2 } = build({ toolName: 'check_background_task', args: { task_id: 'task-1' } }, { tasks });
    await handleCheckBackgroundTask(ctx2);
    includes(rec2.results[0]?.content ?? '', 'exit code 0', 'a completed task reports its exit code');
    includes(rec2.results[0]?.content ?? '', 'built ok', 'and its output');

    tasks.update('task-1', { status: 'completed', output: 'boom', exitCode: 2, finishedAtMs: 1000 });
    const formatted = formatBackgroundTaskResult(tasks.get('task-1')!);
    includes(formatted, 'exit code 2', 'a failure exit code is reported');

    // 🔴 THE STALLED-LABEL FIX (real incident, 2026-09-10): a task the stall
    // watcher auto-stopped used to render as "failed to run" — the agent read
    // that as a broken spawn and never learned the task was killed for
    // silence. The stalled status must say what actually happened.
    tasks.update('task-1', { status: 'stalled', output: '', exitCode: -1, finishedAtMs: 2000 });
    const stalled = formatBackgroundTaskResult(tasks.get('task-1')!);
    includes(stalled, 'stalled (stopped automatically — no output for 30 minutes)', 'a stalled task says it was auto-stopped for silence, not "failed to run"');
    assert(!stalled.includes('failed to run'), 'the misleading "failed to run" label is gone for stalled tasks');
}

console.log('check_background_task — visible, and polling ends the turn (the "I\'m waiting…" ×8 loop)');
{
    const tasks = new BackgroundTaskRegistry();
    tasks.start({ taskId: 'tests', conversationId: 'convo-1', command: 'xcodebuild test -scheme App', cwd: '/repo', startedAtMs: 0 });
    const guard = new BackgroundPollGuard();
    const check = async () => {
        const { ctx, rec } = build({ toolName: 'check_background_task', args: { task_id: 'tests' } }, { tasks });
        guard.noteCall('check_background_task');
        const outcome = await handleCheckBackgroundTask({ ...ctx, pollGuard: guard });
        return { outcome, rec };
    };
    const first = await check();
    eq(first.outcome, 'next', 'the 1st still-running check continues');
    includes(first.rec.acc, '⚙ `check_background_task`', 'it paints a ⚙ line (it used to paint nothing at all)');
    includes(first.rec.acc, 'still running', 'naming the state');
    includes(first.rec.results[0]?.content ?? '', STILL_RUNNING_HINT, 'and tells the model it does not need to poll');
    eq((await check()).outcome, 'next', 'the 2nd still-running check continues');
    const third = await check();
    eq(third.outcome, 'endTurn', `the ${POLL_END_TURN_AT}rd consecutive still-running check ENDS the turn`);
    expectOneResult(third.rec, 'check_background_task', eq, 'third check');
    includes(third.rec.results[0]?.content ?? '', POLL_STOPPED_RESULT, 'the model is told it will be resumed');
    includes(third.rec.acc, 'continues automatically', 'and the user sees why the turn ended');

    // Waiting tools (a monitor armed in between) do not reset the streak; real work does.
    const between = new BackgroundPollGuard();
    eq(between.recordCheck(true), 'hint', 'a fresh streak hints');
    between.noteCall('monitor');
    between.noteCall('cancel_monitor');
    eq(between.recordCheck(true), 'hint', 'monitor/cancel_monitor between polls are part of waiting…');
    eq(between.recordCheck(true), 'endTurn', '…so the third poll still ends the turn');
    const working = new BackgroundPollGuard();
    working.recordCheck(true);
    working.recordCheck(true);
    working.noteCall('read_file');
    eq(working.recordCheck(true), 'hint', 'real work between checks resets the streak (checking once between steps is fine)');
    const finished = new BackgroundPollGuard();
    finished.recordCheck(true);
    finished.recordCheck(true);
    eq(finished.recordCheck(false), null, 'a finished task never ends the turn and resets the streak');
    eq(finished.recordCheck(true), 'hint', 'so a NEW task starts counting from one');

    // A finished task's result carries no hint (and no ⚙ "still running").
    tasks.update('tests', { status: 'completed', output: 'ok', exitCode: 0, finishedAtMs: 1 });
    const done = await check();
    eq(done.outcome, 'next', 'a finished task continues');
    assert(!(done.rec.results[0]?.content ?? '').includes(STILL_RUNNING_HINT), 'no polling hint on a finished result');
    includes(done.rec.acc, 'finished (exit 0)', 'its ⚙ line says it finished');
}

console.log('check_background_task — unknown id and missing arg');
{
    const { ctx, rec } = build({ toolName: 'check_background_task', args: { task_id: 'nope' } });
    eq(await handleCheckBackgroundTask(ctx), 'next', 'an unknown id is a recoverable refusal');
    expectOneResult(rec, 'check_background_task', eq, 'unknown id');
    includes(rec.results[0]?.content ?? '', 'No background task', 'the refusal names the cause');

    const { ctx: ctx2, rec: rec2 } = build({ toolName: 'check_background_task', args: {} });
    await handleCheckBackgroundTask(ctx2);
    expectOneResult(rec2, 'check_background_task', eq, 'missing arg');
    includes(rec2.results[0]?.content ?? '', 'needs a "task_id"', 'the missing arg is named');
}

console.log('check_background_task — Rust fallback after a webview reload');
{
    const tasks = new BackgroundTaskRegistry();
    const { ctx, rec } = build({ toolName: 'check_background_task', args: { task_id: 'rust-1' } }, { tasks });
    const full = {
        ...ctx,
        backgroundTaskStatusFromRust: async (taskId: string) =>
            taskId === 'rust-1'
                ? {
                      taskId,
                      command: 'npm run build',
                      status: 'completed' as const,
                      output: 'built ok',
                      exitCode: 0,
                      startedAtMs: 0,
                      stalled: false,
                      lastOutputAtMs: 0,
                  }
                : null,
    };
    eq(await handleCheckBackgroundTask(full), 'next', 'a Rust-known task is reported');
    includes(rec.results[0]?.content ?? '', 'exit code 0', 'with its exit code');
    includes(rec.results[0]?.content ?? '', 'built ok', 'and its output');
    const reRegistered = tasks.get('rust-1');
    eq(reRegistered?.conversationId, 'convo-1', 'the task is re-registered under THIS conversation');
    eq(reRegistered?.status, 'completed', 'with its terminal status');
    eq(reRegistered?.notified, true, 'a terminal status handed to the model now is delivered — no second wake turn');
}

console.log('monitor — arms without blocking, clamps its knobs');
{
    const { ctx, rec, started } = build({ toolName: 'monitor', args: { condition: 'file_exists:tmp/scratch/build.log' } });
    eq(handleMonitor(ctx), 'next', 'a valid condition returns next immediately');
    expectOneResult(rec, 'monitor', eq, 'valid condition');
    includes(rec.results[0]?.content ?? '', 'Monitor started', 'the result reports the start');
    includes(rec.results[0]?.content ?? '', 'mon-1', 'and the monitor id');
    eq(started.length, 1, 'exactly one monitor was armed');
    eq(started[0]?.intervalMs, 2000, 'the default interval is 2000ms');
    eq(started[0]?.timeoutMs, 300000, 'the default timeout is 300000ms');

    const { ctx: ctx2, rec: rec2, started: started2 } = build(
        { toolName: 'monitor', args: { condition: 'process_alive:opencode', interval_ms: 10, timeout_ms: 999999999 } },
    );
    handleMonitor(ctx2);
    eq(started2[0]?.intervalMs, 500, 'the interval is clamped to the minimum');
    eq(started2[0]?.timeoutMs, 7200000, 'the timeout is clamped to the maximum');
    expectOneResult(rec2, 'monitor', eq, 'clamped knobs');
}

console.log('monitor — bad conditions and read-only');
{
    const { ctx, rec, started } = build({ toolName: 'monitor', args: { condition: 'nonsense' } });
    eq(handleMonitor(ctx), 'next', 'a bad condition is a recoverable refusal');
    expectOneResult(rec, 'monitor', eq, 'bad condition');
    includes(rec.results[0]?.content ?? '', 'Unknown monitor condition', 'the refusal names the cause');
    eq(started.length, 0, 'nothing was armed');

    const { ctx: ctx2, rec: rec2, started: started2 } = build(
        { toolName: 'monitor', args: { condition: 'file_exists:x' }, mode: 'plan', readOnly: true },
    );
    eq(handleMonitor(ctx2), 'endTurn', 'a read-only turn stops');
    eq(rec2.readOnlyBlocks.length, 1, 'the read-only banner was requested');
    eq(started2.length, 0, 'nothing was armed read-only');
}

console.log('append_memory — appends a timestamped section');
{
    const { ctx, rec, writes } = build(
        { toolName: 'append_memory', args: { content: 'Lesson: the build needs es2022.' } },
        { memory: '# Project memory\n\n## 2026-09-01 00:00:00\n\nOld lesson.\n' },
    );
    eq(await handleAppendMemory(ctx), 'next', 'a successful append returns next');
    expectOneResult(rec, 'append_memory', eq, 'successful append');
    includes(rec.results[0]?.content ?? '', 'Appended to MEMORY.md', 'the result confirms the append');
    eq(writes.length, 1, 'exactly one write');
    includes(writes[0] ?? '', 'Lesson: the build needs es2022.', 'the lesson is in the written content');
    includes(writes[0] ?? '', 'Old lesson.', 'the existing content is preserved');
    includes(writes[0] ?? '', '## 2026-', 'a timestamped section was added');
}

console.log('append_memory — the reply is honest once the file outgrows the context budget');
{
    // A small file is shown whole, so the old promise holds.
    const small = build({ toolName: 'append_memory', args: { content: 'tiny' } }, { memory: '# Project memory\n' });
    await handleAppendMemory(small.ctx);
    includes(small.rec.results[0]?.content ?? '', 'will see this note', 'a small file still promises the note is seen');

    // A runaway file is NOT shown whole: only the header + newest entries reach the prompt. The reply must say so
    // (it used to promise "the next session will see this note" regardless — which kept agents recording lessons
    // that no later agent was shown).
    const big = `# Project memory\n\n${Array.from({ length: 60 }, (_, i) => `## 2026-10-01 10:00:${String(i % 60).padStart(2, '0')}\n\n${'lesson '.repeat(100)}`).join('\n\n')}\n`;
    const grown = build({ toolName: 'append_memory', args: { content: 'the newest lesson' } }, { memory: big });
    await handleAppendMemory(grown.ctx);
    const reply = grown.rec.results[0]?.content ?? '';
    includes(reply, 'Appended to MEMORY.md', 'the append still succeeds');
    includes(reply, '61 entries', 'the reply counts the entries');
    includes(reply, 'newest entries', 'and says only the newest reach the prompt');
    includes(reply, 'read_file MEMORY.md', 'and where to read the rest');
    assert(!reply.includes('will see this note in its project context.'), 'the false promise is gone for a big file');
}

console.log('append_memory — fresh file, failures, read-only, missing args');
{
    const { ctx, writes } = build(
        { toolName: 'append_memory', args: { content: 'First note.' } },
        { memory: null },
    );
    await handleAppendMemory(ctx);
    includes(writes[0] ?? '', '# Project memory', 'a fresh file gets the header');

    const { ctx: ctx2, rec: rec2 } = build(
        { toolName: 'append_memory', args: { content: 'x' } },
        { memoryThrows: 'disk full' },
    );
    eq(await handleAppendMemory(ctx2), 'next', 'a write failure is a recoverable refusal');
    includes(rec2.results[0]?.content ?? '', 'could not append', 'the failure is reported');

    const { ctx: ctx3, rec: rec3 } = build(
        { toolName: 'append_memory', args: { content: 'x' }, mode: 'plan', readOnly: true },
    );
    eq(await handleAppendMemory(ctx3), 'endTurn', 'a read-only turn stops');
    eq(rec3.readOnlyBlocks.length, 1, 'the read-only banner was requested');

    const { ctx: ctx4, rec: rec4 } = build({ toolName: 'append_memory', args: {} });
    await handleAppendMemory(ctx4);
    includes(rec4.results[0]?.content ?? '', 'needs "content"', 'a missing content arg is named');

    const { ctx: ctx5, rec: rec5 } = build(
        { toolName: 'append_memory', args: { content: 'x' }, projectRoot: null },
    );
    await handleAppendMemory(ctx5);
    includes(rec5.results[0]?.content ?? '', 'no project folder is open', 'a missing project root is named');
}

console.log('cancel_background_task — kills the registry entry and the wake');
{
    const tasks = new BackgroundTaskRegistry();
    tasks.start({ taskId: 'task-1', conversationId: 'convo-1', command: 'npm run build', cwd: '/repo', startedAtMs: 0 });
    tasks.update('task-1', { output: 'halfway through\n' });
    const killed: string[] = [];
    const { ctx, rec } = build(
        { toolName: 'cancel_background_task', args: { task_id: 'task-1' } },
        { tasks },
    );
    const full = { ...ctx, cancelBackgroundTask: (id: string) => killed.push(id) };
    eq(handleCancelBackgroundTask(full), 'next', 'a known task cancels and returns next');
    expectOneResult(rec, 'cancel_background_task', eq, 'cancel known task');
    includes(rec.results[0]?.content ?? '', 'Cancelled background task task-1', 'the result confirms the kill');
    includes(rec.results[0]?.content ?? '', 'npm run build', 'and names the command');
    includes(rec.results[0]?.content ?? '', 'halfway through', 'and returns the output captured so far');
    eq(tasks.get('task-1'), undefined, 'the registry entry is REMOVED — the wait and the wake are disarmed');
    eq(tasks.hasRunningForConversation('convo-1'), false, 'so the wait-for-background hold releases');
    // `killed` is an array — `eq` compares by identity, so compare the contents.
    assert(killed.length === 1 && killed[0] === 'task-1', 'the engine-level kill was issued');
    eq(tasks.pendingNotifications().length, 0, 'nothing left to notify');

    // A task that already finished can still be removed (the wake disarm path).
    tasks.start({ taskId: 'task-2', conversationId: 'convo-1', command: 'echo hi', cwd: '/repo', startedAtMs: 0 });
    tasks.update('task-2', { status: 'completed', exitCode: 0, finishedAtMs: 10 });
    eq(tasks.pendingNotifications().length, 1, 'the finished task is pending a wake');
    const { ctx: ctx2, rec: rec2 } = build(
        { toolName: 'cancel_background_task', args: { task_id: 'task-2' } },
        { tasks },
    );
    handleCancelBackgroundTask(ctx2);
    includes(rec2.results[0]?.content ?? '', 'already finished', 'an already-terminal task says so');
    eq(tasks.pendingNotifications().length, 0, 'and its pending wake is dropped');

    // Unknown id: a plain refusal, not an error — the model can move on.
    const { ctx: ctx3, rec: rec3 } = build({ toolName: 'cancel_background_task', args: { task_id: 'nope' } });
    eq(handleCancelBackgroundTask(ctx3), 'next', 'an unknown id is a recoverable refusal');
    includes(rec3.results[0]?.content ?? '', 'nothing to cancel', 'the refusal says nothing to cancel');

    const { ctx: ctx4, rec: rec4 } = build({ toolName: 'cancel_background_task', args: {} });
    handleCancelBackgroundTask(ctx4);
    includes(rec4.results[0]?.content ?? '', 'needs a "task_id"', 'a missing id is named');

    const { ctx: ctx5, rec: rec5 } = build(
        { toolName: 'cancel_background_task', args: { task_id: 'x' }, mode: 'plan', readOnly: true },
    );
    eq(handleCancelBackgroundTask(ctx5), 'endTurn', 'a read-only turn stops');
    eq(rec5.readOnlyBlocks.length, 1, 'the read-only banner was requested');
}

console.log('cancel_monitor — removes the watch so it can never fire');
{
    const monitors = new MonitorRegistry();
    monitors.start({
        id: 'mon-1',
        conversationId: 'convo-1',
        projectRoot: '/repo',
        condition: { kind: 'file_contains', path: 'tmp/scratch/build-wait.log', pattern: 'x' },
        intervalMs: 2000,
        timeoutMs: 600000,
        startedAtMs: 0,
    });
    monitors.start({
        id: 'mon-2',
        conversationId: 'convo-2',
        projectRoot: '/repo',
        condition: { kind: 'process_alive', name: 'opencode' },
        intervalMs: 2000,
        timeoutMs: 600000,
        startedAtMs: 0,
    });
    const { ctx, rec } = build({ toolName: 'cancel_monitor', args: { monitor_id: 'mon-1' } }, { monitors });
    eq(handleCancelMonitor(ctx), 'next', 'a known monitor cancels and returns next');
    expectOneResult(rec, 'cancel_monitor', eq, 'cancel known monitor');
    includes(rec.results[0]?.content ?? '', 'Cancelled monitor mon-1', 'the result confirms the cancel');
    includes(rec.results[0]?.content ?? '', 'file_contains:tmp/scratch/build-wait.log:x', 'and names the condition');
    eq(monitors.get('mon-1'), undefined, 'the monitor is REMOVED from the registry');
    eq(monitors.hasRunningForConversation('convo-1'), false, "so it can't hold THIS conversation's wait state");
    eq(monitors.get('mon-2') !== undefined, true, "another conversation's monitor is untouched");
    // The poller only iterates the registry — a removed monitor can neither
    // fire nor time out (the exact stray-watch scenario from the report). The
    // always-true check also matches mon-2 (another conversation's, still
    // running — it may legitimately fire here); the assertion is that mon-1,
    // the REMOVED monitor, stays dead even though its condition would match.
    const refired = await monitorTick(monitors, 10_000, async () => ({ matched: true, detail: null }));
    eq(
        refired.some((monitor) => monitor.id === 'mon-1'),
        false,
        'a removed monitor never re-fires, even when the condition now matches',
    );

    // No id: cancel ALL of THIS conversation's running monitors.
    monitors.start({
        id: 'mon-3',
        conversationId: 'convo-1',
        projectRoot: '/repo',
        condition: { kind: 'file_exists', path: 'a' },
        intervalMs: 2000,
        timeoutMs: 600000,
        startedAtMs: 0,
    });
    monitors.start({
        id: 'mon-4',
        conversationId: 'convo-1',
        projectRoot: '/repo',
        condition: { kind: 'file_exists', path: 'b' },
        intervalMs: 2000,
        timeoutMs: 600000,
        startedAtMs: 0,
    });
    const { ctx: ctx2, rec: rec2 } = build({ toolName: 'cancel_monitor', args: {} }, { monitors });
    handleCancelMonitor(ctx2);
    includes(rec2.results[0]?.content ?? '', 'Cancelled 2 monitors', 'the result reports the count');
    eq(monitors.listForConversation('convo-1').length, 0, 'every running monitor of this conversation is gone');
    eq(monitors.listForConversation('convo-2').length, 1, "other conversations' monitors survive the sweep");

    // Nothing left: a plain "nothing to cancel".
    const { ctx: ctx3, rec: rec3 } = build({ toolName: 'cancel_monitor', args: {} }, { monitors });
    handleCancelMonitor(ctx3);
    includes(rec3.results[0]?.content ?? '', 'No running monitors', 'an empty sweep says so');

    // Unknown id: recoverable refusal.
    const { ctx: ctx4, rec: rec4 } = build({ toolName: 'cancel_monitor', args: { monitor_id: 'nope' } });
    handleCancelMonitor(ctx4);
    includes(rec4.results[0]?.content ?? '', 'nothing to cancel', 'an unknown id is named');

    const { ctx: ctx5, rec: rec5 } = build(
        { toolName: 'cancel_monitor', args: { monitor_id: 'x' }, mode: 'plan', readOnly: true },
    );
    eq(handleCancelMonitor(ctx5), 'endTurn', 'a read-only turn stops');
    eq(rec5.readOnlyBlocks.length, 1, 'the read-only banner was requested');
}

console.log('🔎 PR Review mode — read-only for the project, but background work and monitors still run');
{
    // A long test run in the review checkout needs a background task and a monitor.
    const { ctx, rec } = build(
        { toolName: 'monitor', args: { condition: 'file_exists:tmp/done' }, mode: 'pr-review', readOnly: true },
    );
    eq(handleMonitor(ctx), 'next', 'monitor is armed in PR Review');
    eq(rec.readOnlyBlocks.length, 0, 'with no read-only banner');
    const { ctx: cancel, rec: cancelRec } = build(
        { toolName: 'cancel_monitor', args: {}, mode: 'pr-review', readOnly: true },
    );
    eq(handleCancelMonitor(cancel), 'next', 'cancel_monitor works in PR Review');
    eq(cancelRec.readOnlyBlocks.length, 0, 'with no banner');
    const { ctx: task, rec: taskRec } = build(
        { toolName: 'cancel_background_task', args: { task_id: 'nope' }, mode: 'pr-review', readOnly: true },
    );
    eq(handleCancelBackgroundTask(task), 'next', 'cancel_background_task works in PR Review');
    eq(taskRec.readOnlyBlocks.length, 0, 'with no banner');
    // …but a review never writes MEMORY.md into the user's project.
    const { ctx: memory, rec: memoryRec } = build(
        { toolName: 'append_memory', args: { content: 'a note' }, mode: 'pr-review', readOnly: true },
    );
    eq(await handleAppendMemory(memory), 'endTurn', 'append_memory is refused in PR Review');
    eq(memoryRec.readOnlyBlocks.length, 1, 'with the banner');
    includes(memoryRec.results[0]?.content ?? '', 'PR Review', 'whose message names the mode');
}

done('backgroundHandlers');
