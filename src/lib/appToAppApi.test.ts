// Run: npx tsx src/lib/appToAppApi.test.ts
//
// 🔴 THIS TEST LOADS THE REAL src/lib/appToAppApi.ts AND src/lib/appRegistry.ts.
// It must never re-implement the logic it checks. Both modules are welded to the
// browser (appRuntime mounts iframes, externalApps talks to SQLite), so the
// harness below COMPILES THE SHIPPED SOURCE with esbuild — the same esbuild that
// `npx tsx` uses — marking only the collaborators external, and runs the bundle
// in a `vm` context with stubbed collaborators. Everything under test is the
// real shipped code; only launchApp / the record store / the tools store are
// fakes. src/lib/appBridgeProxy.test.ts is the reference for why this matters:
// a test that re-implements its subject ships green while the subject is broken.
//
// What it locks:
//   FIX 1 — the headless idle timer must never dispose a session with a call in
//           flight (a >5-min runTurn, a call that starts while an older timer is
//           counting down, and the human-in-the-loop case where the short
//           `answer` call settles mid-runTurn), while still disposing an
//           genuinely idle session.
//   FIX 2 — apiRequests `minVersion` is ENFORCED at call time, with an error
//           naming both versions.
//   FIX 3 — the `"*"` (any app) apiRequests wildcard is honoured host-side.
//   FIX 4 — listAppApis discovery covers built-in services + installed apps.
//   FIX 5 — supersede resolution: claimed, hidden, uninstalled, two claimants,
//           unknown built-in id.

import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import vm from 'node:vm';

const require_ = createRequire(join(process.cwd(), 'package.json'));
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const { buildSync } = require_('esbuild') as { buildSync: (opts: Record<string, any>) => { outputFiles: Array<{ text: string }> } };

let failures = 0;
const ok = (cond: unknown, msg: string): void => {
    try {
        assert.ok(cond, msg);
        console.log(`  ✓ ${msg}`);
    } catch (err) {
        failures += 1;
        console.error(`  ✗ ${msg}\n    ${(err as Error).message}`);
    }
};
const eq = (actual: unknown, expected: unknown, msg: string): void => {
    try {
        assert.equal(actual, expected, msg);
        console.log(`  ✓ ${msg}`);
    } catch (err) {
        failures += 1;
        console.error(`  ✗ ${msg}\n    ${(err as Error).message}`);
    }
};

/** Await a call promise, but never HANG the file: a call whose frame was
 *  disposed under it can never settle, and that is a failure to report — not a
 *  stalled test run that hides every later check. */
const awaitCall = async (promise: Promise<unknown>, msg: string): Promise<unknown> => {
    const stalled = Symbol('stalled');
    const result = await Promise.race([
        promise.then(
            (value) => value,
            (err) => err as Error,
        ),
        new Promise((resolve) => setTimeout(() => resolve(stalled), 2000)),
    ]);
    if (result === stalled) {
        failures += 1;
        console.error(`  \u2717 ${msg}\n    the call never settled within 2s (its session was disposed?)`);
        return undefined;
    }
    return result;
};

// ── The virtual clock ────────────────────────────────────────────────────────
// 🔴 HYBRID on purpose. The module under test uses setTimeout for two very
// different things: SHORT polls (50ms, waiting for an app to register its
// handlers) that the code needs to actually progress, and LONG lifecycle timers
// (the 5-minute idle timeout, the 30s/30min call timeouts) that a test cannot
// afford to wait for. So anything under a second runs on the real event loop,
// and anything longer is virtual — fired only by advance(), in due order.

interface FakeClock {
    setTimeout: (fn: () => void, ms?: number) => unknown;
    clearTimeout: (id: unknown) => void;
    /** Advance the virtual clock by `ms`, firing due timers in due order and
     *  draining microtasks + real timers between them. */
    advance: (ms: number) => Promise<void>;
}

const REAL_TIMER_CUTOFF_MS = 1000;

/** Let the real event loop turn (microtasks + the 50ms handler poll). */
const breathe = (ms = 30): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

const makeClock = (): FakeClock => {
    let now = 0;
    let seq = 0;
    const virtual = new Map<number, { due: number; fn: () => void }>();
    return {
        setTimeout: (fn, ms = 0) => {
            if (ms < REAL_TIMER_CUTOFF_MS) return setTimeout(fn, ms);
            const id = (seq += 1);
            virtual.set(id, { due: now + ms, fn });
            return { __virtual: id };
        },
        clearTimeout: (id) => {
            if (id && typeof id === 'object' && '__virtual' in (id as Record<string, unknown>)) {
                virtual.delete((id as { __virtual: number }).__virtual);
                return;
            }
            if (id !== undefined && id !== null) clearTimeout(id as ReturnType<typeof setTimeout>);
        },
        advance: async (ms) => {
            const target = now + ms;
            for (;;) {
                const due = [...virtual.entries()]
                    .filter(([, timer]) => timer.due <= target)
                    .sort((a, b) => a[1].due - b[1].due)[0];
                if (!due) break;
                virtual.delete(due[0]);
                now = due[1].due;
                due[1].fn();
                await breathe(5);
            }
            now = target;
        },
    };
};

// ── The loader ───────────────────────────────────────────────────────────────

interface Loaded {
    // The module's exports — deliberately loose: this is the shipped surface
    // reached through a vm realm, so it cannot carry the source's types.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    exports: any;
    clock: FakeClock;
}

/** Compile a shipped module with esbuild (collaborators left as require()
 *  calls) and run it in a vm realm whose `require` serves the stubs. */
const load = (entry: string, stubs: Record<string, unknown>, globals: Record<string, unknown> = {}): Loaded => {
    const built = buildSync({
        entryPoints: [join(process.cwd(), entry)],
        bundle: true,
        write: false,
        format: 'cjs',
        platform: 'node',
        target: 'node18',
        external: Object.keys(stubs),
        // Turn `await import('./x')` into a require() shim so the stubs cover
        // the lazy imports too (a vm realm has no module loader).
        supported: { 'dynamic-import': false },
        logLevel: 'silent',
    });
    const clock = makeClock();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const ctx: Record<string, any> = {
        console,
        setTimeout: clock.setTimeout,
        clearTimeout: clock.clearTimeout,
        setInterval,
        clearInterval,
        require: (id: string) => {
            if (id in stubs) return stubs[id];
            throw new Error(`the test did not stub "${id}" (imported by ${entry})`);
        },
        module: { exports: {} },
        ...globals,
    };
    ctx.exports = ctx.module.exports;
    ctx.globalThis = ctx;
    vm.runInContext(built.outputFiles[0].text, vm.createContext(ctx), { filename: entry });
    return { exports: ctx.module.exports, clock };
};

// ── FIX 1–4: the app-to-app runtime ──────────────────────────────────────────

interface FakeSession {
    id: string;
    closed: boolean;
    posted: Array<{ callId: string; method: string; args: unknown }>;
    manifest: { id: string };
    iframe: { contentWindow: { postMessage: (msg: Record<string, unknown>) => void } };
    close: () => void;
}

const ENGINE_ID = 'com.chatoss.engine';

const engineManifest = (version = '1.0.0'): Record<string, unknown> => ({
    id: ENGINE_ID,
    name: 'Agent Engine',
    version,
    description: 'The platform agent engine.',
    entry: 'index.html',
    builtIn: true,
    capabilities: [],
    apiExports: [
        { name: 'runTurn', description: 'Run an agent turn.', params: { type: 'object' }, why: 'Apps reuse the engine.' },
        { name: 'answer', description: 'Answer an interactive request.', why: 'Human-in-the-loop replies.' },
    ],
    apiRequests: [],
    dataStoreRequests: [],
    toolsStoreRequests: [],
    scopedDataKeys: [],
    scopedTools: [],
});

/** A runtime under test, with the collaborators the tests drive. */
const loadRuntime = (opts?: { engineVersion?: string; callerManifest?: Record<string, unknown> }) => {
    const launched: FakeSession[] = [];
    let sessionSeq = 0;
    const callerRecord = opts?.callerManifest
        ? { id: String(opts.callerManifest.id), manifest: opts.callerManifest, installedAt: 1, iconDataUrl: 'data:,caller' }
        : null;
    const appRuntime = {
        launchApp: (): FakeSession => {
            sessionSeq += 1;
            const session: FakeSession = {
                id: `sess-${sessionSeq}`,
                closed: false,
                posted: [],
                manifest: { id: ENGINE_ID },
                iframe: {
                    contentWindow: {
                        postMessage: (msg: Record<string, unknown>) => {
                            const call = msg.apiCall as { callId: string; method: string; args: unknown };
                            session.posted.push(call);
                        },
                    },
                },
                close: () => {
                    session.closed = true;
                },
            };
            launched.push(session);
            return session;
        },
    };
    const externalApps = {
        getExternalApp: (id: string) => (callerRecord && callerRecord.id === id ? callerRecord : undefined),
        appFolderFor: () => ({ manifest: engineManifest(), html: '', assets: new Map(), binaryAssets: new Map() }),
        externalApps: () => (callerRecord ? [callerRecord] : []),
    };
    const manifest = engineManifest(opts?.engineVersion);
    const appRegistry = {
        BUILT_IN_SERVICES: [
            {
                id: ENGINE_ID,
                name: 'Agent Engine',
                description: 'The platform agent engine.',
                version: opts?.engineVersion ?? '1.0.0',
                manifest: async () => manifest,
                folder: async () => ({ manifest, html: '', assets: new Map(), binaryAssets: new Map() }),
            },
        ],
        builtInServiceFor: (id: string) => (id === ENGINE_ID ? appRegistry.BUILT_IN_SERVICES[0] : undefined),
        APP_DESCRIPTORS: [],
        manifestForDescriptor: () => manifest,
    };
    const globalToolsStore = {
        registerTool: async () => undefined,
        registerToolExecutor: () => undefined,
        unregisterTool: () => undefined,
    };
    // 🔴 The host-served API seam (lib/hostApiHandlers.ts), stubbed so a test can
    // decide which methods the HOST serves. The registry itself is unit-tested in
    // hostApiHandlers.test.ts; what matters HERE is where the real router
    // consults it relative to the manifest + declaration gates.
    const hostCalls: { method: string; args: unknown; ctx: unknown }[] = [];
    const hostServed = new Map<string, (args: unknown, ctx: unknown) => Promise<unknown>>();
    const hostApiHandlers = {
        hostApiHandlerFor: (id: string, method: string) =>
            id === ENGINE_ID ? (hostServed.get(method) ?? null) : null,
        hasHostApi: (id: string) => id === ENGINE_ID && hostServed.size > 0,
    };
    const serveFromHost = (method: string, result: unknown = 'host-result'): void => {
        hostServed.set(method, async (args, ctx) => {
            hostCalls.push({ method, args, ctx });
            return result;
        });
    };
    const loaded = load(
        'src/lib/appToAppApi.ts',
        {
            './appRuntime': appRuntime,
            './externalApps': externalApps,
            './appRegistry': appRegistry,
            './globalToolsStore': globalToolsStore,
            './hostApiHandlers': hostApiHandlers,
        },
        { document: { body: {} } },
    );
    return { ...loaded, launched, hostCalls, serveFromHost };
};

/** Start a call and play the target app's part: register the handler the way an
 *  app's app.js does at load, so the host's handler wait can proceed. */
const startCall = async (
    runtime: ReturnType<typeof loadRuntime>,
    method: string,
    opts?: Record<string, unknown>,
): Promise<{ promise: Promise<unknown>; session: FakeSession; callId: string }> => {
    const promise = runtime.exports.callAppApi(ENGINE_ID, method, {}, opts) as Promise<unknown>;
    // Swallow nothing — the caller asserts on it — but keep an unhandled
    // rejection from killing the process before then.
    promise.catch(() => undefined);
    await breathe(80);
    for (const session of runtime.launched) {
        runtime.exports.registerApiHandler(session.id, 'runTurn', () => undefined);
        runtime.exports.registerApiHandler(session.id, 'answer', () => undefined);
    }
    await breathe(80);
    const session = runtime.launched[runtime.launched.length - 1];
    const call = session?.posted[session.posted.length - 1];
    return { promise, session, callId: call?.callId ?? '' };
};

const LONG = 30 * 60_000; // what a runTurn caller passes
const IDLE = 5 * 60_000;

console.log('FIX 1 — the headless idle timer vs. in-flight calls');
{
    // A runTurn that outlives the idle timeout must keep its frame.
    const runtime = loadRuntime();
    const { promise, session, callId } = await startCall(runtime, 'runTurn', { timeoutMs: LONG });
    ok(session, 'the host booted a headless session for the closed service');
    ok(callId, 'the call was dispatched to the frame');
    await runtime.clock.advance(IDLE + 60_000);
    eq(session.closed, false, 'a session with a call in flight is NEVER disposed by the idle timer');
    runtime.exports.resolveApiCall(session.id, callId, { done: true });
    const result = (await awaitCall(promise, 'the long call still resolves through the surviving frame')) as { done: boolean } | undefined;
    eq(result?.done, true, 'the long call still resolves through the surviving frame');
}
{
    // 🔴 The confirmed shipping bug: an EARLIER call armed the countdown, and
    // nothing disarmed it when the next call arrived — so the timer fired in the
    // middle of the new run.
    const runtime = loadRuntime();
    const first = await startCall(runtime, 'runTurn', { timeoutMs: LONG });
    runtime.exports.resolveApiCall(first.session.id, first.callId, 'ok');
    await awaitCall(first.promise, 'the first call settles');
    await runtime.clock.advance(IDLE - 10_000); // 4m50s of idling: timer is armed
    const second = await startCall(runtime, 'runTurn', { timeoutMs: LONG });
    eq(second.session.id, first.session.id, 'the second call reuses the same headless session');
    await runtime.clock.advance(60_000); // the old countdown would fire in here
    eq(second.session.closed, false, 'a new call DISARMS the countdown armed by the previous one');
    runtime.exports.resolveApiCall(second.session.id, second.callId, 'ok');
    eq(await awaitCall(second.promise, 'the second call survives'), 'ok', 'the second call survives');
}
{
    // The human-in-the-loop case: `answer` is a second concurrent call on the
    // same session. Its completion must not arm a timer that kills the runTurn.
    const runtime = loadRuntime();
    const turn = await startCall(runtime, 'runTurn', { timeoutMs: LONG });
    const answer = await startCall(runtime, 'answer', { timeoutMs: LONG });
    eq(answer.session.id, turn.session.id, 'the answer call lands on the same session');
    runtime.exports.resolveApiCall(answer.session.id, answer.callId, true);
    await awaitCall(answer.promise, 'the answer call settles');
    await runtime.clock.advance(IDLE + 60_000);
    eq(turn.session.closed, false, 'a concurrent call settling does not dispose a session with another call in flight');
    runtime.exports.resolveApiCall(turn.session.id, turn.callId, 'ok');
    eq(await awaitCall(turn.promise, 'the human-in-the-loop turn completes'), 'ok', 'the human-in-the-loop turn completes');
}
{
    // …and the timeout must still WORK — a fix that never disposes is also a bug.
    const runtime = loadRuntime();
    const { promise, session, callId } = await startCall(runtime, 'runTurn', { timeoutMs: LONG });
    runtime.exports.resolveApiCall(session.id, callId, 'ok');
    await awaitCall(promise, 'the call settles before the idle window');
    await runtime.clock.advance(IDLE + 1);
    eq(session.closed, true, 'a genuinely idle headless session is still disposed after 5 minutes');
}

console.log('FIX 2 — apiRequests minVersion is enforced at call time');
{
    const caller = {
        id: 'com.example.caller',
        name: 'Caller',
        version: '1.0.0',
        description: 'x',
        entry: 'index.html',
        capabilities: [],
        apiRequests: [{ appId: ENGINE_ID, methods: ['runTurn'], minVersion: '2.0', why: 'Needs the v2 engine.' }],
        dataStoreRequests: [],
        toolsStoreRequests: [],
        scopedDataKeys: [],
        scopedTools: [],
    };
    const runtime = loadRuntime({ engineVersion: '1.0.0', callerManifest: caller });
    let message = '';
    try {
        await runtime.exports.callAppApi(ENGINE_ID, 'runTurn', {}, { callerAppId: caller.id, timeoutMs: LONG });
    } catch (err) {
        message = (err as Error).message;
    }
    ok(message.includes('v2.0'), `the refusal names the REQUIRED version: ${message}`);
    ok(message.includes('v1.0.0'), `the refusal names the INSTALLED version: ${message}`);
    eq(runtime.launched.length, 0, 'a version-pinned refusal never boots the target');

    // The same pin against a new enough target goes through.
    const okRuntime = loadRuntime({ engineVersion: '2.1.0', callerManifest: caller });
    const call = await startCall(okRuntime, 'runTurn', { callerAppId: caller.id, timeoutMs: LONG });
    ok(call.callId, 'a target at or above the pin is called normally');
    okRuntime.exports.resolveApiCall(call.session.id, call.callId, 'ok');
    eq(await awaitCall(call.promise, 'the pinned call resolves'), 'ok', 'the pinned call resolves');
}

console.log('FIX 3 — the "*" apiRequests wildcard, enforced host-side');
{
    const base = {
        name: 'Explorer',
        version: '1.0.0',
        description: 'x',
        entry: 'index.html',
        capabilities: [],
        dataStoreRequests: [],
        toolsStoreRequests: [],
        scopedDataKeys: [],
        scopedTools: [],
    };
    const wildcard = { ...base, id: 'com.example.explorer', apiRequests: [{ appId: '*', methods: ['*'], why: 'Documents every app API.' }] };
    const runtime = loadRuntime({ callerManifest: wildcard });
    const call = await startCall(runtime, 'runTurn', { callerAppId: wildcard.id, timeoutMs: LONG });
    ok(call.callId, 'a "*" declaration lets the app call an app it never named');
    runtime.exports.resolveApiCall(call.session.id, call.callId, 'ok');
    eq(await awaitCall(call.promise, 'the wildcard call resolves'), 'ok', 'the wildcard call resolves');

    const undeclared = { ...base, id: 'com.example.nodecl', apiRequests: [] };
    const denied = loadRuntime({ callerManifest: undeclared });
    let message = '';
    try {
        await denied.exports.callAppApi(ENGINE_ID, 'runTurn', {}, { callerAppId: undeclared.id, timeoutMs: LONG });
    } catch (err) {
        message = (err as Error).message;
    }
    ok(message.includes('apiRequests'), `an undeclared caller is refused host-side: ${message}`);
    eq(denied.launched.length, 0, 'a refused call never boots the target');
}

console.log('FIX 4 — listAppApis discovery');
{
    const installed = {
        id: 'com.example.notes',
        name: 'Notes',
        version: '2.3.0',
        description: 'x',
        entry: 'index.html',
        capabilities: [],
        apiExports: [{ name: 'listNotes', description: 'List notes.', params: { type: 'object' }, why: 'Sharing notes.' }],
        apiRequests: [{ appId: '*', methods: [], why: 'Explores APIs.' }],
        dataStoreRequests: [],
        toolsStoreRequests: [],
        scopedDataKeys: [],
        scopedTools: [],
    };
    const runtime = loadRuntime({ callerManifest: installed });
    const listing = (await runtime.exports.listAppApis()) as Array<Record<string, any>>;
    const engine = listing.find((entry) => entry.appId === ENGINE_ID);
    const notes = listing.find((entry) => entry.appId === installed.id);
    ok(engine, 'the built-in Agent Engine service is discoverable');
    eq(engine?.builtIn, true, 'the engine is reported as a built-in service');
    eq(engine?.running, false, 'no live session yet');
    eq(engine?.exports.length, 2, 'the engine\'s exported methods are listed');
    eq(engine?.exports[0].name, 'runTurn', 'exports carry their names');
    ok(engine?.exports[0].params, 'exports carry their declared params shape');
    ok(notes, 'an installed .aip app is discoverable');
    eq(notes?.builtIn, false, 'an installed app is not a built-in');
    eq(notes?.version, '2.3.0', 'the manifest version (== the API version) is reported');
    eq(notes?.icon, 'data:,caller', 'the app icon comes through for the explorer UI');
    eq(notes?.requests[0].appId, '*', 'apiRequests (wildcard included) are reported');

    // `running` must reflect a live session.
    const call = await startCall(runtime, 'runTurn', { timeoutMs: LONG });
    const live = (await runtime.exports.listAppApis()) as Array<Record<string, any>>;
    eq(live.find((entry) => entry.appId === ENGINE_ID)?.running, true, 'a booted service reports running: true');
    runtime.exports.resolveApiCall(call.session.id, call.callId, 'ok');
    await awaitCall(call.promise, 'the discovery probe call settles');
}

// ── FIX 5: supersede resolution (the real appRegistry) ───────────────────────

console.log('FIX 5 — supersede resolution');

interface FakeRecord {
    id: string;
    manifest: { id: string; name: string; supersedes?: string[] };
    installedAt: number;
}

const loadRegistry = (records: FakeRecord[]) => {
    const store = new Map<string, string>();
    const loaded = load(
        'src/lib/appRegistry.ts',
        {
            './externalApps': { externalApps: () => records },
            './singletonSync': { broadcastSingleton: () => undefined, onSingletonChanged: () => undefined },
            './engineService': {
                ENGINE_SERVICE_ID: ENGINE_ID,
                engineServiceManifest: async () => engineManifest(),
                engineServiceFolder: async () => ({}),
            },
            react: { useSyncExternalStore: (_s: unknown, snapshot: () => unknown) => snapshot() },
        },
        {
            localStorage: {
                getItem: (key: string) => store.get(key) ?? null,
                setItem: (key: string, value: string) => void store.set(key, value),
                removeItem: (key: string) => void store.delete(key),
            },
        },
    );
    return loaded;
};

const claim = (appId: string, modules: string[], installedAt: number, dockVisible = true) => ({
    appId,
    appName: appId,
    modules,
    installedAt,
    dockVisible,
});

{
    // The pure resolver — the whole rule, tested directly.
    const { exports: registry } = loadRegistry([]);
    const one = registry.resolveSupersedeState([claim('com.example.code', ['code'], 100)]);
    eq(one.length, 1, 'a visible claim supersedes its built-in');
    eq(one[0].module, 'code', 'the superseded module is named');
    eq(one[0].appId, 'com.example.code', 'the superseding app is named');
    eq(one[0].alsoClaimedBy.length, 0, 'no rival claimants');

    const hidden = registry.resolveSupersedeState([claim('com.example.code', ['code'], 100, false)]);
    eq(hidden.length, 0, 'a claim by a DOCK-HIDDEN app supersedes nothing (the escape hatch)');

    const rivals = registry.resolveSupersedeState([
        claim('com.b.code', ['code'], 500),
        claim('com.a.code', ['code'], 200),
    ]);
    eq(rivals.length, 1, 'two apps claiming one built-in resolve to exactly one winner');
    eq(rivals[0].appId, 'com.a.code', 'the EARLIEST-installed claim wins');
    eq(rivals[0].alsoClaimedBy.join(','), 'com.b.code', 'the loser is reported so the UI can warn');

    const tie = registry.resolveSupersedeState([claim('com.b.code', ['code'], 200), claim('com.a.code', ['code'], 200)]);
    eq(tie[0].appId, 'com.a.code', 'a same-timestamp tie breaks on app id (deterministic)');

    const many = registry.resolveSupersedeState([claim('com.example.suite', ['code', 'kanban'], 100)]);
    eq(many.length, 2, 'one app can supersede several built-ins');
}
{
    // End to end through the REAL registry mutation paths.
    const records: FakeRecord[] = [
        { id: 'com.example.code', manifest: { id: 'com.example.code', name: 'Code (aip)', supersedes: ['code'] }, installedAt: 100 },
    ];
    const { exports: registry } = loadRegistry(records);
    registry.registerExternalApp({ id: 'com.example.code', name: 'Code (aip)' });
    await breathe(20);
    eq(registry.isBuiltInSuperseded('code'), true, 'installing a superseding app supersedes the built-in');
    eq(registry.supersederOf('code')?.appId, 'com.example.code', 'supersederOf names the replacement');
    eq(registry.isBuiltInSuperseded('kanban'), false, 'unrelated built-ins are untouched');

    registry.setAppDockVisible('com.example.code', false);
    await breathe(20);
    eq(registry.isBuiltInSuperseded('code'), false, 'HIDING the .aip app restores the built-in (reversible)');

    registry.setAppDockVisible('com.example.code', true);
    await breathe(20);
    eq(registry.isBuiltInSuperseded('code'), true, 'showing it again supersedes once more');

    records.length = 0; // the store drops the record before the registry entry
    registry.unregisterExternalApp('com.example.code');
    await breathe(20);
    eq(registry.isBuiltInSuperseded('code'), false, 'UNINSTALLING the .aip app restores the built-in (reversible)');
    eq(registry.supersededBuiltIns().length, 0, 'nothing is superseded any more');
}
{
    // 🔴 A stored record with NO dock entry (a half-reconciled install) must not
    // hide the built-in — that would leave the user with neither app.
    const records: FakeRecord[] = [
        { id: 'com.example.code', manifest: { id: 'com.example.code', name: 'Code (aip)', supersedes: ['code'] }, installedAt: 100 },
    ];
    const { exports: registry } = loadRegistry(records);
    await registry.refreshSupersedes();
    eq(registry.isBuiltInSuperseded('code'), false, 'a record with no dock entry supersedes nothing');
}
{
    // An unknown / illegal built-in id in a stored record.
    const records: FakeRecord[] = [
        { id: 'com.example.weird', manifest: { id: 'com.example.weird', name: 'Weird', supersedes: ['nope', 'apps'] }, installedAt: 100 },
    ];
    const { exports: registry } = loadRegistry(records);
    registry.registerExternalApp({ id: 'com.example.weird', name: 'Weird' });
    await breathe(20);
    eq(registry.supersededBuiltIns().length, 0, 'an unknown built-in id supersedes nothing (and "apps" is never supersedable)');
}

console.log('HOST-SERVED METHODS — the engine seam, and that it is NOT a permission bypass');
{
    // 🔴 SHORT timeout on purpose for the direct host-served calls below. If the
    // seam is ever removed, the router falls through to bootHeadless and waits
    // for a frame handler that these cases never register — with `LONG` that is
    // a 30-MINUTE HANG, and a hang reads as "still running", not as a failure
    // (the self-test gate learned this the hard way: a hang is a FAIL, never a
    // wait-forever). A short budget turns that regression into a fast, legible
    // timeout error.
    const HOST_WAIT = 2_000;
    // 🔴 WHY THIS SECTION EXISTS. `com.chatoss.engine` is being moved off its
    // sandboxed iframe (a plain-JS reimplementation, 59 tools vs the real
    // engine's 79) onto a HOST handler backed by the real Code/Create engine.
    // The router consults `hostApiHandlerFor` to decide. Two things must hold,
    // and the second is a security property:
    //   (a) a host-served method must be served with NO frame boot at all, and
    //   (b) the host registry must be consulted AFTER the manifest check and
    //       AFTER enforceCallerDeclaration — otherwise registering a handler
    //       would silently grant an undeclared caller access to a method, or
    //       expose a method the manifest never exported.

    // (a) served from the host, no iframe.
    {
        const runtime = loadRuntime();
        runtime.serveFromHost('runTurn', 'from-the-host');
        // 🔴 Caught, not awaited bare: without the seam this call falls through to
        // the frame path and THROWS, which would abort the whole file and hide
        // every assertion below it (node's assert already aborts on first
        // failure — an uncaught throw here is the same trap, one level up).
        let result: unknown = null;
        let hostError = '';
        try {
            result = await runtime.exports.callAppApi(
                ENGINE_ID,
                'runTurn',
                { conversationId: 'c1' },
                { timeoutMs: HOST_WAIT },
            );
        } catch (err) {
            hostError = (err as Error).message;
        }
        eq(
            hostError,
            '',
            `a host-served call must not reach the frame path at all — got: ${hostError}`,
        );
        eq(result, 'from-the-host', 'a host-served method returns the host handler\'s result');
        eq(
            runtime.launched.length,
            0,
            '🔴 a host-served call must NEVER boot the service frame — booting it is the whole ' +
                'cost this migration removes (and would run the stale forked engine).',
        );
        eq(runtime.hostCalls.length, 1, 'the host handler ran exactly once');
        // 🔴 This file's `eq` is assert.equal — REFERENCE equality for objects —
        // so compare serialized, not by literal (a literal can never match).
        eq(
            JSON.stringify(runtime.hostCalls[0].args),
            JSON.stringify({ conversationId: 'c1' }),
            "the caller's args reach the host handler unchanged",
        );
    }

    // A method NOT host-served still goes to the frame — the seam is per method,
    // so the migration can move one method at a time.
    {
        const runtime = loadRuntime();
        runtime.serveFromHost('status', 'host-status');
        const call = await startCall(runtime, 'runTurn', { timeoutMs: LONG });
        ok(call.callId, 'a method with no host handler still boots + calls the frame');
        eq(runtime.hostCalls.length, 0, 'and the host handler was not consulted for it');
        runtime.exports.resolveApiCall(call.session.id, call.callId, 'frame-ok');
        eq(await awaitCall(call.promise, 'frame call resolves'), 'frame-ok', 'the frame result comes back');
    }

    // (b1) the manifest gate still fires FIRST: a host handler for a method the
    // service does not export must not make it callable.
    {
        const runtime = loadRuntime();
        runtime.serveFromHost('secretMethod', 'should-never-run');
        let message = '';
        try {
            await runtime.exports.callAppApi(ENGINE_ID, 'secretMethod', {}, { timeoutMs: HOST_WAIT });
        } catch (err) {
            message = (err as Error).message;
        }
        ok(
            message.includes('does not export a method named'),
            `🔴 an unexported method must be refused even when host-served, got: ${message}`,
        );
        eq(runtime.hostCalls.length, 0, 'and the host handler must not have run');
    }

    // (b2) the caller-declaration gate still fires FIRST: an undeclared caller
    // must be refused even for a host-served method.
    {
        const undeclared = {
            id: 'com.example.undeclared',
            name: 'Undeclared',
            version: '1.0.0',
            description: 'x',
            entry: 'index.html',
            capabilities: [],
            dataStoreRequests: [],
            toolsStoreRequests: [],
            scopedDataKeys: [],
            scopedTools: [],
            apiRequests: [],
        };
        const runtime = loadRuntime({ callerManifest: undeclared });
        runtime.serveFromHost('runTurn', 'should-never-run');
        let message = '';
        try {
            await runtime.exports.callAppApi(ENGINE_ID, 'runTurn', {}, { callerAppId: undeclared.id, timeoutMs: HOST_WAIT });
        } catch (err) {
            message = (err as Error).message;
        }
        ok(message.length > 0, `🔴 an undeclared caller must still be refused, got: "${message}"`);
        eq(
            runtime.hostCalls.length,
            0,
            '🔴 the host handler must NOT have run — if it did, registering a host handler would ' +
                'be a way to bypass the apiRequests declaration entirely.',
        );
    }

    // The host handler receives the caller id, which an engine handler needs to
    // scope its hidden conversation per calling app.
    {
        const caller = {
            id: 'com.example.declared',
            name: 'Declared',
            version: '1.0.0',
            description: 'x',
            entry: 'index.html',
            capabilities: [],
            dataStoreRequests: [],
            toolsStoreRequests: [],
            scopedDataKeys: [],
            scopedTools: [],
            apiRequests: [{ appId: ENGINE_ID, methods: ['runTurn'], why: 'Run the engine.' }],
        };
        const runtime = loadRuntime({ callerManifest: caller });
        runtime.serveFromHost('runTurn', 'ok');
        await runtime.exports.callAppApi(ENGINE_ID, 'runTurn', {}, { callerAppId: caller.id, timeoutMs: HOST_WAIT });
        eq(runtime.hostCalls.length, 1, 'a declared caller reaches the host handler');
        eq(
            (runtime.hostCalls[0].ctx as { callerAppId?: string }).callerAppId,
            caller.id,
            'and the handler is told WHICH app called it',
        );
    }
}

if (failures > 0) {
    console.error(`\n${failures} assertion(s) failed`);
    process.exit(1);
}
console.log('\nall appToAppApi + supersede checks passed');
