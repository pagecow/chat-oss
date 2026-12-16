import type { EditorTab } from './ideModel';

export interface QuickOpenEntry {
    path: string;
    name: string;
    relative: string;
}

const EXCLUDED_DIRECTORIES = new Set([
    '.git', '.chatoss', '.next', '.turbo', 'node_modules', 'target', 'dist', 'build',
    'out', 'coverage', 'deriveddata', '__pycache__', '.venv', 'venv',
]);

export const shouldIndexDirectory = (name: string): boolean => !EXCLUDED_DIRECTORIES.has(name.toLowerCase());

const baseName = (path: string): string => path.split(/[\\/]/).filter(Boolean).pop() ?? path;

export const quickOpenEntryFor = (root: string, path: string): QuickOpenEntry => {
    const normalizedRoot = root.replace(/\\/g, '/').replace(/\/+$/, '');
    const normalizedPath = path.replace(/\\/g, '/');
    const relative = normalizedPath.startsWith(`${normalizedRoot}/`) ? normalizedPath.slice(normalizedRoot.length + 1) : normalizedPath;
    return { path, name: baseName(normalizedPath), relative };
};

/** A subsequence match, so "csec" finds CodeSection.tsx without treating an
 *  arbitrary substring in a long path as a better match than a filename prefix. */
const subsequenceScore = (query: string, candidate: string): number | null => {
    let at = 0;
    let gaps = 0;
    for (let index = 0; index < candidate.length && at < query.length; index += 1) {
        if (candidate[index] === query[at]) {
            if (at > 0) gaps += index;
            at += 1;
        }
    }
    return at === query.length ? 60 + gaps + candidate.length / 1000 : null;
};

export const rankQuickOpen = (
    entries: QuickOpenEntry[],
    query: string,
    openTabs: EditorTab[] = [],
    limit = 50,
): QuickOpenEntry[] => {
    const q = query.trim().toLowerCase();
    const openOrder = new Map(openTabs.map((tab, index) => [tab.path, index]));
    const unique = new Map<string, QuickOpenEntry>();
    // Open files come first in the initial list and win duplicate index entries.
    for (const entry of [...openTabs.map((tab) => quickOpenEntryFor('', tab.path)), ...entries]) {
        if (!unique.has(entry.path)) unique.set(entry.path, entry);
    }
    return [...unique.values()]
        .map((entry) => {
            const name = entry.name.toLowerCase();
            const relative = entry.relative.toLowerCase();
            let score = 0;
            if (q) {
                if (name === q) score = -100;
                else if (name.startsWith(q)) score = -60 + name.length / 1000;
                else if (name.includes(q)) score = -30 + name.indexOf(q) / 100;
                else if (relative.includes(q)) score = -10 + relative.indexOf(q) / 100;
                else {
                    const fuzzy = subsequenceScore(q, name) ?? subsequenceScore(q, relative);
                    if (fuzzy === null) return null;
                    score = fuzzy;
                }
            }
            const openBoost = openOrder.has(entry.path) ? 0.5 : 0;
            return { entry, score, openBoost, openOrder: openOrder.get(entry.path) ?? Number.MAX_SAFE_INTEGER };
        })
        .filter((item): item is NonNullable<typeof item> => item !== null)
        .sort((a, b) => (q ? a.score - b.score || a.entry.relative.localeCompare(b.entry.relative) : a.openOrder - b.openOrder || a.entry.relative.localeCompare(b.entry.relative)) || a.openBoost - b.openBoost)
        .slice(0, limit)
        .map((item) => item.entry);
};
