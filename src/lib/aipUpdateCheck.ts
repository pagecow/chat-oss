// GitHub update checker for update-tracked .aip apps.
//
// When an app is installed from the ChatOSS App Store — or published locally
// from a folder whose git origin is a github.com repo (lib/appPackage.ts
// detectPublishSource) — its source repoUrl is recorded on the install
// (lib/externalApps.ts → ExternalAppRecord.sourceRepoUrl)
// along with a snapshot of the repo's state at install time (installSnapshot).
// This module answers "has that repo published a newer version since install?"
// and, when it has, drives the update-in-place download.
//
// The PRIMARY signal is the repo's latest GitHub Release
// (api.github.com/repos/<owner>/<repo>/releases/latest → tag_name) compared
// against the INSTALLED app's manifest version. api.github.com is NOT a CDN —
// it always returns the current release, so a cached release tag can never go
// stale the way a CDN-cached raw.githubusercontent.com body can. The FALLBACK,
// for repos that never cut GitHub Releases (the term-coder workflow: commit +
// push, the version in app.json changes), is the repo's app.json version on the
// default branch, fetched CACHE-BUSTED (raw.githubusercontent.com/…/main/
// app.json?<nonce>) so the CDN never serves a stale copy. An update is offered
// ONLY when the latest version is strictly NEWER than the installed one
// (compareVersions > 0) — a downgrade is never offered. For repos without
// releases the .aip is REBUILT from the repo's file tree (git/trees + raw
// files, zipped with the injected buildAip).
//
// The cache backs off on rate-limit/error ONLY. It NEVER serves a cached
// version as the current version across checks — every check re-fetches the
// live source so a freshly-pushed version surfaces immediately. When a check
// fails (GitHub 403 rate limit, 5xx, or a network throw), the error is cached
// for a short backoff window so the Library's per-load checks don't hammer a
// rate-limited or unreachable API; once the window expires the check retries.
//
// The module is split into two halves:
//   • PURE comparison/parsing helpers (parseGithubRepo, parseLatestRelease,
//     findAipAsset, compareVersions, isUpdateAvailable, makeSnapshot,
//     parseRepoAppJson, isAppJsonUpdateAvailable, makeAppJsonSnapshot,
//     parseRepoTree) — no imports, no I/O, so they unit-test cleanly (see
//     aipUpdateCheck.test.ts) like src/code/turn/*.ts.
//   • Network helpers (checkLatestRelease, checkRepoAppJson, their cached
//     wrappers, checkAipUpdate, downloadReleaseAsset, downloadRepoAip,
//     updateAppFromRelease, updateAppFromRepo) — thin wrappers that hit the
//     public GitHub API + raw.githubusercontent.com + the Rust download_url
//     command, with an error-backoff cache (GitHub unauthenticated = 60 req/hr).
//
// Why two download paths:
//   • The release CHECK (api.github.com) and the app.json + repo-file fetches
//     (raw.githubusercontent.com) are browser-fetchable — both hosts send
//     Access-Control-Allow-Origin: *, the same path checkGitHubRepo in
//     appStoreData.ts already relies on. So they use `fetch`.
//   • The release-asset .aip DOWNLOAD is NOT browser-fetchable: the asset URL
//     302-redirects to objects.githubusercontent.com, which sends NO
//     Access-Control-Allow-Origin (and the 302 breaks the CORS preflight). So
//     downloadReleaseAsset goes through the Rust `download_url` command
//     (follows the redirect, returns base64 bytes). The Rust bridge is injected
//     as a function argument so this module stays import-free and unit-testable.

// ── Types ────────────────────────────────────────────────────────────────────

export interface ReleaseAsset {
    /** The asset file name (e.g. "my-app-1.2.aip"). */
    name: string;
    /** GitHub's download URL — https://github.com/<owner>/<repo>/releases/download/<tag>/<file>. */
    url: string;
}

/** A release's identity, as fetched live from GitHub. */
export interface RepoReleaseInfo {
    /** GitHub's stable per-release id (globally unique; never reused). */
    id: number | null;
    /** The release tag_name (e.g. "v1.2"). */
    tag: string | null;
    /** The release published_at (ISO 8601). */
    publishedAt: string | null;
    /** The commit the release points at (target_commitish — a branch or sha). */
    commitSha: string | null;
    /** The release's downloadable assets. */
    assets: ReleaseAsset[];
}

/** A snapshot of the repo's latest release taken at install/update time and
 *  stored on the ExternalAppRecord so a later check can detect a change. */
export interface InstallSnapshot {
    /** The repo URL the app was installed from (https://github.com/<owner>/<repo>). */
    repoUrl: string;
    releaseId: number | null;
    releaseTag: string | null;
    releasePublishedAt: string | null;
    commitSha: string | null;
    /** The repo app.json version at install/update time (app.json-driven repos
     *  that never cut GitHub Releases). Null for release-driven installs. */
    appJsonVersion: string | null;
    /** The default branch the app.json was read from ("main" or "master"). */
    appJsonBranch: string | null;
    /** Epoch ms when the snapshot was taken. */
    snapshotAt: number;
}

// ── Error formatting ──────────────────────────────────────────────────────────

/** Turn ANY thrown value into a readable, user-facing message. Tauri's invoke
 *  rejects with a plain STRING (the Rust Err(String)), not an Error — so
 *  `(err as Error).message` on a string rejection is `undefined` and the UI
 *  showed "Update failed: undefined" while the real cause ("Download failed
 *  (HTTP 404).") was thrown away. This handles Error, string, {message}, and
 *  anything else, and logs the full raw error (stack, status, body) so a
 *  failure always has a diagnosable cause in the console AND in the rolling
 *  log file (RC-8 — there was no ChatOSS log to read after a failure). */
export const describeError = (err: unknown): string => {
    console.error('[chatoss] update/install failed:', err);
    let message: string;
    if (err instanceof Error) {
        message = err.message;
    } else if (typeof err === 'string') {
        message = err;
    } else if (err && typeof err === 'object' && typeof (err as { message?: unknown }).message === 'string') {
        message = (err as { message: string }).message;
    } else {
        try {
            message = JSON.stringify(err);
        } catch {
            message = String(err);
        }
    }
    if (!message || message.trim() === '') {
        message = 'an unknown error occurred (see the console for details)';
    }
    // RC-8: the failure lands in the rolling log file too, so a failed update
    // is diagnosable after the fact.
    try {
        void import('./chatossLog').then(({ chatossLog }) => chatossLog(`update/install failed: ${message}`));
    } catch {
        // never let logging break the error path
    }
    return message;
};

/** Normalize ANY thrown value into an Error carrying a readable message plus
 *  the original as `cause` — the "Update failed: undefined" fix at the throw
 *  site (RC-8). */
export const toErrorWithCause = (err: unknown, context: string): Error => {
    const message = describeError(err);
    const error = new Error(`${context}: ${message}`);
    if (err instanceof Error) {
        (error as Error & { cause?: unknown }).cause = err;
    }
    return error;
};

// ── Pure: URL + JSON parsing ─────────────────────────────────────────────────

/** Parse a canonical https://github.com/<owner>/<repo> URL into owner+repo.
 *  Returns null for anything that isn't exactly that shape (matches the store's
 *  parseRepoUrl contract). Pure. */
export const parseGithubRepo = (repoUrl: string): { owner: string; repo: string } | null => {
    const trimmed = (repoUrl ?? '').trim();
    let url: URL;
    try {
        url = new URL(trimmed);
    } catch {
        return null;
    }
    if (url.protocol !== 'https:') return null;
    const host = url.hostname.toLowerCase();
    if (host !== 'github.com' && !host.endsWith('.github.com')) return null;
    const parts = url.pathname.split('/').filter(Boolean);
    if (parts.length !== 2) return null;
    const [owner, repo] = parts;
    if (!owner || !repo) return null;
    return { owner, repo };
};

/** Normalize a git remote URL — exactly the forms `git remote get-url origin`
 *  can print — into the canonical https://github.com/<owner>/<repo> the update
 *  checker speaks:
 *    • https://github.com/owner/repo(.git)
 *    • git@github.com:owner/repo.git          (scp-like SSH syntax)
 *    • ssh://git@github.com/owner/repo.git     (and git:// / git+ssh://)
 *  Returns null for anything that is NOT a github.com <owner>/<repo> — GitLab,
 *  Bitbucket, local paths, bare remote names — because only GitHub repos can be
 *  update-checked (the caller records nothing rather than something wrong).
 *  Pure. */
export const githubUrlFromRemote = (remote: string): string | null => {
    const trimmed = (remote ?? '').trim();
    if (!trimmed) return null;
    // scp-like syntax (git@github.com:owner/repo.git). The user part excludes
    // '/', which is what keeps "ssh://git@github.com/..." out of this branch —
    // that form is handled by the URL branch below.
    const scp = trimmed.match(/^[^@/]+@([^:/]+):(.+)$/);
    let httpsish: string;
    if (scp) {
        httpsish = `https://${scp[1]}/${scp[2]}`;
    } else if (/^(ssh|git|git\+ssh):\/\//i.test(trimmed)) {
        try {
            const url = new URL(trimmed);
            httpsish = `https://${url.hostname}${url.pathname}`;
        } catch {
            return null;
        }
    } else {
        httpsish = trimmed;
    }
    // Trailing slash then a .git suffix — both are common in remotes and absent
    // from the canonical URL. parseGithubRepo then applies the exact
    // github.com/<owner>/<repo> contract (https only, two path segments).
    const cleaned = httpsish.replace(/\/+$/, '').replace(/\.git$/i, '');
    const parsed = parseGithubRepo(cleaned);
    return parsed ? `https://github.com/${parsed.owner}/${parsed.repo}` : null;
};

const asString = (v: unknown): string | null =>
    typeof v === 'string' && v.length > 0 ? v : null;

const asNumber = (v: unknown): number | null =>
    typeof v === 'number' && Number.isFinite(v) ? v : null;

/** Parse the JSON returned by GET /repos/<owner>/<repo>/releases/latest into a
 *  RepoReleaseInfo. Returns null if the shape isn't a release (e.g. a 404 body).
 *  Pure. */
export const parseLatestRelease = (json: unknown): RepoReleaseInfo | null => {
    if (!json || typeof json !== 'object') return null;
    const obj = json as Record<string, unknown>;
    const tag = asString(obj.tag_name);
    // A release always has a tag_name; without it this isn't a release object.
    if (tag === null) return null;
    const rawAssets = Array.isArray(obj.assets) ? obj.assets : [];
    const assets: ReleaseAsset[] = [];
    for (const a of rawAssets) {
        if (!a || typeof a !== 'object') continue;
        const asset = a as Record<string, unknown>;
        const name = asString(asset.name);
        const url = asString(asset.browser_download_url);
        if (name && url) assets.push({ name, url });
    }
    return {
        id: asNumber(obj.id),
        tag,
        publishedAt: asString(obj.published_at),
        commitSha: asString(obj.target_commitish),
        assets,
    };
};

/** Find the installable archive asset from a release's assets. A .aip IS a zip
 *  renamed, so both .aip and .zip assets are installable (publishers upload a
 *  .zip copy of the same archive for the update flow). Prefers a .aip asset
 *  (the canonical archive — a release may also carry unrelated zips); among
 *  several of the same kind, prefers one whose base name contains the app's
 *  slug (a best-effort heuristic — exact id/name matching is hard without the
 *  manifest). Returns null if no .aip/.zip asset exists. Pure. */
export const findAipAsset = (assets: ReleaseAsset[], appSlug?: string): ReleaseAsset | null => {
    const installable = assets.filter((a) => /\.(aip|zip)$/i.test(a.name));
    if (installable.length === 0) return null;
    // Prefer .aip over .zip: the .aip is the canonical archive; a .zip copy is
    // the same bytes renamed, but a release may also carry unrelated zips.
    const aips = installable.filter((a) => /\.aip$/i.test(a.name));
    const pool = aips.length > 0 ? aips : installable;
    if (pool.length === 1) return pool[0];
    if (appSlug) {
        const slug = appSlug.toLowerCase();
        const match = pool.find((a) => a.name.toLowerCase().includes(slug));
        if (match) return match;
    }
    return pool[0];
};

// ── Pure: repo app.json version (the PRIMARY update signal) ──────────────────
//
// Many publishers (e.g. pagecow/term-coder) never cut GitHub Releases — the
// version lives in the repo's app.json on the default branch and changes on
// every commit+push. The checker therefore compares the repo's app.json
// `version` against the INSTALLED app's manifest version, and only falls back
// to the releases/latest check when the app.json fetch fails.

/** The repo's app.json manifest, as read from the default branch. */
export interface RepoAppJson {
    /** The manifest version field (e.g. "1.16.0"). */
    version: string;
    /** The branch it was read from ("main" or "master"). */
    branch: string;
}

/** Parse the JSON returned by raw.githubusercontent.com/…/app.json into its
 *  version. Returns null when the body has no string `version` field. Pure. */
export const parseRepoAppJson = (json: unknown): { version: string } | null => {
    if (!json || typeof json !== 'object') return null;
    const version = (json as Record<string, unknown>).version;
    return typeof version === 'string' && version.length > 0 ? { version } : null;
};

/** Parse a semver-ish version string ("1.18.2", "v1.18.2", "1.18.2-beta.1") into
 *  its leading numeric dot-parts, ignoring any pre-release/build suffix (the
 *  part after the first '-' or '+') and any non-numeric suffix on a part.
 *  Returns [] for an empty/unparseable string. Pure. */
const parseVersionParts = (v: string): number[] => {
    let cleaned = v.trim().replace(/^v/i, '');
    if (cleaned.length === 0) return [];
    // Drop any pre-release / build suffix ("1.18.2-beta.1" → "1.18.2") so the
    // suffix's own dot-parts don't leak in as version parts.
    const suffix = cleaned.search(/[-+]/);
    if (suffix >= 0) cleaned = cleaned.slice(0, suffix);
    if (cleaned.length === 0) return [];
    const parts = cleaned.split('.');
    const nums: number[] = [];
    for (const part of parts) {
        // Keep only the leading digits of each part ("2" → 2, "" → stop).
        const match = part.match(/^(\d+)/);
        if (!match) break;
        nums.push(Number(match[1]));
    }
    return nums;
};

/** Compare two version strings semver-style. Strips a leading "v" and compares
 *  the numeric dot-parts left to right (missing parts count as 0). Returns -1
 *  when `a` is older, 0 when equal, 1 when `a` is newer. A missing/empty
 *  version sorts BEFORE any real version, so an absent installed version always
 *  reads as older than a real repo version. Pre-release suffixes ("-beta.1")
 *  are ignored — only the numeric core is compared. Pure.
 *
 *  This is the helper that powers the no-downgrade rule: an update is offered
 *  only when compareVersions(latest, installed) > 0. */
export const compareVersions = (
    a: string | undefined | null,
    b: string | undefined | null,
): number => {
    const pa = a && a.length > 0 ? parseVersionParts(a) : [];
    const pb = b && b.length > 0 ? parseVersionParts(b) : [];
    if (pa.length === 0 && pb.length === 0) return 0;
    // An unparseable/missing version sorts before a parseable one.
    if (pa.length === 0) return -1;
    if (pb.length === 0) return 1;
    const len = Math.max(pa.length, pb.length);
    for (let i = 0; i < len; i += 1) {
        const x = pa[i] ?? 0;
        const y = pb[i] ?? 0;
        if (x < y) return -1;
        if (x > y) return 1;
    }
    return 0;
};

/** Strip a leading "v" from a release tag so "v1.18.2" compares as "1.18.2".
 *  Returns the trimmed tag (or null) — never throws. Pure. */
const stripLeadingV = (tag: string | null | undefined): string | null => {
    if (!tag) return null;
    const trimmed = tag.trim().replace(/^v/i, '');
    return trimmed.length > 0 ? trimmed : null;
};

/** Does the repo's app.json version represent an UPDATE over the installed
 *  manifest version? Only a STRICTLY NEWER version counts — a downgrade (the
 *  publisher pushed an older app.json, or the CDN served a stale one) must NEVER
 *  be offered as an update. A missing/empty repo version is "no update"
 *  (nothing to compare against); a missing installed version is treated as
 *  older than any real repo version. Pure. */
export const isAppJsonUpdateAvailable = (
    installedVersion: string | undefined,
    repoVersion: string | null,
): boolean => {
    const repo = repoVersion && repoVersion.length > 0 ? repoVersion : null;
    if (repo === null) return false; // nothing to compare against
    return compareVersions(repo, installedVersion) > 0;
};

// ── Pure: comparison ─────────────────────────────────────────────────────────

/** Does the current latest release differ from the install snapshot?
 *
 *  Compares four signals, any one of which flipping counts as an update:
 *    1. release id (the most reliable — globally unique, never reused),
 *    2. tag_name (the common case: a new version tag),
 *    3. published_at (catches a re-published same-tag release),
 *    4. target_commitish (catches a re-tagged release pointing elsewhere).
 *
 *  Missing fields are skipped (older installs may have partial snapshots), so a
 *  snapshot with only a tag still detects a tag change. Returns false when the
 *  snapshot is absent or no signal differs. Pure. */
export const isUpdateAvailable = (
    snapshot: InstallSnapshot | undefined,
    current: RepoReleaseInfo,
): boolean => {
    if (!snapshot) return false;
    if (snapshot.releaseId != null && current.id != null && snapshot.releaseId !== current.id) return true;
    if (snapshot.releaseTag != null && current.tag != null && snapshot.releaseTag !== current.tag) return true;
    if (
        snapshot.releasePublishedAt != null &&
        current.publishedAt != null &&
        snapshot.releasePublishedAt !== current.publishedAt
    ) {
        return true;
    }
    if (snapshot.commitSha != null && current.commitSha != null && snapshot.commitSha !== current.commitSha) {
        return true;
    }
    return false;
};

/** Stamp an install snapshot from the release we just installed/checked.
 *  Uses Date.now() for the timestamp; everything else is pure. */
export const makeSnapshot = (repoUrl: string, release: RepoReleaseInfo): InstallSnapshot => ({
    repoUrl,
    releaseId: release.id,
    releaseTag: release.tag,
    releasePublishedAt: release.publishedAt,
    commitSha: release.commitSha,
    appJsonVersion: null,
    appJsonBranch: null,
    snapshotAt: Date.now(),
});

/** Stamp an install snapshot from the repo app.json we just installed/checked
 *  (the app.json-driven path — repos without GitHub Releases). */
export const makeAppJsonSnapshot = (repoUrl: string, appJson: RepoAppJson): InstallSnapshot => ({
    repoUrl,
    releaseId: null,
    releaseTag: null,
    releasePublishedAt: null,
    commitSha: null,
    appJsonVersion: appJson.version,
    appJsonBranch: appJson.branch,
    snapshotAt: Date.now(),
});

// ── Network: GitHub release check (api.github.com — CORS-open) ───────────────

const GH_ACCEPT = 'application/vnd.github+json';

/** The outcome of a live release check, distinguishing the three cases the UI
 *  must treat differently:
 *    • ok    — a release exists (carries the parsed RepoReleaseInfo),
 *    • none  — the repo exists but has NO releases yet (GitHub 404s
 *              /releases/latest) — "no updates", NOT an error,
 *    • error — network failure, rate limit, or an unparseable body. */
export type ReleaseCheck =
    | { status: 'ok'; release: RepoReleaseInfo }
    | { status: 'none' }
    | { status: 'error' };

/** Fetch the repo's latest (non-prerelease, non-draft) release from the public
 *  GitHub API. A 404 (no releases yet) is reported as { status: 'none' } — the
 *  caller must NOT treat it as an error. api.github.com sends
 *  Access-Control-Allow-Origin: * — the same path checkGitHubRepo in
 *  appStoreData.ts relies on — so this works from the webview. The browser
 *  sends its own User-Agent automatically. `fetchFn` is injectable for tests. */
export const checkLatestRelease = async (
    repoUrl: string,
    fetchFn: typeof fetch = globalThis.fetch.bind(globalThis),
): Promise<ReleaseCheck> => {
    const parsed = parseGithubRepo(repoUrl);
    if (!parsed) return { status: 'error' };
    const path = `https://api.github.com/repos/${encodeURIComponent(parsed.owner)}/${encodeURIComponent(
        parsed.repo,
    )}/releases/latest`;
    try {
        const res = await fetchFn(path, { headers: { Accept: GH_ACCEPT } });
        if (res.status === 404) return { status: 'none' }; // repo has no releases yet
        if (!res.ok) return { status: 'error' }; // 403 rate limit / 5xx / unreachable
        const release = parseLatestRelease(await res.json());
        return release ? { status: 'ok', release } : { status: 'error' };
    } catch {
        return { status: 'error' };
    }
};

/** Fetch the repo's latest release. Returns null on a network error, a 404 (no
 *  releases yet), or any other non-OK response. Kept as a thin wrapper over
 *  checkLatestRelease for callers that only need the release itself. */
export const fetchLatestRelease = async (repoUrl: string): Promise<RepoReleaseInfo | null> => {
    const result = await checkLatestRelease(repoUrl);
    return result.status === 'ok' ? result.release : null;
};

// ── Error-backoff cache (rate-limit / network-failure backoff ONLY) ──────────
//
// Every check re-fetches the LIVE source so a freshly-pushed version surfaces
// immediately — a cached 'ok'/'none' is NEVER served as the current version
// across checks (that was the stale-version bug: the Library showed 1.18.1
// cached from an earlier commit while the repo was already at 1.18.2). The
// cache is used ONLY to back off when a check FAILS: a GitHub 403 (rate limit),
// a 5xx, or a network throw is remembered for ERROR_BACKOFF_MS so the Library's
// per-load checks don't hammer a rate-limited or unreachable API. Within the
// backoff window the cached 'error' is returned WITHOUT hitting the network;
// once it expires the check retries. 'ok' and 'none' are never cached.

/** Minimal storage shape (localStorage in the app; a fake in tests). */
export interface AipCacheStore {
    get(key: string): string | null;
    set(key: string, value: string): void;
}

const AIP_UPDATE_CACHE_KEY = 'chatoss.aipUpdateCache.v1';
/** How long a failed check suppresses a retry (rate-limit / error backoff). */
const ERROR_BACKOFF_MS = 60_000;
const CACHE_PRUNE_MS = 7 * 24 * 60 * 60_000;

interface CacheEntry {
    /** Only 'error' results are cached (for backoff). Kept as a union so the
     *  on-disk shape stays forward-compatible with older entries. */
    status: 'ok' | 'none' | 'error';
    release: RepoReleaseInfo | null;
    checkedAt: number;
}

const memoryCache = new Map<string, CacheEntry>();
const appJsonMemoryCache = new Map<string, AppJsonCacheEntry>();

/** Clear the in-memory AND disk caches (tests; also harmless to call in the
 *  app). The "Check for updates" button calls this so a rate-limited / errored
 *  check retries on demand instead of waiting out the backoff window — so it
 *  must drop the disk (localStorage) error-backoff entries too, not just the
 *  in-memory ones. */
export const clearAipUpdateCache = (): void => {
    memoryCache.clear();
    appJsonMemoryCache.clear();
    const store = defaultCacheStore();
    if (store) {
        try {
            store.set(AIP_UPDATE_CACHE_KEY, '{}');
            store.set(AIP_APPJSON_CACHE_KEY, '{}');
        } catch {
            // storage disabled — the memory clear above is enough
        }
    }
};

const defaultCacheStore = (): AipCacheStore | null => {
    try {
        if (typeof localStorage !== 'undefined') {
            // Adapt Storage's getItem/setItem to the AipCacheStore shape.
            return {
                get: (key) => localStorage.getItem(key),
                set: (key, value) => localStorage.setItem(key, value),
            };
        }
    } catch {
        // storage disabled — cache degrades to memory-only
    }
    return null;
};

const readDiskCache = (store: AipCacheStore): Record<string, CacheEntry> => {
    try {
        const parsed: unknown = JSON.parse(store.get(AIP_UPDATE_CACHE_KEY) ?? '{}');
        return parsed && typeof parsed === 'object' ? (parsed as Record<string, CacheEntry>) : {};
    } catch {
        return {};
    }
};

const writeDiskCache = (store: AipCacheStore, cache: Record<string, CacheEntry>): void => {
    try {
        store.set(AIP_UPDATE_CACHE_KEY, JSON.stringify(cache));
    } catch {
        // quota — memory cache still covers this session
    }
};

/** Is a cached 'error' entry still within its backoff window? */
const errorBackoffFresh = (entry: { status: string; checkedAt: number } | undefined, now: number): boolean =>
    entry !== undefined && entry.status === 'error' && now - entry.checkedAt < ERROR_BACKOFF_MS;

/** checkLatestRelease with an error-backoff cache. `opts` is injectable for
 *  tests (fetchFn, store, now). A SUCCESSFUL check ('ok'/'none') is NEVER
 *  served from cache — every call re-fetches the live release so a newly
 *  published release surfaces immediately. Only a FAILED check ('error') is
 *  cached, for ERROR_BACKOFF_MS, so a rate-limited or unreachable API isn't
 *  hammered on every Library load; within the window the cached error is
 *  returned without hitting the network. */
export const checkLatestReleaseCached = async (
    repoUrl: string,
    opts: { fetchFn?: typeof fetch; store?: AipCacheStore; now?: () => number } = {},
): Promise<ReleaseCheck> => {
    const store = opts.store ?? defaultCacheStore();
    const now = opts.now ?? Date.now;
    const key = repoUrl.trim();
    const t = now();

    // Backoff only: a recent 'error' is returned without hitting the network.
    const mem = memoryCache.get(key);
    if (errorBackoffFresh(mem, t)) return { status: 'error' };
    if (store) {
        const disk = readDiskCache(store)[key];
        if (errorBackoffFresh(disk, t)) {
            memoryCache.set(key, disk);
            return { status: 'error' };
        }
    }

    const result = await checkLatestRelease(repoUrl, opts.fetchFn ?? globalThis.fetch.bind(globalThis));
    if (result.status === 'error') {
        // Cache the failure for backoff. 'ok'/'none' are intentionally NOT
        // cached — the next check re-fetches so a new version is never hidden
        // behind a stale cached result.
        const entry: CacheEntry = { status: 'error', release: null, checkedAt: now() };
        memoryCache.set(key, entry);
        if (store) {
            const cache = readDiskCache(store);
            // Prune long-dead entries so the cache can't grow unbounded.
            for (const [k, e] of Object.entries(cache)) {
                if (now() - e.checkedAt > CACHE_PRUNE_MS) delete cache[k];
            }
            cache[key] = entry;
            writeDiskCache(store, cache);
        }
    } else {
        // A successful result clears any stale error-backoff entry so the next
        // check isn't suppressed by an old failure.
        memoryCache.delete(key);
        if (store) {
            const cache = readDiskCache(store);
            if (cache[key]) {
                delete cache[key];
                writeDiskCache(store, cache);
            }
        }
    }
    return result;
};

// ── Network: repo app.json check (raw.githubusercontent.com — CORS-open) ─────
//
// The FALLBACK update signal (used when the repo has no GitHub Releases).
// raw.githubusercontent.com serves the default branch's app.json with
// Access-Control-Allow-Origin: * (verified live), so this works from the
// webview with plain fetch — no Rust bridge needed, and raw fetches don't count
// against the api.github.com 60 req/hr quota. The URL is CACHE-BUSTED with a
// per-call nonce (?t=<ts>) so raw.githubusercontent.com's CDN never serves a
// stale app.json from an earlier commit — the bug that left the Library showing
// 1.18.1 while the repo was already at 1.18.2.

/** The outcome of a live app.json check:
 *    • ok    — the repo's app.json was read (carries version + branch),
 *    • none  — neither main nor master has an app.json (not an error),
 *    • error — network failure or an unparseable body. */
export type AppJsonCheck =
    | { status: 'ok'; appJson: RepoAppJson }
    | { status: 'none' }
    | { status: 'error' };

/** Fetch the repo's app.json from the default branch — `main` first, falling
 *  back to `master` when main 404s (older repos). A 404 on BOTH branches is
 *  { status: 'none' } — the caller treats that as "up to date" (nothing to
 *  compare against). The raw URL is cache-busted so the CDN serves the current
 *  app.json, not a stale copy. */
export const checkRepoAppJson = async (
    repoUrl: string,
    fetchFn: typeof fetch = globalThis.fetch.bind(globalThis),
): Promise<AppJsonCheck> => {
    const parsed = parseGithubRepo(repoUrl);
    if (!parsed) return { status: 'error' };
    const rawBase = `https://raw.githubusercontent.com/${encodeURIComponent(parsed.owner)}/${encodeURIComponent(
        parsed.repo,
    )}`;
    // A per-call nonce bypasses raw.githubusercontent.com's CDN cache so a
    // freshly-pushed app.json version is read immediately.
    const bust = `?t=${Date.now()}`;
    for (const branch of ['main', 'master']) {
        try {
            const res = await fetchFn(`${rawBase}/${encodeURIComponent(branch)}/app.json${bust}`);
            if (res.status === 404) continue; // try the other branch
            if (!res.ok) return { status: 'error' };
            const version = parseRepoAppJson(await res.json());
            if (!version) return { status: 'error' };
            return { status: 'ok', appJson: { version: version.version, branch } };
        } catch {
            return { status: 'error' };
        }
    }
    return { status: 'none' };
};

// ── Error-backoff cache for the app.json check (separate namespace) ──────────
//
// Same backoff-only policy as the release check: a successful app.json read is
// NEVER served from cache (the next check re-fetches the live, cache-busted
// app.json), and only a FAILED check is cached for ERROR_BACKOFF_MS so the
// Library's per-load checks don't hammer an unreachable raw host.

const AIP_APPJSON_CACHE_KEY = 'chatoss.aipAppJsonCache.v1';

interface AppJsonCacheEntry {
    /** Only 'error' results are cached (for backoff). */
    status: 'ok' | 'none' | 'error';
    appJson: RepoAppJson | null;
    checkedAt: number;
}

const readAppJsonDiskCache = (store: AipCacheStore): Record<string, AppJsonCacheEntry> => {
    try {
        const parsed: unknown = JSON.parse(store.get(AIP_APPJSON_CACHE_KEY) ?? '{}');
        return parsed && typeof parsed === 'object' ? (parsed as Record<string, AppJsonCacheEntry>) : {};
    } catch {
        return {};
    }
};

const writeAppJsonDiskCache = (store: AipCacheStore, cache: Record<string, AppJsonCacheEntry>): void => {
    try {
        store.set(AIP_APPJSON_CACHE_KEY, JSON.stringify(cache));
    } catch {
        // quota — memory cache still covers this session
    }
};

/** Is a cached app.json 'error' entry still within its backoff window? */
const appJsonErrorBackoffFresh = (
    entry: { status: string; checkedAt: number } | undefined,
    now: number,
): boolean => entry !== undefined && entry.status === 'error' && now - entry.checkedAt < ERROR_BACKOFF_MS;

/** checkRepoAppJson with the same error-backoff cache as the release check: a
 *  successful read is never served from cache (re-fetched every call), only a
 *  failure is cached for ERROR_BACKOFF_MS. */
export const checkRepoAppJsonCached = async (
    repoUrl: string,
    opts: { fetchFn?: typeof fetch; store?: AipCacheStore; now?: () => number } = {},
): Promise<AppJsonCheck> => {
    const store = opts.store ?? defaultCacheStore();
    const now = opts.now ?? Date.now;
    const key = repoUrl.trim();
    const t = now();

    // Backoff only: a recent 'error' is returned without hitting the network.
    const mem = appJsonMemoryCache.get(key);
    if (appJsonErrorBackoffFresh(mem, t)) return { status: 'error' };
    if (store) {
        const disk = readAppJsonDiskCache(store)[key];
        if (appJsonErrorBackoffFresh(disk, t)) {
            appJsonMemoryCache.set(key, disk);
            return { status: 'error' };
        }
    }

    const result = await checkRepoAppJson(repoUrl, opts.fetchFn ?? globalThis.fetch.bind(globalThis));
    if (result.status === 'error') {
        const entry: AppJsonCacheEntry = { status: 'error', appJson: null, checkedAt: now() };
        appJsonMemoryCache.set(key, entry);
        if (store) {
            const cache = readAppJsonDiskCache(store);
            for (const [k, e] of Object.entries(cache)) {
                if (now() - e.checkedAt > CACHE_PRUNE_MS) delete cache[k];
            }
            cache[key] = entry;
            writeAppJsonDiskCache(store, cache);
        }
    } else {
        // A successful read clears any stale error-backoff entry.
        appJsonMemoryCache.delete(key);
        if (store) {
            const cache = readAppJsonDiskCache(store);
            if (cache[key]) {
                delete cache[key];
                writeAppJsonDiskCache(store, cache);
            }
        }
    }
    return result;
};

// ── The combined check the UI calls ───────────────────────────────────────────

/** The outcome of a full update check for one installed app:
 *    • update (source release) — the repo's latest release tag is a STRICTLY
 *      NEWER version than the installed manifest (the PRIMARY signal; the
 *      releases/latest API is not CDN-cached so the tag is always current),
 *    • update (source appJson) — the repo has NO releases, and its cache-busted
 *      app.json version is strictly newer than the installed version (the
 *      fallback for repos that never cut GitHub Releases, e.g. pagecow/term-coder),
 *    • none  — up to date (latest <= installed, or nothing to compare against),
 *    • error — both checks failed (offline / rate limit).
 *
 *  A DOWNGRADE is never an update: an update is offered only when the latest
 *  version compares strictly greater than the installed one. */
export type AipUpdateCheck =
    | { status: 'update'; source: 'appJson'; appJson: RepoAppJson }
    | { status: 'update'; source: 'release'; release: RepoReleaseInfo }
    | { status: 'none' }
    | { status: 'error' };

/** Check one installed app for updates. The releases/latest API is PRIMARY
 *  (api.github.com is not a CDN — the tag is always current, never a stale
 *  cached version); the cache-busted repo app.json is the FALLBACK for repos
 *  that have no GitHub Releases. Both halves re-fetch the live source every
 *  check (the cache backs off on error only), and an update is offered ONLY
 *  when the latest version is strictly newer than the installed one.
 *
 *  `snapshot` (the install baseline) is retained for API compatibility — the
 *  UI passes `record.installSnapshot` — but the update decision is now purely
 *  version-based (compareVersions), so it is not consulted here. */
export const checkAipUpdate = async (
    repoUrl: string,
    installedVersion: string | undefined,
    _snapshot: InstallSnapshot | undefined,
    opts: { fetchFn?: typeof fetch; store?: AipCacheStore; now?: () => number } = {},
): Promise<AipUpdateCheck> => {
    // PRIMARY: releases/latest (api.github.com — fresh, not CDN-cached).
    const releaseCheck = await checkLatestReleaseCached(repoUrl, opts);
    if (releaseCheck.status === 'ok') {
        // Compare the release tag's version to the installed one. Only a
        // strictly newer tag is an update — a downgrade or a re-tag of the same
        // version reads as "up to date".
        const latestVersion = stripLeadingV(releaseCheck.release.tag);
        return latestVersion !== null && compareVersions(latestVersion, installedVersion) > 0
            ? { status: 'update', source: 'release', release: releaseCheck.release }
            : { status: 'none' };
    }

    // FALLBACK: the repo has no releases (releaseCheck 'none') or the release
    // check failed (releaseCheck 'error'). Try the cache-busted repo app.json.
    const appJsonCheck = await checkRepoAppJsonCached(repoUrl, opts);
    if (appJsonCheck.status === 'ok') {
        return isAppJsonUpdateAvailable(installedVersion, appJsonCheck.appJson.version)
            ? { status: 'update', source: 'appJson', appJson: appJsonCheck.appJson }
            : { status: 'none' };
    }
    if (appJsonCheck.status === 'none') return { status: 'none' };

    // app.json errored. If the release check also errored, we couldn't check at
    // all → error. If the release check was 'none' (reliably no releases), the
    // app.json error is a transient raw-fetch issue but there's nothing to
    // update against → none.
    return releaseCheck.status === 'error' ? { status: 'error' } : { status: 'none' };
};

// ── Network: download the .aip asset (Rust — browser fetch is CORS-blocked) ───

/** A function that downloads a URL and returns its bytes as base64 (the shape
 *  of the Rust `download_url` command in lib/desktop.ts). Passed in so this
 *  module stays import-free and unit-testable. */
export type DownloadFn = (url: string) => Promise<string>;

/** Download a release asset's bytes. GitHub release assets live behind a 302
 *  to objects.githubusercontent.com, which sends no CORS headers, so this MUST
 *  go through the Rust download_url command (passed in as `downloadFn`), not
 *  browser fetch. Throws on any failure (propagated from the bridge). */
export const downloadReleaseAsset = async (
    assetUrl: string,
    downloadFn: DownloadFn,
): Promise<Uint8Array> => {
    const b64 = await downloadFn(assetUrl);
    const binary = atob(b64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
    return bytes;
};

// ── Update-in-place orchestration (Store Install + Library Update share it) ──

/** The dependencies updateAppFromRelease needs, injected so the function stays
 *  unit-testable without Vite/Tauri imports. In the app these are
 *  downloadUrlB64 (lib/desktop.ts), parseAipBytes (lib/aip.ts), and
 *  installExternalApp (lib/externalApps.ts). */
export interface UpdateFlowDeps<T> {
    /** Downloads a URL and returns its bytes as base64 (Rust download_url). */
    downloadFn: DownloadFn;
    /** Parses .aip zip bytes into the app's ParsedAip shape. */
    parseAip: (bytes: Uint8Array) => T;
    /** Installs (or updates in place) the parsed app, recording the source. */
    install: (parsed: T, source: { repoUrl: string; snapshot: InstallSnapshot }) => Promise<{ fresh: boolean }>;
    /** The parsed app's id (for the RC-8 snapshot/rollback). */
    appIdOf?: (parsed: T) => string;
    /** RC-8: capture the installed app's record + files BEFORE an update, so a
     *  failed update can roll back instead of stranding the app. */
    snapshot?: (appId: string) => { record: unknown; files: Record<string, Uint8Array> } | null;
    /** RC-8: restore the snapshot when the update fails. */
    rollback?: (appId: string, previous: { record: unknown; files: Record<string, Uint8Array> }) => Promise<boolean>;
}

/** Download the release's installable archive (.aip or .zip) and install it in
 *  place, stamping the install snapshot from THIS release so a later check
 *  compares against the version just installed (not the one before it). Throws
 *  when the release has no installable asset (the message links to the release
 *  page so the user can download manually) or the download/install fails.
 *  RC-8: the installed version is snapshotted first and restored on failure,
 *  and every thrown error is normalized to a readable message + cause. */
export const updateAppFromRelease = async <T>(
    repoUrl: string,
    release: RepoReleaseInfo,
    deps: UpdateFlowDeps<T>,
    appSlug?: string,
): Promise<{ fresh: boolean; assetName: string }> => {
    const asset = findAipAsset(release.assets, appSlug);
    if (!asset) {
        const releasePage = release.tag
            ? `${repoUrl}/releases/tag/${encodeURIComponent(release.tag)}`
            : `${repoUrl}/releases`;
        throw new Error(
            `This release has no installable .aip or .zip asset. Open the release page to download it manually: ${releasePage}`,
        );
    }
    const bytes = await downloadReleaseAsset(asset.url, deps.downloadFn);
    const parsed = deps.parseAip(bytes);
    const appId = deps.appIdOf?.(parsed) ?? null;
    const previous = appId ? (deps.snapshot?.(appId) ?? null) : null;
    try {
        const result = await deps.install(parsed, { repoUrl, snapshot: makeSnapshot(repoUrl, release) });
        return { fresh: result.fresh, assetName: asset.name };
    } catch (err) {
        // RC-8: roll the app back to its pre-update state, then surface a
        // normalized error (never "undefined").
        if (appId && previous && deps.rollback) {
            await deps.rollback(appId, previous).catch(() => undefined);
        }
        throw toErrorWithCause(err, 'Update failed');
    }
};

// ── Network: download the app from the repo's file tree (no releases) ────────
//
// Repos without GitHub Releases (the term-coder workflow: commit + push, the
// version lives in app.json) have no .aip asset to download. The .aip is
// REBUILT from the repo's files: list the default branch via the git/trees API
// (api.github.com — CORS-open, the same host checkLatestRelease already uses),
// fetch each file from raw.githubusercontent.com (CORS-open, verified live),
// and zip them with the injected buildAip (lib/aip.ts buildAipBytes). The
// resulting bytes parse exactly like a downloaded .aip.

/** One entry of the git/trees response (a blob or tree). */
export interface RepoTreeEntry {
    path: string;
    type: string;
    size: number | null;
}

/** Parse the JSON returned by GET /repos/<owner>/<repo>/git/trees/<branch>
 *  ?recursive=1 into its blob/tree entries. Returns null when the body has no
 *  `tree` array (e.g. a 404 body). Pure. */
export const parseRepoTree = (json: unknown): RepoTreeEntry[] | null => {
    if (!json || typeof json !== 'object') return null;
    const tree = (json as Record<string, unknown>).tree;
    if (!Array.isArray(tree)) return null;
    const entries: RepoTreeEntry[] = [];
    for (const item of tree) {
        if (!item || typeof item !== 'object') continue;
        const obj = item as Record<string, unknown>;
        const path = typeof obj.path === 'string' ? obj.path : null;
        const type = typeof obj.type === 'string' ? obj.type : null;
        if (!path || !type) continue;
        entries.push({
            path,
            type,
            size: typeof obj.size === 'number' && Number.isFinite(obj.size) ? obj.size : null,
        });
    }
    return entries;
};

/** Repo files that never belong in a rebuilt .aip. */
const isJunkRepoPath = (path: string): boolean =>
    path.startsWith('.git/') ||
    path.startsWith('.github/') ||
    path.startsWith('node_modules/') ||
    path.split('/').some((seg) => seg === '.DS_Store' || seg === '__MACOSX' || seg.startsWith('._')) ||
    path === '.gitignore' ||
    path === '.gitattributes';

/** The unpacked-size cap for a rebuilt .aip (mirrors lib/aip.ts's 20 MB). */
const MAX_REPO_AIP_BYTES = 20 * 1024 * 1024;

/** The dependencies downloadRepoAip needs, injected so this module stays
 *  import-free and unit-testable. In the app: globalThis.fetch and
 *  buildAipBytes (lib/aip.ts). */
export interface RepoAipDeps {
    /** Browser fetch — raw.githubusercontent.com and api.github.com are both
     *  CORS-open, so no Rust bridge is needed. */
    fetchFn: typeof fetch;
    /** Builds .aip zip bytes from path → bytes (lib/aip.ts buildAipBytes). */
    buildAip: (files: Record<string, Uint8Array>) => Uint8Array;
}

/** Download the repo's default-branch files and rebuild the .aip zip from
 *  them. The app.json's directory becomes the archive root (a repo that keeps
 *  the app in a subfolder still works — the same shared-root stripping
 *  parseAipBytes does). Throws readable errors on a missing app.json, a
 *  truncated tree, or an oversized repo. */
export const downloadRepoAip = async (
    repoUrl: string,
    branch: string,
    deps: RepoAipDeps,
): Promise<Uint8Array> => {
    const parsed = parseGithubRepo(repoUrl);
    if (!parsed) throw new Error('Not a GitHub repo URL.');
    const { owner, repo } = parsed;
    const treeUrl = `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(
        repo,
    )}/git/trees/${encodeURIComponent(branch)}?recursive=1`;
    const treeRes = await deps.fetchFn(treeUrl, { headers: { Accept: GH_ACCEPT } });
    if (!treeRes.ok) {
        throw new Error(`Could not list the repo's files (GitHub said ${treeRes.status}).`);
    }
    const treeJson: unknown = await treeRes.json();
    if (treeJson && typeof treeJson === 'object' && (treeJson as Record<string, unknown>).truncated === true) {
        throw new Error('This repo is too large to download as an app.');
    }
    const tree = parseRepoTree(treeJson);
    if (!tree) throw new Error('Could not read the repo file list from GitHub.');
    const blobs = tree.filter((entry) => entry.type === 'blob');

    // The app.json's directory is the archive root. Prefer a root-level
    // app.json; otherwise accept exactly one nested one (e.g. "my-app/app.json").
    const appJsonEntry =
        blobs.find((entry) => entry.path === 'app.json') ??
        blobs.find((entry) => entry.path.endsWith('/app.json'));
    if (!appJsonEntry) {
        throw new Error('This repo has no app.json — it is not a ChatOSS app.');
    }
    const rootPrefix = appJsonEntry.path === 'app.json' ? '' : appJsonEntry.path.slice(0, -'app.json'.length);

    const files: Record<string, Uint8Array> = {};
    let total = 0;
    for (const entry of blobs) {
        if (!entry.path.startsWith(rootPrefix)) continue;
        const rel = entry.path.slice(rootPrefix.length);
        if (!rel || isJunkRepoPath(rel) || /\.aip$/i.test(rel)) continue;
        const rawUrl = `https://raw.githubusercontent.com/${encodeURIComponent(owner)}/${encodeURIComponent(
            repo,
        )}/${encodeURIComponent(branch)}/${entry.path.split('/').map(encodeURIComponent).join('/')}`;
        const fileRes = await deps.fetchFn(rawUrl);
        if (!fileRes.ok) {
            throw new Error(`Could not download ${rel} from the repo (GitHub said ${fileRes.status}).`);
        }
        const bytes = new Uint8Array(await fileRes.arrayBuffer());
        total += bytes.length;
        if (total > MAX_REPO_AIP_BYTES) {
            throw new Error(
                `This repo unpacks to more than ${MAX_REPO_AIP_BYTES / 1024 / 1024} MB — the .aip limit. Trim large assets.`,
            );
        }
        files[rel] = bytes;
    }
    if (Object.keys(files).length === 0) {
        throw new Error('The repo has no app files to package.');
    }
    return deps.buildAip(files);
};

/** Download the repo's files, rebuild the .aip, and install it in place,
 *  stamping the install snapshot from the app.json we just read. The
 *  app.json-driven counterpart of updateAppFromRelease. RC-8: snapshots the
 *  installed version first and rolls back on failure. */
export const updateAppFromRepo = async <T>(
    repoUrl: string,
    appJson: RepoAppJson,
    deps: UpdateFlowDeps<T> & RepoAipDeps,
): Promise<{ fresh: boolean; version: string }> => {
    const bytes = await downloadRepoAip(repoUrl, appJson.branch, deps);
    const parsed = deps.parseAip(bytes);
    const appId = deps.appIdOf?.(parsed) ?? null;
    const previous = appId ? (deps.snapshot?.(appId) ?? null) : null;
    try {
        const result = await deps.install(parsed, { repoUrl, snapshot: makeAppJsonSnapshot(repoUrl, appJson) });
        return { fresh: result.fresh, version: appJson.version };
    } catch (err) {
        if (appId && previous && deps.rollback) {
            await deps.rollback(appId, previous).catch(() => undefined);
        }
        throw toErrorWithCause(err, 'Update failed');
    }
};

// ── Store Install strategy (release → repo rebuild → open the repo page) ──────
//
// The Store's Install button cascades through three strategies so it NEVER
// silently does nothing:
//   • release     — the repo's latest release has a .aip asset (the publisher's
//                   curated artifact; downloaded via the Rust bridge).
//   • repoRebuild — no installable release: the repo's app.json exists on the
//                   default branch, so the .aip is REBUILT from the repo's file
//                   tree (downloadRepoAip) — the path repos without GitHub
//                   Releases use (e.g. pagecow/term-coder).
//   • openRepo    — nothing installable (no release asset, no app.json): open
//                   the repo's GitHub page in the default browser instead.
//   • error       — BOTH checks failed (offline / rate limit): show the reason
//                   rather than pretending the repo has nothing to install.

/** The inputs pickInstallStrategy needs — the two live check outcomes. */
export interface InstallStrategyInput {
    /** The latest-release check outcome (null = not checked). */
    release: ReleaseCheck | null;
    /** The repo app.json check outcome (null = not checked). */
    appJson: AppJsonCheck | null;
    /** Optional app slug for picking among several .aip assets. */
    appSlug?: string;
}

/** The chosen install strategy, carrying the payload the caller needs. */
export type InstallPlan =
    | { strategy: 'release'; release: RepoReleaseInfo; asset: ReleaseAsset }
    | { strategy: 'repoRebuild'; appJson: RepoAppJson }
    | { strategy: 'openRepo' }
    | { strategy: 'error' };

/** Pick the Store install strategy from the two check outcomes. Pure. */
export const pickInstallStrategy = (input: InstallStrategyInput): InstallPlan => {
    const { release, appJson } = input;
    if (release?.status === 'ok') {
        const asset = findAipAsset(release.release.assets, input.appSlug);
        if (asset) return { strategy: 'release', release: release.release, asset };
    }
    if (appJson?.status === 'ok') return { strategy: 'repoRebuild', appJson: appJson.appJson };
    if (release?.status === 'error' && appJson?.status === 'error') return { strategy: 'error' };
    return { strategy: 'openRepo' };
};