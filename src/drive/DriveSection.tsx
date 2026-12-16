import React, { useCallback, useEffect, useRef, useState } from 'react';
import './drive.css';
import { hasDesktopBridge } from '../lib/desktop';
import { windowLabel } from '../lib/windowRole';
import { driveMkdir, driveMove, DRIVE_SHARED_CONTAINER, type DriveEntry } from '../lib/driveApi';
import DriveSidebar, { type DriveScope } from './DriveSidebar';
import DriveList from './DriveList';
import DriveDetail from './DriveDetail';
import DriveTrashPanel from './DriveTrashPanel';
import DriveBackupSettings from './DriveBackupSettings';
import { useDriveContainers } from './useDriveContainers';
import { useDriveEntries } from './useDriveEntries';
import { joinDrivePath } from './driveLogic';

// The Files app (docs/drive-design.md §5): the built-in section that makes
// Drive visible. Sidebar (apps with containers, then Shared, then Trash) |
// main list (breadcrumb + sortable table, drag-to-move) | Detail (preview +
// actions) | footer (storage bar + Cloud backup panel).
//
// Deliberately TWO columns + a detail rail, not the usual three-column
// sidebar|chat|content shell (AGENTS.md's default for a new app): Files is a
// file manager, not a thing you converse with — there's no per-app CRUD
// tool-executor here (contrast Kanban/Models/Connect), matching the Apps and
// Docs sections, the app manager's own "no chat pane" precedent.
//
// A TRUSTED built-in section: unlike a sandboxed .aip app, it calls
// driveApi.ts directly (no bridge, no capability gate) — it is deliberately
// the one surface that can see across every app's container, because seeing
// across containers is the whole point of a file manager.

const SIDEBAR_COLLAPSED_KEY = 'chatoss.drive.sidebarCollapsed.v1';

const loadBool = (key: string): boolean => {
    try {
        return localStorage.getItem(key) === '1';
    } catch {
        return false;
    }
};
const saveBool = (key: string, value: boolean): void => {
    try {
        localStorage.setItem(key, value ? '1' : '0');
    } catch {
        // non-essential UI state
    }
};

const SidebarIcon: React.FC = () => (
    <svg width="17" height="17" viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <rect x="1.75" y="2.75" width="12.5" height="10.5" rx="2.25" stroke="currentColor" strokeWidth="1.3" />
        <path d="M6 3v10" stroke="currentColor" strokeWidth="1.3" />
    </svg>
);

const scopeContainerId = (scope: DriveScope | null): string | null => {
    if (!scope) return null;
    if (scope.kind === 'app') return scope.containerId;
    if (scope.kind === 'shared') return DRIVE_SHARED_CONTAINER;
    return null; // 'trash' has no single container listing — see DriveTrashPanel
};

const scopeLabel = (scope: DriveScope | null): string => {
    if (!scope) return '';
    if (scope.kind === 'app') return scope.name;
    if (scope.kind === 'shared') return 'Shared';
    return 'Trash';
};

const DriveSection: React.FC = () => {
    const [collapsed, setCollapsed] = useState(() => loadBool(SIDEBAR_COLLAPSED_KEY));
    useEffect(() => saveBool(SIDEBAR_COLLAPSED_KEY, collapsed), [collapsed]);

    const containers = useDriveContainers();
    const [scope, setScope] = useState<DriveScope | null>(null);
    const [path, setPath] = useState('');
    const [selectedEntry, setSelectedEntry] = useState<DriveEntry | null>(null);

    // Land on the first app that actually has something in it, once the
    // sidebar's first fetch resolves — falls back to Shared if no app has a
    // container yet. Runs exactly once (autoPicked) so it never fights a
    // user's own later selection.
    const autoPicked = useRef(false);
    useEffect(() => {
        if (autoPicked.current || containers.loading) return;
        autoPicked.current = true;
        if (scope) return;
        if (containers.appRows.length > 0) {
            const first = containers.appRows[0];
            setScope({ kind: 'app', containerId: first.containerId, name: first.name });
        } else {
            setScope({ kind: 'shared' });
        }
    }, [containers.loading, containers.appRows, scope]);

    const containerId = scopeContainerId(scope);
    const entriesState = useDriveEntries(containerId, path);

    const selectScope = useCallback((next: DriveScope) => {
        setScope(next);
        setPath('');
        setSelectedEntry(null);
    }, []);

    const navigate = useCallback((next: string) => {
        setPath(next);
        setSelectedEntry(null);
    }, []);

    // Inline "New Folder" input + a visible error strip (see handleCreateFolder).
    const [creatingFolder, setCreatingFolder] = useState(false);
    const [actionError, setActionError] = useState<string | null>(null);

    const refreshAll = useCallback(() => {
        entriesState.refresh();
        containers.refresh();
    }, [entriesState, containers]);

    const handleMove = useCallback(
        (fromPath: string, toDirPath: string) => {
            if (!containerId) return;
            const name = fromPath.includes('/') ? fromPath.slice(fromPath.lastIndexOf('/') + 1) : fromPath;
            void driveMove(containerId, fromPath, joinDrivePath(toDirPath, name))
                .then(() => refreshAll())
                .catch((err: unknown) => {
                    // A failed drag-move (e.g. a name collision at the destination)
                    // must not be silent — the row would otherwise just snap back
                    // with no explanation.
                    setActionError(err instanceof Error ? err.message : String(err));
                });
        },
        [containerId, refreshAll],
    );

    // 🔴 NO window.prompt / window.alert anywhere in this app. Tauri's WKWebView
    // does not implement the JS prompt panel, so `window.prompt()` returns null
    // and `alert()` is a no-op: "New Folder" silently did nothing, and every
    // error it tried to report was invisible. Folder creation is an INLINE input
    // in the toolbar, and failures land in an error strip. (Same trap as
    // window.confirm() inside a .aip app frame — see the Kanban app.)
    const handleCreateFolder = useCallback(() => {
        if (!containerId) return;
        setActionError(null);
        setCreatingFolder(true);
    }, [containerId]);

    const submitNewFolder = useCallback(
        (rawName: string) => {
            const name = rawName.trim();
            if (!containerId || !name) {
                setCreatingFolder(false);
                return;
            }
            setCreatingFolder(false);
            setActionError(null);
            void driveMkdir(containerId, joinDrivePath(path, name))
                .then(() => refreshAll())
                .catch((err: unknown) => setActionError(err instanceof Error ? err.message : String(err)));
        },
        [containerId, path, refreshAll],
    );

    // Native "View → Toggle Sidebar (⌘B)" + browser-only ⌘B fallback — same
    // pattern as Connect/Kanban/Code.
    useEffect(() => {
        if (!hasDesktopBridge()) return undefined;
        let unlisten: (() => void) | undefined;
        let cancelled = false;
        void import('@tauri-apps/api/event').then(({ listen }) => {
            if (cancelled) return;
            void listen<{ target: string }>('toggle-sidebar', (event) => {
                if (event.payload.target !== windowLabel()) return;
                setCollapsed((value) => !value);
            }).then((un) => {
                if (cancelled) un();
                else unlisten = un;
            });
        });
        return () => {
            cancelled = true;
            unlisten?.();
        };
    }, []);
    useEffect(() => {
        if (hasDesktopBridge()) return undefined;
        const onKeyDown = (event: KeyboardEvent) => {
            if (!(event.metaKey || event.ctrlKey) || event.shiftKey || event.altKey) return;
            if (event.key.toLowerCase() !== 'b') return;
            event.preventDefault();
            setCollapsed((value) => !value);
        };
        window.addEventListener('keydown', onKeyDown);
        return () => window.removeEventListener('keydown', onKeyDown);
    }, []);

    return (
        <div className={`drive-shell ${collapsed ? 'drive-shell--collapsed' : ''} ${selectedEntry ? 'drive-shell--detail-open' : ''}`}>
            <div className="window-controls">
                <button
                    className="win-btn"
                    type="button"
                    aria-label={collapsed ? 'Show sidebar' : 'Hide sidebar'}
                    title={collapsed ? 'Show sidebar' : 'Hide sidebar'}
                    onClick={() => setCollapsed((v) => !v)}
                >
                    <SidebarIcon />
                </button>
            </div>

            <DriveSidebar
                appRows={containers.appRows}
                shared={containers.shared}
                loading={containers.loading}
                selected={scope ?? { kind: 'shared' }}
                onSelect={selectScope}
            />

            {scope?.kind === 'backup' ? (
                <DriveBackupSettings onClose={() => selectScope({ kind: 'shared' })} onChanged={refreshAll} />
            ) : scope?.kind === 'trash' ? (
                <DriveTrashPanel />
            ) : (
                <DriveList
                    rootLabel={scopeLabel(scope)}
                    path={path}
                    onNavigate={navigate}
                    entries={entriesState.entries}
                    loading={entriesState.loading}
                    error={entriesState.error}
                    selectedPath={selectedEntry?.path ?? null}
                    onSelect={setSelectedEntry}
                    onOpenFolder={navigate}
                    onMove={containerId ? handleMove : undefined}
                    onCreateFolder={containerId ? handleCreateFolder : undefined}
                    creatingFolder={creatingFolder}
                    onSubmitNewFolder={submitNewFolder}
                    onCancelNewFolder={() => setCreatingFolder(false)}
                    actionError={actionError}
                    onDismissActionError={() => setActionError(null)}
                    onRefresh={refreshAll}
                />
            )}

            {selectedEntry && containerId && (
                <DriveDetail
                    containerId={containerId}
                    entry={selectedEntry}
                    onClose={() => setSelectedEntry(null)}
                    onChanged={refreshAll}
                    onRenamed={(newPath) => {
                        refreshAll();
                        setSelectedEntry((prev) => (prev ? { ...prev, path: newPath, name: newPath.split('/').pop() ?? prev.name } : prev));
                    }}
                    onDeleted={() => {
                        setSelectedEntry(null);
                        refreshAll();
                    }}
                />
            )}

        </div>
    );
};

export default DriveSection;
