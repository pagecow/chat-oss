// 🎼 Pure selector for the queued messages a sub-agent's transcript view shows.
//
// `SubAgentTranscript` renders a sub-agent's live conversation. When the
// orchestrator relays a note to a RUNNING sub-agent via `message_subagent`, the
// engine can't start a second concurrent turn on it (the two would clobber each
// other's conversation writes), so it queues the message in `queuedById[subId]`
// instead. That queued entry is NOT yet a real transcript message — it drains
// into a user turn once the sub-agent's current turn ends (the turn's `finally`
// clears the queue and calls runTurn with the combined content).
//
// In the meantime the queued message must be VISIBLE at the bottom of the
// sub-agent's conversation view, clearly marked as pending. This selector is
// the single source of truth for "which queued entries does THIS sub-agent's
// view show?" — kept pure (no React) so the invariant is unit-testable:
//
//   - only THIS sub-agent's queued entries appear (a sibling's queue must not
//     bleed in), and
//   - once the queue is drained (cleared to [] / the key removed), nothing is
//     selected — so the pending card disappears and the content reappears above
//     as a normal user message.
//
// `QueuedMessage` is imported as a type-only dependency so this module stays
// dependency-free and runnable directly under `npx tsx`.

import type { QueuedMessage } from './codeEngineTypes';

/**
 * Select the queued messages that should render at the bottom of the given
 * sub-agent's transcript view. Returns a stable empty array when there are none
 * (no key, or the key maps to an empty list) so callers can `length`-check and
 * `.map` without null guards.
 */
export const selectSubagentQueued = (
    queuedById: Record<string, QueuedMessage[]>,
    subagentId: string,
): QueuedMessage[] => queuedById[subagentId] ?? [];