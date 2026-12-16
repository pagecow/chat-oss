// Project memory — the engine-maintained per-project MEMORY.md.
//
// The engine reads MEMORY.md at the repo root at the start of every session and
// surfaces it in the project context, so the next model/agent resumes from the
// lessons the previous one recorded. The agent appends durable lessons as it
// works with the `append_memory` tool; the formatting + capping below is pure
// so it is unit-testable under `npx tsx` (the file I/O is injected by the
// handler, like every other handler group's dependencies).
//
// 🔴 THE FILE IS AN APPEND-ONLY LOG, SO THE NEWEST ENTRIES ARE AT THE BOTTOM.
// The context cap used to be `content.slice(0, 6000)` — the OLDEST 6 KB. That is
// fine for a hand-curated file and exactly backwards for a log: once MEMORY.md
// outgrew the cap (one real project reached 220 KB in ten weeks), every agent saw
// only the first weeks of notes and NEVER anything recorded since. Worse, the
// append tool's reply promised "the next session will see this note", so agents
// kept recording lessons that no agent would ever read, which made the file
// grow faster still. The cap now keeps the header and the NEWEST whole entries,
// and says how many older ones it left out.

export const MEMORY_FILE_NAME = 'MEMORY.md';

/** How much of MEMORY.md is surfaced in the project context (it is a prompt
 *  cost on EVERY turn, so a runaway file must not grow the context unbounded). */
export const MEMORY_CONTEXT_MAX_CHARS = 6_000;

/** At most this much of whatever precedes the first dated entry (the file title,
 *  or rules a person wrote by hand above the log) survives a trim — the rest of
 *  the budget belongs to the newest entries. */
const MEMORY_HEADER_MAX_CHARS = 2_400;

/** Room reserved for the "N older entries omitted" marker and the blank lines. */
const MEMORY_MARKER_RESERVE_CHARS = 240;

/** If the newest entry alone is over budget we still show this much of it. */
const MEMORY_MIN_NEWEST_CHARS = 800;

export const memoryFilePath = (root: string): string => `${root.replace(/[\\/]+$/, '')}/${MEMORY_FILE_NAME}`;

/**
 * A dated entry heading: what `formatMemoryAppend` writes (`## 2026-09-03 10:30:00`)
 * and what people and agents write by hand (`## 2026-04-01 — GIDEON-626 …`).
 * Anything else at `## ` level (`## Build notes`) is NOT an entry — it belongs to
 * whatever entry or header it sits in.
 */
const DATED_HEADING = /^## \d{4}-\d{2}-\d{2}/;

export interface MemoryParts {
    /** Everything before the first dated entry: the title, and any hand-written rules. */
    header: string;
    /** Each dated entry, heading included, in FILE order (oldest first — appends go last). */
    sections: string[];
}

/** Split MEMORY.md into its header and its dated entries. Pure; never throws. */
export function splitMemorySections(content: string): MemoryParts {
    const lines = content.split('\n');
    const starts: number[] = [];
    lines.forEach((line, index) => {
        if (DATED_HEADING.test(line)) starts.push(index);
    });
    if (starts.length === 0) return { header: content.trim(), sections: [] };
    const header = lines.slice(0, starts[0]).join('\n').trim();
    const sections = starts.map((start, i) => lines.slice(start, i + 1 < starts.length ? starts[i + 1] : lines.length).join('\n').trim());
    return { header, sections };
}

/**
 * `text.slice(0, end)` that never cuts an emoji in half. MEMORY.md is full of them (🔴, ✅), and an emoji is two UTF-16
 * code units: a cut between them leaves a LONE surrogate, which serializes into the request body as `\ud83d` and makes
 * some providers reject the whole request with a 400 that names nothing useful.
 */
const sliceHead = (text: string, end: number): string => {
    if (end <= 0) return '';
    if (end >= text.length) return text;
    const last = text.charCodeAt(end - 1);
    return text.slice(0, last >= 0xd800 && last <= 0xdbff ? end - 1 : end);
};

const omittedMarker = (count: number): string =>
    `… [${count} older ${count === 1 ? 'entry' : 'entries'} omitted — MEMORY.md still has ${count === 1 ? 'it' : 'them'}; read the file for earlier notes]`;

/**
 * Cap the memory content surfaced in the project context, keeping the part an
 * agent needs: the header and the NEWEST entries.
 *
 *   • A file with no dated entries is a hand-curated document, so its TOP is the
 *     part that matters — it is head-truncated, exactly as before.
 *   • A log keeps its header (capped) plus whole entries counted back from the
 *     end, stopping at the first one that does not fit (never a patchwork of
 *     old and new), and names how many it dropped.
 *   • If even the newest entry alone is over budget, its opening lines are kept
 *     rather than nothing.
 */
export function trimMemoryForContext(content: string): string {
    const trimmed = content.trim();
    if (trimmed.length <= MEMORY_CONTEXT_MAX_CHARS) return trimmed;

    const { header, sections } = splitMemorySections(trimmed);
    if (sections.length === 0) {
        return `${sliceHead(trimmed, MEMORY_CONTEXT_MAX_CHARS)}\n… [MEMORY.md truncated — read the file for the rest]`;
    }

    const headerPart =
        header.length > MEMORY_HEADER_MAX_CHARS ? `${sliceHead(header, MEMORY_HEADER_MAX_CHARS).trimEnd()}\n… [header truncated]` : header;
    let remaining = MEMORY_CONTEXT_MAX_CHARS - headerPart.length - MEMORY_MARKER_RESERVE_CHARS;

    const kept: string[] = [];
    for (let i = sections.length - 1; i >= 0; i--) {
        const section = sections[i];
        const cost = section.length + 2; // the blank line that joins it to its neighbour
        if (cost <= remaining) {
            kept.unshift(section);
            remaining -= cost;
            continue;
        }
        if (kept.length === 0) {
            // The newest entry is bigger than the whole budget — keep its opening
            // (the heading and the first lines say what it is), cut on a line break.
            const room = Math.max(remaining, MEMORY_MIN_NEWEST_CHARS);
            const head = sliceHead(section, room);
            const lineBreak = head.lastIndexOf('\n');
            kept.unshift(`${(lineBreak > 200 ? head.slice(0, lineBreak) : head).trimEnd()}\n… [this entry is longer than the context budget — read MEMORY.md for the rest]`);
        }
        break;
    }

    const omitted = sections.length - kept.length;
    return [headerPart, omitted > 0 ? omittedMarker(omitted) : '', ...kept].filter(Boolean).join('\n\n');
}

/** How the file looks, for the append tool's reply — an honest account of what the next session sees. */
export function describeMemoryFile(content: string): { entries: number; chars: number; shownInContext: boolean } {
    const trimmed = content.trim();
    return {
        entries: splitMemorySections(trimmed).sections.length,
        chars: trimmed.length,
        shownInContext: trimmed.length <= MEMORY_CONTEXT_MAX_CHARS,
    };
}

/**
 * Append a timestamped section to MEMORY.md. Returns the new file content.
 * `existing` is the current file content ('' when the file does not exist yet).
 */
export function formatMemoryAppend(existing: string, content: string, now: Date): string {
    const stamp = now.toISOString().replace('T', ' ').slice(0, 19);
    const section = `\n\n## ${stamp}\n\n${content.trim()}\n`;
    const base = existing.trimEnd();
    return base ? `${base}${section}` : `# Project memory\n\nDurable lessons recorded by coding agents working in this project. The engine reads this file at the start of every session and shows it to the next agent — append anything the next session should know.\n${section}`;
}

/** The project-context block the engine injects when MEMORY.md exists. */
export function memoryContextBlock(content: string): string {
    return [
        `## Project memory (${MEMORY_FILE_NAME} — durable lessons from previous sessions)`,
        trimMemoryForContext(content),
        '',
        `Append durable lessons as you work with append_memory — the next session resumes from this file.`,
    ].join('\n');
}
