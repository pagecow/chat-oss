// Tests for the Worktrees page's row logic (src/code/worktreeRows.ts).
//
// Run: npx tsx src/code/worktreeRows.test.ts
//
// What matters here: "outside ChatOSS" is decided by the SAME function the janitor uses for what it may touch,
// a detached worktree is no longer invisible, other tools' folders sort last, and a size is never invented
// (an unmeasured folder shows nothing; a cut-short walk shows a lower bound).

import assert from 'node:assert/strict';
import { ownedWorktreesRoot } from './worktreeJanitor';
import {
    classifyWorktree,
    describeCleanupResult,
    describeNothingToClean,
    describeScratchRun,
    foreignToolOf,
    formatAgo,
    formatSize,
    formatTotal,
    groupRows,
    mainPathOf,
    sortRows,
    sumSizes,
    type RowKind,
    type SizeMap,
} from './worktreeRows';

const MAIN = '/Users/me/code/app';
const wt = (path: string, branch: string | null = null, isMain = false) => ({ path, branch, isMain });

console.log('ownedWorktreesRoot');
{
    assert.equal(ownedWorktreesRoot('/Users/me/code/app'), '/Users/me/code/app/.chatoss/worktrees');
    assert.equal(ownedWorktreesRoot('/Users/me/code/app/'), '/Users/me/code/app/.chatoss/worktrees', 'a trailing slash is not doubled');
    assert.equal(ownedWorktreesRoot('C:\\Work\\App'), 'C:/Work/App/.chatoss/worktrees', 'Windows separators are normalised');
}

console.log('classifyWorktree');
{
    const kind = (path: string, branch: string | null = null, main: string | null = MAIN) => classifyWorktree(wt(path, branch), main).kind;
    assert.equal(kind(`${MAIN}/.chatoss/worktrees/chatoss-app-1a2b`, 'chatoss/app-1a2b'), 'branch', 'a chat worktree on a branch');
    assert.equal(kind(`${MAIN}/.chatoss/worktrees/pr-812-review`), 'review', 'a detached PR review checkout');
    assert.equal(kind(`${MAIN}/.chatoss/worktrees/pr-812-review-convo-1`), 'review', 'a parallel reviewer checkout is classified for cleanup');
    assert.equal(classifyWorktree(wt(`${MAIN}/.chatoss/worktrees/pr-812-review`), MAIN).prNumber, 812);
    assert.equal(kind(`${MAIN}/.chatoss/worktrees/scratch-experiment`), 'detached', 'owned but detached, not a review');
    assert.equal(kind(`${MAIN}/.claude/worktrees/agent-ab12`, 'claude/agent-ab12'), 'foreign', "another tool's folder, even with a branch");
    assert.equal(kind(`${MAIN}/.claude/worktrees/agent-ab12`), 'foreign', "another tool's detached folder is no longer invisible");
    assert.equal(kind('/Users/me/.cursor/worktrees/app/abc'), 'foreign');
    assert.equal(kind(`${MAIN}-sibling`, 'x'), 'foreign', 'a sibling folder is not "inside"');
    assert.equal(kind(`${MAIN}/.chatoss/worktrees`), 'foreign', 'the owned folder itself is not a worktree of ours');
    assert.equal(
        kind('/elsewhere/.chatoss/worktrees/pr-5-review'),
        'foreign',
        'a folder merely NAMED like a review checkout, under some other repo, is not ours',
    );
    assert.equal(kind(`${MAIN}/.chatoss/worktrees/chatoss-app-1a2b`, 'chatoss/app-1a2b', null), 'foreign', 'with no main checkout known, nothing is claimed as ChatOSS');
    // Windows spellings: git reports forward slashes, a stored path may be backslashed, drive case may differ.
    assert.equal(kind('C:/Work/App/.chatoss/worktrees/pr-7-review', null, 'c:\\work\\app'), 'review');
    assert.equal(kind('C:\\Work\\App\\.chatoss\\worktrees\\chatoss-x', 'chatoss/x', 'C:/Work/App'), 'branch');
    assert.equal(kind('C:\\Users\\me\\.claude\\worktrees\\agent-1', null, 'C:/Work/App'), 'foreign');
    // a traversal segment is never "inside"
    assert.equal(kind(`${MAIN}/.chatoss/worktrees/../../elsewhere`, null), 'foreign');
}

console.log('foreignToolOf');
{
    assert.equal(foreignToolOf('/repo/.claude/worktrees/agent-1'), 'Claude Code');
    assert.equal(foreignToolOf('/Users/me/.cursor/worktrees/app/abc'), 'Cursor');
    assert.equal(foreignToolOf('/Users/me/.codex/worktrees/1a2b/app'), 'Codex');
    assert.equal(foreignToolOf('C:\\Users\\me\\.cursor\\worktrees\\app\\abc'), 'Cursor', 'Windows separators');
    assert.equal(foreignToolOf('/some/other/place'), null);
    assert.equal(foreignToolOf('/repo/.claude/worktreesX/a'), null, 'the marker is a whole folder name');
}

console.log('mainPathOf');
{
    assert.equal(mainPathOf([wt('/a/.chatoss/worktrees/x', 'x'), wt('/a', 'main', true)]), '/a');
    assert.equal(mainPathOf([wt('/a/.chatoss/worktrees/x', 'x')]), null);
    assert.equal(mainPathOf([]), null);
}

console.log('sortRows / groupRows');
{
    const row = (kind: RowKind, label: string, dirty = false) => ({ kind, label, dirty });
    const rows = [
        row('foreign', 'agent-1'),
        row('review', 'pr-12-review'),
        row('branch', 'chatoss/b'),
        row('review', 'pr-9-review'),
        row('branch', 'chatoss/a', true),
        row('detached', 'odd'),
        row('branch', 'chatoss/c'),
    ];
    assert.deepEqual(
        sortRows(rows).map((r) => r.label),
        ['chatoss/a', 'chatoss/b', 'chatoss/c', 'pr-9-review', 'pr-12-review', 'odd', 'agent-1'],
        'own branches first (dirty on top), then review (numeric order), detached, and other tools last',
    );
    assert.deepEqual(rows.map((r) => r.label)[0], 'agent-1', 'sorting does not mutate its input');
    const groups = groupRows(rows);
    assert.deepEqual(groups.map((g) => g.kind), ['branch', 'review', 'detached', 'foreign']);
    assert.deepEqual(groups.map((g) => g.rows.length), [3, 2, 1, 1]);
    assert.ok(groups.find((g) => g.kind === 'foreign')?.hint.includes('never removes'), 'the foreign heading promises no automatic removal');
    assert.deepEqual(groupRows([row('review', 'pr-1-review')]).map((g) => g.kind), ['review'], 'empty groups are dropped');
    assert.deepEqual(groupRows([]), []);
}

console.log('sizes');
{
    assert.equal(formatSize(undefined), null, 'not measured yet → nothing, not "0 B"');
    assert.equal(formatSize({ bytes: null, truncated: false }), null, 'unreadable → nothing');
    assert.equal(formatSize({ bytes: 1536, truncated: false }), '1.5 KB');
    assert.equal(formatSize({ bytes: 3 * 1024 ** 3, truncated: true }), '≥ 3.0 GB', 'a cut-short walk is a lower bound');
    assert.equal(formatSize({ bytes: 0, truncated: false }), '0 B', 'a measured empty folder IS zero');

    const sizes: SizeMap = {
        '/a/one': { bytes: 1024 ** 3, truncated: false },
        '/a/two': { bytes: 2 * 1024 ** 3, truncated: false },
        '/a/gone': { bytes: null, truncated: false },
        '/a/huge': { bytes: 5 * 1024 ** 3, truncated: true },
    };
    const all = sumSizes(['/a/one', '/a/two'], sizes);
    assert.deepEqual(all, { bytes: 3 * 1024 ** 3, partial: false, measured: 2, count: 2 });
    assert.equal(formatTotal(all), '3.0 GB');
    const pending = sumSizes(['/a/one', '/a/not-yet'], sizes);
    assert.equal(pending.partial, true, 'an unmeasured folder makes the total a lower bound');
    assert.equal(formatTotal(pending), '≥ 1.0 GB');
    assert.equal(formatTotal(sumSizes(['/a/not-yet'], sizes)), null, 'nothing measured → no number at all');
    const cut = sumSizes(['/a/huge'], sizes);
    assert.equal(cut.partial, true);
    assert.equal(formatTotal(cut), '≥ 5.0 GB');
    const unreadable = sumSizes(['/a/gone', '/a/one'], sizes);
    assert.equal(unreadable.measured, 2);
    assert.equal(unreadable.partial, false, 'an unreadable folder adds nothing and is not "pending"');
    assert.equal(formatTotal(sumSizes([], sizes)), '0 B', 'no folders → zero, not "measuring"');
    // Windows spellings of one folder are one folder: keys are pathKey-normalised by the caller's map.
    const win = sumSizes(['C:\\Work\\One'], { 'c:/work/one': { bytes: 10, truncated: false } });
    assert.equal(win.bytes, 10, 'the size map is looked up by pathKey, not by raw string');
}

console.log('describeNothingToClean / describeCleanupResult');
{
    const kept = (n: number) => Array.from({ length: n }, (_, i) => ({ path: `/p/${i}`, name: `w${i}`, branch: null, reason: 'used today' }));
    const foreign = (n: number) => Array.from({ length: n }, (_, i) => ({ path: `/q/${i}`, name: `f${i}`, branch: null }));
    assert.equal(describeNothingToClean({ kept: [], foreign: [], uninspected: 0 }), 'Nothing to clean up.');
    assert.equal(
        describeNothingToClean({ kept: kept(1), foreign: [], uninspected: 0 }),
        'Nothing to clean up: 1 ChatOSS worktree is still in use, recent, uncommitted or not merged yet.',
    );
    assert.equal(
        describeNothingToClean({ kept: kept(3), foreign: foreign(2), uninspected: 1 }),
        'Nothing to clean up: 3 ChatOSS worktrees are still in use, recent, uncommitted or not merged yet; the 2 outside ChatOSS are never touched; 1 older worktree was not checked — run it again.',
    );
    // A leftover branch that holds the only copy of some commits is named, so "nothing" is never a mystery.
    assert.equal(
        describeNothingToClean({ kept: [], foreign: [], uninspected: 0, keptBranches: [{ branch: 'chatoss/a', reason: 'holds commits that are on no other branch' }] }),
        'Nothing to clean up: 1 leftover branch holds commits that exist nowhere else, so it stays.',
    );
    assert.equal(
        describeNothingToClean({ kept: kept(1), foreign: [], uninspected: 0, keptBranches: [{ branch: 'a', reason: 'r' }, { branch: 'b', reason: 'r' }] }),
        'Nothing to clean up: 1 ChatOSS worktree is still in use, recent, uncommitted or not merged yet; 2 leftover branches hold commits that exist nowhere else, so they stay.',
    );

    const removal = (path: string) => ({ path, name: path.split('/').pop() ?? path, branch: null, kind: 'review' as const, force: false, deleteBranch: null, branchTip: null, headSha: null, clearChatIds: [], reason: 'r' });
    const plan = { removals: [removal('/p/.chatoss/worktrees/pr-1-review'), removal('/p/.chatoss/worktrees/pr-2-review')], uninspected: 0 };
    const removed = (path: string, bytes: number | null) => ({ path, name: 'x', branch: null, kind: 'review' as const, reason: 'r', bytes });
    assert.equal(
        describeCleanupResult({ removed: [removed('/p/.chatoss/worktrees/pr-1-review', 2 * 1024 ** 3), removed('/p/.chatoss/worktrees/pr-2-review', null)], deletedBranches: [{ branch: 'b', sha: null, reason: 'r' }], kept: [], errors: [] }, plan),
        'Cleanup finished: removed 2 worktrees (2.0 GB), deleted 1 leftover branch.',
    );
    // git refused one planned removal: it is named as refused, with git's reason — never silently "done".
    const refused = describeCleanupResult(
        {
            removed: [removed('/p/.chatoss/worktrees/pr-1-review', 1024)],
            deletedBranches: [],
            kept: [{ path: '/p/.chatoss/worktrees/pr-2-review', name: 'pr-2-review', branch: null, reason: 'git would not remove it (locked)' }, ...kept(4)],
            errors: ['could not delete branch x: busy'],
        },
        { ...plan, uninspected: 5 },
    );
    assert.equal(
        refused,
        'Cleanup finished: removed 1 worktree (1.0 KB). 1 could not be removed and was left alone (git would not remove it (locked)). 1 problem: could not delete branch x: busy. 5 older worktrees were not checked — run Clean up again to continue.',
        'entries that were only ever "kept" (never planned for removal) are not counted as refusals',
    );
    // Windows spellings of the same folder still count as the planned one.
    assert.match(
        describeCleanupResult(
            { removed: [], deletedBranches: [], kept: [{ path: 'C:\\p\\.chatoss\\worktrees\\pr-1-review', name: 'a', branch: null, reason: 'changed while cleaning up — left alone' }], errors: [] },
            { removals: [removal('c:/p/.chatoss/worktrees/pr-1-review')], uninspected: 0 },
        ),
        /1 could not be removed/,
    );
}

console.log('describeScratchRun');
{
    assert.equal(describeScratchRun({ removedCount: 0, removedBytes: 0 }), 'nothing had expired');
    assert.equal(describeScratchRun({ removedCount: 1, removedBytes: 2048 }), 'removed 1 expired entry (2.0 KB)');
    assert.equal(describeScratchRun({ removedCount: 40, removedBytes: 3 * 1024 ** 3 }), 'removed 40 expired entries (3.0 GB)');
    assert.equal(describeScratchRun({ removedCount: 2, removedBytes: 0 }), 'removed 2 expired entries', 'no size claimed when none is known');
}

console.log('formatAgo');
{
    const now = 1_000_000_000_000;
    assert.equal(formatAgo(now - 5_000, now), 'just now');
    assert.equal(formatAgo(now + 5_000, now), 'just now', 'a clock that went backwards does not print a negative age');
    assert.equal(formatAgo(now - 60_000, now), '1 minute ago');
    assert.equal(formatAgo(now - 5 * 60_000, now), '5 minutes ago');
    assert.equal(formatAgo(now - 3_600_000, now), '1 hour ago');
    assert.equal(formatAgo(now - 3 * 3_600_000 - 59_000, now), '3 hours ago');
    assert.equal(formatAgo(now - 86_400_000, now), '1 day ago');
    assert.equal(formatAgo(now - 9 * 86_400_000, now), '9 days ago');
}

console.log('\nAll worktreeRows tests passed.');
