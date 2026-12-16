// The host-served app-to-app API registry — the seam that lets
// `com.chatoss.engine` be the REAL Code/Create engine instead of the plain-JS
// reimplementation in `lib/engineService/engine.js`.
//
// This file tests the registry itself. The DISPATCH ordering (that a host
// handler is consulted only AFTER the manifest check and the caller's
// apiRequests/minVersion enforcement, so it can never be a permission bypass)
// is tested in appToAppApi.test.ts against the real shipped router.
//
// The disposer semantics get real attention here because App.tsx registers
// these from an effect: React StrictMode double-invokes effects in dev, and a
// remount runs the cleanup of the OLD effect AFTER the new one has registered.
// A naive disposer that deletes by (appId, method) would then tear down the
// LIVE handler and silently drop every `.aip` app back to... nothing, since the
// frame is gone. That is a hang, not an error, so it is worth pinning.
//
// Run: npx tsx src/lib/hostApiHandlers.test.ts

import assert from 'node:assert/strict';
import {
    __resetHostApisForTests,
    hasHostApi,
    hostApiHandlerFor,
    hostApiMethods,
    registerHostApi,
    registerHostApis,
} from './hostApiHandlers';

let n = 0;
const ok = (cond: unknown, msg: string): void => {
    assert.ok(cond, msg);
    n += 1;
};
const eq = <T,>(actual: T, expected: T, msg: string): void => {
    assert.deepEqual(actual, expected, msg);
    n += 1;
};

const ENGINE = 'com.chatoss.engine';
const noop = async (): Promise<unknown> => undefined;

// ── 1. Register / look up / unregister ─────────────────────────────────────
{
    __resetHostApisForTests();
    ok(!hasHostApi(ENGINE), 'nothing host-served before registration');
    eq(hostApiHandlerFor(ENGINE, 'runTurn'), null, 'unknown method resolves to null');

    const handler = async (): Promise<unknown> => 'ran';
    const dispose = registerHostApi(ENGINE, 'runTurn', handler);
    eq(hostApiHandlerFor(ENGINE, 'runTurn'), handler, 'the registered handler is returned');
    ok(hasHostApi(ENGINE), 'the app now has a host API');
    eq(hostApiMethods(ENGINE), ['runTurn'], 'and reports its method');
    eq(hostApiHandlerFor(ENGINE, 'cancel'), null, 'a sibling method is unaffected');
    eq(hostApiHandlerFor('com.other.app', 'runTurn'), null, 'another app is unaffected');

    dispose();
    eq(hostApiHandlerFor(ENGINE, 'runTurn'), null, 'the disposer removes it');
    ok(!hasHostApi(ENGINE), 'and the app is no longer host-served');
    eq(hostApiMethods(ENGINE), [], 'no methods left');
}

// ── 2. 🔴 A STALE DISPOSER MUST NOT KILL THE LIVE HANDLER ──────────────────
// The remount / StrictMode order: register A, register B (same method), then
// A's cleanup runs. B must survive — it is the one the app is using.
{
    __resetHostApisForTests();
    const a = async (): Promise<unknown> => 'a';
    const b = async (): Promise<unknown> => 'b';

    const disposeA = registerHostApi(ENGINE, 'runTurn', a);
    const disposeB = registerHostApi(ENGINE, 'runTurn', b);
    eq(hostApiHandlerFor(ENGINE, 'runTurn'), b, 'the later registration wins');

    disposeA();
    eq(
        hostApiHandlerFor(ENGINE, 'runTurn'),
        b,
        '🔴 the STALE disposer must be a no-op — otherwise a remount (or StrictMode) ' +
            'unregisters the live engine and every .aip runTurn hangs with no frame to fall ' +
            'back to.',
    );

    disposeB();
    eq(hostApiHandlerFor(ENGINE, 'runTurn'), null, 'the live disposer still works');
}

// ── 3. registerHostApis registers a set and disposes as one ────────────────
{
    __resetHostApisForTests();
    const methods = {
        runTurn: noop,
        status: noop,
        cancel: noop,
        answer: noop,
        buildSystemPrompt: noop,
        shouldCompact: noop,
        compact: noop,
    };
    const dispose = registerHostApis(ENGINE, methods);
    eq(
        hostApiMethods(ENGINE),
        ['answer', 'buildSystemPrompt', 'cancel', 'compact', 'runTurn', 'shouldCompact', 'status'],
        'all seven engine methods are host-served',
    );
    dispose();
    eq(hostApiMethods(ENGINE), [], 'one disposer clears the whole set');
    ok(!hasHostApi(ENGINE), 'and the app drops out entirely');
}

// A partial re-registration must not be clobbered by the group disposer of an
// earlier registration — same stale-disposer rule, at set granularity.
{
    __resetHostApisForTests();
    const older = async (): Promise<unknown> => 'older';
    const newer = async (): Promise<unknown> => 'newer';
    const disposeOld = registerHostApis(ENGINE, { runTurn: older, status: older });
    registerHostApi(ENGINE, 'runTurn', newer);
    disposeOld();
    eq(hostApiHandlerFor(ENGINE, 'runTurn'), newer, 'the re-registered method survives');
    eq(hostApiHandlerFor(ENGINE, 'status'), null, 'the untouched one is disposed');
}

// ── 4. The handler receives the caller context ─────────────────────────────
// `callerAppId` is what an engine handler needs to scope a hidden conversation
// per calling app; `timeoutMs` lets a long method bound its own waits.
{
    __resetHostApisForTests();
    let seen: unknown = null;
    let seenArgs: unknown = null;
    registerHostApi(ENGINE, 'runTurn', async (args, ctx) => {
        seenArgs = args;
        seen = ctx;
        return 'ok';
    });
    const handler = hostApiHandlerFor(ENGINE, 'runTurn');
    ok(handler, 'handler present');
    const result = await handler!({ conversationId: 'c1' }, { callerAppId: 'com.x.y', timeoutMs: 1800000 });
    eq(result, 'ok', 'the handler result is returned verbatim');
    eq(seenArgs, { conversationId: 'c1' }, "the caller's args reach the handler unchanged");
    eq(seen, { callerAppId: 'com.x.y', timeoutMs: 1800000 }, 'the call context reaches the handler');
    __resetHostApisForTests();
}

// ── 5. A throwing handler propagates (the caller gets an error, not a hang) ─
{
    __resetHostApisForTests();
    registerHostApi(ENGINE, 'runTurn', async () => {
        throw new Error('boom');
    });
    let message = '';
    try {
        await hostApiHandlerFor(ENGINE, 'runTurn')!({}, {});
    } catch (err) {
        message = (err as Error).message;
    }
    eq(message, 'boom', 'the handler error surfaces to the caller');
    __resetHostApisForTests();
}

console.log(`hostApiHandlers: ${n} assertions passed.`);
