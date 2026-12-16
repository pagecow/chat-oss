import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type {
    KanbanCard as KanbanCardType,
    KanbanCardLabel,
    KanbanComment,
    KanbanLabel,
    KanbanSubtask,
} from './types';
import type { Attachment } from '../lib/images';
import { detectPlatform } from '../lib/desktop';
import { fileToAttachment, fileToDataUrlAttachment, isImageFile } from '../lib/images';
import { createId } from './useKanbanStore';
import { LABEL_SWATCHES, defaultOptionColor, readableTextOn } from '../lib/kanbanColors';
import AttachmentPreview from './AttachmentPreview';
import { attachmentHasData, downloadAttachment, openAttachment } from './attachmentActions';

// Asana-style task detail panel: a roomy, sectioned modal — Title, Description,
// Labels, and Subtasks. Two modes:
//   • edit   — `card` is passed; we seed drafts from it and commit on save.
//   • create — no `card` (and no `onDelete`); everything starts empty and Save
//              creates the task with whatever was filled in.
//
// Card-level fields (title, description, subtasks, label selections) are DRAFTS
// committed on Save, so Cancel/Escape discards them and create + edit share one
// path. Board-level LABEL DEFINITIONS (the shared "Urgency / High·Med·Low" schema)
// are edited LIVE through `labelActions`, because they belong to the whole board,
// not this one card — exactly like Asana's project-level custom fields.

// Live comment mutations, bound to one card (only available in edit mode — a task
// must exist before it can hold a comment thread).
export interface CommentActions {
    add: (text: string) => void;
    update: (commentId: string, text: string) => void;
    remove: (commentId: string) => void;
}

// Live, board-level label-definition mutations (each persists immediately).
export interface LabelActions {
    create: (name: string) => string; // returns the new label id
    rename: (labelId: string, name: string) => void;
    remove: (labelId: string) => void;
    addOption: (labelId: string, name: string, color: string) => string; // returns the new option id
    updateOption: (labelId: string, optionId: string, patch: { name?: string; color?: string }) => void;
    removeOption: (labelId: string, optionId: string) => void;
}

interface CardEditorProps {
    card?: KanbanCardType;
    // The board's labels, live (re-renders as the manager edits them).
    boardLabels: KanbanLabel[];
    labelActions: LabelActions;
    // Live comment thread for this card + its mutations (edit mode only; absent
    // when creating a task that doesn't exist yet).
    comments?: KanbanComment[];
    commentActions?: CommentActions;
    // Live attachment list for this card (edit mode only; absent when creating a
    // task that doesn't exist yet). Attachment add/remove are tracked in the
    // editor's pending state and committed on Save (so Cancel discards them) —
    // unlike comments, which post live.
    attachments?: Attachment[];
    onSave: (patch: {
        title: string;
        description: string;
        subtasks: KanbanSubtask[];
        labels: KanbanCardLabel[];
        attachments: Attachment[];
    }) => void;
    onDelete?: () => void;
    onClose: () => void;
}

// A text input that edits a value but lets it go empty WHILE typing, committing
// (trimmed) on blur or Enter and reverting an empty/unchanged edit. Used for the
// many inline-renamable names (labels, options, subtasks) so clearing a field to
// retype it doesn't snap back to the old value mid-keystroke.
const InlineText: React.FC<{
    value: string;
    onCommit: (next: string) => void;
    className?: string;
    placeholder?: string;
    ariaLabel?: string;
    autoFocus?: boolean;
    // Render a wrapping, auto-growing <textarea> instead of a single-line <input>,
    // so long values (e.g. subtask titles) wrap onto multiple lines instead of
    // clipping at the right edge. The element grows to fit; no inner scrollbar.
    multiline?: boolean;
}> = ({ value, onCommit, className, placeholder, ariaLabel, autoFocus, multiline }) => {
    const [draft, setDraft] = useState(value);
    const areaRef = useRef<HTMLTextAreaElement>(null);
    // Re-seed if the underlying value changes from outside (e.g. a reorder).
    useEffect(() => setDraft(value), [value]);
    // Size the multiline variant to its content (reset to auto first so it can
    // also shrink when text is deleted). No-op for the single-line <input>.
    useLayoutEffect(() => {
        const el = areaRef.current;
        if (!el) return;
        el.style.height = 'auto';
        el.style.height = `${el.scrollHeight}px`;
    }, [draft, multiline]);

    const commit = () => {
        const trimmed = draft.trim();
        if (trimmed && trimmed !== value) onCommit(trimmed);
        else setDraft(value); // revert empties / no-ops
    };

    if (multiline) {
        return (
            <textarea
                ref={areaRef}
                className={className}
                aria-label={ariaLabel}
                placeholder={placeholder}
                value={draft}
                autoFocus={autoFocus}
                rows={1}
                onChange={(event) => setDraft(event.target.value)}
                onBlur={commit}
                onKeyDown={(event) => {
                    // Prevent arrow keys from inserting control characters at boundaries
                    const target = event.target as HTMLTextAreaElement | HTMLInputElement;
                    if (target && typeof target.selectionStart === 'number' && typeof target.value === 'string') {
                        if (target.selectionStart === 0 && target.selectionEnd === 0 && event.key === 'ArrowLeft') {
                            event.preventDefault();
                            return;
                        }
                        if (
                            target.selectionStart === target.value.length &&
                            target.selectionEnd === target.value.length &&
                            event.key === 'ArrowRight'
                        ) {
                            event.preventDefault();
                            return;
                        }
                    }
                    // Enter commits; Shift+Enter reserves an intentional newline.
                    if (event.key === 'Enter' && !event.shiftKey) {
                        event.preventDefault();
                        commit();
                        (event.target as HTMLTextAreaElement).blur();
                    }
                }}
            />
        );
    }

    return (
        <input
            className={className}
            aria-label={ariaLabel}
            placeholder={placeholder}
            value={draft}
            autoFocus={autoFocus}
            onChange={(event) => setDraft(event.target.value)}
            onBlur={commit}
            onKeyDown={(event) => {
                // Prevent arrow keys from inserting control characters at boundaries
                const target = event.target as HTMLTextAreaElement | HTMLInputElement;
                if (target && typeof target.selectionStart === 'number' && typeof target.value === 'string') {
                    if (target.selectionStart === 0 && target.selectionEnd === 0 && event.key === 'ArrowLeft') {
                        event.preventDefault();
                        return;
                    }
                    if (
                        target.selectionStart === target.value.length &&
                        target.selectionEnd === target.value.length &&
                        event.key === 'ArrowRight'
                    ) {
                        event.preventDefault();
                        return;
                    }
                }
                if (event.key === 'Enter') {
                    event.preventDefault();
                    commit();
                    (event.target as HTMLInputElement).blur();
                }
            }}
        />
    );
};

// A curated swatch palette plus a native picker for a fully custom color. Quick
// dots cover the common cases; the "+" opens the OS color picker for anything else.
const SwatchPicker: React.FC<{ value: string; onChange: (hex: string) => void }> = ({ value, onChange }) => (
    <div className="swatch-picker">
        {LABEL_SWATCHES.map((swatch) => (
            <button
                key={swatch.hex}
                type="button"
                className={`swatch-dot ${value.toLowerCase() === swatch.hex.toLowerCase() ? 'selected' : ''}`}
                style={{ background: swatch.hex }}
                title={swatch.name}
                aria-label={swatch.name}
                onClick={() => onChange(swatch.hex)}
            />
        ))}
        <label className="swatch-custom" title="Custom color">
            <input
                type="color"
                value={value}
                onChange={(event) => onChange(event.target.value)}
                aria-label="Custom color"
            />
            <span aria-hidden="true">+</span>
        </label>
    </div>
);

// One label's option being edited in the manager: color dot (toggles the picker),
// inline-renamable name, and delete. Keeps the picker open state local to the row.
const OptionEditor: React.FC<{
    labelId: string;
    option: { id: string; name: string; color: string };
    actions: LabelActions;
}> = ({ labelId, option, actions }) => {
    const [pickerOpen, setPickerOpen] = useState(false);
    return (
        <div className="label-option-edit">
            <div className="label-option-edit-row">
                <button
                    type="button"
                    className="label-color-dot"
                    style={{ background: option.color }}
                    title="Change color"
                    aria-label={`Change color of ${option.name}`}
                    onClick={() => setPickerOpen((open) => !open)}
                />
                <InlineText
                    className="label-option-name"
                    value={option.name}
                    ariaLabel="Option name"
                    onCommit={(next) => actions.updateOption(labelId, option.id, { name: next })}
                />
                <button
                    type="button"
                    className="icon-btn-sm"
                    title="Delete option"
                    aria-label={`Delete option ${option.name}`}
                    onClick={() => actions.removeOption(labelId, option.id)}
                >
                    ×
                </button>
            </div>
            {pickerOpen && (
                <SwatchPicker
                    value={option.color}
                    onChange={(hex) => {
                        actions.updateOption(labelId, option.id, { color: hex });
                        setPickerOpen(false);
                    }}
                />
            )}
        </div>
    );
};

// One label in the manager: rename, delete, edit its options, and add new ones.
const LabelManagerRow: React.FC<{ label: KanbanLabel; actions: LabelActions }> = ({ label, actions }) => {
    const [newOption, setNewOption] = useState('');
    const [newColor, setNewColor] = useState(defaultOptionColor(label.options.length));

    const addOption = () => {
        const name = newOption.trim();
        if (!name) return;
        actions.addOption(label.id, name, newColor);
        setNewOption('');
        setNewColor(defaultOptionColor(label.options.length + 1));
    };

    return (
        <div className="label-manage-row">
            <div className="label-manage-head">
                <InlineText
                    className="label-manage-name"
                    value={label.name}
                    ariaLabel="Label name"
                    onCommit={(next) => actions.rename(label.id, next)}
                />
                <button
                    type="button"
                    className="icon-btn-sm danger"
                    title="Delete label"
                    aria-label={`Delete label ${label.name}`}
                    onClick={() => actions.remove(label.id)}
                >
                    Delete
                </button>
            </div>
            <div className="label-options">
                {label.options.map((option) => (
                    <OptionEditor key={option.id} labelId={label.id} option={option} actions={actions} />
                ))}
            </div>
            <div className="label-add-option">
                <SwatchPicker value={newColor} onChange={setNewColor} />
                <div className="label-add-option-row">
                    <input
                        className="field-input"
                        placeholder="Add an option…"
                        value={newOption}
                        onChange={(event) => setNewOption(event.target.value)}
                        onKeyDown={(event) => {
                            // Prevent arrow keys from inserting control characters at boundaries
                            const target = event.target as HTMLTextAreaElement | HTMLInputElement;
                            if (target && typeof target.selectionStart === 'number' && typeof target.value === 'string') {
                                if (target.selectionStart === 0 && target.selectionEnd === 0 && event.key === 'ArrowLeft') {
                                    event.preventDefault();
                                    return;
                                }
                                if (
                                    target.selectionStart === target.value.length &&
                                    target.selectionEnd === target.value.length &&
                                    event.key === 'ArrowRight'
                                ) {
                                    event.preventDefault();
                                    return;
                                }
                            }
                            if (event.key === 'Enter') {
                                event.preventDefault();
                                addOption();
                            }
                        }}
                    />
                    <button type="button" className="mini-add-btn" onClick={addOption} disabled={!newOption.trim()}>
                        Add
                    </button>
                </div>
            </div>
        </div>
    );
};

// The board-level label manager (collapsible). Lives in the editor for discovery
// (Asana lets you define a field right from a task) but mutates the whole board.
const LabelManager: React.FC<{ boardLabels: KanbanLabel[]; actions: LabelActions }> = ({ boardLabels, actions }) => {
    const [newLabel, setNewLabel] = useState('');
    const addLabel = () => {
        const name = newLabel.trim();
        if (!name) return;
        actions.create(name);
        setNewLabel('');
    };
    return (
        <div className="label-manager">
            {boardLabels.map((label) => (
                <LabelManagerRow key={label.id} label={label} actions={actions} />
            ))}
            <div className="label-add-label">
                <input
                    className="field-input"
                    placeholder="New label name (e.g. Urgency)…"
                    value={newLabel}
                    onChange={(event) => setNewLabel(event.target.value)}
                    onKeyDown={(event) => {
                        // Prevent arrow keys from inserting control characters at boundaries
                        const target = event.target as HTMLTextAreaElement | HTMLInputElement;
                        if (target && typeof target.selectionStart === 'number' && typeof target.value === 'string') {
                            if (target.selectionStart === 0 && target.selectionEnd === 0 && event.key === 'ArrowLeft') {
                                event.preventDefault();
                                return;
                            }
                            if (
                                target.selectionStart === target.value.length &&
                                target.selectionEnd === target.value.length &&
                                event.key === 'ArrowRight'
                            ) {
                                event.preventDefault();
                                return;
                            }
                        }
                        if (event.key === 'Enter') {
                            event.preventDefault();
                            addLabel();
                        }
                    }}
                />
                <button type="button" className="mini-add-btn" onClick={addLabel} disabled={!newLabel.trim()}>
                    Add label
                </button>
            </div>
        </div>
    );
};

// Compact relative timestamp for a comment ("just now", "5m ago", "3d ago", then a
// date). Uses wall-clock time, which is fine in this browser-rendered component.
const formatCommentTime = (ts: number): string => {
    const diff = Date.now() - ts;
    const minutes = Math.floor(diff / 60000);
    if (minutes < 1) return 'just now';
    if (minutes < 60) return `${minutes}m ago`;
    const hours = Math.floor(minutes / 60);
    if (hours < 24) return `${hours}h ago`;
    const days = Math.floor(hours / 24);
    if (days < 7) return `${days}d ago`;
    return new Date(ts).toLocaleDateString();
};

// One comment with hover edit/delete. Editing swaps the text for a textarea
// committed on Save; all three operations are live (no draft).
const CommentItem: React.FC<{ comment: KanbanComment; actions: CommentActions }> = ({ comment, actions }) => {
    const [editing, setEditing] = useState(false);
    const [draft, setDraft] = useState(comment.text);

    const save = () => {
        const trimmed = draft.trim();
        if (trimmed && trimmed !== comment.text) actions.update(comment.id, trimmed);
        setEditing(false);
    };

    return (
        <div className="comment-item">
            <div className="comment-meta">
                <span className={`comment-author ${comment.author === 'agent' ? 'agent' : ''}`}>
                    {comment.author === 'agent' ? 'Kanban agent' : 'You'}
                </span>
                <span className="comment-time">
                    {formatCommentTime(comment.createdAt)}
                    {comment.updatedAt > comment.createdAt ? ' · edited' : ''}
                </span>
                {!editing && (
                    <span className="comment-actions">
                        <button
                            type="button"
                            className="comment-action"
                            onClick={() => {
                                setDraft(comment.text);
                                setEditing(true);
                            }}
                        >
                            Edit
                        </button>
                        <button type="button" className="comment-action danger" onClick={() => actions.remove(comment.id)}>
                            Delete
                        </button>
                    </span>
                )}
            </div>
            {editing ? (
                <div className="comment-edit">
                    <textarea
                        className="field-textarea comment-textarea"
                        rows={3}
                        autoFocus
                        value={draft}
                        onChange={(event) => setDraft(event.target.value)}
                        onKeyDown={(event) => {
                            // Prevent arrow keys from inserting control characters at boundaries
                            const target = event.target as HTMLTextAreaElement | HTMLInputElement;
                            if (target && typeof target.selectionStart === 'number' && typeof target.value === 'string') {
                                if (target.selectionStart === 0 && target.selectionEnd === 0 && event.key === 'ArrowLeft') {
                                    event.preventDefault();
                                    return;
                                }
                                if (
                                    target.selectionStart === target.value.length &&
                                    target.selectionEnd === target.value.length &&
                                    event.key === 'ArrowRight'
                                ) {
                                    event.preventDefault();
                                    return;
                                }
                            }
                            if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
                                event.preventDefault();
                                save();
                            }
                        }}
                    />
                    <div className="comment-edit-actions">
                        <button type="button" className="comment-action" onClick={() => setEditing(false)}>
                            Cancel
                        </button>
                        <button type="button" className="comment-post-btn" onClick={save} disabled={!draft.trim()}>
                            Save
                        </button>
                    </div>
                </div>
            ) : (
                <p className="comment-text">{comment.text}</p>
            )}
        </div>
    );
};

// The comment thread + composer. Comments post live (their own button), separate
// from the task's Save, mirroring how an Asana comment is its own action.
const CommentThread: React.FC<{ comments: KanbanComment[]; actions: CommentActions }> = ({ comments, actions }) => {
    const [draft, setDraft] = useState('');
    const post = () => {
        const text = draft.trim();
        if (!text) return;
        actions.add(text);
        setDraft('');
    };
    return (
        <>
            <div className="comment-list">
                {comments.map((comment) => (
                    <CommentItem key={comment.id} comment={comment} actions={actions} />
                ))}
            </div>
            <div className="comment-compose">
                <textarea
                    className="field-textarea comment-textarea"
                    rows={2}
                    placeholder={detectPlatform() === 'macos' ? 'Write a comment… (⌘↵ to post)' : 'Write a comment… (Ctrl+Enter to post)'}
                    value={draft}
                    onChange={(event) => setDraft(event.target.value)}
                    onKeyDown={(event) => {
                        // Prevent arrow keys from inserting control characters at boundaries
                        const target = event.target as HTMLTextAreaElement | HTMLInputElement;
                        if (target && typeof target.selectionStart === 'number' && typeof target.value === 'string') {
                            if (target.selectionStart === 0 && target.selectionEnd === 0 && event.key === 'ArrowLeft') {
                                event.preventDefault();
                                return;
                            }
                            if (
                                target.selectionStart === target.value.length &&
                                target.selectionEnd === target.value.length &&
                                event.key === 'ArrowRight'
                            ) {
                                event.preventDefault();
                                return;
                            }
                        }
                        if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
                            event.preventDefault();
                            post();
                        }
                    }}
                />
                <div className="comment-compose-actions">
                    <button type="button" className="comment-post-btn" onClick={post} disabled={!draft.trim()}>
                        Comment
                    </button>
                </div>
            </div>
        </>
    );
};

const CardEditor: React.FC<CardEditorProps> = ({
    card,
    boardLabels,
    labelActions,
    comments,
    commentActions,
    attachments,
    onSave,
    onDelete,
    onClose,
}) => {
    const [title, setTitle] = useState(card?.title ?? '');
    const [description, setDescription] = useState(card?.description ?? '');
    const [subtasks, setSubtasks] = useState<KanbanSubtask[]>(card?.subtasks ?? []);
    const [cardLabels, setCardLabels] = useState<KanbanCardLabel[]>(card?.labels ?? []);
    const [newSubtask, setNewSubtask] = useState('');
    const [showManager, setShowManager] = useState(false);

    // Pending attachments: the working copy of the card's attachments that the
    // user sees in the editor. Add/remove happen here only; the store is updated
    // with the full list on Save (so Cancel/Escape leaves the card's real
    // attachments untouched). Seeded from the card's existing attachments when
    // editing, empty when creating.
    const [pendingAttachments, setPendingAttachments] = useState<Attachment[]>(attachments ?? []);

    // Which image attachment is shown in the full-screen preview overlay (null =
    // none). Set by clicking a thumbnail in the Attachments section.
    const [previewAtt, setPreviewAtt] = useState<Attachment | null>(null);

    // Hidden file input for the Attachments section. The picker is opened by
    // clicking the "Attach" button; files are turned into Attachments and added to
    // the pending list (committed on Save).
    const attachInputRef = useRef<HTMLInputElement>(null);

    // Subtask drag-reorder: index being dragged + the insertion slot (0..length).
    const [dragIndex, setDragIndex] = useState<number | null>(null);
    const [dropIndex, setDropIndex] = useState<number | null>(null);
    const listRef = useRef<HTMLDivElement>(null);

    // Re-seed every draft when a different card is opened without unmounting.
    useEffect(() => {
        setTitle(card?.title ?? '');
        setDescription(card?.description ?? '');
        setSubtasks(card?.subtasks ?? []);
        setCardLabels(card?.labels ?? []);
        setNewSubtask('');
        setPendingAttachments(attachments ?? []);
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [card?.id]);

    useEffect(() => {
        const onKey = (event: KeyboardEvent) => {
            if (event.key === 'Escape') onClose();
        };
        document.addEventListener('keydown', onKey);
        return () => document.removeEventListener('keydown', onKey);
    }, [onClose]);

    // The selected option id for a label, or '' — ignoring selections whose option
    // no longer exists (so a deleted option reads as cleared).
    const selectedOptionId = (label: KanbanLabel): string => {
        const selection = cardLabels.find((entry) => entry.labelId === label.id);
        if (!selection) return '';
        return label.options.some((option) => option.id === selection.optionId) ? selection.optionId : '';
    };

    const setLabelOption = (labelId: string, optionId: string) => {
        setCardLabels((prev) => {
            const others = prev.filter((entry) => entry.labelId !== labelId);
            return optionId ? [...others, { labelId, optionId }] : others;
        });
    };

    // ── subtask draft ops ───────────────────────────────────────────────────────
    const addSubtask = () => {
        const text = newSubtask.trim();
        if (!text) return;
        setSubtasks((prev) => [...prev, { id: createId(), title: text, completed: false }]);
        setNewSubtask('');
    };
    const toggleSubtask = (id: string) =>
        setSubtasks((prev) => prev.map((s) => (s.id === id ? { ...s, completed: !s.completed } : s)));
    const renameSubtask = (id: string, next: string) =>
        setSubtasks((prev) => prev.map((s) => (s.id === id ? { ...s, title: next } : s)));
    const deleteSubtask = (id: string) => setSubtasks((prev) => prev.filter((s) => s.id !== id));
    const moveSubtask = (from: number, insertAt: number) => {
        setSubtasks((prev) => {
            const arr = [...prev];
            const [moved] = arr.splice(from, 1);
            const dest = from < insertAt ? insertAt - 1 : insertAt;
            arr.splice(dest, 0, moved);
            return arr;
        });
    };

    const doneCount = subtasks.filter((s) => s.completed).length;

    // Build Attachment objects from picked files and add them to the pending list
    // (committed to the store on Save). Images get a downscaled JPEG data URL (so
    // the editor shows a thumbnail); non-image files store their full base64 data
    // URL so download and open-in-default-app can recover the bytes. Errors are
    // swallowed (a failed read just skips that file). Works in both edit and
    // create mode — attachments live in editor state until Save.
    const handleAttachFiles = async (files: FileList | null) => {
        if (!files) return;
        const built: Attachment[] = [];
        for (const file of Array.from(files)) {
            try {
                if (isImageFile(file)) {
                    built.push(await fileToAttachment(file));
                } else {
                    built.push(await fileToDataUrlAttachment(file));
                }
            } catch {
                // A read/decode failure just skips this file.
            }
        }
        if (built.length) setPendingAttachments((prev) => [...prev, ...built]);
    };

    // Remove an attachment from the pending list only (it's dropped from the store
    // when Save is clicked; Cancel leaves the original attachment in place).
    const removePendingAttachment = (attachmentId: string) =>
        setPendingAttachments((prev) => prev.filter((att) => att.id !== attachmentId));

    // An image attachment keeps a downscaled JPEG data URL; a file placeholder has an
    // empty dataUrl (only its name was stored). The data: prefix distinguishes a
    // real image from anything else.
    const isImageAttachment = (att: Attachment): boolean => att.dataUrl.startsWith('data:image/');
    const editorAttachments = pendingAttachments;
    const editorImages = editorAttachments.filter(isImageAttachment);
    const editorFiles = editorAttachments.filter((att) => !isImageAttachment(att));

    const save = () => {
        const trimmed = title.trim();
        if (!trimmed) return; // a task must keep a title
        // Drop blank subtasks and any label selection whose label/option is gone.
        const cleanSubtasks = subtasks
            .map((s) => ({ ...s, title: s.title.trim() }))
            .filter((s) => s.title);
        const cleanLabels = cardLabels.filter((entry) => {
            const label = boardLabels.find((l) => l.id === entry.labelId);
            return label?.options.some((option) => option.id === entry.optionId);
        });
        onSave({
            title: trimmed,
            description: description.trim(),
            subtasks: cleanSubtasks,
            labels: cleanLabels,
            attachments: pendingAttachments,
        });
        onClose();
    };

    return (
        <div className="modal-overlay" onMouseDown={onClose}>
            <div
                className="modal task-modal"
                role="dialog"
                aria-modal="true"
                aria-label={card ? 'Edit task' : 'New task'}
                onMouseDown={(event) => event.stopPropagation()}
            >
                <div className="modal-header">
                    <h2>{card ? 'Edit task' : 'New task'}</h2>
                    <button type="button" className="modal-close" aria-label="Close" onClick={onClose}>
                        ×
                    </button>
                </div>
                <div className="modal-body">
                    <label className="field">
                        <span className="field-label">Title</span>
                        <input
                            className="field-input task-title-input"
                            autoFocus
                            placeholder="Task title…"
                            value={title}
                            onChange={(event) => setTitle(event.target.value)}
                            onKeyDown={(event) => {
                                // Prevent arrow keys from inserting control characters at boundaries
                                const target = event.target as HTMLTextAreaElement | HTMLInputElement;
                                if (target && typeof target.selectionStart === 'number' && typeof target.value === 'string') {
                                    if (target.selectionStart === 0 && target.selectionEnd === 0 && event.key === 'ArrowLeft') {
                                        event.preventDefault();
                                        return;
                                    }
                                    if (
                                        target.selectionStart === target.value.length &&
                                        target.selectionEnd === target.value.length &&
                                        event.key === 'ArrowRight'
                                    ) {
                                        event.preventDefault();
                                        return;
                                    }
                                }
                                if (event.key === 'Enter') {
                                    event.preventDefault();
                                    save();
                                }
                            }}
                        />
                    </label>

                    <label className="field">
                        <span className="field-label">Description</span>
                        <textarea
                            className="field-textarea"
                            rows={5}
                            placeholder="Add more detail…"
                            value={description}
                            onChange={(event) => setDescription(event.target.value)}
                        />
                    </label>

                    {/* ── Labels ─────────────────────────────────────────────── */}
                    <section className="task-section">
                        <div className="task-section-head">
                            <span className="field-label">Labels</span>
                            <button
                                type="button"
                                className="task-section-action"
                                aria-expanded={showManager}
                                onClick={() => setShowManager((open) => !open)}
                            >
                                {showManager ? 'Done managing' : 'Manage labels'}
                            </button>
                        </div>

                        {boardLabels.length === 0 && !showManager ? (
                            <p className="task-empty-hint">
                                No labels yet.{' '}
                                <button type="button" className="link-btn" onClick={() => setShowManager(true)}>
                                    Create one
                                </button>{' '}
                                to tag this task.
                            </p>
                        ) : (
                            <div className="task-label-rows">
                                {boardLabels.map((label) => {
                                    const optionId = selectedOptionId(label);
                                    const option = label.options.find((o) => o.id === optionId);
                                    const chipStyle = option
                                        ? { background: option.color, color: readableTextOn(option.color), borderColor: 'transparent' }
                                        : undefined;
                                    return (
                                        <div className="task-label-row" key={label.id}>
                                            <span className="task-label-name">{label.name}</span>
                                            <div className="task-label-select-wrap">
                                                <select
                                                    className="task-label-select"
                                                    style={chipStyle}
                                                    value={optionId}
                                                    aria-label={`${label.name} value`}
                                                    disabled={label.options.length === 0}
                                                    onChange={(event) => setLabelOption(label.id, event.target.value)}
                                                >
                                                    <option value="">
                                                        {label.options.length === 0 ? 'No options yet' : 'None'}
                                                    </option>
                                                    {label.options.map((o) => (
                                                        <option
                                                            key={o.id}
                                                            value={o.id}
                                                            style={{ background: o.color, color: readableTextOn(o.color) }}
                                                        >
                                                            {o.name}
                                                        </option>
                                                    ))}
                                                </select>
                                                <span
                                                    className="task-label-caret"
                                                    aria-hidden="true"
                                                    style={option ? { color: readableTextOn(option.color) } : undefined}
                                                >
                                                    ▾
                                                </span>
                                            </div>
                                        </div>
                                    );
                                })}
                            </div>
                        )}

                        {showManager && <LabelManager boardLabels={boardLabels} actions={labelActions} />}
                    </section>

                    {/* ── Subtasks ───────────────────────────────────────────── */}
                    <section className="task-section">
                        <div className="task-section-head">
                            <span className="field-label">Subtasks</span>
                            {subtasks.length > 0 && (
                                <span className="task-subtask-progress">
                                    {doneCount}/{subtasks.length}
                                </span>
                            )}
                        </div>

                        <div className="subtask-list" ref={listRef}>
                            {subtasks.map((subtask, index) => (
                                <React.Fragment key={subtask.id}>
                                    {dragIndex !== null && dropIndex === index && <div className="subtask-drop-line" />}
                                    <div
                                        className={`subtask-row ${dragIndex === index ? 'dragging' : ''}`}
                                        onDragEnter={(event) => {
                                            if (dragIndex === null) return;
                                            event.preventDefault();
                                        }}
                                        onDragOver={(event) => {
                                            if (dragIndex === null) return;
                                            event.preventDefault();
                                            const rect = event.currentTarget.getBoundingClientRect();
                                            const after = event.clientY > rect.top + rect.height / 2;
                                            setDropIndex(after ? index + 1 : index);
                                        }}
                                        onDrop={(event) => {
                                            if (dragIndex === null) return;
                                            event.preventDefault();
                                            moveSubtask(dragIndex, dropIndex ?? index);
                                            setDragIndex(null);
                                            setDropIndex(null);
                                        }}
                                    >
                                        <span
                                            className="subtask-grip"
                                            draggable
                                            title="Drag to reorder"
                                            aria-hidden="true"
                                            onDragStart={(event) => {
                                                event.dataTransfer.effectAllowed = 'move';
                                                event.dataTransfer.setData('text/plain', subtask.id);
                                                setDragIndex(index);
                                            }}
                                            onDragEnd={() => {
                                                setDragIndex(null);
                                                setDropIndex(null);
                                            }}
                                        >
                                            ⠿
                                        </span>
                                        <button
                                            type="button"
                                            className={`subtask-check ${subtask.completed ? 'checked' : ''}`}
                                            role="checkbox"
                                            aria-checked={subtask.completed}
                                            aria-label={subtask.completed ? 'Mark not done' : 'Mark done'}
                                            onClick={() => toggleSubtask(subtask.id)}
                                        >
                                            <svg width="11" height="11" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                                                <path
                                                    d="M3.5 8.5 6.5 11.5 12.5 5"
                                                    stroke="currentColor"
                                                    strokeWidth="2"
                                                    strokeLinecap="round"
                                                    strokeLinejoin="round"
                                                />
                                            </svg>
                                        </button>
                                        <InlineText
                                            className={`subtask-title ${subtask.completed ? 'done' : ''}`}
                                            value={subtask.title}
                                            ariaLabel="Subtask"
                                            multiline
                                            onCommit={(next) => renameSubtask(subtask.id, next)}
                                        />
                                        <button
                                            type="button"
                                            className="icon-btn-sm"
                                            title="Delete subtask"
                                            aria-label="Delete subtask"
                                            onClick={() => deleteSubtask(subtask.id)}
                                        >
                                            ×
                                        </button>
                                    </div>
                                </React.Fragment>
                            ))}
                            {dragIndex !== null && dropIndex === subtasks.length && <div className="subtask-drop-line" />}
                        </div>

                        <div className="subtask-add">
                            <input
                                className="field-input"
                                placeholder="Add a subtask…"
                                value={newSubtask}
                                onChange={(event) => setNewSubtask(event.target.value)}
                                onKeyDown={(event) => {
                                    // Prevent arrow keys from inserting control characters at boundaries
                                    const target = event.target as HTMLTextAreaElement | HTMLInputElement;
                                    if (target && typeof target.selectionStart === 'number' && typeof target.value === 'string') {
                                        if (target.selectionStart === 0 && target.selectionEnd === 0 && event.key === 'ArrowLeft') {
                                            event.preventDefault();
                                            return;
                                        }
                                        if (
                                            target.selectionStart === target.value.length &&
                                            target.selectionEnd === target.value.length &&
                                            event.key === 'ArrowRight'
                                        ) {
                                            event.preventDefault();
                                            return;
                                        }
                                    }
                                    if (event.key === 'Enter') {
                                        event.preventDefault();
                                        addSubtask();
                                    }
                                }}
                            />
                            <button type="button" className="mini-add-btn" onClick={addSubtask} disabled={!newSubtask.trim()}>
                                Add
                            </button>
                        </div>
                    </section>

                    {/* ── Attachments ─────────────────────────────────────── */}
                    <section className="task-section task-section-attachments">
                        <div className="task-section-head">
                            <span className="field-label">Attachments</span>
                            {editorAttachments.length > 0 && (
                                <span className="task-subtask-progress">{editorAttachments.length}</span>
                            )}
                        </div>
                        <>
                            {editorAttachments.length > 0 && (
                                <div className="task-attachments">
                                    {editorImages.map((att) => (
                                        <div
                                            key={att.id}
                                            className="task-attachment-thumb"
                                            title="Click to preview"
                                            onClick={() => setPreviewAtt(att)}
                                        >
                                            <img src={att.dataUrl} alt={att.name} />
                                            <button
                                                type="button"
                                                className="task-attachment-remove"
                                                aria-label={`Remove ${att.name}`}
                                                title={`Remove ${att.name}`}
                                                onClick={(event) => {
                                                    event.stopPropagation();
                                                    removePendingAttachment(att.id);
                                                }}
                                            >
                                                ×
                                            </button>
                                        </div>
                                    ))}
                                    {editorFiles.map((att) => (
                                        <span key={att.id} className="task-attachment-chip" title={att.name}>
                                            <svg width="12" height="12" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                                                <path
                                                    d="M3.5 1.5h6L12.5 4.5v10a.5.5 0 0 1-.5.5h-8.5a.5.5 0 0 1-.5-.5v-12a.5.5 0 0 1 .5-.5z"
                                                    stroke="currentColor"
                                                    strokeWidth="1.2"
                                                    strokeLinejoin="round"
                                                />
                                                <path d="M9 1.5V4.5h3" stroke="currentColor" strokeWidth="1.2" strokeLinejoin="round" />
                                            </svg>
                                            <span className="task-attachment-chip-name">{att.name}</span>
                                            {attachmentHasData(att) && (
                                                <>
                                                    <button
                                                        type="button"
                                                        className="task-attachment-action"
                                                        aria-label={`Open ${att.name}`}
                                                        title="Open in default app"
                                                        onClick={() => void openAttachment(att)}
                                                    >
                                                        <svg width="12" height="12" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                                                            <path d="M6 3.5H4a.5.5 0 0 0-.5.5v8a.5.5 0 0 0 .5.5h8a.5.5 0 0 0 .5-.5v-2" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" strokeLinejoin="round" />
                                                            <path d="M8.5 3.5h4v4M12.5 3.5 7 9" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" strokeLinejoin="round" />
                                                        </svg>
                                                    </button>
                                                    <button
                                                        type="button"
                                                        className="task-attachment-action"
                                                        aria-label={`Download ${att.name}`}
                                                        title="Download to Downloads folder"
                                                        onClick={() => void downloadAttachment(att)}
                                                    >
                                                        <svg width="12" height="12" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                                                            <path d="M8 2v8M4.5 7.5 8 11l3.5-3.5M3 13.5h10" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" />
                                                        </svg>
                                                    </button>
                                                </>
                                            )}
                                            <button
                                                type="button"
                                                className="task-attachment-chip-remove"
                                                aria-label={`Remove ${att.name}`}
                                                title={`Remove ${att.name}`}
                                                onClick={() => removePendingAttachment(att.id)}
                                            >
                                                ×
                                            </button>
                                        </span>
                                    ))}
                                </div>
                            )}
                            <div className="task-attachment-add">
                                <button
                                    type="button"
                                    className="mini-add-btn"
                                    onClick={() => attachInputRef.current?.click()}
                                >
                                    Attach image or file
                                </button>
                                <input
                                    ref={attachInputRef}
                                    type="file"
                                    multiple
                                    className="kanban-card-file-input"
                                    onChange={(event) => {
                                        void handleAttachFiles(event.target.files);
                                        event.target.value = '';
                                    }}
                                />
                            </div>
                        </>
                    </section>

                    {/* ── Comments ───────────────────────────────────────────── */}
                    <section className="task-section task-section-comments">
                        <div className="task-section-head">
                            <span className="field-label">Comments</span>
                            {card && comments && comments.length > 0 && (
                                <span className="task-subtask-progress">{comments.length}</span>
                            )}
                        </div>
                        {card && commentActions ? (
                            <CommentThread comments={comments ?? []} actions={commentActions} />
                        ) : (
                            <p className="task-empty-hint">Save the task first to start a comment thread.</p>
                        )}
                    </section>
                </div>

                <div className="modal-footer">
                    {onDelete ? (
                        <button
                            type="button"
                            className="modal-reset kanban-card-editor-delete"
                            onClick={() => {
                                onDelete();
                                onClose();
                            }}
                        >
                            Delete task
                        </button>
                    ) : (
                        <span className="kanban-card-editor-delete" />
                    )}
                    <div className="modal-footer-right">
                        <button type="button" className="modal-cancel" onClick={onClose}>
                            Cancel
                        </button>
                        <button type="button" className="modal-save" onClick={save} disabled={!title.trim()}>
                            {card ? 'Save' : 'Add task'}
                        </button>
                    </div>
                </div>
            </div>
            {previewAtt && (
                <AttachmentPreview
                    src={previewAtt.dataUrl}
                    name={previewAtt.name}
                    onClose={() => setPreviewAtt(null)}
                />
            )}
        </div>
    );
};

export default CardEditor;
