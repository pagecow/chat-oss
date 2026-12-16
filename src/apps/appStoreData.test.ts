// Run: npx tsx src/apps/appStoreData.test.ts
//
// Locks the App Store's structural + AI-review parsing rules. The store's pure
// helpers are dependency-free (no Vite/Tauri imports at module scope), so this
// file runs headless — a regression in link validation or review parsing fails
// here instead of in front of a publisher.

import assert from 'node:assert/strict';
import {
    parseRepoUrl,
    validatePublishInput,
    parseReviewLine,
    parseReviewDecision,
    popularityScore,
    isStoreCategory,
    githubApiPath,
    canDeleteStoreApp,
    removeStoreApp,
    STORE_CATEGORIES,
    DEFAULT_CATEGORY,
    REVIEW_SYSTEM,
    NAME_MAX,
    DESCRIPTION_MAX,
    type PublishInput,
    type StoreApp,
} from './appStoreData';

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

const validInput = (over: Partial<PublishInput> = {}): PublishInput => ({
    name: 'Focus Timer',
    description: 'A simple pomodoro timer to stay productive.',
    category: 'Productivity',
    repoUrl: 'https://github.com/alice/focus-timer',
    ...over,
});

console.log('parseRepoUrl — the github.com allowlist');
{
    try {
        assert.deepEqual(parseRepoUrl('https://github.com/alice/focus-timer'), { repoUrl: 'https://github.com/alice/focus-timer' }, 'canonical repo page');
    } catch (err) {
        failures += 1;
        console.error('  ✗ canonical repo page');
        console.error('    ' + (err as Error).message);
    }
    const strip = parseRepoUrl('https://github.com/alice/focus-timer#readme?x=1');
    ok('repoUrl' in strip && strip.repoUrl === 'https://github.com/alice/focus-timer', 'fragment/query stripped');
    ok('error' in parseRepoUrl('https://bit.ly/download-now'), 'non-github host refused');
    ok('error' in parseRepoUrl('https://github.com.evil.example.com/alice/app'), 'lookalike host refused');
    ok('error' in parseRepoUrl('https://github.com/alice'), 'repo path required');
    ok('error' in parseRepoUrl('https://github.com/alice/app/issues/1'), 'deep paths refused (repo page only)');
    ok('error' in parseRepoUrl('http://github.com/alice/app'), 'http refused');
    ok('error' in parseRepoUrl('not a url'), 'garbage refused');
}

console.log('validatePublishInput — the publish form');
{
    eq(validatePublishInput(validInput()), null, 'valid submission passes');
    eq(validatePublishInput(validInput({ name: '' })), 'Give your app a name.', 'empty name');
    eq(validatePublishInput(validInput({ name: 'x'.repeat(NAME_MAX + 1) })), `App names are capped at ${NAME_MAX} characters.`, 'name cap');
    eq(validatePublishInput(validInput({ description: '' })), 'Add a description of what the app does.', 'empty description');
    eq(
        validatePublishInput(validInput({ description: 'x'.repeat(DESCRIPTION_MAX + 1) })),
        `Descriptions are capped at ${DESCRIPTION_MAX} characters.`,
        'description cap',
    );
    eq(validatePublishInput(validInput({ category: 'Games' })), 'Pick a category from the list.', 'unknown category');
    ok(validatePublishInput(validInput({ repoUrl: 'https://evil.example/a/b' }))?.includes('GitHub.com'), 'link rules surface in the form');
    eq(isStoreCategory('Health & Fitness'), true, 'category list intact');
}

console.log('STORE_CATEGORIES — Developer Tools leads; all business-function + learning + messaging/religion categories validate; no entertainment');
{
    // ChatOSS is built for developers — Developer Tools must be the first tab.
    eq(STORE_CATEGORIES[0], 'Developer Tools', 'Developer Tools leads the category list');
    eq(DEFAULT_CATEGORY, 'Developer Tools', 'default publish category is Developer Tools');
    // Enough categories to cover every role in a business (long-term charter)
    // plus the communication and faith buckets (20 and counting).
    ok(STORE_CATEGORIES.length >= 20, `category list covers all business functions + communication & faith (got ${STORE_CATEGORIES.length})`);
    // The five original categories survived both redesigns (existing listings stay valid).
    for (const cat of ['Developer Tools', 'Productivity', 'Education', 'Business', 'Health & Fitness']) {
        ok(STORE_CATEGORIES.includes(cat as (typeof STORE_CATEGORIES)[number]), `original category kept: ${cat}`);
    }
    // Every category on the list validates and is accepted by the publish form.
    for (const cat of STORE_CATEGORIES) {
        ok(isStoreCategory(cat), `category validates: ${cat}`);
        eq(validatePublishInput(validInput({ category: cat })), null, `category accepted by the form: ${cat}`);
    }
    // The new business-function categories are all present (one per role).
    for (const cat of [
        'Design', 'Product Management', 'Operations', 'Marketing', 'Sales',
        'Customer Relations', 'Human Resources', 'Legal & Compliance', 'Security & IT',
        'Reference & Knowledge', 'Writing & Notes', 'Data & Analytics', 'Finance',
    ]) {
        ok(isStoreCategory(cat), `business-function category present: ${cat}`);
    }
    // Messaging (email / team chat) and Religion (faith apps) are first-class
    // categories — the store explicitly wants these apps publishable.
    for (const cat of ['Messaging', 'Religion']) {
        ok(isStoreCategory(cat), `new category present: ${cat}`);
        eq(validatePublishInput(validInput({ category: cat })), null, `new category accepted by the form: ${cat}`);
    }
    // Entertainment / social categories are NOT on the list and are rejected by the form.
    for (const bad of ['Games', 'Social', 'Entertainment', 'Streaming', 'Dating']) {
        eq(isStoreCategory(bad), false, `entertainment category not allowed: ${bad}`);
        eq(validatePublishInput(validInput({ category: bad })), 'Pick a category from the list.', `entertainment category rejected: ${bad}`);
    }
}

console.log('REVIEW_SYSTEM — the reviewer allows Messaging + Religion; the bans stay');
{
    // The store rules the DeepSeek reviewer runs under. Messaging tools must
    // not be auto-rejected as "social networking", and religion apps must not
    // be auto-rejected as off-charter — both carve-outs are explicit.
    ok(REVIEW_SYSTEM.includes('Messaging'), 'prompt carves out workplace communication (Messaging)');
    ok(REVIEW_SYSTEM.includes('Religion'), 'prompt carves out faith apps (Religion)');
    ok(/social networking/i.test(REVIEW_SYSTEM), 'the social-networking ban is still stated');
    ok(/entertainment/i.test(REVIEW_SYSTEM), 'the entertainment ban is still stated');
    ok(/NO NSFW/i.test(REVIEW_SYSTEM), 'the NSFW ban is still stated');
}

console.log('parseReviewDecision / parseReviewLine — the DeepSeek verdict wire format');
{
    eq(parseReviewDecision('decision: approved | verdict: Looks great. | notes: '), 'approved', 'approved');
    eq(parseReviewDecision('decision: changes_needed | verdict: Fix the file path. | notes: publish a .aip release; add a license'), 'changes_needed', 'changes_needed');
    eq(parseReviewDecision('decision: rejected | verdict: A chat-bot friend. | notes: companionship is banned'), 'rejected', 'rejected');
    eq(parseReviewDecision('I think this is fine.'), null, 'no decision → null (caller falls back)');

    const parsed = parseReviewLine('decision: changes_needed | verdict: Fix X. | notes: do A; do B; ');
    eq(parsed.verdict, 'Fix X.', 'verdict parsed');
    eq(parsed.notes.join('|'), 'do A|do B', 'notes split + trimmed');
}

console.log('popularityScore — clicks win, recency is a tiebreaker');
{
    const now = Date.now();
    const clicked: StoreApp = {
        id: 'a', name: 'A', description: '', category: 'Productivity', repoUrl: 'https://github.com/a/a',
        publishedAt: now, clicks: 10,
        review: { decision: 'approved', verdict: '', notes: [], reviewedAt: now },
    };
    const fresh: StoreApp = { ...clicked, id: 'b', clicks: 0 };
    ok(popularityScore(clicked) > popularityScore(fresh), 'clicks outweigh recency');
    ok(popularityScore(fresh) > 0, 'a brand-new app still scores (half-life boost)');
}

console.log('githubApiPath — the live-check URL (2026-08 regression: the slash was encoded away)');
{
    eq(githubApiPath('https://github.com/facebook/react'), '/repos/facebook/react', 'owner/repo kept separate');
    eq(githubApiPath('https://github.com/alice/my-app'), '/repos/alice/my-app', 'hyphenated repo intact');
    eq(githubApiPath('https://bit.ly/x'), null, 'non-github → null');
    // The slash must stay a path separator; encoding it (facebook%2Freact)
    // makes api.github.com 404 even for real public repos — that was the bug.
    const path = githubApiPath('https://github.com/facebook/react') ?? '';
    ok(!path.includes('%2F') && !path.includes('%2f'), 'the separator slash is never encoded');
}

// ── Publisher delete (2026-09: "you need to be able to delete apps from the
// Store if you were the publisher") ──────────────────────────────────────────

const listing = (over: Partial<StoreApp> = {}): StoreApp => ({
    id: 'proto-studio',
    name: 'Proto Studio',
    description: 'Design tool.',
    category: 'Design',
    repoUrl: 'https://github.com/alice/proto-studio',
    publishedAt: 1755000000000,
    clicks: 0,
    review: { decision: 'approved', verdict: 'ok', notes: [], reviewedAt: 1755000001000 },
    ...over,
});

console.log('canDeleteStoreApp — the publisher-only rule');
{
    ok(canDeleteStoreApp(listing({ source: 'local' }), null), 'a local record is deletable even signed out');
    ok(canDeleteStoreApp(listing({ source: 'cloud', authorId: 'me' }), 'me'), 'cloud row owned by the viewer');
    ok(!canDeleteStoreApp(listing({ source: 'cloud', authorId: 'someone-else' }), 'me'), 'another publisher\'s cloud row');
    ok(!canDeleteStoreApp(listing({ source: 'cloud', authorId: 'me' }), null), 'signed out cannot delete a cloud row');
    ok(!canDeleteStoreApp(listing({ source: 'cloud' }), 'me'), 'cloud row with no recorded author (legacy) is not deletable client-side');
}

console.log('removeStoreApp — cloud row deleted first, then the local record');
{
    // Cloud row, RLS delete succeeds → the listing disappears from the catalog.
    {
        const calls: string[] = [];
        const result = await removeStoreApp(listing({ source: 'cloud', authorId: 'me' }), [
            listing({ source: 'cloud', authorId: 'me' }),
            listing({ id: 'other', source: 'cloud', authorId: 'other' }),
        ], {
            deleteCloud: async (id) => {
                calls.push(id);
                return { ok: true };
            },
        });
        eq(result.ok, true, 'cloud delete ok → ok');
        eq(calls.join(','), 'proto-studio', 'cloud delete called with the row id');
        eq(result.apps.length, 1, 'deleted row removed from the list');
        eq(result.apps[0].id, 'other', 'the other listing survives');
    }
    // Cloud row, RLS refuses (not the publisher) → NOTHING is removed, the
    // caller words the refusal instead of hiding a still-live listing locally.
    {
        const result = await removeStoreApp(listing({ source: 'cloud', authorId: 'someone' }), [listing({ source: 'cloud', authorId: 'someone' })], {
            deleteCloud: async () => ({ ok: false, error: 'not-author' }),
        });
        eq(result.ok, false, 'refused → not ok');
        eq(result.error, 'not-author', 'refused → not-author');
        eq(result.apps.length, 1, 'list unchanged after a refusal');
    }
    // Cloud row, signed out → sign-in-required (no silent local delete).
    {
        const result = await removeStoreApp(listing({ source: 'cloud' }), [listing({ source: 'cloud' })], {
            deleteCloud: async () => ({ ok: false, error: 'signed-out' }),
        });
        eq(result.error, 'sign-in-required', 'signed out → sign-in-required');
        eq(result.apps.length, 1, 'list unchanged when signed out');
    }
    // Local record signed out → local-only delete; the cloud is never touched.
    {
        let cloudCalls = 0;
        const result = await removeStoreApp(listing({ source: 'local' }), [listing({ source: 'local' })], {
            hasSession: () => false,
            deleteCloud: async () => {
                cloudCalls += 1;
                return { ok: true };
            },
        });
        eq(result.ok, true, 'local record deletes locally');
        eq(result.apps.length, 0, 'local record removed from the list');
        eq(cloudCalls, 0, 'no cloud request while signed out');
    }
    // Local record while SIGNED IN → best-effort cloud delete first (an approved
    // local row may have just been pushed by the auto-migration), failures
    // ignored — the local record is always ours to remove.
    {
        let cloudCalls = 0;
        const result = await removeStoreApp(listing({ source: 'local' }), [listing({ source: 'local' })], {
            hasSession: () => true,
            deleteCloud: async () => {
                cloudCalls += 1;
                return { ok: false, error: 'network' };
            },
        });
        eq(result.ok, true, 'local record still deletes when the cloud attempt fails');
        eq(cloudCalls, 1, 'signed-in local delete attempts the cloud row too');
    }
}

if (failures) {
    console.error(`\n${failures} assertion(s) FAILED`);
    process.exit(1);
}
console.log('\nAll appStoreData assertions passed ✅');
