// Run: npx tsx src/code/turn/reviewBudget.test.ts
//
// 🔴 PR REVIEW'S LOOKUP BUDGET — the engine counting for a model that does not.
//
// The first live run of PR Review mode (deepseek-v4.1-flash on a 15-file Go PR) made 100+ tool calls,
// read other projects' source, went looking for a toolchain, and never wrote a briefing. With a budget
// in the PROMPT it still made 44 calls — 27 of them lookups beyond the diff — and was going when the
// probe's round cap ended it. These pin the backstop: a notice, a firmer notice, then the turn ends;
// and the exemptions that keep a 40-file PR (40 diff reads) from tripping it.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
    BriefingOwed,
    REVIEW_LOOKUP_BRIEF_AT,
    REVIEW_LOOKUP_NUDGE_AT,
    REVIEW_LOOKUP_STOP_AT,
    ReviewBudget,
    countReviewLookups,
    reviewBriefNotice,
    reviewNudgeNotice,
    reviewStopNote,
} from './reviewBudget';

let pass = 0;
const eq = (actual: unknown, expected: unknown, msg: string): void => {
    assert.equal(actual, expected, msg);
    pass += 1;
};
const ok = (cond: unknown, msg: string): void => {
    assert.ok(cond, msg);
    pass += 1;
};

const times = (name: string, n: number): string[] => Array.from({ length: n }, () => name);

// ── what counts ──────────────────────────────────────────────────────────────

eq(countReviewLookups(['pr_read_file', 'pr_checks', 'pr_checkout', 'run_command', 'search', 'read_file']), 6, 'every investigation tool is a lookup');
eq(countReviewLookups(['search_files', 'find_files', 'repo_outline', 'list_dir', 'file_info']), 5, 'the structural search tools are lookups');
eq(countReviewLookups(['some_future_tool']), 1, 'an unknown tool counts — new tools are lookups until proven otherwise');

// Reading the diff is the job: a 40-file PR legitimately takes 40 reads.
eq(countReviewLookups(['pr_open', ...times('pr_diff', 40)]), 0, 'the dossier and the diff reads are free');
eq(countReviewLookups(['pr_stage_comment', 'pr_unstage_comment', 'pr_post_review']), 0, 'staging and posting end a review, they are not investigation');
eq(countReviewLookups(['ask_question', 'update_plan', 'end_conversation', 'request_agent_mode']), 0, 'the question tools are free');
eq(countReviewLookups([]), 0, 'an empty batch costs nothing');
// control: the exemption list is not "everything" — the same count over lookups is not zero
ok(countReviewLookups(times('pr_read_file', 40)) === 40, 'control: 40 lookups are 40');

// ── thresholds are ordered, and the prompt quotes them ──────────────────────

ok(REVIEW_LOOKUP_NUDGE_AT < REVIEW_LOOKUP_BRIEF_AT && REVIEW_LOOKUP_BRIEF_AT < REVIEW_LOOKUP_STOP_AT, 'nudge < brief < stop');

// ── the walk: a quiet start, one notice, one firmer notice, then the stop ────

{
    const budget = new ReviewBudget();
    // A normal review: the diff, then a handful of lookups.
    ok(!budget.record(['pr_open']).notice, 'the dossier alone says nothing');
    for (let i = 0; i < 12; i += 1) ok(!budget.record(['pr_diff', 'pr_read_file']).notice, `lookup ${i + 1} is inside the budget`);
    eq(budget.lookups, 12, '12 lookups so far');

    // Cross the first threshold one call at a time.
    let nudges = 0;
    let firstNudgeAt = -1;
    while (budget.lookups < REVIEW_LOOKUP_BRIEF_AT - 1) {
        const v = budget.record(['search']);
        if (v.notice) {
            nudges += 1;
            if (firstNudgeAt < 0) firstNudgeAt = budget.lookups;
            ok(!v.stop, 'a notice never ends the turn');
        }
    }
    eq(nudges, 1, 'the soft notice is sent exactly once');
    eq(firstNudgeAt, REVIEW_LOOKUP_NUDGE_AT, 'and exactly when the budget hits the nudge threshold');

    const brief = budget.record(['search']);
    eq(budget.lookups, REVIEW_LOOKUP_BRIEF_AT, 'at the brief threshold');
    ok(brief.notice?.includes('SPENT'), 'the firm notice says the budget is spent');
    ok(brief.notice?.includes('Write the briefing now'), 'and tells the model what to do');
    ok(brief.notice?.includes('Leave out what you could not verify') && brief.notice?.includes('no questions for the user'), 'and that the unverifiable is left out — never handed to the user as a list or a question (v1.36.0)');
    ok(!brief.notice?.includes('Not verified:'), 'with no "Not verified" line any more');
    ok(!brief.stop, 'still no stop');

    // Between brief and stop: silence — no repeated nagging.
    let noise = 0;
    while (budget.lookups < REVIEW_LOOKUP_STOP_AT - 1) {
        const v = budget.record(['search']);
        if (v.notice || v.stop) noise += 1;
    }
    eq(noise, 0, 'no repeat notices between the firm notice and the stop');

    const stop = budget.record(['run_command']);
    eq(budget.lookups, REVIEW_LOOKUP_STOP_AT, 'at the stop threshold');
    ok(stop.stop, 'the turn ends');
    ok(stop.stop?.includes('brief me'), 'the note says how to resume');
    ok(!stop.notice, 'a stop carries no model notice (the turn is over)');
    ok(budget.record(['search']).stop, 'and it stays stopped if anything keeps calling');
}

// ── a batch that jumps over the thresholds ───────────────────────────────────

{
    const budget = new ReviewBudget();
    const v = budget.record(times('pr_read_file', REVIEW_LOOKUP_BRIEF_AT + 2));
    ok(v.notice?.includes('SPENT'), 'a batch that clears both thresholds gets only the firm notice');
    ok(!budget.record(['search']).notice, 'and the soft notice is not sent afterwards');
}
{
    const budget = new ReviewBudget();
    const v = budget.record(times('pr_read_file', REVIEW_LOOKUP_STOP_AT + 5));
    ok(v.stop && !v.notice, 'a batch that clears the stop ends the turn outright');
}

// ── a big PR does not trip it on diff reads alone ────────────────────────────

{
    const budget = new ReviewBudget();
    budget.record(['pr_open']);
    for (let i = 0; i < 80; i += 1) {
        const v = budget.record(['pr_diff']);
        ok(!v.notice && !v.stop, `diff read ${i + 1} of a huge PR is free`);
    }
    eq(budget.lookups, 0, 'still zero lookups after 80 diff reads');
}

// ── the posting phase is not investigation ───────────────────────────────────

{
    const budget = new ReviewBudget();
    budget.record(times('pr_read_file', REVIEW_LOOKUP_NUDGE_AT - 1));
    for (let i = 0; i < 10; i += 1) budget.record(['pr_stage_comment']);
    const v = budget.record(['pr_post_review']);
    ok(!v.notice && !v.stop, 'staging ten comments and posting does not spend the budget');
}

// ── a stopped review still owes its briefing ─────────────────────────────────
// The "brief me" turn that follows a budget stop loads no PR of its own; this is what marks it as a review turn.
{
    const owed = new BriefingOwed();
    eq(owed.take('chat-a'), false, 'nothing is owed until a review has been stopped');
    owed.owe('chat-a');
    eq(owed.take('chat-b'), false, 'and it is owed by THAT chat only');
    eq(owed.take('chat-a'), true, 'the next turn of the stopped chat owes the briefing');
    eq(owed.take('chat-a'), false, 'once — the turn after that is an ordinary turn (a stale entry never marks a later one)');
    owed.owe('chat-a');
    owed.owe('chat-a');
    eq(owed.take('chat-a'), true, 'stopped twice before anyone briefed is still ONE debt');
    eq(owed.take('chat-a'), false, '…paid once');
    owed.owe('chat-a');
    owed.owe('chat-b');
    eq(owed.take('chat-b'), true, 'two chats owe independently');
    eq(owed.take('chat-a'), true, '…each its own');
}

// ── the messages ─────────────────────────────────────────────────────────────

ok(reviewNudgeNotice(21).includes('21'), 'the notice names the count');
ok(reviewNudgeNotice(21).startsWith('[chatoss]'), 'and is marked as the engine speaking');
ok(reviewBriefNotice(31).includes(String(REVIEW_LOOKUP_STOP_AT)), 'the firm notice names where the review ends');
ok(reviewStopNote(45).includes('45'), 'the stop note names the count');

// ── wiring (source pins; the loop is inside a hook and cannot run in a bare process) ─────

const engine = readFileSync(fileURLToPath(new URL('../useChat.ts', import.meta.url)), 'utf8');
const prompt = readFileSync(fileURLToPath(new URL('../prReviewPrompt.ts', import.meta.url)), 'utf8');

ok(/const reviewBudget = isPrReviewMode\(run\.mode\) \? new ReviewBudget\(\) : null;/.test(engine), 'the engine builds a budget only for PR Review turns');
const recordAt = engine.indexOf('reviewBudget.record(');
const breakAt = engine.indexOf('if (endTurn) break;', recordAt);
const noticesAt = engine.lastIndexOf('for (const notice of editBreakMessages)', recordAt);
ok(recordAt > 0 && noticesAt > 0 && noticesAt < recordAt && recordAt < breakAt, 'the budget is charged after the batch\'s results are paired and before the turn can end');
ok(/if \(budget\.notice\) messages\.push\(\{ role: 'system', content: budget\.notice \}\);/.test(engine), 'the notice reaches the model as a system message');
ok(/if \(budget\.stop\) \{\s*note\(`_\$\{budget\.stop\}_`\);\s*briefingOwedRef\.current\.owe\(conversationId\);\s*endTurn = true;/.test(engine), 'the stop is shown to the user, the chat is marked as owing its briefing, and the turn ends');
ok(/const briefingOwedRef = useRef\(new BriefingOwed\(\)\);/.test(engine), 'the debt lives in a ref (the turn loop is memoized — it reads refs, never state)');
ok(/if \(!run\.hiddenWake && briefingOwedRef\.current\.take\(conversationId\) && isPrReviewMode\(run\.mode\)\) reviewedPrThisTurn = true;/.test(engine), 'the next real turn counts as a review turn, so ITS report is format-checked (a hidden wake never eats the debt; any mode consumes it)');
{
    const takeAt = engine.indexOf('briefingOwedRef.current.take(conversationId)');
    ok(takeAt > 0 && takeAt < engine.indexOf('lintBriefing(roundContent)'), 'the debt is read before the check that needs it');
    ok(takeAt > engine.indexOf('let reviewedPrThisTurn = false;'), 'and after the flag it sets is declared');
}
// control: the pins above can fail — the same shape is found for the existing edit-break notices
ok(/for \(const notice of editBreakMessages\) \{\s*messages\.push\(\{ role: 'system', content: notice \}\);/.test(engine), 'control: the sibling notice loop matches the same kind of pattern');

ok(/import \{ REVIEW_LOOKUP_NUDGE_AT, REVIEW_LOOKUP_STOP_AT \} from '\.\/turn\/reviewBudget';/.test(prompt), 'the prompt imports the engine\'s numbers');
ok(/' \+ REVIEW_LOOKUP_NUDGE_AT \+ '/.test(prompt) && /' \+ REVIEW_LOOKUP_STOP_AT \+ '/.test(prompt), 'and quotes both, so the prompt cannot drift from the engine');
ok(!/15–30 tool calls|past 40/.test(prompt), 'the old hand-written numbers are gone');

console.log(`reviewBudget — ${pass} assertions passed`);
