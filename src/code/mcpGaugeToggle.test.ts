// Run: npx tsx src/code/mcpGaugeToggle.test.ts
//
// Regression test for the "toggle off an MCP server → the gauge's Tool
// definitions count doesn't drop" bug. The Code gauge's tokenUsage memo prices
// the next request through assembleCodeTools() + estimateToolDefTokens(), but
// the memo had NO dependency on the MCP runtime: toggling a server off in the
// gauge popover (setMcpEnabled) rebuilt the runtime's tool snapshot without
// ever re-running the memo, so the count stayed stale while the request —
// assembled fresh at send — already dropped the server's schemas.
//
// This test loads the REAL src/lib/mcpRuntime.ts and src/code/codeAgentTools.ts
// (bundled together so they share ONE runtime singleton, exactly as in the
// app) with only the OS collaborators stubbed (the MCP protocol layer, the
// global tools store, react, the Tauri bridge), then drives the exact failing
// scenario:
//   add a ready MCP server → assembleCodeTools + estimateToolDefTokens include
//   its schemas → setMcpEnabled(id, false) → the count drops by exactly that
//   contribution → setMcpEnabled(id, true) → it returns.
// The token math is the real lib/context.ts estimateToolDefTokens, so the test
// prices real schemas. (The React subscription that re-runs the memo on
// mcpRuntime.notify is the one-line dep added in useChat.ts; this test
// locks the dataflow it depends on — the shared assembly must be a pure
// function of the current enabled set.)

import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { estimateToolDefTokens } from '../lib/context';

// The bundle entry resolves its imports against THIS file's src/ (not cwd), so
// the test compiles the worktree's sources even when run from another checkout
// that owns the node_modules.
const SRC_DIR = join(fileURLToPath(new URL('.', import.meta.url)), '..');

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

// ── The fake MCP server ───────────────────────────────────────────────────────

const FAKE_TOOLS = [
    {
        name: 'search_repos',
        description: 'Search GitHub repositories by keyword.',
        inputSchema: {
            type: 'object',
            properties: { query: { type: 'string', description: 'The search query.' } },
            required: ['query'],
        },
    },
    {
        name: 'create_issue',
        description: 'Create a GitHub issue in a repository.',
        inputSchema: {
            type: 'object',
            properties: {
                title: { type: 'string', description: 'Issue title.' },
                body: { type: 'string', description: 'Issue body.' },
            },
            required: ['title'],
        },
    },
];

// ── The loader ────────────────────────────────────────────────────────────────
// Compile the REAL mcpRuntime + codeAgentTools into ONE bundle (so they share
// the one runtime singleton, as in the app) with the OS collaborators left as
// require() calls, and run it in a vm realm whose require serves the stubs.

const loadRuntime = () => {
    const stubs: Record<string, unknown> = {
        // The MCP protocol layer (lib/mcp.ts) — the OS bridge. The handshake is
        // not the subject; a fake ready session with two tools is.
        './mcp': {
            slugify: (name: string): string => {
                const slug = name
                    .toLowerCase()
                    .replace(/[^a-z0-9]+/g, '_')
                    .replace(/^_+|_+$/g, '')
                    .slice(0, 16);
                return slug || 'server';
            },
            loadMcpConnections: async (): Promise<unknown[]> => [],
            saveMcpConnections: async (): Promise<void> => undefined,
            openMcpSession: async () => ({
                session: {
                    transport: { kind: 'stdio', command: 'npx', args: [] },
                    httpSessionId: null,
                    stdioSessionId: 'fake-session',
                    nextRequestId: 1,
                },
                serverInfo: { name: 'GitHub', version: '1.0' },
                tools: FAKE_TOOLS,
            }),
            closeMcpSession: (): void => undefined,
            listMcpTools: async () => FAKE_TOOLS,
            callMcpTool: async () => ({ result: 'ok', isError: false }),
        },
        // The global tools store — MCP tools sync into it on every notify; the
        // store itself is not the subject.
        './globalToolsStore': {
            registerTool: async (): Promise<void> => undefined,
            unregisterTool: (): void => undefined,
        },
        '../lib/globalToolsStore': {
            registerTool: async (): Promise<void> => undefined,
            unregisterTool: (): void => undefined,
            appToolDefinitions: (): unknown[] => [],
            isAppToolName: (): boolean => false,
        },
        react: { useSyncExternalStore: (_subscribe: unknown, getSnapshot: () => unknown) => getSnapshot() },
        '@tauri-apps/api/core': {
            invoke: async (): Promise<never> => {
                throw new Error('Tauri not available in test');
            },
        },
    };
    const entry = [
        "import * as mcpRuntime from './lib/mcpRuntime';",
        "import { assembleCodeTools } from './code/codeAgentTools';",
        'export { mcpRuntime, assembleCodeTools };',
    ].join('\n');
    const built = buildSync({
        stdin: { contents: entry, resolveDir: SRC_DIR, sourcefile: 'mcpGaugeToggle-entry.ts' },
        bundle: true,
        write: false,
        format: 'cjs',
        platform: 'node',
        target: 'node18',
        external: Object.keys(stubs),
        supported: { 'dynamic-import': false },
        logLevel: 'silent',
    });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const ctx: Record<string, any> = {
        console,
        setTimeout,
        clearTimeout,
        setInterval,
        clearInterval,
        require: (id: string) => {
            if (id in stubs) return stubs[id];
            throw new Error(`the test did not stub "${id}"`);
        },
        module: { exports: {} },
    };
    ctx.exports = ctx.module.exports;
    ctx.globalThis = ctx;
    vm.runInContext(built.outputFiles[0].text, vm.createContext(ctx), { filename: 'mcpGaugeToggle-entry.ts' });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    return ctx.module.exports as { mcpRuntime: any; assembleCodeTools: any };
};

// ── The failing scenario ──────────────────────────────────────────────────────

const main = async (): Promise<void> => {
    const { mcpRuntime, assembleCodeTools } = loadRuntime();

    // Agent mode (readOnly: false) — the mode that advertises MCP tools.
    const opts = {
        readOnly: false,
        kanbanEnabled: false,
        boardAttached: false,
        webSearch: false,
        isCloud: false,
        isOpenRouter: false,
    };

    // 1. Add a ready MCP server (the Connect app's addMcpConnection path).
    const server = await mcpRuntime.addMcpConnection({
        name: 'GitHub',
        transport: { kind: 'stdio', command: 'npx', args: ['-y', 'fake-mcp'] },
    });
    eq(server.status, 'ready', 'the fake MCP server connects ready');
    eq(server.tools.length, 2, 'the fake MCP server lists 2 tools');

    // 2. Its schemas are advertised, namespaced mcp_<slug>_<tool>.
    const mcpDefs = mcpRuntime.mcpToolDefinitions();
    eq(mcpDefs.length, 2, "the runtime advertises the server's 2 tool definitions");
    eq(mcpDefs[0].function.name, 'mcp_github_search_repos', 'tool names are namespaced mcp_github_*');

    // 3. The shared assembly includes them, and the real token estimator prices
    //    them (this is exactly what the gauge memo computes).
    const namesOn = assembleCodeTools(opts).map((def: { function: { name: string } }) => def.function.name);
    ok(
        namesOn.includes('mcp_github_search_repos') && namesOn.includes('mcp_github_create_issue'),
        'assembleCodeTools advertises the MCP tools while the server is enabled',
    );
    const mcpContribution = estimateToolDefTokens(mcpDefs);
    ok(mcpContribution > 0, `the MCP schemas price at ${mcpContribution} tokens (real estimateToolDefTokens)`);
    const toolTokensOn = estimateToolDefTokens(assembleCodeTools(opts));

    // 4. Toggle the server OFF — the exact call the gauge popover's switch makes.
    const toggledOff = await mcpRuntime.setMcpEnabled(server.connection.id, false);
    eq(toggledOff, true, 'setMcpEnabled(id, false) succeeds');
    eq(mcpRuntime.mcpToolDefinitions().length, 0, "the runtime snapshot drops the server's tools instantly");
    const namesOff = assembleCodeTools(opts).map((def: { function: { name: string } }) => def.function.name);
    ok(
        !namesOff.includes('mcp_github_search_repos') && !namesOff.includes('mcp_github_create_issue'),
        'assembleCodeTools no longer advertises the MCP tools',
    );
    const toolTokensOff = estimateToolDefTokens(assembleCodeTools(opts));
    // The drop is the MCP contribution up to ±1 token: estimateToolDefTokens
    // ceils each JSON blob separately, so ceil(A/3.5) − ceil(B/3.5) can differ
    // from ceil((A−B)/3.5) by one.
    ok(
        Math.abs(toolTokensOff - (toolTokensOn - mcpContribution)) <= 1,
        `the Tool definitions count drops by the MCP contribution when toggled off ` +
            `(${toolTokensOn} → ${toolTokensOff}, contribution ${mcpContribution})`,
    );

    // 5. Toggle it back ON — the count must return.
    const toggledOn = await mcpRuntime.setMcpEnabled(server.connection.id, true);
    eq(toggledOn, true, 'setMcpEnabled(id, true) succeeds');
    eq(mcpRuntime.mcpToolDefinitions().length, 2, "the runtime snapshot restores the server's tools");
    const toolTokensBack = estimateToolDefTokens(assembleCodeTools(opts));
    eq(toolTokensBack, toolTokensOn, 'the Tool definitions count returns when toggled back on');

    // 6. The gauge's own subscription sees the same snapshot the assembly reads
    //    (useMcpTools() === mcpToolDefinitions() — the dep added in useChat).
    eq(
        mcpRuntime.useMcpTools(),
        mcpRuntime.mcpToolDefinitions(),
        'useMcpTools() returns the same snapshot the shared assembly reads',
    );

    // 7. Read-only (Plan/Ask) chats NEVER advertise MCP tools — even with the
    //    server enabled and ready. This is the state the "I attached the
    //    server but the agent says it has no access" report ran into: that
    //    conversation was in Plan mode, where the whole MCP family is withheld
    //    (it can mutate systems outside the project — see assembleCodeTools).
    //    The gauge popover and the read-only prompt hints now say so up front;
    //    this pins the assembly side, so a future tweak can't quietly hand
    //    read-only chats schemas their callers will refuse to execute.
    const readOnlyNames = assembleCodeTools({ ...opts, readOnly: true }).map(
        (def: { function: { name: string } }) => def.function.name,
    );
    ok(
        !readOnlyNames.some((name: string) => name.startsWith('mcp_')),
        'read-only never advertises MCP tools even when the server is enabled and ready',
    );
    ok(
        readOnlyNames.includes('request_agent_mode'),
        'read-only advertises request_agent_mode — the one-click switch the hints point to',
    );

    if (failures > 0) {
        console.error(`\n${failures} mcpGaugeToggle assertion(s) failed.`);
        process.exit(1);
    }
    console.log('\nAll mcpGaugeToggle tests passed.');
};

void main();
