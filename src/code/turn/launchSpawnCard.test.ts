// Run: npx tsx src/code/turn/launchSpawnCard.test.ts
//
// 🚀 The spawn SETUP CARD — one card per terminal agent — plus the per-launch
// effort choice. Scoped to exactly this, so a regression here is not buried in
// launchHandlers.test.ts's nine-tool sweep:
//
//   (a) PER-LAUNCH EFFORT: each terminal agent carries its own reasoning
//       effort (the Settings tier's model AND effort travel as one pair, out
//       to `chatoss launch --effort`), so two agents on the SAME model no
//       longer collide on the model→effort map.
//   (b) THE SETUP CARD: with "ask every time" the user gets ONE CARD PER AGENT,
//       in order, each carrying that agent's FULL task and its own CLI, model
//       and effort. The hard rules pinned here: show the whole task (never a
//       truncated line — the task is the input to the decision), NEVER guess a
//       choice (an unusable answer cancels rather than defaulting), honor "ask
//       every time" (the card appears exactly where the old ask did and never
//       bypasses the setting), let "use for the rest" answer the remaining
//       agents, and — the bug this card class exists to prevent — the user's
//       choice must reach the spawn instead of being re-derived from Settings.
//
// 🔴 Two rejected shapes are pinned by these tests, both by absence:
//   • a free-text ask parsed by hand ("OpenCode for a, Claude Code for the
//     rest") — the grammar was undiscoverable and a reasonable answer that
//     named no agent cancelled the batch. The card returns DATA, so there is
//     no parser to test.
//   • ONE card holding every agent at once — it buried the controls in a
//     scroll box and truncated each task to one line, so the user was asked to
//     choose without seeing what they were choosing for. Hence `total`/
//     `position` and the whole-prompt assertions below.
//
// Deterministic by construction: no PTY, no git, no Tauri, no live CLIs — the
// context is a plain object and the "user" is a function that fills each card.

import {
    handleSpawnTerminalAgent,
    handleSpawnTerminalAgents,
    resolveTerminalModelEffort,
    MAX_TERMINAL_AGENTS_PER_BATCH,
    type LaunchToolContext,
    type TerminalSpawnCardAgent,
    type TerminalSpawnChoice,
    type TerminalSpawnOutcome,
    type TerminalSpawnSetup,
} from './launchHandlers';
import { createAsserts, makeContext, expectOneResult, type ContextRecorder } from './testContext';
import type { LaunchCli, TerminalAgentRef } from '../../lib/launchTools';

const { assert, eq, includes, done } = createAsserts();

// ── Fixture ──────────────────────────────────────────────────────────────────

interface Options {
    toolName: string;
    args?: Record<string, unknown>;
    /** How the "user" fills in each card (null = closed it / Stop). */
    setup?: (agent: TerminalSpawnCardAgent) => TerminalSpawnChoice | null;
    defaultCli?: LaunchCli | 'ask';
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
    failSpawn?: string;
    aborted?: boolean;
    agents?: TerminalAgentRef[];
}

interface Recorded {
    /** Every setup card put up, in order, exactly as the user would see it. */
    cards: TerminalSpawnCardAgent[];
    setRunningCalls: number;
}

/** The "user" who just presses Start: the card exactly as pre-filled. Using it
 *  as the default is deliberate — most tests then also pin the PRE-FILL. */
const takeDefaults = (agent: TerminalSpawnCardAgent): TerminalSpawnChoice => ({
    index: agent.index,
    cli: agent.suggestedCli ?? 'opencode',
    model: agent.defaultModel,
    effort: agent.defaultEffort,
});

/** A "user" who picks one CLI on every card. */
const pickCli = (cli: LaunchCli) => (agent: TerminalSpawnCardAgent): TerminalSpawnChoice => ({
    ...takeDefaults(agent),
    cli,
});

const build = (options: Options): { ctx: LaunchToolContext; rec: ContextRecorder; extra: Recorded; spawns: TerminalSpawnOutcome[] } => {
    const { ctx: base, rec } = makeContext({
        toolName: options.toolName,
        args: options.args ?? {},
        mode: 'launch',
    });
    const extra: Recorded = { cards: [], setRunningCalls: 0 };
    const spawns: TerminalSpawnOutcome[] = [];
    // The conversation's "use for the rest" memory, same lifetime as the real
    // per-conversation ref.
    let remembered: TerminalSpawnSetup | null = null;
    const ctx: LaunchToolContext = {
        ...base,
        model: 'chat-model',
        spawnTerminalAgent: async (spec): Promise<TerminalSpawnOutcome> => {
            spawns.push({
                ok: options.failSpawn !== spec.name,
                id: 'sess-1',
                name: spec.name,
                branch: spec.worktree ? `launch/${spec.name}` : null,
                cli: spec.cli,
                model: spec.model,
                effort: spec.effort,
                message: options.failSpawn === spec.name ? 'Error: the worktree could not be created.' : `Started ${spec.name}.`,
            });
            return spawns[spawns.length - 1];
        },
        aborted: () => options.aborted ?? false,
        listTerminalAgents: () => options.agents ?? [],
        resolveTerminalAgent: (id) => (options.agents ?? []).some((a) => a.id === id) ? (id ?? null) : null,
        sendToTerminalAgent: async () => ({ ok: true }),
        readTerminalAgent: async () => 'screen',
        diagnoseTerminal: async () => 'diagnostics',
        waitForTerminalAgent: async () => ({ status: 'idle', timedOut: false }),
        answerTerminalPrompt: async () => ({ ok: true, label: 'x' }),
        closeTerminalAgent: async () => ({ ok: true }),
        mergeTerminalAgent: async () => ({ ok: true, committed: true }),
        defaultLaunchCli: () => options.defaultCli ?? 'ask',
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
        askTerminalAgentSetup: async (agent) => {
            extra.cards.push(agent);
            rec.asks.push({ question: `${agent.name} — ${agent.prompt}` });
            extra.setRunningCalls += 1;
            return (options.setup ?? takeDefaults)(agent);
        },
        rememberedTerminalSetup: () => remembered,
        rememberTerminalSetup: (setup) => {
            remembered = setup;
        },
    };
    return { ctx, rec, extra, spawns };
};

const fiveAgents = () => [
    { name: 'fix-idle-bug', prompt: 'Fix the idle-detection bug in the status bar' },
    { name: 'add-tests', prompt: 'Add tests for the status machine' },
    { name: 'refactor-panel', prompt: 'Refactor the panel component' },
    { name: 'update-docs', prompt: 'Update the docs' },
    { name: 'bump-deps', prompt: 'Bump dependencies' },
];

const byName = (spawns: TerminalSpawnOutcome[], name: string) => spawns.find((s) => s.name === name);
const cardFor = (extra: Recorded, name: string) => extra.cards.find((c) => c.name === name);

// ── (b) One card per agent, in order ─────────────────────────────────────────

console.log('\none card per agent');
{
    // A 5-agent batch with 'ask every time': five cards, one per agent, each
    // naming its agent and carrying its task.
    const { ctx, rec, extra, spawns } = build({
        toolName: 'spawn_terminal_agents',
        args: { agents: fiveAgents() },
        setup: pickCli('opencode'),
    });
    const outcome = await handleSpawnTerminalAgents(ctx);
    eq(extra.cards.length, 5, 'a 5-agent batch shows five cards');
    eq(rec.asks.length, 5, 'one pause per agent');
    eq(outcome, 'next', 'a fully-answered batch continues the turn');
    eq(spawns.length, 5, 'every agent starts');
    assert(spawns.every((s) => s.cli === 'opencode'), 'each card\'s CLI reaches its spawn');
    // The cards arrive in spec order, and each one says where it is in the run.
    eq(
        extra.cards.map((c) => c.name).join(','),
        fiveAgents().map((a) => a.name).join(','),
        'the cards come in spec order',
    );
    eq(extra.cards.map((c) => c.position).join(','), '1,2,3,4,5', 'each card numbers itself');
    assert(extra.cards.every((c) => c.total === 5), 'each card says how many are coming');
    assert(extra.setRunningCalls > 0, 'running is restored after each pause');
    expectOneResult(rec, 'spawn_terminal_agents', eq, 'serial cards batch');
}
{
    // 🔴 THE WHOLE TASK, NEVER A TRUNCATED LINE. The one-card-for-everything
    // version squeezed each task to ~96 chars to fit eight rows on screen, so
    // the card asked the user to choose a model for a task it had cut off
    // mid-sentence. The card carries the prompt VERBATIM — every line of it.
    const prompt = [
        'You are a READ-ONLY investigator in a git worktree of the ChatOSS repo (Tauri app: src/ = React 19 + TS).',
        '',
        'Find out why the sidebar flashes on mount. Do not edit any files.',
        'Report what you found by committing a note; the commit message is the report.',
    ].join('\n');
    const { ctx, extra } = build({
        toolName: 'spawn_terminal_agents',
        args: { agents: [{ name: 'inv-sidebar-flash', prompt }] },
    });
    await handleSpawnTerminalAgents(ctx);
    eq(extra.cards[0].prompt, prompt, 'the card carries the prompt byte-for-byte');
    includes(extra.cards[0].prompt, 'commit message is the report', 'including the LAST line');
    assert(!extra.cards[0].prompt.includes('…'), 'nothing is elided');
    eq(extra.cards[0].total, 1, 'a lone agent says "1 of 1"');
}

// ── (b) Per-agent CLI, model AND effort — the whole point ────────────────────

console.log('\nper-agent choices');
{
    // 🔴 Each card's three choices reach ITS spawn: its own CLI, its own model,
    // its own effort — including two agents on the same model at different
    // depths.
    const { ctx, extra, spawns } = build({
        toolName: 'spawn_terminal_agents',
        args: {
            agents: [
                { name: 'investigate', prompt: 'Read-only investigation' },
                { name: 'refactor', prompt: 'Refactor the panel' },
                { name: 'docs', prompt: 'Update the docs' },
            ],
        },
        setup: (agent) =>
            ({
                investigate: { index: agent.index, cli: 'opencode' as LaunchCli, model: 'small-model', effort: 'low' },
                refactor: { index: agent.index, cli: 'claude' as LaunchCli, model: 'big-model', effort: 'max' },
                docs: { index: agent.index, cli: 'codex' as LaunchCli, model: 'big-model', effort: 'low' },
            })[agent.name] ?? null,
    });
    await handleSpawnTerminalAgents(ctx);
    eq(extra.cards.length, 3, 'three agents, three cards');
    eq(spawns.length, 3, 'all three start');
    eq(byName(spawns, 'investigate')?.cli, 'opencode', 'agent 1 gets its own CLI');
    eq(byName(spawns, 'refactor')?.cli, 'claude', 'agent 2 gets its own CLI');
    eq(byName(spawns, 'docs')?.cli, 'codex', 'agent 3 gets its own CLI');
    eq(byName(spawns, 'investigate')?.model, 'small-model', 'agent 1 gets its own model');
    eq(byName(spawns, 'refactor')?.model, 'big-model', 'agent 2 gets its own model');
    eq(byName(spawns, 'refactor')?.effort, 'max', 'agent 2 gets its own effort');
    eq(byName(spawns, 'docs')?.effort, 'low', 'agent 3 thinks less on the SAME model — no collision');
}
{
    // 🔴 The card's model+effort must SURVIVE to the spawn. The spawn path used
    // to re-derive them from Settings after the pause, which would have silently
    // discarded every model the user picked — the card would look like it worked
    // and the agent would run on the tier model anyway.
    const { ctx, spawns } = build({
        toolName: 'spawn_terminal_agents',
        args: { agents: [{ name: 'a', prompt: 'x', complexity: 'high' }] },
        autoSelect: true,
        modelHigh: 'tier-model',
        effortHigh: 'max',
        setup: (agent) => ({ index: agent.index, cli: 'codex', model: 'user-picked', effort: 'low' }),
    });
    await handleSpawnTerminalAgents(ctx);
    eq(spawns[0].model, 'user-picked', "the user's model beats the Settings tier");
    eq(spawns[0].effort, 'low', "the user's effort beats the Settings tier");
}
{
    // Each card is PRE-FILLED with what its agent would have run anyway: that
    // tier's model + effort, and the CLI the orchestrator suggested.
    const { ctx, extra, spawns } = build({
        toolName: 'spawn_terminal_agents',
        args: {
            agents: [
                { name: 'quick', prompt: 'x', complexity: 'low', cli: 'codex' },
                { name: 'hard', prompt: 'y', complexity: 'high' },
            ],
        },
        autoSelect: true,
        modelLow: 'small',
        effortLow: 'low',
        modelHigh: 'big',
        effortHigh: 'max',
    });
    await handleSpawnTerminalAgents(ctx);
    const quick = cardFor(extra, 'quick')!;
    const hard = cardFor(extra, 'hard')!;
    eq(quick.defaultModel, 'small', 'the low tier pre-fills its model');
    eq(quick.defaultEffort, 'low', 'the low tier pre-fills its effort');
    eq(quick.suggestedCli, 'codex', "the orchestrator's CLI is pre-selected");
    eq(hard.defaultModel, 'big', 'the high tier pre-fills its model');
    eq(hard.suggestedCli, null, 'no suggestion when the orchestrator named none');
    // Pressing Start with nothing changed launches exactly the pre-fill.
    eq(spawns[0].model, 'small', 'Start with no edits uses the pre-filled model');
    eq(spawns[1].effort, 'max', 'Start with no edits uses the pre-filled effort');
}
{
    // 🔴 Choices are keyed by INDEX, not name. Two agents in one batch may share
    // a name (nothing stops a model emitting the same one twice), and a
    // name-keyed answer would give both the first card's CLI.
    const clis: LaunchCli[] = ['claude', 'codex'];
    let nth = 0;
    const { ctx, spawns } = build({
        toolName: 'spawn_terminal_agents',
        args: { agents: [{ name: 'dup', prompt: 'first' }, { name: 'dup', prompt: 'second' }] },
        setup: (agent) => ({ index: agent.index, cli: clis[nth++], model: 'm', effort: null }),
    });
    await handleSpawnTerminalAgents(ctx);
    eq(spawns.length, 2, 'both same-named agents start');
    eq(spawns[0].cli, 'claude', "the first card binds to the first spec");
    eq(spawns[1].cli, 'codex', 'the second card binds to the second spec — not the first');
}

// ── (b) "Use for the rest" — what makes N cards tolerable ────────────────────

console.log('\nuse for the rest');
{
    // Ticking it on the FIRST card answers every remaining agent: one pause for
    // a five-agent batch, and every agent launches on that choice.
    const { ctx, rec, extra, spawns } = build({
        toolName: 'spawn_terminal_agents',
        args: { agents: fiveAgents() },
        setup: (agent) => ({ index: agent.index, cli: 'codex', model: 'one-model', effort: 'high', useForRest: true }),
    });
    await handleSpawnTerminalAgents(ctx);
    eq(extra.cards.length, 1, 'only the first agent is asked');
    eq(rec.asks.length, 1, 'one pause for the whole batch');
    eq(spawns.length, 5, 'all five still start');
    assert(spawns.every((s) => s.cli === 'codex' && s.model === 'one-model' && s.effort === 'high'), 'they all take the remembered choice');
}
{
    // Ticking it on the THIRD card leaves the first two as answered and skips
    // only what came after — it is "the rest", not "all of them".
    let nth = 0;
    const { ctx, extra, spawns } = build({
        toolName: 'spawn_terminal_agents',
        args: { agents: fiveAgents() },
        setup: (agent) => {
            nth += 1;
            return { index: agent.index, cli: 'claude', model: 'm', effort: null, useForRest: nth === 3 };
        },
    });
    await handleSpawnTerminalAgents(ctx);
    eq(extra.cards.length, 3, 'cards 1-3 are shown, 4-5 are not');
    eq(spawns.length, 5, 'all five start');
}
{
    // A remembered choice from an EARLIER spawn in this conversation skips the
    // cards entirely — the same behaviour Orchestrate's rememberedSubagentModel
    // has, and the reason it is a conversation-scoped ref rather than batch state.
    const { ctx, extra, spawns } = build({
        toolName: 'spawn_terminal_agents',
        args: { agents: [{ name: 'a', prompt: 'x' }, { name: 'b', prompt: 'y' }] },
        setup: (agent) => ({ index: agent.index, cli: 'opencode', model: 'm', effort: null, useForRest: true }),
    });
    await handleSpawnTerminalAgents(ctx);
    eq(extra.cards.length, 1, 'the first batch asked once');
    // A SECOND spawn on the same context: the remembered choice answers it.
    const before = extra.cards.length;
    (ctx as { args: Record<string, unknown> }).args = { agents: [{ name: 'c', prompt: 'z' }] };
    await handleSpawnTerminalAgents(ctx);
    eq(extra.cards.length, before, 'a later spawn in the same chat shows no card at all');
    eq(spawns.length, 3, 'and it still starts');
    eq(spawns[2].cli, 'opencode', 'on the remembered CLI');
}

// ── (b) Never guess: an unusable answer cancels ──────────────────────────────

console.log('\nnever guess');
{
    // A card that answers with something that is not a coding CLI cancels the
    // batch — it is not silently coerced onto one. The old `?? 0` fallback
    // literally pressed 'No, exit' on every Claude Code spawn; guessing here
    // would launch agents the user never chose.
    const { ctx, rec, spawns } = build({
        toolName: 'spawn_terminal_agents',
        args: { agents: [{ name: 'a', prompt: 'x' }] },
        setup: (agent) => ({ index: agent.index, cli: 'cursor' as LaunchCli, model: 'm', effort: null }),
    });
    await handleSpawnTerminalAgents(ctx);
    eq(spawns.length, 0, 'an unrecognized CLI starts nothing');
    includes(rec.results[0].content, 'cancelled', 'it cancels rather than guessing');
}
{
    // Stop at the FIRST card: nothing starts, the turn ends, the summary says so.
    const { ctx, rec, extra, spawns } = build({
        toolName: 'spawn_terminal_agents',
        args: { agents: fiveAgents() },
        setup: () => null,
    });
    const outcome = await handleSpawnTerminalAgents(ctx);
    eq(extra.cards.length, 1, 'it stops asking after the cancel');
    eq(spawns.length, 0, 'Stop starts nothing');
    eq(outcome, 'endTurn', 'Stop at the card ends the turn');
    includes(rec.results[0].content, 'cancelled', 'the cancel is reported');
}
{
    // 🔴 Stop at the THIRD card cancels the WHOLE batch, including the two
    // already configured. A user who declines to set up agent 3 of 5 has not
    // asked for 1, 2, 4 and 5 to run without them — and nothing has started yet,
    // because every decision is made before the first spawn.
    let nth = 0;
    const { ctx, rec, extra, spawns } = build({
        toolName: 'spawn_terminal_agents',
        args: { agents: fiveAgents() },
        setup: (agent) => {
            nth += 1;
            return nth === 3 ? null : { index: agent.index, cli: 'opencode', model: 'm', effort: null };
        },
    });
    const outcome = await handleSpawnTerminalAgents(ctx);
    eq(extra.cards.length, 3, 'it asks up to the cancel and no further');
    eq(spawns.length, 0, 'the two ALREADY configured agents do not start either');
    eq(outcome, 'endTurn', 'a cancelled batch ends the turn');
    includes(rec.results[0].content, 'fix-idle-bug', 'every agent is accounted for');
}

// ── (b) Honor 'ask every time' — never bypass ────────────────────────────────

console.log('\nhonoring the ask setting');
{
    // 🔴 An explicit CLI from the model does NOT suppress the card — it is
    // pre-selected, and the user's pick wins.
    const { ctx, extra, spawns } = build({
        toolName: 'spawn_terminal_agents',
        args: {
            agents: [
                { name: 'a', prompt: 'x', cli: 'claude' },
                { name: 'b', prompt: 'y' },
            ],
        },
        setup: pickCli('opencode'),
    });
    await handleSpawnTerminalAgents(ctx);
    eq(extra.cards.length, 2, 'an explicit cli still asks when the setting is ask');
    eq(extra.cards[0].suggestedCli, 'claude', 'the suggestion is pre-selected on its card');
    assert(spawns.every((s) => s.cli === 'opencode'), "the USER's pick overrides the suggestion");
}
{
    // A concrete default: NO pause at all — a better card must never become a
    // more FREQUENT one.
    const { ctx, extra, spawns } = build({
        toolName: 'spawn_terminal_agents',
        args: { agents: fiveAgents() },
        defaultCli: 'codex',
    });
    await handleSpawnTerminalAgents(ctx);
    eq(extra.cards.length, 0, 'no card when the setting is a concrete default');
    eq(spawns.length, 5, 'the default CLI runs the batch');
    assert(spawns.every((s) => s.cli === 'codex'), 'every agent runs the default');
}
{
    // One invalid CLI name from the model: a per-agent error, and — because a
    // rejected spec can never launch — that agent gets no card.
    const { ctx, rec, extra, spawns } = build({
        toolName: 'spawn_terminal_agents',
        args: {
            agents: [
                { name: 'good', prompt: 'x' },
                { name: 'bad-cli', prompt: 'y', cli: 'cursor' },
                { name: 'also-good', prompt: 'z' },
            ],
        },
        setup: pickCli('opencode'),
    });
    await handleSpawnTerminalAgents(ctx);
    eq(extra.cards.length, 2, 'the rejected agent gets no card to fill in');
    assert(extra.cards.every((c) => c.total === 2), 'the count reflects the cards actually coming');
    eq(spawns.length, 2, 'the invalid-cli agent starts nothing');
    includes(rec.results[0].content, 'cursor', 'the error names the unrecognized CLI');
    includes(rec.results[0].content, 'bad-cli', 'the failing agent is named');
}
{
    // Same for a spec that cannot run at all: no prompt → no card, and the other
    // agent still starts. Never spend one of the user's decisions on an agent
    // that is about to be rejected.
    const { ctx, rec, extra, spawns } = build({
        toolName: 'spawn_terminal_agents',
        args: { agents: [{ name: 'no-task' }, { name: 'fine', prompt: 'z' }] },
        setup: pickCli('claude'),
    });
    await handleSpawnTerminalAgents(ctx);
    eq(extra.cards.length, 1, 'a promptless agent gets no card');
    eq(spawns.length, 1, 'only the valid agent starts');
    includes(rec.results[0].content, 'no `prompt`', 'the rejected agent says why');
}

// ── (a) Per-launch effort travels with the tier's model ──────────────────────

console.log('\nper-launch effort');
// `eq` compares with ===; the pair resolution returns a fresh object each
// call, so compare the SHAPE (key order is fixed by the constructor).
const pairEq = (actual: unknown, expected: Record<string, unknown>, label: string) =>
    assert(JSON.stringify(actual) === JSON.stringify(expected), `${label} (got ${JSON.stringify(actual)})`);
{
    // The pair decision: a tier's effort applies ONLY with that tier's model.
    // Everything else runs at the user's DEFAULT effort (Settings → Agents).
    const { ctx } = build({
        toolName: 'spawn_terminal_agents',
        args: {},
        autoSelect: true,
        modelLow: 'small',
        effortLow: 'low',
        modelHigh: 'big',
        effortHigh: 'max',
        modelMedium: 'mid',
        effortMedium: null,
        defaultEffort: 'high',
    });
    pairEq(
        resolveTerminalModelEffort(ctx, { name: 'a', prompt: 'x', complexity: 'low' }),
        { model: 'small', effort: 'low' },
        'the low tier pairs model+effort',
    );
    pairEq(
        resolveTerminalModelEffort(ctx, { name: 'a', prompt: 'x', complexity: 'high' }),
        { model: 'big', effort: 'max' },
        'the high tier pairs model+effort',
    );
    pairEq(
        resolveTerminalModelEffort(ctx, { name: 'a', prompt: 'x', complexity: 'medium' }),
        { model: 'mid', effort: 'high' },
        'a tier with a model but no effort runs at the default effort',
    );
    pairEq(
        resolveTerminalModelEffort(ctx, { name: 'a', prompt: 'x', complexity: 'high', model: 'explicit' }),
        { model: 'explicit', effort: 'high' },
        'an explicit model takes NO tier effort — it runs at the default (the pair travels together)',
    );
    pairEq(
        resolveTerminalModelEffort(ctx, { name: 'a', prompt: 'x' }),
        { model: 'chat-model', effort: 'high' },
        'the chat model runs at the default effort',
    );
}
{
    // 🔴 THE OWNER'S BUG: "Always use this chat's model" + a concrete default CLI
    // + a Max default — every agent must carry --effort max. This used to spawn
    // with NO effort at all (the model→effort map only knows tier models, and the
    // chat's model was not on a tier), so the Settings default never reached a
    // single terminal agent.
    const { ctx, spawns } = build({
        toolName: 'spawn_terminal_agents',
        args: { agents: [{ name: 'a', prompt: 'x' }, { name: 'b', prompt: 'y', model: 'pinned-model' }] },
        defaultCli: 'claude',
        alwaysModel: true,
        defaultEffort: 'max',
    });
    await handleSpawnTerminalAgents(ctx);
    eq(spawns.length, 2, 'both spawn');
    eq(spawns[0].effort, 'max', 'the chat-model agent runs at the Settings default');
    eq(spawns[1].effort, 'max', 'an orchestrator-pinned model runs at the Settings default too');
}
{
    // Nothing configured anywhere still means no --effort (the server's map,
    // then its own default, decide) — never an invented level.
    const { ctx } = build({ toolName: 'spawn_terminal_agents', args: {} });
    pairEq(
        resolveTerminalModelEffort(ctx, { name: 'a', prompt: 'x' }),
        { model: 'chat-model', effort: null },
        'no default configured → no effort is invented',
    );
    // A garbage default is not a level.
    const { ctx: junk } = build({ toolName: 'spawn_terminal_agents', args: {}, defaultEffort: 'hig' });
    pairEq(
        resolveTerminalModelEffort(junk, { name: 'a', prompt: 'x' }),
        { model: 'chat-model', effort: null },
        'an unreadable default is dropped, not forwarded',
    );
}
{
    // DIRECT flavors: the default effort rides along (it becomes the CLI's own
    // --effort / model_reasoning_effort), a TIER effort does not (the direct CLI
    // never runs the tier's model), and direct OpenCode — which has no effort
    // switch — carries none.
    const agents = [{ name: 'a', prompt: 'x', complexity: 'high' }];
    for (const [cli, expected] of [
        ['claude-direct', 'medium'],
        ['codex-direct', 'medium'],
        ['opencode-direct', null],
    ] as const) {
        const { ctx, spawns } = build({
            toolName: 'spawn_terminal_agents',
            args: { agents },
            defaultCli: cli as LaunchCli,
            autoSelect: true,
            modelHigh: 'big',
            effortHigh: 'max',
            defaultEffort: 'medium',
        });
        await handleSpawnTerminalAgents(ctx);
        eq(spawns[0].model, null, `${cli}: no ChatOSS model is pinned`);
        eq(spawns[0].effort, expected, `${cli}: effort ${expected ?? 'none'} (the default, never the tier's)`);
    }
}
{
    // The card: an effort left blank (the model offered no levels, so the card
    // showed no control) is the pre-filled effort for the pre-filled model, the
    // default for any other model — never NO effort.
    const blankEffort = (model: string | null) => (agent: TerminalSpawnCardAgent): TerminalSpawnChoice => ({
        index: agent.index,
        cli: 'claude',
        model: model ?? agent.defaultModel,
        effort: null,
    });
    const tierAgent = [{ name: 'a', prompt: 'x', complexity: 'high' }];
    const common = { toolName: 'spawn_terminal_agents', autoSelect: true, modelHigh: 'big', effortHigh: 'max', defaultEffort: 'low' };
    const same = build({ ...common, args: { agents: tierAgent }, setup: blankEffort(null) });
    await handleSpawnTerminalAgents(same.ctx);
    eq(same.extra.cards[0].defaultEffort, 'max', 'the card pre-fills the tier effort');
    eq(same.spawns[0].effort, 'max', 'blank effort + the pre-filled model → the pre-filled (tier) effort');
    const other = build({ ...common, args: { agents: tierAgent }, setup: blankEffort('another-model') });
    await handleSpawnTerminalAgents(other.ctx);
    eq(other.spawns[0].effort, 'low', 'blank effort + a different model → the default, not the tier effort');
    const direct = build({
        ...common,
        args: { agents: tierAgent },
        setup: (agent) => ({ index: agent.index, cli: 'opencode-direct', model: null, effort: 'max' }),
    });
    await handleSpawnTerminalAgents(direct.ctx);
    eq(direct.spawns[0].effort, null, 'direct OpenCode never carries an effort, even from the card');
}
{
    // The collision this pairing fixes, end to end through the spawn: two tiers
    // on ONE model with different efforts — the map would have flattened them to
    // the highest; the launch now carries each tier's own effort per agent.
    const { ctx, spawns } = build({
        toolName: 'spawn_terminal_agents',
        args: {
            agents: [
                { name: 'quick-fix', prompt: 'x', complexity: 'low' },
                { name: 'hard-rewrite', prompt: 'y', complexity: 'high' },
            ],
        },
        defaultCli: 'opencode',
        autoSelect: true,
        modelLow: 'same-model',
        modelHigh: 'same-model',
        effortLow: 'low',
        effortHigh: 'max',
    });
    await handleSpawnTerminalAgents(ctx);
    eq(spawns.length, 2, 'both spawn');
    eq(spawns[0].model, 'same-model', 'agent 1 is on the shared model');
    eq(spawns[1].model, 'same-model', 'agent 2 is on the shared model');
    eq(spawns[0].effort, 'low', 'agent 1 carries ITS OWN low effort');
    eq(spawns[1].effort, 'max', 'agent 2 carries ITS OWN max effort — no collision');
}
{
    // always-default-model: the complexity map (and its effort) is skipped.
    const { ctx, spawns } = build({
        toolName: 'spawn_terminal_agents',
        args: { agents: [{ name: 'a', prompt: 'x', complexity: 'high' }] },
        defaultCli: 'opencode',
        alwaysModel: true,
        autoSelect: true,
        modelHigh: 'big',
        effortHigh: 'max',
        defaultEffort: 'medium',
    });
    await handleSpawnTerminalAgents(ctx);
    eq(spawns[0].model, 'chat-model', 'the chat model wins when the setting says always');
    eq(spawns[0].effort, 'medium', 'no tier effort rides along — the default does');
}
{
    // A tier with a model but NO effort launches fine, at the default effort.
    const { ctx, spawns } = build({
        toolName: 'spawn_terminal_agents',
        args: { agents: [{ name: 'a', prompt: 'x', complexity: 'medium' }] },
        defaultCli: 'opencode',
        autoSelect: true,
        modelMedium: 'mid',
        effortMedium: null,
        defaultEffort: 'max',
    });
    await handleSpawnTerminalAgents(ctx);
    eq(spawns[0].model, 'mid', 'the mapped model is used');
    eq(spawns[0].effort, 'max', 'no tier effort → the Settings default');
}
{
    // The single-agent tool shows the same card.
    const { ctx, rec, extra, spawns } = build({
        toolName: 'spawn_terminal_agent',
        args: { name: 'solo', prompt: 'x', complexity: 'high' },
        autoSelect: true,
        modelHigh: 'big',
        effortHigh: 'max',
        setup: pickCli('claude'),
    });
    await handleSpawnTerminalAgent(ctx);
    eq(extra.cards.length, 1, 'one card for the lone agent');
    eq(extra.cards[0].name, 'solo', 'it names the lone agent');
    eq(extra.cards[0].total, 1, 'and says it is the only one');
    eq(spawns[0].effort, 'max', 'the lone agent carries its tier effort');
    includes(rec.results[0].content, 'effort max', 'the summary shows the per-launch effort');
    includes(rec.results[0].content, 'big', 'the summary shows the tier model');
}

// ── The batch ceiling still holds with the new flow ───────────────────────────

console.log('\nbatch ceiling');
{
    const tooMany = Array.from({ length: MAX_TERMINAL_AGENTS_PER_BATCH + 1 }, (_, i) => ({ name: `a${i}`, prompt: 'x' }));
    const { ctx, rec, extra, spawns } = build({ toolName: 'spawn_terminal_agents', args: { agents: tooMany } });
    await handleSpawnTerminalAgents(ctx);
    eq(spawns.length, 0, 'nothing spawns over the cap');
    eq(extra.cards.length, 0, 'no card appears over the cap');
    includes(rec.results[0].content, `max ${MAX_TERMINAL_AGENTS_PER_BATCH}`, 'the cap is named');
}

done('launch spawn setup card');
