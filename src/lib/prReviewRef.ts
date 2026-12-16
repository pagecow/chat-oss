// Naming a pull request, and the repo it lives in.
//
// PR Review mode (lib/prReviewTools.ts) takes a PR from the user's own words — a
// pasted URL, `owner/repo#85`, or just `85` for the open project's repo — and has
// to turn it into something it can safely splice into a shell command. Every
// value that leaves this module is validated against a strict character set, so
// `owner`, `repo` and `number` can be embedded in a `gh api` path without a shell
// metacharacter ever getting through (the callers still quote; this is the second
// lock, not the only one).
//
// Pure: no I/O, loads in a bare `npx tsx` process.

export interface PrRepo {
    /** `github.com`, or a GitHub Enterprise host. */
    host: string;
    owner: string;
    repo: string;
}

export interface PrRef extends PrRepo {
    number: number;
}

export const DEFAULT_GITHUB_HOST = 'github.com';

// GitHub logins: alphanumerics and hyphens (Enterprise Managed Users add `_`),
// never starting with one, ≤ 39 chars. Repo names add `.` and `_`.
const OWNER_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,38}$/;
const REPO_RE = /^[A-Za-z0-9._-]{1,100}$/;
// A hostname: dot-separated labels. `localhost`-style single labels are refused —
// a PR link always has a real host, and refusing them is what stops a bare
// `owner/repo/pull/5` being misread as `host/owner/repo`.
const HOST_RE = /^(?=.{3,253}$)[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)+(?::\d{1,5})?$/;

export const isValidOwner = (value: string): boolean => OWNER_RE.test(value);
export const isValidRepoName = (value: string): boolean =>
    REPO_RE.test(value) && value !== '.' && value !== '..';
export const isValidHost = (value: string): boolean => HOST_RE.test(value);

const stripGitSuffix = (repo: string): string => (repo.toLowerCase().endsWith('.git') ? repo.slice(0, -4) : repo);

const asRepo = (host: string, owner: string, repoRaw: string): PrRepo | null => {
    const repo = stripGitSuffix(repoRaw);
    if (!isValidHost(host) || !isValidOwner(owner) || !isValidRepoName(repo)) return null;
    return { host: host.toLowerCase(), owner, repo };
};

/** Same repo? Case-insensitive on all three parts — GitHub is. */
export const sameRepo = (a: PrRepo, b: PrRepo): boolean =>
    a.host.toLowerCase() === b.host.toLowerCase() &&
    a.owner.toLowerCase() === b.owner.toLowerCase() &&
    a.repo.toLowerCase() === b.repo.toLowerCase();

/** `owner/repo`, for messages. */
export const repoSlug = (repo: PrRepo): string => `${repo.owner}/${repo.repo}`;

/** `owner/repo#85` — how a PR is named in the transcript and the card. */
export const prLabel = (ref: PrRef): string => `${repoSlug(ref)}#${ref.number}`;

/** Two refs name the same PR. */
export const samePr = (a: PrRef, b: PrRef): boolean => sameRepo(a, b) && a.number === b.number;

/**
 * Peel a PR link out of the ways people actually paste one: bare, in angle
 * brackets, in backticks or quotes, or as a markdown link `[text](url)`.
 */
const unwrap = (raw: string): string => {
    let value = raw.trim();
    const markdown = value.match(/\]\(([^)\s]+)\)/);
    if (markdown) value = markdown[1];
    value = value.replace(/^[<`'"([]+/, '').replace(/[>`'")\].,;:!?]+$/, '');
    return value.trim();
};

export type PrRefResult = { ok: true; ref: PrRef } | { ok: false; error: string };

const bad = (error: string): PrRefResult => ({ ok: false, error });

const toNumber = (digits: string): number | null => {
    const n = Number(digits);
    return Number.isSafeInteger(n) && n > 0 ? n : null;
};

/**
 * Parse a PR reference.
 *
 *   https://github.com/o/r/pull/85            (also /files, /commits/…, ?query, #fragment)
 *   github.com/o/r/pull/85                    (scheme optional)
 *   https://ghe.example.com/o/r/pull/85       (GitHub Enterprise)
 *   o/r#85   ·   o/r/pull/85
 *   #85   ·   85                              (needs `fallback` — the open project's repo)
 */
export const parsePrRef = (input: string, fallback?: PrRepo | null): PrRefResult => {
    const value = unwrap(String(input ?? ''));
    if (!value) return bad('Give me a PR to review: a GitHub PR URL, owner/repo#123, or a PR number.');

    // 1. A full URL (with or without the scheme).
    const url = value.match(/^(?:https?:\/\/)?([^/\s?#]+)\/([^/\s?#]+)\/([^/\s?#]+)\/(pull|pulls|issues)\/(\d+)(?:[/?#].*)?$/i);
    if (url) {
        const [, host, owner, repoRaw, kind, digits] = url;
        if (kind.toLowerCase() === 'issues') {
            return bad(`That link points at an issue (${owner}/${repoRaw}#${digits}), not a pull request. Give me the /pull/ link.`);
        }
        const repo = asRepo(host, owner, repoRaw);
        const number = toNumber(digits);
        if (!repo || number === null) return bad(`I could not read "${value}" as a GitHub pull request link.`);
        return { ok: true, ref: { ...repo, number } };
    }

    // 2. owner/repo/pull/85 and owner/repo#85 — github.com implied (or the
    //    fallback repo's host, so an Enterprise user can type the short form).
    const short = value.match(/^([^/\s#]+)\/([^/\s#]+)(?:#|\/pulls?\/)(\d+)$/);
    if (short) {
        const [, owner, repoRaw, digits] = short;
        const host = fallback?.host ?? DEFAULT_GITHUB_HOST;
        const repo = asRepo(host, owner, repoRaw);
        const number = toNumber(digits);
        if (!repo || number === null) return bad(`I could not read "${value}" as owner/repo#number.`);
        return { ok: true, ref: { ...repo, number } };
    }

    // 3. #85 / 85 — the open project's own repo.
    const bare = value.match(/^#?(\d+)$/);
    if (bare) {
        const number = toNumber(bare[1]);
        if (number === null) return bad(`"${value}" is not a valid PR number.`);
        if (!fallback) {
            return bad(
                `"${value}" is only a number, and the open project has no GitHub remote I can read the repo from. Give me the full PR URL or owner/repo#${number}.`,
            );
        }
        return { ok: true, ref: { ...fallback, number } };
    }

    return bad(`I could not read "${value}" as a pull request. Use a GitHub PR URL, owner/repo#123, or a PR number.`);
};

/** Pull the first PR link out of free text — "review https://github.com/o/r/pull/9 please". */
export const findPrRefInText = (text: string): PrRef | null => {
    const match = String(text ?? '').match(/(?:https?:\/\/)?[A-Za-z0-9.-]+\.[A-Za-z]{2,}\/[A-Za-z0-9_.-]+\/[A-Za-z0-9._-]+\/pull\/\d+[^\s)>\]"'`]*/i);
    if (!match) return null;
    const parsed = parsePrRef(match[0]);
    return parsed.ok ? parsed.ref : null;
};

/** Does this user message carry a PR link? (The engine forces a first tool call
 *  for it in PR Review mode: a bare pasted link IS the request to review.) */
export const mentionsPrLink = (text: string): boolean => findPrRefInText(text) !== null;

/**
 * Read `host/owner/repo` out of a git remote URL, or null when it is not a
 * GitHub-shaped remote:
 *   https://github.com/o/r.git · https://user:tok@github.com/o/r
 *   git@github.com:o/r.git · ssh://git@github.com/o/r.git · git://github.com/o/r
 */
export const parseRemoteUrl = (url: string): PrRepo | null => {
    const value = String(url ?? '').trim();
    if (!value) return null;
    const scp = value.match(/^(?:[A-Za-z0-9._-]+@)?([A-Za-z0-9.-]+\.[A-Za-z]{2,}):([^/\s]+)\/([^/\s]+?)\/?$/);
    if (scp && !/^[a-z]+:\/\//i.test(value)) return asRepo(scp[1], scp[2], scp[3]);
    const hier = value.match(/^(?:https?|ssh|git|git\+ssh):\/\/(?:[^@/\s]+@)?([^/:\s]+)(?::\d+)?\/([^/\s]+)\/([^/\s]+?)\/?$/i);
    if (hier) return asRepo(hier[1], hier[2], hier[3]);
    return null;
};

/** The remotes in `git remote -v` output, fetch URLs only, deduplicated by name. */
export const parseRemoteList = (stdout: string): Array<{ name: string; url: string; repo: PrRepo | null }> => {
    const seen = new Set<string>();
    const out: Array<{ name: string; url: string; repo: PrRepo | null }> = [];
    for (const line of String(stdout ?? '').split(/\r?\n/)) {
        const match = line.trim().match(/^(\S+)\s+(\S+)(?:\s+\((fetch|push)\))?$/);
        if (!match) continue;
        const [, name, url, kind] = match;
        if (kind === 'push' || seen.has(name)) continue;
        seen.add(name);
        out.push({ name, url, repo: parseRemoteUrl(url) });
    }
    return out;
};
