// Per-tool-batch file read cache — avoids returning the same full file twice
// when one assistant response contains duplicate read_file calls. The Code
// engine clears it after the next inference: a read in a later round is an
// explicit fresh request and must return content, especially after tool folding.

import { splitLines } from './codeTools';

export interface CachedFileRead {
    path: string;
    content: string;
    hash: string;
    lineCount: number;
    startLine?: number;
    endLine?: number;
}

function simpleHash(text: string): string {
    let h = 0;
    for (let i = 0; i < Math.min(text.length, 4096); i += 1) {
        h = (h * 31 + text.charCodeAt(i)) | 0;
    }
    return (h >>> 0).toString(16);
}

export class FileReadCache {
    private byPath = new Map<string, CachedFileRead>();

    record(path: string, content: string, startLine?: number, endLine?: number): void {
        const lines = splitLines(content);
        this.byPath.set(path, {
            path,
            content,
            hash: simpleHash(content),
            lineCount: lines.length,
            startLine,
            endLine,
        });
    }

    /** If the same batch already read this unchanged path, return a short hit. */
    checkDuplicate(path: string, content: string): string | null {
        const prev = this.byPath.get(path);
        if (!prev) return null;
        const hash = simpleHash(content);
        if (prev.hash !== hash) return null;
        const range =
            prev.startLine !== undefined && prev.endLine !== undefined
                ? ` lines ${prev.startLine}–${prev.endLine}`
                : '';
        return `[unchanged since prior read this turn: ${path}${range}, ${prev.lineCount} lines, hash ${prev.hash}]`;
    }

    get(path: string): CachedFileRead | undefined {
        return this.byPath.get(path);
    }

    invalidate(path: string): void {
        this.byPath.delete(path);
    }

    invalidateAll(): void {
        this.byPath.clear();
    }
}
