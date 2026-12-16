// The engine progress bus. The delivery semantics matter, but the LOAD-BEARING
// assertions here are the performance ones, because this module gets called
// from the engine's per-chunk streaming loop — the hottest path in the app.
//
// AGENTS.md defect class #3 is "per-chunk / per-poll paths must be O(1)", and
// almost every turn in ChatOSS has NO external watcher (the user is just
// chatting in Code). So an unobserved turn must pay one Map lookup and allocate
// nothing. A future "simplification" that takes a pre-built event object, or
// that scans all conversations, would tax every turn in the app to serve a
// feature almost no turn uses — and nothing would visibly break, which is
// exactly why it needs a test.
//
// Run: npx tsx src/lib/engineProgress.test.ts

import assert from 'node:assert/strict';
import {
    __resetEngineProgressForTests,
    engineProgressWatchCount,
    isEngineProgressObserved,
    reportEngineProgress,
    reportEngineThinking,
    reportEngineToken,
    subscribeEngineProgress,
    type EngineProgressEvent,
} from './engineProgress';

let n = 0;
const ok = (cond: unknown, msg: string): void => {
    assert.ok(cond, msg);
    n += 1;
};
const eq = <T,>(actual: T, expected: T, msg: string): void => {
    assert.deepEqual(actual, expected, msg);
    n += 1;
};

// ── 1. 🔴 FREE WHEN UNOBSERVED ─────────────────────────────────────────────
// The property that keeps this bus from taxing every turn in the app.
{
    __resetEngineProgressForTests();
    ok(!isEngineProgressObserved('c1'), 'an unwatched conversation reports unobserved');
    eq(engineProgressWatchCount(), 0, 'no watches registered');

    // 100k unobserved reports must not throw, accumulate, or register anything.
    for (let i = 0; i < 100_000; i += 1) {
        reportEngineToken('c1', 'x');
        reportEngineProgress('c1', 'toolCall', { name: 'read_file' });
    }
    eq(
        engineProgressWatchCount(),
        0,
        '🔴 reporting on an unwatched conversation must not create a listener set — ' +
            'a lazily-created set would leak one entry per conversation forever and turn the ' +
            'fast path into a growing map.',
    );
}

// 🔴 The signature must stay field-based, so the envelope is built only when
// someone is listening. This is asserted structurally: with no subscriber, the
// `fields` object we pass is never retained or copied anywhere observable.
{
    __resetEngineProgressForTests();
    let built = 0;
    // A getter that counts how often the value is READ. With no subscriber the
    // event is never assembled, so `text` must never be read.
    const spy = {
        get text(): string {
            built += 1;
            return 'hello';
        },
    };
    reportEngineProgress('nobody', 'token', spy as unknown as { text: string });
    eq(
        built,
        0,
        '🔴 with no subscriber the event envelope must NOT be assembled — the spread that ' +
            'reads `text` must sit behind the has-subscriber check, not before it.',
    );

    const seen: EngineProgressEvent[] = [];
    subscribeEngineProgress('somebody', (ev) => seen.push(ev));
    reportEngineProgress('somebody', 'token', spy as unknown as { text: string });
    eq(built, 1, 'with a subscriber the envelope IS assembled (exactly once)');
    eq(seen.length, 1, 'and delivered');
    eq(seen[0].text, 'hello', 'carrying the field');
}

// ── 2. Delivery is scoped to the conversation ──────────────────────────────
{
    __resetEngineProgressForTests();
    const a: EngineProgressEvent[] = [];
    const b: EngineProgressEvent[] = [];
    subscribeEngineProgress('convo-a', (ev) => a.push(ev));
    subscribeEngineProgress('convo-b', (ev) => b.push(ev));

    reportEngineToken('convo-a', 'hi');
    eq(a.length, 1, "a's watcher got it");
    eq(b.length, 0, "🔴 b's watcher must NOT — an app running two conversations would " +
        'otherwise mix their streams (and could answer the wrong one\'s question)');
    eq(a[0].conversationId, 'convo-a', 'every event carries its conversationId');
    eq(a[0].kind, 'token', 'and its kind');
}

// Every kind carries conversationId — including the interactive ones, which
// historically did NOT, so an app with two conversations answered the wrong one.
{
    __resetEngineProgressForTests();
    const seen: EngineProgressEvent[] = [];
    subscribeEngineProgress('c', (ev) => seen.push(ev));
    for (const kind of ['ask', 'modeRequest', 'toolRequest', 'done'] as const) {
        reportEngineProgress('c', kind, { id: 'req-1' });
    }
    eq(seen.length, 4, 'all four delivered');
    ok(
        seen.every((ev) => ev.conversationId === 'c'),
        '🔴 EVERY kind carries conversationId, interactive ones included',
    );
    ok(seen.every((ev) => ev.id === 'req-1'), 'and the interactive request id survives');
}

// ── 3. Multiple watchers, and unsubscribe ──────────────────────────────────
{
    __resetEngineProgressForTests();
    const first: string[] = [];
    const second: string[] = [];
    const un1 = subscribeEngineProgress('c', (ev) => first.push(ev.text ?? ''));
    const un2 = subscribeEngineProgress('c', (ev) => second.push(ev.text ?? ''));
    eq(engineProgressWatchCount(), 1, 'two listeners on one conversation is ONE watch entry');

    reportEngineToken('c', 'a');
    eq([first.length, second.length], [1, 1], 'both listeners receive');

    un1();
    reportEngineToken('c', 'b');
    eq([first.length, second.length], [1, 2], 'the unsubscribed one stops receiving');
    ok(isEngineProgressObserved('c'), 'still observed while one listener remains');

    un2();
    ok(!isEngineProgressObserved('c'), 'unobserved once the last listener goes');
    eq(engineProgressWatchCount(), 0, '🔴 the map entry is REMOVED, not left empty (no leak)');

    reportEngineToken('c', 'c');
    eq([first.length, second.length], [1, 2], 'and nothing is delivered after');
}

// Unsubscribing twice, or after a reset, must not throw.
{
    __resetEngineProgressForTests();
    const un = subscribeEngineProgress('c', () => undefined);
    un();
    un();
    __resetEngineProgressForTests();
    un();
    ok(true, 'a repeated or post-reset unsubscribe is a no-op, not a throw');
}

// ── 4. 🔴 A BROKEN WATCHER MUST NOT BREAK THE RUN ──────────────────────────
// The engine calls this mid-stream. A throwing .aip listener taking the turn
// down with it would be a remote app killing a local agent run.
{
    __resetEngineProgressForTests();
    const good: string[] = [];
    subscribeEngineProgress('c', () => {
        throw new Error('subscriber exploded');
    });
    subscribeEngineProgress('c', (ev) => good.push(ev.text ?? ''));

    let threw = false;
    try {
        reportEngineToken('c', 'survives');
    } catch {
        threw = true;
    }
    ok(!threw, '🔴 a throwing listener must never propagate into the engine loop');
    eq(good, ['survives'], 'and the other listeners still receive the event');
}

// ── 5. The convenience helpers match the generic call ──────────────────────
{
    __resetEngineProgressForTests();
    const seen: EngineProgressEvent[] = [];
    subscribeEngineProgress('c', (ev) => seen.push(ev));
    reportEngineToken('c', 'tok');
    reportEngineThinking('c', 'thought');
    eq(seen.map((e) => e.kind), ['token', 'thinking'], 'the helpers publish the right kinds');
    eq(seen.map((e) => e.text), ['tok', 'thought'], 'and carry the text');
}

console.log(`engineProgress: ${n} assertions passed.`);
