// Which pending cards only a CLICK in the app may answer?
//
// 🔴 `answerConversation` has two kinds of caller: the pane (a person clicking a chip) and the
// `com.chatoss.engine` platform API, which lets an installed .aip app answer a question on a
// conversation it started. For an ask_question that is the point. For PR Review's approval
// card it would be the whole gate walked around: an app could start a review turn, stage
// whatever it likes, call pr_post_review and answer its own "Post review" card — publishing
// under the user's name without the user ever seeing it. The card is the one thing standing
// between the model and a teammate's PR, so only the pane may answer it.
//
// Pure: no I/O, loads in a bare `npx tsx` process.

export interface MessageLike {
    role: string;
    pendingPrReview?: unknown;
}

/** Is the conversation currently paused on a card that must be answered by a person in the app? */
export const needsUiAnswer = (messages: readonly MessageLike[] | undefined): boolean => {
    if (!messages) return false;
    for (let i = messages.length - 1; i >= 0; i -= 1) {
        if (messages[i].role === 'assistant') return Boolean(messages[i].pendingPrReview);
    }
    return false;
};
