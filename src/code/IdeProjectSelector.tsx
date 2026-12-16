import React, { useEffect, useRef, useState } from 'react';

// IDE title-bar project context: the current folder + branch, recent projects,
// and the workspace actions that used to occupy a separate Explorer toolbar.
// Keeping these together makes the selector a workspace switcher, not a second
// conversation control in the chat column.
interface IdeProjectSelectorProps {
    projectRoot: string | null;
    workingRoot: string | null;
    branch: string | null;
    recentProjects: string[];
    onOpenProject: (path: string) => void;
    onOpenFolder?: () => void;
    onCreateNewProject?: () => void;
    onOpenWorktrees?: () => void;
}

const baseName = (path: string): string => path.split(/[\\/]/).filter(Boolean).pop() ?? path;

const FolderIcon: React.FC = () => (
    <svg width="15" height="15" viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <path
            d="M1.75 4.25c0-.7.56-1.25 1.25-1.25h2.6c.4 0 .77.18 1 .5l.7.9c.24.32.6.5 1 .5h4.7c.7 0 1.25.56 1.25 1.25v5.35c0 .7-.56 1.25-1.25 1.25H3c-.69 0-1.25-.56-1.25-1.25V4.25Z"
            stroke="currentColor"
            strokeWidth="1.3"
            strokeLinejoin="round"
        />
    </svg>
);

const PlusSquareIcon: React.FC = () => (
    <svg width="15" height="15" viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <rect x="2" y="2" width="12" height="12" rx="2.5" stroke="currentColor" strokeWidth="1.3" />
        <path d="M8 5v6M5 8h6" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
    </svg>
);

const WorktreeIcon: React.FC = () => (
    <svg width="15" height="15" viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <circle cx="4" cy="3.5" r="1.5" stroke="currentColor" strokeWidth="1.3" />
        <circle cx="4" cy="12.5" r="1.5" stroke="currentColor" strokeWidth="1.3" />
        <circle cx="12" cy="3.5" r="1.5" stroke="currentColor" strokeWidth="1.3" />
        <path d="M4 5v5" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
        <path d="M4 8c0-2.2 1.8-4 4-4h1.5" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
    </svg>
);

const IdeProjectSelector: React.FC<IdeProjectSelectorProps> = ({
    projectRoot,
    workingRoot,
    branch,
    recentProjects,
    onOpenProject,
    onOpenFolder,
    onCreateNewProject,
    onOpenWorktrees,
}) => {
    const [open, setOpen] = useState(false);
    const rootRef = useRef<HTMLDivElement>(null);
    const name = workingRoot ?? projectRoot;
    const listed = [...(projectRoot ? [projectRoot] : []), ...recentProjects.filter((path) => path !== projectRoot)];

    useEffect(() => {
        if (!open) return;
        const onPointer = (event: MouseEvent) => {
            if (rootRef.current && !rootRef.current.contains(event.target as Node)) setOpen(false);
        };
        const onKey = (event: KeyboardEvent) => {
            if (event.key === 'Escape') setOpen(false);
        };
        document.addEventListener('mousedown', onPointer);
        document.addEventListener('keydown', onKey);
        return () => {
            document.removeEventListener('mousedown', onPointer);
            document.removeEventListener('keydown', onKey);
        };
    }, [open]);

    const runAction = (action?: () => void) => {
        setOpen(false);
        action?.();
    };

    return (
        <div className="code-explorer-switcher code-ide-project-selector" ref={rootRef}>
            <button
                type="button"
                className="code-explorer-switcher-btn"
                aria-label={`Project: ${name ? baseName(name) : 'none'}${branch ? `, branch ${branch}` : ''}`}
                aria-haspopup="menu"
                aria-expanded={open}
                onClick={() => setOpen((value) => !value)}
                title={name ? `${name}${branch ? ` · ${branch}` : ''}` : 'Open a folder'}
            >
                <FolderIcon />
                <span className="code-explorer-switcher-name">{name ? baseName(name) : 'Open a folder…'}</span>
                {branch && <span className="code-explorer-branch">{branch}</span>}
                <span className={`code-project-chevron ${open ? '' : 'open'}`} aria-hidden="true">
                    ›
                </span>
            </button>
            {open && (
                <div className="code-explorer-menu code-ide-project-menu" role="menu" aria-label="Project and workspace actions">
                    <div className="code-ide-project-recents">
                        {listed.length === 0 && <div className="code-project-empty">No recent projects</div>}
                        {listed.map((path) => (
                            <button
                                key={path}
                                type="button"
                                role="menuitem"
                                className={`code-ctx-item ${path === projectRoot ? 'is-current' : ''}`}
                                onClick={() => runAction(() => onOpenProject(path))}
                                title={path}
                            >
                                <span className="code-ctx-icon" aria-hidden="true">
                                    <FolderIcon />
                                </span>
                                <span className="code-ide-project-name">{baseName(path)}</span>
                            </button>
                        ))}
                    </div>
                    {(onOpenFolder || onCreateNewProject || onOpenWorktrees) && <div className="code-ide-project-divider" role="separator" />}
                    {onOpenFolder && (
                        <button type="button" role="menuitem" className="code-ctx-item" onClick={() => runAction(onOpenFolder)}>
                            <span className="code-ctx-icon" aria-hidden="true"><FolderIcon /></span>
                            Open folder…
                        </button>
                    )}
                    {onCreateNewProject && (
                        <button type="button" role="menuitem" className="code-ctx-item" onClick={() => runAction(onCreateNewProject)}>
                            <span className="code-ctx-icon" aria-hidden="true"><PlusSquareIcon /></span>
                            New folder…
                        </button>
                    )}
                    {onOpenWorktrees && (
                        <button type="button" role="menuitem" className="code-ctx-item" onClick={() => runAction(onOpenWorktrees)}>
                            <span className="code-ctx-icon" aria-hidden="true"><WorktreeIcon /></span>
                            Worktrees
                        </button>
                    )}
                </div>
            )}
        </div>
    );
};

export default IdeProjectSelector;
