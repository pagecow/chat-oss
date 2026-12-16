import React from 'react';

// The row at the very top of a WINDOWED transcript (see lib/transcriptWindow.ts): what the
// user sees if they reach the top before the next step of history has mounted, and the
// keyboard/pointer fallback for the scroll-driven loading that normally makes it invisible.
//
// Two different reasons for "there is more above", told apart because they feel different:
//   • loadingHistory — the conversation is still being READ from disk (only its tail has
//     painted so far); the older messages will appear by themselves.
//   • hiddenCount > 0 — the messages are loaded, just not MOUNTED yet; a click mounts them.

const TranscriptEarlier: React.FC<{
    hiddenCount: number;
    loadingHistory?: boolean;
    onShow: () => void;
}> = ({ hiddenCount, loadingHistory = false, onShow }) => {
    if (loadingHistory) {
        return (
            <div className="transcript-earlier is-loading" role="status">
                Loading earlier messages…
            </div>
        );
    }
    if (hiddenCount <= 0) return null;
    return (
        <button type="button" className="transcript-earlier" onClick={onShow}>
            Show earlier messages
        </button>
    );
};

export default TranscriptEarlier;
