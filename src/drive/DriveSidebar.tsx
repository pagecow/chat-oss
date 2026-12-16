import React from 'react';
import type { DriveUsageResult } from '../lib/driveApi';
import { formatBytes, type DriveSidebarAppRow } from './driveLogic';

// The Files app's sidebar (design doc §5): one row per app that has a Drive
// container, then Shared, then Trash. Selecting a row scopes the main list to
// that container — the whole point of the feature is that an app writes a
// file and the user finds it here under that app's NAME, so app rows always
// lead with the app's own icon, not a generic file glyph.

export type DriveScope =
    | { kind: 'app'; containerId: string; name: string }
    | { kind: 'shared' }
    | { kind: 'trash' }
    | { kind: 'backup' };

const scopeKey = (scope: DriveScope): string => (scope.kind === 'app' ? `app:${scope.containerId}` : scope.kind);

const AppFallbackGlyph: React.FC<{ letter: string }> = ({ letter }) => (
    <span className="drive-side-fallback-icon" aria-hidden="true">
        {letter.slice(0, 1).toUpperCase()}
    </span>
);

const SharedGlyph: React.FC = () => (
    <svg width="15" height="15" viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <circle cx="4" cy="8" r="1.9" stroke="currentColor" strokeWidth="1.3" />
        <circle cx="12" cy="3.6" r="1.9" stroke="currentColor" strokeWidth="1.3" />
        <circle cx="12" cy="12.4" r="1.9" stroke="currentColor" strokeWidth="1.3" />
        <path d="M5.6 7.1 10.4 4.5M5.6 8.9l4.8 2.6" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
    </svg>
);

const TrashGlyph: React.FC = () => (
    <svg width="15" height="15" viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <path
            d="M3 4.5h10M6.5 4.5V3a1 1 0 0 1 1-1h1a1 1 0 0 1 1 1v1.5M4.5 4.5l.6 8.4a1 1 0 0 0 1 .9h3.8a1 1 0 0 0 1-.9l.6-8.4"
            stroke="currentColor"
            strokeWidth="1.3"
            strokeLinecap="round"
            strokeLinejoin="round"
        />
    </svg>
);

interface DriveSidebarProps {
    appRows: DriveSidebarAppRow[];
    shared: DriveUsageResult;
    loading: boolean;
    selected: DriveScope;
    onSelect: (scope: DriveScope) => void;
}

/** Cloud-with-an-up-arrow: this is where files LEAVE for your bucket. */
const BackupGlyph: React.FC = () => (
    <svg width="15" height="15" viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <path
            d="M4.4 12.5a2.9 2.9 0 0 1-.3-5.78 3.6 3.6 0 0 1 6.96-1.02A2.75 2.75 0 0 1 12.2 12.5"
            stroke="currentColor"
            strokeWidth="1.3"
            strokeLinecap="round"
        />
        <path d="M8 13.5V7.8M8 7.8 6.3 9.5M8 7.8 9.7 9.5" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
);

const DriveSidebar: React.FC<DriveSidebarProps> = ({ appRows, shared, loading, selected, onSelect }) => {
    const selectedKey = scopeKey(selected);

    return (
        <aside className="drive-sidebar" data-tauri-drag-region>
            <div className="drive-side-title">
                Drive
                <span className="drive-side-count">{appRows.length}</span>
            </div>
            <p className="drive-side-sub">
                Every app's ChatOSS-managed storage, in one place — an app writes a file, it shows up here under
                that app's name.
            </p>
            <div className="drive-side-scroll">
                <div className="drive-side-group">
                    {loading && appRows.length === 0 ? (
                        <div className="drive-side-empty">Loading…</div>
                    ) : appRows.length === 0 ? (
                        <div className="drive-side-empty">No app has saved anything to Drive yet.</div>
                    ) : (
                        appRows.map((row) => {
                            const scope: DriveScope = { kind: 'app', containerId: row.containerId, name: row.name };
                            const key = scopeKey(scope);
                            return (
                                <button
                                    key={key}
                                    type="button"
                                    className={`drive-side-row ${selectedKey === key ? 'active' : ''}`}
                                    onClick={() => onSelect(scope)}
                                >
                                    {row.icon ? (
                                        <img className="drive-side-icon" src={row.icon} alt="" />
                                    ) : (
                                        <AppFallbackGlyph letter={row.name} />
                                    )}
                                    <span className="drive-side-name">{row.name}</span>
                                    <span className="drive-side-size">{formatBytes(row.bytes)}</span>
                                </button>
                            );
                        })
                    )}
                </div>

                <div className="drive-side-divider" aria-hidden="true" />

                <button
                    type="button"
                    className={`drive-side-row drive-side-row--utility ${selectedKey === 'shared' ? 'active' : ''}`}
                    onClick={() => onSelect({ kind: 'shared' })}
                >
                    <span className="drive-side-utility-icon">
                        <SharedGlyph />
                    </span>
                    <span className="drive-side-name">Shared</span>
                    <span className="drive-side-size">{formatBytes(shared.bytes)}</span>
                </button>
                <button
                    type="button"
                    className={`drive-side-row drive-side-row--utility ${selectedKey === 'trash' ? 'active' : ''}`}
                    onClick={() => onSelect({ kind: 'trash' })}
                >
                    <span className="drive-side-utility-icon">
                        <TrashGlyph />
                    </span>
                    <span className="drive-side-name">Trash</span>
                </button>
                <button
                    type="button"
                    className={`drive-side-row drive-side-row--utility ${selectedKey === 'backup' ? 'active' : ''}`}
                    onClick={() => onSelect({ kind: 'backup' })}
                    title="Back up Drive to your own cloud storage"
                >
                    <span className="drive-side-utility-icon">
                        <BackupGlyph />
                    </span>
                    <span className="drive-side-name">Backup</span>
                </button>
            </div>
        </aside>
    );
};

export default DriveSidebar;
