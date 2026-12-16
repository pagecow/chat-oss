// Run: npx tsx src/code/quickOpenModel.test.ts
import assert from 'node:assert/strict';
import { makeTab } from './ideModel';
import { quickOpenEntryFor, rankQuickOpen, shouldIndexDirectory } from './quickOpenModel';

let passed = 0;
const ok = (name: string, condition: boolean) => {
    assert.ok(condition, name);
    passed += 1;
    console.log(`  ✓ ${name}`);
};
const file = (relative: string) => quickOpenEntryFor('/repo', `/repo/${relative}`);

{
    const entries = [file('src/code/CodeSection.tsx'), file('src/code/useCodeSession.ts'), file('README.md')];
    const exact = rankQuickOpen(entries, 'readme.md');
    ok('an exact filename wins', exact[0]?.path === '/repo/README.md');
    const prefix = rankQuickOpen(entries, 'codesection');
    ok('filename prefixes beat path substrings', prefix[0]?.path === '/repo/src/code/CodeSection.tsx');
    const fuzzy = rankQuickOpen(entries, 'csec');
    ok('a filename subsequence finds a familiar abbreviation', fuzzy[0]?.path === '/repo/src/code/CodeSection.tsx');
    ok('a non-match disappears', rankQuickOpen(entries, 'definitely-not-here').length === 0);
}
{
    const open = [makeTab('/repo/z-last.ts', 'z'), makeTab('/repo/a-first.ts', 'a')];
    const entries = [file('a-first.ts'), file('middle.ts'), file('z-last.ts')];
    const initial = rankQuickOpen(entries, '', open);
    ok('the empty query preserves open-tab order before the folder index', initial[0]?.path === open[0].path && initial[1]?.path === open[1].path);
    ok('open tabs and index entries are deduplicated', initial.filter((entry) => entry.path === open[0].path).length === 1);
    ok('results are bounded', rankQuickOpen(entries, '', open, 2).length === 2);
}
{
    ok('vendor/build directories are excluded', !shouldIndexDirectory('node_modules') && !shouldIndexDirectory('target') && !shouldIndexDirectory('DerivedData'));
    ok('ordinary source directories are indexed', shouldIndexDirectory('src') && shouldIndexDirectory('docs'));
    const outside = quickOpenEntryFor('/repo', '/other/file.ts');
    ok('an outside path never pretends to be under the working root', outside.relative === '/other/file.ts');
    const windows = quickOpenEntryFor('C:\\repo', 'C:\\repo\\src\\ui\\Button.tsx');
    ok('Windows paths produce the same relative breadcrumb and filename', windows.relative === 'src/ui/Button.tsx' && windows.name === 'Button.tsx');
}

console.log(`\nquickOpenModel: ${passed} checks passed`);
