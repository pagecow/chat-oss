// Run: npx tsx src/lib/toolFold.test.ts

import { foldReadResults, supersedesRead, type FoldableRead } from './toolFold';
import type { ChatTurn } from './ollama';

let failures = 0;
const assert = (condition: boolean, message: string) => {
    if (condition) console.log(`  ✓ ${message}`);
    else {
        failures += 1;
        console.error(`  ✗ ${message}`);
    }
};

console.log('supersedesRead — when a fresh read may fold an older copy');
{
    const full: FoldableRead = { toolMessageIndex: 0, path: 'a.ts', hash: 'h' };
    const range: FoldableRead = { toolMessageIndex: 0, path: 'a.ts', startLine: 10, endLine: 50, hash: 'h' };

    assert(supersedesRead(range, undefined, undefined), 'full-file read supersedes an older range read');
    assert(supersedesRead(full, undefined, undefined), 'full-file read supersedes an older full read');
    assert(supersedesRead(range, 10, 50), 'identical range supersedes');
    assert(supersedesRead(range, 1, 100), 'containing range supersedes');
    assert(!supersedesRead(range, 20, 40), 'narrower range does NOT supersede');
    assert(!supersedesRead(range, 1, 30), 'partially overlapping range does NOT supersede');
    assert(!supersedesRead(full, 1, 99999), 'range read does NOT supersede an older full read');
    assert(!supersedesRead(range, 10, undefined), 'one-sided range does NOT supersede');
    assert(!supersedesRead(range, undefined, 50), 'one-sided range does NOT supersede (end only)');
}

console.log('foldReadResults — marker replacement');
{
    const messages: ChatTurn[] = [
        { role: 'user', content: 'go' },
        { role: 'tool', content: 'L1: old content of a.ts', tool_name: 'read_file' },
        { role: 'tool', content: 'L1: content of b.ts', tool_name: 'read_file' },
        { role: 'tool', content: 'L1: fresh content of a.ts', tool_name: 'read_file' },
    ];
    const folded = foldReadResults(messages, [
        { toolMessageIndex: 1, path: 'a.ts', startLine: 1, endLine: 74, hash: 'abc' },
    ]);
    assert(folded[1].content.startsWith('[cached read: a.ts lines 1–74'), 'superseded copy folds to a marker');
    assert(folded[2].content === 'L1: content of b.ts', 'other files are untouched');
    assert(folded[3].content === 'L1: fresh content of a.ts', 'the fresh copy stays intact');
    assert(messages[1].content.startsWith('L1: old'), 'input array is not mutated');

    const refolded = foldReadResults(folded, [
        { toolMessageIndex: 1, path: 'a.ts', hash: 'abc' },
    ]);
    assert(refolded[1].content === folded[1].content, 'an already-folded marker is not double-folded');
}

// The 2026-07-15 regression: the engine folded each read after ONE inference
// round on the theory the model had "seen" it. Models are stateless per
// request — the model read half A, then while it read half B the engine folded
// A, so it could never hold both halves at once and ping-ponged forever
// (`read 1-74` → `read 74-147` → `read 1-73` → …). The rule that prevents it:
// a read folds only when SUPERSEDED by a covering read of the same path.
console.log('regression — two half-file reads must be able to coexist');
{
    const halfA: FoldableRead = { toolMessageIndex: 1, path: 'page.tsx', startLine: 1, endLine: 74, hash: 'a' };
    assert(!supersedesRead(halfA, 74, 147), 'reading the second half does NOT fold the first half');
    assert(supersedesRead(halfA, undefined, undefined), 'a later full-file read folds both halves');
}

if (failures > 0) {
    console.error(`\n${failures} assertion(s) failed`);
    process.exit(1);
}
console.log('\nAll toolFold tests passed');
