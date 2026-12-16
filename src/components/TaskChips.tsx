import React from 'react';
import { dismissTaskChip, startTaskChip, useTaskChips } from '../lib/taskChipsStore';
import './TaskChips.css';

// The host-rendered Start chips for .aip-app-proposed tasks
// (window.chatoss.proposeTask.propose). Mirrors the Code section's
// .code-task-chips: dismissible chips in the top-right corner; Start spins the
// task off into a fresh Code chat (App.tsx wires the handler to the Code
// engine's proposeTask). The chip is inert until the user clicks Start.

// Last path segment of a folder root, for display ("~/foo/bar" → "bar").
const baseName = (path: string): string => path.split(/[\\/]/).filter(Boolean).pop() ?? path;

const FolderGlyph: React.FC = () => (
    <svg width="11" height="11" viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <path
            d="M1.75 4.25c0-.7.56-1.25 1.25-1.25h2.6c.4 0 .77.18 1 .5l.7.9c.24.32.6.5 1 .5h4.7c.7 0 1.25.56 1.25 1.25v5.35c0 .7-.56 1.25-1.25 1.25H3c-.69 0-1.25-.56-1.25-1.25V4.25Z"
            stroke="currentColor"
            strokeWidth="1.3"
            strokeLinejoin="round"
        />
    </svg>
);

const TaskChips: React.FC = () => {
    const chips = useTaskChips();
    if (chips.length === 0) return null;
    return (
        <div className="task-chips" role="region" aria-label="Suggested tasks">
            {chips.map((chip) => (
                <div className="task-chip" key={chip.id}>
                    <div className="task-chip-body">
                        <span className="task-chip-title">{chip.title}</span>
                        <span className="task-chip-app">from {chip.appName}</span>
                        {/* Target project, when the app picked one — the same
                            never-a-mystery rule as the Code section's chips. */}
                        {chip.projectRoot && (
                            <span className="task-chip-project" title={`Project: ${chip.projectRoot}`}>
                                <FolderGlyph />
                                <span className="task-chip-project-name">{baseName(chip.projectRoot)}</span>
                            </span>
                        )}
                        {chip.description && <span className="task-chip-desc">{chip.description}</span>}
                    </div>
                    <div className="task-chip-actions">
                        <button
                            type="button"
                            className="task-chip-start"
                            onClick={() => startTaskChip(chip.id)}
                        >
                            Start
                        </button>
                        <button
                            type="button"
                            className="task-chip-dismiss"
                            aria-label="Dismiss task"
                            title="Dismiss"
                            onClick={() => dismissTaskChip(chip.id)}
                        >
                            ×
                        </button>
                    </div>
                </div>
            ))}
        </div>
    );
};

export default TaskChips;
