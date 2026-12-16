import assert from 'node:assert/strict';
import type { ProjectSearchMatch } from '../lib/desktop';
import { canReplaceAll, groupProjectSearchMatches, projectReplaceTargets, replaceResultSummary } from './projectSearchModel';

const match = (path: string, revision: string, lineNumber: number, column: number): ProjectSearchMatch => ({
    path,
    revision,
    lineNumber,
    column,
    endColumn: column + 3,
    line: 'const cat = true;',
    matchedText: 'cat',
});

let passed = 0;
const check = (name: string, run: () => void) => {
    run();
    passed += 1;
    console.log(`✓ ${name}`);
};

check('matches group by file in deterministic path order', () => {
    const groups = groupProjectSearchMatches([
        match('/repo/z.ts', 'z1', 3, 2),
        match('/repo/a.ts', 'a1', 1, 1),
        match('/repo/z.ts', 'z1', 2, 4),
    ]);
    assert.deepEqual(groups.map((group) => group.path), ['/repo/a.ts', '/repo/z.ts']);
    assert.equal(groups[1].matches.length, 2);
});

check('replace targets contain one current revision per file', () => {
    assert.deepEqual(projectReplaceTargets([
        match('/repo/a.ts', 'a1', 1, 1),
        match('/repo/a.ts', 'a1', 3, 1),
        match('/repo/b.ts', 'b1', 1, 1),
    ]), [{ path: '/repo/a.ts', revision: 'a1' }, { path: '/repo/b.ts', revision: 'b1' }]);
});

check('mixed revisions from stale combined results fail closed', () => {
    assert.throws(() => projectReplaceTargets([
        match('/repo/a.ts', 'old', 1, 1),
        match('/repo/a.ts', 'new', 3, 1),
    ]), /different file revisions/);
});

check('Replace All requires a complete non-empty result set', () => {
    assert.equal(canReplaceAll([], false), false);
    assert.equal(canReplaceAll([match('/repo/a.ts', 'a1', 1, 1)], true), false);
    assert.equal(canReplaceAll([match('/repo/a.ts', 'a1', 1, 1)], false), true);
});

check('replace summaries include conflicts and singular grammar', () => {
    assert.equal(replaceResultSummary(1, 1, 0), 'Replaced 1 occurrence in 1 file.');
    assert.equal(replaceResultSummary(3, 2, 1), 'Replaced 3 occurrences in 2 files. Skipped 1 file; search again to review them.');
});

console.log(`\nprojectSearchModel: ${passed} checks passed`);
