import assert from 'node:assert/strict';
import type { ChatMessage } from '../components/ChatPanel';
import type { PrReviewFinding, PrReviewFindingRecord } from '../lib/prReviewFindings';
import type { CodeConversation } from './types';
import type { PrReviewBatch } from './prReviewBatch';
import { completedPrReviewSynthesis, prReviewFollowUpBaseline, prReviewSynthesisInstructions } from './prReviewSynthesis';

let n = 0;
const ok = (condition: unknown, message: string): void => {
    assert.ok(condition, message);
    n += 1;
};
const eq = (actual: unknown, expected: unknown, message: string): void => {
    assert.deepEqual(actual, expected, message);
    n += 1;
};

const finding: PrReviewFinding = {
    key: 'retry-race',
    status: 'open',
    severity: 'blocking',
    path: 'src/retry.ts',
    summary: 'A retry can race the mutation it repeats.',
    evidence: 'Read the retry loop and both callers at the head.',
    reviewers: ['model/a'],
};
const record = (roundStartedAt: number, findings: PrReviewFindingRecord['findings'] = [finding]): PrReviewFindingRecord => ({
    roundStartedAt,
    headSha: 'a'.repeat(40),
    createdAt: roundStartedAt + 1,
    findings,
});
const synthesisMessage = (id: string, roundStartedAt: number, withRecord = true): ChatMessage => ({
    id,
    role: 'assistant',
    content: '## o/r#1\n**Verdict: comment**\n\n### Non-blocking\n- `src/retry.ts:4` — verified.',
    timestamp: roundStartedAt,
    prReviewSynthesisRound: roundStartedAt,
    ...(withRecord ? { prReviewFindings: record(roundStartedAt) } : {}),
});
const round = (startedAt: number, status?: 'pending' | 'running' | 'done' | 'failed'): PrReviewBatch => ({
    url: 'https://github.com/o/r/pull/1',
    label: 'o/r#1',
    startedAt,
    agents: [{ conversationId: `lane-${startedAt}`, model: 'model/a' }],
    ...(status ? { synthesis: { status, attempts: status === 'pending' ? 0 : 1, updatedAt: startedAt + 2 } } : {}),
});
const parent = (rounds: PrReviewBatch[], messages: ChatMessage[]): CodeConversation => ({
    id: 'parent',
    title: 'Review o/r#1',
    projectRoot: null,
    mode: 'pr-review',
    prReviewBatch: rounds[0],
    prReviewFollowUps: rounds.slice(1),
    messages,
    createdAt: 1,
    updatedAt: 2,
});

const prompt = prReviewSynthesisInstructions(round(100), 1);
ok(prompt.includes('round_started_at 100'), 'the prompt names the exact round identity');
ok(prompt.includes('CANDIDATES') && prompt.includes('Merge candidates'), 'lane reports are candidates to merge, not consensus');
ok(prompt.includes('Independently verify every surviving candidate'), 'the parent must check the evidence itself');
ok(prompt.includes('pr_record_findings exactly once'), 'the structured record is mandatory');
ok(prompt.includes('Do not stage comments') && prompt.includes('do not call pr_post_review'), 'the automatic turn cannot post');
ok(prompt.includes('do not call offer_follow_up_review'), 'it cannot start more work either');
ok(completedPrReviewSynthesis([synthesisMessage('one', 100)], 100), 'a report plus its record completes the round');
ok(!completedPrReviewSynthesis([synthesisMessage('one', 100, false)], 100), 'prose without the canonical record is incomplete');
ok(
    !completedPrReviewSynthesis([synthesisMessage('one', 100), synthesisMessage('two', 100, false)], 100),
    'an older successful attempt cannot complete a newer retry',
);
ok(
    !completedPrReviewSynthesis([synthesisMessage('one', 100), { ...synthesisMessage('two', 100, false), turnLive: {} } as never], 100),
    'an in-flight retry never inherits the previous record',
);
ok(
    !completedPrReviewSynthesis([
        synthesisMessage('one', 100),
        { ...synthesisMessage('two', 100), content: '' },
    ], 100),
    'an empty newer retry cannot inherit the previous complete record',
);
ok(
    !completedPrReviewSynthesis([{ ...synthesisMessage('one', 100), turnLive: {} } as never], 100),
    'a live/interrupted marker is not finished',
);

const first = parent([round(100, 'done')], [synthesisMessage('one', 100)]);
eq(prReviewFollowUpBaseline(first)?.headSha, record(100).headSha, 'a done round is the next baseline');
const restarted = parent([round(100, 'pending')], [synthesisMessage('one', 100)]);
eq(prReviewFollowUpBaseline(restarted), undefined, 'a reset round cannot reuse its stale record');
const earlier = { ...record(50), headSha: 'b'.repeat(40) };
const later = record(100);
const twoRounds = parent(
    [round(50, 'done'), round(100, 'failed')],
    [
        { ...synthesisMessage('one', 50), prReviewFindings: earlier },
        { ...synthesisMessage('two', 100), prReviewFindings: later },
    ],
);
eq(prReviewFollowUpBaseline(twoRounds)?.headSha, earlier.headSha, 'a failed newer round falls back to the last good baseline');
const clear = parent([round(100, 'done')], [synthesisMessage('clear', 100, false)]);
clear.messages[0].prReviewFindings = record(100, []);
eq(prReviewFollowUpBaseline(clear), { headSha: record(100).headSha, findings: [] }, 'a verified clear result is carried forward, not forgotten');

console.log(`prReviewSynthesis: ${n} assertions passed.`);
