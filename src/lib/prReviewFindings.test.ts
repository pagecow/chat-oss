import assert from 'node:assert/strict';
import {
    formatPrReviewPriorFindings,
    latestPrReviewFindingSnapshot,
    newPrReviewSynthesis,
    type PrReviewFinding,
    type PrReviewFindingRecord,
} from './prReviewFindings';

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
    key: 'stale-auth-retry',
    status: 'open',
    severity: 'blocking',
    path: 'src/auth.ts',
    line: 42,
    summary: 'A retry reuses the stale token and repeats the failed request.',
    evidence: 'Read requestWithRetry and its two callers at the head; neither refreshes auth before retrying.',
    reviewers: ['model/a', 'model/b'],
};
const record: PrReviewFindingRecord = {
    roundStartedAt: 100,
    headSha: 'a'.repeat(40),
    createdAt: 110,
    findings: [finding],
};

eq(newPrReviewSynthesis(100), { status: 'pending', attempts: 0, updatedAt: 100 }, 'a new round opts into one pending synthesis');
eq(latestPrReviewFindingSnapshot([]), undefined, 'no record means no baseline');
eq(latestPrReviewFindingSnapshot([{ role: 'user' }, { role: 'assistant', prReviewFindings: record }]), {
    headSha: record.headSha,
    findings: [finding],
}, 'the canonical record becomes a snapshot without its bookkeeping fields');
const newer = { ...record, roundStartedAt: 200, findings: [{ ...finding, status: 'fixed' as const }] };
eq(
    latestPrReviewFindingSnapshot([
        { role: 'assistant', prReviewFindings: record },
        { role: 'assistant', prReviewFindings: newer },
    ])?.findings[0].status,
    'fixed',
    'the newest record wins',
);
const snapshot = latestPrReviewFindingSnapshot([{ role: 'assistant', prReviewFindings: record }])!;
snapshot.findings[0].reviewers.push('model/c');
eq(record.findings[0].reviewers, ['model/a', 'model/b'], 'a snapshot cannot mutate the persisted record');
const context = formatPrReviewPriorFindings(snapshot);
ok(context.includes(record.headSha), 'the baseline names its reviewed head');
ok(context.includes('stale-auth-retry') && context.includes('src/auth.ts:42'), 'the baseline carries the stable key and location');
ok(context.includes('Evidence at the last unified review:'), 'the prior evidence survives report truncation');
ok(context.includes('fixed, partial, regressed, answered, or not_attempted'), 'the follow-up vocabulary is explicit');
eq(formatPrReviewPriorFindings(undefined), '', 'no baseline adds no prompt bulk');
const clearBaseline = formatPrReviewPriorFindings({ headSha: record.headSha, findings: [] });
ok(clearBaseline.includes(record.headSha) && clearBaseline.includes('none survived verification'), 'a clear round remains a real baseline instead of looking like missing history');

console.log(`prReviewFindings: ${n} assertions passed.`);
