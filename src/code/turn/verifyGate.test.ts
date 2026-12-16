// Tests for the post-merge verification gate's command builder (Bug A).
//
// Run: npx tsx src/code/turn/verifyGate.test.ts
//
// The bug: the gate runs `execCommand(verifyCommand, projectRoot)` —
// desktop.ts's exec_command, a bare `sh -c` with the APP's launchd-default
// PATH (/usr/bin:/bin:/usr/sbin:/sbin — the app is launched from Finder).
// `npx`/`npm` are not on that PATH, so the gate exited 127 on every wave and
// never actually ran tsc. The fix wraps the command with a preamble that
// resolves a node install portably and runs the project's own tsc through it.
//
// The critical simulation below reproduces the gate's EXACT execCommand call
// — `sh -c <command>` in the project root with the launchd-default PATH — and
// proves the OLD command exits 127 while the NEW one exits 0.

import { execFileSync } from 'node:child_process';
import { accessSync, constants, existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { NODE_PATH_PREAMBLE, TSC_COMMAND, gateShellCommand, wrapVerifyCommand } from './verifyGate';
import { resolveNodeDir } from './verifyGateNode';

let failures = 0;
const assert = (cond: boolean, label: string) => {
    if (cond) {
        console.log(`  ✓ ${label}`);
    } else {
        failures += 1;
        console.error(`  ✗ ${label}`);
    }
};
const eq = (actual: unknown, expected: unknown, label: string) =>
    assert(
        actual === expected,
        `${label} (got ${JSON.stringify(actual)}, want ${JSON.stringify(expected)})`,
    );

console.log('resolveNodeDir — the helper finds a node on this machine');
{
    const nodeDir = resolveNodeDir(process.env);
    assert(nodeDir !== null, 'resolveNodeDir finds a node install');
    if (nodeDir) {
        let executable = false;
        try {
            accessSync(join(nodeDir, 'node'), constants.X_OK);
            executable = true;
        } catch {
            executable = false;
        }
        assert(executable, `resolved node exists and is executable (${join(nodeDir, 'node')})`);
    }
}

console.log('wrapVerifyCommand — structure of the wrapped gate command');
{
    const wrapped = wrapVerifyCommand(TSC_COMMAND);
    assert(wrapped.startsWith(NODE_PATH_PREAMBLE), 'wrapped command leads with the PATH preamble');
    assert(wrapped.includes('node_modules/typescript/bin/tsc'), "tsc branch runs the project's own tsc");
    assert(wrapped.includes('npx tsc --noEmit'), 'npx fallback retained for projects without local typescript');
    const npmWrapped = wrapVerifyCommand('npm test');
    assert(npmWrapped.startsWith(NODE_PATH_PREAMBLE), 'npm test branch gets the same preamble');
    assert(npmWrapped.endsWith('npm test'), 'npm test command preserved');
    // gateShellCommand: wrapped on macOS/Linux, untouched on Windows (the gate
    // shell there is cmd /C with the system PATH — the POSIX preamble would
    // only break it).
    eq(gateShellCommand('npx tsc --noEmit', true), 'npx tsc --noEmit', 'Windows: tsc command unwrapped');
    eq(gateShellCommand('npm test', true), 'npm test', 'Windows: npm test unwrapped');
    assert(gateShellCommand('npx tsc --noEmit', false).startsWith(NODE_PATH_PREAMBLE), 'macOS/Linux: tsc command wrapped');
    assert(gateShellCommand('npm test', false).startsWith(NODE_PATH_PREAMBLE), 'macOS/Linux: npm test wrapped');
}

// Find a real typescript install to symlink into the fixture: walk up from
// the cwd (a worktree has no node_modules of its own, but its parent checkout
// does — e.g. <main>/.chatoss/worktrees/<name> → <main>).
const findTypescriptDir = (): string | null => {
    let dir = process.cwd();
    for (let i = 0; i < 6; i += 1) {
        const candidate = join(dir, 'node_modules/typescript');
        if (existsSync(join(candidate, 'bin/tsc'))) return candidate;
        const parent = resolve(dir, '..');
        if (parent === dir) break;
        dir = parent;
    }
    return null;
};

console.log('THE CRITICAL SIMULATION — the gate shell (sh -c, launchd-default PATH)');
{
    const typescriptDir = findTypescriptDir();
    if (!typescriptDir) {
        console.log('  (skipping live simulation — no node_modules/typescript found in this checkout or its parent)');
    } else {
        const fixture = mkdtempSync(join(tmpdir(), 'chatoss-verify-gate-'));
        try {
            // A minimal clean repo: tsconfig + one trivial file + the real
            // typescript (symlinked, so the tsc that runs is the real one).
            mkdirSync(join(fixture, 'node_modules'));
            symlinkSync(typescriptDir, join(fixture, 'node_modules', 'typescript'), 'dir');
            mkdirSync(join(fixture, 'src'));
            writeFileSync(join(fixture, 'src', 'ok.ts'), 'export const ok: number = 1;\n');
            writeFileSync(
                join(fixture, 'tsconfig.json'),
                JSON.stringify({ compilerOptions: { strict: true, noEmit: true }, include: ['src'] }),
            );
            // The app's launchd-default PATH — what the gate's sh -c sees.
            const gateEnv = { ...process.env, PATH: '/usr/bin:/bin:/usr/sbin:/sbin' };

            // OLD command — must exit 127 (the bug, reproduced).
            let oldExit: number | null = null;
            try {
                execFileSync('sh', ['-c', 'npx tsc --noEmit'], { cwd: fixture, env: gateEnv, stdio: 'pipe' });
                oldExit = 0;
            } catch (err) {
                oldExit = (err as { status?: number }).status ?? null;
            }
            eq(oldExit, 127, 'OLD gate command exits 127 in the gate shell (bug reproduced)');

            // NEW command — must exit 0: the preamble resolves a node, and the
            // project's own tsc runs through it.
            execFileSync('sh', ['-c', wrapVerifyCommand(TSC_COMMAND)], { cwd: fixture, env: gateEnv, stdio: 'pipe' });
            assert(true, 'NEW gate command exits 0 in the gate shell (tsc actually ran)');

            // npm test branch — same preamble, npm found next to the node.
            writeFileSync(join(fixture, 'package.json'), JSON.stringify({ scripts: { test: 'node -e "console.log(1)"' } }));
            execFileSync('sh', ['-c', wrapVerifyCommand('npm test')], { cwd: fixture, env: gateEnv, stdio: 'pipe' });
            assert(true, 'npm test branch exits 0 in the gate shell');
        } finally {
            rmSync(fixture, { recursive: true, force: true });
        }
    }
}

if (failures > 0) {
    console.error(`verifyGate.test.ts: ${failures} failure(s)`);
    process.exit(1);
}
console.log('verifyGate.test.ts: all assertions passed');
