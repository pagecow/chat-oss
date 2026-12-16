// Circuit breaker for repeated edit_file failures on the same path.

const MAX_FAILURES = 3;

export class EditRetryTracker {
    private failuresByPath = new Map<string, number>();
    private lastFailLine = new Map<string, number | null>();

    recordFailure(path: string, suggestedLine: number | null): boolean {
        const next = (this.failuresByPath.get(path) ?? 0) + 1;
        this.failuresByPath.set(path, next);
        if (suggestedLine !== null) this.lastFailLine.set(path, suggestedLine);
        return next >= MAX_FAILURES;
    }

    recordSuccess(path: string): void {
        this.failuresByPath.delete(path);
        this.lastFailLine.delete(path);
    }

    shouldBreak(path: string): boolean {
        return (this.failuresByPath.get(path) ?? 0) >= MAX_FAILURES;
    }

    breakMessage(path: string): string {
        const line = this.lastFailLine.get(path);
        const lineHint = line !== null && line !== undefined ? ` around line ${line}` : '';
        return [
            `Stop guessing edits to ${path}.`,
            `Call read_file with start_line/end_line${lineHint} to copy exact text, then retry edit_file once.`,
        ].join(' ');
    }

    reset(): void {
        this.failuresByPath.clear();
        this.lastFailLine.clear();
    }
}

/** Extract suggested line from edit_file not-found error text. */
export function lineFromEditError(result: string): number | null {
    const match = /near line (\d+)/i.exec(result);
    if (match) return parseInt(match[1], 10);
    const atLines = /at lines?:\s*([\d,\s]+)/i.exec(result);
    if (atLines) {
        const first = parseInt(atLines[1].trim().split(',')[0], 10);
        if (Number.isFinite(first)) return first;
    }
    return null;
}
