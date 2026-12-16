// Run: npx tsx src/lib/appDb.test.ts
//
// 🔴 THIS TEST DRIVES THE SHIPPED ARTIFACTS. The host half is the real
// buildAppBridge (src/lib/appBridge.ts) talking to the real appDbApi.ts over a
// fake window.__TAURI_INTERNALS__.invoke; the app half is the real
// src/lib/appBridgeProxy.js evaluated in a vm realm (the same technique as
// appBridgeProxy.test.ts). Nothing here re-implements bridge logic.
//
// What it pins, and why each bug shipped green:
//   • db.exec dropped its `params` on the floor at every layer (bridge →
//     appDbApi → `conn.execute(&sql, [])`), so a parameterised write failed on
//     placeholder count. The fake invoke below MIMICS rusqlite's placeholder
//     check, so a params-dropping layer fails here instead of at runtime.
//   • window.chatoss.db exposed ONLY open(), while every doc surface and four
//     shipped .aip apps call the FLAT chatoss.db.exec(name, sql, params). The
//     resulting `db.exec is not a function` was swallowed by the apps' own
//     try/catch.
//   • The app id must come from the MANIFEST, never from app args — that is the
//     per-app isolation guarantee.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import vm from 'node:vm';

// ── The fake desktop bridge (installed BEFORE the modules under test load) ───

interface InvokeCall {
    cmd: string;
    args: Record<string, unknown>;
}

type Row = Record<string, unknown>;

const invokeCalls: InvokeCall[] = [];
/** Per (appId, dbName) row storage — the isolation boundary under test. */
const fakeDbs = new Map<string, Row[]>();
const dbKey = (appId: string, name: string): string => `${appId}::${name}`;

const placeholderCount = (sql: string): number => (sql.match(/\?/g) ?? []).length;

/** A deliberately tiny SQL simulator whose ONE strict rule is rusqlite's:
 *  the number of bound values must match the number of '?' placeholders, or the
 *  statement fails before it runs. That is exactly the failure a params-dropping
 *  layer produced in the app ("Wrong number of parameters"). */
const runFakeSql = (
    key: string,
    sql: string,
    params: unknown[],
): { affected: number; rows: Row[] } => {
    const expected = placeholderCount(sql);
    if (expected !== params.length) {
        throw new Error(
            `SQL error: Wrong number of parameters passed to query. Statement expects ${expected}, was given ${params.length}`,
        );
    }
    if (!fakeDbs.has(key)) fakeDbs.set(key, []);
    const rows = fakeDbs.get(key) as Row[];
    const head = sql.trim().slice(0, 6).toUpperCase();
    if (head.startsWith('CREATE')) return { affected: 0, rows: [] };
    if (head.startsWith('INSERT')) {
        const id = params[0] ?? null;
        if (/ON CONFLICT/i.test(sql) && rows.some((r) => r.id === id)) {
            return { affected: 0, rows: [] }; // ON CONFLICT DO NOTHING
        }
        rows.push({ id, owner: params[1] ?? null, at: params[2] ?? null });
        return { affected: 1, rows: [] };
    }
    if (head.startsWith('SELECT')) {
        const found = params.length ? rows.filter((r) => r.id === params[0]) : rows.slice();
        return { affected: 0, rows: found };
    }
    return { affected: 0, rows: [] };
};

const fakeInvoke = async (cmd: string, args: Record<string, unknown> = {}): Promise<unknown> => {
    invokeCalls.push({ cmd, args });
    const appId = String(args.appId ?? '');
    const name = String(args.name ?? '');
    const sql = String(args.sql ?? '');
    // 🔴 `params` arriving as undefined is the BUG under test, not a convenience:
    // treat it as "no parameters" exactly like Rust's bind_params does.
    const params = Array.isArray(args.params) ? (args.params as unknown[]) : [];
    switch (cmd) {
        case 'app_db_open':
            if (!fakeDbs.has(dbKey(appId, name))) fakeDbs.set(dbKey(appId, name), []);
            return name;
        case 'app_db_exec':
            return runFakeSql(dbKey(appId, name), sql, params).affected;
        case 'app_db_query':
            return runFakeSql(dbKey(appId, name), sql, params).rows;
        case 'app_db_close':
            return null;
        default:
            // Everything else the bridge touches at construction time (scoped
            // data load, picked roots, grant load…) — an empty result is fine.
            return [];
    }
};

(globalThis as unknown as { window: unknown }).window = {
    __TAURI_INTERNALS__: { invoke: fakeInvoke },
    addEventListener: () => {},
    removeEventListener: () => {},
    location: { href: 'http://localhost/' },
    navigator: { userAgent: 'node' },
};

// ── Test harness ─────────────────────────────────────────────────────────────

let failures = 0;
const checks: Array<{ name: string; fn: () => Promise<void> | void }> = [];
const check = (name: string, fn: () => Promise<void> | void): void => {
    checks.push({ name, fn });
};

const PROXY_PATH = join(process.cwd(), 'src/lib/appBridgeProxy.js');

interface Posted {
    __chatoss?: string;
    callId?: string;
    namespace?: string;
    method?: string;
    args?: unknown;
}

/** Load the real appBridgeProxy.js into a fake iframe window, with a working
 *  message channel so a host REPLY can be delivered (open() resolves a handle,
 *  which is half of the db surface). */
const loadProxy = (): {
    posted: Posted[];
    run: (code: string) => unknown;
    reply: (callId: string, result: unknown) => void;
} => {
    const source = readFileSync(PROXY_PATH, 'utf8');
    const posted: Posted[] = [];
    const listeners: Array<(event: unknown) => void> = [];
    const parent = { postMessage: (msg: Posted) => posted.push(msg) };
    const win: Record<string, unknown> = {
        addEventListener: (type: string, handler: (event: unknown) => void) => {
            if (type === 'message') listeners.push(handler);
        },
        removeEventListener: () => {},
        postMessage: () => {},
        parent,
        location: { href: 'about:srcdoc' },
        navigator: { userAgent: 'node' },
        document: {
            createElement: () => ({ style: {}, setAttribute: () => {}, appendChild: () => {} }),
            head: { appendChild: () => {} },
            body: { appendChild: () => {} },
            addEventListener: () => {},
            readyState: 'complete',
            getElementById: () => null,
            querySelectorAll: () => [],
        },
        console,
        setTimeout,
        clearTimeout,
        AbortController,
        AbortSignal,
        TextDecoder,
    };
    win.window = win;
    win.self = win;
    win.top = win;
    win.globalThis = win;
    const ctx = vm.createContext(win);
    vm.runInContext(source, ctx, { filename: 'appBridgeProxy.js' });
    return {
        posted,
        run: (code: string) => vm.runInContext(code, ctx),
        reply: (callId: string, result: unknown) => {
            for (const handler of listeners) {
                handler({ source: parent, data: { __chatoss: 'v1', callId, result } });
            }
        },
    };
};

const manifestFor = (id: string, caps: string[]): Record<string, unknown> => ({
    id,
    name: `App ${id}`,
    version: '1.0.0',
    description: 'test app',
    entry: 'index.html',
    capabilities: caps,
    dataStoreRequests: [],
    toolsStoreRequests: [],
});

// ── The host side: params reach the invoke boundary ──────────────────────────

const main = async (): Promise<void> => {
    const { buildAppBridge } = await import('./appBridge');
    const { appDbExec, appDbQuery } = await import('./appDbApi');
    type Manifest = Parameters<typeof buildAppBridge>[0];

    const bridgeFor = (id: string, caps: string[] = ['sqlite']) =>
        buildAppBridge(manifestFor(id, caps) as unknown as Manifest);

    check('appDbApi.appDbExec sends its params over the invoke boundary', async () => {
        invokeCalls.length = 0;
        await appDbExec('com.test.direct', 'notes', 'CREATE TABLE t (id TEXT)');
        const affected = await appDbExec(
            'com.test.direct',
            'notes',
            'INSERT INTO t (id, owner, at) VALUES (?, ?, ?)',
            ['a', 'b', 3],
        );
        assert.equal(affected, 1, 'a parameterised INSERT must reach SQLite with its params bound');
        const insert = invokeCalls.find((c) => c.cmd === 'app_db_exec' && /INSERT/.test(String(c.args.sql)));
        assert.deepEqual(insert?.args.params, ['a', 'b', 3], 'params must be part of the app_db_exec payload');
    });

    check('the FLAT bridge shape binds params end-to-end (exec + query)', async () => {
        const bridge = bridgeFor('com.test.flat');
        await bridge.db.exec('notes', 'CREATE TABLE claims (id TEXT PRIMARY KEY, owner TEXT, at INTEGER)');
        const affected = await bridge.db.exec(
            'notes',
            'INSERT INTO claims (id, owner, at) VALUES (?, ?, ?)',
            ['task-1', 'agent-a', 1755000000000],
        );
        assert.equal(affected, 1, 'db.exec must forward params (this rejected before the fix)');
        const rows = await bridge.db.query('notes', 'SELECT id, owner FROM claims WHERE id = ?', ['task-1']);
        assert.equal(rows.length, 1);
        assert.equal(rows[0].owner, 'agent-a');
    });

    check("the Auto app's atomic-claim dedupe can fire (three '?' + ON CONFLICT)", async () => {
        const bridge = bridgeFor('com.test.claim');
        const sql = 'INSERT INTO claims (id, owner, at) VALUES (?, ?, ?) ON CONFLICT(id) DO NOTHING';
        const first = await bridge.db.exec('runs', sql, ['run-7', 'agent-a', 1]);
        const second = await bridge.db.exec('runs', sql, ['run-7', 'agent-b', 2]);
        assert.equal(first, 1, 'the first claim wins');
        assert.equal(second, 0, 'the duplicate claim affects 0 rows — that 0 IS the dedupe signal');
    });

    check('exec with no params still works (the pre-fix call shape)', async () => {
        const bridge = bridgeFor('com.test.noparams');
        const affected = await bridge.db.exec('notes', "INSERT INTO t (id) VALUES ('literal')");
        assert.equal(affected, 1);
    });

    check('the app id comes from the MANIFEST — an app cannot forge another app id', async () => {
        invokeCalls.length = 0;
        const bridge = bridgeFor('com.test.owner');
        // A malicious app calls with extra arguments hoping one is the app id.
        await (bridge.db.exec as unknown as (...a: unknown[]) => Promise<number>)(
            'notes',
            "INSERT INTO t (id) VALUES ('x')",
            [],
            'com.other.victim',
        );
        const call = invokeCalls.find((c) => c.cmd === 'app_db_exec');
        assert.equal(call?.args.appId, 'com.test.owner', 'the manifest id, never an app-supplied one');
    });

    check('per-app isolation: app B cannot read app A rows from the same db name', async () => {
        const a = bridgeFor('com.test.isolate.a');
        const b = bridgeFor('com.test.isolate.b');
        await a.db.exec('shared', 'INSERT INTO t (id, owner, at) VALUES (?, ?, ?)', ['secret', 'a', 1]);
        const seenByA = await a.db.query('shared', 'SELECT id FROM t');
        const seenByB = await b.db.query('shared', 'SELECT id FROM t');
        assert.equal(seenByA.length, 1, 'the owner sees its own row');
        assert.equal(seenByB.length, 0, 'the other app sees nothing — different (appId, name) namespace');
    });

    check('an app without the sqlite capability is refused at the bridge', async () => {
        const bridge = bridgeFor('com.test.nocap', ['boards']);
        await assert.rejects(
            () => bridge.db.exec('notes', 'SELECT 1'),
            /has not declared the sqlite capability/,
        );
        await assert.rejects(
            () => bridge.db.query('notes', 'SELECT 1'),
            /has not declared the sqlite capability/,
        );
        await assert.rejects(() => bridge.db.open('notes'), /has not declared the sqlite capability/);
    });

    check('appDbQuery normalizes a missing params array (no undefined on the wire)', async () => {
        invokeCalls.length = 0;
        await appDbQuery('com.test.direct', 'notes', 'SELECT 1');
        const call = invokeCalls.find((c) => c.cmd === 'app_db_query');
        assert.deepEqual(call?.args.params, [], 'params must always be an array for Rust');
    });

    // ── The app side: BOTH db shapes exist in the real proxy ─────────────────

    check('the proxy exposes the FLAT db shape apps actually use', () => {
        const { run } = loadProxy();
        assert.equal(run('typeof chatoss.db.exec'), 'function', 'chatoss.db.exec must be a function');
        assert.equal(run('typeof chatoss.db.query'), 'function', 'chatoss.db.query must be a function');
        assert.equal(run('typeof chatoss.db.close'), 'function', 'chatoss.db.close must be a function');
        assert.equal(run('typeof chatoss.db.open'), 'function', 'chatoss.db.open must stay a function');
    });

    check('flat exec/query post [name, sql, params] to the host', () => {
        const { posted, run } = loadProxy();
        run("chatoss.db.exec('notes', 'INSERT INTO t VALUES (?, ?)', ['a', 2])");
        assert.equal(posted[0].namespace, 'db');
        assert.equal(posted[0].method, 'exec');
        assert.equal(
            JSON.stringify(posted[0].args),
            JSON.stringify(['notes', 'INSERT INTO t VALUES (?, ?)', ['a', 2]]),
        );
        run("chatoss.db.query('notes', 'SELECT * FROM t WHERE a = ?', ['a'])");
        assert.equal(posted[1].method, 'query');
        assert.equal(
            JSON.stringify(posted[1].args),
            JSON.stringify(['notes', 'SELECT * FROM t WHERE a = ?', ['a']]),
        );
        run("chatoss.db.close('notes')");
        assert.equal(posted[2].method, 'close');
        assert.equal(JSON.stringify(posted[2].args), JSON.stringify(['notes']));
    });

    check('the HANDLE from open() still works, and now forwards params too', async () => {
        const { posted, run, reply } = loadProxy();
        run('globalThis.__h = null; chatoss.db.open("notes").then(function (h) { globalThis.__h = h; });');
        const openCall = posted[0];
        assert.equal(openCall.method, 'open');
        reply(String(openCall.callId), 'notes');
        await Promise.resolve();
        await Promise.resolve();
        assert.equal(run('typeof __h.exec'), 'function', 'open() must resolve a handle with exec');
        run("__h.exec('INSERT INTO t VALUES (?)', [7])");
        const execCall = posted[1];
        assert.equal(execCall.namespace, 'db');
        assert.equal(execCall.method, 'exec');
        assert.equal(
            JSON.stringify(execCall.args),
            JSON.stringify(['notes', 'INSERT INTO t VALUES (?)', [7]]),
            'the handle binds the db NAME and passes sql + params through',
        );
        run("__h.query('SELECT 1 WHERE a = ?', ['z'])");
        assert.equal(
            JSON.stringify(posted[2].args),
            JSON.stringify(['notes', 'SELECT 1 WHERE a = ?', ['z']]),
        );
        run('__h.close()');
        assert.equal(JSON.stringify(posted[3].args), JSON.stringify(['notes']));
    });

    check('every db method the proxy can call exists on the host db namespace', () => {
        const bridge = bridgeFor('com.test.surface');
        const source = readFileSync(PROXY_PATH, 'utf8');
        // Extract the explicit call('db', '<method>', …) sites from the real proxy.
        const methods = new Set(
            [...source.matchAll(/call\(\s*'db'\s*,\s*'([A-Za-z0-9_]+)'/g)].map((m) => m[1]),
        );
        assert.ok(methods.size >= 4, `expected the proxy to call at least 4 db methods, saw ${[...methods]}`);
        for (const method of methods) {
            assert.equal(
                typeof (bridge.db as unknown as Record<string, unknown>)[method],
                'function',
                `window.chatoss.db.${method} is advertised by the proxy but missing on the host`,
            );
        }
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

    if (failures > 0) {
        console.error(`\n${failures} check(s) failed`);
        process.exit(1);
    }
    console.log('\nall appDb checks passed');
};

console.log('appDb — window.chatoss.db (host bridge + real proxy)');
void main();
