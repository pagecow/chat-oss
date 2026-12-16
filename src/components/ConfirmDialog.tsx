import React, { useEffect } from 'react';

interface ConfirmDialogProps {
    open: boolean;
    title: string;
    message: string;
    confirmLabel: string;
    danger?: boolean;
    hideCancel?: boolean;
    busy?: boolean;
    onConfirm: () => void;
    onCancel: () => void;
}

const ConfirmDialog: React.FC<ConfirmDialogProps> = ({
    open,
    title,
    message,
    confirmLabel,
    danger,
    hideCancel,
    busy,
    onConfirm,
    onCancel,
}) => {
    useEffect(() => {
        if (!open) return;
        const onKey = (event: KeyboardEvent) => {
            if (event.key === 'Escape') onCancel();
        };
        document.addEventListener('keydown', onKey);
        return () => document.removeEventListener('keydown', onKey);
    }, [open, onCancel]);

    if (!open) return null;

    return (
        <div className="modal-overlay" onMouseDown={onCancel}>
            <div
                className="modal confirm-modal"
                role="alertdialog"
                aria-modal="true"
                aria-label={title}
                onMouseDown={(event) => event.stopPropagation()}
            >
                <div className="confirm-body">
                    <h2>{title}</h2>
                    {/* A message with line breaks (a list, paragraphs) keeps them. */}
                    <p className={message.includes('\n') ? 'confirm-multiline' : undefined}>{message}</p>
                </div>
                <div className="confirm-actions">
                    {!hideCancel && (
                        <button type="button" className="modal-cancel" onClick={onCancel} disabled={busy}>
                            Cancel
                        </button>
                    )}
                    <button
                        type="button"
                        className={`modal-save ${danger ? 'danger' : ''}`}
                        onClick={onConfirm}
                        disabled={busy}
                        autoFocus
                    >
                        {busy ? 'Working…' : confirmLabel}
                    </button>
                </div>
            </div>
        </div>
    );
};

export default ConfirmDialog;
