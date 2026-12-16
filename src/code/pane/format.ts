import type { ChatMessage } from '../../components/ChatPanel';
import { redactSecrets } from '../../lib/redact';
import { visibleMessages } from '../quietTurns';

// Small display formatters shared across the Code chat pane's parts.

export const baseName = (path: string): string => path.split(/[\\/]/).filter(Boolean).pop() ?? path;

export const formatDuration = (ms: number): string => {
    const totalSeconds = Math.max(0, Math.round(ms / 1000));
    const hours = Math.floor(totalSeconds / 3600);
    const minutes = Math.floor((totalSeconds % 3600) / 60);
    const seconds = totalSeconds % 60;
    if (hours > 0) return `${hours}h ${minutes}m ${seconds}s`;
    return minutes > 0 ? `${minutes}m ${seconds}s` : `${seconds}s`;
};

// Live clock for the in-progress turn row — minutes:seconds, e.g. 0:15, 1:42.
// Once a run exceeds 60 minutes it rolls into hours, e.g. 1:23:05, so long-running
// agents don't show a wrong/inflated minute count.
export const formatLiveClock = (ms: number): string => {
    const totalSeconds = Math.max(0, Math.floor(ms / 1000));
    const hours = Math.floor(totalSeconds / 3600);
    const minutes = Math.floor((totalSeconds % 3600) / 60);
    const seconds = totalSeconds % 60;
    const ss = seconds.toString().padStart(2, '0');
    if (hours > 0) return `${hours}:${minutes.toString().padStart(2, '0')}:${ss}`;
    return `${minutes}:${ss}`;
};

// Serialize the conversation as Markdown with role labels (for pasting the whole
// thread elsewhere) — same format as the Chat section's "Copy chat".
//
// 🔴 SECRET REDACTION (postmortem card 10): the exported markdown runs through
// `redactSecrets` before it leaves the app. This is the transcript the user
// pastes into OTHER tools (that is how the two-day terminal-freeze hunt leaked
// the Apple notarization password), and it must stay safe even for
// conversations persisted BEFORE the Code engine started redacting tool results
// at write time. Idempotent: content already redacted at write time passes
// through untouched.
export const conversationToMarkdown = (title: string, messages: ChatMessage[]): string => {
    // 🔇 Hidden wakes and quiet ⏳ acks are engine plumbing — the exported
    // transcript must read like the conversation the user actually saw.
    const blocks = visibleMessages(messages).map((message) => {
        const label =
            message.role === 'user' ? 'User' : message.model ? `Assistant (${message.model})` : 'Assistant';
        const imageNote =
            message.images && message.images.length
                ? `_[${message.images.length} image${message.images.length === 1 ? '' : 's'} attached]_\n\n`
                : '';
        return `## ${label}\n\n${imageNote}${message.content}`.trimEnd();
    });
    return redactSecrets(`# ${title}\n\n${blocks.join('\n\n')}\n`);
};
