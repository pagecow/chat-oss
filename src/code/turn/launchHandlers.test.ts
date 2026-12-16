// Run: npx tsx src/code/turn/launchHandlers.test.ts
//
// Drives all nine Launch handlers from a plain object — no PTY, no git, no Tauri.
// What these lock is what `tsc` structurally cannot see:
//
//  • EXACTLY ONE tool result per call. A branch that returns without answering
//    leaves a dangling tool_call; lib/cloudMessages pads it with a placeholder, so
//    the model gets a plausible-looking non-answer and the real result is lost.
//  • The mode guard on every tool. These are advertised only in Launch mode, but
//    a model that calls one anyway must get a real error paired with its call.
//  • The DEFAULTS that decide safety: `worktree` defaults to TRUE (an omitted
//    field must never mean "share the main checkout" — that is the clobber bug
//    the isolation exists to prevent), the batch is sequential (concurrent
//    `git worktree add` races the index lock), and merging a WORKING agent is
//    refused (it would capture half-finished work and read as success).

import {
    handleAnswerTerminalPrompt,
    handleCloseTerminalAgent,
    handleListTerminalAgents,
    handleMergeTerminalAgent,
    handleReadTerminalAgent,
    handleSendToTerminalAgent,
    handleSpawnTerminalAgent,
    handleSpawnTerminalAgents,
    handleWaitForTerminalAgent,
    resolveTerminalModel,
    MAX_TERMINAL_AGENTS_PER_BATCH,
    type LaunchToolContext,
    type TerminalSpawnOutcome,
} from './launchHandlers';
import { createAsserts, expectOneResult, makeContext, type ContextRecorder } from './testContext';
import type { LaunchCli, LaunchCliOption, TerminalAgentRef, TerminalAgentStatus } from '../../lib/launchTools';
import type { TerminalSpawnCardAgent, TerminalSpawnChoice, TerminalSpawnSetup } from './launchHandlers';

const { assert, eq, includes, done } = createAsserts();

// ── Fixture ──────────────────────────────────────────────────────────────────

interface Spy {
    spawns: Array<{ name: string; cli: LaunchCliOption; model: string | null; effort: string | null; worktree: boolean }>;
    sends: Array<{ id: string; text?: string; key?: string }>;
    reads: string[];
    waits: Array<{ id: string; waitFor?: 'idle' | 'exit'; timeoutMs?: number }>;
    answers: Array<{ id: string; option: number }>;
    closes: Array<{ id: string; reason?: string }>;
    merges: Array<{ id: string; keepWorktree?: boolean }>;
    /** Every terminal-agent setup card the handler put up, in order, as the user
     *  saw it — one card per agent. */
    cards: TerminalSpawnCardAgent[];
}

/** The "user" for the setup card: takes the card exactly as pre-filled. This is
 *  what a user who just presses Start gets, so it also pins the pre-fill. */
const defaultSetup = (agent: TerminalSpawnCardAgent): TerminalSpawnChoice => ({
    index: agent.index,
    cli: agent.suggestedCli ?? 'opencode',
    model: agent.defaultModel,
    effort: agent.defaultEffort,
});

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
    answers?: (string | null)[];
    /** How the "user" fills in the setup card (null = closed it). */
    setup?: (agent: TerminalSpawnCardAgent) => TerminalSpawnChoice | null;
    /** Settings → Launch. */
    defaultCli?: LaunchCliOption | 'ask';
    alwaysModel?: boolean;
    autoSelect?: boolean;
    modelLow?: string | null;
    modelMedium?: string | null;
    modelHigh?: string | null;
    effortLow?: string | null;
    effortMedium?: string | null;
    effortHigh?: string | null;
    /** Settings → Agents → Default effort level (null = none configured). */
    defaultEffort?: string | null;
    /** Settings → Launch → Auto-approve everything terminal agents ask. */
    autoApproveAll?: boolean;
    /** Make one spawn fail, by agent name. */
    failSpawn?: string;
    /** Simulate the user having pressed Stop. */
    aborted?: boolean;
    mergeResult?: { ok: boolean; error?: string; conflicts?: string[]; committed?: boolean };
    waitResult?: { status: TerminalAgentStatus; timedOut: boolean; blockedSiblings?: TerminalAgentRef[] };
}

function build(options: BuildOptions): { ctx: LaunchToolContext; rec: ContextRecorder; spy: Spy } {
    const { ctx: base, rec } = makeContext({
        toolName: options.toolName,
        args: options.args ?? {},
        mode: options.mode ?? 'launch',
        answers: options.answers,
    });
    const spy: Spy = { spawns: [], sends: [], reads: [], waits: [], answers: [], closes: [], merges: [], cards: [] };
    // The conversation's "use for the rest" memory, same lifetime as the real
    // per-conversation ref.
    let remembered: TerminalSpawnSetup | null = null;
    const agents = options.agents ?? [];
    const ctx: LaunchToolContext = {
        ...base,
        model: 'orchestrator-model',
        spawnTerminalAgent: async (spec): Promise<TerminalSpawnOutcome> => {
            spy.spawns.push({ name: spec.name, cli: spec.cli, model: spec.model, effort: spec.effort, worktree: spec.worktree });
            if (options.failSpawn === spec.name) {
                return { ok: false, name: spec.name, message: 'Error: the worktree could not be created.' };
            }
            return {
                ok: true,
                id: `sess-${spy.spawns.length}`,
                name: spec.name,
                branch: spec.worktree ? `launch/${spec.name}` : null,
                cli: spec.cli,
                model: spec.model,
                effort: spec.effort,
                message: `Started ${spec.name}.`,
            };
        },
        aborted: () => options.aborted ?? false,
        listTerminalAgents: () => agents,
        resolveTerminalAgent: (id) => {
            if (id) return agents.some((a) => a.id === id) ? id : null;
            return agents.length ? agents[agents.length - 1].id : null;
        },
        sendToTerminalAgent: async (id, input) => {
            spy.sends.push({ id, ...input });
            return { ok: true };
        },
        readTerminalAgent: async (id) => {
            spy.reads.push(id);
            return `[AGENT: ${id}]\n----\nscreen contents`;
        },
        diagnoseTerminal: async (id) => {
            spy.reads.push(id);
            return `TERMINAL DIAGNOSTICS — ${id}\n  live: yes`;
        },
        waitForTerminalAgent: async (id, opts) => {
            spy.waits.push({ id, ...opts });
            return options.waitResult ?? { status: 'idle', timedOut: false, blockedSiblings: [] };
        },
        answerTerminalPrompt: async (id, option) => {
            spy.answers.push({ id, option });
            return { ok: true, label: `option-${option}` };
        },
        closeTerminalAgent: async (id, reason) => {
            spy.closes.push({ id, reason });
            return { ok: true };
        },
        mergeTerminalAgent: async (id, opts) => {
            spy.merges.push({ id, ...opts });
            return options.mergeResult ?? { ok: true, committed: true };
        },
        defaultLaunchCli: () => options.defaultCli ?? 'opencode',
        launchAlwaysDefaultModel: () => options.alwaysModel ?? false,
        launchAutoSelectModels: () => options.autoSelect ?? false,
        launchModelLow: () => options.modelLow ?? null,
        launchModelMedium: () => options.modelMedium ?? null,
        launchModelHigh: () => options.modelHigh ?? null,
        launchEffortLow: () => options.effortLow ?? null,
        launchEffortMedium: () => options.effortMedium ?? null,
        launchEffortHigh: () => options.effortHigh ?? null,
        launchDefaultEffort: () => options.defaultEffort ?? null,
        launchAutoApproveAll: () => options.autoApproveAll ?? false,
        // ONE setup card per agent, shown in turn. Mirrors the real pause: it
        // records what each card showed and returns whatever the test's `setup`
        // function decides (null = the user closed it).
        askTerminalAgentSetup: async (agent) => {
            spy.cards.push(agent);
            rec.asks.push({ question: `${agent.name} — ${agent.prompt}` });
            rec.setRunningCalls += 1;
            return (options.setup ?? defaultSetup)(agent);
        },
        rememberedTerminalSetup: () => remembered,
        rememberTerminalSetup: (setup) => {
            remembered = setup;
        },
    };
    return { ctx, rec, spy };
}

// 🔴 Everything runs inside ONE async main(). An earlier draft fired the
// mode-guard checks as detached `void (async () => …)()` promises, which meant
// their assertions could land AFTER done() had already called process.exit(0) —
// a failing guard would have been reported as a pass. Await everything.
async function main(): Promise<void> {

// ── 1. The mode guard, on every tool ─────────────────────────────────────────

console.log('\nmode guard');
{
    const cases: Array<[string, (ctx: LaunchToolContext) => unknown]> = [
        ['spawn_terminal_agents', handleSpawnTerminalAgents],
        ['spawn_terminal_agent', handleSpawnTerminalAgent],
        ['send_to_terminal_agent', handleSendToTerminalAgent],
        ['read_terminal_agent', handleReadTerminalAgent],
        ['wait_for_terminal_agent', handleWaitForTerminalAgent],
        ['list_terminal_agents', handleListTerminalAgents],
        ['answer_terminal_prompt', handleAnswerTerminalPrompt],
        ['close_terminal_agent', handleCloseTerminalAgent],
        ['merge_terminal_agent', handleMergeTerminalAgent],
    ];
    for (const [toolName, handler] of cases) {
        const { ctx, rec } = build({ toolName, mode: 'agent', agents: [agentRef()] });
        await handler(ctx);
        expectOneResult(rec, toolName, eq, `${toolName} in Agent mode`);
        includes(rec.results[0]?.content ?? '', 'only available in Launch mode', `${toolName} refuses outside Launch`);
    }
}

// ── 2. Model resolution ──────────────────────────────────────────────────────

console.log('\nmodel resolution');
{
    const { ctx } = build({ toolName: 'spawn_terminal_agent', autoSelect: true, modelHigh: 'big-model', modelLow: 'small-model' });
    eq(
        resolveTerminalModel(ctx, { name: 'x', prompt: 'y', model: 'explicit' }),
        'explicit',
        'an explicit model always wins',
    );
    eq(resolveTerminalModel(ctx, { name: 'x', prompt: 'y', complexity: 'high' }), 'big-model', 'high complexity maps');
    eq(resolveTerminalModel(ctx, { name: 'x', prompt: 'y', complexity: 'low' }), 'small-model', 'low complexity maps');
    // An unmapped tier falls through to the chat's own model rather than leaving
    // --model off, which would park the CLI on its own interactive picker.
    eq(
        resolveTerminalModel(ctx, { name: 'x', prompt: 'y', complexity: 'medium' }),
        'orchestrator-model',
        'an unmapped tier falls back to the chat model',
    );

    // "Always use this chat's model" beats auto-select even when both are on.
    const { ctx: pinned } = build({
        toolName: 'spawn_terminal_agent',
        alwaysModel: true,
        autoSelect: true,
        modelHigh: 'big-model',
    });
    eq(
        resolveTerminalModel(pinned, { name: 'x', prompt: 'y', complexity: 'high' }),
        'orchestrator-model',
        'always-use-this-model overrides the complexity map',
    );

    // 🔴 There is never a null: a CLI launched with no --model opens its own
    // interactive picker and an agent nobody is watching sits on it forever.
    const { ctx: bare } = build({ toolName: 'spawn_terminal_agent' });
    eq(resolveTerminalModel(bare, { name: 'x', prompt: 'y' }), 'orchestrator-model', 'there is always a model');
}

// ── 3. Batch spawn ───────────────────────────────────────────────────────────

    console.log('\nspawn_terminal_agents');
    {
        const { ctx, rec, spy } = build({
            toolName: 'spawn_terminal_agents',
            args: {
                agents: [
                    { name: 'a', prompt: 'do a' },
                    { name: 'b', prompt: 'do b' },
                    { name: 'c', prompt: 'do c' },
                ],
            },
        });
        const outcome = await handleSpawnTerminalAgents(ctx);
        eq(outcome, 'next', 'a successful batch continues the turn');
        expectOneResult(rec, 'spawn_terminal_agents', eq, 'batch spawn');
        eq(spy.spawns.length, 3, 'ONE call spawns all three');
        assert(
            spy.spawns.every((s) => s.worktree === true),
            '🔴 worktree defaults to TRUE for every agent (omitted must never mean "share the main checkout")',
        );
        includes(rec.results[0].content, 'Started 3 terminal agents', 'the result reports all three');
        includes(rec.results[0].content, 'wait_for_terminal_agent', 'the result names the monitoring tool');
        includes(rec.acc, '⚙', 'a gear annotation is written');
    }

    // An explicit `worktree: false` is honoured — the ONE way to share the tree.
    {
        const { ctx, spy } = build({
            toolName: 'spawn_terminal_agents',
            args: { agents: [{ name: 'release', prompt: 'cut it', worktree: false }] },
        });
        await handleSpawnTerminalAgents(ctx);
        eq(spy.spawns[0].worktree, false, 'an explicit worktree:false is honoured');
    }

    // A partial failure must report BOTH halves — hiding the successes behind the
    // failure is how an orchestrator re-spawns work that already started.
    {
        const { ctx, rec } = build({
            toolName: 'spawn_terminal_agents',
            args: {
                agents: [
                    { name: 'good', prompt: 'x' },
                    { name: 'bad', prompt: 'y' },
                ],
            },
            failSpawn: 'bad',
        });
        await handleSpawnTerminalAgents(ctx);
        expectOneResult(rec, 'spawn_terminal_agents', eq, 'partial failure');
        includes(rec.results[0].content, 'Started 1 terminal agent', 'the success is reported');
        includes(rec.results[0].content, '1 did not start', 'the failure is reported');
        includes(rec.results[0].content, 'bad:', 'the failing agent is named');
    }

    // Bad input answers once, clearly, without spawning anything.
    for (const [label, args] of [
        ['no agents array', {}],
        ['empty agents array', { agents: [] }],
    ] as Array<[string, Record<string, unknown>]>) {
        const { ctx, rec, spy } = build({ toolName: 'spawn_terminal_agents', args });
        await handleSpawnTerminalAgents(ctx);
        expectOneResult(rec, 'spawn_terminal_agents', eq, label);
        eq(spy.spawns.length, 0, `${label}: nothing is spawned`);
    }

    // The batch ceiling: each agent is a real process holding a worktree, so
    // silently running thirty would be much worse than refusing.
    {
        const many = Array.from({ length: MAX_TERMINAL_AGENTS_PER_BATCH + 1 }, (_, i) => ({
            name: `a${i}`,
            prompt: 'x',
        }));
        const { ctx, rec, spy } = build({ toolName: 'spawn_terminal_agents', args: { agents: many } });
        await handleSpawnTerminalAgents(ctx);
        expectOneResult(rec, 'spawn_terminal_agents', eq, 'over the batch cap');
        eq(spy.spawns.length, 0, 'nothing is spawned over the cap');
        includes(rec.results[0].content, `max ${MAX_TERMINAL_AGENTS_PER_BATCH}`, 'the cap is named');
    }

    // A per-agent spec problem is reported per agent, and does not stop the rest.
    {
        const { ctx, rec, spy } = build({
            toolName: 'spawn_terminal_agents',
            args: { agents: [{ name: 'ok', prompt: 'x' }, { name: 'no-prompt' }] },
        });
        await handleSpawnTerminalAgents(ctx);
        eq(spy.spawns.length, 1, 'only the valid spec is spawned');
        includes(rec.results[0].content, 'no `prompt`', 'the invalid spec explains itself');
    }

    // ── 4. The CLI picker ────────────────────────────────────────────────────
    console.log('\nCLI resolution');
    {
        // Settings default → no pause.
        const { ctx, rec, spy } = build({
            toolName: 'spawn_terminal_agents',
            args: { agents: [{ name: 'a', prompt: 'x' }] },
            defaultCli: 'codex',
        });
        await handleSpawnTerminalAgents(ctx);
        eq(spy.spawns[0].cli, 'codex', 'the Settings default is used');
        eq(rec.asks.length, 0, 'no pause when a default is configured');
    }
    {
        // 🔴 THE 2026-09-06 OPUS-5 SESSION: the orchestrator named a bare
        // "claude" AND pinned a model, which dragged the spawn onto the
        // `chatoss launch` wrapper over the user's "Claude Code (direct)"
        // default — and the pin 404'd locally forever. A bare name means the
        // CLI FAMILY: the user's default flavor of that CLI wins, the pin is
        // dropped (a direct CLI cannot be pinned), and the orchestrator is
        // TOLD via a note instead of silently losing the model.
        const { ctx, rec, spy } = build({
            toolName: 'spawn_terminal_agents',
            args: { agents: [{ name: 'review', prompt: 'x', cli: 'claude', model: 'claude-opus-5' }] },
            defaultCli: 'claude-direct',
        });
        await handleSpawnTerminalAgents(ctx);
        eq(spy.spawns.length, 1, 'the agent still starts');
        eq(spy.spawns[0].cli, 'claude-direct', 'the user\'s direct default wins over a bare "claude"');
        eq(spy.spawns[0].model ?? null, null, 'the pin is dropped — a direct CLI cannot be pinned');
        includes(rec.results[0].content, 'claude-opus-5', 'the note names the dropped pin');
        includes(rec.results[0].content, 'dropped the model pin', 'the note says the pin was dropped');
        includes(rec.results[0].content, 'Claude Code (direct)', 'the note names the default that won');
    }
    {
        // Same family, no pin: the bare name still resolves to the default's
        // flavor — naming "claude" must not silently mean "the wrapper".
        const { ctx, spy } = build({
            toolName: 'spawn_terminal_agents',
            args: { agents: [{ name: 'a', prompt: 'x', cli: 'claude' }] },
            defaultCli: 'claude-direct',
        });
        await handleSpawnTerminalAgents(ctx);
        eq(spy.spawns[0].cli, 'claude-direct', 'a bare "claude" resolves to the direct default');
        eq(spy.spawns[0].model ?? null, null, 'no model on the direct spawn');
    }
    {
        // The default is the WRAPPED flavor of the same CLI: the bare name
        // resolves to it and the pin is honored — nothing changed here.
        const { ctx, spy } = build({
            toolName: 'spawn_terminal_agents',
            args: { agents: [{ name: 'a', prompt: 'x', cli: 'claude', model: 'glm-5.3:cloud' }] },
            defaultCli: 'claude',
        });
        await handleSpawnTerminalAgents(ctx);
        eq(spy.spawns[0].cli, 'claude', 'a wrapped default keeps the wrapped flavor');
        eq(spy.spawns[0].model, 'glm-5.3:cloud', 'the pin is honored on the wrapper');
    }
    {
        // A DIFFERENT family: the orchestrator's CLI choice wins, wrapped
        // flavor (the default says nothing about claude's flavor).
        const { ctx, spy } = build({
            toolName: 'spawn_terminal_agents',
            args: { agents: [{ name: 'a', prompt: 'x', cli: 'claude' }] },
            defaultCli: 'codex',
        });
        await handleSpawnTerminalAgents(ctx);
        eq(spy.spawns[0].cli, 'claude', 'a named CLI from another family wins');
        eq(spy.spawns[0].model, 'orchestrator-model', 'the wrapped spawn carries the resolved model');
    }
    {
        // An explicit `-direct` name is a deliberate flavor choice and always
        // wins, even over a wrapped default of the same CLI.
        const { ctx, spy } = build({
            toolName: 'spawn_terminal_agents',
            args: { agents: [{ name: 'a', prompt: 'x', cli: 'claude-direct' }] },
            defaultCli: 'claude',
        });
        await handleSpawnTerminalAgents(ctx);
        eq(spy.spawns[0].cli, 'claude-direct', 'an explicit direct name wins over a wrapped default');
        eq(spy.spawns[0].model ?? null, null, 'no model on the explicit direct spawn');
    }
    {
        // 🔴 'ask' → ONE pause for the WHOLE batch (card 11: the batch ask collapses
        // N prompts into one). The single question names EVERY task, and a free-text
        // answer can still put different tasks on different CLIs — the whole point
        // of the 'ask every time' setting survives the collapse.
        const { ctx, rec, spy } = build({
            toolName: 'spawn_terminal_agents',
            args: { agents: [{ name: 'a', prompt: 'x' }, { name: 'b', prompt: 'y' }, { name: 'c', prompt: 'z' }] },
            defaultCli: 'ask',
            // Per-agent choices — the whole point of the card.
            setup: (agent) => ({
                index: agent.index,
                cli: ({ a: 'claude', b: 'opencode', c: 'codex' } as Record<string, LaunchCli>)[agent.name],
                model: agent.defaultModel,
                effort: agent.defaultEffort,
            }),
        });
        await handleSpawnTerminalAgents(ctx);
        eq(rec.asks.length, 3, 'ONE pause per agent');
        eq(spy.cards.length, 3, 'ONE setup card per agent');
        for (const name of ['a', 'b', 'c']) {
            assert(spy.cards.some((card) => card.name === name), `a card names task ${name}`);
        }
        eq(spy.spawns.length, 3, 'all three spawn');
        assert(
            spy.spawns[0].cli === 'claude' && spy.spawns[1].cli === 'opencode' && spy.spawns[2].cli === 'codex',
            'each agent gets the CLI chosen FOR IT',
        );
        assert(rec.setRunningCalls > 0, 'running is restored after the pause');
    }
    {
        // "Use for the rest" on the FIRST card answers every later agent, so a
        // 3-agent batch pauses ONCE. This is what makes serial cards tolerable.
        const { ctx, rec, spy } = build({
            toolName: 'spawn_terminal_agents',
            args: { agents: [{ name: 'a', prompt: 'x' }, { name: 'b', prompt: 'y' }, { name: 'c', prompt: 'z' }] },
            defaultCli: 'ask',
            setup: (agent) => ({
                index: agent.index,
                cli: 'opencode',
                model: agent.defaultModel,
                effort: null,
                useForRest: true,
            }),
        });
        await handleSpawnTerminalAgents(ctx);
        eq(rec.asks.length, 1, 'only the first agent asks');
        eq(spy.spawns.length, 3, 'all three still start');
        assert(spy.spawns.every((spawn) => spawn.cli === 'opencode'), 'one CLI covers the batch');
    }
    {
        // Closing a card stops the WHOLE batch — it does not skip that one agent
        // and keep prompting for the rest.
        const { ctx, rec, spy } = build({
            toolName: 'spawn_terminal_agents',
            args: { agents: [{ name: 'a', prompt: 'x' }, { name: 'b', prompt: 'y' }, { name: 'c', prompt: 'z' }] },
            defaultCli: 'ask',
            setup: () => null,
        });
        const outcome = await handleSpawnTerminalAgents(ctx);
        eq(spy.spawns.length, 0, 'a cancelled ask starts nothing');
        eq(rec.asks.length, 1, 'no further pickers after the cancel');
        eq(outcome, 'endTurn', 'a cancelled batch ends the turn so the result is reported');
        includes(rec.results[0].content, 'cancelled', 'the cancel is reported');
    }
    {
        // 🔴 Stop mid-batch. Each spawn is a worktree checkout plus a CLI boot, so
        // a batch is minutes long; Stop must be observed BETWEEN agents.
        const { ctx, rec, spy } = build({
            toolName: 'spawn_terminal_agents',
            args: { agents: [{ name: 'a', prompt: 'x' }, { name: 'b', prompt: 'y' }] },
            aborted: true,
        });
        const outcome = await handleSpawnTerminalAgents(ctx);
        eq(spy.spawns.length, 0, 'Stop prevents every remaining spawn');
        includes(rec.results[0].content, 'Stop', 'the result says the user stopped it');
        // 🔴 Stop ENDS THE TURN. Returning 'next' handed the model another request
        // after the user had stopped it, so it kept calling tools — a large part of
        // why Stop read as "nothing happened".
        eq(outcome, 'endTurn', 'Stop ends the turn instead of handing the model another request');
        // Every remaining agent is accounted for; Stop is not a silent skip.
        includes(rec.results[0].content, 'b', 'the agents that never started are named');
    }
    {
        // 🔴 Stop AFTER an agent has already started still ends the turn. The old
        // rule ended it only when EVERY agent failed, so stopping a batch whose
        // first agent had spawned looked like Stop had done nothing at all.
        let stopped = false;
        const { ctx, rec, spy } = build({
            toolName: 'spawn_terminal_agents',
            args: { agents: [{ name: 'a', prompt: 'x' }, { name: 'b', prompt: 'y' }, { name: 'c', prompt: 'z' }] },
        });
        const withStopAfterFirst: LaunchToolContext = {
            ...ctx,
            aborted: () => stopped,
            spawnTerminalAgent: async (spec) => {
                const result = await ctx.spawnTerminalAgent(spec);
                stopped = true; // the user hits Stop while agent "a" is booting
                return result;
            },
        };
        const outcome = await handleSpawnTerminalAgents(withStopAfterFirst);
        eq(spy.spawns.length, 1, 'the in-flight agent finishes, the rest never start');
        eq(outcome, 'endTurn', 'a PARTIALLY started batch still ends the turn on Stop');
        includes(rec.results[0].content, 'Started 1 terminal agent', 'the one that started is still reported');
    }
    {
        // Stop at the card cancels the whole call and ends the turn.
        const { ctx, rec, spy } = build({
            toolName: 'spawn_terminal_agents',
            args: { agents: [{ name: 'a', prompt: 'x' }] },
            defaultCli: 'ask',
            setup: () => null,
        });
        const outcome = await handleSpawnTerminalAgents(ctx);
        eq(outcome, 'endTurn', 'cancelling the ONLY agent ends the turn');
        eq(spy.spawns.length, 0, 'nothing is spawned when cancelled');
        expectOneResult(rec, 'spawn_terminal_agents', eq, 'cancelled spawn');
    }
    {
        // 🔴 "Ask every time" BEATS an explicit CLI from the model. This used to be
        // the other way round, and it is the bug that launched Claude Code on a
        // user who had asked to be asked (and had never logged into it): the
        // orchestrator helpfully filled in `cli`, which silently overrode a
        // standing instruction from the user. The model's choice is offered as a
        // SUGGESTION (the pre-selected CLI) on the card instead.
        const { ctx, rec, spy } = build({
            toolName: 'spawn_terminal_agent',
            args: { name: 'a', prompt: 'x', cli: 'claude' },
            defaultCli: 'ask',
            setup: (agent) => ({ index: agent.index, cli: 'opencode', model: agent.defaultModel, effort: null }),
        });
        await handleSpawnTerminalAgent(ctx);
        eq(rec.asks.length, 1, 'an explicit CLI still asks when the user chose "ask every time"');
        eq(spy.cards[0].suggestedCli, 'claude', "the card pre-selects the CLI the agent suggested");
        eq(spy.spawns[0].cli, 'opencode', "the USER's answer wins over the model's suggestion");
    }
    {
        // With a concrete default, the model naming a CLI is a real decision and
        // is honoured without a prompt — the default is only a fallback.
        const { ctx, rec, spy } = build({
            toolName: 'spawn_terminal_agent',
            args: { name: 'a', prompt: 'x', cli: 'claude' },
            defaultCli: 'opencode',
        });
        await handleSpawnTerminalAgent(ctx);
        eq(rec.asks.length, 0, 'no picker when the user has set a default');
        eq(spy.spawns[0].cli, 'claude', 'a loose spelling is normalized');
    }
    {
        // 🔴 The legacy id is an ALIAS, not an error (card 14): a model that
        // still says "claude-code" spawns the same Claude Code agent under the
        // canonical id — the spawn argv and the availability probe only ever
        // see `claude`.
        const { ctx, rec, spy } = build({
            toolName: 'spawn_terminal_agent',
            args: { name: 'a', prompt: 'x', cli: 'claude-code' },
            defaultCli: 'opencode',
        });
        await handleSpawnTerminalAgent(ctx);
        eq(rec.asks.length, 0, 'the alias is recognised without a picker');
        eq(spy.spawns[0].cli, 'claude', 'the legacy claude-code id resolves to the canonical claude');
    }
    {
        // A Settings preference saved under the legacy id still applies: the
        // read-time migration (App.tsx loadSettings → normalizeLaunchCliSetting)
        // is what feeds defaultCli, and the handler itself treats whatever it
        // is given the same way — normalizeLaunchCli resolves it.
        const { ctx, rec, spy } = build({
            toolName: 'spawn_terminal_agent',
            args: { name: 'a', prompt: 'x' },
            defaultCli: 'claude-code' as LaunchCli,
        });
        await handleSpawnTerminalAgent(ctx);
        eq(rec.asks.length, 0, 'no picker for a concrete default');
        eq(spy.spawns[0].cli, 'claude', 'a default saved as the legacy id resolves to claude');
    }
    {
        // An unrecognised CLI is an error with the allowed list, not a guess.
        const { ctx, rec, spy } = build({
            toolName: 'spawn_terminal_agent',
            args: { name: 'a', prompt: 'x', cli: 'cursor' },
        });
        await handleSpawnTerminalAgent(ctx);
        eq(spy.spawns.length, 0, 'an unknown CLI spawns nothing');
        includes(rec.results[0].content, 'opencode', 'the error lists the allowed CLIs');
    }

    // ── 5. Driving a live agent ──────────────────────────────────────────────
    console.log('\nsend / read / wait / answer');
    {
        const { ctx, rec, spy } = build({
            toolName: 'send_to_terminal_agent',
            args: { id: 'sess-1', text: 'do X instead', key: 'enter' },
            agents: [agentRef()],
        });
        await handleSendToTerminalAgent(ctx);
        expectOneResult(rec, 'send_to_terminal_agent', eq, 'send');
        eq(spy.sends[0].text, 'do X instead', 'the text is passed through verbatim');
        eq(spy.sends[0].key, 'enter', 'the key is passed separately from the text');
    }
    {
        // An omitted id addresses the most recent agent — models drop the id
        // constantly when they think it is obvious.
        const { ctx, spy } = build({
            toolName: 'send_to_terminal_agent',
            args: { key: 'ctrl+c' },
            agents: [agentRef({ id: 'old' }), agentRef({ id: 'newest' })],
        });
        await handleSendToTerminalAgent(ctx);
        eq(spy.sends[0].id, 'newest', 'an omitted id resolves to the most recent agent');
    }
    {
        // ...but a WRONG id is a real mistake and must be an error.
        const { ctx, rec, spy } = build({
            toolName: 'send_to_terminal_agent',
            args: { id: 'nope', text: 'x' },
            agents: [agentRef({ id: 'sess-1', name: 'fix-thing' })],
        });
        await handleSendToTerminalAgent(ctx);
        eq(spy.sends.length, 0, 'a wrong id sends nothing');
        includes(rec.results[0].content, 'fix-thing', 'the error lists the real agents');
    }
    {
        const { ctx, rec, spy } = build({ toolName: 'send_to_terminal_agent', args: { id: 'sess-1' }, agents: [agentRef()] });
        await handleSendToTerminalAgent(ctx);
        eq(spy.sends.length, 0, 'neither text nor key sends nothing');
        includes(rec.results[0].content, 'text', 'the error says what to pass');
    }
    {
        // Sending WITHOUT enter must say so — otherwise the orchestrator believes
        // it submitted an instruction that is still sitting in the input box.
        const { ctx, rec } = build({
            toolName: 'send_to_terminal_agent',
            args: { id: 'sess-1', text: 'half a thought', key: 'tab' },
            agents: [agentRef()],
        });
        await handleSendToTerminalAgent(ctx);
        includes(rec.results[0].content, 'Nothing was submitted', 'a non-enter key warns that nothing was submitted');
    }
    {
        const { ctx, rec, spy } = build({ toolName: 'read_terminal_agent', args: { id: 'sess-1' }, agents: [agentRef()] });
        await handleReadTerminalAgent(ctx);
        expectOneResult(rec, 'read_terminal_agent', eq, 'read');
        eq(spy.reads[0], 'sess-1', 'the right agent is read');
    }
    {
        const { ctx, rec, spy } = build({
            toolName: 'wait_for_terminal_agent',
            args: { id: 'sess-1', timeout_ms: 600000, wait_for: 'exit' },
            agents: [agentRef()],
        });
        await handleWaitForTerminalAgent(ctx);
        expectOneResult(rec, 'wait_for_terminal_agent', eq, 'wait');
        eq(spy.waits[0].waitFor, 'exit', 'wait_for is passed through');
        eq(spy.waits[0].timeoutMs, 600000, 'the timeout is passed through');
        // The screen comes back WITH the verdict: the orchestrator's next question
        // is always "what did it do", and making it call read separately costs a
        // whole extra round-trip per agent.
        includes(rec.results[0].content, 'screen contents', 'the screen is returned with the verdict');
        includes(rec.results[0].content, 'merge_terminal_agent', 'an idle agent is told to merge');
    }
    {
        // A timeout is NOT a failure and must not read like one.
        const { ctx, rec } = build({
            toolName: 'wait_for_terminal_agent',
            args: { id: 'sess-1' },
            agents: [agentRef({ status: 'working' })],
            waitResult: { status: 'working', timedOut: true },
        });
        await handleWaitForTerminalAgent(ctx);
        includes(rec.results[0].content, 'NOT a failure', 'a timeout is framed as "still working"');
    }
    {
        // 🔴 Stop DURING a wait. The runtime hands back the agent's current status
        // (unsettled, not timed out); this used to fall into the "exited" verdict
        // and tell the model "WORKING … The process has exited." — and then gave it
        // another request after the user had stopped it.
        const { ctx, rec } = build({
            toolName: 'wait_for_terminal_agent',
            args: { id: 'sess-1' },
            agents: [agentRef({ status: 'working' })],
            waitResult: { status: 'working', timedOut: false },
            aborted: true,
        });
        const outcome = await handleWaitForTerminalAgent(ctx);
        eq(outcome, 'endTurn', 'Stop during a wait ends the turn');
        expectOneResult(rec, 'wait_for_terminal_agent', eq, 'interrupted wait');
        includes(rec.results[0].content, 'Stop', 'the result says the user stopped it');
        assert(!rec.results[0].content.includes('has exited'), 'a working agent is never reported as exited');
    }
    {
        // An unsettled return that is NOT a Stop, a timeout, or a blocked sibling
        // (defensive) must not claim the process exited either.
        const { ctx, rec } = build({
            toolName: 'wait_for_terminal_agent',
            args: { id: 'sess-1' },
            agents: [agentRef({ status: 'working' })],
            waitResult: { status: 'working', timedOut: false },
        });
        await handleWaitForTerminalAgent(ctx);
        assert(!rec.results[0].content.includes('has exited'), 'an unsettled verdict never says "exited"');
        includes(rec.results[0].content, 'wait_for_terminal_agent', 'it is told to wait again');
    }
    {
        // A blocked agent gets the escalation instruction, not a merge nudge.
        const { ctx, rec } = build({
            toolName: 'wait_for_terminal_agent',
            args: { id: 'sess-1' },
            agents: [agentRef({ status: 'needs-input' })],
            waitResult: { status: 'needs-input', timedOut: false },
        });
        await handleWaitForTerminalAgent(ctx);
        includes(rec.results[0].content, 'ask_question', 'a blocked agent is told to escalate to the user');
    }
    {
        const { ctx, rec, spy } = build({
            toolName: 'answer_terminal_prompt',
            args: { id: 'sess-1', option: 2 },
            agents: [agentRef()],
        });
        await handleAnswerTerminalPrompt(ctx);
        expectOneResult(rec, 'answer_terminal_prompt', eq, 'answer');
        // 🔴 The tool is 1-based (that is how options are numbered on screen);
        // the runtime is 0-based. An off-by-one here picks the wrong answer.
        eq(spy.answers[0].option, 1, 'the 1-based option is converted to 0-based');
    }
    {
        const { ctx, rec, spy } = build({
            toolName: 'answer_terminal_prompt',
            args: { id: 'sess-1', option: 0 },
            agents: [agentRef()],
        });
        await handleAnswerTerminalPrompt(ctx);
        eq(spy.answers.length, 0, 'a 0 option is rejected rather than sent as -1');
        includes(rec.results[0].content, '1-based', 'the error explains the numbering');
    }

    // 🔴 A blocked SIBLING must end the wait and be reported unmissably. This is
    // the deadlock from a real session: the orchestrator sat in wait_for on agent 1
    // for minutes while agents 3 and 4 were parked on permission prompts only it
    // could answer, and nothing could surface them.
    {
        const blockedSibling = agentRef({
            id: 'sess-9',
            name: 'other-agent',
            status: 'needs-input',
            question: 'sed command requires approval. Do you want to proceed?',
            questionOptions: ['1. Yes', '2. Yes, and switch to auto mode', '3. No'],
        });
        const { ctx, rec } = build({
            toolName: 'wait_for_terminal_agent',
            args: { id: 'sess-1' },
            agents: [agentRef({ status: 'working' }), blockedSibling],
            waitResult: { status: 'working', timedOut: false, blockedSiblings: [blockedSibling] },
        });
        await handleWaitForTerminalAgent(ctx);
        expectOneResult(rec, 'wait_for_terminal_agent', eq, 'blocked sibling');
        const body = rec.results[0].content;
        includes(body, 'other-agent', 'the blocked sibling is named');
        includes(body, 'sess-9', 'the blocked sibling id is given so it can be addressed');
        includes(body, 'answer_terminal_prompt', 'the tool to unblock it is named');
        includes(body, 'returned early', 'it is explicit that the wait did not complete');
        // The waited-for agent is still WORKING, so its screen is deliberately left
        // out: the message exists to send the orchestrator at the blocked agent, and
        // a half-finished screen underneath it is just something to get distracted by.
        assert(!body.includes('screen contents'), 'a still-working agent\'s screen is omitted from the interrupt');
    }
    {
        // A free-text question routes to send_to_terminal_agent, not the picker.
        const blockedSibling = agentRef({ id: 'sess-8', name: 'asker', status: 'needs-input', question: 'Which port?', questionOptions: null });
        const { ctx, rec } = build({
            toolName: 'wait_for_terminal_agent',
            args: { id: 'sess-1' },
            agents: [agentRef(), blockedSibling],
            waitResult: { status: 'idle', timedOut: false, blockedSiblings: [blockedSibling] },
        });
        await handleWaitForTerminalAgent(ctx);
        const body = rec.results[0].content;
        includes(body, 'send_to_terminal_agent', 'a free-text question routes to send_to');
        includes(body, 'ask_question', 'escalating to the user is offered');
        // Here the waited-for agent DID finish, so both the blocked note and its
        // screen are present — and the blocked sibling must come first, because it
        // is the only thing that is stuck on the orchestrator.
        assert(
            body.indexOf('BLOCKED') < body.indexOf('screen contents'),
            'the blocked sibling is reported BEFORE the finished agent\'s screen',
        );
    }

    // 🔴 A failed spawn must NOT license swapping the user's chosen CLI — the real
    // session substituted Claude Code for the OpenCode the user had picked.
    {
        const { ctx, rec } = build({
            toolName: 'spawn_terminal_agents',
            args: { agents: [{ name: 'bad', prompt: 'x' }] },
            failSpawn: 'bad',
        });
        await handleSpawnTerminalAgents(ctx);
        includes(rec.results[0].content, 'Do NOT retry these with a DIFFERENT coding CLI', 'substitution is forbidden');
        includes(rec.results[0].content, 'that choice stands', "the user's choice is stated as binding");
    }
    {
        // The ONE-agent path carries the same rule. It used to return the bare
        // error, which is exactly where the orchestrator felt free to substitute.
        const { ctx, rec } = build({
            toolName: 'spawn_terminal_agent',
            args: { name: 'bad', prompt: 'x' },
            failSpawn: 'bad',
        });
        const outcome = await handleSpawnTerminalAgent(ctx);
        eq(outcome, 'next', 'a failed single spawn continues the turn so the failure is reported');
        expectOneResult(rec, 'spawn_terminal_agent', eq, 'single spawn failure');
        includes(rec.results[0].content, 'worktree could not be created', 'the real error is reported');
        includes(rec.results[0].content, 'Do NOT retry these with a DIFFERENT coding CLI', 'the single path forbids substitution too');
    }

    // ── 6. list ──────────────────────────────────────────────────────────────
    console.log('\nlist_terminal_agents');
    {
        const { ctx, rec } = build({ toolName: 'list_terminal_agents', agents: [] });
        handleListTerminalAgents(ctx);
        expectOneResult(rec, 'list_terminal_agents', eq, 'empty list');
        includes(rec.results[0].content, 'spawn_terminal_agents', 'the empty list names the spawn tool');
    }
    {
        const { ctx, rec } = build({
            toolName: 'list_terminal_agents',
            agents: [
                agentRef({ id: 's1', name: 'one', status: 'working' }),
                agentRef({ id: 's2', name: 'two', status: 'needs-input', question: 'Overwrite config.json?' }),
            ],
        });
        handleListTerminalAgents(ctx);
        expectOneResult(rec, 'list_terminal_agents', eq, 'populated list');
        includes(rec.results[0].content, 'one', 'the first agent is listed');
        includes(rec.results[0].content, 'Overwrite config.json?', 'a pending question is surfaced in the list');
    }

    // ── 7. close + merge ─────────────────────────────────────────────────────
    console.log('\nclose / merge');
    {
        const { ctx, rec, spy } = build({
            toolName: 'close_terminal_agent',
            args: { id: 'sess-1', reason: 'stuck in a loop' },
            agents: [agentRef()],
        });
        await handleCloseTerminalAgent(ctx);
        expectOneResult(rec, 'close_terminal_agent', eq, 'close');
        eq(spy.closes[0].reason, 'stuck in a loop', 'the reason is passed through');
        includes(rec.results[0].content, 'nothing was lost', 'the result reassures that work was committed');
    }
    {
        const { ctx, rec, spy } = build({
            toolName: 'merge_terminal_agent',
            args: { id: 'sess-1' },
            agents: [agentRef({ status: 'idle' })],
        });
        await handleMergeTerminalAgent(ctx);
        expectOneResult(rec, 'merge_terminal_agent', eq, 'merge');
        eq(spy.merges.length, 1, 'the merge is attempted');
        includes(rec.results[0].content, 'Commit the merged result', 'the result warns about the next merge');
    }
    {
        // 🔴 Merging a WORKING agent would capture half-finished work AND read as
        // success. Refuse, and name the tool that should have been called first.
        for (const status of ['working', 'starting'] as TerminalAgentStatus[]) {
            const { ctx, rec, spy } = build({
                toolName: 'merge_terminal_agent',
                args: { id: 'sess-1' },
                agents: [agentRef({ status })],
            });
            await handleMergeTerminalAgent(ctx);
            eq(spy.merges.length, 0, `a ${status} agent is not merged`);
            includes(rec.results[0].content, 'wait_for_terminal_agent', `the ${status} refusal names the wait tool`);
        }
    }
    {
        // A conflict must list the files and say the worktree survived — removing
        // it would strand the very files that need resolving.
        const { ctx, rec } = build({
            toolName: 'merge_terminal_agent',
            args: { id: 'sess-1' },
            agents: [agentRef()],
            mergeResult: { ok: false, conflicts: ['src/a.ts', 'src/b.ts'] },
        });
        await handleMergeTerminalAgent(ctx);
        expectOneResult(rec, 'merge_terminal_agent', eq, 'merge conflict');
        includes(rec.results[0].content, 'src/a.ts', 'the conflicting files are listed');
        includes(rec.results[0].content, 'left in place', 'the worktree is reported as preserved');
    }
    {
        const { ctx, rec, spy } = build({
            toolName: 'merge_terminal_agent',
            args: { id: 'sess-1', keep_worktree: true },
            agents: [agentRef()],
        });
        await handleMergeTerminalAgent(ctx);
        eq(spy.merges[0].keepWorktree, true, 'keep_worktree is passed through');
        includes(rec.results[0].content, 'were kept', 'the result says the worktree was kept');
    }

    done('launchHandlers');
}

void main().catch((error) => {
    console.error(error);
    process.exit(1);
});
