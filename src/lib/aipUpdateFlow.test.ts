// Run: npx tsx src/lib/aipUpdateFlow.test.ts
//
// Locks the NETWORK + ORCHESTRATION half of the GitHub .aip update checker
// (src/lib/aipUpdateCheck.ts): checkLatestRelease (404 = "no releases", not an
// error), checkLatestReleaseCached (rate-limit cache — GitHub unauthenticated
// is 60 req/hr), and updateAppFromRelease (download the release's .aip and
// install in place with a fresh snapshot). All network/storage boundaries are
// injected, so this file loads cleanly under tsx with no Vite/Tauri baggage.
//
// The pure comparison/parsing half is locked separately in
// aipUpdateCheck.test.ts.

import assert from 'node:assert/strict';
import {
    checkLatestRelease,
    checkLatestReleaseCached,
    checkRepoAppJson,
    checkRepoAppJsonCached,
    checkAipUpdate,
    clearAipUpdateCache,
    downloadRepoAip,
    updateAppFromRelease,
    updateAppFromRepo,
    isAppJsonUpdateAvailable,
    type AipCacheStore,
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

// ── Fakes ────────────────────────────────────────────────────────────────────

const fakeResponse = (status: number, body: unknown): Response =>
    ({
        status,
        ok: status >= 200 && status < 300,
        json: async () => body,
        arrayBuffer: async () =>
            new TextEncoder().encode(typeof body === 'string' ? body : JSON.stringify(body)).buffer,
    }) as unknown as Response;

const releaseJson = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
    id: 1001,
    tag_name: 'v1.0.0',
    published_at: '2026-01-01T00:00:00Z',
    target_commitish: 'main',
    assets: [
        {
            name: 'term-coder-1.0.aip',
            browser_download_url: 'https://github.com/o/r/releases/download/v1.0.0/term-coder-1.0.aip',
        },
    ],
    ...over,
});

const makeStore = (): AipCacheStore & { data: Map<string, string> } => {
    const data = new Map<string, string>();
    return {
        data,
        get: (key) => data.get(key) ?? null,
        set: (key, value) => void data.set(key, value),
    };
};

console.log('checkLatestRelease — 404 is "none", not an error');
{
    const fetch404 = async () => fakeResponse(404, { message: 'Not Found' });
    eq((await checkLatestRelease('https://github.com/o/r', fetch404)).status, 'none', '404 → none');

    const fetchOk = async () => fakeResponse(200, releaseJson());
    const okResult = await checkLatestRelease('https://github.com/o/r', fetchOk);
    eq(okResult.status, 'ok', '200 → ok');
    if (okResult.status === 'ok') {
        eq(okResult.release.tag, 'v1.0.0', 'release parsed');
        eq(okResult.release.assets[0]?.name, 'term-coder-1.0.aip', 'asset parsed');
    }

    const fetch403 = async () => fakeResponse(403, { message: 'API rate limit exceeded' });
    eq((await checkLatestRelease('https://github.com/o/r', fetch403)).status, 'error', '403 rate limit → error');

    const fetch500 = async () => fakeResponse(500, {});
    eq((await checkLatestRelease('https://github.com/o/r', fetch500)).status, 'error', '500 → error');

    const fetchThrows = async () => {
        throw new Error('offline');
    };
    eq((await checkLatestRelease('https://github.com/o/r', fetchThrows)).status, 'error', 'network throw → error');

    const fetchGarbage = async () => fakeResponse(200, { message: 'not a release' });
    eq((await checkLatestRelease('https://github.com/o/r', fetchGarbage)).status, 'error', 'non-release body → error');

    const fetchOk2 = async () => fakeResponse(200, releaseJson());
    eq((await checkLatestRelease('https://gitlab.com/o/r', fetchOk2)).status, 'error', 'non-github url → error');
}

console.log('checkLatestReleaseCached — re-fetches every check (never serves a stale cached version)');
{
    clearAipUpdateCache();
    const store = makeStore();
    let calls = 0;
    // Each call returns a NEWER release, simulating the publisher cutting a new
    // release between checks. A stale-cache bug would keep returning the first
    // release; the fix re-fetches every check and returns the LIVE one.
    let tag = 'v1.18.1';
    const fetchOk = async () => {
        calls += 1;
        return fakeResponse(200, releaseJson({ tag_name: tag }));
    };
    const opts = { fetchFn: fetchOk, store, now: () => 1_000_000 };

    const first = await checkLatestReleaseCached('https://github.com/o/cached-ok', opts);
    eq(first.status, 'ok', 'first call → ok');
    if (first.status === 'ok') eq(first.release.tag, 'v1.18.1', 'first call read v1.18.1');

    tag = 'v1.18.2'; // publisher cuts a new release
    const second = await checkLatestReleaseCached('https://github.com/o/cached-ok', opts);
    eq(second.status, 'ok', 'second call → ok (live re-fetch, not a stale cache)');
    eq(calls, 2, 'every check re-fetches — a cached version is never served');
    if (second.status === 'ok') eq(second.release.tag, 'v1.18.2', 'second call read the LIVE v1.18.2');

    // A fresh cache object (new session) still re-fetches — ok is never cached.
    const store2 = makeStore();
    store2.data = store.data;
    const third = await checkLatestReleaseCached('https://github.com/o/cached-ok', {
        fetchFn: fetchOk,
        store: store2,
        now: () => 1_000_000,
    });
    eq(third.status, 'ok', 'new session → ok');
    eq(calls, 3, 'no disk cache for ok — re-fetched in the new session too');
}

console.log('checkLatestReleaseCached — "none" re-fetches every check; "error" is cached for backoff');
{
    clearAipUpdateCache();
    const store = makeStore();
    let calls = 0;
    const fetch404 = async () => {
        calls += 1;
        return fakeResponse(404, { message: 'Not Found' });
    };
    let now = 1_000_000;
    const opts = { fetchFn: fetch404, store, now: () => now };

    eq((await checkLatestReleaseCached('https://github.com/o/cached-none', opts)).status, 'none', '404 → none');
    eq((await checkLatestReleaseCached('https://github.com/o/cached-none', opts)).status, 'none', 'second call → none');
    eq(calls, 2, 'none is NOT cached — every check re-fetches (a first release surfaces immediately)');

    // Errors ARE cached for a short backoff so a rate-limited / unreachable API
    // isn't hammered on every Library load.
    clearAipUpdateCache();
    let errCalls = 0;
    const fetchErr = async () => {
        errCalls += 1;
        throw new Error('offline');
    };
    let errNow = 1_000_000;
    const errOpts = { fetchFn: fetchErr, store: makeStore(), now: () => errNow };
    eq((await checkLatestReleaseCached('https://github.com/o/cached-err', errOpts)).status, 'error', 'error → error');
    eq(errCalls, 1, 'first error hit the network');
    eq((await checkLatestReleaseCached('https://github.com/o/cached-err', errOpts)).status, 'error', 'error again (backoff — no network)');
    eq(errCalls, 1, 'error cached for backoff — second call did NOT hit the network');
    // Once the backoff window expires the check retries.
    errNow += 61_000;
    eq((await checkLatestReleaseCached('https://github.com/o/cached-err', errOpts)).status, 'error', 'error after backoff expires');
    eq(errCalls, 2, 'backoff expired → retried the network');
}

console.log('checkLatestReleaseCached — clearAipUpdateCache wipes the backoff so "Check for updates" retries');
{
    clearAipUpdateCache();
    let failing = true;
    const fetch = async () => {
        if (failing) throw new Error('offline');
        return fakeResponse(200, releaseJson());
    };
    // No injected store → memory-only cache (Node has no localStorage), which
    // clearAipUpdateCache clears. This mirrors the "Check for updates" button.
    const opts = { fetchFn: fetch, now: () => 1_000_000 };
    eq((await checkLatestReleaseCached('https://github.com/o/cached-recover', opts)).status, 'error', 'first: error');
    // The network recovers mid-backoff. clearAipUpdateCache wipes the memory
    // backoff so the next check retries immediately instead of waiting.
    failing = false;
    clearAipUpdateCache();
    const recovered = await checkLatestReleaseCached('https://github.com/o/cached-recover', opts);
    eq(recovered.status, 'ok', 'after clear → live ok (not suppressed by the stale backoff)');
}

console.log('updateAppFromRelease — download + install in place with a fresh snapshot');
{
    const release: RepoReleaseInfo = {
        id: 1001,
        tag: 'v1.1.0',
        publishedAt: '2026-02-02T00:00:00Z',
        commitSha: 'main',
        assets: [
            { name: 'checksums.txt', url: 'https://github.com/o/r/releases/download/v1.1.0/checksums.txt' },
            { name: 'term-coder-1.1.aip', url: 'https://github.com/o/r/releases/download/v1.1.0/term-coder-1.1.aip' },
        ],
    };
    const downloaded: string[] = [];
    const installed: Array<{
        parsed: { manifest: { id: string; name: string; version: string } };
        source: { repoUrl: string; snapshot: { releaseTag: string | null } };
    }> = [];
    const result = await updateAppFromRelease('https://github.com/o/r', release, {
        downloadFn: async (url) => {
            downloaded.push(url);
            return 'aGVsbG8='; // "hello" in base64
        },
        parseAip: (bytes) => ({ manifest: { id: 'com.o.r', name: 'Term Coder', version: '1.1.0' }, bytes }),
        install: async (parsed, source) => {
            installed.push({ parsed, source });
            return { fresh: false };
        },
    });
    eq(result.fresh, false, 'update in place → fresh false');
    eq(result.assetName, 'term-coder-1.1.aip', 'asset name reported');
    eq(downloaded.length, 1, 'downloaded once');
    eq(downloaded[0], 'https://github.com/o/r/releases/download/v1.1.0/term-coder-1.1.aip', 'downloaded the .aip asset url');
    eq(installed.length, 1, 'installed once');
    eq(installed[0]?.parsed.manifest.id, 'com.o.r', 'parsed app handed to install');
    eq(installed[0]?.source.repoUrl, 'https://github.com/o/r', 'source repoUrl recorded');
    eq(installed[0]?.source.snapshot.releaseTag, 'v1.1.0', 'snapshot stamped from THIS release');
}

console.log('updateAppFromRelease — a .zip copy of the archive installs too');
{
    const release: RepoReleaseInfo = {
        id: 1002,
        tag: 'v1.2.0',
        publishedAt: null,
        commitSha: 'main',
        assets: [{ name: 'term-coder-1.2.zip', url: 'https://github.com/o/r/releases/download/v1.2.0/term-coder-1.2.zip' }],
    };
    const downloaded: string[] = [];
    const result = await updateAppFromRelease('https://github.com/o/r', release, {
        downloadFn: async (url) => {
            downloaded.push(url);
            return 'aGVsbG8=';
        },
        parseAip: (bytes) => ({ manifest: { id: 'com.o.r', name: 'Term Coder', version: '1.2.0' }, bytes }),
        install: async () => ({ fresh: false }),
    });
    eq(result.assetName, 'term-coder-1.2.zip', 'zip asset name reported');
    eq(downloaded[0], 'https://github.com/o/r/releases/download/v1.2.0/term-coder-1.2.zip', 'downloaded the .zip asset url');
}

console.log('updateAppFromRelease — failures');
{
    const noInstallable: RepoReleaseInfo = {
        id: 1,
        tag: 'v1.0.0',
        publishedAt: null,
        commitSha: null,
        assets: [{ name: 'checksums.txt', url: 'u' }],
    };
    let threw = false;
    try {
        await updateAppFromRelease('https://github.com/o/r', noInstallable, {
            downloadFn: async () => 'aGVsbG8=',
            parseAip: () => ({ manifest: { id: 'x', name: 'X', version: '1' } }),
            install: async () => ({ fresh: true }),
        });
    } catch (err) {
        threw = true;
        const message = (err as Error).message;
        ok(message.includes('no installable .aip or .zip'), 'no-installable-asset error names the problem');
        ok(
            message.includes('https://github.com/o/r/releases/tag/v1.0.0'),
            'error links to the release page for manual download',
        );
    }
    ok(threw, 'release without an installable asset throws');

    const withAip: RepoReleaseInfo = {
        id: 2,
        tag: 'v1.0.0',
        publishedAt: null,
        commitSha: null,
        assets: [{ name: 'app.aip', url: 'u' }],
    };
    threw = false;
    try {
        await updateAppFromRelease('https://github.com/o/r', withAip, {
            downloadFn: async () => {
                throw new Error('download failed');
            },
            parseAip: () => ({ manifest: { id: 'x', name: 'X', version: '1' } }),
            install: async () => ({ fresh: true }),
        });
    } catch {
        threw = true;
    }
    ok(threw, 'download failure propagates');
}

// ── The app.json path (repos WITHOUT GitHub Releases) ────────────────────────

const appJsonResponse = (version: string): Response =>
    fakeResponse(200, { id: 'com.o.r', name: 'Term Coder', version, entry: 'index.html' });

console.log('checkRepoAppJson — main first, master fallback, 404s are "none"');
{
    const urls: string[] = [];
    const fetchMain = async (url: string) => {
        urls.push(url);
        return appJsonResponse('1.16.0');
    };
    const mainResult = await checkRepoAppJson('https://github.com/o/r', fetchMain as typeof fetch);
    eq(mainResult.status, 'ok', 'main app.json → ok');
    if (mainResult.status === 'ok') {
        eq(mainResult.appJson.version, '1.16.0', 'version parsed');
        eq(mainResult.appJson.branch, 'main', 'branch recorded as main');
    }
    // The raw URL is cache-busted (?t=<nonce>) so the CDN never serves a stale
    // app.json — assert the base path, tolerating the cache-bust query.
    ok(
        urls[0].startsWith('https://raw.githubusercontent.com/o/r/main/app.json'),
        'fetched main/app.json (cache-busted)',
    );
    ok(urls[0].includes('?t='), 'the raw URL carried a cache-bust query');

    // main 404s → master is tried.
    const fetchMaster = async (url: string) => {
        if (url.includes('/main/')) return fakeResponse(404, '404: Not Found');
        return appJsonResponse('2.0.0');
    };
    const masterResult = await checkRepoAppJson('https://github.com/o/r', fetchMaster as typeof fetch);
    eq(masterResult.status, 'ok', 'master fallback → ok');
    if (masterResult.status === 'ok') {
        eq(masterResult.appJson.version, '2.0.0', 'master version parsed');
        eq(masterResult.appJson.branch, 'master', 'branch recorded as master');
    }

    // Both branches 404 → none (the caller falls back to releases).
    const fetchNone = async () => fakeResponse(404, '404: Not Found');
    eq((await checkRepoAppJson('https://github.com/o/r', fetchNone as typeof fetch)).status, 'none', 'both 404 → none');

    // Non-OK (rate limit / 5xx) → error.
    const fetch403 = async () => fakeResponse(403, { message: 'rate limit' });
    eq((await checkRepoAppJson('https://github.com/o/r', fetch403 as typeof fetch)).status, 'error', '403 → error');

    // A body without a string version → error.
    const fetchGarbage = async () => fakeResponse(200, { message: 'not a manifest' });
    eq((await checkRepoAppJson('https://github.com/o/r', fetchGarbage as typeof fetch)).status, 'error', 'no version field → error');

    // Network throw → error.
    const fetchThrows = async () => {
        throw new Error('offline');
    };
    eq((await checkRepoAppJson('https://github.com/o/r', fetchThrows as typeof fetch)).status, 'error', 'network throw → error');

    // Non-github URL → error.
    eq((await checkRepoAppJson('https://gitlab.com/o/r', fetchMain as typeof fetch)).status, 'error', 'non-github url → error');
}

console.log('checkRepoAppJsonCached — re-fetches every check (never serves a stale cached app.json)');
{
    clearAipUpdateCache();
    const store = makeStore();
    let calls = 0;
    // Each call returns a NEWER app.json, simulating a commit+push between
    // checks. The fix re-fetches every check so the LIVE version surfaces.
    let version = '1.18.1';
    const fetchOk = async () => {
        calls += 1;
        return appJsonResponse(version);
    };
    const opts = { fetchFn: fetchOk as typeof fetch, store, now: () => 1_000_000 };

    const first = await checkRepoAppJsonCached('https://github.com/o/cached-appjson', opts);
    eq(first.status, 'ok', 'first call → ok');
    if (first.status === 'ok') eq(first.appJson.version, '1.18.1', 'first call read 1.18.1');

    version = '1.18.2'; // publisher pushes a new version
    const second = await checkRepoAppJsonCached('https://github.com/o/cached-appjson', opts);
    eq(second.status, 'ok', 'second call → ok (live re-fetch, not a stale cache)');
    eq(calls, 2, 'every check re-fetches — a cached app.json version is never served');
    if (second.status === 'ok') eq(second.appJson.version, '1.18.2', 'second call read the LIVE 1.18.2');

    // A fresh store instance still re-fetches — ok is never cached to disk.
    const store2 = makeStore();
    store2.data = store.data;
    const third = await checkRepoAppJsonCached('https://github.com/o/cached-appjson', {
        fetchFn: fetchOk as typeof fetch,
        store: store2,
        now: () => 1_000_000,
    });
    eq(third.status, 'ok', 'new session → ok');
    eq(calls, 3, 'no disk cache for ok — re-fetched in the new session too');
}

console.log('checkAipUpdate — releases are PRIMARY, app.json is the fallback; only a NEWER version is an update');
{
    clearAipUpdateCache();
    const store = makeStore();
    const snapshot = {
        repoUrl: 'https://github.com/o/r',
        releaseId: null,
        releaseTag: null,
        releasePublishedAt: null,
        commitSha: null,
        appJsonVersion: null,
        appJsonBranch: null,
        snapshotAt: 0,
    };

    // PRIMARY: the releases/latest tag is strictly newer than installed → update
    // from release. The app.json endpoint is NOT consulted (releases decided).
    let appJsonCalls = 0;
    const fetchReleaseNewer = async (url: string) => {
        if (url.includes('raw.githubusercontent.com')) {
            appJsonCalls += 1;
            return appJsonResponse('1.16.0');
        }
        return fakeResponse(200, releaseJson({ id: 2002, tag_name: 'v1.2.0' }));
    };
    const releaseUpdate = await checkAipUpdate('https://github.com/o/r', '1.0.0', snapshot, {
        fetchFn: fetchReleaseNewer as typeof fetch,
        store,
        now: () => 1_000_000,
    });
    eq(releaseUpdate.status, 'update', 'release tag newer than installed → update');
    if (releaseUpdate.status === 'update') {
        eq(releaseUpdate.source, 'release', 'source is release');
        if (releaseUpdate.source === 'release') eq(releaseUpdate.release.tag, 'v1.2.0', 'release carried');
    }
    eq(appJsonCalls, 0, 'app.json not consulted when releases decide');

    // A release tag that is NOT newer (same version) → up to date, no app.json.
    clearAipUpdateCache();
    appJsonCalls = 0;
    const fetchReleaseSame = async (url: string) => {
        if (url.includes('raw.githubusercontent.com')) {
            appJsonCalls += 1;
            return appJsonResponse('9.9.9');
        }
        return fakeResponse(200, releaseJson({ tag_name: 'v1.2.0' }));
    };
    const sameRelease = await checkAipUpdate('https://github.com/o/r', '1.2.0', snapshot, {
        fetchFn: fetchReleaseSame as typeof fetch,
        store: makeStore(),
        now: () => 1_000_000,
    });
    eq(sameRelease.status, 'none', 'release tag == installed → up to date');
    eq(appJsonCalls, 0, 'app.json not consulted when releases say up to date');

    // A release tag OLDER than installed (a downgrade) → up to date, never an
    // update (BUG 2 fix on the release path).
    clearAipUpdateCache();
    appJsonCalls = 0;
    const fetchReleaseOlder = async (url: string) => {
        if (url.includes('raw.githubusercontent.com')) {
            appJsonCalls += 1;
            return appJsonResponse('9.9.9');
        }
        return fakeResponse(200, releaseJson({ tag_name: 'v1.0.0' }));
    };
    const downgrade = await checkAipUpdate('https://github.com/o/r', '1.2.0', snapshot, {
        fetchFn: fetchReleaseOlder as typeof fetch,
        store: makeStore(),
        now: () => 1_000_000,
    });
    eq(downgrade.status, 'none', 'release tag older than installed → up to date (no downgrade)');
    eq(appJsonCalls, 0, 'app.json not consulted on a release downgrade');

    // FALLBACK: the repo has NO releases (releases/latest 404 → 'none'), so the
    // cache-busted app.json decides. Repo app.json 1.16.0 vs installed 1.15.1 →
    // update from appJson.
    clearAipUpdateCache();
    const store2 = makeStore();
    const fetchAppJsonOnly = async (url: string) => {
        if (url.includes('api.github.com') && url.endsWith('/releases/latest')) {
            return fakeResponse(404, { message: 'Not Found' }); // no releases
        }
        return appJsonResponse('1.16.0');
    };
    const update = await checkAipUpdate('https://github.com/o/r', '1.15.1', snapshot, {
        fetchFn: fetchAppJsonOnly as typeof fetch,
        store: store2,
        now: () => 1_000_000,
    });
    eq(update.status, 'update', 'no releases + app.json newer → update');
    if (update.status === 'update') {
        eq(update.source, 'appJson', 'source is appJson (the fallback)');
        if (update.source === 'appJson') eq(update.appJson.version, '1.16.0', 'appJson version carried');
    }

    // FALLBACK, same version → up to date.
    clearAipUpdateCache();
    const same = await checkAipUpdate('https://github.com/o/r', '1.16.0', snapshot, {
        fetchFn: fetchAppJsonOnly as typeof fetch,
        store: makeStore(),
        now: () => 1_000_000,
    });
    eq(same.status, 'none', 'no releases + app.json matches installed → up to date');

    // FALLBACK, app.json OLDER than installed (a downgrade) → up to date (BUG 2).
    clearAipUpdateCache();
    const olderAppJson = async (url: string) => {
        if (url.includes('api.github.com') && url.endsWith('/releases/latest')) {
            return fakeResponse(404, { message: 'Not Found' });
        }
        return appJsonResponse('1.15.1');
    };
    const appJsonDowngrade = await checkAipUpdate('https://github.com/o/r', '1.16.0', snapshot, {
        fetchFn: olderAppJson as typeof fetch,
        store: makeStore(),
        now: () => 1_000_000,
    });
    eq(appJsonDowngrade.status, 'none', 'no releases + app.json older → up to date (no downgrade)');

    // No releases AND no app.json → none (not an error).
    clearAipUpdateCache();
    const fetchAll404 = async () => fakeResponse(404, { message: 'Not Found' });
    const none = await checkAipUpdate('https://github.com/o/r', '1.0.0', snapshot, {
        fetchFn: fetchAll404 as typeof fetch,
        store: makeStore(),
        now: () => 1_000_000,
    });
    eq(none.status, 'none', 'no releases and no app.json → none (not an error)');

    // Both checks fail (offline) → error.
    clearAipUpdateCache();
    const fetchThrows = async () => {
        throw new Error('offline');
    };
    const err = await checkAipUpdate('https://github.com/o/r', '1.0.0', snapshot, {
        fetchFn: fetchThrows as typeof fetch,
        store: makeStore(),
        now: () => 1_000_000,
    });
    eq(err.status, 'error', 'both checks fail → error');
}

console.log('downloadRepoAip — rebuild the .aip from the repo file tree');
{
    const treeJson = {
        truncated: false,
        tree: [
            { path: 'app.json', type: 'blob', size: 10 },
            { path: 'index.html', type: 'blob', size: 20 },
            { path: 'style.css', type: 'blob', size: 30 },
            { path: 'libs/xterm.js', type: 'blob', size: 40 },
            { path: 'icon.svg', type: 'blob', size: 50 },
            { path: 'README.md', type: 'blob', size: 60 },
            { path: '.gitignore', type: 'blob', size: 5 },
            { path: 'node_modules/big.js', type: 'blob', size: 999999 },
            { path: 'docs', type: 'tree', size: null },
        ],
    };
    const rawFiles: Record<string, string> = {
        'app.json': '{"version":"1.16.0"}',
        'index.html': '<html>',
        'style.css': 'body{}',
        'libs/xterm.js': '// xterm',
        'icon.svg': '<svg/>',
        'README.md': '# readme',
        '.gitignore': 'node_modules',
        'node_modules/big.js': '// huge',
    };
    const fetched: string[] = [];
    const fetchTree = async (url: string) => {
        fetched.push(url);
        if (url.includes('api.github.com')) return fakeResponse(200, treeJson);
        const path = url.split('/main/')[1] ?? '';
        const body = rawFiles[path];
        return body === undefined
            ? fakeResponse(404, '404: Not Found')
            : fakeResponse(200, body);
    };
    let built: Record<string, Uint8Array> | null = null;
    const bytes = await downloadRepoAip('https://github.com/o/r', 'main', {
        fetchFn: fetchTree as typeof fetch,
        buildAip: (files) => {
            built = files;
            return new Uint8Array([1, 2, 3]);
        },
    });
    eq(bytes.length, 3, 'buildAip output returned');
    ok(built !== null, 'buildAip called');
    const builtPaths = Object.keys(built ?? {}).sort();
    eq(
        JSON.stringify(builtPaths),
        JSON.stringify(['README.md', 'app.json', 'icon.svg', 'index.html', 'libs/xterm.js', 'style.css']),
        'app files kept; .gitignore + node_modules skipped; tree entries skipped',
    );
    eq(new TextDecoder().decode(built?.['app.json']), '{"version":"1.16.0"}', 'app.json included in the rebuilt zip');
    eq(fetched[0], 'https://api.github.com/repos/o/r/git/trees/main?recursive=1', 'tree endpoint hit first');
    ok(fetched.some((u) => u === 'https://raw.githubusercontent.com/o/r/main/libs/xterm.js'), 'nested raw path fetched');

    // A repo that keeps the app in a subfolder: the subfolder becomes the root.
    const nestedTree = {
        truncated: false,
        tree: [
            { path: 'my-app/app.json', type: 'blob', size: 10 },
            { path: 'my-app/index.html', type: 'blob', size: 20 },
            { path: 'README.md', type: 'blob', size: 60 },
        ],
    };
    const fetchNested = async (url: string) => {
        if (url.includes('api.github.com')) return fakeResponse(200, nestedTree);
        const path = url.split('/main/')[1] ?? '';
        return path === 'my-app/app.json'
            ? fakeResponse(200, '{"version":"1.0.0"}')
            : path === 'my-app/index.html'
              ? fakeResponse(200, '<html>')
              : fakeResponse(404, '404: Not Found');
    };
    let nestedBuilt: Record<string, Uint8Array> | null = null;
    await downloadRepoAip('https://github.com/o/r', 'main', {
        fetchFn: fetchNested as typeof fetch,
        buildAip: (files) => {
            nestedBuilt = files;
            return new Uint8Array([9]);
        },
    });
    eq(
        JSON.stringify(Object.keys(nestedBuilt ?? {}).sort()),
        JSON.stringify(['app.json', 'index.html']),
        'subfolder stripped — app.json lands at the archive root',
    );

    // No app.json anywhere → a readable error.
    const noAppJsonTree = { truncated: false, tree: [{ path: 'index.html', type: 'blob', size: 1 }] };
    const fetchNoAppJson = async (url: string) =>
        url.includes('api.github.com') ? fakeResponse(200, noAppJsonTree) : fakeResponse(200, '<html>');
    let threw = false;
    try {
        await downloadRepoAip('https://github.com/o/r', 'main', {
            fetchFn: fetchNoAppJson as typeof fetch,
            buildAip: () => new Uint8Array([1]),
        });
    } catch (err) {
        threw = true;
        ok((err as Error).message.includes('no app.json'), 'missing app.json error names the problem');
    }
    ok(threw, 'repo without app.json throws');

    // A truncated tree (huge repo) → a readable error.
    const truncatedTree = { truncated: true, tree: [] };
    const fetchTruncated = async () => fakeResponse(200, truncatedTree);
    threw = false;
    try {
        await downloadRepoAip('https://github.com/o/r', 'main', {
            fetchFn: fetchTruncated as typeof fetch,
            buildAip: () => new Uint8Array([1]),
        });
    } catch (err) {
        threw = true;
        ok((err as Error).message.includes('too large'), 'truncated tree error names the problem');
    }
    ok(threw, 'truncated tree throws');
}

console.log('updateAppFromRepo — rebuild + install in place with an app.json snapshot');
{
    const treeJson = {
        truncated: false,
        tree: [
            { path: 'app.json', type: 'blob', size: 10 },
            { path: 'index.html', type: 'blob', size: 20 },
        ],
    };
    const fetchTree = async (url: string) => {
        if (url.includes('api.github.com')) return fakeResponse(200, treeJson);
        return url.endsWith('/app.json')
            ? fakeResponse(200, '{"version":"1.16.0"}')
            : fakeResponse(200, '<html>');
    };
    const installed: Array<{
        parsed: { manifest: { id: string; name: string; version: string } };
        source: { repoUrl: string; snapshot: { appJsonVersion: string | null; appJsonBranch: string | null } };
    }> = [];
    const result = await updateAppFromRepo(
        'https://github.com/o/r',
        { version: '1.16.0', branch: 'main' },
        {
            fetchFn: fetchTree as typeof fetch,
            buildAip: () => new Uint8Array([1, 2, 3]),
            downloadFn: async () => 'aGVsbG8=',
            parseAip: (bytes) => ({ manifest: { id: 'com.o.r', name: 'Term Coder', version: '1.16.0' }, bytes }),
            install: async (parsed, source) => {
                installed.push({ parsed, source });
                return { fresh: false };
            },
        },
    );
    eq(result.fresh, false, 'update in place → fresh false');
    eq(result.version, '1.16.0', 'version reported');
    eq(installed.length, 1, 'installed once');
    eq(installed[0]?.parsed.manifest.id, 'com.o.r', 'parsed app handed to install');
    eq(installed[0]?.source.repoUrl, 'https://github.com/o/r', 'source repoUrl recorded');
    eq(installed[0]?.source.snapshot.appJsonVersion, '1.16.0', 'snapshot stamped from THIS app.json');
    eq(installed[0]?.source.snapshot.appJsonBranch, 'main', 'snapshot branch stamped');
}

// ── LIVE check against the real term-coder repo ──────────────────────────────
// pagecow/term-coder has NO GitHub Releases and NO tags — its version lives in
// app.json on main. This is the exact repo the checker used to miss. The live
// check is skipped (not failed) when the network is unavailable so the suite
// stays green offline.

console.log('LIVE — pagecow/term-coder app.json (skipped when offline)');
{
    try {
        const live = await checkRepoAppJson('https://github.com/pagecow/term-coder');
        if (live.status === 'ok') {
            eq(live.appJson.branch, 'main', 'live: app.json read from main');
            ok(typeof live.appJson.version === 'string' && live.appJson.version.length > 0, 'live: repo app.json has a version');
            eq(isAppJsonUpdateAvailable('0.0.1', live.appJson.version), true, 'live: installed 0.0.1 → update available');
            eq(isAppJsonUpdateAvailable(live.appJson.version, live.appJson.version), false, 'live: same version → up to date');
        } else {
            console.log('  (live check returned ' + live.status + ' — GitHub unreachable from this environment)');
        }
    } catch (err) {
        console.log('  (live check skipped — network unavailable: ' + (err as Error).message + ')');
    }
}

console.log('LIVE — pagecow/term-coder .aip rebuild (skipped when offline)');
{
    try {
        // Node's fetch sends no User-Agent, which api.github.com rejects (403);
        // browsers send one automatically, so the app itself is unaffected.
        const { unzipSync, zipSync } = await import('fflate');
        const fetchWithUa: typeof fetch = (url, init) =>
            fetch(url, {
                ...init,
                headers: { ...(init?.headers ?? {}), 'User-Agent': 'chatoss-aip-update-test' },
            });
        const live = await checkRepoAppJson('https://github.com/pagecow/term-coder', fetchWithUa);
        if (live.status === 'ok') {
            const bytes = await downloadRepoAip('https://github.com/pagecow/term-coder', 'main', {
                fetchFn: fetchWithUa,
                // fflate's zipSync stands in for lib/aip.ts buildAipBytes (same
                // library, same format) so the test needs no app imports.
                buildAip: (files) => zipSync(files, { level: 6 }),
            });
            const unzipped = unzipSync(bytes);
            const manifest = JSON.parse(new TextDecoder().decode(unzipped['app.json']));
            eq(manifest.version, live.appJson.version, 'live: rebuilt .aip app.json version matches the repo');
            eq(manifest.entry, 'index.html', 'live: rebuilt .aip entry is index.html');
            ok(unzipped['index.html'] !== undefined, 'live: rebuilt .aip contains index.html');
            ok(unzipped['libs/xterm.js'] !== undefined, 'live: rebuilt .aip contains libs/xterm.js');
            ok(unzipped['node_modules'] === undefined, 'live: node_modules not packaged');
        } else {
            console.log('  (live rebuild skipped — app.json fetch returned ' + live.status + ')');
        }
    } catch (err) {
        console.log('  (live rebuild skipped — network unavailable: ' + (err as Error).message + ')');
    }
}

if (failures > 0) {
    console.error(`\n${failures} assertion(s) failed`);
    process.exit(1);
}
console.log('\naipUpdateFlow tests: all passed');
