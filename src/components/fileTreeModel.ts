import type { FileDecoration } from '../code/ideModel';

const clean = (path: string): string => path.replace(/\\/g, '/').replace(/\/+$/, '');

export const pathWithinRoot = (root: string, path: string): boolean => {
    const normalizedRoot = clean(root);
    const normalizedPath = clean(path);
    return Boolean(normalizedRoot) && (normalizedPath === normalizedRoot || normalizedPath.startsWith(`${normalizedRoot}/`));
};

/** Absolute directories that must be expanded/loaded to reveal a file. */
export const ancestorDirectoriesFor = (root: string, path: string): string[] => {
    const normalizedRoot = clean(root);
    const normalizedPath = clean(path);
    if (!pathWithinRoot(root, path) || normalizedPath === normalizedRoot) return [];
    const parts = normalizedPath.slice(normalizedRoot.length + 1).split('/');
    parts.pop(); // the file itself is not a directory to expand
    const result: string[] = [];
    let current = normalizedRoot;
    for (const part of parts) {
        current = `${current}/${part}`;
        result.push(current);
    }
    return result;
};

const GIT_PRIORITY: Record<string, number> = { U: 5, D: 4, M: 3, A: 2, '?': 1 };

/** Aggregate folder marks from EVERY decorated descendant, not just children the
 *  user has expanded/loaded. Path-boundary matching keeps /src/foo away from
 *  /src/foobar. A collapsed folder therefore always reveals agent/git work. */
export const folderDecorationFor = (
    folderPath: string,
    decorations: Record<string, FileDecoration>,
): FileDecoration => {
    const folder = clean(folderPath);
    const prefix = `${folder}/`;
    let unviewed = false;
    let git: FileDecoration['git'];
    let priority = 0;
    for (const [rawPath, decoration] of Object.entries(decorations)) {
        const path = clean(rawPath);
        if (path !== folder && !path.startsWith(prefix)) continue;
        unviewed ||= decoration.unviewed === true;
        const letter = decoration.git;
        if (letter && (GIT_PRIORITY[letter] ?? 0) > priority) {
            git = letter;
            priority = GIT_PRIORITY[letter] ?? 0;
        }
    }
    return { git, unviewed };
};
