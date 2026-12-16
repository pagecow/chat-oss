// Pins the `resume_of` wiring through the spawn handlers — the stronger variant
// of repair_of that hands a resumed sub-agent the failed attempt's FULL recent
// transcript instead of a summary. Scoped to resume_of so it does not touch the
// shared orchestrationHandlers.test.ts / spawnSubagents.test.ts other sub-agents
// may edit.
//
// These tests lock the handler contract: `resume_of` is accepted on BOTH
// spawn_subagent and spawn_subagents, forwarded to the engine as `resumeOf`, and
// when BOTH `resume_of` and `repair_of` are passed BOTH are forwarded (the
// engine — useChat — lets resume_of win; the handler just forwards both so
// the engine can decide).
//
// Run: npx tsx src/code/turn/resumeOfSpawn.test.ts

import {
    handleSpawnSubagent,
    handleSpawnSubagents,
    type OrchestrationToolContext,
    type SubagentSpawnChoice,
} from './orchestrationHandlers';
import { createAsserts, expectOneResult, makeContext, type FakeContextOptions } from './testContext';
import type { OllamaModel, ThinkLevel } from '../../lib/ollama';

const { eq, done } = createAsserts();

interface Spies {
    spawns: {
        task: string;
        model: string;
        thinkLevel?: ThinkLevel;
        worktree: boolean;
        cardId?: string;
        repairOf?: string;
        resumeOf?: string;
    }[];
    tracked: string[];
}

interface Wiring {
    spawnResult?: { id: string; fresh: boolean } | null;
    alwaysDefault?: boolean;
    models?: OllamaModel[];
    choice?: SubagentSpawnChoice | null;
}

const build = (options: FakeContextOptions, wiring: Wiring = {}) => {
    const { ctx, rec } = makeContext({ mode: 'orchestrate', ...options });
    const spies: Spies = { spawns: [], tracked: [] };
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
                resumeOf: spec.resumeOf,
            });
            return wiring.spawnResult === undefined
                ? { id: `sub-${spies.spawns.length}`, fresh: true }
                : wiring.spawnResult;
        },
        checkSubagent: async () => null,
        getSubagentTranscript: async () => null,
        messageSubagent: async () => true,
        stopSubagent: () => true,
        listSubagents: () => [],
        trackSpawned: (subId) => spies.tracked.push(subId),
        spawnedTasks: () => [],
        alwaysUseOrchestratorModel: () => wiring.alwaysDefault ?? false,
        orchestratorAutoSelectModels: () => false,
        orchestratorFixedSubagentModel: () => false,
        subagentFixedModel: () => null,
        subagentModelLow: () => null,
        subagentModelMedium: () => null,
        subagentModelHigh: () => null,
        subagentEffortLow: () => null,
        subagentEffortMedium: () => null,
        subagentEffortHigh: () => null,
        rememberedSubagentModel: () => undefined,
        rememberSubagentModel: () => {},
        models: () => wiring.models ?? [],
        defaultEffort: () => undefined,
        awaitSpawnChoice: async (card) => {
            return wiring.choice === undefined
                ? { model: card.defaultModel, useDefault: false }
                : wiring.choice;
        },
    };
    return { ctx: full, rec, spies };
};

console.log('spawn_subagent — resume_of is forwarded to the engine as resumeOf');
{
    const { ctx, spies } = build({
        toolName: 'spawn_subagent',
        args: { task: 'Resume the parser work', instructions: 'Continue where it left off', resume_of: 'sub-dead-1' },
    });
    eq(await handleSpawnSubagent(ctx), 'next', 'spawns and continues');
    eq(spies.spawns.length, 1, 'one spawn');
    eq(spies.spawns[0]?.resumeOf, 'sub-dead-1', 'resume_of passes through as resumeOf');
    eq(spies.spawns[0]?.repairOf, undefined, 'repair_of is absent when only resume_of is passed');
    eq(spies.tracked[0], 'sub-1', 'the new id is tracked');
}

console.log('spawn_subagent — when BOTH resume_of and repair_of are passed, both are forwarded (engine lets resume win)');
{
    const { ctx, spies } = build({
        toolName: 'spawn_subagent',
        args: {
            task: 'Resume the parser work',
            instructions: 'Continue where it left off',
            resume_of: 'sub-dead-1',
            repair_of: 'sub-weak-1',
        },
    });
    eq(await handleSpawnSubagent(ctx), 'next', 'spawns and continues');
    eq(spies.spawns[0]?.resumeOf, 'sub-dead-1', 'resume_of is forwarded');
    eq(spies.spawns[0]?.repairOf, 'sub-weak-1', 'repair_of is also forwarded — the engine decides resume wins');
}

console.log('spawn_subagent — repair_of still works on its own (no resume regression)');
{
    const { ctx, spies } = build({
        toolName: 'spawn_subagent',
        args: { task: 'Redo the weak work', instructions: 'Fix what was weak', repair_of: 'sub-weak-2' },
    });
    eq(await handleSpawnSubagent(ctx), 'next', 'spawns and continues');
    eq(spies.spawns[0]?.repairOf, 'sub-weak-2', 'repair_of still passes through');
    eq(spies.spawns[0]?.resumeOf, undefined, 'resume_of is absent when only repair_of is passed');
}

console.log('spawn_subagents — resume_of passes through per spec in the batch');
{
    const { ctx, rec, spies } = build({
        toolName: 'spawn_subagents',
        args: {
            tasks: [
                { task: 'Resume A', instructions: 'I', resume_of: 'sub-dead-a' },
                { task: 'Resume B + repair', instructions: 'I', resume_of: 'sub-dead-b', repair_of: 'sub-weak-b' },
                { task: 'Plain repair', instructions: 'I', repair_of: 'sub-weak-c' },
            ],
        },
    });
    eq(await handleSpawnSubagents(ctx), 'next', 'the batch continues');
    expectOneResult(rec, 'spawn_subagents', eq, 'ONE combined tool result');
    eq(spies.spawns.length, 3, 'all three tasks spawned');
    eq(spies.spawns[0]?.resumeOf, 'sub-dead-a', 'first spec resume_of passes through');
    eq(spies.spawns[0]?.repairOf, undefined, 'first spec has no repair_of');
    eq(spies.spawns[1]?.resumeOf, 'sub-dead-b', 'second spec resume_of passes through');
    eq(spies.spawns[1]?.repairOf, 'sub-weak-b', 'second spec repair_of also passes through');
    eq(spies.spawns[2]?.resumeOf, undefined, 'third spec has no resume_of');
    eq(spies.spawns[2]?.repairOf, 'sub-weak-c', 'third spec repair_of passes through');
    eq(spies.tracked.length, 3, 'every spawned id is tracked');
}

done('resumeOfSpawn');