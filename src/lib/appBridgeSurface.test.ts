// Run: npx tsx src/lib/appBridgeSurface.test.ts
//
// 🔴 THE "ADVERTISED BUT UNHANDLED" KILLER. This test walks the bridge object
// the REAL buildAppBridge() returns for a synthetic manifest and asserts that
// every method the REAL appBridgeProxy.js can call resolves to a function on
// the matching host namespace.
//
// Why it exists: the proxy built terminal.onDegenerateOutput / getDegenerateInfo
// / answerPrompt onto every session handle, and src/code/projectContext.ts
// documented all three for app authors, but appBridge.ts had NO handler for
// any of them. appRuntime.ts's dispatchBridgeCall looks a method up BY NAME on
// the namespace object and throws "Unknown bridge method: terminal.…" when it
// isn't a function — so every call rejected, forever, silently swallowed by the
// calling app's try/catch. A whole class of bug that no type-check can see,
// because the proxy is untyped plain JS by design (Rust include_str!s it).
//
// The method list is EXTRACTED from the shipped proxy source, not hand-written:
// add a `call('ns', 'method', …)` site to appBridgeProxy.js without a host
// handler and this test fails.
//
// It also pins data.publish — the EPHEMERAL publish path (no SQLite write, no
// cross-window broadcast) that high-frequency token streaming needs.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

// ── A fake desktop bridge that RECORDS every invoke ──────────────────────────
// Installed before the modules under test load. Recording is the whole point
// for the data.publish checks: "no SQLite write" means "no invoke".

interface InvokeCall {
    cmd: string;
    args: Record<string, unknown>;
}
const invokeCalls: InvokeCall[] = [];

const fakeInvoke = async (cmd: string, args: Record<string, unknown> = {}): Promise<unknown> => {
    invokeCalls.push({ cmd, args });
    return [];
};

(globalThis as unknown as { window: unknown }).window = {
    __TAURI_INTERNALS__: { invoke: fakeInvoke },
    addEventListener: () => {},
    removeEventListener: () => {},
    location: { href: 'http://localhost/' },
    navigator: { userAgent: 'node' },
};

const PROXY_PATH = join(process.cwd(), 'src/lib/appBridgeProxy.js');

/** Every explicit `call('<namespace>', '<method>', …)` site in the shipped
 *  proxy. Namespaces built with makeProxy() forward ANY method name and so have
 *  no enumerable list — they are checked separately (the namespace object must
 *  exist). */
const proxyCallSites = (source: string): Map<string, Set<string>> => {
    const out = new Map<string, Set<string>>();
    for (const match of source.matchAll(/call\(\s*'([A-Za-z][A-Za-z0-9]*)'\s*,\s*'([A-Za-z][A-Za-z0-9_]*)'/g)) {
        const [, namespace, method] = match;
        if (!out.has(namespace)) out.set(namespace, new Set());
        (out.get(namespace) as Set<string>).add(method);
    }
    return out;
};

/** Every namespace the proxy exposes through the generic forwarder. */
const proxyForwardedNamespaces = (source: string): string[] =>
    [...source.matchAll(/makeProxy\('([A-Za-z][A-Za-z0-9]*)'\)/g)].map((m) => m[1]);

let failures = 0;
const checks: Array<{ name: string; fn: () => Promise<void> | void }> = [];
const check = (name: string, fn: () => Promise<void> | void): void => {
    checks.push({ name, fn });
};

const main = async (): Promise<void> => {
    const { buildAppBridge } = await import('./appBridge');
    const { ALL_CAPABILITIES } = await import('./capabilities');
    type Manifest = Parameters<typeof buildAppBridge>[0];

    const source = readFileSync(PROXY_PATH, 'utf8');

    /** A synthetic manifest that declares EVERYTHING, so a missing method can
     *  never be excused by a capability gate (capabilities change behaviour,
     *  not the shape of the surface). */
    const manifest = (overrides: Record<string, unknown> = {}): Manifest =>
        ({
            id: 'com.test.surface',
            name: 'Surface Test App',
            version: '1.0.0',
            description: 'declares every capability',
            entry: 'index.html',
            capabilities: [...ALL_CAPABILITIES],
            dataStoreRequests: [],
            toolsStoreRequests: [],
            ...overrides,
        }) as unknown as Manifest;

    check('EVERY method the proxy can call exists on its host namespace', () => {
        const bridge = buildAppBridge(manifest()) as unknown as Record<string, unknown>;
        const sites = proxyCallSites(source);
        assert.ok(sites.size >= 8, `expected several namespaces with explicit call sites, saw ${sites.size}`);
        const missing: string[] = [];
        let checked = 0;
        for (const [namespace, methods] of sites) {
            const ns = bridge[namespace];
            if (!ns || typeof ns !== 'object') {
                missing.push(`${namespace} (namespace missing entirely)`);
                continue;
            }
            for (const method of methods) {
                checked += 1;
                // 🔴 This is exactly dispatchBridgeCall's requirement
                // (appRuntime.ts): anything that is not a function on the
                // namespace object rejects with "Unknown bridge method".
                if (typeof (ns as Record<string, unknown>)[method] !== 'function') {
                    missing.push(`${namespace}.${method}`);
                }
            }
        }
        assert.equal(
            missing.length,
            0,
            `advertised by appBridgeProxy.js but NOT handled by buildAppBridge: ${missing.join(', ')}`,
        );
        assert.ok(checked >= 50, `expected to check the whole surface, only saw ${checked} methods`);
    });

    check('every makeProxy namespace exists as an object on the host bridge', () => {
        const bridge = buildAppBridge(manifest()) as unknown as Record<string, unknown>;
        for (const namespace of proxyForwardedNamespaces(source)) {
            const ns = bridge[namespace];
            assert.ok(
                ns && typeof ns === 'object',
                `window.chatoss.${namespace} forwards any method, but the host has no such namespace`,
            );
        }
    });

    check('the three degenerate/prompt terminal methods are handled (the bug this class caught)', async () => {
        const bridge = buildAppBridge(manifest());
        for (const method of ['onDegenerateOutput', 'getDegenerateInfo', 'answerPrompt'] as const) {
            assert.equal(
                typeof bridge.terminal[method],
                'function',
                `terminal.${method} must be a function on the host namespace`,
            );
        }
        // An unknown session id must no-op / resolve null, exactly like
        // write/kill/getScreen do — never throw at the dispatcher.
        assert.equal(await bridge.terminal.getDegenerateInfo('nope'), null);
        assert.equal(await bridge.terminal.answerPrompt('nope', 0), null);
        assert.equal(
            bridge.terminal.onDegenerateOutput('nope', () => {}),
            undefined,
        );
    });

    check('db exposes the FLAT shape (name, sql, params) apps code against', () => {
        const bridge = buildAppBridge(manifest());
        assert.equal(typeof bridge.db.exec, 'function');
        assert.equal(typeof bridge.db.query, 'function');
        assert.equal(typeof bridge.db.close, 'function');
        assert.equal(typeof bridge.db.open, 'function');
        assert.equal(bridge.db.exec.length, 3, 'db.exec takes (name, sql, params?)');
        assert.equal(bridge.db.query.length, 3, 'db.query takes (name, sql, params?)');
    });

    // ── data.publish: the EPHEMERAL path ─────────────────────────────────────

    check('data.publish notifies subscribers and updates the cache', async () => {
        const bridge = buildAppBridge(manifest({ id: 'com.test.publisher', builtIn: true }));
        const seen: unknown[] = [];
        bridge.data.onChanged('engine.progress', (value) => seen.push(value));
        const ok = await bridge.data.publish('engine.progress', { token: 'he' });
        assert.equal(ok, true, 'publish resolves true for a pre-approved app');
        assert.deepEqual(seen, [{ token: 'he' }], 'onChanged subscribers must fire');
        assert.deepEqual(
            bridge.data.get('engine.progress'),
            { token: 'he' },
            'a LATE subscriber must be able to read the last published value',
        );
        await bridge.data.publish('engine.progress', { token: 'hell' });
        assert.equal(seen.length, 2, 'each publish notifies again');
    });

    check('🔴 data.publish performs NO SQLite write and NO cross-window broadcast', async () => {
        const bridge = buildAppBridge(manifest({ id: 'com.test.publisher2', builtIn: true }));
        invokeCalls.length = 0;
        for (let i = 0; i < 25; i += 1) {
            await bridge.data.publish('engine.progress', { i });
        }
        // Give any (incorrect) async persist/emit a chance to land.
        await new Promise((resolve) => setTimeout(resolve, 10));
        assert.deepEqual(
            invokeCalls.map((c) => c.cmd),
            [],
            `publish must not invoke the host at all — 25 publishes made ${invokeCalls.length} invoke(s): ${invokeCalls
                .map((c) => c.cmd)
                .join(', ')}`,
        );
    });

    check('data.set STILL persists — publish is an addition, not a replacement', async () => {
        const bridge = buildAppBridge(manifest({ id: 'com.test.publisher3', builtIn: true }));
        invokeCalls.length = 0;
        await bridge.data.set('engine.durable', { done: true });
        await new Promise((resolve) => setTimeout(resolve, 10));
        assert.ok(
            invokeCalls.some((c) => c.cmd === 'db_upsert'),
            `data.set must write to SQLite; saw: ${invokeCalls.map((c) => c.cmd).join(', ') || '(nothing)'}`,
        );
    });

    check('an EXTERNAL app cannot publish an undeclared key (same gate as set)', async () => {
        const bridge = buildAppBridge(
            manifest({ id: 'com.test.external', builtIn: false, dataStoreRequests: [] }),
        );
        invokeCalls.length = 0;
        assert.equal(await bridge.data.publish('engine.progress', 1), false);
        assert.equal(await bridge.data.set('engine.progress', 1), false);
        assert.deepEqual(invokeCalls.map((c) => c.cmd), [], 'a refused write touches nothing');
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
    console.log('\nall appBridgeSurface checks passed');
};

console.log('appBridgeSurface — every advertised method has a host handler');
void main();
