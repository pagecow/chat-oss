import React, { useEffect, useState } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import ConfirmDialog from '../components/ConfirmDialog';
import { appDataDir, fileManagerName, hasDesktopBridge, revealInFinder } from '../lib/desktop';
import { saveFileDialog } from '../lib/fileApi';
import { driveExportTo, driveMove, driveReadFile, driveRemove, type DriveEntry } from '../lib/driveApi';
import {
    backupChipFor,
    driveAbsolutePath,
    formatBytes,
    joinDrivePath,
    parentPathOf,
    previewKindFor,
    TRASH_RETENTION_DAYS,
} from './driveLogic';

// The Files app's Detail pane (design doc §5): preview + rename/move/delete,
// Export to disk…, Reveal in Finder/Explorer, and per-file Exclude from
// backup. A trusted built-in section, so — like the rest of the Drive app —
// this calls driveApi/fileApi/desktop directly rather than through the .aip
// bridge's capability gate.

const FILES_APP_ID = 'com.chatoss.files';
const FILES_APP_NAME = 'Drive';

const CloseIcon: React.FC = () => (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <path d="M3.5 3.5l9 9M12.5 3.5l-9 9" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
    </svg>
);

interface DriveDetailProps {
    containerId: string;
    entry: DriveEntry;
    onClose: () => void;
    /** Called after a mutation that changes the listing (rename/move/delete) —
     *  the parent refreshes the list + sidebar usage. */
    onChanged: () => void;
    /** Called after a rename/move so the parent can keep tracking the SAME
     *  file at its new path (or drop the selection if it moved out of view). */
    onRenamed: (newPath: string) => void;
    onDeleted: () => void;
}

const DriveDetail: React.FC<DriveDetailProps> = ({ containerId, entry, onClose, onChanged, onRenamed, onDeleted }) => {
    const [renaming, setRenaming] = useState(false);
    const [nameDraft, setNameDraft] = useState(entry.name);
    const [movingOpen, setMovingOpen] = useState(false);
    const [moveDraft, setMoveDraft] = useState(parentPathOf(entry.path));
    const [confirmDelete, setConfirmDelete] = useState(false);
    const [busy, setBusy] = useState(false);
    const [note, setNote] = useState<string | null>(null);

    // Preview content: reloaded whenever the selected file changes.
    const previewKind = previewKindFor(entry);
    const [previewText, setPreviewText] = useState<string | null>(null);
    const [previewDataUrl, setPreviewDataUrl] = useState<string | null>(null);
    const [previewError, setPreviewError] = useState<string | null>(null);
    const [previewLoading, setPreviewLoading] = useState(false);

    useEffect(() => {
        setRenaming(false);
        setNameDraft(entry.name);
        setMovingOpen(false);
        setMoveDraft(parentPathOf(entry.path));
        setNote(null);
        setPreviewText(null);
        setPreviewDataUrl(null);
        setPreviewError(null);
        if (previewKind === 'none') return;
        let cancelled = false;
        setPreviewLoading(true);
        const binary = previewKind === 'image' || previewKind === 'pdf';
        void driveReadFile(containerId, entry.path, { binary })
            .then((data) => {
                if (cancelled) return;
                if (binary) {
                    setPreviewDataUrl(`data:${entry.mime || 'application/octet-stream'};base64,${data}`);
                } else {
                    setPreviewText(data);
                }
            })
            .catch((err: unknown) => {
                if (cancelled) return;
                setPreviewError(err instanceof Error ? err.message : String(err));
            })
            .finally(() => {
                if (!cancelled) setPreviewLoading(false);
            });
        return () => {
            cancelled = true;
        };
        // Re-run only when the selected file itself changes.
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [containerId, entry.path]);

    const runRename = async () => {
        const trimmed = nameDraft.trim();
        if (!trimmed || trimmed === entry.name) {
            setRenaming(false);
            return;
        }
        setBusy(true);
        setNote(null);
        try {
            const newPath = joinDrivePath(parentPathOf(entry.path), trimmed);
            await driveMove(containerId, entry.path, newPath);
            setRenaming(false);
            onRenamed(newPath);
            onChanged();
        } catch (err) {
            setNote(err instanceof Error ? err.message : String(err));
        } finally {
            setBusy(false);
        }
    };

    const runMove = async () => {
        const destDir = moveDraft.trim().replace(/^\/+|\/+$/g, '');
        setBusy(true);
        setNote(null);
        try {
            const newPath = joinDrivePath(destDir, entry.name);
            await driveMove(containerId, entry.path, newPath);
            setMovingOpen(false);
            onRenamed(newPath);
            onChanged();
        } catch (err) {
            setNote(err instanceof Error ? err.message : String(err));
        } finally {
            setBusy(false);
        }
    };

    const runDelete = async () => {
        setBusy(true);
        try {
            await driveRemove(containerId, entry.path);
            setConfirmDelete(false);
            onDeleted();
        } catch (err) {
            setNote(err instanceof Error ? err.message : String(err));
            setConfirmDelete(false);
        } finally {
            setBusy(false);
        }
    };

    const runExport = async () => {
        setNote(null);
        try {
            const dest = await saveFileDialog({
                appId: FILES_APP_ID,
                appName: FILES_APP_NAME,
                justification: `Save "${entry.name}" from ChatOSS Drive to your computer.`,
                builtIn: true,
                defaultPath: entry.name,
            });
            if (!dest) return; // cancelled
            await driveExportTo(containerId, entry.path, dest);
            setNote(`Saved to ${dest}`);
        } catch (err) {
            setNote(err instanceof Error ? err.message : String(err));
        }
    };

    const runReveal = async () => {
        setNote(null);
        try {
            const dataDir = await appDataDir();
            if (!dataDir) throw new Error('Reveal needs the desktop app.');
            await revealInFinder(driveAbsolutePath(dataDir, containerId, entry.path));
        } catch (err) {
            setNote(err instanceof Error ? err.message : String(err));
        }
    };

    const chip = backupChipFor(entry.backupState);

    return (
        <aside className="drive-detail">
            <div className="drive-detail-header">
                {renaming ? (
                    <input
                        className="drive-rename-input"
                        autoFocus
                        value={nameDraft}
                        disabled={busy}
                        onChange={(event) => setNameDraft(event.target.value)}
                        onKeyDown={(event) => {
                            if (event.key === 'Enter') void runRename();
                            if (event.key === 'Escape') setRenaming(false);
                        }}
                        onBlur={() => void runRename()}
                    />
                ) : (
                    <h2 className="drive-detail-name" title={entry.name}>
                        {entry.name}
                    </h2>
                )}
                <button type="button" className="drive-detail-close" aria-label="Close" onClick={onClose}>
                    <CloseIcon />
                </button>
            </div>

            <div className="drive-detail-preview">
                {entry.kind === 'dir' ? (
                    <div className="drive-preview-empty">This is a folder.</div>
                ) : previewKind === 'none' ? (
                    <div className="drive-preview-empty">No preview available for this file type.</div>
                ) : previewLoading ? (
                    <div className="drive-preview-empty">Loading preview…</div>
                ) : previewError ? (
                    <div className="drive-preview-empty drive-preview-empty--error">Couldn't load preview: {previewError}</div>
                ) : previewKind === 'image' && previewDataUrl ? (
                    <img className="drive-preview-image" src={previewDataUrl} alt={entry.name} />
                ) : previewKind === 'pdf' && previewDataUrl ? (
                    <embed className="drive-preview-pdf" src={previewDataUrl} type="application/pdf" />
                ) : previewKind === 'markdown' && previewText != null ? (
                    <div className="drive-preview-markdown">
                        <ReactMarkdown remarkPlugins={[remarkGfm]}>{previewText}</ReactMarkdown>
                    </div>
                ) : previewKind === 'json' && previewText != null ? (
                    <pre className="drive-preview-text">
                        {(() => {
                            try {
                                return JSON.stringify(JSON.parse(previewText), null, 2);
                            } catch {
                                return previewText;
                            }
                        })()}
                    </pre>
                ) : previewText != null ? (
                    <pre className="drive-preview-text">{previewText}</pre>
                ) : null}
            </div>

            <dl className="drive-detail-meta">
                <div>
                    <dt>Kind</dt>
                    <dd>{entry.kind === 'dir' ? 'Folder' : entry.mime || 'File'}</dd>
                </div>
                {entry.kind === 'file' && (
                    <div>
                        <dt>Size</dt>
                        <dd>{formatBytes(entry.size)}</dd>
                    </div>
                )}
                <div>
                    <dt>Modified</dt>
                    <dd>{new Date(entry.updatedAt).toLocaleString()}</dd>
                </div>
                <div>
                    <dt>Backup</dt>
                    <dd>
                        <span className={`drive-chip drive-chip--${chip.tone}`}>{chip.label}</span>
                    </dd>
                </div>
            </dl>

            {note && <p className="drive-detail-note">{note}</p>}

            <div className="drive-detail-actions">
                <button type="button" className="drive-btn" disabled={busy} onClick={() => setRenaming(true)}>
                    Rename
                </button>
                <button type="button" className="drive-btn" disabled={busy} onClick={() => setMovingOpen((v) => !v)}>
                    Move…
                </button>
                {entry.kind === 'file' && hasDesktopBridge() && (
                    <button type="button" className="drive-btn" disabled={busy} onClick={() => void runExport()}>
                        Export to disk…
                    </button>
                )}
                {hasDesktopBridge() && (
                    <button type="button" className="drive-btn" disabled={busy} onClick={() => void runReveal()}>
                        Reveal in {fileManagerName()}
                    </button>
                )}
                <button type="button" className="drive-btn drive-btn--danger" disabled={busy} onClick={() => setConfirmDelete(true)}>
                    Delete
                </button>
            </div>

            {entry.kind === 'file' && (
                <div className="drive-detail-backup-exclude">
                    <label
                        className="drive-detail-exclude-toggle"
                        title="Coming soon — driveApi.ts doesn't yet expose a way to change a file's backup state (docs/drive-design.md §4 has no setBackupState call). Wiring this up is a small backend addition, not a UI change."
                    >
                        <input type="checkbox" checked={entry.backupState === 'excluded'} disabled readOnly />
                        Exclude from backup
                    </label>
                </div>
            )}

            {movingOpen && (
                <div className="drive-move-panel">
                    <label>
                        Move to folder (path from the container root; empty = root)
                        <input
                            value={moveDraft}
                            disabled={busy}
                            placeholder="e.g. reports/2026"
                            onChange={(event) => setMoveDraft(event.target.value)}
                            onKeyDown={(event) => event.key === 'Enter' && void runMove()}
                        />
                    </label>
                    <div className="drive-move-actions">
                        <button type="button" className="drive-btn" disabled={busy} onClick={() => setMovingOpen(false)}>
                            Cancel
                        </button>
                        <button type="button" className="drive-btn primary" disabled={busy} onClick={() => void runMove()}>
                            Move
                        </button>
                    </div>
                </div>
            )}

            <ConfirmDialog
                open={confirmDelete}
                title={`Move "${entry.name}" to Trash?`}
                message={`It'll be kept in Trash for ${TRASH_RETENTION_DAYS} days before being eligible for permanent deletion — you can restore it until then.`}
                confirmLabel="Move to Trash"
                danger
                busy={busy}
                onConfirm={() => void runDelete()}
                onCancel={() => setConfirmDelete(false)}
            />
        </aside>
    );
};

export default DriveDetail;
