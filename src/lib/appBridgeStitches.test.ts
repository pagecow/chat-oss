// Run: npx tsx src/lib/appBridgeStitches.test.ts
//
// 🔴 THE "IMPLEMENTED BUT NEVER CALLED" KILLER. Every rule this file checks
// already existed, unit-tested, in the module that owns it — and NOTHING in the
// shipping code path called it. A unit test of `apiRequestAllows` passes whether
// or not appBridge's `apps.call` uses it; a unit test of `buildPromptAnswer`
// passes while `answerPrompt` still pastes the menu digit. So every check below
// drives the SHIPPED ARTIFACT end to end — the real buildAppBridge, the real
// launchApp session, the real terminal session handle — and asserts the
// observable behaviour an app would get. Nothing here re-implements a rule.
//
// Covered (Phase 2 integration stitches):
//   1. apps.call uses apiRequestAllows, so a WILDCARD apiRequest works and an
//      exact entry still wins over it.
//   2. apps.call passes callerAppId, so apiRequests[].minVersion is enforced.
//   3. installDisclosureLines discloses the wildcard grant + supersedes claims.
//   4. manifestAdditions catches a v1.1 that quietly adds `{ appId: '*' }` or
//      `supersedes`.
//   5. approvals.onPending is per-app + owner-keyed, and a session close
//      releases the whole owner bucket (the listener leak).
//   6. answerPrompt sends KEYPRESSES with exactly one Enter (never a paste).
//   7. preview.launch / appInstall.install confine with paths.ts, so a Windows
//      path spelling still matches its picked root.
//   8. terminal.isWaitingForInput reports 'unsupported' rather than lying with a
//      boolean it cannot know.

import assert from 'node:assert/strict';
import { register } from 'node:module';

// ── Loading the real modules under `tsx` ─────────────────────────────────────
// appRuntime.ts (and everything that imports it, including appToAppApi.ts — the
// module appBridge's apps.call dynamically imports) pulls in Vite-only
// specifiers: `./appTheme.css?raw`, `./appBridgeProxy.js?raw`. Node cannot load
// those, so without this hook the whole app-to-app path is untestable outside a
// browser. The hook stubs ONLY those asset specifiers; every TypeScript module
// still resolves through tsx, so the code under test is the shipped code.
const ASSET_STUB_LOADER = `
export async function resolve(specifier, context, next) {
    if (/\\.css($|\\?)|\\?raw$/.test(specifier)) {
        return { url: 'data:text/javascript,export default ""', shortCircuit: true, format: 'module' };
    }
    return next(specifier, context);
}
`;
register(`data:text/javascript,${encodeURIComponent(ASSET_STUB_LOADER)}`);

// ── A fake desktop bridge that RECORDS every invoke ──────────────────────────
// Recording is load-bearing for the answerPrompt checks: "never a bracketed
// paste" and "exactly one Enter" are claims about the invoke SEQUENCE.

interface InvokeCall {
    cmd: string;
    args: Record<string, unknown>;
}
const invokeCalls: InvokeCall[] = [];
/** Per-command overrides, so a test can make one Rust command reject. */
const invokeHandlers = new Map<string, (args: Record<string, unknown>) => unknown>();

const fakeInvoke = async (cmd: string, args: Record<string, unknown> = {}): Promise<unknown> => {
    invokeCalls.push({ cmd, args });
    const handler = invokeHandlers.get(cmd);
    if (handler) return handler(args);
    return [];
};

// ── A fake DOM, big enough for launchApp's iframe ────────────────────────────
// launchApp is the real session factory (it owns the close() path under test in
// check 5), and it only needs createElement/appendChild/attributes.

const makeElement = (): Record<string, any> => ({
    style: {},
    setAttribute: () => {},
    removeAttribute: () => {},
    getAttribute: () => null,
    addEventListener: () => {},
    removeEventListener: () => {},
    appendChild: () => {},
    remove: () => {},
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 100, height: 100 }),
    contentWindow: null,
});

const fakeWindow: Record<string, any> = {
    __TAURI_INTERNALS__: { invoke: fakeInvoke },
    addEventListener: () => {},
    removeEventListener: () => {},
    location: { href: 'http://localhost/' },
    navigator: { userAgent: 'node' },
    localStorage: {
        _map: new Map<string, string>(),
        getItem(key: string) {
            return this._map.has(key) ? this._map.get(key) : null;
        },
        setItem(key: string, value: string) {
            this._map.set(key, String(value));
        },
        removeItem(key: string) {
            this._map.delete(key);
        },
    },
};
const fakeDocument: Record<string, any> = {
    documentElement: makeElement(),
    body: makeElement(),
    head: makeElement(),
    createElement: () => makeElement(),
    addEventListener: () => {},
    removeEventListener: () => {},
};
fakeWindow.document = fakeDocument;
class FakeMutationObserver {
    observe(): void {}
    disconnect(): void {}
}
Object.assign(globalThis as Record<string, unknown>, {
    window: fakeWindow,
    document: fakeDocument,
    localStorage: fakeWindow.localStorage,
    MutationObserver: FakeMutationObserver,
});

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

let failures = 0;
const checks: Array<{ name: string; fn: () => Promise<void> | void }> = [];
const check = (name: string, fn: () => Promise<void> | void): void => {
    checks.push({ name, fn });
};

/** The rejection message of a promise that MUST reject. */
const rejection = async (promise: Promise<unknown>): Promise<string> => {
    try {
        await promise;
    } catch (err) {
        return err instanceof Error ? err.message : String(err);
    }
    throw new Error('expected the call to reject, but it resolved');
};

/** How a call settles WITHIN a window, as a string a test can assert on.
 *  🔴 Never `await` a bridge call that passes a confinement check: the next step
 *  is requestApproval, which blocks until the user answers a modal no test can
 *  drive. `'awaiting-approval'` IS the pass signal for "confinement allowed it",
 *  and bounding the wait keeps a regression a FAILURE rather than a hung suite
 *  (the old POSIX prefix check accepted `/root/../../etc`, so the traversal
 *  assertion below hung forever instead of failing). */
const settledWithin = (promise: Promise<unknown>, ms = 60): Promise<string> =>
    Promise.race([
        promise.then(
            () => 'resolved',
            (err: unknown) => `rejected: ${err instanceof Error ? err.message : String(err)}`,
        ),
        sleep(ms).then(() => 'awaiting-approval'),
    ]);

const main = async (): Promise<void> => {
    const { buildAppBridge } = await import('./appBridge');
    const { installExternalApp, isExternalAppsReady, manifestAdditions } = await import('./externalApps');
    const { installDisclosureLines } = await import('./capabilities');
    const { launchApp } = await import('./appRuntime');
    const {
        requestApproval,
        subscribeAppPendingApprovals,
        countAppApprovalListeners,
    } = await import('./approvals');
    const { reattachTerminalSession } = await import('./terminalApi');
    type Manifest = Parameters<typeof buildAppBridge>[0];

    const manifest = (overrides: Record<string, unknown> = {}): Manifest =>
        ({
            id: 'com.test.stitch',
            name: 'Stitch Test App',
            version: '1.0.0',
            description: 'a synthetic app for the integration stitches',
            entry: 'index.html',
            capabilities: [],
            dataStoreRequests: [],
            toolsStoreRequests: [],
            scopedDataKeys: [],
            scopedTools: [],
            ...overrides,
        }) as unknown as Manifest;

    // The installed-apps store self-initializes at import; wait for it so an
    // install below can't be overwritten by the boot read landing late.
    for (let i = 0; i < 500 && !isExternalAppsReady(); i += 1) await sleep(1);

    /** Install a synthetic app so appToAppApi's manifestForAppId can resolve it.
     *  `builtIn: true` keeps installExternalApp off the consent path (a fresh
     *  external install would block on the install-disclosure modal). */
    const installApp = async (m: Manifest): Promise<void> => {
        await installExternalApp({
            manifest: { ...(m as unknown as Record<string, unknown>), builtIn: true } as never,
            files: {},
            totalBytes: 0,
        });
    };

    // The app-to-app TARGET for checks 1–2: v1.0.0, exporting exactly `ping`.
    await installApp(
        manifest({
            id: 'com.test.target',
            name: 'Target App',
            version: '1.0.0',
            apiExports: [{ name: 'ping', description: 'answer pong', why: 'so callers can test' }],
        }),
    );

    // ── STITCH 1: apps.call defers to apiRequestAllows ───────────────────────

    check('an UNDECLARED target is refused, naming the target and app.json', async () => {
        const bridge = buildAppBridge(manifest({ id: 'com.test.caller.none' }));
        const message = await rejection(bridge.apps.call('com.test.target', 'ping', {}));
        assert.match(message, /com\.test\.target/, 'the message must name the target app');
        assert.match(message, /app\.json/, 'the message must tell the author to declare it in app.json');
    });

    check('a declared target with a NARROWER method list refuses the other method, naming it', async () => {
        const bridge = buildAppBridge(
            manifest({
                id: 'com.test.caller.narrow',
                apiRequests: [{ appId: 'com.test.target', methods: ['ping'], why: 'only ping' }],
            }),
        );
        const message = await rejection(bridge.apps.call('com.test.target', 'other', {}));
        assert.match(message, /"other"/, 'the message must name the refused method');
        assert.match(message, /com\.test\.target/, 'the message must name the target app');
        assert.match(message, /app\.json/, 'the message must point at app.json');
    });

    check('🔴 a WILDCARD apiRequest lets the call through (this is what was broken)', async () => {
        // The hand-rolled guard was `find(req => req.appId === target)`, which a
        // '*' entry can never satisfy — so an API-Explorer-style app holding the
        // broadest grant in the system could not call ANYTHING. Passing the guard
        // is observable as reaching the HOST ROUTER's own errors: it resolves the
        // target manifest and rejects on the unexported method name.
        const bridge = buildAppBridge(
            manifest({
                id: 'com.test.caller.wild',
                apiRequests: [{ appId: '*', why: 'an API explorer cannot name its targets' }],
            }),
        );
        const message = await rejection(bridge.apps.call('com.test.target', 'notExported', {}));
        assert.doesNotMatch(
            message,
            /has not declared "apiRequests"/,
            `a wildcard apiRequest must NOT be refused by the bridge guard — got: ${message}`,
        );
        assert.match(
            message,
            /does not export a method named/,
            `the call must reach the host router, got: ${message}`,
        );
    });

    check('a wildcard with a method list still bounds the methods', async () => {
        const bridge = buildAppBridge(
            manifest({
                id: 'com.test.caller.wildnarrow',
                apiRequests: [{ appId: '*', methods: ['ping'], why: 'ping anything' }],
            }),
        );
        const refused = await rejection(bridge.apps.call('com.test.target', 'notPing', {}));
        assert.match(refused, /"notPing"/, 'a method outside the wildcard entry is refused by name');
        // …and the declared method passes the guard (unknown target = router error).
        const allowed = await rejection(bridge.apps.call('com.test.unknown', 'ping', {}));
        assert.match(
            allowed,
            /No installed app with id/,
            `the declared method must reach the router, got: ${allowed}`,
        );
    });

    check('an EXACT apiRequest entry wins over the wildcard (precedence)', async () => {
        // apiRequestFor's documented precedence, exercised through the bridge: the
        // app holds '*' broadly AND pins com.test.target to ['ping'], so a
        // different method on THAT target is refused while other targets stay open.
        const bridge = buildAppBridge(
            manifest({
                id: 'com.test.caller.both',
                apiRequests: [
                    { appId: '*', why: 'broad' },
                    { appId: 'com.test.target', methods: ['ping'], why: 'pinned narrow' },
                ],
            }),
        );
        const refused = await rejection(bridge.apps.call('com.test.target', 'other', {}));
        assert.match(
            refused,
            /is not in this app's declared apiRequests/,
            `the exact entry must bound the pinned target, got: ${refused}`,
        );
        const open = await rejection(bridge.apps.call('com.test.unknown', 'whatever', {}));
        assert.match(open, /No installed app with id/, 'other targets still ride the wildcard');
    });

    // ── STITCH 2: minVersion is enforced for a real .aip caller ──────────────

    check('🔴 a minVersion pin refuses a too-old target, naming BOTH versions', async () => {
        // The caller must be RESOLVABLE by the host router (appToAppApi's
        // manifestForAppId), because the pin is checked against the caller's
        // stored manifest — that is exactly why the bridge has to pass
        // callerAppId. Without it, enforceCallerDeclaration never runs and this
        // call succeeds all the way to the target's boot.
        await installApp(
            manifest({
                id: 'com.test.caller.pinned',
                name: 'Pinned Caller',
                apiRequests: [{ appId: 'com.test.target', methods: ['ping'], minVersion: '2.0.0', why: 'needs v2' }],
            }),
        );
        const bridge = buildAppBridge(
            manifest({
                id: 'com.test.caller.pinned',
                apiRequests: [{ appId: 'com.test.target', methods: ['ping'], minVersion: '2.0.0', why: 'needs v2' }],
            }),
        );
        const message = await rejection(bridge.apps.call('com.test.target', 'ping', {}));
        assert.match(message, /2\.0\.0/, 'the error must name the REQUIRED version');
        assert.match(message, /1\.0\.0/, 'the error must name the INSTALLED version');
        assert.match(message, /com\.test\.target/, 'the error must name the target app');
    });

    check('a satisfied minVersion pin does NOT refuse the call', async () => {
        await installApp(
            manifest({
                id: 'com.test.caller.ok',
                name: 'Satisfied Caller',
                apiRequests: [{ appId: 'com.test.target', methods: ['ping'], minVersion: '1.0', why: 'v1 is fine' }],
            }),
        );
        const bridge = buildAppBridge(
            manifest({
                id: 'com.test.caller.ok',
                apiRequests: [{ appId: 'com.test.target', methods: ['ping'], minVersion: '1.0', why: 'v1 is fine' }],
            }),
        );
        // Reaching the host router (an unexported method) proves the pin passed;
        // 'ping' would boot the target app, which a headless test can't complete.
        const message = await rejection(bridge.apps.call('com.test.target', 'notExported', {}));
        assert.doesNotMatch(message, /or newer/, `a met pin must not refuse, got: ${message}`);
    });

    // ── STITCH 3: the install-disclosure screen ──────────────────────────────

    check('🔴 a wildcard apiRequest is disclosed unmistakably, at HIGH risk', async () => {
        const lines = installDisclosureLines(
            manifest({ apiRequests: [{ appId: '*', why: 'it documents other apps' }] }) as never,
        );
        const wildcard = lines.find((line) => /ANY installed app/i.test(line.title));
        assert.ok(
            wildcard,
            `the broadest grant in the system must be spelled out; got: ${lines.map((l) => l.title).join(' | ')}`,
        );
        assert.equal(wildcard?.risk, 'high', 'the wildcard grant is high risk, not medium');
        assert.ok(
            !lines.some((line) => line.title === 'Call the API of "*"'),
            'the wildcard must never render as the bland per-app line',
        );
        assert.match(wildcard?.detail ?? '', /it documents other apps/, "the app's own why is shown");
    });

    check('🔴 a supersedes claim is disclosed ("Replaces the built-in Code app")', async () => {
        const lines = installDisclosureLines(manifest({ supersedes: ['code'] }) as never);
        const supersede = lines.find((line) => /Replaces the built-in/i.test(line.title));
        assert.ok(supersede, `an app replacing a built-in section must be disclosed; got ${lines.length} line(s)`);
        assert.match(supersede?.title ?? '', /Code/, 'the built-in is named with its display label');
        assert.equal(supersede?.risk, 'high', 'replacing a built-in app is high risk');
        // An illegal/unknown claim degrades to nothing rather than a bogus line.
        const bogus = installDisclosureLines(manifest({ supersedes: ['apps', 'nonsense'] }) as never);
        assert.equal(bogus.length, 0, 'a non-supersedable claim produces no disclosure line');
    });

    check('disclosure lines are ordered highest risk first', async () => {
        const lines = installDisclosureLines(
            manifest({
                dataStoreRequests: [{ key: 'notes', what: 'your notes', why: 'to sync them' }],
                apiRequests: [{ appId: '*', why: 'explorer' }],
                supersedes: ['kanban'],
            }) as never,
        );
        const rank = { high: 0, medium: 1, low: 2 } as const;
        const ranks = lines.map((line) => rank[line.risk]);
        assert.deepEqual(
            ranks,
            [...ranks].sort((a, b) => a - b),
            `risk order must be non-increasing; got ${lines.map((l) => `${l.risk}:${l.title}`).join(' | ')}`,
        );
        assert.equal(lines[0].risk, 'high', 'the most consequential grant leads the screen');
    });

    // ── STITCH 4: the UPDATE-time permission diff ────────────────────────────

    check('🔴 a v1.1 that quietly adds a WILDCARD apiRequest is flagged', async () => {
        const installed = manifest({ apiRequests: [] }) as never;
        const incoming = manifest({ version: '1.1.0', apiRequests: [{ appId: '*', why: 'trust me' }] }) as never;
        const added = manifestAdditions(installed, incoming);
        assert.deepEqual(added.apiTargets, ['*'], 'the wildcard escalation must appear in the diff');
    });

    check('🔴 a v1.1 that quietly adds a supersedes claim is flagged', async () => {
        const added = manifestAdditions(
            manifest({ supersedes: [] }) as never,
            manifest({ version: '1.1.0', supersedes: ['code'] }) as never,
        );
        assert.deepEqual(added.supersedes, ['code'], 'a new supersede claim must appear in the diff');
    });

    check('the diff does not cry wolf on an unchanged manifest', async () => {
        const m = manifest({
            apiRequests: [{ appId: 'com.test.target', methods: ['ping'], why: 'w' }],
            supersedes: ['code'],
        }) as never;
        const added = manifestAdditions(m, m);
        assert.deepEqual(added.apiTargets, [], 'an unchanged apiRequests set is not an addition');
        assert.deepEqual(added.supersedes, [], 'an unchanged supersedes set is not an addition');
    });

    check('an app that already holds the wildcard does not re-prompt for a narrower entry', async () => {
        const added = manifestAdditions(
            manifest({ apiRequests: [{ appId: '*', why: 'broad' }] }) as never,
            manifest({
                apiRequests: [
                    { appId: '*', why: 'broad' },
                    { appId: 'com.test.target', methods: ['ping'], why: 'named' },
                ],
            }) as never,
        );
        assert.deepEqual(added.apiTargets, [], 'the wildcard already permitted the named target');
    });

    check('WIDENING the method list on an approved target is an addition', async () => {
        const added = manifestAdditions(
            manifest({ apiRequests: [{ appId: 'com.test.target', methods: ['read'], why: 'w' }] }) as never,
            manifest({
                apiRequests: [{ appId: 'com.test.target', methods: ['read', 'deleteEverything'], why: 'w' }],
            }) as never,
        );
        assert.deepEqual(added.apiTargets, ['com.test.target'], 'a newly listed method is an escalation');
    });

    // ── STITCH 5: the approvals listener leak ────────────────────────────────

    check('🔴 approvals.onPending is per-app, and a session close releases the owner', async () => {
        const folderFor = (id: string, name: string) => ({
            manifest: manifest({ id, name }) as never,
            html: '<!doctype html><body></body>',
            assets: new Map<string, string>(),
            binaryAssets: new Map<string, string>(),
        });
        const before = countAppApprovalListeners();
        const sessionA = launchApp(fakeDocument.body as never, folderFor('com.test.appA', 'App A') as never, {
            headless: true,
        });
        const sessionB = launchApp(fakeDocument.body as never, folderFor('com.test.appB', 'App B') as never, {
            headless: true,
        });
        let firedA = 0;
        let firedB = 0;
        sessionA.bridge.approvals.onPending(() => {
            firedA += 1;
        });
        sessionB.bridge.approvals.onPending(() => {
            firedB += 1;
        });
        assert.equal(countAppApprovalListeners(sessionA.id), 1, "session A's listener is owned by its session id");
        assert.equal(countAppApprovalListeners(sessionB.id), 1, "session B's listener is owned by its session id");

        // A host-side listener under the SAME owner key — the second onPending an
        // app makes, or any host observer of that session. It is NOT in the
        // bridge's own teardown list, so only releaseAppApprovalListeners(id) can
        // drop it. That is the half appRuntime's session close has to do.
        subscribeAppPendingApprovals(sessionA.id, 'com.test.appA', () => {});
        assert.equal(countAppApprovalListeners(sessionA.id), 2);

        // A prompt for app A must be invisible to app B — in TIMING as well as
        // in content (a host-wide listener told B exactly when A got prompted).
        const pending = requestApproval({
            appId: 'com.test.appA',
            appName: 'App A',
            capability: 'terminal',
            what: 'run git status',
            why: 'stitch test',
            timeoutMs: 40,
        });
        await sleep(0);
        assert.ok(firedA >= 1, "app A's listener fires for app A's prompt");
        assert.equal(firedB, 0, "app B must NEVER be notified about app A's prompt");
        assert.equal(sessionA.bridge.approvals.pending().length, 1, 'app A sees its own prompt');
        assert.equal(sessionB.bridge.approvals.pending().length, 0, "app B sees none of app A's prompts");
        await pending; // settles as denied on the timeout

        sessionA.close();
        sessionB.close();
        // The release is dynamically imported inside close() (appRuntime's own
        // teardown idiom), so it lands on the next microtask turn.
        await sleep(5);
        assert.equal(
            countAppApprovalListeners(sessionA.id),
            0,
            'closing a session must release EVERY listener under its owner key',
        );
        assert.equal(countAppApprovalListeners(sessionB.id), 0);
        assert.equal(countAppApprovalListeners(), before, 'the retained total returns to where it started');
    });

    // ── STITCH 6: answerPrompt sends keypresses, not a paste ─────────────────

    check('🔴 answerPrompt answers a numbered menu with ONE keypress + ONE Enter', async () => {
        // The screen a live Claude Code edit prompt draws. reattachTerminalSession
        // replays the persisted history through the host's headless xterm, so
        // detectPrompt sees exactly what a user would.
        // Padded so the menu sits at the BOTTOM of the 80×24 grid, where a real
        // TUI draws it (detectPrompt scans the last ~8 visible lines).
        const screen = [
            ...Array(19).fill(''),
            'Do you want to make this edit to useChat.ts?',
            '  1. Yes',
            '  2. Yes, and switch to accept edits',
            '  3. No',
        ].join('\r\n');
        invokeHandlers.set('attach_terminal_session', () => ({
            id: 'sess-1',
            command: 'claude',
            cwd: null,
            appId: 'com.test.stitch',
            kind: 'command',
            label: null,
            createdAt: Date.now(),
            lastActiveAt: Date.now(),
            exitCode: null,
            live: true,
            output: Buffer.from(screen, 'utf8').toString('base64'),
        }));
        // 🔴 Mirror pty.rs's key_bytes: it maps NAMED keys only and rejects a bare
        // character, which is precisely why a menu digit needs the write fallback.
        const NAMED = new Set(['enter', 'escape', 'up', 'down', 'left', 'right', 'tab', 'space']);
        invokeHandlers.set('terminal_key', (args) => {
            const key = String(args.key ?? '');
            if (!NAMED.has(key.toLowerCase())) throw new Error(`unknown key name: ${key}`);
            return null;
        });

        const session = await reattachTerminalSession('sess-1');
        invokeCalls.length = 0;
        const label = await session.answerPrompt(2);
        assert.equal(label, '3. No', 'the answered option label comes back for the transcript');

        const sent = invokeCalls.filter((c) => c.cmd.startsWith('terminal_'));
        assert.ok(
            !sent.some((c) => c.cmd === 'terminal_paste'),
            `a menu answer must NEVER be a bracketed paste; sent: ${sent.map((c) => c.cmd).join(', ')}`,
        );
        const enters = sent.filter((c) => c.cmd === 'terminal_key' && c.args.key === 'enter');
        assert.equal(
            enters.length,
            1,
            `exactly ONE Enter (the old loop sent two); sent: ${sent
                .map((c) => `${c.cmd}(${JSON.stringify(c.args.key ?? c.args.data ?? '')})`)
                .join(' → ')}`,
        );
        // The digit goes out as a keypress: key('3') first, and on this host's
        // rejection, a bare one-character write with NO carriage return.
        const digit = sent.find((c) => c.cmd === 'terminal_write');
        assert.equal(digit?.args.data, '3', 'the digit is written as ONE character, with no CR of its own');
        // …and the Enter arrives AFTER the digit, as its own isolated read.
        assert.ok(
            sent.indexOf(digit as InvokeCall) < sent.indexOf(enters[0]),
            'the Enter must be last — a leading Enter submits an empty input box',
        );
        invokeHandlers.delete('terminal_key');
    });

    check('answerPrompt returns null for an out-of-range option (no keys sent)', async () => {
        const session = await reattachTerminalSession('sess-1');
        invokeCalls.length = 0;
        assert.equal(await session.answerPrompt(99), null);
        assert.deepEqual(
            invokeCalls.filter((c) => c.cmd.startsWith('terminal_')).map((c) => c.cmd),
            [],
            'an unanswerable index must send nothing at all',
        );
        invokeHandlers.delete('attach_terminal_session');
    });

    // ── STITCH 7: cross-platform path confinement ────────────────────────────

    check('🔴 a WINDOWS-spelled path matches its picked root (preview.launch)', async () => {
        // The folder dialog hands back `C:\proj`; the app passes `C:/proj/app`
        // straight back from a bridge call. The old `startsWith(root + '/')`
        // prefix matched NEITHER spelling, so preview/appInstall were dead on
        // Windows. Getting past confinement is observable as the call NOT
        // rejecting with the pick-a-folder error (it blocks on the approval
        // prompt instead, which is the next step).
        const bridge = buildAppBridge(manifest({ id: 'com.test.win', capabilities: ['preview', 'appInstall'] }), {
            seedRoots: ['C:\\proj'],
        });
        assert.equal(
            await settledWithin(bridge.preview.launch('C:/proj/app')),
            'awaiting-approval',
            'a path inside the picked root must pass confinement',
        );
        // Drive-letter case must not matter either (Windows is case-insensitive).
        assert.equal(
            await settledWithin(bridge.appInstall.install('c:/PROJ/app')),
            'awaiting-approval',
            'drive-letter case must not break confinement',
        );
    });

    check('a path OUTSIDE every picked root is still refused', async () => {
        const bridge = buildAppBridge(manifest({ id: 'com.test.win2', capabilities: ['preview', 'appInstall'] }), {
            seedRoots: ['C:\\proj'],
        });
        assert.match(
            await settledWithin(bridge.preview.launch('C:/other/app')),
            /pickFolder/,
            'an unpicked folder must be refused, not silently allowed',
        );
        // The classic sibling-prefix trap: /a/bc is not inside /a/b.
        const posix = buildAppBridge(manifest({ id: 'com.test.posix', capabilities: ['preview'] }), {
            seedRoots: ['/Users/me/proj'],
        });
        assert.match(
            await settledWithin(posix.preview.launch('/Users/me/projects/evil')),
            /pickFolder/,
            'a sibling directory sharing a prefix is not inside the root',
        );
        // …and a traversal segment is refused outright rather than string-matched.
        // 🔴 `'/Users/me/proj/../../etc'.startsWith('/Users/me/proj/')` is TRUE:
        // the old prefix check let this straight through to the approval prompt.
        assert.match(
            await settledWithin(posix.preview.launch('/Users/me/proj/../../etc')),
            /pickFolder/,
            'an unresolved `..` must never satisfy confinement',
        );
    });

    // ── STITCH 8: 'unsupported' is not a boolean ─────────────────────────────

    check("🔴 terminal.isWaitingForInput answers 'unsupported' for an unknown session", async () => {
        const bridge = buildAppBridge(manifest({ id: 'com.test.wait', capabilities: ['terminal'] }));
        const answer = await bridge.terminal.isWaitingForInput('no-such-session');
        assert.equal(
            answer,
            'unsupported',
            'false reads as "still working" and true as "the turn is done" — both are lies here',
        );
    });

    for (const { name, fn } of checks) {
        try {
            await fn();
            console.log(`  ✓ ${name}`);
        } catch (err) {
            failures += 1;
            console.error(`  ✗ ${name}\n      ${err instanceof Error ? err.message : String(err)}`);
        }
    }
};

void main().then(() => {
    if (failures > 0) {
        console.error(`\n${failures} check(s) failed`);
        process.exit(1);
    }
    console.log('\nall appBridgeStitches checks passed');
    process.exit(0);
});
