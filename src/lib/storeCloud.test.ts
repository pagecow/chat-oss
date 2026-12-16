// Run: npx tsx src/lib/storeCloud.test.ts
//
// Locks the App Store cloud catalog's wire mapping (camelCase StoreApp ↔
// snake_case store_apps row) AND the publisher-only delete path (the DELETE
// request shape + every result branch). The mapping is the only place the two
// shapes meet, so a regression here silently drops fields (e.g. repoUrl →
// repo_url) for every user browsing the shared store. Pure + dependency-free:
// no real fetch (the delete tests inject one), no Vite/Tauri imports at module
// scope.

import assert from 'node:assert/strict';
import { rowToApp, appToRow, deleteStoreApp } from './storeCloud';
import type { StoreApp } from '../apps/appStoreData';
import type { CloudSession } from './cloud';

let failures = 0;
const ok = (cond: unknown, msg: string) => {
    try {
        assert.ok(cond, msg);
    } catch (err) {
        failures += 1;
        console.error(`  ✘ ${msg}`);
        console.error(`    ${(err as Error).message}`);
    }
};
const eq = (actual: unknown, expected: unknown, msg: string) => {
    try {
        assert.equal(actual, expected, msg);
    } catch (err) {
        failures += 1;
        console.error(`  ✘ ${msg}`);
        console.error(`    expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
    }
};

const app: StoreApp = {
    id: 'term-coder',
    name: 'Term Coder',
    description: 'An AI orchestrator that spawns coding agents in git worktrees.',
    category: 'Developer Tools',
    repoUrl: 'https://github.com/pagecow/term-coder',
    publishedAt: 1755000000000,
    clicks: 42,
    review: {
        decision: 'approved',
        verdict: 'A focused developer tool.',
        notes: ['Looks good'],
        model: 'DeepSeek V4 Flash',
        reviewedAt: 1755000001000,
    },
};

console.log('rowToApp — snake_case row → camelCase StoreApp');
{
    const row = appToRow(app);
    const round = rowToApp(row);
    eq(round.id, app.id, 'id round-trips');
    eq(round.name, app.name, 'name round-trips');
    eq(round.description, app.description, 'description round-trips');
    eq(round.category, app.category, 'category round-trips');
    eq(round.repoUrl, app.repoUrl, 'repoUrl ↔ repo_url');
    eq(round.publishedAt, app.publishedAt, 'publishedAt ↔ published_at');
    eq(round.clicks, app.clicks, 'clicks round-trips');
    eq(round.review.decision, app.review.decision, 'review.decision ↔ review_decision');
    eq(round.review.verdict, app.review.verdict, 'review.verdict ↔ review_verdict');
    eq(round.review.notes.length, 1, 'review.notes ↔ review_notes (jsonb array)');
    eq(round.review.notes[0], 'Looks good', 'review note content round-trips');
    eq(round.review.model, 'DeepSeek V4 Flash', 'review.model ↔ review_model');
    eq(round.review.reviewedAt, app.review.reviewedAt, 'review.reviewedAt ↔ review_reviewed_at');
}

console.log('appToRow — camelCase StoreApp → snake_case row');
{
    const row = appToRow(app);
    eq(row.repo_url, app.repoUrl, 'repoUrl → repo_url');
    eq(row.published_at, app.publishedAt, 'publishedAt → published_at');
    eq(row.review_decision, 'approved', 'review.decision → review_decision');
    eq(row.review_verdict, app.review.verdict, 'review.verdict → review_verdict');
    eq(row.review_reviewed_at, app.review.reviewedAt, 'review.reviewedAt → review_reviewed_at');
    ok(Array.isArray(row.review_notes), 'review_notes is a JSON array');
}

console.log('rowToApp — tolerates null/absent optional review fields');
{
    const row = appToRow(app);
    const sparse = rowToApp({
        ...row,
        review_verdict: '',
        review_notes: [] as unknown as string[],
        review_model: null,
    });
    eq(sparse.review.verdict, '', 'empty verdict → empty string');
    eq(sparse.review.notes.length, 0, 'empty notes → empty array');
    eq(sparse.review.model, undefined, 'null model → undefined');
}

console.log('rowToApp — author columns (the publisher-only delete depends on author_id)');
{
    const row = appToRow(app);
    eq(rowToApp({ ...row, author_id: 'd723d9fe-5dad-4a90-8698-389f14a64b16' }).authorId, 'd723d9fe-5dad-4a90-8698-389f14a64b16', 'author_id → authorId');
    eq(rowToApp({ ...row, author_id: null }).authorId, undefined, 'null author_id → undefined (legacy row)');
    eq(rowToApp(row).authorId, undefined, 'absent author columns → undefined (local-only copy)');
    // appToRow must NOT invent author fields — publishing attaches them
    // server-side from the session (publishStoreApp), never from the local shape.
    ok(!('author_id' in appToRow({ ...app, authorId: 'someone' })), 'appToRow does not emit author columns');
}

const session: CloudSession = {
    userId: 'd723d9fe-5dad-4a90-8698-389f14a64b16',
    email: 'dev@example.com',
    accessToken: 'test-access-token',
    refreshToken: 'test-refresh-token',
    expiresAt: Date.now() + 3600_000,
};

/** Records every request and answers with a scripted response. */
const fakeFetch = (script: Array<{ status?: number; json?: unknown }>) => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const fetchFn = (async (input: RequestInfo | URL, init?: RequestInit) => {
        calls.push({ url: String(input), init });
        const step = script.shift() ?? { status: 200, json: [] };
        return new Response(JSON.stringify(step.json ?? []), {
            status: step.status ?? 200,
            headers: { 'Content-Type': 'application/json' },
        });
    }) as unknown as typeof fetch;
    return { fetchFn, calls };
};

console.log('deleteStoreApp — the DELETE request + every result branch');
{
    // Signed out: no session → the caller shows the sign-in prompt, and no
    // request is ever sent.
    {
        const { fetchFn, calls } = fakeFetch([]);
        const result = await deleteStoreApp('proto-studio', { session: null, fetchFn });
        eq(result.ok, false, 'signed out → not ok');
        eq(result.error, 'signed-out', 'signed out → error signed-out');
        eq(calls.length, 0, 'signed out → no request sent');
    }
    // Happy path: the row is deleted and returned (Prefer: representation).
    {
        const { fetchFn, calls } = fakeFetch([{ status: 200, json: [{ id: 'proto-studio' }] }]);
        const result = await deleteStoreApp('proto-studio', { session, fetchFn });
        eq(result.ok, true, 'deleted row → ok');
        eq(calls.length, 1, 'exactly one request');
        const call = calls[0];
        ok(call.url.includes('/rest/v1/store_apps') && call.url.includes('id=eq.proto-studio'), `row filtered by id (${call.url})`);
        eq(call.init?.method, 'DELETE', 'method is DELETE');
        const headers = (call.init?.headers ?? {}) as Record<string, string>;
        eq(headers.Authorization, `Bearer ${session.accessToken}`, 'session bearer attached');
        eq(headers.Prefer, 'return=representation', 'deleted row requested back');
    }
    // A refused / unauthorised session is reported as signed-out (the UI
    // prompts a re-login rather than "try again").
    {
        const { fetchFn } = fakeFetch([{ status: 401, json: { message: 'JWT expired' } }]);
        const result = await deleteStoreApp('proto-studio', { session, fetchFn });
        eq(result.error, 'signed-out', '401 → signed-out');
    }
    // Server/network failures → network.
    {
        const { fetchFn } = fakeFetch([{ status: 500, json: {} }]);
        eq((await deleteStoreApp('proto-studio', { session, fetchFn })).error, 'network', '500 → network');
    }
    {
        const fetchFn = (async () => {
            throw new Error('offline');
        }) as unknown as typeof fetch;
        eq((await deleteStoreApp('proto-studio', { session, fetchFn })).error, 'network', 'thrown fetch → network');
    }
    // Zero-row delete: RLS refuses a non-publisher — the row is still there →
    // not-author. This is the branch the store UI words as "only the publisher
    // can delete this listing".
    {
        const { fetchFn, calls } = fakeFetch([
            { status: 200, json: [] }, // DELETE affected no rows
            { status: 200, json: [{ id: 'proto-studio' }] }, // existence check: still live
        ]);
        const result = await deleteStoreApp('proto-studio', { session, fetchFn });
        eq(result.ok, false, 'RLS-refused delete → not ok');
        eq(result.error, 'not-author', 'RLS-refused delete → not-author');
        ok(calls[1].url.includes('&select=id'), 'existence check asks for the id only');
    }
    // Zero-row delete because it was ALREADY deleted → idempotent success.
    {
        const { fetchFn } = fakeFetch([
            { status: 200, json: [] },
            { status: 200, json: [] },
        ]);
        eq((await deleteStoreApp('proto-studio', { session, fetchFn })).ok, true, 'already gone → ok (idempotent)');
    }
}

if (failures > 0) {
    console.error(`\n${failures} assertion(s) FAILED`);
    process.exit(1);
}
console.log('\nAll storeCloud assertions passed ✅');
