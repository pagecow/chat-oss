// 🔁 Continue-previous-sub-agent decision for Orchestrate mode — the pure
// heuristic that decides whether a NEW task should be routed to an EXISTING
// finished sub-agent conversation (send a follow-up message) instead of
// spawning a fresh sub-agent.
//
// The historical failure this fixes: the orchestrator always spawned a FRESH
// sub-agent for every new task, so a follow-up task that was really a
// continuation of a just-finished sub-agent's work lost all of that
// sub-agent's context (what it had read, decided, and changed). Continuing the
// existing conversation — sending the new task as a follow-up user turn — keeps
// the sub-agent's full prior context, which is both cheaper and more accurate
// than re-explaining the world to a fresh sub-agent.
//
// The decision is deliberately conservative: it only continues a sub-agent that
// FINISHED (status 'done'), finished RECENTLY, and whose task is the SAME
// identity as the new task — an EXACT normalized-title match (arrows/emoji/
// punctuation stripped, case folded, whitespace collapsed), NOT a fuzzy
// similarity match — AND either the new task is simple or the previous
// conversation is small enough that continuing it is cheap. Everything else
// spawns fresh, so a genuinely new or large task is never forced into a stale
// conversation.
//
// 🔴 Why EXACT identity, not fuzzy similarity: the original heuristic matched on
// shared "significant" words (length ≥ 4), which let "Bump version to 1.18.2"
// match the already-FINISHED "Bump version to 1.18.1" — both share "bump" and
// "version" — so a new version-bump task was "continued" on the dead sub-agent
// instead of spawning fresh (no new sub-agent was created; the orchestrator was
// handed back a finished conversation). A finished sub-agent with a DIFFERENT
// task identity must never block a fresh spawn: only an exact same-task re-issue
// (the orchestrator re-issuing the same work, or a surface-form variant like
// "Settings → Local Servers" vs "Settings Local Servers" that normalizes equal)
// is a legitimate continue candidate.
//
// Dependency-free (like repairContext.ts / resumeContext.ts) so
// `npx tsx src/code/turn/continueSubagent.test.ts` can pin the decision in
// isolation. The only import is the shared title normalizer, which is itself
// dependency-free.

import { normalizeSubagentTaskTitle } from '../lib/subagentNameKey';

/** How recently a sub-agent must have finished to be a continue candidate. A
 *  conversation that finished hours ago is cold — its context is stale and the
 *  orchestrator is more likely starting genuinely new work. */
export const CONTINUE_RECENT_WINDOW_MS = 30 * 60 * 1000; // 30 minutes

/** The token cap on the previous conversation. Under this, continuing is cheap
 *  (the sub-agent's context is small enough to keep and extend); over it, a
 *  fresh spawn is preferred unless the new task is simple. */
export const CONTINUE_TOKEN_CAP = 100_000;

/** A task whose instructions are under this many tokens is "simple" even when
 *  the model did not pass an explicit `complexity: "low"`. */
export const SIMPLE_INSTRUCTIONS_TOKEN_CAP = 500;

/** Rough token estimate: ~4 characters per token. Good enough for a threshold
 *  decision — the cap is an order of magnitude, not a precise count. */
export function estimateTokenCount(text: string): number {
    return Math.ceil(text.length / 4);
}

/** One finished sub-agent the engine offers as a continue candidate. */
export interface ContinueCandidate {
    id: string;
    /** The short task title the orchestrator gave this sub-agent. */
    task: string;
    /** Terminal status — only 'done' sub-agents are continuable. */
    status: string;
    /** Recency signal (the conversation's updatedAt). */
    lastActiveAt: number;
    /** Estimated size of the conversation in tokens. */
    tokenCount: number;
}

export interface ContinueDecision {
    continue: boolean;
    /** The sub-agent id to continue, when `continue` is true. */
    subId?: string;
    /** Human-readable reason, for the engine's announcement. */
    reason?: string;
}

/** True when a sub-agent finished successfully (the only continuable state). A
 *  failed/stopped sub-agent is a retry (resume_of / repair_of), not a continue. */
function isDoneStatus(status: string): boolean {
    return status === 'done';
}

/**
 * The continue decision. Given a new task and the orchestrator's finished
 * sub-agents, decide whether to continue one of them instead of spawning fresh.
 *
 * A sub-agent is continued only when ALL of these hold:
 *   1. it finished successfully (status 'done'),
 *   2. it finished recently (within CONTINUE_RECENT_WINDOW_MS),
 *   3. its task is the SAME identity as the new task (an EXACT normalized-title
 *      match — see normalizeSubagentTaskTitle — NOT a fuzzy similarity match),
 *      and
 *   4. the new task is simple (complexity 'low' or short instructions) OR the
 *      previous conversation is under CONTINUE_TOKEN_CAP tokens.
 *
 * Candidates are considered most-recent-first, so when several finished
 * sub-agents share the same task identity, the freshest one wins.
 */
export function shouldContinueSubagent(opts: {
    newTask: string;
    newInstructions: string;
    complexity?: string | null;
    candidates: ContinueCandidate[];
    now?: number;
}): ContinueDecision {
    const now = opts.now ?? Date.now();
    const isSimple =
        opts.complexity === 'low' ||
        estimateTokenCount(opts.newInstructions) <= SIMPLE_INSTRUCTIONS_TOKEN_CAP;

    const recent = opts.candidates
        .filter((c) => isDoneStatus(c.status))
        .filter((c) => now - c.lastActiveAt <= CONTINUE_RECENT_WINDOW_MS)
        .sort((a, b) => b.lastActiveAt - a.lastActiveAt);

    for (const candidate of recent) {
        // 🔴 EXACT task identity, not fuzzy similarity. Two titles that
        // normalize to the same string are the SAME task (a re-issue, or a
        // surface-form variant like "Settings → Local Servers" vs "Settings
        // Local Servers"). A DIFFERENT normalized title is different work —
        // even when the titles share generic words ("Bump version to 1.18.2"
        // vs the finished "Bump version to 1.18.1") — and must spawn fresh so
        // a finished sub-agent never blocks a new spawn.
        if (normalizeSubagentTaskTitle(opts.newTask) !== normalizeSubagentTaskTitle(candidate.task)) continue;
        if (isSimple || candidate.tokenCount < CONTINUE_TOKEN_CAP) {
            return {
                continue: true,
                subId: candidate.id,
                reason: isSimple
                    ? `the task is the same as “${candidate.task}” and simple`
                    : `the previous conversation “${candidate.task}” is under ${CONTINUE_TOKEN_CAP} tokens`,
            };
        }
    }
    return { continue: false };
}
