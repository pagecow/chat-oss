// 🔁 Repair context for Orchestrate mode — the block prepended to a repair
// sub-agent's instructions when it is spawned with repair_of.
//
// The historical failure this fixes: a retry got only a re-stated goal, not the
// previous attempt's transcript, so it blindly re-did work that already existed
// (and conflicted with it). The repair context hands the new sub-agent the
// previous attempt's evidence — its last report and the files it changed — so
// it can see what was already done and either verify or fix it.
//
// Dependency-free (like stuckLoop.ts / subagentDirective.ts) so
// `npx tsx src/code/turn/repairContext.test.ts` can pin the shape.

/** The cap on how much of the previous report is carried into the repair. */
export const MAX_REPAIR_REPORT_CHARS = 3000;

export interface RepairContextInput {
    /** The previous sub-agent's conversation id. */
    prevId: string;
    /** Its final assistant report (may be empty). */
    lastReport: string;
    /** The files it recorded changing (ground truth, same list check_subagent reads). */
    filesChanged: string[];
}

/**
 * Build the "Previous attempt context" block. The report is truncated to
 * MAX_REPAIR_REPORT_CHARS so a huge final message cannot bloat the repair's
 * context; the file list is joined as-is (it is already bounded by the
 * sub-agent's recorded changes).
 */
export function buildRepairContext(input: RepairContextInput): string {
    const report =
        input.lastReport.length > MAX_REPAIR_REPORT_CHARS
            ? `${input.lastReport.slice(0, MAX_REPAIR_REPORT_CHARS)}\n…(truncated)`
            : input.lastReport || '(no final report)';
    const filesLine = input.filesChanged.length > 0 ? input.filesChanged.join(', ') : '(none recorded)';
    return (
        `\n\nPrevious attempt context (a sub-agent already tried this task — its work may already be partially or fully on disk):\n` +
        `- Previous sub-agent id: ${input.prevId}\n` +
        `- Files it changed: ${filesLine}\n` +
        `- Its final report:\n"""\n${report}\n"""\n` +
        `Read the current state of those files first. If the work is already correct, verify it and report that; if it is incomplete or wrong, fix it. Do not blindly redo work that already landed.\n`
    );
}
