// Unit tests for run_command's run_in_background path (shellHandler.ts).
//
// Run: npx tsx src/code/turn/shellBackground.test.ts
//
// A separate file from shellHandler.test.ts on purpose: that file is the
// shared harness for the approval gate, and this feature's tests live here.
// The invariants that matter: the approval gate still applies BEFORE a
// background start; the turn is NOT blocked (the handler returns a task id
// immediately); the result tells the agent how to check the task; and a
// harness without the background executor degrades to a readable refusal.

import { handleRunCommand, type ShellToolContext } from './shellHandler';
import { resolveRecentProject } from '../../lib/codeTools';
import { createAsserts, expectOneResult, makeContext, type FakeContextOptions } from './testContext';
import type { CodeAutonomy, CodeMode } from '../codeEngineTypes';

const { eq, includes, done } = createAsserts();

interface Wiring {
    autonomy?: CodeAutonomy;
    allowed?: string[];
    currentMode?: CodeMode;
    backgroundIds?: string[];
    backgroundThrows?: string;
    /** Omit the background executor entirely (a harness that never wired it). */
    noBackground?: boolean;
}

const build = (options: FakeContextOptions, wiring: Wiring = {}) => {
    const { ctx, rec } = makeContext(options);
    const allowed = [...(wiring.allowed ?? [])];
    const full: ShellToolContext = {
        ...ctx,
        autonomy: () => wiring.autonomy ?? 'auto-edit-ask-commands',
        allowedCommands: () => allowed,
        addAllowedCommand: () => {},
        currentMode: () => wiring.currentMode ?? options.mode ?? 'agent',
        currentCwd: (rawCwd) => {
            const needle = String(rawCwd ?? '').trim();
            if (!needle) return { cwd: ctx.projectRoot, label: ctx.projectRoot ?? '.' };
            const resolved = resolveRecentProject(needle, []);
            if (!resolved.ok) return { error: resolved.error };
            return { cwd: resolved.value, label: resolved.value };
        },
        execCommand: async () => ({ output: 'ok', exitCode: 0 }),
        ...(wiring.noBackground
            ? {}
            : {
                  execCommandBackground: async () => {
                      if (wiring.backgroundThrows) throw new Error(wiring.backgroundThrows);
                      const id = wiring.backgroundIds?.shift() ?? 'task-1';
                      return id;
                  },
              }),
        notifyCommandRan: () => {},
    };
    return { ctx: full, rec };
};

console.log('run_in_background — starts without blocking, returns a task id');
{
    const { ctx, rec } = build(
        { toolName: 'run_command', args: { command: 'npm run build', run_in_background: true } },
        { currentMode: 'auto', backgroundIds: ['task-42'] },
    );
    eq(await handleRunCommand(ctx), 'next', 'the turn continues immediately');
    expectOneResult(rec, 'run_command', eq, 'background start');
    includes(rec.results[0]?.content ?? '', 'task-42', 'the result carries the task id');
    includes(rec.results[0]?.content ?? '', 'Started in background', 'the result says it started in background');
    includes(rec.results[0]?.content ?? '', 'check_background_task', 'the result points at the check tool');
    eq(rec.runningTools.length, 0, 'no blocking spinner was ever shown');
}

console.log('run_in_background — the approval gate still applies');
{
    // Agent mode + a mutating command: the card must come up BEFORE the spawn.
    const { ctx, rec } = build(
        { toolName: 'run_command', args: { command: 'npm install lodash', run_in_background: true } },
        { currentMode: 'agent', backgroundIds: ['task-1'] },
    );
    eq(await handleRunCommand(ctx), 'next', 'the turn continues');
    eq(rec.asks.length, 1, 'the approval card came up');
    eq(rec.results[0]?.content ?? '', 'The user declined to run this command. Do not retry it; continue without it or ask what to do instead.', 'a declined background command is refused, not spawned');
}

console.log('run_in_background — spawn failure and missing executor');
{
    const { ctx, rec } = build(
        { toolName: 'run_command', args: { command: 'npm run build', run_in_background: true } },
        { currentMode: 'auto', backgroundThrows: 'spawn exploded' },
    );
    eq(await handleRunCommand(ctx), 'next', 'a spawn failure is a recoverable refusal');
    includes(rec.results[0]?.content ?? '', 'failed to start in background', 'the failure is reported');
    includes(rec.results[0]?.content ?? '', 'spawn exploded', 'with the cause');

    const { ctx: ctx2, rec: rec2 } = build(
        { toolName: 'run_command', args: { command: 'npm run build', run_in_background: true } },
        { currentMode: 'auto', noBackground: true },
    );
    eq(await handleRunCommand(ctx2), 'next', 'a missing executor degrades gracefully');
    includes(rec2.results[0]?.content ?? '', 'background commands are not available', 'the refusal names the cause');
}

console.log('run_in_background — read-only and default-off');
{
    const { ctx: ctx3, rec: rec3 } = build(
        { toolName: 'run_command', args: { command: 'ls', run_in_background: true }, mode: 'plan', readOnly: true },
    );
    eq(await handleRunCommand(ctx3), 'endTurn', 'a read-only turn stops');
    eq(rec3.readOnlyBlocks.length, 1, 'the read-only banner was requested');

    // Without the flag the command still runs FOREGROUND (blocks the turn).
    const { ctx: ctx4, rec: rec4 } = build(
        { toolName: 'run_command', args: { command: 'ls' } },
        { currentMode: 'auto' },
    );
    eq(await handleRunCommand(ctx4), 'next', 'a plain run_command still runs');
    includes(rec4.results[0]?.content ?? '', 'exit code 0', 'and reports the foreground result');
}

done('shellBackground');
