// ⏳🔴 THE NEXT-TURN GATE — the ONE arbiter for "which pending turn may start
// next on this conversation".
//
// THE BUG THIS MODULE EXISTS FOR (real incident, 2026-10-15, conversation
// 1792063119379-0ea7ab5d6e01a8 — the owner's "did you not get my last message?"):
//
//   The owner queued a message mid-turn (it asked for the "beta" text to be
//   removed and for Agent Notify's instructions to encourage action). As that
//   turn ended, two background tasks finished at the same instant. runTurn's
//   finally did BOTH of its owed jobs in one window:
//     • it bumped the durable-wake tick (the "deliver completions that fired
//       while this turn was live" re-arm), and
//     • it drained the queued message into its own follow-up turn.
//   The wake effect ran first (between the bump and the drain — the finally
//   yields for a macrotask before draining): runsRef had just been cleared by
//   the ending turn, so the wake's guard read the conversation as IDLE, claimed
//   it, and injected its hidden wake turn. The drain's guard then checked only
//   the orchestrator/background holds — none of which knew about the injected
//   wake — so it ALSO fired. Two turns on one conversation.
//
//   runTurn writes `messages: [...history, userMessage, assistantMessage]` — a
//   REPLACEMENT built from a history snapshot. The wake turn's snapshot was
//   captured before the drain wrote, so its write ERASED the queued user
//   message and its assistant reply from the transcript (the owner watched the
//   queued message start, then get replaced by the background-task response).
//   The queued work kept running invisibly — it created the
//   `fix/agent-notify-out-of-beta` worktree and started a build whose own
//   completion wake later landed in this same conversation, where the agent
//   could not tell where the task came from.
//
// The engine's design already says who wins: a turn that ends while background
// work is outstanding KEEPS its 'running' status, the wake turn resumes the
// conversation, and "it also holds user-queued messages until the wake turn
// drains them" (useChat.ts). That hold only missed the RACE WINDOW — the task
// finishing exactly as the turn ended, where the wake is claimed (or pending)
// but runsRef is already empty, so every runsRef-only check reads "idle".
//
// The gate closes the window: a start may happen ONLY when nothing is live and
// no other start is claimed, and an undelivered background completion always
// takes the next slot (the queue then drains when that wake turn ends, with the
// interruption in its history — the model sees what happened and continues).
//
// HOW THE THREE STARTERS USE IT (useChat.ts):
//   • the queued-message drain calls `planNextTurn` and only fires on 'drain';
//     it then CLAIMS `drainInFlightRef` synchronously before its (async) turn
//     start;
//   • the durable-wake effect implements the same first rules inline (its guard
//     must keep reading `runsRef` + both claim refs literally — backgroundTasks
//     .test.ts pins that shape) and claims `wakeInFlightRef` synchronously;
//   • the REDIRECT (`sendQueuedNow` — the ↑ on a queued message, "Send now —
//     interrupt the current response") claims the SAME `drainInFlightRef`
//     synchronously, before it aborts or awaits anything. It is a user-explicit
//     start that OWNS the next slot: with no claim the wake effect read the chat
//     as idle in the window between the abort and the redirect's own turn start,
//     hydrated from the pre-redirect transcript (`conversationsRef` lags state),
//     and its replace-write ERASED the interrupting user message while the
//     redirect's reply was dropped (owner report, 2026-11-19). A redirect is an
//     intentional interruption, so it outranks a pending completion; the wake is
//     delivered when the redirect turn ends (that finally re-bumps the wake tick).
// Both claims are released the moment their turn registers in `runsRef`
// (runTurn releases them right after `runsRef.current.set`), so the claim only
// ever covers the registration window; `runsRef` governs from then on. Every
// exit that never registers must delete its claim, or the conversation deadlocks.
//
// Keep this module dependency-free (same rationale as spawnGuard.ts /
// resumeSettle.ts) so its test runs under `npx tsx` with no desktop bridge.

/** The shared state both turn starters read SYNCHRONOUSLY before starting. */
export interface NextTurnGateInput {
    /** `runsRef.current.has(conversationId)` — a turn is LIVE on this conversation. */
    hasLiveRun: boolean;
    /**
     * `wakeInFlightRef.current.has(conversationId)` — a durable-wake turn has
     * been claimed but has not registered in runsRef yet.
     */
    wakeClaimed: boolean;
    /**
     * `drainInFlightRef.current.has(conversationId)` — a queued-message start has
     * claimed but its turn has not registered in runsRef yet. TWO starters share
     * this ref: the drain in a turn's finally, and the redirect (`sendQueuedNow`,
     * the ↑ on a queued message) — both are "the queue's message goes next".
     */
    drainClaimed: boolean;
    /**
     * A terminal, undelivered background-task or monitor notification exists
     * for this conversation (`pendingNotifications()` on either registry).
     */
    wakePending: boolean;
    /** The conversation's queue holds at least one message. */
    hasQueuedMessages: boolean;
}

/**
 *  • 'wait'  — a turn is live, or another start is claimed: nothing may start.
 *  • 'wake'  — an undelivered background completion goes FIRST (the queue is
 *    held until the wake turn ends; that turn's finally then drains it).
 *  • 'drain' — no live run, no claim, nothing to deliver: the queued messages
 *    may start their follow-up turn now.
 */
export type NextTurnAction = 'wait' | 'wake' | 'drain';

/**
 * The next-turn decision. Ordering is deliberate:
 *   1. a LIVE turn, or ANY claimed start, owns the conversation — never start
 *      a second turn (two runTurns on one conversation each REPLACE the
 *      transcript from their own history, and the later write wins);
 *   2. a pending background completion outranks the queue — the engine holds
 *      user-queued messages until the wake turn drains them, so the model
 *      reads the interruption and then continues on the queued work;
 *   3. only then may the queue drain.
 */
export function planNextTurn(input: NextTurnGateInput): NextTurnAction {
    if (input.hasLiveRun) return 'wait';
    if (input.wakeClaimed || input.drainClaimed) return 'wait';
    if (input.wakePending) return 'wake';
    if (input.hasQueuedMessages) return 'drain';
    return 'wait';
}
