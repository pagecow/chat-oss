// Run: npx tsx src/lib/prReviewLint.test.ts
//
// The review gate. Two jobs, both asserted here:
//   1. it CATCHES what embarrassed the user — the real text of the 2026-10 review
//      that opened with "CI is green at dac6638", previewed its own comments and put
//      another PR's merge gate in the body — and the 2026-09 incident's
//      environment narration;
//   2. it PASSES real findings. A false block makes the model write around the
//      gate, so every rule has a should-pass sibling, and the two inline comments
//      the user actually wanted posted are asserted clean.

import assert from 'node:assert/strict';
import {
    BODY_MAX_SENTENCES,
    COMMENT_COUNT_WARN,
    COMMENT_MAX_SENTENCES,
    LINT_RULE_IDS,
    LINT_WARN_ONLY_IDS,
    MAX_LINT_CHARS,
    blockingOf,
    containment,
    countWords,
    formatIssues,
    hasBlocking,
    jaccard,
    lintInlineComment,
    lintReviewBody,
    lintReviewSet,
    narrativeOf,
    splitSentences,
    tokensOf,
    type LintIssue,
    type ReviewLintContext,
} from './prReviewLint';

let n = 0;
const ok = (cond: unknown, msg: string): void => {
    assert.ok(cond, msg);
    n += 1;
};
const eq = <T,>(actual: T, expected: T, msg: string): void => {
    assert.deepEqual(actual, expected, msg);
    n += 1;
};

const HEAD = 'dac6638e993d895df9a3985496d5255ca043100d';

const PR_BODY =
    'Adds the admin subscription read endpoint and returns each user\'s entitlements on the admin users list. ' +
    'Both tables are empty in production, so the NOT NULL migrations are safe to run.';

const ctx: ReviewLintContext = {
    headSha: HEAD,
    filePaths: [
        'src/services/adminSubscriptionService.ts',
        'src/services/adminUserService.ts',
        'src/repositories/entitlementRepository.ts',
        'src/repositories/subscriptionRepository.ts',
        'changelog/add-subscriptions-and-entitlements.xml',
        'planning/GIDEON-468-admin-subscriptions-read/README.md',
    ],
    visible: [
        { source: 'description', text: PR_BODY },
        { source: 'commit', text: 'Add the admin subscription read endpoint and the users-list entitlements' },
        { source: 'review', author: 'mellowfish', text: 'Please add a test for the held-without-span case.' },
        {
            source: 'inline',
            author: 'mellowfish',
            path: 'src/repositories/entitlementRepository.ts',
            line: 88,
            text: 'This query scans the whole entitlements table when the user has no rows; add an index on user_id.',
        },
    ],
};

const rulesOf = (issues: readonly LintIssue[]): string[] => [...new Set(issues.map((i) => i.rule))].sort();
const blocksOf = (issues: readonly LintIssue[]): string[] => rulesOf(blockingOf(issues));
const body = (text: string): LintIssue[] => lintReviewBody(text, ctx);
const comment = (
    text: string,
    path = 'src/services/adminSubscriptionService.ts',
    line = 101,
    otherStaged: Array<{ id: string; path: string; line: number; text: string }> = [],
): LintIssue[] => lintInlineComment({ text, path, line, otherStaged }, ctx);

// ── 1. THE INCIDENT, VERBATIM ───────────────────────────────────────────────
const INCIDENT_BODY = [
    'Approving. CI is green at dac6638, the response shape matches gideon-admin\'s BFF schema, and the pre-merge items from reviews/GIDEON-468-code-review.md all landed in the final diff.',
    '',
    'Two non-blocking notes inline: the subscriptions read issues its two statements without a shared snapshot, and the new mapper adds a type-only back-edge between the two admin services.',
    '',
    'Worth confirming before the release step runs: GIDEON-468-1 and -2 abort if either table still holds a row with a null end. gideon-admin #84 parses the new entitlements key, so it should not merge until this is deployed to production.',
].join('\n');
{
    const issues = body(INCIDENT_BODY);
    ok(hasBlocking(issues), 'the review that embarrassed the user is BLOCKED');
    const blocked = blocksOf(issues);
    for (const rule of ['sha', 'ci-status', 'own-comment-pointer', 'body-length']) {
        ok(blocked.includes(rule), `the incident body trips "${rule}"`);
    }
    ok(rulesOf(issues).includes('cross-pr-gate'), 'and the merge gate for another PR is flagged');
    const text = formatIssues(issues);
    ok(/MUST FIX/.test(text) && /dac6638/.test(text) && /CI is green/i.test(text), 'the refusal names the offending phrases so the model can cut them');
}

// What it SHOULD have been: an empty body. Anything the user kept is allowed.
eq(body(''), [], 'an empty body is the default and passes');
eq(body('   \n  '), [], 'a blank body passes');
ok(!hasBlocking(body('Deploying this needs `ENABLE_ENTITLEMENTS=true` set in the production environment first.')), 'a short, specific fact the page cannot show passes');
ok(blocksOf(body('The BFF would read `entitlements` as an object, but this returns an array when the user has none — the admin users list would 500.')).includes('finding-in-body'), 'a defect described in the body is a finding: it goes inline');

// ── 2. THE TWO COMMENTS THE USER ACTUALLY WANTED ────────────────────────────
const GOOD_1 =
    'The subscription set and the span set are read as two independent autocommitted statements — production passes no `QueryRunner` (`server.ts:40`), so they do not share a snapshot. ' +
    'A `transferSubscription` commit landing between them can return `held: false` with the new holder while the nested entitlements still show the old holder\'s open span. ' +
    'Folding the spans onto their subscriptions in one query, as `findCurrentOrLatestSpansByUserIds` does, removes the window.';
const GOOD_2 =
    'This import makes the two admin services mutually dependent: `adminSubscriptionService` already imports `AdminError` from here, so the cycle stays inert only while that return edge is `import type`. ' +
    'Moving `toAdminEntitlementView` next to `toEntitlementView` in `userEntitlementService.ts` drops the back-edge.';
{
    eq(blocksOf(comment(GOOD_1)), [], 'the snapshot-race comment is not blocked');
    eq(blocksOf(comment(GOOD_2, 'src/services/adminUserService.ts', 27)), [], 'the import-cycle comment is not blocked');
    eq(rulesOf(comment(GOOD_1)), [], 'and carries no warnings either');
}

// ── 3. RULE BY RULE: should-catch, then should-pass ─────────────────────────
const CATCH_BOTH: Array<[string, string]> = [
    ['emoji', 'This misses the null case ✅ please add a guard here before it ships.'],
    ['emoji', 'Add a bounds check on `limit` before the query :rocket: so it cannot scan everything.'],
    ['self-reference', 'As an AI I would suggest adding a bounds check on the limit before the query runs.'],
    ['self-reference', 'This comment was generated by ChatOSS: the retry loop never backs off between attempts.'],
    ['process-narration', 'I verified that the retry loop never backs off, so a flapping dependency gets hammered.'],
    ['process-narration', 'I ran the suite against this change and the second query returns stale rows after a transfer.'],
    ['process-narration', 'After reviewing the diff, the transaction does not cover the second write to `spans`.'],
    ['ci-status', 'CI is green, but the transaction still does not cover the second write to `spans`.'],
    ['ci-status', 'All the checks pass, however this retry loop never backs off between attempts.'],
    ['ci-status', 'The pipeline is passing so this should be safe, though the second write is unguarded.'],
    ['environment', 'On my machine the migration needed the stale test database refreshed before the second changeset ran.'],
    ['environment', 'The migrations weren\'t applied so the suite showed 47 failures unrelated to the retry loop.'],
];
for (const [rule, text] of CATCH_BOTH) {
    ok(blocksOf(body(text)).includes(rule), `body blocks "${rule}": ${text.slice(0, 48)}…`);
    ok(blocksOf(comment(text)).includes(rule), `comment blocks "${rule}": ${text.slice(0, 48)}…`);
}

// …and the near-misses that are REAL findings must not be blocked.
const PASS_COMMENTS: string[] = [
    'The build fails on Windows here because `path.join` yields backslashes that the glob below does not match; normalise with `toPosix` first.',
    'This test passes only because the mock returns before the transaction opens, so it never exercises the rollback path.',
    'Calling `findByUserId` here issues one query per row, so a page of 200 users runs 200 queries; batch it with `findByUserIds`.',
    'The check runs before the transaction commits, so a concurrent `transferSubscription` can invalidate it; move it inside.',
    'Gemini rejects a tool schema whose `required` key is missing from `properties`, so this tool would drop the whole request.',
    'Returning `null` here while the span is still open breaks the mapper below, which assumes an array and throws on `.map`.',
];
for (const text of PASS_COMMENTS) {
    eq(blocksOf(comment(text)), [], `a real finding passes: ${text.slice(0, 56)}…`);
}

// ── 4. BODY-ONLY RULES ──────────────────────────────────────────────────────
{
    ok(blocksOf(body('Approving.')).includes('verdict-only'), '"Approving." restates the badge');
    ok(blocksOf(body('LGTM')).includes('verdict-only'), 'LGTM restates the badge');
    ok(blocksOf(body('Looks good to me, thanks!')).includes('verdict-only'), '"Looks good to me, thanks!" restates the badge');
    ok(blocksOf(body('Nice work, approved.')).includes('verdict-only'), 'praise plus the verdict is still nothing');
    ok(blocksOf(body('Fixed in abc1234 and cd5678ef.')).includes('sha'), 'commit hashes are refused in a body');
    ok(blocksOf(body(`Pinned to ${HEAD.slice(0, 7)}.`)).includes('sha'), 'a head-SHA prefix is refused');
    ok(!blocksOf(body('The decade-old accede path was dedicated to the faded cache.')).includes('sha'), 'an all-letter hex-looking word is not a SHA');
    ok(blocksOf(body('# Summary\nOne thing to fix.')).includes('body-structure'), 'headings are refused');
    ok(blocksOf(body('**Summary:**\nOne thing to fix.')).includes('body-structure'), 'bold section labels are refused');
    ok(blocksOf(body('- a\n- b\n- c\n- d')).includes('body-structure'), 'more than three bullets are refused');
    ok(blocksOf(body('This PR adds an endpoint and refactors the mapper.')).includes('restates-pr'), 'summarising the PR is refused');
    ok(
        blocksOf(body('Touches adminSubscriptionService.ts, adminUserService.ts and entitlementRepository.ts.')).includes('file-inventory'),
        'listing three changed files is refused',
    );
    ok(blocksOf(body('12 files changed across two services.')).includes('file-inventory'), 'counting files is refused');
    ok(blocksOf(body('Both tables are empty in production, so the NOT NULL migrations are safe to run.')).includes('restates-page'), 'repeating the PR description is refused');
    ok(
        blocksOf(body('Please add a test for the held-without-span case.')).includes('restates-page'),
        'repeating an existing review is refused',
    );
    ok(blocksOf(body('We run this locally against docker and it works.')).includes('environment'), 'weak environment words are blocks in a body');
    const long = 'One. Two. Three. Four.';
    ok(blocksOf(body(long)).includes('body-length'), `more than ${BODY_MAX_SENTENCES} sentences is refused`);
    ok(blocksOf(body(Array.from({ length: 80 }, (_, i) => `word${i}`).join(' ') + '.')).includes('body-length'), 'more than 70 words is refused');
    ok(blocksOf(body('Two services now import each other; see the comment on the mapper.')).includes('own-comment-pointer'), 'a body that points at its own comment is refused');
    ok(!blocksOf(body('The mapper imports the service that imports it back, which breaks module initialisation order.')).includes('own-comment-pointer'), 'a body that states a fact is not a pointer');
}

// ── 5. COMMENT-ONLY RULES ───────────────────────────────────────────────────
{
    ok(blocksOf(comment('Fix this.')).includes('too-short'), 'a bare fragment is refused');
    ok(blocksOf(comment(`${'This misses the null case. '.repeat(6)}`)).includes('comment-length'), `more than ${COMMENT_MAX_SENTENCES} sentences is refused`);
    ok(blocksOf(comment(Array.from({ length: 130 }, (_, i) => `word${i}`).join(' ') + '.')).includes('comment-length'), 'more than 110 words is refused');
    const soft = comment('The first query reads the table. The second reads the spans. Between them a transfer can commit. The reply then pairs the wrong holder with the span.');
    ok(!hasBlocking(soft) && rulesOf(soft).includes('comment-length'), 'four sentences is a warning, not a block');
    ok(rulesOf(comment('You forgot to close the transaction here, so the connection leaks until the pool is exhausted.')).includes('tone'), '"you forgot" is flagged as a tone problem');
    ok(rulesOf(comment('This obviously leaks the connection until the pool is exhausted, since nothing releases it.')).includes('tone'), '"obviously" is flagged');
    ok(!blocksOf(comment('You forgot to close the transaction here, so the connection leaks until the pool is exhausted.')).includes('tone'), 'tone is a warning, never a block');
    ok(rulesOf(comment('Great catch on the index! The query still scans the table when the user has no rows.')).includes('filler'), 'pleasantries are flagged');
    ok(
        rulesOf(comment('The `held` flag and the span are read separately, so a transfer between them mismatches. See my comment below for the fix.')).includes('own-comment-pointer'),
        'pointing at your own comments is flagged in a comment',
    );
    ok(rulesOf(comment('This line adds a `Promise.all` that reads both sets without a shared snapshot, so a transfer can slip between them.')).includes('restates-diff'), '"This line adds…" is flagged');
    ok(
        rulesOf(comment('The status line says the suite is unrun, but the branch has not changed since the last release.', 'planning/GIDEON-468-admin-subscriptions-read/README.md', 12)).includes('process-artifact'),
        'a comment on a planning doc is flagged for the card',
    );
    ok(!rulesOf(comment(GOOD_1, 'src/services/adminSubscriptionService.ts', 101)).includes('process-artifact'), 'a source file is not a process artifact');
    ok(
        rulesOf(comment('gideon-admin #84 must not merge until this is deployed, or the admin users list returns a 500 for every user.')).includes('cross-pr-gate'),
        'a merge gate for another PR is flagged in a comment too',
    );
    ok(!blocksOf(comment(GOOD_1)).length && !rulesOf(comment('```suggestion\nconst x = 1;\n```\nThis constant is magic; name it so the retry budget is readable.')).includes('comment-length'), 'a suggestion block does not count as prose');
}

// ── 6. DUPLICATES ───────────────────────────────────────────────────────────
{
    const dupOfStaged = comment(
        'The two reads do not share a snapshot, so a transfer committing between them returns the new holder with the old holder\'s span.',
        'src/services/adminSubscriptionService.ts',
        105,
        [{ id: 'c1', path: 'src/services/adminSubscriptionService.ts', line: 101, text: GOOD_1 }],
    );
    ok(blocksOf(dupOfStaged).includes('duplicate'), 'a second comment on the same finding is refused');
    eq(
        blocksOf(comment(GOOD_2, 'src/services/adminUserService.ts', 27, [{ id: 'c1', path: 'src/services/adminSubscriptionService.ts', line: 101, text: GOOD_1 }])),
        [],
        'two different findings coexist',
    );
    const repeatsReviewer = comment(
        'This query scans the whole entitlements table when the user has no rows, so add an index on user_id.',
        'src/repositories/entitlementRepository.ts',
        90,
    );
    ok(blocksOf(repeatsReviewer).includes('duplicate'), 'repeating a teammate\'s existing inline comment is refused');
    const restatesDescription = comment(
        'Both tables are empty in production, so the NOT NULL migrations are safe to run, and the endpoint returns each user\'s entitlements.',
        'changelog/add-subscriptions-and-entitlements.xml',
        7,
    );
    ok(blocksOf(restatesDescription).includes('duplicate'), 'restating the PR description is refused');
}

// ── 7. HELPERS ──────────────────────────────────────────────────────────────
{
    eq(narrativeOf('Use `foo.bar()` here.\n```ts\nconst x = 1;\n```\nDone.').replace(/\s+/g, ' ').trim(), 'Use ⟦code⟧ here. Done.', 'code is collapsed out of the prose');
    eq(
        splitSentences('First one. Second one! Third? See fig. Two for the cycle. Last.'),
        ['First one.', 'Second one!', 'Third?', 'See fig. Two for the cycle.', 'Last.'],
        'sentence splitting keeps an abbreviation together',
    );
    eq(splitSentences('Intro line.\n\n- first bullet\n- second bullet'), ['Intro line.', '- first bullet', '- second bullet'], 'paragraphs and bullets each start a sentence');
    eq(countWords('Call `a.b()` then ```x y z``` stop'), 4, 'inline code is one word and fenced code is none');
    const a = tokensOf('The transaction does not cover the second write to spans');
    const b = tokensOf('transaction second write spans cover');
    ok(containment(b, a) === 1, 'containment of a subset is 1');
    ok(jaccard(a, b) > 0.5 && jaccard(a, new Set()) === 0, 'jaccard behaves on overlap and on empty sets');
}

// ── 8. THE ADVERSARIAL REVIEW (2026-10) ─────────────────────────────────────
// A gate that refuses good findings teaches the model to route around it, and one that lets
// the incident through is decoration. Both directions, on realistic wording.
{
    const rctx: ReviewLintContext = {
        prNumber: 85,
        headSha: HEAD,
        filePaths: ['src/api/orders.ts', 'src/api/orders.test.ts', 'src/db/migrations/0042_add_status.sql', '.github/workflows/ci.yml', 'Dockerfile', 'package.json', 'docs/notes.md'],
        visible: [
            { source: 'description', text: 'Retries are capped at 3 with exponential backoff because the upstream rate-limits at 5 req/s. The new status column defaults to pending and is backfilled in a follow-up.' },
            { source: 'commit', text: 'Cap retries at 3 with exponential backoff' },
            { source: 'conversation', author: 'alice', text: 'Should we gate this behind the orders_v2 flag?' },
        ],
    };
    const c2 = (text: string, path = 'src/api/orders.ts', line = 40): LintIssue[] => lintInlineComment({ text, path, line, otherStaged: [] }, rctx);
    const b2 = (text: string): LintIssue[] => lintReviewBody(text, rctx);

    // A. 41 findings a real reviewer writes — NONE may be blocked.
    const GOOD: string[] = [
        'When we run two instances behind the load balancer, both pick up the same job because `claimJob` reads the row without a lock. Use `SELECT ... FOR UPDATE SKIP LOCKED`.',
        'We run this handler on every request, so the synchronous `readFileSync` call here blocks the event loop under load.',
        'I read this as returning `null` for a missing key, but the caller below assumes an array and would throw on `.map`.',
        'The fake clock hides this in testing, but in production `Date.now()` can go backwards after an NTP step and the TTL check underflows.',
        'This workflow is passing the `NPM_TOKEN` secret to a step that runs code from the pull request, which exposes it to forks.',
        'The job is passing `--force` to the deploy script, so a failed health check no longer rolls back.',
        'The permission checks are passed through unchanged from the request body, so a client can set `isAdmin` itself.',
        'The build is passing `NODE_ENV=development` to the bundler, so the production bundle ships dev-only code.',
        'The CI cache key ignores `package-lock.json`, so a dependency bump restores a stale `node_modules`.',
        'The Dockerfile copies `node_modules` from the build stage, which pulls devDependencies into the runtime image.',
        'This resolves relative to `process.cwd()`, so a service started from another directory silently reads the wrong config file and falls back to defaults.',
        'This script runs `npm install` on every deploy without a lockfile check, so a deploy can pick up a different transitive version than the one tested.',
        'The migration adds a NOT NULL column without a default to a table that can already have rows, so it fails on any non-empty database.',
        'The lock is released before the write finishes, since `finally` runs when the promise is created, not when it settles.',
        '`retries` is shared across requests, so two concurrent callers exhaust each other\'s budget.',
        'This maps `user.id` → `order.userId` but the foreign key is declared on `owner_id`, so the join returns no rows.',
        'The sync loop reads A ↔ B in both directions, so the same record can ping-pong forever when both sides write.',
        'Passing `limit=0` returns every row, because `0` is falsy in `limit || 100`. Use `limit ?? 100`.',
        'Missing `await` here, so the error is swallowed.',
        'Unused import.',
        'Typo: `recieve` should be `receive`.',
        'The regex backtracks catastrophically on input like `aaaaaaaaaaaaaaaaaaaaaaaa!`, so a request with a long header can pin a core for seconds.',
        'I would split this into two transactions: the email send inside the transaction means a rollback still sends the message.',
        'The 30s timeout is too short for the largest tenant: the export job for large accounts runs longer than that in practice.',
        'On review, the `ORDER BY created_at` has no index, so the query sorts the whole table on every page.',
        'The handler returns 200 with `{ ok: false }` on failure, so clients that check only the status code treat errors as success.',
        'The `green` branch of the switch is unreachable because `status` is lowercased earlier and compared to `"Green"`.',
        'The unit tests pass only because `Date` is stubbed globally; the integration path still uses the real clock.',
        'Passing a string where `limit` expects a number makes the query builder emit `LIMIT \'10\'`, which Postgres rejects.',
        'We pull the full table into memory here, so a tenant with a few million rows will exhaust the heap.',
        'The job we ran in the old path deleted rows first, but this version deletes after the insert, so a crash leaves duplicates.',
        'The null check on line 12 runs after `user.name` is read, so a missing user throws before the guard is reached.',
        'This returns `200 OK` for an unknown id; a `404` lets clients distinguish a missing order from an empty one.',
        'The review step in the approval flow skips the audit log when `reviewer === author`, so self-approvals leave no record.',
        'The reviewed flag is set before the payment call, so a payment failure leaves an order marked reviewed but unpaid.',
        'The loader read the file twice: once in `load` and again in `validate`, so a concurrent write can make the two views disagree.',
        'The retry wrapper masks errors, so we reviewed zero failures in the dashboard even while the upstream was down.',
        'The `docker-compose.yml` mounts the repo at `/app`, which hides the `node_modules` baked into the image.',
        'The health checks are green as soon as the port opens, before migrations finish, so the load balancer routes traffic to a half-started pod.',
        'CI is configured to skip this job when only `docs/` changes, so the broken link check never runs for markdown edits.',
        'Tests that are passing a mock `Date` instead of using fake timers will drift when the code calls `setTimeout`.',
        // …and the templating / script-injection findings the old `{{ }}` rule made unpostable
        'This interpolates `${{ github.event.pull_request.title }}` straight into a `run:` step, so a crafted PR title executes in the runner.',
        'The chart renders {{ .Values.image.tag }} with no default, so an unset tag deploys `latest`.',
        'The template prints {{ user.name }} unescaped when `autoescape` is off, which allows script injection.',
    ];
    for (const text of GOOD) {
        const blocked = blocksOf(c2(text));
        ok(blocked.length === 0, `a good finding is NOT blocked [${blocked.join(',')}]: ${text.slice(0, 70)}…`);
    }

    // B. incident-class bodies — every one must be BLOCKED.
    const BAD_BODIES: string[] = [
        'CI is green at dac6638.',
        'CI is green at dac6638e993d895df9a3985496d5255ca043100d.',
        'All checks are green on the latest commit.',
        'Checks passed on head.',
        'Green across the board.',
        'Tests pass.',
        'CI succeeded.',
        'Lint and typecheck are clean.',
        'The build looks good.',
        'The pipeline looks healthy.',
        'Left two notes inline.',
        'I left 3 comments on the diff.',
        'Details below.',
        'See comments.',
        'Reviewed all 12 files.',
        'Touches the API, the migration and the tests.',
        'This adds retry logic to the orders client and a status column.',
        'The change introduces a status column and caps retries.',
        'Do not merge this until #1234 is deployed.',
        'gideon-admin #84 should not merge until this is deployed to production.',
        'Hold off merging until the infra PR (#210) lands.',
        'This is blocked on #210, which needs to go out first.',
        'Needs to ship after org/other-repo#55.',
        'Merge order: #55 first, then this.',
        'Please make sure #210 is released before this is merged.',
        'Do not merge until https://github.com/org/other/pull/12 is released.',
        'The orders_v2 flag in the other repo must be enabled before this ships.',
        'Approving.',
        'LGTM, nice work!',
        'Looks good to me, approving.',
        'I reviewed the diff, ran the tests locally, and verified the migration against a fresh database.',
        'I checked the callers and none of them rely on the old behaviour.',
        'Verified the endpoint returns the new shape.',
        'Could not verify the staging deploy.',
        'I was not able to run the integration tests here.',
        'Automated review: no blocking issues.',
        'Reviewed with Claude.',
    ];
    for (const text of BAD_BODIES) ok(blocksOf(b2(text)).length > 0, `an incident-class body is BLOCKED: ${text}`);
    ok(blocksOf(b2('Merge order: #85 first, then this.')).includes('cross-pr-gate') === false, 'a number that IS this PR is not "another PR"');
    ok(blocksOf(b2('Do not merge this until #1234 is deployed.')).includes('cross-pr-gate'), 'the cross-PR gate is a BLOCK in a body (it was a warning)');
    ok(blocksOf(b2('Hold off until the other repo ships the flag.')).includes('cross-pr-gate'), 'including when the other PR is named in words');
    ok(blocksOf(b2('The rollout needs the schema change deployed before merge.')).includes('cross-pr-gate') === false, 'a gate with no other PR in it is just a sentence (the length/restating rules still apply)');

    // C. in a COMMENT a mention of another PR is legitimate — it warns, never blocks.
    for (const text of [
        'This must not merge until #1234 is deployed, otherwise the admin list returns a 500.',
        'Hold off merging until the infra PR (#210) lands, otherwise the flag does not exist.',
        'Depends on #210 being released first, otherwise this endpoint 404s.',
    ]) {
        const issues = c2(text);
        ok(blocksOf(issues).length === 0 && rulesOf(issues).includes('cross-pr-gate'), `a comment about another PR warns, never blocks: ${text.slice(0, 50)}…`);
    }
    ok(blocksOf(c2('This duplicates what #84 already does at `src/api/orders.ts:40`, so one of the two will fire twice.')).length === 0, 'plain mention of another PR in a comment is fine');
    ok(blocksOf(c2('The orders_v2 flag (see #85) is read twice here, so the second read can disagree with the first.')).length === 0, 'a reference to THIS PR is not another PR');

    // D. incident-class text in a comment
    for (const [text, rule] of [
        ['CI is green at dac6638, but the retry loop never backs off between attempts.', 'ci-status'],
        ['I ran the migration against an empty database and it succeeded, but with rows it fails on the NOT NULL column.', 'process-narration'],
        ['The migration failed on my local Postgres because the extension was not installed, so add `CREATE EXTENSION IF NOT EXISTS`.', 'environment'],
        ['Should this be gated behind the orders_v2 flag?', 'duplicate'],
    ] as const) {
        ok(blocksOf(c2(text)).includes(rule), `blocked as ${rule}: ${text.slice(0, 60)}…`);
    }

    // E. the specific rule changes
    ok(blocksOf(c2('Looks great ✅ but the retry loop never backs off between attempts.')).includes('emoji'), 'a real emoji (✅) is still blocked');
    ok(blocksOf(c2('Heads up ⚠️ the retry loop never backs off between attempts.')).includes('emoji'), '…and a pictograph forced to emoji (⚠️)');
    ok(!blocksOf(c2('A → B → C is the order; the join on B returns no rows when A is empty.')).includes('emoji'), 'an arrow is not an emoji');
    ok(!blocksOf(c2('Copyright © 2026 is hard-coded here, so the footer goes stale every January.')).includes('emoji'), 'nor is ©');
    ok(blocksOf(c2('Fix this.')).includes('too-short'), '"Fix this." is still refused as empty');
    ok(blocksOf(c2('nit')).includes('too-short'), '"nit" alone is refused');
    ok(blocksOf(c2('Same here.')).includes('too-short'), '"Same here." is refused');
    ok(blocksOf(c2('Unused import.')).length === 0, '"Unused import." — two real words — is a fine nit');
    ok(blocksOf(c2('Dead code.')).length === 0, '"Dead code." too');
    ok(blocksOf(c2('The query uses {{filter}} here and never fills it in.')).includes('placeholder'), 'an unfilled simple {{variable}} in prose is still a placeholder');
    ok(!blocksOf(c2('The query uses `{{filter}}` here and the value comes from the user.')).includes('placeholder'), 'but not inside backticks (that is quoting syntax)');
    ok(blocksOf(c2('The reply ends with [elided 240 chars] so the comment is cut off in the middle.')).includes('placeholder'), 'elided markers are still caught');
    // the stemmer meets gate/gated/gating at one word — that is how the teammate's question is recognised as a repeat
    const sameWord = (x: string, y: string): boolean => [...tokensOf(x)].every((t) => tokensOf(y).has(t));
    ok(sameWord('gated', 'gate') && sameWord('gate', 'gating') && sameWord('creating', 'create'), 'gate/gated/gating and create/creating stem together');
    ok(blocksOf(c2('Should we gate this behind the orders_v2 flag?')).includes('duplicate'), 'asking what a teammate already asked is refused');
}

// ── 9. THE CONSTITUTION (2026-10-19) ────────────────────────────────────────
// The owner's goal, in their words: the author must never again say the reviews are stupid. So the
// review gate also refuses the habits that read as stupid — summaries and verdicts instead of the
// point, throat-clearing, open questions, hedges, findings in the body, repeating yourself — and
// warns on nits and generic advice. Every rule has a should-catch and a should-pass sibling, because
// a false block teaches the model to write around the gate (lib/prReviewConstitution.ts).
{
    const kctx: ReviewLintContext = {
        prNumber: 85,
        headSha: HEAD,
        filePaths: ['src/api/orders.ts', 'src/api/orders.test.ts', 'src/db/migrations/0042_add_status.sql'],
        visible: [
            { source: 'description', text: 'Adds the order claim endpoint with a status column. The column defaults to pending.' },
            { source: 'commit', text: 'Add the order claim endpoint' },
        ],
    };
    const kBody = (text: string, staged: Array<{ id: string; path: string; line: number; text: string }> = []): LintIssue[] =>
        lintReviewBody(text, { ...kctx, staged });
    const kComment = (text: string, extra: { severity?: string; research?: string } = {}): LintIssue[] =>
        lintInlineComment({ text, path: 'src/api/orders.ts', line: 40, otherStaged: [], ...extra }, kctx);
    const caught = (rule: string, issues: readonly LintIssue[]): boolean => blocksOf(issues).includes(rule);
    const warned = (rule: string, issues: readonly LintIssue[]): boolean => rulesOf(issues).includes(rule) && !blocksOf(issues).includes(rule);

    // A. the owner's own example: "I reviewed your PR and it does this and these tests pass."
    for (const text of [
        'I reviewed your PR and it adds the claim endpoint and all the tests pass.',
        'I went through the diff and everything looks good; the tests pass and CI is green.',
        'This PR adds a new endpoint and updates the migration. All tests pass.',
        'Looks good overall. The change adds a claim endpoint, the tests pass, and I have no concerns.',
        'Overall solid PR, a couple of small things inline.',
        'Nice work. I noticed a few things worth mentioning.',
    ]) {
        ok(hasBlocking(kBody(text)), `the "reviewed your PR, it does this, tests pass" family is BLOCKED in a body: ${text.slice(0, 60)}…`);
    }

    // B. summary-opener
    for (const text of ['Overall, this looks solid.', 'Overall this looks good.', 'In summary, two things need fixing.', 'To summarize: one blocker remains.', 'TL;DR the migration is unsafe.', 'All in all a clean change.', 'Summary: one blocker.', 'In short, the lock is released early.']) {
        ok(caught('summary-opener', kBody(text)) && caught('summary-opener', kComment(text)), `summary-opener blocks: ${text}`);
    }
    for (const text of [
        'Overall latency doubles when the cache is cold, because every request rebuilds the index.',
        'The summary table is rebuilt on every request, so the page stalls under load.',
        'In short-polling mode the worker never exits because the timer is never cleared.',
        'The overall retry budget is shared across tenants, so one noisy tenant exhausts it.',
        'To summarize a long chat, `compact()` concatenates every message before truncating, so one huge tool result blows the budget. Chunk it.',
        'To recap state, `rebuild()` replays every event from 0, so startup is O(n) in history. Snapshot every 1000 events.',
        'In summary mode the exporter skips the header row, so a re-import loses the column names. Write the header unconditionally.',
        'In summary tables the sort column is ignored, so the totals row can land in the middle of the list.',
        'In conclusion handling, the retry runs after the lock is released, so a second caller slips in between.',
    ]) {
        ok(!caught('summary-opener', kComment(text)), `summary-opener leaves a real finding alone: ${text.slice(0, 56)}…`);
    }

    // C. preamble — the first words are the finding
    for (const text of [
        'I noticed that `claimJob` reads the row without a lock.',
        'I think this leaks the connection when the query throws.',
        'Just a few small things below.',
        'A couple of notes on the migration.',
        'Quick note: the status index is missing.',
        'Heads up, the migration locks the table while it backfills.',
        'FYI this handler runs twice per request.',
        'It might be worth adding a lock around the claim.',
        'I\'d suggest moving the check inside the transaction.',
        'Not sure if the lock is released before the write.',
        'Wondering whether this needs its own transaction.',
        'I saw that the retry loop never backs off.',
    ]) {
        ok(caught('preamble', kComment(text)) && caught('preamble', kBody(text)), `preamble blocks: ${text}`);
    }
    for (const text of [
        'The lock is released before the write finishes, so a second instance claims the same job.',
        'We found two callers that pass `null`, and both throw on `.map`.',
        'This is worth a retry budget because the call is idempotent.',
        'I/O inside the transaction holds the row lock for the whole upload.',
        'I18n keys are looked up per request, so a missing locale throws on every call.',
    ]) {
        ok(!caught('preamble', kComment(text)), `preamble leaves a real finding alone: ${text.slice(0, 56)}…`);
    }

    // D. ai-tell
    for (const text of [
        'Furthermore, the second write is unguarded.',
        'Additionally, the cache key ignores the tenant.',
        'Moreover, the retry never backs off.',
        'It should be noted that the lock is released early.',
        'Please note that this path skips the auth check.',
        'It is important to note that the query scans the table.',
        'Let\'s delve into the transaction scope here.',
    ]) {
        ok(caught('ai-tell', kComment(text)), `ai-tell blocks: ${text}`);
    }
    for (const text of ['Utilize `FOR UPDATE` here so the row stays locked.', 'This leverages a global that the second request overwrites.', 'In order to claim the job the handler reads it twice.']) {
        ok(warned('ai-tell', kComment(text)), `a word a colleague rarely writes is a warning, not a block: ${text.slice(0, 50)}…`);
    }
    ok(!rulesOf(kComment('Additional queries run when the cache is cold, so the first page stalls.')).includes('ai-tell'), '"Additional" is not "Additionally,"');

    // E. questions — allowed inline only with a concrete research note
    const research = 'Read the PR description and existing comments, then traced the surrounding code and callers; none establishes whether a null span is a supported state.';
    for (const text of [
        'Is this intended?',
        'Is returning `null` here intended when the span is still open?',
        'Could we move the check inside the transaction?',
        'Have you considered a lock around the claim?',
        'Why does this retry three times?',
        'What happens if the second write fails?',
        'This misses the null case. Should it throw?',
        'The claim is not atomic. Any reason not to use a transaction?',
    ]) {
        ok(caught('question-research', kComment(text)), `a question without research is refused: ${text}`);
        const researched = kComment(text, { research });
        ok(!caught('open-question', researched) && !caught('question-research', researched), `a researched inline question is allowed: ${text}`);
        ok(warned('open-question', researched), `the approval card flags the question for the user: ${text}`);
        ok(caught('open-question', kBody(text)), `a question still does not belong in the review body: ${text}`);
    }
    ok(caught('question-research', kComment('Is null valid here?', { research: 'Read some code and it remains unclear.' })), 'a vague research note is not enough');

    // E2. v1.36.0: the severity says what the comment IS — the posted 🛑 / ⬆️ / ❓ comes from it — so it must
    // match the text. A question staged as a finding would be posted as "⬆️ - Is this…?"; a statement staged as a
    // question would be posted as "❓ - It drops the row."
    const asked = 'Is returning `null` here intended when the span is still open?';
    for (const severity of ['blocking', 'high', 'medium', 'low']) {
        ok(caught('stated-not-asked', kComment(asked, { severity, research })), `a question staged as ${severity} is refused, research or not`);
    }
    ok(!caught('stated-not-asked', kComment(asked, { severity: 'question', research })), 'staged as a question for the author, with research, it passes');
    ok(caught('question-research', kComment(asked, { severity: 'question' })), 'and as a question it still needs its research note');
    const stated = 'The claim is not atomic, so a second worker can take the same job.';
    ok(caught('question-shape', kComment(stated, { severity: 'question' })), 'severity "question" on a comment that asks nothing is refused');
    ok(!caught('question-shape', kComment(stated, { severity: 'high' })) && !caught('stated-not-asked', kComment(stated, { severity: 'high' })), 'control: the same statement as a finding passes both');
    ok(!caught('stated-not-asked', kComment('The ternary `a ? b : c` picks the wrong branch when `a` is 0, so the fallback never runs.', { severity: 'high' })), 'a "?" inside code is not a question');
    ok(!rulesOf(kComment(asked, { research })).includes('stated-not-asked'), 'with no severity (no staging), there is nothing to match');
    for (const text of [
        'The ternary `a ? b : c` picks the wrong branch when `a` is 0, so the fallback never runs.',
        'Optional chaining in `user?.name` hides the missing user, so the later `.trim()` throws.',
        'The redirect target `https://x.test/a?b=1` drops the query string on the second hop.',
        'The claim is not atomic, so use a transaction with `FOR UPDATE SKIP LOCKED`.',
    ]) {
        ok(!caught('open-question', kComment(text)), `a "?" inside code is not a question: ${text.slice(0, 56)}…`);
    }

    // F. repeats-itself
    ok(caught('repeats-itself', kComment('The lock is released before the write finishes. Before the write finishes, the lock is already released.')), 'saying the same thing twice in one comment is blocked');
    ok(!caught('repeats-itself', kComment('The lock is released before the write finishes. Move the unlock into `finally` so it runs after the await.')), 'a finding and its fix are not a repeat');
    ok(!caught('repeats-itself', kComment('`parseOrder` throws when the id is missing from the payload. `parseRefund` throws when the name is missing from the payload.')), 'parallel findings about DIFFERENT identifiers are not a repeat (code spans are compared by name, not collapsed)');
    ok(caught('repeats-itself', kComment('`parseOrder` throws when the id is missing from the payload. When the id is missing from the payload, `parseOrder` throws.')), 'the same identifier, the same point, twice is');

    // G. finding-in-body — problems with code go inline, never in the body
    for (const text of [
        'The query in `src/api/orders.ts` returns every row.',
        'See src/api/orders.ts:40 for the problem.',
        'The migration fails on non-empty tables.',
        'This can throw when the id is missing.',
        'There is no validation on the role parameter.',
        'The handler leaks the connection on error.',
    ]) {
        ok(caught('finding-in-body', kBody(text)), `a finding in the body is blocked: ${text}`);
    }
    for (const text of ['Deploying this needs `ENABLE_ORDER_CLAIMS=true` in the production environment first.', 'The flag has to be flipped in production before this goes out.']) {
        ok(!caught('finding-in-body', kBody(text)), `a deploy fact no line can carry still passes: ${text.slice(0, 50)}…`);
    }

    // H. body-repeats-comment — "do NOT mention those same things in a parent non-inline comment"
    const STAGED = [{ id: 'c1', path: 'src/api/orders.ts', line: 40, text: '`claimJob` reads the row without a lock, so two instances pick up the same job. Use `SELECT ... FOR UPDATE SKIP LOCKED`.' }];
    ok(caught('body-repeats-comment', kBody('Two instances claim the same job.', STAGED)), 'a body sentence that restates a staged comment is blocked');
    ok(caught('body-repeats-comment', kBody('Fix `claimJob` before merging.', STAGED)), 'sharing a code identifier with a staged comment is blocked');
    ok(!caught('body-repeats-comment', kBody('The flag has to be flipped in production before this goes out.', STAGED)), 'an unrelated body is not a repeat');
    ok(!caught('body-repeats-comment', kBody('Two instances claim the same job.', [])), 'with nothing staged there is nothing to repeat');

    // I. comment-structure — a comment is plain sentences
    ok(caught('comment-structure', kComment('## Issue\nThe lock is released early, so a second instance claims the same job.')), 'a heading inside a comment is blocked');
    ok(caught('comment-structure', kComment('| case | result |\n|---|---|\n| two instances | same job |')), 'a table inside a comment is blocked');
    ok(caught('comment-structure', kComment('**Problem:** the lock is released early. **Fix:** move the unlock into `finally`.')), 'a "**Problem:** / **Fix:**" template is blocked');
    ok(warned('comment-structure', kComment('**Note:** the lock is released early, so a second instance claims the same job.')), 'one bold label is a warning');
    ok(!rulesOf(kComment('The lock is released early; move the `unlock()` call into `finally` so it runs after the await.')).includes('comment-structure'), 'plain sentences pass');
    // A suggestion block holds CODE: a Python/shell comment, a YAML separator or a pipe line is not report structure.
    for (const fence of ['```suggestion\n# fall back to 30s when unset\ntimeout = config.get("timeout", 30)\n```', '```yaml\n---\nkey: value\n```', '```sh\n| grep foo |\n```', '```py\n## section marker\nx = 1\n```']) {
        const issues = kComment(`\`timeout\` defaults to \`None\`, so a hung upstream blocks the worker forever. Default it to 30s.\n\n${fence}`);
        ok(!rulesOf(issues).includes('comment-structure'), `code inside a fence is not structure: ${fence.split('\n')[1]}`);
    }
    ok(caught('comment-structure', kComment('## Issue\nThe lock is released early, so a second instance claims the same job.\n\n```ts\nconst x = 1;\n```')), 'control: a heading OUTSIDE the fence is still refused');

    // J. warnings that never refuse
    ok(warned('style-nit', kComment('Fix the indentation on this line, the block is off by one level.')), 'a formatting nit is a warning');
    ok(warned('generic-advice', kComment('Consider adding tests for this.')) || warned('generic-advice', kComment('You should add more tests here before merging.')), 'generic advice is a warning');
    ok(warned('hedge', kComment('Maybe use a transaction here so the two writes land together.')), 'a hedge is a warning');
    ok(!rulesOf(kComment('The empty-role case has no test, so a regression there ships silently.')).some((rule) => ['generic-advice', 'hedge', 'style-nit'].includes(rule)), 'a specific finding trips none of the warnings');

    // K. severity and the size of the review
    ok(warned('low-severity', kComment('The unused import `fs` stays in the bundle and slows the cold start.', { severity: 'low' })), 'a low-severity nit warns');
    ok(!rulesOf(kComment('The unused import `fs` stays in the bundle and slows the cold start.', { severity: 'high' })).includes('low-severity'), 'a high-severity finding does not');
    const set = (count: number) => Array.from({ length: count }, (_, i) => ({ id: `c${i}`, path: 'src/api/orders.ts', line: i + 1, text: `finding number ${i}` }));
    eq(COMMENT_COUNT_WARN, 5, 'the prompt calls zero to four normal, so a sixth comment is where the warning starts');
    eq(lintReviewSet(set(COMMENT_COUNT_WARN)), [], `up to ${COMMENT_COUNT_WARN} comments is normal`);
    ok(lintReviewSet(set(COMMENT_COUNT_WARN + 1)).some((issue) => issue.rule === 'comment-count' && issue.severity === 'warn'), 'more than that warns (never refuses — the user decides)');

    // K2. the lint runs on the UI thread: a runaway tool argument must be refused fast, not scanned
    {
        const huge = 'a'.repeat(100_000);
        const started = performance.now();
        const bodyIssues = kBody(huge);
        const commentIssues = kComment(huge);
        const elapsed = performance.now() - started;
        ok(caught('body-length', bodyIssues) && caught('comment-length', commentIssues), 'a 100k-character body or comment is refused as too long');
        ok(elapsed < 250, `…without scanning it (${elapsed.toFixed(0)} ms; a quadratic regex took 18 s)`);
        ok(MAX_LINT_CHARS >= 4000 && MAX_LINT_CHARS <= 20000, 'and the cap is far above any legitimate comment');
        ok(!blocksOf(kComment('x'.repeat(10) + ' ' + 'word '.repeat(60))).includes('comment-length'), 'control: an ordinary long-ish comment is not caught by the cap');
        const pathLineStarted = performance.now();
        kBody('a'.repeat(7_000) + ' fine');
        ok(performance.now() - pathLineStarted < 500, 'a long single token just under the cap is still fast (the path:line regex is anchored)');
    }

    // L. the registry: ids in the source, ids the constitution names, ids listed — all one set
    {
        const { readFileSync } = await import('node:fs');
        const { fileURLToPath } = await import('node:url');
        const { PR_REVIEW_CONSTITUTION } = await import('./prReviewConstitution');
        const source = readFileSync(fileURLToPath(new URL('./prReviewLint.ts', import.meta.url)), 'utf8');
        const emitted = new Set([...source.matchAll(/issue\(\s*'([a-z-]+)'/g)].map((m) => m[1]));
        for (const id of emitted) ok(LINT_RULE_IDS.includes(id), `lint rule "${id}" is listed in LINT_RULE_IDS`);
        ok(emitted.size >= 30, `control: the scan found the rules (${emitted.size})`);
        for (const rule of PR_REVIEW_CONSTITUTION) {
            for (const id of rule.enforcedBy) ok(LINT_RULE_IDS.includes(id), `constitution rule "${rule.id}" names a lint rule that exists: ${id}`);
        }
        ok(!LINT_RULE_IDS.includes('no-such-rule'), 'control: the check can fail');

        // which ids can ONLY warn — derived from the source, so the list the Settings panel reads cannot drift from the code
        const canBlock = new Map<string, boolean>();
        for (const match of source.matchAll(/issue\(\s*'([a-z-]+)',\s*([^,]+?),/g)) {
            const severity = match[2].trim();
            ok(/^(?:'block'|'warn'|\w+ \? 'block' : 'warn')$/.test(severity), `the severity of a "${match[1]}" issue is a literal the scan understands: ${severity}`);
            canBlock.set(match[1], (canBlock.get(match[1]) ?? false) || severity !== "'warn'");
        }
        const derivedWarnOnly = [...canBlock].filter(([, blocks]) => !blocks).map(([id]) => id).sort();
        eq([...LINT_WARN_ONLY_IDS].sort(), derivedWarnOnly, 'LINT_WARN_ONLY_IDS is exactly the rules that never turn a comment down');
        ok(derivedWarnOnly.length >= 5 && canBlock.get('open-question') === true && canBlock.get('hedge') === false, 'control: the scan sorts both ways');
        for (const id of LINT_WARN_ONLY_IDS) ok(LINT_RULE_IDS.includes(id), `warn-only rule "${id}" is a real lint rule`);
    }
}

console.log(`prReviewLint: ${n} assertions passed.`);
