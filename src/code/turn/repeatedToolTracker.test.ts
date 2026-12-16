// Run: npx tsx src/code/turn/repeatedToolTracker.test.ts
//
// Locks the repeated-tool-call circuit breaker that stops a sub-agent from
// re-reading the same file / re-running the same search forever (the 2026-08-17
// loop that burned a full Ollama cloud quota in ~15 minutes). Dependency-free
// like stuckLoop.test.ts so it runs in a bare tsx process.

import assert from 'node:assert/strict';
import { RepeatedToolTracker, repeatedToolKey } from './repeatedToolTracker';

let failures = 0;
const ok = (cond: unknown, msg: string) => {
    try {
        assert.ok(cond, msg);
    } catch (err) {
        failures += 1;
        console.error(`✘ ${msg}`);
        console.error(err instanceof Error ? err.message : err);
    }
};
const eq = (actual: unknown, expected: unknown, msg: string) => {
    try {
        assert.equal(actual, expected, msg);
    } catch (err) {
        failures += 1;
        console.error(`✘ ${msg}`);
        console.error(err instanceof Error ? err.message : err);
    }
};

console.log('repeatedToolKey — argument order does not defeat the match');
{
    eq(
        repeatedToolKey('read_file', { path: 'a.ts', start_line: 1 }),
        repeatedToolKey('read_file', { start_line: 1, path: 'a.ts' }),
        'same args in different order = same key',
    );
    ok(
        repeatedToolKey('read_file', { path: 'a.ts' }) !== repeatedToolKey('read_file', { path: 'b.ts' }),
        'different path = different key',
    );
    ok(
        repeatedToolKey('read_file', { path: 'a.ts' }) !== repeatedToolKey('search', { path: 'a.ts' }),
        'different tool = different key',
    );
}

console.log('RepeatedToolTracker — 6 consecutive identical reads break the batch');
{
    const tracker = new RepeatedToolTracker();
    for (let i = 0; i < 5; i += 1) {
        eq(tracker.record('read_file', { path: 'appBridgeProxy.js' }), null, `repeat ${i + 1} tolerated`);
    }
    eq(tracker.record('read_file', { path: 'appBridgeProxy.js' }), 'break', '6th consecutive identical read breaks');
}

console.log('RepeatedToolTracker — a different call resets the streak');
{
    const tracker = new RepeatedToolTracker();
    for (let i = 0; i < 5; i += 1) tracker.record('read_file', { path: 'a.ts' });
    tracker.record('search', { query: 'x' }); // different tool resets
    for (let i = 0; i < 5; i += 1) {
        eq(tracker.record('read_file', { path: 'a.ts' }), null, `after reset, repeat ${i + 1} tolerated`);
    }
    eq(tracker.record('read_file', { path: 'a.ts' }), 'break', 'streak rebuilt after reset');
}

console.log('RepeatedToolTracker — interleaved legitimate work never breaks');
{
    // A sub-agent re-reading a file after each edit is NOT a loop: the edits
    // interleave and reset the streak, so 10 reads never trip the breaker.
    const tracker = new RepeatedToolTracker();
    for (let i = 0; i < 10; i += 1) {
        eq(tracker.record('read_file', { path: 'a.ts' }), null, `read ${i + 1} after edit tolerated`);
        tracker.record('edit_file', { path: 'a.ts', old_string: 'x', new_string: 'y' });
    }
}

console.log('RepeatedToolTracker — mutating tools are never tracked');
{
    const tracker = new RepeatedToolTracker();
    for (let i = 0; i < 20; i += 1) {
        eq(tracker.record('run_command', { command: 'git status' }), null, `run_command ${i + 1} never breaks`);
    }
}

if (failures > 0) {
    console.error(`\n${failures} assertion(s) failed`);
    process.exit(1);
}
console.log('\nAll repeatedToolTracker tests passed ✅');
