// Unit tests for the stuck-loop detector's two pure helpers:
// `computeSubagentProgressFromMessages` (build a snapshot from a sub-agent's
// live messages) and `subagentHasProgress` (decide whether two snapshots 7
// minutes apart show forward motion).
//
// Run: npx tsx src/code/turn/stuckLoop.test.ts
//
// The KEY DISTINCTION these helpers enforce (and that these tests pin down):
// long execution time is NOT a problem by itself — only infinite no-progress
// loops are. A sub-agent that has been working for 30 minutes but is actively
// making edits and progressing should NEVER be flagged as stuck. So "progress"
// is defined as ANY of: a new file touched, a different last assistant message,
// or a new tool call. Only when ALL THREE are unchanged across two checks is the
// sub-agent looping through the same investigation steps without advancing.
//
// These are the dependency-free pure helpers extracted from useChat.ts so
// they can be driven from a plain object — the engine's streaming interval
// itself can't be exercised outside a live React hook + Tauri bridge, but the
// decision logic it calls every 7 minutes can. (Same rationale as
// pendingSubagents.test.ts.)

import type { ChatMessage } from '../../components/ChatPanel';
import type { ChatTurn } from '../../lib/ollama';
import {
    computeSubagentProgressFromMessages,
    subagentHasProgress,
    type SubagentProgressSnapshot,
} from './stuckLoop';

let failures = 0;
const assert = (cond: boolean, label: string) => {
    if (cond) {
        console.log(`  ✓ ${label}`);
    } else {
        failures += 1;
        console.error(`  ✗ ${label}`);
    }
};
const eq = (actual: unknown, expected: unknown, label: string) =>
    assert(
        actual === expected,
        `${label} (got ${JSON.stringify(actual)}, want ${JSON.stringify(expected)})`,
    );

/** Build a minimal ChatMessage with only the fields the helpers read. */
const msg = (overrides: Partial<ChatMessage> & Pick<ChatMessage, 'id' | 'role'>): ChatMessage => ({
    id: overrides.id,
    role: overrides.role,
    content: overrides.content ?? '',
    timestamp: overrides.timestamp ?? 0,
    fileChanges: overrides.fileChanges,
    replayTurns: overrides.replayTurns,
});

/** A tool-result replay turn (the only replay role the helper counts). */
const toolTurn = (content: string): ChatTurn => ({ role: 'tool', content });

console.log('computeSubagentProgressFromMessages — empty transcript');
{
    const snap = computeSubagentProgressFromMessages([]);
    eq(snap.filesChangedPaths.length, 0, 'no files recorded');
    eq(snap.toolCallSignatures.length, 0, 'no tool calls');
    eq(snap.lastMessageHash, '5381', 'the djb2 hash of the empty string');
}

console.log('computeSubagentProgressFromMessages — collects + dedupes + sorts file paths');
{
    const snap = computeSubagentProgressFromMessages([
        msg({ id: 'a1', role: 'assistant', fileChanges: [{ path: 'b.ts', kind: 'modify', before: null }] }),
        msg({ id: 'a2', role: 'assistant', fileChanges: [{ path: 'a.ts', kind: 'add', before: null }] }),
        // A re-edit of b.ts must NOT add a second entry — the path set is deduped.
        msg({ id: 'a3', role: 'assistant', fileChanges: [{ path: 'b.ts', kind: 'modify', before: null }] }),
    ]);
    eq(JSON.stringify(snap.filesChangedPaths), JSON.stringify(['a.ts', 'b.ts']), 'deduped + sorted');
}

console.log('computeSubagentProgressFromMessages — counts DISTINCT tool-result replay turns only');
{
    const snap = computeSubagentProgressFromMessages([
        msg({
            id: 'a1',
            role: 'assistant',
            replayTurns: [
                { role: 'assistant', content: 'call' },
                toolTurn('result 1'),
                toolTurn('result 2'),
                { role: 'assistant', content: 'prose' },
            ],
        }),
        msg({ id: 'a2', role: 'assistant', replayTurns: [toolTurn('result 3')] }),
    ]);
    eq(snap.toolCallSignatures.length, 3, 'three distinct tool-result turns across two assistant messages');
}

console.log('computeSubagentProgressFromMessages — a repeated identical tool call collapses to ONE signature');
{
    // The 2026-08-17 regression: a sub-agent re-read the same file ~200 times and
    // re-ran the same search ~100 times, burning the whole cloud quota. The old
    // toolCallCount saw 300 units of "progress"; the signature set must see 2.
    const snap = computeSubagentProgressFromMessages([
        msg({
            id: 'a1',
            role: 'assistant',
            replayTurns: [
                toolTurn('read appBridgeProxy.js'),
                toolTurn('read appBridgeProxy.js'),
                toolTurn('read appBridgeProxy.js'),
                toolTurn('search app_terminal|terminal_list'),
                toolTurn('search app_terminal|terminal_list'),
            ],
        }),
    ]);
    eq(snap.toolCallSignatures.length, 2, '200 identical reads + 100 identical searches = 2 distinct signatures');
}

console.log('computeSubagentProgressFromMessages — hashes the LAST assistant message');
{
    const snapA = computeSubagentProgressFromMessages([
        msg({ id: 'u1', role: 'user', content: 'go' }),
        msg({ id: 'a1', role: 'assistant', content: 'first' }),
        msg({ id: 'a2', role: 'assistant', content: 'last' }),
    ]);
    const snapB = computeSubagentProgressFromMessages([
        msg({ id: 'u1', role: 'user', content: 'go' }),
        msg({ id: 'a1', role: 'assistant', content: 'first' }),
        msg({ id: 'a2', role: 'assistant', content: 'last' }),
    ]);
    eq(snapA.lastMessageHash, snapB.lastMessageHash, 'same last message ⇒ same hash');
    const snapC = computeSubagentProgressFromMessages([
        msg({ id: 'a2', role: 'assistant', content: 'different' }),
    ]);
    assert(snapA.lastMessageHash !== snapC.lastMessageHash, 'different last message ⇒ different hash');
}

console.log('computeSubagentProgressFromMessages — trailing whitespace does not fake progress');
{
    // A sub-agent that streams the same text with trailing whitespace differences
    // must NOT look like it advanced — trim makes the hash stable.
    const snapA = computeSubagentProgressFromMessages([msg({ id: 'a1', role: 'assistant', content: 'looping' })]);
    const snapB = computeSubagentProgressFromMessages([msg({ id: 'a1', role: 'assistant', content: '  looping  ' })]);
    eq(snapA.lastMessageHash, snapB.lastMessageHash, 'trimmed hashes match');
}

console.log('subagentHasProgress — a brand-new file is progress');
{
    const prev = computeSubagentProgressFromMessages([
        msg({ id: 'a1', role: 'assistant', fileChanges: [{ path: 'a.ts', kind: 'add', before: null }] }),
    ]);
    const next = computeSubagentProgressFromMessages([
        msg({ id: 'a1', role: 'assistant', fileChanges: [{ path: 'a.ts', kind: 'add', before: null }] }),
        msg({ id: 'a2', role: 'assistant', fileChanges: [{ path: 'b.ts', kind: 'add', before: null }] }),
    ]);
    eq(subagentHasProgress(prev, next), true, 'a new file was touched');
}

console.log('subagentHasProgress — a new tool call is progress (even with no new files)');
{
    // The "re-edit an already-changed file" case: the path set is unchanged, but
    // a new DISTINCT tool-result turn means the sub-agent is still actively working.
    const prev = computeSubagentProgressFromMessages([
        msg({
            id: 'a1',
            role: 'assistant',
            fileChanges: [{ path: 'a.ts', kind: 'modify', before: null }],
            replayTurns: [toolTurn('edit 1')],
        }),
    ]);
    const next = computeSubagentProgressFromMessages([
        msg({
            id: 'a1',
            role: 'assistant',
            fileChanges: [{ path: 'a.ts', kind: 'modify', before: null }],
            replayTurns: [toolTurn('edit 1'), toolTurn('edit 2')],
        }),
    ]);
    eq(subagentHasProgress(prev, next), true, 'a new distinct tool call is forward motion');
}

console.log('subagentHasProgress — a different last message is progress');
{
    const prev = computeSubagentProgressFromMessages([msg({ id: 'a1', role: 'assistant', content: 'reading' })]);
    const next = computeSubagentProgressFromMessages([msg({ id: 'a1', role: 'assistant', content: 'editing now' })]);
    eq(subagentHasProgress(prev, next), true, 'the last assistant message changed');
}

console.log('subagentHasProgress — IDENTICAL snapshots ⇒ no progress (the stuck loop)');
{
    // The failure mode this whole feature exists to catch: the sub-agent re-reads
    // the same files, repeats the same investigation prose, and makes no edits.
    // Every signal is unchanged across two checks 7 minutes apart.
    const base = [
        msg({ id: 'u1', role: 'user', content: 'fix the bug' }),
        msg({
            id: 'a1',
            role: 'assistant',
            content: 'Let me read the files to understand the structure.',
            replayTurns: [toolTurn('read a.ts')],
        }),
    ];
    const prev = computeSubagentProgressFromMessages(base);
    const next = computeSubagentProgressFromMessages(base);
    eq(subagentHasProgress(prev, next), false, 'no new files, same message, no new tool calls ⇒ stuck');
}

console.log('subagentHasProgress — the 2026-08-17 loop: repeated identical reads/searches is NOT progress');
{
    // The exact regression that burned a full cloud quota: the sub-agent kept
    // re-reading the same file and re-running the same search. The OLD detector
    // saw the toolCallCount climb and reported progress forever; the NEW one
    // collapses repeats to a signature set, so two checks with the same repeated
    // calls must report NO progress and stop the sub-agent.
    const prev = computeSubagentProgressFromMessages([
        msg({
            id: 'a1',
            role: 'assistant',
            content: 'Let me read the bridge proxy.',
            replayTurns: [toolTurn('read appBridgeProxy.js'), toolTurn('read appBridgeProxy.js'), toolTurn('search app_terminal|terminal_list')],
        }),
    ]);
    const next = computeSubagentProgressFromMessages([
        msg({
            id: 'a1',
            role: 'assistant',
            content: 'Let me read the bridge proxy.',
            replayTurns: [
                toolTurn('read appBridgeProxy.js'),
                toolTurn('read appBridgeProxy.js'),
                toolTurn('read appBridgeProxy.js'),
                toolTurn('read appBridgeProxy.js'),
                toolTurn('search app_terminal|terminal_list'),
                toolTurn('search app_terminal|terminal_list'),
            ],
        }),
    ]);
    eq(subagentHasProgress(prev, next), false, 'more repeats of the SAME calls ⇒ no progress ⇒ stuck');
}

console.log('subagentHasProgress — a long-running task that IS progressing is never stuck');
{
    // The KEY DISTINCTION: 30 minutes of work is fine as long as the sub-agent is
    // advancing. Simulate three successive checks, each with more files + tool
    // calls + a different last message — every comparison must report progress.
    let snap = computeSubagentProgressFromMessages([
        msg({ id: 'a1', role: 'assistant', content: 'step 1', fileChanges: [{ path: 'a.ts', kind: 'add', before: null }], replayTurns: [toolTurn('r1')] }),
    ]);
    for (let i = 2; i <= 5; i++) {
        const updated = computeSubagentProgressFromMessages([
            msg({ id: 'a1', role: 'assistant', content: 'step 1', fileChanges: [{ path: 'a.ts', kind: 'add', before: null }], replayTurns: [toolTurn('r1')] }),
            msg({ id: `a${i}`, role: 'assistant', content: `step ${i}`, fileChanges: [{ path: `f${i}.ts`, kind: 'add', before: null }], replayTurns: [toolTurn(`r${i}`)] }),
        ]);
        eq(subagentHasProgress(snap, updated), true, `check #${i - 1} → #${i} shows progress`);
        snap = updated;
    }
}

console.log('subagentHasProgress — a re-edit of the SAME file with the SAME message is NOT progress');
{
    // Edge case: the sub-agent edited a.ts, then edited a.ts AGAIN, but its last
    // message is identical and no new tool call was recorded (e.g. it streamed
    // the same reasoning twice). The path set is unchanged, the hash is
    // unchanged, and the tool count is unchanged — so this IS a stuck loop, even
    // though a real edit happened. (In practice a re-edit records a new tool
    // turn, so this only trips when the sub-agent is genuinely repeating itself.)
    const prev = computeSubagentProgressFromMessages([
        msg({ id: 'a1', role: 'assistant', content: 'same', fileChanges: [{ path: 'a.ts', kind: 'modify', before: null }], replayTurns: [toolTurn('edit')] }),
    ]);
    const next = computeSubagentProgressFromMessages([
        msg({ id: 'a1', role: 'assistant', content: 'same', fileChanges: [{ path: 'a.ts', kind: 'modify', before: null }], replayTurns: [toolTurn('edit')] }),
    ]);
    eq(subagentHasProgress(prev, next), false, 'all three signals identical ⇒ no progress');
}

console.log('subagentHasProgress — capturedAt does not affect the progress decision');
{
    // The timestamp is for logging/bookkeeping only; two snapshots taken at
    // different times but with identical work signals must NOT count as progress.
    const a: SubagentProgressSnapshot = { filesChangedPaths: ['a.ts'], lastMessageHash: 'h', toolCallSignatures: ['read:1'], capturedAt: 1000 };
    const b: SubagentProgressSnapshot = { filesChangedPaths: ['a.ts'], lastMessageHash: 'h', toolCallSignatures: ['read:1'], capturedAt: 9999 };
    eq(subagentHasProgress(a, b), false, 'only the timestamp differs ⇒ no progress');
}

if (failures > 0) {
    console.error(`\n${failures} assertion(s) failed`);
    process.exit(1);
}
console.log('\nAll stuck-loop detector tests passed.');