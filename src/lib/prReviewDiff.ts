// Reading a PR's diff the way GitHub's review API does — so a comment can only
// ever land on a line it is really about.
//
// 🔴 THE FAILURE THIS EXISTS FOR. A review comment is anchored by (path, line,
// side). Get the line wrong and GitHub either rejects the whole review ("line
// must be part of the diff") or — worse — accepts it and hangs the comment on a
// neighbouring line, so it reads as criticising code the author never wrote. The
// 2026-09 incident hung a 2,400-character note on a planning doc's status line.
// A model counting lines in a unified diff by eye is exactly how that happens.
//
// So the engine computes the anchors itself:
//   • `parsePatch` walks a file's unified-diff `patch` (what the GitHub files API
//     returns) and gives every line its OLD and NEW file line number;
//   • `annotatePatch` prints the patch with those numbers on the margin, which is
//     what the model reads — it never has to count;
//   • `verifyAnchor` accepts a finding only when the line exists on the chosen
//     side AND the model's `quote` really appears on it. The quote is the proof
//     the model is looking at the line it thinks it is: a miscounted anchor
//     fails, and the error names the line the quote actually sits on.
//
// Pure: no I/O, loads in a bare `npx tsx` process.

export type DiffLineKind = 'add' | 'del' | 'ctx';

export interface DiffLine {
    kind: DiffLineKind;
    /** The line's text without the leading +/-/space marker (and without a CR). */
    text: string;
    /** Line number in the OLD file; null for an added line. */
    oldLine: number | null;
    /** Line number in the NEW file; null for a deleted line. */
    newLine: number | null;
    /** Index of the hunk this line belongs to. A multi-line comment must stay in one. */
    hunk: number;
}

export interface DiffHunk {
    header: string;
    oldStart: number;
    oldCount: number;
    newStart: number;
    newCount: number;
}

export interface ParsedPatch {
    hunks: DiffHunk[];
    lines: DiffLine[];
}

const HUNK_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)$/;

/**
 * Parse a unified-diff patch. Accepts both the bare form the GitHub files API
 * returns (starts at the first `@@`) and a full `git diff` with headers (anything
 * before the first hunk is ignored). Hunk counts are honoured, so a stray
 * trailing blank line cannot become a phantom context line.
 */
export const parsePatch = (patch: string | null | undefined): ParsedPatch => {
    const parsed: ParsedPatch = { hunks: [], lines: [] };
    if (!patch) return parsed;
    const rows = patch.replace(/\r\n/g, '\n').split('\n');
    let hunkIndex = -1;
    let oldLine = 0;
    let newLine = 0;
    let oldLeft = 0;
    let newLeft = 0;
    for (const row of rows) {
        const header = row.match(HUNK_RE);
        if (header) {
            hunkIndex += 1;
            const oldStart = Number(header[1]);
            const oldCount = header[2] === undefined ? 1 : Number(header[2]);
            const newStart = Number(header[3]);
            const newCount = header[4] === undefined ? 1 : Number(header[4]);
            parsed.hunks.push({ header: row, oldStart, oldCount, newStart, newCount });
            oldLine = oldStart;
            newLine = newStart;
            oldLeft = oldCount;
            newLeft = newCount;
            continue;
        }
        if (hunkIndex < 0) continue; // file headers before the first hunk
        if (row.startsWith('\\')) continue; // "\ No newline at end of file"
        if (oldLeft <= 0 && newLeft <= 0) continue; // junk after a complete hunk
        const marker = row[0];
        const text = row.slice(1);
        if (marker === '+') {
            if (newLeft <= 0) continue;
            parsed.lines.push({ kind: 'add', text, oldLine: null, newLine, hunk: hunkIndex });
            newLine += 1;
            newLeft -= 1;
        } else if (marker === '-') {
            if (oldLeft <= 0) continue;
            parsed.lines.push({ kind: 'del', text, oldLine, newLine: null, hunk: hunkIndex });
            oldLine += 1;
            oldLeft -= 1;
        } else if (marker === ' ' || row === '') {
            // An empty row inside a hunk is a context line whose single space was
            // trimmed by a tool; real context lines keep the space.
            if (oldLeft <= 0 || newLeft <= 0) continue;
            parsed.lines.push({ kind: 'ctx', text, oldLine, newLine, hunk: hunkIndex });
            oldLine += 1;
            newLine += 1;
            oldLeft -= 1;
            newLeft -= 1;
        }
    }
    return parsed;
};

export type AnchorSide = 'RIGHT' | 'LEFT';

/** Every line a comment may anchor to, by side. RIGHT = the new file (added AND
 *  unchanged-context lines); LEFT = the old file (deleted lines only). */
export interface CommentableLines {
    /** Added lines — the author's own changes. The default anchor. */
    added: number[];
    /** Unchanged lines shown for context. Valid for GitHub, but not the author's code. */
    context: number[];
    /** Deleted lines, by OLD line number — anchor with side LEFT. */
    deleted: number[];
}

export const commentableLines = (parsed: ParsedPatch): CommentableLines => {
    const out: CommentableLines = { added: [], context: [], deleted: [] };
    for (const line of parsed.lines) {
        if (line.kind === 'add' && line.newLine !== null) out.added.push(line.newLine);
        else if (line.kind === 'ctx' && line.newLine !== null) out.context.push(line.newLine);
        else if (line.kind === 'del' && line.oldLine !== null) out.deleted.push(line.oldLine);
    }
    return out;
};

/** `[84,85,86,90]` → `84–86, 90`. */
export const toRanges = (numbers: readonly number[]): string => {
    const sorted = [...new Set(numbers)].sort((a, b) => a - b);
    const parts: string[] = [];
    let start: number | null = null;
    let prev: number | null = null;
    const flush = (): void => {
        if (start === null || prev === null) return;
        parts.push(start === prev ? String(start) : `${start}–${prev}`);
    };
    for (const value of sorted) {
        if (start === null) {
            start = value;
        } else if (prev !== null && value !== prev + 1) {
            flush();
            start = value;
        }
        prev = value;
    }
    flush();
    return parts.join(', ');
};

const MAX_LINE_CHARS = 240;

const clip = (text: string): string => (text.length > MAX_LINE_CHARS ? `${text.slice(0, MAX_LINE_CHARS)}…` : text);

export interface AnnotateOptions {
    /** Only show lines whose NEW line number is ≥ this (deleted lines follow their neighbours). */
    startLine?: number;
    /** …and ≤ this. */
    endLine?: number;
    /** Hard cap on printed lines. */
    maxLines?: number;
}

/**
 * The patch as the model reads it: every line carries the number a comment would
 * anchor to.
 *
 *     @@ -80,6 +84,35 @@ export async function load(
 *       L84: unchanged context
 *     + L85: an added line          ← anchor: line 85, side RIGHT
 *     - O80: a deleted line         ← anchor: line 80, side LEFT
 */
export const annotatePatch = (parsed: ParsedPatch, options: AnnotateOptions = {}): string => {
    const max = options.maxLines ?? 600;
    const keys = rangeKeys(parsed);
    const out: string[] = [];
    let printed = 0;
    let truncatedAt: number | null = null;
    let currentHunk = -1;
    for (let i = 0; i < parsed.lines.length; i += 1) {
        const line = parsed.lines[i];
        const key = keys[i];
        if (options.startLine !== undefined && key < options.startLine) continue;
        if (options.endLine !== undefined && key > options.endLine) continue;
        if (printed >= max) {
            truncatedAt = line.newLine ?? key;
            break;
        }
        if (line.hunk !== currentHunk) {
            currentHunk = line.hunk;
            out.push(parsed.hunks[line.hunk]?.header ?? '@@');
        }
        if (line.kind === 'add') out.push(`+ L${line.newLine}: ${clip(line.text)}`);
        else if (line.kind === 'del') out.push(`- O${line.oldLine}: ${clip(line.text)}`);
        else out.push(`  L${line.newLine}: ${clip(line.text)}`);
        printed += 1;
    }
    if (truncatedAt !== null) {
        out.push(`… (stopped after ${max} lines — call again with start_line ${truncatedAt} to continue)`);
    }
    return out.join('\n');
};

/**
 * The NEW-file position each line sorts at, for range filtering. A deleted line
 * has no new number, so it takes the number of the next surviving line in its
 * hunk (else the previous one) — a `start_line`/`end_line` window then keeps a
 * deletion together with the code it sat next to.
 */
const rangeKeys = (parsed: ParsedPatch): number[] => {
    const keys: number[] = new Array(parsed.lines.length).fill(0);
    let upcoming = 0;
    let upcomingHunk = -1;
    for (let i = parsed.lines.length - 1; i >= 0; i -= 1) {
        const line = parsed.lines[i];
        if (line.newLine !== null) {
            upcoming = line.newLine;
            upcomingHunk = line.hunk;
            keys[i] = line.newLine;
        } else {
            keys[i] = upcomingHunk === line.hunk ? upcoming : 0;
        }
    }
    let previous = 0;
    let previousHunk = -1;
    for (let i = 0; i < parsed.lines.length; i += 1) {
        const line = parsed.lines[i];
        if (line.newLine !== null) {
            previous = line.newLine;
            previousHunk = line.hunk;
        } else if (keys[i] === 0 && previousHunk === line.hunk) {
            keys[i] = previous;
        }
    }
    return keys;
};

/** Collapse whitespace so a quote survives indentation and tab/space differences. */
export const normalizeQuote = (text: string): string => text.replace(/\s+/g, ' ').trim();

/** The shortest quote we accept as proof of identity. */
export const MIN_QUOTE_CHARS = 4;

export interface AnchorRequest {
    side: AnchorSide;
    /** The anchor line (the END of a multi-line range). */
    line: number;
    /** The start of a multi-line range, on the same side. */
    startLine?: number;
    /** Text copied from the anchored line (any line of the range). */
    quote: string;
}

export type AnchorKind = 'added' | 'context' | 'deleted';

export type AnchorResult =
    | {
          ok: true;
          kind: AnchorKind;
          /** The line text the comment is attached to (the end line). */
          lineText: string;
          /** Every line of the range, in order. */
          lines: DiffLine[];
      }
    | { ok: false; error: string; suggestions: number[] };

const sideLines = (parsed: ParsedPatch, side: AnchorSide): Map<number, DiffLine> => {
    const map = new Map<number, DiffLine>();
    for (const line of parsed.lines) {
        if (side === 'RIGHT' && line.newLine !== null) map.set(line.newLine, line);
        if (side === 'LEFT' && line.kind === 'del' && line.oldLine !== null) map.set(line.oldLine, line);
    }
    return map;
};

const kindOf = (line: DiffLine): AnchorKind => (line.kind === 'add' ? 'added' : line.kind === 'del' ? 'deleted' : 'context');

/**
 * Accept an anchor only when (1) the line is part of this file's diff on the
 * chosen side, (2) a multi-line range sits inside ONE hunk with no gaps, and
 * (3) the quote really appears on the anchored line(s). On failure the error
 * says exactly what is wrong and — when the quote is found elsewhere in the
 * diff — which line to use instead.
 */
export const verifyAnchor = (parsed: ParsedPatch, request: AnchorRequest): AnchorResult => {
    const { side, line, startLine } = request;
    const first = startLine ?? line;
    const where = side === 'RIGHT' ? 'new-file' : 'old-file';
    if (!Number.isInteger(line) || line < 1) {
        return { ok: false, error: `line must be a positive integer (got ${String(line)}).`, suggestions: [] };
    }
    if (startLine !== undefined && (!Number.isInteger(startLine) || startLine < 1 || startLine > line)) {
        return { ok: false, error: `start_line must be a positive integer ≤ line (got start_line ${String(startLine)}, line ${line}).`, suggestions: [] };
    }
    const quote = normalizeQuote(request.quote);
    if (quote.length < MIN_QUOTE_CHARS) {
        return {
            ok: false,
            error: `quote must be a distinctive piece (at least ${MIN_QUOTE_CHARS} characters) copied exactly from the line you are commenting on — it is how the line is verified.`,
            suggestions: [],
        };
    }
    const map = sideLines(parsed, side);
    const range: DiffLine[] = [];
    for (let n = first; n <= line; n += 1) {
        const found = map.get(n);
        if (!found) {
            const hint = quoteCandidates(parsed, side, quote);
            const why =
                side === 'RIGHT'
                    ? `${where} line ${n} is not part of this file's diff (only lines inside a changed hunk can take a comment).`
                    : `old-file line ${n} is not a deleted line in this diff (side LEFT only takes deleted lines).`;
            return { ok: false, error: `${why}${hint.text}`, suggestions: hint.lines };
        }
        range.push(found);
    }
    if (new Set(range.map((l) => l.hunk)).size > 1) {
        return { ok: false, error: `lines ${first}–${line} span more than one hunk; a multi-line comment must stay inside one.`, suggestions: [] };
    }
    if (!range.some((l) => normalizeQuote(l.text).includes(quote))) {
        const hint = quoteCandidates(parsed, side, quote);
        const actual = normalizeQuote(range[range.length - 1].text);
        return {
            ok: false,
            error: `${where} line ${line} reads: "${clip(actual)}" — your quote is not on it, so this anchor looks wrong.${hint.text}`,
            suggestions: hint.lines,
        };
    }
    const end = range[range.length - 1];
    return { ok: true, kind: kindOf(end), lineText: end.text, lines: range };
};

/** Lines (same side) whose text contains the quote — what the model probably meant. */
const quoteCandidates = (
    parsed: ParsedPatch,
    side: AnchorSide,
    quote: string,
): { lines: number[]; text: string } => {
    const lines: number[] = [];
    for (const line of parsed.lines) {
        const number = side === 'RIGHT' ? line.newLine : line.kind === 'del' ? line.oldLine : null;
        if (number === null) continue;
        if (normalizeQuote(line.text).includes(quote)) lines.push(number);
    }
    if (lines.length === 0) return { lines, text: ' That quote does not appear in this file\'s diff at all — re-read it with pr_diff.' };
    const shown = lines.slice(0, 5).join(', ');
    return { lines, text: ` The quote appears on line${lines.length === 1 ? '' : 's'} ${shown}${lines.length > 5 ? ', …' : ''}.` };
};
