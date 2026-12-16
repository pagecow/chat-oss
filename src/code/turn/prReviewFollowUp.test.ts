// Unit tests for offer_follow_up_review — the parallel-review parent's follow-up box.
//
// Run: npx tsx src/code/turn/prReviewFollowUp.test.ts
//
// What they guard: the tool is advertised to a review's PARENT alone, it paints a box
// pre-filled with the LATEST round's reviewers (models AND effort levels), it starts
// nothing, and the field its schema advertises (`focus`) is the field it reads — a
// handler reading an unadvertised field is dead code (memory: v1.28 Launch complexity).
import { handleOfferFollowUpReview } from './prReviewFollowUp';
import { createAsserts, expectOneResult, makeContext } from './testContext';
import { OFFER_FOLLOW_UP_REVIEW_NAME, OFFER_FOLLOW_UP_REVIEW_TOOL, PR_RECORD_FINDINGS_NAME } from '../../lib/prReviewTools';
import { assembleCodeTools } from '../codeAgentTools';
import { MAX_PR_REVIEW_FOCUS_CHARS, type PrReviewBatch, type PrReviewOffer } from '../prReviewBatch';

const { assert, eq, includes, done } = createAsserts();

const round1: PrReviewBatch = {
    url: 'https://github.com/o/r/pull/7',
    label: 'o/r#7',
    startedAt: 100,
    agents: [
        { conversationId: 'a', model: 'model/a', thinkLevel: 'high' },
        { conversationId: 'b', model: 'model/b' },
    ],
};
const round2: PrReviewBatch = {
    url: 'https://github.com/o/r/pull/7',
    label: 'o/r#7',
    startedAt: 200,
    offerMessageId: 'm-offer-1',
    agents: [
        { conversationId: 'c', model: 'model/c', thinkLevel: 'max' },
        { conversationId: 'd', model: 'model/a', thinkLevel: 'low' },
    ],
};

const offerOf = (patches: { prReviewOffer?: PrReviewOffer }[]): PrReviewOffer | undefined =>
    patches.find((patch) => patch.prReviewOffer)?.prReviewOffer;

console.log('the parent of a parallel review');
{
    const { ctx, rec } = makeContext({
        toolName: OFFER_FOLLOW_UP_REVIEW_NAME,
        mode: 'pr-review',
        args: { focus: '  Re-check the retry bug in a.ts and the narrower type in b.ts.  ' },
        conversation: { id: 'parent', mode: 'pr-review', prReviewBatch: round1 },
    });
    const outcome = handleOfferFollowUpReview(ctx, 5_000);
    eq(outcome, 'next', 'the agent keeps its turn to say one line');
    expectOneResult(rec, OFFER_FOLLOW_UP_REVIEW_NAME, eq, 'offer');
    const offer = offerOf(rec.patches);
    assert(Boolean(offer), 'the box is painted on the agent’s message');
    eq(offer?.url, round1.url, 'the box reviews the same pull request');
    eq(offer?.label, 'o/r#7', 'and shows its label');
    eq(
        JSON.stringify(offer?.reviewers),
        JSON.stringify([{ model: 'model/a', thinkLevel: 'high' }, { model: 'model/b' }]),
        'pre-filled with the round’s models AND effort levels (no invented effort for a lane that had none)',
    );
    eq(offer?.focus, 'Re-check the retry bug in a.ts and the narrower type in b.ts.', 'the agent’s focus is kept, trimmed');
    eq(offer?.createdAt, 5_000, 'stamped, so a newer round can supersede it');
    includes(rec.results[0]?.content ?? '', 'Nothing has started', 'the agent is told it started nothing');
    includes(rec.results[0]?.content ?? '', 'model/a (high)', 'and which lineup the user sees');
}

console.log('a follow-up offers the LATEST round, not the first');
{
    const { ctx, rec } = makeContext({
        toolName: OFFER_FOLLOW_UP_REVIEW_NAME,
        mode: 'pr-review',
        args: {},
        conversation: { id: 'parent', mode: 'pr-review', prReviewBatch: round1, prReviewFollowUps: [round2] },
    });
    handleOfferFollowUpReview(ctx, 6_000);
    eq(
        JSON.stringify(offerOf(rec.patches)?.reviewers),
        JSON.stringify([{ model: 'model/c', thinkLevel: 'max' }, { model: 'model/a', thinkLevel: 'low' }]),
        'round 2’s lineup is what the box pre-selects',
    );
    eq(offerOf(rec.patches)?.focus, undefined, 'no focus argument → no focus field');
}

console.log('refusals: a lane, and a chat with no review');
{
    const lane = makeContext({
        toolName: OFFER_FOLLOW_UP_REVIEW_NAME,
        mode: 'pr-review',
        args: { focus: 'x' },
        conversation: { id: 'lane', mode: 'pr-review', prReviewParentId: 'parent' },
    });
    eq(handleOfferFollowUpReview(lane.ctx), 'next', 'a lane is refused, not ended');
    expectOneResult(lane.rec, OFFER_FOLLOW_UP_REVIEW_NAME, eq, 'lane refusal');
    eq(offerOf(lane.rec.patches), undefined, 'a lane paints no box');
    includes(lane.rec.results[0]?.content ?? '', 'Error:', 'and is told why');

    const plain = makeContext({
        toolName: OFFER_FOLLOW_UP_REVIEW_NAME,
        mode: 'pr-review',
        args: {},
        conversation: { id: 'plain', mode: 'pr-review' },
    });
    handleOfferFollowUpReview(plain.ctx);
    eq(offerOf(plain.rec.patches), undefined, 'a PR Review chat without a parallel review paints no box');

    const automatic = makeContext({
        toolName: OFFER_FOLLOW_UP_REVIEW_NAME,
        mode: 'pr-review',
        args: {},
        conversation: {
            id: 'parent',
            mode: 'pr-review',
            prReviewBatch: round1,
            messages: [{ id: 'unified', role: 'assistant', content: 'Working', timestamp: 1, prReviewSynthesisRound: 100 }],
        },
    });
    handleOfferFollowUpReview(automatic.ctx);
    includes(automatic.rec.results[0]?.content ?? '', 'disabled during the automatic unified review', 'the automatic turn cannot offer another round');
    eq(offerOf(automatic.rec.patches), undefined, 'and paints no follow-up box');
}

console.log('focus is bounded and typed');
{
    const long = makeContext({
        toolName: OFFER_FOLLOW_UP_REVIEW_NAME,
        mode: 'pr-review',
        args: { focus: 'y'.repeat(MAX_PR_REVIEW_FOCUS_CHARS + 500) },
        conversation: { id: 'parent', mode: 'pr-review', prReviewBatch: round1 },
    });
    handleOfferFollowUpReview(long.ctx);
    eq(offerOf(long.rec.patches)?.focus?.length, MAX_PR_REVIEW_FOCUS_CHARS, 'an oversized focus is cut to the cap');
    const odd = makeContext({
        toolName: OFFER_FOLLOW_UP_REVIEW_NAME,
        mode: 'pr-review',
        args: { focus: 42 },
        conversation: { id: 'parent', mode: 'pr-review', prReviewBatch: round1 },
    });
    handleOfferFollowUpReview(odd.ctx);
    eq(offerOf(odd.rec.patches)?.focus, undefined, 'a non-string focus is dropped');
}

console.log('the schema advertises what the handler reads');
{
    const properties = (OFFER_FOLLOW_UP_REVIEW_TOOL.function.parameters as { properties?: Record<string, unknown> }).properties ?? {};
    eq(Object.keys(properties).join(','), 'focus', 'the one argument, `focus`, is in the schema');
    eq(OFFER_FOLLOW_UP_REVIEW_TOOL.function.name, OFFER_FOLLOW_UP_REVIEW_NAME, 'one name');
}

console.log('advertised to a review PARENT in PR Review mode only');
{
    const base = {
        readOnly: false,
        kanbanEnabled: true,
        boardAttached: false,
        webSearch: false,
        isCloud: false,
        isOpenRouter: false,
    };
    const names = (opts: Partial<Parameters<typeof assembleCodeTools>[0]>) =>
        assembleCodeTools({ ...base, ...opts }).map((tool) => tool.function.name);
    assert(names({ prReview: true, prReviewParent: true }).includes(OFFER_FOLLOW_UP_REVIEW_NAME), 'the parent gets it');
    assert(names({ prReview: true, prReviewParent: true }).includes(PR_RECORD_FINDINGS_NAME), 'the parent also gets the local finding recorder');
    assert(!names({ prReview: true }).includes(OFFER_FOLLOW_UP_REVIEW_NAME), 'a lane / plain PR Review chat does not');
    assert(!names({ prReview: true }).includes(PR_RECORD_FINDINGS_NAME), 'a lane never gets the canonical recorder');
    assert(!names({ prReviewParent: true }).includes(OFFER_FOLLOW_UP_REVIEW_NAME), 'never outside PR Review mode');
    assert(!names({ prReviewParent: true }).includes(PR_RECORD_FINDINGS_NAME), 'the recorder is never outside PR Review mode either');
    assert(
        !names({ prReview: true, prReviewParent: true, readOnly: true }).includes(OFFER_FOLLOW_UP_REVIEW_NAME) &&
            !names({ prReview: true, prReviewParent: true, readOnly: true }).includes(PR_RECORD_FINDINGS_NAME),
        'read-only dominates, as for every PR Review tool',
    );
    assert(
        !names({ prReview: true, prReviewParent: true, surface: 'chat' }).includes(OFFER_FOLLOW_UP_REVIEW_NAME),
        'never on a non-coding surface',
    );
}

done('prReviewFollowUp');
