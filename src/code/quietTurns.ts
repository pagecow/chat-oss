// 🔇 Quiet turns — the render-side filter for engine-injected follow-ups.
//
// THE BUG THIS EXISTS TO PREVENT. When a background task finishes (or a
// monitor matches), the engine wakes the agent by injecting a user turn
// ("Background task finished — …"). That wake used to render as a normal
// user bubble, and the agent's "nothing new to act on" acknowledgment as a
// normal assistant bubble — so a conversation that was merely waiting on a
// build filled up with engine plumbing the user had to scroll past to find
// the actual summary. The owner asked for these follow-ups to be HIDDEN:
// the model still receives the wake (it must act on it), but the transcript
// only shows real work.
//
// Two kinds of invisible message:
//   • a HIDDEN user message — the wake itself (`hidden: true`, stamped by
//     runTurn's `hiddenUserMessage` option);
//   • a QUIET ACK — the assistant's reply to a wake when there is nothing to
//     do. The wake prompt instructs the agent to answer with exactly QUIET_ACK
//     and nothing else; the engine hides that reply. (A real continuation —
//     the final summary, more tool work — renders normally.)
//
// Pure logic — no React — so it is unit-testable under `npx tsx`
// (quietTurns.test.ts).

import type { ChatMessage } from '../components/ChatPanel';

/** The exact reply the agent gives a hidden wake when there is nothing to do. */
export const QUIET_ACK = '⏳';

/** An engine-injected wake user turn — never rendered as a user bubble. */
export const isHiddenUserMessage = (message: ChatMessage): boolean =>
    message.role === 'user' && message.hidden === true;

/** A pure acknowledgment of a hidden wake — nothing for the user to see. */
export const isQuietAck = (message: ChatMessage): boolean =>
    message.role === 'assistant' &&
    message.content.trim() === QUIET_ACK &&
    !(message.replayTurns?.length ?? 0);

/** Hidden wakes and quiet acks — the transcript must not render these. */
export const isInvisibleMessage = (message: ChatMessage): boolean =>
    isHiddenUserMessage(message) || isQuietAck(message);

/** The visible transcript: hidden wakes and quiet acks removed. */
export const visibleMessages = (messages: ChatMessage[]): ChatMessage[] =>
    messages.filter((message) => !isInvisibleMessage(message));
