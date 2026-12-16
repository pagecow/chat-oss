// Run: npx tsx src/code/turn/prReviewHandlers.test.ts
//
// The pr_* tools, end to end, against a FAKE GitHub (lib/prReviewTestKit.ts): the
// handlers build real `gh` command strings, the fake parses them and answers with
// payloads shaped like GitHub's. What is asserted is what the user is promised:
//
//   • nothing is posted without the approval card, and only the chip they click
//     decides the verdict;
//   • a comment cannot land on a line it is not about, and text that restates the
//     page or narrates the reviewer is refused — at stage time AND at post time;
//   • a head that moved since the review began is refused, not posted onto;
//   • what was posted is read back, and a mismatch reaches the model;
//   • every call owes the model EXACTLY ONE tool result.

import { handlePrReviewTool, type PrReviewPorts, type PrReviewToolContext, type ReviewWorktree } from './prReviewHandlers';
import { createAsserts, expectOneResult, makeContext } from './testContext';
import type { PrReviewSession } from '../../lib/prReviewData';
import {
    BASE_SHA,
    DEFAULT_FILES,
    FakeGitHub,
    HEAD_SHA,
    OLD_SHA,
    PATCH_SERVICE,
    httpError,
    rawCheckRun,
    rawInline,
    rawPrListComment,
    rawPull,
    rawReview,
    rawReviewListComment,
    type PostedCommentTruth,
} from '../../lib/prReviewTestKit';
import type { CodeMode } from '../codeEngineTypes';
import type { CodeConversation } from '../types';
import type { PrReviewBatch } from '../prReviewBatch';
import type { PrPlatform } from '../../lib/prReviewGh';

const { assert, eq, includes, done } = createAsserts();
/** Structural equality — `eq` from the shared helpers is `===`, which is wrong for arrays and objects. */
const deep = (actual: unknown, expected: unknown, label: string): void =>
    assert(JSON.stringify(actual) === JSON.stringify(expected), `${label} (got ${JSON.stringify(actual)}, want ${JSON.stringify(expected)})`);

const REPO = 'repos/hope-media-group/hmg-users-service';
const URL85 = 'https://github.com/hope-media-group/hmg-users-service/pull/85';

interface Harness {
    gh: FakeGitHub;
    sessions: Map<string, PrReviewSession>;
    worktrees: ReviewWorktree[];
    removed: string[];
    /** Every `noteCheckout` the handler made (the lease the janitor reads). */
    leases: Array<{ path: string; sha: string }>;
    run: (
        toolName: string,
        args: Record<string, unknown>,
        extra?: { mode?: CodeMode; answers?: (string | null)[]; projectRoot?: string | null; recent?: string[]; subagent?: boolean; whileAsking?: () => void | Promise<void>; conversation?: Partial<CodeConversation> },
    ) => Promise<{ outcome: string; rec: ReturnType<typeof makeContext>['rec']; text: string }>;
}

const harness = (platform: PrPlatform = 'macos', setup?: (gh: FakeGitHub) => void): Harness => {
    const gh = new FakeGitHub(platform).withDefaultPr();
    setup?.(gh);
    const sessions = new Map<string, PrReviewSession>();
    const worktrees: ReviewWorktree[] = [];
    const removed: string[] = [];
    const leases: Array<{ path: string; sha: string }> = [];
    let tick = 1_000;
    const ports: PrReviewPorts = {
        platform,
        exec: gh.exec,
        writeTemp: async (name, content) => {
            const path = `/data/pr-review/${name}`;
            gh.temp.set(path, content);
            return path;
        },
        removeTemp: async (path) => {
            removed.push(path);
        },
        listWorktrees: async () => worktrees,
        addWorktree: async ({ root, branch, folder }) => {
            const path = `${root}/.chatoss/worktrees/${folder}`;
            worktrees.push({ path, branch, isMain: false });
            return { path };
        },
        noteCheckout: (path, sha) => {
            leases.push({ path, sha });
        },
        now: () => (tick += 1),
    };
    const run: Harness['run'] = async (toolName, args, extra = {}) => {
        const { ctx, rec } = makeContext({
            toolName,
            args,
            mode: extra.mode ?? 'pr-review',
            readOnly: true,
            answers: extra.answers,
            whileAsking: extra.whileAsking,
            projectRoot: extra.projectRoot === undefined ? '/work/hmg-users-service' : extra.projectRoot,
            isSubagent: extra.subagent,
            conversation: extra.conversation,
        });
        const full: PrReviewToolContext = { ...ctx, prReview: ports, prSessions: () => sessions, recentProjects: () => extra.recent ?? [] };
        const outcome = await handlePrReviewTool(full);
        return { outcome, rec, text: rec.results[0]?.content ?? '' };
    };
    return { gh, sessions, worktrees, removed, leases, run };
};

/** Open the default PR and return the harness, ready to stage against. */
const opened = async (platform: PrPlatform = 'macos', setup?: (gh: FakeGitHub) => void): Promise<Harness> => {
    const h = harness(platform, setup);
    const r = await h.run('pr_open', { pr: URL85 });
    assert(h.sessions.size === 1, `setup: pr_open stored a session (${r.text.slice(0, 80)})`);
    return h;
};

const STAGE_OK = {
    path: 'src/services/adminSubscriptionService.ts',
    line: 87,
    quote: 'findAdminRowsCoveringUser',
    severity: 'low',
    comment:
        'The subscription set and the span set are read as two independent statements, so they do not share a snapshot. A `transferSubscription` commit landing between them pairs the new holder with the old holder\'s open span. Folding the spans onto their subscriptions in one query removes the window.',
};

const RECORD_ROUND: PrReviewBatch = {
    url: URL85,
    label: 'hope-media-group/hmg-users-service#85',
    startedAt: 123,
    agents: [{ conversationId: 'lane-a', model: 'model/a' }],
    synthesis: { status: 'running', attempts: 1, updatedAt: 124 },
};
const RECORD_TURN = [{ id: 'unified', role: 'assistant' as const, content: 'Working', timestamp: 124, prReviewSynthesisRound: 123 }];
const RECORD_ARGS = {
    round_started_at: 123,
    findings: [{
        key: 'stale-auth-retry',
        status: 'open',
        severity: 'blocking',
        path: 'src/services/adminSubscriptionService.ts',
        line: 87,
        summary: 'The retry can reuse stale authorization.',
        evidence: 'Read the retry loop and both callers at the opened head; neither refreshes authorization.',
        reviewers: ['model/a', 'model/b'],
    }],
};

const postedFrom = (h: Harness): { review: Record<string, unknown>; comments: unknown[] } | null => {
    const call = h.gh.calls.find((c) => c.method === 'POST' && c.endpoint.endsWith('/pulls/85/reviews'));
    if (!call || !call.body) return null;
    return { review: JSON.parse(call.body), comments: (JSON.parse(call.body).comments ?? []) as unknown[] };
};

interface StoredReview {
    state: string;
    commit_id: string;
    body: string;
    comments: PostedCommentTruth[];
}

/**
 * Wire the POST + read-back routes so the fake echoes what was sent, in GitHub's REAL shapes: the
 * per-review list has no lines; the PR-wide list has them (plus `prior`, the PR's older comments).
 */
const echoPost = (gh: FakeGitHub, tamper?: (stored: StoredReview) => void, prior: unknown[] = []): void => {
    let stored: StoredReview | null = null;
    gh.on(`POST ${REPO}/pulls/85/reviews`, (call) => {
        const sent = JSON.parse(call.body ?? '{}') as { event: string; commit_id: string; body?: string; comments?: Array<Record<string, unknown>> };
        const state = sent.event === 'APPROVE' ? 'APPROVED' : sent.event === 'REQUEST_CHANGES' ? 'CHANGES_REQUESTED' : 'COMMENTED';
        stored = {
            state,
            commit_id: sent.commit_id,
            body: sent.body ?? '',
            comments: (sent.comments ?? []).map((c, index) => ({
                id: 9100 + index,
                path: String(c.path),
                line: Number(c.line),
                original_line: Number(c.line),
                side: String(c.side ?? 'RIGHT'),
                start_line: typeof c.start_line === 'number' ? c.start_line : null,
                start_side: typeof c.start_side === 'string' ? c.start_side : null,
                body: String(c.body),
            })),
        };
        tamper?.(stored);
        return { id: 555, html_url: `https://github.com/hope-media-group/hmg-users-service/pull/85#pullrequestreview-555`, state };
    });
    gh.on(`GET ${REPO}/pulls/85/reviews/555`, () => ({ id: 555, state: stored?.state, commit_id: stored?.commit_id, body: stored?.body }));
    gh.on(`GET ${REPO}/pulls/85/reviews/555/comments`, () => (stored?.comments ?? []).map((truth) => rawReviewListComment(truth, 555)));
    gh.on(`GET ${REPO}/pulls/85/comments`, () => [...prior, ...(stored?.comments ?? []).map((truth) => rawPrListComment(truth, 555))]);
};

// ═════════════════════════════════════════════════════════════════════════════
console.log('mode gate — the pr_* tools exist only in PR Review mode');
{
    const h = harness();
    const r = await h.run('pr_open', { pr: URL85 }, { mode: 'agent' });
    expectOneResult(r.rec, 'pr_open', eq, 'pr_open in Agent mode');
    includes(r.text, 'only available in PR Review mode', 'refused with the way to switch');
    eq(h.gh.calls.length, 0, 'and GitHub is never touched');
    const post = await h.run('pr_post_review', { verdict: 'approve' }, { mode: 'ask' });
    includes(post.text, 'only available in PR Review mode', 'pr_post_review is refused in Ask mode too');
    const unknown = await h.run('pr_nothing', {});
    includes(unknown.text, 'unknown PR Review tool', 'an unknown tool name gets an explicit error, not silence');
    expectOneResult(unknown.rec, 'pr_nothing', eq, 'unknown tool');
}

// ═════════════════════════════════════════════════════════════════════════════
console.log('pr_open — the dossier');
{
    const h = harness();
    const r = await h.run('pr_open', { pr: URL85 });
    expectOneResult(r.rec, 'pr_open', eq, 'pr_open');
    eq(r.outcome, 'next', 'the turn continues');
    includes(r.text, 'PR hope-media-group/hmg-users-service#85', 'the dossier names the PR');
    includes(r.text, HEAD_SHA, 'the full head SHA is in it');
    includes(r.text, 'CI at the head commit — 3 passed · 0 failed · 0 pending', 'CI is summarised');
    includes(r.text, 'commentable: 86–89, 148', 'commentable lines are listed');
    includes(r.text, 'ALREADY SAID ON THIS PR', 'the already-said section is present');
    const session = h.sessions.get('convo-1');
    assert(Boolean(session) && session!.meta.headSha === HEAD_SHA && session!.files.length === 3, 'the session holds the head SHA and the files');
    eq(session!.viewer, 'pagecow', 'the signed-in user is recorded');
    assert(r.rec.acc.includes('pr_open') && r.rec.acc.includes('3 files'), 'a transcript line says what was opened');
    assert(r.rec.runningTools.includes('pr_open'), 'the spinner ran');
    assert(r.rec.patches.some((p) => 'runningTool' in p && p.runningTool === undefined), 'and was cleared');
    assert(h.gh.calls.some((c) => c.command.includes('--paginate') && c.endpoint.includes('/pulls/85/files')), 'files are fetched with --paginate');
    assert(h.gh.calls.some((c) => /check-runs/.test(c.endpoint) && c.endpoint.includes(HEAD_SHA)), 'checks are fetched at the head SHA');
    assert(!h.gh.calls.some((c) => c.method === 'POST' && !/graphql/.test(c.endpoint)), 'opening writes nothing to GitHub');
}
{
    // a bare number means the open project's repo, read from its remotes
    const h = harness('macos', (gh) => gh.onShell('git remote -v', () => ({ stdout: 'origin\thttps://github.com/hope-media-group/hmg-users-service.git (fetch)\norigin\thttps://github.com/hope-media-group/hmg-users-service.git (push)\n', stderr: '', exit_code: 0 })));
    const r = await h.run('pr_open', { pr: '85' });
    includes(r.text, 'PR hope-media-group/hmg-users-service#85', 'a bare number resolves through the git remote');
    const noRepo = harness();
    const bad = await noRepo.run('pr_open', { pr: '85' }, { projectRoot: null });
    includes(bad.text, 'full PR URL', 'a bare number with no repo explains what to give');
}
{
    const h = harness('macos', (gh) => (gh.ghInstalled = false));
    const r = await h.run('pr_open', { pr: URL85 });
    includes(r.text, 'brew install gh', 'a missing gh gets the install instruction');
    eq(h.sessions.size, 0, 'and nothing is stored');
    expectOneResult(r.rec, 'pr_open', eq, 'missing gh');
}
{
    const h = harness('macos', (gh) => gh.on(`GET ${REPO}/pulls/85`, () => httpError(404, 'Not Found')));
    const r = await h.run('pr_open', { pr: URL85 });
    includes(r.text, 'cannot see it', 'a 404 explains the private-repo case');
    eq(h.sessions.size, 0, 'no session on failure');
}
{
    const h = harness('macos', (gh) => gh.on(`GET ${REPO}/pulls/85`, () => ({ stdout: '', stderr: 'To get started with GitHub CLI, please run:  gh auth login', exit_code: 4 })));
    includes((await h.run('pr_open', { pr: URL85 })).text, 'gh auth login', 'not signed in names the fix');
}
{
    const h = harness();
    includes((await h.run('pr_open', { pr: 'not a pr' })).text, 'could not read', 'a junk PR argument is explained');
    includes((await h.run('pr_open', {})).text, 'needs a "pr"', 'a missing argument is explained');
    eq(h.gh.calls.length, 0, 'neither touches GitHub');
}
{
    // soft failures degrade the dossier instead of killing the review
    const h = harness('macos', (gh) => {
        gh.on(`GET ${REPO}/pulls/85/comments`, () => httpError(403, 'Forbidden'));
        gh.on(`GET ${REPO}/issues/85/comments`, () => httpError(403, 'Forbidden'));
        gh.on(`GET ${REPO}/pulls/85/reviews`, () => httpError(403, 'Forbidden'));
    });
    const r = await h.run('pr_open', { pr: URL85 });
    includes(r.text, 'Could not read existing reviews and comments', 'the missing context is called out');
    includes(r.text, 'cannot check for duplicates', 'with what it costs');
    assert(h.sessions.size === 1, 'but the PR is still loaded');
}
{
    // a check endpoint that fails must never read as "green"
    const h = harness('macos', (gh) => gh.on(new RegExp('^GET .*check-runs'), () => httpError(500, 'Server Error')));
    const r = await h.run('pr_open', { pr: URL85 });
    includes(r.text, 'Could not read the CI check runs', 'a failed check fetch is stated');
    includes(r.text, 'no checks reported for this commit', 'and the dossier does not pretend the checks passed');
}
{
    // review-thread state from GraphQL marks existing comments resolved
    const h = harness('macos', (gh) => {
        gh.on(`GET ${REPO}/pulls/85/comments`, () => [rawInline(70, 'mellowfish', 'src/a.ts', 12, 'Old thing.')]);
        gh.on('POST graphql', () => ({ data: { repository: { pullRequest: { reviewThreads: { nodes: [{ isResolved: true, isOutdated: false, comments: { nodes: [{ databaseId: 70 }] } }] } } } } }));
    });
    includes((await h.run('pr_open', { pr: URL85 })).text, '[resolved]', 'a resolved thread is marked');
    const gql = h.gh.calls.find((c) => c.endpoint === 'graphql');
    assert(Boolean(gql) && gql!.command.includes("-f 'o=hope-media-group'") && gql!.command.includes("-F 'n=85'"), 'the GraphQL call passes owner/repo/number as variables');
}

// ═════════════════════════════════════════════════════════════════════════════
console.log('pr_open — a re-review, and a PR that moved');
{
    const h = harness('macos', (gh) => gh.on(`GET ${REPO}/pulls/85/reviews`, () => [rawReview(2, 'pagecow', 'APPROVED', '', OLD_SHA)]));
    const r = await h.run('pr_open', { pr: URL85 });
    includes(r.text, 'RE-REVIEW', 'a reviewer coming back to a PR is told so');
    includes(r.text, '1 commit since', 'with the commits since their last review');
}
{
    const h = await opened();
    await h.run('pr_stage_comment', STAGE_OK);
    eq(h.sessions.get('convo-1')!.staged.length, 1, 'setup: one comment staged');
    // Same head: staged comments survive a refresh untouched.
    const again = await h.run('pr_open', { pr: URL85 });
    eq(h.sessions.get('convo-1')!.staged.length, 1, 're-opening an unchanged PR keeps the staged comment');
    assert(!again.text.includes('moved from'), 'and does not claim the PR moved');
    // The author pushes: the line the comment sat on is rewritten.
    const NEW_HEAD = 'e'.repeat(40);
    h.gh.on(`GET ${REPO}/pulls/85`, () => rawPull({ head: { sha: NEW_HEAD, ref: 'b', repo: { full_name: 'hope-media-group/hmg-users-service' } } }));
    h.gh.on(`GET ${REPO}/pulls/85/files`, () => [{ ...DEFAULT_FILES()[0], patch: '@@ -80,2 +84,3 @@\n   const runner = this.queryRunner;\n+  const rows = await this.repo.findAll(userId);\n   return rows;' }]);
    const moved = await h.run('pr_open', { pr: URL85 });
    includes(moved.text, 'moved from dac6638 to eeeeeee', 'a moved head is reported');
    includes(moved.text, '0 kept, 1 dropped', 'the staged comment whose line vanished is dropped, and counted');
    eq(h.sessions.get('convo-1')!.staged.length, 0, 'and it is really gone');
}
{
    const h = await opened();
    await h.run('pr_stage_comment', STAGE_OK);
    h.gh.on(new RegExp(`^GET repos/hope-media-group/other-repo/pulls/9$`), () => rawPull({ number: 9 }));
    for (const suffix of ['/files', '/commits', '/reviews', '/comments']) h.gh.on(new RegExp(`^GET repos/hope-media-group/other-repo/pulls/9${suffix}`), () => []);
    h.gh.on(new RegExp('^GET repos/hope-media-group/other-repo/issues/9/comments'), () => []);
    const r = await h.run('pr_open', { pr: 'https://github.com/hope-media-group/other-repo/pull/9' });
    includes(r.text, 'discarded', 'opening a different PR discards the old staged comments, and says so');
}

// ═════════════════════════════════════════════════════════════════════════════
console.log('pr_diff');
{
    const h = await opened();
    const list = await h.run('pr_diff', {});
    expectOneResult(list.rec, 'pr_diff', eq, 'pr_diff (list)');
    includes(list.text, 'FILES (3)', 'no path lists the files');
    const one = await h.run('pr_diff', { path: 'src/services/adminSubscriptionService.ts' });
    includes(one.text, '+ L87:', 'a file diff numbers the added lines');
    includes(one.text, 'commentable (side RIGHT, added): 86–89, 148', 'and states what can take a comment');
    const win = await h.run('pr_diff', { path: 'src/services/adminSubscriptionService.ts', start_line: 147, end_line: 150 });
    assert(!win.text.includes('L86:') && win.text.includes('L148:'), 'start_line/end_line window it');
    const nopatch = await h.run('pr_diff', { path: 'package-lock.json' });
    includes(nopatch.text, 'no patch', 'a patchless file says so');
    const unknown = await h.run('pr_diff', { path: 'src/other/adminSubscriptionService.ts' });
    includes(unknown.text, 'is not a file this PR changes', 'an unknown path is refused');
    includes(unknown.text, 'src/services/adminSubscriptionService.ts', 'with a near match');
    includes((await h.run('pr_diff', { path: 'a.ts', start_line: 'x' })).text, 'start_line must be', 'a bad window is explained');
    const fresh = harness();
    includes((await fresh.run('pr_diff', {})).text, 'call pr_open with the PR link first', 'no PR loaded → say so');
}

// ═════════════════════════════════════════════════════════════════════════════
console.log('pr_read_file');
{
    const FILE = 'import a from "a";\nexport const x = 1;\nexport const y = 2;\n';
    const h = await opened('macos', (gh) => gh.on(new RegExp(`^GET ${REPO}/contents/src/services/adminUserService.ts`), () => FILE));
    const r = await h.run('pr_read_file', { path: 'src/services/adminUserService.ts' });
    expectOneResult(r.rec, 'pr_read_file', eq, 'pr_read_file');
    includes(r.text, 'src/services/adminUserService.ts @ head dac6638 (3 lines)', 'a header names the side and commit');
    includes(r.text, 'L2: export const x = 1;', 'lines are L-numbered');
    const call = h.gh.calls.find((c) => c.endpoint.includes('/contents/'))!;
    assert(call.endpoint.endsWith(`?ref=${HEAD_SHA}`), 'the head commit is requested by SHA');
    assert(call.command.includes("-H 'Accept: application/vnd.github.raw+json'"), 'the raw media type is requested');
    const slice = await h.run('pr_read_file', { path: 'src/services/adminUserService.ts', start_line: 2, end_line: 3 });
    includes(slice.text, 'showing 2–3', 'a slice says what it shows');
    assert(!slice.text.includes('L1:'), 'and only that');
    const base = await h.run('pr_read_file', { path: 'src/services/adminUserService.ts', ref: 'base' });
    assert(h.gh.calls.some((c) => c.endpoint.endsWith(`?ref=${BASE_SHA}`)), 'ref "base" requests the base commit');
    includes(base.text, '@ base 0ba25b3', 'and says so');
    includes((await h.run('pr_read_file', { path: 'src/services/adminUserService.ts', start_line: 99 })).text, 'beyond the end', 'a start past the end is explained');
    includes((await h.run('pr_read_file', { path: '../etc/passwd' })).text, '".."', 'traversal is refused');
    includes((await h.run('pr_read_file', { path: 'a`id`.ts' })).text, 'backtick', 'a backtick is refused');
    const contentCalls = h.gh.calls.filter((c) => c.endpoint.includes('/contents/')).length;
    eq(contentCalls, 4, 'refused paths never reach GitHub (only the four real reads did)');
}
{
    const h = await opened('macos', (gh) => gh.on(new RegExp(`^GET ${REPO}/contents/`), () => httpError(404, 'Not Found')));
    const r = await h.run('pr_read_file', { path: 'src/services/adminUserService.ts' });
    includes(r.text, 'cannot see it', 'a 404 is explained');
    includes(r.text, "pr_diff's file list", 'with the next step');
}
{
    const h = await opened('macos', (gh) => gh.on(new RegExp(`^GET ${REPO}/contents/`), () => 'bin\u0000ary'));
    includes((await h.run('pr_read_file', { path: 'a.png' })).text, 'binary file', 'binary content is not dumped');
}
{
    // a fork PR whose head commit the base repo cannot serve falls back to the fork
    const h = await opened('macos', (gh) => {
        gh.on(`GET ${REPO}/pulls/85`, () => rawPull({ head: { sha: HEAD_SHA, ref: 'x', repo: { full_name: 'someone/hmg-users-service' } } }));
        gh.on(new RegExp(`^GET ${REPO}/contents/`), () => httpError(404, 'Not Found'));
        gh.on(new RegExp('^GET repos/someone/hmg-users-service/contents/'), () => 'from the fork\n');
    });
    const r = await h.run('pr_read_file', { path: 'a.ts' });
    includes(r.text, 'L1: from the fork', 'a fork PR falls back to the fork repo');
}

// ═════════════════════════════════════════════════════════════════════════════
console.log('pr_checks');
{
    const h = await opened();
    const all = await h.run('pr_checks', {});
    expectOneResult(all.rec, 'pr_checks', eq, 'pr_checks');
    includes(all.text, '3 passed · 0 failed · 0 pending', 'the summary');
    includes(all.text, '✓ Run Tests — success', 'each check is listed');
}
{
    const checks = [{ total_count: 2, check_runs: [rawCheckRun(11, 'Run Tests', 'completed', 'failure', 'https://github.com/hope-media-group/hmg-users-service/actions/runs/900/job/901'), rawCheckRun(13, 'Build', 'completed', 'success')] }];
    const h = await opened('macos', (gh) => {
        gh.on(new RegExp('^GET .*check-runs'), () => checks);
        gh.on(`GET repos/hope-media-group/hmg-users-service/check-runs/11/annotations`, () => [{ path: 'src/a.ts', start_line: 12, annotation_level: 'failure', message: 'Expected 200, got 500', title: 'adminUsers.test' }]);
        gh.onShell('gh run view 900', () => ({ stdout: 'Run Tests\tTest step\t2026-10-18T09:00:00.1Z FAIL tests/a.test.ts\nRun Tests\tTest step\t2026-10-18T09:00:01.2Z   expected 200 got 500\n', stderr: '', exit_code: 0 }));
    });
    const r = await h.run('pr_checks', { name: 'run tests' });
    includes(r.text, '✗ Run Tests — failure', 'the matching check is shown');
    includes(r.text, 'src/a.ts:12 [failure] adminUsers.test: Expected 200, got 500', 'annotations are listed with file:line');
    includes(r.text, 'failed-step log (last 80 lines)', 'the failed log is included');
    includes(r.text, 'expected 200 got 500', 'with its text');
    assert(!r.text.includes('2026-10-18T09'), 'timestamps are stripped from the log');
    assert(!r.text.includes('Test step\t'), 'and so are the job/step columns');
    const none = await h.run('pr_checks', { name: 'deploy' });
    includes(none.text, 'No check name contains "deploy"', 'an unknown check name lists the real ones');
    const nothing = await opened('macos', (gh) => gh.on(new RegExp('^GET .*check-runs'), () => []));
    includes((await nothing.run('pr_checks', {})).text, 'Do not say anything about CI', 'no checks reported is never read as green');
}

// ═════════════════════════════════════════════════════════════════════════════
console.log('pr_checkout — an isolated, read-only worktree');
{
    const remotes = 'origin\thttps://github.com/me/hmg-users-service.git (fetch)\nupstream\thttps://github.com/hope-media-group/hmg-users-service.git (fetch)\n';
    const wire = (gh: FakeGitHub, sha = HEAD_SHA): void => {
        gh.onShell('git remote -v', () => ({ stdout: remotes, stderr: '', exit_code: 0 }));
        gh.onShell('git fetch upstream', () => ({ stdout: '', stderr: '', exit_code: 0 }));
        gh.onShell('git rev-parse --verify refs/chatoss/pr/85', () => ({ stdout: `${sha}\n`, stderr: '', exit_code: 0 }));
        gh.onShell('git rev-parse HEAD', () => ({ stdout: `${sha}\n`, stderr: '', exit_code: 0 }));
        gh.onShell('git checkout --detach --force', () => ({ stdout: '', stderr: '', exit_code: 0 }));
    };
    const h = await opened('macos', (gh) => wire(gh));
    const r = await h.run('pr_checkout', {});
    expectOneResult(r.rec, 'pr_checkout', eq, 'pr_checkout');
    includes(r.text, 'Review checkout ready', 'the checkout is reported');
    includes(r.text, '.chatoss/worktrees/pr-85-review', 'with its folder');
    includes(r.text, "cd '.chatoss/worktrees/pr-85-review' && <command>", 'and the command prefix to run things there');
    assert(h.gh.calls.some((c) => c.command.includes("git fetch upstream +pull/85/head:refs/chatoss/pr/85")), 'the PR ref is fetched from the BASE repo\'s remote into a private ref');
    assert(!h.gh.calls.some((c) => /FETCH_HEAD/.test(c.command)), 'FETCH_HEAD is never used (a concurrent fetch could overwrite it)');
    eq(h.worktrees.length, 1, 'one worktree was created');
    eq(h.sessions.get('convo-1')!.checkout?.relPath, '.chatoss/worktrees/pr-85-review', 'the session remembers it');
    const again = await h.run('pr_checkout', {});
    eq(h.worktrees.length, 1, 'a second checkout REUSES the worktree');
    includes(again.text, 'Review checkout ready', 'and still reports it');
    // The lease the worktree janitor reads: every pr_checkout says "in use now, at this commit".
    eq(h.leases.length, 2, 'each checkout (the new one AND the reuse) records a lease');
    assert(h.leases.every((l) => l.path.endsWith('/.chatoss/worktrees/pr-85-review')), 'the lease names the review checkout');
    assert(h.leases.every((l) => l.sha === HEAD_SHA), 'and the commit it was pinned to');
    // 🔴 …and so does every OTHER pr_* call while the review goes on: a review can take days, the folder's mtime never
    // moves, so a lease stamped only at checkout would let the janitor retire the checkout under a live review.
    const before = h.leases.length;
    await h.run('pr_diff', {});
    eq(h.leases.length, before + 1, 'pr_diff refreshes the lease');
    await h.run('pr_checks', {});
    eq(h.leases.length, before + 2, 'so does pr_checks');
    const last = h.leases[h.leases.length - 1];
    assert(last.path === '/work/hmg-users-service/.chatoss/worktrees/pr-85-review' && last.sha === HEAD_SHA, `the refreshed lease names the checkout and its commit (${JSON.stringify(last)})`);
    // A review with NO checkout has nothing to lease.
    const bare = await opened('macos');
    await bare.run('pr_diff', {});
    eq(bare.leases.length, 0, 'no checkout, no lease');
}
{
    // 🔴 A chat that lives in a WORKTREE reports the worktree as its project root. The checkout
    // must still land in the MAIN checkout's .chatoss/worktrees — never nested inside the chat's
    // own worktree (a worktree of a worktree that dies, un-cleanable, when the chat is merged).
    const remotes = 'origin\thttps://github.com/hope-media-group/hmg-users-service.git (fetch)\n';
    const wire = (gh: FakeGitHub): void => {
        gh.onShell('git remote -v', () => ({ stdout: remotes, stderr: '', exit_code: 0 }));
        gh.onShell('git fetch origin', () => ({ stdout: '', stderr: '', exit_code: 0 }));
        gh.onShell('git rev-parse --verify refs/chatoss/pr/85', () => ({ stdout: `${HEAD_SHA}\n`, stderr: '', exit_code: 0 }));
        gh.onShell('git rev-parse HEAD', () => ({ stdout: `${HEAD_SHA}\n`, stderr: '', exit_code: 0 }));
        gh.onShell('git checkout --detach --force', () => ({ stdout: '', stderr: '', exit_code: 0 }));
    };
    const chatWorktree = '/work/hmg-users-service/.chatoss/worktrees/chatoss-hmg-users-service-ab12cd34';
    const h = await opened('macos', wire);
    const r = await h.run('pr_checkout', {}, { projectRoot: chatWorktree, recent: ['/work/hmg-users-service'] });
    includes(r.text, 'Review checkout ready', 'a worktree-rooted chat can still check a PR out');
    eq(h.worktrees.length, 1, 'one worktree was created');
    eq(h.worktrees[0].path, '/work/hmg-users-service/.chatoss/worktrees/pr-85-review', 'it lives in the MAIN checkout\'s worktrees folder');
    assert(!h.worktrees[0].path.includes('/.chatoss/worktrees/chatoss-hmg-users-service-ab12cd34/'), 'and is NOT nested inside the chat\'s own worktree');
    eq(h.sessions.get('convo-1')!.checkout?.projectRoot, '/work/hmg-users-service', 'the session records the main checkout as the project');
    includes(r.text, '(in the known project "hmg-users-service")', 'the reply names that project, since the chat\'s own root is not where the folder is');
    includes(r.text, 'project: "hmg-users-service"', 'and tells the model which project to read it through');
    const remoteCwds = h.gh.calls.filter((c) => c.command === 'git remote -v').map((c) => c.cwd);
    deep(remoteCwds, ['/work/hmg-users-service'], 'the worktree path and the main checkout are ONE candidate — the clone is looked for once');
    assert(h.gh.calls.filter((c) => c.command.startsWith('git fetch')).every((c) => c.cwd === '/work/hmg-users-service'), 'and the PR head is fetched from the main checkout');
}
{
    // The same on Windows, where the root arrives backslashed.
    const win = await opened('windows', (gh) => {
        gh.onShell('git remote -v', () => ({ stdout: 'origin\thttps://github.com/hope-media-group/hmg-users-service.git (fetch)\n', stderr: '', exit_code: 0 }));
        gh.onShell('git fetch origin', () => ({ stdout: '', stderr: '', exit_code: 0 }));
        gh.onShell('git rev-parse --verify', () => ({ stdout: `${HEAD_SHA}\n`, stderr: '', exit_code: 0 }));
        gh.onShell('git rev-parse HEAD', () => ({ stdout: `${HEAD_SHA}\n`, stderr: '', exit_code: 0 }));
        gh.onShell('git checkout --detach --force', () => ({ stdout: '', stderr: '', exit_code: 0 }));
    });
    await win.run('pr_checkout', {}, { projectRoot: 'C:\\work\\hmg-users-service\\.chatoss\\worktrees\\chatoss-hmg-users-service-ab12cd34' });
    eq(win.worktrees.length, 1, 'Windows: one worktree was created');
    eq(win.worktrees[0].path, 'C:/work/hmg-users-service/.chatoss/worktrees/pr-85-review', 'Windows: it is created under the main checkout, not nested in the chat\'s worktree');
}
{
    // a clone that lives in ANOTHER known folder
    const h = await opened('macos', (gh) => {
        gh.onShell('git remote -v', (call) =>
            call.cwd === '/work/hmg-users-service-clone'
                ? { stdout: 'origin\thttps://github.com/hope-media-group/hmg-users-service.git (fetch)\n', stderr: '', exit_code: 0 }
                : { stdout: 'origin\thttps://github.com/hope-media-group/gideon-admin.git (fetch)\n', stderr: '', exit_code: 0 },
        );
        gh.onShell('git fetch origin', () => ({ stdout: '', stderr: '', exit_code: 0 }));
        gh.onShell('git rev-parse --verify refs/chatoss/pr/85', () => ({ stdout: `${HEAD_SHA}\n`, stderr: '', exit_code: 0 }));
        gh.onShell('git rev-parse HEAD', () => ({ stdout: `${HEAD_SHA}\n`, stderr: '', exit_code: 0 }));
        gh.onShell('git checkout --detach --force', () => ({ stdout: '', stderr: '', exit_code: 0 }));
    });
    const r = await h.run('pr_checkout', {}, { projectRoot: '/work/gideon-admin', recent: ['/work/hmg-users-service-clone'] });
    includes(r.text, '(in the known project "hmg-users-service-clone")', 'a clone in another known folder is found and named');
    includes(r.text, 'project: "hmg-users-service-clone"', 'with the project argument to read it');
    includes(r.text, '(cwd: "hmg-users-service-clone")', 'and the cwd to run in');
}
{
    const h = await opened('macos', (gh) => gh.onShell('git remote -v', () => ({ stdout: 'origin\thttps://github.com/hope-media-group/gideon-admin.git (fetch)\n', stderr: '', exit_code: 0 })));
    const r = await h.run('pr_checkout', {});
    includes(r.text, 'None of the user\'s open folders is a clone of hope-media-group/hmg-users-service', 'no clone is said plainly');
    includes(r.text, 'pr_diff and pr_read_file', 'with the checkout-free alternative');
    eq(h.worktrees.length, 0, 'nothing was created');
}
{
    // the author pushed between pr_open and pr_checkout
    const h = await opened('macos', (gh) => {
        gh.onShell('git remote -v', () => ({ stdout: 'origin\thttps://github.com/hope-media-group/hmg-users-service.git (fetch)\n', stderr: '', exit_code: 0 }));
        gh.onShell('git fetch origin', () => ({ stdout: '', stderr: '', exit_code: 0 }));
        gh.onShell('git rev-parse --verify refs/chatoss/pr/85', () => ({ stdout: `${'b'.repeat(40)}\n`, stderr: '', exit_code: 0 }));
    });
    const r = await h.run('pr_checkout', {});
    includes(r.text, 'the author pushed', 'a moved head is refused');
    includes(r.text, 'Call pr_open again', 'with the fix');
    eq(h.worktrees.length, 0, 'and no worktree is made for the wrong commit');
}
{
    const h = await opened('macos', (gh) => {
        gh.onShell('git remote -v', () => ({ stdout: 'origin\thttps://github.com/hope-media-group/hmg-users-service.git (fetch)\n', stderr: '', exit_code: 0 }));
        gh.onShell('git fetch origin', () => ({ stdout: '', stderr: "fatal: couldn't find remote ref pull/85/head", exit_code: 128 }));
    });
    includes((await h.run('pr_checkout', {})).text, "couldn't find remote ref", 'a failed fetch shows git\'s own reason');
    const unknownProject = await h.run('pr_checkout', { project: 'nonexistent' });
    includes(unknownProject.text, 'no', 'an unknown project argument is refused');
}
{
    const win = await opened('windows', (gh) => {
        gh.onShell('git remote -v', () => ({ stdout: 'origin\thttps://github.com/hope-media-group/hmg-users-service.git (fetch)\n', stderr: '', exit_code: 0 }));
        gh.onShell('git fetch origin', () => ({ stdout: '', stderr: '', exit_code: 0 }));
        gh.onShell('git rev-parse --verify', () => ({ stdout: `${HEAD_SHA}\n`, stderr: '', exit_code: 0 }));
        gh.onShell('git rev-parse HEAD', () => ({ stdout: `${HEAD_SHA}\n`, stderr: '', exit_code: 0 }));
        gh.onShell('git checkout --detach --force', () => ({ stdout: '', stderr: '', exit_code: 0 }));
    });
    includes((await win.run('pr_checkout', {}, { projectRoot: 'C:\\work\\hmg-users-service' })).text, 'cd /d ".chatoss\\worktrees\\pr-85-review" && <command>', 'on Windows the prefix is cmd syntax with backslashes');
}
{
    const parallel = await opened('macos', (gh) => {
        gh.onShell('git remote -v', () => ({ stdout: 'origin\thttps://github.com/hope-media-group/hmg-users-service.git (fetch)\n', stderr: '', exit_code: 0 }));
        gh.onShell('git fetch origin', () => ({ stdout: '', stderr: '', exit_code: 0 }));
        gh.onShell('git rev-parse --verify', () => ({ stdout: `${HEAD_SHA}\n`, stderr: '', exit_code: 0 }));
        gh.onShell('git rev-parse HEAD', () => ({ stdout: `${HEAD_SHA}\n`, stderr: '', exit_code: 0 }));
        gh.onShell('git checkout --detach --force', () => ({ stdout: '', stderr: '', exit_code: 0 }));
    });
    const result = await parallel.run('pr_checkout', {}, { conversation: { prReviewParentId: 'visible-parent' } });
    eq(parallel.worktrees[0].path, '/work/hmg-users-service/.chatoss/worktrees/pr-85-review-convo-1', 'a parallel reviewer gets a conversation-scoped checkout');
    includes(result.text, '.chatoss/worktrees/pr-85-review-convo-1', 'and the returned read/run instructions use that same path');
}

// ═════════════════════════════════════════════════════════════════════════════
console.log('pr_stage_comment — one finding on one verified line');
{
    const h = await opened();
    const r = await h.run('pr_stage_comment', STAGE_OK);
    expectOneResult(r.rec, 'pr_stage_comment', eq, 'pr_stage_comment');
    includes(r.text, 'Staged c1 — src/services/adminSubscriptionService.ts:87', 'the id and anchor are returned');
    includes(r.text, 'Nothing is posted', 'and the model is told nothing posted');
    includes(r.text, 'this.repo.findAdminRowsCoveringUser(userId)', 'the anchored line text is echoed back for the model to check');
    const staged = h.sessions.get('convo-1')!.staged;
    eq(staged.length, 1, 'one comment is staged');
    eq(staged[0].anchorKind, 'added', 'on an added line');
    assert(!h.gh.calls.some((c) => c.method === 'POST' && !/graphql/.test(c.endpoint)), 'staging writes nothing to GitHub');
}
{
    // v1.36.0: the marker comes from the severity. A model that types one anyway never gets it doubled, and a
    // typed marker that contradicts the severity gives way to the severity's.
    const h = await opened();
    const r = await h.run('pr_stage_comment', { ...STAGE_OK, comment: `🛑 - ${STAGE_OK.comment}`, severity: 'blocking' });
    includes(r.text, 'Staged c1', 'a comment that opens with a typed marker still stages (the typed marker is not "emoji in a comment")');
    eq(h.sessions.get('convo-1')!.staged[0].text, STAGE_OK.comment, 'and it is stored without it');
    const post = await h.run('pr_post_review', { verdict: 'comment' }, { answers: ['Post review'] });
    const card = post.rec.patches.find((p) => p.pendingPrReview)?.pendingPrReview;
    eq(card?.comments[0].posted, `🛑 - ${STAGE_OK.comment}`, 'the card shows it with exactly one marker');
    eq((postedFrom(h)?.comments[0] as { body?: string })?.body, `🛑 - ${STAGE_OK.comment}`, 'and it is posted with exactly one marker');
}
{
    // THE MISCOUNT: the model says 88 but means 87 — a real added line, wrong code.
    const h = await opened();
    const r = await h.run('pr_stage_comment', { ...STAGE_OK, line: 88 });
    includes(r.text, 'not staged', 'a miscounted anchor is refused');
    includes(r.text, 'line 88 reads', 'with what is actually on the line');
    includes(r.text, 'appears on line 87', 'and where the quote really is');
    eq(h.sessions.get('convo-1')!.staged.length, 0, 'nothing was staged');
    const outside = await h.run('pr_stage_comment', { ...STAGE_OK, line: 40 });
    includes(outside.text, "not part of this file's diff", 'a line outside the diff is refused');
    const fake = await h.run('pr_stage_comment', { ...STAGE_OK, quote: 'a line that is nowhere in this diff' });
    includes(fake.text, 'not on it', 'a quote that is not on the line is refused');
}
{
    const h = await opened();
    const unknown = await h.run('pr_stage_comment', { ...STAGE_OK, path: 'src/nope.ts' });
    includes(unknown.text, 'is not a file this PR changes', 'a comment on an unchanged file is refused');
    const nopatch = await h.run('pr_stage_comment', { ...STAGE_OK, path: 'package-lock.json', quote: 'whatever' });
    includes(nopatch.text, 'no diff for package-lock.json', 'a file with no patch cannot take a comment');
    const bad = await h.run('pr_stage_comment', { path: 'a.ts' });
    includes(bad.text, 'needs a "line"', 'missing arguments are explained');
}
{
    // THE GATE: text that restates the page / narrates the reviewer is refused at stage time
    const h = await opened('macos', (gh) =>
        gh.on(`GET ${REPO}/pulls/85/comments`, () => [rawInline(88, 'mellowfish', 'src/repositories/entitlementRepository.ts', 88, 'This query scans the whole entitlements table when the user has no rows; add an index on user_id.')]),
    );
    const cases: Array<[string, RegExp]> = [
        ['CI is green, but the second read is not covered by the transaction, so a transfer can slip between them.', /CI and check results/],
        ['I verified that the two reads are issued as separate statements, so they do not share a snapshot at all.', /narrate your process/],
        ['The migrations weren\'t applied locally so this query could not be exercised against the test database.', /reviewer's own machine/],
        ['Looks risky ✅ because the two reads are issued as separate statements and can pair mismatched rows.', /emoji/],
        ['Fix this.', /bare fragment/],
        ['This query scans the whole entitlements table when the user has no rows, so add an index on user_id.', /already says this|repeat/],
    ];
    for (const [comment, pattern] of cases) {
        const r = await h.run('pr_stage_comment', { ...STAGE_OK, comment });
        assert(pattern.test(r.text) && r.text.includes('cannot be posted as written'), `refused: ${comment.slice(0, 50)}…`);
    }
    eq(h.sessions.get('convo-1')!.staged.length, 0, 'none of them were staged');
    includes((await h.run('pr_stage_comment', { ...STAGE_OK, comment: `${STAGE_OK.comment}` })).text, 'Staged c1', 'while the real finding goes through');
}
{
    const h = await opened();
    await h.run('pr_stage_comment', STAGE_OK);
    const same = await h.run('pr_stage_comment', { ...STAGE_OK, comment: 'The two reads are separate statements, so a transfer between them can return a mismatched holder and span pair.' });
    includes(same.text, 'already staged on', 'a second comment on the same line must say it is replacing');
    const replace = await h.run('pr_stage_comment', { ...STAGE_OK, id: 'c1', severity: 'medium', comment: 'These two reads are separate statements, so a transfer committing between them returns a mismatched holder and span.' });
    includes(replace.text, 'Staged c1', 'passing the id replaces in place');
    eq(h.sessions.get('convo-1')!.staged.length, 1, 'still one comment');
    eq(h.sessions.get('convo-1')!.staged[0].severity, 'medium', 'with the new severity');
    includes((await h.run('pr_stage_comment', { ...STAGE_OK, id: 'c9' })).text, 'no staged comment "c9"', 'replacing an unknown id is refused');
    const dup = await h.run('pr_stage_comment', {
        path: 'src/services/adminSubscriptionService.ts',
        line: 148,
        quote: 'spans are folded on below',
        severity: 'low',
        comment: 'These two reads are separate statements, so a transfer committing between them returns a mismatched holder and span.',
    });
    includes(dup.text, 'same thing as the comment you already staged', 'the same finding at another line is refused as a duplicate');
}
{
    const h = await opened();
    const ctxLine = await h.run('pr_stage_comment', { path: 'src/services/adminSubscriptionService.ts', line: 85, quote: 'const userId', severity: 'low', comment: 'This id is read from the input, but the repository below ignores it for the held case, so the held rows leak across users.' });
    includes(ctxLine.text, 'UNCHANGED line', 'a comment on an unchanged line is allowed but flagged');
    eq(h.sessions.get('convo-1')!.staged[0].anchorKind, 'context', 'and recorded as context');
    const left = await h.run('pr_stage_comment', { path: 'src/services/adminSubscriptionService.ts', line: 82, side: 'LEFT', quote: 'findAdminRows(userId)', severity: 'high', comment: 'Dropping this call removes the only place the held-without-span case was handled, so those users now read as empty.' });
    includes(left.text, '(deleted line)', 'a deleted-line anchor is supported via side LEFT');
    const range = await h.run('pr_stage_comment', { path: 'src/services/adminSubscriptionService.ts', line: 89, start_line: 86, quote: 'Promise.all', severity: 'low', comment: 'This block fans out two queries without a shared snapshot, so a concurrent transfer can pair mismatched rows from them.' });
    includes(range.text, 'Staged c3', 'a multi-line range stages');
    eq(h.sessions.get('convo-1')!.staged[2].startLine, 86, 'with its start line');
    const tone = await h.run('pr_stage_comment', { path: 'src/services/adminUserService.ts', line: 25, quote: 'toAdminEntitlementView', severity: 'low', comment: 'You forgot that this import closes a cycle with the subscription service, which obviously breaks module initialisation.' });
    includes(tone.text, 'Staged c4', 'a tone problem is a warning, not a block');
    includes(tone.text, 'Warning:', 'and the warning is surfaced');
    const summary = await h.run('pr_unstage_comment', { id: 'c4' });
    includes(summary.text, 'Removed c4', 'unstage removes by id');
    includes((await h.run('pr_unstage_comment', { id: 'zzz' })).text, 'no staged comment "zzz"', 'an unknown id is explained');
    includes((await h.run('pr_unstage_comment', { id: 'all' })).text, 'Removed 3 staged comments', '"all" clears everything');
    eq(h.sessions.get('convo-1')!.staged.length, 0, 'and it is empty');
}
{
    const h = await opened();
    h.sessions.get('convo-1')!.staged = Array.from({ length: 20 }, (_, i) => ({ id: `c${i + 1}`, path: 'x', line: i + 1, side: 'RIGHT' as const, severity: 'low' as const, text: 't', quote: 'q', anchorText: 'a', anchorKind: 'added' as const, warnings: [] }));
    includes((await h.run('pr_stage_comment', STAGE_OK)).text, '20 comments are already staged', 'a review is capped');
}

// ═════════════════════════════════════════════════════════════════════════════
console.log('pr_post_review — dry run and refusals');
{
    const h = await opened();
    await h.run('pr_stage_comment', STAGE_OK);
    const r = await h.run('pr_post_review', { verdict: 'comment', dry_run: true });
    expectOneResult(r.rec, 'pr_post_review', eq, 'dry run');
    includes(r.text, 'REVIEW SHEET', 'a dry run returns the sheet');
    includes(r.text, 'body: (none', 'with the empty body stated');
    includes(r.text, 'Dry run — nothing was posted and the user was not asked', 'and says it asked nobody');
    eq(r.rec.asks.length, 0, 'no card');
    assert(!h.gh.calls.some((c) => c.method === 'POST' && !/graphql/.test(c.endpoint)), 'no POST');
}
{
    const h = await opened();
    const nothing = await h.run('pr_post_review', { verdict: 'comment' });
    includes(nothing.text, 'Nothing to post', 'a review with nothing in it is refused');
    eq(nothing.rec.asks.length, 0, 'and the user is not bothered');
    await h.run('pr_stage_comment', { ...STAGE_OK, severity: 'blocking' });
    const approve = await h.run('pr_post_review', { verdict: 'approve' });
    includes(approve.text, 'cannot propose Approve with a blocking finding staged', 'Approve with a blocking finding is refused');
    eq(approve.rec.asks.length, 0, 'before the user is asked');
    const own = harness('macos', (gh) => gh.on('GET user', () => ({ login: 'mellowfish' })));
    await own.run('pr_open', { pr: URL85 });
    includes((await own.run('pr_post_review', { verdict: 'approve', body: undefined }, {})).text, 'author of this PR', 'approving your own PR is refused up front');
}
{
    // the review body goes through the same gate
    const h = await opened();
    await h.run('pr_stage_comment', STAGE_OK);
    const r = await h.run('pr_post_review', { verdict: 'approve', body: 'Approving. CI is green at dac6638, and two non-blocking notes are inline.' });
    includes(r.text, 'The review body cannot be posted as written', 'a body that restates the page is refused');
    includes(r.text, 'Omit the body', 'with the better advice');
    eq(r.rec.asks.length, 0, 'before the user is asked');
    const long = await h.run('pr_post_review', { verdict: 'comment', body: 'One. Two. Three. Four.' });
    includes(long.text, 'at most 3 sentences', 'a long body is refused');
}
{
    // the target moved under the review
    const h = await opened();
    await h.run('pr_stage_comment', STAGE_OK);
    h.gh.on(`GET ${REPO}/pulls/85`, () => rawPull({ head: { sha: 'f'.repeat(40), ref: 'b', repo: { full_name: 'hope-media-group/hmg-users-service' } } }));
    const r = await h.run('pr_post_review', { verdict: 'comment' });
    includes(r.text, 'head moved from dac6638 to fffffff', 'a moved head is named');
    includes(r.text, 'Call pr_open again', 'with the fix');
    eq(r.rec.asks.length, 0, 'the user is never asked to approve a review of a stale commit');
}
{
    const h = await opened();
    await h.run('pr_stage_comment', STAGE_OK);
    const r = await h.run('pr_post_review', { verdict: 'comment' }, { subagent: true });
    includes(r.text, 'sub-agent has no user to ask', 'a sub-agent cannot post');
    eq(r.rec.asks.length, 0, 'and nothing is asked');
}

// ═════════════════════════════════════════════════════════════════════════════
console.log('pr_post_review — a researched inline question');
{
    const h = await opened('macos', (gh) => echoPost(gh));
    const comment = 'Is returning `null` here intentional while the span is still open, or should the caller treat it as an error?';
    const research = 'Read the PR description and existing comments, then inspected the surrounding code and callers; none establishes whether a null result is valid while the span remains open.';
    // v1.36.0: a question is a QUESTION (❓) — staged as one, never under a finding's severity.
    const asFinding = await h.run('pr_stage_comment', { ...STAGE_OK, comment, severity: 'medium', research: 'Read the PR description and existing comments, then inspected the surrounding code and callers; none establishes whether a null result is valid while the span remains open.' });
    includes(asFinding.text, 'This asks a question, so it is not a finding', 'a question staged under a finding\'s severity is refused (it would be posted as ⬆️ - a finding)');
    const missing = await h.run('pr_stage_comment', { ...STAGE_OK, comment, severity: 'question' });
    includes(missing.text, 'needs a research note', 'a question without research is refused');
    eq(h.sessions.get('convo-1')!.staged.length, 0, 'and nothing is staged');
    const staged = await h.run('pr_stage_comment', { ...STAGE_OK, comment, severity: 'question', research });
    includes(staged.text, 'Staged c1', 'the researched question stages');
    includes(staged.text, 'Clarifying question:', 'with its review warning');
    const dry = await h.run('pr_post_review', { verdict: 'comment', dry_run: true });
    includes(dry.text, research, 'the private research note is visible on the dry-run sheet');
    const posted = await h.run('pr_post_review', { verdict: 'comment' }, { answers: ['Post review'] });
    const card = posted.rec.patches.find((patch) => patch.pendingPrReview)?.pendingPrReview;
    eq(card?.comments[0].research, research, 'the approval card carries the research note');
    const sent = postedFrom(h);
    eq((sent?.comments[0] as { body?: string })?.body, `❓ - ${comment}`, 'GitHub gets only the question text, behind its ❓ marker (v1.36.0)');
    assert(!JSON.stringify(sent).includes(research), 'the private research note is never sent to GitHub');
}

// ═════════════════════════════════════════════════════════════════════════════
console.log('pr_post_review — the approval card and the post');
{
    const h = await opened('macos', (gh) => echoPost(gh));
    await h.run('pr_stage_comment', STAGE_OK);
    const r = await h.run('pr_post_review', { verdict: 'approve' }, { answers: ['Approve & post'] });
    expectOneResult(r.rec, 'pr_post_review', eq, 'a posted review');
    // the card
    const card = r.rec.patches.find((p) => p.pendingPrReview)?.pendingPrReview;
    assert(Boolean(card), 'the exact review was put on a card');
    eq(card?.verdict, 'APPROVE', 'the card carries the proposed verdict');
    eq(card?.comments.length, 1, 'and every staged comment');
    eq(card?.comments[0].text, STAGE_OK.comment, 'with its exact text');
    eq(card?.headSha, HEAD_SHA, 'pinned to the head');
    deep(card?.options, ['Approve & post', 'Post as comment instead', 'Cancel'], 'the chips');
    eq(r.rec.asks.length, 1, 'the user was asked exactly once');
    deep(r.rec.asks[0].options, ['Approve & post', 'Post as comment instead', 'Cancel'], 'with those chips');
    assert(r.rec.patches.some((p) => 'pendingPrReview' in p && p.pendingPrReview === undefined), 'the card is cleared afterwards');
    assert(r.rec.patches.some((p) => 'pendingQuestion' in p && p.pendingQuestion === undefined && p.questionOptions === undefined), 'and so is the amber question');
    eq(r.rec.setRunningCalls, 1, 'the chat is restored to running');
    // the post
    const posted = postedFrom(h)!;
    assert(Boolean(posted), 'a review was POSTed');
    eq(posted.review.commit_id, HEAD_SHA, 'pinned to the full head SHA');
    eq(posted.review.event, 'APPROVE', 'with the verdict the user chose');
    assert(!('body' in posted.review), 'an empty body is omitted, not sent blank');
    deep(posted.comments, [{ path: STAGE_OK.path, line: 87, side: 'RIGHT', body: `⬆️ - ${STAGE_OK.comment}` }], 'with exactly the staged comment, behind the marker of what it is (v1.36.0)');
    const call = h.gh.calls.find((c) => c.method === 'POST' && c.endpoint.endsWith('/pulls/85/reviews'))!;
    assert(call.command.includes("--input '/data/pr-review/"), 'the body travels through a temp file (no shell quoting of JSON)');
    eq(h.removed.length, 1, 'and the temp file is removed');
    // the report
    includes(r.text, 'Posted — review #555 on hope-media-group/hmg-users-service#85: Approve, 1 inline comment', 'the result says what was posted');
    includes(r.text, 'Read back from GitHub: it landed exactly as sent', 'and that it was read back');
    includes(r.text, 'do not summarise the review again', 'and tells the model to keep the report short');
    const session = h.sessions.get('convo-1')!;
    eq(session.staged.length, 0, 'staged comments are cleared');
    eq(session.posted.length, 1, 'the post is remembered');
    assert(r.rec.acc.includes('pr_post_review') && r.rec.acc.includes('Approve'), 'a transcript line records it');
    // a second review from the same chat is warned about
    await h.run('pr_stage_comment', { ...STAGE_OK, line: 148, quote: 'spans are folded on below', comment: 'This marker comment says spans are folded below, but nothing below folds them, so the note is misleading to the next reader.' });
    const second = await h.run('pr_post_review', { verdict: 'comment', dry_run: true });
    includes(second.text, 'A review was already posted from this chat', 'a second review warns about the first');
}
{
    // the user downgrades Approve to a comment with one click
    const h = await opened('macos', (gh) => echoPost(gh));
    await h.run('pr_stage_comment', STAGE_OK);
    const r = await h.run('pr_post_review', { verdict: 'approve' }, { answers: ['Post as comment instead'] });
    eq(postedFrom(h)?.review.event, 'COMMENT', 'the chip decides the verdict, not the model');
    includes(r.text, 'Comment, 1 inline comment', 'and the report says so');
}
{
    // Cancel
    const h = await opened('macos', (gh) => echoPost(gh));
    await h.run('pr_stage_comment', STAGE_OK);
    const r = await h.run('pr_post_review', { verdict: 'comment' }, { answers: ['Cancel'] });
    eq(postedFrom(h), null, 'Cancel posts nothing');
    includes(r.text, 'cancelled', 'and says so');
    eq(h.sessions.get('convo-1')!.staged.length, 1, 'the staged comment is kept');
    assert(r.rec.patches.some((p) => 'pendingPrReview' in p && p.pendingPrReview === undefined), 'the card is cleared');
}
{
    // typed text instead of a click is an instruction, never an approval
    for (const typed of ['ok', 'yes post it', 'approve', 'make it shorter first', 'Approve & post please']) {
        const h = await opened('macos', (gh) => echoPost(gh));
        await h.run('pr_stage_comment', STAGE_OK);
        const r = await h.run('pr_post_review', { verdict: 'approve' }, { answers: [typed] });
        eq(postedFrom(h), null, `typing "${typed}" does not post`);
        includes(r.text, 'did not approve the card', 'it is handed back as an instruction');
        includes(r.text, typed, 'verbatim');
    }
}
{
    // Stop
    const h = await opened('macos', (gh) => echoPost(gh));
    await h.run('pr_stage_comment', STAGE_OK);
    const r = await h.run('pr_post_review', { verdict: 'comment' }, { answers: [null] });
    eq(r.outcome, 'endTurn', 'Stop ends the turn');
    eq(postedFrom(h), null, 'and posts nothing');
    expectOneResult(r.rec, 'pr_post_review', eq, 'a stopped post');
}
{
    // GitHub refuses the review: it is all-or-nothing, and the draft survives
    const h = await opened('macos', (gh) => {
        gh.on(`POST ${REPO}/pulls/85/reviews`, () => httpError(422, 'Unprocessable Entity', { errors: ['Pull request review thread line must be part of the diff'] }));
    });
    await h.run('pr_stage_comment', STAGE_OK);
    const r = await h.run('pr_post_review', { verdict: 'comment' }, { answers: ['Post review'] });
    includes(r.text, 'must be part of the diff', "GitHub's own reason is passed through");
    includes(r.text, 'NOTHING was posted', 'and the all-or-nothing guarantee is stated');
    eq(h.sessions.get('convo-1')!.staged.length, 1, 'the staged comment is kept');
    eq(h.sessions.get('convo-1')!.posted.length, 0, 'nothing is recorded as posted');
    eq(h.removed.length, 1, 'the temp file is removed even on failure');
    expectOneResult(r.rec, 'pr_post_review', eq, 'a refused post');
}
{
    // read-back catches a review that did not land as sent
    const h = await opened('macos', (gh) => echoPost(gh, (stored) => (stored.state = 'COMMENTED')));
    await h.run('pr_stage_comment', STAGE_OK);
    const r = await h.run('pr_post_review', { verdict: 'approve' }, { answers: ['Approve & post'] });
    includes(r.text, 'Posted — review #555', 'the post is reported');
    includes(r.text, 'Read-back from GitHub found problems', 'a mismatch is NOT reported as success');
    includes(r.text, 'state is COMMENTED, expected APPROVED', 'with the difference');
}
{
    // the read-back itself failing is stated, never assumed fine
    const h = await opened('macos', (gh) => {
        echoPost(gh);
        gh.on(`GET ${REPO}/pulls/85/reviews/555`, () => httpError(500, 'Server Error'));
    });
    await h.run('pr_stage_comment', STAGE_OK);
    const r = await h.run('pr_post_review', { verdict: 'comment' }, { answers: ['Post review'] });
    includes(r.text, 'reading it back failed', 'an unreadable read-back is said plainly');
}
{
    // v1.36.1, THE BUG: GitHub's per-review comment list has no line numbers, so the read-back called
    // every comment of every real review "did not land where it was sent". The lines now come from
    // the PR-wide list, matched by comment id, so an older comment on the same line from another
    // review cannot stand in for the new one.
    const older = rawInline(70, 'mellowfish', 'src/services/adminSubscriptionService.ts', 87, 'The read here should go through the cache layer like the other admin reads.');
    const h = await opened('macos', (gh) => echoPost(gh, undefined, [older]));
    await h.run('pr_stage_comment', STAGE_OK);
    await h.run('pr_stage_comment', { path: 'src/services/adminSubscriptionService.ts', line: 82, side: 'LEFT', quote: 'findAdminRows(userId)', severity: 'high', comment: 'Dropping this call removes the only place the held-without-span case was handled, so those users now read as empty.' });
    const r = await h.run('pr_post_review', { verdict: 'comment' }, { answers: ['Post review'] });
    includes(r.text, 'Posted — review #555', 'the post is reported');
    includes(r.text, '2 inline comments', 'with both comments');
    includes(r.text, 'Read back from GitHub: it landed exactly as sent', 'and both lines are confirmed');
    assert(!/did not land|found problems/.test(r.text), 'with no false read-back warning');
    const calls = h.gh.calls.map((call) => `${call.method} ${call.endpoint.split('?')[0]}`);
    const postAt = calls.indexOf(`POST ${REPO}/pulls/85/reviews`);
    assert(postAt >= 0 && calls.indexOf(`GET ${REPO}/pulls/85/comments`, postAt) > postAt, 'the read-back reads the PR-wide list for the lines');
}
{
    // …while a comment GitHub really stored somewhere else is still caught, by its text
    const h = await opened('macos', (gh) =>
        echoPost(gh, (stored) => {
            stored.comments[0].line = 88;
            stored.comments[0].original_line = 88;
        }),
    );
    await h.run('pr_stage_comment', STAGE_OK);
    const r = await h.run('pr_post_review', { verdict: 'comment' }, { answers: ['Post review'] });
    includes(r.text, 'Read-back from GitHub found problems', 'a real misplacement is still reported');
    includes(r.text, 'the comment meant for src/services/adminSubscriptionService.ts:87 is on line 88 instead', 'with where it really is');
}
{
    // the PR-wide list unreadable after the post: the text is still checked, and nothing is flagged
    const h = await opened('macos', (gh) => {
        echoPost(gh);
        gh.on(`GET ${REPO}/pulls/85/comments`, () => httpError(502, 'Bad Gateway'));
    });
    await h.run('pr_stage_comment', STAGE_OK);
    const r = await h.run('pr_post_review', { verdict: 'comment' }, { answers: ['Post review'] });
    includes(r.text, 'Read back from GitHub: it landed as sent', 'the review is still confirmed by its text');
    includes(r.text, 'did not include the line of its comments this time; that is not a problem', 'the model is told plainly what was not re-read, and that it is no problem');
    assert(!/found problems|did not land|exactly as sent|reading it back failed/.test(r.text), 'with no warning, and no claim that the lines were re-read');
}
{
    // GitHub lists a comment as outdated but the PR's head has NOT moved: it landed where it was sent,
    // so nothing is said. (A lagging "line" must never become a warning on every post.)
    const h = await opened('macos', (gh) =>
        echoPost(gh, (stored) => {
            stored.comments[0].line = null;
        }),
    );
    await h.run('pr_stage_comment', STAGE_OK);
    const r = await h.run('pr_post_review', { verdict: 'comment' }, { answers: ['Post review'] });
    includes(r.text, 'Read back from GitHub: it landed exactly as sent', 'an outdated listing with an unchanged head is not a problem');
    assert(!/new commits|outdated|found problems/.test(r.text), 'and nothing about it is said');
    const calls = h.gh.calls.map((call) => `${call.method} ${call.endpoint.split('?')[0]}`);
    assert(calls.indexOf(`GET ${REPO}/pulls/85`, calls.indexOf(`POST ${REPO}/pulls/85/reviews`)) > 0, 'the head was re-read to decide that');
}
{
    // …but when the PR really got new commits while the review was being posted, that is said once
    let posted = false;
    const movedHead = { sha: 'e'.repeat(40), ref: 'GIDEON-468-admin-subscriptions-read', repo: { full_name: 'hope-media-group/hmg-users-service' } };
    const h = await opened('macos', (gh) => {
        echoPost(gh, (stored) => {
            posted = true;
            stored.comments[0].line = null;
        });
        gh.on(`GET ${REPO}/pulls/85`, () => rawPull(posted ? { head: movedHead } : {}));
    });
    await h.run('pr_stage_comment', STAGE_OK);
    const r = await h.run('pr_post_review', { verdict: 'comment' }, { answers: ['Post review'] });
    includes(r.text, 'Read back from GitHub: it landed exactly as sent', 'the review itself landed as sent');
    includes(r.text, 'The PR got new commits while the review was being posted, so GitHub already shows 1 of its comments as outdated', 'and the moved head is reported, accurately');
    assert(!/found problems/.test(r.text), 'not as a read-back problem');
}
{
    // the fake must stay REAL: GitHub's per-review list has no line fields, its PR-wide list has them all
    const truth: PostedCommentTruth = { id: 1, path: 'a.ts', line: 3, original_line: 3, side: 'RIGHT', body: 'x' };
    deep(Object.keys(rawReviewListComment(truth, 555)).filter((key) => /line|side|subject/.test(key)), [], 'the per-review list carries no line, side or subject_type, as on GitHub');
    const wide = rawPrListComment(truth, 555);
    assert(['line', 'original_line', 'side', 'start_line', 'original_start_line', 'start_side', 'subject_type'].every((key) => key in wide), 'the PR-wide list carries every anchor field');
}
{
    // a review with a body: it goes through verbatim
    const h = await opened('macos', (gh) => echoPost(gh));
    await h.run('pr_stage_comment', STAGE_OK);
    const body = 'The BFF reads `entitlements` as an object, but this returns an array when the user has none.';
    const r = await h.run('pr_post_review', { verdict: 'comment', body }, { answers: ['Post review'] });
    eq(postedFrom(h)?.review.body, body, 'a lint-clean body is posted exactly as written');
    includes(r.text, 'landed exactly as sent', 'and verified');
    const card = r.rec.patches.find((p) => p.pendingPrReview)?.pendingPrReview;
    eq(card?.body, body, 'and shown on the card');
}
{
    // an approval with nothing else: no comments, no body
    const h = await opened('macos', (gh) => echoPost(gh));
    const r = await h.run('pr_post_review', { verdict: 'approve' }, { answers: ['Approve & post'] });
    const sent = postedFrom(h)!.review;
    deep(Object.keys(sent).sort(), ['commit_id', 'event'], 'a bare approval is just commit_id + event');
    includes(r.text, 'Approve, 0 inline comments', 'and reports zero comments');
}
{
    // multi-line + deleted-line anchors reach the payload with the right shape
    const h = await opened('macos', (gh) => echoPost(gh));
    await h.run('pr_stage_comment', { path: 'src/services/adminSubscriptionService.ts', line: 89, start_line: 86, quote: 'Promise.all', severity: 'low', comment: 'This block fans out two queries without a shared snapshot, so a concurrent transfer can pair mismatched rows from them.' });
    await h.run('pr_stage_comment', { path: 'src/services/adminSubscriptionService.ts', line: 82, side: 'LEFT', quote: 'findAdminRows(userId)', severity: 'high', comment: 'Dropping this call removes the only place the held-without-span case was handled, so those users now read as empty.' });
    await h.run('pr_post_review', { verdict: 'comment' }, { answers: ['Post review'] });
    const comments = postedFrom(h)!.comments as Array<Record<string, unknown>>;
    deep([comments[0].line, comments[0].start_line, comments[0].start_side], [89, 86, 'RIGHT'], 'a range sends line, start_line and start_side');
    deep([comments[1].line, comments[1].side, comments[1].start_line], [82, 'LEFT', undefined], 'a deleted-line anchor sends side LEFT and no range');
}
{
    // a failure that is not a surprise must still be one clean result
    const h = await opened('macos', (gh) => {
        gh.on(`POST ${REPO}/pulls/85/reviews`, () => ({ stdout: '', stderr: 'dial tcp: lookup api.github.com: no such host', exit_code: 1 }));
    });
    await h.run('pr_stage_comment', STAGE_OK);
    const r = await h.run('pr_post_review', { verdict: 'comment' }, { answers: ['Post review'] });
    includes(r.text, 'Could not reach GitHub', 'a network failure is explained');
    includes(r.text, 'Nothing was posted', 'and nothing was posted');
    expectOneResult(r.rec, 'pr_post_review', eq, 'a network failure');
}

// ═════════════════════════════════════════════════════════════════════════════
console.log('🔴 the adversarial review — the card is the contract, and the post is not guessed');
{
    // (re-open) the quote still matching is NOT enough: after a push the same line number can
    // hold different code that merely contains the quote.
    const h = await opened();
    await h.run('pr_stage_comment', STAGE_OK);
    const NEW_HEAD = 'f'.repeat(40);
    h.gh.on(`GET ${REPO}/pulls/85`, () => rawPull({ head: { sha: NEW_HEAD, ref: 'b', repo: { full_name: 'hope-media-group/hmg-users-service' } } }));
    h.gh.on(`GET ${REPO}/pulls/85/files`, () => [{ ...DEFAULT_FILES()[0], patch: PATCH_SERVICE.replace('this.repo.findAdminRowsCoveringUser', 'this.audit.findAdminRowsCoveringUser') }]);
    const r = await h.run('pr_open', { pr: URL85 });
    includes(r.text, '0 kept, 1 dropped', 'a comment whose line was rewritten is dropped, not silently re-pointed');
    includes(r.text, 'the line changed', 'and the model is told WHY');
    eq(h.sessions.get('convo-1')!.staged.length, 0, 'nothing stale survives');
}
{
    // (re-open) the same line, byte for byte, still carries the comment — whitespace aside
    const h = await opened();
    await h.run('pr_stage_comment', STAGE_OK);
    const NEW_HEAD = 'f'.repeat(40);
    h.gh.on(`GET ${REPO}/pulls/85`, () => rawPull({ head: { sha: NEW_HEAD, ref: 'b', repo: { full_name: 'hope-media-group/hmg-users-service' } } }));
    h.gh.on(`GET ${REPO}/pulls/85/files`, () => [{ ...DEFAULT_FILES()[0], patch: PATCH_SERVICE.replace('+    this.repo.findAdminRowsCoveringUser(userId),', '+      this.repo.findAdminRowsCoveringUser(userId),') }]);
    const r = await h.run('pr_open', { pr: URL85 });
    includes(r.text, '1 kept', 're-indented but otherwise identical: kept');
    eq(h.sessions.get('convo-1')!.staged.length, 1, 'and still staged');
}
{
    // (frozen) whatever changes the live draft while the card is up, the POST carries what the card SHOWED
    const h = await opened('macos', (gh) => echoPost(gh));
    await h.run('pr_stage_comment', STAGE_OK);
    const session = h.sessions.get('convo-1')!;
    await h.run('pr_post_review', { verdict: 'comment' }, {
        answers: ['Post review'],
        whileAsking: () => {
            session.staged[0].text = 'EDITED AFTER THE CARD WAS SHOWN — the user never saw this text.';
            session.staged.push({ ...session.staged[0], id: 'c9', line: 148, text: 'A second comment the user never saw on any card.' });
        },
    });
    const posted = postedFrom(h)!;
    assert(Boolean(posted), 'a review was posted');
    eq(posted.comments.length, 1, 'exactly the comment(s) on the card — not one that appeared while it was up');
    eq((posted.comments[0] as { body: string }).body, `⬆️ - ${STAGE_OK.comment}`, 'with the text the user read (marker and all), not the edited text');
}
{
    // (head after the click) the author pushes while the card is open → refused, not posted onto
    const h = await opened('macos', (gh) => echoPost(gh));
    await h.run('pr_stage_comment', STAGE_OK);
    const NEW_HEAD = 'd'.repeat(40);
    const r = await h.run('pr_post_review', { verdict: 'comment' }, {
        answers: ['Post review'],
        whileAsking: () => {
            h.gh.on(`GET ${REPO}/pulls/85`, () => rawPull({ head: { sha: NEW_HEAD, ref: 'b', repo: { full_name: 'hope-media-group/hmg-users-service' } } }));
        },
    });
    eq(postedFrom(h), null, 'nothing is posted onto a head the user never reviewed');
    includes(r.text, 'pushed while the card was open', 'the model is told why');
    includes(r.text, 'approve the review again', 'and that the user must approve again');
    eq(h.sessions.get('convo-1')!.staged.length, 1, 'the staged comment is kept');
    expectOneResult(r.rec, 'pr_post_review', eq, 'a post refused after the click');
}
{
    // (head after the click) a failed re-check is a refusal too — never "post anyway"
    const h = await opened('macos', (gh) => echoPost(gh));
    await h.run('pr_stage_comment', STAGE_OK);
    const r = await h.run('pr_post_review', { verdict: 'comment' }, {
        answers: ['Post review'],
        whileAsking: () => {
            h.gh.on(`GET ${REPO}/pulls/85`, () => ({ stdout: '', stderr: 'dial tcp: lookup api.github.com: no such host', exit_code: 1 }));
        },
    });
    eq(postedFrom(h), null, 'a head that cannot be re-confirmed is not posted onto');
    includes(r.text, 'could not be re-confirmed', 'and says so');
}
{
    // (ambiguous failure) the request timed out but GitHub PROCESSED it: say so, never invite a duplicate
    let sent: { comments?: Array<Record<string, unknown>> } | null = null;
    const h = await opened('macos', (gh) => {
        gh.on(`POST ${REPO}/pulls/85/reviews`, (call) => {
            sent = JSON.parse(call.body ?? '{}');
            return { stdout: '', stderr: 'gh: request timed out', exit_code: 124, timed_out: true };
        });
        gh.on(`GET ${REPO}/pulls/85/reviews`, () => (sent ? [rawReview(777, 'pagecow', 'COMMENTED', '', HEAD_SHA)] : []));
        gh.on(`GET ${REPO}/pulls/85/reviews/777`, () => ({ id: 777, state: 'COMMENTED', commit_id: HEAD_SHA, body: '' }));
        gh.on(`GET ${REPO}/pulls/85/reviews/777/comments`, () => (sent?.comments ?? []).map((c) => ({ path: c.path, line: c.line, original_line: c.line, side: c.side, body: c.body })));
    });
    await h.run('pr_stage_comment', STAGE_OK);
    const r = await h.run('pr_post_review', { verdict: 'comment' }, { answers: ['Post review'] });
    includes(r.text, 'the review DID land', 'a timeout that was actually processed is reported as posted');
    includes(r.text, 'review #777', 'with the real review id');
    includes(r.text, 'landed exactly as sent', 'and read back');
    eq(h.gh.callsTo(`POST ${REPO}/pulls/85/reviews`).length, 1, 'exactly ONE post was made — the model is never invited to retry into a duplicate');
    eq(h.sessions.get('convo-1')!.posted.length, 1, 'the post is remembered');
    eq(h.sessions.get('convo-1')!.staged.length, 0, 'and the draft is cleared');
}
{
    // (ambiguous failure) a timeout where nothing landed: SAFE to retry, and the model is told it is
    const h = await opened('macos', (gh) => {
        gh.on(`POST ${REPO}/pulls/85/reviews`, () => ({ stdout: '', stderr: 'gh: request timed out', exit_code: 124, timed_out: true }));
    });
    await h.run('pr_stage_comment', STAGE_OK);
    const r = await h.run('pr_post_review', { verdict: 'comment' }, { answers: ['Post review'] });
    includes(r.text, 'Nothing was posted', 'nothing landed');
    includes(r.text, 'trying again is safe', 'and the model is told a retry cannot duplicate');
    eq(h.sessions.get('convo-1')!.posted.length, 0, 'nothing is recorded as posted');
    eq(h.sessions.get('convo-1')!.staged.length, 1, 'the draft is kept');
}
{
    // (definitive failure) a 422 means nothing was posted — no need to go looking
    const h = await opened('macos', (gh) => {
        gh.on(`POST ${REPO}/pulls/85/reviews`, () => httpError(422, 'Unprocessable Entity', { errors: ['Pull request review thread line must be part of the diff'] }));
    });
    await h.run('pr_stage_comment', STAGE_OK);
    const before = h.gh.callsTo(`GET ${REPO}/pulls/85/reviews`).length;
    await h.run('pr_post_review', { verdict: 'comment' }, { answers: ['Post review'] });
    eq(h.gh.callsTo(`GET ${REPO}/pulls/85/reviews`).length, before, 'a definitive refusal does not trigger a lookup for a landed review');
}
{
    // (a review you already have at this commit) the card says this would be another one
    const h = await opened('macos', (gh) => gh.on(`GET ${REPO}/pulls/85/reviews`, () => [rawReview(5, 'pagecow', 'COMMENTED', '', HEAD_SHA)]));
    await h.run('pr_stage_comment', STAGE_OK);
    const r = await h.run('pr_post_review', { verdict: 'comment', dry_run: true });
    includes(r.text, 'You already have a review on this PR at this commit', 'a review from the web page or an earlier chat is called out');
    const live = await h.run('pr_post_review', { verdict: 'comment' }, { answers: ['Cancel'] });
    const card = live.rec.patches.find((p) => p.pendingPrReview)?.pendingPrReview;
    eq(card?.alreadyPosted, 1, 'and it is counted on the card');
    // a review at an OLDER commit is a re-review, not a duplicate
    const old = await opened('macos', (gh) => gh.on(`GET ${REPO}/pulls/85/reviews`, () => [rawReview(5, 'pagecow', 'COMMENTED', '', OLD_SHA)]));
    await old.run('pr_stage_comment', STAGE_OK);
    const rr = await old.run('pr_post_review', { verdict: 'comment', dry_run: true });
    assert(!rr.text.includes('You already have a review'), 'a review at an older commit is a re-review — no warning');
}
{
    // (cross-PR gate) another PR's number + a gate word is refused in a BODY (this PR's own number is fine)
    const h = await opened();
    await h.run('pr_stage_comment', STAGE_OK);
    const bad = await h.run('pr_post_review', { verdict: 'comment', body: 'Do not merge this until #84 is deployed to production.', dry_run: true });
    includes(bad.text, 'Not posted', 'refused');
    includes(bad.text, 'ANOTHER PR', 'for the right reason');
    const own = await h.run('pr_post_review', { verdict: 'comment', body: 'The rollout order matters: ship the migration before #85 merges.', dry_run: true });
    assert(!own.text.includes('ANOTHER PR'), 'this PR\'s own number is not "another PR"');
}

console.log('pr_record_findings — canonical local state, never a GitHub write');
{
    const h = await opened();
    const postsBefore = h.gh.calls.filter((call) => call.method === 'POST').length;
    const r = await h.run('pr_record_findings', RECORD_ARGS, { conversation: { prReviewBatch: RECORD_ROUND, messages: RECORD_TURN } });
    expectOneResult(r.rec, 'pr_record_findings', eq, 'the recorder answers exactly once');
    const patch = r.rec.patches.find((entry) => entry.prReviewFindings);
    eq(patch?.prReviewSynthesisRound, 123, 'the assistant message is marked as this round’s unified review');
    eq(patch?.prReviewFindings?.headSha, HEAD_SHA, 'the record is pinned to the PR head actually opened');
    eq(patch?.prReviewFindings?.findings[0].key, 'stale-auth-retry', 'the canonical key is persisted');
    includes(r.text, 'nothing was staged or written to GitHub', 'the model is told this was local only');
    eq(h.gh.calls.filter((call) => call.method === 'POST').length, postsBefore, 'recording adds no GitHub write beyond pr_open’s read-only GraphQL query');

    const lane = await h.run('pr_record_findings', RECORD_ARGS, { conversation: { prReviewParentId: 'parent', prReviewBatch: RECORD_ROUND } });
    includes(lane.text, 'only in the visible parent', 'a reviewer lane cannot record the canonical result');
    eq(lane.rec.patches.filter((entry) => entry.prReviewFindings).length, 0, 'and gets no record patch');

    const wrong = await h.run('pr_record_findings', { ...RECORD_ARGS, round_started_at: 999 }, { conversation: { prReviewBatch: RECORD_ROUND } });
    includes(wrong.text, 'does not name a round', 'a forged or stale round identity is refused');
    eq(wrong.rec.patches.filter((entry) => entry.prReviewFindings).length, 0, 'and writes nothing');

    const unopened = harness();
    const missing = await unopened.run('pr_record_findings', RECORD_ARGS, { conversation: { prReviewBatch: RECORD_ROUND, messages: RECORD_TURN } });
    includes(missing.text, 'No pull request is loaded', 'the parent must open the PR before recording against its head');

    const ordinary = await h.run('pr_record_findings', RECORD_ARGS, { conversation: { prReviewBatch: RECORD_ROUND } });
    includes(ordinary.text, 'only during that round’s automatic unified review', 'an ordinary parent reply cannot overwrite the baseline');
    eq(ordinary.rec.patches.filter((entry) => entry.prReviewFindings).length, 0, 'and writes no canonical record');

    const repeated = await h.run('pr_record_findings', RECORD_ARGS, {
        conversation: { prReviewBatch: RECORD_ROUND, messages: [{ ...RECORD_TURN[0], prReviewFindings: { roundStartedAt: 123, headSha: HEAD_SHA, createdAt: 125, findings: [] } }] },
    });
    includes(repeated.text, 'already recorded', 'one unified turn cannot record twice');

    const blocked = await h.run('pr_stage_comment', STAGE_OK, {
        conversation: {
            prReviewBatch: RECORD_ROUND,
            messages: [{ id: 'unified', role: 'assistant', content: 'Working', timestamp: 1, prReviewSynthesisRound: 123 }],
        },
    });
    includes(blocked.text, 'disabled during the automatic unified review', 'a model cannot stage a GitHub review from the automatic turn');
    eq(h.sessions.get('convo-1')!.staged.length, 0, 'and no staged comment is created');
}

done('prReviewHandlers');
