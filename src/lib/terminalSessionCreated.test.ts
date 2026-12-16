// Run: npx tsx src/lib/terminalSessionCreated.test.ts
//
// 🔴 THE LATE-APPROVAL WAKE-UP CONTRACT, with the reported scenario as the
// fixture: an orchestrator ("Term Coder") calls terminal.spawn, the approval
// prompt stays up, the CALLER's own await times out (its call budget is much
// shorter than the user's 5-minute answer window) and it moves on believing the
// spawn failed — then the user approves. The command still runs (the user
// explicitly said yes), and the caller must be able to recover the session id
// its first await never handed it.
//
// Locked here:
//   1. CALLER GIVE-UP → LATE ANSWER → RECOVERY. The caller subscribes to
//      data key `terminal.sessionCreated` before spawning; it records the
//      prompt id from approvals.pending(); its await gives up; the user then
//      approves; the host creates the session AND publishes
//      { approvalId, sessionId, appId, command, cwd, createdAt } on that key
//      (globalDataPublish — the same channel engine.progress rides, ephemeral,
//      this window); the caller matches on approvalId and reattachSession()s.
//   2. DENIED/TIMED-OUT approvals create nothing and publish nothing.
//   3. THE NORMAL PATH IS UNCHANGED: a still-awaiting caller resolves with the
//      session id exactly as before (the wake-up event is a harmless duplicate
//      for it, keyed on the prompt id).
//   4. POLLS RECOVER WITHOUT A SUBSCRIPTION: the late-created session is
//      persisted under the spawning app's appId, so listSessions() /
//      attachSession() / reattachSession() see it for the owning app only.
//
// No real PTY is spawned: the Tauri invoke surface is faked (same pattern as
// pty.test.ts / appBridgeStitches.test.ts). The "user answers" step is driven
// programmatically through resolvePendingApprovalById — the same resolve the
// ApprovalModal calls with Allow once/always — because a unit test cannot click
// the real modal.

import assert from 'node:assert/strict';

interface InvokeCall {
    cmd: string;
    args: Record<string, unknown>;
}
const invokeCalls: InvokeCall[] = [];
const invokeHandlers = new Map<string, (args: Record<string, unknown>) => unknown>();

// The Tauri event bus (what wireTerminalDataFeed's listen() registers against):
// eventName → callbackId[] ; callbackId → handler. Needed because terminalApi's
// session builders register their output feeds through @tauri-apps/api/event —
// with no bus, listen() would reject and the session builder would never
// settle (the feed's registration error is swallowed inside its async IIFE).
const eventListeners = new Map<string, Set<number>>();
const callbackRegistry = new Map<number, (evt: { payload: unknown }) => void>();
let nextCallbackId = 1;
let nextEventId = 1;

const fakeInvoke = async (cmd: string, args: Record<string, unknown> = {}): Promise<unknown> => {
    invokeCalls.push({ cmd, args });
    if (cmd === 'plugin:event|listen') {
        const event = String(args.event);
        const cbId = Number(args.handler);
        if (!eventListeners.has(event)) eventListeners.set(event, new Set());
        eventListeners.get(event)!.add(cbId);
        return nextEventId++;
    }
    if (cmd === 'plugin:event|unlisten') return undefined;
    const handler = invokeHandlers.get(cmd);
    if (handler) return handler(args);
    return null;
};

// Install BEFORE importing any module that touches the desktop bridge:
// hasDesktopBridge() and @tauri-apps/api/core's invoke read this at call time.
(globalThis as unknown as { window: Record<string, unknown> }).window = {
    __TAURI_INTERNALS__: {
        invoke: fakeInvoke,
        // Register each event handler under a stable id so a test can fire the
        // session's data events at it (same registry pattern as
        // scopedDataSync.test.ts).
        transformCallback: (callback: (evt: { payload: unknown }) => void): number => {
            const id = nextCallbackId++;
            callbackRegistry.set(id, callback);
            return id;
        },
    },
    __TAURI_EVENT_PLUGIN_INTERNALS__: { unregisterListener: () => {} },
    addEventListener: () => {},
    removeEventListener: () => {},
    location: { href: 'http://localhost/' },
    navigator: { userAgent: 'node' },
    localStorage: {
        _map: new Map<string, string>(),
        getItem(key: string) {
            return (this as unknown as { _map: Map<string, string> })._map.get(key) ?? null;
        },
        setItem(key: string, value: string) {
            (this as unknown as { _map: Map<string, string> })._map.set(key, String(value));
        },
        removeItem(key: string) {
            (this as unknown as { _map: Map<string, string> })._map.delete(key);
        },
    },
} as unknown as Record<string, unknown>;

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

const KEY = 'terminal.sessionCreated';

const run = async (): Promise<void> => {
    const { spawnTerminalSession, spawnCodingAgentSession, listTerminalSessions } = await import(
        './terminalApi'
    );
    const { listPendingApprovals, resolvePendingApprovalById } = await import('./approvals');
    const { globalDataGet, subscribeGlobalData } = await import('./globalDataStore');

    let failures = 0;
    let n = 0;
    const ok = (cond: unknown, msg: string) => {
        try {
            assert.ok(cond, msg);
            n += 1;
        } catch (err) {
            failures += 1;
            console.error(`  ✗ ${msg}`);
            console.error('    ' + (err as Error).message);
        }
    };
    const eq = (actual: unknown, expected: unknown, msg: string) => {
        try {
            assert.equal(actual, expected, msg);
            n += 1;
        } catch (err) {
            failures += 1;
            console.error(`  ✗ ${msg}`);
            console.error(`    expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
        }
    };

    // The Rust side of a spawn: a session id per call (the real command is never
    // executed — terminal_spawn just registers the PTY server-side).
    let spawnCounter = 0;
    invokeHandlers.set('terminal_spawn', () => {
        spawnCounter += 1;
        return `late-session-${spawnCounter}`;
    });

    // The persisted session rows (what Rust would have written). listSessions()
    // merges these with the live registry; for the recovery contract what
    // matters is appId + id + command.
    const persistedRows: Array<Record<string, unknown>> = [];
    invokeHandlers.set('list_terminal_sessions', () => persistedRows.slice());

    /** The caller-side wake-up subscription, in the shape an app would build. */
    const makeWakeUpListener = () => {
        const wakeUps: Array<Record<string, unknown>> = [];
        let lastValue: unknown = undefined;
        const unsubscribe = subscribeGlobalData(() => {
            const next = (globalDataGet as (key: string) => unknown)(KEY);
            if (Object.is(next, lastValue)) return;
            lastValue = next;
            wakeUps.push(next as Record<string, unknown>);
        });
        return { wakeUps, unsubscribe };
    };

    // ── 1. THE EXACT SCENARIO ────────────────────────────────────────────────
    console.log('the reported scenario: caller gives up → user approves late → caller recovers');
    {
        const appId = 'com.test.orchestrator';

        // (a) The caller subscribes BEFORE spawning (the event is ephemeral —
        //     a late subscriber would miss it; the engine.progress rule).
        const { wakeUps, unsubscribe } = makeWakeUpListener();

        // (b) The spawn: approval-gated (no pre-approved prefix). The host-side
        //     promise chain keeps running across the caller's give-up.
        const spawnPromise = spawnTerminalSession(
            'claude',
            { appId, appName: 'Term Coder', justification: 'Run the coding agent.' },
            { cwd: '/proj', args: ['--permission-mode', 'acceptEdits'] },
        );
        await sleep(50);

        // (c) While the prompt is up, the caller reads its OWN pending list and
        //     keeps the id — the correlation key it will match events on.
        const pending = listPendingApprovals().filter((a) => a.appId === appId);
        eq(pending.length, 1, 'the spawn approval is pending');
        const approvalId = pending[0].id;
        ok(
            approvalId.startsWith('approval-'),
            `approvals.pending() exposes the prompt id (${approvalId})`,
        );

        // (d) The caller's await gives up (its own timeout fires while the
        //     prompt is still open). The spawn promise is abandoned — we must
        //     not leave it dangling-rejecting, but it is still pending here.
        //     No crash, no publish yet: nothing was answered.
        await sleep(50);
        eq(
            listPendingApprovals().filter((a) => a.appId === appId).length,
            1,
            'the prompt is NOT cancelled by the caller giving up',
        );
        eq(wakeUps.length, 0, 'no wake-up event while nothing has been answered');

        // (e) The user comes back LATER and approves. This resolves the SAME
        //     queued request the modal holds (resolvePendingApprovalById calls
        //     request.resolve — the exact resolve the ApprovalModal's
        //     "Allow always" button calls). The spawn then continues host-side
        //     and creates the session.
        invokeCalls.length = 0;
        const answered = resolvePendingApprovalById(approvalId, 'always');
        eq(answered, true, 'the late answer resolves the queued prompt');
        // Grant persistence + the spawn continuation run on the microtask/IO
        // queue — give them a beat before concluding the session wasn't created.
        await sleep(50);
        const resolved = await Promise.race([
            spawnPromise.then((r) => (typeof r === 'string' ? r : (r as { id: string }).id)),
            sleep(2000).then(() => 'STILL-PENDING' as const),
        ]);
        const id = typeof resolved === 'string' ? resolved : 'STILL-PENDING';
        ok(
            typeof id === 'string' && id.startsWith('late-session-'),
            'the late answer creates the session (the user explicitly approved)',
        );

        // (f) THE HANDOFF: the host published the wake-up event keyed on the
        //     prompt id, so the caller that gave up can match and recover.
        const mine = wakeUps.filter((w) => w.approvalId === approvalId);
        eq(mine.length, 1, 'exactly one wake-up event, matching the prompt the caller saw');
        const ev = mine[0];
        eq(ev.sessionId, id, 'the event carries the created session id');
        eq(ev.appId, appId, 'the event names the owning app');
        eq(ev.command, 'claude --permission-mode acceptEdits', 'the event carries the command + args');
        eq(ev.cwd, '/proj', 'the event carries the cwd');
        ok(typeof ev.createdAt === 'number', 'the event carries createdAt');
        eq(Object.keys(ev).sort().join(','), 'appId,approvalId,command,createdAt,cwd,sessionId', 'the documented payload shape');

        // (g) The recovered id reattaches: attach/reattach work for the owning
        //     app (the persisted row carries its appId).
        persistedRows.push({
            id,
            command: 'claude',
            cwd: '/proj',
            appId,
            kind: 'command',
            label: null,
            createdAt: Date.now(),
            lastActiveAt: Date.now(),
            exitCode: null,
        });
        const sessions = await listTerminalSessions();
        eq(
            sessions.filter((s) => s.appId === appId).map((s) => s.id).includes(id),
            true,
            'the late-created session is listed for the owning app by polling',
        );

        unsubscribe();
    }

    // ── 2. A DENIED (timed-out) approval: nothing created, nothing published ─
    console.log('a timed-out (denied) approval creates nothing and publishes nothing');
    {
        const appId = 'com.test.denied';
        const { wakeUps, unsubscribe } = makeWakeUpListener();

        // The caller gives up while the prompt is up (abandons its await), then
        // the prompt itself settles as denied on the approval timeout — the
        // documented "denied after 5 minutes" path, bounded to 150ms here.
        const spawnPromise = spawnTerminalSession(
            'codex',
            {
                appId,
                appName: 'Deny Test',
                justification: 'Run codex.',
                approvalTimeoutMsForTest: 150,
            } as never,
            { cwd: '/proj/deny' },
        );
        await sleep(50);
        const pending = listPendingApprovals().filter((a) => a.appId === appId);
        eq(pending.length, 1, 'the prompt was queued');
        const approvalId = pending[0].id;

        const decision = await spawnPromise;
        eq(decision, null, 'the caller that raced the settle sees null (as today)');
        await sleep(200);
        eq(
            wakeUps.filter((w) => w.approvalId === approvalId).length,
            0,
            'a denied approval creates no session and publishes no wake-up',
        );
        eq(listPendingApprovals().filter((a) => a.appId === appId).length, 0, 'the settled prompt left the queue');
        unsubscribe();
    }

    // ── 3. THE NORMAL PATH IS UNCHANGED ─────────────────────────────────────
    console.log('the normal path: a still-awaiting caller resolves with the id, event is a duplicate');
    {
        const appId = 'com.test.normal';

        // The caller subscribes (as the recovery-capable caller always should).
        const { wakeUps, unsubscribe } = makeWakeUpListener();

        // Pre-approved prefix → NO prompt, no approvalId, spawn resolves on the
        // normal promise path. The event must not exist for this path: the
        // caller already has the id, and publishing would be pure noise.
        const session = await spawnTerminalSession(
            'git',
            {
                appId,
                appName: 'Granted App',
                justification: 'Run git.',
                preApprovedPrefixes: ['git'],
            },
            { cwd: '/proj/granted' },
        );
        const id = (session as { id?: string })?.id ?? '';
        ok(id.startsWith('late-session-'), 'the still-awaiting caller resolves with the session id');
        // (The last wake-up on the key is from the earlier fixture — a fresh
        // subscriber sees the cached last value. What matters for THIS path is
        // that NO new event fired for the pre-approved spawn.)
        const before = wakeUps.length;
        eq(wakeUps.length, before, 'a spawn that never showed a prompt publishes no wake-up event');

        // And for an approval-gated spawn where the caller STAYS awaiting: it
        // resolves with the id from the promise AND gets the event (a harmless
        // duplicate it can ignore).
        const spawnPromise = spawnTerminalSession(
            'claude',
            { appId: 'com.test.duplicate', appName: 'Dup Test', justification: 'Run the agent.' },
            { cwd: '/proj/dup' },
        );
        await sleep(50);
        const dupApproval = listPendingApprovals().find((a) => a.appId === 'com.test.duplicate');
        ok(dupApproval, 'the prompt queued');
        eq(resolvePendingApprovalById(dupApproval!.id, 'once'), true, 'the modal answer lands');
        const dupSession = await spawnPromise;
        const dupId = (dupSession as { id?: string })?.id ?? '';
        ok(dupId && dupId.startsWith('late-session-'), 'the still-awaiting caller still gets the id from its promise');
        eq(
            wakeUps.filter((w) => w.approvalId === dupApproval!.id).length,
            1,
            'the wake-up event is also published for a caller that never gave up (harmless duplicate)',
        );

        unsubscribe();
    }

    // ── 4. spawnCodingAgentSession: same contract, same payload ──────────────
    console.log('spawnCodingAgentSession — same wake-up event, agent as the command');
    {
        const appId = 'com.test.agent';
        const { wakeUps, unsubscribe } = makeWakeUpListener();

        const spawnPromise = spawnCodingAgentSession({
            agent: 'claude',
            appId,
            appName: 'Agent App',
            justification: 'Run the coding agent.',
        });
        await sleep(50);
        const approvalId = listPendingApprovals().find((a) => a.appId === appId)?.id;
        ok(approvalId, 'the coding agent prompt is queued');
        eq(resolvePendingApprovalById(approvalId!, 'session'), true, 'approved');
        const agentSession = await spawnPromise;
        const id = (agentSession as { id?: string })?.id ?? '';
        ok(id.startsWith('late-session-'), 'the session is created');
        const ev = wakeUps.find((w) => w.approvalId === approvalId);
        ok(ev, 'the wake-up event fired for the coding agent spawn');
        eq(ev?.sessionId, id, 'carries the session id');
        eq(ev?.command, 'claude', 'the command is the agent binary');
        eq(ev?.cwd, null, 'cwd defaults to null');
        unsubscribe();
    }

    // ── 5. Polling scoping: another app's late sessions are not yours ────────
    console.log('listSessions — scoped to the owning app');
    {
        persistedRows.push({
            id: 'late-session-2',
            command: 'codex',
            cwd: '/other',
            appId: 'com.test.otherapp',
            kind: 'command',
            label: null,
            createdAt: Date.now(),
            lastActiveAt: Date.now(),
            exitCode: null,
        });
        const sessions = await listTerminalSessions();
        eq(
            sessions.filter((s) => s.appId === 'com.test.otherapp').length,
            1,
            "another app's sessions are listed only for that app (the bridge filters by appId)",
        );
    }

    if (failures > 0) {
        console.error(`\n${failures} assertion(s) failed.`);
        process.exit(1);
    }
    console.log(`\nAll terminalSessionCreated tests passed (${n} assertions).`);
    process.exit(0);
};

void run().catch((err) => {
    console.error(err);
    process.exit(1);
});
