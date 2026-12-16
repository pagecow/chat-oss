// Scoped invariant test for the "announce follow-up message_subagent" prompt rule.
//
// Run (when an interactive shell with build-doctor available): npx tsx src/code/orchestrateAnnounceFollowup.test.ts
//
// This is a PROMPT-ONLY behavior: there is no engine/runtime path to exercise —
// the "behavior" IS the text the orchestrator model reads. So the testable
// invariant is that the announcement instruction is present in BOTH orchestrator
// prompt strings (ORCHESTRATE_AGENT_INSTRUCTION and ORCHESTRATE_MODE_HINT) inside
// src/code/projectContext.ts. A future edit that drops the rule fails this test
// instead of silently regressing the user-facing announcement.
//
// Why a source-text scan instead of importing buildCodeSystemContent:
// projectContext.ts imports useCodeSession → @xterm/xterm/css/xterm.css +
// @tauri-apps/api/core + React, the same Tauri/Vite graph the repo deliberately
// keeps OUT of standalone tsx tests (see codeTurnHelpers.test.ts's note about
// useChat.ts being "untestable in a bare node process"). Scanning the source
// text keeps this test dependency-free (node:fs + node:assert only), so it loads
// standalone exactly like kebab.test.ts, with no build-doctor or native-toolchain
// dependency. The two prompt consts are module-private (not exported), so a text
// scan is also the only way to reach them without changing the module's public
// surface (which would be beyond the prompt-only scope of this change).

import { readFileSync } from 'node:fs';
import { strict as assert } from 'node:assert';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const __dirname = dirname(fileURLToPath(import.meta.url));
const sourcePath = join(__dirname, 'projectContext.ts');
const source = readFileSync(sourcePath, 'utf8');

let failures = 0;
const ok = (cond: boolean, label: string) => {
    if (cond) {
        console.log(`  ✓ ${label}`);
    } else {
        failures += 1;
        console.error(`  ✗ ${label}`);
    }
};

// Slice the source to just one const's string literal so an assertion can't
// accidentally match text that belongs to the OTHER const. Each orchestrator
// prompt is a single concatenated string literal starting right after its
// `const NAME =` line; we cut from there up to the next top-level `const`/
// `export const`/`export function` declaration.
const blockFor = (name: string): string => {
    const startIdx = source.indexOf(`const ${name} =`);
    assert.ok(startIdx !== -1, `could not find "const ${name} =" in projectContext.ts`);
    // The string body begins after the `=` on the same line.
    const bodyStart = source.indexOf("'", startIdx);
    assert.ok(bodyStart !== -1, `could not find opening quote for ${name}`);
    // Find the next top-level declaration after this one. We search for a line
    // starting with "const " / "export const " / "export function" / "export const"
    // that appears AFTER bodyStart and is at column 0 (no leading whitespace).
    const rest = source.slice(bodyStart);
    const declRe = /\n(?:export )?(?:const|function|let|var) /g;
    declRe.lastIndex = 0;
    let firstDecl: number | null = null;
    let m: RegExpExecArray | null;
    while ((m = declRe.exec(rest)) !== null) {
        // The match index is relative to `rest` (which started at bodyStart).
        // Skip the declaration line that *contains* `const ${name} =` itself.
        if (m.index > 0) {
            firstDecl = m.index;
            break;
        }
    }
    const endIdx = firstDecl === null ? source.length : bodyStart + firstDecl;
    return source.slice(bodyStart, endIdx);
};

const orchestrateAgentInstruction = blockFor('ORCHESTRATE_AGENT_INSTRUCTION');
const orchestrateModeHint = blockFor('ORCHESTRATE_MODE_HINT');

// The announcement instruction we added. We check the load-bearing clauses so a
// partial rewrite that drops the "ALWAYS tell the user" or the "silently" guard
// still fails the test.
const HAS_ANNOUNCE = /message_subagent.*ALWAYS tell the user you did so/s;
const HAS_SILENT_GUARD = /Do not send a follow-up message silently/;
const HAS_EXAMPLE = /I sent a follow-up message to the sub-agent/;

console.log('ORCHESTRATE_AGENT_INSTRUCTION — announces follow-up messages to the user');
{
    ok(HAS_ANNOUNCE.test(orchestrateAgentInstruction), 'instructs the orchestrator to tell the user it sent a follow-up via message_subagent');
    ok(HAS_SILENT_GUARD.test(orchestrateAgentInstruction), 'forbids sending follow-up messages silently');
    ok(HAS_EXAMPLE.test(orchestrateAgentInstruction), 'includes an example announcement phrase');
}

console.log('ORCHESTRATE_MODE_HINT — announces follow-up messages to the user');
{
    ok(HAS_ANNOUNCE.test(orchestrateModeHint), 'instructs the orchestrator to tell the user it sent a follow-up via message_subagent');
    ok(HAS_SILENT_GUARD.test(orchestrateModeHint), 'forbids sending follow-up messages silently');
    ok(HAS_EXAMPLE.test(orchestrateModeHint), 'includes an example announcement phrase');
}

console.log('regression guard — the rule is in BOTH orchestrator prompts (not just one)');
{
    ok(
        HAS_ANNOUNCE.test(orchestrateAgentInstruction) && HAS_ANNOUNCE.test(orchestrateModeHint),
        'announcement instruction present in both ORCHESTRATE_AGENT_INSTRUCTION and ORCHESTRATE_MODE_HINT',
    );
}

console.log('sanity — the non-orchestrate base instructions do NOT carry the announcement rule');
{
    // The announcement rule is orchestrator-specific; it must not have leaked into
    // the plain Code / Create agent instructions, which would be confusing there.
    const codeAgent = blockFor('CODE_AGENT_INSTRUCTION');
    ok(!HAS_SILENT_GUARD.test(codeAgent), 'CODE_AGENT_INSTRUCTION does not contain the follow-up announcement rule');
    ok(!HAS_EXAMPLE.test(codeAgent), 'CODE_AGENT_INSTRUCTION does not contain the example announcement phrase');
}

if (failures > 0) {
    console.error(`\n${failures} test(s) failed.`);
    process.exit(1);
}
console.log(`\nAll orchestrate-announce-followup tests passed.`);