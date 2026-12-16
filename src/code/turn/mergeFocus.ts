// Does a worktree merge FOLLOW THE USER, or stay in the background?
//
// 🔴 WHY THIS IS A RULE AND NOT A FLAG AT EACH CALL SITE. `mergeWorktree`
// (useWorktreeOps.ts) lands a branch in its parent. When that merge conflicts it
// hands off to a Merge agent in a NEW conversation — and, unless told the merge is
// in the background, it ACTIVATES that conversation. In Code the open project
// FOLLOWS the active chat, and the new conversation is rooted in the merging
// chat's own project. So a merge that nobody was watching moved the user:
//
//   2026-10 — three sub-agents in three different repos finished (the repos
//   carried the user's own uncommitted edits, so merges conflicted); the engine's
//   auto-merge ran each one; the first conflict activated a Merge agent in ANOTHER
//   repo's project, and the user was pulled out of their orchestrator session into
//   a different project with the sub-agents' bar gone — "it switched me to a new
//   project instead of remaining in the orchestrator session I was in".
//
// The engine's own auto-merge always passes `{ background: true }` (pinned by
// viewSwitchGuards.test.ts). This rule covers the OTHER door: a `merge_worktree`
// tool call. It follows the user only when the user is the one asking AND is looking
// at that chat. An autonomous sub-agent has no user behind it, and a chat the user
// has navigated away from is not on their screen — both merge in the background.
//
// Pure: no I/O, loads in a bare `npx tsx` process.

export interface MergeFocusInput {
    /** The merging chat is an autonomous sub-agent (it carries an orchestratorId). */
    isSubagent: boolean;
    /** The merging chat is the one on the user's screen right now. */
    isActiveChat: boolean;
}

/** True when a merge's Merge-agent hand-off must NOT activate its conversation. */
export const mergeStaysInBackground = ({ isSubagent, isActiveChat }: MergeFocusInput): boolean => isSubagent || !isActiveChat;
