// Run: npx tsx src/lib/storageRc.test.ts
//
// Locks the RC-1/RC-9 pure helpers:
//   • diffMessages (lib/db.ts) — the streaming write sends ONLY the changed
//     message rows, so a streamed token never re-serializes the whole
//     conversation (the 9.8MB-row freeze);
//   • contextUsagePct (lib/contextGauge.ts) — the gauge percentage is clamped
//     to 100 and can never read past the window.

import assert from 'node:assert/strict';
import { diffMessages } from './db';
import { contextUsagePct } from './contextGauge';

let failures = 0;
const ok = (cond: unknown, msg: string) => {
    try {
        assert.ok(cond, msg);
    } catch (err) {
        failures += 1;
        console.error(`  ✗ ${msg}`);
        console.error('    ' + (err as Error).message);
    }
};
const eq = (actual: unknown, expected: unknown, msg: string) => {
    try {
        assert.equal(actual, expected, msg);
    } catch (err) {
        failures += 1;
        console.error(`  ✗ ${msg}`);
        console.error('    ' + (err as Error).message);
    }
};

// ── RC-1: diffMessages ────────────────────────────────────────────────────────

console.log('RC-1: a streamed token diffs to ONE changed message row');
{
    const m0 = { role: 'user', content: 'go' };
    const m1 = { role: 'assistant', content: 'hel' };
    const prev = { messages: [m0, m1] };
    // The streaming update: same message OBJECTS except the last one.
    const next = { messages: [m0, { role: 'assistant', content: 'hello' }] };
    const diff = diffMessages(prev, next);
    ok(diff !== null, 'diff produced');
    eq(diff!.total, 2, 'total count');
    eq(diff!.changed.length, 1, 'exactly one changed row');
    eq(diff!.changed[0].seq, 1, 'the changed row is the streaming message');
    eq(JSON.parse(diff!.changed[0].content).content, 'hello', 'the changed content');
}

console.log('RC-1: an appended message diffs to one new row');
{
    const m0 = { role: 'user', content: 'go' };
    const prev = { messages: [m0] };
    const next = { messages: [m0, { role: 'assistant', content: 'done' }] };
    const diff = diffMessages(prev, next);
    ok(diff !== null, 'diff produced');
    eq(diff!.changed.length, 1, 'one new row');
    eq(diff!.changed[0].seq, 1, 'appended at the end');
}

console.log('RC-1: a bulk rewrite falls back to a full upsert');
{
    const prev = { messages: [{ role: 'user', content: 'a' }, { role: 'assistant', content: 'b' }] };
    const next = {
        messages: [
            { role: 'user', content: 'x' },
            { role: 'assistant', content: 'y' },
            { role: 'user', content: 'z' },
        ],
    };
    eq(diffMessages(prev, next), null, 'everything changed → full upsert');
    // A shrunken thread (prune) also falls back.
    eq(diffMessages(next, prev), null, 'shrunken thread → full upsert');
    // No baseline → full upsert.
    eq(diffMessages({}, next), null, 'no baseline → full upsert');
}

console.log('RC-1: an unchanged conversation diffs to zero rows');
{
    const m0 = { role: 'user', content: 'go' };
    const prev = { messages: [m0] };
    const next = { messages: [m0] };
    const diff = diffMessages(prev, next);
    ok(diff !== null, 'diff produced');
    eq(diff!.changed.length, 0, 'no changed rows');
}

// ── RC-9: contextUsagePct ─────────────────────────────────────────────────────

console.log('RC-9: the gauge percentage is clamped to 100');
{
    eq(contextUsagePct(50, 100), 50, 'half');
    eq(contextUsagePct(100, 100), 100, 'full');
    eq(contextUsagePct(120, 100), 100, 'over the window → clamped to 100 (was 120%)');
    eq(contextUsagePct(5000, 4096), 100, 'transient small window → clamped to 100');
    eq(contextUsagePct(10, 0), 0, 'zero limit → 0');
    eq(contextUsagePct(0, 100), 0, 'empty → 0');
}

if (failures > 0) {
    console.error(`\nstorageRc tests: ${failures} FAILURE(S)`);
    process.exit(1);
}
console.log('\nstorageRc tests: all passed');
