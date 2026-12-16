// Tests for the worktree janitor (src/code/worktreeJanitor.ts).
//
// Run: npx tsx src/code/worktreeJanitor.test.ts
//
// Two halves:
//   1. the POLICY as a pure table (`decide`) — every rule, in the order it is applied;
//   2. the real thing against REAL git in throwaway repos: a squash-merged branch (the case
//      `git merge-base --is-ancestor` could never see), a squash followed by more edits to the
//      same lines (only the patch-id layer sees that), a squash that exists only on origin, dirty
//      trees, a chat that still owns a worktree, review checkouts, a worktree another tool owns,
//      nesting, and a branch name built to inject shell.
// The fakes cannot prove the second half: whether `git status`, `merge-tree` and `patch-id` say
// what the janitor believes they say is a fact about git, not about our code.

import assert from 'node:assert/strict';
import { exec as execCallback, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
    AUTO_POLICY,
    JANITOR,
    MANUAL_POLICY,
    applyJanitorPlan,
    classifyStatus,
    contentInBase,
    decide,
    formatBytes,
    isDisposableUntracked,
    isOwnedWorktreePath,
    isSafeRef,
    minIdleMs,
    normalizePatch,
    ownedWorktreesRoot,
    planJanitor,
    runJanitor,
    summarizeCounts,
    summarizeReport,
    untrackedPaths,
    type Decision,
    type JanitorChat,
    type JanitorLiveState,
    type JanitorPorts,
    type JanitorReport,
    type JanitorWorktree,
    type WorktreeFacts,
} from './worktreeJanitor';
import type { ReviewLeases } from '../lib/reviewCheckouts';

const DAY = 86_400_000;
const NOW = 1_800_000_000_000;

// ═════════════════════════════════════════════════════════════════════════════
// 1. The policy, as a table
// ═════════════════════════════════════════════════════════════════════════════

const facts = (over: Partial<WorktreeFacts> = {}): WorktreeFacts => ({
    path: '/p/.chatoss/worktrees/chatoss-p-1',
    branch: 'chatoss/p-1',
    kind: 'owned',
    prNumber: null,
    lastUsedMs: NOW - 10 * DAY,
    claimedBy: [],
    claimedIdleOk: true,
    active: false,
    status: 'clean',
    untracked: [],
    inBase: 'yes',
    headElsewhere: 'unchecked',
    reviewRank: null,
    base: 'main',
    ...over,
});
const kept = (d: Decision, label: string, reason?: RegExp): void => {
    assert.equal(d.remove, false, `${label} — expected KEEP, got ${JSON.stringify(d)}`);
    if (reason && !d.remove) assert.match(d.reason, reason, `${label} — reason`);
};
const removed = (d: Decision, label: string): Extract<Decision, { remove: true }> => {
    assert.equal(d.remove, true, `${label} — expected REMOVE, got ${JSON.stringify(d)}`);
    return d as Extract<Decision, { remove: true }>;
};

console.log('classifyStatus');
{
    assert.equal(classifyStatus(''), 'clean');
    assert.equal(classifyStatus('\n'), 'clean');
    assert.equal(classifyStatus('?? build/\n?? notes.txt\n'), 'untracked-only', 'only untracked files');
    assert.equal(classifyStatus(' M src/a.ts\n'), 'tracked-changes', 'a modified tracked file');
    assert.equal(classifyStatus('A  new.ts\n?? junk\n'), 'tracked-changes', 'one tracked change among untracked files counts');
    assert.equal(classifyStatus('UU conflict.ts\n'), 'tracked-changes', 'a conflict');
    assert.equal(classifyStatus('?? a\r\n?? b\r\n'), 'untracked-only', 'CRLF (Windows git)');
}

console.log('decide — what is never touched');
{
    kept(decide(facts({ kind: 'foreign' }), NOW), 'a worktree another tool made', /not made by ChatOSS/);
    kept(decide(facts({ active: true }), NOW), 'the open chat\'s own worktree', /in use/);
    kept(decide(facts({ lastUsedMs: null }), NOW), 'no record of use', /no record/);
    kept(decide(facts({ lastUsedMs: NOW - 1 * DAY }), NOW), 'used yesterday (unclaimed needs 2 days)', /1 day ago/);
    kept(decide(facts({ status: 'unknown' }), NOW), 'unreadable status', /status/);
    kept(decide(facts({ status: 'unchecked' }), NOW), 'unchecked status is not "clean"', /status/);
    kept(decide(facts({ status: 'tracked-changes' }), NOW), 'edits to tracked files', /uncommitted/);
    kept(decide(facts({ inBase: 'no' }), NOW), 'work not in the base', /not in main/);
    kept(decide(facts({ inBase: 'unknown' }), NOW), 'could not compare', /could not compare/);
    kept(decide(facts({ inBase: 'unchecked' }), NOW), 'never compared', /could not compare/);
}

console.log('decide — an unclaimed worktree whose work is in the base');
{
    const d = removed(decide(facts(), NOW), 'merged, unclaimed, idle 10 days');
    assert.equal(d.force, false, 'a clean tree is removed WITHOUT --force');
    assert.equal(d.deleteBranch, true, 'a chatoss/ branch goes with it');
    assert.equal(d.clearChats, false);
    assert.equal(d.kind, 'chat');
    assert.equal(removed(decide(facts({ status: 'untracked-only', untracked: ['dist/'] }), NOW), 'untracked build output').force, true, 'untracked-only needs --force');
    assert.equal(removed(decide(facts({ branch: 'feature/login' }), NOW), 'a non-chatoss branch').deleteBranch, false, 'a branch ChatOSS did not name is never deleted');
    kept(decide(facts({ lastUsedMs: NOW - 2 * DAY + 1000 }), NOW), 'just under the 2-day line');
    removed(decide(facts({ lastUsedMs: NOW - 2 * DAY }), NOW), 'exactly 2 days');
}

console.log('decide — a worktree a chat still owns');
{
    const owned = { claimedBy: ['chat-1'] };
    kept(decide(facts({ ...owned, lastUsedMs: NOW - 6 * DAY }), NOW), 'owned and used 6 days ago (needs 7)');
    kept(decide(facts({ ...owned, claimedIdleOk: false }), NOW), 'owned by a chat that was active recently', /active recently/);
    const d = removed(decide(facts({ ...owned }), NOW), 'owned, merged, clean, idle 10 days');
    assert.equal(d.deleteBranch, false, 'the branch SURVIVES (Resume worktree needs it)');
    assert.equal(d.clearChats, true, 'and the chat is told its folder is gone');
    assert.equal(d.force, false);
    kept(decide(facts({ ...owned, status: 'untracked-only', untracked: ['src/new.ts'] }), NOW), 'owned with a new source file — the automatic sweep leaves it', /may be your work/);
    kept(decide(facts({ ...owned, status: 'untracked-only', untracked: ['src/new.ts'], lastUsedMs: NOW - 2 * DAY }), NOW, MANUAL_POLICY), 'and so does the manual button — a confirmed list is not a licence to delete someone\'s file', /may be your work/);
    const build = removed(decide(facts({ ...owned, status: 'untracked-only', untracked: ['node_modules/', 'dist/'] }), NOW), 'owned, only build output left');
    assert.equal(build.force, true, 'build output needs --force…');
    assert.equal(build.clearChats, true, '…and the chat still just loses its folder');
    assert.equal(removed(decide(facts({ ...owned, status: 'untracked-only', untracked: ['dist/'], lastUsedMs: NOW - 2 * DAY }), NOW, MANUAL_POLICY), 'manual').force, true, 'the manual button clears build output sooner');
    kept(decide(facts({ ...owned, inBase: 'no' }), NOW), 'owned but unmerged');
}

console.log('decide — untracked files are WORK unless they are plainly generated');
{
    // `git status` shows build output only when it is NOT gitignored; a new file is the usual reason for `??`.
    const dirty = (untracked: string[], over: Partial<WorktreeFacts> = {}): WorktreeFacts => facts({ status: 'untracked-only', untracked, ...over });
    kept(decide(dirty([]), NOW), 'untracked-only with no list at all — which files? nobody can say', /could not tell which files/);
    kept(decide(dirty(['src/new-feature.ts']), NOW), 'a new source file', /may be your work \(src\/new-feature\.ts\)/);
    kept(decide(dirty(['notes/']), NOW), 'a new folder of notes', /may be your work/);
    kept(decide(dirty(['dist/', 'src/new-feature.ts']), NOW), 'build output AND a source file: the source file decides', /may be your work \(src\/new-feature\.ts\)/);
    kept(decide(dirty(['a.ts', 'b.ts', 'c.ts', 'd.ts', 'e.ts']), NOW), 'many files: the reason names three and counts the rest', /\(a\.ts, b\.ts, c\.ts and 2 more\)/);
    kept(decide(dirty(['scripts/build/helper.ts']), NOW), 'a file in a tracked folder that is merely NAMED build', /may be your work/);
    const gone = removed(decide(dirty(['dist/', 'node_modules/', '.DS_Store', 'packages/app/target/']), NOW), 'only build output and OS litter');
    assert.equal(gone.force, true);
    assert.equal(gone.deleteBranch, true);
    removed(decide(dirty(['npm-debug.log', '.DS_Store', 'a.pyc']), NOW), 'tool litter');
    // What an earlier rule called "litter" can be someone's only copy of something.
    kept(decide(dirty(['tmp.swp']), NOW), 'a vim swap file holds unsaved edits', /may be your work/);
    kept(decide(dirty(['notes.log']), NOW), 'a .log can be an agent\'s notes', /may be your work/);
    kept(decide(dirty(['fix.rej']), NOW), 'the hunks a patch could not apply', /may be your work/);
    kept(decide(dirty(['.vscode/']), NOW), 'editor settings are a person\'s', /may be your work/);
    kept(decide(dirty(['build/']), NOW), 'build/ is ambiguous: scripts live there as often as output', /may be your work/);
    kept(decide(dirty(['build/release-tools/']), NOW), 'a new folder inside a TRACKED build/ — the parent\'s name proves nothing', /may be your work \(build\/release-tools\/\)/);
    kept(decide(dirty(['dist/assets/']), NOW), 'likewise inside a tracked dist/', /may be your work/);
    kept(decide(facts({ headSha: null, status: 'clean' }), NOW), 'the worktree\'s HEAD could not be read', /current commit/);
    // A review checkout is a read-only view of someone else's PR: nothing the user wrote lives there.
    const review = facts({ kind: 'review', branch: null, prNumber: 9, inBase: 'unchecked', headElsewhere: 'yes', reviewRank: 0, status: 'untracked-only', untracked: ['src/whatever.ts'] });
    assert.equal(removed(decide(review, NOW), 'a review checkout with a stray file').force, true, 'review checkouts are exempt');
}

console.log('untrackedPaths / isDisposableUntracked');
{
    assert.deepEqual(untrackedPaths(''), []);
    assert.deepEqual(untrackedPaths('?? build/\n?? notes.txt\n M src/a.ts\n'), ['build/', 'notes.txt'], 'only `??` lines, tracked edits ignored');
    assert.deepEqual(untrackedPaths('?? "with space.txt"\r\n?? dist/\r\n'), ['with space.txt', 'dist/'], 'quoted paths are unquoted, CRLF is tolerated');
    assert.deepEqual(untrackedPaths('!! ignored.log\n'), [], 'ignored entries are not untracked');
    for (const entry of ['dist/', 'node_modules/', 'target/', 'coverage/', '.next/', 'DerivedData/', 'packages/app/node_modules/', 'apps/web/dist/', '.venv/', '__pycache__/', '.gradle/', '.DS_Store', 'sub/.DS_Store', 'Thumbs.db', 'npm-debug.log', 'npm-debug.log.1', 'a.pyc', '._notes.txt']) {
        assert.equal(isDisposableUntracked(entry), true, `${entry} is disposable`);
    }
    for (const entry of ['src/', 'src/new.ts', 'docs/', 'notes.txt', 'README.md', '.env', '.env.local', 'config.json', 'scripts/build/helper.ts', 'dist.ts', 'build', 'dist', 'node_modules', 'out.txt', 'logs/', 'mylog', 'schema.sql', 'data.sqlite', '',
        // no longer "litter" / "build output": each can hold work
        'build/', 'out/', 'Pods/', 'ios/build/', '.vscode/', '.idea/', 'run.log', 'x.swp', 'file.orig', 'fix.rej', 'notes.txt~',
        // a NEW folder inside a tracked build folder is not itself build output
        'build/release-tools/', 'dist/assets/', 'node_modules/foo/index.js/', 'packages/app/target/generated-by-hand/']) {
        assert.equal(isDisposableUntracked(entry), false, `${entry} may be work`);
    }
    // A FILE is judged by its name alone; a folder by its OWN name (never a parent's).
    assert.equal(isDisposableUntracked('node_modules/x.js'), false, 'a file entry under a build folder is not judged by the folder (git lists whole untracked folders as one entry)');
    assert.equal(isDisposableUntracked('C:\\work\\dist\\'), true, 'a backslash-separated folder entry');
}

console.log('isSafeRef — what may be put in a command line');
{
    for (const ok of ['main', 'chatoss/proj-ab12', 'origin/main', 'release-1.2', 'a+b@c']) assert.equal(isSafeRef(ok), true, ok);
    for (const bad of ['', '-D', '--exec', 'a b', 'a;b', 'a$(x)', 'a`b`', 'a"b', "a'b", 'a/../b', 'a..b', 'a/', 'x.lock', 'a\nb', 'a|b', 'a&b', 'a>b']) assert.equal(isSafeRef(bad), false, JSON.stringify(bad));
}

console.log('normalizePatch — what may differ between two copies of one change, and what may not');
{
    const a = 'diff --git a/f b/f\nindex 111..222 100644\n--- a/f\n+++ b/f\n@@ -3,4 +3,4 @@ ctx\n-old\n+new\n';
    const b = 'diff --git a/f b/f\nindex aaa..bbb 100644\n--- a/f\n+++ b/f\n@@ -9,4 +9,4 @@ other ctx\n-old\n+new\n';
    assert.equal(normalizePatch(a), normalizePatch(b), 'blob ids and hunk positions are not part of the change');
    assert.notEqual(normalizePatch(a), normalizePatch(a.replace('+new', '+ new')), 'a single space on a changed line IS (git patch-id would not see it)');
    assert.notEqual(normalizePatch(a), normalizePatch(a.replace('+new', '+new\r')), 'and so is a carriage return');
    assert.notEqual(normalizePatch(a), normalizePatch(a.replace('-old', '-older')), 'any content difference');
    assert.notEqual(normalizePatch(a), normalizePatch(a + '+extra\n'), 'an extra line');
    assert.equal(normalizePatch('\n\n' + a + '\n\n'), normalizePatch(a), 'leading and trailing blank lines are not part of it');
}

console.log('decide — a detached worktree that is not a review checkout');
{
    const detached = { branch: null, inBase: 'unchecked' as const };
    kept(decide(facts({ ...detached, headElsewhere: 'yes', lastUsedMs: NOW - 10 * DAY }), NOW), 'detached and only 10 days idle (needs 14)');
    removed(decide(facts({ ...detached, headElsewhere: 'yes', lastUsedMs: NOW - 15 * DAY }), NOW), 'detached, idle 15 days, commit is elsewhere');
    kept(decide(facts({ ...detached, headElsewhere: 'no', lastUsedMs: NOW - 15 * DAY }), NOW), 'its commit is on no other ref', /not reachable/);
    kept(decide(facts({ ...detached, headElsewhere: 'unknown', lastUsedMs: NOW - 15 * DAY }), NOW), 'cannot tell', /not reachable/);
    kept(decide(facts({ ...detached, headElsewhere: 'yes', claimedBy: ['c'], lastUsedMs: NOW - 30 * DAY }), NOW), 'a chat has it open', /chat still has it/);
}

console.log('decide — review checkouts');
{
    const review = (over: Partial<WorktreeFacts> = {}): WorktreeFacts =>
        facts({ kind: 'review', branch: null, prNumber: 85, inBase: 'unchecked', headElsewhere: 'yes', reviewRank: 0, path: '/p/.chatoss/worktrees/pr-85-review', ...over });
    kept(decide(review({ lastUsedMs: NOW - 2 * DAY }), NOW), 'used 2 days ago, the most recent', /most recent review checkouts/);
    const d = removed(decide(review({ lastUsedMs: NOW - 3 * DAY }), NOW), 'idle 3 days');
    assert.equal(d.kind, 'review');
    assert.equal(d.force, false);
    assert.equal(d.deleteBranch, false, 'the stray pr-<n>-review branch is the planner\'s business, not the decision\'s');
    assert.equal(removed(decide(review({ lastUsedMs: NOW - 5 * DAY, status: 'untracked-only' }), NOW), 'build output in a review checkout').force, true, 'node_modules / build output do not keep it alive');
    kept(decide(review({ lastUsedMs: NOW - 5 * DAY, status: 'tracked-changes' }), NOW), 'edited tracked files');
    kept(decide(review({ lastUsedMs: NOW - 5 * DAY, headElsewhere: 'no' }), NOW), 'a commit made in the checkout that lives nowhere else', /not reachable/);
    kept(decide(review({ lastUsedMs: NOW - 5 * DAY, headElsewhere: 'unknown' }), NOW), 'cannot tell');
    // Beyond the 4 most recent, a day of idleness is enough.
    kept(decide(review({ reviewRank: 4, lastUsedMs: NOW - 12 * 3_600_000 }), NOW), 'a 5th checkout used 12 hours ago');
    removed(decide(review({ reviewRank: 4, lastUsedMs: NOW - 1 * DAY }), NOW), 'a 5th checkout idle a day');
    kept(decide(review({ reviewRank: 3, lastUsedMs: NOW - 1 * DAY }), NOW), 'the 4th most recent is still protected for 3 days');
    assert.equal(minIdleMs(review({ reviewRank: 4 })), AUTO_POLICY.reviewOverflowIdleMs);
    assert.equal(minIdleMs(review({ reviewRank: 0 })), AUTO_POLICY.reviewIdleMs);
    assert.equal(minIdleMs(facts()), AUTO_POLICY.unclaimedIdleMs);
    assert.equal(minIdleMs(facts({ claimedBy: ['c'] })), AUTO_POLICY.claimedIdleMs);
    assert.equal(minIdleMs(facts({ branch: null })), AUTO_POLICY.detachedIdleMs);
}

console.log('formatBytes / summarizeReport');
{
    assert.equal(formatBytes(0), '0 B');
    assert.equal(formatBytes(1536), '1.5 KB');
    assert.equal(formatBytes(5 * 1024 ** 3), '5.0 GB');
    assert.equal(formatBytes(150 * 1024 ** 2), '150 MB');
    assert.equal(formatBytes(-1), '—');
    const report = (over: Partial<JanitorReport>): JanitorReport => ({ root: '/p', at: NOW, removed: [], deletedBranches: [], kept: [], keptBranches: [], foreignCount: 0, clearedChatIds: [], errors: [], ...over });
    assert.equal(summarizeReport(report({})), 'nothing to clean up');
    // The same phrase describes a STORED run (the Worktrees page's "last cleanup" line).
    assert.equal(summarizeCounts(1, 0, 0), 'removed 1 worktree');
    assert.equal(summarizeCounts(3, 2 * 1024 ** 3, 0), 'removed 3 worktrees (2.0 GB)');
    assert.equal(summarizeCounts(0, 0, 2), 'deleted 2 leftover branches');
    assert.equal(summarizeCounts(0, 0, 0), 'nothing to clean up');
    assert.equal(
        summarizeReport(report({ removed: [{ path: '/a', name: 'a', branch: null, kind: 'review', reason: '', bytes: 2 * 1024 ** 3 }, { path: '/b', name: 'b', branch: null, kind: 'review', reason: '', bytes: null }], deletedBranches: [{ branch: 'x', sha: null, reason: '' }] })),
        'removed 2 worktrees (2.0 GB), deleted 1 leftover branch',
    );
}

console.log('ownedWorktreesRoot / isOwnedWorktreePath — the one boundary of what may be removed');
{
    assert.equal(ownedWorktreesRoot('/p'), '/p/.chatoss/worktrees');
    assert.equal(ownedWorktreesRoot('/p/'), '/p/.chatoss/worktrees', 'a trailing slash is not doubled');
    assert.equal(ownedWorktreesRoot('C:\\Work\\App'), 'C:/Work/App/.chatoss/worktrees', 'Windows separators are normalised');
    assert.equal(isOwnedWorktreePath('/p/.chatoss/worktrees/x', '/p'), true);
    assert.equal(isOwnedWorktreePath('/p/.chatoss/worktrees/pr-1-review', '/p'), true);
    assert.equal(isOwnedWorktreePath('/p/.chatoss/worktrees', '/p'), false, 'the folder itself HOLDS the worktrees — removing it would take them all');
    assert.equal(isOwnedWorktreePath('/p/.chatoss/worktrees/', '/p'), false, '…with or without a trailing slash');
    assert.equal(isOwnedWorktreePath('/p/.claude/worktrees/x', '/p'), false, 'another tool\'s folder');
    assert.equal(isOwnedWorktreePath('/p/.chatoss/worktrees-old/x', '/p'), false, 'a prefix look-alike is not inside');
    assert.equal(isOwnedWorktreePath('/p/.chatoss/worktrees/../x', '/p'), false, 'a traversal segment is never inside');
    assert.equal(isOwnedWorktreePath('/q/.chatoss/worktrees/x', '/p'), false, 'another repo\'s owned folder is not THIS repo\'s');
    assert.equal(isOwnedWorktreePath('C:\\p\\.chatoss\\worktrees\\x', 'c:/p'), true, 'Windows spellings and drive case');
}

// ═════════════════════════════════════════════════════════════════════════════
// 2. Real git
// ═════════════════════════════════════════════════════════════════════════════

/** Every git on this machine, so the test can use a modern one even when PATH puts an old one first. */
function findBestGit(): { dir: string; version: [number, number, number] } | null {
    // JANITOR_TEST_GIT_DIR=/usr/local/bin forces a specific (e.g. OLD) git, to prove the fallback layers.
    const forced = process.env.JANITOR_TEST_GIT_DIR;
    if (forced) {
        const out = execFileSync(path.join(forced, 'git'), ['--version'], { encoding: 'utf8' });
        const m = /(\d+)\.(\d+)(?:\.(\d+))?/.exec(out);
        return m ? { dir: forced, version: [Number(m[1]), Number(m[2]), Number(m[3] ?? 0)] } : null;
    }
    const candidates = new Set<string>();
    for (const dir of (process.env.PATH ?? '').split(path.delimiter)) candidates.add(path.join(dir, process.platform === 'win32' ? 'git.exe' : 'git'));
    for (const fixed of ['/usr/bin/git', '/opt/homebrew/bin/git', '/usr/local/bin/git']) candidates.add(fixed);
    let best: { dir: string; version: [number, number, number] } | null = null;
    for (const candidate of candidates) {
        if (!fs.existsSync(candidate)) continue;
        try {
            const out = execFileSync(candidate, ['--version'], { encoding: 'utf8' });
            const m = /(\d+)\.(\d+)(?:\.(\d+))?/.exec(out);
            if (!m) continue;
            const version: [number, number, number] = [Number(m[1]), Number(m[2]), Number(m[3] ?? 0)];
            const newer = !best || version[0] > best.version[0] || (version[0] === best.version[0] && version[1] > best.version[1]);
            if (newer) best = { dir: path.dirname(candidate), version };
        } catch {
            // not runnable — skip
        }
    }
    return best;
}

const gitInfo = findBestGit();
if (!gitInfo) {
    console.log('\n(no git found — the real-git half is SKIPPED)\n');
    console.log('All worktreeJanitor policy tests passed.');
    process.exit(0);
}
const MODERN_MERGE_TREE = gitInfo.version[0] > 2 || (gitInfo.version[0] === 2 && gitInfo.version[1] >= 38);
console.log(`\nreal git: ${gitInfo.version.join('.')} in ${gitInfo.dir} (merge-tree --write-tree ${MODERN_MERGE_TREE ? 'available' : 'NOT available — only the patch-id layer is exercised'})`);

const TMP = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'janitor-test-')));
const gitEnv: NodeJS.ProcessEnv = {
    ...process.env,
    PATH: `${gitInfo.dir}${path.delimiter}${process.env.PATH ?? ''}`,
    HOME: TMP,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_TERMINAL_PROMPT: '0',
    GIT_AUTHOR_NAME: 'Test',
    GIT_AUTHOR_EMAIL: 'test@example.com',
    GIT_COMMITTER_NAME: 'Test',
    GIT_COMMITTER_EMAIL: 'test@example.com',
};
const git = (cwd: string, ...args: string[]): string => execFileSync('git', args, { cwd, env: gitEnv, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
/** git with a fixed committer date — a cherry-pick in the SAME second as its source would otherwise reproduce the identical commit. */
const gitAt = (cwd: string, when: string, ...args: string[]): string =>
    execFileSync('git', args, { cwd, env: { ...gitEnv, GIT_COMMITTER_DATE: when }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const gitMaybe = (cwd: string, ...args: string[]): boolean => {
    try {
        git(cwd, ...args);
        return true;
    } catch {
        return false;
    }
};
const write = (cwd: string, file: string, content: string): void => {
    fs.mkdirSync(path.dirname(path.join(cwd, file)), { recursive: true });
    fs.writeFileSync(path.join(cwd, file), content);
};
const commit = (cwd: string, file: string, content: string, message: string): string => {
    write(cwd, file, content);
    git(cwd, 'add', '-A');
    git(cwd, 'commit', '-q', '-m', message);
    return git(cwd, 'rev-parse', 'HEAD');
};
const lines = (n: number, tag = 'line'): string => Array.from({ length: n }, (_, i) => `${tag} ${i + 1}`).join('\n') + '\n';

interface Repo {
    main: string;
    origin: string;
    wt: (branch: string, folder: string) => string;
}

let repoCount = 0;
/** A repo with an `origin`, `main` pushed, `origin/HEAD` set, and `.chatoss/` excluded — like a real clone. */
function makeRepo(): Repo {
    const id = ++repoCount;
    const origin = path.join(TMP, `origin-${id}.git`);
    const main = path.join(TMP, `proj-${id}`);
    fs.mkdirSync(origin);
    git(origin, 'init', '-q', '--bare');
    git(origin, 'symbolic-ref', 'HEAD', 'refs/heads/main');
    fs.mkdirSync(main);
    git(main, 'init', '-q');
    git(main, 'symbolic-ref', 'HEAD', 'refs/heads/main');
    git(main, 'config', 'commit.gpgsign', 'false');
    git(main, 'remote', 'add', 'origin', origin);
    commit(main, 'shared.txt', lines(40, 'shared'), 'initial');
    commit(main, 'other.txt', lines(10, 'other'), 'second');
    git(main, 'push', '-q', 'origin', 'main');
    git(main, 'fetch', '-q', 'origin');
    git(main, 'symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main');
    fs.mkdirSync(path.join(main, '.git', 'info'), { recursive: true });
    fs.appendFileSync(path.join(main, '.git', 'info', 'exclude'), '.chatoss/\n');
    return {
        main,
        origin,
        wt: (branch, folder) => {
            const dir = path.join(main, '.chatoss', 'worktrees', folder);
            fs.mkdirSync(path.dirname(dir), { recursive: true });
            git(main, 'worktree', 'add', '-q', '-b', branch, dir, 'main');
            return dir;
        },
    };
}

/** Make a folder look untouched for `days`. */
const age = (dir: string, days: number): void => {
    const t = new Date(Date.now() - days * DAY);
    fs.utimesSync(dir, t, t);
};

const listWorktrees = (root: string): JanitorWorktree[] => {
    const out = git(root, 'worktree', 'list', '--porcelain');
    const entries: JanitorWorktree[] = [];
    let current: JanitorWorktree | null = null;
    for (const line of out.split('\n')) {
        if (line.startsWith('worktree ')) {
            current = { path: line.slice('worktree '.length), branch: null, isMain: entries.length === 0, mtimeMs: null };
            try {
                current.mtimeMs = fs.statSync(current.path).mtimeMs;
            } catch {
                current.mtimeMs = null;
            }
            entries.push(current);
        } else if (line.startsWith('branch refs/heads/') && current) current.branch = line.slice('branch refs/heads/'.length);
    }
    return entries;
};

const realPorts = (extra: Partial<JanitorPorts> = {}): JanitorPorts & { calls: string[] } => {
    const calls: string[] = [];
    return {
        calls,
        exec: (command, cwd, timeoutMs) =>
            new Promise((resolve) => {
                calls.push(command);
                execCallback(command, { cwd, env: gitEnv, timeout: timeoutMs ?? 60_000, maxBuffer: 64 * 1024 * 1024 }, (error, stdout, stderr) => {
                    const code = error ? (typeof (error as { code?: unknown }).code === 'number' ? ((error as { code: number }).code) : 1) : 0;
                    resolve({ exit_code: code, stdout: String(stdout), stderr: String(stderr), timed_out: Boolean(error && (error as { killed?: boolean }).killed) });
                });
            }),
        listWorktrees: async (root) => listWorktrees(root),
        listBranches: async (root) => git(root, 'for-each-ref', '--format=%(refname:short)', 'refs/heads').split('\n').filter(Boolean),
        removeWorktree: async (target, force, root) => {
            git(root, 'worktree', 'remove', ...(force ? ['--force'] : []), target);
        },
        deleteBranch: async (branch, root) => {
            git(root, 'branch', '-D', branch);
        },
        serialize: (operation) => operation(),
        now: () => Date.now(),
        ...extra,
    };
};

const run = (repo: Repo, over: { chats?: JanitorChat[]; leases?: ReviewLeases; activePaths?: string[]; mode?: 'auto' | 'manual' } = {}, ports = realPorts()): Promise<JanitorReport> =>
    runJanitor({ root: repo.main, chats: over.chats ?? [], leases: over.leases ?? {}, activePaths: over.activePaths, mode: over.mode }, ports);

const exists = (p: string): boolean => fs.existsSync(p);
const branchExists = (repo: Repo, branch: string): boolean => gitMaybe(repo.main, 'show-ref', '--verify', '--quiet', `refs/heads/${branch}`);
const keptReason = (report: JanitorReport, dir: string): string | undefined => report.kept.find((k) => k.path === dir)?.reason;

// ── a squash-merged branch ───────────────────────────────────────────────────
console.log('real git — a branch SQUASH-merged into main is recognised (the case --is-ancestor never saw)');
{
    const repo = makeRepo();
    const dir = repo.wt('chatoss/squashed', 'chatoss-squashed');
    commit(dir, 'feature.txt', lines(5, 'feat'), 'feature part 1');
    commit(dir, 'shared.txt', lines(40, 'shared').replace('shared 20', 'shared 20 CHANGED'), 'feature part 2');
    // main moves on in a DIFFERENT file, then the squash lands.
    commit(repo.main, 'other.txt', lines(12, 'other'), 'unrelated work on main');
    git(repo.main, 'merge', '--squash', 'chatoss/squashed');
    git(repo.main, 'commit', '-q', '-m', 'Add feature (#12)');
    assert.equal(gitMaybe(repo.main, 'merge-base', '--is-ancestor', 'chatoss/squashed', 'main'), false, 'setup: a squash is NOT an ancestor merge');
    age(dir, 5);
    const report = await run(repo);
    assert.equal(report.removed.length, 1, `the squashed worktree is removed (${JSON.stringify(report.kept)})`);
    assert.equal(exists(dir), false, 'its folder is gone');
    assert.equal(branchExists(repo, 'chatoss/squashed'), false, 'and its chatoss/ branch');
    assert.equal(report.deletedBranches[0]?.branch, 'chatoss/squashed');
    assert.match(report.deletedBranches[0]?.sha ?? '', /^[0-9a-f]{40}$/, 'the deleted tip is recorded, so the deletion is recoverable');
    assert.equal(report.removed[0].reason.includes('already merged into'), true);
    assert.equal(report.errors.length, 0);
}

console.log('real git — squash, then main edits the SAME lines again (only the patch-id layer can see this)');
{
    const repo = makeRepo();
    const dir = repo.wt('chatoss/squash-then-edit', 'chatoss-squash-then-edit');
    commit(dir, 'shared.txt', lines(40, 'shared').replace('shared 20', 'shared 20 FROM BRANCH'), 'edit line 20');
    git(repo.main, 'merge', '--squash', 'chatoss/squash-then-edit');
    git(repo.main, 'commit', '-q', '-m', 'Edit line 20 (#13)');
    commit(repo.main, 'shared.txt', lines(40, 'shared').replace('shared 20', 'shared 20 FROM BRANCH AND LATER'), 'a follow-up edits the same line');
    assert.equal(gitMaybe(repo.main, 'merge-tree', '--write-tree', 'main', 'chatoss/squash-then-edit') && MODERN_MERGE_TREE, false, 'setup: a content merge CONFLICTS now (or is unavailable), so merge-tree cannot be what recognises it');
    age(dir, 5);
    const report = await run(repo);
    assert.equal(report.removed.length, 1, `recognised by its patch-id (${JSON.stringify(report.kept)})`);
    assert.equal(branchExists(repo, 'chatoss/squash-then-edit'), false);
}

console.log('real git — a squash that exists only on origin (local main not pulled yet)');
{
    const repo = makeRepo();
    const dir = repo.wt('chatoss/origin-only', 'chatoss-origin-only');
    commit(dir, 'feature.txt', lines(3, 'f'), 'feature');
    git(repo.main, 'merge', '--squash', 'chatoss/origin-only');
    git(repo.main, 'commit', '-q', '-m', 'Feature (#14)');
    git(repo.main, 'push', '-q', 'origin', 'main');
    git(repo.main, 'reset', '-q', '--hard', 'HEAD~1'); // local main is BEHIND origin/main again
    git(repo.main, 'fetch', '-q', 'origin');
    assert.equal(gitMaybe(repo.main, 'cat-file', '-e', 'main:feature.txt'), false, 'setup: local main does not have the feature');
    age(dir, 5);
    const report = await run(repo);
    assert.equal(report.removed.length, 1, `compared against origin's default branch too (${JSON.stringify(report.kept)})`);
}

console.log('real git — work cherry-picked onto main in PIECES (no single commit carries the whole diff — only a no-op merge proves it)');
{
    const repo = makeRepo();
    const dir = repo.wt('chatoss/pieces', 'chatoss-pieces');
    const a = commit(dir, 'a.txt', 'a\n', 'part a');
    const b = commit(dir, 'b.txt', 'b\n', 'part b');
    gitAt(repo.main, '2021-03-04T05:06:07Z', 'cherry-pick', a);
    commit(repo.main, 'other.txt', lines(11, 'other'), 'something else lands between');
    gitAt(repo.main, '2021-03-05T05:06:07Z', 'cherry-pick', b);
    assert.equal(gitMaybe(repo.main, 'merge-base', '--is-ancestor', 'chatoss/pieces', 'main'), false, 'setup: cherry-picks are not an ancestor merge');
    assert.notEqual(git(repo.main, 'merge-base', 'main', 'chatoss/pieces'), a, 'setup: the cherry-picked commit is a NEW commit, so the merge-base did not move up to it');
    age(dir, 5);
    const report = await run(repo);
    if (MODERN_MERGE_TREE) {
        assert.equal(report.removed.length, 1, `a no-op merge is recognised (${JSON.stringify(report.kept)})`);
        assert.equal(exists(dir), false);
    } else {
        // git < 2.38 has no merge-tree --write-tree and no single commit matches the patch-id: unknown, so KEPT.
        assert.equal(report.removed.length, 0, 'older git cannot prove it, so it keeps the worktree');
        assert.ok(exists(dir));
    }
}

console.log('real git — a plain merge and a fast-forward are still recognised (ancestry)');
{
    const repo = makeRepo();
    const dir = repo.wt('chatoss/ff', 'chatoss-ff');
    commit(dir, 'ff.txt', 'x\n', 'ff work');
    git(repo.main, 'merge', '--ff-only', 'chatoss/ff');
    age(dir, 5);
    const report = await run(repo);
    assert.equal(report.removed.length, 1, 'fast-forwarded branch');
    assert.equal(exists(dir), false);
}

// ── what must be KEPT ────────────────────────────────────────────────────────
console.log('real git — work that is NOT in main is never removed');
{
    const repo = makeRepo();
    const unmerged = repo.wt('chatoss/unmerged', 'chatoss-unmerged');
    commit(unmerged, 'wip.txt', lines(8, 'wip'), 'unmerged work');
    age(unmerged, 30);
    const dirty = repo.wt('chatoss/dirty', 'chatoss-dirty');
    write(dirty, 'shared.txt', 'edited but never committed\n');
    age(dirty, 30);
    // A branch that ALSO has the squashed commit's patch but with MORE changes on top must not match.
    const partial = repo.wt('chatoss/partial', 'chatoss-partial');
    commit(partial, 'part1.txt', 'one\n', 'part 1');
    git(repo.main, 'merge', '--squash', 'chatoss/partial');
    git(repo.main, 'commit', '-q', '-m', 'Part 1 only (#15)');
    commit(partial, 'part2.txt', 'two\n', 'part 2 — made AFTER the squash, never merged');
    age(partial, 30);
    const report = await run(repo);
    assert.equal(report.removed.length, 0, `nothing removed (${JSON.stringify(report.removed)})`);
    assert.match(keptReason(report, unmerged) ?? '', /not in/, 'unmerged work is kept, with the reason');
    assert.match(keptReason(report, dirty) ?? '', /uncommitted/, 'tracked edits are kept');
    assert.match(keptReason(report, partial) ?? '', /not in/, 'a branch with extra work after the squash is kept');
    assert.ok(exists(unmerged) && exists(dirty) && exists(partial), 'every folder is still there');
    assert.ok(branchExists(repo, 'chatoss/unmerged') && branchExists(repo, 'chatoss/dirty') && branchExists(repo, 'chatoss/partial'), 'and every branch');
    assert.equal(fs.readFileSync(path.join(dirty, 'shared.txt'), 'utf8'), 'edited but never committed\n', 'the uncommitted edit is untouched');
}

console.log('real git — a recently used worktree costs no git calls and is left alone');
{
    const repo = makeRepo();
    const dir = repo.wt('chatoss/fresh', 'chatoss-fresh');
    git(repo.main, 'merge', '--ff-only', 'chatoss/fresh'); // trivially merged: same commit as main
    const ports = realPorts();
    const report = await run(repo, {}, ports);
    assert.equal(report.removed.length, 0, 'a fresh worktree on main\'s own commit is NOT "merged work to clean up"');
    assert.ok(exists(dir));
    assert.equal(ports.calls.some((c) => c.includes(dir) || c.includes('status')), false, 'no git status / merge check was even run for it');
    assert.match(keptReason(report, dir) ?? '', /used today/);
}

console.log('real git — untracked build output does not keep a merged worktree alive (and tracked edits made meanwhile are never lost)');
{
    const repo = makeRepo();
    const dir = repo.wt('chatoss/built', 'chatoss-built');
    commit(dir, 'b.txt', 'b\n', 'b');
    git(repo.main, 'merge', '--ff-only', 'chatoss/built');
    write(dir, 'dist/output.bin', 'x'.repeat(1000));
    age(dir, 5);
    const report = await run(repo);
    assert.equal(report.removed.length, 1, `merged + untracked-only → removed (${JSON.stringify(report.kept)})`);
    assert.equal(exists(dir), false);

    // The race: the plan says "untracked-only", then a TRACKED edit appears before the forced removal.
    const repo2 = makeRepo();
    const dir2 = repo2.wt('chatoss/race', 'chatoss-race');
    commit(dir2, 'r.txt', 'r\n', 'r');
    git(repo2.main, 'merge', '--ff-only', 'chatoss/race');
    write(dir2, 'dist/output.bin', 'x');
    age(dir2, 5);
    const ports = realPorts();
    const input = { root: repo2.main, chats: [], leases: {} };
    const plan = await planJanitor(input, ports);
    assert.equal(plan.removals.length, 1);
    assert.equal(plan.removals[0].force, true, 'setup: the plan uses --force because only untracked files exist');
    write(dir2, 'r.txt', 'edited AFTER the plan was made\n');
    const { applyJanitorPlan } = await import('./worktreeJanitor');
    const report2 = await applyJanitorPlan(plan, ports);
    assert.equal(report2.removed.length, 0, 'the forced removal re-checks and backs off');
    assert.equal(fs.readFileSync(path.join(dir2, 'r.txt'), 'utf8'), 'edited AFTER the plan was made\n', 'the late edit survives');
    assert.match(report2.kept[0]?.reason ?? '', /changed while cleaning/);
}

// ── a chat that still owns the worktree ──────────────────────────────────────
console.log('real git — a worktree a chat owns: folder retired only when that chat is idle, branch and chat survive');
{
    const repo = makeRepo();
    const quiet = repo.wt('chatoss/quiet', 'chatoss-quiet');
    commit(quiet, 'q.txt', 'q\n', 'q');
    const busy = repo.wt('chatoss/busy', 'chatoss-busy');
    commit(busy, 'bz.txt', 'b\n', 'b');
    git(repo.main, 'merge', '--squash', 'chatoss/quiet');
    git(repo.main, 'commit', '-q', '-m', 'quiet (#20)');
    git(repo.main, 'merge', '--squash', 'chatoss/busy');
    git(repo.main, 'commit', '-q', '-m', 'busy (#21)');
    age(quiet, 30);
    age(busy, 30);
    const chats: JanitorChat[] = [
        { id: 'quiet-chat', projectRoot: repo.main, worktreePath: quiet, worktreeBranch: 'chatoss/quiet', updatedAt: Date.now() - 20 * DAY },
        { id: 'busy-chat', projectRoot: repo.main, worktreePath: busy, worktreeBranch: 'chatoss/busy', updatedAt: Date.now() - 1 * DAY },
    ];
    const report = await run(repo, { chats });
    assert.equal(exists(quiet), false, 'the idle chat\'s merged worktree folder is gone');
    assert.ok(branchExists(repo, 'chatoss/quiet'), 'but its BRANCH is kept (Resume worktree needs it)');
    assert.deepEqual(report.clearedChatIds, ['quiet-chat'], 'and the chat is reported so the app can clear its worktreePath');
    assert.equal(exists(busy), true, 'a chat active yesterday keeps its worktree');
    assert.ok(branchExists(repo, 'chatoss/busy'));
    assert.match(keptReason(report, busy) ?? '', /used|active/);
}

console.log('real git — the open chat\'s worktree is never touched');
{
    const repo = makeRepo();
    const dir = repo.wt('chatoss/open', 'chatoss-open');
    git(repo.main, 'merge', '--ff-only', 'chatoss/open');
    age(dir, 30);
    const report = await run(repo, { activePaths: [dir] });
    assert.equal(report.removed.length, 0);
    assert.match(keptReason(report, dir) ?? '', /in use/);
}

// ── PR-review checkouts ──────────────────────────────────────────────────────
console.log('real git — PR-review checkouts: stale ones retired, recent ones and unique commits kept');
{
    const repo = makeRepo();
    // The PR head lives on refs/chatoss/pr/<n>, as pr_checkout fetches it.
    const makePr = (n: number, ageDays: number, over: { dirty?: 'untracked' | 'stray' | 'tracked' | 'commit' } = {}): string => {
        const tmpBranch = `pr-${n}-tmp`;
        git(repo.main, 'checkout', '-q', '-b', tmpBranch, 'main');
        const sha = commit(repo.main, `pr${n}.txt`, `pr ${n}\n`, `PR ${n} head`);
        git(repo.main, 'update-ref', `refs/chatoss/pr/${n}`, sha);
        git(repo.main, 'checkout', '-q', 'main');
        git(repo.main, 'branch', '-q', '-D', tmpBranch);
        const dir = path.join(repo.main, '.chatoss', 'worktrees', `pr-${n}-review`);
        fs.mkdirSync(path.dirname(dir), { recursive: true });
        git(repo.main, 'worktree', 'add', '-q', '-b', `pr-${n}-review`, dir, sha);
        git(dir, 'checkout', '-q', '--detach', sha); // pr_checkout detaches it
        if (over.dirty === 'untracked') write(dir, 'node_modules/x/index.js', 'x');
        // Debris a test run leaves in a read-only review view: NOT on the build-output list, but a review checkout is
        // disposable all the same (an owned chat worktree with such a file is kept — see the section below).
        if (over.dirty === 'stray') {
            write(dir, 'coverage-report/index.html', 'x');
            write(dir, 'run.log', 'x');
        }
        if (over.dirty === 'tracked') write(dir, `pr${n}.txt`, 'edited\n');
        if (over.dirty === 'commit') commit(dir, 'review-note.txt', 'a commit made in the checkout\n', 'oops');
        age(dir, ageDays);
        return dir;
    };
    const stale = makePr(10, 6, { dirty: 'untracked' });
    const recent = makePr(11, 1);
    const edited = makePr(12, 6, { dirty: 'tracked' });
    const committed = makePr(13, 6, { dirty: 'commit' });
    const stray = makePr(14, 6, { dirty: 'stray' });
    const leases: ReviewLeases = {};
    const report = await run(repo, { leases });
    assert.equal(exists(stale), false, 'a stale review checkout (with node_modules) is retired');
    assert.equal(exists(stray), false, 'and so is one with test debris that is not on the build-output list (plan AND apply agree)');
    assert.equal(branchExists(repo, 'pr-14-review'), false, 'with its stray branch');
    assert.equal(branchExists(repo, 'pr-10-review'), false, 'and the stray pr-<n>-review branch it left');
    assert.ok(gitMaybe(repo.main, 'rev-parse', '--verify', '--quiet', 'refs/chatoss/pr/10'), 'while the PR head itself stays fetchable on refs/chatoss/pr/10');
    assert.equal(exists(recent), true, 'a checkout used yesterday stays');
    assert.equal(exists(edited), true, 'one with edits to tracked files stays');
    assert.equal(exists(committed), true, 'one holding a commit that exists nowhere else stays');
    assert.match(keptReason(report, committed) ?? '', /not reachable/);
    assert.equal(report.removed.filter((r) => r.kind === 'review').length, 2, 'exactly the two stale checkouts (node_modules / test debris) went');

    // A lease overrides a stale mtime: re-reviewing an old checkout today keeps it.
    const repo2 = makeRepo();
    const sha = commit(repo2.main, 'x.txt', 'x\n', 'x');
    git(repo2.main, 'update-ref', 'refs/chatoss/pr/77', sha);
    const dir = path.join(repo2.main, '.chatoss', 'worktrees', 'pr-77-review');
    fs.mkdirSync(path.dirname(dir), { recursive: true });
    git(repo2.main, 'worktree', 'add', '-q', '--detach', dir, sha);
    age(dir, 20);
    const withLease = await run(repo2, { leases: { [dir]: { at: Date.now() - 3_600_000, sha } } });
    assert.equal(exists(dir), true, 'a lease from an hour ago protects a folder whose mtime is 20 days old');
    assert.match(keptReason(withLease, dir) ?? '', /used today|most recent/);
    await run(repo2);
    assert.equal(exists(dir), false, 'with no lease the old mtime stands and it goes');
}

console.log('real git — a parallel lane\'s checkout (pr-<n>-review-<conversation>) goes WITH its own branch');
{
    const repo = makeRepo();
    const sha = commit(repo.main, 'lane.txt', 'lane\n', 'PR 30 head');
    git(repo.main, 'reset', '-q', '--hard', 'HEAD~1');
    git(repo.main, 'update-ref', 'refs/chatoss/pr/30', sha);
    const laneName = 'pr-30-review-1785248984102-4811061eaca99';
    const dir = path.join(repo.main, '.chatoss', 'worktrees', laneName);
    fs.mkdirSync(path.dirname(dir), { recursive: true });
    git(repo.main, 'worktree', 'add', '-q', '-b', laneName, dir, sha);
    git(dir, 'checkout', '-q', '--detach', sha); // pr_checkout detaches it
    write(dir, 'node_modules/x/index.js', 'x');
    age(dir, 6);
    await run(repo, { leases: {} });
    assert.equal(exists(dir), false, 'the stale lane checkout is retired');
    // 🔴 v1.34: only `pr-30-review` was ever tried, so every lane left its branch behind.
    assert.equal(branchExists(repo, laneName), false, 'and so is the lane\'s own branch');
    assert.ok(gitMaybe(repo.main, 'rev-parse', '--verify', '--quiet', 'refs/chatoss/pr/30'), 'the PR head stays fetchable');
}

console.log('real git — the stray pr-<n>-review branch is kept when it holds the ONLY ref to its commit');
{
    const repo = makeRepo();
    // Review #1 at sha1 made branch pr-20-review. The PR was force-pushed; the second pr_checkout moved the
    // worktree to sha2 and refs/chatoss/pr/20 now points at sha2 — sha1 is reachable from the stray branch ALONE.
    const sha1 = commit(repo.main, 'pr20-v1.txt', 'v1\n', 'PR 20 first head');
    git(repo.main, 'reset', '-q', '--hard', 'HEAD~1');
    const sha2 = commit(repo.main, 'pr20-v2.txt', 'v2\n', 'PR 20 force-pushed head');
    git(repo.main, 'reset', '-q', '--hard', 'HEAD~1');
    git(repo.main, 'update-ref', 'refs/chatoss/pr/20', sha2);
    const dir = path.join(repo.main, '.chatoss', 'worktrees', 'pr-20-review');
    fs.mkdirSync(path.dirname(dir), { recursive: true });
    git(repo.main, 'worktree', 'add', '-q', '-b', 'pr-20-review', dir, sha1);
    git(dir, 'checkout', '-q', '--detach', sha2);
    age(dir, 9);
    assert.equal(gitMaybe(repo.main, 'merge-base', '--is-ancestor', sha1, 'main'), false, 'setup: sha1 is on no main-line ref');
    const report = await run(repo);
    assert.equal(exists(dir), false, 'the stale checkout itself is retired');
    assert.ok(branchExists(repo, 'pr-20-review'), 'but the stray branch stays: deleting it would orphan the only ref to the first head');
    assert.ok(report.keptBranches.some((b) => b.branch === 'pr-20-review'), 'and the report says so');
    assert.equal(report.deletedBranches.some((b) => b.branch === 'pr-20-review'), false);
}

console.log('real git — more than four review checkouts: the oldest beyond the fourth go after a day');
{
    const repo = makeRepo();
    const dirs: string[] = [];
    for (let n = 1; n <= 6; n++) {
        const sha = commit(repo.main, `p${n}.txt`, `${n}\n`, `p${n}`);
        git(repo.main, 'update-ref', `refs/chatoss/pr/${n}`, sha);
        const dir = path.join(repo.main, '.chatoss', 'worktrees', `pr-${n}-review`);
        fs.mkdirSync(path.dirname(dir), { recursive: true });
        git(repo.main, 'worktree', 'add', '-q', '--detach', dir, sha);
        age(dir, 1.5 + (6 - n) * 0.1); // n=6 is the freshest, all older than a day, none older than three
        dirs.push(dir);
    }
    const report = await run(repo);
    const gone = dirs.filter((d) => !exists(d)).length;
    assert.equal(gone, 2, `the 5th and 6th most recent are retired, the 4 newest kept (removed ${report.removed.map((r) => r.name).join(', ')})`);
    assert.equal(exists(dirs[5]) && exists(dirs[4]) && exists(dirs[3]) && exists(dirs[2]), true, 'the four most recently used survive');
}

// ── what is not ChatOSS's ────────────────────────────────────────────────────
console.log('real git — a worktree another tool made is NEVER removed, however stale');
{
    const repo = makeRepo();
    const claude = path.join(repo.main, '.claude', 'worktrees', 'agent-abc');
    fs.mkdirSync(path.dirname(claude), { recursive: true });
    git(repo.main, 'worktree', 'add', '-q', '-b', 'claude/agent-abc', claude, 'main');
    age(claude, 90);
    const cursor = path.join(TMP, 'cursor-wt');
    git(repo.main, 'worktree', 'add', '-q', '--detach', cursor, 'main');
    age(cursor, 90);
    const report = await run(repo);
    assert.equal(report.removed.length, 0);
    assert.equal(report.foreignCount, 2, 'both are counted, for the UI');
    assert.ok(exists(claude) && exists(cursor), 'both folders are untouched');
    assert.ok(branchExists(repo, 'claude/agent-abc'));
}

// ── nesting ──────────────────────────────────────────────────────────────────
console.log('real git — a worktree nested inside another goes first, so removing the parent cannot orphan it');
{
    const repo = makeRepo();
    const parent = repo.wt('chatoss/parent', 'chatoss-parent');
    git(repo.main, 'merge', '--ff-only', 'chatoss/parent');
    fs.appendFileSync(path.join(repo.main, '.git', 'info', 'exclude'), '');
    const nested = path.join(parent, '.chatoss', 'worktrees', 'pr-5-review');
    fs.mkdirSync(path.dirname(nested), { recursive: true });
    const sha = git(repo.main, 'rev-parse', 'HEAD');
    git(repo.main, 'update-ref', 'refs/chatoss/pr/5', sha);
    git(parent, 'worktree', 'add', '-q', '--detach', nested, sha);
    fs.appendFileSync(path.join(repo.main, '.git', 'info', 'exclude'), '');
    age(nested, 10);
    age(parent, 10);
    const report = await run(repo);
    assert.equal(exists(nested), false, 'the nested review checkout is gone');
    assert.equal(exists(parent), false, 'and so is the merged parent');
    assert.deepEqual(report.removed.map((r) => r.name), ['pr-5-review', 'chatoss-parent'], 'the nested one is removed FIRST and by its own removal (not swept away with its parent and then reported as a refusal)');
    const registered = git(repo.main, 'worktree', 'list', '--porcelain');
    assert.equal(registered.includes(nested.replace(/\\/g, '/')) || registered.includes(nested), false, 'no dangling registration is left for the nested worktree');
}

// ── orphan branches (the documented sweep) ───────────────────────────────────
console.log('real git — orphan chatoss/ branches: deleted only with no folder, no chat, not checked out');
{
    const repo = makeRepo();
    git(repo.main, 'branch', 'chatoss/orphan', 'main');
    git(repo.main, 'branch', 'chatoss/claimed', 'main');
    git(repo.main, 'branch', 'feature/not-ours', 'main');
    const withFolder = repo.wt('chatoss/has-folder', 'chatoss-has-folder');
    age(withFolder, 0);
    const orphanSha = git(repo.main, 'rev-parse', 'chatoss/orphan');
    const report = await run(repo, { chats: [{ id: 'c', projectRoot: repo.main, worktreePath: null, lastWorktreeBranch: 'chatoss/claimed', updatedAt: Date.now() }] });
    assert.equal(branchExists(repo, 'chatoss/orphan'), false, 'the orphan is deleted');
    assert.equal(report.deletedBranches.find((b) => b.branch === 'chatoss/orphan')?.sha, orphanSha, 'with its tip recorded');
    assert.ok(branchExists(repo, 'chatoss/claimed'), 'a branch a chat can Resume into is kept');
    assert.ok(branchExists(repo, 'feature/not-ours'), 'a branch ChatOSS did not name is never deleted');
    assert.ok(branchExists(repo, 'chatoss/has-folder'), 'a branch with a live folder is kept');
    assert.ok(branchExists(repo, 'main'));
}

// ── injection ────────────────────────────────────────────────────────────────
console.log('real git — a branch name built to inject shell is never put in a command');
{
    const repo = makeRepo();
    const marker = path.join(TMP, 'PWNED');
    const evil = `chatoss/x;touch ${marker.replace(/ /g, '')}`;
    // Spaces are illegal in a ref name, so build the injection from legal characters only.
    const legal = 'chatoss/a;touch${IFS}PWNED';
    git(repo.main, 'branch', legal, 'main');
    const dir = path.join(repo.main, '.chatoss', 'worktrees', 'evil');
    fs.mkdirSync(path.dirname(dir), { recursive: true });
    git(repo.main, 'worktree', 'add', '-q', dir, legal);
    age(dir, 30);
    const ports = realPorts();
    const report = await run(repo, {}, ports);
    void evil;
    assert.equal(fs.existsSync(path.join(repo.main, 'PWNED')) || fs.existsSync(path.join(dir, 'PWNED')) || fs.existsSync('PWNED'), false, 'no injected command ran');
    assert.equal(ports.calls.some((c) => c.includes(';touch')), false, 'the unsafe name never reached a command line');
    assert.equal(report.removed.length, 0, 'such a worktree is simply left alone');
    assert.ok(exists(dir));
    assert.equal(branchExists(repo, legal), true);
}

// ── failure never removes ────────────────────────────────────────────────────
console.log('a git failure, a timeout, or an exception is "unknown" — and unknown keeps');
{
    const repo = makeRepo();
    const dir = repo.wt('chatoss/flaky', 'chatoss-flaky');
    git(repo.main, 'merge', '--ff-only', 'chatoss/flaky');
    age(dir, 30);
    for (const [label, execImpl] of [
        ['throws', async (): Promise<never> => { throw new Error('spawn failed'); }],
        ['times out', async () => ({ exit_code: -1, stdout: '', stderr: '', timed_out: true })],
        ['exits non-zero', async () => ({ exit_code: 2, stdout: '', stderr: 'fatal', timed_out: false })],
        ['prints nothing, exit 0 (an empty status would look "clean" — only a real status may say that)', null],
    ] as const) {
        if (execImpl === null) continue;
        const ports = realPorts({ exec: execImpl as JanitorPorts['exec'] });
        const report = await run(repo, {}, ports);
        assert.equal(report.removed.length, 0, `git ${label}: nothing removed`);
        assert.equal(exists(dir), true, `git ${label}: folder kept`);
    }
    const throwingRemove = realPorts({
        removeWorktree: async () => {
            throw new Error('DIRTY_WORKTREE: contains modified or untracked files, use --force');
        },
    });
    const report = await run(repo, {}, throwingRemove);
    assert.equal(report.removed.length, 0, 'a removal git refuses is reported, not retried with force');
    assert.match(report.kept.find((k) => k.path === dir)?.reason ?? '', /git would not remove it/);
    assert.ok(branchExists(repo, 'chatoss/flaky'), 'and its branch is not deleted behind a refused removal');
    // and with the real remover, the same worktree DOES go — the setup was valid.
    assert.equal((await run(repo)).removed.length, 1, 'control: with working git it is removed');
}

console.log('contentInBase — a git call that FAILED is never trusted, even when it printed what a success would have');
{
    // A scripted git: every call the squash-detection makes, answered like a healthy git on a 2.2x install
    // (no `merge-tree --write-tree`), with ONE step made to fail. The failing call still prints its normal
    // output — a real `git log | git patch-id` pipeline that dies half-way does exactly that — so the only
    // thing standing between it and a wrong "yes" is the exit-code check.
    const ID = '1'.repeat(40);
    const MB = 'a'.repeat(40);
    const SQUASH = 'b'.repeat(40);
    const PATCH = 'diff --git a/x b/x\nindex 111..222 100644\n--- a/x\n+++ b/x\n@@ -1 +1 @@\n-a\n+b\n';
    const normal: Record<string, [number, string]> = {
        ancestor: [1, ''], // not an ancestor: the work is not simply merged
        'merge-tree': [129, ''], // git < 2.38: usage error, layer skipped
        'merge-base': [0, `${MB}\n`],
        quiet: [1, ''], // there IS a net change
        want: [0, `${ID} ${MB}\n`], // patch-id of the branch's net diff
        log: [0, `${ID} ${SQUASH}\n`], // …and a commit on main with the same id
        mine: [0, PATCH],
        theirs: [0, PATCH], // …whose diff is identical as text
    };
    const scripted =
        (fail: { step: string; how: 'exit' | 'timeout' } | null) =>
        async (args: string): Promise<{ exit_code: number; stdout: string; stderr: string; timed_out: boolean } | null> => {
            const step = args.startsWith('merge-base --is-ancestor') ? 'ancestor'
                : args.startsWith('merge-tree') ? 'merge-tree'
                : args.startsWith('merge-base ') ? 'merge-base'
                : args.startsWith('diff --quiet') ? 'quiet'
                : args.startsWith('diff ') && args.includes('| git patch-id') ? 'want'
                : args.startsWith('log -p') ? 'log'
                : args.startsWith('diff ') ? 'mine'
                : args.startsWith('show ') ? 'theirs'
                : 'other';
            if (!(step in normal)) throw new Error(`unscripted git call: ${args}`);
            const [code, out] = normal[step];
            if (fail && fail.step === step) {
                return fail.how === 'timeout' ? null : { exit_code: 128, stdout: out, stderr: 'fatal: boom', timed_out: false };
            }
            return { exit_code: code, stdout: out, stderr: '', timed_out: false };
        };
    const verdict = (fail: { step: string; how: 'exit' | 'timeout' } | null) =>
        contentInBase({ cwd: '/repo', bases: ['main'], run: scripted(fail), treeOf: async () => null }, 'chatoss/work');
    assert.equal(await verdict(null), 'yes', 'control: with every call healthy, the squash commit is recognised');
    for (const step of ['ancestor', 'merge-base', 'quiet', 'want', 'log', 'mine', 'theirs']) {
        for (const how of ['exit', 'timeout'] as const) {
            assert.equal(await verdict({ step, how }), 'unknown', `${step} ${how === 'exit' ? 'exits non-zero (stdout still looks right)' : 'times out'}: unknown — never "yes"`);
        }
    }
}

console.log('manual mode — shorter waiting periods, same safety');
{
    const repo = makeRepo();
    const dir = repo.wt('chatoss/manual', 'chatoss-manual');
    commit(dir, 'm.txt', 'm\n', 'm');
    git(repo.main, 'merge', '--ff-only', 'chatoss/manual');
    age(dir, 0.5); // 12 hours: too fresh for the automatic sweep, fine for the button
    assert.equal((await run(repo)).removed.length, 0, 'auto: 12 hours is too fresh');
    assert.equal((await run(repo, { mode: 'manual' })).removed.length, 1, 'manual: removed');
    assert.equal(MANUAL_POLICY.unclaimedIdleMs < AUTO_POLICY.unclaimedIdleMs, true);
}

console.log('a pass inspects at most MAX_INSPECTED worktrees and says how many it left for the next one');
{
    // Fake ports: every worktree was used a moment ago, so no git call is needed to keep it — only the listing.
    const total = JANITOR.MAX_INSPECTED + 5;
    const fresh = Date.now();
    const worktrees: JanitorWorktree[] = [{ path: '/p', branch: 'main', isMain: true }];
    for (let i = 0; i < total; i++) worktrees.push({ path: `/p/.chatoss/worktrees/chatoss-p-${i}`, branch: `chatoss/p-${i}`, isMain: false, mtimeMs: fresh });
    const ports: JanitorPorts = {
        exec: async () => ({ exit_code: 1, stdout: '', stderr: '', timed_out: false }),
        listWorktrees: async () => worktrees,
        listBranches: async () => [],
        removeWorktree: async () => undefined,
        deleteBranch: async () => undefined,
        serialize: (operation) => operation(),
        now: () => fresh,
    };
    const plan = await planJanitor({ root: '/p', chats: [], leases: {} }, ports);
    assert.equal(plan.uninspected, 5, 'the five beyond the cap are counted');
    assert.equal(plan.kept.length, JANITOR.MAX_INSPECTED, 'and exactly the cap were inspected (all kept: used moments ago)');
    assert.equal(plan.removals.length, 0);
    const small = await planJanitor({ root: '/p', chats: [], leases: {} }, { ...ports, listWorktrees: async () => worktrees.slice(0, 4) });
    assert.equal(small.uninspected, 0, 'under the cap, nothing is left over');
}

// ═════════════════════════════════════════════════════════════════════════════
// 3. Deletion safety — the things an adversarial review of this module found, each as a test
// ═════════════════════════════════════════════════════════════════════════════

let outsideCount = 0;
/** Put work on an existing branch from a throwaway worktree OUTSIDE the project (the janitor never sees it), then let go of the folder. */
const onBranch = (repo: Repo, branch: string, work: (dir: string) => void): void => {
    const dir = path.join(TMP, `outside-wt-${++outsideCount}`);
    git(repo.main, 'worktree', 'add', '-q', dir, branch);
    work(dir);
    git(repo.main, 'worktree', 'remove', '--force', dir);
};
const patchIdOf = (cwd: string, diffArgs: string[]): string =>
    execFileSync('git', ['patch-id', '--stable'], { cwd, env: gitEnv, encoding: 'utf8', input: execFileSync('git', diffArgs, { cwd, env: gitEnv, encoding: 'utf8' }) }).split(/\s+/)[0];

console.log('real git — a new file nobody committed is NEVER deleted (automatic or manual, owned or not)');
{
    // `git status` shows build output only when it is not gitignored; a `??` entry is usually someone's new work.
    for (const mode of ['auto', 'manual'] as const) {
        const repo = makeRepo();
        const dir = repo.wt('chatoss/new-src', 'chatoss-new-src');
        commit(dir, 'a.txt', 'a\n', 'a');
        git(repo.main, 'merge', '--ff-only', 'chatoss/new-src');
        write(dir, 'src/brand-new.ts', 'export const precious = 1;\n'); // never `git add`ed: shows as `?? src/`
        age(dir, 30);
        const report = await run(repo, { mode });
        assert.equal(exists(dir), true, `${mode}: the folder stays`);
        assert.equal(fs.readFileSync(path.join(dir, 'src', 'brand-new.ts'), 'utf8'), 'export const precious = 1;\n', `${mode}: the file is untouched`);
        assert.match(keptReason(report, dir) ?? '', /may be your work \(src\/\)/, `${mode}: the reason names it`);
        assert.ok(branchExists(repo, 'chatoss/new-src'), `${mode}: and so does the branch`);
        assert.equal(report.removed.length, 0);
    }
    // A new file inside a folder that is already tracked is listed as the FILE, and a chat that owns the worktree changes nothing.
    const repo = makeRepo();
    const dir = repo.wt('chatoss/owned-new', 'chatoss-owned-new');
    commit(dir, 'docs/a.md', 'a\n', 'a');
    git(repo.main, 'merge', '--ff-only', 'chatoss/owned-new');
    write(dir, 'docs/new.md', 'unsaved thoughts\n');
    age(dir, 30);
    const chats: JanitorChat[] = [{ id: 'c', projectRoot: repo.main, worktreePath: dir, worktreeBranch: 'chatoss/owned-new', updatedAt: Date.now() - 20 * DAY }];
    const report = await run(repo, { mode: 'manual', chats });
    assert.equal(exists(path.join(dir, 'docs', 'new.md')), true, 'the manual button does not delete it either');
    assert.match(keptReason(report, dir) ?? '', /may be your work \(docs\/new\.md\)/);
    assert.deepEqual(report.clearedChatIds, [], 'and the chat keeps its worktree');
}

console.log('real git — build output and OS litter still go; gitignored files go with the folder (and the page says so)');
{
    const repo = makeRepo();
    const dir = repo.wt('chatoss/generated', 'chatoss-generated');
    commit(dir, '.gitignore', '.env\n*.sqlite\n', 'ignore local state');
    commit(dir, 'packages/app/index.ts', 'x\n', 'a workspace package');
    git(repo.main, 'merge', '--ff-only', 'chatoss/generated');
    write(dir, 'dist/bundle.js', 'x');
    write(dir, 'node_modules/pkg/index.js', 'x');
    write(dir, 'packages/app/target/debug/app', 'x');
    write(dir, '.DS_Store', 'x');
    write(dir, '.env', 'SECRET=1\n'); // ignored: git does not list it, `git worktree remove` takes it with the folder
    write(dir, 'local.sqlite', 'x');
    age(dir, 5);
    const status = git(dir, 'status', '--porcelain', '--untracked-files=normal');
    assert.equal(untrackedPaths(status).every(isDisposableUntracked), true, `setup: every untracked entry git lists is plainly generated (${JSON.stringify(untrackedPaths(status))})`);
    assert.equal(/\.env|sqlite/.test(status), false, 'setup: the ignored files are not listed at all');
    const report = await run(repo);
    assert.equal(report.removed.length, 1, `removed (${JSON.stringify(report.kept)})`);
    assert.equal(exists(dir), false, 'build output, litter AND the ignored .env/.sqlite went with the folder');
}

console.log('real git — status.showUntrackedFiles=no in a user\'s git config cannot hide a new file from the janitor');
{
    const repo = makeRepo();
    git(repo.main, 'config', 'status.showUntrackedFiles', 'no');
    const dir = repo.wt('chatoss/hidden', 'chatoss-hidden');
    commit(dir, 'a.txt', 'a\n', 'a');
    git(repo.main, 'merge', '--ff-only', 'chatoss/hidden');
    write(dir, 'src/hidden.ts', 'precious\n');
    age(dir, 30);
    assert.equal(git(dir, 'status', '--porcelain'), '', 'setup: a plain `git status` says clean');
    const report = await run(repo);
    assert.equal(exists(path.join(dir, 'src', 'hidden.ts')), true, 'the file is still there');
    assert.match(keptReason(report, dir) ?? '', /may be your work/);
}

console.log('real git — a new folder INSIDE a tracked build/ folder, and editor settings, are work (an earlier rule matched any path segment)');
{
    for (const mode of ['auto', 'manual'] as const) {
        const repo = makeRepo();
        const dir = repo.wt('chatoss/tracked-build', 'chatoss-tracked-build');
        commit(dir, 'build/gulpfile.js', 'module.exports = {};\n', 'a tracked build/ folder');
        git(repo.main, 'merge', '--ff-only', 'chatoss/tracked-build');
        write(dir, 'build/release-tools/sign.ts', 'export const key = 1;\n'); // git lists ONE entry: `?? build/release-tools/`
        write(dir, '.vscode/launch.json', '{}\n');
        age(dir, 30);
        assert.deepEqual(untrackedPaths(git(dir, 'status', '--porcelain', '--untracked-files=normal')).sort(), ['.vscode/', 'build/release-tools/'], 'setup: what git lists');
        const report = await run(repo, { mode });
        assert.equal(exists(path.join(dir, 'build', 'release-tools', 'sign.ts')), true, `${mode}: the new folder survives`);
        assert.equal(exists(path.join(dir, '.vscode', 'launch.json')), true, `${mode}: so do the editor settings`);
        assert.match(keptReason(report, dir) ?? '', /may be your work/);
        assert.ok(branchExists(repo, 'chatoss/tracked-build'), `${mode}: and the branch`);
    }
}

console.log('real git — a clean parent is NOT removed while a worktree inside it stays (git would take its edits along)');
{
    const repo = makeRepo();
    const parent = repo.wt('chatoss/outer', 'chatoss-outer');
    git(repo.main, 'merge', '--ff-only', 'chatoss/outer');
    const nested = path.join(parent, '.chatoss', 'worktrees', 'chatoss-inner');
    fs.mkdirSync(path.dirname(nested), { recursive: true });
    git(parent, 'worktree', 'add', '-q', '-b', 'chatoss/inner', nested, 'main');
    write(nested, 'shared.txt', 'unsaved edit inside the nested worktree\n');
    age(nested, 30);
    age(parent, 30);
    assert.equal(git(parent, 'status', '--porcelain'), '', 'setup: git sees the PARENT as clean — `.chatoss/` is excluded — so only the janitor can protect the nested edit');
    // The PLAN already leaves the parent out, so the dialog never offers a removal that cannot happen…
    const planned = await planJanitor({ root: repo.main, chats: [], leases: {} }, realPorts());
    assert.equal(planned.removals.some((r) => r.name === 'chatoss-outer'), false, 'the plan does not list the parent for removal');
    assert.match(planned.kept.find((k) => k.name === 'chatoss-outer')?.reason ?? '', /chatoss-inner is inside it and is staying/, '…and says why it stays');
    // …and the apply step would refuse it anyway (a second, independent guard).
    const report = await run(repo);
    assert.equal(exists(parent), true, 'the parent stays');
    assert.equal(fs.readFileSync(path.join(nested, 'shared.txt'), 'utf8'), 'unsaved edit inside the nested worktree\n', 'and the nested edit survives');
    assert.match(keptReason(report, parent) ?? '', /chatoss-inner is inside it and is staying/);
    assert.match(keptReason(report, nested) ?? '', /uncommitted/);
    assert.equal(report.removed.length, 0);

    // Three deep: the middle one is blocked by the inner one, so the outer one — which holds the middle — stays too.
    const repo3 = makeRepo();
    const outer = repo3.wt('chatoss/o', 'chatoss-o');
    git(repo3.main, 'merge', '--ff-only', 'chatoss/o');
    const middle = path.join(outer, '.chatoss', 'worktrees', 'chatoss-m');
    fs.mkdirSync(path.dirname(middle), { recursive: true });
    git(outer, 'worktree', 'add', '-q', '-b', 'chatoss/m', middle, 'main');
    const inner = path.join(middle, '.chatoss', 'worktrees', 'chatoss-i');
    fs.mkdirSync(path.dirname(inner), { recursive: true });
    git(middle, 'worktree', 'add', '-q', '-b', 'chatoss/i', inner, 'main');
    write(inner, 'shared.txt', 'deep edit\n');
    for (const d of [inner, middle, outer]) age(d, 30);
    const deepPlan = await planJanitor({ root: repo3.main, chats: [], leases: {} }, realPorts());
    assert.deepEqual(deepPlan.removals.map((r) => r.name), [], 'the plan lists none of the three: the cascade happens at PLAN time');
    const deep = await run(repo3);
    assert.equal(deep.removed.length, 0, `nothing is removed (${JSON.stringify(deep.removed.map((r) => r.name))})`);
    assert.ok(exists(outer) && exists(middle) && exists(inner));
    assert.equal(fs.readFileSync(path.join(inner, 'shared.txt'), 'utf8'), 'deep edit\n');
    assert.match(keptReason(deep, outer) ?? '', /inside it and is staying/, 'the demotion cascades upward');

    // The same thing happening AFTER the plan: both were clean when planned, then the inner one gets an edit.
    const repo2 = makeRepo();
    const parent2 = repo2.wt('chatoss/outer2', 'chatoss-outer2');
    git(repo2.main, 'merge', '--ff-only', 'chatoss/outer2');
    const nested2 = path.join(parent2, '.chatoss', 'worktrees', 'chatoss-inner2');
    fs.mkdirSync(path.dirname(nested2), { recursive: true });
    git(parent2, 'worktree', 'add', '-q', '-b', 'chatoss/inner2', nested2, 'main');
    age(nested2, 30);
    age(parent2, 30);
    const ports = realPorts();
    const plan = await planJanitor({ root: repo2.main, chats: [], leases: {} }, ports);
    assert.deepEqual(plan.removals.map((r) => r.name), ['chatoss-inner2', 'chatoss-outer2'], 'setup: both are planned, the inner one first');
    write(nested2, 'shared.txt', 'late edit\n');
    const late = await applyJanitorPlan(plan, ports);
    assert.equal(late.removed.length, 0, 'the inner removal backs off, so the outer one must too');
    assert.equal(fs.readFileSync(path.join(nested2, 'shared.txt'), 'utf8'), 'late edit\n');
    assert.match(keptReason(late, nested2) ?? '', /changed while cleaning/);
    assert.match(keptReason(late, parent2) ?? '', /chatoss-inner2 is inside it and is staying/);
}

console.log('real git — an orphan chatoss/ branch is deleted only when its commits live somewhere else too');
{
    const repo = makeRepo();
    git(repo.main, 'branch', 'chatoss/merged-orphan', 'main');
    git(repo.main, 'branch', 'chatoss/unique-orphan', 'main');
    onBranch(repo, 'chatoss/unique-orphan', (dir) => commit(dir, 'precious.txt', 'the only copy\n', 'work that exists on this branch alone'));
    const uniqueTip = git(repo.main, 'rev-parse', 'chatoss/unique-orphan');
    git(repo.main, 'branch', 'chatoss/pushed-orphan', 'main');
    onBranch(repo, 'chatoss/pushed-orphan', (dir) => {
        commit(dir, 'pushed.txt', 'also on origin\n', 'pushed work');
        git(dir, 'push', '-q', 'origin', 'chatoss/pushed-orphan');
    });
    // Squash-merged and then abandoned: ancestry cannot see it, so it stays — a stale ref costs nothing, a wrong delete costs work.
    git(repo.main, 'branch', 'chatoss/squashed-orphan', 'main');
    onBranch(repo, 'chatoss/squashed-orphan', (dir) => commit(dir, 'sq.txt', 'sq\n', 'squashed later'));
    git(repo.main, 'merge', '--squash', 'chatoss/squashed-orphan');
    git(repo.main, 'commit', '-q', '-m', 'squash it (#30)');
    const report = await run(repo);
    assert.equal(branchExists(repo, 'chatoss/merged-orphan'), false, 'merged into main → deleted');
    assert.equal(branchExists(repo, 'chatoss/pushed-orphan'), false, 'its commits are on origin too → deleted');
    assert.equal(branchExists(repo, 'chatoss/unique-orphan'), true, 'the only copy of a commit is NEVER deleted');
    assert.equal(git(repo.main, 'rev-parse', 'chatoss/unique-orphan'), uniqueTip, 'and it still points where it did');
    assert.ok(report.keptBranches.some((b) => b.branch === 'chatoss/unique-orphan' && /no other branch/.test(b.reason)), `the report says why (${JSON.stringify(report.keptBranches)})`);
    assert.equal(branchExists(repo, 'chatoss/squashed-orphan'), true, 'a squash-merged orphan stays');
    assert.deepEqual(report.deletedBranches.map((b) => b.branch).sort(), ['chatoss/merged-orphan', 'chatoss/pushed-orphan']);
}

console.log('real git — orphan branches at one unique tip never delete each other (the "stacked worktrees" shape)');
{
    type Plan = Awaited<ReturnType<typeof planJanitor>>;
    const stacked = (names: string[]): { repo: Repo; tip: string } => {
        const repo = makeRepo();
        git(repo.main, 'branch', names[0], 'main');
        onBranch(repo, names[0], (d) => commit(d, 'only-here.txt', 'unpushed work\n', 'unpushed work'));
        for (const name of names.slice(1)) git(repo.main, 'branch', name, names[0]); // made from it, no commit of its own
        return { repo, tip: git(repo.main, 'rev-parse', names[0]) };
    };
    const survivors = (repo: Repo, tip: string): string[] =>
        git(repo.main, 'for-each-ref', '--contains', tip, '--format=%(refname:short)', 'refs/heads/').split('\n').filter(Boolean);

    for (const names of [['chatoss/base-work', 'chatoss/stacked'], ['chatoss/a', 'chatoss/b', 'chatoss/c']]) {
        const { repo, tip } = stacked(names);
        const ports = realPorts();
        const plan = await planJanitor({ root: repo.main, chats: [], leases: {} }, ports);
        assert.equal(plan.branchDeletions.length, names.length - 1, `${names.length} branches at one tip: all but one may go`);
        assert.equal(plan.keptBranches.length, 1, 'the last one stays — it is now the only ref to those commits');
        assert.match(plan.keptBranches[0].reason, /no other branch/);
        const report = await applyJanitorPlan(plan, ports);
        assert.equal(report.deletedBranches.length, names.length - 1);
        assert.equal(survivors(repo, tip).length, 1, `the unpushed commit is still on a branch (${survivors(repo, tip)})`);
        assert.ok(gitMaybe(repo.main, 'cat-file', '-e', `${tip}^{commit}`));
    }

    // Apply does not trust the plan's "somewhere else" either: it is asked again at the moment of deletion, when the
    // other holder may already be gone. A plan that names BOTH (hand-made here — it is what the older planner produced) still keeps one.
    const { repo, tip } = stacked(['chatoss/base-work', 'chatoss/stacked']);
    const forged: Plan = {
        mainRoot: repo.main,
        mode: 'auto',
        removals: [],
        branchDeletions: [
            { branch: 'chatoss/base-work', tip, basis: 'elsewhere', reason: 'also elsewhere' },
            { branch: 'chatoss/stacked', tip, basis: 'elsewhere', reason: 'also elsewhere' },
        ],
        kept: [],
        keptBranches: [],
        foreign: [],
        uninspected: 0,
    };
    const forgedReport = await applyJanitorPlan(forged, realPorts());
    assert.equal(forgedReport.deletedBranches.length, 1, 'one of the two goes');
    assert.equal(forgedReport.keptBranches.length, 1, 'the other is kept, with its reason');
    assert.match(forgedReport.keptBranches[0].reason, /no other ref/);
    assert.equal(survivors(repo, tip).length, 1);
}

console.log('real git — an orphan whose only other holder is a branch leaving WITH its worktree is kept');
{
    const repo = makeRepo();
    const dir = repo.wt('chatoss/x', 'chatoss-x');
    const c1 = commit(dir, 'x1.txt', 'one\n', 'c1');
    commit(dir, 'x2.txt', 'two\n', 'c2');
    git(repo.main, 'branch', 'chatoss/y', c1); // an orphan sitting on x's first commit
    git(repo.main, 'merge', '--squash', 'chatoss/x');
    git(repo.main, 'commit', '-q', '-m', 'squash x'); // x's CONTENT is in main; its commits are on x alone
    age(dir, 30);
    const ports = realPorts();
    const plan = await planJanitor({ root: repo.main, chats: [], leases: {} }, ports);
    assert.deepEqual(plan.removals.map((r) => r.deleteBranch), ['chatoss/x'], 'setup: the worktree and its branch go');
    assert.deepEqual(plan.branchDeletions.map((b) => b.branch), [], 'y is NOT planned: the only other holder of its commit is the branch being deleted');
    assert.ok(plan.keptBranches.some((b) => b.branch === 'chatoss/y'));
    await applyJanitorPlan(plan, ports);
    assert.ok(branchExists(repo, 'chatoss/y'), 'y survives');
    assert.equal(gitMaybe(repo.main, 'cat-file', '-e', `${c1}^{commit}`), true);
}

console.log('real git — a change git patch-id cannot tell from another (whitespace) is NOT "already merged"');
{
    const repo = makeRepo();
    commit(repo.main, 'job.py', 'if ready:\n    start()\nfinish()\n', 'a python file');
    const dir = repo.wt('chatoss/indent', 'chatoss-indent');
    commit(dir, 'job.py', 'if ready:\n    start()\n    finish()\n', 'finish() now runs only when ready');
    const landed = commit(repo.main, 'job.py', 'if ready:\n    start()\n        finish()\n', 'an unrelated edit that indents finish() further');
    const mb = git(repo.main, 'merge-base', 'main', 'chatoss/indent');
    assert.equal(patchIdOf(repo.main, ['diff', mb, 'chatoss/indent']), patchIdOf(repo.main, ['show', '--format=', landed]), 'setup: git patch-id (which ignores whitespace) calls these two different changes the same');
    assert.equal(gitMaybe(repo.main, 'merge-base', '--is-ancestor', 'chatoss/indent', 'main'), false, 'setup: not an ancestor merge');
    age(dir, 5);
    const report = await run(repo);
    assert.equal(exists(dir), true, 'the branch\'s work is NOT in main, so the folder stays');
    assert.ok(branchExists(repo, 'chatoss/indent'));
    assert.match(keptReason(report, dir) ?? '', /not in/);
    assert.equal(git(dir, 'show', 'HEAD:job.py'), 'if ready:\n    start()\n    finish()', 'the commit is intact');
}

console.log('real git — two different binary edits of one file are not the same change');
{
    const repo = makeRepo();
    fs.writeFileSync(path.join(repo.main, 'blob.bin'), Buffer.from([0, 1, 2, 3, 0, 0, 9]));
    git(repo.main, 'add', '-A');
    git(repo.main, 'commit', '-q', '-m', 'a binary file');
    const dir = repo.wt('chatoss/bin', 'chatoss-bin');
    fs.writeFileSync(path.join(dir, 'blob.bin'), Buffer.from([0, 1, 2, 3, 0, 0, 10]));
    git(dir, 'add', '-A');
    git(dir, 'commit', '-q', '-m', 'binary edit A');
    fs.writeFileSync(path.join(repo.main, 'blob.bin'), Buffer.from([0, 7, 7, 7, 0, 0, 11]));
    git(repo.main, 'add', '-A');
    git(repo.main, 'commit', '-q', '-m', 'binary edit B');
    age(dir, 5);
    const report = await run(repo);
    assert.equal(exists(dir), true, 'edit A is not in main');
    assert.match(keptReason(report, dir) ?? '', /not in/);
}

console.log('real git — a branch whose net change is nothing (a commit and its revert) has nothing left to lose');
{
    const repo = makeRepo();
    const dir = repo.wt('chatoss/noop', 'chatoss-noop');
    commit(dir, 'tmp.txt', 'x\n', 'add a file');
    git(dir, 'rm', '-q', 'tmp.txt');
    git(dir, 'commit', '-q', '-m', 'and take it out again');
    commit(repo.main, 'other.txt', lines(11, 'other'), 'main moves on');
    assert.equal(gitMaybe(repo.main, 'merge-base', '--is-ancestor', 'chatoss/noop', 'main'), false, 'setup: not an ancestor merge');
    age(dir, 5);
    const report = await run(repo);
    assert.equal(report.removed.length, 1, `removed (${JSON.stringify(report.kept)})`);
}

console.log('real git — removing worktrees never prunes ANOTHER worktree\'s registration (an unmounted drive is not a deleted worktree)');
{
    const repo = makeRepo();
    const external = path.join(TMP, `external-wt-${repoCount}`);
    git(repo.main, 'worktree', 'add', '-q', '--detach', external, 'main');
    fs.rmSync(external, { recursive: true, force: true }); // "the drive is not mounted right now"
    const dir = repo.wt('chatoss/going', 'chatoss-going');
    git(repo.main, 'merge', '--ff-only', 'chatoss/going');
    age(dir, 5);
    assert.ok(git(repo.main, 'worktree', 'list', '--porcelain').includes(external), 'setup: the missing folder is still registered');
    const report = await run(repo);
    assert.equal(report.removed.length, 1);
    assert.ok(git(repo.main, 'worktree', 'list', '--porcelain').includes(external), 'its registration is still there afterwards');
    assert.equal(report.foreignCount, 1);
}

console.log('real git — a git call that timed out is "unknown" even when it printed nothing and said exit 0');
{
    const repo = makeRepo();
    const dir = repo.wt('chatoss/slow', 'chatoss-slow');
    git(repo.main, 'merge', '--ff-only', 'chatoss/slow');
    age(dir, 30);
    const real = realPorts();
    const ports = realPorts({
        // An empty `git status` looks exactly like a clean tree, so only the timeout flag can say otherwise.
        exec: (command, cwd, timeoutMs) => (/status --porcelain/.test(command) ? Promise.resolve({ exit_code: 0, stdout: '', stderr: '', timed_out: true }) : real.exec(command, cwd, timeoutMs)),
    });
    const report = await run(repo, {}, ports);
    assert.equal(report.removed.length, 0, 'a status that timed out is not "clean"');
    assert.equal(exists(dir), true);
    assert.match(keptReason(report, dir) ?? '', /status/);
}

// ── a plan is minutes old ────────────────────────────────────────────────────
console.log('real git — a plan is applied minutes after it was made: what changed in between is re-checked, and a change keeps the worktree');
{
    interface Ctx {
        repo: Repo;
        dir: string;
        branch: string;
    }
    const stale = async (
        name: string,
        opts: { chats?: (c: Ctx) => JanitorChat[]; mode?: 'auto' | 'manual'; between?: (c: Ctx) => void; live?: (c: Ctx) => JanitorLiveState | null; ports?: (c: Ctx) => Partial<JanitorPorts> } = {},
    ): Promise<Ctx & { plan: Awaited<ReturnType<typeof planJanitor>>; report: JanitorReport }> => {
        const repo = makeRepo();
        const branch = `chatoss/${name}`;
        const dir = repo.wt(branch, `chatoss-${name}`);
        commit(dir, `${name}.txt`, 'x\n', name);
        git(repo.main, 'merge', '--ff-only', branch);
        age(dir, 30);
        const ctx: Ctx = { repo, dir, branch };
        const ports = realPorts({ ...(opts.ports?.(ctx) ?? {}), ...(opts.live ? { live: () => opts.live!(ctx) } : {}) });
        const plan = await planJanitor({ root: repo.main, mode: opts.mode, chats: opts.chats?.(ctx) ?? [], leases: {} }, ports);
        opts.between?.(ctx);
        return { ...ctx, plan, report: await applyJanitorPlan(plan, ports) };
    };
    const chat = (c: Ctx, updatedAt: number): JanitorChat => ({ id: 'c', projectRoot: c.repo.main, worktreePath: c.dir, worktreeBranch: c.branch, updatedAt });
    const quiet = (): JanitorLiveState => ({ chats: [], activePaths: [] });

    const control = await stale('control', { live: quiet });
    assert.equal(control.plan.removals.length, 1, 'setup: planned');
    assert.equal(control.plan.removals[0].branchTip, git(control.repo.main, 'rev-parse', 'main'), 'the plan pins the branch tip');
    assert.equal(control.report.removed.length, 1, 'control: with nothing changed it is removed');
    assert.equal(control.report.deletedBranches[0]?.sha, control.plan.removals[0].branchTip, 'and the deleted tip in the report is the pinned one');

    const active = await stale('active', { live: (c) => ({ chats: [], activePaths: [c.dir] }) });
    assert.equal(active.report.removed.length, 0);
    assert.ok(exists(active.dir));
    assert.match(keptReason(active.report, active.dir) ?? '', /became active/);

    const claimed = await stale('claimed', { live: (c) => ({ chats: [chat(c, Date.now() - 30 * DAY)], activePaths: [] }) });
    assert.equal(claimed.report.removed.length, 0, 'a chat that now points at the worktree — even an old one the plan did not know about — keeps it');
    assert.ok(exists(claimed.dir));
    assert.match(keptReason(claimed.report, claimed.dir) ?? '', /chat started using it/);

    const resumed = await stale('resumed', {
        chats: (c) => [chat(c, Date.now() - 20 * DAY)],
        live: (c) => ({ chats: [chat(c, Date.now() - 60_000)], activePaths: [] }),
    });
    assert.equal(resumed.plan.removals.length, 1, 'setup: planned (the owning chat was idle 20 days)');
    assert.equal(resumed.report.removed.length, 0, 'the chat was used a minute ago, while the list sat open');
    assert.ok(exists(resumed.dir));
    assert.deepEqual(resumed.report.clearedChatIds, []);

    const idle = await stale('idle', { chats: (c) => [chat(c, Date.now() - 20 * DAY)], live: (c) => ({ chats: [chat(c, Date.now() - 20 * DAY)], activePaths: [] }) });
    assert.equal(idle.report.removed.length, 1, 'control: the same idle owner, unchanged, lets the folder go');
    assert.deepEqual(idle.report.clearedChatIds, ['c']);
    assert.ok(branchExists(idle.repo, idle.branch), 'and its branch stays');

    // The manual button's plan uses the manual idle window; applying it must judge the chat by THAT window, not the automatic one.
    const manual = await stale('manual-owner', { mode: 'manual', chats: (c) => [chat(c, Date.now() - 2 * DAY)], live: (c) => ({ chats: [chat(c, Date.now() - 2 * DAY)], activePaths: [] }) });
    assert.equal(manual.plan.mode, 'manual');
    assert.equal(manual.report.removed.length, 1, 'a chat idle two days is fine for the manual button (the dialog was confirmed)');

    const unknownLive = await stale('unknown-live', { live: () => null });
    assert.equal(unknownLive.report.removed.length, 0, 'when the app cannot say which chats are open, nothing is removed');
    assert.match(keptReason(unknownLive.report, unknownLive.dir) ?? '', /could not tell which chats/);
    assert.ok(exists(unknownLive.dir));

    const moved = await stale('moved', {
        live: quiet,
        between: (c) => void commit(c.dir, 'late.txt', 'work made after the plan\n', 'a commit after the plan'),
    });
    assert.equal(moved.report.removed.length, 0, 'the branch gained a commit the verdict never saw');
    assert.match(keptReason(moved.report, moved.dir) ?? '', /branch changed/);
    assert.equal(fs.readFileSync(path.join(moved.dir, 'late.txt'), 'utf8'), 'work made after the plan\n');
    assert.ok(branchExists(moved.repo, moved.branch));

    const newSource = await stale('new-source', { live: quiet, between: (c) => write(c.dir, 'src/late.ts', 'export {};\n') });
    assert.equal(newSource.report.removed.length, 0, 'a new source file appeared after the plan saw a clean tree');
    assert.match(keptReason(newSource.report, newSource.dir) ?? '', /may be your work/);
    assert.ok(exists(path.join(newSource.dir, 'src', 'late.ts')));

    const newBuild = await stale('new-build', { live: quiet, between: (c) => write(c.dir, 'dist/x.js', 'x') });
    assert.equal(newBuild.report.removed.length, 0, 'even plain build output that appeared after the plan is left for the next pass (the plan did not cover it)');
    assert.match(keptReason(newBuild.report, newBuild.dir) ?? '', /after the plan/);

    const tracked = await stale('tracked-edit', { live: quiet, between: (c) => write(c.dir, 'tracked-edit.txt', 'edited after the plan\n') });
    assert.equal(tracked.report.removed.length, 0);
    assert.match(keptReason(tracked.report, tracked.dir) ?? '', /changed while cleaning/);

    const cannotList = await stale('cannot-list', {
        live: quiet,
        ports: () => {
            let calls = 0;
            return {
                listWorktrees: async (root) => {
                    if (++calls > 1) throw new Error('git is busy');
                    return listWorktrees(root);
                },
            };
        },
    });
    assert.equal(cannotList.report.removed.length, 0, 'if the repo\'s worktrees cannot be listed at apply time, nothing is removed');
    assert.match(keptReason(cannotList.report, cannotList.dir) ?? '', /could not list/);

    // Orphan branches get the same treatment: a branch that gained a commit, or that a chat took up, is kept.
    const orphanRepo = makeRepo();
    git(orphanRepo.main, 'branch', 'chatoss/orphan-a', 'main');
    git(orphanRepo.main, 'branch', 'chatoss/orphan-b', 'main');
    const orphanPorts = realPorts({ live: () => ({ chats: [{ id: 'z', projectRoot: orphanRepo.main, worktreePath: null, lastWorktreeBranch: 'chatoss/orphan-b', updatedAt: Date.now() }], activePaths: [] }) });
    const orphanPlan = await planJanitor({ root: orphanRepo.main, chats: [], leases: {} }, orphanPorts);
    assert.deepEqual(orphanPlan.branchDeletions.map((b) => b.branch).sort(), ['chatoss/orphan-a', 'chatoss/orphan-b'], 'setup: both are planned');
    onBranch(orphanRepo, 'chatoss/orphan-a', (d) => commit(d, 'late.txt', 'late\n', 'a commit after the plan'));
    const orphanReport = await applyJanitorPlan(orphanPlan, orphanPorts);
    assert.equal(orphanReport.deletedBranches.length, 0, 'neither orphan is deleted');
    assert.ok(branchExists(orphanRepo, 'chatoss/orphan-a') && branchExists(orphanRepo, 'chatoss/orphan-b'));
    assert.ok(orphanReport.keptBranches.some((b) => b.branch === 'chatoss/orphan-a' && /changed after the plan/.test(b.reason)));
    assert.ok(orphanReport.keptBranches.some((b) => b.branch === 'chatoss/orphan-b' && /chat started using it/.test(b.reason)));
}

console.log('real git — a commit made in a detached or review checkout AFTER the plan leaves the tree clean: HEAD is pinned, and the ref that held it is asked again');
{
    const quiet = (): JanitorLiveState => ({ chats: [], activePaths: [] });
    const detached = (repo: Repo, name: string, sha: string): string => {
        const dir = path.join(repo.main, '.chatoss', 'worktrees', name);
        fs.mkdirSync(path.dirname(dir), { recursive: true });
        git(repo.main, 'worktree', 'add', '-q', '--detach', dir, sha);
        age(dir, 30);
        return dir;
    };

    // (a) a plain detached checkout (merged: HEAD is main's tip, so it is "on another ref")
    const repo = makeRepo();
    const mainTip = git(repo.main, 'rev-parse', 'main');
    const dir = detached(repo, 'experiment', mainTip);
    const ports = realPorts({ live: quiet });
    const plan = await planJanitor({ root: repo.main, chats: [], leases: {} }, ports);
    assert.equal(plan.removals.length, 1, 'setup: planned');
    assert.equal(plan.removals[0].headSha, mainTip, 'the plan pins the worktree\'s HEAD (a detached checkout has no branch to pin)');
    commit(dir, 'late.txt', 'made after the plan\n', 'a commit on a detached HEAD'); // the tree is CLEAN again afterwards
    const report = await applyJanitorPlan(plan, ports);
    assert.equal(report.removed.length, 0, 'removing it would have taken the only copy of that commit');
    assert.match(keptReason(report, dir) ?? '', /commit changed/);
    assert.equal(fs.readFileSync(path.join(dir, 'late.txt'), 'utf8'), 'made after the plan\n');

    // (b) control: nothing changed → it goes
    const repoB = makeRepo();
    const dirB = detached(repoB, 'experiment', git(repoB.main, 'rev-parse', 'main'));
    assert.equal((await run(repoB)).removed.length, 1, 'control: with nothing changed the detached checkout is removed');
    assert.equal(exists(dirB), false);

    // (c) the ref that made the commit "safe" is deleted while the list is open
    const repoC = makeRepo();
    git(repoC.main, 'branch', 'side', 'main');
    onBranch(repoC, 'side', (d) => commit(d, 'side.txt', 'on a side branch\n', 'side work'));
    const sideTip = git(repoC.main, 'rev-parse', 'side');
    const dirC = detached(repoC, 'on-side', sideTip);
    const portsC = realPorts({ live: quiet });
    const planC = await planJanitor({ root: repoC.main, chats: [], leases: {} }, portsC);
    assert.equal(planC.removals.length, 1, 'setup: planned — the commit is on branch side');
    git(repoC.main, 'branch', '-D', 'side');
    const reportC = await applyJanitorPlan(planC, portsC);
    assert.equal(reportC.removed.length, 0, 'the commit is now on no ref: the checkout is the only thing that holds it');
    assert.match(keptReason(reportC, dirC) ?? '', /no longer on any other ref/);
    assert.ok(exists(dirC));

    // (d) a review checkout, same story
    const repoD = makeRepo();
    const shaD = commit(repoD.main, 'pr40.txt', 'pr 40\n', 'PR 40 head');
    git(repoD.main, 'update-ref', 'refs/chatoss/pr/40', shaD);
    git(repoD.main, 'reset', '-q', '--hard', 'HEAD~1');
    const dirD = detached(repoD, 'pr-40-review', shaD);
    const portsD = realPorts({ live: quiet });
    const planD = await planJanitor({ root: repoD.main, chats: [], leases: {} }, portsD);
    assert.equal(planD.removals.length, 1, 'setup: the stale review checkout is planned');
    assert.equal(planD.removals[0].headSha, shaD);
    commit(dirD, 'late.txt', 'a commit made in the review checkout\n', 'oops');
    const reportD = await applyJanitorPlan(planD, portsD);
    assert.equal(reportD.removed.length, 0, 'a review checkout that gained a commit is kept');
    assert.match(keptReason(reportD, dirD) ?? '', /commit changed/);
}

console.log('real git — apply only ever removes a ChatOSS-made worktree that git still lists (a hand-made plan cannot widen what may go)');
{
    type Plan = Awaited<ReturnType<typeof planJanitor>>;
    const repo = makeRepo();
    const claude = path.join(repo.main, '.claude', 'worktrees', 'agent-1');
    fs.mkdirSync(path.dirname(claude), { recursive: true });
    git(repo.main, 'worktree', 'add', '-q', '--detach', claude, 'main');
    const stray = path.join(repo.main, '.chatoss', 'worktrees', 'not-a-worktree'); // a folder under the right parent that git never registered
    fs.mkdirSync(stray, { recursive: true });
    fs.writeFileSync(path.join(stray, 'notes.txt'), 'someone\'s file\n');
    const mainTip = git(repo.main, 'rev-parse', 'main');
    const forgedRemoval = (dir: string, name: string): Plan['removals'][number] => ({
        path: dir, name, branch: null, kind: 'detached', force: false, deleteBranch: null, branchTip: null, headSha: mainTip, clearChatIds: [], reason: 'forged',
    });
    const forged: Plan = {
        mainRoot: repo.main,
        mode: 'auto',
        removals: [forgedRemoval(claude, 'agent-1'), forgedRemoval(repo.main, 'proj'), forgedRemoval(stray, 'not-a-worktree')],
        branchDeletions: [],
        kept: [],
        keptBranches: [],
        foreign: [],
        uninspected: 0,
    };
    const report = await applyJanitorPlan(forged, realPorts({ live: () => ({ chats: [], activePaths: [] }) }));
    assert.equal(report.removed.length, 0, 'none of the three may be removed');
    assert.equal(report.kept.length, 3, 'each is reported with its reason');
    assert.ok(exists(claude), 'another tool\'s worktree is untouched');
    assert.ok(exists(path.join(repo.main, '.git')) && exists(path.join(repo.main, 'shared.txt')), 'the main checkout is untouched');
    assert.ok(exists(path.join(stray, 'notes.txt')), 'a folder git does not list is untouched');
    assert.match(keptReason(report, claude) ?? '', /not a worktree ChatOSS made/);
    assert.match(keptReason(report, repo.main) ?? '', /not a worktree ChatOSS made/);
    assert.match(keptReason(report, stray) ?? '', /does not list it/);
}

console.log('real git — an AUTOMATIC plan judges an owning chat by the automatic idle window when it is applied (not the manual one)');
{
    const repo = makeRepo();
    const branch = 'chatoss/auto-window';
    const dir = repo.wt(branch, 'chatoss-auto-window');
    commit(dir, 'a.txt', 'a\n', 'a');
    git(repo.main, 'merge', '--ff-only', branch);
    age(dir, 30);
    const chatAt = (updatedAt: number): JanitorChat => ({ id: 'c', projectRoot: repo.main, worktreePath: dir, worktreeBranch: branch, updatedAt });
    let liveChat = chatAt(Date.now() - 20 * DAY);
    const ports = realPorts({ live: () => ({ chats: [liveChat], activePaths: [] }) });
    const plan = await planJanitor({ root: repo.main, chats: [liveChat], leases: {} }, ports);
    assert.equal(plan.mode, 'auto');
    assert.equal(plan.removals.length, 1, 'setup: planned — the owning chat was idle 20 days');
    liveChat = chatAt(Date.now() - 2 * DAY); // used two days ago: inside the automatic 7-day window, outside the manual 1-day one
    const report = await applyJanitorPlan(plan, ports);
    assert.equal(report.removed.length, 0, 'two days is not idle enough for an automatic sweep');
    assert.match(keptReason(report, dir) ?? '', /chat started using it/);
    assert.ok(exists(dir));
}

fs.rmSync(TMP, { recursive: true, force: true });
console.log('\nAll worktreeJanitor tests passed.');
