// Run: npx tsx src/code/codeSidebarPagination.test.ts
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const sidebar = readFileSync(join(process.cwd(), 'src/code/CodeSidebar.tsx'), 'utf8');
let passed = 0;
const ok = (name: string, value: boolean) => {
    assert.ok(value, name);
    passed += 1;
};

ok('project and no-project lists still start with two conversations', /const INITIAL_BATCH = 2;/.test(sidebar) && /key === 'pinned' \? PINNED_INITIAL_BATCH : INITIAL_BATCH/.test(sidebar));
ok('the Pinned section starts with seven', /const PINNED_INITIAL_BATCH = 7;/.test(sidebar));
ok('the cap uses each list’s own initial batch', /const initial = initialBatchFor\(key\);/.test(sidebar) && /visibleCounts\[key\] \?\? initial/.test(sidebar));
ok('Show more reveals the next batch from the list’s own cap', /\(prev\[key\] \?\? initialBatchFor\(key\)\) \+ BATCH_SIZE/.test(sidebar));
ok('Show less returns to the list’s own cap', /setVisibleCounts\(\(prev\) => \(\{ \.\.\.prev, \[key\]: initialBatchFor\(key\) \}\)\)/.test(sidebar));
ok('the Pinned footer receives the seven-item threshold', /initial=\{PINNED_INITIAL_BATCH\}/.test(sidebar));
ok('project and no-project footers receive the two-item threshold', (sidebar.match(/initial=\{INITIAL_BATCH\}/g) ?? []).length === 2);

console.log(`codeSidebarPagination: ${passed} checks passed`);