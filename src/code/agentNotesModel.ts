import { diffLines } from 'diff';
import { dirName, toPosix } from '../lib/paths';
import type { AgentChangeRange } from './agentChanges';

/** A concise plain-language summary that never expands into one long sentence
 *  when an agent touched many separate ranges. */
export const agentChangeSummary = (ranges: readonly AgentChangeRange[]): string => {
    const count = ranges.length;
    if (count === 0) return 'The agent edited this file.';
    return `Updated ${count === 1 ? 'one section' : `${count} sections`} in the latest agent pass.`;
};

export interface AgentNotesDraft {
    /** A specific, grounded description of the code that changed. */
    summary: string;
    /** The human request this edit answers, when it is known. */
    intent: string | null;
}

/** Condense the request that triggered an edit into one honest "why" line.
 *  This is deliberately the user's own words, not an invented explanation of
 *  the agent's intent. Code fences and repeated whitespace are removed, the
 *  first sentence is preferred, and long prompts are capped. */
export const condenseRequestForNotes = (
    text: string | null | undefined,
    max = 160,
): string | null => {
    if (!text) return null;
    const flat = text
        .replace(/```[\s\S]*?```/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
    if (!flat) return null;
    const firstSentence = flat.match(/^(.{1,180}?[.!?])(?:\s|$)/)?.[1] ?? flat;
    return firstSentence.length > max
        ? `${firstSentence.slice(0, Math.max(1, max - 1)).trimEnd()}…`
        : firstSentence;
};

interface SymbolRef {
    name: string;
    style: boolean;
}

const CONTROL_WORDS = new Set([
    'if', 'for', 'while', 'switch', 'catch', 'return', 'throw', 'else', 'do',
    'try', 'case', 'break', 'continue', 'new', 'delete', 'typeof', 'instanceof',
    'await', 'yield', 'function', 'class', 'import', 'export', 'from', 'const',
    'let', 'var', 'interface', 'type', 'enum', 'extends', 'implements',
]);

/** A declaration or CSS selector on one line. This intentionally recognizes
 *  common TS/JS/CSS shapes instead of parsing (the notes must stay cheap and
 *  language-agnostic enough to never block rendering). */
const symbolOnLine = (line: string): SymbolRef | null => {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('//') || trimmed.startsWith('*') || trimmed.startsWith('/*')) return null;
    const patterns: RegExp[] = [
        /^(?:export\s+)?(?:default\s+)?(?:async\s+)?function\s*\*?\s*([A-Za-z_$][\w$]*)/,
        /^(?:export\s+)?(?:default\s+)?class\s+([A-Za-z_$][\w$]*)/,
        /^(?:export\s+)?interface\s+([A-Za-z_$][\w$]*)/,
        /^(?:export\s+)?type\s+([A-Za-z_$][\w$]*)\s*=/,
        /^(?:export\s+)?enum\s+([A-Za-z_$][\w$]*)/,
        /^(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=/,
        /^(?:public\s+|private\s+|protected\s+|static\s+|readonly\s+|async\s+|get\s+|set\s+)*([A-Za-z_$][\w$]*)\s*\([^;{}]*\)\s*(?::\s*[^{=]+)?\{/,
        /^([A-Za-z_$][\w$]*)\s*:\s*(?:async\s*)?\([^;{}]*\)\s*=>/,
    ];
    for (const pattern of patterns) {
        const match = trimmed.match(pattern);
        if (match && !CONTROL_WORDS.has(match[1])) return { name: match[1], style: false };
    }
    const style = trimmed.match(/^([.#][A-Za-z_][\w-]*|@[A-Za-z-]+[^{]*)\s*\{/);
    if (style) return { name: style[1], style: true };
    return null;
};

/** Brace delta with strings/comments stripped, good enough for scope tracking
 *  without pulling a parser into the notes path. */
const braceDelta = (line: string): number => {
    const stripped = line
        .replace(/\/\*.*?\*\//g, '')
        .replace(/\/\/.*$/g, '')
        .replace(/"(?:\\.|[^"\\])*"/g, '""')
        .replace(/'(?:\\.|[^'\\])*'/g, "''")
        .replace(/`(?:\\.|[^`\\])*`/g, '``');
    let delta = 0;
    for (const char of stripped) {
        if (char === '{') delta += 1;
        else if (char === '}') delta -= 1;
    }
    return delta;
};

/** The declaration/selector whose block contains a 1-based line. */
const scopeAtLine = (lines: readonly string[], targetLine: number): SymbolRef | null => {
    if (targetLine < 1 || targetLine > lines.length) return null;
    let depth = 0;
    const stack: Array<{ symbol: SymbolRef; depth: number }> = [];
    for (let index = 0; index < targetLine; index += 1) {
        const line = lines[index];
        const symbol = symbolOnLine(line);
        const isTarget = index === targetLine - 1;
        const delta = braceDelta(line);
        if (symbol) {
            if (isTarget) return symbol;
            if (delta > 0) stack.push({ symbol, depth });
        }
        depth += delta;
        while (stack.length > 0 && depth <= stack[stack.length - 1].depth) stack.pop();
    }
    return stack.length > 0 ? stack[stack.length - 1].symbol : null;
};

const formatSymbolList = (symbols: SymbolRef[], max = 2): string => {
    const names = symbols.map((symbol) => `\`${symbol.name}\``);
    if (names.length <= max) {
        if (names.length === 1) return names[0];
        return `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
    }
    return `${names.slice(0, max).join(', ')} and ${names.length - max} more`;
};

/** Name the actual declarations/selectors in the exact before/after diff. A
 *  modified function's body resolves to the function's scope; a newly added
 *  function resolves to its own declaration. This is intentionally conservative
 *  and falls back to exact line locations when no symbol can be proven. */
const changedSymbols = (before: string, after: string): {
    added: SymbolRef[];
    removed: SymbolRef[];
    updated: SymbolRef[];
} => {
    const added = new Map<string, SymbolRef>();
    const removed = new Map<string, SymbolRef>();
    const updated = new Map<string, SymbolRef>();
    const beforeLines = before.split('\n');
    const afterLines = after.split('\n');
    let beforeLine = 1;
    let afterLine = 1;

    for (const part of diffLines(before, after)) {
        const lines = part.value.split('\n');
        if (lines[lines.length - 1] === '') lines.pop();
        const count = part.count ?? lines.length;
        for (let index = 0; index < count; index += 1) {
            if (part.added) {
                const line = lines[index] ?? '';
                const declared = symbolOnLine(line);
                if (declared) added.set(declared.name, declared);
                else {
                    const scope = scopeAtLine(afterLines, afterLine);
                    if (scope) updated.set(scope.name, scope);
                }
                afterLine += 1;
            } else if (part.removed) {
                const line = lines[index] ?? '';
                const declared = symbolOnLine(line);
                if (declared) removed.set(declared.name, declared);
                else {
                    const scope = scopeAtLine(beforeLines, beforeLine);
                    if (scope) updated.set(scope.name, scope);
                }
                beforeLine += 1;
            } else {
                beforeLine += 1;
                afterLine += 1;
            }
        }
    }

    for (const [name, symbol] of [...added]) {
        if (!removed.has(name)) continue;
        added.delete(name);
        removed.delete(name);
        updated.set(name, symbol);
    }
    for (const name of added.keys()) updated.delete(name);
    for (const name of removed.keys()) updated.delete(name);
    return {
        added: [...added.values()],
        removed: [...removed.values()],
        updated: [...updated.values()],
    };
};

const rangeFallback = (ranges: readonly AgentChangeRange[]): string => {
    const parts = ranges.slice(0, 3).map((range) => {
        const where = range.startLine === range.endLine
            ? `line ${range.startLine}`
            : `lines ${range.startLine}–${range.endLine}`;
        if (range.kind === 'added') {
            const count = range.endLine - range.startLine + 1;
            return `added ${count} line${count === 1 ? '' : 's'} at ${where}`;
        }
        if (range.kind === 'deleted') {
            const count = Math.max(1, range.deletedLines ?? 1);
            return `removed ${count} line${count === 1 ? '' : 's'} near line ${range.startLine}`;
        }
        return `changed ${where}`;
    });
    if (ranges.length > parts.length) parts.push(`${ranges.length - parts.length} more edit${ranges.length - parts.length === 1 ? '' : 's'}`);
    return parts.join('; ');
};

/** The specific "what" for Agent notes. When the user's request is available,
 *  it supplies the honest "why" without asking a model to invent one. */
export const agentChangeNarrative = (
    ranges: readonly AgentChangeRange[],
    before: string,
    after: string,
    request?: string | null,
): AgentNotesDraft => {
    const intent = condenseRequestForNotes(request);
    if (ranges.length === 0) return { summary: 'The agent edited this file.', intent };

    let clauses: string[] = [];
    if (before !== after) {
        const symbols = changedSymbols(before, after);
        if (symbols.updated.length > 0) clauses.push(`updated ${formatSymbolList(symbols.updated)}`);
        if (symbols.added.length > 0) clauses.push(`added ${formatSymbolList(symbols.added)}`);
        if (symbols.removed.length > 0) clauses.push(`removed ${formatSymbolList(symbols.removed)}`);
    }
    if (clauses.length === 0) clauses = [rangeFallback(ranges)];
    const raw = clauses.join('; ');
    const summary = `${raw.charAt(0).toUpperCase()}${raw.slice(1)}.`;
    return { summary, intent };
};

export interface AgentEditStats {
    added: number;
    removed: number;
}

/** Accurate line totals from the exact before/after diff ranges. A modified
 *  range contributes its current lines as additions and its previous lines as
 *  removals; an insertion contributes only additions. */
export const agentEditStats = (ranges: readonly AgentChangeRange[]): AgentEditStats => {
    let added = 0;
    let removed = 0;
    for (const range of ranges) {
        const currentLines = Math.max(1, range.endLine - range.startLine + 1);
        if (range.kind !== 'deleted') added += currentLines;
        if (range.kind !== 'added') removed += Math.max(1, range.deletedLines ?? currentLines);
    }
    return { added, removed };
}

const IMPORT_RE =
    /(?:\bimport\s+(?:[^'"]*?\s+from\s+)?|\bexport\s+(?:[^'"]*?\s+from\s+)?|\brequire\s*\(\s*|\bimport\s*\(\s*)['"]([^'"]+)['"]/g;

/** Relative import/require/export-from specifiers in source order, deduped.
 *  Package imports are omitted: they connect to dependencies, not to a file
 *  the user can open in this project. */
export const localImportSpecifiers = (content: string): string[] => {
    const found = new Set<string>();
    for (const match of content.matchAll(IMPORT_RE)) {
        const specifier = match[1];
        if (specifier.startsWith('.')) found.add(specifier);
    }
    return [...found];
};

/** Resolve a relative import against the importing file. Returns an absolute
 *  POSIX-style path without touching disk. */
export const resolveRelativeImport = (fromFile: string, specifier: string): string => {
    const raw = `${dirName(toPosix(fromFile))}/${toPosix(specifier)}`;
    const drive = /^[a-zA-Z]:/.test(raw) ? raw.slice(0, 2) : '';
    const rest = raw.slice(drive.length);
    const rooted = rest.startsWith('/');
    const parts: string[] = [];
    for (const part of rest.split('/')) {
        if (!part || part === '.') continue;
        if (part === '..') {
            if (parts.length > 0) parts.pop();
            continue;
        }
        parts.push(part);
    }
    return `${drive}${rooted ? '/' : ''}${parts.join('/')}`;
};

/** Candidate paths for a relative import. TypeScript/JavaScript imports often
 *  omit the extension (or point at a directory's index file), so the notes
 *  panel tries these in order when the user clicks one. */
export const importCandidates = (fromFile: string, specifier: string): string[] => {
    const base = resolveRelativeImport(fromFile, specifier);
    const ext = /\.[a-zA-Z0-9]+$/.test(base);
    if (ext) return [base];
    return [
        base,
        `${base}.ts`,
        `${base}.tsx`,
        `${base}.js`,
        `${base}.jsx`,
        `${base}.mjs`,
        `${base}.cjs`,
        `${base}.json`,
        `${base}/index.ts`,
        `${base}/index.tsx`,
        `${base}/index.js`,
        `${base}/index.jsx`,
    ];
};