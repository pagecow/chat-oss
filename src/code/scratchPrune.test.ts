// Tests for the scratch expiry scheduler (pruneScratchIfDue in src/code/scratchpad.ts).
//
// Run: npx tsx src/code/scratchPrune.test.ts
//
// The Rust half (storage.rs) is tested by `cargo test`; this is the decision half: how old an entry
// must be, how often we check, that two engines in one tick do not both scan, and that nothing here
// can throw into a turn.

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
    SCRATCH_MAX_AGE_DAYS,
    SCRATCH_OVER_CAP_AGE_DAYS,
    SCRATCH_PRUNE_INTERVAL_MS,
    SCRATCH_SOFT_CAP_BYTES,
    SCRATCH_STATE_KEY,
    lastScratchRun,
    pruneScratchIfDue,
    scratchAgeDays,
    scratchOwnedByProject,
    type GitAnswer,
    type ScratchPruneDeps,
} from './scratchpad';

const memory = (initial: Record<string, string> = {}) => {
    const data = new Map(Object.entries(initial));
    return { data, getItem: (k: string) => data.get(k) ?? null, setItem: (k: string, v: string) => void data.set(k, v) };
};

const makeDeps = (over: Partial<ScratchPruneDeps> & { size?: number | null; time?: { now: number } } = {}) => {
    const calls: { sized: string[]; pruned: Array<{ root: string; days: number }> } = { sized: [], pruned: [] };
    const time = over.time ?? { now: 10_000_000_000 };
    const storage = over.storage === undefined ? memory() : over.storage;
    const deps: ScratchPruneDeps = {
        pathSize: async (path) => {
            calls.sized.push(path);
            return over.size === undefined ? 500 * 1024 ** 2 : over.size;
        },
        scratchPrune: async (root, days) => {
            calls.pruned.push({ root, days });
            return { exists: true, removedCount: 3, removedBytes: 123_456 };
        },
        storage,
        now: () => time.now,
        ...over,
    };
    return { deps, calls, time, storage };
};

console.log('scratchAgeDays — how old before an entry goes');
{
    assert.equal(scratchAgeDays(0), SCRATCH_MAX_AGE_DAYS);
    assert.equal(scratchAgeDays(SCRATCH_SOFT_CAP_BYTES), SCRATCH_MAX_AGE_DAYS, 'exactly at the cap is still normal');
    assert.equal(scratchAgeDays(SCRATCH_SOFT_CAP_BYTES + 1), SCRATCH_OVER_CAP_AGE_DAYS, 'over the cap trims hard');
    assert.equal(SCRATCH_MAX_AGE_DAYS, 21);
    assert.equal(SCRATCH_OVER_CAP_AGE_DAYS, 3);
}

console.log('pruneScratchIfDue — the happy path');
{
    const { deps, calls } = makeDeps();
    const run = await pruneScratchIfDue('/work/proj', deps);
    assert.deepEqual(calls.sized, ['/work/proj/tmp/scratch'], 'the scratch folder is measured');
    assert.deepEqual(calls.pruned, [{ root: '/work/proj', days: 21 }], 'a normal-size folder expires at 21 days');
    assert.equal(run?.removedCount, 3);
    assert.equal(run?.removedBytes, 123_456);
    assert.equal(run?.days, 21);
    assert.equal(lastScratchRun(deps.storage, '/work/proj')?.removedBytes, 123_456, 'the run is remembered for the Worktrees page');
}
{
    const { deps, calls } = makeDeps({ size: 5 * 1024 ** 3 });
    const run = await pruneScratchIfDue('/work/proj', deps);
    assert.deepEqual(calls.pruned, [{ root: '/work/proj', days: 3 }], 'a 5 GB folder expires at 3 days');
    assert.equal(run?.days, 3);
    assert.equal(run?.sizeBefore, 5 * 1024 ** 3);
}
{
    const { deps, calls } = makeDeps({ size: null });
    assert.equal(await pruneScratchIfDue('/work/proj', deps), null, 'no scratch folder yet → nothing to do');
    assert.equal(calls.pruned.length, 0, 'and no prune is attempted');
}
{
    const { deps, calls } = makeDeps();
    deps.scratchPrune = async (root, days) => {
        calls.pruned.push({ root, days });
        return { exists: false, removedCount: 0, removedBytes: 0 };
    };
    assert.equal(await pruneScratchIfDue('/work/proj', deps), null, 'the folder vanished between sizing and pruning');
}

console.log('pruneScratchIfDue — throttle');
{
    const { deps, calls, time } = makeDeps();
    await pruneScratchIfDue('/work/proj', deps);
    time.now += 1000;
    assert.equal(await pruneScratchIfDue('/work/proj', deps), null, 'a second turn a second later does nothing');
    assert.equal(calls.sized.length, 1, '…and does not even measure');
    time.now += SCRATCH_PRUNE_INTERVAL_MS;
    assert.notEqual(await pruneScratchIfDue('/work/proj', deps), null, 'due again after the interval');
    assert.equal(calls.sized.length, 2);
    assert.equal((await pruneScratchIfDue('/work/other', deps)) === null, false, 'each project has its own clock');
    time.now -= 10 * SCRATCH_PRUNE_INTERVAL_MS;
    assert.notEqual(await pruneScratchIfDue('/work/proj', deps), null, 'a clock that went backwards does not stall it');
}
{
    // Two engines call in the same tick: only ONE may scan (the slot is claimed before the slow part).
    const { deps, calls } = makeDeps();
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const slow = { ...deps, pathSize: async (path: string) => (calls.sized.push(path), await gate, 1_000) };
    const first = pruneScratchIfDue('/work/proj', slow);
    const second = pruneScratchIfDue('/work/proj', slow);
    release();
    const results = await Promise.all([first, second]);
    assert.equal(calls.sized.length, 1, 'the second caller saw the claimed slot and skipped');
    assert.equal(results.filter((r) => r !== null).length, 1);
}

console.log('pruneScratchIfDue — never throws, never runs without a root');
{
    assert.equal(await pruneScratchIfDue(null, makeDeps().deps), null, 'no project → nothing');
    assert.equal(await pruneScratchIfDue('', makeDeps().deps), null);
    const boom = makeDeps({
        pathSize: async () => {
            throw new Error('bridge gone');
        },
    });
    assert.equal(await pruneScratchIfDue('/work/proj', boom.deps), null, 'a failing measure is swallowed');
    const boom2 = makeDeps();
    boom2.deps.scratchPrune = async () => {
        throw new Error('SCRATCH_REDIRECTED: tmp/scratch does not resolve to a folder inside the project');
    };
    assert.equal(await pruneScratchIfDue('/work/proj', boom2.deps), null, 'a refused prune is swallowed');
    const noStorage = makeDeps({ storage: null });
    assert.notEqual(await pruneScratchIfDue('/work/proj', noStorage.deps), null, 'with no storage it still runs (just unthrottled)');
    const corrupt = makeDeps({ storage: memory({ [SCRATCH_STATE_KEY]: '{{{not json' }) });
    assert.notEqual(await pruneScratchIfDue('/work/proj', corrupt.deps), null, 'corrupt state is ignored');
    assert.equal(lastScratchRun(null, '/work/proj'), null);
}

console.log('pruneScratchIfDue — a project that COMMITS files under tmp/scratch is left alone');
{
    const asked: string[] = [];
    const tracked = makeDeps({
        projectOwnsScratch: async (root) => {
            asked.push(root);
            return true;
        },
    });
    assert.equal(await pruneScratchIfDue('/work/proj', tracked.deps), null, 'tracked files under tmp/scratch → no automatic prune');
    assert.deepEqual(asked, ['/work/proj'], 'git was asked about this project');
    assert.equal(tracked.calls.pruned.length, 0, 'nothing was deleted');

    const clean = makeDeps({ projectOwnsScratch: async () => false });
    assert.notEqual(await pruneScratchIfDue('/work/proj', clean.deps), null, 'nothing tracked → it prunes as usual');
    assert.equal(clean.calls.pruned.length, 1);

    const cannotTell = makeDeps({
        projectOwnsScratch: async () => {
            throw new Error('git ls-files timed out');
        },
    });
    assert.equal(await pruneScratchIfDue('/work/proj', cannotTell.deps), null, 'git could not say → skip this round rather than guess');
    assert.equal(cannotTell.calls.pruned.length, 0);

    const unasked = makeDeps();
    assert.notEqual(await pruneScratchIfDue('/work/proj', unasked.deps), null, 'no tracked-files check wired (a plain call) → unchanged behaviour');
}

console.log('scratchOwnedByProject — committed there, or not gitignored, means it is the project\'s');
{
    const out = (stdout = ''): GitAnswer => ({ exit_code: 0, stdout });
    const code = (exit_code: number): GitAnswer => ({ exit_code, stdout: '' });
    assert.equal(scratchOwnedByProject(out('tmp/scratch/fixture.json\n'), null), true, 'a committed file: the project\'s');
    assert.equal(scratchOwnedByProject(out(), code(0)), false, 'nothing tracked, and git ignores it: disposable');
    assert.equal(scratchOwnedByProject(out(), code(1)), true, 'nothing tracked but NOT ignored: git shows its files as untracked work');
    // 🔴 Exit 128 is git's code for EVERY fatal error: "not a git repository", but also dubious ownership, a damaged `.git` (git
    // walks UP and prints the same "no repository" words), a linked worktree whose admin folder is gone. A repo git cannot read
    // still has its committed files on disk, so no 128 may ever read as "nothing here is anyone's": the round is skipped.
    assert.throws(() => scratchOwnedByProject(code(128), null), /exited 128/, 'not a git repository — or any other fatal error');
    // "cannot tell" is not "no": every one of these must throw so the round is skipped
    assert.throws(() => scratchOwnedByProject({ exit_code: -1, stdout: '', timed_out: true }, null), /timed out/);
    assert.throws(() => scratchOwnedByProject(code(127), null), /exited 127/, 'git missing / not on PATH');
    assert.throws(() => scratchOwnedByProject(out(), null), /not asked/);
    assert.throws(() => scratchOwnedByProject(out(), { exit_code: -1, stdout: '', timed_out: true }), /timed out/);
    assert.throws(() => scratchOwnedByProject(out(), code(128)), /exited 128/, 'check-ignore failing is not "not ignored"');
}

console.log('scratchOwnedByProject — what real git answers (same exit codes on every git we support)');
{
    const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'scratch-own-')));
    const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, XDG_CONFIG_HOME: home, GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0', GIT_AUTHOR_NAME: 'T', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 'T', GIT_COMMITTER_EMAIL: 't@example.com' };
    const askWith = (extraEnv: NodeJS.ProcessEnv, cwd: string, args: string[]): GitAnswer => {
        try {
            return { exit_code: 0, stdout: execFileSync('git', args, { cwd, env: { ...env, ...extraEnv }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }) };
        } catch (error) {
            const failed = error as { status?: number | null; stdout?: string };
            return { exit_code: failed.status ?? 1, stdout: String(failed.stdout ?? '') };
        }
    };
    const ask = (cwd: string, ...args: string[]): GitAnswer => askWith({}, cwd, args);
    const owned = (cwd: string): boolean => {
        const tracked = ask(cwd, 'ls-files', '--', 'tmp/scratch');
        const ignored = tracked.exit_code === 0 && tracked.stdout.trim() === '' ? ask(cwd, 'check-ignore', '-q', '--', 'tmp/scratch') : null;
        return scratchOwnedByProject(tracked, ignored);
    };
    let n = 0;
    const repo = (): string => {
        const dir = path.join(home, `repo-${++n}`);
        fs.mkdirSync(path.join(dir, 'tmp', 'scratch'), { recursive: true });
        fs.writeFileSync(path.join(dir, 'tmp', 'scratch', 'notes.txt'), 'x');
        ask(dir, 'init', '-q');
        return dir;
    };

    const plain = repo();
    assert.equal(owned(plain), true, 'a repo that does not ignore tmp/scratch: its files are untracked work');

    const ignoredDir = repo();
    fs.writeFileSync(path.join(ignoredDir, '.gitignore'), 'tmp/\n');
    assert.equal(owned(ignoredDir), false, 'tmp/ in .gitignore: disposable');

    const excluded = repo();
    fs.appendFileSync(path.join(excluded, '.git', 'info', 'exclude'), 'tmp/scratch/\n');
    assert.equal(owned(excluded), false, '.git/info/exclude counts too');

    const committed = repo();
    fs.writeFileSync(path.join(committed, '.gitignore'), 'tmp/\n');
    ask(committed, 'add', '-f', 'tmp/scratch/notes.txt');
    ask(committed, '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'a checked-in sample');
    assert.equal(owned(committed), true, 'ignored but COMMITTED: the project\'s all the same');

    const noRepo = path.join(home, 'not-a-repo');
    fs.mkdirSync(path.join(noRepo, 'tmp', 'scratch'), { recursive: true });
    assert.equal(ask(noRepo, 'ls-files', '--', 'tmp/scratch').exit_code, 128, 'setup: git says "not a repository" with 128');
    assert.throws(() => owned(noRepo), /exited 128/, 'a plain folder has not declared tmp/scratch disposable either: skipped (the Worktrees page button still clears it)');

    // 🔴 Exit 128 is EVERY fatal error. A repo git cannot read still has its committed files on disk, and must be skipped, not pruned.
    // (0) a repo whose .git is present but DAMAGED — git then walks up and prints the very same "not a git repository (or any of the
    // parent directories)" it prints for a plain folder (a zip tool or a sync client dropping the empty refs/ folders does this):
    const damaged = repo();
    fs.writeFileSync(path.join(damaged, '.gitignore'), 'tmp/\n');
    ask(damaged, 'add', '-f', 'tmp/scratch/notes.txt');
    ask(damaged, '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'a checked-in sample');
    assert.equal(owned(damaged), true, 'setup: while the repo is intact the committed sample is the project\'s');
    fs.rmSync(path.join(damaged, '.git', 'refs'), { recursive: true, force: true });
    assert.equal(ask(damaged, 'ls-files', '--', 'tmp/scratch').exit_code, 128, 'setup: git can no longer read it (exit 128)');
    assert.throws(() => owned(damaged), /exited 128/, 'a damaged repo is not "not a repo": the round is skipped, nothing is pruned');
    // (a) a linked worktree whose admin folder is gone:
    const base = repo();
    ask(base, '-c', 'commit.gpgsign=false', 'commit', '-q', '--allow-empty', '-m', 'base');
    const linked = path.join(home, 'linked-worktree');
    ask(base, 'worktree', 'add', '-q', linked, '-b', 'linked');
    fs.mkdirSync(path.join(linked, 'tmp', 'scratch'), { recursive: true });
    fs.writeFileSync(path.join(linked, 'tmp', 'scratch', 'fixture.txt'), 'committed in the real project');
    assert.equal(owned(linked), true, 'setup: while git can read it, an unignored tmp/scratch is the project\'s');
    fs.rmSync(path.join(base, '.git', 'worktrees', path.basename(linked)), { recursive: true, force: true }); // git names the admin folder after the checkout's folder
    assert.equal(ask(linked, 'ls-files', '--', 'tmp/scratch').exit_code, 128, 'setup: git can no longer read the linked worktree (exit 128)');
    assert.throws(() => owned(linked), /exited 128/, 'a repo git cannot read is skipped, never pruned');
    // (b) dubious ownership (git >= 2.35.2; an older git has no such check and simply reads the repo)
    const foreign = repo();
    fs.writeFileSync(path.join(foreign, '.gitignore'), 'tmp/\n');
    ask(foreign, 'add', '-f', 'tmp/scratch/notes.txt');
    ask(foreign, '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'a checked-in sample');
    const refused = askWith({ GIT_TEST_ASSUME_DIFFERENT_OWNER: '1' }, foreign, ['ls-files', '--', 'tmp/scratch']);
    if (refused.exit_code === 128) {
        assert.throws(() => scratchOwnedByProject(refused, null), /exited 128/, 'dubious ownership: the committed file is still there, so nothing is pruned');
    } else {
        console.log('  (this git predates safe.directory — the dubious-ownership case is skipped)');
    }
    fs.rmSync(home, { recursive: true, force: true });
}

console.log('\nAll scratch-prune tests passed.');
