// 🔴 com.chatoss.engine MUST BE SERVED BY THE REAL ENGINE, NOT BY THE FORK.
//
// This is the assertion that makes the unification real rather than merely
// possible. `lib/hostApiHandlers.ts` provides the seam and `lib/engineHostApi.ts`
// the implementation, but neither does anything until App.tsx REGISTERS the
// seven methods. If that registration is ever removed or renamed, the app-to-app
// router silently falls back to `bootHeadless` — which boots the sandboxed
// iframe and runs `lib/engineService/engine.js`, the plain-JS reimplementation
// that is 20 tools behind and has no Launch mode, no PTY and no sub-agent
// management.
//
// 🔴 THAT FALLBACK IS SILENT. Nothing errors: `.aip` apps keep working, they
// just quietly go back to the weaker engine, which is exactly the drift this
// whole migration exists to end. So the registration is pinned here by reading
// App.tsx, the same way `launch::tests::main_rs_manages_launch_server_state`
// pins a `.manage()` line by reading main.rs (AGENTS.md golden rule 11).
//
// WHY engine.js STILL EXISTS. It is now unreachable — every exported method is
// host-served — but it is deliberately NOT deleted in the same change that
// starts routing around it. Deleting it would remove the rollback path: if the
// host path has a bug, reverting is removing one registration, and that only
// works while the fork is still there. It comes out once the .aip apps have been
// confirmed working against the real engine. Until then, `engineParity.test.ts`
// keeps tracking the gap.
//
// Run: npx tsx src/lib/engineServedByHost.test.ts

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ENGINE_SERVICE_ID } from './engineService';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = join(HERE, '..', '..');
const read = (rel: string): string => readFileSync(join(REPO_ROOT, rel), 'utf8');

let n = 0;
const ok = (cond: unknown, msg: string): void => {
    assert.ok(cond, msg);
    n += 1;
};

const APP = read('src/App.tsx');

/** The seven methods the service's manifest exports. */
const EXPORTED = [
    'runTurn',
    'status',
    'cancel',
    'answer',
    'buildSystemPrompt',
    'shouldCompact',
    'compact',
] as const;

// ── 1. 🔴 App.tsx registers the engine's methods with the host router ──────
{
    ok(
        /registerHostApis\(\s*ENGINE_SERVICE_ID/.test(APP),
        '🔴 App.tsx must call registerHostApis(ENGINE_SERVICE_ID, …). Without it every ' +
            'apps.call("com.chatoss.engine", …) falls back to bootHeadless and runs the FORKED ' +
            'plain-JS engine in lib/engineService/engine.js — silently, with no error, 20 tools ' +
            'behind and with no Launch mode. That silent fallback is the entire failure this ' +
            'migration removes.',
    );
    ok(
        /createEngineHostApi\(/.test(APP),
        'App.tsx must build the host API via createEngineHostApi (lib/engineHostApi.ts)',
    );
}

// ── 2. All SEVEN exported methods are served ───────────────────────────────
// A partially-registered service is the worst case: some calls hit the real
// engine and some boot the fork, so an .aip app sees two different engines.
{
    const block = APP.slice(APP.indexOf('registerHostApis('));
    for (const method of EXPORTED) {
        ok(
            new RegExp(`\\b${method}:\\s*\\(`).test(block),
            `🔴 "${method}" is exported by the service manifest but is NOT host-served. ` +
                'A partially-registered service is worse than none: that one method boots the ' +
                'forked iframe engine while its siblings use the real one, so a caller sees two ' +
                'different engines in one conversation.',
        );
    }
}

// ── 3. The manifest and the registration agree ─────────────────────────────
// If a method is added to app.json's apiExports and not registered here, it
// silently routes to the fork. Read the manifest, don't hardcode the list.
{
    const manifest = JSON.parse(read('src/lib/engineService/app.json')) as {
        id: string;
        apiExports?: { name: string }[];
    };
    ok(manifest.id === ENGINE_SERVICE_ID, `app.json id must be ${ENGINE_SERVICE_ID}`);
    const exported = (manifest.apiExports ?? []).map((e) => e.name).sort();
    assert.deepEqual(
        exported,
        [...EXPORTED].sort(),
        '🔴 the service manifest\'s apiExports changed. Every exported method must be host-served ' +
            '(see section 2) — a new export that nobody registers routes straight to the forked ' +
            'engine. Add it to the registration in App.tsx and to EXPORTED here.',
    );
    n += 1;
}

// ── 4. 🔴 The engine reads must go through a REF, not the closure ──────────
// The registration effect is mount-only (it must live for the app's lifetime),
// and a mount-only closure freezes its captured props at their INITIAL values —
// AGENTS.md defect class #1, the bug class this engine keeps producing.
// `codeEngine.runStatusById` captured directly would be the empty object from
// first render forever, so every runTurn would decide the run had already
// finished and return instantly with an empty transcript.
{
    const start = APP.indexOf('const engineHostRef');
    ok(start > 0, 'App.tsx must hold the engine in a ref for the host port (engineHostRef)');
    const block = APP.slice(start, APP.indexOf('registerHostApis('));
    ok(
        /engineHostRef\.current\.runStatusById/.test(block),
        '🔴 runStatus must read engineHostRef.current.runStatusById — reading ' +
            'codeEngine.runStatusById from the mount-only effect closure freezes it at the empty ' +
            'first-render object, so every runTurn returns instantly (defect class #1).',
    );
    ok(
        !/\bcodeEngine\.runStatusById\b/.test(block),
        '🔴 the host port must NOT close over codeEngine.runStatusById directly',
    );
    ok(
        /engineHostRef\.current = codeEngine/.test(APP),
        'the ref must be kept current on every render, or it is just a slower stale closure',
    );
}

// ── 5. The fork is still present as a rollback path, and still tracked ─────
// Deliberate: see the header. When it IS deleted, this section is what should
// be updated — and engineParity.test.ts retired with it.
{
    let forkPresent = true;
    try {
        read('src/lib/engineService/engine.js');
    } catch {
        forkPresent = false;
    }
    if (forkPresent) {
        ok(
            true,
            'engine.js is still present as a rollback path (unreachable — every method is ' +
                'host-served). Delete it once .aip apps are confirmed on the real engine.',
        );
    } else {
        // The fork is gone: the parity ledger's premise is gone with it.
        ok(
            !/from '\.\/engineService\/engine\.js\?raw'/.test(read('src/lib/engineService.ts')),
            'engine.js was deleted but engineService.ts still imports it — the service folder ' +
                'would fail to load.',
        );
    }
}

console.log(`engineServedByHost: ${n} assertions passed — all ${EXPORTED.length} methods host-served.`);
