import React, { useState } from 'react';
import type { DriveEntry } from '../lib/driveApi';
import {
    backupChipFor,
    breadcrumbSegments,
    formatBytes,
    isDrivePathInside,
    kindLabel,
    sortDriveEntries,
    type DriveSortDirection,
    type DriveSortKey,
} from './driveLogic';

// The Files app's main column (design doc §5): breadcrumb + a sortable list
// (name / kind / size / modified / backup state) with drag-to-move within the
// container. Folders navigate on double-click; single-click selects (opens
// the Detail pane); dragging a row onto a folder row (or a breadcrumb crumb)
// moves it there.

const FolderIcon: React.FC = () => (
    <svg width="15" height="15" viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <path
            d="M2 4.5A1.25 1.25 0 0 1 3.25 3.25h2.79c.3 0 .58.12.79.33l.83.84c.21.21.49.33.79.33H12.75A1.25 1.25 0 0 1 14 6v6.25a1.25 1.25 0 0 1-1.25 1.25H3.25A1.25 1.25 0 0 1 2 12.25V4.5Z"
            stroke="currentColor"
            strokeWidth="1.2"
            strokeLinejoin="round"
        />
    </svg>
);

const FileIcon: React.FC = () => (
    <svg width="15" height="15" viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <path
            d="M4 2.5h5.5L12.5 5.5V13a.75.75 0 0 1-.75.75H4A.75.75 0 0 1 3.25 13V3.25A.75.75 0 0 1 4 2.5Z"
            stroke="currentColor"
            strokeWidth="1.2"
            strokeLinejoin="round"
        />
        <path d="M9.3 2.6V5.5h2.9" stroke="currentColor" strokeWidth="1.2" strokeLinejoin="round" />
    </svg>
);

const SortArrow: React.FC<{ direction: DriveSortDirection }> = ({ direction }) => (
    <span className={`drive-sort-arrow ${direction}`} aria-hidden="true">
        ▾
    </span>
);

const dateLabel = (ms: number): string => {
    if (!ms) return '—';
    const d = new Date(ms);
    return d.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
};

interface DriveListProps {
    /** The root crumb's own label — the app's name, or "Shared". */
    rootLabel: string;
    path: string;
    onNavigate: (path: string) => void;
    entries: DriveEntry[];
    loading: boolean;
    error: string | null;
    selectedPath: string | null;
    onSelect: (entry: DriveEntry) => void;
    onOpenFolder: (path: string) => void;
    /** Undefined disables drag-to-move entirely (e.g. a read-only scope). */
    onMove?: (fromPath: string, toDirPath: string) => void;
    onCreateFolder?: () => void;
    /** True while the inline "New Folder" name input is open. */
    creatingFolder?: boolean;
    onSubmitNewFolder?: (name: string) => void;
    onCancelNewFolder?: () => void;
    /** A failed action (create/move) — shown as a dismissible strip. Tauri's
     *  WKWebView has no alert(), so this is the ONLY way the user sees it. */
    actionError?: string | null;
    onDismissActionError?: () => void;
    onRefresh: () => void;
}

const DriveList: React.FC<DriveListProps> = ({
    creatingFolder = false,
    onSubmitNewFolder,
    onCancelNewFolder,
    actionError = null,
    onDismissActionError,
    rootLabel,
    path,
    onNavigate,
    entries,
    loading,
    error,
    selectedPath,
    onSelect,
    onOpenFolder,
    onMove,
    onCreateFolder,
    onRefresh,
}) => {
    const [sortKey, setSortKey] = useState<DriveSortKey>('name');
    const [sortDir, setSortDir] = useState<DriveSortDirection>('asc');
    const [dragPath, setDragPath] = useState<string | null>(null);
    const [dropTargetPath, setDropTargetPath] = useState<string | null>(null);

    const changeSort = (key: DriveSortKey) => {
        if (key === sortKey) {
            setSortDir((dir) => (dir === 'asc' ? 'desc' : 'asc'));
        } else {
            setSortKey(key);
            setSortDir('asc');
        }
    };

    const sorted = sortDriveEntries(entries, sortKey, sortDir);
    const crumbs = breadcrumbSegments(path);

    const header = (key: DriveSortKey, label: string, className: string) => (
        <button type="button" className={`drive-col ${className}`} onClick={() => changeSort(key)}>
            {label}
            {sortKey === key && <SortArrow direction={sortDir} />}
        </button>
    );

    const canDrop = (targetDirPath: string): boolean => {
        if (!onMove || !dragPath) return false;
        // Refuse dropping a folder into itself/its own descendant, and refuse
        // a no-op drop (same directory it's already in).
        if (isDrivePathInside(targetDirPath, dragPath)) return false;
        const currentDir = dragPath.includes('/') ? dragPath.slice(0, dragPath.lastIndexOf('/')) : '';
        return targetDirPath !== currentDir;
    };

    return (
        <main className="drive-main">
            <div className="drive-main-drag" data-tauri-drag-region />
            <div className="drive-breadcrumb">
                <button
                    type="button"
                    className={`drive-crumb ${path === '' ? 'active' : ''}`}
                    onClick={() => onNavigate('')}
                    onDragOver={(event) => {
                        if (!canDrop('')) return;
                        event.preventDefault();
                        setDropTargetPath('');
                    }}
                    onDragLeave={() => setDropTargetPath((p) => (p === '' ? null : p))}
                    onDrop={(event) => {
                        event.preventDefault();
                        if (dragPath && onMove && canDrop('')) onMove(dragPath, '');
                        setDropTargetPath(null);
                        setDragPath(null);
                    }}
                    data-drop-active={dropTargetPath === ''}
                >
                    {rootLabel}
                </button>
                {crumbs.map((crumb, index) => (
                    <React.Fragment key={crumb.path}>
                        <span className="drive-crumb-sep" aria-hidden="true">
                            /
                        </span>
                        <button
                            type="button"
                            className={`drive-crumb ${index === crumbs.length - 1 ? 'active' : ''}`}
                            onClick={() => onNavigate(crumb.path)}
                            onDragOver={(event) => {
                                if (!canDrop(crumb.path)) return;
                                event.preventDefault();
                                setDropTargetPath(crumb.path);
                            }}
                            onDragLeave={() => setDropTargetPath((p) => (p === crumb.path ? null : p))}
                            onDrop={(event) => {
                                event.preventDefault();
                                if (dragPath && onMove && canDrop(crumb.path)) onMove(dragPath, crumb.path);
                                setDropTargetPath(null);
                                setDragPath(null);
                            }}
                            data-drop-active={dropTargetPath === crumb.path}
                        >
                            {crumb.name}
                        </button>
                    </React.Fragment>
                ))}
                <span className="drive-toolbar-spacer" />
                {onCreateFolder && !creatingFolder && (
                    <button type="button" className="drive-btn" onClick={onCreateFolder}>
                        New Folder
                    </button>
                )}
                {creatingFolder && (
                    <input
                        className="drive-newfolder-input"
                        autoFocus
                        placeholder="Folder name"
                        aria-label="New folder name"
                        onKeyDown={(e) => {
                            if (e.key === 'Enter') onSubmitNewFolder?.(e.currentTarget.value);
                            else if (e.key === 'Escape') onCancelNewFolder?.();
                        }}
                        onBlur={(e) => {
                            // Committing on blur means a click straight into the
                            // list still creates the folder the user just named,
                            // instead of silently discarding it.
                            const value = e.currentTarget.value.trim();
                            if (value) onSubmitNewFolder?.(value);
                            else onCancelNewFolder?.();
                        }}
                    />
                )}
                <button type="button" className="drive-btn" onClick={onRefresh} title="Refresh" aria-label="Refresh">
                    ↻
                </button>
            </div>

            {actionError && (
                <div className="drive-action-error" role="alert">
                    <span>{actionError}</span>
                    <button type="button" className="drive-error-dismiss" onClick={onDismissActionError} aria-label="Dismiss">
                        ✕
                    </button>
                </div>
            )}

            <div className="drive-table">
                <div className="drive-row drive-row--head">
                    {header('name', 'Name', 'drive-col--name')}
                    {header('kind', 'Kind', 'drive-col--kind')}
                    {header('size', 'Size', 'drive-col--size')}
                    {header('updatedAt', 'Modified', 'drive-col--modified')}
                    {header('backupState', 'Backup', 'drive-col--backup')}
                </div>
                <div className="drive-table-scroll">
                    {error ? (
                        <div className="drive-empty-state drive-empty-state--error">Couldn't load this folder: {error}</div>
                    ) : loading && entries.length === 0 ? (
                        <div className="drive-empty-state">Loading…</div>
                    ) : sorted.length === 0 ? (
                        <div className="drive-empty-state">Nothing here yet.</div>
                    ) : (
                        sorted.map((entry) => {
                            const chip = backupChipFor(entry.backupState);
                            const isDir = entry.kind === 'dir';
                            const dropActive = isDir && dropTargetPath === entry.path;
                            return (
                                <div
                                    key={entry.path}
                                    className={`drive-row ${selectedPath === entry.path ? 'selected' : ''} ${
                                        dropActive ? 'drop-active' : ''
                                    }`}
                                    role="row"
                                    tabIndex={0}
                                    draggable={!!onMove}
                                    onDragStart={(event) => {
                                        event.dataTransfer.effectAllowed = 'move';
                                        event.dataTransfer.setData('text/plain', entry.path);
                                        setDragPath(entry.path);
                                    }}
                                    onDragEnd={() => {
                                        setDragPath(null);
                                        setDropTargetPath(null);
                                    }}
                                    onDragOver={(event) => {
                                        if (!isDir || !canDrop(entry.path)) return;
                                        event.preventDefault();
                                        setDropTargetPath(entry.path);
                                    }}
                                    onDragLeave={() => setDropTargetPath((p) => (p === entry.path ? null : p))}
                                    onDrop={(event) => {
                                        event.preventDefault();
                                        if (isDir && dragPath && onMove && canDrop(entry.path)) onMove(dragPath, entry.path);
                                        setDropTargetPath(null);
                                        setDragPath(null);
                                    }}
                                    onClick={() => onSelect(entry)}
                                    onDoubleClick={() => isDir && onOpenFolder(entry.path)}
                                    onKeyDown={(event) => {
                                        if (event.key === 'Enter') isDir ? onOpenFolder(entry.path) : onSelect(entry);
                                    }}
                                >
                                    <span className="drive-cell drive-col--name">
                                        <span className="drive-row-icon">{isDir ? <FolderIcon /> : <FileIcon />}</span>
                                        {entry.name}
                                    </span>
                                    <span className="drive-cell drive-col--kind">{kindLabel(entry)}</span>
                                    <span className="drive-cell drive-col--size">{isDir ? '—' : formatBytes(entry.size)}</span>
                                    <span className="drive-cell drive-col--modified">{dateLabel(entry.updatedAt)}</span>
                                    <span className="drive-cell drive-col--backup">
                                        <span className={`drive-chip drive-chip--${chip.tone}`}>{chip.label}</span>
                                    </span>
                                </div>
                            );
                        })
                    )}
                </div>
            </div>
        </main>
    );
};

export default DriveList;
