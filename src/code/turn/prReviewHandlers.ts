// The eight pr_* tools: PR Review mode's whole GitHub surface.
//
// 🔴 THE INVARIANT THIS FILE EXISTS TO KEEP: nothing reaches the pull request
// except through `pr_post_review`, and `pr_post_review` cannot run without the
// user clicking an approval card that shows the EXACT review — verdict, body,
// every comment and the line it sits on. The shell is policed to match
// (lib/prReviewPolicy.ts, applied in shellHandler.approveCommand) and the MCP
// connector family is withheld in this mode, so this is the only door.
//
// What it does about the failures that made the previous reviews embarrassing:
//   • "CI is green at dac6638…" / a summary of its own comments — the lint gate
//     (lib/prReviewLint.ts) REFUSES such text at stage time and again at post time;
//   • a comment hung on the wrong line — every anchor is verified against the real
//     diff, and the model's `quote` must appear on the line it names;
//   • repeating a teammate — `pr_open` hands over everything already said, and the
//     gate rejects a draft that restates it;
//   • reviewing a moved target — the review is pinned to the head SHA the model
//     read, and a head that moved since is refused rather than posted onto;
//   • "I posted it" when it did not land — the result is read back from GitHub and
//     any mismatch is handed to the model to report.
//
// Contract (turn/toolContext.ts): push EXACTLY ONE tool result per call, return
// 'endTurn' only for a Stop, never throw. Impure dependencies (the shell, temp
// files, worktrees, the clock) arrive on `ctx.prReview` so prReviewHandlers.test.ts
// can drive every path against a fake GitHub.

import { resolveRecentProject } from '../../lib/codeTools';
import { baseName, pathKey, samePath, toWindowsSep } from '../../lib/paths';
import { isPrReviewMode } from '../codeEngineTypes';
import { ownsPrReview, prReviewRounds } from '../prReviewBatch';
import { resolveProjectRoot } from '../codeTurnHelpers';
import {
    classifyGhFailure,
    commitPath,
    contentsPath,
    ghApiCommand,
    ghRunLogCommand,
    ghVersionCommand,
    isCommandNotFound,
    ghMissingMessage,
    issuePath,
    parseJsonArray,
    parseJsonObject,
    parseJsonStream,
    pullPath,
    quoteArg,
    safeRepoPath,
    PER_PAGE,
    type GhExecResult,
    type GhFailure,
    type PrPlatform,
} from '../../lib/prReviewGh';
import {
    REVIEW_THREADS_QUERY,
    SEVERITY_LABEL,
    VERDICT_LABEL,
    approvalOptions,
    buildFileEntries,
    buildReviewPayload,
    buildVisible,
    findFile,
    formatDossier,
    formatFileDiff,
    formatFileList,
    formatSheet,
    normalizeAnnotations,
    normalizeCheckRuns,
    normalizeCommits,
    normalizeFiles,
    normalizeInlineComments,
    normalizeIssueComments,
    normalizePull,
    normalizeReviews,
    normalizeStatuses,
    normalizeThreads,
    normalizeViewer,
    parseActionsUrl,
    shortSha,
    summarizeChecks,
    dedupeChecks,
    bucketOf,
    toCardComments,
    toPayloadComments,
    stripCommentMarker,
    verifyPostedReview,
    warningsOf,
    withAnchorsFrom,
    type PrCheck,
    type PrReviewCardData,
    type PrReviewSession,
    type ReviewVerdict,
    type StagedComment,
} from '../../lib/prReviewData';
import { verifyAnchor } from '../../lib/prReviewDiff';
import {
    blockingOf,
    formatIssues,
    hasBlocking,
    lintInlineComment,
    lintReviewBody,
    lintReviewSet,
    type LintIssue,
    type ReviewLintContext,
} from '../../lib/prReviewLint';
import {
    PR_CHECKOUT_NAME,
    PR_CHECKS_NAME,
    PR_DIFF_NAME,
    PR_OPEN_NAME,
    PR_POST_REVIEW_NAME,
    PR_READ_FILE_NAME,
    PR_RECORD_FINDINGS_NAME,
    PR_STAGE_COMMENT_NAME,
    PR_UNSTAGE_COMMENT_NAME,
    readPrChecksArgs,
    readPrCheckoutArgs,
    readPrDiffArgs,
    readPrOpenArgs,
    readPrPostArgs,
    readPrReadFileArgs,
    readPrRecordFindingsArgs,
    readPrStageArgs,
    readPrUnstageArgs,
} from '../../lib/prReviewTools';
import { parsePrRef, parseRemoteList, prLabel, repoSlug, sameRepo, type PrRef, type PrRepo } from '../../lib/prReviewRef';
import type { ToolOutcome, TurnToolContext } from './toolContext';

/** What a worktree listing reports about one worktree. */
export interface ReviewWorktree {
    path: string;
    branch: string | null;
    isMain: boolean;
}

/** The impure half, injected: production wires desktop.ts, tests wire a fake. */
export interface PrReviewPorts {
    platform: PrPlatform;
    /** `exec_command`: stdout and stderr kept apart (gh prints JSON on one, errors on the other). */
    exec(command: string, cwd?: string | null, timeoutMs?: number | null): Promise<GhExecResult>;
    /** Write a short-lived file under the app data dir; resolves to its absolute path. */
    writeTemp(name: string, content: string): Promise<string>;
    removeTemp(absPath: string): Promise<void>;
    listWorktrees(root: string): Promise<ReviewWorktree[]>;
    addWorktree(opts: { root: string; branch: string; startPoint: string; folder: string }): Promise<{ path: string }>;
    /**
     * Record that the review checkout at `absPath` was just used at `sha` — the lease the
     * worktree janitor reads to tell a checkout still in use from a stale one. Must never
     * throw (a lost lease only makes cleanup less eager).
     */
    noteCheckout(absPath: string, sha: string): void;
    now(): number;
}

export interface PrReviewToolContext extends TurnToolContext {
    prReview: PrReviewPorts;
    /** Per-chat sessions, held by the engine for the life of the app. */
    prSessions(): Map<string, PrReviewSession>;
    /** Folders the user has opened (the Root's siblings) — where a clone may live. */
    recentProjects(): readonly string[];
}

// ── plumbing ─────────────────────────────────────────────────────────────────
const READ_TIMEOUT_MS = 60_000;
const PAGED_TIMEOUT_MS = 120_000;
const FETCH_TIMEOUT_MS = 180_000;
const POST_TIMEOUT_MS = 60_000;
const MAX_STAGED = 20;
const MAX_READ_CHARS = 60_000;
const MAX_LOG_CHARS = 12_000;

class GhError extends Error {
    constructor(readonly failure: GhFailure) {
        super(failure.message);
    }
}

const SHA_RE = /^[0-9a-f]{40}$/;

/** Run one `gh api` and return stdout, or throw a classified GhError. */
const gh = async (
    ctx: PrReviewToolContext,
    ref: PrRef,
    endpoint: string,
    options: { method?: 'GET' | 'POST'; paginate?: boolean; headers?: string[]; inputFile?: string; fields?: Record<string, string>; typedFields?: Record<string, string | number> } = {},
    timeoutMs = READ_TIMEOUT_MS,
): Promise<string> => {
    const { platform } = ctx.prReview;
    const command = ghApiCommand(endpoint, { host: ref.host, paginate: options.paginate, ...options }, platform);
    const result = await ctx.prReview.exec(command, ctx.projectRoot, options.paginate ? Math.max(timeoutMs, PAGED_TIMEOUT_MS) : timeoutMs);
    if (result.exit_code !== 0 || result.timed_out) throw new GhError(classifyGhFailure(result, platform));
    return result.stdout;
};

const errorText = (err: unknown): string => {
    if (err instanceof GhError) return err.failure.message;
    return err instanceof Error ? err.message : String(err);
};

const currentSession = (ctx: PrReviewToolContext): PrReviewSession | null => ctx.prSessions().get(ctx.conversationId) ?? null;

/**
 * A review that is still going is a checkout in use. The lease is refreshed on EVERY pr_* call, not just at pr_checkout:
 * a review can run for days while the model reads the diff and stages comments, and the folder's own mtime never moves
 * (only a top-level add/remove touches it), so a lease stamped once at checkout would let the worktree janitor retire
 * the checkout out from under a live review.
 */
const touchCheckoutLease = (ctx: PrReviewToolContext): void => {
    const checkout = currentSession(ctx)?.checkout;
    if (!checkout) return;
    try {
        ctx.prReview.noteCheckout(`${checkout.projectRoot.replace(/[\\/]+$/, '')}/${checkout.relPath}`, checkout.sha);
    } catch {
        // a lost lease only makes cleanup less eager; never fail a tool call over it.
    }
};

/** Every tool but pr_open needs a loaded PR; say so once, in one place. */
const requireSession = (ctx: PrReviewToolContext): PrReviewSession | null => {
    const session = currentSession(ctx);
    if (!session) ctx.toolResult('No pull request is loaded in this chat yet — call pr_open with the PR link first.');
    return session;
};

const lintContext = (session: PrReviewSession): ReviewLintContext => ({
    prNumber: session.ref.number,
    headSha: session.meta.headSha,
    filePaths: session.files.map((file) => file.path),
    visible: session.visible,
    // The inline comments staged so far: a review body that repeats one of them is refused
    // (constitution: say every point once, and never again in the body).
    staged: session.staged.map((s) => ({ id: s.id, path: s.path, line: s.line, text: s.text, severity: s.severity })),
});

const clipText = (text: string, max: number): string => (text.length > max ? `${text.slice(0, max)}\n… [truncated — ${text.length} characters]` : text);

const stripAnsi = (text: string): string => text.replace(/\u001b\[[0-9;]*[A-Za-z]/g, '');

// ── pr_open ──────────────────────────────────────────────────────────────────

/** The repo of the open project's remotes — what a bare PR number means. */
const projectRepo = async (ctx: PrReviewToolContext): Promise<PrRepo | null> => {
    if (!ctx.projectRoot) return null;
    const result = await ctx.prReview.exec(`git remote -v`, ctx.projectRoot, READ_TIMEOUT_MS).catch(() => null);
    if (!result || result.exit_code !== 0) return null;
    const remotes = parseRemoteList(result.stdout).filter((remote) => remote.repo);
    const pick = remotes.find((r) => r.name === 'upstream') ?? remotes.find((r) => r.name === 'origin') ?? remotes[0];
    return pick?.repo ?? null;
};

interface LoadedPr {
    session: PrReviewSession;
    notes: string[];
}

const loadPr = async (ctx: PrReviewToolContext, ref: PrRef, previous: PrReviewSession | null): Promise<LoadedPr> => {
    const notes: string[] = [];
    ctx.progress('reading the pull request…');
    const [pullText, filesText, commitsText] = await Promise.all([
        gh(ctx, ref, pullPath(ref)),
        gh(ctx, ref, pullPath(ref, `/files${PER_PAGE}`), { paginate: true }),
        gh(ctx, ref, pullPath(ref, `/commits${PER_PAGE}`), { paginate: true }),
    ]);
    const meta = normalizePull(parseJsonObject(pullText));
    const files = normalizeFiles(parseJsonArray(filesText));
    const commits = normalizeCommits(parseJsonArray(commitsText));

    // Everything below is context, not the PR itself: a failure degrades the
    // dossier and says so, rather than blocking the whole review.
    ctx.progress('reading existing reviews and checks…');
    const soft = async <T,>(label: string, work: () => Promise<T>, fallback: T): Promise<T> => {
        try {
            return await work();
        } catch (err) {
            notes.push(`⚠ Could not read ${label} (${errorText(err)}) — ${label === 'existing reviews and comments' ? 'you cannot check for duplicates' : 'carry on without it'}.`);
            return fallback;
        }
    };
    const [reviewsText, inlineText, issueText, viewerText] = await Promise.all([
        soft('existing reviews and comments', () => gh(ctx, ref, pullPath(ref, `/reviews${PER_PAGE}`), { paginate: true }), '[]'),
        soft('existing reviews and comments', () => gh(ctx, ref, pullPath(ref, `/comments${PER_PAGE}`), { paginate: true }), '[]'),
        soft('existing reviews and comments', () => gh(ctx, ref, issuePath(ref, `/comments${PER_PAGE}`), { paginate: true }), '[]'),
        soft('the signed-in GitHub user', () => gh(ctx, ref, 'user'), '{}'),
    ]);
    const [checkRunsText, statusText, threadsText] = await Promise.all([
        soft('the CI check runs', () => gh(ctx, ref, commitPath(ref, meta.headSha, `/check-runs${PER_PAGE}`), { paginate: true }), ''),
        soft('the commit statuses', () => gh(ctx, ref, commitPath(ref, meta.headSha, '/status')), '{}'),
        soft(
            'the review-thread state',
            () =>
                gh(ctx, ref, 'graphql', {
                    method: 'POST',
                    fields: { query: REVIEW_THREADS_QUERY, o: ref.owner, r: ref.repo },
                    typedFields: { n: ref.number },
                }),
            '',
        ),
    ]);

    const reviews = normalizeReviews(parseJsonArray(reviewsText));
    const inline = normalizeInlineComments(parseJsonArray(inlineText));
    const issueComments = normalizeIssueComments(parseJsonArray(issueText));
    if (threadsText) {
        try {
            const threads = normalizeThreads(parseJsonObject(threadsText));
            for (const comment of inline) {
                const state = threads.get(comment.id);
                if (state) {
                    comment.resolved = state.resolved;
                    comment.outdated = comment.outdated || state.outdated;
                }
            }
        } catch {
            // thread state is a nicety
        }
    }
    const checks: PrCheck[] = [];
    try {
        if (checkRunsText) checks.push(...normalizeCheckRuns(parseJsonStream(checkRunsText)));
        if (statusText) checks.push(...normalizeStatuses(parseJsonObject(statusText)));
    } catch {
        notes.push('⚠ The CI results came back in a shape I could not read — do not say anything about CI.');
    }

    const session: PrReviewSession = {
        ref,
        meta,
        viewer: normalizeViewer(parseJsonObject(viewerText) ?? {}),
        commits,
        files: buildFileEntries(files),
        reviews,
        inline,
        issueComments,
        checks,
        visible: buildVisible({ meta, commits, reviews, inline, issueComments }),
        staged: [],
        posted: [],
        checkout: null,
        openedAt: ctx.prReview.now(),
        nextStageId: 1,
    };

    // Re-opening the SAME PR (the author pushed) keeps the work: staged comments
    // are re-verified against the new diff, and only the ones that still anchor
    // survive. A different PR starts clean — and says what it dropped.
    if (previous) {
        const same = previous.ref.host === ref.host && sameRepo(previous.ref, ref) && previous.ref.number === ref.number;
        if (same) {
            session.nextStageId = previous.nextStageId;
            session.posted = previous.posted;
            if (previous.checkout && previous.checkout.sha === meta.headSha) session.checkout = previous.checkout;
            const dropped: string[] = [];
            const squash = (text: string): string => text.replace(/\s+/g, ' ').trim();
            for (const staged of previous.staged) {
                const file = findFile(session, staged.path);
                const verdict = file?.parsed
                    ? verifyAnchor(file.parsed, { side: staged.side, line: staged.line, startLine: staged.startLine, quote: staged.quote })
                    : null;
                // The quote still matching is not enough: after a push the same line number can hold
                // DIFFERENT code that happens to contain the quote (`this.repo.find(…)` became
                // `this.audit.find(…)`), and the comment would sit on a line it is no longer about —
                // with the card showing the new text and the model told nothing.
                if (verdict && verdict.ok && squash(verdict.lineText) === squash(staged.anchorText)) {
                    session.staged.push({ ...staged, anchorText: verdict.lineText, anchorKind: verdict.kind });
                } else {
                    dropped.push(`${staged.id} (${staged.path}:${staged.line}${verdict && verdict.ok ? ', the line changed' : ''})`);
                }
            }
            if (previous.meta.headSha !== meta.headSha) {
                notes.push(
                    `The PR moved from ${shortSha(previous.meta.headSha)} to ${shortSha(meta.headSha)} since you last opened it. ` +
                        `Staged comments re-checked against the new diff: ${session.staged.length} kept${dropped.length ? `, ${dropped.length} dropped because their line no longer exists or no longer reads the same (${dropped.join(', ')}) — re-stage any that still apply` : ''}.`,
                );
            }
        } else if (previous.staged.length) {
            notes.push(`Opened a different PR; the ${previous.staged.length} comment(s) staged on ${prLabel(previous.ref)} were discarded.`);
        }
    }
    return { session, notes };
};

async function handlePrOpen(ctx: PrReviewToolContext): Promise<ToolOutcome> {
    const args = readPrOpenArgs(ctx.args);
    if (!args.ok) {
        ctx.toolResult(`Error: ${args.error}`);
        return 'next';
    }
    const needsRepo = /^#?\d+$/.test(args.value.pr.trim());
    const parsed = parsePrRef(args.value.pr, needsRepo ? await projectRepo(ctx) : null);
    if (!parsed.ok) {
        ctx.toolResult(`Error: ${parsed.error}`);
        return 'next';
    }
    const { ref } = parsed;
    // Is gh even here? A missing binary is a different fix from a missing login.
    try {
        const probe = await ctx.prReview.exec(ghVersionCommand(ctx.prReview.platform), ctx.projectRoot, READ_TIMEOUT_MS);
        if (probe.exit_code !== 0 && isCommandNotFound(probe)) {
            ctx.toolResult(`Error: ${ghMissingMessage(ctx.prReview.platform)}`);
            return 'next';
        }
    } catch (err) {
        ctx.toolResult(`Error: could not run the GitHub CLI: ${errorText(err)}`);
        return 'next';
    }
    try {
        const { session, notes } = await ctx.withRunningTool(PR_OPEN_NAME, prLabel(ref), () => loadPr(ctx, ref, currentSession(ctx)));
        ctx.prSessions().set(ctx.conversationId, session);
        ctx.gear(PR_OPEN_NAME, `${prLabel(ref)} · ${session.files.length} file${session.files.length === 1 ? '' : 's'}`);
        const sections = [formatDossier(session), ...(notes.length ? ['', ...notes] : [])];
        ctx.toolResult(clipText(sections.join('\n'), 24_000));
    } catch (err) {
        ctx.gear(PR_OPEN_NAME, 'failed');
        ctx.toolResult(`Error: ${errorText(err)}`);
    }
    return 'next';
}

// ── pr_diff ──────────────────────────────────────────────────────────────────

function handlePrDiff(ctx: PrReviewToolContext): ToolOutcome {
    const session = requireSession(ctx);
    if (!session) return 'next';
    const args = readPrDiffArgs(ctx.args);
    if (!args.ok) {
        ctx.toolResult(`Error: ${args.error}`);
        return 'next';
    }
    const { path, start_line, end_line } = args.value;
    if (!path) {
        ctx.toolResult(formatFileList(session));
        return 'next';
    }
    const file = findFile(session, path);
    if (!file) {
        const wanted = baseName(path).toLowerCase();
        const near = session.files.filter((f) => baseName(f.path).toLowerCase() === wanted || f.path.toLowerCase().includes(wanted)).slice(0, 6);
        ctx.toolResult(
            `Error: "${path}" is not a file this PR changes.${near.length ? ` Did you mean: ${near.map((f) => f.path).join(', ')}?` : ' Call pr_diff with no path to list the changed files.'}`,
        );
        return 'next';
    }
    ctx.gear(PR_DIFF_NAME, file.path);
    ctx.toolResult(clipText(formatFileDiff(file, { startLine: start_line, endLine: end_line }), 40_000));
    return 'next';
}

// ── pr_read_file ─────────────────────────────────────────────────────────────

async function handlePrReadFile(ctx: PrReviewToolContext): Promise<ToolOutcome> {
    const session = requireSession(ctx);
    if (!session) return 'next';
    const args = readPrReadFileArgs(ctx.args);
    if (!args.ok) {
        ctx.toolResult(`Error: ${args.error}`);
        return 'next';
    }
    const safe = safeRepoPath(args.value.path, ctx.prReview.platform);
    if (!safe.ok) {
        ctx.toolResult(`Error: ${safe.error}`);
        return 'next';
    }
    const sha = args.value.ref === 'base' ? session.meta.baseSha : session.meta.headSha;
    if (!SHA_RE.test(sha)) {
        ctx.toolResult('Error: GitHub did not report a usable commit for that side of the PR.');
        return 'next';
    }
    const fetchFrom = async (ref: PrRef): Promise<string> =>
        gh(ctx, ref, contentsPath(ref, safe.path, sha), { headers: ['Accept: application/vnd.github.raw+json'] });
    try {
        const text = await ctx.withRunningTool(PR_READ_FILE_NAME, `${args.value.ref} ${safe.path}`, async () => {
            try {
                return await fetchFrom(session.ref);
            } catch (err) {
                // A fork PR's head commit can be absent from the base repo's contents API.
                if (err instanceof GhError && err.failure.kind === 'not_found' && session.meta.isFork && session.meta.headRepo && args.value.ref === 'head') {
                    const [owner, repo] = session.meta.headRepo.split('/');
                    if (owner && repo) return fetchFrom({ ...session.ref, owner, repo });
                }
                throw err;
            }
        });
        if (text.includes('\u0000')) {
            ctx.toolResult(`${safe.path} is a binary file at ${shortSha(sha)}; there is nothing to read.`);
            return 'next';
        }
        const all = text.replace(/\r\n/g, '\n').split('\n');
        if (all.length > 1 && all[all.length - 1] === '') all.pop();
        const start = args.value.start_line ?? 1;
        const end = Math.min(args.value.end_line ?? all.length, all.length);
        if (start > all.length) {
            ctx.toolResult(`Error: start_line ${start} is beyond the end of ${safe.path} (${all.length} lines).`);
            return 'next';
        }
        const body = all
            .slice(start - 1, end)
            .map((line, index) => `L${start + index}: ${line}`)
            .join('\n');
        const header = `${safe.path} @ ${args.value.ref} ${shortSha(sha)} (${all.length} lines${start > 1 || end < all.length ? `, showing ${start}–${end}` : ''})`;
        ctx.gear(PR_READ_FILE_NAME, `${args.value.ref} ${safe.path}`);
        ctx.toolResult(`${header}\n${clipText(body, MAX_READ_CHARS)}`);
    } catch (err) {
        const file = findFile(session, safe.path);
        const hint =
            err instanceof GhError && err.failure.kind === 'not_found'
                ? file?.status === 'added' && args.value.ref === 'base'
                    ? ' This file is new in the PR, so it does not exist at the base commit.'
                    : file?.status === 'removed' && args.value.ref === 'head'
                      ? ' This file is deleted by the PR — read it with ref "base".'
                      : ' Check the path against pr_diff\'s file list.'
                : '';
        ctx.toolResult(`Error: ${errorText(err)}${hint}`);
    }
    return 'next';
}

// ── pr_checks ────────────────────────────────────────────────────────────────

const checkLine = (check: PrCheck): string => {
    const bucket = bucketOf(check);
    const mark = bucket === 'passed' ? '✓' : bucket === 'failed' ? '✗' : bucket === 'pending' ? '…' : '–';
    return `  ${mark} ${check.name} — ${check.conclusion ?? check.status}${check.url ? ` ${check.url}` : ''}`;
};

/** gh run logs are `job<TAB>step<TAB>timestamp message`; keep the message. */
const cleanLogLine = (line: string): string => stripAnsi(line).replace(/^[^\t]*\t[^\t]*\t/, '').replace(/^\d{4}-\d{2}-\d{2}T[\d:.]+Z\s?/, '');

async function handlePrChecks(ctx: PrReviewToolContext): Promise<ToolOutcome> {
    const session = requireSession(ctx);
    if (!session) return 'next';
    const args = readPrChecksArgs(ctx.args);
    if (!args.ok) {
        ctx.toolResult(`Error: ${args.error}`);
        return 'next';
    }
    const checks = dedupeChecks(session.checks);
    const summary = summarizeChecks(session.checks);
    if (!args.value.name) {
        ctx.gear(PR_CHECKS_NAME, `${summary.passed} passed · ${summary.failed} failed · ${summary.pending} pending`);
        ctx.toolResult(
            checks.length === 0
                ? `No checks are reported for ${shortSha(session.meta.headSha)}. Do not say anything about CI.`
                : [`CI at ${shortSha(session.meta.headSha)} — ${summary.passed} passed · ${summary.failed} failed · ${summary.pending} pending${summary.skipped ? ` · ${summary.skipped} skipped` : ''}`, ...checks.map(checkLine)].join('\n'),
        );
        return 'next';
    }
    const needle = args.value.name.toLowerCase();
    const matches = checks.filter((check) => check.name.toLowerCase().includes(needle)).slice(0, 3);
    if (matches.length === 0) {
        ctx.toolResult(`No check name contains "${args.value.name}". Checks: ${checks.map((c) => c.name).join(', ') || '(none)'}.`);
        return 'next';
    }
    const lines = Math.min(args.value.log_lines ?? 80, 200);
    try {
        const sections = await ctx.withRunningTool(PR_CHECKS_NAME, args.value.name, async () => {
            const out: string[] = [];
            for (const check of matches) {
                out.push(`${checkLine(check).trim()}`);
                if (check.id !== null) {
                    try {
                        const text = await gh(ctx, session.ref, `repos/${session.ref.owner}/${session.ref.repo}/check-runs/${check.id}/annotations${PER_PAGE}`, { paginate: true });
                        const annotations = normalizeAnnotations(parseJsonArray(text)).slice(0, 25);
                        if (annotations.length) {
                            out.push('  annotations:');
                            for (const a of annotations) out.push(`    ${a.path}:${a.startLine} [${a.level}] ${a.title ? `${a.title}: ` : ''}${a.message.replace(/\s+/g, ' ').slice(0, 240)}`);
                        } else out.push('  (no annotations)');
                    } catch (err) {
                        out.push(`  (could not read annotations: ${errorText(err)})`);
                    }
                }
                const actions = parseActionsUrl(check.url);
                if (actions && bucketOf(check) === 'failed') {
                    const command = ghRunLogCommand(session.ref, actions.runId, actions.jobId, ctx.prReview.platform);
                    const result = await ctx.prReview.exec(command, ctx.projectRoot, FETCH_TIMEOUT_MS).catch(() => null);
                    if (result && result.exit_code === 0 && result.stdout.trim()) {
                        const tail = result.stdout.split(/\r?\n/).map(cleanLogLine).filter((line) => line.trim()).slice(-lines).join('\n');
                        out.push(`  failed-step log (last ${lines} lines):`, clipText(tail, MAX_LOG_CHARS).replace(/^/gm, '    '));
                    } else out.push('  (the failed-step log is not available from here)');
                }
            }
            return out;
        });
        ctx.gear(PR_CHECKS_NAME, args.value.name);
        ctx.toolResult(sections.join('\n'));
    } catch (err) {
        ctx.toolResult(`Error: ${errorText(err)}`);
    }
    return 'next';
}

// ── pr_checkout ──────────────────────────────────────────────────────────────

const REMOTE_NAME_RE = /^[A-Za-z0-9._-]+$/;

/** First occurrence of each location, order kept — compared by `pathKey` so `C:\\p` and `c:/p` are one. */
const uniqueByPath = (paths: readonly string[]): string[] => {
    const seen = new Set<string>();
    return paths.filter((p) => {
        const key = pathKey(p);
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
    });
};

async function handlePrCheckout(ctx: PrReviewToolContext): Promise<ToolOutcome> {
    const session = requireSession(ctx);
    if (!session) return 'next';
    const args = readPrCheckoutArgs(ctx.args);
    if (!args.ok) {
        ctx.toolResult(`Error: ${args.error}`);
        return 'next';
    }
    const { ref, meta } = session;
    // Parallel reviewers may run tests concurrently. Their checkouts must be
    // distinct; the legacy single-review path stays stable for existing chats.
    const checkoutScope = ctx.conversation()?.prReviewParentId
        ? `-${ctx.conversationId.toLowerCase().replace(/[^a-z0-9-]/g, '').replace(/^-+|-+$/g, '') || 'lane'}`
        : '';
    const checkoutName = `pr-${ref.number}-review${checkoutScope}`;
    // 🔴 Every candidate is the project's MAIN checkout, never a worktree folder. A chat that
    // lives in a worktree (`<project>/.chatoss/worktrees/<name>`) reports THAT as its project
    // root, and `git worktree add` builds `<root>/.chatoss/worktrees/pr-<n>-review` from whatever
    // root it is given — so reviewing from a worktree chat nested the checkout inside the chat's
    // worktree (a worktree of a worktree that dies, un-cleanable, when the chat's worktree is
    // merged). resolveProjectRoot walks such a path back to the checkout that owns it, and is the
    // identity for an ordinary root. Two spellings of one project collapse to one candidate.
    const known = uniqueByPath([...(ctx.projectRoot ? [ctx.projectRoot] : []), ...ctx.recentProjects()].map((p) => resolveProjectRoot(p) ?? p));
    let candidates = known.slice(0, 15);
    if (args.value.project) {
        const resolved = resolveRecentProject(args.value.project, known);
        if (!resolved.ok) {
            ctx.toolResult(resolved.error);
            return 'next';
        }
        candidates = [resolved.value];
    }
    if (candidates.length === 0) {
        ctx.toolResult('Error: no project folder is open, so there is nowhere to put a checkout. Open the repo\'s folder, or review with pr_diff and pr_read_file (they need no checkout).');
        return 'next';
    }
    try {
        const out = await ctx.withRunningTool(PR_CHECKOUT_NAME, prLabel(ref), async () => {
            // 1. Which of the user's folders is a clone of THIS repo (and under which remote)?
            let clone: { root: string; remote: string } | null = null;
            for (const root of candidates) {
                const result = await ctx.prReview.exec('git remote -v', root, READ_TIMEOUT_MS).catch(() => null);
                if (!result || result.exit_code !== 0) continue;
                const hit = parseRemoteList(result.stdout).find((remote) => remote.repo && sameRepo(remote.repo, ref) && REMOTE_NAME_RE.test(remote.name));
                if (hit) {
                    clone = { root, remote: hit.name };
                    break;
                }
            }
            if (!clone) {
                return {
                    ok: false as const,
                    error: `None of the user's open folders is a clone of ${repoSlug(ref)} (checked: ${candidates.map((c) => baseName(c)).join(', ')}). Review with pr_diff and pr_read_file — they need no checkout and read any file at the head commit — or ask the user to open the repo's folder. Do NOT download or clone the repository yourself.`,
                };
            }
            // 2. Fetch the PR's ref into a private ref (never a branch, never FETCH_HEAD,
            //    which a concurrent fetch could overwrite).
            ctx.progress('fetching the PR head…');
            const fetchRef = `refs/chatoss/pr/${ref.number}`;
            const fetched = await ctx.prReview.exec(`git fetch ${clone.remote} +pull/${ref.number}/head:${fetchRef}`, clone.root, FETCH_TIMEOUT_MS);
            if (fetched.exit_code !== 0 || fetched.timed_out) {
                const failure = classifyGhFailure(fetched, ctx.prReview.platform, 'git');
                return { ok: false as const, error: `Could not fetch the PR head from ${clone.remote}: ${(fetched.stderr || fetched.stdout).trim().split('\n').slice(-2).join(' ') || failure.message}` };
            }
            const parsed = await ctx.prReview.exec(`git rev-parse --verify ${fetchRef}`, clone.root, READ_TIMEOUT_MS);
            const sha = parsed.stdout.trim().toLowerCase();
            if (parsed.exit_code !== 0 || !SHA_RE.test(sha)) return { ok: false as const, error: 'The fetch succeeded but the PR head could not be resolved locally.' };
            if (sha !== meta.headSha) {
                return { ok: false as const, error: `The PR head is now ${shortSha(sha)} but you opened ${shortSha(meta.headSha)} — the author pushed. Call pr_open again, then pr_checkout.` };
            }
            // 3. The worktree: reuse ours if it exists, else create it detached at the head.
            const relPath = `.chatoss/worktrees/${checkoutName}`;
            const existing = (await ctx.prReview.listWorktrees(clone.root).catch(() => [])).find((w) => pathKey(w.path).endsWith(`/${relPath}`) || pathKey(w.path).endsWith(relPath));
            let absPath = existing?.path ?? '';
            if (!existing) {
                ctx.progress('creating the review checkout…');
                const added = await ctx.prReview.addWorktree({ root: clone.root, branch: checkoutName, startPoint: sha, folder: checkoutName });
                absPath = added.path;
            }
            const head = await ctx.prReview.exec('git rev-parse HEAD', absPath, READ_TIMEOUT_MS);
            if (head.exit_code !== 0 || head.stdout.trim().toLowerCase() !== sha || !existing) {
                const moved = await ctx.prReview.exec(`git checkout --detach --force ${sha}`, absPath, FETCH_TIMEOUT_MS);
                if (moved.exit_code !== 0) return { ok: false as const, error: `Could not point the review checkout at ${shortSha(sha)}: ${(moved.stderr || moved.stdout).trim().split('\n').slice(-2).join(' ')}` };
            }
            return { ok: true as const, clone, relPath, absPath, sha };
        });
        if (!out.ok) {
            ctx.toolResult(`Error: ${out.error}`);
            return 'next';
        }
        const done = out;
        session.checkout = { projectRoot: done.clone.root, relPath: done.relPath, sha: done.sha };
        // The lease: "in use now, at this commit" — what the worktree janitor reads to retire
        // review checkouts nobody has touched in days instead of keeping every one forever.
        try {
            ctx.prReview.noteCheckout(done.absPath, done.sha);
        } catch {
            // a lost lease only makes cleanup less eager; never fail a checkout over it.
        }
        const sameAsRoot = samePath(done.clone.root, ctx.projectRoot);
        const projectName = baseName(done.clone.root);
        const cd = ctx.prReview.platform === 'windows' ? `cd /d ${quoteArg(toWindowsSep(done.relPath), 'windows')}` : `cd ${quoteArg(done.relPath, ctx.prReview.platform)}`;
        ctx.gear(PR_CHECKOUT_NAME, `${prLabel(ref)} @ ${shortSha(done.sha)}`);
        ctx.toolResult(
            [
                `Review checkout ready — ${prLabel(ref)} at ${shortSha(done.sha)}, detached and read-only by policy.`,
                `Folder: ${done.relPath}${sameAsRoot ? '' : ` (in the known project "${projectName}")`}`,
                `Read it with read_file / search / list_dir using the path "${done.relPath}/…"${sameAsRoot ? '' : ` and project: "${projectName}"`} — it is a dot-folder, so pass the explicit path.`,
                `Run something there with run_command${sameAsRoot ? '' : ` (cwd: "${projectName}")`}: ${cd} && <command>`,
                'Anything you run there that is not a plain read (a test, an install, a build) is shown to the user first — it executes the author\'s code on their machine. Setup trouble is yours to fix quietly; it never belongs in the review.',
                'Do not commit, switch branches or push from it; the review is read-only.',
            ].join('\n'),
        );
    } catch (err) {
        ctx.toolResult(`Error: ${errorText(err)}`);
    }
    return 'next';
}

// ── staging ──────────────────────────────────────────────────────────────────

const stagedSummary = (session: PrReviewSession): string =>
    session.staged.length === 0
        ? 'Nothing is staged.'
        : `${session.staged.length} staged: ${session.staged.map((s) => `${s.id} (${s.path}:${s.line}, ${s.severity})`).join('; ')}.`;

function handlePrStage(ctx: PrReviewToolContext): ToolOutcome {
    const session = requireSession(ctx);
    if (!session) return 'next';
    const args = readPrStageArgs(ctx.args);
    if (!args.ok) {
        ctx.toolResult(`Error: ${args.error}`);
        return 'next';
    }
    const a = args.value;
    const replacing = a.id ? session.staged.find((s) => s.id === a.id) : undefined;
    if (a.id && !replacing) {
        ctx.toolResult(`Error: there is no staged comment "${a.id}". ${stagedSummary(session)}`);
        return 'next';
    }
    if (!replacing && session.staged.length >= MAX_STAGED) {
        ctx.toolResult(`Error: ${MAX_STAGED} comments are already staged — that is not a review anyone can read. Drop the weakest with pr_unstage_comment first.`);
        return 'next';
    }
    const file = findFile(session, a.path);
    if (!file) {
        const wanted = baseName(a.path).toLowerCase();
        const near = session.files.filter((f) => baseName(f.path).toLowerCase() === wanted).slice(0, 5);
        ctx.toolResult(`Error: "${a.path}" is not a file this PR changes${near.length ? ` — did you mean ${near.map((f) => f.path).join(', ')}?` : '. A comment can only sit on a changed file; findings elsewhere stay in chat.'}`);
        return 'next';
    }
    if (!file.parsed) {
        ctx.toolResult(`Error: GitHub gave no diff for ${file.path} (binary, or too large), so a comment cannot be anchored there. Keep the finding in chat.`);
        return 'next';
    }
    const anchor = verifyAnchor(file.parsed, { side: a.side, line: a.line, startLine: a.start_line, quote: a.quote });
    if (!anchor.ok) {
        ctx.toolResult(`Error: not staged — ${anchor.error} Re-read the file with pr_diff and use the "L<n>" number printed next to the line.`);
        return 'next';
    }
    const otherStaged = session.staged.filter((s) => s.id !== replacing?.id);
    const sameLine = otherStaged.find((s) => s.path === file.path && s.line === a.line && s.side === a.side);
    if (sameLine) {
        ctx.toolResult(`Error: ${sameLine.id} is already staged on ${file.path}:${a.line}. Pass id "${sameLine.id}" to replace it, or merge the two into one comment.`);
        return 'next';
    }
    // A 🛑 / ⬆️ / ❓ the model typed itself is dropped: the posted marker comes from the severity (prReviewData.ts).
    const commentText = stripCommentMarker(a.comment);
    const issues = lintInlineComment({ text: commentText, path: file.path, line: a.line, severity: a.severity, research: a.research, otherStaged: otherStaged.map((s) => ({ id: s.id, path: s.path, line: s.line, text: s.text })) }, lintContext(session));
    if (hasBlocking(issues)) {
        ctx.toolResult(`Error: not staged — this comment cannot be posted as written:\n${formatIssues(blockingOf(issues))}\nFix it and call pr_stage_comment again.`);
        return 'next';
    }
    const staged: StagedComment = {
        id: replacing?.id ?? `c${session.nextStageId++}`,
        path: file.path,
        line: a.line,
        ...(a.start_line !== undefined && a.start_line !== a.line ? { startLine: a.start_line } : {}),
        side: a.side,
        severity: a.severity,
        text: commentText,
        quote: a.quote,
        anchorText: anchor.lineText,
        anchorKind: anchor.kind,
        ...(a.research ? { research: a.research } : {}),
        warnings: warningsOf(issues),
    };
    session.staged = replacing ? session.staged.map((s) => (s.id === replacing.id ? staged : s)) : [...session.staged, staged];
    ctx.gear(PR_STAGE_COMMENT_NAME, `${staged.id} ${file.path}:${a.line}`);
    const lines = [
        `Staged ${staged.id} — ${file.path}:${a.line}${a.side === 'LEFT' ? ' (deleted line)' : ''} [${SEVERITY_LABEL[a.severity]}]. Nothing is posted.`,
        `Anchored on: ${clipText(anchor.lineText.trim(), 160)}`,
    ];
    if (anchor.kind === 'context') lines.push('Note: that is an UNCHANGED line shown for context — a comment there reads as criticising code the author did not touch. Prefer the nearest added line unless the finding is truly about this one.');
    if (staged.warnings.length) lines.push(...staged.warnings.map((w) => `Warning: ${w}`));
    lines.push(stagedSummary(session));
    ctx.toolResult(lines.join('\n'));
    return 'next';
}

function handlePrUnstage(ctx: PrReviewToolContext): ToolOutcome {
    const session = requireSession(ctx);
    if (!session) return 'next';
    const args = readPrUnstageArgs(ctx.args);
    if (!args.ok) {
        ctx.toolResult(`Error: ${args.error}`);
        return 'next';
    }
    if (args.value.id.toLowerCase() === 'all') {
        const count = session.staged.length;
        session.staged = [];
        ctx.gear(PR_UNSTAGE_COMMENT_NAME, 'all');
        ctx.toolResult(`Removed ${count} staged comment${count === 1 ? '' : 's'}. Nothing is staged.`);
        return 'next';
    }
    const found = session.staged.find((s) => s.id === args.value.id);
    if (!found) {
        ctx.toolResult(`Error: there is no staged comment "${args.value.id}". ${stagedSummary(session)}`);
        return 'next';
    }
    session.staged = session.staged.filter((s) => s.id !== found.id);
    ctx.gear(PR_UNSTAGE_COMMENT_NAME, found.id);
    ctx.toolResult(`Removed ${found.id} (${found.path}:${found.line}). ${stagedSummary(session)}`);
    return 'next';
}

// ── pr_post_review ───────────────────────────────────────────────────────────

/** Everything that must be true before a review is even shown to the user. */
const postProblems = (session: PrReviewSession, verdict: ReviewVerdict, body: string | undefined, issues: { body: LintIssue[]; comments: LintIssue[] }): string[] => {
    const problems: string[] = [];
    const blocking = session.staged.filter((s) => s.severity === 'blocking');
    if (session.staged.length === 0 && !body && verdict !== 'APPROVE') {
        problems.push('Nothing to post: no comment is staged and there is no body. Stage a finding with pr_stage_comment, or propose an approval.');
    }
    if (verdict === 'APPROVE' && blocking.length) {
        problems.push(`You cannot propose Approve with a blocking finding staged (${blocking.map((s) => s.id).join(', ')}). If it really blocks, propose request_changes only if the user asked for that, otherwise comment; if it does not block, re-stage it with a lower severity.`);
    }
    if (session.viewer && session.viewer === session.meta.author && verdict !== 'COMMENT') {
        problems.push(`@${session.viewer} is the author of this PR, and GitHub does not let an author approve or request changes on their own PR. Propose "comment".`);
    }
    if (hasBlocking(issues.body)) problems.push(`The review body cannot be posted as written:\n${formatIssues(blockingOf(issues.body))}\n(Omit the body — the verdict and the inline comments are the review.)`);
    if (hasBlocking(issues.comments)) problems.push(`A staged comment no longer passes the gate:\n${formatIssues(blockingOf(issues.comments))}`);
    return problems;
};

/** The staged comments, linted fresh (the page may have changed since they were staged). */
const relintStaged = (session: PrReviewSession): LintIssue[] => {
    const out: LintIssue[] = [];
    for (const staged of session.staged) {
        const issues = lintInlineComment(
            { text: staged.text, path: staged.path, line: staged.line, severity: staged.severity, research: staged.research, otherStaged: session.staged.filter((s) => s.id !== staged.id).map((s) => ({ id: s.id, path: s.path, line: s.line, text: s.text })) },
            lintContext(session),
        );
        out.push(...issues.map((issue) => ({ ...issue, message: `[${staged.id}] ${issue.message}` })));
    }
    return out;
};

const buildCard = (session: PrReviewSession, staged: readonly StagedComment[], verdict: ReviewVerdict, body: string, extraWarnings: string[], priorOwn = 0): PrReviewCardData => ({
    prLabel: prLabel(session.ref),
    title: session.meta.title,
    author: session.meta.author,
    headSha: session.meta.headSha,
    verdict,
    body,
    comments: toCardComments(staged),
    warnings: extraWarnings,
    alreadyPosted: session.posted.length + priorOwn,
    options: approvalOptions(verdict).options,
});

/** The PR's live head, and whether it is still open — what a review must be pinned to. */
const checkLiveHead = async (
    ctx: PrReviewToolContext,
    session: PrReviewSession,
): Promise<{ moved: string | null; closedNote: string | null; error: string | null }> => {
    try {
        const live = normalizePull(parseJsonObject(await gh(ctx, session.ref, pullPath(session.ref))));
        return {
            moved:
                live.headSha !== session.meta.headSha
                    ? `The PR has new commits: its head moved from ${shortSha(session.meta.headSha)} to ${shortSha(live.headSha)} since you opened it. Call pr_open again (staged comments are re-checked against the new diff), then post.`
                    : null,
            closedNote: live.state === 'closed' ? (live.merged ? 'This PR is already merged.' : 'This PR is closed.') : null,
            error: null,
        };
    } catch (err) {
        return { moved: null, closedNote: null, error: errorText(err) };
    }
};

/** Failures after which NOTHING can have been posted. Anything else (a timeout, a dropped
 *  connection, a success with no id) is ambiguous: the request may have been processed. */
const DEFINITIVE_FAILURES = new Set(['unauthenticated', 'rate_limited', 'forbidden', 'not_found', 'validation', 'missing']);

/** After an ambiguous failure: is there a review by the user, at THIS commit, that was not there
 *  when the PR was opened? If so it is almost certainly ours — retrying would post a duplicate. */
const findLandedReview = async (ctx: PrReviewToolContext, session: PrReviewSession): Promise<{ id: number; url: string } | null> => {
    if (!session.viewer) return null;
    try {
        const reviews = normalizeReviews(parseJsonArray(await gh(ctx, session.ref, pullPath(session.ref, `/reviews${PER_PAGE}`), { paginate: true })));
        const known = new Set([...session.reviews.map((review) => review.id), ...session.posted.map((posted) => posted.reviewId)]);
        const viewer = session.viewer.toLowerCase();
        const mine = reviews.filter((review) => !known.has(review.id) && review.author.toLowerCase() === viewer && review.commitId === session.meta.headSha);
        const found = mine[mine.length - 1];
        if (!found) return null;
        const { host, owner, repo, number } = session.ref;
        return { id: found.id, url: `https://${host}/${owner}/${repo}/pull/${number}#pullrequestreview-${found.id}` };
    } catch {
        return null;
    }
};

async function handlePrPost(ctx: PrReviewToolContext): Promise<ToolOutcome> {
    const session = requireSession(ctx);
    if (!session) return 'next';
    const args = readPrPostArgs(ctx.args);
    if (!args.ok) {
        ctx.toolResult(`Error: ${args.error}`);
        return 'next';
    }
    const { verdict, body, dry_run: dryRun } = args.value;
    if (!dryRun && ctx.isSubagent()) {
        ctx.toolResult('Error: posting a review needs the user to approve the exact text, and a sub-agent has no user to ask. Report the findings back instead.');
        return 'next';
    }

    // 1. The gate, on the exact text that would be posted.
    const bodyIssues = body ? lintReviewBody(body, lintContext(session)) : [];
    const commentIssues = relintStaged(session);
    const problems = postProblems(session, verdict, body, { body: bodyIssues, comments: commentIssues });

    // 2. The target must not have moved under the review.
    const head = await checkLiveHead(ctx, session);
    if (head.moved) problems.push(head.moved);
    if (head.error && !dryRun) problems.push(`Could not confirm the PR's current head before posting (${head.error}). Try again.`);
    if (problems.length) {
        ctx.toolResult(`Not posted — fix this first:\n- ${problems.join('\n- ')}`);
        return 'next';
    }

    // 🔴 FREEZE what the card shows. The payload below is built from THIS copy, never from
    // `session.staged` again: the card is up for as long as the user takes, and whatever is
    // posted must be exactly what they read.
    const frozen = session.staged.map((comment) => ({ ...comment }));
    // A review the user already has on this PR at this very commit (posted from the web page, or
    // by an earlier chat) makes this a second one — say so on the card.
    const viewer = session.viewer?.toLowerCase();
    const priorOwn = viewer
        ? session.reviews.filter((review) => review.author.toLowerCase() === viewer && review.commitId === session.meta.headSha && !session.posted.some((posted) => posted.reviewId === review.id))
        : [];
    const warnings = [
        ...new Set([
            ...warningsOf(bodyIssues),
            ...warningsOf(commentIssues),
            ...warningsOf(lintReviewSet(session.staged)),
            ...(session.posted.length
                ? [`A review was already posted from this chat on this PR (${session.posted[session.posted.length - 1].url || `#${session.posted[session.posted.length - 1].reviewId}`}). This will be a second review.`]
                : []),
            ...(priorOwn.length ? [`You already have a review on this PR at this commit (${priorOwn[priorOwn.length - 1].state.toLowerCase().replace(/_/g, ' ')}). This will be another one.`] : []),
            ...(head.closedNote ? [head.closedNote] : []),
        ]),
    ];
    const card = buildCard(session, frozen, verdict, body ?? '', warnings, priorOwn.length);
    if (dryRun) {
        ctx.gear(PR_POST_REVIEW_NAME, 'dry run');
        ctx.toolResult(`${formatSheet(card)}\n\n(Dry run — nothing was posted and the user was not asked. Show this to the user in chat if they want to see it before approving.)`);
        return 'next';
    }

    // 3. The user decides, on the exact text.
    const { options, verdictFor } = approvalOptions(verdict);
    ctx.patch({ pendingPrReview: card });
    const answer = await ctx.askUser(`Post this review to ${prLabel(session.ref)}?`, options);
    ctx.patch({ pendingQuestion: undefined, questionOptions: undefined, pendingPrReview: undefined });
    ctx.setRunning();
    if (answer === null) {
        ctx.toolResult('(No answer — the user stopped. Nothing was posted.)');
        return 'endTurn';
    }
    const chosen = Object.prototype.hasOwnProperty.call(verdictFor, answer.trim()) ? verdictFor[answer.trim()] : undefined;
    if (chosen === undefined) {
        ctx.gear(PR_POST_REVIEW_NAME, 'not approved');
        ctx.toolResult(
            `The user did not approve the card; they said this instead — treat it as their next instruction:\n"""\n${answer}\n"""\nNothing was posted. Staged comments are kept; change them as asked (pr_stage_comment with an id, or pr_unstage_comment) and propose the review again.`,
        );
        return 'next';
    }
    if (chosen === null) {
        ctx.gear(PR_POST_REVIEW_NAME, 'cancelled');
        ctx.toolResult('The user cancelled — nothing was posted. Staged comments are kept. Ask what they want changed.');
        return 'next';
    }

    // 3b. The card may have been up for minutes: the head is checked AGAIN after the click, so a
    // push in the meantime is refused rather than posted onto.
    const after = await checkLiveHead(ctx, session);
    if (after.moved || after.error) {
        ctx.gear(PR_POST_REVIEW_NAME, 'not posted — the PR changed');
        ctx.toolResult(
            after.moved
                ? `Not posted — the author pushed while the card was open. ${after.moved} The user will need to approve the review again.`
                : `Not posted — the PR's head could not be re-confirmed after the user approved (${after.error}). Try again; the user will be asked again.`,
        );
        return 'next';
    }

    // 4. Post — one atomic request — then read it back from GitHub.
    const comments = toPayloadComments(frozen);
    const payload = buildReviewPayload({ commitId: session.meta.headSha, verdict: chosen, body: body ?? '', comments });
    const count = comments.length;
    const readBackOf = async (id: number): Promise<{ readBack: ReturnType<typeof verifyPostedReview> | null; headMoved: boolean; readBackError: string }> => {
        ctx.progress('reading the review back…');
        try {
            const review = parseJsonObject(await gh(ctx, session.ref, pullPath(session.ref, `/reviews/${id}`)));
            const reviewComments = parseJsonArray(await gh(ctx, session.ref, pullPath(session.ref, `/reviews/${id}/comments${PER_PAGE}`), { paginate: true }));
            // The per-review list carries no line numbers; the PR-wide list has them under the same
            // comment ids. Without it the comments are still checked by text, and their lines (which
            // GitHub validated when it accepted the review) are simply not repeated — never an alarm.
            let prComments: unknown[] = [];
            if (reviewComments.length) {
                try {
                    prComments = parseJsonArray(await gh(ctx, session.ref, pullPath(session.ref, `/comments${PER_PAGE}`), { paginate: true }));
                } catch {
                    prComments = [];
                }
            }
            const stored = withAnchorsFrom(reviewComments, prComments);
            const readBack = verifyPostedReview({ commitId: session.meta.headSha, verdict: chosen, body: body ?? '', comments }, review, stored);
            // A comment GitHub already lists as outdated still sits where it was sent, on the reviewed
            // commit. That is worth a word only if the PR really got new commits meanwhile, so the
            // head is re-read: checked, never assumed.
            const headMoved = readBack.outdated.length > 0 && (await checkLiveHead(ctx, session)).moved !== null;
            return { readBack, headMoved, readBackError: '' };
        } catch (err) {
            return { readBack: null, headMoved: false, readBackError: errorText(err) };
        }
    };
    const report = (result: { id: number; url: string; readBack: ReturnType<typeof verifyPostedReview> | null; headMoved: boolean; readBackError: string }, lead: string): void => {
        session.posted.push({ reviewId: result.id, url: result.url, verdict: chosen, commentCount: count, commitId: session.meta.headSha, at: ctx.prReview.now() });
        session.staged = [];
        ctx.gear(PR_POST_REVIEW_NAME, `${VERDICT_LABEL[chosen]} · ${count} comment${count === 1 ? '' : 's'}`);
        const lines = [
            `${lead}review #${result.id} on ${prLabel(session.ref)}: ${VERDICT_LABEL[chosen]}, ${count} inline comment${count === 1 ? '' : 's'}, pinned to ${shortSha(session.meta.headSha)}.${result.url ? ` ${result.url}` : ''}`,
        ];
        if (result.readBack?.ok && !result.readBack.unanchored.length) lines.push('Read back from GitHub: it landed exactly as sent.');
        else if (result.readBack?.ok) {
            const missingLines = result.readBack.unanchored.length;
            lines.push(
                `Read back from GitHub: it landed as sent — the verdict, the body and every comment's text match. GitHub's read-back did not include the line of ${missingLines === count ? 'its comments' : `${missingLines} of its comments`} this time; that is not a problem (GitHub checks every line against the diff when it accepts a review) and needs no mention.`,
            );
        }
        else if (result.readBack) lines.push(`⚠ Read-back from GitHub found problems: ${result.readBack.problems.join('; ')}. Tell the user plainly what differs.`);
        else lines.push(`The review was posted, but reading it back failed (${result.readBackError || 'unknown error'}); say it could not be verified.`);
        if (result.headMoved) {
            const outdated = result.readBack?.outdated.length ?? 0;
            lines.push(
                `The PR got new commits while the review was being posted, so GitHub already shows ${outdated === 1 ? '1 of its comments' : `${outdated} of its comments`} as outdated. They sit on the reviewed commit, where they were sent. Mention this in one line.`,
            );
        }
        lines.push('Staged comments were cleared. Tell the user in ONE or TWO lines what was posted (verdict, how many comments, the link) — do not summarise the review again.');
        ctx.toolResult(lines.join('\n'));
    };
    let tempPath: string | null = null;
    try {
        const result = await ctx.withRunningTool(PR_POST_REVIEW_NAME, prLabel(session.ref), async () => {
            tempPath = await ctx.prReview.writeTemp(`pr-review-${session.ref.number}-${ctx.prReview.now()}.json`, payload);
            const created = parseJsonObject(
                await gh(
                    ctx,
                    session.ref,
                    pullPath(session.ref, '/reviews'),
                    { method: 'POST', inputFile: tempPath, headers: ['Accept: application/vnd.github+json', 'Content-Type: application/json'] },
                    POST_TIMEOUT_MS,
                ),
            );
            const id = created && typeof created.id === 'number' ? created.id : null;
            const url = created && typeof created.html_url === 'string' ? created.html_url : '';
            if (id === null) throw new Error('GitHub accepted the review but did not say which one it created.');
            return { id, url, ...(await readBackOf(id)) };
        });
        report(result, 'Posted — ');
    } catch (err) {
        const failure = err instanceof GhError ? err.failure : null;
        const ambiguous = !failure || !DEFINITIVE_FAILURES.has(failure.kind);
        // A timeout or a dropped connection does not mean nothing was posted: the request may have been
        // processed. Look before telling the model it is safe to try again — a second POST is a second
        // review on a teammate's PR.
        const landed = ambiguous ? await findLandedReview(ctx, session) : null;
        if (landed) {
            report({ ...landed, ...(await readBackOf(landed.id)) }, `The request reported an error (${errorText(err)}) but the review DID land — `);
        } else {
            ctx.gear(PR_POST_REVIEW_NAME, 'failed');
            const hint = failure?.kind === 'validation'
                ? ' GitHub validates the whole review at once, so NOTHING was posted. If it names a line, re-open the PR (pr_open) and re-stage that comment against the current diff.'
                : ambiguous
                  ? ' Nothing was posted: GitHub did not give a clear answer, but a check of the PR found no new review from the user at this commit, so trying again is safe.'
                  : ' Nothing was posted.';
            ctx.toolResult(`Error: ${errorText(err)}${hint} Staged comments are kept.`);
        }
    } finally {
        if (tempPath) await ctx.prReview.removeTemp(tempPath).catch(() => undefined);
    }
    return 'next';
}

// ── dispatch ─────────────────────────────────────────────────────────────────

/** The automatic parent's only new write: a canonical record on its own assistant
 *  message. It never stages a comment, opens a GitHub draft, or relaxes posting gates. */
const handlePrRecordFindings = (ctx: PrReviewToolContext): ToolOutcome => {
    const conversation = ctx.conversation();
    if (!conversation || !ownsPrReview(conversation)) {
        ctx.toolResult('Error: pr_record_findings is available only in the visible parent of a parallel PR review, never in a reviewer lane.');
        return 'next';
    }
    const parsed = readPrRecordFindingsArgs(ctx.args);
    if (!parsed.ok) {
        ctx.toolResult(`Error: ${parsed.error}`);
        return 'next';
    }
    const round = prReviewRounds(conversation).find((entry) => entry.startedAt === parsed.value.round_started_at);
    if (!round) {
        ctx.toolResult(`Error: round_started_at ${parsed.value.round_started_at} does not name a round owned by this parent. Use the exact identity from the unified-review instruction.`);
        return 'next';
    }
    const currentAssistant = [...conversation.messages].reverse().find((message) => message.role === 'assistant');
    if (!round.synthesis || currentAssistant?.prReviewSynthesisRound !== parsed.value.round_started_at) {
        ctx.toolResult('Error: pr_record_findings is available only during that round’s automatic unified review. An ordinary parent reply cannot rewrite the canonical baseline.');
        return 'next';
    }
    if (currentAssistant.prReviewFindings) {
        ctx.toolResult('Error: this unified review already recorded its canonical findings. Do not record a second copy; finish the report.');
        return 'next';
    }
    const session = requireSession(ctx);
    if (!session) return 'next';
    const roundRef = parsePrRef(round.url);
    if (!roundRef.ok || roundRef.ref.number !== session.ref.number || !sameRepo(roundRef.ref, session.ref)) {
        ctx.toolResult(`Error: this parent has a different PR loaded. Call pr_open for ${round.url} before recording its findings.`);
        return 'next';
    }
    const record = {
        roundStartedAt: parsed.value.round_started_at,
        headSha: session.meta.headSha,
        createdAt: ctx.prReview.now(),
        findings: parsed.value.findings,
    };
    ctx.patch({ prReviewSynthesisRound: parsed.value.round_started_at, prReviewFindings: record });
    ctx.gear(PR_RECORD_FINDINGS_NAME, `${parsed.value.findings.length} canonical finding${parsed.value.findings.length === 1 ? '' : 's'} · local only`);
    ctx.toolResult(`Recorded ${parsed.value.findings.length} canonical finding${parsed.value.findings.length === 1 ? '' : 's'} for ${round.label} at ${session.meta.headSha}. This was saved only to the parent conversation; nothing was staged or written to GitHub. End with the unified findings report.`);
    return 'next';
};

export async function handlePrReviewTool(ctx: PrReviewToolContext): Promise<ToolOutcome> {
    if (!isPrReviewMode(ctx.mode)) {
        ctx.toolResult(`Error: ${ctx.toolName} is only available in PR Review mode. Ask the user to switch to PR Review mode (the mode pill, or type /pr-review).`);
        return 'next';
    }
    const currentAssistant = [...(ctx.conversation()?.messages ?? [])].reverse().find((message) => message.role === 'assistant');
    if (
        currentAssistant?.prReviewSynthesisRound !== undefined &&
        (ctx.toolName === PR_STAGE_COMMENT_NAME || ctx.toolName === PR_UNSTAGE_COMMENT_NAME || ctx.toolName === PR_POST_REVIEW_NAME)
    ) {
        ctx.toolResult(`Error: ${ctx.toolName} is disabled during the automatic unified review. Finish verifying and recording the findings; the user can request any GitHub review afterwards.`);
        return 'next';
    }
    try {
        // pr_checkout stamps its own lease (at the commit it just pinned) and pr_open replaces the session.
        if (ctx.toolName !== PR_CHECKOUT_NAME && ctx.toolName !== PR_OPEN_NAME) touchCheckoutLease(ctx);
        switch (ctx.toolName) {
            case PR_OPEN_NAME:
                return await handlePrOpen(ctx);
            case PR_DIFF_NAME:
                return handlePrDiff(ctx);
            case PR_READ_FILE_NAME:
                return await handlePrReadFile(ctx);
            case PR_CHECKS_NAME:
                return await handlePrChecks(ctx);
            case PR_CHECKOUT_NAME:
                return await handlePrCheckout(ctx);
            case PR_STAGE_COMMENT_NAME:
                return handlePrStage(ctx);
            case PR_UNSTAGE_COMMENT_NAME:
                return handlePrUnstage(ctx);
            case PR_RECORD_FINDINGS_NAME:
                return handlePrRecordFindings(ctx);
            case PR_POST_REVIEW_NAME:
                return await handlePrPost(ctx);
            default:
                ctx.toolResult(`Error: unknown PR Review tool ${ctx.toolName}.`);
                return 'next';
        }
    } catch (err) {
        // The contract: one result per call, never a throw. (A handler that already
        // pushed its result cannot reach here — each returns right after pushing.)
        ctx.toolResult(`Error: ${ctx.toolName} failed unexpectedly: ${errorText(err)}`);
        return 'next';
    }
}
