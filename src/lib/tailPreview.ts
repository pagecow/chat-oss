// The display-only TAIL of a conversation: its newest few messages, read straight from
// SQLite so a long chat can paint at once while the full transcript is still loading.
//
// 🔴 A TAIL IS NEVER THE CONVERSATION. It lives beside the conversation, not in it:
// `conversation.messages` stays `[]` (a lazy stub) until the full read lands, so the
// engine's invariants — the saver patching stubs by meta only, every turn building its
// history from LOADED messages, the gauge pricing the whole transcript, the request
// the model receives — are untouched. The panes merely PAINT a tail while they wait.
// Nothing here may be imported by a code path that assembles a request or writes a row.

export interface TailSnapshot<M = Record<string, unknown>> {
    /** The newest messages, oldest first — the end of the transcript, on a turn boundary. */
    messages: M[];
    /** How many messages the whole conversation has (≥ messages.length). */
    total: number;
}

/** What the first paint asks for: a screen of context and some scroll-back, no more. */
export const TAIL_MAX_MESSAGES = 16;
/** Resolved bytes (images and long tool output included) the tail may weigh before it stops. */
export const TAIL_MAX_BYTES = 1_000_000;

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
    typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * Parse the backend's `{total, startSeq, messages}` payload. Strict on purpose: a tail
 * that is only half valid is rejected whole (the pane then just waits for the full
 * read) rather than painting something the full transcript will not contain. An EMPTY
 * tail is also null — an old-format row with its messages still inline has no message
 * rows, and "nothing to preview" must read as "no preview", not as an empty chat.
 */
export function parseTailSnapshot(raw: string | null | undefined): TailSnapshot | null {
    if (!raw) return null;
    let parsed: unknown;
    try {
        parsed = JSON.parse(raw);
    } catch {
        return null;
    }
    if (!isPlainObject(parsed)) return null;
    const { messages, total } = parsed;
    if (!Array.isArray(messages) || messages.length === 0) return null;
    if (typeof total !== 'number' || !Number.isFinite(total) || total < messages.length) return null;
    for (const message of messages) {
        if (!isPlainObject(message)) return null;
        if (message.role !== 'user' && message.role !== 'assistant') return null;
        if (typeof message.id !== 'string' || message.id.length === 0) return null;
    }
    return { messages: messages as Record<string, unknown>[], total };
}

/** How many messages sit ABOVE the tail — what the full read is still going to add. */
export const earlierCount = (tail: { messages: readonly unknown[]; total: number }): number =>
    Math.max(0, tail.total - tail.messages.length);
