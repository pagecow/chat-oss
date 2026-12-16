import React, { useEffect, useRef, useState } from 'react';

// ─────────────────────────────────────────────────────────────────────────────
// The project selector at the bottom-left of the Code composer — the folder-aware
// analog of the Kanban ProjectSelector. A plain-text trigger naming the open
// project (folder); click to switch to a recent project or open a new folder.
// Reuses the global .project-* styles (defined in KanbanChatPane.css, injected
// app-wide) so it reads identically to the Kanban one.
// ─────────────────────────────────────────────────────────────────────────────

interface CodeProjectSelectorProps {
    // The open project folder (absolute path), or null when none is open.
    projectRoot: string | null;
    // Recently opened folders (most-recent first), for quick switching.
    recentProjects: string[];
    // Switch to an already-known project folder.
    onOpenProject: (path: string) => void;
    // Open the native folder picker to choose a new project.
    onOpenFolder: () => void;
}

const baseName = (path: string): string => path.split(/[\\/]/).filter(Boolean).pop() ?? path;

const FolderIcon: React.FC = () => (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <path
            d="M1.75 4.25c0-.7.56-1.25 1.25-1.25h2.6c.4 0 .77.18 1 .5l.7.9c.24.32.6.5 1 .5h4.7c.7 0 1.25.56 1.25 1.25v5.35c0 .7-.56 1.25-1.25 1.25H3c-.69 0-1.25-.56-1.25-1.25V4.25Z"
            stroke="currentColor"
            strokeWidth="1.3"
            strokeLinejoin="round"
        />
    </svg>
);

const ChevronIcon: React.FC = () => (
    <svg className="project-caret" width="11" height="11" viewBox="0 0 12 12" fill="none" aria-hidden="true">
        <path d="M3 4.5 6 7.5 9 4.5" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
);

const CheckIcon: React.FC = () => (
    <svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <path d="M3.5 8.5 6.5 11.5 12.5 5" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
);

const OpenFolderIcon: React.FC = () => (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <path d="M8 3.5v9M3.5 8h9" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
    </svg>
);

const CodeProjectSelector: React.FC<CodeProjectSelectorProps> = ({
    projectRoot,
    recentProjects,
    onOpenProject,
    onOpenFolder,
}) => {
    const [open, setOpen] = useState(false);
    const rootRef = useRef<HTMLDivElement>(null);

    const label = projectRoot ? baseName(projectRoot) : 'No project';

    // Open project first, then the rest of the recents (de-duped) so the active
    // folder always reads at the top of the list.
    const listed = [...(projectRoot ? [projectRoot] : []), ...recentProjects.filter((p) => p !== projectRoot)];

    // Close on an outside click or Escape.
    useEffect(() => {
        if (!open) return;
        const onDown = (event: MouseEvent) => {
            if (rootRef.current && !rootRef.current.contains(event.target as Node)) setOpen(false);
        };
        const onKey = (event: KeyboardEvent) => {
            if (event.key === 'Escape') setOpen(false);
        };
        document.addEventListener('mousedown', onDown);
        document.addEventListener('keydown', onKey);
        return () => {
            document.removeEventListener('mousedown', onDown);
            document.removeEventListener('keydown', onKey);
        };
    }, [open]);

    const choose = (path: string) => {
        if (path !== projectRoot) onOpenProject(path);
        setOpen(false);
    };

    const pickFolder = () => {
        setOpen(false);
        onOpenFolder();
    };

    return (
        <div className="project-selector" ref={rootRef}>
            <button
                type="button"
                className={`project-trigger ${projectRoot ? '' : 'is-none'}`}
                onClick={() => setOpen((value) => !value)}
                title={projectRoot ? `Working in “${label}” — click to switch` : 'No folder open — click to open one'}
                aria-haspopup="dialog"
                aria-expanded={open}
            >
                <span className="project-trigger-icon" aria-hidden="true">
                    <FolderIcon />
                </span>
                <span className="project-trigger-name">{label}</span>
                <ChevronIcon />
            </button>

            {open && (
                <div className="project-popover" role="dialog" aria-label="Switch project">
                    <div className="project-list">
                        {listed.map((path) => {
                            const isActive = path === projectRoot;
                            return (
                                <button
                                    key={path}
                                    type="button"
                                    className={`project-row ${isActive ? 'active' : ''}`}
                                    title={path}
                                    onClick={() => choose(path)}
                                >
                                    <span className="project-row-icon" aria-hidden="true">
                                        <FolderIcon />
                                    </span>
                                    <span className="project-row-name">{baseName(path)}</span>
                                    {isActive && (
                                        <span className="project-row-check" aria-hidden="true">
                                            <CheckIcon />
                                        </span>
                                    )}
                                </button>
                            );
                        })}
                        {listed.length === 0 && <div className="project-empty">No recent folders.</div>}
                    </div>

                    <div className="project-divider" role="separator" />

                    <button type="button" className="project-row project-action" onClick={pickFolder}>
                        <span className="project-row-icon" aria-hidden="true">
                            <OpenFolderIcon />
                        </span>
                        <span className="project-row-name">Open folder…</span>
                    </button>
                </div>
            )}
        </div>
    );
};

export default CodeProjectSelector;
