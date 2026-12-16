// 🔴 The history-placeholder guard (v1.28.5). The dispatch loop asks this BEFORE any mode
// gate or handler runs: a call whose string argument ends with the placeholder that history
// aging writes into old calls would save a truncated copy of whatever it carries — a file, an
// edit, a MEMORY.md note, a heredoc, a Kanban card — so it is refused, for every tool, and
// the model is told to resend the full text. Why models send these at all is in
// lib/historyPlaceholder.ts.
//
// Read-only tools are exempt. Nothing sent to them is saved, and an agent hunting for the
// files an earlier bad call truncated will, quite reasonably, search for the marker itself.

import { findHistoryPlaceholder } from '../../lib/historyPlaceholder';
import { ORCHESTRATOR_READ_ONLY_TOOLS } from './orchestratorGuard';

/** Refusals within one turn after which the model also gets a firmer turn-level notice. */
export const HISTORY_PLACEHOLDER_ESCALATE_AT = 3;

/** Queued as a system notice (after the batch's results) on the escalation refusal. */
export const HISTORY_PLACEHOLDER_STOP_NOTICE =
    'Several tool calls this turn were refused because an argument ENDED with a history placeholder instead of real text. ' +
    'Stop abbreviating: every argument must contain the complete text you mean to send. ' +
    'If a text is too long for one call, split the work into several complete calls — for example create the file, then add to it with edit_file — and never end an argument with a placeholder.';

export interface HistoryPlaceholderRefusal {
    /** The tool result to send back in place of running the call. */
    result: string;
    /** The one-line `⚙` detail for the transcript. */
    note: string;
}

/** The refusal for this call, or null when it may run. */
export function historyPlaceholderRefusal(
    toolName: string,
    args: Record<string, unknown>,
): HistoryPlaceholderRefusal | null {
    if (ORCHESTRATOR_READ_ONLY_TOOLS.has(toolName)) return null;
    const hit = findHistoryPlaceholder(args);
    if (!hit) return null;
    return {
        result:
            `Error: ${toolName} was NOT run — its "${hit.path}" argument ends with "${hit.found}". ` +
            'That is a placeholder ChatOSS puts into OLDER tool calls when it shortens your conversation history to save context. ' +
            'It is not part of what you meant to send: running this call would have saved a truncated copy. ' +
            'Resend it with the complete text written out in full (re-read the file first if you need its current contents). ' +
            'If an earlier call of yours ended the same way, what it saved is truncated — check that file, card or note and repair it.',
        note: `not run — its "${hit.path}" argument ended with a history placeholder`,
    };
}
