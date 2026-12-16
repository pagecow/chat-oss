// Run: npx tsx src/code/sourceControlModel.test.ts
import assert from 'node:assert/strict';
import type { GitStatusEntry } from '../lib/desktop';
import { commitDisplayRefs, groupSourceControl, hasStagedChanges, sourceControlLetter, sourceControlTotal, workingTreeChanges } from './sourceControlModel';

const entry = (
    path: string,
    index = ' ',
    worktree = ' ',
    flags: { conflicted?: boolean; untracked?: boolean } = {},
): GitStatusEntry => ({
    path,
    index,
    worktree,
    conflicted: flags.conflicted ?? false,
    untracked: flags.untracked ?? false,
    originalPath: null,
});

const entries = [
    entry('src/staged.ts', 'M'),
    entry('src/unstaged.ts', ' ', 'M'),
    entry('src/both.ts', 'M', 'M'),
    entry('src/new-staged.ts', 'A'),
    entry('src/conflict.ts', 'U', 'U', { conflicted: true }),
    entry('notes/new.md', '?', '?', { untracked: true }),
];

const groups = groupSourceControl(entries);
assert.deepEqual(groups.staged.map((item) => item.path), ['src/both.ts', 'src/new-staged.ts', 'src/staged.ts']);
assert.deepEqual(groups.changes.map((item) => item.path), ['src/both.ts', 'src/unstaged.ts']);
assert.deepEqual(groups.untracked.map((item) => item.path), ['notes/new.md']);
assert.deepEqual(groups.conflicts.map((item) => item.path), ['src/conflict.ts']);
assert.equal(sourceControlTotal(groups), 6);
assert.equal(hasStagedChanges(groups), true);
assert.equal(sourceControlLetter(groups.conflicts[0], 'conflicts'), 'U');
assert.equal(sourceControlLetter(groups.untracked[0], 'untracked'), 'U');
assert.deepEqual(workingTreeChanges(groups).map((item) => item.path), ['notes/new.md', 'src/both.ts', 'src/unstaged.ts']);
assert.deepEqual(commitDisplayRefs(['HEAD -> main', 'main', 'origin/main']), ['main', 'origin/main']);
assert.equal(sourceControlLetter(groups.staged[0], 'staged'), groups.staged[0].index);
assert.equal(sourceControlLetter(groups.changes[0], 'changes'), groups.changes[0].worktree);
assert.equal(hasStagedChanges(groupSourceControl([entry('a.ts', ' ', 'M')])), false);

console.log('sourceControlModel: 12 checks passed');