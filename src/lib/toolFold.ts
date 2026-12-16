// Within-turn tool result compaction — replace bulky read_file results in the
// messages[] array with a compact marker. IMPORTANT: the model is stateless
// across requests, so a read may only be folded when it is SUPERSEDED (a newer
// read of the same file covers it) or when the turn is over. Folding a read
// merely because the model "saw it once" erases its working set and causes an
// endless re-read loop (see useChat.ts unfoldedReads).

import type { ChatTurn } from './ollama';

const FOLD_MARKER = /^\[cached read:/;

export interface FoldableRead {
    toolMessageIndex: number;
    path: string;
    startLine?: number;
    endLine?: number;
    hash: string;
}

/**
 * Whether a new read of the same path supersedes an older unfolded one: the
 * new read returned the whole file, or both are ranges and the new range fully
 * contains the old. One-sided or narrower reads never supersede — the old
 * copy may hold content the model still needs.
 */
export function supersedesRead(older: FoldableRead, startLine?: number, endLine?: number): boolean {
    if (startLine === undefined && endLine === undefined) return true;
    if (older.startLine === undefined || older.endLine === undefined) return false;
    if (startLine === undefined || endLine === undefined) return false;
    return startLine <= older.startLine && endLine >= older.endLine;
}

export function foldReadResults(messages: ChatTurn[], folds: FoldableRead[]): ChatTurn[] {
    if (folds.length === 0) return messages;
    const foldByIndex = new Map(folds.map((f) => [f.toolMessageIndex, f]));
    return messages.map((msg, i) => {
        const fold = foldByIndex.get(i);
        if (!fold || msg.role !== 'tool' || typeof msg.content !== 'string') return msg;
        if (FOLD_MARKER.test(msg.content.trim())) return msg;
        const range =
            fold.startLine !== undefined && fold.endLine !== undefined
                ? ` lines ${fold.startLine}–${fold.endLine}`
                : '';
        return {
            ...msg,
            content: `[cached read: ${fold.path}${range}, hash ${fold.hash} — use read_file again if you need fresh content]`,
        };
    });
}

/** Find indices of tool messages that look like large read_file results. */
export function findFoldCandidates(
    messages: ChatTurn[],
    turnStart: number,
    minChars = 2000,
): { index: number; content: string }[] {
    const out: { index: number; content: string }[] = [];
    for (let i = turnStart; i < messages.length; i += 1) {
        const msg = messages[i];
        if (msg.role !== 'tool') continue;
        const content = msg.content ?? '';
        if (content.length >= minChars && !FOLD_MARKER.test(content.trim())) {
            out.push({ index: i, content });
        }
    }
    return out;
}

export function extractPathFromReadResult(content: string): string | null {
    const firstLine = content.split('\n')[0]?.trim() ?? '';
    // Range read: "src/foo.ts (123 lines total)"
    const rangeMatch = /^(\S+)\s+\(\d+ lines total\)/.exec(firstLine);
    if (rangeMatch) return rangeMatch[1];
    // Full read — no reliable path in body; caller should track separately
    return null;
}
