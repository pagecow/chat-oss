import React from 'react';
import './ScrollToBottomButton.css';

// A floating "jump to latest" affordance shown over a transcript when the user
// has scrolled up away from the bottom. Shared by every chat pane (Chat,
// Kanban, Code, Models, Auto, Connect) — each pane wraps its scroll container
// in a relative-positioned element and renders this button as a sibling, then
// passes the pane-specific `onJump` (the pane's `jumpToBottom` from
// useStickToBottom). Rendered only while `visible` is true.
const ScrollToBottomButton: React.FC<{ visible: boolean; onJump: () => void }> = ({ visible, onJump }) => {
    return (
        <button
            type="button"
            className={`scroll-to-bottom-btn ${visible ? 'is-visible' : ''}`}
            aria-label="Scroll to latest"
            title="Scroll to latest"
            onClick={onJump}
        >
            <svg width="18" height="18" viewBox="0 0 20 20" fill="none" aria-hidden="true">
                <path
                    d="M5 7.5 10 12.5 15 7.5"
                    stroke="currentColor"
                    strokeWidth="1.6"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                />
            </svg>
        </button>
    );
};

export default ScrollToBottomButton;