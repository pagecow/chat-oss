// Run: npx tsx src/code/debugTriagePrompt.test.ts
//
// Scoped invariant test for the bug-report triage & verification prompt rules
// (the engine-side half of the terminal-freeze postmortem's cards 6/7/12/13 —
// docs/opencode-terminal-freeze-postmortem.md; the method doc is
// docs/debugging-runbook.md).
//
// This is a PROMPT-ONLY behavior: there is no runtime path to exercise — the
// "behavior" IS the text the Code-engine model reads (DEBUG_TRIAGE_HINT in
// src/code/projectContext.ts, pushed next to DEBUG_DOCTRINE inside
// buildCodeSystemContent). So the testable invariants are:
//   (a) every triage/verification rule is present in the ASSEMBLED system
//       prompt the model actually receives — not just in the source const;
//   (b) it is there for EVERY tools-enabled mode: read-only Plan/Ask
//       investigations triage bug reports too, and the orchestrator hands
//       bug hunts to sub-agents;
//   (c) it is NOT there when the model has no tools at all (a toolless model
//       cannot act on a triage protocol — the hint would be pure noise);
//   (d) the five decisive clues the protocol elicits are all named (exact
//       visible state, other surfaces, known-working reference, build +
//       launch mode, versions) — a partial rewrite that drops one fails here.
//
// Loading: buildCodeSystemContent is imported for REAL (the same asset-stub
// loader + fake desktop bridge docsTruth.test.ts uses) — projectContext.ts
// transitively pulls CSS/asset specifiers and Tauri globals Node cannot load
// outside Vite. The assembled prompt under test is the real artifact.

import { register } from 'node:module';
import { strict as assert } from 'node:assert';

// ── Stub Vite-only asset specifiers (same hook as docsTruth.test.ts) ───────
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
const fakeInvoke = async (cmd: string): Promise<unknown> =>
    cmd === 'plugin:app|version' ? '0.0.0-test' : [];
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

/** The load-bearing clauses of DEBUG_TRIAGE_HINT. A partial rewrite that keeps
 * the header but drops a rule (or a decisive clue) fails its own assertion —
 * each rule earned its place in a two-day hunt, so each is pinned by name. */
const RULES: Array<[string, RegExp, string]> = [
    ['header', /Bug-report triage & verification — before you theorize/, 'the hint opens by gating theorizing'],
    ['clue: exact visible state', /exact visible state \(a screenshot or a verbatim paste/, 'protocol elicits the exact visible state'],
    ['clue: other surfaces', /which OTHER surfaces fail vs work/, 'protocol elicits the other affected surfaces'],
    ['clue: working reference', /known-working reference/, 'protocol elicits a known-working reference'],
    ['clue: build + launch mode', /which build the user runs and how it was launched/, 'protocol elicits the build + launch mode'],
    ['clue: versions', /\(5\) versions \(app, toolchain, CLI\)/, 'protocol elicits versions'],
    ['ask_question for missing clues', /Use ask_question when the report is missing them/, 'triage asks instead of diagnosing blind'],
    ['differential testing', /DIFFERENTIAL-TEST THE WORKING REFERENCE/, 'the working reference is treated as a control'],
    ['arm errors first', /ARM ERRORS FIRST/, 'errors are armed before theorizing'],
    ['window.onerror named', /window\.onerror/, 'the webview error channel is named'],
    ['unhandledrejection named', /unhandledrejection/, 'the promise-rejection channel is named'],
    ['prod/dev bisect', /BISECT PROD VS DEV BEFORE THEORIZING/, 'packaged-app bugs get the prod-vs-dev bisect first'],
    ['build-only branch', /dev green \+ packaged red means a build-only bug class/, 'the bisect has a decision branch, not just a slogan'],
    ['symptom-verified ≠ component-verified', /SYMPTOM-VERIFIED ≠ COMPONENT-VERIFIED/, 'the verification standard is named'],
    ['verified-in-environment', /the PRIMARY repro passes in the environment it failed in/, 'verification means the repro passes where it failed'],
];

const main = async (): Promise<void> => {
    const { buildCodeSystemContent } = await import('./projectContext');

    // The real assemblies, the way the engine builds them (useChat calls
    // this with chat.systemPrompt + a project context + toolsEnabled).
    const agentPrompt = buildCodeSystemContent('You are ChatOSS.', 'Root: /tmp/app', true, '', {
        mode: 'agent',
    });
    const planPrompt = buildCodeSystemContent('You are ChatOSS.', 'Root: /tmp/app', true, '', {
        mode: 'plan',
    });
    const orchestratePrompt = buildCodeSystemContent('You are ChatOSS.', 'Root: /tmp/app', true, '', {
        mode: 'orchestrate',
    });
    const launchPrompt = buildCodeSystemContent('You are ChatOSS.', 'Root: /tmp/app', true, '', {
        mode: 'launch',
        launchSnapshot: 'TERMINALS: (none)',
    });
    const subagentPrompt = buildCodeSystemContent('You are ChatOSS.', 'Root: /tmp/app', true, '', {
        mode: 'auto',
        subagent: true,
    });
    const noToolsPrompt = buildCodeSystemContent('You are ChatOSS.', 'Root: /tmp/app', false, '', {
        mode: 'agent',
    });

    console.log('debugTriagePrompt — every rule is in the assembled Agent prompt');
    for (const [name, re, why] of RULES) {
        ok(re.test(agentPrompt), `${name} present (${why})`);
    }

    console.log('debugTriagePrompt — the rules reach every tools-enabled mode');
    for (const [mode, prompt] of [
        ['plan (read-only investigation)', planPrompt],
        ['orchestrate (the coordinator that spawns bug hunts)', orchestratePrompt],
        ['launch (drives real CLIs in terminals)', launchPrompt],
        ['auto sub-agent (spawned to debug autonomously)', subagentPrompt],
    ] as const) {
        ok(RULES.every(([, re]) => re.test(prompt)), `${mode} prompt carries the full triage rules`);
    }

    console.log('debugTriagePrompt — a toolless model gets no triage protocol');
    {
        ok(!RULES[0][1].test(noToolsPrompt), 'no-tools prompt omits the triage hint (nothing to act with)');
        // The rest of the prompt still assembles sanely without tools.
        ok(noToolsPrompt.includes('You are ChatOSS.'), 'no-tools prompt still assembles');
    }

    console.log('debugTriagePrompt — the triage rules sit after the debugging doctrine they extend');
    {
        const doctrineIdx = agentPrompt.indexOf('Debugging doctrine —');
        const triageIdx = agentPrompt.indexOf('Bug-report triage & verification');
        ok(
            doctrineIdx !== -1 && triageIdx !== -1 && doctrineIdx < triageIdx,
            'DEBUG_TRIAGE_HINT follows DEBUG_DOCTRINE in the assembled prompt',
        );
    }

    if (failures > 0) {
        console.error(`\n${failures} debugTriagePrompt assertion(s) failed.`);
        process.exit(1);
    }
    console.log('\nAll debugTriagePrompt tests passed.');
};

main().catch((error) => {
    console.error(error);
    assert.fail(String(error));
    process.exit(1);
});