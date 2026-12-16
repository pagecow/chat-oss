// 🎼 Spawn guard (Bug B) — the pure, dependency-free decision helper for the
// Orchestrate turn-end guard.
//
// The failure this guards: the orchestrator calls update_plan marking N
// "Task …" steps in_progress, then spawns only K<N sub-agents and produces a
// final (non-tool-call) message, ending the turn — the N-K tasks silently
// never start. Prompt force has not fixed this recurring model behavior, so
// the engine guards it mechanically: when the orchestrator's turn would end
// with a final message, useChat.ts asks this helper whether to force a
// continuation instead.
//
// Pure and dependency-free on purpose (same rationale as pendingSubagents.ts
// / stuckLoop.ts): the decision is a function of the latest update_plan
// steps, the number of spawn_subagent calls that actually tracked a
// sub-agent this turn, and how many forced continuations already fired
// (the loop-safety cap). It can be driven from a plain object in a test.

export interface SpawnGuardStep {
    label: string;
    status: string;
}

export interface SpawnGuardInput {
    /** The latest update_plan steps (undefined when the turn never planned). */
    steps: readonly SpawnGuardStep[] | undefined;
    /** spawn_subagent calls that actually tracked a sub-agent this turn. */
    spawnCount: number;
    /** Forced continuations already injected this turn. */
    forcedContinuations: number;
    /** Loop-safety cap (defaults to SPAWN_GUARD_MAX_CONTINUATIONS). */
    maxContinuations?: number;
}

export interface SpawnGuardDecision {
    /** in_progress "Task …" steps minus spawns this turn (never negative). */
    unsentTaskSteps: number;
    /** True when the turn must be force-continued instead of ending. */
    forceContinue: boolean;
    /** The forced continuation message (set only when forceContinue). */
    message?: string;
    /** True when unsent steps remain but the continuation cap is exhausted. */
    capReached: boolean;
}

/** Loop-safety: at most this many forced continuations per orchestrator turn. */
export const SPAWN_GUARD_MAX_CONTINUATIONS = 3;

// update_plan's `in_progress` is stored as the internal PlanStepStatus
// 'running' (see lib/updatePlan.ts STATUS_MAP); accept both spellings so the
// helper stays representation-agnostic.
const IN_PROGRESS_STATUSES = new Set(['in_progress', 'running']);

/**
 * A spawn-intent step: in_progress AND label begins with "Task". These map
 * 1:1 to a spawn_subagent call. "Git commit", "Cut full release", etc. are
 * NOT spawns and are ignored.
 */
export const isSpawnIntentStep = (step: SpawnGuardStep): boolean =>
    IN_PROGRESS_STATUSES.has(step.status) && step.label.trim().startsWith('Task');

/** in_progress "Task …" steps minus spawns this turn, floored at 0. */
export const countUnsentTaskSteps = (
    steps: readonly SpawnGuardStep[] | undefined,
    spawnCount: number,
): number => {
    if (!steps || steps.length === 0) return 0;
    const planned = steps.filter(isSpawnIntentStep).length;
    return Math.max(0, planned - spawnCount);
};

export const spawnGuardDecision = (input: SpawnGuardInput): SpawnGuardDecision => {
    const unsentTaskSteps = countUnsentTaskSteps(input.steps, input.spawnCount);
    if (unsentTaskSteps <= 0) {
        return { unsentTaskSteps: 0, forceContinue: false, capReached: false };
    }
    const max = input.maxContinuations ?? SPAWN_GUARD_MAX_CONTINUATIONS;
    if (input.forcedContinuations >= max) {
        // Never loop forever: unsent steps remain, but the cap is exhausted —
        // the caller ends the turn and surfaces the shortfall instead.
        return { unsentTaskSteps, forceContinue: false, capReached: true };
    }
    return {
        unsentTaskSteps,
        forceContinue: true,
        capReached: false,
        message:
            `You have ${unsentTaskSteps} unsent Task step${unsentTaskSteps === 1 ? '' : 's'} in your plan but only spawned ` +
            `${input.spawnCount} sub-agent${input.spawnCount === 1 ? '' : 's'} this turn. ` +
            'Spawn the remaining tasks now with spawn_subagents (ONE call whose tasks array holds ALL of them) before stopping — ' +
            'or, if a remaining task depends on a running sub-agent\'s output, mark that step pending in update_plan instead.',
    };
};
