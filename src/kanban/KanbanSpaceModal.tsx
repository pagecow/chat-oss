import React, { useEffect, useMemo, useState } from 'react';
import type { KanbanBoard, KanbanSpace } from './types';
import { LABEL_SWATCHES, nextUnusedAccent } from '../lib/kanbanColors';

// The letter a Space's sidebar bubble shows: the first character of its name,
// uppercased. Always exactly one character (falls back to "•" for a blank name)
// so the bubble grid never reflows around a wide glyph.
export const spaceInitial = (name: string): string => {
    const trimmed = name.trim();
    return trimmed ? trimmed[0].toUpperCase() : '•';
};

interface KanbanSpaceModalProps {
    // All spaces (for the create-mode default accent: the next unused swatch).
    spaces: KanbanSpace[];
    // Every project — the membership checklist.
    projects: KanbanBoard[];
    // The Space being edited, or null for create mode.
    editing: KanbanSpace | null;
    onCancel: () => void;
    // One commit for the whole edit (name + accent + membership together).
    onSubmit: (name: string, accent: string, projectIds: string[]) => void;
    // Edit mode only — the caller opens its own confirm dialog (projects are
    // untouched by a Space delete, and the wording lives with the sidebar).
    onDelete?: () => void;
}

const MINI_SEARCH_THRESHOLD = 10;

// Create / edit a Space: name, accent swatch, and a searchable project checklist.
// Reuses the shared modal primitives (.modal-overlay/.modal/.field from App.css);
// only the swatch grid + checklist rows are Space-specific (this file's CSS lives
// in KanbanLibrarySidebar.css, its only consumer).
const KanbanSpaceModal: React.FC<KanbanSpaceModalProps> = ({ spaces, projects, editing, onCancel, onSubmit, onDelete }) => {
    const [name, setName] = useState(editing?.name ?? '');
    const [accent, setAccent] = useState(editing?.accent ?? nextUnusedAccent(spaces.map((space) => space.accent)));
    const [memberIds, setMemberIds] = useState<Set<string>>(() => new Set(editing?.projectIds ?? []));
    const [projectFilter, setProjectFilter] = useState('');

    // Escape closes, matching ConfirmDialog/CardEditor. The overlay itself closes
    // on a backdrop mousedown (see below).
    useEffect(() => {
        const onKey = (event: KeyboardEvent) => {
            if (event.key === 'Escape') onCancel();
        };
        document.addEventListener('keydown', onKey);
        return () => document.removeEventListener('keydown', onKey);
    }, [onCancel]);

    // The checklist is alphabetical regardless of the sidebar's sort mode, so
    // finding a project doesn't depend on the current Recent/A-Z toggle.
    const sortedProjects = useMemo(
        () => [...projects].sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' })),
        [projects],
    );
    const normalizedFilter = projectFilter.trim().toLowerCase();
    const visibleProjects = useMemo(
        () =>
            normalizedFilter
                ? sortedProjects.filter((project) => project.name.toLowerCase().includes(normalizedFilter))
                : sortedProjects,
        [sortedProjects, normalizedFilter],
    );

    const toggleMember = (projectId: string) => {
        setMemberIds((prev) => {
            const next = new Set(prev);
            if (next.has(projectId)) next.delete(projectId);
            else next.add(projectId);
            return next;
        });
    };

    const trimmedName = name.trim();
    const submit = () => {
        if (!trimmedName) return; // Create/Save is disabled until named
        onSubmit(trimmedName, accent, [...memberIds]);
    };

    return (
        <div className="modal-overlay" onMouseDown={onCancel}>
            <div
                className="modal space-modal"
                role="dialog"
                aria-modal="true"
                aria-label={editing ? 'Edit space' : 'New space'}
                onMouseDown={(event) => event.stopPropagation()}
            >
                <div className="modal-header">
                    <h2>{editing ? 'Edit space' : 'New space'}</h2>
                    <button type="button" className="modal-close" aria-label="Close" onClick={onCancel}>
                        ×
                    </button>
                </div>
                <div className="modal-body space-modal-body">
                    <label className="field">
                        <span className="field-label">Name</span>
                        <input
                            className="field-input"
                            autoFocus
                            value={name}
                            placeholder={editing ? 'Space name' : 'e.g. NativeNotify'}
                            onChange={(event) => setName(event.target.value)}
                            onKeyDown={(event) => {
                                if (event.key === 'Enter') {
                                    event.preventDefault();
                                    submit();
                                }
                            }}
                        />
                    </label>
                    <div className="field">
                        <span className="field-label">Color</span>
                        <div className="space-swatches" role="radiogroup" aria-label="Space color">
                            {LABEL_SWATCHES.map((swatch) => (
                                <button
                                    key={swatch.hex}
                                    type="button"
                                    className={`space-swatch ${accent === swatch.hex ? 'active' : ''}`}
                                    style={{ background: swatch.hex }}
                                    role="radio"
                                    aria-checked={accent === swatch.hex}
                                    title={swatch.name}
                                    onClick={() => setAccent(swatch.hex)}
                                />
                            ))}
                        </div>
                    </div>
                    <div className="field">
                        <span className="field-label">
                            Projects{' '}
                            <span className="space-members-count">
                                ({memberIds.size} of {projects.length})
                            </span>
                        </span>
                        {projects.length > MINI_SEARCH_THRESHOLD && (
                            <input
                                className="field-input space-project-filter"
                                type="search"
                                placeholder="Filter projects"
                                value={projectFilter}
                                onChange={(event) => setProjectFilter(event.target.value)}
                            />
                        )}
                        <div className="space-projects" role="group" aria-label="Projects in this space">
                            {visibleProjects.map((project) => (
                                <label key={project.id} className="space-project-row">
                                    <input
                                        type="checkbox"
                                        checked={memberIds.has(project.id)}
                                        onChange={() => toggleMember(project.id)}
                                    />
                                    <span className="space-project-name">{project.name}</span>
                                </label>
                            ))}
                            {visibleProjects.length === 0 && (
                                <div className="space-projects-empty">
                                    {projects.length === 0 ? 'No projects yet' : 'No matching projects'}
                                </div>
                            )}
                        </div>
                    </div>
                </div>
                <div className="modal-footer">
                    {editing && onDelete ? (
                        <button type="button" className="space-delete" onClick={onDelete}>
                            Delete space
                        </button>
                    ) : (
                        <span />
                    )}
                    <div className="modal-footer-right">
                        <button type="button" className="modal-cancel" onClick={onCancel}>
                            Cancel
                        </button>
                        <button type="button" className="modal-save" disabled={!trimmedName} onClick={submit}>
                            {editing ? 'Save' : 'Create space'}
                        </button>
                    </div>
                </div>
            </div>
        </div>
    );
};

export default KanbanSpaceModal;