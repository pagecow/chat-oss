// scripts/testRequirements.mjs — per-test-file node-API requirements, consumed
// by scripts/run-tests.mjs.
//
// WHY THIS EXISTS. A few tests legitimately exercise node APIs that only exist
// on a recent node. The ESM loader-stitching tests import
// `{ register } from 'node:module'` — an API that landed in node 20.6.0 — so
// under an older node they fail to even LOAD, before a single assertion runs:
//
//   SyntaxError: The requested module 'node:module' does not provide an
//   export named 'register'
//   (reproduced under this machine's /usr/local/bin/node v18.17.0, which
//   external harnesses resolve instead of the nvm dev node)
//
// Those tests must NOT be rewritten: on the supported dev node (>= 20.6) they
// exercise real ESM loader stitching and pass. The skip is therefore purely
// runner-level — the runner declares each file's requirement here and, when
// the running node lacks it, prints a loud per-file SKIP reason and keeps exit
// code 0 as long as the only exclusions are declared skips (a real failure
// still exits 1). On a node >= 20.6 nothing is skipped.
//
// This module is intentionally side-effect-free so the decision can be
// unit-tested on BOTH branches without executing a single test file — see
// runTestsSkipDecision.test.mjs at the project root.

import { createRequire } from 'node:module';

const nodeRequire = createRequire(import.meta.url);

/** Probe the RUNNING node: does it provide `module.register()` (node >= 20.6.0)?
 *  Any surprise (ancient node without the export, exotic runtime) counts as
 *  "lacking" — the runner then skips the registered files, never hangs. */
export const hasModuleRegister = () => {
    try {
        const mod = nodeRequire('node:module');
        return typeof mod.register === 'function';
    } catch {
        return false;
    }
};

/** The skip reason printed for a registered file on a register-less node
 *  (the runner appends "; runner is <version>" when formatting the line). */
export const REGISTER_REASON = 'needs node:module register (node >= 20.6)';

/** Test files that cannot even load under node < 20.6.0 because they import
 *  `{ register } from 'node:module'`. Paths are repo-relative with forward
 *  slashes — the exact form run-tests.mjs discovery produces. Keep in sync
 *  with the actual imports: runTestsSkipDecision.test.mjs fails if an entry
 *  stops importing register, or if a new src test starts importing it without
 *  being listed here. */
export const REGISTER_FILES = [
    'src/code/commitFooterHint.test.ts',
    'src/code/debugTriagePrompt.test.ts',
    'src/code/mcpReadOnlyPrompt.test.ts',
    'src/code/prReviewPrompt.test.ts',
    'src/docs/docsTruth.test.ts',
    'src/lib/appBridgeStitches.test.ts',
    'src/lib/platformApi.test.ts',
];

/** Skip reason for `file`, or null when the file should run. `hasRegister`
 *  defaults to probing the running node; tests pass both values explicitly. */
export const skipReasonFor = (file, hasRegister = hasModuleRegister()) =>
    !hasRegister && REGISTER_FILES.includes(file) ? REGISTER_REASON : null;