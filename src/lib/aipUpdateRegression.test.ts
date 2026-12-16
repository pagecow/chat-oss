// Run: npx tsx src/lib/aipUpdateRegression.test.ts
//
// Regression tests for the two .aip update-checker bugs fixed in this change,
// scoped to this feature (the repro scenarios the fix must keep green):
//
//   BUG 1 — STALE CACHED VERSION: the checker served a stale cached version per
//   app and never refreshed. Repro: pagecow/term-coder is at 1.18.2 live, but
//   the Library showed 1.18.1 (cached from an earlier commit). The checker must
//   re-fetch each check and return the LIVE version, never a stale cached one.
//
//   BUG 2 — DOWNGRADE OFFER: the checker showed "Update 1.18.2 → 1.18.1" — a
//   DOWNGRADE. It must only offer an update when the latest version is strictly
//   NEWER than the installed one; otherwise "Up to date".
//
// These repros use only the public checker API (checkAipUpdate,
// isAppJsonUpdateAvailable, checkRepoAppJson) so they compile against the
// pre-fix code and FAIL on the assertions — proving the bugs reproduce — then
// pass once the fix lands. compareVersions (the new semver helper) is exercised
// in its own block below.

import assert from 'node:assert/strict';
import {
    checkAipUpdate,
    checkRepoAppJson,
    isAppJsonUpdateAvailable,
    clearAipUpdateCache,
    compareVersions,
    type AipCacheStore,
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

const appJsonResponse = (version: string): Response =>
    fakeResponse(200, { id: 'com.pagecow.term-coder', name: 'Term Coder', version, entry: 'index.html' });

const makeStore = (): AipCacheStore & { data: Map<string, string> } => {
    const data = new Map<string, string>();
    return {
        data,
        get: (key) => data.get(key) ?? null,
        set: (key, value) => void data.set(key, value),
    };
};

const noReleaseSnapshot = {
    repoUrl: 'https://github.com/pagecow/term-coder',
    releaseId: null,
    releaseTag: null,
    releasePublishedAt: null,
    commitSha: null,
    appJsonVersion: '1.18.0',
    appJsonBranch: 'main',
    snapshotAt: 0,
};

// ── BUG 1: stale cached version is never served (live re-fetch each check) ──

console.log('BUG 1a — a later check reads the LIVE version, not the cached one');
{
    clearAipUpdateCache();
    const store = makeStore();
    // The publisher's app.json version, mutable to simulate a new push.
    let repoVersion = '1.18.1';
    const fetchFn = async (url: string) => {
        // term-coder has NO GitHub Releases → releases/latest 404s.
        if (url.includes('api.github.com') && url.endsWith('/releases/latest')) {
            return fakeResponse(404, { message: 'Not Found' });
        }
        return appJsonResponse(repoVersion);
    };
    const opts = { fetchFn: fetchFn as typeof fetch, store, now: () => 1_000_000 };

    // First check: installed 1.18.0, repo app.json 1.18.1 → update.
    const first = await checkAipUpdate('https://github.com/pagecow/term-coder', '1.18.0', noReleaseSnapshot, opts);
    eq(first.status, 'update', 'first check: 1.18.0 → 1.18.1 is an update');
    if (first.status === 'update' && first.source === 'appJson') {
        eq(first.appJson.version, '1.18.1', 'first check read 1.18.1');
    }

    // The publisher pushes 1.18.2. The checker MUST re-fetch and see it — not
    // keep serving the cached 1.18.1.
    repoVersion = '1.18.2';
    const second = await checkAipUpdate('https://github.com/pagecow/term-coder', '1.18.0', noReleaseSnapshot, opts);
    eq(second.status, 'update', 'second check: still an update (1.18.0 → 1.18.2)');
    if (second.status === 'update' && second.source === 'appJson') {
        eq(second.appJson.version, '1.18.2', 'BUG 1: live 1.18.2 served, not the stale cached 1.18.1');
    }
}

console.log('BUG 1b — the raw app.json fetch is cache-busted (bypasses the CDN cache)');
{
    clearAipUpdateCache();
    // Simulate a CDN-cached raw URL: the PLAIN url serves a stale 1.18.1, but a
    // cache-busted url (one with a query string) serves the live 1.18.2. The
    // checker must bypass the CDN and read 1.18.2.
    const fetchFn = async (url: string) => {
        if (url.includes('api.github.com') && url.endsWith('/releases/latest')) {
            return fakeResponse(404, { message: 'Not Found' });
        }
        if (url.includes('raw.githubusercontent.com')) {
            return url.includes('?') ? appJsonResponse('1.18.2') : appJsonResponse('1.18.1');
        }
        return fakeResponse(404, '404');
    };
    const res = await checkAipUpdate('https://github.com/pagecow/term-coder', '1.18.0', noReleaseSnapshot, {
        fetchFn: fetchFn as typeof fetch,
        store: makeStore(),
        now: () => 1_000_000,
    });
    eq(res.status, 'update', 'cache-bust: an update is available');
    if (res.status === 'update' && res.source === 'appJson') {
        eq(res.appJson.version, '1.18.2', 'BUG 1: cache-busted raw read live 1.18.2, not CDN-stale 1.18.1');
    }
}

console.log('BUG 1c — checkRepoAppJson itself cache-busts the raw URL');
{
    const seen: string[] = [];
    const fetchFn = async (url: string) => {
        seen.push(url);
        if (url.includes('?')) return appJsonResponse('1.18.2');
        return appJsonResponse('1.18.1');
    };
    const res = await checkRepoAppJson('https://github.com/pagecow/term-coder', fetchFn as typeof fetch);
    eq(res.status, 'ok', 'app.json fetched');
    if (res.status === 'ok') {
        eq(res.appJson.version, '1.18.2', 'BUG 1: checkRepoAppJson cache-busted → live 1.18.2');
    }
    ok(seen.some((u) => u.includes('app.json?')), 'the raw URL carried a cache-bust query');
}

// ── BUG 2: a downgrade is never offered ──────────────────────────────────────

console.log('BUG 2a — app.json path: installed newer than repo → up to date');
{
    clearAipUpdateCache();
    const fetchFn = async (url: string) => {
        if (url.includes('api.github.com') && url.endsWith('/releases/latest')) {
            return fakeResponse(404, { message: 'Not Found' });
        }
        return appJsonResponse('1.18.1'); // a DOWNGRADE from installed 1.18.2
    };
    const res = await checkAipUpdate('https://github.com/pagecow/term-coder', '1.18.2', noReleaseSnapshot, {
        fetchFn: fetchFn as typeof fetch,
        store: makeStore(),
        now: () => 1_000_000,
    });
    eq(res.status, 'none', 'BUG 2: downgrade 1.18.2 → 1.18.1 must NOT be offered (up to date)');
}

console.log('BUG 2b — release path: installed newer than latest release → up to date');
{
    clearAipUpdateCache();
    const fetchFn = async (url: string) => {
        if (url.includes('/releases/latest')) {
            return fakeResponse(200, releaseJson({ id: 9001, tag_name: 'v1.18.1' })); // a DOWNGRADE
        }
        return fakeResponse(404, '404');
    };
    const snap = { ...noReleaseSnapshot, releaseId: 9000, releaseTag: 'v1.18.2', repoUrl: 'https://github.com/o/r' };
    const res = await checkAipUpdate('https://github.com/o/r', '1.18.2', snap, {
        fetchFn: fetchFn as typeof fetch,
        store: makeStore(),
        now: () => 1_000_000,
    });
    eq(res.status, 'none', 'BUG 2: release downgrade v1.18.2 → v1.18.1 must NOT be offered (up to date)');
}

console.log('BUG 2c — isAppJsonUpdateAvailable: a downgrade is NOT an update');
{
    eq(isAppJsonUpdateAvailable('1.18.2', '1.18.1'), false, 'downgrade → not an update');
    eq(isAppJsonUpdateAvailable('1.18.1', '1.18.2'), true, 'upgrade → update');
    eq(isAppJsonUpdateAvailable('1.18.2', '1.18.2'), false, 'same → up to date');
    eq(isAppJsonUpdateAvailable(undefined, '1.18.2'), true, 'no installed version → update');
    eq(isAppJsonUpdateAvailable('1.18.2', null), false, 'no repo version → up to date');
}

// ── compareVersions — the semver helper that powers the no-downgrade rule ────

console.log('compareVersions — semver ordering (leading v stripped)');
{
    eq(compareVersions('1.18.2', '1.18.1'), 1, '1.18.2 > 1.18.1');
    eq(compareVersions('1.18.1', '1.18.2'), -1, '1.18.1 < 1.18.2');
    eq(compareVersions('1.18.2', '1.18.2'), 0, 'equal → 0');
    eq(compareVersions('v1.18.2', '1.18.1'), 1, 'leading v stripped on the left');
    eq(compareVersions('1.18.2', 'v1.18.1'), 1, 'leading v stripped on the right');
    eq(compareVersions('1.19.0', '1.18.99'), 1, 'minor beats patch');
    eq(compareVersions('2.0.0', '1.99.99'), 1, 'major beats minor');
    eq(compareVersions('1.2', '1.2.0'), 0, 'missing patch treated as 0');
    eq(compareVersions('1.2.0', '1.2'), 0, 'missing patch on the right treated as 0');
    eq(compareVersions('1.18.2', undefined), 1, 'a real version is newer than none');
    eq(compareVersions(undefined, '1.18.2'), -1, 'no installed version is older');
    eq(compareVersions(undefined, undefined), 0, 'both missing → equal');
    eq(compareVersions('1.18.2', ''), 1, 'empty repo version sorts before');
    eq(compareVersions('', '1.18.2'), -1, 'empty installed sorts before');
    eq(compareVersions('1.18.2-beta.1', '1.18.2'), 0, 'pre-release suffix ignored on equal core');
    eq(compareVersions('1.18.2-beta.1', '1.18.1'), 1, 'pre-release suffix still compares the core');
}

if (failures > 0) {
    console.error(`\n${failures} assertion(s) failed`);
    process.exit(1);
}
console.log('\naipUpdateRegression tests: all passed');