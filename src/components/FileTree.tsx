import React, { useEffect, useRef, useState } from 'react';
import { createDir, deletePath, hasDesktopBridge, listDirectory, readFile, readFileInProject, writeFile, writeFileInProject } from '../lib/desktop';
import type { FileNode } from '../types';
import { gitLetterClass, type FileDecoration } from '../code/ideModel';
import FileIcon from './FileIcon';
import { ancestorDirectoriesFor, folderDecorationFor, pathWithinRoot } from './fileTreeModel';

interface FileTreeProps {
    // Root the tree at this folder. When null/empty the tree shows an empty state
    // and loads nothing (the Code section passes the open project, which may be
    // null). Changing it reloads the tree from the new root.
    rootPath?: string | null;
    activePath?: string | null;
    // Every path with an OPEN tab (the IDE highlights all of them, not just the active one).
    openPaths?: readonly string[];
    // Per-absolute-path git letter / agent-unviewed dot (the IDE view's Explorer).
    decorations?: Record<string, FileDecoration>;
    onFileSelect?: (path: string, content: string) => void;
    onStatus?: (message: string) => void;
}

const NewFileIcon: React.FC = () => (
    <svg width="15" height="15" viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <path
            d="M9 2.5H4A1.5 1.5 0 0 0 2.5 4v8A1.5 1.5 0 0 0 4 13.5h8A1.5 1.5 0 0 0 13.5 12V7"
            stroke="currentColor"
            strokeWidth="1.3"
            strokeLinecap="round"
        />
        <path d="M8 5h5M10.5 2.5V7.5" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
    </svg>
);

const NewFolderIcon: React.FC = () => (
    <svg width="15" height="15" viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <path
            d="M13.5 11.5V5A1.5 1.5 0 0 0 12 3.5H7.5L6 2H3A1.5 1.5 0 0 0 1.5 3.5v8A1.5 1.5 0 0 0 3 13h9a1.5 1.5 0 0 0 1.5-1.5Z"
            stroke="currentColor"
            strokeWidth="1.3"
            strokeLinejoin="round"
        />
        <path d="M8 7.5v4m-2-2h4" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
    </svg>
);

const RefreshIcon: React.FC = () => (
    <svg width="15" height="15" viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <path
            d="M13.5 8a5.5 5.5 0 1 1-1.6-3.9"
            stroke="currentColor"
            strokeWidth="1.3"
            strokeLinecap="round"
        />
        <path d="M13.5 4.5V7.5h-3" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
);

const baseName = (path: string): string => path.split(/[\\/]/).filter(Boolean).pop() ?? path;

const replaceNodeChildren = (nodes: FileNode[], path: string, children: FileNode[]): FileNode[] =>
    nodes.map((node) => {
        if (node.path === path) {
            return { ...node, children };
        }

        if (node.children) {
            return { ...node, children: replaceNodeChildren(node.children, path, children) };
        }

        return node;
    });

// Join a parent directory path and a user-typed name into a single path,
// stripping leading slashes so the name can't escape the parent.
const joinPath = (parent: string, name: string): string => {
    const trimmed = name.trim().replace(/^[\\/]+/, '');
    return `${parent.replace(/[\\/]+$/, '')}/${trimmed}`;
};

type CreateKind = 'file' | 'folder';

interface CreateDraft {
    kind: CreateKind;
    parent: string;
}

const FileTreeItem: React.FC<{
    node: FileNode;
    level: number;
    activePath?: string | null;
    openPaths?: readonly string[];
    decorations?: Record<string, FileDecoration>;
    expandedPaths: Set<string>;
    loadingPaths: Set<string>;
    createDraft: CreateDraft | null;
    createName: string;
    onCreateNameChange: (value: string) => void;
    onCreateSubmit: () => void;
    onCreateCancel: () => void;
    onToggle: (node: FileNode) => void;
    onSelect: (node: FileNode) => void;
    onContext: (node: FileNode, event: React.MouseEvent) => void;
}> = ({
    node,
    level,
    activePath,
    openPaths,
    decorations,
    expandedPaths,
    loadingPaths,
    createDraft,
    createName,
    onCreateNameChange,
    onCreateSubmit,
    onCreateCancel,
    onToggle,
    onSelect,
    onContext,
}) => {
    const isExpanded = expandedPaths.has(node.path);
    const isLoading = loadingPaths.has(node.path);
    const isActive = activePath === node.path;
    const isOpen = !node.isDirectory && isActive === false && (openPaths?.includes(node.path) ?? false);
    const decoration = decorations?.[node.path];
    // A folder whose children carry changes shows the same marks, so a collapsed
    // directory still tells you where the agent worked (VS Code does this too).
    const folderMarks = node.isDirectory ? folderDecorationFor(node.path, decorations ?? {}) : null;

    if (node.isDirectory) {
        const showCreateHere = isExpanded && createDraft?.parent === node.path;
        return (
            <div className="file-tree-item">
                <button
                    className={`file-tree-node file-tree-directory ${isActive ? 'active' : ''}`}
                    onClick={() => onToggle(node)}
                    onContextMenu={(event) => onContext(node, event)}
                    style={{ paddingLeft: `${level * 14 + 12}px` }}
                    title={node.path}
                    data-file-path={node.path}
                >
                    <span className={`expand-arrow ${isExpanded ? 'expanded' : ''} ${isLoading ? 'loading' : ''}`} aria-hidden="true">
                        <svg width="12" height="12" viewBox="0 0 12 12" fill="none">
                            <path d="m4 2 4 4-4 4" stroke="currentColor" strokeWidth="1.25" strokeLinecap="round" strokeLinejoin="round" />
                        </svg>
                    </span>
                    <FileIcon name={node.name} isDirectory isOpen={isExpanded} />
                    <span className="file-name">{node.name}</span>
                    {folderMarks && (folderMarks.unviewed || folderMarks.git) && (
                        <span className="file-tree-decorations" aria-hidden="true">
                            {folderMarks.unviewed && <span className="file-tree-unviewed-dot" />}
                            {folderMarks.git && <span className={`file-tree-git file-tree-git--${gitLetterClass(folderMarks.git)}`}>{folderMarks.git}</span>}
                        </span>
                    )}
                </button>

                {isExpanded && (
                    <>
                        {showCreateHere && (
                            <div className="file-tree-create" style={{ paddingLeft: `${(level + 1) * 14 + 12}px` }}>
                                <FileIcon name={createDraft!.kind === 'folder' ? 'New folder' : createName || 'New file'} isDirectory={createDraft!.kind === 'folder'} isOpen />
                                <input
                                    type="text"
                                    className="file-tree-create-input"
                                    autoFocus
                                    placeholder={createDraft!.kind === 'folder' ? 'folder name…' : 'file name…'}
                                    value={createName}
                                    onChange={(event) => onCreateNameChange(event.target.value)}
                                    onKeyDown={(event) => {
                                        // Prevent arrow keys from inserting control characters at boundaries
                                        const target = event.target as HTMLTextAreaElement | HTMLInputElement;
                                        if (target && typeof target.selectionStart === 'number' && typeof target.value === 'string') {
                                            if (target.selectionStart === 0 && target.selectionEnd === 0 && event.key === 'ArrowLeft') {
                                                event.preventDefault();
                                                return;
                                            }
                                            if (target.selectionStart === target.value.length && target.selectionEnd === target.value.length && event.key === 'ArrowRight') {
                                                event.preventDefault();
                                                return;
                                            }
                                        }
                                        if (event.key === 'Enter') {
                                            event.preventDefault();
                                            onCreateSubmit();
                                        } else if (event.key === 'Escape') {
                                            event.preventDefault();
                                            onCreateCancel();
                                        }
                                    }}
                                    onBlur={() => {
                                        if (createName.trim()) onCreateSubmit();
                                        else onCreateCancel();
                                    }}
                                />
                            </div>
                        )}
                        {node.children?.map((child) => (
                            <FileTreeItem
                                key={child.path}
                                node={child}
                                level={level + 1}
                                activePath={activePath}
                                openPaths={openPaths}
                                decorations={decorations}
                                expandedPaths={expandedPaths}
                                loadingPaths={loadingPaths}
                                createDraft={createDraft}
                                createName={createName}
                                onCreateNameChange={onCreateNameChange}
                                onCreateSubmit={onCreateSubmit}
                                onCreateCancel={onCreateCancel}
                                onToggle={onToggle}
                                onSelect={onSelect}
                                onContext={onContext}
                            />
                        ))}
                    </>
                )}
            </div>
        );
    }

    return (
        <button
            className={`file-tree-node ${isActive ? 'active' : ''} ${isOpen ? 'is-open' : ''}`}
            onClick={() => onSelect(node)}
            onContextMenu={(event) => onContext(node, event)}
            style={{ paddingLeft: `${level * 14 + 34}px` }}
            title={node.path}
            data-file-path={node.path}
        >
            <FileIcon name={node.name} />
            <span className="file-name">{node.name}</span>
            {decoration && (decoration.unviewed || decoration.git) && (
                <span className="file-tree-decorations" aria-hidden="true">
                    {decoration.unviewed && <span className="file-tree-unviewed-dot" />}
                    {decoration.git && <span className={`file-tree-git file-tree-git--${gitLetterClass(decoration.git)}`}>{decoration.git}</span>}
                </span>
            )}
        </button>
    );
};

const FileTree: React.FC<FileTreeProps> = ({ rootPath, activePath, openPaths, decorations, onFileSelect, onStatus }) => {
    const [nodes, setNodes] = useState<FileNode[]>([]);
    const [resolvedRoot, setResolvedRoot] = useState('');
    const [expandedPaths, setExpandedPaths] = useState<Set<string>>(new Set());
    const [loadedPaths, setLoadedPaths] = useState<Set<string>>(new Set());
    const [loadingPaths, setLoadingPaths] = useState<Set<string>>(new Set());
    const [pendingFilePath, setPendingFilePath] = useState<string | null>(null);
    const [error, setError] = useState<string | null>(null);
    // Inline "new file/folder" draft: renders a name input at the top of `parent`.
    const [createDraft, setCreateDraft] = useState<CreateDraft | null>(null);
    const [createName, setCreateName] = useState('');
    const treeRef = useRef<HTMLDivElement>(null);
    // Right-click context menu (positioned in the panel; auto-closes on outside click).
    const [menu, setMenu] = useState<{ x: number; y: number; node: FileNode } | null>(null);

    useEffect(() => {
        // Reset the tree whenever the root changes (or clears) so a previous
        // project's expansion/nodes don't leak into the next.
        setNodes([]);
        setResolvedRoot('');
        setExpandedPaths(new Set());
        setLoadedPaths(new Set());
        setError(null);
        setCreateDraft(null);
        setCreateName('');

        if (!rootPath) return;

        if (!hasDesktopBridge()) {
            setError('Desktop bridge unavailable. Open this with Tauri to browse local files.');
            return;
        }

        let cancelled = false;
        const loadRoot = async () => {
            setLoadingPaths(new Set(['root']));
            try {
                const listing = await listDirectory(rootPath);
                if (cancelled) return;
                setNodes(listing.entries);
                setResolvedRoot(listing.root);
                setLoadedPaths(new Set([listing.root]));
                onStatus?.(`Loaded ${listing.root}`);
            } catch (err) {
                if (cancelled) return;
                const message = (err as Error).message;
                setError(message);
                onStatus?.(message);
            } finally {
                if (!cancelled) setLoadingPaths(new Set());
            }
        };

        void loadRoot();
        return () => {
            cancelled = true;
        };
    }, [rootPath, onStatus]);

    // Keep the latest expansion state + resolved root reachable from the
    // files-changed listener below (which is attached once and mustn't capture
    // stale closures on every expand/collapse).
    const expandedPathsRef = useRef(expandedPaths);
    expandedPathsRef.current = expandedPaths;
    const resolvedRootRef = useRef(resolvedRoot);
    resolvedRootRef.current = resolvedRoot;
    const loadedPathsRef = useRef(loadedPaths);
    loadedPathsRef.current = loadedPaths;

    // Reveal a file in the Explorer: load and expand only its ancestors, then
    // scroll the real row into view. Shared by active-tab changes and the tab
    // context menu's explicit Reveal action (including an already-active file).
    const revealPath = async (path: string, isCancelled: () => boolean) => {
        const root = resolvedRootRef.current;
        if (!root || !pathWithinRoot(root, path)) return;
        const ancestors = ancestorDirectoriesFor(root, path);
        if (ancestors.length) setExpandedPaths((prev) => new Set([...prev, ...ancestors]));
        for (const ancestor of ancestors) {
            if (loadedPathsRef.current.has(ancestor)) continue;
            try {
                const listing = await listDirectory(ancestor);
                if (isCancelled()) return;
                setNodes((prev) => replaceNodeChildren(prev, ancestor, listing.entries));
                const nextLoaded = new Set(loadedPathsRef.current).add(ancestor);
                loadedPathsRef.current = nextLoaded;
                setLoadedPaths(nextLoaded);
            } catch {
                // The directory may have disappeared between the edit and reveal.
                return;
            }
        }
        window.requestAnimationFrame(() => {
            if (isCancelled()) return;
            const row = Array.from(treeRef.current?.querySelectorAll<HTMLElement>('[data-file-path]') ?? []).find(
                (element) => element.dataset.filePath === path,
            );
            row?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
        });
    };

    useEffect(() => {
        if (!activePath || !resolvedRoot) return;
        let cancelled = false;
        void revealPath(activePath, () => cancelled);
        return () => {
            cancelled = true;
        };
    }, [activePath, resolvedRoot]);

    useEffect(() => {
        let cancelled = false;
        const reveal = (event: Event) => {
            const path = (event as CustomEvent<{ path?: string }>).detail?.path;
            if (path) void revealPath(path, () => cancelled);
        };
        window.addEventListener('chatoss:ide-reveal-file', reveal);
        return () => {
            cancelled = true;
            window.removeEventListener('chatoss:ide-reveal-file', reveal);
        };
    }, []);

    // Re-list the root and every expanded directory. Shared by the live
    // files-changed listener AND by the create/delete actions below so a manual
    // action and an agent change refresh through the same path.
    const reloadAll = async () => {
        const root = resolvedRootRef.current;
        if (!root) return;
        const paths = [root, ...expandedPathsRef.current];
        const unique = [...new Set(paths)];
        for (const path of unique) {
            try {
                const listing = await listDirectory(path);
                setNodes((prev) =>
                    path === root ? listing.entries : replaceNodeChildren(prev, path, listing.entries),
                );
            } catch {
                // A directory may have been deleted — silently skip; the UI sorts out.
            }
        }
    };

    // The agent (or a run_command) can add/remove files mid-session. Re-list the
    // root and every expanded directory so the tree reflects the real disk state
    // live — instead of the user having to close & reopen the project to see a
    // new .env, or seeing a deleted file linger until they switch away and back.
    useEffect(() => {
        const refresh = async (event: Event) => {
            const root = resolvedRootRef.current;
            if (!root) return;
            // If the event carries the changed paths (code-tool edits), skip the
            // re-list when none of them touch THIS tree's project — e.g. the agent
            // wrote a file in a sibling project the user isn't viewing. The
            // run_command variant fires with no detail, so refresh unconditionally.
            const detail = (event as CustomEvent<{ paths?: string[] }>).detail;
            if (detail?.paths?.length) {
                const under = (p: string) => p === root || p.startsWith(`${root}/`);
                if (!detail.paths.some(under)) return;
            }
            await reloadAll();
        };

        window.addEventListener('chatoss:files-changed', refresh);
        return () => window.removeEventListener('chatoss:files-changed', refresh);
    }, []);

    const loadChildren = async (node: FileNode) => {
        setLoadingPaths((prev) => new Set(prev).add(node.path));
        setError(null);

        try {
            const listing = await listDirectory(node.path);
            setNodes((prev) => replaceNodeChildren(prev, node.path, listing.entries));
            setLoadedPaths((prev) => new Set(prev).add(node.path));
        } catch (err) {
            const message = (err as Error).message;
            setError(message);
            onStatus?.(message);
        } finally {
            setLoadingPaths((prev) => {
                const next = new Set(prev);
                next.delete(node.path);
                return next;
            });
        }
    };

    const toggleExpand = (node: FileNode) => {
        const willExpand = !expandedPaths.has(node.path);

        setExpandedPaths((prev) => {
            const next = new Set(prev);
            if (next.has(node.path)) next.delete(node.path);
            else next.add(node.path);
            return next;
        });

        if (willExpand && !loadedPaths.has(node.path)) {
            void loadChildren(node);
        }
    };

    const selectFile = async (node: FileNode) => {
        setPendingFilePath(node.path);
        setError(null);

        try {
            // Read through the tree's OWN root (root-explicit readFileInProject)
            // instead of the Rust managed ProjectRoot. The managed root is a
            // per-window shared resource kept in sync by useCodeSession's effect
            // — but that async set_project_root call can lag behind the tree
            // (which re-roots immediately when workingRoot changes), so a click
            // landing before the managed root catches up gets "No project folder
            // is open" and the file never opens. Pinning to resolvedRoot makes
            // the read self-contained, mirroring openFilePath's root-explicit
            // path. Fall back to the managed readFile when no root is resolved
            // yet (shouldn't happen — the tree loads before any node is clickable).
            const root = resolvedRootRef.current;
            const content = root ? await readFileInProject(root, node.path) : await readFile(node.path);
            onFileSelect?.(node.path, content);
            onStatus?.(`Opened ${node.name}`);
        } catch (err) {
            const message = (err as Error).message;
            setError(message);
            onStatus?.(message);
        } finally {
            setPendingFilePath(null);
        }
    };

    // ── Create file / folder ───────────────────────────────────────────────
    // Begin a "new" draft at `parent` (the project root, or a folder the user
    // right-clicked). The name input renders inline at the top of that folder's
    // listing; submitting creates the entry on disk and refreshes the tree.
    const beginCreate = (kind: CreateKind, parent: string) => {
        setCreateDraft({ kind, parent });
        setCreateName('');
        // Ensure the target folder is expanded so the input is visible.
        if (parent !== resolvedRoot && !expandedPaths.has(parent)) {
            setExpandedPaths((prev) => new Set(prev).add(parent));
            if (!loadedPaths.has(parent)) void loadChildren({ path: parent, name: '', isDirectory: true });
        }
    };

    const submitCreate = async () => {
        if (!createDraft) return;
        const name = createName.trim();
        // Snapshot + clear the draft synchronously so a blur/Enter race can't
        // fire submitCreate twice (Enter starts the async create; the input
        // unmounts when the draft clears, firing onBlur — without this guard
        // the second submit would recreate the entry or double-run).
        const draft = createDraft;
        setCreateDraft(null);
        setCreateName('');
        if (!name) return;
        const target = joinPath(draft.parent, name);
        setError(null);
        try {
            const root = resolvedRootRef.current;
            if (draft.kind === 'folder') {
                await createDir(target);
            } else {
                // Empty file — the editor opens it for the user to fill in.
                // Root-explicit write (same rationale as selectFile's read): the
                // managed root can lag behind the tree's own root.
                if (root) await writeFileInProject(root, target, '');
                else await writeFile(target, '');
            }
            await reloadAll();
            onStatus?.(`Created ${baseName(target)}`);
            // Auto-open a new file in the editor so the user can start typing.
            if (draft.kind === 'file') {
                onFileSelect?.(target, '');
            }
        } catch (err) {
            const message = (err as Error).message;
            setError(message);
            onStatus?.(message);
        }
    };

    // ── Delete file / folder ───────────────────────────────────────────────
    // Confirms (Tauri's native ask dialog) then removes the entry — files and
    // folder trees alike — and refreshes the tree. Refuses to delete the project
    // root (the Rust command guards this too).
    const deleteNode = async (node: FileNode) => {
        if (node.path === resolvedRoot) return;
        let confirmed = true;
        try {
            const { ask } = await import('@tauri-apps/plugin-dialog');
            confirmed = await ask(
                `Delete “${node.name}”${node.isDirectory ? ' and everything inside it' : ''}? This can't be undone.`,
                { title: 'Delete', kind: 'warning', okLabel: 'Delete', cancelLabel: 'Cancel' },
            );
        } catch {
            // Dialog plugin unavailable (e.g. off-desktop) — fall back to confirm.
            confirmed = window.confirm(`Delete “${node.name}”? This can't be undone.`);
        }
        if (!confirmed) return;
        setError(null);
        try {
            await deletePath(node.path);
            await reloadAll();
            onStatus?.(`Deleted ${node.name}`);
        } catch (err) {
            const message = (err as Error).message;
            setError(message);
            onStatus?.(message);
        }
    };

    // Right-click context menu. Position it at the cursor and offer Delete
    // (files + folders) plus "New file/folder here" for directories.
    const openMenu = (node: FileNode, event: React.MouseEvent) => {
        event.preventDefault();
        event.stopPropagation();
        setMenu({ x: event.clientX, y: event.clientY, node });
    };

    // Close the context menu on a click elsewhere or on Escape. A right-click on
    // a tree node is handled by openMenu (which stopPropagation's the synthetic
    // event) — that path REOPENS the menu at the new cursor, so we deliberately
    // do NOT close on a global contextmenu here (it would race openMenu and null
    // the menu React just set). Clicking a menu item or empty space closes it.
    useEffect(() => {
        if (!menu) return;
        const close = () => setMenu(null);
        const onKey = (event: KeyboardEvent) => {
            if (event.key === 'Escape') setMenu(null);
        };
        window.addEventListener('click', close);
        window.addEventListener('keydown', onKey);
        return () => {
            window.removeEventListener('click', close);
            window.removeEventListener('keydown', onKey);
        };
    }, [menu]);

    const startCreateFromMenu = (kind: CreateKind) => {
        if (!menu) return;
        const node = menu.node;
        const parent = node.isDirectory ? node.path : node.path.split(/[\\/]/).slice(0, -1).join('/') || resolvedRoot;
        setMenu(null);
        beginCreate(kind, parent);
    };

    return (
        <div className="file-tree-panel" ref={treeRef}>
            {/* The header doubles as a window-drag handle for the drawer (like the other
                sections' top strips); the file list below stays clickable. */}
            <div className="panel-header file-tree-header" data-tauri-drag-region>
                <div className="file-tree-heading" data-tauri-drag-region>
                    <span className="panel-kicker" data-tauri-drag-region>
                        Workspace
                    </span>
                    <strong
                        className={`panel-title ${resolvedRoot ? '' : 'is-empty'}`}
                        title={resolvedRoot || undefined}
                        data-tauri-drag-region
                    >
                        {resolvedRoot ? baseName(resolvedRoot) : 'No folder open'}
                    </strong>
                </div>
                {resolvedRoot && (
                    <div className="file-tree-tools">
                        <button
                            type="button"
                            className="file-tree-tool"
                            title="New file"
                            aria-label="New file"
                            disabled={!!createDraft}
                            onClick={() => beginCreate('file', resolvedRoot)}
                        >
                            <NewFileIcon />
                        </button>
                        <button
                            type="button"
                            className="file-tree-tool"
                            title="New folder"
                            aria-label="New folder"
                            disabled={!!createDraft}
                            onClick={() => beginCreate('folder', resolvedRoot)}
                        >
                            <NewFolderIcon />
                        </button>
                        <button
                            type="button"
                            className="file-tree-tool"
                            title="Refresh file tree"
                            aria-label="Refresh file tree"
                            disabled={loadingPaths.size > 0}
                            onClick={() => {
                                setExpandedPaths((prev) => {
                                    const next = new Set(prev);
                                    next.add(resolvedRoot);
                                    return next;
                                });
                                void reloadAll();
                            }}
                        >
                            <RefreshIcon />
                        </button>
                    </div>
                )}
            </div>

            {error && <div className="inline-alert">{error}</div>}

            <div className="file-tree-content" aria-busy={loadingPaths.size > 0}>
                {nodes.length === 0 && !error && !createDraft && (
                    <div className="muted-state">{rootPath ? 'Loading files…' : 'Open a folder to browse files.'}</div>
                )}

                {/* Inline "new file/folder" name input at the top of the project root
                    (nested-folder drafts render inside that folder's expanded listing). */}
                {createDraft && createDraft.parent === resolvedRoot && (
                    <div className="file-tree-create">
                        <FileIcon name={createDraft.kind === 'folder' ? 'New folder' : createName || 'New file'} isDirectory={createDraft.kind === 'folder'} isOpen />
                        <input
                            type="text"
                            className="file-tree-create-input"
                            autoFocus
                            placeholder={createDraft.kind === 'folder' ? 'folder name…' : 'file name…'}
                            value={createName}
                            onChange={(event) => setCreateName(event.target.value)}
                            onKeyDown={(event) => {
                                // Prevent arrow keys from inserting control characters at boundaries
                                const target = event.target as HTMLTextAreaElement | HTMLInputElement;
                                if (target && typeof target.selectionStart === 'number' && typeof target.value === 'string') {
                                    if (target.selectionStart === 0 && target.selectionEnd === 0 && event.key === 'ArrowLeft') {
                                        event.preventDefault();
                                        return;
                                    }
                                    if (target.selectionStart === target.value.length && target.selectionEnd === target.value.length && event.key === 'ArrowRight') {
                                        event.preventDefault();
                                        return;
                                    }
                                }
                                if (event.key === 'Enter') {
                                    event.preventDefault();
                                    void submitCreate();
                                } else if (event.key === 'Escape') {
                                    event.preventDefault();
                                    setCreateDraft(null);
                                    setCreateName('');
                                }
                            }}
                            onBlur={() => {
                                if (createName.trim()) void submitCreate();
                                else {
                                    setCreateDraft(null);
                                    setCreateName('');
                                }
                            }}
                        />
                    </div>
                )}

                {nodes.map((node) => (
                    <FileTreeItem
                        key={node.path}
                        node={node}
                        level={0}
                        activePath={activePath}
                        openPaths={openPaths}
                        decorations={decorations}
                        expandedPaths={expandedPaths}
                        loadingPaths={loadingPaths}
                        createDraft={createDraft}
                        createName={createName}
                        onCreateNameChange={setCreateName}
                        onCreateSubmit={() => void submitCreate()}
                        onCreateCancel={() => {
                            setCreateDraft(null);
                            setCreateName('');
                        }}
                        onToggle={toggleExpand}
                        onSelect={selectFile}
                        onContext={openMenu}
                    />
                ))}

                {pendingFilePath && <div className="loading-row">Opening {pendingFilePath.split('/').pop()}...</div>}
            </div>

            {/* Right-click context menu — positioned at the cursor, closed on any
                outside interaction (see the effect above). */}
            {menu && (
                <div
                    className="file-tree-menu"
                    style={{ left: `${menu.x}px`, top: `${menu.y}px` }}
                    onClick={(event) => event.stopPropagation()}
                    onContextMenu={(event) => event.preventDefault()}
                >
                    {menu.node.isDirectory && (
                        <>
                            <button type="button" className="file-tree-menu-item" onClick={() => startCreateFromMenu('file')}>
                                New file here
                            </button>
                            <button type="button" className="file-tree-menu-item" onClick={() => startCreateFromMenu('folder')}>
                                New folder here
                            </button>
                            <div className="file-tree-menu-sep" />
                        </>
                    )}
                    <button type="button" className="file-tree-menu-item danger" onClick={() => { const n = menu.node; setMenu(null); void deleteNode(n); }}>
                        Delete…
                    </button>
                </div>
            )}
        </div>
    );
};

export default FileTree;