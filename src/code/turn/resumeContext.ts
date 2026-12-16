// 🔁 Resume context for Orchestrate mode — the block prepended to a sub-agent's
// instructions when it is spawned with `resume_of` (the stronger variant of
// `repair_of`). Where `repair_of` hands the new sub-agent a SUMMARY of the
// previous attempt (its last report + files changed, see repairContext.ts),
// `resume_of` hands it the previous attempt's FULL recent transcript so it can
// CONTINUE where the failed one left off — picking up in-progress work instead
// of starting blind.
//
// The historical failure this fixes: a sub-agent that died mid-work (model
// overload, crash, usage limit, an Ollama 503) lost everything — the orchestrator
// could only spawn a NEW sub-agent with `repair_of`, which gives a summary (last
// report + files changed) but not the full picture of what was in progress. The
// resume context hands the new sub-agent the previous attempt's recent
// transcript so its work-in-progress is never lost and it continues seamlessly.
//
// Dependency-free (like repairContext.ts) so
// `npx tsx src/code/turn/resumeContext.test.ts` can pin the shape.

/**
 * One flattened transcript entry — the same shape `view_subagent_conversation` /
 * `getSubagentTranscript` produce (user / assistant / tool, in order). Kept local
 * so this module has no imports and stays unit-testable in isolation.
 */
export interface ResumeTranscriptEntry {
    role: 'user' | 'assistant' | 'tool';
    content: string;
    /** Present on tool messages — the tool that produced this result. */
    toolName?: string;
}

export interface ResumeContextInput {
    /** The previous (failed) sub-agent's conversation id. */
    prevId: string;
    /** The failed conversation's flattened transcript (user/assistant/tool in order). */
    entries: ResumeTranscriptEntry[];
    /** The files the previous attempt recorded changing (ground truth, same list
     *  check_subagent + the repair path read). */
    filesChanged: string[];
}

/**
 * The cap on the carried transcript. Generous on purpose — this exists so a
 * runaway transcript cannot bloat the resumed sub-agent's context, not to
 * aggressively trim real work. When the serialized transcript would exceed it,
 * the MOST RECENT entries are kept: a failed agent's in-progress state is near
 * the END (where it was working when it died), so the tail is exactly what the
 * continuation needs.
 */
export const MAX_RESUME_CONTEXT_CHARS = 20000;

/** Serialize one entry the same way `view_subagent_conversation` does. */
function serializeEntry(entry: ResumeTranscriptEntry): string {
    if (entry.role === 'tool') {
        return `[tool: ${entry.toolName ?? 'tool'}]\n${entry.content}`;
    }
    return `[${entry.role}]\n${entry.content}`;
}

/**
 * Build the "Previous attempt (resume)" context block.
 *
 * The block surfaces three things the continuation needs:
 *  - the original TASK (the first user turn — what the failed attempt was asked
 *    to do), so a transcript that got trimmed at the tail still names the goal;
 *  - the FILES the previous attempt had already changed, so the continuation
 *    reads their current state first instead of redoing landed work;
 *  - the recent TRANSCRIPT (what it did and where it got to), serialized in
 *    order and capped to the most recent `MAX_RESUME_CONTEXT_CHARS` chars when
 *    it would overflow.
 *
 * The header explicitly tells the resumed sub-agent to CONTINUE from where the
 * previous attempt got to (not start over) and to verify rather than redo work
 * that already landed — the same guard `repair_of` uses, strengthened with the
 * full transcript so the continuation knows exactly what was in flight.
 */
export function buildResumeContext(input: ResumeContextInput): string {
    // The task = the first user turn (the original instructions). Fall back to a
    // marker if the transcript has no user message (a pathological empty/odd
    // conversation) so the block still renders something useful.
    const firstUser = input.entries.find((e) => e.role === 'user');
    const taskLine = firstUser ? firstUser.content : '(no task message found)';
    const filesLine =
        input.filesChanged.length > 0 ? input.filesChanged.join(', ') : '(none recorded)';

    // Serialize every entry, then keep the most recent if over the cap. A failed
    // agent's in-progress state is at the end, so the tail is what to preserve.
    const serialized = input.entries.map(serializeEntry);
    let body = serialized.join('\n\n');
    if (body.length > MAX_RESUME_CONTEXT_CHARS) {
        const kept = body.slice(-MAX_RESUME_CONTEXT_CHARS);
        body = `…(earlier messages truncated — the most recent ${kept.length} chars of the transcript are shown below)\n\n${kept}`;
    }

    return (
        `\n\nPrevious attempt context — RESUME (a sub-agent was working on this task and died mid-work — its work-in-progress may already be partially or fully on disk; CONTINUE where it left off instead of starting over):\n` +
        `- Previous sub-agent id: ${input.prevId}\n` +
        `- The original task:\n"""\n${taskLine}\n"""\n` +
        `- Files it had changed so far: ${filesLine}\n` +
        `- Its recent transcript (what it did and where it got to):\n"""\n${body}\n"""\n` +
        `Read the current state of those files first. The transcript above shows exactly where the previous attempt got to — continue from there. Verify any work it had already done, finish what was in progress, and do NOT redo work that already landed.\n`
    );
}