// Tool-calling support for the Code agent: the function schemas advertised to a
// tool-capable model, plus an ASYNC executor that turns each call into a file
// operation in the open project.
//
// Why these tools (and why str_replace over apply_patch): small local models are
// unreliable at unified-diff context/line numbers, so editing is done by EXACT
// STRING REPLACEMENT (edit_file) and whole-file writes (write_file) — "name the
// text", not "name the line", mirroring the Kanban executor's name-addressing
// lesson. Helpful Error: strings are fed straight back so the model self-corrects
// (e.g. "old_string not found — read the file and copy the exact text").
//
// Paths are addressed RELATIVE to the project root and contained within it — a
// path that escapes the root (via .. or an absolute path outside it) is rejected.
//
// run_command and ask_question are NOT here: the engine (useChat) intercepts
// them so it can gate commands behind user approval and run them in the project.

import { detectPlatform, execCommand, listDirectory, readFileInProject, writeFileInProject } from './desktop';
import { driveOf, isAbsolutePath, toPosix } from './paths';
import type { ToolCall, ToolDefinition } from './ollama';
import type { FileChange } from '../code/types';

// Cap a single full-file read so one huge file can't blow the context window.
export const MAX_READ_CHARS = 60_000;
// Cap a line-range read (smaller — range reads are for targeted edits).
export const MAX_RANGE_READ_CHARS = 8_000;
// Default search output lines (use max_results to request more).
export const MAX_SEARCH_LINES = 30;
export const MAX_SEARCH_LINES_CAP = 80;
// Hard bound on the search shell-out, passed to exec_command as timeout_ms.
// The sweep can wedge forever — `grep -r` blocks on a FIFO (or anything
// non-regular) in the tree, so the old unbounded exec left the tool call
// pending forever: no result, no error, the whole turn silently dead
// (reproduced 2026-09-30). On expiry Rust kills the command's process group
// and the executor returns an actionable Error instead.
export const SEARCH_EXEC_TIMEOUT_MS = 120_000;

/**
 * 🔴 The search tool builds a SHELL command with the query inside double quotes. On Windows that
 * shell is cmd.exe, which ignores backslash: every `"` toggles its quote state, so the old `\"`
 * escape did nothing, and a query like `x" & gh pr review 5 --approve & "` ran the part after the
 * `&` as a command. (And `%VAR%` expands even inside quotes.) The search tool is a READ tool — it is
 * offered in Plan, Ask and PR Review — so this was command execution from a read-only mode, and
 * from any text the model had been talked into searching for. A query that cannot be quoted safely
 * is refused with a way forward; POSIX single-quoting (`'\''`) is sound and untouched.
 */
export const windowsSearchQueryProblem = (query: string): string | null =>
    /["%\r\n]/.test(query)
        ? 'Error: on Windows the search tool cannot take a query containing a double quote ("), a percent sign (%) or a line break — cmd.exe cannot quote them safely. Search for a nearby plain word instead, or use `.` in place of the character (the query is a regex).'
        : null;

// Directories the grep fallback skips (ripgrep gets this for free from .gitignore)
// so a no-ripgrep search stays fast and isn't flooded with build/vendor matches.
const SEARCH_EXCLUDE_DIRS = [
    'node_modules',
    '.git',
    'dist',
    'build',
    'target',
    '.next',
    'out',
    '.svelte-kit',
    '.venv',
    'venv',
    '__pycache__',
    'coverage',
    '.cache',
];

// 🔴 Hidden / agent-tooling dirs the agent must NOT see in SEARCH. Agents get
// confused when they wander into another tool's working state — a `.claude`
// worktree, the `.chatoss/worktrees` folder holding other chats' work, or any
// dot-folder's internals — and start summarizing/editing files that belong to a
// DIFFERENT agent's task. rg respects .gitignore already, but these dirs are
// often NOT ignored, so exclude them explicitly on BOTH engines; rg
// additionally skips ALL hidden dirs via --glob '!.*'. The grep fallback lists
// them here. (Note: the Rust list_directory + read_project_folder now hide ALL
// dot-directories from the file tree too — see should_skip_entry in main.rs.)
const HIDDEN_SEARCH_DIRS = ['.claude', '.chatoss', '.cursor', '.aider', '.codeium', '.continue', '.git'];

// True when a path segment is a hidden dot-DIRECTORY (starts with '.'), the
// signal list_dir uses to hide dotfolders from the agent. Dot-FILES (.env,
// .gitignore, .eslintrc) stay visible — they're real project config. The agent
// can still READ a hidden folder by explicit path (read_file / search with a
// path), so an AGENTS.md instruction like "look in .cursor/rules" still works.
const isHiddenDirSegment = (name: string): boolean => name.startsWith('.') && name.length > 1;

export const codeToolDefinitions: ToolDefinition[] = [
    {
        type: 'function',
        function: {
            name: 'read_file',
            description:
                'Read a text file from the project. For large files, pass start_line and end_line (1-based, inclusive) instead of reading the whole file. Returns lines prefixed with "L<n>: ". Always read before edit_file.',
            parameters: {
                type: 'object',
                properties: {
                    path: { type: 'string', description: 'File path relative to the project root, e.g. "src/app.ts".' },
                    start_line: {
                        type: 'number',
                        description: 'Optional 1-based start line (inclusive). Use with end_line to read a slice.',
                    },
                    end_line: {
                        type: 'number',
                        description: 'Optional 1-based end line (inclusive). Use with start_line to read a slice.',
                    },
                    project: {
                        type: 'string',
                        description:
                            'Optional: read from a DIFFERENT project you have opened before in this app instead of the current one (read-only). Give its folder name.',
                    },
                },
                required: ['path'],
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'file_info',
            description:
                'Get metadata about a file (line count, byte size) without reading its contents. Use before read_file on unknown/large files.',
            parameters: {
                type: 'object',
                properties: {
                    path: { type: 'string', description: 'File path relative to the project root.' },
                    project: {
                        type: 'string',
                        description: 'Optional: inspect a file in a different known project (read-only).',
                    },
                },
                required: ['path'],
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'list_dir',
            description: 'List the files and subfolders in a directory of the project (folders shown with a trailing /).',
            parameters: {
                type: 'object',
                properties: {
                    path: {
                        type: 'string',
                        description: 'Directory path relative to the project root. Omit or "." for the project root.',
                    },
                    project: {
                        type: 'string',
                        description:
                            'Optional: list from a DIFFERENT project you have opened before in this app instead of the current one. Give its folder name.',
                    },
                },
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'search',
            description:
                'Search the project for a string or regex and return matching file:line: text. Use context_lines (1–5) to include surrounding lines for editing.',
            parameters: {
                type: 'object',
                properties: {
                    query: { type: 'string', description: 'Text or regex to search for.' },
                    path: {
                        type: 'string',
                        description: 'Optional subdirectory (relative to the root) to limit the search to.',
                    },
                    context_lines: {
                        type: 'number',
                        description: 'Optional: include this many lines before/after each match (0–5, default 0).',
                    },
                    max_results: {
                        type: 'number',
                        description: `Optional: max output lines (default ${MAX_SEARCH_LINES}, cap ${MAX_SEARCH_LINES_CAP}).`,
                    },
                    project: {
                        type: 'string',
                        description:
                            'Optional: search a DIFFERENT project you have opened before in this app instead of the current one. Give its folder name.',
                    },
                },
                required: ['query'],
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'write_file',
            description:
                'Create a new file, or overwrite an existing one, with the given full contents. Use this for new files or a complete rewrite; prefer edit_file for small changes to an existing file. Path must be relative to the project root (e.g. "docs/temp.txt") — not /tmp or other absolute paths outside Root.',
            parameters: {
                type: 'object',
                properties: {
                    path: {
                        type: 'string',
                        description:
                            'File path relative to the project root (e.g. "src/app.ts", "docs/temp.txt"). Not /tmp or other paths outside Root.',
                    },
                    content: { type: 'string', description: 'The complete contents to write.' },
                },
                required: ['path', 'content'],
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'edit_file',
            description:
                'Make a targeted edit by replacing an exact snippet of a file with new text. old_string must appear EXACTLY ONCE — copy verbatim from read_file, including whitespace. Set new_string to "" to delete.',
            parameters: {
                type: 'object',
                properties: {
                    path: {
                        type: 'string',
                        description:
                            'File path relative to the project root (e.g. "src/app.ts"). Not /tmp or other paths outside Root.',
                    },
                    old_string: {
                        type: 'string',
                        description:
                            'The exact existing text to replace. Copy it verbatim from read_file, including whitespace.',
                    },
                    new_string: { type: 'string', description: 'The replacement text (use "" to delete).' },
                },
                required: ['path', 'old_string', 'new_string'],
            },
        },
    },
];

// Defensive arg reader — Ollama hands us an object, but tolerate a JSON string.
function readArgs(call: ToolCall): Record<string, unknown> {
    const raw: unknown = call.function?.arguments;
    if (raw && typeof raw === 'object') return raw as Record<string, unknown>;
    if (typeof raw === 'string') {
        try {
            return JSON.parse(raw) as Record<string, unknown>;
        } catch {
            return {};
        }
    }
    return {};
}

export const str = (args: Record<string, unknown>, key: string): string => {
    const value = args[key];
    if (typeof value === 'string') return value;
    return value === undefined || value === null ? '' : String(value);
};

export const optStr = (args: Record<string, unknown>, key: string): string | undefined => {
    const value = str(args, key).trim();
    return value ? value : undefined;
};

export const optInt = (args: Record<string, unknown>, key: string): number | undefined => {
    const value = args[key];
    if (typeof value === 'number' && Number.isFinite(value)) return Math.floor(value);
    if (typeof value === 'string' && value.trim()) {
        const parsed = parseInt(value, 10);
        if (Number.isFinite(parsed)) return parsed;
    }
    return undefined;
};

// 🔴 A WRITE TOOL NEVER READS A MISSING ARGUMENT AS "". deepseek-v4.1-flash:cloud sent
// edit_file as { path, old_string, new_text } — `new_text`, not `new_string` — and str()
// turned the absent new_string into "", so the edit DELETED old_string and still replied
// "Edited <path>." (an absent write_file `content` likewise truncated the file to 0
// characters). Models trained on other harnesses bring those harnesses' names for the
// same fields, so the unambiguous spellings below are accepted; anything else is a loud
// error that lists what arrived, and a deletion or an empty file must be asked for with
// an explicit "". Ollama never checks arguments against the schema, so this executor is
// the only place that contract can hold. Pinned by codeTools.test.ts.
const WRITE_ARG_SPELLINGS: Readonly<Record<string, readonly string[]>> = {
    // The Claude/OpenHands text-editor tool, deepseek, and the MCP filesystem server.
    old_string: ['old_str', 'old_text', 'oldString', 'oldText'],
    new_string: ['new_str', 'new_text', 'newString', 'newText'],
    // write_file's body — the text-editor tool's `create` sends file_text.
    content: ['contents', 'file_text', 'fileText', 'file_content', 'fileContent'],
};

type WriteArg = { ok: true; value: string | undefined } | { ok: false; error: string };

/**
 * A write tool's text argument, under its schema name or an accepted spelling.
 * `value` is undefined when NO spelling was sent — the caller must answer that with
 * an error, never with "". A JSON number or boolean is written as its text; an object
 * or array, or two spellings that disagree, is an error rather than a guess.
 */
function readWriteArg(args: Record<string, unknown>, tool: string, key: string): WriteArg {
    const sent = [key, ...(WRITE_ARG_SPELLINGS[key] ?? [])].filter(
        (name) => args[name] !== undefined && args[name] !== null,
    );
    const values: string[] = [];
    for (const name of sent) {
        const raw = args[name];
        if (typeof raw === 'string') {
            values.push(raw);
        } else if (typeof raw === 'number' || typeof raw === 'boolean') {
            values.push(String(raw));
        } else {
            const got = Array.isArray(raw) ? 'an array' : 'an object';
            return { ok: false, error: `Error: ${tool} "${name}" must be a string (got ${got}). Nothing was changed.` };
        }
    }
    if (values.some((value) => value !== values[0])) {
        const names = sent.map((name) => `"${name}"`).join(' and ');
        return { ok: false, error: `Error: ${tool} received conflicting ${names} — send only "${key}". Nothing was changed.` };
    }
    return { ok: true, value: values[0] };
}

/** The argument names a call actually carried — so a misspelled key is visible to the model. */
const receivedArgs = (args: Record<string, unknown>): string => {
    const keys = Object.keys(args);
    return keys.length > 0 ? keys.join(', ') : 'none';
};

type Resolved<T> = { ok: true; value: T } | { ok: false; error: string };

// Normalize root to an absolute path with no trailing slash. Windows roots
// arrive both backslashed (folder dialog: C:\proj) and forward-slashed (git:
// C:/proj) — normalize to forward slashes and PRESERVE the drive prefix. The
// old version prepended '/' unconditionally, producing "/C:/proj" — an invalid
// path that Rust's Path::join on Windows then mangled into "C:/C:/proj",
// breaking every agent file tool there.
export const normRoot = (root: string): string => {
    const posix = toPosix(root.trim());
    const drive = driveOf(posix);
    const parts = posix
        .slice(drive.length)
        .split('/')
        .filter((segment) => segment && segment !== '.');
    return drive ? `${drive}/${parts.join('/')}` : `/${parts.join('/')}`;
};

// Resolve a model-supplied path (relative or absolute) to an absolute path that is
// CONTAINED within the project root; reject anything that escapes it.
const OUTSIDE_PROJECT_HINT =
    'write_file/edit_file only work inside Root — use a relative path (e.g. "docs/temp.txt" or "tmp/scratch.txt"), not /tmp or other absolute paths outside the project. A leading / is the filesystem root, not the project root.';

export function resolveWithin(root: string | null, input: string): Resolved<string> {
    if (!root) return { ok: false, error: 'Error: no project folder is open. Ask the user to open one.' };
    const raw = input.trim();
    if (!raw) return { ok: false, error: 'Error: no path was given.' };

    const rootAbs = normRoot(root);
    const rawPosix = toPosix(raw);
    // Absolute in EITHER platform's spelling (/unix, C:\win, C:/win, \\unc) —
    // a bare startsWith('/') treats "C:\Windows\…" as RELATIVE and joins it
    // under the root, conceptually bypassing the containment check.
    const joined = isAbsolutePath(rawPosix) ? rawPosix : `${rootAbs}/${rawPosix}`;
    const drive = driveOf(joined);
    const parts: string[] = [];
    for (const segment of joined.slice(drive.length).split('/')) {
        if (segment === '' || segment === '.') continue;
        if (segment === '..') {
            if (parts.length === 0) {
                return {
                    ok: false,
                    error: `Error: path "${input}" escapes the project folder. ${OUTSIDE_PROJECT_HINT}`,
                };
            }
            parts.pop();
            continue;
        }
        parts.push(segment);
    }
    const abs = `${drive}/${parts.join('/')}`;
    // Windows paths are case-insensitive (and drive-letter case varies by
    // source) — compare folded when drive-lettered; unix stays case-sensitive.
    const cmpAbs = drive ? abs.toLowerCase() : abs;
    const cmpRoot = drive ? rootAbs.toLowerCase() : rootAbs;
    if (cmpAbs !== cmpRoot && !cmpAbs.startsWith(`${cmpRoot}/`)) {
        return { ok: false, error: `Error: path "${input}" is outside the project folder. ${OUTSIDE_PROJECT_HINT}` };
    }
    return { ok: true, value: abs };
}

const baseNameOf = (path: string): string => path.split(/[\\/]/).filter(Boolean).pop() ?? path;

export function resolveRecentProject(input: string, recentProjects: string[]): Resolved<string> {
    const raw = input.trim();
    if (!raw) return { ok: false, error: 'Error: no project name was given.' };
    if (recentProjects.length === 0) {
        return {
            ok: false,
            error: 'Error: no other known projects — only the currently open one has been opened in this app.',
        };
    }

    const exact = recentProjects.find((path) => path === raw);
    if (exact) return { ok: true, value: exact };

    const known = () => recentProjects.map(baseNameOf).join(', ');
    const lower = raw.toLowerCase();
    const byName = recentProjects.filter((path) => baseNameOf(path).toLowerCase() === lower);
    if (byName.length === 1) return { ok: true, value: byName[0] };
    if (byName.length > 1) {
        return { ok: false, error: `Error: "${raw}" matches multiple known projects: ${byName.join(', ')}. Use the full path.` };
    }

    const bySubstring = recentProjects.filter((path) => baseNameOf(path).toLowerCase().includes(lower));
    if (bySubstring.length === 1) return { ok: true, value: bySubstring[0] };
    if (bySubstring.length > 1) {
        return {
            ok: false,
            error: `Error: "${raw}" matches multiple known projects: ${bySubstring.join(', ')}. Use the full path.`,
        };
    }

    return { ok: false, error: `Error: no known project named "${raw}". Known projects: ${known()}.` };
}

export const relTo = (root: string | null, abs: string): string => {
    if (!root) return abs;
    const rootAbs = normRoot(root);
    if (abs === rootAbs) return '.';
    return abs.startsWith(`${rootAbs}/`) ? abs.slice(rootAbs.length + 1) : abs;
};

export const countOccurrences = (haystack: string, needle: string): number => {
    if (!needle) return 0;
    let count = 0;
    let index = haystack.indexOf(needle);
    while (index !== -1) {
        count += 1;
        index = haystack.indexOf(needle, index + needle.length);
    }
    return count;
};

const errMessage = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/** Split file content into lines (preserves whether file ended with newline). */
export const splitLines = (content: string): string[] => content.split('\n');

/** Format a line range with L-prefix for model-friendly reads. */
export const formatLineRange = (lines: string[], startLine: number, endLine: number): string => {
    const slice = lines.slice(startLine - 1, endLine);
    return slice.map((line, i) => `L${startLine + i}: ${line}`).join('\n');
};

/** Find line numbers where needle appears (1-based). */
export const lineNumbersOf = (content: string, needle: string): number[] => {
    if (!needle) return [];
    const lines = splitLines(content);
    const hits: number[] = [];
    for (let i = 0; i < lines.length; i += 1) {
        if (lines[i].includes(needle)) hits.push(i + 1);
    }
    return hits;
};

/** Best-effort line number for a fuzzy substring match (first line containing any 20-char slice). */
export const closestMatchLine = (content: string, needle: string): number | null => {
    const direct = lineNumbersOf(content, needle);
    if (direct.length > 0) return direct[0];
    const trimmed = needle.trim();
    if (trimmed.length >= 8) {
        const t = lineNumbersOf(content, trimmed);
        if (t.length > 0) return t[0];
    }
    if (needle.length >= 20) {
        const slice = needle.slice(0, 20);
        const s = lineNumbersOf(content, slice);
        if (s.length > 0) return s[0];
    }
    return null;
};

/** Return ±context lines around a 1-based line number for edit hints. */
export const contextAroundLine = (content: string, line: number, radius = 2): string => {
    const lines = splitLines(content);
    const start = Math.max(1, line - radius);
    const end = Math.min(lines.length, line + radius);
    return formatLineRange(lines, start, end);
};

function buildEditNotFoundError(rel: string, before: string, oldString: string): string {
    const closest = closestMatchLine(before, oldString);
    if (closest !== null) {
        return [
            `Error: old_string was not found in ${rel}.`,
            `Closest match near line ${closest}:`,
            contextAroundLine(before, closest, 2),
            'Copy the exact text from read_file (use start_line/end_line) and retry.',
        ].join('\n');
    }
    return `Error: old_string was not found in ${rel}. Use read_file with start_line/end_line around the target and copy exact text.`;
}

function buildEditNotUniqueError(rel: string, before: string, oldString: string, count: number): string {
    const lines = lineNumbersOf(before, oldString);
    const shown = lines.slice(0, 8);
    const suffix = lines.length > 8 ? ` …and ${lines.length - 8} more` : '';
    return [
        `Error: old_string appears ${count} times in ${rel} at lines: ${shown.join(', ')}${suffix}.`,
        'Include more surrounding lines so it is unique.',
    ].join('\n');
}

export interface CodeToolExecutor {
    execute: (call: ToolCall) => Promise<string>;
    recordedChanges: FileChange[];
}

export function createCodeToolExecutor(projectRoot: string | null, recentProjects: string[] = []): CodeToolExecutor {
    const recordedChanges: FileChange[] = [];

    const record = (change: FileChange) => {
        const existing = recordedChanges.find((entry) => entry.path === change.path);
        if (existing) {
            existing.after = change.after;
            existing.kind = existing.kind === 'add' ? 'add' : change.kind;
        } else {
            recordedChanges.push(change);
        }
    };

    const resolveReadTarget = (
        args: Record<string, unknown>,
    ): Promise<
        Resolved<{ root: string; abs: string; rel: string; label: string; readAbs: (p: string) => Promise<string> }>
    > =>
        Promise.resolve().then(() => {
            const projectArg = optStr(args, 'project');
            let root = projectRoot;
            let label = '';
            if (projectArg) {
                const proj = resolveRecentProject(projectArg, recentProjects);
                if (!proj.ok) return proj;
                root = proj.value;
                label = ` (in ${baseNameOf(proj.value)})`;
            }
            if (!root) return { ok: false as const, error: 'Error: no project folder is open.' };
            const rootPath = root;
            // Root-EXPLICIT read (never the Rust managed root): Rust re-confines the
            // path within this executor's own root per call, so a background turn
            // keeps reading its project even if the user switches the open folder —
            // and the confinement root can never disagree with the root the path
            // was resolved against.
            const readAbs = (abs: string) => readFileInProject(rootPath, abs);
            const resolved = resolveWithin(root, str(args, 'path'));
            if (!resolved.ok) return resolved;
            const rel = relTo(root, resolved.value);
            return { ok: true as const, value: { root, abs: resolved.value, rel, label, readAbs } };
        });

    const execute = async (call: ToolCall): Promise<string> => {
        const name = call.function?.name ?? '';
        const args = readArgs(call);

        switch (name) {
            case 'read_file': {
                const target = await resolveReadTarget(args);
                if (!target.ok) return target.error;
                const { rel, label, readAbs, abs } = target.value;
                const startLine = optInt(args, 'start_line');
                const endLine = optInt(args, 'end_line');
                try {
                    const content = await readAbs(abs);
                    if (startLine !== undefined || endLine !== undefined) {
                        const lines = splitLines(content);
                        const total = lines.length;
                        const start = Math.max(1, startLine ?? 1);
                        const end = Math.min(total, endLine ?? total);
                        if (start > total) {
                            return `Error: start_line ${start} is beyond end of ${rel}${label} (${total} lines).`;
                        }
                        if (start > end) {
                            return `Error: start_line (${start}) must be <= end_line (${end}).`;
                        }
                        let body = formatLineRange(lines, start, end);
                        if (body.length > MAX_RANGE_READ_CHARS) {
                            body = `${body.slice(0, MAX_RANGE_READ_CHARS)}\n… [truncated — use a narrower line range]`;
                        }
                        return `${rel}${label} (${total} lines total)\n${body}`;
                    }
                    if (content.length > MAX_READ_CHARS) {
                        return `${content.slice(0, MAX_READ_CHARS)}\n\n… [truncated — ${rel}${label} is ${content.length} characters, ${splitLines(content).length} lines; use start_line/end_line or file_info]`;
                    }
                    return content.length ? content : `(${rel}${label} is empty)`;
                } catch (err) {
                    return `Error: could not read "${rel}${label}" (it may not exist or not be a text file): ${errMessage(err)}`;
                }
            }

            case 'file_info': {
                const target = await resolveReadTarget(args);
                if (!target.ok) return target.error;
                const { rel, label, readAbs, abs } = target.value;
                try {
                    const content = await readAbs(abs);
                    const lines = splitLines(content).length;
                    const bytes = new TextEncoder().encode(content).length;
                    return `${rel}${label}: ${lines} lines, ${bytes} bytes`;
                } catch (err) {
                    return `Error: could not stat "${rel}${label}": ${errMessage(err)}`;
                }
            }

            case 'list_dir': {
                const projectArg = optStr(args, 'project');
                let root = projectRoot;
                let label = '';
                if (projectArg) {
                    const proj = resolveRecentProject(projectArg, recentProjects);
                    if (!proj.ok) return proj.error;
                    root = proj.value;
                    label = ` (in ${baseNameOf(proj.value)})`;
                }
                const resolved = resolveWithin(root, optStr(args, 'path') ?? '.');
                if (!resolved.ok) return resolved.error;
                const rel = relTo(root, resolved.value);
                try {
                    const listing = await listDirectory(resolved.value);
                    // Hide dot-DIRECTORIES from the agent (.git, .claude,
                    // .chatoss/worktrees, etc.) so it never sees another tool's
                    // working state — but keep dot-FILES visible (.env, .gitignore,
                    // .eslintrc are real project config). The agent can still read a
                    // hidden folder by explicit path if AGENTS.md directs it there.
                    const visible = listing.entries.filter(
                        (entry) => !(entry.isDirectory && isHiddenDirSegment(entry.name)),
                    );
                    if (visible.length === 0) return `(${rel}${label} is empty)`;
                    return visible
                        .map((entry) => (entry.isDirectory ? `${entry.name}/` : entry.name))
                        .join('\n');
                } catch (err) {
                    return `Error: could not list "${rel}${label}": ${errMessage(err)}`;
                }
            }

            case 'search': {
                const query = str(args, 'query').trim();
                if (!query) return 'Error: search needs a "query".';
                const projectArg = optStr(args, 'project');
                let root = projectRoot;
                let label = '';
                if (projectArg) {
                    const proj = resolveRecentProject(projectArg, recentProjects);
                    if (!proj.ok) return proj.error;
                    root = proj.value;
                    label = ` in ${baseNameOf(proj.value)}`;
                }
                const sub = optStr(args, 'path');
                const dir = sub ? resolveWithin(root, sub) : { ok: true as const, value: normRoot(root ?? '') };
                if (!dir.ok) return dir.error;
                if (!root) return 'Error: no project folder is open.';
                // Probe the search directory before spawning. exec_command sets it
                // as the child's cwd, and a nonexistent/non-directory path makes the
                // SPAWN itself fail with an unactionable "No such file or directory
                // (os error 2)" — the model can't tell the path was the problem and
                // retries in circles. Tell it exactly what's wrong instead.
                try {
                    await listDirectory(dir.value);
                } catch {
                    return `Error: search path "${sub ?? '.'}" is not a directory in ${baseNameOf(root)}. Use list_dir to check the layout, or omit "path" to search the whole project.`;
                }
                const contextLines = Math.min(5, Math.max(0, optInt(args, 'context_lines') ?? 0));
                const maxResults = Math.min(
                    MAX_SEARCH_LINES_CAP,
                    Math.max(1, optInt(args, 'max_results') ?? MAX_SEARCH_LINES),
                );
                const safe = query.replace(/'/g, `'\\''`);
                const excludes = SEARCH_EXCLUDE_DIRS.map((n) => `--exclude-dir='${n}'`).join(' ');
                // Also exclude hidden agent/tooling dirs so a search never surfaces
                // another agent's working state (.claude worktrees, .chatoss/worktrees,
                // .git internals, .cursor, etc.). rg respects .gitignore already, but
                // these dirs are often NOT ignored, so exclude them explicitly on BOTH
                // engines; rg additionally skips ALL hidden dirs via --glob '!.*'.
                const hiddenExcludes = HIDDEN_SEARCH_DIRS.map((n) => `--exclude-dir='${n}'`).join(' ');
                // The query is documented as "text or regex" — but the grep FALLBACK
                // used basic regex, where `|` is a LITERAL pipe (not alternation), so a
                // query like "foo|bar" silently returned "No matches found" even when
                // matches exist (rg supports `|` natively). Use `grep -E` (extended
                // regex) so the fallback matches rg's behavior: `|`, `+`, `()`, etc.
                // The command is also cross-platform: POSIX shell syntax (export/if/fi)
                // only works on macOS/Linux. On Windows use cmd.exe chaining (rg if
                // present, else findstr with /R for basic regex), probing the common
                // Homebrew/install dirs for rg on Unix.
                const platform = detectPlatform();
                let command: string;
                if (platform === 'windows') {
                    const unsafe = windowsSearchQueryProblem(query);
                    if (unsafe) return unsafe;
                    // findstr /R is a VERY limited regex (no `|`, no `+`), but it's the
                    // only built-in on Windows. Prefer rg if present (full regex),
                    // else fall back to findstr. The `2>nul` + `||` chain gives rg
                    // priority and falls through to findstr when rg is absent or finds
                    // nothing. findstr quotes use double quotes. NO escaping happens
                    // here on purpose: cmd.exe has no in-quote escape for `"`, so the
                    // guard above already refused every query that would need one —
                    // inside balanced double quotes `& | < > ^` are literal.
                    const winSafe = query;
                    command =
                        `where rg >nul 2>&1 && rg -n --no-heading -S -m 50 --glob "!.*" --glob "!**/.*/**" -- "${winSafe}" . 2>nul` +
                        ` || findstr /S /R /N /I "${winSafe}" *.txt *.ts *.tsx *.js *.jsx *.rs *.md *.json *.toml *.yml *.yaml *.sh *.ps1 *.css *.html *.py 2>nul`;
                } else {
                    const pathPrefix = platform === 'macos'
                        ? 'export PATH="/opt/homebrew/bin:/usr/local/bin:$PATH"; '
                        : 'export PATH="/usr/local/bin:$PATH"; ';
                    command =
                        pathPrefix +
                        'if command -v rg >/dev/null 2>&1; then ' +
                        `rg -n --no-heading -S -m 50 --glob '!.*' --glob '!**/.*/**' -- '${safe}' . 2>/dev/null | head -n ${maxResults}; ` +
                        'else ' +
                        `grep -rnIE -m 50 ${excludes} ${hiddenExcludes} -- '${safe}' . 2>/dev/null | head -n ${maxResults}; ` +
                        'fi';
                }
                try {
                    const result = await execCommand(command, dir.value, SEARCH_EXEC_TIMEOUT_MS);
                    // A wedged scan must resolve as a FAILED search, never as a
                    // tool call that hangs the turn — see SEARCH_EXEC_TIMEOUT_MS.
                    if (result.timed_out) {
                        return `Error: search timed out after ${SEARCH_EXEC_TIMEOUT_MS / 1000}s without finishing — the scan is stuck or the tree is too large to sweep. Narrow it with "path" or a tighter query; if it still times out, fall back to run_command (grep) and keep working.`;
                    }
                    let out = result.stdout.trim();
                    if (platform === 'windows') {
                        // The POSIX branch caps output with `| head -n`; cmd.exe
                        // has no head, so cap here — findstr /S over a big tree
                        // otherwise dumps thousands of rows into the context.
                        out = out.split('\n').slice(0, maxResults).join('\n');
                    }
                    if (!out) return `No matches for "${query}"${label}.`;

                    // Belt-and-braces: drop any surviving match that lives under a
                    // hidden dot-dir. rg's globs and grep's --exclude-dir catch most,
                    // but a match path like "./.claude/..." or "./.chatoss/worktrees/..."
                    // can slip through — the agent must never see another agent's files.
                    // A match line is "path:line:text" (rg/grep), so test the path prefix.
                    out = out
                        .split('\n')
                        .filter((line) => {
                            const colon = line.indexOf(':');
                            const pathPart = colon > 0 ? line.slice(0, colon) : line;
                            // Windows engines emit backslash paths (.\.chatoss\…)
                            // — a '/'-only split left this guard inert there.
                            const segments = pathPart.split(/[\\/]/);
                            if (segments.some((seg) => seg.startsWith('.') && seg.length > 1)) return false;
                            return true;
                        })
                        .join('\n')
                        .trim();
                    if (!out) return `No matches for "${query}"${label}.`;

                    if (contextLines > 0) {
                        const fileCache = new Map<string, string[]>();
                        const expanded: string[] = [];
                        const seen = new Set<string>();

                        for (const matchLine of out.split('\n')) {
                            if (!matchLine.trim()) continue;
                            const colon = matchLine.indexOf(':');
                            if (colon <= 0) {
                                expanded.push(matchLine);
                                continue;
                            }
                            const filePart = matchLine.slice(0, colon);
                            const afterFirst = matchLine.slice(colon + 1);
                            const lineNumMatch = /^(\d+):(.*)$/.exec(afterFirst);
                            if (!lineNumMatch) {
                                expanded.push(matchLine);
                                continue;
                            }
                            const lineNum = parseInt(lineNumMatch[1], 10);
                            // rg on Windows emits `.\src\foo.ts` — normalize to
                            // forward slashes and use the platform-aware absolute
                            // test before joining (see resolveWithin).
                            const filePosix = toPosix(filePart).replace(/^\.\//, '');
                            const absPath = isAbsolutePath(filePosix)
                                ? filePosix
                                : `${toPosix(dir.value)}/${filePosix}`.replace(/\/{2,}/g, '/');
                            const blockKey = `${absPath}:${lineNum}`;
                            if (seen.has(blockKey)) continue;
                            seen.add(blockKey);

                            let lines = fileCache.get(absPath);
                            if (!lines) {
                                try {
                                    // Root-explicit like every executor read — a sibling-
                                    // project search expands context from THAT project,
                                    // and the managed root can't misroute/deny it.
                                    const text = await readFileInProject(root, absPath);
                                    lines = splitLines(text);
                                    fileCache.set(absPath, lines);
                                } catch {
                                    expanded.push(matchLine);
                                    continue;
                                }
                            }
                            const start = Math.max(1, lineNum - contextLines);
                            const end = Math.min(lines.length, lineNum + contextLines);
                            expanded.push(`--- ${filePart}:${lineNum} ---`);
                            expanded.push(formatLineRange(lines, start, end));
                        }
                        out = expanded.join('\n');
                    }
                    return out;
                } catch (err) {
                    return `Error: search failed: ${errMessage(err)}`;
                }
            }

            case 'write_file': {
                // Writes are pinned to THIS executor's root (captured at turn start),
                // never the mutable managed root — a mid-turn project switch on screen
                // must not re-aim an in-flight turn's writes. There is still no
                // `project` arg here: cross-project WRITES stay unsupported.
                if (!projectRoot) return 'Error: no project folder is open.';
                const resolved = resolveWithin(projectRoot, str(args, 'path'));
                if (!resolved.ok) return resolved.error;
                const rel = relTo(projectRoot, resolved.value);
                const contentArg = readWriteArg(args, 'write_file', 'content');
                if (!contentArg.ok) return contentArg.error;
                if (contentArg.value === undefined) {
                    return `Error: write_file needs "content" — the complete file contents (use "" for an empty file). Received arguments: ${receivedArgs(args)}. Nothing was written.`;
                }
                const content = contentArg.value;
                let before = '';
                let existed = false;
                try {
                    before = await readFileInProject(projectRoot, resolved.value);
                    existed = true;
                } catch {
                    existed = false;
                }
                try {
                    await writeFileInProject(projectRoot, resolved.value, content);
                } catch (err) {
                    return `Error: could not write "${rel}": ${errMessage(err)}`;
                }
                record({ path: resolved.value, kind: existed ? 'modify' : 'add', before, after: content });
                return existed
                    ? `Overwrote ${rel} (${content.length} characters).`
                    : `Created ${rel} (${content.length} characters).`;
            }

            case 'edit_file': {
                if (!projectRoot) return 'Error: no project folder is open.';
                const resolved = resolveWithin(projectRoot, str(args, 'path'));
                if (!resolved.ok) return resolved.error;
                const rel = relTo(projectRoot, resolved.value);
                const oldArg = readWriteArg(args, 'edit_file', 'old_string');
                if (!oldArg.ok) return oldArg.error;
                const newArg = readWriteArg(args, 'edit_file', 'new_string');
                if (!newArg.ok) return newArg.error;
                const oldString = oldArg.value ?? '';
                if (!oldString) {
                    return `Error: edit_file needs "old_string" — the exact existing text to replace. To create a file, use write_file. Received arguments: ${receivedArgs(args)}.`;
                }
                if (newArg.value === undefined) {
                    return `Error: edit_file needs "new_string" — the replacement text (use "" to delete old_string). Received arguments: ${receivedArgs(args)}. Nothing was changed.`;
                }
                const newString = newArg.value;
                let before: string;
                try {
                    before = await readFileInProject(projectRoot, resolved.value);
                } catch (err) {
                    return `Error: could not read "${rel}" to edit it: ${errMessage(err)}`;
                }
                const occurrences = countOccurrences(before, oldString);
                if (occurrences === 0) {
                    return buildEditNotFoundError(rel, before, oldString);
                }
                if (occurrences > 1) {
                    return buildEditNotUniqueError(rel, before, oldString, occurrences);
                }
                // Splice, never String.replace: a string replacement still expands $' $&
                // $` and $$, so `'$'` in new_string pasted the rest of the file after
                // the match and `DO $$` came out as `DO $`.
                const index = before.indexOf(oldString);
                const after = before.slice(0, index) + newString + before.slice(index + oldString.length);
                try {
                    await writeFileInProject(projectRoot, resolved.value, after);
                } catch (err) {
                    return `Error: could not write "${rel}": ${errMessage(err)}`;
                }
                record({ path: resolved.value, kind: 'modify', before, after });
                return `Edited ${rel}.`;
            }

            default:
                return `Error: unknown tool "${name}".`;
        }
    };

    return { execute, recordedChanges };
}

// ── Worktree tool schemas (engine-intercepted — NO executor here) ────────────
// merge_worktree / leave_worktree are dispatched by the Code engine
// (useChat.ts), NOT by createCodeToolExecutor — they call the engine's
// mergeWorktree / removeWorktree callbacks (which run git in the MAIN checkout,
// never the agent's own worktree cwd). The schemas live HERE (in the pure,
// testable module) rather than in the React hook so lib/codeToolSchemas.test.ts
// can validate them without importing the CSS-laden hook. This mirrors how
// run_command's schema lives in the hook only because its executor is also
// intercepted; the worktree schemas are pure data, so they belong with the
// other advertised Code tool definitions.

export const mergeWorktreeToolName = 'merge_worktree';
export const MERGE_WORKTREE_TOOL: ToolDefinition = {
    type: 'function',
    function: {
        name: mergeWorktreeToolName,
        description:
            "Merge this chat's worktree branch into its parent branch and leave the worktree, returning the chat to the parent branch. Call this — NOT raw git — when the user asks to merge/finish a worktree and go back to the parent branch. It commits any uncommitted work, merges the branch into the parent in the main checkout, removes the worktree folder, and switches this chat back to the parent branch (the next turn's Root is the parent branch). If the merge hits conflicts, a Merge agent runs automatically to resolve them. Only works when this chat is currently in a worktree; returns an error otherwise. Do NOT instead run `git worktree remove` / `git merge` yourself — removing your own worktree cwd breaks subsequent shell commands.",
        parameters: {
            type: 'object',
            properties: {},
        },
    },
};

export const leaveWorktreeToolName = 'leave_worktree';
export const LEAVE_WORKTREE_TOOL: ToolDefinition = {
    type: 'function',
    function: {
        name: leaveWorktreeToolName,
        description:
            "Leave this chat's worktree and return to the parent branch WITHOUT merging or deleting the worktree's branch — the work is preserved on the branch and you can Resume the worktree later. Call this — NOT raw git — when the user wants to leave the worktree but keep the work for later. Only works when this chat is currently in a worktree; returns an error otherwise. Do NOT instead run `git worktree remove` yourself — removing your own worktree cwd breaks subsequent shell commands.",
        parameters: {
            type: 'object',
            properties: {},
        },
    },
};
