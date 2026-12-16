// Run: npx tsx src/code/commitFooterHint.test.ts
//
// Kanban card 5: "Have ChatOSS agents say `Built with ChatOSS.ai` like Claude
// Code does in git commits." The two commits ChatOSS itself MAKES (via the
// Rust choke points git_worktree_commit / git_merge_branch in
// src-tauri/src/main.rs) are covered by src-tauri's own
// commit_trailer_tests — those are argv-level Rust unit tests and cannot run
// here. What CAN be tested from the TypeScript side is the prompt-level
// nudge: GIT_WORKFLOW_HINT (src/code/projectContext.ts) tells the Code-engine
// model to stamp the same footer when IT authors a commit message itself via
// `git commit` (a raw run_command call, which never goes through the Rust
// choke points), and to pass the same instruction down into a sub-agent's or
// terminal CLI's task brief. There is no footer env var or hook for this (a
// prepare-commit-msg hook would also stamp the user's OWN commits — rejected
// by design, see main.rs's with_chatoss_trailer doc comment), so a prompt
// instruction is the only lever — hence "best-effort" in the hint's own text.
//
// This is a PROMPT-ONLY behavior, so the testable invariants mirror
// debugTriagePrompt.test.ts's rationale: (a) the footer instruction is present
// in the ASSEMBLED system prompt, not just the source const; (b) it reaches
// every tools-enabled, non-read-only mode (Agent, Orchestrate, Launch, an
// in-house sub-agent); (c) it is ABSENT from read-only modes (Plan/Ask; those
// advertise no run_command/edit_file, so a commit instruction would be noise)
// and from a toolless model; (d) the assembled prompt never contains a
// `Co-Authored-By` line — AGENTS.md golden rule 5 forbids that trailer
// outright, and this guards the built-in hints as a whole, not just this one.

import { register } from 'node:module';
import { strict as assert } from 'node:assert';

// ── Stub Vite-only asset specifiers (same hook as debugTriagePrompt.test.ts /
// docsTruth.test.ts) ────────────────────────────────────────────────────────
const ASSET_STUB_LOADER = `
export async function resolve(specifier, context, next) {
    if (/\\.css($|\\?)|\\?raw$/.test(specifier)) {
        return { url: 'data:text/javascript,export default ""', shortCircuit: true, format: 'module' };
    }
    return next(specifier, context);
}
`;
register(`data:text/javascript,${encodeURIComponent(ASSET_STUB_LOADER)}`);

// A fake desktop bridge, installed before the modules under test load —
// projectContext's transitive dependencies read `window`/__TAURI_INTERNALS__
// at module-load time.
const fakeInvoke = async (cmd: string): Promise<unknown> => (cmd === 'plugin:app|version' ? '0.0.0-test' : []);
(globalThis as unknown as { window: unknown }).window = {
    __TAURI_INTERNALS__: { invoke: fakeInvoke },
    addEventListener: () => {},
    removeEventListener: () => {},
    location: { href: 'http://localhost/' },
    navigator: { userAgent: 'node' },
};

let failures = 0;
const ok = (cond: boolean, label: string): void => {
    if (cond) {
        console.log(`  ✓ ${label}`);
    } else {
        failures += 1;
        console.error(`  ✗ ${label}`);
    }
};

const FOOTER = 'Built with ChatOSS.ai';

const main = async (): Promise<void> => {
    const { buildCodeSystemContent } = await import('./projectContext');

    const agentPrompt = buildCodeSystemContent('You are ChatOSS.', 'Root: /tmp/app', true, '', { mode: 'agent' });
    const planPrompt = buildCodeSystemContent('You are ChatOSS.', 'Root: /tmp/app', true, '', { mode: 'plan' });
    const askPrompt = buildCodeSystemContent('You are ChatOSS.', 'Root: /tmp/app', true, '', { mode: 'ask' });
    const orchestratePrompt = buildCodeSystemContent('You are ChatOSS.', 'Root: /tmp/app', true, '', { mode: 'orchestrate' });
    const launchPrompt = buildCodeSystemContent('You are ChatOSS.', 'Root: /tmp/app', true, '', {
        mode: 'launch',
        launchSnapshot: 'TERMINALS: (none)',
    });
    const subagentPrompt = buildCodeSystemContent('You are ChatOSS.', 'Root: /tmp/app', true, '', {
        mode: 'auto',
        subagent: true,
    });
    const noToolsPrompt = buildCodeSystemContent('You are ChatOSS.', 'Root: /tmp/app', false, '', { mode: 'agent' });

    console.log('commitFooterHint — reaches every tools-enabled, non-read-only mode');
    for (const [name, prompt] of [
        ['agent', agentPrompt],
        ['orchestrate', orchestratePrompt],
        ['launch', launchPrompt],
        ['auto sub-agent', subagentPrompt],
    ] as const) {
        ok(prompt.includes(FOOTER), `${name} prompt mentions the exact footer text`);
    }

    console.log('commitFooterHint — the hint names the exact footer, the blank-line trailer convention, and idempotency');
    ok(agentPrompt.includes('`Built with ChatOSS.ai`'), 'footer is quoted verbatim (exact string, not paraphrased)');
    ok(/end the message with a blank line then/.test(agentPrompt), 'the blank-line trailer convention is spelled out');
    ok(/never add it twice/.test(agentPrompt), 'idempotency is called out explicitly');

    console.log('commitFooterHint — delegation to sub-agents / terminal CLIs is named');
    ok(/spawn_subagent/.test(agentPrompt), 'mentions briefing an in-house sub-agent (spawn_subagent)');
    ok(/spawn_terminal_agents/.test(agentPrompt), 'mentions briefing a Launch-mode terminal CLI (spawn_terminal_agents)');

    console.log('commitFooterHint — read-only and toolless modes get no commit-authoring instruction');
    ok(!planPrompt.includes(FOOTER), 'plan (read-only) prompt omits the footer instruction');
    ok(!askPrompt.includes(FOOTER), 'ask (read-only) prompt omits the footer instruction');
    ok(!noToolsPrompt.includes(FOOTER), 'toolless prompt omits the footer instruction');
    // The rest of the prompt still assembles sanely without it.
    ok(planPrompt.includes('You are ChatOSS.'), 'plan prompt still assembles');

    // AGENTS.md golden rule 5: no Co-Authored-By trailer, ever. The commit-footer
    // hint above legitimately NAMES the phrase once, but only to forbid it —
    // "never write a `Co-Authored-By` line". So the invariant isn't "the phrase
    // never appears" (it does, on purpose); it's that every appearance is that
    // exact prohibition, never an instruction that could read as "add one".
    console.log('commitFooterHint — Co-Authored-By is only ever named as a prohibition (AGENTS.md golden rule 5)');
    const PROHIBITS_CO_AUTHOR = /never write a `co-authored-by` line/i;
    for (const [name, prompt] of [
        ['agent', agentPrompt],
        ['plan', planPrompt],
        ['ask', askPrompt],
        ['orchestrate', orchestratePrompt],
        ['launch', launchPrompt],
        ['auto sub-agent', subagentPrompt],
        ['no-tools', noToolsPrompt],
    ] as const) {
        const mentionsIt = /co-authored-by/i.test(prompt);
        ok(
            !mentionsIt || PROHIBITS_CO_AUTHOR.test(prompt),
            `${name} prompt's only Co-Authored-By mention (if any) is the explicit prohibition, not an instruction to add one`,
        );
    }

    if (failures > 0) {
        console.error(`\n${failures} commitFooterHint assertion(s) failed.`);
        process.exit(1);
    }
    console.log('\nAll commitFooterHint tests passed.');
};

main().catch((error) => {
    console.error(error);
    assert.fail(String(error));
    process.exit(1);
});
