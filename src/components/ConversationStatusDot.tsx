import React from 'react';
import './ConversationStatusDot.css';

// The per-conversation status shown as a small dot to the left of a chat's title in
// the sidebars (mirrors the Claude desktop app):
//   running  → three dots bouncing one-by-one (the AI is working)
//   awaiting → solid amber dot (the AI asked a question and needs your reply)
//   done     → solid green dot (finished while you were elsewhere — unread)
//   idle     → a faint empty circle (nothing pending / already read)
export type ConversationStatus = 'running' | 'awaiting' | 'done' | 'idle';

const LABELS: Record<ConversationStatus, string> = {
    running: 'Working…',
    awaiting: 'Waiting for your reply',
    done: 'Finished — open to read',
    idle: '',
};

const ConversationStatusDot: React.FC<{ status: ConversationStatus }> = ({ status }) => {
    const label = LABELS[status];
    return (
        <span
            className={`conv-status conv-status--${status}`}
            role={label ? 'img' : 'presentation'}
            aria-label={label || undefined}
            title={label || undefined}
        >
            {status === 'running' ? (
                <>
                    <span className="conv-status-dot" />
                    <span className="conv-status-dot" />
                    <span className="conv-status-dot" />
                </>
            ) : (
                <span className="conv-status-dot" />
            )}
        </span>
    );
};

export default ConversationStatusDot;
