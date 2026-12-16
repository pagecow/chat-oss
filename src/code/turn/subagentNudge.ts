// 🎼 The sub-agent TIME-BOX NUDGE — the engine's one-shot "you have been
// running too long" message, extracted as a pure, dependency-free helper so
// the decision is unit-testable (npx tsx src/code/turn/subagentNudge.test.ts)
// instead of living buried inside the live effect in useChat.ts.
//
// THE INCIDENT THIS LOCKS IN A FIX FOR (2026-09-10): a sub-agent spent a very
// long time in a grep/sed test-debugging loop — dozens of iterations chasing
// one failing assertion — while the user waited. The orchestrator eventually
// nudged it manually ("time-box this now"), and it converged immediately. The
// engine should send that nudge itself: a sub-agent that has been running for
// over SUBAGENT_NUDGE_AFTER_MS gets ONE engine-sent time-box message (the same
// primitive message_subagent uses) telling it to converge and wrap up. One
// nudge per sub-agent per session — the engine records who was already nudged.
//
// Keep this module dependency-free (same rationale as spawnGuard.ts /
// resumeSettle.ts) so the test runs under npx tsx with no desktop bridge.

/** A sub-agent running longer than this gets the engine's time-box nudge. */
export const SUBAGENT_NUDGE_AFTER_MS = 20 * 60 * 1000;

/** The nudge text — the same instruction that converged the incident. */
export const SUBAGENT_TIMEBOX_NUDGE = [
    '⏰ Engine time-box nudge: you have been running for over 20 minutes. Time-box now: if a test assertion keeps fighting you, simplify it to assert the observable behavior at the right level, make sure the implementation itself is correct, run the test plus the typecheck, and finish with your final report. Do not keep iterating — make a decision and wrap up.',
].join('\n');

/** The fields the nudge decision reads off a registry entry. */
export interface NudgeCandidate {
    id: string;
    status: string;
    startedAt: number;
}

/**
 * Should the engine nudge this sub-agent right now? True only for a sub-agent
 * that is still running, has been running for at least SUBAGENT_NUDGE_AFTER_MS,
 * and has not been nudged yet this session.
 */
export function shouldNudgeSubagent(
    entry: NudgeCandidate,
    nudged: ReadonlySet<string>,
    now: number,
): boolean {
    if (entry.status !== 'running') return false;
    if (nudged.has(entry.id)) return false;
    return now - entry.startedAt >= SUBAGENT_NUDGE_AFTER_MS;
}
