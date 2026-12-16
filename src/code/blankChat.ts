// The rule for which Code conversations `newChat` may REUSE (and re-bind to
// another project) instead of creating a fresh chat. Extracted so the rule is
// unit-testable without the React engine (blankChat.test.ts).
import type { CodeConversation } from './types';

/**
 * True only for a plain, unused chat: loaded, no messages, and not owned by a
 * feature that gives an otherwise-empty conversation real state.
 *
 * 🔴 A PR Review parent has ZERO messages BY DESIGN — the reviewers run in child
 * conversations (`prReviewParentId`) and the visible parent stays idle until the
 * user posts a follow-up — but it owns the review (`prReviewBatch`) and its
 * lanes. Treating it as a blank chat let `newChat(otherProject)` re-bind it to
 * the new project: the whole review moved into that project's sidebar while the
 * lanes stayed on the old root, and later follow-up rounds (built from
 * `parent.projectRoot`) would have run in the wrong repo. "New chat" in the
 * same project was a silent no-op from that state for the same reason.
 *
 * The same leak applies to PR Review lanes (`prReviewParentId`) and Orchestrate
 * sub-agents (`orchestratorId`): hidden children must never be re-bound into a
 * user-visible project either.
 */
export const isReusableBlankChat = (conversation: CodeConversation | null | undefined): boolean =>
    !!conversation &&
    conversation.messagesLoaded !== false &&
    conversation.messages.length === 0 &&
    !conversation.prReviewBatch &&
    !conversation.prReviewFollowUps?.length &&
    !conversation.prReviewParentId &&
    !conversation.orchestratorId;
