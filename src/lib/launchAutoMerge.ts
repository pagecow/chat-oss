// "Should the engine merge this terminal agent's work right now?" — as a pure
// function, so the decision can be unit-tested instead of only being observable
// by running a real coding CLI against the user's own paid models.
//
// 🔴 WHY THIS IS PURE AND WHY THAT MATTERS HERE. Every other way of checking this
// costs money: the trigger is a real CLI finishing a real turn, so a manual test
// is a spawned agent burning cloud tokens, and the failure being guarded against
// (a merge that fires when it should not) is exactly the kind you cannot reproduce
// on demand. The runtime owns the bookkeeping and the git calls; this owns the
// decision.
//
// The rule, and the reason for each clause, is in shouldAutoMerge below.

import type { TerminalAgentStatus } from './launchTools';

export interface AutoMergeInput {
    /** The status the agent has just moved TO. */
    status: TerminalAgentStatus;
    /** The status it was on before this transition (null on the first sample). */
    previousStatus: TerminalAgentStatus | null;
    /** Its git branch, or null when it runs in the main checkout. */
    branch: string | null;
    /** Its worktree folder, or null once that has been removed. */
    worktreePath: string | null;
    /** True while an auto-merge for this agent is already in flight. */
    autoMergeRunning: boolean;
    /** True once the app has handed the agent its task. An agent that never
     *  received one cannot have produced work to merge. */
    taskSubmitted: boolean;
    /**
     * False once this agent has been auto-merged and nothing new has been sent
     * to it since.
     *
     * 🔴 THE TRANSITION GUARD IS NOT ENOUGH ON ITS OWN. Keying on
     * `previousStatus !== 'idle'` stops a *stationary* idle card re-merging every
     * tick, but a status that OSCILLATES re-enters idle over and over — and it
     * does oscillate, because the quiet clock switches sources: a repaint arrives
     * and the screen read is suddenly stale, so the byte clock takes over and the
     * agent reads `working` again until the debounced read catches up. The user
     * watched "Auto-merged into main when it finished." reappear again and again
     * under two terminals, which is that loop, once per cycle: a `git merge` of a
     * branch already merged, every time. Re-arming on a SEND is the honest rule —
     * an agent gets more work exactly one way, by being sent it.
     */
    armed: boolean;
}

/**
 * The engine merges an agent's work when, and only when, ALL of these hold:
 *
 *  1. It has just moved INTO `idle`. That is the CLI's own "my turn is complete"
 *     signal and the completion event the whole mode is built on. 🔴 Keyed on the
 *     TRANSITION, not on the status: a card that simply sits idle would otherwise
 *     re-merge on every 400ms tick of the status ticker.
 *  2. It has a branch AND a worktree. An agent running in the main checkout has
 *     no branch of its own to merge, and one whose worktree is already gone has
 *     nothing new in it.
 *  3. No auto-merge is already running for it. Two `git merge` runs in one
 *     checkout race, and git serializes nothing itself — the loser just fails.
 *  4. Its task was actually submitted. `idle` cannot be reached before submission
 *     (the status machine returns `starting` for that case), but the guard is
 *     cheap and the failure it prevents is the worst one available: committing and
 *     merging a worktree on behalf of an agent that never did anything.
 *
 * Deliberately NOT part of the rule: whether the work is any GOOD, and whether
 * the agent produced any changes at all. Quality is the orchestrator's job, via
 * the conflict report and one test run over the merged batch — putting a model
 * round-trip in front of every merge is the cost this whole design removes. And
 * an agent with no changes is a harmless no-op: `git commit` reports nothing to
 * commit, `git merge` is a no-op on an up-to-date branch.
 */
export const shouldAutoMerge = (input: AutoMergeInput): boolean => {
    if (input.status !== 'idle') return false;
    if (input.previousStatus === 'idle') return false;
    if (!input.branch || !input.worktreePath) return false;
    if (input.autoMergeRunning) return false;
    if (!input.taskSubmitted) return false;
    if (!input.armed) return false;
    return true;
};
