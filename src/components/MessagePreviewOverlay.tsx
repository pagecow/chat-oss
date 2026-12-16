import React, { useEffect } from 'react';
import './MessagePreviewOverlay.css';

// A read-only overlay that shows a past user message (text + images) the user
// clicked while an agent is working — so they can re-read what they sent WITHOUT
// interrupting the running turn (editing/resending is disabled while streaming).
// Close it by clicking the backdrop or pressing Escape. Shared by every chat pane
// (Chat, Kanban, Code, Models, Auto, Connect) — each pane holds the open state
// locally and renders this at the pane root.
const MessagePreviewOverlay: React.FC<{
    content: string;
    images?: string[];
    onClose: () => void;
}> = ({ content, images, onClose }) => {
    useEffect(() => {
        const onKey = (event: KeyboardEvent) => {
            if (event.key === 'Escape') {
                event.preventDefault();
                onClose();
            }
        };
        document.addEventListener('keydown', onKey);
        return () => document.removeEventListener('keydown', onKey);
    }, [onClose]);

    return (
        <div className="msg-preview-overlay" onClick={onClose} role="dialog" aria-label="Your message">
            <div className="msg-preview-card" onClick={(event) => event.stopPropagation()}>
                <button type="button" className="msg-preview-close" aria-label="Close" onClick={onClose}>
                    ×
                </button>
                {images && images.length > 0 && (
                    <div className="msg-preview-images">
                        {images.map((src, index) => (
                            <img key={index} src={src} alt="" className="msg-preview-image" />
                        ))}
                    </div>
                )}
                {content && <div className="msg-preview-text">{content}</div>}
            </div>
        </div>
    );
};

export default MessagePreviewOverlay;