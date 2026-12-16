// Pins the test-file matcher the Orchestrate settle path uses to surface test
// evidence (src/code/turn/testEvidence.ts).
//
// Run: npx tsx src/code/turn/testEvidence.test.ts

import assert from 'node:assert/strict';
import { looksLikeTestFile } from './testEvidence';

console.log('looksLikeTestFile — matches the common test-file conventions');
{
    for (const path of [
        'src/code/turn/subagentDirective.test.ts',
        'src/lib/verifyQueue.test.ts',
        'tests/parser.spec.ts',
        'src/__tests__/foo.ts',
        'test/helpers.ts',
        'spec/support.ts',
    ]) {
        assert(looksLikeTestFile(path), `test file detected: ${path}`);
    }
}

console.log('looksLikeTestFile — does not match ordinary source files');
{
    for (const path of [
        'src/code/useChat.ts',
        'src/lib/verifyQueue.ts',
        'docs/architecture.md',
        'package.json',
        'src/components/TestButton.tsx', // "Test" in a component name is not a test file
        'src/testsuite/runner.ts', // a folder named testsuite is not a test folder
    ]) {
        assert(!looksLikeTestFile(path), `not a test file: ${path}`);
    }
}

console.log('looksLikeTestFile — handles Windows-style separators');
{
    assert(looksLikeTestFile('src\\code\\turn\\foo.test.ts'), 'backslash test file detected');
    assert(looksLikeTestFile('src\\__tests__\\foo.ts'), 'backslash __tests__ folder detected');
}

console.log('testEvidence.test.ts — all assertions passed');
