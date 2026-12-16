// Unit tests for the monitor primitive (src/code/monitor.ts).
//
// Run: npx tsx src/code/monitor.test.ts
//
// The monitor is the non-blocking watch the winning hunt round used: the agent
// arms a condition and keeps working; the engine polls in the background and
// wakes it when the condition matches or the timeout expires. The invariants
// that matter: condition parsing (including ':' inside paths/patterns), the
// interval gate, condition-met-before-timeout, timeout expiry, fire-once (no
// zombie timers — a finished monitor is never polled again), and exactly-once
// notification delivery.

import assert from 'node:assert/strict';
import {
    MonitorRegistry,
    monitorTick,
    monitorWakeMessage,
    monitorWaitLabel,
    formatRemainingMs,
    parseMonitorCondition,
    describeCondition,
    type MonitorCheckResult,
    type MonitorCondition,
    type MonitorSpec,
} from './monitor';

const arm = (registry: MonitorRegistry, id: string, opts: Partial<{ intervalMs: number; timeoutMs: number; startedAtMs: number }> = {}) =>
    registry.start({
        id,
        conversationId: 'convo-1',
        projectRoot: '/repo',
        condition: { kind: 'file_exists', path: 'tmp/scratch/build.log' },
        intervalMs: opts.intervalMs ?? 2000,
        timeoutMs: opts.timeoutMs ?? 10000,
        startedAtMs: opts.startedAtMs ?? 0,
    });

console.log('monitor — condition parsing');
{
    const exists = parseMonitorCondition('file_exists:tmp/scratch/build.log');
    assert.deepEqual(exists, { kind: 'file_exists', path: 'tmp/scratch/build.log' }, 'file_exists parses');

    const contains = parseMonitorCondition('file_contains:tmp/scratch/build.log:error TS');
    assert.deepEqual(
        contains,
        { kind: 'file_contains', path: 'tmp/scratch/build.log', pattern: 'error TS' },
        'file_contains splits on the LAST colon, so a pattern with ":" survives',
    );

    const alive = parseMonitorCondition('process_alive:opencode');
    assert.deepEqual(alive, { kind: 'process_alive', name: 'opencode' }, 'process_alive parses');
    const gone = parseMonitorCondition('process_gone:opencode');
    assert.deepEqual(gone, { kind: 'process_gone', name: 'opencode' }, 'process_gone parses');

    assert.ok('error' in parseMonitorCondition(''), 'an empty condition is an error');
    assert.ok('error' in parseMonitorCondition('nonsense'), 'an unknown kind is an error');
    assert.ok('error' in parseMonitorCondition('file_exists:'), 'a missing path is an error');
    assert.ok('error' in parseMonitorCondition('file_contains:onlypath'), 'a missing pattern is an error');
    assert.ok('error' in parseMonitorCondition('process_alive:'), 'a missing process name is an error');
    assert.equal(describeCondition({ kind: 'file_contains', path: 'a', pattern: 'b' }), 'file_contains:a:b', 'describeCondition round-trips');
}

console.log('monitor — condition met before timeout');
{
    const registry = new MonitorRegistry();
    arm(registry, 'm1', { startedAtMs: 0 });
    let checks = 0;
    const check = async (): Promise<MonitorCheckResult> => {
        checks += 1;
        return { matched: true, detail: 'file exists: tmp/scratch/build.log' };
    };
    const fired = await monitorTick(registry, 2500, check);
    assert.equal(fired.length, 1, 'the matching monitor fires');
    assert.equal(fired[0]?.id, 'm1', 'and it is the right monitor');
    assert.equal(fired[0]?.status, 'matched', 'with status matched');
    assert.equal(fired[0]?.detail, 'file exists: tmp/scratch/build.log', 'and the detail carried');
    assert.equal(checks, 1, 'the condition was checked once');
    assert.equal(registry.hasRunning(), false, 'nothing is left running');
    assert.equal(registry.pendingNotifications().length, 1, 'the result is pending notification');
    assert.ok(monitorWakeMessage(fired[0] as MonitorSpec).includes('Monitor matched'), 'the wake message says it matched');
}

console.log('monitor — timeout expiry');
{
    const registry = new MonitorRegistry();
    arm(registry, 'm2', { startedAtMs: 0, timeoutMs: 5000 });
    let checks = 0;
    const check = async (): Promise<MonitorCheckResult> => {
        checks += 1;
        return { matched: false, detail: null };
    };
    // Polls at 2s and 4s: not matched. At 6s the deadline has passed.
    await monitorTick(registry, 2000, check);
    await monitorTick(registry, 4000, check);
    const fired = await monitorTick(registry, 6000, check);
    assert.equal(fired.length, 1, 'the expired monitor fires');
    assert.equal(fired[0]?.status, 'timed_out', 'with status timed_out');
    assert.equal(checks, 2, 'the condition was NOT checked after the deadline');
    assert.ok(monitorWakeMessage(fired[0] as MonitorSpec).includes('timed out'), 'the wake message says it timed out');
}

console.log('monitor — the interval gate');
{
    const registry = new MonitorRegistry();
    arm(registry, 'm3', { startedAtMs: 0, intervalMs: 2000 });
    let checks = 0;
    const check = async (): Promise<MonitorCheckResult> => {
        checks += 1;
        return { matched: false, detail: null };
    };
    await monitorTick(registry, 1000, check);
    await monitorTick(registry, 1500, check);
    assert.equal(checks, 0, 'no poll before the interval elapses');
    await monitorTick(registry, 2000, check);
    assert.equal(checks, 1, 'the first poll happens at the interval boundary');
    await monitorTick(registry, 2500, check);
    assert.equal(checks, 1, 'and not again until the next interval');
    await monitorTick(registry, 4000, check);
    assert.equal(checks, 2, 'the second poll happens one interval later');
}

console.log('monitor — fire-once: no zombie timers');
{
    const registry = new MonitorRegistry();
    arm(registry, 'm4', { startedAtMs: 0 });
    let checks = 0;
    const check = async (): Promise<MonitorCheckResult> => {
        checks += 1;
        return { matched: true, detail: 'matched' };
    };
    const first = await monitorTick(registry, 2500, check);
    assert.equal(first.length, 1, 'the monitor fires once');
    const second = await monitorTick(registry, 5000, check);
    assert.equal(second.length, 0, 'a finished monitor never fires again');
    assert.equal(checks, 1, 'and its condition is never checked again');
    registry.markNotified('m4');
    registry.markNotified('m4');
    assert.equal(registry.pendingNotifications().length, 0, 'notification delivery is exactly-once');
}

console.log('monitor — multiple monitors, independent lifecycles');
{
    const registry = new MonitorRegistry();
    arm(registry, 'a', { startedAtMs: 0 });
    arm(registry, 'b', { startedAtMs: 0, timeoutMs: 3000 });
    const check = async (condition: MonitorCondition): Promise<MonitorCheckResult> => {
        if (condition.kind === 'file_exists' && condition.path === 'tmp/scratch/build.log') {
            return { matched: false, detail: null };
        }
        return { matched: false, detail: null };
    };
    await monitorTick(registry, 2000, check);
    assert.equal(registry.listRunning().length, 2, 'both still running before any deadline');
    const fired = await monitorTick(registry, 4000, check);
    assert.equal(fired.length, 1, 'only the expired one fires');
    assert.equal(fired[0]?.id, 'b', 'and it is the one with the shorter timeout');
    assert.equal(registry.listRunning().length, 1, 'the other keeps running');
    assert.equal(registry.hasRunning(), true, 'hasRunning reflects the survivor');
}

console.log('monitor — error finish and removal');
{
    const registry = new MonitorRegistry();
    arm(registry, 'm5', { startedAtMs: 0 });
    const finished = registry.finish('m5', 'error', 'checker blew up');
    assert.equal(finished?.status, 'error', 'finish records the error status');
    assert.equal(registry.finish('m5', 'matched', 'again'), undefined, 'finish is fire-once — a finished monitor cannot be re-finished');
    registry.remove('m5');
    assert.equal(registry.get('m5'), undefined, 'remove drops the monitor');
}

console.log('monitor — per-conversation running check + quiet wake instruction');
{
    const registry = new MonitorRegistry();
    arm(registry, 'm6', { startedAtMs: 0 });
    arm(registry, 'm7', { startedAtMs: 0 });
    assert.equal(registry.hasRunningForConversation('convo-1'), true, 'a conversation with a running monitor reports running');
    assert.equal(registry.hasRunningForConversation('convo-2'), false, 'a conversation with no monitors reports idle');
    registry.finish('m6', 'matched', 'file exists');
    assert.equal(registry.hasRunningForConversation('convo-1'), true, 'the other monitor still counts');
    registry.finish('m7', 'timed_out', 'no match');
    assert.equal(registry.hasRunningForConversation('convo-1'), false, 'finished monitors no longer count');

    const wake = monitorWakeMessage(registry.get('m6') as MonitorSpec);
    assert.ok(wake.includes('⏳'), 'the wake message carries the quiet-ack instruction');
    assert.ok(wake.includes('HIDDEN from the user'), '…and says the follow-up is hidden');
}

console.log('monitor — reactive mirror (subscribe fires on every mutation)');
{
    // The twin of the background-task mirror's test: the registry lives in a
    // ref and mutates in place, so a UI can only react through the
    // subscription. Every mutator must funnel through bump() — a missed site
    // is the "row never appears / never clears" bug class.
    const registry = new MonitorRegistry();
    const seen: number[] = [];
    const stop = registry.subscribe(() => seen.push(registry.revision));
    arm(registry, 'm8', { startedAtMs: 0 });
    registry.finish('m8', 'matched', 'file exists');
    arm(registry, 'm9', { startedAtMs: 0 });
    registry.touchPoll('m9', 1000);
    registry.markNotified('m9');
    registry.remove('m9');
    // start(m8) + finish(m8) + start(m9) + touchPoll + markNotified + remove
    assert.equal(seen.length, 6, 'every mutation notified the subscriber exactly once');
    assert.ok(seen.every((rev, i) => i === 0 || rev > seen[i - 1]), 'the revision strictly increases');

    const before = seen.length;
    stop();
    arm(registry, 'm10');
    assert.equal(seen.length, before, 'after unsubscribe, no further notifications arrive');

    // Snapshot copies: list() hands the live objects — the ENGINE's mirror
    // is what copies them into React state (`.map((monitor) => ({ ...monitor }))`,
    // pinned in backgroundTasks.test.ts's engine section), so a UI-side object
    // identity change never corrupts the registry.
    const list = registry.list();
    assert.equal(list.length, 2, 'list() reflects the live registry (the finished m8 + the fresh m10)');
    assert.equal(list[0] === registry.get(list[0].id), true, 'list() exposes the live objects the registry owns');
}

console.log('monitor — wait row label (the "bare Working…" fix)');
{
    const registry = new MonitorRegistry();
    registry.start({
        id: 'w1',
        conversationId: 'convo-1',
        projectRoot: '/repo',
        condition: { kind: 'file_contains', path: 'tmp/scratch/build-wait.log', pattern: 'x' },
        intervalMs: 2000,
        timeoutMs: 600000, // 10 minutes
        startedAtMs: 40_000,
    });
    const label = monitorWaitLabel(registry.listRunning(), 40_000 + 100_000);
    assert.ok(
        label.startsWith('Waiting on monitor: file_contains:tmp/scratch/build-wait.log:x ('),
        'the label names the condition — the exact reported gap was a bare spinner with no explanation',
    );
    assert.ok(label.endsWith('left)'), 'and ends with the remaining time');
    assert.ok(label.includes('8m 20s'), 'the remaining time is the monitor budget minus the elapsed time');

    assert.equal(monitorWaitLabel([], 0), '', 'no running monitors means no label');
    assert.equal(formatRemainingMs(0), '<1s', 'sub-second remaining rounds down');
    assert.equal(formatRemainingMs(40_000), '40s', 'under a minute shows seconds');
    assert.equal(formatRemainingMs(400_000), '6m 40s', 'over a minute shows minutes and seconds');
    assert.equal(formatRemainingMs(-5), '<1s', 'negative remaining clamps');

    registry.start({
        id: 'w2',
        conversationId: 'convo-1',
        projectRoot: '/repo',
        condition: { kind: 'process_alive', name: 'opencode' },
        intervalMs: 2000,
        timeoutMs: 120_000,
        startedAtMs: 40_000,
    });
    const multi = monitorWaitLabel(registry.listRunning(), 40_000 + 40_000);
    assert.ok(multi.startsWith('Waiting on 2 monitors — next check-in in '), 'multiple monitors show the count');
    assert.ok(multi.endsWith('1m 20s'), 'and the NEAREST deadline (the tightest budget)');
}

console.log('\nAll monitor tests passed.');
