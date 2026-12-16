// 🧪 Test-file detection for the Orchestrate settle path's evidence signal.
//
// A sub-agent's directive requires a test for code tasks, so the engine
// surfaces whether the merged branch actually ADDED one — the orchestrator
// reviews that evidence instead of trusting the sub-agent's prose. Matches the
// common test-file conventions (foo.test.ts, foo.spec.ts, test/ and __tests__/
// folders).
//
// Dependency-free (like stuckLoop.ts / subagentDirective.ts) so
// `npx tsx src/code/turn/testEvidence.test.ts` can pin the matcher.

export const looksLikeTestFile = (path: string): boolean =>
    /\.(test|spec)\.[^.]+$/.test(path) || /(^|[\\/])(__tests__|tests?|spec)[\\/]/.test(path);
