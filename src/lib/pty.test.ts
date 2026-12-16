// Unit tests for terminalSpawnCodingAgent (src/lib/pty.ts) — the coding-agent
// CLI launcher that builds the claude/codex auto-approval permission flags so a
// sub-agent CLI never sits in 'manual mode' waiting for an edit-approval
// prompt.
//
// Run: npx tsx src/lib/pty.test.ts
//
// The module under test imports @tauri-apps/api/core (invoke), which routes
// through window.__TAURI_INTERNALS__ at call time, so we install a fake Tauri
// world BEFORE importing ./pty (same pattern as scopedDataSync.test.ts) and
// capture the terminal_spawn invocations — no real PTY is ever spawned.

import assert from 'node:assert/strict';

let failures = 0;
const ok = (cond: unknown, msg: string) => {
    try {
        assert.ok(cond, msg);
    } catch (err) {
        failures += 1;
        console.error(`  ✗ ${msg}`);
        console.error('    ' + (err as Error).message);
    }
};
const eq = (actual: unknown, expected: unknown, msg: string) => {
    try {
        assert.deepEqual(actual, expected, msg);
    } catch (err) {
        failures += 1;
        console.error(`  ✗ ${msg}`);
        console.error(`    expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
    }
};

// ── Fake Tauri world ─────────────────────────────────────────────────────────

interface SpawnCall {
    cmd: string;
    req: Record<string, unknown>;
}
const spawnCalls: SpawnCall[] = [];

const mockInvoke = async (cmd: string, args: Record<string, unknown> = {}): Promise<unknown> => {
    if (cmd === 'terminal_spawn') {
        spawnCalls.push({ cmd, req: (args.req ?? {}) as Record<string, unknown> });
        return `session-${spawnCalls.length}`;
    }
    return undefined;
};

// Install BEFORE importing ./pty: hasDesktopBridge() reads this at call time
// and @tauri-apps/api/core's invoke routes through it too.
(globalThis as unknown as { window: Record<string, unknown> }).window = {
    __TAURI_INTERNALS__: {
        invoke: mockInvoke,
        transformCallback: () => 1,
    },
};

const lastSpawn = (): Record<string, unknown> => spawnCalls[spawnCalls.length - 1].req;

const run = async (): Promise<void> => {
    const { terminalSpawnCodingAgent } = await import('./pty');

    console.log('terminalSpawnCodingAgent — claude + acceptEdits → --permission-mode acceptEdits');
    {
        spawnCalls.length = 0;
        const id = await terminalSpawnCodingAgent({ agent: 'claude', permissionMode: 'acceptEdits' });
        eq(id, 'session-1', 'resolves with the spawned session id');
        eq(lastSpawn().cmd, 'claude', 'runs the claude binary');
        eq(
            lastSpawn().args,
            ['--permission-mode', 'acceptEdits'],
            'auto-approves file edits via --permission-mode acceptEdits',
        );
    }

    console.log('terminalSpawnCodingAgent — claude + bypassPermissions → --dangerously-skip-permissions');
    {
        spawnCalls.length = 0;
        await terminalSpawnCodingAgent({ agent: 'claude', permissionMode: 'bypassPermissions' });
        eq(
            lastSpawn().args,
            ['--dangerously-skip-permissions'],
            'approves everything via --dangerously-skip-permissions',
        );
    }

    console.log('terminalSpawnCodingAgent — codex + bypassPermissions → --dangerously-bypass-approvals-and-sandbox');
    {
        spawnCalls.length = 0;
        await terminalSpawnCodingAgent({ agent: 'codex', permissionMode: 'bypassPermissions' });
        eq(lastSpawn().cmd, 'codex', 'runs the codex binary');
        eq(
            lastSpawn().args,
            ['--dangerously-bypass-approvals-and-sandbox'],
            'approves everything via --dangerously-bypass-approvals-and-sandbox',
        );
    }

    console.log('terminalSpawnCodingAgent — codex + acceptEdits → --full-auto');
    {
        spawnCalls.length = 0;
        await terminalSpawnCodingAgent({ agent: 'codex', permissionMode: 'acceptEdits' });
        eq(lastSpawn().args, ['--full-auto'], 'auto-approves edits via --full-auto');
    }

    console.log('terminalSpawnCodingAgent — default / omitted permissionMode → no permission flag');
    {
        spawnCalls.length = 0;
        await terminalSpawnCodingAgent({ agent: 'claude' });
        eq(lastSpawn().args, [], 'no flag when permissionMode is omitted');
        spawnCalls.length = 0;
        await terminalSpawnCodingAgent({ agent: 'codex', permissionMode: 'default' });
        eq(lastSpawn().args, [], 'no flag for explicit "default"');
    }

    console.log('terminalSpawnCodingAgent — model appends --model after the mode flag');
    {
        spawnCalls.length = 0;
        await terminalSpawnCodingAgent({ agent: 'claude', permissionMode: 'acceptEdits', model: 'opus' });
        eq(
            lastSpawn().args,
            ['--permission-mode', 'acceptEdits', '--model', 'opus'],
            'mode flag first, then --model',
        );
        spawnCalls.length = 0;
        await terminalSpawnCodingAgent({ agent: 'codex', model: 'gpt-5' });
        eq(lastSpawn().args, ['--model', 'gpt-5'], '--model alone when no permission mode');
    }

    console.log('terminalSpawnCodingAgent — extraArgs are appended last');
    {
        spawnCalls.length = 0;
        await terminalSpawnCodingAgent({
            agent: 'claude',
            permissionMode: 'bypassPermissions',
            model: 'opus',
            extraArgs: ['--output-format', 'stream-json', '--verbose'],
        });
        eq(
            lastSpawn().args,
            ['--dangerously-skip-permissions', '--model', 'opus', '--output-format', 'stream-json', '--verbose'],
            'extra args trail the generated flags',
        );
    }

    console.log('terminalSpawnCodingAgent — cwd/cols/rows/appId/keepOnQuit pass through');
    {
        spawnCalls.length = 0;
        await terminalSpawnCodingAgent({
            agent: 'codex',
            permissionMode: 'acceptEdits',
            cwd: '/tmp/proj',
            cols: 120,
            rows: 40,
            appId: 'com.example.orch',
            keepOnQuit: true,
        });
        eq(lastSpawn().cwd, '/tmp/proj', 'cwd passed through');
        eq(lastSpawn().cols, 120, 'cols passed through');
        eq(lastSpawn().rows, 40, 'rows passed through');
        eq(lastSpawn().appId, 'com.example.orch', 'appId passed through');
        eq(lastSpawn().keepOnQuit, true, 'keepOnQuit passed through');
    }

    console.log('terminalSpawnCodingAgent — unknown agent throws');
    {
        spawnCalls.length = 0;
        let threw: Error | null = null;
        try {
            await terminalSpawnCodingAgent({ agent: 'vim' as 'claude' | 'codex', permissionMode: 'acceptEdits' });
        } catch (err) {
            threw = err as Error;
        }
        ok(threw !== null, 'an unknown agent rejects');
        eq(
            threw?.message,
            'spawnCodingAgent supports "claude" and "codex" only.',
            'the error names the supported agents',
        );
        eq(spawnCalls.length, 0, 'no terminal_spawn is invoked for an unknown agent');
    }

    // 🔴 Cross-platform quoting: the launcher must hand the host an ARGV, never
    // a shell string. POSIX single-quoting (the repo's shellQuote) is wrong on
    // Windows — cmd.exe treats ' as a literal character — and there is no shell
    // in the terminal_spawn path at all: the host resolves the program and lets
    // the platform's own per-argument quoting do the rest. So an arg with
    // spaces, quotes, `&` or `%VAR%` must arrive byte-identical and unwrapped.
    console.log('terminalSpawnCodingAgent — args stay an argv, never a quoted command string');
    {
        spawnCalls.length = 0;
        const nasty = "fix the bug in 'src/a b.ts' && report %USERPROFILE%";
        await terminalSpawnCodingAgent({
            agent: 'claude',
            permissionMode: 'bypassPermissions',
            extraArgs: ['-p', nasty],
        });
        const args = lastSpawn().args as string[];
        eq(args, ['--dangerously-skip-permissions', '-p', nasty], 'each arg is its own untouched argv entry');
        ok(
            !args.some((a) => a.startsWith("'") || a.startsWith('"')),
            'the launcher never adds shell quotes of its own',
        );
        eq(lastSpawn().cmd, 'claude', 'the program is a bare NAME — the host resolves it (PATH/PATHEXT)');
        ok(
            !String(lastSpawn().cmd).includes(' '),
            'the program is never a command STRING with the args folded in',
        );
    }

    // 🔴 FIX: the terminal-state observation is unix-only (tcgetpgrp). It used
    // to report "not busy" on Windows, i.e. "the agent's turn is done", for
    // every session forever. The mapper must surface 'unsupported' distinctly.
    console.log('waitingFromState — an unobservable platform is not "idle"');
    {
        const { waitingFromState } = await import('./pty');
        eq(waitingFromState({ support: 'unsupported' }), 'unsupported', 'unsupported is its own answer');
        eq(
            waitingFromState({ support: 'observed', busy: false, foregroundProcess: 'zsh' }),
            true,
            'an observed idle shell IS waiting for input',
        );
        eq(
            waitingFromState({ support: 'observed', busy: true, foregroundProcess: 'cargo' }),
            false,
            'an observed busy process is not waiting',
        );
        ok(
            waitingFromState({ support: 'unsupported' }) !== waitingFromState({ support: 'observed', busy: false, foregroundProcess: '' }),
            'unsupported must never equal the idle answer — that is the whole bug',
        );
    }

    if (failures > 0) {
        console.error(`\n${failures} assertion(s) failed.`);
        process.exit(1);
    }
    console.log('\nAll terminalSpawnCodingAgent tests passed.');
};

void run();
