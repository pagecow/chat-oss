// Type surface for scripts/check-unraced-invokes.mjs (plain JS; this
// declaration lets the TS suite import it — see src/lib/pipelineGuards.test.ts).
export declare const FALLBACK_BRIDGE_FNS: string[];
export declare function deriveBridgeFns(srcRoot: string): Set<string>;
export declare function bridgeImportNames(source: string, bridgeFns: Set<string>): Set<string>;
export declare function stripStringsAndComments(source: string): string;
export declare function scanSource(
    relPath: string,
    source: string,
    bridgeFns?: Set<string>,
): Array<{ line: number; text: string; reason: string }>;
export declare function checkUnracedInvokes(srcRoot: string): { failures: string[] };
