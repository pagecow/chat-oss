// Run: npx tsx src/lib/aipUpdateCheck.test.ts
//
// Locks the PURE comparison/parsing logic of the GitHub .aip update checker
// (src/lib/aipUpdateCheck.ts). The network helpers (fetchLatestRelease,
// downloadReleaseAsset) are intentionally NOT exercised here — they hit the
// real GitHub API + the Rust download command; the pure functions below are the
// unit-testable core and the ones a regression would silently break (a wrong
// tag comparison would either miss real updates or cry wolf every check).
//
// The module under test imports nothing, so this file loads cleanly under tsx
// with no Vite/Tauri baggage.

import assert from 'node:assert/strict';
import {
    parseGithubRepo,
    parseLatestRelease,
    findAipAsset,
    compareVersions,
    isUpdateAvailable,
    makeSnapshot,
    makeAppJsonSnapshot,
    githubUrlFromRemote,
    parseRepoAppJson,
    isAppJsonUpdateAvailable,
    parseRepoTree,
    describeError,
    type RepoReleaseInfo,
} from './aipUpdateCheck';

let failures = 0;
const ok = (cond: unknown, msg: string) => {
    try {
        assert.ok(cond, msg);
    } catch (err) {
        failures += 1;
        console.error(`  ✗ ${msg}`);
        console.error('    ' + (err as Error).message);
    }
};
const eq = (actual: unknown, expected: unknown, msg: string) => {
    try {
        assert.equal(actual, expected, msg);
    } catch (err) {
        failures += 1;
        console.error(`  ✗ ${msg}`);
        console.error('    ' + (err as Error).message);
    }
};

const aRelease = (overrides: Partial<RepoReleaseInfo> = {}): RepoReleaseInfo => ({
    id: 1001,
    tag: 'v1.0.0',
    publishedAt: '2026-01-01T00:00:00Z',
    commitSha: 'abc123',
    assets: [{ name: 'my-app.aip', url: 'https://github.com/o/r/releases/download/v1.0.0/my-app.aip' }],
    ...overrides,
});

console.log('describeError — the "Update failed: undefined" regression');
{
    // The exact failing input: Tauri's invoke rejects with a plain STRING (the
    // Rust Err(String)), and `(err as Error).message` on a string is undefined —
    // the UI showed "Update failed: undefined" while the real cause was thrown
    // away. describeError must surface the string itself.
    const realConsoleError = console.error;
    console.error = () => {}; // describeError logs the raw error — keep test output clean
    try {
        const tauriStringRejection = 'Download failed (HTTP 404).';
        const msg = describeError(tauriStringRejection);
        ok(msg.includes('Download failed (HTTP 404)'), 'Tauri string rejection surfaces the real cause');
        ok(!msg.includes('undefined'), 'Tauri string rejection never shows "undefined"');

        eq(describeError(new Error('boom')), 'boom', 'Error → its message');
        eq(describeError({ message: 'nested' }), 'nested', '{message} object → its message');
        eq(describeError(''), 'an unknown error occurred (see the console for details)', 'empty string → fallback, never blank');
        eq(describeError(undefined), 'an unknown error occurred (see the console for details)', 'undefined → fallback, never blank');
        eq(describeError(42), '42', 'number → stringified');
        eq(describeError({ code: 500 }), '{"code":500}', 'message-less object → JSON');
    } finally {
        console.error = realConsoleError;
    }
}

console.log('parseGithubRepo — canonical + edge cases');
{
    eq(JSON.stringify(parseGithubRepo('https://github.com/owner/repo')), '{"owner":"owner","repo":"repo"}', 'canonical');
    eq(parseGithubRepo('https://github.com/owner/repo/')?.repo, 'repo', 'trailing slash tolerated');
    eq(parseGithubRepo('https://github.com/Owner.Repo/my.app')?.owner, 'Owner.Repo', 'dots preserved in names');
    eq(parseGithubRepo('https://github.com/owner/repo/releases') , null, '3 segments rejected');
    eq(parseGithubRepo('https://github.com/owner'), null, '1 segment rejected');
    eq(parseGithubRepo('https://gitlab.com/owner/repo'), null, 'non-github host rejected');
    eq(parseGithubRepo('http://github.com/owner/repo'), null, 'http (not https) rejected');
    eq(parseGithubRepo('not a url'), null, 'garbage rejected');
    eq(parseGithubRepo(''), null, 'empty rejected');
    eq(parseGithubRepo('https://github.com/owner/repo.git')?.repo, 'repo.git', '.git suffix kept (store canonicalizes)');
}

console.log('githubUrlFromRemote — the git-remote forms a publish can discover');
{
    eq(githubUrlFromRemote('https://github.com/owner/repo.git'), 'https://github.com/owner/repo', 'https + .git');
    eq(githubUrlFromRemote('https://github.com/owner/repo'), 'https://github.com/owner/repo', 'https canonical');
    eq(githubUrlFromRemote('git@github.com:owner/repo.git'), 'https://github.com/owner/repo', 'scp-like SSH, .git');
    eq(githubUrlFromRemote('git@github.com:owner/repo'), 'https://github.com/owner/repo', 'scp-like SSH, no .git');
    eq(githubUrlFromRemote('ssh://git@github.com/owner/repo.git'), 'https://github.com/owner/repo', 'ssh:// form');
    eq(githubUrlFromRemote('git://github.com/owner/repo.git'), 'https://github.com/owner/repo', 'git:// form');
    eq(githubUrlFromRemote('  git@github.com:owner/repo.git  '), 'https://github.com/owner/repo', 'whitespace trimmed');
    eq(githubUrlFromRemote('https://github.com/owner/repo.git/'), 'https://github.com/owner/repo', 'trailing slash + .git');
    eq(githubUrlFromRemote('https://github.com/o/r/releases'), null, 'extra path segments rejected');
    eq(githubUrlFromRemote('git@gitlab.com:owner/repo.git'), null, 'non-github scp host rejected');
    eq(githubUrlFromRemote('https://bitbucket.org/owner/repo.git'), null, 'non-github https host rejected');
    eq(githubUrlFromRemote('/Users/me/code/repo'), null, 'local path rejected');
    eq(githubUrlFromRemote('origin'), null, 'bare remote name rejected');
    eq(githubUrlFromRemote(''), null, 'empty rejected');
}

console.log('parseLatestRelease — shape parsing');
{
    const json = {
        id: 42,
        tag_name: 'v2.0.0',
        published_at: '2026-02-02T03:04:05Z',
        target_commitish: 'main',
        assets: [
            { name: 'app-2.0.aip', browser_download_url: 'https://github.com/o/r/releases/download/v2.0.0/app-2.0.aip' },
            { name: 'checksums.txt', browser_download_url: 'https://github.com/o/r/releases/download/v2.0.0/checksums.txt' },
            { name: 'source.zip', browser_download_url: 'https://github.com/o/r/releases/download/v2.0.0/source.zip' },
            // malformed entries are skipped, not fatal
            { name: 'no-url.aip' },
            'garbage',
            null,
        ],
    };
    const parsed = parseLatestRelease(json);
    eq(parsed?.id, 42, 'id parsed');
    eq(parsed?.tag, 'v2.0.0', 'tag parsed');
    eq(parsed?.publishedAt, '2026-02-02T03:04:05Z', 'publishedAt parsed');
    eq(parsed?.commitSha, 'main', 'target_commitish parsed as commitSha');
    eq(parsed?.assets.length, 3, 'only well-formed assets are kept (3 valid)');
    eq(parsed?.assets[0]?.name, 'app-2.0.aip', 'first asset name');

    // A 404 body / non-release object returns null.
    eq(parseLatestRelease({ message: 'Not Found' }), null, 'no tag_name → null');
    eq(parseLatestRelease(null), null, 'null → null');
    eq(parseLatestRelease('string'), null, 'string → null');
    eq(parseLatestRelease({ tag_name: 'v1', assets: 'nope' })?.assets.length, 0, 'non-array assets → empty');
}

console.log('findAipAsset — selecting the installable archive (.aip or .zip) from a release');
{
    const assets = [
        { name: 'checksums.txt', url: 'u1' },
        { name: 'app-1.0.aip', url: 'u2' },
        { name: 'source.zip', url: 'u3' },
        { name: 'app-mac.aip', url: 'u4' },
    ];
    eq(findAipAsset([]), null, 'empty → null');
    eq(findAipAsset([{ name: 'checksums.txt', url: 'u' }]), null, 'no .aip/.zip → null');
    eq(findAipAsset([{ name: 'app.aip', url: 'u' }])?.url, 'u', 'single .aip returned');
    // a .zip copy of the archive is installable too (a .aip is a zip renamed)
    eq(findAipAsset([{ name: 'app-1.0.zip', url: 'u' }])?.url, 'u', 'single .zip returned');
    // multiple .aip, no slug → the first
    eq(findAipAsset(assets)?.url, 'u2', 'first .aip when no slug');
    // slug match preferred
    eq(findAipAsset(assets, 'mac')?.url, 'u4', 'slug match wins');
    eq(findAipAsset(assets, 'nomatch')?.url, 'u2', 'no slug match → first .aip');
    // case-insensitive .aip extension
    eq(findAipAsset([{ name: 'APP.AIP', url: 'u' }])?.url, 'u', 'uppercase .AIP matched');
    // .aip preferred over .zip when both exist (the .aip is canonical)
    eq(
        findAipAsset([
            { name: 'app-1.0.zip', url: 'u1' },
            { name: 'app-1.0.aip', url: 'u2' },
        ])?.url,
        'u2',
        '.aip preferred over .zip',
    );
    // slug match among .zip-only releases
    eq(
        findAipAsset(
            [
                { name: 'other-1.0.zip', url: 'u1' },
                { name: 'app-1.0.zip', url: 'u2' },
            ],
            'app',
        )?.url,
        'u2',
        'slug match wins among .zips',
    );
    // case-insensitive .zip extension
    eq(findAipAsset([{ name: 'APP.ZIP', url: 'u' }])?.url, 'u', 'uppercase .ZIP matched');
}

console.log('isUpdateAvailable — up-to-date vs update-available');
{
    const snap = makeSnapshot('https://github.com/o/r', aRelease());
    // identical → up to date
    eq(isUpdateAvailable(snap, aRelease()), false, 'same release → up to date');
    // new tag → update
    eq(isUpdateAvailable(snap, aRelease({ tag: 'v1.1.0' })), true, 'new tag → update available');
    // same tag but new release id (republished) → update
    eq(isUpdateAvailable(snap, aRelease({ id: 1002 })), true, 'new release id (same tag) → update');
    // same id+tag but new published_at → update
    eq(isUpdateAvailable(snap, aRelease({ publishedAt: '2026-03-03T00:00:00Z' })), true, 're-published (new publishedAt) → update');
    // same id+tag+publishedAt but new commit sha → update
    eq(
        isUpdateAvailable(snap, aRelease({ publishedAt: snap.releasePublishedAt!, commitSha: 'def456' })),
        true,
        'new commit sha → update',
    );
    // missing snapshot → can't claim an update
    eq(isUpdateAvailable(undefined, aRelease()), false, 'no snapshot → up to date (no baseline)');
}

console.log('isUpdateAvailable — partial snapshots (older installs)');
{
    // An older install may have a snapshot with only a tag (no id). It should
    // still detect a tag change, and not crash on missing fields.
    const partial: ReturnType<typeof makeSnapshot> = {
        repoUrl: 'https://github.com/o/r',
        releaseId: null,
        releaseTag: 'v1.0.0',
        releasePublishedAt: null,
        commitSha: null,
        appJsonVersion: null,
        appJsonBranch: null,
        snapshotAt: 0,
    };
    eq(isUpdateAvailable(partial, aRelease({ tag: 'v1.0.0' })), false, 'same tag, partial snapshot → up to date');
    eq(isUpdateAvailable(partial, aRelease({ tag: 'v2.0.0' })), true, 'new tag, partial snapshot → update');
    // both sides null on every signal → up to date
    const empty = { ...partial, releaseTag: null };
    eq(isUpdateAvailable(empty, aRelease({ id: null, tag: null, publishedAt: null, commitSha: null })), false, 'all-null signals → up to date');
}

console.log('makeSnapshot — stamps the install baseline');
{
    const release = aRelease({ id: 7, tag: 'v3.0.0', publishedAt: '2026-05-05T00:00:00Z', commitSha: 'sha789' });
    const snap = makeSnapshot('https://github.com/o/r', release);
    eq(snap.repoUrl, 'https://github.com/o/r', 'repoUrl stamped');
    eq(snap.releaseId, 7, 'releaseId stamped');
    eq(snap.releaseTag, 'v3.0.0', 'tag stamped');
    eq(snap.releasePublishedAt, '2026-05-05T00:00:00Z', 'publishedAt stamped');
    eq(snap.commitSha, 'sha789', 'commitSha stamped');
    eq(snap.appJsonVersion, null, 'release snapshot has no appJsonVersion');
    eq(snap.appJsonBranch, null, 'release snapshot has no appJsonBranch');
    ok(typeof snap.snapshotAt === 'number' && snap.snapshotAt > 0, 'snapshotAt is a positive epoch ms');
    // A snapshot made from the current release compares equal to it → no update.
    eq(isUpdateAvailable(snap, release), false, 'snapshot matches its source release');
}

console.log('parseRepoAppJson — the repo app.json version');
{
    eq(parseRepoAppJson({ version: '1.16.0' })?.version, '1.16.0', 'version parsed');
    eq(parseRepoAppJson({ version: '1.16.0', name: 'Term Coder' })?.version, '1.16.0', 'extra fields ignored');
    eq(parseRepoAppJson({ version: '' }), null, 'empty version → null');
    eq(parseRepoAppJson({ version: 42 }), null, 'non-string version → null');
    eq(parseRepoAppJson({ message: '404: Not Found' }), null, '404 body → null');
    eq(parseRepoAppJson(null), null, 'null → null');
    eq(parseRepoAppJson('garbage'), null, 'string → null');
}

console.log('isAppJsonUpdateAvailable — repo app.json version vs installed version');
{
    // The term-coder case: installed 1.15.1, repo app.json 1.16.0 → update.
    eq(isAppJsonUpdateAvailable('1.15.1', '1.16.0'), true, 'repo newer → update available');
    eq(isAppJsonUpdateAvailable('1.16.0', '1.16.0'), false, 'same version → up to date');
    // A DOWNGRADE is never an update — even if the publisher (or a stale CDN
    // copy) pushes an older app.json, the checker must report "up to date".
    eq(isAppJsonUpdateAvailable('1.16.0', '1.15.1'), false, 'repo older (downgrade) → up to date, NOT an update');
    eq(isAppJsonUpdateAvailable('1.18.2', '1.18.1'), false, 'term-coder downgrade 1.18.2 → 1.18.1 → up to date');
    eq(isAppJsonUpdateAvailable(undefined, '1.16.0'), true, 'no installed version → update available');
    eq(isAppJsonUpdateAvailable('1.15.1', null), false, 'no repo version → up to date (nothing to compare)');
    eq(isAppJsonUpdateAvailable('1.15.1', ''), false, 'empty repo version → up to date');
}

console.log('compareVersions — semver ordering (the no-downgrade helper)');
{
    eq(compareVersions('1.16.0', '1.15.1'), 1, '1.16.0 > 1.15.1');
    eq(compareVersions('1.15.1', '1.16.0'), -1, '1.15.1 < 1.16.0');
    eq(compareVersions('1.16.0', '1.16.0'), 0, 'equal → 0');
    eq(compareVersions('v1.16.0', '1.15.1'), 1, 'leading v stripped');
    eq(compareVersions('1.2', '1.2.0'), 0, 'missing patch = 0');
    eq(compareVersions('2.0.0', '1.99.99'), 1, 'major beats minor+patch');
    eq(compareVersions('1.16.0', undefined), 1, 'real version newer than none');
    eq(compareVersions(undefined, '1.16.0'), -1, 'none older than a real version');
    eq(compareVersions(undefined, undefined), 0, 'both missing → equal');
    eq(compareVersions('1.16.0-beta.1', '1.16.0'), 0, 'pre-release suffix ignored');
}

console.log('makeAppJsonSnapshot — stamps the app.json baseline');
{
    const snap = makeAppJsonSnapshot('https://github.com/o/r', { version: '1.16.0', branch: 'main' });
    eq(snap.repoUrl, 'https://github.com/o/r', 'repoUrl stamped');
    eq(snap.appJsonVersion, '1.16.0', 'appJsonVersion stamped');
    eq(snap.appJsonBranch, 'main', 'appJsonBranch stamped');
    eq(snap.releaseId, null, 'no releaseId on an app.json snapshot');
    eq(snap.releaseTag, null, 'no releaseTag on an app.json snapshot');
    ok(typeof snap.snapshotAt === 'number' && snap.snapshotAt > 0, 'snapshotAt is a positive epoch ms');
}

console.log('parseRepoTree — the git/trees response');
{
    const json = {
        sha: 'abc',
        truncated: false,
        tree: [
            { path: 'app.json', mode: '100644', type: 'blob', size: 500 },
            { path: 'index.html', mode: '100644', type: 'blob', size: 1200 },
            { path: 'libs', mode: '040000', type: 'tree', size: null },
            { path: 'libs/xterm.js', mode: '100644', type: 'blob', size: 90000 },
            // malformed entries are skipped, not fatal
            { path: 'no-type.js' },
            'garbage',
            null,
        ],
    };
    const tree = parseRepoTree(json);
    eq(tree?.length, 4, 'well-formed entries kept (4 valid)');
    eq(tree?.[0]?.path, 'app.json', 'first entry path');
    eq(tree?.[0]?.type, 'blob', 'first entry type');
    eq(tree?.[0]?.size, 500, 'first entry size');
    eq(tree?.[2]?.type, 'tree', 'tree entries kept (caller filters blobs)');
    eq(parseRepoTree({ message: 'Not Found' }), null, 'no tree array → null');
    eq(parseRepoTree(null), null, 'null → null');
    eq(parseRepoTree({ tree: 'nope' }), null, 'non-array tree → null');
}

if (failures > 0) {
    console.error(`\n${failures} assertion(s) failed`);
    process.exit(1);
}
console.log('\naipUpdateCheck tests: all passed');