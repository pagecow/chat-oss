// Behavior test for the platform Agent Engine service (com.chatoss.engine).
//
// Loads the service's real files (engine.js + serviceTools.js + app.js) in a
// vm with a MOCK window.chatoss bridge and drives the registered runTurn API
// end to end:
//
//   1. runTurn (executor: 'default') routes through the engine module: the
//      multi-round tool loop runs, the default executor executes a write_file
//      on the mock bridge, the verify gate fires (mock tsc fails once, then
//      passes), and the loop result comes back with replayTurns recorded.
//   2. runTurn (executor: 'caller') keeps the engine's hook design: the
//      service publishes a toolRequest to the progress channel and awaits the
//      caller's answer API; the answered result lands in replayTurns.
//   3. status/cancel answer the run registry.
//   4. The Code app's thin client (the SHIPPED chat-oss-aip-apps/code/engine.js)
//      calls apps.call('com.chatoss.engine', 'runTurn', …) with the right shape
//      (system prompt stripped + passed as systemPrompt, executor 'caller',
//      long timeoutMs) and streams progress events into the app's callbacks.
//   5. get_board slice args + the compact fallback.
//   6. The system prompt's `# Project` block (Root, Host OS, branch, editor
//      file, changed files) — and that runTurn really sends it.
//   7. Every mode's toolset, including Auto (a full-tools mode).
//   8. Tool-registry validation: on for the service's own executor, OFF for a
//      caller-executor app (its tools are not ours to validate).
//   9. Engine-owned tools (spawn_subagents / worktree_status) are advertised and
//      executed by the SERVICE even in caller-executor mode.
//  10. The caller-executor path keeps the read cache + edit-retry breaker.
//  11. High-frequency progress events go through data.publish (no SQLite row
//      per token), with a data.set fallback on an older host.
//
// 🔴 Two things this test must NOT do again:
//   • drive a repo-local COPY of the app, which could silently drift from the
//     app that actually ships. That copy (dev/aip-apps-updates/) has been
//     DELETED — a duplicate whose only purpose was to be diffed against the
//     original is pure liability. The SHIPPED files live in the sibling repo
//     (../chat-oss-aip-apps); this test reads THOSE, warns loudly and skips when
//     the sibling checkout is absent, and asserts the
//     repo-local copy still matches when both exist.
//   • certify `src/code/codeAgentTools` (the BUILT-IN React app's tool list) —
//     that is the artifact the service REPLACES, not the one shipping. The
//     equivalent check now runs against the service's own dispatch registry.
//
// Run: npx tsx src/lib/engineService.test.ts

import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import vm from 'node:vm';
import { validateManifest, normalizeManifest } from './appManifest';

const root = join(new URL('.', import.meta.url).pathname, '..', '..');
const read = (p: string): string => readFileSync(join(root, p), 'utf8');

const ENGINE_JS = read('src/lib/engineService/engine.js');
const SERVICE_TOOLS_JS = read('src/lib/engineService/serviceTools.js');
const SERVICE_APP_JS = read('src/lib/engineService/app.js');
const SERVICE_APP_JSON = read('src/lib/engineService/app.json');

// The SHIPPED .aip apps live in a sibling checkout (outside this repo), so they
// are read by absolute path. CHATOSS_AIP_APPS overrides the location.
const AIP_APPS_DIR = process.env.CHATOSS_AIP_APPS || join(root, '..', 'chat-oss-aip-apps');
const shippedPath = (p: string): string => join(AIP_APPS_DIR, p);
const readShipped = (p: string): string | null => {
    const full = shippedPath(p);
    return existsSync(full) ? readFileSync(full, 'utf8') : null;
};

const CLIENT_JS = readShipped('code/engine.js');
const CODE_APP_JSON = readShipped('code/app.json');
const CREATE_APP_JSON = readShipped('create/app.json');
const SHIPPED_PRESENT = CLIENT_JS !== null && CODE_APP_JSON !== null && CREATE_APP_JSON !== null;
if (!SHIPPED_PRESENT) {
    console.warn(
        `\n⚠️  SKIPPING the shipped-.aip-app checks: no sibling checkout at ${AIP_APPS_DIR}.\n` +
            '    The Code/Create thin-client + manifest assertions did NOT run. Clone the .aip apps\n' +
            '    repo next to this one (or set CHATOSS_AIP_APPS) before trusting a green run.\n',
    );
}

let passed = 0;
const eq = (actual: unknown, expected: unknown, label: string): void => {
    assert.deepStrictEqual(actual, expected, label);
    passed++;
};
const ok = (cond: unknown, label: string): void => {
    assert.ok(cond, label);
    passed++;
};

// ── The mock bridge (window.chatoss) ─────────────────────────────────────────
interface MockChat {
    runTurnCalls: Array<Record<string, unknown>>;
    toolCall: unknown | null; // the tool call to emit on the first runTurn
    toolCalls?: unknown[]; // a whole BATCH to emit on the first runTurn
    finalContent: string;
    failTscOnce: boolean;
    tscCalls: number;
    board?: unknown; // boards.get returns this when set
}

interface BootOptions {
    /** false = an OLDER host with no data.publish (the fallback path). */
    dataPublish?: boolean;
}

const makeMockChatoss = (chat: MockChat, bootOpts: BootOptions = {}) => {
    const progressEvents: unknown[] = [];
    // Which channel each event went out on — data.set PERSISTS (one SQLite row),
    // data.publish only notifies live subscribers.
    const publishChannel: Array<{ via: 'set' | 'publish'; kind: string }> = [];
    const handlers: Record<string, (args: unknown) => unknown> = {};
    const fileWrites: Array<{ path: string; contents: string }> = [];
    const terminalRuns: string[] = [];

    const chatoss = {
        chat: {
            runTurn: async (opts: Record<string, unknown>) => {
                chat.runTurnCalls.push(opts);
                // One tool call, or a whole batch (the bridge loops them itself).
                const calls = chat.toolCalls ?? (chat.toolCall ? [chat.toolCall] : []);
                if (calls.length > 0 && chat.runTurnCalls.length === 1) {
                    for (const call of calls) {
                        await (opts.onToolCall as (c: unknown) => Promise<unknown>)(call);
                    }
                }
                if (typeof opts.onToken === 'function') (opts.onToken as (t: string) => void)('streamed ');
                return { content: chat.finalContent, thinking: '', aborted: false };
            },
        },
        data: {
            set: async (_key: string, value: unknown) => {
                progressEvents.push(value);
                publishChannel.push({ via: 'set', kind: String((value as { kind?: string }).kind ?? '') });
                return true;
            },
            get: async () => undefined,
            onChanged: () => {},
            ...(bootOpts.dataPublish === false
                ? {}
                : {
                      publish: async (_key: string, value: unknown) => {
                          progressEvents.push(value);
                          publishChannel.push({ via: 'publish', kind: String((value as { kind?: string }).kind ?? '') });
                          return true;
                      },
                  }),
        },
        apps: {
            registerApi: (name: string, handler: (args: unknown) => unknown) => {
                handlers[name] = handler;
                return Promise.resolve();
            },
            call: async () => {
                throw new Error('the service never calls other apps');
            },
        },
        files: {
            readFile: async (path: string) => {
                if (String(path).endsWith('tsconfig.json')) return '{}';
                return 'line one\nline two\n';
            },
            readFileBinary: async () => 'aGVsbG8=',
            writeFile: async (path: string, contents: string) => {
                fileWrites.push({ path, contents });
            },
            listDir: async () => [{ name: 'src', isDir: true, size: 0 }],
            search: async () => ({ matches: [], truncated: false }),
        },
        terminal: {
            exec: async (cmd: string) => {
                terminalRuns.push(cmd);
                if (cmd.startsWith('npx tsc') && chat.failTscOnce && chat.tscCalls === 0) {
                    chat.tscCalls += 1;
                    return { output: 'src/app.ts(1,1): error TS1234: boom', exitCode: 2, timedOut: false, cancelled: false };
                }
                if (cmd.startsWith('npx tsc')) chat.tscCalls += 1;
                return { output: '', exitCode: 0, timedOut: false, cancelled: false };
            },
        },
        web: { search: async () => [], fetch: async () => ({ title: 't', content: 'c' }) },
        http: { request: async () => ({ status: 200, headers: {}, body: 'ok' }) },
        boards: {
            list: async () => [],
            get: async () => chat.board ?? {},
            createCard: async () => 'card-1',
            moveCard: async () => {},
            updateCard: async () => {},
            deleteCard: async () => {},
            createColumn: async () => 'col-1',
            addSubtask: async () => 'sub-1',
            updateSubtask: async () => {},
            deleteSubtask: async () => {},
            createLabel: async () => 'label-1',
            addLabelOption: async () => 'opt-1',
        },
        proposeTask: { propose: async () => ({ id: 'chip-1' }) },
        notifications: { send: async () => true },
        scopedData: { get: async () => [], set: async () => {} },
        background: { isHeadlessRun: async () => false },
    };
    return { chatoss, progressEvents, publishChannel, handlers, fileWrites, terminalRuns };
};

/** Boot the service in a vm with the mock bridge; returns the registered API
 *  handlers + the mock's observables. */
const bootService = (chat: MockChat, bootOpts: BootOptions = {}) => {
    const mock = makeMockChatoss(chat, bootOpts);
    const sandbox: Record<string, unknown> = {
        window: { chatoss: mock.chatoss },
        module: { exports: {} },
        console,
        setTimeout,
        clearTimeout,
        AbortController,
        Date,
        Math,
        JSON,
        Promise,
        Map,
        Set,
        Error,
        String,
        Number,
        Array,
        Object,
        RegExp,
        parseInt,
        Boolean,
        Symbol,
    };
    sandbox.globalThis = sandbox;
    vm.createContext(sandbox);
    vm.runInContext(ENGINE_JS, sandbox, { filename: 'engine.js' });
    vm.runInContext(SERVICE_TOOLS_JS, sandbox, { filename: 'serviceTools.js' });
    vm.runInContext(SERVICE_APP_JS, sandbox, { filename: 'app.js' });
    return { ...mock, sandbox };
};

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

// ── 0. Manifests validate (the service's + the staged sibling app updates) ──
{
    const checkManifest = (raw: string, label: string): void => {
        const parsed = JSON.parse(raw) as unknown;
        const result = validateManifest(parsed);
        eq(result.valid, true, `${label} app.json validates (${result.errors.join('; ')})`);
        const normalized = normalizeManifest(parsed as never);
        ok(normalized.id.length > 0, `${label} has an id`);
    };
    checkManifest(SERVICE_APP_JSON, 'engine service');

    // The service declares the exact API surface its app.js registers, and the
    // sibling apps declare the apiRequests consent for it.
    const serviceManifest = normalizeManifest(JSON.parse(SERVICE_APP_JSON) as never);
    const exported = (serviceManifest.apiExports ?? []).map((exp) => exp.name).sort();
    eq(
        exported,
        ['answer', 'buildSystemPrompt', 'cancel', 'compact', 'runTurn', 'shouldCompact', 'status'],
        'the service exports runTurn/status/cancel/answer/buildSystemPrompt/shouldCompact/compact',
    );

    if (SHIPPED_PRESENT) {
        checkManifest(CODE_APP_JSON!, 'shipped Code app');
        checkManifest(CREATE_APP_JSON!, 'shipped Create app');
        for (const [label, raw] of [
            ['shipped Code app', CODE_APP_JSON!],
            ['shipped Create app', CREATE_APP_JSON!],
        ] as const) {
            const manifest = normalizeManifest(JSON.parse(raw) as never);
            const request = (manifest.apiRequests ?? []).find((req) => req.appId === 'com.chatoss.engine');
            ok(request, `${label} declares apiRequests for com.chatoss.engine`);
            ok(
                (request?.methods ?? []).includes('runTurn') && (request?.methods ?? []).includes('answer'),
                `${label} requests runTurn + answer`,
            );
        }
    }
}

// ── 1. runTurn (default executor) routes through the engine module ───────────
{
    const chat: MockChat = {
        runTurnCalls: [],
        toolCall: {
            id: 'call_1',
            function: { name: 'write_file', arguments: { path: 'src/app.ts', content: 'export {}' } },
        },
        finalContent: 'Wrote the file and verified it.',
        failTscOnce: true, // the verify gate fails once → a second engine round
        tscCalls: 0,
    };
    const { handlers, progressEvents, fileWrites, terminalRuns } = bootService(chat);

    const result = (await handlers.runTurn({
        conversationId: 'conv-1',
        messages: [{ role: 'user', content: 'Create src/app.ts.' }],
        tools: [
            {
                type: 'function',
                function: { name: 'write_file', description: 'Write a file.', parameters: { type: 'object', properties: {} } },
            },
        ],
        mode: 'agent',
        model: 'm1',
        projectRoot: '/proj',
        verify: true,
        executor: 'default',
    })) as {
        messages: Array<{ role: string; content: string; replayTurns?: Array<{ toolCalls: Array<{ name: string }>; results: string[] }> }>;
        finalMessage: { content: string };
        aborted: boolean;
        rounds: number;
    };

    eq(result.finalMessage.content, 'Wrote the file and verified it.', 'runTurn returns the loop result');
    eq(result.aborted, false, 'run not aborted');
    eq(result.rounds, 2, 'two engine rounds (tool round + verify-fix round)');
    eq(chat.runTurnCalls.length, 2, 'the engine called chat.runTurn twice');
    ok(result.messages[0].replayTurns, 'replayTurns recorded on the first assistant message');
    eq(result.messages[0].replayTurns![0].toolCalls[0].name, 'write_file', 'the tool call is recorded');
    ok(
        result.messages[0].replayTurns![0].results[0].startsWith('Wrote src/app.ts'),
        'the default executor executed write_file on the service bridge',
    );
    eq(fileWrites.length, 1, 'the mock bridge received the file write');
    eq(fileWrites[0].path, '/proj/src/app.ts', 'the write resolved against the project root');
    ok(terminalRuns.some((c) => c.startsWith('npx tsc')), 'the verify gate ran tsc --noEmit');
    ok(
        progressEvents.some((ev) => (ev as { kind?: string }).kind === 'token'),
        'progress events streamed to the data key',
    );
    ok(
        progressEvents.some((ev) => (ev as { kind?: string }).kind === 'done'),
        'a done event closed the run',
    );
}

// ── 2. runTurn (executor: 'caller') — the caller answers tool requests ───────
{
    const chat: MockChat = {
        runTurnCalls: [],
        toolCall: {
            id: 'call_2',
            function: { name: 'write_file', arguments: { path: 'src/lib.ts', content: 'x' } },
        },
        finalContent: 'Done via the caller executor.',
        failTscOnce: false,
        tscCalls: 0,
    };
    const { handlers, progressEvents } = bootService(chat);

    const runPromise = handlers.runTurn({
        conversationId: 'conv-2',
        messages: [{ role: 'user', content: 'Write src/lib.ts.' }],
        tools: [
            {
                type: 'function',
                function: { name: 'write_file', description: 'Write a file.', parameters: { type: 'object', properties: {} } },
            },
        ],
        mode: 'agent',
        executor: 'caller',
    }) as Promise<{
        messages: Array<{ replayTurns?: Array<{ toolCalls: Array<{ name: string }>; results: string[] }> }>;
        finalMessage: { content: string };
    }>;

    // The service publishes the toolRequest and awaits the answer API.
    let toolRequest: { callId: string; id: string; name: string; args: { path: string } } | null = null;
    for (let i = 0; i < 50 && !toolRequest; i += 1) {
        toolRequest = progressEvents.find(
            (ev) => (ev as { kind?: string }).kind === 'toolRequest',
        ) as typeof toolRequest;
        if (!toolRequest) await sleep(10);
    }
    ok(toolRequest, 'the service published a toolRequest to the progress channel');
    eq(toolRequest!.name, 'write_file', 'the toolRequest names the tool');
    eq(toolRequest!.args.path, 'src/lib.ts', 'the toolRequest carries the args');

    const answered = (await handlers.answer({
        callId: toolRequest!.callId,
        id: toolRequest!.id,
        value: 'Wrote src/lib.ts (by the caller).',
    })) as { answered: boolean };
    eq(answered.answered, true, 'the answer API settled the pending request');

    const result = await runPromise;
    eq(result.finalMessage.content, 'Done via the caller executor.', 'the loop completed after the caller answered');
    eq(
        result.messages[0].replayTurns![0].results[0],
        'Wrote src/lib.ts (by the caller).',
        'the caller\'s tool result is recorded in replayTurns',
    );
}

// ── 3. status / cancel ───────────────────────────────────────────────────────
{
    const chat: MockChat = {
        runTurnCalls: [],
        toolCall: null,
        finalContent: 'ok',
        failTscOnce: false,
        tscCalls: 0,
    };
    const { handlers } = bootService(chat);

    eq(await handlers.status({ conversationId: 'nope' }), null, 'status is null for unknown conversations');
    const runPromise = handlers.runTurn({
        conversationId: 'conv-3',
        messages: [{ role: 'user', content: 'hi' }],
        tools: [],
        mode: 'agent',
    }) as Promise<{ aborted: boolean }>;
    const status = (await handlers.status({ conversationId: 'conv-3' })) as { running: boolean; callId: string };
    eq(status.running, true, 'status reports a running turn');
    ok(typeof status.callId === 'string' && status.callId.startsWith('run-'), 'status carries the call id');
    const cancelled = (await handlers.cancel({ conversationId: 'conv-3' })) as { cancelled: boolean };
    eq(cancelled.cancelled, true, 'cancel aborts the run');
    const result = await runPromise;
    eq(result.aborted, true, 'the cancelled run resolves with aborted: true');
}

// ── 4. The SHIPPED Code app's thin client calls apps.call with the right shape ─
if (SHIPPED_PRESENT) {
    const calls: Array<{ appId: string; method: string; args: Record<string, unknown>; opts: { timeoutMs?: number } }> = [];
    const onChangedCbs: Array<(ev: unknown) => void> = [];
    const clientChatoss = {
        apps: {
            call: async (appId: string, method: string, args: Record<string, unknown>, opts: { timeoutMs?: number }) => {
                calls.push({ appId, method, args, opts });
                if (method === 'runTurn') {
                    // Stream progress DURING the call, like the real service:
                    // tokens first, then a toolRequest the app must answer.
                    for (const cb of onChangedCbs) {
                        cb({ conversationId: args.conversationId, kind: 'token', text: 'hel' });
                        cb({ conversationId: args.conversationId, kind: 'token', text: 'lo' });
                        cb({
                            conversationId: args.conversationId,
                            kind: 'toolRequest',
                            callId: 'run-x',
                            id: 'toolRequest-y',
                            name: 'read_file',
                            args: { path: 'src/a.ts' },
                            turnCtx: { mode: 'agent', readOnly: false, projectRoot: '/proj9', projectRoots: ['/proj9'], isSubagent: false },
                        });
                    }
                    return {
                        messages: [{ role: 'assistant', content: 'done', thinking: '', replayTurns: [] }],
                        finalMessage: { role: 'assistant', content: 'done' },
                        aborted: false,
                        rounds: 1,
                    };
                }
                if (method === 'answer') return { answered: true };
                return null;
            },
        },
        data: { onChanged: (_key: string, cb: (ev: unknown) => void) => onChangedCbs.push(cb) },
        background: { isHeadlessRun: async () => false },
    };
    const sandbox: Record<string, unknown> = {
        window: { chatoss: clientChatoss },
        module: { exports: {} },
        console,
        setTimeout,
        clearTimeout,
        AbortController,
        Date,
        Math,
        JSON,
        Promise,
        Map,
        Set,
        Error,
        String,
        Number,
        Array,
        Object,
        RegExp,
        parseInt,
        Boolean,
        Symbol,
    };
    sandbox.globalThis = sandbox;
    vm.createContext(sandbox);
    vm.runInContext(CLIENT_JS!, sandbox, { filename: 'client-engine.js' });
    const CodeEngine = (sandbox as { module: { exports: { runAgentLoop: (opts: Record<string, unknown>) => Promise<unknown> } } }).module.exports;

    const tokens: string[] = [];
    const conv = {
        id: 'conv-9',
        mode: 'agent',
        model: 'm9',
        projectRoot: '/proj9',
        messages: [
            { role: 'system', content: 'TRANSIENT SYSTEM PROMPT' },
            { role: 'user', content: 'hi' },
        ],
    };
    const result = (await CodeEngine.runAgentLoop({
        conv,
        toolDefs: [{ type: 'function', function: { name: 'read_file', description: 'r', parameters: {} } }],
        executeTool: async () => 'file contents',
        signal: null,
        verify: () => null,
        onToken: (t: string) => tokens.push(t),
    })) as { finalMessage: { content: string }; rounds: number };

    eq(calls.length, 2, 'the client made the runTurn call + the answer call');
    eq(calls[0].appId, 'com.chatoss.engine', 'the client calls the engine service');
    eq(calls[0].method, 'runTurn', 'the client calls runTurn');
    eq(calls[0].opts.timeoutMs, 30 * 60_000, 'runTurn gets the long timeout');
    const args = calls[0].args;
    eq(args.conversationId, 'conv-9', 'conversationId passed');
    eq(args.mode, 'agent', 'mode passed');
    eq(args.model, 'm9', 'model passed');
    eq(args.projectRoot, '/proj9', 'projectRoot passed');
    eq(args.executor, 'caller', 'the app supplies its own tool executor');
    eq(args.verify, true, 'verify enabled (the app passed a verifier)');
    eq(args.systemPrompt, 'TRANSIENT SYSTEM PROMPT', 'the transient system prompt is passed as the extra prompt');
    eq(args.messages, [{ role: 'user', content: 'hi' }], 'the transient system prompt is stripped from the messages');
    eq(args.tools, [{ type: 'function', function: { name: 'read_file', description: 'r', parameters: {} } }], 'tool defs passed');
    eq(result.finalMessage.content, 'done', 'the loop result is returned');
    eq(result.rounds, 1, 'rounds reported');
    eq(conv.messages.length, 3, 'the returned rounds were pushed onto conv.messages');

    // Progress events streamed into the app's callbacks mid-call; the
    // toolRequest was answered through the answer API with the app's own
    // executor result.
    eq(onChangedCbs.length, 1, 'the client subscribed to the progress channel once');
    eq(tokens.join(''), 'hello', 'token events stream into onToken');
    await sleep(20);
    const answerCall = calls.find((c) => c.method === 'answer');
    ok(answerCall, 'the client answered the toolRequest via the answer API');
    eq(answerCall!.appId, 'com.chatoss.engine', 'the answer goes to the engine service');
    eq(answerCall!.args.id, 'toolRequest-y', 'the answer carries the request id');
    eq(answerCall!.args.value, 'file contents', 'the answer carries the app executor\'s result');
    // Events for other conversations are ignored.
    onChangedCbs[0]({ conversationId: 'other', kind: 'token', text: 'zzz' });
    eq(tokens.join(''), 'hello', 'events for other conversations are ignored');
}

// ── 5. get_board slice args (column_id / card_id) + compact fallback ────────
{
    // A small 2-column board the mock bridge returns for board_id 'board-1'.
    const sampleBoard = {
        id: 'board-1',
        name: 'Sprint 4',
        columns: [
            {
                id: 'c1',
                name: 'To Do',
                cards: [
                    {
                        id: 'card-1',
                        title: 'Fix login',
                        description: 'The login flow 500s on Safari.',
                        completed: false,
                        subtasks: [
                            { id: 's1', title: 'Reproduce', completed: true },
                            { id: 's2', title: 'Patch', completed: false },
                        ],
                        comments: [{ id: 'm1', text: 'Seen on 14.5', author: 'user', createdAt: 0, updatedAt: 0 }],
                        attachments: [{ id: 'a1', name: 'trace.png', dataUrl: 'data:image/png;base64,xxx' }],
                        createdAt: 0,
                        updatedAt: 0,
                    },
                ],
            },
            {
                id: 'c2',
                name: 'Done',
                cards: [{ id: 'card-2', title: 'Ship it', completed: true, createdAt: 0, updatedAt: 0 }],
            },
        ],
        createdAt: 0,
        updatedAt: 0,
    };

    // Drive one get_board call through the default executor; returns the tool
    // result string recorded in the first round's replayTurns.
    const runBoardTool = async (
        board: unknown,
        args: Record<string, unknown>,
    ): Promise<string> => {
        const chat: MockChat = {
            runTurnCalls: [],
            toolCall: { id: 'call_board', function: { name: 'get_board', arguments: args } },
            finalContent: 'Done.',
            failTscOnce: false,
            tscCalls: 0,
            board,
        };
        const { handlers } = bootService(chat);
        const result = (await handlers.runTurn({
            conversationId: 'conv-board',
            messages: [{ role: 'user', content: 'Read the board.' }],
            tools: [
                {
                    type: 'function',
                    function: { name: 'get_board', description: 'Read the board.', parameters: { type: 'object', properties: {} } },
                },
            ],
            mode: 'agent',
            model: 'm1',
            executor: 'default',
        })) as {
            messages: Array<{ replayTurns?: Array<{ toolCalls: Array<{ name: string }>; results: string[] }> }>;
        };
        ok(result.messages[0].replayTurns, 'the get_board round recorded replayTurns');
        eq(result.messages[0].replayTurns![0].toolCalls[0].name, 'get_board', 'the recorded call is get_board');
        return result.messages[0].replayTurns![0].results[0];
    };

    console.log('get_board — column_id slice returns only that column\'s cards (full board structure intact)');
    {
        const out = await runBoardTool(sampleBoard, { board_id: 'board-1', column_id: 'c1' });
        const parsed = JSON.parse(out) as {
            id: string;
            name: string;
            columns: Array<{ id: string; name: string; cards: Array<{ id: string; title: string }> }>;
        };
        eq(parsed.id, 'board-1', 'sliced board keeps the board id');
        eq(parsed.name, 'Sprint 4', 'sliced board keeps the board name');
        eq(parsed.columns.length, 2, 'FULL column list stays intact (board structure visible)');
        eq(parsed.columns[0].id, 'c1', 'first column is the target column');
        eq(parsed.columns[0].cards.length, 1, 'target column keeps its cards');
        eq(parsed.columns[0].cards[0].id, 'card-1', 'the target column\'s card is present');
        eq(parsed.columns[1].id, 'c2', 'second column is still listed');
        eq(parsed.columns[1].cards.length, 0, 'other columns have their cards filtered out');
        ok(!out.includes('Ship it'), 'other columns\' cards are not in the result');
        ok(out.includes('The login flow 500s on Safari.'), 'full per-card detail survives the slice');
        ok(out.includes('trace.png'), 'attachment detail survives in the slice');
    }

    console.log('get_board — column NAME slice works too (args.column)');
    {
        const out = await runBoardTool(sampleBoard, { board_id: 'board-1', column: 'Done' });
        const parsed = JSON.parse(out) as {
            columns: Array<{ id: string; name: string; cards: Array<{ id: string }> }>;
        };
        eq(parsed.columns[0].id, 'c1', 'first column listed');
        eq(parsed.columns[0].cards.length, 0, 'To Do cards filtered out');
        eq(parsed.columns[1].id, 'c2', 'Done column present');
        eq(parsed.columns[1].cards.length, 1, 'Done keeps its card');
        ok(out.includes('Ship it'), 'the Done card is in the result');
        ok(!out.includes('Fix login'), 'other cards are not in the result');
    }

    console.log('get_board — card_id slice returns that card as JSON with its column');
    {
        const out = await runBoardTool(sampleBoard, { board_id: 'board-1', card_id: 'card-2' });
        const parsed = JSON.parse(out) as {
            id: string;
            title: string;
            description?: string;
            columnId: string;
            columnName: string;
            done: boolean;
            subtasks: unknown[];
            comments: unknown[];
            attachments: unknown[];
        };
        eq(parsed.id, 'card-2', 'the requested card is returned');
        eq(parsed.title, 'Ship it', 'card title');
        eq(parsed.done, true, 'completion flag mapped from card.completed');
        eq(parsed.columnId, 'c2', 'card carries its column id');
        eq(parsed.columnName, 'Done', 'card carries its column name');
        ok(!out.includes('Fix login'), 'other cards are not in the result');
    }

    console.log('get_board — card_id slice keeps full card detail');
    {
        const out = await runBoardTool(sampleBoard, { board_id: 'board-1', card_id: 'card-1' });
        const parsed = JSON.parse(out) as {
            title: string;
            description: string;
            done: boolean;
            subtasks: Array<{ title: string; completed: boolean }>;
            comments: Array<{ text: string }>;
            attachments: Array<{ name: string }>;
        };
        eq(parsed.title, 'Fix login', 'card title');
        eq(parsed.description, 'The login flow 500s on Safari.', 'description in full');
        eq(parsed.done, false, 'unfinished card maps to done: false');
        eq(parsed.subtasks.length, 2, 'subtasks kept');
        eq(parsed.subtasks[0].title, 'Reproduce', 'subtask detail kept');
        eq(parsed.comments.length, 1, 'comments kept');
        eq(parsed.comments[0].text, 'Seen on 14.5', 'comment text kept');
        eq(parsed.attachments.length, 1, 'attachments kept');
        eq(parsed.attachments[0].name, 'trace.png', 'attachment name kept');
    }

    console.log('get_board — unknown card_id / column_id return a helpful error');
    {
        const outCard = await runBoardTool(sampleBoard, { board_id: 'board-1', card_id: 'nope' });
        ok(outCard.startsWith('Error: no card with id "nope"'), 'unknown card id error for the model to retry');
        const outCol = await runBoardTool(sampleBoard, { board_id: 'board-1', column_id: 'nope' });
        ok(outCol.startsWith('Error: no column with id/name "nope"'), 'unknown column id error for the model to retry');
    }

    console.log('get_board — no slice args returns the full board JSON');
    {
        const out = await runBoardTool(sampleBoard, { board_id: 'board-1' });
        const parsed = JSON.parse(out) as { id: string; columns: Array<{ cards: unknown[] }> };
        eq(parsed.id, 'board-1', 'full board id');
        eq(parsed.columns.length, 2, 'both columns present');
        eq(parsed.columns[0].cards.length + parsed.columns[1].cards.length, 2, 'every card present');
        ok(out.includes('Fix login') && out.includes('Ship it'), 'both cards in the full result');
    }

    console.log('get_board — a board over 200k chars comes back compact, not raw JSON');
    {
        // ~300 cards with long descriptions push the serialized JSON well past 200k.
        const hugeBoard = {
            id: 'board-huge',
            name: 'Huge',
            columns: [
                {
                    id: 'c1',
                    name: 'To Do',
                    cards: Array.from({ length: 300 }, (_, i) => ({
                        id: 'card-' + i,
                        title: 'Task number ' + i,
                        description: 'A deliberately long description. '.repeat(30),
                        completed: i % 2 === 0,
                        subtasks: [{ id: 's' + i, title: 'A long subtask title '.repeat(5), completed: true }],
                        comments: [{ id: 'm' + i, text: 'A long comment '.repeat(10), author: 'user', createdAt: 0, updatedAt: 0 }],
                        createdAt: 0,
                        updatedAt: 0,
                    })),
                },
                { id: 'c2', name: 'Done', cards: [] },
            ],
            createdAt: 0,
            updatedAt: 0,
        };
        const fullJson = JSON.stringify(hugeBoard, null, 2);
        ok(fullJson.length > 200_000, 'fixture board genuinely serializes over 200k');
        const out = await runBoardTool(hugeBoard, { board_id: 'board-huge' });
        ok(out.startsWith('# Board: Huge'), 'compact form header');
        ok(
            out.includes('Board is large — call get_board with column_id to read a single column in full detail.'),
            'compact header points at the column_id drill-in',
        );
        ok(out.includes('## To Do (300)'), 'column with count');
        ok(out.includes('- Task number 299'), 'LAST card title survives — nothing is raw-cut');
        ok(out.includes('subtasks 1/1'), 'subtask counts survive');
        ok(out.includes('comments 1'), 'comment counts survive');
        ok(!out.includes('"description"'), 'no raw JSON detail in the compact form');
        ok(out.length < fullJson.length, 'compact form is much smaller than the full JSON');
    }
}

// ── 7. Tool-registry validation — a declared-but-unhandled tool is warned
//        about up front (never thrown) and the run still proceeds ─────────────
{
    console.log('tool-registry validation — a declared-but-unhandled tool warns and the run proceeds');
    const chat: MockChat = {
        runTurnCalls: [],
        toolCall: null, // no tool call this round — the model just answers
        finalContent: 'The board looks fine.',
        failTscOnce: false,
        tscCalls: 0,
    };

    // Spy on console.warn: the service's validateToolRegistry must report the
    // missing handler. (The sandbox shares the host console object.)
    const originalWarn = console.warn;
    const warned: string[] = [];
    console.warn = (msg?: unknown) => {
        warned.push(String(msg));
    };
    try {
        const { handlers, progressEvents } = bootService(chat);
        const result = (await handlers.runTurn({
            conversationId: 'conv-registry',
            messages: [{ role: 'user', content: 'Look at the board.' }],
            // One REAL tool (get_board — has a dispatch branch) and one fake
            // (not_a_tool — the trap the validation exists to catch).
            tools: [
                {
                    type: 'function',
                    function: { name: 'get_board', description: 'Read a board.', parameters: { type: 'object', properties: {} } },
                },
                {
                    type: 'function',
                    function: { name: 'not_a_tool', description: 'A tool with no handler.', parameters: { type: 'object', properties: {} } },
                },
            ],
            mode: 'agent',
            model: 'm1',
            projectRoot: '/proj',
            verify: false,
            executor: 'default',
        })) as {
            finalMessage: { content: string };
            aborted: boolean;
            rounds: number;
        };

        // The run still proceeds — validation is a warning, never a throw.
        eq(result.finalMessage.content, 'The board looks fine.', 'run still proceeds after the warning');
        ok(!result.aborted, 'run not aborted');
        eq(chat.runTurnCalls.length, 1, 'the engine ran its single round');

        // The warning names EXACTLY the missing tool — not the handled one.
        const warnMsg = warned.find((m) => m.includes('WARNING') && m.includes('not_a_tool'));
        ok(warnMsg, 'console.warn fired with the missing-tool warning');
        ok(warnMsg && warnMsg.includes('not_a_tool'), 'the warning names not_a_tool');
        ok(warnMsg && !warnMsg.includes('get_board'), 'the warning does NOT name the handled tool get_board');
        ok(
            progressEvents.some((ev) => {
                const e = ev as { kind?: string; status?: string };
                return e.kind === 'status' && typeof e.status === 'string' && e.status.includes('not_a_tool');
            }),
            'the warning is also published as a status progress event',
        );
    } finally {
        console.warn = originalWarn;
    }
}

// ── 8. Registry sanity — every tool the ENGINE itself advertises (the injected
//        engine-owned defs, in every mode) has a dispatch branch in the SERVICE ─
{
    console.log('tool-registry validation — the engine advertises zero tools the service cannot execute');
    const { sandbox } = bootService({
        runTurnCalls: [],
        toolCall: null,
        finalContent: 'ok',
        failTscOnce: false,
        tscCalls: 0,
    });
    const Engine = sandbox.CodeEngine as {
        MODES: string[];
        augmentToolDefs: (mode: string, defs: unknown[]) => { defs: Array<{ function: { name: string } }>; injected: string[] };
        toolsForMode: (mode: string, defs: unknown[]) => Array<{ function: { name: string } }>;
    };
    const ServiceTools = sandbox.ServiceTools as { handledToolNames: () => Set<string> };
    const handled = ServiceTools.handledToolNames();

    // A realistic caller tool list: the worktree + orchestration surface the
    // .aip Code app advertises, which is what triggers the injections.
    const callerDefs = [
        'read_file', 'edit_file', 'run_command', 'create_worktree', 'merge_worktree',
        'leave_worktree', 'list_worktrees', 'spawn_subagent', 'update_plan',
    ].map((name) => ({ type: 'function', function: { name, description: name, parameters: { type: 'object', properties: {} } } }));

    for (const mode of Engine.MODES) {
        const augmented = Engine.augmentToolDefs(mode, callerDefs);
        const gated = Engine.toolsForMode(mode, augmented.defs);
        // Only the ENGINE'S OWN injected tools are the service's responsibility —
        // the caller's own tools are executed by the caller in caller mode.
        // 🔴 Arrays that cross the vm boundary carry a foreign prototype, so
        // deepStrictEqual on them always fails — compare joined strings.
        const missing = augmented.injected.filter((name) => !handled.has(name)).join(',');
        eq(missing, '', `every tool the engine injects in ${mode} mode has a service handler`);
        // And the injected tool really reaches the model in the modes that need it.
        const names = gated.map((d) => d.function.name);
        eq(
            names.includes('worktree_status'),
            true,
            `worktree_status is advertised in ${mode} mode (it is a read-only status tool, so even Ask gets it)`,
        );
        eq(
            names.includes('spawn_subagents'),
            mode === 'orchestrate',
            `spawn_subagents is advertised only in orchestrate mode (checked: ${mode})`,
        );
    }

    // Nothing is injected when the caller advertises no worktree/orchestration
    // surface at all — the engine never invents tools for a plain chat app.
    const bare = Engine.augmentToolDefs('orchestrate', [
        { type: 'function', function: { name: 'read_file', description: 'r', parameters: {} } },
    ]);
    eq(bare.injected.join(','), '', 'no engine tools are injected into a tool list that has no worktree/spawn surface');
    // …and an advertised name is never duplicated.
    const already = Engine.augmentToolDefs('orchestrate', [
        ...callerDefs,
        { type: 'function', function: { name: 'spawn_subagents', description: 'mine', parameters: {} } },
    ]);
    eq(
        already.injected.join(','),
        'worktree_status',
        'a tool the caller already advertises is not injected (or duplicated)',
    );
    eq(
        already.defs.filter((d) => d.function.name === 'spawn_subagents').length,
        1,
        'spawn_subagents appears exactly once',
    );
}


// ── 9. The system prompt's `# Project` block ─────────────────────────────────
{
    console.log('system prompt — the # Project block carries Root, Host OS, branch and the run_command cwd');
    const chat: MockChat = { runTurnCalls: [], toolCall: null, finalContent: 'ok', failTscOnce: false, tscCalls: 0 };
    const { handlers } = bootService(chat);

    // 🔴 The regression this locks: buildSystemPrompt pushed ONLY a multi-root
    // paragraph, gated on `roots.length > 1` — so in the ordinary single-root
    // case the model was told nothing at all about the project, which is why the
    // agent wrote POSIX commands on Windows and asked which directory to use.
    const prompt = (await handlers.buildSystemPrompt({
        mode: 'agent',
        projectRoot: '/Users/dev/my-proj',
        hostOs: 'macos',
        gitBranch: 'feature/x',
        rightSidebarOpen: true,
        openFile: { name: 'src/app.ts', content: 'export const a = 1;' },
        changedFiles: [{ path: 'src/a.ts', kind: 'add' }, 'src/b.ts'],
    })) as string;

    ok(prompt.includes('# Project'), 'the project block is present for a SINGLE root');
    ok(prompt.includes('Root: /Users/dev/my-proj'), 'Root line');
    ok(prompt.includes('Folder name: my-proj'), 'Folder name line');
    ok(prompt.includes('Host OS: macOS'), 'Host OS line');
    ok(prompt.includes('Git branch: feature/x'), 'Git branch line');
    ok(prompt.includes('Right sidebar (file tree + editor): open'), 'right-sidebar state');
    ok(
        prompt.includes('run_command cwd: /Users/dev/my-proj — all shell commands run here automatically; never ask the user which directory'),
        'the run_command cwd line (the one that stops "which directory?" questions)',
    );
    ok(prompt.includes('## File open in the editor: src/app.ts'), 'the open editor file is inlined');
    ok(prompt.includes('```ts\nexport const a = 1;\n```'), 'the open file is fenced with its language');
    ok(prompt.includes('## Files changed in this session'), 'the changed-files section');
    ok(prompt.includes('- src/a.ts (created)') && prompt.includes('- src/b.ts'), 'both change shapes render');

    console.log('system prompt — Host OS on Windows names the cmd.exe command set');
    const winPrompt = (await handlers.buildSystemPrompt({
        mode: 'agent',
        projectRoot: 'C:\\dev\\proj',
        hostOs: 'windows',
    })) as string;
    ok(winPrompt.includes('Host OS: Windows — run_command uses cmd.exe'), 'Windows host OS line');
    ok(winPrompt.includes('dir, type, findstr, where'), 'the Windows command set is named');
    ok(winPrompt.includes('POSIX tools (ls, cat, grep, sed, rm) and 2>/dev/null are unavailable'), 'POSIX tools are ruled out');
    ok(winPrompt.includes('Folder name: proj'), 'the folder name is parsed off a BACKSLASHED root');
    ok(!winPrompt.includes('Host OS: macOS'), 'no macOS line on a Windows host');

    console.log('system prompt — read-only modes never promise run_command');
    const planPrompt = (await handlers.buildSystemPrompt({ mode: 'plan', projectRoot: '/proj', hostOs: 'linux' })) as string;
    ok(planPrompt.includes('All tools operate on this Root automatically'), 'read-only variant of the cwd line');
    ok(!planPrompt.includes('run_command cwd:'), 'Plan mode is not promised a shell it does not have');
    ok(planPrompt.includes('Host OS: Linux'), 'Linux host OS line');

    console.log('system prompt — a worktree conversation is told it is isolated');
    const wtPrompt = (await handlers.buildSystemPrompt({
        mode: 'agent',
        projectRoot: '/proj/.chatoss/worktrees/wip',
        worktree: { path: '/proj/.chatoss/worktrees/wip', mainRoot: '/proj' },
    })) as string;
    ok(wtPrompt.includes('isolated in its own git worktree (/proj/.chatoss/worktrees/wip)'), 'the worktree paragraph');
    ok(wtPrompt.includes("main checkout is /proj"), 'the main checkout is named');

    console.log('system prompt — with NO root the model is told file tools will fail');
    const noRoot = (await handlers.buildSystemPrompt({ mode: 'agent' })) as string;
    ok(noRoot.includes('No project folder is open yet'), 'the no-project hint');

    console.log('runTurn — the prompt it actually sends carries the project block');
    await handlers.runTurn({
        conversationId: 'conv-prompt',
        messages: [{ role: 'user', content: 'hi' }],
        tools: [],
        mode: 'agent',
        projectRoot: '/proj',
        hostOs: 'windows',
        gitBranch: 'main',
        verify: false,
    });
    const sent = chat.runTurnCalls[0].messages as Array<{ role: string; content: string }>;
    eq(sent[0].role, 'system', 'the first message is the engine system prompt');
    ok(sent[0].content.includes('# Project'), 'the run really sent the project block');
    ok(sent[0].content.includes('Host OS: Windows'), 'the run really sent the host OS');
    ok(sent[0].content.includes('Git branch: main'), 'the run really sent the branch');
}

// ── 10. Auto mode is a FULL-TOOLS mode ──────────────────────────────────────
{
    console.log('modes — Auto exists and keeps the write tools (it used to fall through to the Plan filter)');
    const chat: MockChat = {
        runTurnCalls: [],
        toolCall: { id: 'call_auto', function: { name: 'write_file', arguments: { path: 'src/a.ts', content: 'x' } } },
        finalContent: 'Done.',
        failTscOnce: false,
        tscCalls: 0,
    };
    const { handlers, sandbox, fileWrites } = bootService(chat);
    const Engine = sandbox.CodeEngine as {
        MODES: string[];
        MODE_LABEL: Record<string, string>;
        MODE_DESCRIPTION: Record<string, string>;
        isReadOnlyMode: (m: string) => boolean;
        toolsForMode: (m: string, defs: unknown[]) => Array<{ function: { name: string } }>;
    };
    eq(Engine.MODES.join(','), 'agent,auto,plan,ask,orchestrate', 'all FIVE built-in modes exist');
    eq(Engine.MODE_LABEL.auto, 'Auto', 'Auto has a label for the caller\'s mode switcher');
    ok(typeof Engine.MODE_DESCRIPTION.auto === 'string' && Engine.MODE_DESCRIPTION.auto.length > 0, 'Auto has a description');
    eq(Engine.isReadOnlyMode('auto'), false, 'Auto is not read-only');

    const defs = ['read_file', 'write_file', 'edit_file', 'run_command'].map((name) => ({
        type: 'function',
        function: { name, description: name, parameters: { type: 'object', properties: {} } },
    }));
    eq(
        Engine.toolsForMode('auto', defs).map((d) => d.function.name).join(','),
        'read_file,write_file,edit_file,run_command',
        'Auto gets the WHOLE toolset (the missing mode silently got the read-only Plan filter)',
    );
    eq(Engine.toolsForMode('plan', defs).map((d) => d.function.name).join(','), 'read_file', 'Plan is still read-only');

    // End to end: an Auto-mode run must actually be able to write a file.
    const result = (await handlers.runTurn({
        conversationId: 'conv-auto',
        messages: [{ role: 'user', content: 'Write it.' }],
        tools: defs,
        mode: 'auto',
        projectRoot: '/proj',
        verify: false,
        executor: 'default',
    })) as { messages: Array<{ replayTurns?: Array<{ results: string[] }> }> };
    ok(
        result.messages[0].replayTurns![0].results[0].startsWith('Wrote src/a.ts'),
        'an Auto-mode write_file really executes (it was blocked as a read-only mode before)',
    );
    eq(fileWrites.length, 1, 'the file reached the bridge');
    const autoPrompt = chat.runTurnCalls[0].messages as Array<{ content: string }>;
    ok(autoPrompt[0].content.includes('AUTO mode'), 'the Auto-mode prompt branch is included');
    ok(autoPrompt[0].content.includes('approved automatically'), 'Auto tells the model commands need no approval');
}

// ── 10b. Ask mode: FULL read-only investigation, mutations blocked ────────────
// The regression this locks: ASK_TOOL_NAMES was a tiny "research tools only"
// set (web_search/web_fetch/request_agent_mode/end_conversation) — no file,
// board, or terminal tools. An Ask-mode agent literally could not read a file
// or list a directory, so it begged the user to switch modes just to
// investigate, which is exactly what Ask mode exists to avoid. Ask now gets
// the same read-only toolset as Plan PLUS run_command, which the read-only
// gate restricts to non-mutating commands.
{
    console.log('modes — Ask gets the FULL read-only toolset + read-only shell commands, mutations blocked');
    const chat: MockChat = {
        runTurnCalls: [],
        toolCall: null,
        finalContent: 'ok',
        failTscOnce: false,
        tscCalls: 0,
    };
    const { handlers, sandbox } = bootService(chat);
    const Engine = sandbox.CodeEngine as {
        toolsForMode: (m: string, defs: unknown[]) => Array<{ function: { name: string } }>;
        commandBlockReason: (cmd: string) => string | null;
        gateToolCalls: (
            calls: unknown[],
            mode: string,
        ) => { blocked: boolean; results: Array<{ call: unknown; result: string } | null> } | null;
    };

    // The realistic caller surface: read tools, write tools, board tools, web
    // tools, the escape hatch, and the shell.
    const defs = [
        'read_file', 'file_info', 'list_dir', 'search', 'agents_index', 'read_agents_section',
        'write_file', 'edit_file', 'run_command', 'get_board', 'list_boards', 'move_card',
        'create_card', 'web_search', 'web_fetch', 'agent_http_request', 'request_agent_mode',
        'end_conversation', 'ask_question', 'update_plan', 'propose_task',
    ].map((name) => ({
        type: 'function',
        function: { name, description: name, parameters: { type: 'object', properties: {} } },
    }));

    const askNames = Engine.toolsForMode('ask', defs).map((d) => d.function.name);
    for (const readTool of [
        'read_file', 'file_info', 'list_dir', 'search', 'agents_index', 'read_agents_section',
        'get_board', 'list_boards', 'web_search', 'web_fetch', 'agent_http_request',
        'request_agent_mode', 'end_conversation', 'ask_question', 'update_plan',
    ]) {
        ok(askNames.includes(readTool), `Ask mode advertises the read tool ${readTool}`);
    }
    ok(askNames.includes('run_command'), 'Ask mode advertises run_command (read-only commands only)');
    for (const writeTool of ['write_file', 'edit_file', 'move_card', 'create_card', 'propose_task']) {
        ok(!askNames.includes(writeTool), `Ask mode does NOT advertise the mutating tool ${writeTool}`);
    }
    // Plan is unchanged: read tools yes, run_command no.
    const planNames = Engine.toolsForMode('plan', defs).map((d) => d.function.name);
    ok(planNames.includes('read_file') && planNames.includes('get_board'), 'Plan still advertises read tools');
    ok(!planNames.includes('run_command'), 'Plan still has no shell');
    ok(!planNames.includes('write_file'), 'Plan still excludes write_file');

    // The Ask shell gate: read-only commands pass, mutating/risky ones block.
    eq(Engine.commandBlockReason('git status'), null, 'git status is read-only');
    eq(Engine.commandBlockReason('ls -la src'), null, 'ls is read-only');
    eq(Engine.commandBlockReason('grep -n foo src/app.ts'), null, 'grep is read-only');
    eq(Engine.commandBlockReason('npx tsc --noEmit'), null, 'npx tsc --noEmit is read-only');
    ok(Engine.commandBlockReason('git commit -m x') !== null, 'git commit is mutating');
    ok(Engine.commandBlockReason('rm -rf src') !== null, 'rm is risky');
    ok(Engine.commandBlockReason('npm install') !== null, 'npm install is mutating');
    ok(Engine.commandBlockReason('git status && rm -rf src') !== null, 'a compound command is tainted by its risky segment');
    ok(Engine.commandBlockReason('echo hi > out.txt') !== null, 'a redirect into a file is mutating');
    ok(Engine.commandBlockReason('echo hi 2>&1 | tail -1') === null, 'descriptor redirects are not file writes');

    // End to end: a READ-ONLY command in Ask mode really runs (unasked).
    const readOnlyChat: MockChat = {
        runTurnCalls: [],
        toolCall: { id: 'call_ask_readonly', function: { name: 'run_command', arguments: { command: 'git status' } } },
        finalContent: 'On main.',
        failTscOnce: false,
        tscCalls: 0,
    };
    const readOnlyBoot = bootService(readOnlyChat);
    const readOnlyRun = (await readOnlyBoot.handlers.runTurn({
        conversationId: 'conv-ask-readonly',
        messages: [{ role: 'user', content: 'What branch are we on?' }],
        tools: defs,
        mode: 'ask',
        projectRoot: '/proj',
        verify: false,
        executor: 'default',
    })) as { messages: Array<{ replayTurns?: Array<{ toolCalls: Array<{ name: string }>; results: string[] }> }> };
    eq(
        readOnlyRun.messages[0].replayTurns![0].results[0],
        '$ git status\n(no output)\n(exit code 0)',
        'an Ask-mode read-only command really executes',
    );
    eq(readOnlyBoot.terminalRuns.length, 1, 'the read-only command reached the bridge terminal');
    eq(readOnlyBoot.terminalRuns[0], 'git status', 'the exact read-only command ran');

    // End to end: a MUTATING command in Ask mode is blocked — the blocked
    // result + banner event, and the terminal is never touched.
    const mutatingChat: MockChat = {
        runTurnCalls: [],
        toolCall: { id: 'call_ask_mut', function: { name: 'run_command', arguments: { command: 'git commit -m x' } } },
        finalContent: 'Tried.',
        failTscOnce: false,
        tscCalls: 0,
    };
    const mutatingBoot = bootService(mutatingChat);
    const mutatingRun = (await mutatingBoot.handlers.runTurn({
        conversationId: 'conv-ask-mutating',
        messages: [{ role: 'user', content: 'Commit it.' }],
        tools: defs,
        mode: 'ask',
        projectRoot: '/proj',
        verify: false,
        executor: 'default',
    })) as { messages: Array<{ replayTurns?: Array<{ toolCalls: Array<{ name: string }>; results: string[] }> }> };
    const blockedResult = mutatingRun.messages[0].replayTurns![0].results[0];
    ok(blockedResult.startsWith('Blocked: "run_command"'), 'the mutating command got the blocked result');
    ok(blockedResult.includes('mutates the repository'), 'the blocked result names the reason');
    ok(blockedResult.includes('request_agent_mode'), 'the blocked result points at the escape hatch');
    eq(mutatingBoot.terminalRuns.length, 0, 'the mutating command NEVER reached the terminal');
    ok(
        mutatingBoot.progressEvents.some(
            (ev) => (ev as { kind?: string; blocked?: boolean }).kind === 'toolResult' &&
                (ev as { blocked?: boolean }).blocked === true,
        ),
        'the blocked toolResult event (blocked: true) is published — the host shows the switch-to-Agent banner',
    );

    // End to end: a write_file in Ask mode is still blocked (unchanged).
    const writeChat: MockChat = {
        runTurnCalls: [],
        toolCall: { id: 'call_ask_write', function: { name: 'write_file', arguments: { path: 'src/a.ts', content: 'x' } } },
        finalContent: 'Tried.',
        failTscOnce: false,
        tscCalls: 0,
    };
    const writeBoot = bootService(writeChat);
    const writeRun = (await writeBoot.handlers.runTurn({
        conversationId: 'conv-ask-write',
        messages: [{ role: 'user', content: 'Write it.' }],
        tools: defs,
        mode: 'ask',
        projectRoot: '/proj',
        verify: false,
        executor: 'default',
    })) as { messages: Array<{ replayTurns?: Array<{ results: string[] }> }> };
    ok(
        writeRun.messages[0].replayTurns![0].results[0].startsWith('Blocked: "write_file"'),
        'an Ask-mode write_file is still blocked',
    );
    eq(writeBoot.fileWrites.length, 0, 'the write never reached the bridge');

    // The batch gate agrees: a read-only command is allowed, a mutating one is
    // blocked, and a write tool is blocked.
    const call = (name: string, args: Record<string, unknown>) => ({ function: { name, arguments: args } });
    eq(
        Engine.gateToolCalls([call('run_command', { command: 'git status' }), call('read_file', { path: 'a.ts' })], 'ask'),
        null,
        'gateToolCalls allows a batch of read-only Ask calls',
    );
    const gated = Engine.gateToolCalls(
        [call('run_command', { command: 'git commit -m x' }), call('write_file', { path: 'a.ts', content: 'x' })],
        'ask',
    );
    ok(gated !== null && gated.blocked, 'gateToolCalls blocks the mutating batch');
    ok(
        gated!.results[0] !== null && String(gated!.results[0]!.result).startsWith('Blocked: "run_command"'),
        'the mutating command gets the blocked result',
    );
    ok(
        gated!.results[1] !== null && String(gated!.results[1]!.result).startsWith('Blocked: "write_file"'),
        'the write tool gets the blocked result',
    );

    // The Ask system prompt tells the model it CAN investigate — and never
    // tells it to switch modes for read-only work.
    const askPrompt = (await handlers.buildSystemPrompt({ mode: 'ask', projectRoot: '/proj', hostOs: 'macos' })) as string;
    ok(askPrompt.includes('ASK mode'), 'the Ask-mode prompt branch is included');
    ok(askPrompt.includes('read_file, search, list_dir, file_info'), 'the Ask prompt names the file tools');
    ok(askPrompt.includes('READ-ONLY shell commands'), 'the Ask prompt names the read-only shell');
    ok(!askPrompt.includes('no file or terminal tools'), 'the Ask prompt no longer claims there are no file/terminal tools');
    ok(askPrompt.includes('run_command cwd: /proj'), 'the Ask project block promises the shell (read-only commands)');
    const planPrompt = (await handlers.buildSystemPrompt({ mode: 'plan', projectRoot: '/proj', hostOs: 'macos' })) as string;
    ok(!planPrompt.includes('run_command cwd:'), 'the Plan project block still does not promise a shell');
}

// ── 11. Tool-registry validation is OFF in caller-executor mode ─────────────
{
    console.log('tool-registry validation — a caller-executor app is not validated against the SERVICE\'s handlers');
    const chat: MockChat = { runTurnCalls: [], toolCall: null, finalContent: 'ok', failTscOnce: false, tscCalls: 0 };
    const originalWarn = console.warn;
    const warned: string[] = [];
    console.warn = (msg?: unknown) => {
        warned.push(String(msg));
    };
    try {
        const { handlers, progressEvents } = bootService(chat);
        // Create mode's OWN tools: the app executes them itself, so the service
        // having no handler is not a defect — warning about them trained the
        // reader to ignore the warning that matters.
        await handlers.runTurn({
            conversationId: 'conv-caller-registry',
            messages: [{ role: 'user', content: 'hi' }],
            tools: ['publish_app', 'publish_to_store', 'preview_check', 'search_docs'].map((name) => ({
                type: 'function',
                function: { name, description: name, parameters: { type: 'object', properties: {} } },
            })),
            mode: 'agent',
            executor: 'caller',
            verify: false,
        });
        eq(warned.filter((m) => m.includes('WARNING')).length, 0, 'no false missing-handler warning in caller mode');
        eq(
            progressEvents.filter((ev) => (ev as { kind?: string }).kind === 'status').length,
            0,
            'and no status event blaming the app for its own tools',
        );
    } finally {
        console.warn = originalWarn;
    }
}

// ── 12. Engine-owned tools: advertised, and executed by the SERVICE ─────────
{
    console.log('engine-owned tools — spawn_subagents/worktree_status reach the model and the service runs them');
    const chat: MockChat = {
        runTurnCalls: [],
        toolCall: { id: 'call_wt', function: { name: 'worktree_status', arguments: {} } },
        finalContent: 'Checked.',
        failTscOnce: false,
        tscCalls: 0,
    };
    const { handlers, progressEvents } = bootService(chat);
    const callerDefs = ['read_file', 'create_worktree', 'list_worktrees', 'spawn_subagent'].map((name) => ({
        type: 'function',
        function: { name, description: name, parameters: { type: 'object', properties: {} } },
    }));

    // Caller-executor mode: the injected tool must NOT be sent to the caller
    // (which never advertised it and would never answer), and must still run.
    const result = (await handlers.runTurn({
        conversationId: 'conv-injected',
        messages: [{ role: 'user', content: 'How are the worktrees?' }],
        tools: callerDefs,
        mode: 'orchestrate',
        projectRoot: '/proj',
        executor: 'caller',
        verify: false,
    })) as { messages: Array<{ replayTurns?: Array<{ results: string[] }> }> };

    const advertised = (chat.runTurnCalls[0].tools as Array<{ function: { name: string } }>).map((d) => d.function.name);
    ok(advertised.includes('worktree_status'), 'worktree_status is advertised to the model');
    ok(advertised.includes('spawn_subagents'), 'spawn_subagents is advertised to the model in orchestrate mode');
    eq(
        progressEvents.filter((ev) => (ev as { kind?: string }).kind === 'toolRequest').length,
        0,
        'an INJECTED tool is never delegated to the caller (it has no handler for it)',
    );
    const wtResult = result.messages[0].replayTurns![0].results[0];
    ok(
        wtResult.includes('No worktrees created by this engine'),
        `the SERVICE executed worktree_status (got: ${wtResult.slice(0, 80)})`,
    );
}

// ── 13. Caller-executor mode keeps the read cache + edit-retry breaker ──────
{
    console.log('caller executor — duplicate reads collapse and 3 failed edits trip the breaker');
    // ONE tool batch: two read_file calls for the same path (spelled two ways)
    // plus four failed edit_file calls, every one answered by the "caller".
    // Before the fix the caller path consulted NEITHER mechanism: the duplicate
    // read spent its full content again, and the failures were recorded under
    // the raw argument while the breaker checks the resolved path — so the
    // fourth malformed edit sailed through.
    const batch = [
        { id: 'c1', function: { name: 'read_file', arguments: { path: 'src/a.ts' } } },
        { id: 'c2', function: { name: 'read_file', arguments: { path: './src/a.ts' } } },
        { id: 'c3', function: { name: 'edit_file', arguments: { path: 'src/a.ts', old_string: 'x', new_string: 'y' } } },
        { id: 'c4', function: { name: 'edit_file', arguments: { path: './src/a.ts', old_string: 'x', new_string: 'y' } } },
        { id: 'c5', function: { name: 'edit_file', arguments: { path: 'src/a.ts', old_string: 'x', new_string: 'y' } } },
        { id: 'c6', function: { name: 'edit_file', arguments: { path: 'src/a.ts', old_string: 'x', new_string: 'y' } } },
    ];
    const answers: Record<string, string> = {
        read_file: 'L1: line one\nL2: line two',
        edit_file: 'Error: old_string not found in src/a.ts. (closest match near line 7)',
    };
    const chat: MockChat = {
        runTurnCalls: [],
        toolCall: null,
        toolCalls: batch,
        finalContent: 'Done.',
        failTscOnce: false,
        tscCalls: 0,
    };
    const booted = bootService(chat);
    // Stand in for the calling app: answer every published toolRequest.
    const originalSet = booted.chatoss.data.set;
    booted.chatoss.data.set = (async (key: string, value: unknown) => {
        const out = await originalSet(key, value);
        const ev = value as { kind?: string; id?: string; callId?: string; name?: string };
        if (ev.kind === 'toolRequest') {
            void booted.handlers.answer({ id: ev.id, callId: ev.callId, value: answers[ev.name ?? ''] ?? 'ok' });
        }
        return out;
    }) as typeof originalSet;

    const runResult = (await booted.handlers.runTurn({
        conversationId: 'conv-cache',
        messages: [{ role: 'user', content: 'Read then edit.' }],
        tools: ['read_file', 'edit_file'].map((name) => ({
            type: 'function',
            function: { name, description: name, parameters: { type: 'object', properties: {} } },
        })),
        mode: 'agent',
        projectRoot: '/proj',
        executor: 'caller',
        verify: false,
        maxRounds: 1,
    })) as { messages: Array<{ replayTurns?: Array<{ results: string[] }> }> };

    const results = runResult.messages[0].replayTurns![0].results;
    eq(results.length, batch.length, 'every call in the batch produced a result');
    ok(results[0].startsWith('L1: line one'), "the first read returns the caller's content");
    ok(
        results[1].startsWith('[unchanged since prior read this turn: /proj/src/a.ts'),
        `the DUPLICATE read collapses to the cache hit (got: ${results[1].slice(0, 70)})`,
    );
    ok(results[2].startsWith('Error: old_string not found'), 'edit 1 fails');
    ok(results[3].startsWith('Error: old_string not found'), 'edit 2 fails (same file, other spelling)');
    ok(results[4].startsWith('Error: old_string not found'), 'edit 3 fails');
    ok(
        results[5].startsWith('Stop guessing edits to /proj/src/a.ts'),
        `the 4th edit trips the circuit breaker (got: ${results[5].slice(0, 80)})`,
    );
    ok(
        booted.progressEvents.some((ev) => (ev as { breaker?: boolean }).breaker === true),
        'the breaker is reported on the progress channel',
    );

    console.log('default executor — a read_file CLEARS the breaker (the keys used to disagree)');
    // 🔴 The default executor records edit failures under the RESOLVED path
    // while the loop recorded a read_file "success" under the RAW argument, so
    // the recovery read the breaker message demands never actually cleared it —
    // the next edit was refused forever. Same batch, service executor: three
    // failing edits, the recovery read, then an edit that must reach the file.
    const defaultBatch = [
        { id: 'd1', function: { name: 'edit_file', arguments: { path: 'src/a.ts', old_string: 'zzz', new_string: 'y' } } },
        { id: 'd2', function: { name: 'edit_file', arguments: { path: 'src/a.ts', old_string: 'zzz', new_string: 'y' } } },
        { id: 'd3', function: { name: 'edit_file', arguments: { path: 'src/a.ts', old_string: 'zzz', new_string: 'y' } } },
        { id: 'd4', function: { name: 'read_file', arguments: { path: 'src/a.ts' } } },
        { id: 'd5', function: { name: 'edit_file', arguments: { path: 'src/a.ts', old_string: 'zzz', new_string: 'y' } } },
    ];
    const chat2: MockChat = {
        runTurnCalls: [],
        toolCall: null,
        toolCalls: defaultBatch,
        finalContent: 'Done.',
        failTscOnce: false,
        tscCalls: 0,
    };
    const defaultRun = (await bootService(chat2).handlers.runTurn({
        conversationId: 'conv-breaker-default',
        messages: [{ role: 'user', content: 'Edit it.' }],
        tools: ['read_file', 'edit_file'].map((name) => ({
            type: 'function',
            function: { name, description: name, parameters: { type: 'object', properties: {} } },
        })),
        mode: 'agent',
        projectRoot: '/proj',
        executor: 'default',
        verify: false,
        maxRounds: 1,
    })) as { messages: Array<{ replayTurns?: Array<{ results: string[] }> }> };
    const defaultResults = defaultRun.messages[0].replayTurns![0].results;
    ok(defaultResults[2].startsWith('Error: old_string not found'), 'the third edit fails (breaker not yet tripped)');
    ok(defaultResults[3].startsWith('L1: line one'), 'the recovery read returns content');
    ok(
        defaultResults[4].startsWith('Error: old_string not found'),
        `the edit AFTER the recovery read reaches the file again (got: ${defaultResults[4].slice(0, 80)})`,
    );
}

// ── 14. Progress events: ephemeral vs durable channels ─────────────────────
{
    console.log('progress — tokens go through data.publish (no SQLite row per token), done/plan through data.set');
    const chat: MockChat = {
        runTurnCalls: [],
        toolCall: { id: 'call_p', function: { name: 'update_plan', arguments: { steps: [{ title: 's', status: 'pending' }] } } },
        finalContent: 'ok',
        failTscOnce: false,
        tscCalls: 0,
    };
    const { handlers, publishChannel } = bootService(chat);
    await handlers.runTurn({
        conversationId: 'conv-publish',
        messages: [{ role: 'user', content: 'hi' }],
        tools: [
            { type: 'function', function: { name: 'update_plan', description: 'p', parameters: { type: 'object', properties: {} } } },
        ],
        mode: 'agent',
        projectRoot: '/proj',
        verify: false,
        executor: 'default',
    });
    const via = (kind: string): string[] => publishChannel.filter((c) => c.kind === kind).map((c) => c.via);
    ok(via('token').length > 0, 'tokens were published');
    eq(Array.from(new Set(via('token'))).join(','), 'publish', 'every token went through data.publish');
    eq(Array.from(new Set(via('toolCall'))).join(','), 'publish', 'tool calls are ephemeral too');
    eq(Array.from(new Set(via('toolResult'))).join(','), 'publish', 'tool results are ephemeral too');
    // Durable: a late subscriber must still be able to recover these.
    eq(Array.from(new Set(via('plan'))).join(','), 'set', 'the plan is PERSISTED (data.set)');
    eq(Array.from(new Set(via('done'))).join(','), 'set', 'the terminal done event is PERSISTED');
    eq(Array.from(new Set(via('assistantMessage'))).join(','), 'set', 'assistant messages are PERSISTED');

    console.log('progress — an older host with no data.publish still streams (fallback to data.set)');
    const chat2: MockChat = { runTurnCalls: [], toolCall: null, finalContent: 'ok', failTscOnce: false, tscCalls: 0 };
    const old = bootService(chat2, { dataPublish: false });
    await old.handlers.runTurn({
        conversationId: 'conv-old-host',
        messages: [{ role: 'user', content: 'hi' }],
        tools: [],
        mode: 'agent',
        verify: false,
    });
    const tokenViaOld = old.publishChannel.filter((c) => c.kind === 'token');
    ok(tokenViaOld.length > 0, 'tokens still stream on a host with no data.publish');
    eq(Array.from(new Set(tokenViaOld.map((c) => c.via))).join(','), 'set', 'they fall back to data.set');
    ok(
        old.progressEvents.some((ev) => (ev as { kind?: string }).kind === 'done'),
        'the run still completes on the older host',
    );
}

console.log(`engineService.test.ts: ${passed} assertions passed`);
