import type { ProjectReplaceFile, ProjectSearchMatch } from '../lib/desktop';

export interface ProjectSearchGroup {
    path: string;
    revision: string;
    matches: ProjectSearchMatch[];
}

export const groupProjectSearchMatches = (matches: ProjectSearchMatch[]): ProjectSearchGroup[] => {
    const groups = new Map<string, ProjectSearchGroup>();
    for (const match of matches) {
        const existing = groups.get(match.path);
        if (existing) {
            existing.matches.push(match);
        } else {
            groups.set(match.path, { path: match.path, revision: match.revision, matches: [match] });
        }
    }
    return [...groups.values()].sort((left, right) => left.path.localeCompare(right.path));
};

/** One revision-checked target per file. A mixed-revision file is never sent:
 *  that would mean the UI combined two different searches, so fail closed. */
export const projectReplaceTargets = (matches: ProjectSearchMatch[]): ProjectReplaceFile[] => {
    const targets = new Map<string, string>();
    for (const match of matches) {
        const previous = targets.get(match.path);
        if (previous && previous !== match.revision) {
            throw new Error(`Search results for ${match.path} come from different file revisions.`);
        }
        targets.set(match.path, match.revision);
    }
    return [...targets].map(([path, revision]) => ({ path, revision }));
};

export const canReplaceAll = (matches: ProjectSearchMatch[], truncated: boolean): boolean =>
    matches.length > 0 && !truncated;

export const replaceResultSummary = (replacements: number, filesChanged: number, skipped: number): string => {
    const base = `Replaced ${replacements} ${replacements === 1 ? 'occurrence' : 'occurrences'} in ${filesChanged} ${filesChanged === 1 ? 'file' : 'files'}.`;
    return skipped > 0 ? `${base} Skipped ${skipped} ${skipped === 1 ? 'file' : 'files'}; search again to review them.` : base;
};
