// Run: npx tsx src/lib/mcpCrossWindowSync.test.ts
//
// Regression test for the MCP cross-window sync bug (owner report, 2026-09-11):
// "I just added the Native Notify MCP in one window, but it is not visible or
// accessible in another window. I had to quit and reopen for the sync."
//
// ROOT CAUSE (both halves proven by the pre-fix repro, kept in the commit that
// lands this): mcp-connections.json is written through write_safe_data (a file
// in Application Support, NOT a SQLite content domain), and the MCP runtime
// did NEITHER of the two things every other synced store does —
//   (emit)  add/remove/setEnabled/reconnect persisted the file but broadcast
//           nothing (0 singleton-changed emits),
//   (recv)  no window listened for a change, so a second window's runtime kept
//           the connection set it loaded at launch until a full relaunch.
//
// THE FIX: the runtime now rides lib/singletonSync.ts's existing
// `singleton-changed` bus as store 'mcp' — persist() broadcasts AFTER the
// durable write settles, and every other window re-reads + reconciles its
// runtime (syncMcpFromDisk) so useMcpServers()/useMcpTools() update live.
//
// This test simulates two ChatOSS windows (separate JS worlds sharing one
// on-disk mcp-connections.json) exactly like src/lib/scopedDataSync.test.ts
// simulates two windows for the sibling bus: a fake Tauri internals layer backs
// write_safe_data/read_safe_data + the event plugin with an in-memory file and
// a local event bus, and the REAL mcpRuntime.ts + mcp.ts run on top of it.
// Window B is "main-2"; window A is any other label ("main").
//
// Scenarios:
//   1. A adds a server → B adopts it live, connects its OWN session, and its
//      subscribers are notified (the owner's exact bug, end to end).
//   2. A disables it → B closes its session and drops the tools (gauge reprices).
//   3. A re-enables it → B reconnects and the tools return.
//   4. A removes it → B drops the server entirely.
//   5. A stdio server added remotely is adopted + connected per window too.
//   6. An emit with B's OWN label is skipped (no self-reconcile).
//   7. B's own mutations broadcast (`singleton-changed {store:'mcp'}`) after the
//      durable write — the Connect sheet, gauge toggle and agent all mutate here.
//   8. A redundant broadcast does NOT churn a live session (no re-handshake).
//   9. Source pins: the emit + receive wiring exists in the real module files.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

let failures = 0;
const ok = (cond: unknown, msg: string): void => {
    try {
        assert.ok(cond, msg);
        console.log(`  ✓ ${msg}`);
    } catch (e) {
        failures += 1;
        console.error(`  ✗ ${msg}\n    ${(e as Error).message}`);
    }
};
const eq = (actual: unknown, expected: unknown, msg: string): void => {
    try {
        assert.equal(actual, expected, msg);
        console.log(`  ✓ ${msg}`);
    } catch (e) {
        failures += 1;
        console.error(`  ✗ ${msg}\n    expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
    }
};

// ── Fake Tauri internals: one shared "disk" + one event bus ──────────────────
// (The same harness shape as src/lib/scopedDataSync.test.ts.)

const safeData = new Map<string, string>();
const mcpMethods: string[] = []; // every JSON-RPC method the runtime sent
const stdioStarts: string[] = []; // every stdio server this window spawned
let stdioSessionSeq = 0;

const HTTP_TOOLS = [
    {
        name: 'send_push',
        description: 'Send a push notification to all devices.',
        inputSchema: { type: 'object', properties: { title: { type: 'string' } }, required: ['title'] },
    },
    {
        name: 'list_devices',
        description: 'List subscribed devices.',
        inputSchema: { type: 'object', properties: {} },
    },
];
const STDIO_TOOLS = [
    { name: 'ping', description: 'Ping the local server.', inputSchema: { type: 'object', properties: {} } },
];

const rpcResultFor = (method: string | undefined, serverName: string, tools: unknown[]): unknown =>
    method === 'initialize'
        ? { protocolVersion: '2025-06-18', capabilities: {}, serverInfo: { name: serverName, version: '1.0' } }
        : method === 'tools/list'
          ? { tools }
          : {};

const eventListeners = new Map<string, Set<number>>();
const callbackRegistry = new Map<number, (evt: { payload: unknown }) => void>();
let nextCallbackId = 1;
let nextEventId = 1;
const emitLog: Array<{ event: string; payload: unknown }> = [];

const mockInvoke = async (cmd: string, args: Record<string, unknown> = {}): Promise<unknown> => {
    switch (cmd) {
        case 'read_safe_data':
            return safeData.has(String(args.name)) ? safeData.get(String(args.name))! : null;
        case 'write_safe_data':
            safeData.set(String(args.name), String(args.content));
            return undefined;
        case 'mcp_http_request': {
            const body = JSON.parse(String(args.body)) as { id?: number; method?: string };
            mcpMethods.push(body.method ?? '');
            if (body.id === undefined) {
                return { status: 202, contentType: 'application/json', body: '', sessionId: null };
            }
            return {
                status: 200,
                contentType: 'application/json',
                body: JSON.stringify({
                    jsonrpc: '2.0',
                    id: body.id,
                    result: rpcResultFor(body.method, 'Native Notify', HTTP_TOOLS),
                }),
                sessionId: null,
            };
        }
        case 'mcp_stdio_start': {
            stdioStarts.push(String(args.command));
            stdioSessionSeq += 1;
            return `fake-stdio-${stdioSessionSeq}`;
        }
        case 'mcp_stdio_request': {
            const body = JSON.parse(String(args.payload)) as { id?: number; method?: string };
            mcpMethods.push(body.method ?? '');
            return JSON.stringify({
                jsonrpc: '2.0',
                id: body.id,
                result: rpcResultFor(body.method, 'Local Echo', STDIO_TOOLS),
            });
        }
        case 'mcp_stdio_notify':
            return undefined;
        case 'mcp_stdio_stop':
            return undefined;
        case 'plugin:event|listen': {
            const event = String(args.event);
            const cbId = Number(args.handler);
            if (!eventListeners.has(event)) eventListeners.set(event, new Set());
            eventListeners.get(event)!.add(cbId);
            return nextEventId++; // fake eventId
        }
        case 'plugin:event|emit': {
            const event = String(args.event);
            emitLog.push({ event, payload: args.payload });
            const cbs = eventListeners.get(event);
            if (cbs) for (const id of cbs) callbackRegistry.get(id)?.({ payload: args.payload });
            return undefined;
        }
        case 'plugin:event|unlisten':
            return undefined;
        case 'db_get_all':
            return [];
        case 'db_upsert':
        case 'db_delete':
            return undefined;
        default:
            return undefined;
    }
};

const mockTransformCallback = (callback: (evt: { payload: unknown }) => void): number => {
    const id = nextCallbackId++;
    callbackRegistry.set(id, callback);
    return id;
};

// Install the fake Tauri world BEFORE importing any module that reads it.
// This window is "main-2", a secondary shell window — its own broadcasts are
// skipped by the source-label check (as in the real app).
(globalThis as unknown as { window: Record<string, unknown> }).window = {
    __TAURI_INTERNALS__: {
        invoke: mockInvoke,
        transformCallback: mockTransformCallback,
        metadata: { currentWindow: { label: 'main-2' } },
    },
    __TAURI_EVENT_PLUGIN_INTERNALS__: { unregisterListener: () => {} },
};

// ── Helpers ──────────────────────────────────────────────────────────────────

const flush = (ms = 30): Promise<void> => new Promise((r) => setTimeout(r, ms));

const waitFor = async (cond: () => boolean, label: string, timeoutMs = 2500): Promise<void> => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        if (cond()) return;
        await flush(10);
    }
    throw new Error(`timed out waiting for: ${label}`);
};

/** Window A's durable write — the SAME write_safe_data path the real Connect app
 *  uses, plus the `singleton-changed` broadcast its persist() sends. */
const remoteWrite = async (
    emit: (event: string, payload: unknown) => Promise<void>,
    connections: unknown[],
    source = 'main',
): Promise<void> => {
    const { writeSafeData } = await import('./desktop');
    await writeSafeData('mcp-connections.json', JSON.stringify({ connections }, null, 2));
    await emit('singleton-changed', { store: 'mcp', source });
};

const readDiskConnections = (): Array<{ id: string; enabled?: boolean }> => {
    const raw = safeData.get('mcp-connections.json');
    if (!raw) return [];
    return (JSON.parse(raw) as { connections?: Array<{ id: string; enabled?: boolean }> }).connections ?? [];
};

// ── The test ──────────────────────────────────────────────────────────────────

const run = async (): Promise<void> => {
    // Import AFTER the fake window is installed: mcpRuntime registers its
    // onSingletonChanged listener at module load and needs hasDesktopBridge().
    const runtime = await import('./mcpRuntime');
    const { emit } = await import('@tauri-apps/api/event');

    // Wait for singletonSync.ensureListener()'s async dynamic import of the
    // event plugin to register the 'singleton-changed' listener.
    await waitFor(() => eventListeners.has('singleton-changed'), 'singleton-changed listener registered');

    let notified = 0;
    const unsubscribe = runtime.subscribeMcpRuntime(() => {
        notified += 1;
    });

    console.log('setup: window B (main-2) starts with no saved MCP connections');
    await runtime.initMcpRuntime();
    eq(runtime.getMcpServers().length, 0, 'window B starts with zero servers');
    eq(runtime.mcpToolDefinitions().length, 0, 'window B advertises no MCP tools');

    console.log("SCENARIO 1 (the owner's bug): window A adds Native Notify → window B must see it live");
    {
        const connection = {
            id: 'conn-native-notify',
            name: 'Native Notify',
            slug: 'native_notify',
            transport: { kind: 'http', url: 'https://mcp.nativenotify.com/mcp', headers: { Authorization: 'Bearer tok' } },
            enabled: true,
            featuredId: 'native-notify',
            createdAt: Date.now(),
        };
        notified = 0;
        await remoteWrite(emit, [connection]);
        await waitFor(
            () =>
                runtime.getMcpServers().some((s) => s.connection.id === connection.id && s.status === 'ready'),
            'window B adopts + connects the remotely added server',
        );
        const state = runtime.getMcpServers().find((s) => s.connection.id === connection.id)!;
        eq(state.connection.name, 'Native Notify', 'window B shows the added server');
        eq(state.status, 'ready', "window B opened its OWN session to the added server (no restart)");
        eq(state.tools.length, 2, "window B listed the server's tools");
        eq(runtime.mcpToolDefinitions().length, 2, "window B advertises the server's tools to its agents");
        ok(
            runtime.mcpToolDefinitions()[0].function.name === 'mcp_native_notify_send_push',
            'tool names are namespaced mcp_native_notify_* in the receiving window',
        );
        ok(notified > 0, 'useMcpServers()/useMcpTools() subscribers were notified (React re-renders live)');
        ok(mcpMethods.includes('initialize') && mcpMethods.includes('tools/list'), 'window B ran the real MCP handshake');
    }

    console.log('SCENARIO 2: window A disables the server → window B drops its session + tools');
    {
        await remoteWrite(emit, [
            {
                id: 'conn-native-notify',
                name: 'Native Notify',
                slug: 'native_notify',
                transport: { kind: 'http', url: 'https://mcp.nativenotify.com/mcp', headers: { Authorization: 'Bearer tok' } },
                enabled: false,
                featuredId: 'native-notify',
                createdAt: Date.now(),
            },
        ]);
        await waitFor(
            () => runtime.getMcpServers().some((s) => s.connection.id === 'conn-native-notify' && s.status === 'disabled'),
            'window B mirrors the disable',
        );
        eq(runtime.mcpToolDefinitions().length, 0, 'disabled server tools are no longer advertised in window B');
    }

    console.log('SCENARIO 3: window A re-enables it → window B reconnects');
    {
        const connection = {
            id: 'conn-native-notify',
            name: 'Native Notify',
            slug: 'native_notify',
            transport: { kind: 'http', url: 'https://mcp.nativenotify.com/mcp', headers: { Authorization: 'Bearer tok' } },
            enabled: true,
            featuredId: 'native-notify',
            createdAt: Date.now(),
        };
        await remoteWrite(emit, [connection]);
        await waitFor(
            () => runtime.getMcpServers().some((s) => s.connection.id === connection.id && s.status === 'ready'),
            'window B reconnects on enable',
        );
        eq(runtime.mcpToolDefinitions().length, 2, 'tools return in window B after the enable');
    }

    console.log('SCENARIO 4: window A removes the server → window B drops it entirely');
    {
        await remoteWrite(emit, []);
        await waitFor(() => runtime.getMcpServers().length === 0, 'window B drops the removed server');
        eq(runtime.mcpToolDefinitions().length, 0, 'no stale tools remain in window B');
    }

    console.log('SCENARIO 5: a stdio server added remotely is adopted + connected per window');
    {
        const connection = {
            id: 'conn-local-echo',
            name: 'Local Echo',
            slug: 'local_echo',
            transport: { kind: 'stdio', command: 'npx', args: ['-y', 'echo-mcp'] },
            enabled: true,
            createdAt: Date.now(),
        };
        await remoteWrite(emit, [connection]);
        await waitFor(
            () => runtime.getMcpServers().some((s) => s.connection.id === connection.id && s.status === 'ready'),
            'window B adopts + connects the stdio server',
        );
        ok(stdioStarts.includes('npx'), 'window B spawned its own stdio session for the remote connection');
        eq(runtime.mcpToolDefinitions().length, 1, 'the stdio server tools are advertised in window B');
        await remoteWrite(emit, []);
        await waitFor(() => runtime.getMcpServers().length === 0, 'cleanup');
    }

    console.log('SCENARIO 6: an emit carrying THIS window label is skipped (no self-reconcile)');
    {
        await remoteWrite(emit, [
            {
                id: 'conn-self-test',
                name: 'Self Test',
                slug: 'self_test',
                transport: { kind: 'http', url: 'https://example.com/mcp' },
                enabled: true,
                createdAt: Date.now(),
            },
        ], 'main-2');
        await flush(150);
        eq(runtime.getMcpServers().length, 0, "window B ignored the broadcast tagged with its own label ('main-2')");
        await remoteWrite(emit, []); // cleanup on disk
    }

    console.log("SCENARIO 7: window B's own mutations broadcast after the durable write");
    {
        emitLog.length = 0;
        const added = await runtime.addMcpConnection({
            name: 'B Local',
            transport: { kind: 'http', url: 'https://example.com/b-mcp' },
        });
        eq(added.status, 'ready', 'window B connects its own add (Connect-sheet path)');
        await waitFor(
            () => emitLog.some((e) => e.event === 'singleton-changed' && (e.payload as { store?: string })?.store === 'mcp'),
            'local persist broadcast emitted',
        );
        const mcpBroadcasts = emitLog.filter(
            (e) => e.event === 'singleton-changed' && (e.payload as { store?: string })?.store === 'mcp',
        );
        ok(mcpBroadcasts.length > 0, "local mutation broadcast a 'mcp' store change");
        eq(
            (mcpBroadcasts[0]?.payload as { source?: string })?.source,
            'main-2',
            'broadcast carries this window label',
        );
        ok(
            readDiskConnections().some((c) => c.id === added.connection.id),
            'the durable write landed in mcp-connections.json before the broadcast',
        );

        // The gauge toggle path mutates through the same runtime.
        emitLog.length = 0;
        await runtime.setMcpEnabled(added.connection.id, false);
        await waitFor(
            () => emitLog.some((e) => e.event === 'singleton-changed' && (e.payload as { store?: string })?.store === 'mcp'),
            'gauge-toggle broadcast emitted',
        );
        eq(readDiskConnections().find((c) => c.id === added.connection.id)?.enabled, false, 'the toggle persisted (durable truth)');
        runtime.removeMcpConnection(added.connection.id);
    }

    console.log('SCENARIO 8: a redundant broadcast does not churn a live session');
    {
        const connection = {
            id: 'conn-stable',
            name: 'Stable',
            slug: 'stable',
            transport: { kind: 'http', url: 'https://example.com/stable-mcp' },
            enabled: true,
            createdAt: Date.now(),
        };
        await remoteWrite(emit, [connection]);
        await waitFor(
            () => runtime.getMcpServers().some((s) => s.connection.id === connection.id && s.status === 'ready'),
            'window B connects the stable server',
        );
        const initializesBefore = mcpMethods.filter((m) => m === 'initialize').length;
        await remoteWrite(emit, [connection]); // identical bytes — another window's no-op write
        await flush(150);
        const state = runtime.getMcpServers().find((s) => s.connection.id === connection.id);
        eq(state?.status, 'ready', 'the live session survives a redundant broadcast');
        eq(
            mcpMethods.filter((m) => m === 'initialize').length,
            initializesBefore,
            'no re-handshake for an unchanged connection (sessions are not churned)',
        );
        await remoteWrite(emit, []);
        await waitFor(() => runtime.getMcpServers().length === 0, 'cleanup');
    }

    console.log('SCENARIO 9: source pins for the emit + receive wiring');
    {
        const HERE = dirname(fileURLToPath(import.meta.url));
        const runtimeTs = readFileSync(join(HERE, 'mcpRuntime.ts'), 'utf8');
        const syncTs = readFileSync(join(HERE, 'singletonSync.ts'), 'utf8');
        ok(runtimeTs.includes("broadcastSingleton('mcp')"), "mcpRuntime broadcasts the 'mcp' store after persisting");
        ok(runtimeTs.includes("onSingletonChanged('mcp'"), "mcpRuntime reconciles when another window broadcasts 'mcp'");
        ok(runtimeTs.includes('export const syncMcpFromDisk'), 'the reconcile entry point is exported (testable)');
        ok(/export type SingletonStore =[\s\S]*?\| 'mcp';/.test(syncTs), "'mcp' is a registered singleton store");
    }

    unsubscribe();

    if (failures > 0) {
        console.error(`\n${failures} assertion(s) FAILED`);
        process.exit(1);
    }
    console.log('\nAll mcpCrossWindowSync assertions passed ✅');
};

run().catch((err) => {
    console.error('\nTest threw:', err);
    process.exit(1);
});
