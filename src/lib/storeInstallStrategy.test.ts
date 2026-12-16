// Run standalone: npx tsx src/lib/storeInstallStrategy.test.ts
// Run under vitest: npx vitest run --globals src/lib/storeInstallStrategy.test.ts
//
// Locks the Store Install button's strategy decision (pickInstallStrategy in
// src/lib/aipUpdateCheck.ts): given the live release + app.json check outcomes,
// the Install flow must cascade release asset → repo-tree rebuild → open the
// repo page, and NEVER silently do nothing. The network helpers are NOT
// exercised here — the decision function is pure and is the part a regression
// would silently break (e.g. a repo with no releases and no app.json would
// leave the Install button dead instead of opening the repo page).
//
// The module under test imports nothing, so this file loads cleanly under tsx
// with no Vite/Tauri baggage.

import assert from 'node:assert/strict';
import {
    pickInstallStrategy,
    type AppJsonCheck,
    type ReleaseCheck,
    type RepoReleaseInfo,
} from './aipUpdateCheck';

let failures = 0;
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

const releaseOk = (release: RepoReleaseInfo): ReleaseCheck => ({ status: 'ok', release });
const releaseNone: ReleaseCheck = { status: 'none' };
const releaseError: ReleaseCheck = { status: 'error' };
const appJsonOk = (version = '1.2.0', branch = 'main'): AppJsonCheck => ({
    status: 'ok',
    appJson: { version, branch },
});
const appJsonNone: AppJsonCheck = { status: 'none' };
const appJsonError: AppJsonCheck = { status: 'error' };

const runAll = (): void => {
    console.log('pickInstallStrategy — release asset wins when present');
    {
        const plan = pickInstallStrategy({ release: releaseOk(aRelease()), appJson: appJsonOk() });
        eq(plan.strategy, 'release', 'release with .aip asset beats an app.json');
        if (plan.strategy === 'release') {
            eq(plan.asset.name, 'my-app.aip', 'carries the chosen asset');
            eq(plan.release.tag, 'v1.0.0', 'carries the release');
        }
        eq(
            pickInstallStrategy({ release: releaseOk(aRelease()), appJson: appJsonNone }).strategy,
            'release',
            'release with .aip asset wins even with no app.json',
        );
        eq(
            pickInstallStrategy({ release: releaseOk(aRelease()), appJson: appJsonError }).strategy,
            'release',
            'release with .aip asset wins even when the app.json check errored',
        );
    }

    console.log('pickInstallStrategy — repo rebuild when the release is not installable');
    {
        const noAip = aRelease({ assets: [] });
        eq(
            pickInstallStrategy({ release: releaseOk(noAip), appJson: appJsonOk() }).strategy,
            'repoRebuild',
            'release without a .aip asset falls back to the repo rebuild',
        );
        eq(
            pickInstallStrategy({ release: releaseNone, appJson: appJsonOk() }).strategy,
            'repoRebuild',
            'no releases + app.json → rebuild from the repo tree (the term-coder case)',
        );
        eq(
            pickInstallStrategy({ release: releaseError, appJson: appJsonOk() }).strategy,
            'repoRebuild',
            'release check errored but app.json exists → rebuild',
        );
        const plan = pickInstallStrategy({ release: releaseNone, appJson: appJsonOk('2.0.0', 'master') });
        if (plan.strategy === 'repoRebuild') {
            eq(plan.appJson.version, '2.0.0', 'carries the app.json version');
            eq(plan.appJson.branch, 'master', 'carries the branch to rebuild from');
        }
    }

    console.log('pickInstallStrategy — open the repo page when nothing is installable');
    {
        eq(
            pickInstallStrategy({ release: releaseNone, appJson: appJsonNone }).strategy,
            'openRepo',
            'no releases and no app.json → open the repo page (never silently do nothing)',
        );
        eq(
            pickInstallStrategy({ release: releaseOk(aRelease({ assets: [] })), appJson: appJsonNone }).strategy,
            'openRepo',
            'release without a .aip asset and no app.json → open the repo page',
        );
        eq(
            pickInstallStrategy({ release: releaseNone, appJson: appJsonError }).strategy,
            'openRepo',
            'no releases and the app.json check errored → open the repo page',
        );
        eq(
            pickInstallStrategy({ release: releaseError, appJson: appJsonNone }).strategy,
            'openRepo',
            'release check errored and no app.json → open the repo page',
        );
        eq(
            pickInstallStrategy({ release: null, appJson: null }).strategy,
            'openRepo',
            'nothing checked at all → open the repo page',
        );
    }

    console.log('pickInstallStrategy — error only when BOTH checks failed');
    {
        eq(
            pickInstallStrategy({ release: releaseError, appJson: appJsonError }).strategy,
            'error',
            'both checks errored (offline / rate limit) → show the connection error',
        );
        eq(
            pickInstallStrategy({ release: releaseError, appJson: null }).strategy,
            'openRepo',
            'only the release check errored → still open the repo page',
        );
        eq(
            pickInstallStrategy({ release: null, appJson: appJsonError }).strategy,
            'openRepo',
            'only the app.json check errored → still open the repo page',
        );
    }

    console.log('pickInstallStrategy — asset selection among several .aip assets');
    {
        const multi = aRelease({
            assets: [
                { name: 'other-app.aip', url: 'https://github.com/o/r/releases/download/v1/other-app.aip' },
                { name: 'term-coder.aip', url: 'https://github.com/o/r/releases/download/v1/term-coder.aip' },
            ],
        });
        const plan = pickInstallStrategy({ release: releaseOk(multi), appJson: appJsonNone, appSlug: 'term-coder' });
        eq(plan.strategy, 'release', 'still a release install');
        if (plan.strategy === 'release') {
            eq(plan.asset.name, 'term-coder.aip', 'slug picks the matching asset among several');
        }
        const noSlug = pickInstallStrategy({ release: releaseOk(multi), appJson: appJsonNone });
        if (noSlug.strategy === 'release') {
            eq(noSlug.asset.name, 'other-app.aip', 'without a slug the first .aip asset is used');
        }
    }

    assert.equal(failures, 0, `${failures} assertion(s) failed`);
};

// Under vitest (--globals) or mocha (--require tsx loader) register the
// assertions as one test; standalone (npx tsx) runs them directly.
const vitestTest = (globalThis as { test?: unknown }).test;
const mochaIt = (globalThis as { it?: unknown }).it;
if (typeof vitestTest === 'function') {
    (vitestTest as (name: string, fn: () => void) => void)('pickInstallStrategy cascade', runAll);
} else if (typeof mochaIt === 'function') {
    (mochaIt as (name: string, fn: () => void) => void)('pickInstallStrategy cascade', runAll);
} else {
    try {
        runAll();
        console.log('\nstoreInstallStrategy.test.ts: all assertions passed');
    } catch (err) {
        console.error(`\nstoreInstallStrategy.test.ts: ${(err as Error).message}`);
        process.exit(1);
    }
}
