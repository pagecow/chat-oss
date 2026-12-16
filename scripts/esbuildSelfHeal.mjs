// scripts/esbuildSelfHeal.mjs — arch-proof the RUNNER's own esbuild, in-process.
//
// Consumed by scripts/run-tests.mjs before the test child processes spawn.
// The situation it fixes (hit twice in one week on the post-merge harness):
// the harness runs `node scripts/run-tests.mjs` under the ancient x64
// /usr/local/bin/node v18.17.0 because its PATH lacks the nvm dir holding the
// dev arm64 node — while node_modules was installed for arm64. Every spawned
// `npx tsx <file>` then dies at load with
//
//   ✘ [ERROR] You installed esbuild for another platform than the one you're
//   currently using
//
// dozens of times, and the harness reports a false-red FAILED against merged
// code that is actually fine. build-doctor.sh fixes this by installing BOTH
// arches — but any `npm install` / `npm ci` prunes the extraneous one and the
// false-reds return. So the runner now self-heals: check, install the exact
// missing variant, or bail with ONE actionable line.
//
// Like testRequirements.mjs, the DETECTION half is a pure, side-effect-free
// exported function so it can be unit-tested on every branch without touching
// node_modules — see runTestsEsbuildSelfHeal.test.mjs at the project root.

import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { spawn } from 'node:child_process';

/** The npm package that carries esbuild's native binary for a platform/arch. */
const platformPackage = (platform, arch) => `@esbuild/${platform}-${arch}`;

/**
 * Pure detection: does the CURRENT runner have the @esbuild platform binary
 * its own node_modules/esbuild needs?
 *
 * Mirrors how esbuild's lib/main.js picks its binary: the native package is
 * `@esbuild/<os>-<arch>` (e.g. darwin-x64, darwin-arm64, linux-x64,
 * win32-x64) at the SAME version as the base esbuild package.
 *
 * NOTE the `installedDirs` contract: readdirSync('node_modules/@esbuild')
 * returns BARE platform dirs — darwin-x64, darwin-arm64, … — because the
 * @esbuild SCOPE is the directory being listed. To keep callers from tripping
 * on the scope, this function strips a leading `@esbuild/` from each entry
 * before comparing: pass bare ('darwin-x64') or scoped ('@esbuild/darwin-x64')
 * spellings, both count as the platform binary being present.
 *
 * @param {string}   platform        process.platform of the node that will
 *                                   run the tests (e.g. `darwin`).
 * @param {string}   arch            process.arch of that node (e.g. `x64`).
 * @param {string}   esbuildVersion  version of node_modules/esbuild.
 * @param {string[]} installedDirs   names of the dirs under node_modules/@esbuild
 *                                   (bare `darwin-x64` form as readdir produces,
 *                                   scoped `@esbuild/darwin-x64` also accepted).
 * @returns {{ok: true}|{ok: false, packageName: string, reason: string}}
 *          ok, or the exact `@esbuild/<os>-<arch>@<esbuildVersion>` missing.
 */
export const esbuildPlatformDecision = (platform, arch, esbuildVersion, installedDirs) => {
    const packageName = platformPackage(platform, arch);
    if (!esbuildVersion) {
        // esbuild itself absent (fresh clone / half-run npm ci): that is the
        // tsxDevDependency.test.mjs contract, not an arch mismatch — never
        // pile a native package onto a broken install pretending to fix it.
        return { ok: true };
    }
    if (platform === 'unknown' || arch === 'unknown' || !platform || !arch) {
        // No @esbuild/<platform>-<arch> package exists for unknown values, and
        // installing anything would just guess. Surface it as a mismatch the
        // caller can diagnose; never auto-install on a guess.
        return { ok: false, packageName, reason: `unknown node platform/arch combination "${platform}/${arch}" — refusing to guess a binary package; fix the runner node itself` };
    }
    // readdir of node_modules/@esbuild yields bare dir names (darwin-arm64 …)
    // because @esbuild/ IS the scope being listed — strip it if a caller hands
    // in the scoped spelling instead.
    const bareNeedle = packageName.slice('@esbuild/'.length);
    const present = installedDirs.some((dir) => {
        const bare = dir.startsWith('@esbuild/') ? dir.slice('@esbuild/'.length) : dir;
        return bare === bareNeedle;
    });
    if (present) {
        return { ok: true };
    }
    return {
        ok: false,
        packageName,
        reason: `esbuild ${esbuildVersion} has no ${packageName} binary in node_modules/@esbuild`,
    };
};

/** Read node_modules/esbuild's version, or null when the package is absent. */
export const readEsbuildVersion = (root) => {
    try {
        return JSON.parse(readFileSync(join(root, 'node_modules', 'esbuild', 'package.json'), 'utf8')).version;
    } catch {
        return null;
    }
};

/** Absolute paths of the installed @esbuild platform dirs ([] when none). */
export const installedEsbuildDirs = (root) => {
    try {
        // readdirSync throws when node_modules/@esbuild does not exist at all
        // (fresh clone, or an install that pruned every variant) — [] means
        // the decision function will rightly see the package as missing.
        return readdirSync(join(root, 'node_modules', '@esbuild'))
            .filter((name) => !name.startsWith('.'))
            .map((name) => join(root, 'node_modules', '@esbuild', name));
    } catch {
        return [];
    }
};

/**
 * Self-heal the runner so `npx tsx` children can actually load esbuild.
 *
 * - healthy: silent no-op, zero side effects, zero extra output.
 * - missing binary: `npm i --no-save --force @esbuild/<pkg>@<ver>` — resolved
 *   from PATH (the npm may be an OLD one under the ancient x64 runner, hence
 *   the plain version-tolerant invocation) — plus a one-line explanation.
 * - cannot install (offline / npm error): ONE actionable diagnostic, then
 *   exit 1 fast — one legible line instead of dozens of esbuild stacks.
 *
 * Test-only env hook: CHATOSS_TEST_ESBUILD_MISMATCH=1 forces the mismatch
 * path (diagnosis + install attempt) WITHOUT touching node_modules: the
 * faked decision targets `@esbuild/choss-test-arm64` — a platform name that
 * does not exist, so no real platform package could ever be installed even
 * without the stub — and the forced path IGNORES the install result on
 * purpose (never exits 1 on a test hook): its job is to exercise the
 * diagnostic wiring end-to-end, exactly as the runner prints it under a
 * broken environment.
 */
export const selfHealEsbuild = async (root, {
    log = (line) => console.error(line),
    npm = 'npm',
    // Overrides for tests: which platform/arch to heal for. The runner never
    // passes them (defaults = the running node); the unit test uses a fake
    // x64-on-arm64 scenario to exercise the mismatch path deterministically.
    platform = process.platform,
    arch = process.arch,
} = {}) => {
    const forced = process.env.CHATOSS_TEST_ESBUILD_MISMATCH === '1';

    const version = readEsbuildVersion(root);
    const dirs = installedEsbuildDirs(root);
    let decision = esbuildPlatformDecision(
        platform,
        arch,
        version,
        dirs.map((abs) => abs.split('/').pop()),
    );
    if (forced) {
        decision = { ok: false, packageName: '@esbuild/choss-test-arm64', reason: 'forced by CHATOSS_TEST_ESBUILD_MISMATCH (test hook)' };
    }
    if (decision.ok) return true;

    const install = () =>
        new Promise((resolve) => {
            // Plain `npm install --no-save --force <pkg>` — no clever flags:
            // the npm resolved from PATH may be ancient (the x64 runner's).
            const args = ['install', '--no-save', '--force', forced ? '@esbuild/choss-test-arm64@0.0.0' : `${decision.packageName}@${version}`];
            const child = spawn(npm, args, {
                cwd: root,
                shell: true, // resolve npm.cmd via PATHEXT on Windows
                stdio: 'ignore',
            });
            child.on('close', (code) => resolve(code === 0));
            child.on('error', () => resolve(false));
        });

    if (forced) {
        // The fake package name can never resolve to a real platform binary
        // ('choss-test' is not an OS), and this path must never kill a test
        // run — the forced diagnostic is informational by design. One line on
        // stderr announces the forced branch; stdout stays untouched so the
        // normal runner output flows on underneath it.
        log(`CHATOSS_TEST_ESBUILD_MISMATCH=1 — FORCED esbuild arch mismatch: runner node ${platform}/${arch} (node ${process.version}) lacks ${decision.packageName}; auto-installed (test hook, no node_modules change)`);
        await install();
        return true;
    }

    const installOk = await install();
    if (!installOk) {
        // ONE actionable line beats dozens of esbuild stack traces.
        log(
            `esbuild arch mismatch: runner node ${platform}/${arch} (node ${process.version}) lacks ${decision.packageName} ` +
            `(${decision.reason}) — node_modules was probably installed under a different node arch. ` +
            `Fix ONE of: (1) point PATH at your nvm node (e.g. export PATH="$HOME/.nvm/versions/node/v24.18.0/bin:$PATH"), ` +
            `(2) remove the stale /usr/local/bin/node, or ` +
            `(3) run: npm i --no-save --force ${decision.packageName}@${version} and re-run.`,
        );
        process.exit(1);
    }

    log(`esbuild arch mismatch: runner node ${platform}/${arch} (node ${process.version}) lacks ${decision.packageName}; auto-installed ${decision.packageName}@${version}`);
    return true;
};