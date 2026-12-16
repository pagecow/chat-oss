import type { Severity } from '../lib/prReviewData';

/** The durable, review-local state of one canonical finding. This is app data, never a
 *  file written into the reviewed repository. `open` is a new actionable finding; the
 *  other states answer what happened to a finding from an earlier round. */
export const PR_REVIEW_FINDING_STATUSES = ['open', 'fixed', 'partial', 'regressed', 'answered', 'not_attempted'] as const;
export type PrReviewFindingStatus = (typeof PR_REVIEW_FINDING_STATUSES)[number];

export interface PrReviewFinding {
    /** Stable across rounds when this is the same underlying issue. */
    key: string;
    status: PrReviewFindingStatus;
    severity: Severity;
    path: string;
    line?: number;
    /** The defect in one sentence, not the public comment's exact wording. */
    summary: string;
    /** What the final reviewer independently inspected: callers, consumers, CI, etc. */
    evidence: string;
    /** Reviewer model names that proposed the same underlying issue. */
    reviewers: string[];
}

export interface PrReviewFindingSnapshot {
    headSha: string;
    findings: PrReviewFinding[];
}

/** Recorded by the parent-only pr_record_findings tool on its assistant message. The
 *  message transcript persists it, so a follow-up does not depend on an in-memory PR
 *  session or on recovering details from a truncated Markdown report. */
export interface PrReviewFindingRecord extends PrReviewFindingSnapshot {
    roundStartedAt: number;
    createdAt: number;
}

export type PrReviewSynthesisStatus = 'pending' | 'running' | 'done' | 'failed';
export interface PrReviewSynthesis {
    status: PrReviewSynthesisStatus;
    /** Explicit starts, including retries. A failed round never auto-retries forever. */
    attempts: number;
    updatedAt: number;
    error?: string;
}

export const newPrReviewSynthesis = (now: number): PrReviewSynthesis => ({ status: 'pending', attempts: 0, updatedAt: now });

type FindingMessage = {
    role: string;
    prReviewFindings?: PrReviewFindingRecord;
};

/** The newest canonical snapshot, independent of report truncation or lane hydration. */
export const latestPrReviewFindingSnapshot = (messages: readonly FindingMessage[]): PrReviewFindingSnapshot | undefined => {
    for (let index = messages.length - 1; index >= 0; index -= 1) {
        const record = messages[index].prReviewFindings;
        if (messages[index].role === 'assistant' && record) {
            return { headSha: record.headSha, findings: record.findings.map((finding) => ({ ...finding, reviewers: [...finding.reviewers] })) };
        }
    }
    return undefined;
};

/** Compact context shared by a follow-up's lanes and its eventual final reviewer. */
export const formatPrReviewPriorFindings = (snapshot: PrReviewFindingSnapshot | undefined): string => {
    if (!snapshot) return '';
    if (snapshot.findings.length === 0) {
        return [
            `Earlier final-review findings at ${snapshot.headSha}: none survived verification.`,
            'Treat that as a clear baseline, not missing history. Report only newly verified findings in this round.',
        ].join('\n');
    }
    const rows = snapshot.findings.map((finding) => {
        const location = `${finding.path}${finding.line ? `:${finding.line}` : ''}`;
        return [
            `- ${finding.key} [${finding.status}; ${finding.severity}; ${location}] ${finding.summary}`,
            `  Evidence at the last final review: ${finding.evidence}`,
        ].join('\n');
    });
    return [
        `Earlier final-review findings at ${snapshot.headSha}:`,
        ...rows,
        'For every earlier finding, establish its current state from the new head: fixed, partial, regressed, answered, or not_attempted. Reuse its key. Do not re-file it as new, and do not let a reply alone settle it.',
    ].join('\n');
};
