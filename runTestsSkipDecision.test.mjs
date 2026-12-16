// Unit test for the runner-level node-API skip decision
// (scripts/run-tests.mjs → scripts/testRequirements.mjs).
//
// Run: npx tsx runTestsSkipDecision.test.mjs
// (pure ESM — plain `node runTestsSkipDecision.test.mjs` works too; it lives
// at the project root OUTSIDE src/ on purpose, so the discovered src suite
// stays at its 110 files and this only runs as the explicit self-test.
// Same convention as tsxDevDependency.test.mjs.)
//
// Background: the ESM loader-stitching tests import
// `{ register } from 'node:module'` (node >= 20.6.0). Under this machine's
// ancient /usr/local/bin/node v18.17.0 — which external harnesses resolve
// instead of the nvm dev node — they fail to even LOAD with
//   SyntaxError: The requested module 'node:module' does not provide an
//   export named 'register'
// The runner must SKIP exactly those files, loudly, with exit 0, when (and
// only when) the running node lacks the API.
//
// Unlike the real runner — which can only exercise the branch its own node
// takes — the decision table below is tested on BOTH branches explicitly.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readdirSync, readFileSync, statSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import {
    hasModuleRegister,
    REGISTER_FILES,
    REGISTER_REASON,
    skipReasonFor,
} from './scripts/testRequirements.mjs';

const root = dirname(fileURLToPath(import.meta.url));
const runner = join('scripts', 'run-tests.mjs');
const runRunner = (bin, args) =>
    spawnSync(bin, [runner, ...args], { cwd: root, encoding: 'utf8' });

const realNode = process.version;
const canRegister = hasModuleRegister();
console.log(`skip-decision self-test under ${realNode} (register capable: ${canRegister})`);

// ── 1. Decision table, BOTH branches explicitly ─────────────────────────────
assert.equal(REGISTER_REASON, 'needs node:module register (node >= 20.6)');
for (const f of REGISTER_FILES) {
    assert.equal(
        skipReasonFor(f, false),
        REGISTER_REASON,
        `${f}: must be skipped with the exact reason on a node lacking module.register()`,
    );
    assert.equal(skipReasonFor(f, true), null, `${f}: must RUN (null skip) on a register-capable node`);
    // the implicit branch must agree with the real probe
    assert.equal(skipReasonFor(f), canRegister ? null : REGISTER_REASON, `${f}: implicit probe disagrees with reality`);
}

// Unrelated files are never skipped, on either branch.
for (const f of ['src/code/engineService.test.ts', 'src/lib/appBridgeProxy.test.ts', 'not/a/real.test.ts']) {
    assert.equal(skipReasonFor(f, false), null, `${f}: must never be skipped`);
    assert.equal(skipReasonFor(f, true), null, `${f}: must never be skipped`);
}

// ── 2. Drift guards: the list names real files that really import register ──
const REGISTER_IMPORT_RE = /import\s*\{[^}]*\bregister\b[^}]*\}\s*from\s*['"]node:module['"]/;
const walkTestFiles = (dir) => {
    const out = [];
    for (const entry of readdirSync(dir)) {
        const full = join(dir, entry);
        if (statSync(full).isDirectory()) out.push(...walkTestFiles(full));
        else if (entry.endsWith('.test.ts')) out.push(full);
    }
    return out;
};
const srcTestFiles = walkTestFiles(join(root, 'src'));
for (const f of REGISTER_FILES) {
    assert.ok(existsSync(join(root, f)), `${f}: requirement entry points at a real file`);
    assert.ok(
        REGISTER_IMPORT_RE.test(readFileSync(join(root, f), 'utf8')),
        `${f}: entry is stale — the file no longer imports { register } from 'node:module'`,
    );
}
// and conversely: every src test importing register IS in the list
const allRegisterImporters = srcTestFiles
    .filter((p) => REGISTER_IMPORT_RE.test(readFileSync(p, 'utf8')))
    .map((p) => p.slice(root.length + 1).split('/').join('/'));
assert.deepEqual(
    [...allRegisterImporters].sort(),
    [...REGISTER_FILES].sort(),
    'REGISTER_FILES must stay exactly in sync with the src tests that import register',
);

// ── 3. The runner HONORS the decision (--list wiring, current node) ─────────
const listed = runRunner(process.execPath, ['--list']);
assert.equal(listed.status, 0, '--list exits 0');
const lines = listed.stdout.split('\n').filter((l) => l.trim() !== '');
assert.ok(lines.length >= 100, `discovery found the suite (${lines.length} entries)`);
const skipLines = lines.filter((l) => l.startsWith('  SKIP  '));
assert.equal(skipLines.length, canRegister ? 0 : REGISTER_FILES.length,
    `--list must mark the required files under ${realNode}`);
for (const f of REGISTER_FILES) {
    const hit = lines.filter((l) => l.includes(f));
    assert.equal(hit.length, 1, `${f}: listed exactly once`);
    if (canRegister) {
        assert.ok(!hit[0].startsWith('  SKIP  '), `${f}: nothing skipped on a register-capable node`);
    } else {
        assert.match(hit[0], new RegExp(`^  SKIP  ${f.replace(/[.*+?^${}()|[\\]\\\\]/g, '\\\\$&')} — `));
        assert.ok(hit[0].includes(REGISTER_REASON), `${f}: skip line carries the reason`);
        assert.ok(hit[0].includes(`runner is ${realNode}`), `${f}: skip line names the runner version`);
    }
}

// ── 4. The registered files only (filtered run): fast check of both outcomes ─
// On the current node every registered file must actually RUN and PASS
// (nothing skipped, exit 0). On an API-less node the runner must skip all of
// them with the printed reason and STILL exit 0 (only declared skips).
const current = runRunner(process.execPath, REGISTER_FILES.map((f) => f.split('/').pop().replace('.test.ts', '')));
assert.equal(current.status, 0, `runner exits 0 under ${realNode}`);
for (const f of REGISTER_FILES) {
    if (canRegister) {
        assert.ok(current.stdout.includes(`  ok    ${f}`), `${f}: runs and passes under ${realNode}`);
        assert.ok(!current.stdout.includes(`  SKIP  ${f}`), `${f}: NOT skipped under ${realNode}`);
    }
}
if (canRegister) {
    assert.ok(
        current.stdout.includes(`${REGISTER_FILES.length}/${REGISTER_FILES.length} test files passed`),
        `${REGISTER_FILES.length}/${REGISTER_FILES.length} under the dev node`,
    );
}

// ── 5. Exact harness reproduction: this Mac's /usr/local/bin/node. When it
// exists and lacks module.register (v18.17.0 here), the runner must skip the
// registered files loudly and exit 0. --list is instant; the filtered run
// spawns no test children at all, so both probes are cheap. ──────────────────
const ancientBin = '/usr/local/bin/node';
if (existsSync(ancientBin)) {
    const probe = spawnSync(ancientBin, ['-p', "typeof require('node:module').register"], { encoding: 'utf8' });
    const ancientRegister = probe.status === 0 && probe.stdout.trim() === 'function';
    const ancientVersion = spawnSync(ancientBin, ['-p', 'process.version'], { encoding: 'utf8' }).stdout.trim();
    if (!ancientRegister) {
        console.log(`ancient node detected: ${ancientBin} ${ancientVersion} (register capable: false)`);
        const ancientList = runRunner(ancientBin, ['--list']);
        assert.equal(ancientList.status, 0);
        const aLines = ancientList.stdout.split('\n').filter((l) => l.trim() !== '');
        const aSkips = aLines.filter((l) => l.startsWith('  SKIP  '));
        assert.equal(aSkips.length, REGISTER_FILES.length, 'ancient node: exactly the required files skipped');
        for (const f of REGISTER_FILES) {
            const line = aSkips.find((l) => l.includes(f));
            assert.ok(line, `${f}: skipped under ancient node`);
            assert.ok(line.includes(REGISTER_REASON), `${f}: reason on the skip line`);
            assert.ok(line.includes(`runner is ${ancientVersion}`), `${f}: ancient runner version printed`);
        }
        const ancientRun = runRunner(ancientBin, REGISTER_FILES.map((f) => f.split('/').pop().replace('.test.ts', '')));
        assert.equal(ancientRun.status, 0, 'ancient node: only-declared-skips keeps exit 0');
        assert.ok(
            ancientRun.stdout.includes(`0/${REGISTER_FILES.length} test files passed, ${REGISTER_FILES.length} skipped`),
            'ancient node: summary counts skips, not failures',
        );
        assert.equal(ancientRun.stdout.split('\n').filter((l) => l.startsWith('  FAIL  ')).length, 0, 'no FAIL lines under ancient node');
        assert.ok(ancientRun.stdout.includes(`SKIPPED (${REGISTER_FILES.length})`), 'loud SKIPPED summary block');
    } else {
        console.log(`(skipping ancient-node wiring check: ${ancientBin} ${ancientVersion} is register-capable)`);
    }
}

console.log('runTestsSkipDecision.test.mjs: all assertions passed');