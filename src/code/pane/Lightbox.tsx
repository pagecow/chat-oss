import React, { useEffect } from 'react';

// Full-screen image viewer (click a sent image to confirm exactly what was attached).
// Mirrors the Chat section's Lightbox.
const Lightbox: React.FC<{ src: string; onClose: () => void }> = ({ src, onClose }) => {
    useEffect(() => {
        // CAPTURE phase + stopPropagation: while the lightbox is up, Escape belongs to IT alone. It is opened from
        // edit-and-resend boxes too, and without this the same keypress also reached that box's own Escape handler
        // (React's root listener, later in the event path) — one Escape closed the lightbox AND discarded the edit.
        const onKey = (event: KeyboardEvent) => {
            if (event.key !== 'Escape') return;
            event.stopPropagation();
            onClose();
        };
        document.addEventListener('keydown', onKey, true);
        return () => document.removeEventListener('keydown', onKey, true);
    }, [onClose]);

    return (
        <div className="lightbox" onClick={onClose}>
            <button type="button" className="lightbox-close" aria-label="Close" onClick={onClose}>
                ×
            </button>
            <img src={src} alt="" className="lightbox-img" onClick={(event) => event.stopPropagation()} />
        </div>
    );
};

export default Lightbox;
