// 🔎 offer_follow_up_review — the parent of a parallel PR review asks the USER whether to
// run another round. It paints a box under the agent's message (message.prReviewOffer),
// pre-filled with the latest round's reviewers: models AND effort levels. It starts
// nothing. A round is three models' worth of work, so only the user's click on the
// box's Start starts one (useChat's startPrReviewFollowUp).
//
// Deliberately NOT a pause like the exact-text review card: a pause dies with its turn
// (stripRunState drops it on relaunch), and this box must outlive the turn. The user
// may read the reply, leave the chat, come back tomorrow and press Start.

import { OFFER_FOLLOW_UP_REVIEW_NAME } from '../../lib/prReviewTools';
import { latestPrReviewRound, normalizePrReviewFocus, ownsPrReview, type PrReviewOffer } from '../prReviewBatch';
import type { ToolOutcome, TurnToolContext } from './toolContext';

export function handleOfferFollowUpReview(ctx: TurnToolContext, now: number = Date.now()): ToolOutcome {
    const self = ctx.conversation();
    const latest = latestPrReviewRound(self);
    // Advertised only to a review's parent, so this is a model calling a tool it was not
    // given (a lane, a plain chat): refuse, and point it back at its own job.
    if (!ownsPrReview(self) || !latest) {
        ctx.toolResult(
            `Error: ${OFFER_FOLLOW_UP_REVIEW_NAME} works only in the conversation where the user started a parallel PR review. Nothing was shown; carry on with your own task.`,
        );
        return 'next';
    }
    const currentAssistant = [...(self?.messages ?? [])].reverse().find((message) => message.role === 'assistant');
    if (currentAssistant?.prReviewSynthesisRound !== undefined) {
        ctx.toolResult(`Error: ${OFFER_FOLLOW_UP_REVIEW_NAME} is disabled during the automatic unified review. Finish the unified findings report; the user can request another round afterwards.`);
        return 'next';
    }
    const focus = normalizePrReviewFocus(ctx.args.focus);
    const reviewers = latest.agents.map((agent) => ({
        model: agent.model,
        ...(agent.thinkLevel ? { thinkLevel: agent.thinkLevel } : {}),
    }));
    const offer: PrReviewOffer = {
        url: latest.url,
        label: latest.label,
        reviewers,
        ...(focus ? { focus } : {}),
        createdAt: now,
    };
    ctx.patch({ prReviewOffer: offer });
    const lineup = reviewers
        .map((reviewer) => (reviewer.thinkLevel ? `${reviewer.model} (${reviewer.thinkLevel})` : reviewer.model))
        .join(', ');
    ctx.toolResult(
        `Shown: a follow-up review box under your message for ${latest.label}, pre-filled with ${reviewers.length} reviewer${reviewers.length === 1 ? '' : 's'}: ${lineup}.` +
            (focus ? ' Your focus text is in the box.' : '') +
            ' Nothing has started: the user presses Start (and may change the reviewers, effort and focus first). The new round’s findings appear under your message, and you will see them on your next turn. ' +
            'Do not call this tool again in this turn and do not review the PR yourself now. End your turn with one short sentence.',
    );
    return 'next';
}
