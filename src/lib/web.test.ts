// Regression lock for the cache-busting guarantee on the composer's web-fetch
// path (lib/web.ts fetchUrl/fetchUrls).
//
// Reported bug: "web.fetch caches responses and ignores cache-busting query
// params — a fetch of
// https://raw.githubusercontent.com/pagecow/term-coder/main/app.json?cb=1739999999999
// returns the same stale cached body as the plain URL."
//
// Verified against the code: fetchUrl runs a FRESH curl per call and has no
// URL-keyed response cache at all — the full URL (query string included) is
// shell-quoted into the curl command, so a ?cb= URL always re-fetches. These
// tests lock that guarantee in so a future cache layer that keys by URL minus
// the query string fails here instead of shipping stale pages to users.

import assert from 'node:assert/strict';
import { extractUrls, fetchUrl, fetchUrls, type WebFetchDeps } from './web';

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

/** The exact failing scenario from the bug report. */
const PLAIN_URL = 'https://raw.githubusercontent.com/pagecow/term-coder/main/app.json';
const BUSTED_URL = `${PLAIN_URL}?cb=1739999999999`;

/** Records every curl command; serves a DIFFERENT body per URL variant so a
 *  stale-cache return would be visible (old body instead of new). */
const makeFakeExec = (): { calls: string[]; exec: NonNullable<WebFetchDeps['execCommand']> } => {
    const calls: string[] = [];
    const exec: NonNullable<WebFetchDeps['execCommand']> = async (command) => {
        calls.push(command);
        const body = command.includes('?cb=') ? 'FRESH BODY v2' : 'STALE BODY v1';
        return { stdout: `<html><body><p>${body}</p></body></html>`, stderr: '', exit_code: 0 };
    };
    return { calls, exec };
};

const deps = (exec: NonNullable<WebFetchDeps['execCommand']>): WebFetchDeps => ({
    execCommand: exec,
    hasDesktopBridge: () => true,
});

console.log('fetchUrl — plain URL, then the ?cb= cache-busted URL');

{
    const { calls, exec } = makeFakeExec();
    const first = await fetchUrl(PLAIN_URL, deps(exec));
    eq(first.ok, true, 'plain URL fetched');
    ok(first.text.includes('STALE BODY v1'), 'plain URL served its own body');

    const second = await fetchUrl(BUSTED_URL, deps(exec));
    eq(second.ok, true, 'cache-busted URL fetched');
    ok(second.text.includes('FRESH BODY v2'), 'busted URL got the FRESH body — NOT the plain URL’s cached body');

    eq(calls.length, 2, 'the ?cb= URL re-fetched (2 curl invocations) — the cache treats the URLs as DIFFERENT keys');
    ok(calls[1].includes(BUSTED_URL), 'the second curl command carries the FULL URL including the query string');
    ok(!calls[1].includes(PLAIN_URL + "'"), '…and not the plain URL');
}

console.log('fetchUrl — reverse order (busted first, then plain)');

{
    const { calls, exec } = makeFakeExec();
    const first = await fetchUrl(BUSTED_URL, deps(exec));
    ok(first.text.includes('FRESH BODY v2'), 'busted URL fetched first → fresh body');
    const second = await fetchUrl(PLAIN_URL, deps(exec));
    ok(second.text.includes('STALE BODY v1'), 'plain URL fetched second → its own body');
    eq(calls.length, 2, 'both variants re-fetched regardless of order');
}

console.log('fetchUrl — same URL twice is ALSO re-fetched (no cache at all on this path)');

{
    const { calls, exec } = makeFakeExec();
    await fetchUrl(BUSTED_URL, deps(exec));
    await fetchUrl(BUSTED_URL, deps(exec));
    eq(calls.length, 2, 'identical URLs still hit the network twice — there is no response cache');
}

console.log('fetchUrls — mixed plain + busted URLs stay distinct');

{
    const results = await fetchUrls([PLAIN_URL, BUSTED_URL]);
    // fetchUrls doesn't take deps — with no bridge in node both report the
    // no-bridge error, but each URL is still routed to its own fetchUrl call
    // (length 2, not deduped to 1 by any URL-keyed cache).
    eq(results.length, 2, 'both URLs fetched independently');
    ok(!results[0].ok && !results[1].ok, 'no-bridge error path (expected in node)');
    eq(results[0].url, PLAIN_URL, 'first result routed for the plain URL');
    eq(results[1].url, BUSTED_URL, 'second result routed for the ?cb= URL — distinct from the plain URL');
}

console.log('extractUrls — query strings are preserved (never normalized away)');

{
    const urls = extractUrls(`check ${BUSTED_URL} please`);
    eq(urls.length, 1, 'one URL extracted');
    eq(urls[0], BUSTED_URL, 'full URL with ?cb= query preserved');
}

{
    // Both variants in one message → both kept (they are distinct cache keys).
    const urls = extractUrls(`${PLAIN_URL} and ${BUSTED_URL}`);
    eq(urls.length, 2, 'plain and cache-busted variants are distinct URLs');
    ok(urls.includes(PLAIN_URL), 'plain URL present');
    ok(urls.includes(BUSTED_URL), 'busted URL present');
}

{
    // Trailing sentence punctuation after the query must not eat the query.
    const urls = extractUrls(`read ${BUSTED_URL}.`);
    eq(urls.length, 1, 'one URL extracted');
    eq(urls[0], BUSTED_URL, 'trailing period stripped, query intact');
}

if (failures > 0) {
    console.error(`web.test.ts — ${failures} assertion(s) FAILED`);
    process.exit(1);
}
console.log('web.test.ts — cache-busting guarantee holds: cache-busted URLs always re-fetch ✅');
