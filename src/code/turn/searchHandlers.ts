// Kanban card 7 — "grep is ineffective; look at indexing/summarizing instead".
//
// An investigation settled the open question: DO NOT build embeddings or
// per-file AI summaries (silent staleness — an index that lies is worse than
// no index — plus token burn and invalidation complexity, for marginal gain
// over good structural search). This module is the alternative: three
// tools, all computed FRESH on every call from the live filesystem, so they
// can never go stale the way a cached summary can.
//
//   repo_outline  — a directory tree (pruned to what matters) plus per-file
//                   top-level symbols (exports/functions/classes/types for
//                   TS/TSX/JS, pub items for Rust). The "index" the owner
//                   wanted, computed on demand instead of cached.
//   find_files    — locate files by name/glob (lib/globMatch.ts's engine)
//                   without shelling out to `find`.
//   search_files  — search file CONTENTS and report hits GROUPED BY FILE
//                   with counts, instead of the flat "head -N lines" the
//                   existing `search` tool applies to raw rg/grep output.
//                   That flat cap is the reported bug ("search showed 2
//                   files then stopped"): when the first one or two matched
//                   files have many hits, `head -N` fills the whole budget
//                   before a broad query ever reaches the third file, and
//                   the model has no idea dozens more files matched. This
//                   tool reads candidate files directly (bounded — see
//                   MAX_SEARCH_FILES_SCANNED) instead of shelling out, which
//                   also sidesteps the "rg not on PATH" reliability problem
//                   documented in AGENTS.md's search-reliability gotcha.
//
// Shape: pure computation (symbol extraction, tree rendering, grouping,
// truncation reporting — everything `searchHandlers.test.ts` unit-tests with
// plain data) plus a thin TurnToolContext handler on top, following
// fileHandlers.ts / externalHandlers.ts. Impure I/O (listing/reading project
// files) is INJECTED via SearchToolContext, never imported — see
// turn/toolContext.ts's header for why: it is what makes the dispatch
// testable from a plain object in `npx tsx`, with no React and no Tauri
// bridge.

import { baseName, toPosix } from '../../lib/paths';
import { filterIgnoredPaths } from '../../lib/pathIgnore';
import { findMatchingFiles } from '../../lib/globMatch';
import { optStr, resolveRecentProject, str } from '../../lib/codeTools';
import { capToolResult } from '../../lib/context';
import type { ToolOutcome, TurnToolContext } from './toolContext';

export const REPO_OUTLINE_NAME = 'repo_outline';
export const FIND_FILES_NAME = 'find_files';
export const SEARCH_FILES_NAME = 'search_files';

// Passed to listProjectFiles at the wiring site (useChat.ts) — exported
// so there is one number to change, not two. Generous because find_files and
// search_files both need to see the WHOLE tracked file list to be useful on
// a big repo; listProjectFiles' own git/walk path stays fast even at this
// size (git ls-files, or a depth-bounded walk).
export const SEARCH_TOOLS_FILE_LIMIT = 20_000;

// ── Cross-cutting: the "impure" seam ────────────────────────────────────────

/**
 * What handleSearchTool needs beyond the base TurnToolContext. Both methods
 * are the same shape as lib/desktop.ts's listProjectFiles/readFileInProject —
 * the wiring site binds them directly — but are injected rather than
 * imported so this module (and its test) never touches the Tauri bridge.
 */
export interface SearchToolContext extends TurnToolContext {
    /** Repo-relative file paths under `root` (git-aware, gitignore-respecting,
     *  walk fallback for non-git folders — lib/desktop.ts's listProjectFiles). */
    listProjectFiles(root: string): Promise<string[]>;
    /** Read one file's content, confined to `root`. Rejects on failure (binary,
     *  missing, permission) — every caller here catches and skips rather than
     *  failing the whole tool over one unreadable file. */
    readProjectFile(root: string, path: string): Promise<string>;
    /** Known projects the user has opened before, for the optional "project"
     *  argument — the same convention read_file/list_dir/search already use. */
    recentProjects(): readonly string[];
}

// ── Path scoping (pure) ──────────────────────────────────────────────────────

/**
 * Filter a path list down to one already-known-to-exist subdirectory (the
 * optional "path" argument every one of these tools accepts). A prefix
 * compare would wrongly match a SIBLING directory that merely shares a
 * prefix (`src/lib` must not match `src/library/x.ts`), so this requires an
 * exact segment boundary — the same distinction relativeUnderRoot makes for
 * absolute paths, applied here to repo-relative ones.
 */
export function scopeToSubpath(paths: readonly string[], subpath: string | undefined): string[] {
    if (!subpath) return [...paths];
    const norm = toPosix(subpath).trim().replace(/^\.\//, '').replace(/^\/+/, '').replace(/\/+$/, '');
    if (!norm || norm === '.') return [...paths];
    return paths.filter((p) => {
        const pp = toPosix(p).replace(/^\/+/, '');
        return pp === norm || pp.startsWith(`${norm}/`);
    });
}

/** Extension of a repo-relative path, lower-cased, '' for an extension-less
 *  name or a dotfile (`.env` has no extension — the leading dot is the name). */
function extOf(relPath: string): string {
    const base = baseName(relPath);
    const dot = base.lastIndexOf('.');
    return dot > 0 ? base.slice(dot).toLowerCase() : '';
}

// ── repo_outline: symbol extraction (pure) ──────────────────────────────────
//
// Regex-heuristic, not a real parser — deliberately, matching this codebase's
// existing index tools (parseAgentsSections' `/^##\s+(.+)$/`): a top-level
// declaration is identified by having NO leading whitespace, which is true
// for any formatter-conformant TS/JS/Rust file and cheaply excludes anything
// nested inside a function/class/impl body. This is a lightweight heuristic
// on purpose — the whole point of card 7's decision is a fast, honest,
// never-stale index over a real (and expensive) parse/AI summary.

export type OutlineSymbolKind =
    | 'function'
    | 'class'
    | 'interface'
    | 'type'
    | 'const'
    | 'enum'
    | 'struct'
    | 'trait'
    | 'impl'
    | 'mod'
    | 'default';

export interface OutlineSymbol {
    kind: OutlineSymbolKind;
    name: string;
    /** `export` (TS/JS) or `pub` (Rust). Meaningless for 'impl'/'default'. */
    exported: boolean;
}

const JS_FAMILY_EXTENSIONS = new Set(['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs']);
const RUST_EXTENSIONS = new Set(['.rs']);

const IDENT = '[A-Za-z_$][\\w$]*';
const TS_PATTERNS: { re: RegExp; kind: OutlineSymbolKind; exported: boolean }[] = [
    { re: new RegExp(`^export\\s+default\\s+(?:async\\s+)?function\\s*\\*?\\s*(${IDENT})?`), kind: 'function', exported: true },
    { re: new RegExp(`^export\\s+default\\s+(?:abstract\\s+)?class\\s+(${IDENT})?`), kind: 'class', exported: true },
    { re: new RegExp(`^export\\s+default\\s+(${IDENT})\\s*;?\\s*$`), kind: 'default', exported: true },
    { re: new RegExp(`^export\\s+(?:async\\s+)?function\\s*\\*?\\s+(${IDENT})`), kind: 'function', exported: true },
    { re: new RegExp(`^export\\s+(?:abstract\\s+)?class\\s+(${IDENT})`), kind: 'class', exported: true },
    { re: new RegExp(`^export\\s+interface\\s+(${IDENT})`), kind: 'interface', exported: true },
    { re: new RegExp(`^export\\s+type\\s+(${IDENT})`), kind: 'type', exported: true },
    { re: new RegExp(`^export\\s+enum\\s+(${IDENT})`), kind: 'enum', exported: true },
    { re: new RegExp(`^export\\s+(?:const|let|var)\\s+(${IDENT})`), kind: 'const', exported: true },
    { re: new RegExp(`^(?:export\\s+)?abstract\\s+class\\s+(${IDENT})`), kind: 'class', exported: false },
    { re: new RegExp(`^(?:async\\s+)?function\\s*\\*?\\s+(${IDENT})`), kind: 'function', exported: false },
    { re: new RegExp(`^class\\s+(${IDENT})`), kind: 'class', exported: false },
    { re: new RegExp(`^interface\\s+(${IDENT})`), kind: 'interface', exported: false },
    { re: new RegExp(`^type\\s+(${IDENT})\\s*=`), kind: 'type', exported: false },
];

const RUST_IDENT = '[A-Za-z_][\\w]*';
const RUST_PATTERNS: { re: RegExp; kind: OutlineSymbolKind; exported: boolean }[] = [
    { re: new RegExp(`^pub(?:\\([^)]*\\))?\\s+(?:async\\s+)?(?:unsafe\\s+)?fn\\s+(${RUST_IDENT})`), kind: 'function', exported: true },
    { re: new RegExp(`^pub(?:\\([^)]*\\))?\\s+struct\\s+(${RUST_IDENT})`), kind: 'struct', exported: true },
    { re: new RegExp(`^pub(?:\\([^)]*\\))?\\s+enum\\s+(${RUST_IDENT})`), kind: 'enum', exported: true },
    { re: new RegExp(`^pub(?:\\([^)]*\\))?\\s+trait\\s+(${RUST_IDENT})`), kind: 'trait', exported: true },
    { re: new RegExp(`^pub(?:\\([^)]*\\))?\\s+(?:const|static)\\s+(?:mut\\s+)?(${RUST_IDENT})`), kind: 'const', exported: true },
    { re: new RegExp(`^pub(?:\\([^)]*\\))?\\s+mod\\s+(${RUST_IDENT})`), kind: 'mod', exported: true },
    { re: new RegExp(`^(?:async\\s+)?(?:unsafe\\s+)?fn\\s+(${RUST_IDENT})`), kind: 'function', exported: false },
    { re: new RegExp(`^struct\\s+(${RUST_IDENT})`), kind: 'struct', exported: false },
    { re: new RegExp(`^enum\\s+(${RUST_IDENT})`), kind: 'enum', exported: false },
    { re: new RegExp(`^trait\\s+(${RUST_IDENT})`), kind: 'trait', exported: false },
    { re: new RegExp(`^mod\\s+(${RUST_IDENT})`), kind: 'mod', exported: false },
    // impl Foo / impl<T> Foo<T> / impl Trait for Foo — captures the TYPE being
    // implemented (the identifier after "for" when present), dropping generics.
    { re: new RegExp(`^impl(?:<[^>]*>)?\\s+(?:${RUST_IDENT}(?:::${RUST_IDENT})*(?:<[^>]*>)?\\s+for\\s+)?(${RUST_IDENT}(?:::${RUST_IDENT})*)`), kind: 'impl', exported: false },
];

function extractFromLines(
    content: string,
    patterns: readonly { re: RegExp; kind: OutlineSymbolKind; exported: boolean }[],
): OutlineSymbol[] {
    const out: OutlineSymbol[] = [];
    const seen = new Set<string>();
    for (const rawLine of content.split('\n')) {
        // Top-level heuristic: a formatter never indents a module-scope
        // declaration, so any leading whitespace means "nested — skip".
        if (/^[ \t]/.test(rawLine)) continue;
        const line = rawLine.trim();
        if (!line) continue;
        for (const { re, kind, exported } of patterns) {
            const m = re.exec(line);
            if (!m) continue;
            const name = m[1] ?? 'default';
            const key = `${kind}:${name}:${exported}`;
            if (!seen.has(key)) {
                seen.add(key);
                out.push({ kind, name, exported });
            }
            break;
        }
    }
    return out;
}

export const extractTsSymbols = (content: string): OutlineSymbol[] => extractFromLines(content, TS_PATTERNS);
export const extractRustSymbols = (content: string): OutlineSymbol[] => extractFromLines(content, RUST_PATTERNS);

/** Dispatch symbol extraction by extension. Any language not (yet) covered —
 *  Python, Go, Swift, … — returns [], so the file still appears in the tree,
 *  just with no symbol block. That is a deliberate "at minimum TS/Rust"
 *  scope decision, not an oversight. */
export function extractOutlineSymbols(content: string, relPath: string): OutlineSymbol[] {
    const ext = extOf(relPath);
    if (JS_FAMILY_EXTENSIONS.has(ext)) return extractTsSymbols(content);
    if (RUST_EXTENSIONS.has(ext)) return extractRustSymbols(content);
    return [];
}

/** True for a path whose extension marks it a source file this module knows
 *  how to extract symbols from — the set repo_outline spends its (bounded)
 *  read budget on. */
export function isOutlineSourceFile(relPath: string): boolean {
    const ext = extOf(relPath);
    return JS_FAMILY_EXTENSIONS.has(ext) || RUST_EXTENSIONS.has(ext);
}

function symbolLine(relPath: string, s: OutlineSymbol): string {
    if (s.kind === 'impl') return `impl ${s.name}`;
    if (s.kind === 'default') return `export default ${s.name}`;
    if (!s.exported) return `${s.kind} ${s.name}`;
    return RUST_EXTENSIONS.has(extOf(relPath)) ? `pub ${s.kind} ${s.name}` : `export ${s.kind} ${s.name}`;
}

// ── repo_outline: directory tree (pure) ──────────────────────────────────────

interface TreeDir {
    dirs: Map<string, TreeDir>;
    files: string[];
}

function buildTree(paths: readonly string[]): TreeDir {
    const root: TreeDir = { dirs: new Map(), files: [] };
    for (const p of paths) {
        const parts = toPosix(p).split('/').filter(Boolean);
        if (parts.length === 0) continue;
        let node = root;
        for (let i = 0; i < parts.length - 1; i += 1) {
            const seg = parts[i];
            let child = node.dirs.get(seg);
            if (!child) {
                child = { dirs: new Map(), files: [] };
                node.dirs.set(seg, child);
            }
            node = child;
        }
        node.files.push(parts[parts.length - 1]);
    }
    return root;
}

/** Cap on directories/files listed directly under any ONE directory — a repo
 *  with hundreds of files flattened into one folder must not dominate the
 *  whole outline with that one listing. */
export const MAX_OUTLINE_ENTRIES_PER_DIR = 25;

function renderTree(node: TreeDir, prefix: string, lines: string[]): void {
    const dirNames = [...node.dirs.keys()].sort((a, b) => a.localeCompare(b));
    const dirsShown = dirNames.slice(0, MAX_OUTLINE_ENTRIES_PER_DIR);
    for (const name of dirsShown) {
        lines.push(`${prefix}${name}/`);
        renderTree(node.dirs.get(name) as TreeDir, `${prefix}  `, lines);
    }
    const dirsHidden = dirNames.length - dirsShown.length;
    if (dirsHidden > 0) lines.push(`${prefix}… and ${dirsHidden} more director${dirsHidden === 1 ? 'y' : 'ies'}`);

    const fileNames = [...node.files].sort((a, b) => a.localeCompare(b));
    const filesShown = fileNames.slice(0, MAX_OUTLINE_ENTRIES_PER_DIR);
    for (const name of filesShown) lines.push(`${prefix}${name}`);
    const filesHidden = fileNames.length - filesShown.length;
    if (filesHidden > 0) lines.push(`${prefix}… and ${filesHidden} more file${filesHidden === 1 ? '' : 's'}`);
}

/** Cap on total paths fed into the tree at all — the top-level truncation
 *  that keeps a 5,000-file repo's outline bounded regardless of how flat or
 *  deep it is. Files beyond this (alphabetically) are simply not shown;
 *  narrowing with "path" is how the model sees the rest. */
export const MAX_OUTLINE_PATHS = 500;

export function buildDirectoryTreeText(paths: readonly string[]): { text: string; shown: number; total: number } {
    const total = paths.length;
    const sorted = [...paths].sort((a, b) => a.localeCompare(b));
    const capped = total > MAX_OUTLINE_PATHS ? sorted.slice(0, MAX_OUTLINE_PATHS) : sorted;
    const lines: string[] = [];
    renderTree(buildTree(capped), '', lines);
    return { text: lines.join('\n'), shown: capped.length, total };
}

/** Read budget for symbol extraction — one Tauri round trip per file, so this
 *  stays small even though the tree itself (path strings only) can show many
 *  more entries than this. */
export const MAX_OUTLINE_SYMBOL_FILES = 40;

export function formatRepoOutline(
    scopeLabel: string,
    scopedPaths: readonly string[],
    symbolsByFile: ReadonlyMap<string, OutlineSymbol[]>,
    sourceFileTotal: number,
): string {
    if (scopedPaths.length === 0) {
        return `Repo outline${scopeLabel}: 0 files (after ignoring build/vendor/hidden directories).`;
    }
    const { text, shown, total } = buildDirectoryTreeText(scopedPaths);
    const treeNote =
        total > shown ? ` (showing first ${shown} of ${total} files, alphabetically — pass "path" to scope to one area)` : '';
    const parts: string[] = [`Repo outline${scopeLabel} — ${total} file${total === 1 ? '' : 's'}${treeNote}:`, text];

    let anySymbols = false;
    for (const [path, symbols] of symbolsByFile) {
        if (symbols.length === 0) continue;
        anySymbols = true;
        parts.push([path, ...symbols.map((s) => `  ${symbolLine(path, s)}`)].join('\n'));
    }
    const symbolFilesShown = symbolsByFile.size;
    if (!anySymbols && sourceFileTotal === 0) {
        parts.push('(No .ts/.tsx/.js/.jsx/.rs source files found to extract symbols from.)');
    } else if (sourceFileTotal > symbolFilesShown) {
        parts.push(
            `(Symbols shown for ${symbolFilesShown} of ${sourceFileTotal} source files — pass "path" to scope to one area for full coverage.)`,
        );
    }
    return parts.join('\n\n');
}

// ── find_files: result formatting (pure) ────────────────────────────────────

/** Files listed by name is cheap (just strings), so this can be generous —
 *  the expensive resource (per-file content reads) is search_files' problem,
 *  not this one's. */
export const MAX_FIND_FILES_RESULTS = 150;

export function formatFindFilesResult(glob: string, matches: readonly string[], candidateTotal: number, scopeLabel: string): string {
    if (matches.length === 0) {
        return `No files matched "${glob}"${scopeLabel} (searched ${candidateTotal} file${candidateTotal === 1 ? '' : 's'}).`;
    }
    const capped = matches.length > MAX_FIND_FILES_RESULTS;
    const shown = capped ? matches.slice(0, MAX_FIND_FILES_RESULTS) : matches;
    const header = `${matches.length} file${matches.length === 1 ? '' : 's'} matched "${glob}"${scopeLabel}${
        capped ? ` — showing first ${MAX_FIND_FILES_RESULTS}` : ''
    }:`;
    return [header, ...shown].join('\n');
}

// ── search_files: content matching + grouped formatting (pure) ─────────────

const BINARY_EXTENSIONS = new Set([
    '.png', '.jpg', '.jpeg', '.gif', '.bmp', '.ico', '.webp', '.avif',
    '.woff', '.woff2', '.ttf', '.otf', '.eot',
    '.pdf', '.zip', '.gz', '.tar', '.7z', '.rar', '.jar',
    '.mp3', '.mp4', '.mov', '.avi', '.wav', '.ogg', '.flac',
    '.exe', '.dll', '.so', '.dylib', '.bin', '.wasm', '.class',
    '.icns', '.psd', '.ai', '.sketch',
]);

/** Cheap pre-filter so search_files doesn't spend its read budget on files
 *  that can never usefully match a text/regex query. Best-effort by
 *  extension, not a content sniff — worst case a binary slips through and
 *  wastes one read, which is a performance nit, not a correctness bug. */
export function looksLikeTextFile(relPath: string): boolean {
    return !BINARY_EXTENSIONS.has(extOf(relPath));
}

export interface FileHit {
    line: number;
    text: string;
}

export interface FileHitGroup {
    path: string;
    /** Example hits, already capped at MAX_HITS_PER_FILE. */
    hits: FileHit[];
    /** The TRUE count in this file, which may exceed hits.length. */
    totalHitsInFile: number;
}

/** Example lines kept per file — enough for the model to recognize whether a
 *  file is relevant without this one file's hits dominating the result. */
export const MAX_HITS_PER_FILE = 20;

/**
 * Find every line in `content` matching `query`. `query` is tried as a regex
 * first (case-insensitive unless `caseSensitive`); an invalid pattern (e.g. an
 * unbalanced group) degrades to a literal substring match rather than
 * failing the whole tool — the same self-healing spirit as the existing
 * `search` tool's rg/grep fallback.
 */
export function findHitsInContent(content: string, query: string, caseSensitive: boolean): { hits: FileHit[]; total: number } {
    const flags = caseSensitive ? '' : 'i';
    let regex: RegExp;
    try {
        regex = new RegExp(query, flags);
    } catch {
        regex = new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), flags);
    }
    const lines = content.split('\n');
    const hits: FileHit[] = [];
    let total = 0;
    for (let i = 0; i < lines.length; i += 1) {
        if (!regex.test(lines[i])) continue;
        total += 1;
        if (hits.length < MAX_HITS_PER_FILE) hits.push({ line: i + 1, text: lines[i].slice(0, 300) });
    }
    return { hits, total };
}

/** Read budget: candidate files beyond this (after path/glob scoping) are not
 *  scanned at all, and the result says so — never a silent partial scan. */
export const MAX_SEARCH_FILES_SCANNED = 400;
/** How many matched files are named (with counts) in the breadth list. */
export const MAX_FILES_LISTED = 50;
/** Of the matched files, how many get example lines (the "depth" the breadth
 *  constraint trades away first when the budget is tight). */
export const MAX_EXAMPLE_FILES = 8;
export const MAX_LINES_PER_EXAMPLE = 3;

export interface SearchFilesStats {
    filesScanned: number;
    /** Candidate files after path/glob scoping, BEFORE the scan cap. */
    candidateFiles: number;
}

/**
 * The fix for "search showed 2 files then stopped": report BREADTH first —
 * every matched file's name and hit count — before spending any of the
 * budget on per-line detail, and only then show example lines for the
 * top-hit files. A flat "first N lines total" cap (the existing `search`
 * tool's behavior) can exhaust its whole budget inside file #1 when that file
 * has many hits, so a broad query never even reveals that other files
 * matched at all.
 */
export function formatGroupedSearchResults(
    query: string,
    groups: readonly FileHitGroup[],
    stats: SearchFilesStats,
    scopeLabel: string,
): string {
    const scanTruncated = stats.candidateFiles > stats.filesScanned;
    const scanClause = scanTruncated
        ? `, scanned ${stats.filesScanned} of ${stats.candidateFiles} candidate files — narrow with "path"/"glob" for full coverage`
        : ` (scanned ${stats.filesScanned} file${stats.filesScanned === 1 ? '' : 's'})`;

    if (groups.length === 0) {
        return `No matches for "${query}"${scopeLabel}${scanClause}.`;
    }

    const totalHits = groups.reduce((sum, g) => sum + g.totalHitsInFile, 0);
    const sorted = [...groups].sort((a, b) => b.totalHitsInFile - a.totalHitsInFile || a.path.localeCompare(b.path));

    const listed = sorted.slice(0, MAX_FILES_LISTED);
    const listHidden = sorted.length - listed.length;
    const fileListLines = listed.map((g) => `  ${g.path} (${g.totalHitsInFile})`);
    if (listHidden > 0) {
        fileListLines.push(`  … and ${listHidden} more file${listHidden === 1 ? '' : 's'} matched (showing top ${MAX_FILES_LISTED} by hit count)`);
    }

    const header = `Found ${totalHits} match${totalHits === 1 ? '' : 'es'} across ${groups.length} file${groups.length === 1 ? '' : 's'}${scopeLabel}${scanClause}.`;

    const exampleFiles = sorted.slice(0, MAX_EXAMPLE_FILES);
    const exampleLines: string[] = [];
    for (const g of exampleFiles) {
        exampleLines.push(`--- ${g.path} ---`);
        const shown = g.hits.slice(0, MAX_LINES_PER_EXAMPLE);
        for (const hit of shown) exampleLines.push(`L${hit.line}: ${hit.text}`);
        const moreInFile = g.totalHitsInFile - shown.length;
        if (moreInFile > 0) exampleLines.push(`  … ${moreInFile} more hit${moreInFile === 1 ? '' : 's'} in this file`);
    }
    const exampleHidden = groups.length - exampleFiles.length;
    if (exampleHidden > 0) {
        exampleLines.push(
            `(Example lines shown for the top ${MAX_EXAMPLE_FILES} files by hit count; ${exampleHidden} more matched file${exampleHidden === 1 ? '' : 's'} listed above by name only.)`,
        );
    }

    return [header, ...fileListLines, '', ...exampleLines].join('\n');
}

// ── Argument parsing ─────────────────────────────────────────────────────────

function optBool(args: Record<string, unknown>, key: string): boolean {
    const v = args[key];
    if (typeof v === 'boolean') return v;
    if (typeof v === 'string') return /^(true|1|yes)$/i.test(v.trim());
    return false;
}

// ── The impure orchestration (I/O injected via ctx) ─────────────────────────

async function runRepoOutline(ctx: SearchToolContext, root: string, label: string): Promise<string> {
    const pathArg = optStr(ctx.args, 'path');
    const allFiles = await ctx.listProjectFiles(root);
    const visible = filterIgnoredPaths(allFiles);
    const scoped = scopeToSubpath(visible, pathArg);
    if (scoped.length === 0) {
        return pathArg
            ? `Error: "${pathArg}" has no visible files${label} (it may not exist, or everything under it is ignored). Use list_dir to check the layout.`
            : formatRepoOutline(label, scoped, new Map(), 0);
    }
    const sourceFiles = scoped.filter(isOutlineSourceFile).sort((a, b) => a.localeCompare(b));
    const symbolFiles = sourceFiles.slice(0, MAX_OUTLINE_SYMBOL_FILES);
    const symbolsByFile = new Map<string, OutlineSymbol[]>();
    for (const relPath of symbolFiles) {
        try {
            const content = await ctx.readProjectFile(root, relPath);
            symbolsByFile.set(relPath, extractOutlineSymbols(content, relPath));
        } catch {
            // Unreadable (permission race, binary despite the extension, a
            // delete mid-scan) — omit silently rather than failing the whole
            // outline over one file.
        }
    }
    return formatRepoOutline(label, scoped, symbolsByFile, sourceFiles.length);
}

async function runFindFiles(ctx: SearchToolContext, root: string, label: string): Promise<string> {
    const glob = str(ctx.args, 'glob').trim();
    if (!glob) return 'Error: find_files needs a "glob" pattern, e.g. "*.test.ts" or "src/**/*.tsx".';
    const pathArg = optStr(ctx.args, 'path');
    const allFiles = await ctx.listProjectFiles(root);
    const visible = filterIgnoredPaths(allFiles);
    const scoped = scopeToSubpath(visible, pathArg);
    const matches = findMatchingFiles(scoped, glob).sort((a, b) => a.localeCompare(b));
    return formatFindFilesResult(glob, matches, scoped.length, label);
}

async function runSearchFiles(ctx: SearchToolContext, root: string, label: string): Promise<string> {
    const query = str(ctx.args, 'query').trim();
    if (!query) return 'Error: search_files needs a "query" (text or regex).';
    const pathArg = optStr(ctx.args, 'path');
    const globArg = optStr(ctx.args, 'glob');
    const caseSensitive = optBool(ctx.args, 'case_sensitive');

    const allFiles = await ctx.listProjectFiles(root);
    const visible = filterIgnoredPaths(allFiles);
    let candidates = scopeToSubpath(visible, pathArg);
    if (globArg) candidates = findMatchingFiles(candidates, globArg);
    candidates = candidates.filter(looksLikeTextFile).sort((a, b) => a.localeCompare(b));

    const candidateTotal = candidates.length;
    const toScan = candidates.slice(0, MAX_SEARCH_FILES_SCANNED);
    const groups: FileHitGroup[] = [];
    for (const relPath of toScan) {
        let content: string;
        try {
            content = await ctx.readProjectFile(root, relPath);
        } catch {
            continue;
        }
        const { hits, total } = findHitsInContent(content, query, caseSensitive);
        if (total > 0) groups.push({ path: relPath, hits, totalHitsInFile: total });
    }
    return formatGroupedSearchResults(query, groups, { filesScanned: toScan.length, candidateFiles: candidateTotal }, label);
}

async function runSearchTool(ctx: SearchToolContext): Promise<string> {
    try {
        const projectArg = optStr(ctx.args, 'project');
        let root = ctx.projectRoot;
        let label = '';
        if (projectArg) {
            const proj = resolveRecentProject(projectArg, [...ctx.recentProjects()]);
            if (!proj.ok) return proj.error;
            root = proj.value;
            label = ` in ${baseName(proj.value)}`;
        }
        if (!root) return 'Error: no project folder is open.';

        if (ctx.toolName === REPO_OUTLINE_NAME) return await runRepoOutline(ctx, root, label);
        if (ctx.toolName === FIND_FILES_NAME) return await runFindFiles(ctx, root, label);
        if (ctx.toolName === SEARCH_FILES_NAME) return await runSearchFiles(ctx, root, label);
        return `Error: unknown search tool "${ctx.toolName}".`;
    } catch (err) {
        // Backstop: every branch above already catches its own I/O, but a
        // handler must never let an exception skip its owed tool result (that
        // breaks OpenRouter's tool-call pairing for the rest of the batch).
        return `Error: ${ctx.toolName} failed: ${err instanceof Error ? err.message : String(err)}`;
    }
}

/** The one-line `⚙` annotation, mirroring fileHandlers.ts's fileToolNote:
 *  errors surface verbatim (first line), a success gets a short label. */
function searchToolNote(ctx: SearchToolContext, result: string): string {
    if (result.startsWith('Error')) return result.split('\n')[0] ?? result;
    if (ctx.toolName === REPO_OUTLINE_NAME) return `outlined \`${String(ctx.args.path ?? '.')}\``;
    if (ctx.toolName === FIND_FILES_NAME) return `found \`${String(ctx.args.glob ?? '')}\``;
    return `searched \`${String(ctx.args.query ?? '')}\``;
}

/** repo_outline · find_files · search_files — all three are read-only lookups
 *  computed fresh from the live filesystem, so (unlike write_file/edit_file)
 *  they need no readOnly gate: Plan/Ask may call them exactly like read_file. */
export async function handleSearchTool(ctx: SearchToolContext): Promise<ToolOutcome> {
    const detail =
        ctx.toolName === SEARCH_FILES_NAME
            ? String(ctx.args.query ?? '')
            : ctx.toolName === FIND_FILES_NAME
              ? String(ctx.args.glob ?? '')
              : String(ctx.args.path ?? '.');
    const result = await ctx.withRunningTool(ctx.toolName, detail, () => runSearchTool(ctx));
    ctx.toolResult(capToolResult(result, ctx.toolName));
    ctx.gear(ctx.toolName, searchToolNote(ctx, result));
    return 'next';
}
