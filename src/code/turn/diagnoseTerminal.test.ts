// Run: npx tsx src/code/turn/diagnoseTerminal.test.ts
//
// The diagnose_terminal handler (postmortem card 5): drives
// handleDiagnoseTerminal from a plain object — no PTY, no Tauri bridge — and
// locks the contract every handler group shares:
//
//   • EXACTLY ONE tool result per call (a dangling tool_call breaks the
//     OpenRouter replay);
//   • the Launch-mode guard (the tool is advertised only in Launch mode, but a
//     model that calls it anyway must get a real error paired with its call);
//   • an omitted id resolves to the most recent agent; a wrong-but-plausible
//     id is a real error, never a guess;
//   • the report the model sees is the formatted diagnostics (stats + kill
//     attribution + recent captured errors), not a raw dump.

import {
    handleDiagnoseTerminal,
    type LaunchToolContext,
} from './launchHandlers';
import { createAsserts, expectOneResult, makeContext, type ContextRecorder } from './testContext';
import type { TerminalAgentRef } from '../../lib/launchTools';

const { assert, eq, includes, done } = createAsserts();

const agentRef = (over: Partial<TerminalAgentRef> = {}): TerminalAgentRef => ({
    id: 'sess-1',
    name: 'fix-thing',
    cli: 'opencode',
    model: 'gemma4:12b',
    task: 'Fix the thing',
    cwd: '/repo-worktrees/launch-fix-thing',
    branch: 'launch/fix-thing',
    baseBranch: 'main',
    status: 'idle',
    summary: null,
    note: null,
    question: null,
    questionOptions: null,
    exitCode: null,
    startedAt: 0,
    endedAt: null,
    merged: false,
    ...over,
});

interface BuildOptions {
    toolName: string;
    args?: Record<string, unknown>;
    mode?: 'launch' | 'agent';
    agents?: TerminalAgentRef[];
    /** The report diagnoseTerminal returns. */
    report?: string;
}

function build(options: BuildOptions): { ctx: LaunchToolContext; rec: ContextRecorder; diagnosed: string[] } {
    const { ctx: base, rec } = makeContext({
        toolName: options.toolName,
        args: options.args ?? {},
        mode: options.mode ?? 'launch',
    });
    const agents = options.agents ?? [];
    const diagnosed: string[] = [];
    const ctx: LaunchToolContext = {
        ...base,
        model: 'orchestrator-model',
        spawnTerminalAgent: async (spec) => ({
            ok: true,
            id: 'sess-1',
            name: spec.name,
            branch: null,
            cli: spec.cli,
            model: spec.model,
            effort: spec.effort,
            message: `Started ${spec.name}.`,
        }),
        aborted: () => false,
        listTerminalAgents: () => agents,
        resolveTerminalAgent: (id) => {
            if (id) return agents.some((a) => a.id === id) ? id : null;
            return agents.length ? agents[agents.length - 1].id : null;
        },
        sendToTerminalAgent: async () => ({ ok: true }),
        readTerminalAgent: async (id) => `[AGENT: ${id}]`,
        diagnoseTerminal: async (id) => {
            diagnosed.push(id);
            return options.report ?? `TERMINAL DIAGNOSTICS — ${id}\n  live: yes`;
        },
        waitForTerminalAgent: async () => ({ status: 'idle', timedOut: false }),
        answerTerminalPrompt: async () => ({ ok: true, label: 'x' }),
        closeTerminalAgent: async () => ({ ok: true }),
        mergeTerminalAgent: async () => ({ ok: true, committed: true }),
        defaultLaunchCli: () => 'opencode',
        launchAlwaysDefaultModel: () => false,
        launchAutoSelectModels: () => false,
        launchModelLow: () => null,
        launchModelMedium: () => null,
        launchModelHigh: () => null,
        launchEffortLow: () => null,
        launchEffortMedium: () => null,
        launchEffortHigh: () => null,
        launchDefaultEffort: () => null,
        launchAutoApproveAll: () => false,
        askTerminalAgentSetup: async () => null,
        rememberedTerminalSetup: () => null,
        rememberTerminalSetup: () => {},
    };
    return { ctx, rec, diagnosed };
}

async function main(): Promise<void> {

// ── 1. The mode guard ─────────────────────────────────────────────────────────
console.log('\nmode guard');
{
    const { ctx, rec } = build({ toolName: 'diagnose_terminal', mode: 'agent' });
    const outcome = await handleDiagnoseTerminal(ctx);
    assert(outcome === 'next', 'the guard returns next');
    expectOneResult(rec, 'diagnose_terminal', eq, 'mode guard');
    includes(rec.results[0].content, 'only available in Launch mode', 'the refusal names the mode');
}

// ── 2. No agents at all ───────────────────────────────────────────────────────
console.log('\nno agents');
{
    const { ctx, rec } = build({ toolName: 'diagnose_terminal', args: { id: 'sess-1' } });
    const outcome = await handleDiagnoseTerminal(ctx);
    assert(outcome === 'next', 'the handler returns next');
    expectOneResult(rec, 'diagnose_terminal', eq, 'no agents');
    includes(rec.results[0].content, 'no terminal agents in this session yet', 'the miss is explained');
}

// ── 3. A wrong-but-plausible id is a real error, never a guess ────────────────
console.log('\nwrong id');
{
    const { ctx, rec } = build({
        toolName: 'diagnose_terminal',
        args: { id: 'sess-999' },
        agents: [agentRef()],
    });
    const outcome = await handleDiagnoseTerminal(ctx);
    assert(outcome === 'next', 'the handler returns next');
    expectOneResult(rec, 'diagnose_terminal', eq, 'wrong id');
    includes(rec.results[0].content, 'no terminal agent with id "sess-999"', 'the miss names the id');
    includes(rec.results[0].content, 'fix-thing [sess-1]', 'the live agents are listed');
}

// ── 4. An omitted id resolves to the most recent agent ────────────────────────
console.log('\nomitted id');
{
    const { ctx, rec, diagnosed } = build({
        toolName: 'diagnose_terminal',
        args: {},
        agents: [agentRef(), agentRef({ id: 'sess-2', name: 'second' })],
    });
    const outcome = await handleDiagnoseTerminal(ctx);
    assert(outcome === 'next', 'the handler returns next');
    expectOneResult(rec, 'diagnose_terminal', eq, 'omitted id');
    eq(diagnosed.length, 1, 'exactly one diagnose call');
    eq(diagnosed[0], 'sess-2', 'the omitted id resolves to the most recent agent');
    includes(rec.results[0].content, 'TERMINAL DIAGNOSTICS — sess-2', 'the report is the tool result');
}

// ── 5. The report is the formatted diagnostics, exactly once ──────────────────
console.log('\nreport passthrough');
{
    const report = 'TERMINAL DIAGNOSTICS — sess-1\n  kill attribution: reaper: conversation deleted';
    const { ctx, rec } = build({
        toolName: 'diagnose_terminal',
        args: { id: 'sess-1' },
        agents: [agentRef()],
        report,
    });
    const outcome = await handleDiagnoseTerminal(ctx);
    assert(outcome === 'next', 'the handler returns next');
    expectOneResult(rec, 'diagnose_terminal', eq, 'report passthrough');
    eq(rec.results[0].content, report, 'the formatted report is passed through verbatim');
}

// ── 6. An error report (stats unavailable) is passed through, not thrown ──────
console.log('\nerror report passthrough');
{
    const { ctx, rec } = build({
        toolName: 'diagnose_terminal',
        args: { id: 'sess-1' },
        agents: [agentRef()],
        report: 'Error: could not diagnose terminal session "sess-1": no such terminal session',
    });
    const outcome = await handleDiagnoseTerminal(ctx);
    assert(outcome === 'next', 'the handler returns next');
    expectOneResult(rec, 'diagnose_terminal', eq, 'error report');
    includes(rec.results[0].content, 'Error:', 'a failed read is reported as an error');
    includes(rec.results[0].content, 'no such terminal session', 'the underlying reason is included');
}

done('diagnoseTerminal');
}

void main();
