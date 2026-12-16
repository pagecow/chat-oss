import type { ChatMessage } from '../components/ChatPanel';
import type { CodeConversation } from './types';
import { formatPrReviewPriorFindings, type PrReviewFindingSnapshot } from '../lib/prReviewFindings';
import { prReviewLaneOutcome, prReviewRounds, type PrReviewBatch } from './prReviewBatch';

/** The hidden instruction for the ONE automatic parent turn after a round's lanes settle.
 *  The parent already receives the sibling final reports through its ordinary PR Review
 *  context; this prompt turns them into candidates, not trusted conclusions. */
export const prReviewSynthesisInstructions = (round: PrReviewBatch, roundNumber: number): string => [
    `Produce the final review for round ${roundNumber} of ${round.label} (${round.url}).`,
    `This is the final review, taking into account the findings of the original parallel reviewers in this round.`,
    `The round identity is ${round.startedAt}; pass it back exactly as round_started_at.`,
    '',
    'The sibling review reports in your context are CANDIDATES, not a consensus and not findings you may repeat unchecked. Do not run another broad independent review. Instead:',
    '1. Open the PR with pr_open so this parent has its own session pinned to the current head.',
    '2. Merge candidates that describe the same underlying defect, including differently worded reports from different models.',
    '3. Independently verify every surviving candidate against the head: its exact trigger, consequence, callers/writers, consumers, existing comments, and CI where relevant. Drop anything you cannot establish. Reproduce a claim only when that is proportionate and safe.',
    '4. Sweep the immediately affected neighboring code for the same defect class, and settle any cross-file or cross-review disagreement yourself.',
    `5. Call pr_record_findings exactly once with round_started_at ${round.startedAt} and the complete canonical result. Each finding needs a stable key, status, severity, path, concise summary, concrete verification evidence, and the reviewer model names that proposed it. An empty findings array is correct when nothing survives verification.`,
    '6. End with ONE concise final findings report for the user. Do not narrate the models, the merge process, dropped candidates, or this instruction.',
    '',
    'Do not stage comments, do not call pr_post_review, and do not call offer_follow_up_review. Nothing is posted by this automatic turn.',
    'If a reviewer was stopped or interrupted, use only the evidence actually available and keep the final report honest about any material coverage gap.',
    round.priorFindings
        ? `\n${formatPrReviewPriorFindings(round.priorFindings)}\nRecord every earlier finding again with its current status and evidence, plus every new verified finding with status open. Partial and regressed findings remain actionable; fixed, answered, and not_attempted findings must not be presented as new issues.`
        : '\nEvery finding in this first final review has status open.',
].join('\n');

/** A restarted/interrupted round's old record is history, not the next round's baseline.
 *  Fall back to the newest round whose current synthesis still completed successfully. */
export const prReviewFollowUpBaseline = (parent: CodeConversation): PrReviewFindingSnapshot | undefined => {
    const rounds = prReviewRounds(parent);
    for (let index = parent.messages.length - 1; index >= 0; index -= 1) {
        const record = parent.messages[index].prReviewFindings;
        if (!record) continue;
        const round = rounds.find((entry) => entry.startedAt === record.roundStartedAt);
        if (!round || (round.synthesis && round.synthesis.status !== 'done')) continue;
        return { headSha: record.headSha, findings: record.findings.map((finding) => ({ ...finding, reviewers: [...finding.reviewers] })) };
    }
    return undefined;
};

/** A successful synthesis needs BOTH the normal report and the structured record. A model
 *  that wrote only prose has not established the durable baseline a later round relies on. */
export const completedPrReviewSynthesis = (
    messages: readonly ChatMessage[],
    roundStartedAt: number,
): boolean => {
    for (let index = messages.length - 1; index >= 0; index -= 1) {
        const message = messages[index];
        if (message.role !== 'assistant' || message.prReviewSynthesisRound !== roundStartedAt) continue;
        return (
            message.prReviewFindings?.roundStartedAt === roundStartedAt &&
            message.content.trim().length > 0 &&
            prReviewLaneOutcome([message]) === 'finished'
        );
    }
    return false;
};
