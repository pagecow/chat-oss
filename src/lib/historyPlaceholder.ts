// The stand-in that history aging writes into an OLD tool call's long string argument,
// and the detector that recognises it at the end of a NEW call's argument.
//
// 🔴 WHY THIS EXISTS (v1.28.5). Aging (lib/history.ts) used to shorten an old call's long
// argument to "<its first 240 chars>…[elided stale content]". A model reads its own history
// as the example of how it calls tools, and that shape taught it that a long argument may be
// abbreviated: glm-5.2 and deepseek-v4.1-flash began ending NEW arguments the same way —
// 220–400 characters of real text, then "…[elided stale content]". Tools run what they are
// sent, so files, edit_file replacements, MEMORY.md appends, heredoc commands and Kanban
// cards were saved truncated with the marker baked in. One user's stored history held 33
// such calls; every cut fell at a DIFFERENT length, which is how it is known the model wrote
// them — aging always cuts at exactly 240.
//
// Producer and detector live together so they cannot drift apart:
//   • agedArgPlaceholder keeps NO head of the real text, so an aged call no longer reads as
//     "content its author abbreviated" and there is nothing to imitate; and
//   • findHistoryPlaceholder spots either form at the END of an argument, where every
//     corrupted call in that data put it. Legitimate mentions — agents editing this file,
//     notes written about the bug — all have the marker mid-text, so end-anchoring is what
//     keeps them working.

/** The shape v1.28.4 and earlier aged an argument to. Recent history still holds calls a
 *  model wrote this way, and it keeps copying them, so the detector must know it forever. */
const LEGACY_AGED_SUFFIX = /\[elided stale content\]\s*$/;

const PLACEHOLDER_OPEN = '⟨omitted from history replay';
const PLACEHOLDER_SUFFIX = new RegExp(`${PLACEHOLDER_OPEN}[^⟩]*⟩\\s*$`);

/** What an old call's oversized string argument is replayed as. */
export const agedArgPlaceholder = (chars: number): string =>
    `${PLACEHOLDER_OPEN}: ${chars.toLocaleString('en-US')} chars — the original call sent the full text⟩`;

export interface PlaceholderHit {
    /** Where it sits in the arguments: "content", or "columns[0].cards[1].description". */
    path: string;
    /** The placeholder text found at the end of that argument. */
    found: string;
}

// Nested arguments (plan_board's columns → cards, MCP tools' objects) are walked, but not
// forever: a pathological payload must not turn one check into a deep recursion.
const MAX_DEPTH = 8;

/**
 * The first string argument — at any nesting depth — that ENDS (ignoring trailing
 * whitespace) with a history placeholder, or null when there is none.
 */
export function findHistoryPlaceholder(value: unknown, path = '', depth = 0): PlaceholderHit | null {
    if (typeof value === 'string') {
        const match = LEGACY_AGED_SUFFIX.exec(value) ?? PLACEHOLDER_SUFFIX.exec(value);
        return match ? { path: path || '(argument)', found: match[0].trim() } : null;
    }
    if (depth >= MAX_DEPTH || value === null || typeof value !== 'object') return null;
    if (Array.isArray(value)) {
        for (let index = 0; index < value.length; index += 1) {
            const hit = findHistoryPlaceholder(value[index], `${path}[${index}]`, depth + 1);
            if (hit) return hit;
        }
        return null;
    }
    for (const [key, child] of Object.entries(value)) {
        const hit = findHistoryPlaceholder(child, path ? `${path}.${key}` : key, depth + 1);
        if (hit) return hit;
    }
    return null;
}
