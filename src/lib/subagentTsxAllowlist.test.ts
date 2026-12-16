// Unit tests for the sub-agent test-runner carveouts — the fix that lets
// autonomous sub-agents run `npx tsx <file>.test.ts` (and the sibling test
// runners `npx vitest …` / `npx jest …` / `npx mocha …`) to verify their own
// work, the same way `cargo build`/`go build` already let a Rust/Go sub-agent
// check that its code compiles.
//
// Before these carveouts, `npx` was a first token in SUBAGENT_DEFAULT_ALLOWED so
// `isSubagentCommandAllowed` passed `npx tsx …`, but the mutative gate
// (commandSafety.ts) flagged it "runs a build or codegen step" (readOnlyNpx
// carves out only tsc/eslint, deliberately NOT tsx) and `isSubagentBuildAllowed`
// had no pattern for it — so the sub-agent branch in shellHandler.ts denied it
// and sub-agents reported "npx tsx isn't on my allowlist", skipping
// verification. SUBAGENT_TEST_PATTERNS now carves out `npx tsx` (and vitest/jest/
// mocha) so the mutative command is allowed for sub-agents; the mutative gate
// itself is UNCHANGED (Agent mode still prompts on `npx tsx`, and `npx
// <arbitrary tool>` stays refused for everyone).
//
// Also audits the wider allowlist: safe verify commands that ALREADY work
// (node, cargo test, go test, npm test, read-only git) are pinned here so a
// future change cannot accidentally re-classify them as mutative, and
// deliberately-excluded commands (npm run <script>, npx vite/esbuild) are pinned
// as denied so the carveout cannot creep wider.
//
// Run: npx tsx src/lib/subagentTsxAllowlist.test.ts

import assert from 'node:assert/strict';
import { isSubagentCommandAllowed, isSubagentDefaultAllowed, isSubagentBuildAllowed } from './commandAllowlist';
import { riskyCommandReason, mutativeCommandReason } from './commandSafety';

let passed = 0;
const eq = (actual: unknown, expected: unknown, label: string): void => {
    assert.strictEqual(actual, expected, label);
    passed++;
};

// Replicates the sub-agent branch of approveCommand (shellHandler.ts) EXACTLY:
//   risky gate -> isSubagentCommandAllowed -> mutative gate unless
//   isSubagentBuildAllowed carves it out. Asserting against this re-derivation
//   exercises the real end-to-end decision instead of each function in
//   isolation, so a regression in any one layer flips the approval result.
const subagentApprove = (command: string): { approved: boolean; reason: string } => {
    const risk = riskyCommandReason(command);
    if (risk) return { approved: false, reason: `risky: ${risk}` };
    if (!isSubagentCommandAllowed(command)) return { approved: false, reason: 'not on allowlist' };
    const mut = mutativeCommandReason(command);
    if (mut && !isSubagentBuildAllowed(command)) return { approved: false, reason: `mutative: ${mut}` };
    return { approved: true, reason: 'approved' };
};

console.log('npx tsx — the carveout itself (isSubagentBuildAllowed)');
{
    eq(isSubagentBuildAllowed('npx tsx foo.test.ts'), true, 'test file');
    eq(isSubagentBuildAllowed('npx tsx src/lib/foo.test.ts'), true, 'nested path test file');
    eq(isSubagentBuildAllowed('npx tsx --version'), true, 'no file arg (--version)');
    eq(isSubagentBuildAllowed('npx tsx'), true, 'bare npx tsx (no args)');
    eq(isSubagentBuildAllowed('npx  tsx  foo.test.ts'), true, 'multiple spaces tolerated');
    eq(isSubagentBuildAllowed('NPX TSX foo.test.ts'), true, 'case-insensitive');
}

console.log('npx tsx — survives the FULL sub-agent gate (approved)');
{
    // The canonical case: a sub-agent verifying its own scoped test file. The
    // allowlist layer passes (npx in the default set), the mutative gate flags
    // it, and isSubagentBuildAllowed carves it out -> approved.
    eq(isSubagentCommandAllowed('npx tsx foo.test.ts'), true, 'allowlist layer passes (npx in default set)');
    eq(
        mutativeCommandReason('npx tsx foo.test.ts'),
        'runs a build or codegen step',
        'STILL mutative — the carveout (not a gate change) is what lets it through',
    );
    eq(riskyCommandReason('npx tsx foo.test.ts'), null, 'not risky');
    eq(subagentApprove('npx tsx foo.test.ts').approved, true, 'full gate approves the test run');
    eq(subagentApprove('npx tsx --version').approved, true, 'full gate approves --version');
}

console.log('npx tsx — the old first-token check still passes it (why the gate, not the set, was the blocker)');
{
    eq(isSubagentDefaultAllowed('npx tsx foo.test.ts'), true, 'npx is a first token in the default set');
}

console.log('npx tsx — compound with a mutative riding segment still denied');
{
    // The carveout requires EVERY segment to qualify. `npm install` does not,
    // so isSubagentBuildAllowed is false and the mutative gate refuses the
    // compound — proving tsx cannot smuggle an install through on its coattails.
    eq(isSubagentCommandAllowed('npx tsx foo.test.ts && npm install'), true, 'allowlist layer passes both segments');
    eq(
        isSubagentBuildAllowed('npx tsx foo.test.ts && npm install'),
        false,
        'build/test carveout fails on the npm install segment',
    );
    eq(
        subagentApprove('npx tsx foo.test.ts && npm install').approved,
        false,
        'full gate denies the compound',
    );
    // mutativeCommandReason walks segments IN ORDER and returns the FIRST match,
    // so the reported reason is the npx-tsx segment's ("runs a build or codegen
    // step") even though the carveout actually fails on the LATER `npm install`
    // segment. Either way the compound is denied — the point is that tsx cannot
    // cover the install segment, so isSubagentBuildAllowed is false.
    eq(
        subagentApprove('npx tsx foo.test.ts && npm install').reason,
        'mutative: runs a build or codegen step',
        'denied: carveout cannot cover the npm install segment',
    );
}

console.log('npx tsx — compound with a destructive segment denied at the risky gate');
{
    // The task\'s named adversary: `npx tsx && rm -rf /`. The risky gate runs
    // FIRST and refuses it on `rm`, before the carveout is even consulted; and
    // even if it reached isSubagentBuildAllowed, `rm -rf /` is not a tsx/build
    // segment so the carveout would still deny it. Both layers agree.
    eq(riskyCommandReason('npx tsx && rm -rf /'), 'deletes files', 'rm segment is risky');
    eq(isSubagentBuildAllowed('npx tsx && rm -rf /'), false, 'rm segment is not a tsx/build segment');
    eq(subagentApprove('npx tsx && rm -rf /').approved, false, 'full gate denies it');
    eq(subagentApprove('npx tsx && rm -rf /').reason, 'risky: deletes files', 'denied at the risky gate, first');
}

console.log('npx <arbitrary dangerous tool> — still denied (the carveout is tsx-specific)');
{
    // readOnlyNpx does NOT carve these out, and they are not `npx tsx`, so the
    // mutative gate flags them and isSubagentBuildAllowed offers no carveout.
    eq(isSubagentBuildAllowed('npx create-react-app my-app'), false, 'create-react-app is not tsx');
    eq(isSubagentBuildAllowed('npx --yes some-installer'), false, '--yes installer is not tsx-first');
    eq(isSubagentBuildAllowed('npx shadcn add button'), false, 'shadcn is not tsx');
    eq(
        mutativeCommandReason('npx create-react-app my-app'),
        'runs a build or codegen step',
        'arbitrary npx tool is still mutative',
    );
    eq(subagentApprove('npx create-react-app my-app').approved, false, 'full gate denies arbitrary npx tool');
    eq(
        subagentApprove('npx create-react-app my-app').reason,
        'mutative: runs a build or codegen step',
        'denied as a build/codegen step',
    );
}

console.log('npx tsx — impostor / escape attempts denied (tsx must be a standalone token)');
{
    // The regex uses (?:\s|$) after `tsx`, not \b, so a hyphenated impostor
    // package does NOT match the carveout and stays refused as a bare npx tool.
    eq(isSubagentBuildAllowed('npx tsx-evil-pkg foo.ts'), false, 'hyphenated impostor is not bare tsx');
    eq(isSubagentBuildAllowed('npx tsx_watch foo.ts'), false, 'underscore impostor is not bare tsx');
    eq(
        mutativeCommandReason('npx tsx-evil-pkg foo.ts'),
        'runs a build or codegen step',
        'impostor is still a mutative bare-npx tool',
    );
    eq(subagentApprove('npx tsx-evil-pkg foo.ts').approved, false, 'full gate denies the impostor');
}

console.log('npx tsx — pre-existing carveouts unchanged');
{
    // The tsc/eslint read-only carveout (commandSafety.ts) and the build
    // carveouts are untouched by this change.
    eq(subagentApprove('npx tsc --noEmit').approved, true, 'npx tsc --noEmit still approved (not mutative)');
    eq(isSubagentBuildAllowed('cargo build'), true, 'cargo build carveout intact');
    eq(isSubagentBuildAllowed('go vet'), true, 'go vet carveout intact');
    eq(isSubagentCommandAllowed('npm test'), true, 'npm test still allowed via default set');
    eq(isSubagentCommandAllowed('rm -rf build'), false, 'rm still denied at the allowlist layer (risky anyway)');
}

console.log('npx tsx — trivial cd rides along in a safe compound');
{
    eq(subagentApprove('cd src && npx tsx foo.test.ts').approved, true, 'trivial cd + tsx approved');
}

console.log('npx vitest / npx jest / npx mocha — sibling test runners carved out too');
{
    // Same trust rationale as npx tsx: a test runner that executes test files
    // already in the repo, installs nothing, deploys nothing, passes or throws.
    // A sub-agent that writes a vitest/jest/mocha test file needs to run it, and
    // these carveouts let the mutative gate's "build or codegen" flag through
    // for sub-agents (Agent mode still prompts — commandSafety.ts unchanged).
    eq(isSubagentBuildAllowed('npx vitest foo.test.ts'), true, 'vitest test file');
    eq(isSubagentBuildAllowed('npx vitest src/lib/foo.test.ts'), true, 'vitest nested path');
    eq(isSubagentBuildAllowed('npx vitest --run'), true, 'vitest --run flag');
    eq(isSubagentBuildAllowed('npx vitest run path/to/file'), true, 'vitest run subcommand');
    eq(isSubagentBuildAllowed('npx vitest'), true, 'bare npx vitest');
    eq(isSubagentBuildAllowed('npx jest foo.test.ts'), true, 'jest test file');
    eq(isSubagentBuildAllowed('npx jest --config jest.config.js'), true, 'jest with config flag');
    eq(isSubagentBuildAllowed('npx mocha spec/*.test.js'), true, 'mocha glob');
    eq(isSubagentBuildAllowed('npx mocha'), true, 'bare npx mocha');
    // Still flagged mutative by the gate (the carveout bypasses it for
    // sub-agents only); still allowed at the allowlist layer (npx in the set);
    // full gate approves.
    eq(
        mutativeCommandReason('npx vitest foo.test.ts'),
        'runs a build or codegen step',
        'vitest is still mutative — carveout (not a gate change) lets it through',
    );
    eq(isSubagentCommandAllowed('npx vitest foo.test.ts'), true, 'vitest allowlist layer passes');
    eq(subagentApprove('npx vitest foo.test.ts').approved, true, 'full gate approves vitest');
    eq(subagentApprove('npx jest foo.test.ts').approved, true, 'full gate approves jest');
    eq(subagentApprove('npx mocha spec/*.test.js').approved, true, 'full gate approves mocha');
}

console.log('npx vitest/jest/mocha — impostor packages denied (standalone-token guard)');
{
    // (?:\s|$) after the runner name, not \b, so hyphenated/underscored
    // impostors do not match and stay refused as bare mutative npx tools.
    eq(isSubagentBuildAllowed('npx vitest-evil foo.ts'), false, 'vitest-evil impostor denied');
    eq(isSubagentBuildAllowed('npx jest-mock-extended foo.ts'), false, 'jest-mock-extended impostor denied');
    eq(isSubagentBuildAllowed('npx mocha-each foo.ts'), false, 'mocha-each impostor denied');
    eq(subagentApprove('npx vitest-evil foo.ts').approved, false, 'full gate denies vitest impostor');
    eq(
        subagentApprove('npx vitest-evil foo.ts').reason,
        'mutative: runs a build or codegen step',
        'impostor treated as a bare mutative npx tool',
    );
}

console.log('npx vitest — cannot smuggle a mutative segment through');
{
    eq(isSubagentBuildAllowed('npx vitest foo.test.ts && npm install'), false, 'npm install segment not covered');
    eq(subagentApprove('npx vitest foo.test.ts && npm install').approved, false, 'compound denied');
}

console.log('audit — safe verify commands that ALREADY work (no carveout needed)');
{
    // These pass the full gate today: first-token in the default set AND not
    // flagged mutative by any MUTATIVE_RULE. Documenting them guards against a
    // future "fix" that accidentally re-classifies them as mutative.
    eq(subagentApprove('node foo.test.ts').approved, true, 'node <file> already approved (not mutative)');
    eq(subagentApprove('node foo.js').approved, true, 'node <file.js> already approved');
    eq(subagentApprove('cargo test').approved, true, 'cargo test already approved (not cargo build/run)');
    eq(subagentApprove('go test').approved, true, 'go test already approved (not in any mutative rule)');
    eq(subagentApprove('npm test').approved, true, 'npm test already approved (not npm run / npm install)');
    // read-only git — git is in the default set, diff/log/status are NOT in the
    // mutative "mutates the repository" list, so they pass cleanly.
    eq(subagentApprove('git diff').approved, true, 'git diff already approved');
    eq(subagentApprove('git log').approved, true, 'git log already approved');
    eq(subagentApprove('git status').approved, true, 'git status already approved');
}

console.log('audit — deliberately EXCLUDED verify commands stay denied');
{
    // npm run <script> runs whatever package.json defines (a "build" target can
    // publish/deploy/delete), so the mutative gate flags it and no carveout
    // covers it. `npm test` (direct) is the safe path; `npm run test` is not.
    eq(
        mutativeCommandReason('npm run test'),
        'runs a build or codegen step',
        'npm run <script> is mutative by design',
    );
    eq(isSubagentBuildAllowed('npm run test'), false, 'no carveout for npm run <script>');
    eq(subagentApprove('npm run test').approved, false, 'npm run test stays denied');
    // npx vite build / npx esbuild write build artifacts and behave like a
    // project-defined build (denied for the same reason as npm run build). They
    // are generic npx build tools, not repo-test runners, so SUBAGENT_TEST_PATTERNS
    // does not list them.
    eq(isSubagentBuildAllowed('npx vite build'), false, 'npx vite build not carved out');
    eq(isSubagentBuildAllowed('npx esbuild foo.ts --bundle'), false, 'npx esbuild not carved out');
    eq(subagentApprove('npx vite build').approved, false, 'npx vite build stays denied');
    eq(subagentApprove('npx esbuild foo.ts --bundle').approved, false, 'npx esbuild stays denied');
}

console.log('hint consistency — CODE_TOOLS_HINT_SUBAGENT (projectContext.ts) names what the gate allows');
{
    // projectContext.ts pulls in Electron-bound modules (../components/CodeEditor,
    // ../lib/desktop), so importing CODE_TOOLS_HINT_SUBAGENT directly would fail
    // under `npx tsx`. Instead we read the source file and assert the hint text
    // agrees with the gate: it must advertise the test runners as ALLOWED and
    // must NOT still warn sub-agents away from them (the old hint said "Do NOT
    // try npx vitest, npx tsx, npx jest"). The AGENTS.md allowlist-completeness
    // rule says the hint "must only name invocations that actually survive the
    // gate" — this is the regression guard for that contract.
    const fs = await import('node:fs');
    const path = await import('node:path');
    const src = fs.readFileSync(
        path.resolve(new URL('.', import.meta.url).pathname, '../code/projectContext.ts'),
        'utf8',
    );
    // The hint now advertises the test runners as a way to verify.
    assert.match(src, /npx tsx <file>\.test\.ts/, 'hint advertises npx tsx <file>.test.ts');
    assert.match(src, /npx vitest/, 'hint advertises npx vitest');
    assert.match(src, /npx jest/, 'hint advertises npx jest');
    assert.match(src, /npx mocha/, 'hint advertises npx mocha');
    // The old contradictory warning is gone — the hint no longer tells sub-agents
    // the test runners are denied.
    assert.doesNotMatch(
        src,
        /Do NOT try npx vitest, npx tsx, npx jest/,
        'old "Do NOT try npx vitest, npx tsx, npx jest" warning removed',
    );
    // The hint's denied-npx bullet no longer lists the test runners among the
    // refused tools — it lists only the genuinely-denied generic npx tools.
    assert.doesNotMatch(
        src,
        /npx <anything else> \(npx vitest, npx jest, npx tsx/,
        'test runners removed from the denied-npx bullet',
    );
    // And the hint still correctly denies the generic npx build tools.
    assert.match(src, /npx vite/, 'hint still flags npx vite as denied');
    assert.match(src, /npx esbuild/, 'hint still flags npx esbuild as denied');
}


console.log(`\nsubagentTsxAllowlist: all ${passed} assertions passed`);