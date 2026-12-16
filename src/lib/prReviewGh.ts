// Talking to GitHub through the user's own `gh` CLI — the transport half of PR
// Review mode (the data half is prReviewData.ts, the engine half is
// code/turn/prReviewHandlers.ts).
//
// Why `gh` and not a token: the user is already signed in to it, it works for
// every private repo they can reach (SSO included), and ChatOSS never has to see,
// store or log a credential. The same choice the Remix "Submit PR" flow made
// (lib/remix.ts), and for the same reason this module is pure — it builds command
// STRINGS and reads their output; the handler injects the thing that actually
// runs them, so every path here is testable without a GitHub, a shell or a
// network.
//
// 🔴 EVERY dynamic value that reaches a command goes through `quoteArg`, and the
// owner/repo/number parts are validated first (prReviewRef.ts). A PR URL comes
// from a chat message; treating it as shell-safe would let a crafted link run
// commands as the user.
//
// Cross-platform (AGENTS.md golden rule 9): the commands run under `sh -c` on
// macOS/Linux and `cmd /C` on Windows, so quoting differs (single quotes are
// LITERAL in cmd) and a GUI app's PATH does not contain Homebrew. Both are
// handled here, in one place.

import { isValidHost, type PrRef } from './prReviewRef';

export type PrPlatform = 'macos' | 'windows' | 'linux';

/** What `exec_command` returns — stdout and stderr kept SEPARATE on purpose:
 *  `gh api` prints JSON on stdout and diagnostics on stderr, and merging them
 *  (as the agent's own `run_command` does) would corrupt the JSON. */
export interface GhExecResult {
    stdout: string;
    stderr: string;
    exit_code: number;
    timed_out?: boolean;
}

// ── quoting + PATH ───────────────────────────────────────────────────────────

/** One shell argument, quoted for the platform's shell. */
export const quoteArg = (value: string, platform: PrPlatform): string =>
    platform === 'windows' ? `"${value.replace(/"/g, '""')}"` : `'${value.replace(/'/g, `'\\''`)}'`;

/**
 * A GUI app launched from the Dock/Start has a minimal PATH on macOS, so a
 * Homebrew `gh` is invisible without this prefix (the Remix flow reported
 * "not signed in" to signed-in users for exactly this reason). cmd.exe inherits
 * the user's full PATH, so Windows needs none.
 */
export const withToolPath = (command: string, platform: PrPlatform): string => {
    if (platform === 'windows') return command;
    const dirs = platform === 'macos' ? '/opt/homebrew/bin:/usr/local/bin' : '/usr/local/bin:/home/linuxbrew/.linuxbrew/bin';
    return `export PATH="${dirs}:$PATH"; ${command}`;
};

// ── building `gh` commands ───────────────────────────────────────────────────

export interface GhApiOptions {
    /** GitHub Enterprise host; omitted/`github.com` uses gh's default. */
    host?: string;
    method?: 'GET' | 'POST';
    /** Follow every page (array endpoints come back as ONE JSON array). */
    paginate?: boolean;
    /** `Name: value` request headers. */
    headers?: readonly string[];
    /** A JSON body file (`--input`); pass the absolute path. */
    inputFile?: string;
    /** `-f key=value` string fields (GraphQL variables, query parameters). */
    fields?: Readonly<Record<string, string>>;
    /** `-F key=value` typed fields (numbers/booleans become JSON, not strings). */
    typedFields?: Readonly<Record<string, string | number | boolean>>;
}

const FIELD_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** `gh api …` for one endpoint, quoted for the platform. */
export const ghApiCommand = (endpoint: string, options: GhApiOptions, platform: PrPlatform): string => {
    const parts: string[] = ['gh', 'api'];
    const host = options.host?.toLowerCase();
    if (host && host !== 'github.com') {
        if (!isValidHost(host)) throw new Error(`Refusing to use "${options.host}" as a GitHub host.`);
        parts.push('--hostname', quoteArg(host, platform));
    }
    if (options.method && options.method !== 'GET') parts.push('--method', options.method);
    if (options.paginate) parts.push('--paginate');
    for (const header of options.headers ?? []) parts.push('-H', quoteArg(header, platform));
    if (options.inputFile) parts.push('--input', quoteArg(options.inputFile, platform));
    for (const [key, value] of Object.entries(options.fields ?? {})) {
        if (!FIELD_KEY_RE.test(key)) throw new Error(`Invalid gh field name "${key}".`);
        parts.push('-f', quoteArg(`${key}=${value}`, platform));
    }
    for (const [key, value] of Object.entries(options.typedFields ?? {})) {
        if (!FIELD_KEY_RE.test(key)) throw new Error(`Invalid gh field name "${key}".`);
        parts.push('-F', quoteArg(`${key}=${String(value)}`, platform));
    }
    parts.push(quoteArg(endpoint, platform));
    return withToolPath(parts.join(' '), platform);
};

/** `gh --version` — the "is it installed at all" probe. */
export const ghVersionCommand = (platform: PrPlatform): string => withToolPath('gh --version', platform);

/** `gh run view <id> --log-failed` for one job, tail-friendly. */
export const ghRunLogCommand = (ref: PrRef, runId: number, jobId: number | null, platform: PrPlatform): string => {
    const parts = ['gh', 'run', 'view', String(runId), '--repo', quoteArg(`${ref.owner}/${ref.repo}`, platform)];
    if (jobId !== null) parts.push('--job', String(jobId));
    parts.push('--log-failed');
    if (ref.host !== 'github.com') {
        // `gh run view` has no --hostname; Enterprise users set GH_HOST. Prefix it.
        const prefix = platform === 'windows' ? `set "GH_HOST=${ref.host}" && ` : `GH_HOST=${quoteArg(ref.host, platform)} `;
        return withToolPath(prefix + parts.join(' '), platform);
    }
    return withToolPath(parts.join(' '), platform);
};

/** The REST path of a PR (and an optional sub-resource). */
export const pullPath = (ref: PrRef, suffix = ''): string => `repos/${ref.owner}/${ref.repo}/pulls/${ref.number}${suffix}`;
export const issuePath = (ref: PrRef, suffix = ''): string => `repos/${ref.owner}/${ref.repo}/issues/${ref.number}${suffix}`;
export const commitPath = (ref: PrRef, sha: string, suffix = ''): string => `repos/${ref.owner}/${ref.repo}/commits/${sha}${suffix}`;

/** Encode a repo path for the contents API: each segment, never the slashes. */
export const encodeContentsPath = (path: string): string => path.split('/').map(encodeURIComponent).join('/');

export const contentsPath = (ref: PrRef, path: string, sha: string): string =>
    `repos/${ref.owner}/${ref.repo}/contents/${encodeContentsPath(path)}?ref=${sha}`;

/** Per-page query for list endpoints. */
export const PER_PAGE = '?per_page=100';

/**
 * Refuse a repo path that cannot be put on a command line safely. Everything is
 * quoted anyway; this is the second lock, and it also rejects the paths no real
 * repo contains (control characters, NUL, traversal).
 */
export const safeRepoPath = (path: string, platform: PrPlatform): { ok: true; path: string } | { ok: false; error: string } => {
    const value = String(path ?? '').replace(/^\.?\/+/, '');
    if (!value) return { ok: false, error: 'A file path is required.' };
    if (/[\u0000-\u001f\u007f`]/.test(value)) return { ok: false, error: 'That path contains a control character or a backtick.' };
    if (value.split('/').some((segment) => segment === '..')) return { ok: false, error: 'Paths with ".." are not allowed.' };
    if (platform === 'windows' && /[%^]/.test(value)) return { ok: false, error: 'That path contains a character cmd.exe would expand (% or ^).' };
    return { ok: true, path: value };
};

// ── reading `gh` output ──────────────────────────────────────────────────────

/**
 * Every top-level JSON value in `text`, in order. `gh api --paginate` joins the
 * pages of an ARRAY endpoint into one array, but object endpoints (check runs,
 * GraphQL) print one object per page back to back — and a future gh could change
 * either. Scanning for balanced top-level values reads all of them. Throws on
 * text that is not JSON (typically an error message that leaked onto stdout).
 */
export const parseJsonStream = (text: string): unknown[] => {
    const out: unknown[] = [];
    const length = text.length;
    let i = 0;
    while (i < length) {
        while (i < length && /\s/.test(text[i])) i += 1;
        if (i >= length) break;
        const start = i;
        const first = text[i];
        if (first !== '{' && first !== '[') {
            // A bare scalar (`"x"`, `12`, `true`, `null`) runs to the next whitespace.
            while (i < length && !/\s/.test(text[i])) i += 1;
            out.push(JSON.parse(text.slice(start, i)));
            continue;
        }
        let depth = 0;
        let inString = false;
        let escaped = false;
        for (; i < length; i += 1) {
            const c = text[i];
            if (inString) {
                if (escaped) escaped = false;
                else if (c === '\\') escaped = true;
                else if (c === '"') inString = false;
                continue;
            }
            if (c === '"') inString = true;
            else if (c === '{' || c === '[') depth += 1;
            else if (c === '}' || c === ']') {
                depth -= 1;
                if (depth === 0) {
                    i += 1;
                    break;
                }
            }
        }
        if (depth !== 0) throw new SyntaxError('Unbalanced JSON in gh output');
        out.push(JSON.parse(text.slice(start, i)));
    }
    return out;
};

/** All pages of an array endpoint as one list (tolerates joined or separate pages). */
export const parseJsonArray = (text: string): unknown[] => {
    const values = parseJsonStream(text);
    const out: unknown[] = [];
    for (const value of values) {
        if (Array.isArray(value)) out.push(...value);
        else if (value && typeof value === 'object') out.push(value);
    }
    return out;
};

/** One JSON object (the first), for single-resource endpoints. */
export const parseJsonObject = (text: string): Record<string, unknown> | null => {
    const values = parseJsonStream(text);
    const first = values.find((value) => value && typeof value === 'object' && !Array.isArray(value));
    return (first as Record<string, unknown> | undefined) ?? null;
};

// ── failures ─────────────────────────────────────────────────────────────────

export type GhFailureKind =
    | 'missing'
    | 'unauthenticated'
    | 'not_found'
    | 'forbidden'
    | 'rate_limited'
    | 'validation'
    | 'network'
    | 'timeout'
    | 'other';

export interface GhFailure {
    kind: GhFailureKind;
    /** What to tell the model (and through it the user). Never contains a token. */
    message: string;
    /** The HTTP status when gh reported one. */
    status?: number;
    /** GitHub's own message, when the response carried one. */
    detail?: string;
}

export const isCommandNotFound = (result: GhExecResult): boolean =>
    result.exit_code === 127 ||
    result.exit_code === 9009 ||
    /command not found|is not recognized as an internal or external command/i.test(result.stderr) ||
    // dash's wording ("sh: 1: gh: not found"). Deliberately CASE-SENSITIVE: gh's own
    // 404 reads "gh: Not Found (HTTP 404)", and treating that as a missing binary
    // would tell a signed-in user to install a program they are already running.
    /(?:^|[:\s])gh: not found\s*$/m.test(result.stderr);

export const ghMissingMessage = (platform: PrPlatform): string =>
    platform === 'windows'
        ? 'PR Review needs the GitHub CLI (gh), and ChatOSS cannot find it. Install it from https://cli.github.com (or run `winget install GitHub.cli`), run `gh auth login` once, restart ChatOSS, then try again.'
        : platform === 'macos'
          ? 'PR Review needs the GitHub CLI (gh), and ChatOSS cannot find it. Install it with `brew install gh` (or from https://cli.github.com), run `gh auth login` once in Terminal, then try again.'
          : 'PR Review needs the GitHub CLI (gh), and ChatOSS cannot find it. Install it from https://cli.github.com (your package manager has it too), run `gh auth login` once, then try again.';

/** GitHub's `message` out of a JSON error body, if there is one. */
export const githubErrorMessage = (stdout: string): string | undefined => {
    try {
        const body = parseJsonObject(stdout);
        const message = body && typeof body.message === 'string' ? body.message : undefined;
        const errors = body && Array.isArray(body.errors) ? body.errors : [];
        const extra = errors
            .map((entry) => (typeof entry === 'string' ? entry : entry && typeof (entry as { message?: unknown }).message === 'string' ? String((entry as { message: string }).message) : ''))
            .filter(Boolean)
            .join('; ');
        return [message, extra].filter(Boolean).join(' — ') || undefined;
    } catch {
        return undefined;
    }
};

const lastLines = (text: string, count = 3): string => text.trim().split(/\r?\n/).slice(-count).join(' ').trim();

/** Turn a failed `gh` run into a kind plus a message the model can act on. */
export const classifyGhFailure = (result: GhExecResult, platform: PrPlatform, what = 'GitHub'): GhFailure => {
    if (result.timed_out) {
        return { kind: 'timeout', message: `${what} did not answer in time. Try again in a moment.` };
    }
    if (isCommandNotFound(result)) return { kind: 'missing', message: ghMissingMessage(platform) };
    const raw = `${result.stderr}\n${result.stdout}`;
    const detail = githubErrorMessage(result.stdout);
    const statusMatch = raw.match(/\bHTTP (\d{3})\b/);
    const status = statusMatch ? Number(statusMatch[1]) : undefined;
    if (/gh auth login|not logged in|authentication required|HTTP 401|Bad credentials|requires authentication/i.test(raw)) {
        return {
            kind: 'unauthenticated',
            status,
            detail,
            message: 'The GitHub CLI is not signed in (or its token expired). Run `gh auth login` in a terminal, then try again.',
        };
    }
    if (/rate limit/i.test(raw) && (status === 403 || status === 429 || /secondary rate|API rate limit exceeded/i.test(raw))) {
        return { kind: 'rate_limited', status, detail, message: 'GitHub rate-limited this account. Wait a few minutes and try again.' };
    }
    if (status === 404 || /\bNot Found\b/.test(raw)) {
        return {
            kind: 'not_found',
            status: 404,
            detail,
            message: `${what} says that does not exist — or the signed-in gh account cannot see it (GitHub answers 404 for a private repo you have no access to). Check the link, and that \`gh auth status\` shows an account with access.`,
        };
    }
    if (status === 403 || /Resource not accessible|SAML|forbidden/i.test(raw)) {
        return {
            kind: 'forbidden',
            status: 403,
            detail,
            message: `${what} refused access (403)${detail ? `: ${detail}` : ''}. If the org uses SAML SSO, authorize the gh token for it (\`gh auth refresh\`, or Configure SSO on the token), then try again.`,
        };
    }
    if (status === 422 || status === 400) {
        return { kind: 'validation', status, detail, message: `${what} rejected the request (${status})${detail ? `: ${detail}` : ''}.` };
    }
    if (/could not resolve host|no such host|dial tcp|connection refused|i\/o timeout|network is unreachable|TLS handshake|EOF|timed out/i.test(raw)) {
        return { kind: 'network', detail, message: 'Could not reach GitHub — check the network connection and try again.' };
    }
    return {
        kind: 'other',
        status,
        detail,
        message: `${what} call failed${status ? ` (HTTP ${status})` : ''}: ${detail ?? (lastLines(result.stderr || result.stdout) || `exit ${result.exit_code}`)}`,
    };
};
