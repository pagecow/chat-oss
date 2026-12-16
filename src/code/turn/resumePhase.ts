// 🎼 The Orchestrate AUTO-RESUME PROGRESS PHASES — pure label/decision helpers.
//
// THE UX BUG THIS MODULE EXISTS FOR (user report, Kanban card 10):
//
//   "When all the orchestrator sub agents are finished in Orchestrate mode, it
//    takes what seems like 5 minutes for the report to go to the orchestrator,
//    so the user may think it is broken."
//
// It is NOT a bug — it is real work happening INVISIBLY. The auto-resume effect
// in useChat.ts decides 'resume' and IMMEDIATELY clears the
// "Waiting for N sub-agents…" indicator, and only THEN does minutes of async
// work inside the same IIFE:
//
//   1. a pre-merge stuck-git-index recovery pass on the parent branch,
//   2. a `checkSubagent` probe per sub-agent (~3 git commands each),
//   3. the SERIALIZED worktree merges (~6-8 git spawns per sub-agent),
//   4. the post-merge verification gate — `npm test` / `npx tsc --noEmit`,
//      capped at VERIFY_GATE_TIMEOUT_MS each, PLUS a wait on the shared
//      verify-slot queue (acquireVerifySlot) that can itself take minutes,
//   5. the resume turn's own LLM round(s) before any text streams.
//
// For a 3-agent batch that is ~2.5-5 minutes during which the transcript showed
// only the generic "Working…" — which is exactly what "it looks broken" means.
//
// 🔴 WHY A SEPARATE STATE, NOT `waitingForSubagents`. There is a dedicated
// effect in useChat.ts (the one commented "the AUTHORITATIVE source of the
// 'Waiting for N…' indicator") that DERIVES waitingForSubagents from
// runStatusById + the orchestratorSubagents registry, and CLEARS it whenever no
// pending orchestrator has a running sub-agent. By the time the merges run,
// `pendingSubagentsRef.current[orchId]` is `[]`, so that effect clobbers
// anything stored in waitingForSubagents on the very next render. Storing a
// phase label there therefore CANNOT work. The engine keeps a separate
// `resumePhase` state owned exclusively by the resume IIFE, and `pickWorkingLabel`
// below is the single rule that guarantees the two never both paint a label.
//
// Keep this module dependency-free (same rationale as resumeSettle.ts /
// spawnGuard.ts / pendingSubagents.ts) so its test runs under `npx tsx` with no
// React and no desktop bridge.

/**
 * The phases the resume IIFE walks through, in the order it walks them.
 *
 *  • `recovering`    — the pre-merge stuck-git-index recovery on the parent branch.
 *  • `checking`      — the per-sub-agent `checkSubagent` git probes.
 *  • `merging`       — the serialized worktree merges (the long, git-heavy phase).
 *  • `verify-queued` — a verify command was chosen but the shared verify slot is busy.
 *  • `verifying`     — the post-merge verification command is actually running.
 *  • `synthesizing`  — the results were handed to the orchestrator; its LLM round is live.
 */
export type ResumePhaseName =
    | 'recovering'
    | 'checking'
    | 'merging'
    | 'verify-queued'
    | 'verifying'
    | 'synthesizing';

/** The engine's `resumePhase` state shape (also the render input). */
export interface ResumePhase {
    /** Which orchestrator this phase belongs to — the indicator only paints in
     *  THAT conversation's transcript (same rule as waitingForSubagents). */
    orchestratorId: string;
    phase: ResumePhaseName;
    /**
     * Progress counter, rendered as `(done/total)`. Read as "item `done` of
     * `total`": for `checking` it counts COMPLETED probes (they run in
     * parallel, so completions are the only meaningful order); for `merging` it
     * is the 1-based index of the sub-agent being merged right now. Both read
     * naturally as "N of M" and both end at `total`.
     */
    done?: number;
    total?: number;
    /** Extra detail for the label — the verify COMMAND for the verify phases,
     *  so the long phase names what it is waiting on ("npm test"). */
    detail?: string;
}

/** The phases in the order the resume IIFE runs them. */
export const RESUME_PHASE_ORDER: readonly ResumePhaseName[] = [
    'recovering',
    'checking',
    'merging',
    'verify-queued',
    'verifying',
    'synthesizing',
];

/** Position of a phase in the resume sequence (-1 for an unknown phase). */
export const resumePhaseIndex = (phase: ResumePhaseName): number => RESUME_PHASE_ORDER.indexOf(phase);

/**
 * `(done/total)` suffix, or '' when there is nothing worth showing.
 *
 * Suppressed for a single-sub-agent batch — "(1/1)" is noise, not progress —
 * and `done` is clamped into [0, total] so a mis-set counter can never render
 * "(4/3)" or a negative.
 */
export const resumeProgressSuffix = (done?: number, total?: number): string => {
    if (typeof done !== 'number' || typeof total !== 'number') return '';
    if (!Number.isFinite(done) || !Number.isFinite(total)) return '';
    if (total <= 1) return '';
    const clamped = Math.min(Math.max(Math.round(done), 0), Math.round(total));
    return ` (${clamped}/${Math.round(total)})`;
};

/**
 * The user-facing label for a resume phase — what the WorkingIndicator paints
 * instead of the generic "Working…".
 *
 * The copy rules, all deliberate:
 *  • Say what is HAPPENING, not what subsystem is running.
 *  • The verify phases NAME THE COMMAND (`npm test`), because that is the
 *    single longest phase and "why is this taking so long" is answered by
 *    knowing the project's own test suite is running.
 *  • `synthesizing` explicitly says the sub-agents are DONE, so the user reads
 *    the remaining wait as the orchestrator's review, not as a stall.
 *  • Every label stays UNDER ~45 characters. The WorkingIndicator row is
 *    `label … elapsed | tools | tokens` on ONE line in a pane that is often only
 *    ~500px wide; a longer label wraps and pushes the live metrics onto a second
 *    line. (`.code-working` also has `flex-wrap` so an unavoidable overflow
 *    degrades cleanly instead of squeezing the text.)
 */
export const resumePhaseLabel = (phase: ResumePhase): string => {
    const progress = resumeProgressSuffix(phase.done, phase.total);
    const detail = phase.detail?.trim();
    switch (phase.phase) {
        case 'recovering':
            return 'Preparing the parent branch for the merge…';
        case 'checking':
            return `Checking sub-agent results${progress}…`;
        case 'merging':
            return `Merging sub-agent work${progress}…`;
        case 'verify-queued':
            return detail ? `Merge verification queued (${detail})…` : 'Merge verification queued…';
        case 'verifying':
            return detail ? `Verifying the merge (${detail})…` : 'Verifying the merge…';
        case 'synthesizing':
            return 'Sub-agents finished — reviewing their work…';
        default:
            // Exhaustive today; a future phase falls back to the generic label
            // rather than rendering `undefined…`.
            return 'Working…';
    }
};

/**
 * THE ONE-INDICATOR RULE. `resumePhase` and `waitingForSubagents` are sequential
 * phases of the SAME wait, so exactly one label may ever paint.
 *
 * Precedence: `waitingForSubagents` WINS. It means the orchestrator is parked on
 * sub-agents that are running RIGHT NOW, which strictly supersedes any
 * resume-phase label. That single rule also handles the re-park case for free:
 * when a resume turn spawns repair sub-agents and parks again, the fresh
 * "Waiting for 2 sub-agents…" beats the lingering "…reviewing their work…".
 *
 * Both sources are scoped to their own orchestrator, so a label only paints in
 * that conversation's transcript — a second orchestrator waiting in another chat
 * never leaks its label into this one.
 *
 * Returns null when neither applies; the caller then falls back to its own label
 * (Plan mode's "Planning…", else the generic "Working…").
 */
export const pickWorkingLabel = (input: {
    activeConversationId: string | null;
    waitingForSubagents: { orchestratorId: string; label: string } | null;
    resumePhase: ResumePhase | null;
}): string | null => {
    const active = input.activeConversationId;
    if (!active) return null;
    const waiting = input.waitingForSubagents;
    if (waiting && waiting.orchestratorId === active) return waiting.label;
    const phase = input.resumePhase;
    if (phase && phase.orchestratorId === active) return resumePhaseLabel(phase);
    return null;
};

/**
 * POST-MERGE VERIFICATION GATE — should it run at all?
 *
 * The gate exists because per-worktree green does not imply merged-green (two
 * sub-agents can each pass alone and break together). But when NOTHING landed on
 * the parent branch in this batch — every sub-agent failed, or every merge was a
 * verifiably empty branch — the parent branch is byte-identical to what it was
 * before the batch, so there is nothing new to verify and the gate is pure dead
 * time: up to VERIFY_GATE_TIMEOUT_MS of `npm test` PLUS an unbounded wait on the
 * shared verify slot. Skipping it there removes the single longest phase from the
 * "nothing to merge" case.
 *
 * 🔴 Conservative by construction: `anyWorkLanded` is set by the caller from the
 * MERGE's own authoritative `git diff base...branch` count, and an UNKNOWN count
 * (the merge ran but its diff could not be read) counts as landed. A false
 * "landed" only costs time; a false "skipped" would hide a broken merge from the
 * orchestrator, so the unknown case always errs toward running the gate.
 */
export const planVerifyGate = (input: {
    projectRoot: string | null;
    anyWorkLanded: boolean;
}): { run: boolean; report: string } => {
    if (!input.projectRoot) {
        return { run: false, report: 'Post-merge verification: skipped — no project root.' };
    }
    if (!input.anyWorkLanded) {
        return {
            run: false,
            report:
                'Post-merge verification: skipped — no sub-agent work landed on the parent branch in this batch, ' +
                'so the branch is unchanged and there is nothing new to verify.',
        };
    }
    return { run: true, report: '' };
};

/**
 * Did a merge result land work on the parent branch? Used to accumulate
 * `anyWorkLanded` for planVerifyGate above.
 *
 *  • `handoff` (conflicts) → YES. There was something to conflict over, and a
 *    Merge agent is resolving it into the parent branch.
 *  • an UNDEFINED count → YES. The merge ran but its diff could not be read;
 *    assume it landed (see the conservatism note on planVerifyGate).
 *  • a count of 0 → NO. The branch verifiably contributed nothing — the same
 *    authoritative count the engine already trusts to report "merged cleanly but
 *    contributed 0 files".
 */
export const mergeLandedWork = (result: { mergedFileCount?: number; handoff?: boolean }): boolean => {
    if (result.handoff) return true;
    if (typeof result.mergedFileCount !== 'number') return true;
    return result.mergedFileCount > 0;
};
