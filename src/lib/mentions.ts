// @project mentions for the Chat composer. Typing "@" in the main input opens an
// autocomplete of Kanban board names; picking one attaches a snapshot of that
// board to the conversation's context. These helpers detect the "@query" token,
// fuzzy-filter boards, and serialize the picked boards into a system preamble.
//
// Boards are read from outside the Kanban store (loadBoards) and serialized with
// the same helper the store uses (serializeBoard), so the Chat section never has
// to mount the Kanban store.

import type { KanbanBoard } from '../kanban/types';
import { serializeBoard } from '../kanban/useKanbanStore';

// A board attached to the chat for context. Stored as a live REFERENCE (id + name
// for the chip), NOT a frozen snapshot — the Markdown is re-serialized from the
// current board each time the preamble is built (see buildMentionPreamble), so an
// edit to the board shows up in the conversation without re-attaching.
export interface AttachedBoard {
    id: string;
    name: string;
}

// The in-progress mention token under the caret: the text after "@" plus the
// span it occupies, so it can be filtered against and later removed.
export interface MentionToken {
    query: string;
    start: number;
    end: number;
}

// Find a mention token ending at the caret. "@" only starts a token at the start
// of the input or after whitespace (so emails like a@b don't trigger it), and the
// token runs to the caret with no whitespace — names with spaces are matched on
// click rather than by typing the whole thing.
export function detectMentionToken(text: string, caret: number): MentionToken | null {
    for (let i = caret - 1; i >= 0; i -= 1) {
        const ch = text[i];
        if (ch === '@') {
            const precededByBoundary = i === 0 || /\s/.test(text[i - 1]);
            return precededByBoundary ? { query: text.slice(i + 1, caret), start: i, end: caret } : null;
        }
        if (/\s/.test(ch)) return null;
    }
    return null;
}

// Replace a mention token's span with `replacement`, returning the new text and
// where the caret should land after it.
export function replaceMentionToken(
    text: string,
    token: MentionToken,
    replacement: string,
): { text: string; caret: number } {
    return {
        text: text.slice(0, token.start) + replacement + text.slice(token.end),
        caret: token.start + replacement.length,
    };
}

// Rank a board name against a lowercased query: prefix beats substring beats
// subsequence; shorter names win ties. Returns -1 when it doesn't match at all.
const scoreName = (name: string, query: string): number => {
    if (name.startsWith(query)) return 1000 - name.length;
    const index = name.indexOf(query);
    if (index >= 0) return 500 - index;
    let qi = 0;
    for (const ch of name) {
        if (qi < query.length && ch === query[qi]) qi += 1;
    }
    return qi === query.length ? 100 - name.length : -1;
};

// Boards matching the query, best first, with already-attached boards removed.
// An empty query lists everything still available.
export function filterBoards(boards: KanbanBoard[], query: string, excludeIds: string[] = []): KanbanBoard[] {
    const available = boards.filter((board) => !excludeIds.includes(board.id));
    const trimmed = query.trim().toLowerCase();
    if (!trimmed) return available;

    return available
        .map((board) => ({ board, score: scoreName(board.name.toLowerCase(), trimmed) }))
        .filter((entry) => entry.score >= 0)
        .sort((a, b) => b.score - a.score)
        .map((entry) => entry.board);
}

// Reference a board for attaching to chat context (no snapshot — see AttachedBoard).
export const toAttachedBoard = (board: KanbanBoard): AttachedBoard => ({
    id: board.id,
    name: board.name,
});

// Combine attached boards into one system preamble (empty string when none), so it
// can be folded into the system message and counted toward the token budget. Each
// board is re-serialized from `boards` (the LIVE board list) on every call, so the
// attached context always reflects the current board state; a board that's since
// been deleted is noted rather than silently dropped.
export function buildMentionPreamble(attached: AttachedBoard[], boards: KanbanBoard[]): string {
    if (attached.length === 0) return '';
    const sections = attached.map((ref) => {
        const board = boards.find((entry) => entry.id === ref.id);
        return board ? serializeBoard(board) : `## ${ref.name}\n\n_(This board was deleted.)_`;
    });
    const intro =
        attached.length === 1
            ? 'The user attached this Kanban board for reference (this reflects its current, live state):'
            : 'The user attached these Kanban boards for reference (each reflects its current, live state):';
    return [intro, ...sections].join('\n\n');
}
