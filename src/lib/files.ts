import { readFile, listProjectFiles } from './desktop';

// @mention files for the Chat composer. Alongside Kanban boards, typing "@" lets
// the user pull a file off their computer into the conversation's context. The
// file's text is read in the webview (no native dialog plugin needed — same
// FileReader path the image attachments use) and serialized into the same system
// preamble that boards ride in, so it counts toward the token gauge and is kept
// by fitToContext rather than trimmed like old history.

// A file snapshot attached to the chat. Content is captured at attach time so the
// token gauge and the sent context stay in sync without re-reading from disk.
export interface AttachedFile {
    id: string;
    name: string;
    content: string;
}

// Cap on what we'll pull into context — large files would blow the context window
// and aren't usually what the user means to attach. Picked files above this are
// skipped (see readFileAsContext).
const MAX_FILE_BYTES = 512 * 1024;

const createId = () => `${Date.now()}-${Math.random().toString(16).slice(2)}`;

const readAsText = (file: File): Promise<string> =>
    new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(reader.result as string);
        reader.onerror = () => reject(reader.error ?? new Error('Could not read file'));
        reader.readAsText(file);
    });

// Read a picked file as UTF-8 text for use as chat context. Returns null (rather
// than throwing) for files we shouldn't attach — too large, unreadable, or binary
// (detected by NUL bytes) — so callers can simply skip them.
export async function readFileAsContext(file: File): Promise<AttachedFile | null> {
    if (file.size > MAX_FILE_BYTES) return null;

    let text: string;
    try {
        text = await readAsText(file);
    } catch {
        return null;
    }

    // A NUL byte means it decoded as binary garbage — not worth putting in context.
    if (text.includes(String.fromCharCode(0))) return null;

    return { id: createId(), name: file.name, content: text };
}

// Combine attached files into one system preamble (empty string when none), so it
// can be folded into the system message alongside the board preamble and counted
// toward the token budget. Each file is fenced and labelled with its name.
export function buildFilePreamble(files: AttachedFile[]): string {
    if (files.length === 0) return '';
    const intro =
        files.length === 1
            ? 'The user attached this file for reference:'
            : 'The user attached these files for reference:';
    const blocks = files.map((file) => `### ${file.name}\n\n\`\`\`\n${file.content}\n\`\`\``);
    return [intro, ...blocks].join('\n\n');
}

// ── @-file mentions for the Code composer ────────────────────────────────────
// The Code section also lets you "@" a file from the OPEN PROJECT (not a picked
// file from disk). Candidates come from listProjectFiles (desktop.ts); these
// helpers fuzzy-rank them and, at send time, read the picked paths FRESH so the
// agent always sees current contents rather than a stale capture.

// Cap an attached project file so one big file can't dominate the context window.
const MAX_ATTACHED_FILE_CHARS = 60_000;

// Rank a string against a lowercased query: prefix > substring > subsequence;
// shorter wins ties. -1 when it doesn't match. (Mirrors mentions.ts's board scorer
// but kept local so files.ts doesn't pull in the Kanban store.)
const scoreString = (text: string, query: string): number => {
    if (text.startsWith(query)) return 1000 - text.length;
    const index = text.indexOf(query);
    if (index >= 0) return 500 - index;
    let qi = 0;
    for (const ch of text) {
        if (qi < query.length && ch === query[qi]) qi += 1;
    }
    return qi === query.length ? 100 - text.length : -1;
};

// Project files matching the query, best first, capped. Scores the basename (what
// users usually type) and the full path, taking the better. Empty query lists the
// first `limit` paths. Already-attached paths are removed.
export function filterFiles(paths: string[], query: string, excludePaths: string[] = [], limit = 50): string[] {
    const available = paths.filter((path) => !excludePaths.includes(path));
    const trimmed = query.trim().toLowerCase();
    if (!trimmed) return available.slice(0, limit);
    return available
        .map((path) => {
            const lower = path.toLowerCase();
            const base = lower.slice(lower.lastIndexOf('/') + 1);
            return { path, score: Math.max(scoreString(base, trimmed), scoreString(lower, trimmed) - 5) };
        })
        .filter((entry) => entry.score >= 0)
        .sort((a, b) => b.score - a.score)
        .slice(0, limit)
        .map((entry) => entry.path);
}

// Read the given project file paths FRESH (the Rust side confines them to the open
// project), capped and skipping any that fail, so they can be folded into the
// system preamble via buildFilePreamble. Used by the Code engine at send time.
export async function readAttachedFiles(paths: string[]): Promise<AttachedFile[]> {
    const results = await Promise.all(
        paths.map(async (path): Promise<AttachedFile | null> => {
            try {
                const raw = await readFile(path);
                const content =
                    raw.length > MAX_ATTACHED_FILE_CHARS
                        ? `${raw.slice(0, MAX_ATTACHED_FILE_CHARS)}\n… [truncated; use read_file for the full file]`
                        : raw;
                const name = path.slice(path.lastIndexOf('/') + 1) || path;
                return { id: path, name, content };
            } catch {
                return null;
            }
        }),
    );
    return results.filter((file): file is AttachedFile => file !== null);
}

// ── @-project attachments for the Kanban (and Chat) composer ─────────────────
// Attaching a whole code project to a NON-Code chat (Kanban/Chat) gives the agent
// the project's structure as read-only context — those engines have no file tools
// to peek with, so the file tree + folder name is what we surface (capped, so a
// huge repo doesn't blow the context window). The Code engine instead lets the
// agent read files live via the "project" arg, so it doesn't use this.

// Cap the number of file paths we serialize into the preamble.
const MAX_PROJECT_TREE_FILES = 400;

const folderName = (root: string): string => root.split(/[\\/]/).filter(Boolean).pop() ?? root;

/**
 * Build a read-only context preamble for an attached code project: its folder
 * name, absolute root, and a capped list of its files (relative paths). Returns
 * null when the file list is empty (e.g. the bridge is unavailable / not a real
 * folder) so the caller can skip it. `listProjectFiles` is async, so this is too.
 */
export async function buildProjectPreamble(root: string): Promise<string | null> {
    const files = await listProjectFiles(root, MAX_PROJECT_TREE_FILES);
    if (files.length === 0) return null;
    const truncated = files.length === MAX_PROJECT_TREE_FILES;
    const listing = files.map((path) => `- ${path}`).join('\n');
    return [
        `The user attached the code project "${folderName(root)}" (root: ${root}) for reference.`,
        'It is read-only context here — you cannot edit its files from this chat. Its file structure:',
        '```',
        listing,
        truncated ? `… [list truncated at ${MAX_PROJECT_TREE_FILES} files]` : '',
        '```',
    ]
        .filter(Boolean)
        .join('\n');
}
