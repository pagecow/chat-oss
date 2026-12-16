// Turn the Code agent's "⚙ `tool` — verb `path`" transcript lines into clickable
// markdown links so a user can open the mentioned file in the right-side editor.
//
// The engine writes these annotations into assistant message content, e.g.
//   ⚙ `read_file` — read `lib/openrouter.ts`
//   ⚙ `edit_file` — edited `src/App.tsx`
//   ⚙ `file_info` — info `package.json`
//   ⚙ `write_file` — wrote `tmp/scratch.txt`
// We rewrite the trailing `` `path` `` into a chatoss-file:// link the renderer's
// <a> override intercepts. `list_dir` points at a directory and `search` at a
// query, so those stay plain text.

// Matches:  ⚙ `tool` — <anything> `path`
// Captures the tool name (group 1) and the final backticked path (group 2).
const TOOL_LINE_RE = /^⚙ `(read_file|file_info|write_file|edit_file)` — .*`([^`]+)`\s*$/;

/** True if a line is a file-tool annotation we can linkify. */
export function isFileToolLine(line: string): boolean {
    return TOOL_LINE_RE.test(line);
}

/**
 * Rewrite a single tool-line's path into a chatoss-file:// markdown link.
 * Returns the original line unchanged if it isn't a file-tool line.
 */
export function linkifyToolLine(line: string): string {
    const match = line.match(TOOL_LINE_RE);
    if (!match) return line;
    const [, , path] = match;
    // Rebuild the line, swapping the trailing `` `path` `` for a link. Keep the
    // leading "⚙ `tool` — <verb> " prefix verbatim so the glyph + verb stay put.
    const prefix = line.slice(0, line.lastIndexOf('`') - path.length - 1);
    return `${prefix}[\`${path}\`](chatoss-file:///${encodeURI(path)})`;
}

/**
 * Linkify every file-tool line in a block of message content. Non-matching lines
 * (prose, code fences, list_dir/search annotations, …) pass through untouched.
 */
export function linkifyToolLines(content: string): string {
    if (!content) return '';
    if (!content.includes('⚙')) return content;
    return content
        .split('\n')
        .map((line) => (isFileToolLine(line) ? linkifyToolLine(line) : line))
        .join('\n');
}

// ── run_command lines ────────────────────────────────────────────────────────
// The engine also writes run_command summaries into content, e.g.
//   ⚙ `run_command` `npm test` — exit 0
//   ⚙ `run_command` `git status` — cancelled
//   ⚙ `run_command` — failed
//   ⚙ `run_command` — declined by user
// These render as a terminal-style chip (see CommandRow in CodeChatPane) instead
// of plain text, so a shell command reads as a shell command, not a sentence.

// Captures the command (group 1, optional) and the outcome tail (group 2).
const RUN_CMD_RE = /^⚙ `run_command`(?: `([^`]+)`)? — (.+)$/;

export interface RunCommandSegment {
    kind: 'run-command';
    command: string | null; // null when the command itself failed to start
    outcome: string; // "exit 0", "cancelled", "timed out", "failed", "declined by user"
    raw: string; // the original line (fallback / key for React)
}

export interface TextSegment {
    kind: 'text';
    text: string;
}

export type ContentSegment = RunCommandSegment | TextSegment;

// The HEREDOC form the engine actually writes for multi-line commands (verified
// against a real chatoss.db conversation): the subject backtick OPENS on the ⚙
// line but the command body continues on raw following lines and the closing
// backtick lands on a later line, e.g.
//
//     ⚙ `run_command` `cat > .env.local <<'EOF'
//     KEY=value
//     EOF
//     echo "wrote .env.local"` — exit 0
//
// The per-line splitter only ever saw the first line — which has no
// " — outcome" tail — so these rendered as raw `⚙ …` text followed by a wall of
// unstyled body lines. This regex spans the whole block instead.
const RUN_CMD_BLOCK_RE = /^⚙ `run_command` `([\s\S]+)` — (.+)$/;

/**
 * Parse one OR MANY lines into a run-command segment.
 *
 * `lines` is the full line array plus the index to start at; a single-line
 * match consumes exactly one line, a multi-line (heredoc) block consumes
 * through the line carrying the closing backtick + outcome. Bounded: the join
 * never scans past the next `⚙ ` line — a new annotation means the previous
 * block was cut short, so there is nothing to join.
 */
export function parseRunCommandBlock(lines: string[], start: number): { segment: RunCommandSegment; consumed: number } | null {
    const single = parseRunCommandLine(lines[start]);
    if (single) return { segment: single, consumed: 1 };
    let blockEnd = -1;
    for (let i = start + 1; i < lines.length; i++) {
        if (lines[i].startsWith('⚙ ')) break; // a new annotation: previous block was truncated
        blockEnd = i;
        const joined = lines.slice(start, i + 1).join('\n');
        const match = joined.match(RUN_CMD_BLOCK_RE);
        if (match) {
            const [, command, outcome] = match;
            return { segment: { kind: 'run-command', command, outcome, raw: joined }, consumed: i + 1 - start };
        }
    }
    if (blockEnd < 0) return null;
    return null;
}

/** Parse a single line into a run-command segment, or null if it isn't one. */
export function parseRunCommandLine(line: string): RunCommandSegment | null {
    const match = line.match(RUN_CMD_RE);
    if (!match) return null;
    const [, command, outcome] = match;
    return { kind: 'run-command', command: command ?? null, outcome, raw: line };
}

/**
 * Split message content into alternating text / run-command segments so the
 * renderer can hand run_command lines to a dedicated terminal-style component
 * while everything else (prose, code fences, other tool lines) flows through
 * ReactMarkdown as before. Contiguous non-command lines coalesce into one text
 * segment to keep the segment list short.
 */
export function splitCommandSegments(content: string): ContentSegment[] {
    if (!content) return [{ kind: 'text', text: '' }];
    if (!content.includes('⚙ `run_command`')) return [{ kind: 'text', text: content }];
    const segments: ContentSegment[] = [];
    let buffer: string[] = [];
    const flush = () => {
        if (buffer.length) {
            segments.push({ kind: 'text', text: buffer.join('\n') });
            buffer = [];
        }
    };
    const lines = content.split('\n');
    for (let i = 0; i < lines.length; ) {
        const cmd = parseRunCommandBlock(lines, i);
        if (cmd) {
            flush();
            segments.push(cmd.segment);
            i += cmd.consumed;
        } else {
            buffer.push(lines[i]);
            i += 1;
        }
    }
    flush();
    return segments;
}

/** Extract the file path from a chatoss-file:// href (the renderer's <a> override). */
export function pathFromFileHref(href: string): string | null {
    const prefix = 'chatoss-file:///';
    if (!href.startsWith(prefix)) return null;
    try {
        return decodeURI(href.slice(prefix.length));
    } catch {
        return href.slice(prefix.length);
    }
}