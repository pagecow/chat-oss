// com.chatoss.engine served by the REAL engine — the seven methods, driven
// against a fake EngineHostPort.
//
// The port exists precisely so this is testable without React, so there is no
// excuse for not testing the parts that will actually bite:
//   • the caller's conversationId maps to ONE hidden engine conversation and is
//     REUSED (option A — an .aip app's second turn must remember its first);
//   • two different apps using the same conversationId must not collide;
//   • progress is republished under the CALLER's id, not the engine's;
//   • 'awaiting' counts as still running (the agent asked a question);
//   • the in-flight record is cleared in a `finally`.
//
// Run: npx tsx src/lib/engineHostApi.test.ts

import assert from 'node:assert/strict';
import { createEngineHostApi, lastUserContent, runTitleFor, type EngineHostPort } from './engineHostApi';
import { __resetEngineProgressForTests, reportEngineToken } from './engineProgress';
import type { EngineProgressEvent } from './engineProgress';

let n = 0;
const ok = (cond: unknown, msg: string): void => {
    assert.ok(cond, msg);
    n += 1;
};
const eq = <T,>(actual: T, expected: T, msg: string): void => {
    assert.deepEqual(actual, expected, msg);
    n += 1;
};

/** A scripted engine. `statuses` is consumed one entry per poll. */
const makePort = (opts?: {
    statuses?: Array<'running' | 'awaiting' | undefined>;
    messages?: Array<{ role: string; content: string }>;
}) => {
    const calls: string[] = [];
    let created = 0;
    const statuses = [...(opts?.statuses ?? ['running', 'running', undefined])];
    const port: EngineHostPort = {
        startRun: (o) => {
            created += 1;
            calls.push(`startRun:${o.title}`);
            return `engine-convo-${created}`;
        },
        continueRun: (id, content) => {
            calls.push(`continueRun:${id}:${content}`);
        },
        runStatus: () => (statuses.length > 0 ? statuses.shift() : undefined),
        stop: (id) => {
            calls.push(`stop:${id}`);
        },
        answer: (id, a) => {
            calls.push(`answer:${id}:${a}`);
        },
        messages: async () =>
            opts?.messages ?? [
                { role: 'user', content: 'do it' },
                { role: 'assistant', content: 'done' },
            ],
        buildSystemPrompt: () => 'SYSTEM',
        shouldCompact: () => true,
        compact: async () => ({ summary: 's' }),
    };
    return { port, calls, createdCount: () => created };
};

const noSleep = async (): Promise<void> => undefined;
const userMsg = (content: string) => [{ role: 'user', content }];

// ── 1. lastUserContent / runTitleFor ───────────────────────────────────────
{
    eq(lastUserContent([{ role: 'user', content: 'a' }, { role: 'assistant', content: 'b' }]), 'a', 'finds the user message');
    eq(
        lastUserContent([{ role: 'user', content: 'first' }, { role: 'user', content: 'second' }]),
        'second',
        '🔴 the LAST user message is what the turn runs — not the first',
    );
    eq(lastUserContent([]), '', 'empty history yields empty');
    eq(lastUserContent(null), '', 'a non-array is tolerated (a caller can send anything)');
    eq(lastUserContent([{ role: 'assistant', content: 'x' }]), '', 'assistant-only history yields empty');
    ok(runTitleFor('com.x.y', 'Fix the bug\nmore').includes('com.x.y'), 'the title names the calling app');
    ok(runTitleFor('com.x.y', 'Fix the bug\nmore').includes('Fix the bug'), 'and the first line of the task');
    ok(!runTitleFor('com.x.y', 'Fix the bug\nmore').includes('more'), 'only the FIRST line (titles are one line)');
}

// ── 2. 🔴 ONE hidden conversation per caller conversation, REUSED ──────────
{
    __resetEngineProgressForTests();
    const { port, calls, createdCount } = makePort({ statuses: ['running', undefined, 'running', undefined] });
    const api = createEngineHostApi({ port, publish: () => undefined, sleep: noSleep, pollMs: 1 });

    await api.runTurn({ conversationId: 'main', messages: userMsg('first task') }, { callerAppId: 'com.x.y' });
    eq(createdCount(), 1, 'the first turn creates the hidden conversation');
    eq(api.mappedConversationCount(), 1, 'and maps it');

    await api.runTurn({ conversationId: 'main', messages: userMsg('second task') }, { callerAppId: 'com.x.y' });
    eq(
        createdCount(),
        1,
        '🔴 the SECOND turn must REUSE the same engine conversation — creating a fresh one per ' +
            "turn would throw away the app's history, which is the entire point of serving .aip " +
            'from the real stateful engine.',
    );
    ok(
        calls.some((c) => c.startsWith('continueRun:engine-convo-1:second task')),
        'the follow-up runs on the SAME conversation via continueRun',
    );
}

// 🔴 Two apps, same conversationId → two separate conversations.
{
    __resetEngineProgressForTests();
    const { port, createdCount } = makePort({ statuses: ['running', undefined, 'running', undefined] });
    const api = createEngineHostApi({ port, publish: () => undefined, sleep: noSleep, pollMs: 1 });
    await api.runTurn({ conversationId: 'main', messages: userMsg('a') }, { callerAppId: 'com.app.one' });
    await api.runTurn({ conversationId: 'main', messages: userMsg('b') }, { callerAppId: 'com.app.two' });
    eq(
        createdCount(),
        2,
        '🔴 two different .aip apps both calling their conversation "main" must get SEPARATE ' +
            'engine conversations — keying on conversationId alone would cross-wire their histories.',
    );
    eq(api.mappedConversationCount(), 2, 'both mappings are held');
}

// ── 3. 🔴 Progress is republished under the CALLER's conversationId ────────
{
    __resetEngineProgressForTests();
    const published: Array<EngineProgressEvent & { callId: string }> = [];
    // A port whose run emits a token while the status still says running.
    let emitted = false;
    const base = makePort({ statuses: ['running', 'running', undefined] });
    const port: EngineHostPort = {
        ...base.port,
        runStatus: (id) => {
            if (!emitted) {
                emitted = true;
                reportEngineToken(id, 'hello from the engine');
            }
            return base.port.runStatus(id);
        },
    };
    const api = createEngineHostApi({ port, publish: (e) => published.push(e), sleep: noSleep, pollMs: 1 });
    await api.runTurn({ conversationId: 'caller-side-id', messages: userMsg('go') }, { callerAppId: 'com.x.y' });

    const token = published.find((e) => e.kind === 'token');
    ok(token, 'the engine token reached the caller');
    eq(
        token!.conversationId,
        'caller-side-id',
        "🔴 events must carry the CALLER's conversationId, not the engine's internal one — an app " +
            'filtering on its own id would never match otherwise.',
    );
    eq(token!.text, 'hello from the engine', 'with the streamed text intact');
    ok(token!.callId.length > 0, 'and a callId the caller can answer against');
}

// Once the run is over, the subscription is gone — a later engine event on that
// conversation must not leak to a caller who is no longer running a turn.
{
    __resetEngineProgressForTests();
    const published: Array<EngineProgressEvent & { callId: string }> = [];
    const { port } = makePort({ statuses: ['running', undefined] });
    const api = createEngineHostApi({ port, publish: (e) => published.push(e), sleep: noSleep, pollMs: 1 });
    await api.runTurn({ conversationId: 'c', messages: userMsg('go') }, { callerAppId: 'com.x.y' });
    const countAfterRun = published.length;
    reportEngineToken('engine-convo-1', 'late straggler');
    eq(published.length, countAfterRun, '🔴 unsubscribed on completion — no post-run leakage');
}

// ── 4. 🔴 'awaiting' means the agent asked a question — STILL RUNNING ─────
{
    __resetEngineProgressForTests();
    // 🔴 Counting POLLS is what makes this discriminate. Asserting on the
    // returned finalMessage does NOT: the fake port returns the same transcript
    // whenever it is asked, so a run that bailed out early at the first
    // 'awaiting' returns exactly the same object as one that waited properly.
    // (Verified by mutation — the finalMessage version passed with
    // `status === 'running'` as the only continue condition.) The observable
    // difference is that a correct run keeps polling THROUGH the awaiting ticks
    // and consumes the whole script.
    const script: Array<'running' | 'awaiting' | undefined> = [
        'running',
        'awaiting',
        'awaiting',
        'running',
        undefined,
    ];
    const remaining = [...script];
    let polls = 0;
    const base = makePort();
    const port: EngineHostPort = {
        ...base.port,
        runStatus: () => {
            polls += 1;
            return remaining.length > 0 ? remaining.shift() : undefined;
        },
    };
    const api = createEngineHostApi({ port, publish: () => undefined, sleep: noSleep, pollMs: 1 });
    const result = (await api.runTurn({ conversationId: 'c', messages: userMsg('go') }, {})) as {
        finalMessage: { content: string } | null;
    };
    eq(
        polls,
        script.length,
        "🔴 'awaiting' must NOT end the run — it means ask_question is waiting for `answer`. " +
            `Expected to poll through all ${script.length} scripted statuses; stopped after ` +
            `${polls}. Bailing out at the first 'awaiting' resolves runTurn mid-conversation, ` +
            'stranding the question and returning a half-finished turn.',
    );
    eq(remaining.length, 0, 'the whole status script was consumed');
    ok(result.finalMessage?.content === 'done', 'and the completed turn is returned');
}

// ── 5. The in-flight record is cleared — including on failure ─────────────
{
    __resetEngineProgressForTests();
    const { port } = makePort({ statuses: ['running', undefined] });
    const api = createEngineHostApi({ port, publish: () => undefined, sleep: noSleep, pollMs: 1 });
    await api.runTurn({ conversationId: 'c', messages: userMsg('go') }, {});
    eq(api.inFlightCount(), 0, 'a completed run leaves no in-flight record');

    // A port whose messages() throws: the finally must still clear the record.
    const throwing: EngineHostPort = {
        ...port,
        runStatus: () => undefined,
        messages: async () => {
            throw new Error('db exploded');
        },
    };
    const api2 = createEngineHostApi({ port: throwing, publish: () => undefined, sleep: noSleep, pollMs: 1 });
    let message = '';
    try {
        await api2.runTurn({ conversationId: 'c', messages: userMsg('go') }, {});
    } catch (err) {
        message = (err as Error).message;
    }
    eq(message, 'db exploded', 'the failure surfaces to the caller');
    eq(
        api2.inFlightCount(),
        0,
        '🔴 cleared in a `finally` — without it a thrown turn leaves the conversation permanently ' +
            '"in flight" and every later runTurn for it is refused (AGENTS.md defect class #2).',
    );
    // And the conversation is still usable afterwards.
    const again = await api2.runTurn({ conversationId: 'c', messages: userMsg('retry') }, {}).catch((e) => e);
    ok(again instanceof Error, 'the retry runs (and fails the same way) rather than being refused');
}

// A concurrent second turn on the same conversation is refused, not interleaved.
{
    __resetEngineProgressForTests();
    // TS narrows a `let` assigned inside a Promise executor to `never` at the
    // later call site, so hold the resolver in an object instead of a bare let.
    const held: { release: () => void } = { release: () => undefined };
    const gate = new Promise<void>((r) => {
        held.release = r;
    });
    const { port } = makePort({ statuses: ['running', 'running', 'running', undefined] });
    const api = createEngineHostApi({
        port,
        publish: () => undefined,
        pollMs: 1,
        sleep: async () => {
            await gate;
        },
    });
    const first = api.runTurn({ conversationId: 'c', messages: userMsg('a') }, {});
    first.catch(() => undefined);
    await new Promise((r) => setTimeout(r, 10));
    let refused = '';
    try {
        await api.runTurn({ conversationId: 'c', messages: userMsg('b') }, {});
    } catch (err) {
        refused = (err as Error).message;
    }
    ok(
        refused.includes('already in flight'),
        `a concurrent turn on the same conversation is refused, got: "${refused}"`,
    );
    held.release();
    await first;
    eq(api.inFlightCount(), 0, 'and the first still settles cleanly');
}

// ── 6. status / cancel / answer ────────────────────────────────────────────
{
    __resetEngineProgressForTests();
    const { port, calls } = makePort({ statuses: ['running', undefined] });
    const api = createEngineHostApi({ port, publish: () => undefined, sleep: noSleep, pollMs: 1 });

    eq(await api.status({ conversationId: 'nope' }, {}), null, 'status of an unknown conversation is null');
    eq(
        await api.cancel({ conversationId: 'nope' }, {}),
        { cancelled: false },
        'cancelling an unknown conversation is a no-op, not an error (a Stop racing a finish)',
    );
    eq(await api.answer({ callId: 'nope' }, {}), { answered: false }, 'answering an unknown call is a no-op');

    await api.runTurn({ conversationId: 'c', messages: userMsg('go') }, {});
    eq(await api.status({ conversationId: 'c' }, {}), null, 'status is null again once the run has settled');
    ok(!calls.some((c) => c.startsWith('stop:')), 'nothing was stopped along the way');
}

// ── 7. The pure pass-throughs ──────────────────────────────────────────────
{
    __resetEngineProgressForTests();
    const { port } = makePort();
    const api = createEngineHostApi({ port, publish: () => undefined, sleep: noSleep, pollMs: 1 });
    eq(await api.buildSystemPrompt({ mode: 'agent' }), 'SYSTEM', 'buildSystemPrompt delegates to the engine');
    eq(await api.shouldCompact({ messages: [] }), true, 'shouldCompact delegates to the engine');
    eq(await api.compact({ messages: [] }), { summary: 's' }, 'compact delegates to the engine');
}

// ── 8. Bad input is rejected with a real message, never a silent no-op ─────
{
    __resetEngineProgressForTests();
    const { port } = makePort();
    const api = createEngineHostApi({ port, publish: () => undefined, sleep: noSleep, pollMs: 1 });
    for (const [args, expect] of [
        [{}, 'conversationId'],
        [{ conversationId: 'c' }, 'user message'],
        [{ conversationId: 'c', messages: [] }, 'user message'],
        [{ conversationId: 'c', messages: [{ role: 'assistant', content: 'x' }] }, 'user message'],
    ] as const) {
        let message = '';
        try {
            await api.runTurn(args, {});
        } catch (err) {
            message = (err as Error).message;
        }
        ok(message.includes(expect), `bad input rejected naming "${expect}", got: "${message}"`);
    }
}

console.log(`engineHostApi: ${n} assertions passed.`);
