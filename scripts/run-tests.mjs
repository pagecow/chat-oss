// scripts/run-tests.mjs — the whole TS test suite, discovered not hand-listed.
//
// 🔴 WHY THIS EXISTS. `npm test` used to be a hand-written `&&` chain of ~14
// `npx tsx <file>` invocations while src/ held 94 test files. The 80 files it
// skipped were exactly the safety net that would have caught the platform bugs
// found in the 2026-08-21 audit (appBridgeProxy, context, kanbanTools,
// engineService, approvals, pty…). A test that nobody runs is not a test.
//
// This runner discovers every `*.test.ts` under src/, runs them one per child
// process (they are standalone `npx tsx` scripts, not a framework), and prints
// one line per file plus a summary. Non-zero exit if anything fails.
//
// PARALLEL + TIMEOUT (2026-09-10, v1.22.1): the suite used to run strictly
// sequentially — 179 files × ~2-4s each ≈ 6-10 minutes, and a single hung file
// stalled the WHOLE suite forever (no per-file timeout). It now runs a worker
// pool (default min(8, cores); CHATOSS_TEST_JOBS to override) and every child
// gets a per-file timeout (default 120s; CHATOSS_TEST_TIMEOUT_MS to override):
// on timeout the child is SIGTERM'd (SIGKILL after 5s) and the file is marked
// FAIL with a TIMEOUT note. The tests are standalone unit tests — no fixed
// ports, no shared files (audited 2026-09-10) — so parallel execution is safe.
// Output format is unchanged: one `ok`/`FAIL`/`SKIP` line per file (now in
// completion order), then the failures/skips sections and the
// `N/M test files passed` summary; exit 1 if anything failed.
//
// Node-version requirements (decision table in scripts/testRequirements.mjs):
// a few tests need node APIs that do not exist on older node — e.g. the
// loader-stitching tests import `module.register()`, added in node 20.6.0, and
// under an older node they die at LOAD time with "The requested module
// 'node:module' does not provide an export named 'register'". When the RUNNING
// node lacks a file's declared requirement, that file is SKIPped with a loud
// reason instead of failing, and it stays out of the failure count: exit stays
// 0 as long as the only exclusions are declared skips. On the supported dev
// node (>= 20.6) nothing is skipped. The tests themselves are never rewritten
// for this — the skip is purely runner-level.
//
// Cross-platform (AGENTS.md golden rule #9): pure Node — no shell globbing, no
// `find`, no POSIX-only paths, and `npx` is resolved through PATHEXT on Windows
// by spawning with `shell: true`.
//
// ESBUILD SELF-HEAL (scripts/esbuildSelfHeal.mjs): the post-merge verification
// harness sometimes runs `node scripts/run-tests.mjs` under the ancient x64
// /usr/local/bin/node v18.17.0 (its PATH lacks the nvm dev node) while
// node_modules was installed for arm64 — then EVERY `npx tsx` child dies at
// load with "You installed esbuild for another platform" and the whole suite
// false-reds on merged code that is fine. build-doctor.sh installs BOTH arches,
// but any npm install/ci prunes the extraneous one. So before spawning any
// child, this runner detects the mismatch for ITS OWN node (process.platform +
// process.arch, deciding exactly like esbuild's lib/main.js) and self-heals:
// npm i --no-save --force @esbuild/<os>-<arch>@<esbuild-version>; if that
// cannot run (offline / broken npm), it prints ONE actionable diagnostic and
// exits 1 — one legible line instead of dozens of esbuild stacks. Silent (zero
// output, zero side effects) when the binary is already present.
//
// Usage:
//   node scripts/run-tests.mjs                 # everything
//   node scripts/run-tests.mjs lib/app         # only files whose path contains "lib/app"
//   node scripts/run-tests.mjs --list          # just list what would run
//   CHATOSS_TEST_JOBS=4 node scripts/run-tests.mjs          # 4 parallel workers
//   CHATOSS_TEST_TIMEOUT_MS=60000 node scripts/run-tests.mjs # 60s per-file timeout
//   CHATOSS_TEST_ESBUILD_MISMATCH=1 node scripts/run-tests.mjs
//       # test-only: force the esbuild mismatch diagnostic (no node_modules change)

import { readdirSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { spawn } from 'node:child_process';
import os from 'node:os';
import { skipReasonFor } from './testRequirements.mjs';
import { selfHealEsbuild } from './esbuildSelfHeal.mjs';

const ROOT = process.cwd();
const SRC = join(ROOT, 'src');
const SKIP_DIRS = new Set(['node_modules', 'dist', 'target', '.git']);

// Parallelism + per-file timeout (see header). Env-overridable so the
// post-merge harness on a small box can dial the pool down.
const JOBS = Math.max(
    1,
    Math.min(8, Number(process.env.CHATOSS_TEST_JOBS) || (os.availableParallelism ? os.availableParallelism() : os.cpus().length)),
);
const TIMEOUT_MS = Number(process.env.CHATOSS_TEST_TIMEOUT_MS) || 120_000;

/** Every *.test.ts under src/, as repo-relative paths with forward slashes. */
const discover = (dir) => {
    const out = [];
    for (const entry of readdirSync(dir)) {
        if (SKIP_DIRS.has(entry)) continue;
        const full = join(dir, entry);
        if (statSync(full).isDirectory()) out.push(...discover(full));
        else if (entry.endsWith('.test.ts')) out.push(relative(ROOT, full).split(sep).join('/'));
    }
    return out;
};

const filters = process.argv.slice(2).filter((a) => !a.startsWith('--'));
const listOnly = process.argv.includes('--list');

// 🔴 ESBUILD PRE-FLIGHT — before ANY test child spawns. If this runner's own
// node lacks the matching @esbuild platform binary, every npx tsx child dies
// at load ("You installed esbuild for another platform") and the suite
// false-reds on healthy code. Self-heal: install the exact missing variant
// (npm i --no-save --force, idempotent, silent when healthy), or — if the
// install can't run (offline, npm broken) — one actionable diagnostic and
// exit 1. CHATOSS_TEST_ESBUILD_MISMATCH=1 forces the diagnostic instead.
// The node>=20.6 skip logic below is untouched by this.
await selfHealEsbuild(ROOT);

const files = discover(SRC)
    .filter((f) => filters.length === 0 || filters.some((needle) => f.includes(needle)))
    .sort();

if (files.length === 0) {
    console.error(`No test files matched ${filters.join(', ') || '(all)'}`);
    process.exit(1);
}

if (listOnly) {
    for (const f of files) {
        const skip = skipReasonFor(f);
        // --list stays honest: a file this node cannot load is marked, not
        // silently listed as runnable.
        console.log(skip === null ? f : `  SKIP  ${f} — ${skip}; runner is ${process.version}`);
    }
    process.exit(0);
}

/** Run one test file, resolving { file, ok, output }. Kills the child after TIMEOUT_MS. */
const runOne = (file) =>
    new Promise((resolve) => {
        const child = spawn('npx', ['tsx', file], {
            cwd: ROOT,
            shell: true, // resolves npx.cmd via PATHEXT on Windows
            stdio: ['ignore', 'pipe', 'pipe'],
        });
        let output = '';
        let settled = false;
        const finish = (result) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            resolve(result);
        };
        const timer = setTimeout(() => {
            output += `\n[TIMEOUT after ${Math.round(TIMEOUT_MS / 1000)}s — killing]\n`;
            child.kill('SIGTERM');
            setTimeout(() => child.kill('SIGKILL'), 5000).unref();
        }, TIMEOUT_MS);
        child.stdout.on('data', (d) => (output += d));
        child.stderr.on('data', (d) => (output += d));
        child.on('close', (code) => finish({ file, ok: code === 0, output }));
        child.on('error', (err) => finish({ file, ok: false, output: String(err) }));
    });

const skippable = files.filter((f) => skipReasonFor(f) !== null);
const runnable = files.filter((f) => skipReasonFor(f) === null);
console.log(
    skippable.length === 0
        ? `Running ${files.length} test files under node ${process.version}`
        : `Running ${runnable.length}/${files.length} test files under node ${process.version} — ${skippable.length} skipped (declared node-API requirements)`,
);
console.log(`  ${JOBS} parallel workers, ${Math.round(TIMEOUT_MS / 1000)}s per-file timeout\n`);

const skipped = [];
for (const file of skippable) {
    console.log(`  SKIP  ${file} — ${skipReasonFor(file)}; runner is ${process.version}`);
    skipped.push(file);
}

const failed = [];
const queue = [...runnable];
const worker = async () => {
    while (queue.length > 0) {
        const file = queue.shift();
        const result = await runOne(file);
        if (result.ok) {
            console.log(`  ok    ${file}`);
        } else {
            console.log(`  FAIL  ${file}`);
            failed.push(result);
        }
    }
};
await Promise.all(Array.from({ length: Math.min(JOBS, queue.length) }, () => worker()));

if (failed.length > 0) {
    console.log(`\n${'='.repeat(72)}\nFAILURES (${failed.length})\n${'='.repeat(72)}`);
    for (const f of failed) {
        console.log(`\n--- ${f.file} ---`);
        console.log(f.output.trimEnd().split('\n').slice(-40).join('\n'));
    }
}

if (skipped.length > 0) {
    console.log(
        `\n${'='.repeat(72)}\nSKIPPED (${skipped.length}) — declared per-file node-API requirement not met by ${process.version}\n${'='.repeat(72)}`,
    );
    for (const f of skipped) {
        console.log(`  ${f} — ${skipReasonFor(f)}; runner is ${process.version}`);
    }
}

const passed = files.length - failed.length - skipped.length;
const skipNote = skipped.length > 0 ? `, ${skipped.length} skipped (declared skips — not failures, exit 0)` : '';
console.log(`\n${passed}/${files.length} test files passed${skipNote}`);
process.exit(failed.length > 0 ? 1 : 0);
