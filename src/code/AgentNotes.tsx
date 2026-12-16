import React, { useEffect, useMemo, useState } from 'react';
import { relativeUnderRoot } from '../lib/paths';
import { agentChangeSummary, agentEditStats, importCandidates, localImportSpecifiers } from './agentNotesModel';
import { formatChangeRange, type AgentEditSnapshot } from './agentChanges';

interface AgentNotesProps {
    snapshot: AgentEditSnapshot;
    filePath: string;
    content: string;
    projectRoot: string | null;
    onOpenFile: (absolutePath: string) => Promise<void>;
    onRevealRange: (index: number) => void;
    onReview: () => void;
    canRevealRanges: boolean;
}

const NotesIcon: React.FC = () => (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <path d="M4 2.5h5l3 3v8h-8v-11Z" stroke="currentColor" strokeWidth="1.25" strokeLinejoin="round" />
        <path d="M9 2.5v3h3M6 8h4M6 10.5h3" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
);

/** A compact reading aid under an agent-edited file. It explains the real edit,
 *  provides direct diff/range navigation, and exposes only verifiable project
 *  connections (relative imports). No model call and no inferred architecture. */
const AgentNotes: React.FC<AgentNotesProps> = ({
    snapshot,
    filePath,
    content,
    projectRoot,
    onOpenFile,
    onRevealRange,
    onReview,
    canRevealRanges,
}) => {
    const [open, setOpen] = useState(true);
    const [failedImport, setFailedImport] = useState<string | null>(null);
    const relative = relativeUnderRoot(projectRoot, filePath) ?? filePath;
    const imports = useMemo(() => localImportSpecifiers(content), [content]);
    const summary = useMemo(
        () => snapshot.summary ?? agentChangeSummary(snapshot.ranges),
        [snapshot.summary, snapshot.ranges],
    );
    const stats = useMemo(() => agentEditStats(snapshot.ranges), [snapshot.ranges]);

    useEffect(() => {
        setOpen(true);
        setFailedImport(null);
    }, [filePath, snapshot.seq]);

    const openImport = async (specifier: string): Promise<void> => {
        setFailedImport(null);
        for (const candidate of importCandidates(filePath, specifier)) {
            try {
                await onOpenFile(candidate);
                return;
            } catch {
                // Extensionless imports may resolve to the next candidate/index.
            }
        }
        setFailedImport(specifier);
    };

    return (
        <section className={`code-agent-notes ${open ? 'is-open' : ''}`} aria-label="Agent notes">
            <div className="code-agent-notes-head">
                <button
                    type="button"
                    className="code-agent-notes-toggle"
                    aria-expanded={open}
                    aria-controls="code-agent-notes-content"
                    onClick={() => setOpen((value) => !value)}
                >
                    <span className={`code-agent-notes-chevron ${open ? 'open' : ''}`} aria-hidden="true">›</span>
                    <NotesIcon />
                    <span className="code-agent-notes-title">Agent notes</span>
                    <span className="code-agent-notes-file" title={relative}>{relative}</span>
                </button>
                <button type="button" className="code-agent-notes-review" onClick={onReview} title="Open this edit in Changes">
                    Review diff <span aria-hidden="true">↗</span>
                </button>
            </div>
            {open && (
                <div className="code-agent-notes-body" id="code-agent-notes-content">
                    <div className="code-agent-notes-what">
                        <div className="code-agent-notes-summary-row">
                            <p className="code-agent-notes-summary">{summary}</p>
                            <span className="code-agent-notes-stats" title="Lines added and removed in the latest agent edit">
                                <span className="is-added">+{stats.added}</span>
                                <span className="is-removed">−{stats.removed}</span>
                            </span>
                        </div>
                        {snapshot.intent && (
                            <p className="code-agent-notes-why">
                                <span className="code-agent-notes-why-label">Why</span>
                                Responding to your request: “{snapshot.intent}”
                            </p>
                        )}
                        {snapshot.ranges.length > 0 && (
                            <div className="code-agent-notes-ranges" aria-label="Edited locations">
                                <span className="code-agent-notes-label">Jump to</span>
                                {snapshot.ranges.slice(0, 4).map((range, index) => (
                                    <button
                                        type="button"
                                        className={`code-agent-notes-range is-${range.kind}`}
                                        key={`${range.startLine}-${range.endLine}-${range.kind}`}
                                        title={canRevealRanges ? `Reveal ${formatChangeRange(range)} in the editor` : 'Range navigation is unavailable for unsaved or externally changed buffers'}
                                        disabled={!canRevealRanges}
                                        onClick={() => onRevealRange(index)}
                                    >
                                        {range.startLine === range.endLine ? `L${range.startLine}` : `L${range.startLine}–${range.endLine}`}
                                    </button>
                                ))}
                                {snapshot.ranges.length > 4 && (
                                    <button type="button" className="code-agent-notes-all" onClick={onReview}>
                                        All {snapshot.ranges.length} edits
                                    </button>
                                )}
                            </div>
                        )}
                    </div>
                    <div className="code-agent-notes-connections">
                        <span className="code-agent-notes-label">Project connections</span>
                        {imports.length === 0 ? (
                            <p className="code-agent-notes-empty">No relative imports. This may be an entry point or connect through configuration.</p>
                        ) : (
                            <div className="code-agent-notes-imports">
                                {imports.slice(0, 5).map((specifier) => (
                                    <button
                                        type="button"
                                        className="code-agent-notes-import"
                                        title={`Open ${specifier}`}
                                        key={specifier}
                                        onClick={() => void openImport(specifier)}
                                    >
                                        <span aria-hidden="true">↗</span>{specifier}
                                    </button>
                                ))}
                                {imports.length > 5 && <span className="code-agent-notes-more">+{imports.length - 5} more</span>}
                            </div>
                        )}
                        {failedImport && <p className="code-agent-notes-failed">Could not resolve {failedImport} to a project file.</p>}
                    </div>
                </div>
            )}
        </section>
    );
};

export default AgentNotes;
