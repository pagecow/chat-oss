// Unit tests for the 🎼 sub-agent orchestration handlers.
//
// Run: npx tsx src/code/turn/orchestrationHandlers.test.ts
//
// Two classes of bug these are aimed at. First, the mode guard and the
// unknown-id path: both must still push a paired tool result, because a dangling
// tool_call breaks the OpenRouter replay for the rest of the conversation.
// Second, the spawn picker's effort resolution — it reads the model list, which
// is `[]` at mount, and reading it through a captured value instead of a getter
// silently rendered no selector at all in 0.9.6.

import {
    handleCheckSubagent,
    handleListSubagents,
    handleMessageSubagent,
    handleSpawnSubagent,
    handleStopSubagent,
    handleViewSubagentConversation,
    subagentEffortOptions,
    MAX_VIEW_SUBAGENT_TRANSCRIPT,
    type OrchestrationToolContext,
    type SubagentCheck,
    type SubagentListEntry,
    type SubagentSpawnChoice,
    type SubagentTranscript,
} from './orchestrationHandlers';
import { createAsserts, expectOneResult, makeContext, type FakeContextOptions } from './testContext';
import type { OllamaModel, ThinkLevel } from '../../lib/ollama';

const { assert, eq, includes, done } = createAsserts();

interface Spies {
    spawns: { task: string; model: string; thinkLevel?: ThinkLevel; worktree: boolean }[];
    messages: { subId: string; message: string }[];
    stops: string[];
    tracked: string[];
    remembered: { model: string; thinkLevel?: ThinkLevel }[];
    cards: { defaultModel: string; effortLevels: ThinkLevel[]; defaultEffort?: ThinkLevel }[];
}

interface Wiring {
    spawnResult?: { id: string; fresh: boolean } | null;
    check?: SubagentCheck | null;
    transcript?: SubagentTranscript | null;
    messageOk?: boolean;
    stopOk?: boolean;
    list?: SubagentListEntry[];
    spawnedTasks?: string[];
    alwaysDefault?: boolean;
    rememberedModel?: { model: string; thinkLevel?: ThinkLevel };
    models?: OllamaModel[];
    defaultEffort?: ThinkLevel;
    choice?: SubagentSpawnChoice | null;
    // Settings → "auto-select sub-agent models by complexity", plus the per-tier
    // model/effort mappings it reads. All null by default, so a wiring that does
    // not opt in behaves exactly as before this setting existed.
    autoSelect?: boolean;
    // Settings → "always use a specific model for sub-agents": ONE model for every
    // worker, whatever the orchestrator runs on and however complex the task is.
    // The switch and the picked model are separate settings, so both are wired:
    // `fixedSwitch` alone (blank model) must still fall through to the picker.
    fixedSwitch?: boolean;
    fixedModel?: string | null;
    modelLow?: string | null;
    modelMedium?: string | null;
    modelHigh?: string | null;
    effortLow?: string | null;
    effortMedium?: string | null;
    effortHigh?: string | null;
}

const build = (options: FakeContextOptions, wiring: Wiring = {}) => {
    const { ctx, rec } = makeContext({ mode: 'orchestrate', ...options });
    const spies: Spies = { spawns: [], messages: [], stops: [], tracked: [], remembered: [], cards: [] };
    const full: OrchestrationToolContext = {
        ...ctx,
        model: 'orch-model',
        spawnSubagent: async (spec) => {
            spies.spawns.push({
                task: spec.task,
                model: spec.model,
                thinkLevel: spec.thinkLevel,
                worktree: spec.worktree,
            });
            return wiring.spawnResult === undefined ? { id: 'sub-1', fresh: true } : wiring.spawnResult;
        },
        checkSubagent: async () => (wiring.check === undefined ? null : wiring.check),
        getSubagentTranscript: async () => (wiring.transcript === undefined ? null : wiring.transcript),
        messageSubagent: async (subId, message) => {
            spies.messages.push({ subId, message });
            return wiring.messageOk ?? true;
        },
        stopSubagent: (subId) => {
            spies.stops.push(subId);
            return wiring.stopOk ?? true;
        },
        listSubagents: () => wiring.list ?? [],
        trackSpawned: (subId) => spies.tracked.push(subId),
        spawnedTasks: () => wiring.spawnedTasks ?? [],
        alwaysUseOrchestratorModel: () => wiring.alwaysDefault ?? false,
        orchestratorAutoSelectModels: () => wiring.autoSelect ?? false,
        orchestratorFixedSubagentModel: () => wiring.fixedSwitch ?? false,
        subagentFixedModel: () => wiring.fixedModel ?? null,
        subagentModelLow: () => wiring.modelLow ?? null,
        subagentModelMedium: () => wiring.modelMedium ?? null,
        subagentModelHigh: () => wiring.modelHigh ?? null,
        subagentEffortLow: () => wiring.effortLow ?? null,
        subagentEffortMedium: () => wiring.effortMedium ?? null,
        subagentEffortHigh: () => wiring.effortHigh ?? null,
        rememberedSubagentModel: () => wiring.rememberedModel,
        rememberSubagentModel: (model, thinkLevel) => spies.remembered.push({ model, thinkLevel }),
        models: () => wiring.models ?? [],
        defaultEffort: () => wiring.defaultEffort,
        awaitSpawnChoice: async (card) => {
            spies.cards.push({
                defaultModel: card.defaultModel,
                effortLevels: card.effortLevels,
                defaultEffort: card.defaultEffort,
            });
            return wiring.choice === undefined ? { model: card.defaultModel, useDefault: false } : wiring.choice;
        },
    };
    return { ctx: full, rec, spies };
};

console.log('the Orchestrate-mode guard — every one still answers its call');
{
    // 🔴 A refused call MUST still get a paired tool result. assembleCodeTools
    // never advertises these outside Orchestrate, but a model that calls one
    // anyway would otherwise leave a dangling tool_call.
    const cases: [string, (ctx: OrchestrationToolContext) => unknown][] = [
        ['spawn_subagent', handleSpawnSubagent],
        ['check_subagent', handleCheckSubagent],
        ['message_subagent', handleMessageSubagent],
        ['stop_subagent', handleStopSubagent],
        ['list_subagents', handleListSubagents],
        ['view_subagent_conversation', handleViewSubagentConversation],
    ];
    for (const [toolName, handler] of cases) {
        const { ctx, rec, spies } = build({ toolName, mode: 'agent', args: { id: 'x', task: 't', instructions: 'i' } });
        eq(await handler(ctx), 'next', `${toolName} in Agent mode continues the batch`);
        expectOneResult(rec, toolName, eq, `${toolName} mode guard`);
        includes(rec.results[0]?.content ?? '', 'only available in Orchestrate mode', `${toolName} says why`);
        eq(spies.spawns.length + spies.messages.length + spies.stops.length, 0, `${toolName} did nothing`);
    }
}

console.log('spawn_subagent — argument validation');
{
    const { ctx, rec, spies } = build({ toolName: 'spawn_subagent', args: { task: 'Add tests' } });
    eq(await handleSpawnSubagent(ctx), 'next', 'missing instructions is recoverable');
    eq(spies.spawns.length, 0, 'nothing spawned');
    expectOneResult(rec, 'spawn_subagent', eq, 'spawn without instructions');
    includes(rec.results[0]?.content ?? '', 'task title and full instructions', 'names both requirements');
}

console.log('spawn_subagent — the model/effort picker');
{
    const { ctx, rec, spies } = build(
        { toolName: 'spawn_subagent', args: { task: 'Add tests', instructions: 'cover the parser' } },
        {
            models: [{ name: 'orch-model', capabilities: ['thinking'], thinkLevels: ['low', 'high'], thinkDefault: 'high' }],
            choice: { model: 'qwen3:30b', thinkLevel: 'low', useDefault: false },
        },
    );
    eq(await handleSpawnSubagent(ctx), 'next', 'spawns and continues');
    eq(spies.cards.length, 1, 'the picker card was shown');
    eq(spies.cards[0]?.defaultModel, 'orch-model', "orchestrator's model is pre-selected");
    eq(JSON.stringify(spies.cards[0]?.effortLevels), '["low","high"]', "the model's own effort levels");
    eq(spies.cards[0]?.defaultEffort, 'high', 'and its default effort');
    eq(spies.spawns[0]?.model, 'qwen3:30b', "the user's pick is what actually spawns");
    eq(spies.spawns[0]?.thinkLevel, 'low', 'along with their effort');
    eq(spies.remembered.length, 0, 'a one-off choice is not remembered');
    eq(spies.tracked[0], 'sub-1', 'the new id is tracked for the wait scan');
    includes(rec.acc, 'launched “Add tests”', 'annotated as launched');
    includes(rec.acc, 'in a new worktree', 'and where');
    expectOneResult(rec, 'spawn_subagent', eq, 'spawn');
}
{
    const { ctx, spies } = build(
        { toolName: 'spawn_subagent', args: { task: 'T', instructions: 'I' } },
        { choice: { model: 'm', thinkLevel: 'max', useDefault: true } },
    );
    await handleSpawnSubagent(ctx);
    eq(spies.remembered.length, 1, '"use for the rest of the conversation" is remembered');
    eq(spies.remembered[0]?.thinkLevel, 'max', 'with the effort');
}
{
    // Settings → "always use the orchestrator model" skips the card entirely.
    const { ctx, spies } = build(
        { toolName: 'spawn_subagent', args: { task: 'T', instructions: 'I' } },
        { alwaysDefault: true },
    );
    await handleSpawnSubagent(ctx);
    eq(spies.cards.length, 0, 'no card shown');
    eq(spies.spawns[0]?.model, 'orch-model', "spawns on the orchestrator's model");
}
{
    // An earlier remembered choice also skips the card.
    const { ctx, spies } = build(
        { toolName: 'spawn_subagent', args: { task: 'T', instructions: 'I' } },
        { rememberedModel: { model: 'remembered:8b', thinkLevel: 'medium' } },
    );
    await handleSpawnSubagent(ctx);
    eq(spies.cards.length, 0, 'no card shown');
    eq(spies.spawns[0]?.model, 'remembered:8b', 'uses the remembered model');
    eq(spies.spawns[0]?.thinkLevel, 'medium', 'and effort');
}
{
    // An explicit `model` argument still shows the card, pre-selected to it.
    const { ctx, spies } = build({
        toolName: 'spawn_subagent',
        args: { task: 'T', instructions: 'I', model: 'asked-for:7b' },
    });
    await handleSpawnSubagent(ctx);
    eq(spies.cards[0]?.defaultModel, 'asked-for:7b', "the model argument pre-selects the card");
}

console.log('spawn_subagent — auto-select by complexity (Settings → Agents)');
{
    // Auto-select ON and the task's complexity has a model mapped: skip the card
    // and spawn straight onto the mapped model. This is the whole point of the
    // setting — the user pre-decides per tier so the orchestrator never pauses.
    const { ctx, spies } = build(
        { toolName: 'spawn_subagent', args: { task: 'T', instructions: 'I', complexity: 'low' } },
        { autoSelect: true, modelLow: 'small:3b', modelMedium: 'mid:14b', modelHigh: 'big:70b' },
    );
    await handleSpawnSubagent(ctx);
    eq(spies.cards.length, 0, 'no card shown');
    eq(spies.spawns[0]?.model, 'small:3b', 'spawns on the model mapped to "low"');
}
{
    // Each tier resolves to its OWN mapping — a swapped lookup would pass the
    // 'low' case above and still be wrong for the other two.
    for (const [complexity, expected] of [
        ['medium', 'mid:14b'],
        ['high', 'big:70b'],
    ] as const) {
        const { ctx, spies } = build(
            { toolName: 'spawn_subagent', args: { task: 'T', instructions: 'I', complexity } },
            { autoSelect: true, modelLow: 'small:3b', modelMedium: 'mid:14b', modelHigh: 'big:70b' },
        );
        await handleSpawnSubagent(ctx);
        eq(spies.spawns[0]?.model, expected, `"${complexity}" resolves to its own mapped model`);
    }
}
{
    // A mapped EFFORT for the tier wins over anything derived from the model.
    const { ctx, spies } = build(
        { toolName: 'spawn_subagent', args: { task: 'T', instructions: 'I', complexity: 'high' } },
        { autoSelect: true, modelHigh: 'big:70b', effortHigh: 'max' },
    );
    await handleSpawnSubagent(ctx);
    eq(spies.cards.length, 0, 'still no card');
    eq(spies.spawns[0]?.thinkLevel, 'max', 'uses the effort mapped to "high"');
}
{
    // No mapped effort → fall back to the MAPPED model's own thinking default,
    // not the orchestrator's model's. (subagentEffortOptions is called with
    // subModel here, which is what makes this distinct from the picker path.)
    const { ctx, spies } = build(
        { toolName: 'spawn_subagent', args: { task: 'T', instructions: 'I', complexity: 'medium' } },
        {
            autoSelect: true,
            modelMedium: 'mid:14b',
            models: [{ name: 'mid:14b', capabilities: ['thinking'], thinkLevels: ['low', 'high'], thinkDefault: 'high' }],
        },
    );
    await handleSpawnSubagent(ctx);
    eq(spies.spawns[0]?.thinkLevel, 'high', "falls back to the MAPPED model's default effort");
}
{
    // Graceful degradation #1: auto-select ON but this tier has no model mapped
    // → the user still gets asked rather than silently getting the orchestrator's.
    const { ctx, spies } = build(
        { toolName: 'spawn_subagent', args: { task: 'T', instructions: 'I', complexity: 'high' } },
        { autoSelect: true, modelLow: 'small:3b' },
    );
    await handleSpawnSubagent(ctx);
    eq(spies.cards.length, 1, 'an unmapped tier falls through to the picker card');
}
{
    // Graceful degradation #2: auto-select ON but the model passed no complexity
    // at all → picker card, same as an unmapped tier.
    const { ctx, spies } = build(
        { toolName: 'spawn_subagent', args: { task: 'T', instructions: 'I' } },
        { autoSelect: true, modelLow: 'small:3b', modelMedium: 'mid:14b', modelHigh: 'big:70b' },
    );
    await handleSpawnSubagent(ctx);
    eq(spies.cards.length, 1, 'a missing complexity falls through to the picker card');
}
{
    // Precedence: a remembered "use for the rest of the conversation" choice is
    // checked BEFORE auto-select, so it wins even with a mapping available.
    const { ctx, spies } = build(
        { toolName: 'spawn_subagent', args: { task: 'T', instructions: 'I', complexity: 'low' } },
        { autoSelect: true, modelLow: 'small:3b', rememberedModel: { model: 'remembered:8b', thinkLevel: 'medium' } },
    );
    await handleSpawnSubagent(ctx);
    eq(spies.cards.length, 0, 'no card shown');
    eq(spies.spawns[0]?.model, 'remembered:8b', 'the remembered choice outranks auto-select');
}

console.log('spawn_subagent — one fixed model for every sub-agent (Settings → Orchestrator)');
{
    // The owner's setup: orchestrate on ONE model, delegate every worker to
    // ANOTHER. The switch is ON and a model is picked, so a spawn must use THAT
    // model — never the orchestrator's (`orch-model`) and never a complexity
    // tier — with no picker card. Auto-select is wired ON too on purpose: only
    // the fixed mode may resolve here, which also proves the engine does not
    // depend on the Settings UI having cleared the other switches.
    const { ctx, spies } = build(
        { toolName: 'spawn_subagent', args: { task: 'T', instructions: 'I', complexity: 'high' } },
        { fixedSwitch: true, fixedModel: 'workers:8b', autoSelect: true, modelHigh: 'big:70b' },
    );
    await handleSpawnSubagent(ctx);
    eq(spies.cards.length, 0, 'no card shown');
    eq(spies.spawns[0]?.model, 'workers:8b', 'every sub-agent runs on the fixed model');
}
{
    // No complexity at all, no orchestrator model fallback: the fixed model is
    // the answer. This is the case the feature exists for — a sub-agent running
    // on a different model from its orchestrator.
    const { ctx, spies } = build(
        { toolName: 'spawn_subagent', args: { task: 'T', instructions: 'I' } },
        { fixedSwitch: true, fixedModel: 'workers:8b' },
    );
    await handleSpawnSubagent(ctx);
    eq(spies.spawns[0]?.model, 'workers:8b', 'the fixed model outranks the orchestrator model');
    eq(spies.cards.length, 0, 'and the picker never appears');
}
{
    // Effort follows the FIXED model's own thinking default, not the
    // orchestrator's — the fixed model is what will actually run the turn.
    const { ctx, spies } = build(
        { toolName: 'spawn_subagent', args: { task: 'T', instructions: 'I' } },
        {
            fixedSwitch: true,
            fixedModel: 'workers:8b',
            models: [
                { name: 'orch-model', capabilities: ['thinking'], thinkLevels: ['low', 'max'], thinkDefault: 'max' },
                { name: 'workers:8b', capabilities: ['thinking'], thinkLevels: ['low', 'high'], thinkDefault: 'low' },
            ],
        },
    );
    await handleSpawnSubagent(ctx);
    eq(spies.spawns[0]?.thinkLevel, 'low', "the fixed model's own default effort");
}
{
    // Graceful degradation (the same rule the complexity tiers follow): the
    // switch is ON but no model has been picked → the user is still ASKED. It
    // must never silently fall back to the orchestrator's model, which would look
    // exactly like the feature working when it is not.
    const { ctx, spies } = build(
        { toolName: 'spawn_subagent', args: { task: 'T', instructions: 'I' } },
        { fixedSwitch: true, fixedModel: null },
    );
    await handleSpawnSubagent(ctx);
    eq(spies.cards.length, 1, 'a blank fixed model falls through to the picker card');
    eq(spies.spawns[0]?.model, 'orch-model', 'and the card pre-selects the orchestrator model');
}
{
    const { ctx, rec, spies } = build(
        { toolName: 'spawn_subagent', args: { task: 'T', instructions: 'I' } },
        { choice: null },
    );
    eq(await handleSpawnSubagent(ctx), 'endTurn', 'Stop during the picker ends the turn');
    eq(spies.spawns.length, 0, 'nothing spawned');
    expectOneResult(rec, 'spawn_subagent', eq, 'cancelled spawn');
    includes(rec.results[0]?.content ?? '', 'the user stopped', 'the model is told why');
}
{
    const { ctx, rec, spies } = build(
        { toolName: 'spawn_subagent', args: { task: 'T', instructions: 'I', worktree: false } },
        { spawnResult: null },
    );
    eq(await handleSpawnSubagent(ctx), 'next', 'a failed spawn is recoverable');
    eq(spies.spawns[0]?.worktree, false, 'worktree:false is honoured');
    eq(spies.tracked.length, 0, 'nothing to wait on');
    includes(rec.results[0]?.content ?? '', 'Attach a project first', 'the error is actionable');
}
{
    // The dedupe path: spawnSubagent hands back an existing id (fresh:false) for
    // an already-running sub-agent. The handler reports "already running" based
    // on the spawn's own `fresh` flag — NOT by re-reading the registry, which
    // was the old race-prone check (it read spawnedTasks() AFTER the spawn had
    // stamped the new node, so it was always true even for a fresh spawn).
    const { ctx, rec, spies } = build(
        { toolName: 'spawn_subagent', args: { task: 'Add tests', instructions: 'I' } },
        { spawnResult: { id: 'sub-existing', fresh: false } },
    );
    eq(await handleSpawnSubagent(ctx), 'next', 'a duplicate spawn continues');
    includes(rec.acc, 'is already running', 'annotated as already running, not launched');
    includes(rec.results[0]?.content ?? '', 'Do NOT spawn it again', 'and the model is told not to retry');
    // Still tracked: the orchestrator must wait on it either way.
    eq(spies.tracked[0], 'sub-existing', 'the existing id is still tracked');
}
{
    // 🔴 A fresh spawn (fresh:true) must be reported as LAUNCHED, not "already
    // running". This is the regression test for the bug the `fresh` flag fixes:
    // the old `wasDup = spawnedTasks().includes(task)` read was true even on the
    // first spawn of a task, so the orchestrator was wrongly told a brand-new
    // sub-agent was "already running".
    const { ctx, rec, spies } = build(
        { toolName: 'spawn_subagent', args: { task: 'Fix parser', instructions: 'I' } },
        { spawnResult: { id: 'sub-fresh', fresh: true } },
    );
    eq(await handleSpawnSubagent(ctx), 'next', 'a fresh spawn continues');
    includes(rec.acc, 'launched “Fix parser”', 'annotated as launched, NOT already running');
    includes(rec.results[0]?.content ?? '', 'Spawned sub-agent', 'told it was spawned');
    eq(spies.tracked[0], 'sub-fresh', 'the fresh id is tracked');
}

console.log('subagentEffortOptions — a non-thinking model offers no levels');
{
    const opts = (models: OllamaModel[], model: string, fallback?: ThinkLevel) =>
        subagentEffortOptions({ models: () => models, defaultEffort: () => fallback }, model);
    eq(JSON.stringify(opts([{ name: 'plain' }], 'plain').levels), '[]', 'no thinking capability → no levels');
    eq(
        JSON.stringify(opts([{ name: 't', capabilities: ['thinking'] }], 't').levels),
        '["low","medium","high","max"]',
        'a thinking model with no declared levels gets the standard four',
    );
    eq(
        opts([{ name: 't', capabilities: ['thinking'] }], 't', 'medium').fallback,
        'medium',
        "falls back to the user's default effort",
    );
    // 🔴 The 0.9.6 bug: the model list is [] at mount. An unknown model must
    // still resolve levels for cloud/custom names rather than silently none.
    eq(JSON.stringify(opts([], 'unknown-local').levels), '[]', 'an unknown local model offers nothing');
}

console.log('check_subagent — status, ground-truth files, full last message');
{
    const { ctx, rec } = build(
        { toolName: 'check_subagent', args: { id: 'sub-9' } },
        {
            check: {
                status: 'running',
                summary: 'short',
                lastAssistant: 'I refactored the parser and all tests pass.',
                filesChanged: [
                    { path: 'src/a.ts', kind: 'modify' },
                    { path: 'src/b.ts', kind: 'add' },
                ],
            },
        },
    );
    eq(await handleCheckSubagent(ctx), 'next', 'continues');
    const content = rec.results[0]?.content ?? '';
    includes(content, 'status: running', 'reports the live status');
    includes(content, 'Files changed (2)', 'counts the recorded changes');
    includes(content, '- src/a.ts (modified)', 'modify renders as modified');
    includes(content, '- src/b.ts (created)', 'add renders as created');
    includes(content, 'I refactored the parser', 'hands back the FULL last message');
    assert(!content.includes('Last message (short)'), 'the 200-char summary is not used when a full one exists');
}
{
    const { ctx, rec } = build(
        { toolName: 'check_subagent', args: { id: 'sub-9' } },
        { check: { status: 'awaiting', summary: null, lastAssistant: null, filesChanged: [] } },
    );
    await handleCheckSubagent(ctx);
    const content = rec.results[0]?.content ?? '';
    // 'awaiting' needs the actionable wording — the orchestrator's only lever is
    // message_subagent, and it has to be told that.
    includes(content, 'use message_subagent to answer it', 'awaiting explains the way out');
    includes(content, 'Files changed: none recorded.', 'says so explicitly rather than omitting the line');
}
{
    // A runaway final report is head+tail trimmed at ~6k (added 2026-08 after a
    // real session measured one check_subagent transcript at 46k chars). The
    // report's conclusion is at the END, so a head-only trim would drop it;
    // the head+tail cap keeps both ends and elides the middle.
    const { ctx, rec } = build(
        { toolName: 'check_subagent', args: { id: 'sub-9' } },
        {
            check: {
                status: 'done',
                summary: 's',
                lastAssistant: 'x'.repeat(46_000),
                filesChanged: [],
            },
        },
    );
    await handleCheckSubagent(ctx);
    const content = rec.results[0]?.content ?? '';
    includes(content, 'elided', 'a runaway report is head+tail elided, not head-only truncated');
    assert(content.length < 8_000, 'and the ~6k cap actually bounds the result');
}
{
    const { ctx, rec } = build({ toolName: 'check_subagent', args: {} });
    eq(await handleCheckSubagent(ctx), 'next', 'a missing id is recoverable');
    includes(rec.results[0]?.content ?? '', 'needs the sub-agent id', 'says what is missing');
}
{
    const { ctx, rec } = build({ toolName: 'check_subagent', args: { id: 'not-mine' } }, { check: null });
    eq(await handleCheckSubagent(ctx), 'next', "another orchestration's id is recoverable");
    includes(rec.results[0]?.content ?? '', 'belongs to this orchestration', 'refuses an id it does not own');
}

console.log('view_subagent_conversation — the FULL live transcript, in order');
{
    // The whole point of the tool vs. check_subagent: it hands back EVERY
    // user / assistant / tool message in order, not just the last one. A stuck
    // sub-agent's problem is usually visible mid-conversation, so the
    // orchestrator needs the full sequence to diagnose it.
    const { ctx, rec } = build(
        { toolName: 'view_subagent_conversation', args: { id: 'sub-9' } },
        {
            transcript: {
                status: 'running',
                entries: [
                    { role: 'user', content: 'Fix the parser bug' },
                    { role: 'assistant', content: 'I will investigate the parser.' },
                    { role: 'tool', toolName: 'read_file', content: 'src/parser.ts (120 lines)' },
                    { role: 'assistant', content: 'Found it — the off-by-one is on line 42.' },
                    { role: 'tool', toolName: 'edit_file', content: 'Edited src/parser.ts' },
                ],
            },
        },
    );
    eq(await handleViewSubagentConversation(ctx), 'next', 'continues');
    const content = rec.results[0]?.content ?? '';
    includes(content, 'status: running', 'reports the live status');
    includes(content, '[user]\nFix the parser bug', 'the user turn leads, in order');
    includes(content, '[tool: read_file]\nsrc/parser.ts', 'tool messages carry their tool name');
    includes(content, 'Found it — the off-by-one', 'every assistant message is present, not just the last');
}
{
    // 'awaiting' shares check_subagent's actionable wording — the orchestrator's
    // only lever is message_subagent, and it has to be told that.
    const { ctx, rec } = build(
        { toolName: 'view_subagent_conversation', args: { id: 'sub-9' } },
        { transcript: { status: 'awaiting', entries: [{ role: 'user', content: 'go' }] } },
    );
    await handleViewSubagentConversation(ctx);
    const content = rec.results[0]?.content ?? '';
    includes(content, 'use message_subagent to answer it', 'awaiting explains the way out');
}
{
    const { ctx, rec } = build({ toolName: 'view_subagent_conversation', args: {} });
    eq(await handleViewSubagentConversation(ctx), 'next', 'a missing id is recoverable');
    includes(rec.results[0]?.content ?? '', 'needs the sub-agent id', 'says what is missing');
}
{
    const { ctx, rec } = build({ toolName: 'view_subagent_conversation', args: { id: 'not-mine' } }, { transcript: null });
    eq(await handleViewSubagentConversation(ctx), 'next', "another orchestration's id is recoverable");
    includes(rec.results[0]?.content ?? '', 'belongs to this orchestration', 'refuses an id it does not own');
}
{
    // A stuck agent's problem is usually near the END (where it's looping), so a
    // runaway transcript keeps the MOST RECENT entries and prefixes a note.
    const huge: { role: 'user' | 'assistant' | 'tool'; content: string; toolName?: string }[] = [];
    for (let i = 0; i < 1000; i++) huge.push({ role: 'assistant', content: 'x'.repeat(500) });
    const { ctx, rec } = build(
        { toolName: 'view_subagent_conversation', args: { id: 'sub-9' } },
        { transcript: { status: 'running', entries: huge } },
    );
    await handleViewSubagentConversation(ctx);
    const content = rec.results[0]?.content ?? '';
    includes(content, 'earlier messages truncated', 'a runaway transcript is capped with a note');
    assert(content.length < MAX_VIEW_SUBAGENT_TRANSCRIPT + 5000, 'and the cap actually bounds the result');
}

console.log('message_subagent / stop_subagent');
{
    const { ctx, rec, spies } = build({
        toolName: 'message_subagent',
        args: { id: 'sub-1', message: 'use the existing helper' },
    });
    eq(await handleMessageSubagent(ctx), 'next', 'continues');
    eq(spies.messages[0]?.message, 'use the existing helper', 'the message is passed through');
    includes(rec.results[0]?.content ?? '', 'started a new turn on it', 'tells the orchestrator what happened');
}
{
    const { ctx, rec, spies } = build({ toolName: 'message_subagent', args: { id: 'sub-1' } });
    eq(await handleMessageSubagent(ctx), 'next', 'a missing message is recoverable');
    eq(spies.messages.length, 0, 'nothing sent');
    includes(rec.results[0]?.content ?? '', 'id and a message', 'names both requirements');
}
{
    const { ctx, rec } = build({ toolName: 'message_subagent', args: { id: 'x', message: 'y' } }, { messageOk: false });
    await handleMessageSubagent(ctx);
    includes(rec.results[0]?.content ?? '', 'belongs to this orchestration', 'an unowned id is refused');
}
{
    const { ctx, rec, spies } = build({ toolName: 'stop_subagent', args: { id: 'sub-2' } });
    eq(handleStopSubagent(ctx), 'next', 'continues');
    eq(spies.stops[0], 'sub-2', 'stops the right one');
    includes(rec.results[0]?.content ?? '', 'conversation and any worktree are kept', 'nothing is deleted');
}
{
    const { ctx, rec } = build({ toolName: 'stop_subagent', args: { id: 'x' } }, { stopOk: false });
    handleStopSubagent(ctx);
    includes(rec.results[0]?.content ?? '', 'belongs to this orchestration', 'an unowned id is refused');
}

console.log('list_subagents');
{
    const { ctx, rec } = build({ toolName: 'list_subagents', args: {} }, { list: [] });
    eq(handleListSubagents(ctx), 'next', 'continues');
    includes(rec.results[0]?.content ?? '', 'have not spawned any sub-agents', 'the empty case is explicit');
}
{
    const { ctx, rec } = build(
        { toolName: 'list_subagents', args: {} },
        {
            list: [
                { id: 's1', task: 'tests', model: 'qwen3', status: 'running', summary: 'y'.repeat(200) },
                { id: 's2', task: 'docs', model: '', status: 'done' },
            ],
        },
    );
    handleListSubagents(ctx);
    const content = rec.results[0]?.content ?? '';
    includes(content, 'Your sub-agents (2)', 'counts them');
    includes(content, '- s1 · tests · model: qwen3 · status: running', 'one line each');
    includes(content, 'model: (default)', 'a blank model reads as the default');
    assert(!content.includes('y'.repeat(81)), 'the per-row summary is clipped to 80 chars');
}

done('orchestrationHandlers');
