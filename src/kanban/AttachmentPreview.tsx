import React, { useEffect, useState } from 'react';
import { downloadAttachment } from './attachmentActions';

// Full-screen image preview overlay for Kanban card attachments. Mirrors the
// Lightbox pattern from ChatPanel.tsx: a fixed, dark, dimmed backdrop with a
// centered image; click anywhere on the backdrop or press Escape to close. The
// image itself stops propagation so a click on it doesn't close the overlay.
// A Download button in the corner saves the image bytes to the Downloads folder.
//
// Reused by both the compact card (KanbanCard.tsx) and the detail editor
// (CardEditor.tsx) so the preview experience is identical in both contexts.
const AttachmentPreview: React.FC<{ src: string; name: string; onClose: () => void }> = ({
    src,
    name,
    onClose,
}) => {
    // "Saved" flash after a successful download so the user gets feedback.
    const [saved, setSaved] = useState(false);
    useEffect(() => {
        if (!saved) return;
        const t = setTimeout(() => setSaved(false), 1600);
        return () => clearTimeout(t);
    }, [saved]);

    useEffect(() => {
        const onKey = (event: KeyboardEvent) => {
            if (event.key === 'Escape') onClose();
        };
        document.addEventListener('keydown', onKey);
        return () => document.removeEventListener('keydown', onKey);
    }, [onClose]);

    const handleDownload = async (event: React.MouseEvent) => {
        event.stopPropagation();
        const ok = await downloadAttachment({ id: 'preview', dataUrl: src, name });
        if (ok) setSaved(true);
    };

    return (
        <div className="kanban-attachment-preview" onClick={onClose} role="dialog" aria-label={name}>
            <button
                type="button"
                className="kanban-attachment-preview-close"
                aria-label="Close preview"
                onClick={onClose}
            >
                ×
            </button>
            <button
                type="button"
                className="kanban-attachment-preview-download"
                aria-label={`Download ${name}`}
                title="Download to Downloads folder"
                onClick={handleDownload}
            >
                {saved ? 'Saved' : 'Download'}
            </button>
            <img
                src={src}
                alt={name}
                className="kanban-attachment-preview-img"
                onClick={(event) => event.stopPropagation()}
            />
        </div>
    );
};

export default AttachmentPreview;