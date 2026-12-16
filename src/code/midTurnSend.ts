// Mid-turn user sends — the shared decision helpers that make "silently lost"
// unrepresentable.
//
// THE BUG (real incident, 2026-08-31, chat 1788181774483-a7fde7dd1f7088):
// a user message submitted while the agent was mid-turn vanished — it was
// never persisted, never shown, never delivered. Three engines still drop it
// with a bare early return at the "already running" guard:
//
//   • src/kanban/useKanbanChat.ts  L1532: `if (runsRef…has(id)) return;`
//   • src/models/useModelsChat.ts  L1277: same bare return
//   • src/connect/useConnectChat.ts L1147: same bare return
//   • src/App.tsx (Chat)           L3472: same bare return
//
// The Code engine got it right (queue → drain in the turn's finally), the
// others never did. These helpers are the ONE shared contract every send path
// routes through so the drop becomes unrepresentable, and the queued-message
// drain (combining messages into a single follow-up turn) lives here too so
// every engine shares the exact same code the Code engine tested in prod.
//
// Keep this module dependency-free (no React, no Tauri, no DB) so it loads under
// npx tsx with no desktop bridge — same rationale as spawnGuard.ts /
// resumeSettle.ts.

/** What a send handler must do when the user submits mid-turn. */
export type MidTurnSendAction = 'answer' | 'queue' | 'run';

/** Input state a send handler reads at submit time. */
export interface MidTurnSendInput {
    /**
     * The conversation already has a live run (`runsRef.current.has(id)`).
     * This covers BOTH 'running' and 'awaiting' — runsRef holds the entry for
     * the whole paused-question turn too.
     */
    hasLiveRun: boolean;
    /**
     * A live answer handler exists (`handle?.answer != null`) — i.e. the turn
     * is paused on a question/approval the user's text can resolve. Only
     * meaningful when hasLiveRun.
     */
    canAnswer?: boolean;
}

/**
 * The submit-time decision EVERY send handler must make for an active chat.
 *
 *   - 'answer' → the turn is paused on a question with a live handler; the
 *     typed text resolves that pause.
 *   - 'queue'  → a turn is live but not answerable (mid-stream, or a stale
 *     'awaiting' whose handler is already gone mid-teardown): queue the
 *     message for the turn's finally to drain. NEVER a bare return.
 *   - 'run'    → no live turn; send normally.
 *
 * The legacy bug is representable ONLY as a caller ignoring this result —
 * and every caller now uses it, so a mid-run send can no longer be dropped
 * silently by any engine.
 */
export function classifyMidTurnSend(input: MidTurnSendInput): MidTurnSendAction {
    // A live answer handler takes the text as the answer (existing behaviour,
    // preserved for chats paused on a question).
    if (input.hasLiveRun && input.canAnswer) return 'answer';
    // A live run without an answerable pause — INCLUDING the stale-'awaiting'
    // mid-teardown case (handler already resolved) — must QUEUE, never drop.
    if (input.hasLiveRun) return 'queue';
    return 'run';
}

/** Human-readable name for the legacy drop, so tests/code can reference it. */
export const MID_TURN_DROP_ERROR =
    'mid-turn send dropped: a message submitted while a turn is active must be queued (never a bare return)';

/** One queued user message (same shape the Code engine already uses). */
export interface QueuedMidTurnMessage {
    id: string;
    content: string;
    images?: string[];
}

/**
 * The drain contract for queued messages: all queued messages for a
 * conversation combine into a SINGLE follow-up turn (one user message joined
 * with blank lines + the union of every message's images), exactly like the
 * Code engine's finally-drain — the agent sees them together as one batch of
 * instructions instead of N sequential turns.
 *
 * An empty queue yields empty content + undefined images (nothing to send).
 */
export function drainQueuedContent(queue: readonly QueuedMidTurnMessage[]): {
    content: string;
    images?: string[];
} {
    const content = queue
        .map((message) => message.content)
        .filter((part) => part && part.length > 0)
        .join('\n\n');
    const images = queue.flatMap((message) => message.images ?? []);
    return images.length > 0 ? { content, images } : { content };
}