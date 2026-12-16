import React from 'react';
import type { QueuedMessage } from '../codeEngineTypes';

// Messages the user sent while a turn was running: they sit between the transcript
// and the composer until the engine sends them, each cancellable. The "send now" up
// arrow aborts the current AI response and jumps that message to the front.
const QueuedMessages: React.FC<{
    messages: QueuedMessage[];
    onCancel: (id: string) => void;
    onSendNow: (id: string) => void;
    onOpenImage: (src: string) => void;
}> = ({ messages, onCancel, onSendNow, onOpenImage }) => {
    // 🔇 Engine-queued signals (hidden) never render — the user must not see
    // (or have to send) the engine's own plumbing.
    const visible = messages.filter((message) => !message.hidden);
    if (visible.length === 0) return null;
    return (
        <div className="code-queued" aria-label="Queued messages">
            {visible.map((message) => (
                <div className="code-queued-item" key={message.id}>
                    {message.images && message.images.length > 0 && (
                        <div className="msg-images code-queued-images">
                            {message.images.map((src, index) => (
                                <img
                                    key={index}
                                    src={src}
                                    alt=""
                                    className="msg-image"
                                    title="View full screen"
                                    onClick={(event) => {
                                        event.stopPropagation();
                                        onOpenImage(src);
                                    }}
                                />
                            ))}
                        </div>
                    )}
                    <div className="code-queued-row">
                        <span className="code-queued-tag">Queued</span>
                        <span className="code-queued-text">{message.content}</span>
                        <button
                            type="button"
                            className="code-queued-send"
                            aria-label="Send queued message now"
                            title="Send now — interrupt the current response"
                            onClick={() => onSendNow(message.id)}
                        >
                            ↑
                        </button>
                        <button
                            type="button"
                            className="code-queued-cancel"
                            aria-label="Cancel queued message"
                            title="Cancel"
                            onClick={() => onCancel(message.id)}
                        >
                            ×
                        </button>
                    </div>
                </div>
            ))}
        </div>
    );
};

export default QueuedMessages;
