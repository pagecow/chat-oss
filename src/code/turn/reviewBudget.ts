// PR Review's investigation budget — the engine's backstop for a prompt a cheap model does not follow.
//
// 🔴 WHY THE ENGINE COUNTS. The prompt tells the reviewer to read each changed file once, follow each
// contract ONE hop out, then STOP and brief. The first live run of the mode (deepseek-v4.1-flash, a
// 15-file Go PR) made 100+ tool calls — 3M prompt tokens — read other projects' source, went looking for
// a toolchain and never wrote a briefing. With a budget in the prompt it still made 44 calls (27 of them
// lookups beyond the diff) and was going when the probe's round cap ended it: a model that is not
// counting does not stop on its own. A turn that ends without the briefing is a failed review, and the
// user is left watching a spinner — so the engine counts, the way it already does for a stuck loop
// (turn/repeatedToolTracker.ts) and for an orchestrator that never delegates (turn/orchestratorGuard.ts):
//
//   LOOKUP_NUDGE_AT   a system notice — you are at N lookups, wrap up
//   LOOKUP_BRIEF_AT   a firmer one — the budget is spent, write the briefing NOW
//   LOOKUP_STOP_AT    the turn ends with a note, so a model that ignores both cannot spend without
//                     bound; "brief me" resumes with the whole transcript in hand
//
// Only LOOKUPS count. Reading the diff (`pr_open`, `pr_diff`) is the job and is bounded by the PR's own
// size — a 40-file PR legitimately takes 40 reads — and staging/posting is the END of a review, not
// investigation. Everything else (`pr_read_file`, `pr_checks`, `pr_checkout`, `run_command`, `search`,
// `read_file`, …) is a lookup, per TURN: "re-review it" or "brief me" starts a fresh count.
//
// The thresholds are the single source for the numbers the prompt quotes (prReviewPrompt.ts imports
// them), so the prompt and the engine cannot drift apart.
//
// Pure: no I/O, loads in a bare `npx tsx` process.

export const REVIEW_LOOKUP_NUDGE_AT = 20;
export const REVIEW_LOOKUP_BRIEF_AT = 30;
export const REVIEW_LOOKUP_STOP_AT = 45;

/** Calls that are NOT investigation: reading the diff, the review's own end, and the question tools. */
const NOT_A_LOOKUP: ReadonlySet<string> = new Set([
    'pr_open',
    'pr_diff',
    'pr_stage_comment',
    'pr_unstage_comment',
    'pr_post_review',
    'ask_question',
    'update_plan',
    'end_conversation',
    'request_agent_mode',
]);

/** How many of these tool calls are lookups beyond the diff. */
export const countReviewLookups = (toolNames: readonly string[]): number =>
    toolNames.reduce((n, name) => n + (NOT_A_LOOKUP.has(name) ? 0 : 1), 0);

export const reviewNudgeNotice = (lookups: number): string =>
    `[chatoss] Review budget: ${lookups} lookups beyond the diff so far. Start wrapping up — finish only the check you are in the middle of, then brief the user. Anything you could not settle is left out (or, only if the PR's author alone can answer it and it matters, it is a question for them); do not open new lines of inquiry.`;

export const reviewBriefNotice = (lookups: number): string =>
    `[chatoss] Review budget SPENT: ${lookups} lookups beyond the diff. Do not call another investigation tool. Write the briefing now, in the format you were given, from what you have — the call and the findings worst-first with file:line. Leave out what you could not verify: no "Not verified" list and no questions for the user. The review ends at ${REVIEW_LOOKUP_STOP_AT} lookups whether or not a briefing exists.`;

export const reviewStopNote = (lookups: number): string =>
    `Stopped the review after ${lookups} lookups beyond the diff without a briefing. Reply "brief me" and I will write up what I have, or tell me which part to go deeper on.`;

/** The chats whose review the budget cut off WITHOUT a briefing. The turn that follows ("brief me") loads no PR of
 *  its own, so without this it would be the one report that is never format-checked — the report that matters most.
 *  One entry per chat; the first real turn after the stop consumes it, so a stale entry can never mark a much later
 *  turn. In-memory, like the PR session it belongs to (a restart means re-opening the PR anyway). */
export class BriefingOwed {
    private readonly owing = new Set<string>();

    /** The budget ended this chat's review without a briefing. */
    owe(conversationId: string): void {
        this.owing.add(conversationId);
    }

    /** Does the turn that is starting owe the briefing? Consumes the entry. */
    take(conversationId: string): boolean {
        return this.owing.delete(conversationId);
    }
}

export interface ReviewBudgetVerdict {
    /** A system message for the model, to push AFTER the batch's tool results. */
    notice?: string;
    /** Set when the turn must end: the transcript note to show. */
    stop?: string;
}

/** One per PR Review turn. `record` the tool names of each finished batch. */
export class ReviewBudget {
    private used = 0;
    private nudged = false;
    private briefed = false;

    /** Lookups counted so far this turn. */
    get lookups(): number {
        return this.used;
    }

    record(toolNames: readonly string[]): ReviewBudgetVerdict {
        this.used += countReviewLookups(toolNames);
        if (this.used >= REVIEW_LOOKUP_STOP_AT) return { stop: reviewStopNote(this.used) };
        // A batch that jumps over both thresholds gets only the firmer notice, once.
        if (this.used >= REVIEW_LOOKUP_BRIEF_AT && !this.briefed) {
            this.briefed = true;
            this.nudged = true;
            return { notice: reviewBriefNotice(this.used) };
        }
        if (this.used >= REVIEW_LOOKUP_NUDGE_AT && !this.nudged) {
            this.nudged = true;
            return { notice: reviewNudgeNotice(this.used) };
        }
        return {};
    }
}
