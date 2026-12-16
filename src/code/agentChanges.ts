import { diffLines } from 'diff';

export type AgentChangeKind = 'added' | 'modified' | 'deleted';

export interface AgentChangeRange {
    kind: AgentChangeKind;
    /** 1-based, inclusive Monaco line range. A deletion uses its surviving anchor. */
    startLine: number;
    endLine: number;
    /** Number of removed lines (useful for the deletion marker's tooltip). */
    deletedLines?: number;
}

export interface AgentEditSnapshot {
    path: string;
    ranges: AgentChangeRange[];
    /** New content, retained so a repeated edit diffs from the last agent version. */
    after: string;
    /** Specific, grounded summary of the latest edit (from its exact diff). */
    summary?: string;
    /** The user's request that prompted this edit, condensed for the notes UI. */
    intent?: string | null;
    /** Monotonic per session; every accepted edit gets a new one, even for one file. */
    seq: number;
    /** Computed when the edit arrives. Manual Jump remains available when false. */
    autoReveal: boolean;
}

const MAX_PRECISE_DIFF_CHARS = 1_500_000;

/** A bounded fallback for enormous generated/minified files: one localized block
 *  from the common prefix/suffix instead of an unbounded diff on the UI thread. */
const coarseRange = (before: string, after: string): AgentChangeRange[] => {
    const oldLines = before.split('\n');
    const newLines = after.split('\n');
    let prefix = 0;
    while (prefix < oldLines.length && prefix < newLines.length && oldLines[prefix] === newLines[prefix]) prefix += 1;
    let suffix = 0;
    while (
        suffix < oldLines.length - prefix &&
        suffix < newLines.length - prefix &&
        oldLines[oldLines.length - 1 - suffix] === newLines[newLines.length - 1 - suffix]
    ) suffix += 1;
    const oldMiddle = oldLines.length - prefix - suffix;
    const newMiddle = newLines.length - prefix - suffix;
    if (newMiddle > 0) {
        return [{ kind: oldMiddle > 0 ? 'modified' : 'added', startLine: prefix + 1, endLine: prefix + newMiddle, deletedLines: oldMiddle || undefined }];
    }
    if (oldMiddle > 0) {
        const anchor = Math.min(Math.max(1, prefix + 1), Math.max(1, newLines.length));
        return [{ kind: 'deleted', startLine: anchor, endLine: anchor, deletedLines: oldMiddle }];
    }
    return [];
};

/** Exact line ranges for the agent's latest before/after snapshots. Adjacent
 *  remove+add chunks are ONE modification, not a misleading delete plus insert. */
export const agentChangeRanges = (before: string, after: string): AgentChangeRange[] => {
    if (before === after) return [];
    if (before.length + after.length > MAX_PRECISE_DIFF_CHARS) return coarseRange(before, after);

    const parts = diffLines(before, after);
    const ranges: AgentChangeRange[] = [];
    let oldLine = 1;
    let newLine = 1;
    const afterLineCount = Math.max(1, after.split('\n').length);

    for (let index = 0; index < parts.length; index += 1) {
        const part = parts[index];
        const count = part.count ?? 0;
        if (part.removed) {
            const next = parts[index + 1];
            if (next?.added) {
                const addedCount = next.count ?? 0;
                if (addedCount > 0) {
                    ranges.push({
                        kind: 'modified',
                        startLine: newLine,
                        endLine: newLine + addedCount - 1,
                        deletedLines: count,
                    });
                    newLine += addedCount;
                } else {
                    const anchor = Math.min(Math.max(1, newLine), afterLineCount);
                    ranges.push({ kind: 'deleted', startLine: anchor, endLine: anchor, deletedLines: count });
                }
                index += 1;
            } else {
                const anchor = Math.min(Math.max(1, newLine), afterLineCount);
                ranges.push({ kind: 'deleted', startLine: anchor, endLine: anchor, deletedLines: count });
            }
            oldLine += count;
            continue;
        }
        if (part.added) {
            if (count > 0) {
                ranges.push({ kind: 'added', startLine: newLine, endLine: newLine + count - 1 });
                newLine += count;
            }
            continue;
        }
        oldLine += count;
        newLine += count;
    }
    return ranges;
};

export const formatChangeRange = (range: AgentChangeRange): string => {
    if (range.kind === 'deleted') return `near line ${range.startLine} · ${range.deletedLines ?? 1} deleted`;
    return range.startLine === range.endLine ? `line ${range.startLine}` : `lines ${range.startLine}–${range.endLine}`;
};
