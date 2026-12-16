import type { GitStatusEntry } from '../lib/desktop';

/** The four Source Control sections. A partially-staged file legitimately
 *  appears in both `staged` and `changes`; an untracked file is its own group
 *  so it never reads as a modification of a tracked file. */
export interface SourceControlGroups {
    conflicts: GitStatusEntry[];
    staged: GitStatusEntry[];
    changes: GitStatusEntry[];
    untracked: GitStatusEntry[];
}

const byPath = (a: GitStatusEntry, b: GitStatusEntry): number => a.path.localeCompare(b.path);

export const groupSourceControl = (entries: readonly GitStatusEntry[]): SourceControlGroups => {
    const groups: SourceControlGroups = { conflicts: [], staged: [], changes: [], untracked: [] };
    for (const entry of entries) {
        if (entry.conflicted) {
            groups.conflicts.push(entry);
            continue;
        }
        if (entry.untracked) {
            groups.untracked.push(entry);
            continue;
        }
        if (entry.index !== ' ') groups.staged.push(entry);
        if (entry.worktree !== ' ') groups.changes.push(entry);
    }
    groups.conflicts.sort(byPath);
    groups.staged.sort(byPath);
    groups.changes.sort(byPath);
    groups.untracked.sort(byPath);
    return groups;
};

/** The one-letter status shown at the right of a Source Control row. */
export const sourceControlLetter = (
    entry: GitStatusEntry,
    section: keyof SourceControlGroups,
): string => {
    if (section === 'conflicts' || entry.untracked) return 'U';
    if (section === 'staged') return entry.index;
    return entry.worktree;
};

/** VS Code lists tracked and untracked working-tree files together in Changes. */
export const workingTreeChanges = (groups: SourceControlGroups): GitStatusEntry[] =>
    [...groups.changes, ...groups.untracked].sort(byPath);

/** Normalize git's `%D` decorations (HEAD -> main, main, origin/main) into
 *  compact, deduplicated graph pills. */
export const commitDisplayRefs = (refs: readonly string[]): string[] => {
    const result: string[] = [];
    for (const raw of refs) {
        const ref = raw.trim().replace(/^HEAD -> /, '');
        if (ref && ref !== 'HEAD' && !result.includes(ref)) result.push(ref);
    }
    return result;
};

export const sourceControlTotal = (groups: SourceControlGroups): number =>
    new Set(
        [...groups.conflicts, ...groups.staged, ...groups.changes, ...groups.untracked].map((entry) => entry.path),
    ).size;

export const hasStagedChanges = (groups: SourceControlGroups): boolean => groups.staged.length > 0;