// Test fixtures for PR Review mode: payloads shaped like GitHub's REST API, and a
// fake `gh`/`git` that answers the commands the handlers build.
//
// Not a test file itself (no `.test.ts`), so the suite runner skips it — the same
// convention as code/turn/testContext.ts. It is shared by prReviewData.test.ts and
// code/turn/prReviewHandlers.test.ts so both exercise the SAME wire shapes, which
// are copied from real responses (field names, nullability, the `patch` format).

import type { GhExecResult, PrPlatform } from './prReviewGh';

export const HEAD_SHA = 'dac6638e993d895df9a3985496d5255ca043100d';
export const BASE_SHA = '0ba25b3f4b2c9c4a3a1f6d8f2f0f4f7d8d9d1a77';
export const OLD_SHA = '07cfc07a1b2c3d4e5f60718293a4b5c6d7e8f901';

/** A realistic hunk: a changed function plus a later hunk, like the incident PR. */
export const PATCH_SERVICE = [
    '@@ -80,5 +84,8 @@ export async function readUserSubscriptions(',
    '   const runner = this.queryRunner;',
    '   const userId = input.userId;',
    '-  const rows = await this.repo.findAdminRows(userId);',
    '+  const [rows, spans] = await Promise.all([',
    '+    this.repo.findAdminRowsCoveringUser(userId),',
    '+    this.spanRepo.findSpansByUserId(userId),',
    '+  ]);',
    '   return mapRows(rows, spans);',
    ' }',
    '@@ -140,2 +147,3 @@ function mapRows(',
    '   return rows.map(toView);',
    '+  // spans are folded on below',
    ' }',
].join('\n');

export const PATCH_MAPPER = ['@@ -24,2 +24,3 @@', ' import type { AdminError } from "./adminUserService.js";', '+import { toAdminEntitlementView } from "./adminSubscriptionService.js";', ' import { x } from "./x.js";'].join('\n');

export const rawPull = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
    number: 85,
    title: '[GIDEON-468] Admin subscription read and users-list entitlements',
    body: 'Adds the admin subscription read endpoint and returns each user\'s entitlements on the admin users list. Both tables are empty in production, so the NOT NULL migrations are safe to run.',
    state: 'open',
    draft: false,
    merged: false,
    mergeable: true,
    mergeable_state: 'blocked',
    user: { login: 'mellowfish' },
    head: { sha: HEAD_SHA, ref: 'GIDEON-468-admin-subscriptions-read', repo: { full_name: 'hope-media-group/hmg-users-service' } },
    base: { sha: BASE_SHA, ref: 'main', repo: { full_name: 'hope-media-group/hmg-users-service' } },
    labels: [{ name: 'backend' }],
    requested_reviewers: [{ login: 'pagecow' }],
    additions: 2239,
    deletions: 1933,
    changed_files: 3,
    commits: 2,
    html_url: 'https://github.com/hope-media-group/hmg-users-service/pull/85',
    created_at: '2026-10-01T12:00:00Z',
    updated_at: '2026-10-18T09:30:00Z',
    ...over,
});

export const rawFile = (path: string, patch: string | null, over: Record<string, unknown> = {}): Record<string, unknown> => ({
    filename: path,
    status: 'modified',
    additions: patch ? patch.split('\n').filter((l) => l.startsWith('+')).length : 0,
    deletions: patch ? patch.split('\n').filter((l) => l.startsWith('-')).length : 0,
    ...(patch === null ? {} : { patch }),
    ...over,
});

export const DEFAULT_FILES = (): Record<string, unknown>[] => [
    rawFile('src/services/adminSubscriptionService.ts', PATCH_SERVICE),
    rawFile('src/services/adminUserService.ts', PATCH_MAPPER),
    rawFile('package-lock.json', null, { additions: 400, deletions: 380 }),
];

export const rawCommit = (sha: string, message: string, author = 'mellowfish'): Record<string, unknown> => ({
    sha,
    commit: { message, author: { name: author, date: '2026-10-17T10:00:00Z' } },
    author: { login: author },
});

export const DEFAULT_COMMITS = (): Record<string, unknown>[] => [
    rawCommit(OLD_SHA, 'Add the admin subscription read endpoint\n\nFirst cut.'),
    rawCommit(HEAD_SHA, 'Address review: held-without-span case'),
];

export const rawReview = (id: number, author: string, state: string, body: string, commitId: string = HEAD_SHA): Record<string, unknown> => ({
    id,
    user: { login: author },
    state,
    body,
    commit_id: commitId,
    submitted_at: '2026-10-18T08:00:00Z',
});

export const rawInline = (id: number, author: string, path: string, line: number | null, body: string, over: Record<string, unknown> = {}): Record<string, unknown> => ({
    id,
    user: { login: author },
    path,
    line,
    original_line: line ?? 12,
    side: 'RIGHT',
    body,
    ...over,
});

/** What GitHub holds for one comment of a posted review: where it sits, and its text. */
export interface PostedCommentTruth {
    id: number;
    path: string;
    line: number | null;
    original_line: number | null;
    side: string;
    start_line?: number | null;
    start_side?: string | null;
    body: string;
}

/**
 * GitHub's REAL shapes for a posted review's comments, checked against the API on 2026-12-11 (all 23
 * comments of the owner's 5 real reviews). The per-review list (`…/reviews/{id}/comments`) carries NO
 * `line`, `original_line`, `side`, `start_line`, `start_side`, `original_start_line` or `subject_type`,
 * only the legacy diff `position`. The PR-wide list (`…/pulls/{n}/comments`) carries all of them,
 * under the same comment ids. The old fake echoed `line`/`side` on the per-review list, and that
 * hid a read-back that failed on every real review from v1.29.0 to v1.36.0. Keep these shapes REAL.
 */
export const rawReviewListComment = (truth: PostedCommentTruth, reviewId: number): Record<string, unknown> => ({
    id: truth.id,
    node_id: `PRRC_${truth.id}`,
    pull_request_review_id: reviewId,
    path: truth.path,
    position: truth.line === null ? null : 4,
    original_position: 4,
    commit_id: HEAD_SHA,
    original_commit_id: HEAD_SHA,
    diff_hunk: '@@ -1,4 +1,4 @@',
    user: { login: 'pagecow' },
    body: truth.body,
    html_url: `https://github.com/hope-media-group/hmg-users-service/pull/85#discussion_r${truth.id}`,
    author_association: 'OWNER',
});

export const rawPrListComment = (truth: PostedCommentTruth, reviewId: number): Record<string, unknown> => ({
    ...rawReviewListComment(truth, reviewId),
    line: truth.line,
    original_line: truth.original_line,
    side: truth.side,
    start_line: truth.start_line ?? null,
    original_start_line: truth.start_line ?? null,
    start_side: truth.start_side ?? null,
    subject_type: 'line',
});

export const rawIssueComment = (id: number, author: string, body: string): Record<string, unknown> => ({
    id,
    user: { login: author },
    body,
    created_at: '2026-10-18T07:00:00Z',
});

export const rawCheckRun = (id: number, name: string, status: string, conclusion: string | null, url = `https://github.com/o/r/actions/runs/${id}/job/${id + 1}`): Record<string, unknown> => ({
    id,
    name,
    status,
    conclusion,
    details_url: url,
    output: { title: null },
});

export const DEFAULT_CHECK_PAGES = (): Record<string, unknown>[] => [
    { total_count: 2, check_runs: [rawCheckRun(1, 'Install Dependencies', 'completed', 'success'), rawCheckRun(3, 'Run Tests', 'completed', 'success')] },
    { total_count: 1, check_runs: [rawCheckRun(5, 'Build Project', 'completed', 'success')] },
];

// ── a fake gh + git ──────────────────────────────────────────────────────────

export interface FakeCall {
    command: string;
    cwd: string | null | undefined;
    /** The endpoint of a `gh api` call (query string included); '' for anything else. */
    endpoint: string;
    method: string;
    /** The JSON body of a `--input` call, read from the fake temp store. */
    body: string | null;
}

export interface FakeRoute {
    /** `GET repos/o/r/pulls/85` — matched against `${method} ${endpoint without ?query}` unless `full`. */
    match: string | RegExp;
    reply: (call: FakeCall) => GhExecResult | Record<string, unknown> | unknown[] | string;
}

const ok = (stdout: string): GhExecResult => ({ stdout, stderr: '', exit_code: 0 });

/** What `gh` prints for an HTTP error: the JSON body on stdout, the summary on stderr. */
export const httpError = (status: number, message: string, extra: Record<string, unknown> = {}): GhExecResult => ({
    stdout: JSON.stringify({ message, ...extra }),
    stderr: `gh: ${message} (HTTP ${status})`,
    exit_code: 1,
});

export class FakeGitHub {
    readonly calls: FakeCall[] = [];
    readonly routes: FakeRoute[] = [];
    /** Temp files the handler wrote, by absolute path. */
    readonly temp = new Map<string, string>();
    /** Shell commands that are not `gh api` (git, rm, …), matched by substring. */
    readonly shell: Array<{ match: string | RegExp; reply: (call: FakeCall) => GhExecResult }> = [];
    ghInstalled = true;

    constructor(readonly platform: PrPlatform = 'macos') {}

    on(match: string | RegExp, reply: FakeRoute['reply']): this {
        // Newest first, so a test can override a default route.
        this.routes.unshift({ match, reply });
        return this;
    }

    onShell(match: string | RegExp, reply: (call: FakeCall) => GhExecResult): this {
        this.shell.unshift({ match, reply });
        return this;
    }

    callsTo(match: string | RegExp): FakeCall[] {
        return this.calls.filter((call) => (typeof match === 'string' ? `${call.method} ${call.endpoint.split('?')[0]}` === match || call.command.includes(match) : match.test(`${call.method} ${call.endpoint}`) || match.test(call.command)));
    }

    /** The default PR: everything a happy-path `pr_open` reads. */
    withDefaultPr(over: { pull?: Record<string, unknown>; files?: Record<string, unknown>[]; commits?: Record<string, unknown>[]; reviews?: Record<string, unknown>[]; inline?: Record<string, unknown>[]; issue?: Record<string, unknown>[]; checks?: Record<string, unknown>[]; viewer?: string } = {}): this {
        const base = 'repos/hope-media-group/hmg-users-service';
        this.on(`GET ${base}/pulls/85`, () => rawPull(over.pull));
        this.on(`GET ${base}/pulls/85/files`, () => over.files ?? DEFAULT_FILES());
        this.on(`GET ${base}/pulls/85/commits`, () => over.commits ?? DEFAULT_COMMITS());
        this.on(`GET ${base}/pulls/85/reviews`, () => over.reviews ?? []);
        this.on(`GET ${base}/pulls/85/comments`, () => over.inline ?? []);
        this.on(`GET ${base}/issues/85/comments`, () => over.issue ?? []);
        this.on(new RegExp(`^GET ${base}/commits/[0-9a-f]{40}/check-runs`), () => over.checks ?? DEFAULT_CHECK_PAGES());
        this.on(new RegExp(`^GET ${base}/commits/[0-9a-f]{40}/status`), () => ({ state: 'success', statuses: [] }));
        this.on('GET user', () => ({ login: over.viewer ?? 'pagecow' }));
        this.on('POST graphql', () => ({ data: { repository: { pullRequest: { reviewThreads: { nodes: [] } } } } }));
        return this;
    }

    /** The `exec` the handlers are injected with. */
    exec = async (command: string, cwd?: string | null): Promise<GhExecResult> => {
        const call = this.parse(command, cwd);
        this.calls.push(call);
        if (/\bgh --version\b/.test(command)) {
            return this.ghInstalled ? ok('gh version 2.60.0') : { stdout: '', stderr: 'sh: gh: command not found', exit_code: 127 };
        }
        if (!this.ghInstalled && /(^|; )gh /.test(command)) return { stdout: '', stderr: 'sh: gh: command not found', exit_code: 127 };
        if (call.endpoint) {
            const key = `${call.method} ${call.endpoint.split('?')[0]}`;
            const full = `${call.method} ${call.endpoint}`;
            for (const route of this.routes) {
                const hit = typeof route.match === 'string' ? route.match === key || route.match === full : route.match.test(full) || route.match.test(key);
                if (!hit) continue;
                return this.shape(route.reply(call));
            }
            return httpError(404, 'Not Found');
        }
        for (const entry of this.shell) {
            const hit = typeof entry.match === 'string' ? command.includes(entry.match) : entry.match.test(command);
            if (hit) return entry.reply(call);
        }
        return { stdout: '', stderr: `fake shell: no route for: ${command}`, exit_code: 1 };
    };

    private shape(reply: ReturnType<FakeRoute['reply']>): GhExecResult {
        if (typeof reply === 'string') return ok(reply);
        if (reply && typeof reply === 'object' && 'exit_code' in reply && 'stdout' in reply) return reply as GhExecResult;
        return ok(JSON.stringify(reply));
    }

    private parse(command: string, cwd?: string | null): FakeCall {
        const tokens = this.tokenize(command);
        const apiAt = tokens.findIndex((token, index) => token === 'api' && tokens[index - 1] === 'gh');
        if (apiAt < 0) return { command, cwd, endpoint: '', method: '', body: null };
        let method = 'GET';
        let input: string | null = null;
        let endpoint = '';
        for (let i = apiAt + 1; i < tokens.length; i += 1) {
            const token = tokens[i];
            if (token === '--method') method = tokens[(i += 1)];
            else if (token === '--input') input = tokens[(i += 1)];
            else if (['-H', '--hostname', '-f', '-F'].includes(token)) {
                if (token === '-f' && tokens[i + 1]?.startsWith('query=')) method = method === 'GET' ? 'POST' : method;
                i += 1;
            } else if (token === '--paginate') continue;
            else endpoint = token;
        }
        return { command, cwd, endpoint, method, body: input ? (this.temp.get(input) ?? null) : null };
    }

    /** Split a command the way the shell would, honouring '…' and "…" quoting. */
    private tokenize(command: string): string[] {
        const out: string[] = [];
        let current = '';
        let quote: '"' | "'" | null = null;
        let started = false;
        for (let i = 0; i < command.length; i += 1) {
            const c = command[i];
            if (quote) {
                if (c === quote) {
                    if (quote === '"' && command[i + 1] === '"') {
                        current += '"';
                        i += 1;
                    } else quote = null;
                } else current += c;
                continue;
            }
            if (c === '\\' && i + 1 < command.length) {
                // POSIX: a backslash outside quotes escapes the next character — the
                // `'it'\''s'` idiom quoteArg uses for an apostrophe.
                current += command[i + 1];
                started = true;
                i += 1;
                continue;
            }
            if (c === '"' || c === "'") {
                quote = c;
                started = true;
            } else if (/\s/.test(c)) {
                if (started || current) out.push(current);
                current = '';
                started = false;
            } else if (c === ';') {
                if (started || current) out.push(current);
                current = '';
                started = false;
            } else current += c;
        }
        if (started || current) out.push(current);
        return out;
    }
}
