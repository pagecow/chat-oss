// Run: npx tsx src/code/agentNotes.test.ts
import assert from 'node:assert/strict';
import { agentChangeNarrative, agentChangeSummary, agentEditStats, condenseRequestForNotes, importCandidates, localImportSpecifiers, resolveRelativeImport } from './agentNotesModel';

let passed = 0;
const ok = (name: string, value: boolean) => {
    assert.ok(value, name);
    passed += 1;
};

ok('empty ranges still explains the edit', agentChangeSummary([]) === 'The agent edited this file.');
const ranges = [
    { kind: 'added' as const, startLine: 4, endLine: 6 },
    { kind: 'modified' as const, startLine: 10, endLine: 10, deletedLines: 2 },
    { kind: 'deleted' as const, startLine: 12, endLine: 12, deletedLines: 2 },
];
ok(
    'many ranges collapse into a concise plain-language summary',
    agentChangeSummary(ranges) === 'Updated 3 sections in the latest agent pass.',
);
ok('one range uses singular wording', agentChangeSummary(ranges.slice(0, 1)) === 'Updated one section in the latest agent pass.');
assert.deepEqual(agentEditStats(ranges), { added: 4, removed: 4 });
passed += 1;
assert.deepEqual(agentEditStats([{ kind: 'added', startLine: 1, endLine: 3 }]), { added: 3, removed: 0 });
passed += 1;

const before = [
    'export function formatName(name) {',
    '  return name.trim();',
    '}',
].join('\n');
const after = [
    'export function formatName(name) {',
    '  return name.trim().toUpperCase();',
    '}',
    'export function formatList(names) {',
    '  return names.join(", ");',
    '}',
].join('\n');
const narrative = agentChangeNarrative(
    [{ kind: 'modified', startLine: 2, endLine: 2 }],
    before,
    after,
    'Make names uppercase and add a list formatter for the new output.',
);
ok(
    'Agent notes name the changed functions instead of counting sections',
    narrative.summary === 'Updated `formatName`; added `formatList`.',
);
ok(
    'Agent notes state the why from the request that caused the edit',
    narrative.intent === 'Make names uppercase and add a list formatter for the new output.',
);
ok(
    'request condensation strips code fences and repeated whitespace',
    condenseRequestForNotes('  Fix   this ```code``` please.  ') === 'Fix this please.',
);
ok(
    'request condensation caps long prompts',
    (condenseRequestForNotes(`Fix ${'x'.repeat(200)}`, 40)?.length ?? 0) <= 40,
);

const specifiers = localImportSpecifiers(`
    import React from 'react';
    import { thing } from './thing';
    export { other } from "../shared/other";
    const lazy = import('./lazy');
    const fs = require('node:fs');
    const local = require('./local');
`);
assert.deepEqual(specifiers, ['./thing', '../shared/other', './lazy', './local']);
passed += 1;

ok('relative imports resolve without touching disk', resolveRelativeImport('/repo/src/ui/App.tsx', '../lib/util') === '/repo/src/lib/util');
ok('dot segments collapse', resolveRelativeImport('/repo/src/ui/App.tsx', './local/../x') === '/repo/src/ui/x');
ok('Windows drive paths stay intact', resolveRelativeImport('C:\\repo\\src\\App.tsx', './x') === 'C:/repo/src/x');
ok(
    'extensionless imports try source and index candidates',
    importCandidates('/repo/src/App.tsx', './util').includes('/repo/src/util.ts') &&
        importCandidates('/repo/src/App.tsx', './util').includes('/repo/src/util/index.tsx'),
);
ok(
    'an explicit extension is not duplicated',
    importCandidates('/repo/src/App.tsx', './util.ts').length === 1,
);

console.log(`agentNotes: ${passed} checks passed`);
