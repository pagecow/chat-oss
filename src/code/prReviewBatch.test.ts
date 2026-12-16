import assert from 'node:assert/strict';
import type { CodeConversation } from './types';
import {
    MAX_PR_REVIEW_EARLIER_REPORT_CHARS,
    MAX_PR_REVIEW_FOCUS_CHARS,
    MAX_PR_REVIEW_MODELS,
    MAX_PR_REVIEW_REPORT_CHARS,
    PR_REVIEW_LAST_UNIFIED_EFFORT_KEY,
    buildPrReviewFollowUpContext,
    canRestartPrReviewAgent,
    latestPrReviewRound,
    normalizePrReviewSynthesisDefaults,
    offerSlotMessage,
    orphanedFollowUpRounds,
    ownsPrReview,
    prReviewAgentStatus,
    prReviewLaneIds,
    prReviewLaneInstructions,
    prReviewBatchRunStatus,
    prReviewFollowUpBlocked,
    prReviewOfferState,
    prReviewParentRunStatus,
    prReviewRoundOf,
    prReviewRounds,
    prReviewSynthesisFromDefaults,
    prReviewSynthesisReadiness,
    readLastPrReviewUnifiedEffort,
    readLastPrReviewUnifiedModel,
    rememberPrReviewUnifiedEffort,
    rememberPrReviewUnifiedModel,
    validatePrReviewSetup,
    withPrReviewRoundSynthesis,
    withStartedPrReviewBatch,
    type PrReviewBatch,
} from './prReviewBatch';
import { newPrReviewSynthesis } from '../lib/prReviewFindings';

let n = 0;
const ok = (condition: unknown, message: string): void => {
    assert.ok(condition, message);
    n += 1;
};
const eq = <T,>(actual: T, expected: T, message: string): void => {
    assert.deepEqual(actual, expected, message);
    n += 1;
};

const valid = validatePrReviewSetup('https://github.com/pagecow/chat-oss/pull/123', ['one', 'two', 'three']);
ok(valid.ok, 'a PR URL and three distinct models are accepted');
if (valid.ok) {
    eq(valid.label, 'pagecow/chat-oss#123', 'the parsed PR label is stable');
    eq(valid.models, ['one', 'two', 'three'], 'model order is preserved');
}
eq(MAX_PR_REVIEW_MODELS, 3, 'the product cap is three parallel reviewers');
ok(!validatePrReviewSetup('', ['one']).ok, 'an empty URL is refused');
ok(!validatePrReviewSetup('not a PR', ['one']).ok, 'free text is not accepted as a PR');
ok(!validatePrReviewSetup('https://github.com/o/r/pull/1', []).ok, 'at least one model is required');
ok(!validatePrReviewSetup('https://github.com/o/r/pull/1', ['a', 'b', 'c', 'd']).ok, 'a fourth model is refused');
ok(!validatePrReviewSetup('https://github.com/o/r/pull/1', ['a', '']).ok, 'an empty reviewer row is refused');
ok(!validatePrReviewSetup('https://github.com/o/r/pull/1', ['a', 'a']).ok, 'duplicate reviewers are refused');

const child = (id: string, model: string, content: string): CodeConversation => ({
    id,
    title: `Review ${id}`,
    projectRoot: null,
    mode: 'pr-review',
    model,
    prReviewParentId: 'parent',
    messages: [
        { id: `${id}-user`, role: 'user', content: 'Review the PR', timestamp: 1 },
        { id: `${id}-assistant`, role: 'assistant', model, content, timestamp: 2 },
    ],
    createdAt: 1,
    updatedAt: 2,
});
const batch = {
    url: 'https://github.com/o/r/pull/1',
    label: 'o/r#1',
    startedAt: 1,
    agents: [
        { conversationId: 'a', model: 'model/a' },
        { conversationId: 'b', model: 'model/b' },
    ],
};
const context = buildPrReviewFollowUpContext(batch, [
    child('a', 'model/a', '### Blocking\n- `a.ts:4` loses the retry.'),
    child('b', 'model/b', '### Non-blocking\n- `b.ts:8` needs a narrower type.'),
]);
ok(context.includes('model/a') && context.includes('loses the retry'), 'the first reviewer findings reach the parent context');
ok(context.includes('model/b') && context.includes('narrower type'), 'the second reviewer findings reach the parent context');
ok(context.includes('never invent a consensus'), 'the parent is told not to invent consensus');
ok(context.includes('never hand the user the disagreement'), 'and to settle a disagreement against the code itself — the user does not read the code (v1.36.0)');
ok(!context.includes('Review the PR\n### Reviewer'), 'the initial child prompt is not serialized as a report');

const long = buildPrReviewFollowUpContext(
    { ...batch, agents: [batch.agents[0]] },
    [child('a', 'model/a', `start${'x'.repeat(MAX_PR_REVIEW_REPORT_CHARS + 100)}end`)],
);
ok(long.includes('[Earlier output truncated.]') && long.endsWith('end'), 'an oversized report is bounded from the end, preserving its findings');

const idle = child('a', 'model/a', 'Done');
eq(prReviewAgentStatus(idle, 'running'), 'running', 'live status wins');
eq(prReviewAgentStatus(idle, 'awaiting'), 'awaiting', 'approval pauses are visible');
eq(prReviewAgentStatus(idle, undefined), 'finished', 'a persisted report is finished when its run has settled');
// 🔴 v1.34.1: a lane whose conversation was DELETED (a model called end_conversation) said
// "Starting this reviewer…" forever. A missing lane is its own state, never "queued".
eq(prReviewAgentStatus(undefined, undefined), 'missing', 'a deleted child is MISSING — not finished, and not about to start');
eq(prReviewAgentStatus({ ...idle, messages: [] }, undefined), 'queued', 'a loaded child with no message yet is queued');
eq(
    prReviewAgentStatus({ ...idle, messages: [], messagesLoaded: false, messageCount: 4 }, undefined),
    'loading',
    'an unopened stub with saved messages is LOADING — a finished lane on its way, not a lane that never ran',
);
eq(
    prReviewAgentStatus({ ...idle, messages: [], messagesLoaded: false, messageCount: 0 }, undefined),
    'queued',
    'a stub whose row says 0 messages never ran',
);
eq(
    prReviewAgentStatus({ ...idle, messages: [], messagesLoaded: false }, undefined),
    'loading',
    '🔴 a stub with an UNKNOWN count is loading — never "queued" (queued offers Start, and Start replaces the lane)',
);
eq(prReviewAgentStatus({ ...idle, messages: [], messagesLoaded: false, messageCount: 4 }, 'running'), 'running', 'a live run still wins over the stub state');
ok(canRestartPrReviewAgent('missing') && canRestartPrReviewAgent('queued'), 'a deleted lane and a never-started lane may run again');
for (const status of ['running', 'awaiting', 'finished', 'loading'] as const) {
    ok(!canRestartPrReviewAgent(status), `a ${status} lane is never replaced by "Run again" (its transcript is the user's)`);
}
const brief = prReviewLaneInstructions('https://github.com/o/r/pull/9');
ok(brief.startsWith('Review this GitHub pull request: https://github.com/o/r/pull/9'), 'the lane brief names the PR first');
ok(brief.includes('pr_open') && brief.includes('Do not post anything'), 'the lane brief keeps the workflow + the no-post rule');
const priorFindings = {
    headSha: 'a'.repeat(40),
    findings: [{
        key: 'retry-race',
        status: 'open' as const,
        severity: 'blocking' as const,
        path: 'src/retry.ts',
        line: 8,
        summary: 'The retry can repeat a stale request.',
        evidence: 'Read the retry loop and its callers.',
        reviewers: ['model/a'],
    }],
};
const followUpBrief = prReviewLaneInstructions('https://github.com/o/r/pull/9', 'Check the fix', priorFindings);
ok(followUpBrief.includes('retry-race') && followUpBrief.includes('fixed, partial, regressed'), 'a follow-up lane receives the canonical baseline and resolution vocabulary');
ok(followUpBrief.includes('Check the fix'), 'and still receives the user’s focus');

const synthRound = { ...batch, synthesis: newPrReviewSynthesis(1) };
eq(prReviewSynthesisReadiness(synthRound, [child('a', 'model/a', 'A report'), child('b', 'model/b', 'B report')], {}), 'ready', 'settled reports are ready for the final review');
eq(prReviewSynthesisReadiness(synthRound, [child('a', 'model/a', 'A report'), child('b', 'model/b', 'B report')], { a: 'running' }), 'wait', 'a live lane blocks synthesis');
const threeWay = {
    ...synthRound,
    agents: [...synthRound.agents, { conversationId: 'c', model: 'model/c' }],
};
eq(
    prReviewSynthesisReadiness(threeWay, [child('a', 'model/a', 'A report'), child('b', 'model/b', 'B report'), child('c', 'model/c', 'C report')], { b: 'running', c: 'running' }),
    'wait',
    'the first finished reviewer never starts synthesis while the second and third are still running',
);
eq(prReviewSynthesisReadiness(synthRound, [{ ...child('a', 'model/a', 'Partial'), messages: [{ id: 'a-user', role: 'user', content: 'Review', timestamp: 1 }, { id: 'a-assistant', role: 'assistant', content: '_Stopped._', timestamp: 2 }] }, child('b', 'model/b', 'B report')], {}), 'wait', 'a stopped lane blocks synthesis until it is continued');
eq(prReviewSynthesisReadiness(synthRound, [child('a', 'model/a', 'A report'), { ...child('b', 'model/b', 'Partial'), messages: [{ id: 'b-user', role: 'user', content: 'Review', timestamp: 1 }, { id: 'b-assistant', role: 'assistant', content: '_Stopped._ ChatOSS reloaded this window while this sub-agent was working, so its turn was cut off before it finished.', timestamp: 2 }] }], {}), 'wait', 'an interrupted lane blocks synthesis');
eq(prReviewSynthesisReadiness(synthRound, [child('a', 'model/a', 'A report')], {}), 'wait', 'a missing lane blocks synthesis instead of unifying a partial set');
eq(prReviewSynthesisReadiness(synthRound, [], {}), 'wait', 'missing lanes are never treated as finished');
eq(prReviewSynthesisReadiness(synthRound, [child('a', 'model/a', ''), child('b', 'model/b', 'B report')], {}), 'empty', 'finished lanes with no report fail cleanly instead of calling a model');
const patched = withPrReviewRoundSynthesis(
    { ...child('parent', 'model/parent', ''), prReviewParentId: undefined, prReviewBatch: synthRound, prReviewFollowUps: [{ ...batch, startedAt: 2, synthesis: newPrReviewSynthesis(2) }] },
    1,
    { status: 'done', attempts: 1, updatedAt: 3 },
);
eq(patched.prReviewBatch?.synthesis?.status, 'done', 'the selected round is patched');
eq(patched.prReviewFollowUps?.[0].synthesis?.status, 'pending', 'another round is untouched');
eq(prReviewBatchRunStatus(batch, { a: 'running', b: 'awaiting' }), 'awaiting', 'a pending approval outranks sibling streaming');
eq(prReviewBatchRunStatus(batch, { a: 'running' }), 'running', 'any live reviewer makes the parent active');
eq(prReviewBatchRunStatus(batch, {}), null, 'a settled batch is idle');
eq(prReviewBatchRunStatus(undefined, { a: 'running' }), null, 'an unrelated run is not attributed to a plain chat');

// ── v1.36.0: per-reviewer effort ────────────────────────────────────────────
const withEffort = validatePrReviewSetup('https://github.com/o/r/pull/1', [
    { model: 'one', thinkLevel: 'max' },
    { model: ' two ' },
    { model: 'three', thinkLevel: 'extreme' as never },
]);
ok(withEffort.ok, 'reviewer rows with effort are accepted');
if (withEffort.ok) {
    eq(
        withEffort.reviewers,
        [{ model: 'one', thinkLevel: 'max' }, { model: 'two' }, { model: 'three' }],
        'each row keeps its own effort; a blank effort stays absent; an unknown level is dropped, not passed to a model',
    );
    eq(withEffort.models, ['one', 'two', 'three'], 'models are still reported in order');
}
ok(!validatePrReviewSetup('https://github.com/o/r/pull/1', [{ model: 'a', thinkLevel: 'low' }, { model: 'a', thinkLevel: 'max' }]).ok, 'the same model twice is refused even at different efforts');
ok(!validatePrReviewSetup('https://github.com/o/r/pull/1', [{ model: ' ', thinkLevel: 'low' }]).ok, 'an effort without a model is still a blank row');

// ── v1.36.0: follow-up rounds ───────────────────────────────────────────────
const focused = prReviewLaneInstructions('https://github.com/o/r/pull/9', '  Re-check the retry in a.ts.  ');
ok(focused.startsWith(brief), 'a follow-up lane gets the same brief first');
ok(focused.endsWith('What to concentrate on this time:\nRe-check the retry in a.ts.'), 'then the round’s focus, trimmed');
eq(prReviewLaneInstructions('https://github.com/o/r/pull/9', '   '), brief, 'a blank focus changes nothing');
ok(
    prReviewLaneInstructions('u', 'z'.repeat(MAX_PR_REVIEW_FOCUS_CHARS + 50)).endsWith('z'.repeat(MAX_PR_REVIEW_FOCUS_CHARS)) &&
        !prReviewLaneInstructions('u', 'z'.repeat(MAX_PR_REVIEW_FOCUS_CHARS + 50)).includes('z'.repeat(MAX_PR_REVIEW_FOCUS_CHARS + 1)),
    'a focus is capped, so a runaway one cannot flood every lane',
);

const r1: PrReviewBatch = { ...batch, agents: [{ conversationId: 'a', model: 'model/a', thinkLevel: 'high' }, batch.agents[1]] };
const r2: PrReviewBatch = { ...batch, startedAt: 50, offerMessageId: 'offer-1', focus: 'the retry', agents: [{ conversationId: 'c', model: 'model/c', thinkLevel: 'max' }] };
const r3: PrReviewBatch = { ...batch, startedAt: 90, offerMessageId: 'offer-2', agents: [{ conversationId: 'e', model: 'model/e' }] };
const parent = { prReviewBatch: r1, prReviewFollowUps: [r2, r3] };
eq(prReviewRounds(parent).length, 3, 'rounds = the first batch plus every follow-up, in order');
eq(prReviewRounds({}), [], 'a plain chat has no rounds');
eq(prReviewRounds({ prReviewFollowUps: [r2] }), [], 'follow-ups without a first round are not a review');
eq(latestPrReviewRound(parent), r3, 'the latest round is the last follow-up');
eq(latestPrReviewRound({ prReviewBatch: r1 }), r1, 'with no follow-up, the first round is the latest');
eq(prReviewLaneIds(parent), ['a', 'b', 'c', 'e'], '🔴 every lane of every round — what deleting the parent must take with it');
eq(prReviewRoundOf(parent, 'c'), r2, 'a lane finds its own round');
eq(prReviewRoundOf(parent, 'zz'), undefined, 'a stranger finds none');
ok(ownsPrReview({ prReviewBatch: r1 }) && !ownsPrReview({ prReviewBatch: r1, prReviewParentId: 'p' }) && !ownsPrReview({}), 'only a review parent owns a review (never a lane)');
// 🔴 v1.36.4: the input/composer model is the user's own choice and stays disconnected
// from the reviewers' models — starting a review used to stamp reviewer 1's model onto
// the parent and visibly switch the input model.
const chatWithModel: CodeConversation = {
    id: 'parent',
    title: 'New chat',
    projectRoot: null,
    model: 'deepseek-chat',
    messages: [],
    createdAt: 1,
    updatedAt: 1,
};
const startedParent = withStartedPrReviewBatch(chatWithModel, r1);
eq(startedParent.model, 'deepseek-chat', 'starting a review keeps the input model the user chose');
eq(startedParent.title, 'Review o/r#1', 'the parent is named for its pull request');
ok(startedParent.mode === 'pr-review' && startedParent.prReviewBatch === r1, 'PR Review mode and the first round are attached to the parent');
const noModelParent = withStartedPrReviewBatch({ ...chatWithModel, model: undefined }, r1);
ok(!('model' in noModelParent) || noModelParent.model === undefined, 'a parent with no saved model stays model-less (it inherits the input model, never reviewer 1\'s)');
ok(noModelParent.model !== 'model/a' && startedParent.model !== 'model/a', 'no reviewer model leaks onto the parent');
eq(prReviewParentRunStatus(parent, { c: 'running' }), 'running', 'a follow-up round’s live lane lights the parent row');
eq(prReviewParentRunStatus(parent, { e: 'awaiting', a: 'running' }), 'awaiting', 'awaiting still outranks running, across rounds');
eq(prReviewParentRunStatus(parent, {}), null, 'all rounds settled → idle');
eq(prReviewParentRunStatus({}, { a: 'running' }), null, 'a plain chat mirrors nothing');

eq(prReviewOfferState(parent, 'offer-1', { createdAt: 40 }).state, 'started', 'a box that started a round is started');
const started = prReviewOfferState(parent, 'offer-2', { createdAt: 80 });
ok(started.state === 'started' && started.roundNumber === 3 && started.round === r3, 'and knows which round it started');
eq(prReviewOfferState(parent, 'offer-old', { createdAt: 60 }).state, 'superseded', 'a box offered BEFORE the latest round started is out of date');
eq(prReviewOfferState(parent, 'offer-new', { createdAt: 95 }).state, 'open', 'a box offered after the latest round is open');
eq(prReviewOfferState({ prReviewBatch: r1 }, 'offer-x', { createdAt: 2 }).state, 'open', 'the first follow-up box is open');

// A started round stands under the turn that offered it. When no turn shows it — an edit-and-resend or a regenerate
// removed the offering message — the round's lanes live on, so the pane must still show it (after the last message).
const offerMsg = (id: string) => ({ id, prReviewOffer: { label: 'o/r#1', url: 'u', reviewers: [], createdAt: 1 } });
const ask = (id: string) => ({ id });
eq(orphanedFollowUpRounds(parent, [[ask('u1'), offerMsg('offer-1')], [ask('u2'), { id: 'x' }, offerMsg('offer-2')]]), [], 'both offers still shown by their turns: nothing to rescue');
eq(
    orphanedFollowUpRounds(parent, [[ask('u1')], [ask('u2'), offerMsg('offer-2')]]),
    [{ round: r2, roundNumber: 2 }],
    'round 2’s offer was cut from the history: round 2 is rescued, numbered as before',
);
eq(orphanedFollowUpRounds(parent, [[ask('u1'), { id: 'offer-1' }], [ask('u2'), offerMsg('offer-2')]]).map((o) => o.roundNumber), [2], 'a message that no longer carries the offer counts as gone');
eq(
    orphanedFollowUpRounds(parent, [[ask('u1'), offerMsg('offer-0'), offerMsg('offer-1')], [ask('u2'), offerMsg('offer-2')]]).map((o) => o.roundNumber),
    [2],
    'one rule with the pane: only a turn’s FIRST offer shows a slot, so a round started from a later one in the same turn is rescued, not lost',
);
eq(offerSlotMessage([ask('u1'), offerMsg('a'), offerMsg('b')])?.id, 'a', 'the slot message is the turn’s first offer');
eq(offerSlotMessage([ask('u1'), { id: 'x' }]), undefined, 'a turn with no offer has no slot');
eq(orphanedFollowUpRounds(parent, []).map((o) => o.roundNumber), [2, 3], 'history cut to nothing: every follow-up round is rescued, in order');
eq(orphanedFollowUpRounds({ prReviewBatch: r1, prReviewFollowUps: [{ ...r2, offerMessageId: undefined }] }, []).length, 1, 'a round with no offer message at all is shown too');
eq(orphanedFollowUpRounds({ prReviewBatch: r1 }, []), [], 'a review with no follow-up rounds has nothing to rescue');
eq(orphanedFollowUpRounds({}, []), [], 'and a plain chat has none');

const conversations = [
    child('a', 'model/a', `A1 ${'a'.repeat(MAX_PR_REVIEW_EARLIER_REPORT_CHARS + 10)} END-A`),
    child('b', 'model/b', 'B1 report'),
    child('c', 'model/c', 'C2 report: the retry is fixed.'),
    child('e', 'model/e', 'E3 report: all clear.'),
];
const multi = buildPrReviewFollowUpContext(r3, conversations, [r1, r2]);
ok(multi.endsWith('E3 report: all clear.'), 'the LATEST round comes last');
ok(multi.indexOf('## Round 1') < multi.indexOf('## Round 2') && multi.indexOf('## Round 2') < multi.indexOf('## Round 3 (latest)'), 'rounds are in order, the latest marked');
ok(multi.includes('What this round was asked to concentrate on: the retry'), 'a round’s focus is in its heading');
ok(multi.includes('### Reviewer 1: model/a (effort: high)'), 'a reviewer’s effort is named');
ok(multi.includes('[Earlier output truncated.]') && multi.includes('END-A'), 'an EARLIER round’s long report is cut from the start, keeping its end');
ok(multi.includes('offer_follow_up_review'), 'the parent is told how to offer another round');
const many = buildPrReviewFollowUpContext(r3, conversations, [r1, r2, r1, r2]);
ok(many.includes('(Rounds 1–2 are not repeated here') && many.includes('## Round 3') && !many.includes('## Round 1\n'), 'only the two rounds before the latest bring their reports');
const single = buildPrReviewFollowUpContext(batch, conversations);
ok(!single.includes('## Round'), 'a single-round review reads as before: no round headings');

// ── v1.39.0: the final reviewer's effort + Settings → PR Review defaults ─────
eq(normalizePrReviewSynthesisDefaults(null), null, 'no stored final-review default is "not set"');
eq(normalizePrReviewSynthesisDefaults(undefined), null, 'an absent value is "not set"');
eq(normalizePrReviewSynthesisDefaults(['model/x', 'max']), null, 'an array is never a final-review default');
eq(
    normalizePrReviewSynthesisDefaults({ model: '  model/x  ', thinkLevel: 'high' }),
    { model: 'model/x', thinkLevel: 'high' },
    'a stored final-review default keeps its trimmed model and real effort',
);
eq(normalizePrReviewSynthesisDefaults({ model: '', thinkLevel: null }), null, 'an all-blank default IS "not set" (the setup follows the last choice)');
eq(normalizePrReviewSynthesisDefaults({ model: '', thinkLevel: 'low' }), { model: '', thinkLevel: 'low' }, 'an effort alone is a set default (chat’s model)');
eq(normalizePrReviewSynthesisDefaults({ model: 'model/x', thinkLevel: 'extreme' }), { model: 'model/x', thinkLevel: null }, 'an unknown effort is dropped, never passed to a model');
eq(normalizePrReviewSynthesisDefaults({ model: 42, thinkLevel: 'max' }), { model: '', thinkLevel: 'max' }, 'a non-string model is ignored');

const anyModel = () => true;
eq(
    prReviewSynthesisFromDefaults({ model: 'model/final', thinkLevel: 'max' }, { model: 'model/last', thinkLevel: 'low' }, 'chat-model', anyModel),
    { model: 'model/final', thinkLevel: 'max' },
    'a set final-review default wins over the last choice — model and effort',
);
eq(
    prReviewSynthesisFromDefaults({ model: '', thinkLevel: 'high' }, { model: 'model/last', thinkLevel: 'low' }, 'chat-model', anyModel),
    { model: 'chat-model', thinkLevel: 'high' },
    'a blank default model means the chat’s model, not the last choice',
);
eq(
    prReviewSynthesisFromDefaults({ model: 'model/final', thinkLevel: null }, { model: 'model/last', thinkLevel: 'low' }, 'chat-model', anyModel),
    { model: 'model/final' },
    'a blank default effort means the default effort (Agents), never the last choice’s effort',
);
eq(
    prReviewSynthesisFromDefaults({ model: 'deleted-model', thinkLevel: 'high' }, undefined, 'chat-model', (name) => name !== 'deleted-model'),
    { model: 'chat-model', thinkLevel: 'high' },
    'a default model that is no longer available falls back to the chat’s model (the effort still holds)',
);
eq(
    prReviewSynthesisFromDefaults(null, { model: 'model/last', thinkLevel: 'low' }, 'chat-model', anyModel),
    { model: 'model/last', thinkLevel: 'low' },
    'with nothing set, the last final-review choice is offered — model and effort',
);
eq(
    prReviewSynthesisFromDefaults(null, { model: 'deleted-model', thinkLevel: 'low' }, 'chat-model', (name) => name !== 'deleted-model'),
    { model: 'chat-model', thinkLevel: 'low' },
    'a remembered model that is gone falls back to the chat’s model',
);
eq(
    prReviewSynthesisFromDefaults(null, undefined, 'chat-model', anyModel),
    { model: 'chat-model' },
    'no defaults and nothing remembered: the chat’s model, default effort',
);

{
    const store = new Map<string, string>();
    const previous = (globalThis as unknown as { localStorage?: unknown }).localStorage;
    (globalThis as unknown as { localStorage: unknown }).localStorage = {
        getItem: (key: string) => store.get(key) ?? null,
        setItem: (key: string, value: string) => void store.set(key, value),
        removeItem: (key: string) => void store.delete(key),
    };
    try {
        rememberPrReviewUnifiedModel('  model/final  ');
        rememberPrReviewUnifiedEffort('high');
        eq(readLastPrReviewUnifiedModel(), 'model/final', 'the final-review model is remembered, trimmed');
        eq(readLastPrReviewUnifiedEffort(), 'high', 'and the effort the user chose');
        rememberPrReviewUnifiedEffort(undefined);
        eq(store.has(PR_REVIEW_LAST_UNIFIED_EFFORT_KEY), false, 'leaving the effort at default forgets the old chosen effort (settings apply next time)');
        eq(readLastPrReviewUnifiedEffort(), undefined, 'so the next setup reads no chosen effort');
        store.set(PR_REVIEW_LAST_UNIFIED_EFFORT_KEY, 'extreme');
        eq(readLastPrReviewUnifiedEffort(), undefined, 'a hand-edited unknown stored effort is ignored');
    } finally {
        if (previous === undefined) delete (globalThis as unknown as { localStorage?: unknown }).localStorage;
        else (globalThis as unknown as { localStorage: unknown }).localStorage = previous;
    }
}

// ── the follow-up box's blocked note: the final review runs ON the parent (v1.39.1 bug fix) ──
{
    const lane = (id: string) => ({ conversationId: id, model: 'm' });
    const roundOf = (startedAt: number, status: string, agents = [lane('lane-1')]) => ({
        url: 'https://github.com/o/r/pull/1',
        label: 'o/r#1',
        agents,
        startedAt,
        synthesis: { status, attempts: status === 'pending' ? 0 : 1, updatedAt: startedAt },
    });
    const parentOf = (rounds: ReturnType<typeof roundOf>[]) =>
        ({ id: 'parent-1', prReviewBatch: rounds[0], prReviewFollowUps: rounds.slice(1) }) as never;
    const FINAL = 'Wait for the final review to finish, or retry it if it was interrupted.';
    const REPLY = 'Waiting for the reply to finish…';
    // 🔴 The reported bug: the automatic final review runs as a turn on the PARENT, so the
    // parent's run status is 'running' for its whole duration. The old parent-first ladder
    // said REPLY for the whole final review — long after the user's reply had ended.
    eq(
        prReviewFollowUpBlocked(parentOf([roundOf(1, 'running')]), { 'parent-1': 'running' }),
        FINAL,
        'a running final review says to wait for the final review — never for a reply that already ended',
    );
    eq(
        prReviewFollowUpBlocked(parentOf([roundOf(1, 'running')]), {}),
        FINAL,
        'the running final review is reported even before the parent run status lands',
    );
    eq(
        prReviewFollowUpBlocked(parentOf([roundOf(1, 'pending')]), { 'parent-1': 'running' }),
        REPLY,
        'a chat reply still streaming while the final review is pending says to wait for the reply',
    );
    eq(
        prReviewFollowUpBlocked(parentOf([roundOf(1, 'pending')]), {}),
        FINAL,
        'an idle parent with the final review pending says to wait for the final review',
    );
    eq(
        prReviewFollowUpBlocked(parentOf([roundOf(1, 'done')]), { 'lane-1': 'running' }),
        'A reviewer is still working or waiting for you. Start this once it’s done, or stop it.',
        'a live lane keeps the box blocked with the reviewer message',
    );
    eq(
        prReviewFollowUpBlocked(parentOf([roundOf(1, 'done')]), { 'parent-1': 'running' }),
        REPLY,
        'a live parent chat turn says to wait for the reply',
    );
    const awaitingMsg = prReviewFollowUpBlocked(parentOf([roundOf(1, 'done')]), { 'parent-1': 'awaiting' });
    eq(
        awaitingMsg,
        'The agent is waiting for your answer — answer it, then start this.',
        'an awaiting parent says the agent waits for the user’s answer',
    );
    ok(!/reply to finish/i.test(awaitingMsg ?? ''), 'a paused question / approval card is never described as a reply in progress');
    eq(prReviewFollowUpBlocked(parentOf([roundOf(1, 'done')]), {}), null, 'a settled review leaves the box startable');
    eq(
        prReviewFollowUpBlocked(parentOf([roundOf(1, 'failed')]), {}),
        null,
        'a failed final review leaves the box startable (the workspace offers Retry there)',
    );
    eq(
        prReviewFollowUpBlocked(parentOf([roundOf(1, 'done'), roundOf(2, 'running', [lane('lane-2')])]), { 'parent-1': 'running' }),
        FINAL,
        'a follow-up round’s running final review says to wait for the final review',
    );
    eq(prReviewFollowUpBlocked(null, {}), null, 'no conversation → no block');
}

console.log(`prReviewBatch: ${n} assertions passed.`);
