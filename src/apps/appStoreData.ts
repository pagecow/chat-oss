// The ChatOSS App Store's data layer — v1, intentionally local-only.
//
// What the store DOES:
//   • Lists apps across 20 categories spanning every business function —
//     Developer Tools leads (ChatOSS is built for developers), then Design,
//     Product Management, Operations, Marketing, Sales, Customer Relations,
//     Data & Analytics, Finance, Human Resources, Legal & Compliance,
//     Security & IT, plus general Productivity, Writing & Notes, Reference &
//     Knowledge, Education, Business, Health & Fitness, Messaging (email /
//     team chat) and Religion (faith & spiritual study). No entertainment —
//     the healthy/wealthy/wise charter is enforced by the DeepSeek review.
//   • Records how many times each app's GitHub link has been clicked (popularity
//     is purely local click count — the spec: "based on how often a user clicks
//     on the github").
//   • Runs the DeepSeek V4.1 Flash review at publish time: the model gets the
//     submitted name/description/category + a live check of the GitHub repo
//     (existence + public) and decides approve / needs changes / reject against
//     the store's rules. Every review turn routes through the normal cloud
//     /api/chat proxy, so usage is charged to the signed-in ChatOSS account —
//     exactly as the spec requires ("Usage for the app review is charged to
//     your account").
//   • Persists the catalog + stats to an app-data JSON file so the store
//     survives restarts with no database or hosting cost.
//
// What the store deliberately does NOT do (v1):
//   • Host .aip files — publishers host their own release on GitHub; the store
//     links out (opens the DEFAULT browser, never in-app).
//   • Serve the catalog from a server — no backend to pay for.
//   • Expose any app-content browsing — the card opens the repo link in the
//     external browser, where the download lives.
//
// The two RULE layers (both enforced in code, mirrored in the AI prompt):
//   1. Structural rules (this module): link must be a github.com repo page;
//      the repo must exist and be public (live API check); text length caps.
//   2. Content rules (DeepSeek review): no security vulnerability red flags,
//      no NSFW pathway, no entertainment/social/companionship focus — the app
//      must serve a healthy / wealthy / wise purpose.

import { readAppData, writeAppData, hasDesktopBridge } from '../lib/desktop';
import { streamChat } from '../lib/ollama';
import { getCachedSession } from '../lib/cloud';
import {
    fetchApprovedStoreApps,
    publishStoreApp as publishToCloud,
    deleteStoreApp as deleteCloudStoreApp,
    bumpStoreClick,
    type DeleteResult,
    type PublishResult,
} from '../lib/storeCloud';

// ── Catalog shape ────────────────────────────────────────────────────────────

export interface StoreApp {
    id: string; // stable slug, e.g. "fitness-buddy"
    name: string;
    description: string;
    category: string; // one of STORE_CATEGORIES
    repoUrl: string; // https://github.com/<owner>/<repo> — the ONLY link kind allowed
    publishedAt: number;
    clicks: number;
    review: ReviewResult;
    /** The publisher's user id — present on rows fetched from the shared cloud
     *  catalog (set at publish time from the session), undefined on local-only
     *  records. The store shows Delete only when this matches the viewer. */
    authorId?: string;
    /** Where the row came from in the merged catalog — set by loadStoreApps,
     *  never persisted (saveStoreApps strips it). 'local' rows are this
     *  machine's own records (mid-publish / never pushed); 'cloud' rows are
     *  the shared catalog. */
    source?: 'cloud' | 'local';
}

export interface ReviewResult {
    decision: 'approved' | 'changes_needed' | 'rejected';
    verdict: string; // the AI's one-line verdict
    notes: string[]; // what to save before approval / why rejected
    model?: string; // the reviewing model's display name
    reviewedAt: number;
}

// Developer Tools leads the list — ChatOSS is built for developers, so the
// store's default browse + publish category is the one its audience lives in.
// The long-term charter is "every member of a business uses ChatOSS," so the
// list spans every business function (build, plan, go-to-market, run the
// company, analyze) plus general productivity/communication/learning/wellness
// buckets, and a Religion category so faith apps (Bible study, devotionals,
// church & ministry tools) are first-class listings too.
// Every category serves the "healthy, wealthy, and wise" charter: work,
// communicate, learn, stay well, or practice faith — never entertainment
// (enforced by the DeepSeek review).
export const STORE_CATEGORIES = [
    // Build
    'Developer Tools',
    'Design',
    // Plan & ship
    'Product Management',
    'Operations',
    // Go-to-market
    'Marketing',
    'Sales',
    'Customer Relations',
    // Run the company
    'Data & Analytics',
    'Finance',
    'Human Resources',
    'Legal & Compliance',
    'Security & IT',
    // Everyone — general productivity, learning & wellness
    'Productivity',
    'Writing & Notes',
    'Reference & Knowledge',
    'Education',
    'Business',
    'Health & Fitness',
    // Communication & faith — email clients and Slack-style team chat
    // (Messaging), and religion apps like Bible study, devotionals, and
    // church/ministry organization (Religion). Appended last so existing
    // listings and the rail order stay untouched.
    'Messaging',
    'Religion',
] as const;

export type StoreCategory = (typeof STORE_CATEGORIES)[number];

export const isStoreCategory = (value: string): value is StoreCategory =>
    (STORE_CATEGORIES as readonly string[]).includes(value);

export const DEFAULT_CATEGORY: StoreCategory = 'Developer Tools';

export const NAME_MAX = 60;
export const DESCRIPTION_MAX = 500;

// ── Local persistence (app-data file on desktop, localStorage in the browser
// preview — the analytics.ts pattern, so the store keeps working in dev) ──────

const STORE_FILE = 'app-store.json';
const STORE_LOCAL_KEY = 'chatoss.appStore.v1';

interface StoreFile {
    version: 1;
    apps: StoreApp[];
}

let fileCache: StoreFile | null = null;

const readFile = async (): Promise<StoreFile> => {
    if (fileCache) return fileCache;
    try {
        const raw = hasDesktopBridge()
            ? await readAppData(STORE_FILE)
            : localStorage.getItem(STORE_LOCAL_KEY);
        fileCache = raw ? (JSON.parse(raw) as StoreFile) : { version: 1, apps: [] };
    } catch {
        fileCache = { version: 1, apps: [] };
    }
    return fileCache;
};

const writeFile = async (next: StoreFile): Promise<void> => {
    fileCache = next;
    try {
        const json = JSON.stringify(next);
        if (hasDesktopBridge()) await writeAppData(STORE_FILE, json);
        else localStorage.setItem(STORE_LOCAL_KEY, json);
    } catch {
        // Best-effort: in-memory still works for the rest of the session.
    }
};

export const loadStoreApps = async (): Promise<StoreApp[]> => {
    // The cloud `store_apps` table is the single source of truth for the APPROVED
    // catalog — it is what makes a listing published on one machine appear on
    // every other machine. Local app-store.json keeps anything this user is
    // mid-publish on (changes_needed / rejected / pending — never pushed to the
    // cloud) so the author can still see and fix it, plus acts as the offline
    // fallback. Merge: global approved first, then local-only rows (deduped by
    // id; a row present in both uses the cloud copy so clicks/reviews stay fresh).
    //
    // Every row is tagged with its source ('cloud' | 'local') so the UI knows
    // whether a delete has to go through the shared catalog (and therefore needs
    // the publisher's session) or is just this machine's own record.
    const [cloud, file] = await Promise.all([fetchApprovedStoreApps(), readFile()]);
    const cloudIds = new Set(cloud.map((app) => app.id));

    // 🔴 Auto-migration (2026-08-17): any APPROVED app in the local file that
    // isn't in the cloud yet was published BEFORE the cloud-sync feature existed
    // (or while signed-out). Push it up now so it appears for every other user.
    // Best-effort + fire-and-forget: a failure (signed-out, network) just means
    // the app stays local-only until the next attempt — the load is never blocked.
    const toMigrate = file.apps.filter(
        (app) => app.review.decision === 'approved' && !cloudIds.has(app.id),
    );
    if (toMigrate.length > 0) {
        void Promise.all(toMigrate.map((app) => publishToCloud(app).catch(() => null)));
    }

    const localOnly = file.apps.filter((app) => !cloudIds.has(app.id));
    return [
        ...cloud.map((app): StoreApp => ({ ...app, source: 'cloud' })),
        ...localOnly.map((app): StoreApp => ({ ...app, source: 'local' })),
    ];
};

export const saveStoreApps = async (apps: StoreApp[]): Promise<void> => {
    // `source` is a load-time tag for ownership/delete — strip it so the file
    // keeps the plain wire shape it has always had.
    await writeFile({ version: 1, apps: apps.map(({ source: _source, ...rest }) => rest) });
};

/** Record a GitHub-link click (popularity). Persists locally AND bumps the
 *  shared cloud counter (best-effort) so trending reflects every user. */
export const recordStoreClick = async (appId: string): Promise<void> => {
    try {
        const file = await readFile();
        const next = file.apps.map((app) => (app.id === appId ? { ...app, clicks: app.clicks + 1 } : app));
        await writeFile({ version: 1, apps: next });
    } catch {
        // analytics-grade: a failed stat write must not break the click.
    }
    void bumpStoreClick(appId); // fire-and-forget; never throws
};

/**
 * Push an APPROVED app to the shared cloud catalog. Re-exported from
 * lib/storeCloud so the publish flow imports one store module. Requires a
 * signed-in session (the RLS insert policy is authenticated-only); returns
 * { ok: false, error: 'signed-out' } when there is no session so the UI can
 * show the right prompt instead of a generic error.
 */
export const publishStoreApp = async (app: StoreApp): Promise<PublishResult> => publishToCloud(app);

// ── Deleting a listing (publisher only) ──────────────────────────────────────

/**
 * Can this viewer delete the listing? Local records are this machine's own
 * submissions (they only ever got here from this install), cloud rows require
 * the viewer's user id to match the row's publisher. RLS enforces the same
 * rule server-side — this only decides whether the UI offers the button.
 */
export const canDeleteStoreApp = (app: StoreApp, viewerId: string | null): boolean =>
    app.source === 'local' || (!!app.authorId && app.authorId === viewerId);

export interface RemoveStoreResult {
    ok: boolean;
    /** 'sign-in-required' → a cloud listing needs a session to remove;
     *  'not-author' → the row belongs to another publisher;
     *  'network' → the shared catalog was unreachable. Only when ok=false. */
    error?: 'sign-in-required' | 'not-author' | 'network';
    /** The catalog minus the deleted listing (unchanged when ok=false). */
    apps: StoreApp[];
}

/** Test seam — production callers pass nothing. */
export interface RemoveStoreDeps {
    deleteCloud?: (appId: string) => Promise<DeleteResult>;
    hasSession?: () => boolean;
}

/**
 * Delete a listing you published: the shared cloud row AND this machine's
 * record. Cloud rows delete from the shared catalog FIRST — if that is refused
 * (not signed in / not the publisher / offline) nothing is removed and the
 * caller shows why, instead of the listing reappearing on the next refresh.
 * Local-only records (a submission that never reached the cloud) delete
 * locally; when signed in we also fire a best-effort cloud delete, because an
 * approved local row may have just been pushed by loadStoreApps' auto-migration
 * — ignoring failures, since the local record is always ours to remove.
 */
export const removeStoreApp = async (
    app: StoreApp,
    existing: StoreApp[],
    deps: RemoveStoreDeps = {},
): Promise<RemoveStoreResult> => {
    const deleteCloud = deps.deleteCloud ?? deleteCloudStoreApp;
    const hasSession = deps.hasSession ?? (() => getCachedSession() !== null);

    if (app.source === 'cloud') {
        const result = await deleteCloud(app.id);
        if (!result.ok) {
            return {
                ok: false,
                apps: existing,
                error: result.error === 'signed-out' ? 'sign-in-required' : result.error ?? 'network',
            };
        }
    } else if (hasSession()) {
        await deleteCloud(app.id).catch(() => null);
    }

    const remaining = existing.filter((other) => other.id !== app.id);
    await saveStoreApps(remaining);
    return { ok: true, apps: remaining };
};

// ── Input validation (the STRUCTURAL rules) ──────────────────────────────────

/** Parse + validate the exact URL the publish form accepts. */
export const parseRepoUrl = (raw: string): { repoUrl: string } | { error: string } => {
    const trimmed = (raw || '').trim();
    let url: URL;
    try {
        url = new URL(trimmed);
    } catch {
        return { error: 'That is not a valid link. Paste a GitHub repository page URL.' };
    }
    if (url.protocol !== 'https:') {
        return { error: 'Only https:// links are allowed.' };
    }
    const host = url.hostname.toLowerCase();
    if (host !== 'github.com' && !host.endsWith('.github.com')) {
        return { error: 'Only GitHub.com links are allowed — this keeps the store free of fake download sites and phishing links.' };
    }
    const parts = url.pathname.split('/').filter(Boolean);
    if (parts.length !== 2) {
        return { error: 'The link should point at a repository page — https://github.com/<owner>/<repo>.' };
    }
    // Strip extra/query/hash so the stored + verified + clicked URL is canonical.
    return { repoUrl: `https://github.com/${parts[0]}/${parts[1]}` };
};

export interface PublishInput {
    name: string;
    description: string;
    category: string;
    repoUrl: string;
}

/** The form-level checks, mirroring what the AI review verifies. */
export const validatePublishInput = (input: PublishInput): string | null => {
    if (!input.name.trim()) return 'Give your app a name.';
    if (input.name.trim().length > NAME_MAX) return `App names are capped at ${NAME_MAX} characters.`;
    if (!input.description.trim()) return 'Add a description of what the app does.';
    if (input.description.trim().length > DESCRIPTION_MAX) {
        return `Descriptions are capped at ${DESCRIPTION_MAX} characters.`;
    }
    if (!isStoreCategory(input.category)) return 'Pick a category from the list.';
    const parsedUrl = parseRepoUrl(input.repoUrl);
    return 'error' in parsedUrl ? parsedUrl.error : null;
};

// ── Live GitHub check (repo exists + is public) ──────────────────────────────

export interface RepoCheck {
    ok: boolean;
    reason: string;
    /** Human details only — the model gets no more than this, and only for a PUBLIC repo. */
    repoInfo: string;
}

const describeRepo = (json: Record<string, unknown>): string => {
    const name = typeof json.full_name === 'string' ? json.full_name : '';
    const desc = typeof json.description === 'string' && json.description ? json.description : 'no description';
    const stars = typeof json.stargazers_count === 'number' ? json.stargazers_count : 0;
    const lang = typeof json.language === 'string' && json.language ? json.language : 'unknown';
    const updated = typeof json.updated_at === 'string' ? json.updated_at.slice(0, 10) : '';
    const home =
        typeof json.homepage === 'string' && json.homepage && /^https:/i.test(json.homepage) ? json.homepage : '';
    const release = 'https://github.com/' + name + '/releases';
    return [
        `repo: ${name}`,
        `description: ${desc}`,
        `stars: ${stars}`,
        `language: ${lang}`,
        `last updated: ${updated || 'unknown'}`,
        home ? `homepage: ${home}` : '',
        `release page: ${release}`,
    ]
        .filter(Boolean)
        .join('\n');
};

/**
 * The api.github.com path for a canonical github.com repo URL, or null.
 * owner and repo are encoded SEPARATELY — encoding the joined "owner/repo"
 * string encodes the separator slash itself and GitHub 404s it (bug found
 * live: facebook/react → /repos/facebook%2Freact → 404).
 */
export const githubApiPath = (repoUrl: string): string | null => {
    const parsed = parseRepoUrl(repoUrl);
    if ('error' in parsed) return null;
    const [owner, repo] = parsed.repoUrl.slice('https://github.com/'.length).split('/');
    if (!owner || !repo) return null;
    return `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
};

/**
 * Live-verify the repo exists and is public via GitHub's public API (no key
 * needed for public repos). Returns friendly reasons so the publish UI and the
 * AI review share one source of truth.
 */
export const checkGitHubRepo = async (repoUrl: string): Promise<RepoCheck> => {
    const path = githubApiPath(repoUrl);
    if (!path) return { ok: false, reason: 'Only GitHub.com repository links are allowed.', repoInfo: '' };
    try {
        const response = await fetch(`https://api.github.com${path}`, {
            headers: { Accept: 'application/vnd.github+json' },
        });
        if (response.status === 404) {
            return {
                ok: false,
                reason: 'GitHub says that repository does not exist (or it is private). Make the repo public, then try again.',
                repoInfo: '',
            };
        }
        if (!response.ok) {
            return { ok: false, reason: `GitHub could not be reached (${response.status}). Try again in a moment.`, repoInfo: '' };
        }
        const json = (await response.json()) as Record<string, unknown>;
        if (json.private === true) {
            return { ok: false, reason: 'That repository is private. The store only lists public repos, so anyone can download the .aip.', repoInfo: '' };
        }
        return { ok: true, reason: '', repoInfo: describeRepo(json) };
    } catch {
        return { ok: false, reason: 'GitHub could not be reached. Check your connection and try again.', repoInfo: '' };
    }
};

// ── The DeepSeek V4.1 Flash review ────────────────────────────────────────────

/** The model the store always reviews with (runs on the paid cloud proxy). */
export const STORE_REVIEW_MODEL = 'deepseek/deepseek-v4.1-flash';
export const STORE_REVIEW_MODEL_NAME = 'DeepSeek V4.1 Flash';

export const REVIEW_SYSTEM = `You are the approval reviewer for the ChatOSS App Store. You approve, request changes to, or reject app submissions instantly.
Your review is binary-deterministic: reply ONLY with exactly one line in this exact form:
decision: <approved|changes_needed|rejected> | verdict: <one short sentence> | notes: <fix1; fix2; fix3>
Use "approved" when the app follows the rules and nothing needs to be saved before approval.
Use "changes_needed" when small fixes must be saved before approval — list each fix in notes (semicolon-separated).
Use "rejected" for hard violations. Never invent facts about the repo; if the GitHub info is missing, treat that as needing changes, not as evidence of violations.

THE STORE RULES (zero tolerance):
1. SECURITY: apps with security vulnerabilities or dangerous practices (stealing data, executing hidden commands, phishing, backdoors) must be rejected until fixed to standard.
2. NO NSFW: there can be no way to access NSFW content in the app. Any NSFW pathway is an instant rejection.
3. NO ENTERTAINMENT / SOCIAL MEDIA / AI COMPANIONSHIP or FRIENDSHIP: games, video/media entertainment, social networking, dating, or AI-bot friend/companion apps are rejected with zero tolerance. This is a place to work and learn, not to be entertained or be friends with an AI bot. Workplace communication is NOT social media: email clients and team chat / messaging tools (Slack-style) in the Messaging category are legitimate productivity apps — approve them; do not reject them as "social networking".
4. PURPOSE: the app must follow the "healthy, wealthy, or wise" principle — its purpose must be to be healthy, be more productive / do business, learn information, communicate at work, or support faith and spiritual life. Religion-category apps (scripture study, devotionals, prayer or reading plans, church and ministry organization) are legitimate listings and must never be rejected merely for their religious content. Anything else is rejected.`;

/** One parsed review, from the strict one-line format. */
export const parseReviewLine = (line: string): { verdict: string; notes: string[] } => {
    const decisionMatch = line.match(/decision:\s*(approved|changes_needed|rejected)/i);
    const verdictMatch = line.match(/verdict:\s*([^|]+)/i);
    const notesMatch = line.match(/notes:\s*([^|]*)/i);
    return {
        verdict: (verdictMatch?.[1] ?? decisionMatch?.[1] ?? '').trim(),
        notes: (notesMatch?.[1] ?? '')
            .split(';')
            .map((note) => note.trim())
            .filter(Boolean),
    };
};

export const parseReviewDecision = (line: string): ReviewResult['decision'] | null => {
    const match = line.match(/decision:\s*(approved|changes_needed|rejected)/i);
    return match ? (match[1].toLowerCase() as ReviewResult['decision']) : null;
};

export interface ReviewInput {
    name: string;
    description: string;
    category: string;
    repoUrl: string;
}

/**
 * Run the DeepSeek V4.1 Flash review through the standard cloud chat path — the
 * account is charged for it like any other cloud turn. The model sees ONLY
 * user-supplied fields + a live, verified check that the repo exists and is
 * public. Streams tokens to onToken for a live transcript.
 */
export const runStoreReview = async (
    input: ReviewInput,
    repo: RepoCheck,
    onToken: (text: string) => void,
): Promise<{ decision: ReviewResult['decision']; verdict: string; notes: string[] }> => {
    const prompt = [
        'Review this ChatOSS app submission against the store rules.',
        '',
        `APP NAME: ${input.name.trim()}`,
        `DESCRIPTION: ${input.description.trim()}`,
        `CATEGORY: ${input.category}`,
        `DOWNLOAD LINK (the app itself is hosted by the publisher, not the store): ${input.repoUrl}`,
        '',
        repo.ok
            ? `LIVE GITHUB CHECK: the repository exists and is PUBLIC.\n${repo.repoInfo}`
            : `LIVE GITHUB CHECK: the repository could NOT be verified (${repo.reason}).`,
        '',
        'Reply with exactly one line in the required format.',
    ].join('\n');

    let text = '';
    for await (const chunk of streamChat(
        {
            model: STORE_REVIEW_MODEL,
            messages: [
                { role: 'system', content: REVIEW_SYSTEM },
                { role: 'user', content: prompt },
            ],
            // Deterministic, cheap, and fast — the "instantly" of the spec.
            think: false,
        },
        undefined,
    )) {
        if (chunk.content) {
            text += chunk.content;
            onToken(text);
        }
    }
    const decision = parseReviewDecision(text) ?? (repo.ok ? 'changes_needed' : 'rejected');
    const { verdict, notes } = parseReviewLine(text);
    return {
        decision,
        verdict: verdict || (decision === 'approved' ? 'Approved.' : decision === 'rejected' ? 'Rejected.' : 'Needs changes before approval.'),
        notes,
    };
};

// ── Slugs + publish ──────────────────────────────────────────────────────────

const slugify = (value: string): string => {
    const base = value
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 40);
    return base || 'app';
};

const uniqueSlug = (existing: StoreApp[], name: string): string => {
    const base = slugify(name);
    const used = new Set(existing.map((app) => app.id));
    if (!used.has(base)) return base;
    let n = 2;
    while (used.has(`${base}-${n}`)) n += 1;
    return `${base}-${n}`;
};

/** Build the listing that becomes live the moment the AI approves. */
export const buildStoreApp = (
    input: PublishInput,
    review: { decision: ReviewResult['decision']; verdict: string; notes: string[] },
): StoreApp => {
    const parsedUrl = parseRepoUrl(input.repoUrl);
    return {
        id: uniqueSlug([], input.name),
        name: input.name.trim(),
        description: input.description.trim(),
        category: input.category,
        repoUrl: 'repoUrl' in parsedUrl ? parsedUrl.repoUrl : '',
        publishedAt: Date.now(),
        clicks: 0,
        review: {
            decision: review.decision,
            verdict: review.verdict,
            notes: review.notes,
            model: STORE_REVIEW_MODEL_NAME,
            reviewedAt: Date.now(),
        },
    };
};

/** Insert (or replace, on re-publish of the same link) a listing LOCALLY.
 *  This is the author's own record; the shared catalog is pushed separately by
 *  publishStoreApp() after a passing review. */
export const addStoreApp = async (app: StoreApp, existing: StoreApp[]): Promise<StoreApp[]> => {
    const id = uniqueSlug(existing, app.name);
    const record = { ...app, id };
    const rest = existing.filter((other) => other.repoUrl !== record.repoUrl);
    await saveStoreApps([record, ...rest]);
    return [record, ...rest];
};

// ── Popularity helpers (Reddit/GitHub-trending style) ────────────────────────

/** Raw popularity score: clicks + a half-life of recency (young apps aren't buried). */
export const popularityScore = (app: StoreApp): number => app.clicks + 1 / Math.pow(2, (Date.now() - app.publishedAt) / (7 * 24 * 60 * 60 * 1000));

export const popularApps = (apps: StoreApp[], limit = 8): StoreApp[] =>
    [...apps].sort((a, b) => popularityScore(b) - popularityScore(a)).slice(0, limit);

export const newestApps = (apps: StoreApp[], limit = 8): StoreApp[] =>
    [...apps].sort((a, b) => b.publishedAt - a.publishedAt).slice(0, limit);

/** Long-form "review" markdown for the app detail view — AI verdict + rules. */
export const reviewMarkdown = (app: StoreApp): string =>
    [
        `**${app.review.decision === 'approved' ? '✅ Approved' : app.review.decision === 'rejected' ? '⛔ Rejected' : '⚠️ Changes needed'}** — ${app.review.verdict}`,
        '',
        app.review.notes.length
            ? `**Reviewer notes**\n${app.review.notes.map((note) => `- ${note}`).join('\n')}`
            : '**Reviewer notes**\nNothing needs to be saved before approval.',
        '',
        `_Reviewed by ${app.review.model ?? 'the store AI'} — usage for app reviews is charged to your ChatOSS account._`,
    ].join('\n');
