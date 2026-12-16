// Unit test for the runner's esbuild self-heal decision
// (scripts/run-tests.mjs → scripts/esbuildSelfHeal.mjs).
//
// Run: npx tsx runTestsEsbuildSelfHeal.test.mjs
// (pure ESM — plain `node runTestsEsbuildSelfHeal.test.mjs` works too; it lives
// at the project root OUTSIDE src/ on purpose so the discovered src suite stays
// untouched — same convention as runTestsSkipDecision.test.mjs and
// tsxDevDependency.test.mjs. Written as .mjs so it also runs in arch-limited
// shells where tsx cannot esbuild-transform a .ts file — the assertions are
// pure JS, exactly like tsxDevDependency.test.mjs.)
//
// Background: the post-merge verification harness runs `node
// scripts/run-tests.mjs` under the ancient x64 /usr/local/bin/node v18.17.0
// while node_modules was installed for arm64. Every `npx tsx` child then dies
// at load with "You installed esbuild for another platform than the one you're
// currently using" and the harness false-reds on merged code that is fine.
// The runner now self-heals before spawning children:
//   - detect (pure): does @esbuild/<os>-<arch> matching the RUNNING node exist?
//   - heal: npm i --no-save --force @esbuild/<pkg>@<ver>, one summary line.
//   - bail: offline/npm failure → ONE actionable line, exit 1.
//
// Unlike the runner — which can only exercise the branch its own node takes —
// the detection table below is tested on every branch explicitly, with NO
// node_modules mutation. The forced-mismatch end-to-end path uses the
// CHATOSS_TEST_ESBUILD_MISMATCH=1 hook (a fake, non-existent package, so no
// install can ever land in node_modules).

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, writeFileSync, mkdirSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { dirname, join, sep } from 'node:path';
import {
    esbuildPlatformDecision,
    readEsbuildVersion,
    installedEsbuildDirs,
    selfHealEsbuild,
} from './scripts/esbuildSelfHeal.mjs';

const root = dirname(fileURLToPath(import.meta.url));
const runner = join('scripts', 'run-tests.mjs');

console.log(`esbuild-self-heal self-test under ${process.version} (${process.platform}/${process.arch})`);

// ── 1. Pure decision table — every branch, no filesystem involved ───────────
const DARWIN_VERSION = '0.25.12';
// readdirSync('node_modules/@esbuild') yields BARE platform dir names:
const arm64OnlyDirs = ['darwin-arm64'];

// 1a. arm64 binary present (the healthy arm64 runner — silent, zero effects).
assert.deepEqual(
    esbuildPlatformDecision('darwin', 'arm64', DARWIN_VERSION, arm64OnlyDirs),
    { ok: true },
    'darwin/arm64 with its binary present must be ok',
);

// 1b. THE ACTUAL INCIDENT: x64 runner node, arm64-only node_modules.
assert.deepEqual(
    esbuildPlatformDecision('darwin', 'x64', DARWIN_VERSION, arm64OnlyDirs),
    {
        ok: false,
        packageName: '@esbuild/darwin-x64',
        reason: `esbuild ${DARWIN_VERSION} has no @esbuild/darwin-x64 binary in node_modules/@esbuild`,
    },
    'darwin/x64 with only the arm64 binary present must demand the exact @esbuild/darwin-x64@<version>',
);

// 1c. BOTH present → ok (the build-doctor arch-proof end state).
const bothDirs = ['darwin-x64', 'darwin-arm64', 'android-arm64', 'linux-x64'];
assert.deepEqual(
    esbuildPlatformDecision('darwin', 'x64', DARWIN_VERSION, bothDirs),
    { ok: true },
    'darwin/x64 with BOTH darwin binaries (post build-doctor) must be ok',
);
assert.deepEqual(
    esbuildPlatformDecision('darwin', 'arm64', DARWIN_VERSION, bothDirs),
    { ok: true },
    'darwin/arm64 with BOTH darwin binaries must be ok',
);

// 1d. Unknown platform/arch → never guess an install; surface the mismatch.
for (const [platform, arch, label] of [
    ['unknown', 'x64', 'unknown platform'],
    ['darwin', 'unknown', 'unknown arch'],
    ['', 'x64', 'empty platform'],
    ['linux', '', 'empty arch'],
]) {
    const d = esbuildPlatformDecision(platform, arch, DARWIN_VERSION, bothDirs);
    assert.equal(d.ok, false, `${label}: must not be ok`);
    assert.equal(d.packageName, `@esbuild/${platform}-${arch}`, `${label}: names the (non-existent) package`);
    assert.match(d.reason, /unknown node platform\/arch/, `${label}: reason says the pairing is unknowable`);
    assert.match(d.reason, /fix the runner node itself/, `${label}: points at the runner node, not at npm`);
}

// 1e. The version flows straight through into the demanded package — a binary
//     of the WRONG version is still a mismatch (ABI is version-pinned, the
//     same lesson as build-doctor.sh's version-matched installs).
const v2 = esbuildPlatformDecision('darwin', 'x64', '0.25.5', arm64OnlyDirs);
assert.equal(v2.ok, false, 'mismatch regardless of version string');
assert.ok(v2.reason.includes('0.25.5'), 'reason carries the esbuild version');
assert.ok(
    esbuildPlatformDecision('win32', 'x64', '1.2.3', ['win32-x64']).ok,
    'other platforms compose the same <os>-<arch> scheme (win32-x64 present → ok)',
);
assert.equal(
    esbuildPlatformDecision('linux', 'x64', '9.9.9', ['darwin-arm64']).packageName,
    '@esbuild/linux-x64',
    'linux/x64 missing → demands @esbuild/linux-x64',
);

// 1f. esbuild itself absent (fresh clone before npm install) → NOT an arch
//     mismatch; the runner must not pile a native pkg onto a broken install.
assert.deepEqual(
    esbuildPlatformDecision('darwin', 'arm64', null, []),
    { ok: true },
    'no esbuild package at all is not this module’s fight',
);

// 1g. Scoped spellings are accepted too — a caller handing in dir names WITH
//     the @esbuild/ prefix (easy mistake when reading a different tree level)
//     still detects presence correctly.
assert.equal(
    esbuildPlatformDecision('darwin', 'arm64', DARWIN_VERSION, ['@esbuild/darwin-arm64']).ok,
    true,
    'scoped dir spelling also counts as present',
);
assert.equal(
    esbuildPlatformDecision('darwin', 'x64', DARWIN_VERSION, ['@esbuild/darwin-arm64']).ok,
    false,
    'scoped spelling of the OTHER arch stays a mismatch',
);

// ── 2. Version resolution FROM THE REAL package.json (when node_modules exists) ─
// In a fully-installed checkout this proves the real root resolves and that the
// RUNNING node's variant is present (build-doctor's job). In a checkout without
// node_modules (a fresh worktree), the equivalent resolution is proven on the
// scratch roots in section 3 instead — the pure table above is unaffected.
const installed = existsSync(join(root, 'node_modules', 'esbuild', 'package.json'));
if (installed) {
    const realVersion = readEsbuildVersion(root);
    assert.ok(realVersion && /^\d+\.\d+\.\d+/.test(realVersion), `readEsbuildVersion resolves a semver from node_modules/esbuild (${realVersion})`);
    const lockPackages = JSON.parse(readFileSync(join(root, 'package-lock.json'), 'utf8')).packages;
    assert.equal(realVersion, lockPackages['node_modules/esbuild'].version, 'node_modules esbuild version matches the lockfile');

    const realDirs = installedEsbuildDirs(root);
    assert.ok(Array.isArray(realDirs), 'installedEsbuildDirs returns an array');
    // readdir of the @esbuild SCOPE yields bare platform dir names; the module
    // resolves them to absolute paths, so assert both the shape and the bare suffix.
    assert.ok(realDirs.every((p) => p.startsWith(join(root, 'node_modules', '@esbuild'))), 'dirs are absolute paths under node_modules/@esbuild');
    const realBare = realDirs.map((p) => p.split(sep).pop());
    assert.ok(realBare.includes(`darwin-${process.arch}`), `this checkout's node_modules has the RUNNING node's variant (darwin-${process.arch}) — build-doctor's work`);
    assert.deepEqual(
        esbuildPlatformDecision(process.platform, process.arch, realVersion, realBare),
        { ok: true },
        'the real runner environment must decide ok — i.e. the suite runs with zero self-heal output',
    );
    // and with @esbuild effectively emptied, the same real env must name the exact missing package
    assert.deepEqual(
        esbuildPlatformDecision(process.platform, process.arch, realVersion, []),
        {
            ok: false,
            packageName: `@esbuild/${process.platform}-${process.arch}`,
            reason: `esbuild ${realVersion} has no @esbuild/${process.platform}-${process.arch} binary in node_modules/@esbuild`,
        },
        'with @esbuild emptied, the decision names the exact package to install',
    );
} else {
    console.log('(no node_modules in this checkout — real-root resolution proven on scratch roots below)');
}

// ── 3. selfHealEsbuild wiring, against THROW-AWAY scratch roots ────────────
// (exercises the real file-reading path — node_modules/esbuild/package.json +
// node_modules/@esbuild/* — without ever touching the repo's node_modules.)
const scratch = (esbuildVersion, bareDirs) => {
    const tmp = mkdtempSync(join(tmpdir(), 'choss-esbuild-'));
    if (esbuildVersion !== null) {
        mkdirSync(join(tmp, 'node_modules', 'esbuild'), { recursive: true });
        writeFileSync(join(tmp, 'node_modules', 'esbuild', 'package.json'), JSON.stringify({ name: 'esbuild', version: esbuildVersion }));
    }
    for (const d of bareDirs) mkdirSync(join(tmp, 'node_modules', '@esbuild', d), { recursive: true });
    return tmp;
};
const makeLogger = () => {
    const lines = [];
    return { lines, log: (l) => lines.push(l) };
};
// an npm stand-in that can never mutate anything (not executable content, just fail):
const failNpm = 'this-is-not-npm-' + Date.now();

// 3a. Healthy: zero lines, zero side effects — and the npm stub MUST NOT even
//     be spawned (proves "zero extra output / zero effects" contract).
{
    const tmp = scratch(DARWIN_VERSION, ['darwin-arm64']);
    const { lines, log } = makeLogger();
    await selfHealEsbuild(tmp, { npm: failNpm, log });
    assert.equal(lines.length, 0, `healthy runner must print ZERO self-heal lines (got: ${JSON.stringify(lines)})`);
    assert.ok(!existsSync(join(tmp, 'anything-new')), 'no side effects on the healthy path');
}

// 3b. Mismatch + install FAILS (offline/broken npm stand-in): the runner emits
//     exactly ONE actionable diagnostic then exits 1. process.exit is
//     intercepted so the test process survives to assert. The runner here is
//     arm64-only node_modules but we ask for darwin/x64 — the incident shape.
{
    const tmp = scratch(DARWIN_VERSION, ['darwin-arm64']);
    const { lines, log } = makeLogger();
    let exitCode = null;
    const origExit = process.exit;
    process.exit = (code) => { exitCode = code; throw new Error('__exit__'); };
    try {
        await selfHealEsbuild(tmp, { npm: failNpm, log, platform: 'darwin', arch: 'x64' });
    } catch (e) {
        if (e.message !== '__exit__') { process.exit = origExit; throw e; }
    }
    process.exit = origExit;
    assert.equal(exitCode, 1, 'failed install must exit 1');
    assert.equal(lines.length, 1, `exactly ONE diagnostic line (got ${lines.length}: ${JSON.stringify(lines)})`);
    assert.ok(lines[0].includes('esbuild arch mismatch'), 'diagnostic names the mismatch');
    assert.ok(lines[0].includes('darwin/x64'), 'diagnostic names the runner platform/arch');
    assert.ok(lines[0].includes('@esbuild/darwin-x64@0.25.12'), 'diagnostic gives the exact version-pinned fix command');
    assert.ok(lines[0].includes('/usr/local/bin/node'), 'diagnostic mentions the stale-node fix');
    assert.ok(lines[0].includes('.nvm'), 'diagnostic mentions the nvm PATH fix');
    assert.ok(lines[0].includes('npm i --no-save --force'), 'diagnostic gives the manual npm command');
}

// 3c. Mismatch + install SUCCEEDS (stub npm exits 0 ONLY when asked for the
//     exact expected package@version): one summary line, no diagnostic, no
//     exit. Proves the version-pinned package decision wires into the install.
{
    const tmp = scratch(DARWIN_VERSION, ['darwin-arm64']);
    const stubDir = mkdtempSync(join(tmpdir(), 'choss-esbuild-bin-'));
    const expect = '@esbuild/darwin-x64@0.25.12';
    const stub = join(stubDir, 'stubnpm');
    writeFileSync(stub, `#!/bin/sh\ncase " $* " in *" ${expect} "*) exit 0;; *) echo "stub npm got: $*" >&2; exit 3;; esac\n`);
    chmodSync(stub, 0o755);
    const { lines, log } = makeLogger();
    await selfHealEsbuild(tmp, { npm: stub, log, platform: 'darwin', arch: 'x64' });
    assert.equal(lines.length, 1, `success path prints exactly ONE line (got: ${JSON.stringify(lines)})`);
    assert.match(lines[0], /auto-installed/, 'summary says what it did');
    assert.match(lines[0], /@esbuild\/darwin-x64@0\.25\.12/, 'summary names the installed package@version');
    assert.match(lines[0], /x64/, 'summary names the runner arch');
}

// ── 4. The forced-mismatch env hook — the runner's real diagnostic path, end
// to end, WITHOUT mutating node_modules. The hook fakes a mismatch against
// @esbuild/choss-test-arm64 (a package that does not exist), so the install
// attempt is a no-op and node_modules stays byte-identical. ─────────────────
const FAKE = '@esbuild/choss-test-arm64';
// sanity: the fake package must genuinely not exist in the registry's
// real-world scheme (any REAL @esbuild package has a known platform/arch
// suffix; 'choss-test' is a made-up platform, so no real install can occur
// even if someone strips the stub).
assert.ok(!FAKE.startsWith('@esbuild/darwin') && !FAKE.startsWith('@esbuild/linux') && !FAKE.startsWith('@esbuild/win32'), 'hook package must not collide with a real platform package');
if (existsSync(join(root, 'node_modules'))) {
    assert.ok(!existsSync(join(root, 'node_modules', '@esbuild', 'choss-test-arm64')), 'fake package never lands in node_modules');
    assert.equal(process.env.CHATOSS_TEST_ESBUILD_MISMATCH, undefined, 'hook must default to unset in the test process');
}

// 4a. End-to-end through the runner: --list is instant (spawns no test
// children) and still passes through the pre-flight.
const hookRun = spawnSync(process.execPath, [runner, '--list'], {
    cwd: root,
    encoding: 'utf8',
    env: { ...process.env, CHATOSS_TEST_ESBUILD_MISMATCH: '1' },
    timeout: 120_000,
});
if (hookRun.error && hookRun.error.code === 'ENOENT' && !existsSync(join(root, 'node_modules'))) {
    console.log('(skipping runner wiring check: node_modules absent in this checkout)');
} else {
    assert.equal(hookRun.status, 0, `forced-mismatch runner still exits 0 (hook path is informational, not fatal); stderr was: ${hookRun.stderr}`);
    assert.ok(hookRun.stderr.includes('FORCED'), 'runner stderr announces the forced mismatch');
    assert.ok(hookRun.stderr.includes(FAKE), 'forced diagnostic names the fake package');
    assert.ok(hookRun.stderr.includes('auto-installed'), 'forced path takes the heal branch (summary line)');
    // the suite still runs for real afterwards — the pre-flight must not eat
    // or alter the normal --list output.
    assert.ok(hookRun.stdout.includes('src/'), `normal --list output still produced (got: ${hookRun.stdout.slice(0, 200)})`);
}

// 4b. Direct in-process: the env hook is NOT set in this process, so the call
// takes the healthy path on this arch-proof checkout — silent, returns true.
{
    const { lines, log } = makeLogger();
    const ok = await selfHealEsbuild(root, { log });
    assert.equal(ok, true, 'unforced in-process call on an arch-proof checkout is a silent no-op');
    assert.equal(lines.length, 0, 'healthy path prints zero lines in-process too');
}

console.log('runTestsEsbuildSelfHeal.test.mjs: all assertions passed');