// Unit tests for the 🎼 BATCH spawn tool (spawn_subagents) — the durable fix
// for the recurring "orchestrator spawns 1 of N then stops" failure.
//
// Run: npx tsx src/code/turn/spawnSubagents.test.ts
//
// The failure mode the batch tool removes: the orchestrator must make N
// separate spawn_subagent calls, and it stops after 1 — leaving N-1 tasks
// unstarted. spawn_subagents takes ONE call with ALL tasks, so there is no
// "after the first call" to stop at. These tests lock the handler's contract:
// the tasks array is validated (empty/missing rejected, each spec validated),
// every spec is spawned in the SAME call, card_id / worktree / repair_of pass
// through, and the batch never pauses for the model picker.

import {
    handleSpawnSubagents,
    type OrchestrationToolContext,
    type SubagentSpawnChoice,
} from './orchestrationHandlers';
import { createAsserts, expectOneResult, makeContext, type FakeContextOptions } from './testContext';
import type { OllamaModel, ThinkLevel } from '../../lib/ollama';

const { eq, includes, done } = createAsserts();

interface Spies {
    spawns: {
        task: string;
        model: string;
        thinkLevel?: ThinkLevel;
        worktree: boolean;
        cardId?: string;
        repairOf?: string;
    }[];
    tracked: string[];
    cards: { defaultModel: string }[];
}

interface Wiring {
    spawnResult?: { id: string; fresh: boolean } | null;
    alwaysDefault?: boolean;
    rememberedModel?: { model: string; thinkLevel?: ThinkLevel };
    autoSelect?: boolean;
    // Settings → "always use a specific model for sub-agents": one model for every
    // worker, whatever the orchestrator runs on. Undefined = the mode is off.
    fixedModel?: string | null;
    modelLow?: string | null;
    modelMedium?: string | null;
    modelHigh?: string | null;
    effortLow?: string | null;
    effortMedium?: string | null;
    effortHigh?: string | null;
    models?: OllamaModel[];
    choice?: SubagentSpawnChoice | null;
}

const build = (options: FakeContextOptions, wiring: Wiring = {}) => {
    const { ctx, rec } = makeContext({ mode: 'orchestrate', ...options });
    const spies: Spies = { spawns: [], tracked: [], cards: [] };
    const full: OrchestrationToolContext = {
        ...ctx,
        model: 'orch-model',
        spawnSubagent: async (spec) => {
            spies.spawns.push({
                task: spec.task,
                model: spec.model,
                thinkLevel: spec.thinkLevel,
                worktree: spec.worktree,
                cardId: spec.cardId,
                repairOf: spec.repairOf,
            });
            return wiring.spawnResult === undefined ? { id: `sub-${spies.spawns.length}`, fresh: true } : wiring.spawnResult;
        },
        checkSubagent: async () => null,
        getSubagentTranscript: async () => null,
        messageSubagent: async () => true,
        stopSubagent: () => true,
        listSubagents: () => [],
        trackSpawned: (subId) => spies.tracked.push(subId),
        spawnedTasks: () => [],
        alwaysUseOrchestratorModel: () => wiring.alwaysDefault ?? false,
        orchestratorAutoSelectModels: () => wiring.autoSelect ?? false,
        orchestratorFixedSubagentModel: () => wiring.fixedModel !== undefined,
        subagentFixedModel: () => wiring.fixedModel ?? null,
        subagentModelLow: () => wiring.modelLow ?? null,
        subagentModelMedium: () => wiring.modelMedium ?? null,
        subagentModelHigh: () => wiring.modelHigh ?? null,
        subagentEffortLow: () => wiring.effortLow ?? null,
        subagentEffortMedium: () => wiring.effortMedium ?? null,
        subagentEffortHigh: () => wiring.effortHigh ?? null,
        rememberedSubagentModel: () => wiring.rememberedModel,
        rememberSubagentModel: () => {},
        models: () => wiring.models ?? [],
        defaultEffort: () => undefined,
        awaitSpawnChoice: async (card) => {
            spies.cards.push({ defaultModel: card.defaultModel });
            return wiring.choice === undefined ? { model: card.defaultModel, useDefault: false } : wiring.choice;
        },
    };
    return { ctx: full, rec, spies };
};

console.log('spawn_subagents — the Orchestrate-mode guard still answers its call');
{
    const { ctx, rec, spies } = build({
        toolName: 'spawn_subagents',
        mode: 'agent',
        args: { tasks: [{ task: 'T', instructions: 'I' }] },
    });
    eq(await handleSpawnSubagents(ctx), 'next', 'refused in Agent mode but the batch continues');
    expectOneResult(rec, 'spawn_subagents', eq, 'mode guard');
    includes(rec.results[0]?.content ?? '', 'only available in Orchestrate mode', 'says why');
    eq(spies.spawns.length, 0, 'nothing spawned');
}

console.log('spawn_subagents — the tasks array is validated');
{
    // Missing entirely.
    const missing = build({ toolName: 'spawn_subagents', args: {} });
    eq(await handleSpawnSubagents(missing.ctx), 'next', 'a missing tasks array is recoverable');
    expectOneResult(missing.rec, 'spawn_subagents', eq, 'missing tasks');
    includes(missing.rec.results[0]?.content ?? '', 'non-empty "tasks" array', 'names the requirement');
    eq(missing.spies.spawns.length, 0, 'nothing spawned');
}
{
    // Empty array.
    const empty = build({ toolName: 'spawn_subagents', args: { tasks: [] } });
    eq(await handleSpawnSubagents(empty.ctx), 'next', 'an empty tasks array is recoverable');
    includes(empty.rec.results[0]?.content ?? '', 'non-empty "tasks" array', 'names the requirement');
    eq(empty.spies.spawns.length, 0, 'nothing spawned');
}
{
    // Not an array at all.
    const notArray = build({ toolName: 'spawn_subagents', args: { tasks: 'spawn this' } });
    eq(await handleSpawnSubagents(notArray.ctx), 'next', 'a non-array tasks value is recoverable');
    includes(notArray.rec.results[0]?.content ?? '', 'non-empty "tasks" array', 'names the requirement');
    eq(notArray.spies.spawns.length, 0, 'nothing spawned');
}

console.log('spawn_subagents — ONE call spawns EVERY task, with card_id / worktree / repair_of passed through');
{
    const { ctx, rec, spies } = build({
        toolName: 'spawn_subagents',
        args: {
            tasks: [
                { task: 'Add tests', instructions: 'Write tests for parser.ts', card_id: 'card-1', complexity: 'low' },
                { task: 'Fix parser', instructions: 'Fix the off-by-one', card_id: 'card-2', worktree: false },
                { task: 'Retry docs', instructions: 'Redo the docs', repair_of: 'sub-old' },
            ],
        },
    });
    eq(await handleSpawnSubagents(ctx), 'next', 'the batch continues');
    expectOneResult(rec, 'spawn_subagents', eq, 'ONE combined tool result');
    eq(spies.spawns.length, 3, 'all three tasks spawned in the SAME call');
    eq(spies.spawns[0]?.task, 'Add tests', 'first task title');
    eq(spies.spawns[0]?.cardId, 'card-1', 'card_id passes through');
    eq(spies.spawns[1]?.cardId, 'card-2', 'second card_id passes through');
    eq(spies.spawns[1]?.worktree, false, 'worktree:false is honoured per spec');
    eq(spies.spawns[0]?.worktree, true, 'worktree defaults to true');
    eq(spies.spawns[2]?.repairOf, 'sub-old', 'repair_of passes through');
    eq(spies.tracked.length, 3, 'every spawned id is tracked');
    const content = rec.results[0]?.content ?? '';
    includes(content, 'Spawned 3 of 3 tasks in one batch', 'reports the full batch');
    includes(content, 'Spawned “Add tests” (conversation id: sub-1)', 'names each spawned task + id');
    includes(content, 'Spawned “Fix parser” (conversation id: sub-2)', 'second task + id');
    includes(content, 'Spawned “Retry docs” (conversation id: sub-3)', 'third task + id');
}

console.log('spawn_subagents — each spec is validated, and a bad spec does not hide the good ones');
{
    const { ctx, rec, spies } = build({
        toolName: 'spawn_subagents',
        args: {
            tasks: [
                { task: 'Good one', instructions: 'Do the thing' },
                { task: 'Missing instructions' },
                { task: '', instructions: 'No title' },
            ],
        },
    });
    eq(await handleSpawnSubagents(ctx), 'next', 'continues');
    eq(spies.spawns.length, 1, 'only the valid spec spawns');
    eq(spies.spawns[0]?.task, 'Good one', 'the valid spec is the one that spawned');
    const content = rec.results[0]?.content ?? '';
    includes(content, 'Spawned 1 of 3 tasks in one batch', 'reports the partial batch honestly');
    includes(content, 'task title and full instructions', 'the invalid specs are explained');
    includes(content, '“Missing instructions”', 'the bad spec is named');
    // A spec with an empty title is rejected as invalid (needs a title) — it does NOT
    // silently fall back to its index. The error message already covers this (line above).
}

console.log('spawn_subagents — model resolution: explicit model → auto-select → orchestrator model, NEVER the picker');
{
    // Explicit per-spec model wins.
    const explicit = build({
        toolName: 'spawn_subagents',
        args: {
            tasks: [
                { task: 'A', instructions: 'I', model: 'asked-for:7b' },
                { task: 'B', instructions: 'I' },
            ],
        },
    });
    await handleSpawnSubagents(explicit.ctx);
    eq(explicit.spies.spawns[0]?.model, 'asked-for:7b', 'an explicit model is used for that spec');
    eq(explicit.spies.spawns[1]?.model, 'orch-model', 'the other spec falls back to the orchestrator model');
    eq(explicit.spies.cards.length, 0, 'NO picker card — a batch must never pause');
}
{
    // Auto-select by complexity maps each spec to its tier's model.
    const auto = build(
        {
            toolName: 'spawn_subagents',
            args: {
                tasks: [
                    { task: 'A', instructions: 'I', complexity: 'low' },
                    { task: 'B', instructions: 'I', complexity: 'high' },
                ],
            },
        },
        { autoSelect: true, modelLow: 'small:3b', modelHigh: 'big:70b' },
    );
    await handleSpawnSubagents(auto.ctx);
    eq(auto.spies.spawns[0]?.model, 'small:3b', 'low maps to its tier model');
    eq(auto.spies.spawns[1]?.model, 'big:70b', 'high maps to its tier model');
    eq(auto.spies.cards.length, 0, 'still no picker card');
}
{
    // Auto-select ON but the tier unmapped → orchestrator's model, no card.
    const unmapped = build(
        {
            toolName: 'spawn_subagents',
            args: { tasks: [{ task: 'A', instructions: 'I', complexity: 'high' }] },
        },
        { autoSelect: true, modelLow: 'small:3b' },
    );
    await handleSpawnSubagents(unmapped.ctx);
    eq(unmapped.spies.spawns[0]?.model, 'orch-model', 'an unmapped tier falls back to the orchestrator model');
    eq(unmapped.spies.cards.length, 0, 'no picker card even on graceful degradation');
}
{
    // Settings → "always use a specific model for sub-agents": EVERY spec of the
    // batch resolves to that one model — the batch tool never shows a card, so
    // this is the path where the orchestrator/worker split matters most.
    const fixed = build(
        {
            toolName: 'spawn_subagents',
            args: {
                tasks: [
                    { task: 'A', instructions: 'I', complexity: 'low' },
                    { task: 'B', instructions: 'I', complexity: 'high' },
                ],
            },
        },
        { fixedModel: 'workers:8b', autoSelect: true, modelLow: 'small:3b', modelHigh: 'big:70b' },
    );
    await handleSpawnSubagents(fixed.ctx);
    eq(fixed.spies.spawns[0]?.model, 'workers:8b', 'every spec runs on the fixed model');
    eq(fixed.spies.spawns[1]?.model, 'workers:8b', 'including the other complexity tier');
    eq(fixed.spies.cards.length, 0, 'no picker card');
}
{
    // The fixed switch ON with a blank model must not silently take the
    // orchestrator's model in a batch either — it degrades exactly like the
    // single tool: no mapping, no card available, orchestrator model.
    const blankFixed = build(
        { toolName: 'spawn_subagents', args: { tasks: [{ task: 'A', instructions: 'I' }] } },
        { fixedModel: null },
    );
    await handleSpawnSubagents(blankFixed.ctx);
    eq(blankFixed.spies.spawns[0]?.model, 'orch-model', 'a blank fixed model falls back to the orchestrator model');
}
{
    // A remembered "use for the rest of the conversation" choice wins.
    const remembered = build(
        { toolName: 'spawn_subagents', args: { tasks: [{ task: 'A', instructions: 'I' }] } },
        { rememberedModel: { model: 'remembered:8b', thinkLevel: 'medium' } },
    );
    await handleSpawnSubagents(remembered.ctx);
    eq(remembered.spies.spawns[0]?.model, 'remembered:8b', 'the remembered model is used');
    eq(remembered.spies.spawns[0]?.thinkLevel, 'medium', 'with its effort');
    eq(remembered.spies.cards.length, 0, 'no picker card');
}

console.log('spawn_subagents — duplicates and failed spawns are reported per spec');
{
    const { ctx, rec, spies } = build(
        {
            toolName: 'spawn_subagents',
            args: { tasks: [{ task: 'Already going', instructions: 'I' }] },
        },
        { spawnResult: { id: 'sub-existing', fresh: false } },
    );
    eq(await handleSpawnSubagents(ctx), 'next', 'continues');
    const content = rec.results[0]?.content ?? '';
    includes(content, 'Spawned 0 of 1 task in one batch', 'a duplicate is not counted as spawned');
    includes(content, 'is already running (conversation id: sub-existing)', 'the duplicate is explained');
    eq(spies.tracked[0], 'sub-existing', 'the existing id is still tracked');
}
{
    const { ctx, rec, spies } = build(
        {
            toolName: 'spawn_subagents',
            args: { tasks: [{ task: 'No project', instructions: 'I' }] },
        },
        { spawnResult: null },
    );
    eq(await handleSpawnSubagents(ctx), 'next', 'a failed spawn is recoverable');
    includes(rec.results[0]?.content ?? '', 'Attach a project first', 'the error is actionable');
    eq(spies.tracked.length, 0, 'nothing to wait on');
}

done('spawnSubagents');
