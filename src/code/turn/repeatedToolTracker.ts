// Circuit breaker for repeated identical tool calls within a single turn.
//
// The stuck-loop detector (turn/stuckLoop.ts) catches a sub-agent that makes no
// progress across two 7-minute checks — but a sub-agent re-reading the same file
// or re-running the same search hundreds of times can burn a full cloud quota in
// ~15 minutes, well before the detector's second check. This tracker stops that
// loop WITHIN the turn: it keys on (tool name + normalized args) and, once the
// SAME call repeats consecutively past a threshold, hard-stops the tool batch
// with a "stop guessing" directive.
//
// It deliberately mirrors EditRetryTracker (lib/editRetryTracker.ts): a small,
// dependency-free class so the decision logic stays unit-testable in a bare tsx
// process, and the engine (useChat.ts) owns the instance per turn.

/** Read-only investigation tools whose CONSECUTIVE identical repeats indicate a
 *  stuck loop. Mutating tools are excluded — their repeats are usually
 *  deliberate (re-running a build, re-checking git status). */
const REPEATABLE_TOOLS = new Set(['read_file', 'search', 'file_info', 'list_dir']);

/** How many consecutive identical calls of one tool are tolerated before the
 *  batch is stopped. 6 is safely above any legitimate re-read pattern (a
 *  sub-agent re-reading a file after each of a few edits never hits 6 in a row,
 *  because the edits interleave and reset the streak). */
const BREAK_AT = 6;

/** Normalize a tool's args into a stable key so "same call, same args" matches
 *  regardless of argument order. */
export function repeatedToolKey(toolName: string, args: Record<string, unknown>): string {
    const stable: Record<string, unknown> = {};
    for (const key of Object.keys(args).sort()) {
        const value = args[key];
        if (value === undefined || value === null) continue;
        stable[key] = value;
    }
    return `${toolName}:${JSON.stringify(stable)}`;
}

export class RepeatedToolTracker {
    private lastKey: string | null = null;
    private streak = 0;

    /** Record a call. Returns 'break' once the SAME call has repeated
     *  consecutively past BREAK_AT; any different call resets the streak. */
    record(toolName: string, args: Record<string, unknown>): 'break' | null {
        if (!REPEATABLE_TOOLS.has(toolName)) {
            this.lastKey = null;
            this.streak = 0;
            return null;
        }
        const key = repeatedToolKey(toolName, args);
        if (key === this.lastKey) {
            this.streak += 1;
        } else {
            this.lastKey = key;
            this.streak = 1;
        }
        return this.streak >= BREAK_AT ? 'break' : null;
    }

    reset(): void {
        this.lastKey = null;
        this.streak = 0;
    }
}
