// 🎼 The sub-agent spawn preamble — the few lines of guidance prepended to EVERY
// sub-agent's instructions so the agent always sees them.
//
// This used to be a heavy "🔴 MANDATORY — READ THIS FIRST" block that assumed
// the worst of the agent: it declared every task unfinished, forbade judging
// whether work already existed, banned git inspection as a completion signal,
// and insisted the ONLY acceptable outcome was a fresh edit. That framing was a
// band-aid over process gaps that have since been fixed at the engine level:
// the stuck-loop detector stops + surfaces (rather than self-restarts), the
// engine no longer auto-respawns failed/stopped sub-agents (the orchestrator's
// check_subagent decision is the only respawn trigger), the merge result — not
// pre-merge probing — decides whether a finished sub-agent's work landed, and a
// new orchestrator message never restarts a running sub-agent. The heavy block
// outlived its purpose and actively worked against natural completion: it
// turned every instruction into a trap where a sub-agent that found its task
// genuinely satisfied had no sanctioned way to say so, so it either
// manufactured an edit or looped re-reading files.
//
// What remains is the one invariant that actually matters and cannot be
// enforced anywhere else: a sub-agent runs unattended in the background, so its
// ONLY channel for delivering the task is its own tool calls. A sub-agent that
// merely writes "done" without changing anything has delivered nothing — the
// self-verification pass can only confront the agent with recorded changes, it
// cannot make the changes. So every sub-agent is asked, as plain guidance, to
// deliver the task by making the edits itself, to treat the code as the final
// word (pre-existing worktree state is not its to judge or fix), and to report
// honestly when the work is truly complete. A task the agent verifies is
// already satisfied may finish with a clear explanation instead of edits — the
// engine checks its changes, the orchestrator reviews the result, and both
// handle the outcome.
//
// The full directive lives in this dependency-free module (like stuckLoop.ts)
// so `npx tsx src/code/turn/subagentDirective.test.ts` can pin down both the
// text and the invariants it must never regress to.

export const SUBAGENT_DIRECTIVE = `Working notes for your task:

Your task is below. Read files to work out HOW to make the change — not to
re-open the decision of WHETHER it is needed. Treat the code as the final word
about its own state: if a fix genuinely is already present, say so clearly with
what you verified (file + line) and finish; otherwise make the edits yourself
with edit_file / write_file. Completing the task means the described behavior
actually works in the code you leave behind — leave the file in that final
state. Do not restart yourself or re-run your whole task from the beginning;
one continuous pass is what is expected, and git history/inspection is never a
substitute for your own edits. When you are done, stop and report — do not keep
re-reading files once the work is in place. If you have searched or read the
same thing 3+ times without finding what you need, STOP and report what you are
looking for (the exact symbol/name you expected) instead of looping — a stuck
loop wastes the user's cloud quota and gets your run stopped.

Proof of completion — three cases:
- LOGIC changes (behavior, algorithms, data flow, bug fixes): add a NEW test
  file scoped to your feature (never edit shared test files), run it, and make
  it exercise the real behavior, not just the happy path.
- SIMPLE text/UI changes (copy, labels, links, styling, small JSX tweaks): NO
  test required — state "No test required — text/UI-only change" in your final
  report so the review knows it was deliberately skipped, not forgotten.
- Non-code tasks (docs, config, prompts): say "no test applicable" in your
  final report.
The test (when required) is the evidence the orchestrator reviews to judge
whether the task is truly complete.

Merging is not your job: when you are done, just stop and report. Do NOT call
merge_worktree or run git merge yourself — the engine merges your worktree into
the parent branch automatically once you finish.

Your task:

`;

/** The old heavy-handed framing this replaced. The directive must never regress
 *  to scary, absolute, or contradiction-prone language. */
const BANNED_DIRECTIVE_PHRASES = [
    'MANDATORY',
    '🔴',
    'READ THIS FIRST',
    'You were spawned',
    'NOT done',
    'assume the task',
    'off track',
];

/**
 * The old preamble declared every task unfinished and demanded a fresh edit no
 * matter what, which is exactly what sent a sub-agent that found its work
 * genuinely done round the respawn loop (it was told it MUST edit, so it did).
 * A regression to that framing is a real bug: it forbids the honest "already
 * satisfied" finish that the new guidance explicitly sanctions.
 */
export function isHeavyHandedDirective(text: string): boolean {
    return BANNED_DIRECTIVE_PHRASES.some((phrase) => text.toUpperCase().includes(phrase.toUpperCase()));
}

/** The essential invariants the minimal guidance must preserve, as natural
 *  guidance rather than a scary block. */
export const DIRECTIVE_INVARIANTS = {
    /** Deliver by editing — a background sub-agent's only channel for the task. */
    mustEditItself: ['make the edits yourself', 'edit_file / write_file'],
    /** One pass — never self-restart or re-run the whole task. */
    neverRestartItself: ['Do not restart yourself'],
    /** Honest completion is allowed — never "you MUST edit regardless". */
    mayReportAlreadySatisfied: ['if a fix genuinely is already present', 'say so clearly'],
    /** Stop when done — no inspection loops. */
    stopWhenDone: ['stop and report', 'do not keep re-reading files'],
} as const;

/**
 * Every invariant must be present in the directive that actually ships. Used by
 * the unit test so a future rewrite cannot silently drop one of the four
 * guarantees (each of which maps to a historical sub-agent failure mode).
 */
export function directivePreservesInvariants(text: string): boolean {
    return Object.values(DIRECTIVE_INVARIANTS).every((phrases) =>
        phrases.some((phrase) => text.includes(phrase)),
    );
}
