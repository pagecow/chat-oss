import React, { useRef, useState } from 'react';
import type { KanbanCard as KanbanCardType, KanbanLabel } from './types';
import type { Attachment } from '../lib/images';
import { fileToAttachment, fileToDataUrlAttachment, isImageFile } from '../lib/images';
import { readableTextOn } from '../lib/kanbanColors';
import AttachmentPreview from './AttachmentPreview';
import { attachmentHasData, downloadAttachment, openAttachment } from './attachmentActions';

// A single card. It's the draggable unit (the column header is the handle for
// reordering columns; the card itself is the handle for moving cards). Clicking a
// card opens the detail editor — dragging never fires a click, so the two
// gestures don't collide. The leading checkbox marks the task complete, which
// sweeps it into the Done column (handled by the store). The board owns all drag
// state so cards can move across columns; this component just reports start/end
// and renders the dimmed/completed state, plus any label chips and subtask progress.
//
// Attachments (images + files) live on the card. A paperclip button in the meta
// row opens a file picker; images are downscaled to a JPEG data URL (so the card
// shows a thumbnail) and non-image files are stored name-only (no payload) to keep
// persisted state small. Image attachments render as ~40px thumbnails and file
// attachments as name chips, each with a remove × button. Removing an attachment
// is live (through onRemoveAttachment), like the complete toggle.
interface KanbanCardProps {
    card: KanbanCardType;
    columnId: string;
    // Board labels, to resolve the card's chosen option ids into name + color.
    boardLabels: KanbanLabel[];
    dragging: boolean;
    onOpen: () => void;
    onDelete: () => void;
    onToggleComplete: () => void;
    // Live attachment mutations. onAddAttachment is handed a fully-built Attachment
    // (image dataUrl or name-only file placeholder); onRemoveAttachment drops one
    // by id. Both persist immediately, like onToggleComplete.
    onAddAttachment: (attachment: Attachment) => void;
    onRemoveAttachment: (attachmentId: string) => void;
    onDragStart: (cardId: string, fromColumnId: string, event: React.DragEvent) => void;
    onDragEnd: () => void;
}

const CheckGlyph: React.FC = () => (
    <svg width="11" height="11" viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <path d="M3.5 8.5 6.5 11.5 12.5 5" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
);

// A small paper-clip glyph for the attach button.
const PaperclipGlyph: React.FC = () => (
    <svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <path
            d="M13.5 7.5 7.8 13.2a3.4 3.4 0 0 1-4.8-4.8l6-6a2.2 2.2 0 0 1 3.1 3.1l-6 6a1 1 0 0 1-1.4-1.4l5.3-5.3"
            stroke="currentColor"
            strokeWidth="1.3"
            strokeLinecap="round"
            strokeLinejoin="round"
        />
    </svg>
);

// A generic file glyph for non-image attachment chips.
const FileGlyph: React.FC = () => (
    <svg width="11" height="11" viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <path
            d="M3.5 1.5h6L12.5 4.5v10a.5.5 0 0 1-.5.5h-8.5a.5.5 0 0 1-.5-.5v-12a.5.5 0 0 1 .5-.5z"
            stroke="currentColor"
            strokeWidth="1.2"
            strokeLinejoin="round"
        />
        <path d="M9 1.5V4.5h3" stroke="currentColor" strokeWidth="1.2" strokeLinejoin="round" />
    </svg>
);

// A down-arrow glyph for the "Download to Downloads folder" action on file chips.
const DownloadGlyph: React.FC = () => (
    <svg width="11" height="11" viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <path d="M8 2v8M4.5 7.5 8 11l3.5-3.5M3 13.5h10" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
);

// An "external link" glyph for the "Open in default app" action on file chips.
const OpenGlyph: React.FC = () => (
    <svg width="11" height="11" viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <path d="M6 3.5H4a.5.5 0 0 0-.5.5v8a.5.5 0 0 0 .5.5h8a.5.5 0 0 0 .5-.5v-2" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" strokeLinejoin="round" />
        <path d="M8.5 3.5h4v4M12.5 3.5 7 9" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
);

// An image attachment keeps a downscaled JPEG data URL; a file placeholder has an
// empty dataUrl (only its name was stored). The data: prefix distinguishes a real
// image from anything else, so the thumbnail vs chip split is unambiguous.
const isImageAttachment = (att: Attachment): boolean => att.dataUrl.startsWith('data:image/');

// 5 MB — non-image files at or above this size are stored name-only (no payload),
// so a single large file can't bloat persisted board state. Smaller non-image files
// are ALSO stored name-only (they render as name chips, never thumbnails), which
// keeps the card's attachment list uniformly cheap regardless of file size.
const LARGE_FILE_BYTES = 5 * 1024 * 1024;

const KanbanCard: React.FC<KanbanCardProps> = ({
    card,
    columnId,
    boardLabels,
    dragging,
    onOpen,
    onDelete,
    onToggleComplete,
    onAddAttachment,
    onRemoveAttachment,
    onDragStart,
    onDragEnd,
}) => {
    const fileInputRef = useRef<HTMLInputElement>(null);

    // Which image attachment is shown in the full-screen preview overlay (null =
    // none). Set by clicking a thumbnail; cleared by the overlay's close.
    const [previewAtt, setPreviewAtt] = useState<Attachment | null>(null);

    // Resolve the card's stored {labelId, optionId} into renderable chips, skipping
    // any whose label or option was since deleted.
    const chips = (card.labels ?? [])
        .map((selection) => {
            const label = boardLabels.find((entry) => entry.id === selection.labelId);
            const option = label?.options.find((entry) => entry.id === selection.optionId);
            return label && option ? { id: label.id, name: option.name, color: option.color } : null;
        })
        .filter((chip): chip is { id: string; name: string; color: string } => chip !== null);

    const subtasks = card.subtasks ?? [];
    const doneCount = subtasks.filter((subtask) => subtask.completed).length;
    const commentCount = card.comments?.length ?? 0;
    const attachments = card.attachments ?? [];
    const imageAttachments = attachments.filter(isImageAttachment);
    const fileAttachments = attachments.filter((att) => !isImageAttachment(att));

    // Build Attachment objects from picked files and persist them one by one.
    // Images get a downscaled JPEG data URL (thumbnail); non-image files below the
    // large-file threshold store their full base64 data URL so download and
    // open-in-default-app can recover the bytes; files at/above the threshold stay
    // name-only placeholders to avoid bloating persisted board state. Runs async;
    // errors are swallowed (a failed read just skips that file).
    const handleFiles = async (files: FileList | null) => {
        if (!files) return;
        for (const file of Array.from(files)) {
            try {
                if (isImageFile(file)) {
                    onAddAttachment(await fileToAttachment(file));
                } else if (file.size >= LARGE_FILE_BYTES) {
                    onAddAttachment({ id: `${Date.now()}-${Math.random().toString(16).slice(2)}`, dataUrl: '', name: file.name });
                } else {
                    onAddAttachment(await fileToDataUrlAttachment(file));
                }
            } catch {
                // A read/decode failure just skips this file.
            }
        }
    };

    return (
        <article
            className={`kanban-card ${dragging ? 'dragging' : ''} ${card.completed ? 'completed' : ''}`}
            data-card-id={card.id}
            draggable
            onDragStart={(event) => onDragStart(card.id, columnId, event)}
            onDragEnd={onDragEnd}
            role="button"
            tabIndex={0}
            onClick={onOpen}
            onKeyDown={(event) => {
                if (event.key === 'Enter') {
                    event.preventDefault();
                    onOpen();
                }
            }}
        >
            <div className="kanban-card-main">
                <button
                    type="button"
                    className={`kanban-card-check ${card.completed ? 'checked' : ''}`}
                    role="checkbox"
                    aria-checked={!!card.completed}
                    aria-label={card.completed ? 'Mark not complete' : 'Mark complete'}
                    title={card.completed ? 'Completed — click to reopen' : 'Mark complete'}
                    // Don't let a press on the checkbox begin a card drag or open the editor.
                    onMouseDown={(event) => event.stopPropagation()}
                    onClick={(event) => {
                        event.stopPropagation();
                        onToggleComplete();
                    }}
                >
                    <CheckGlyph />
                </button>
                <div className="kanban-card-text">
                    {chips.length > 0 && (
                        <div className="kanban-card-labels">
                            {chips.map((chip) => (
                                <span
                                    key={chip.id}
                                    className="kanban-label-chip"
                                    style={{ background: chip.color, color: readableTextOn(chip.color) }}
                                >
                                    {chip.name}
                                </span>
                            ))}
                        </div>
                    )}
                    <div className="kanban-card-title">{card.title}</div>
                    {card.description && <p className="kanban-card-desc">{card.description}</p>}
                    {imageAttachments.length > 0 && (
                        <div className="kanban-card-attachments kanban-card-attachments-images">
                            {imageAttachments.map((att) => (
                                <div
                                    key={att.id}
                                    className="kanban-attachment-thumb"
                                    // Opening the preview is a click on the thumbnail itself — stop
                                    // propagation so it doesn't also open the card editor.
                                    onMouseDown={(event) => event.stopPropagation()}
                                    onClick={(event) => {
                                        event.stopPropagation();
                                        setPreviewAtt(att);
                                    }}
                                >
                                    <img src={att.dataUrl} alt={att.name} />
                                    <button
                                        type="button"
                                        className="kanban-attachment-remove"
                                        aria-label={`Remove ${att.name}`}
                                        title={`Remove ${att.name}`}
                                        onMouseDown={(event) => event.stopPropagation()}
                                        onClick={(event) => {
                                            event.stopPropagation();
                                            onRemoveAttachment(att.id);
                                        }}
                                    >
                                        ×
                                    </button>
                                </div>
                            ))}
                        </div>
                    )}
                    {fileAttachments.length > 0 && (
                        <div className="kanban-card-attachments kanban-card-attachments-files">
                            {fileAttachments.map((att) => (
                                <span key={att.id} className="kanban-attachment-chip" title={att.name}>
                                    <FileGlyph />
                                    <span className="kanban-attachment-chip-name">{att.name}</span>
                                    {attachmentHasData(att) && (
                                        <>
                                            <button
                                                type="button"
                                                className="kanban-attachment-action"
                                                aria-label={`Open ${att.name}`}
                                                title="Open in default app"
                                                onMouseDown={(event) => event.stopPropagation()}
                                                onClick={(event) => {
                                                    event.stopPropagation();
                                                    void openAttachment(att);
                                                }}
                                            >
                                                <OpenGlyph />
                                            </button>
                                            <button
                                                type="button"
                                                className="kanban-attachment-action"
                                                aria-label={`Download ${att.name}`}
                                                title="Download to Downloads folder"
                                                onMouseDown={(event) => event.stopPropagation()}
                                                onClick={(event) => {
                                                    event.stopPropagation();
                                                    void downloadAttachment(att);
                                                }}
                                            >
                                                <DownloadGlyph />
                                            </button>
                                        </>
                                    )}
                                    <button
                                        type="button"
                                        className="kanban-attachment-chip-remove"
                                        aria-label={`Remove ${att.name}`}
                                        title={`Remove ${att.name}`}
                                        onMouseDown={(event) => event.stopPropagation()}
                                        onClick={(event) => {
                                            event.stopPropagation();
                                            onRemoveAttachment(att.id);
                                        }}
                                    >
                                        ×
                                    </button>
                                </span>
                            ))}
                        </div>
                    )}
                    <div className="kanban-card-meta">
                        {subtasks.length > 0 && (
                            <span
                                className={`kanban-card-metaitem ${doneCount === subtasks.length ? 'complete' : ''}`}
                                title={`${doneCount} of ${subtasks.length} subtasks done`}
                            >
                                <svg width="12" height="12" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                                    <path
                                        d="M2.5 8.5 5 11l3.5-4M9 5.5h4.5M9 9.5h3"
                                        stroke="currentColor"
                                        strokeWidth="1.4"
                                        strokeLinecap="round"
                                        strokeLinejoin="round"
                                    />
                                </svg>
                                {doneCount}/{subtasks.length}
                            </span>
                        )}
                        {commentCount > 0 && (
                            <span
                                className="kanban-card-metaitem"
                                title={`${commentCount} comment${commentCount === 1 ? '' : 's'}`}
                            >
                                <svg width="12" height="12" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                                    <path
                                        d="M2.5 3.5h11v8h-6l-3 2.5v-2.5h-2z"
                                        stroke="currentColor"
                                        strokeWidth="1.3"
                                        strokeLinejoin="round"
                                    />
                                </svg>
                                {commentCount}
                            </span>
                        )}
                        {attachments.length > 0 && (
                            <span
                                className="kanban-card-metaitem"
                                title={`${attachments.length} attachment${attachments.length === 1 ? '' : 's'}`}
                            >
                                <PaperclipGlyph />
                                {attachments.length}
                            </span>
                        )}
                        <button
                            type="button"
                            className="kanban-card-attach"
                            aria-label="Attach image or file"
                            title="Attach image or file"
                            // Don't let a press on the paperclip begin a card drag
                            // or open the editor.
                            onMouseDown={(event) => event.stopPropagation()}
                            onClick={(event) => {
                                event.stopPropagation();
                                fileInputRef.current?.click();
                            }}
                        >
                            <PaperclipGlyph />
                        </button>
                    </div>
                    <input
                        ref={fileInputRef}
                        type="file"
                        multiple
                        // Hidden but still focusable/announced — keep it out of the
                        // visual flow so it doesn't affect the card layout.
                        className="kanban-card-file-input"
                        onChange={(event) => {
                            void handleFiles(event.target.files);
                            // Reset so the same file can be picked again after a remove.
                            event.target.value = '';
                        }}
                    />
                </div>
            </div>
            <button
                type="button"
                className="kanban-card-delete"
                aria-label="Delete task"
                title="Delete task"
                // Don't let a press on the delete button begin a card drag.
                onMouseDown={(event) => event.stopPropagation()}
                onClick={(event) => {
                    event.stopPropagation();
                    onDelete();
                }}
            >
                <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                    <path d="M4 4l8 8M12 4l-8 8" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
                </svg>
            </button>
            {previewAtt && (
                <AttachmentPreview
                    src={previewAtt.dataUrl}
                    name={previewAtt.name}
                    onClose={() => setPreviewAtt(null)}
                />
            )}
        </article>
    );
};

export default KanbanCard;