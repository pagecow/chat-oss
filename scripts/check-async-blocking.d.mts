// Type surface for scripts/check-async-blocking.mjs (plain JS; this
// declaration lets the TS suite import it — see src/lib/pipelineGuards.test.ts).
export declare function scanRustFile(
    relPath: string,
    rawSource: string,
    knownBlockingHelpers?: Set<string>,
    knownCleanAsyncFns?: Set<string>,
    knownBlockingAsyncFns?: Set<string>,
): { violations: string[]; blockingHelpers: Set<string>; cleanAsyncFns: Set<string>; blockingAsyncFns: Set<string> };
export declare function checkAsyncBlocking(root: string): { failures: string[] };