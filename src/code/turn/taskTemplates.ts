// 🎼 Task templates for Orchestrate mode — a small library of checklists the
// orchestrator can reference when writing spawn_subagent instructions, so
// recurring feature classes stop being re-derived from scratch every session.
//
// The historical failure this fixes: sub-agents finished the specific task they
// were told to do but skipped the ADJACENT work the feature needed to actually
// work end-to-end — e.g. a .aip API change that updated the frontend but not the
// Rust backend, or that never updated the docs the Create-app agent reads. The
// orchestrator was forbidden from investigating, so it could not enumerate the
// adjacent tasks; the sub-agent did exactly what was written and nothing more.
// These templates give the orchestrator the checklist to copy into its
// instructions (paired with the bounded scoping pass, which names the actual
// files).
//
// Dependency-free (like stuckLoop.ts / subagentDirective.ts) so
// `npx tsx src/code/turn/taskTemplates.test.ts` can pin the content.

export const TASK_TEMPLATES_HINT = `Task templates — recurring feature classes. When a task matches one of these, COPY the relevant checklist into the sub-agent's instructions (filling in the real file names from your scoping pass). This is how you make sure a sub-agent finishes the WHOLE feature, not just the one file it was told to touch:

1. ChatOSS .aip API change (a new or changed window.chatoss capability):
   - the Rust backend command in src-tauri (the Tauri command that implements it),
   - the TypeScript types + the window.chatoss bridge in src/ (the frontend API surface),
   - the docs the Create-app agent reads (src/docs/ + docs/architecture.md) so the Create agent learns about the update,
   - a version bump if the app version is part of the contract,
   - a test for the new capability.
   Spawn this as ONE sub-agent (the pieces are one feature) or split frontend/backend only if the API contract is already frozen.

2. Frontend + backend feature (UI change that needs Rust support):
   - the frontend UI + state,
   - the Rust backend command(s) it calls,
   - the shared types between them,
   - a test for the behavior.
   If the API contract between them is NOT yet defined, spawn ONE sub-agent to define the contract first, then split the rest.

3. Bug fix:
   - reproduce the bug first (the failing input / error verbatim),
   - fix the root cause,
   - add a regression test that carries the exact failing input as a fixture,
   - run the relevant test(s) to confirm.

4. Docs-only change (docs, prompts, config — no code):
   - the docs files themselves,
   - any index/summary files that reference them,
   - state "no test applicable" in the final report.

5. Refactor:
   - the refactor itself,
   - run the existing tests that cover the touched code (add none unless behavior changed),
   - state in the final report which tests were run and that they passed.`;

/**
 * The templates must keep their core guarantees: every code template demands a
 * test, the docs template sanctions "no test applicable", and the .aip template
 * names the Rust backend + Create-agent docs (the two pieces that historically
 * got skipped). Used by the unit test so a rewrite cannot silently drop them.
 */
export const TEMPLATE_INVARIANTS = {
    aipNamesBackendAndDocs: ['Rust backend', 'Create-app agent'],
    codeTemplatesDemandTests: ['a test for the new capability', 'a regression test'],
    docsTemplateAllowsNoTest: ['no test applicable'],
    bugTemplateDemandsRepro: ['reproduce the bug first'],
} as const;

export function templatesPreserveInvariants(text: string): boolean {
    return Object.values(TEMPLATE_INVARIANTS).every((phrases) =>
        phrases.some((phrase) => text.includes(phrase)),
    );
}
