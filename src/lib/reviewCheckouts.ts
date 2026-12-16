// PR-review checkouts: recognising them and remembering when they were last used.
//
// `pr_checkout` makes a detached worktree at `<project>/.chatoss/worktrees/pr-<n>-review`
// so the reviewer can read and run the author's code. Nothing ever retired one, so a
// reviewer who looked at thirty PRs left thirty full checkouts (each with its own
// node_modules / build output) behind. The worktree janitor (code/worktreeJanitor.ts)
// now retires the stale ones — and to know which are stale it needs something better
// than the folder's mtime, which only moves when a TOP-LEVEL entry is added or removed
// (re-using a checkout for a second review changes nothing on disk). So every
// `pr_checkout` records a LEASE: "this checkout was in use at <time>, at <sha>".
//
// Pure: the storage is injected (localStorage in the app, a Map in tests) and every
// function swallows a storage failure — a lease is a hint that makes cleanup LESS
// eager, so losing one must never break a review.

import { pathKey } from './paths';

/** `pr-<n>-review` or a parallel reviewer's `pr-<n>-review-<conversation>` folder. */
const REVIEW_FOLDER_RE = /^pr-(\d+)-review(?:-[a-z0-9-]+)?$/;

/** The branch `pr_checkout` created with a review folder — named after the folder itself
 *  (`pr-<n>-review`, or a parallel lane's `pr-<n>-review-<conversation>`). Null for any other
 *  name. The janitor retires it with the folder; a v1.34 lane's branch used to be left behind
 *  because only the unscoped name was ever tried. */
export const reviewCheckoutBranch = (folderName: string): string | null =>
    REVIEW_FOLDER_RE.test(folderName) ? folderName : null;

/** Where leases live in localStorage (versioned so a format change can't misread an old one). */
export const REVIEW_LEASE_STORAGE_KEY = 'chatoss.reviewCheckoutLeases.v1';

/** Never remember more leases than this — a runaway store must not grow without bound. */
const MAX_LEASES = 200;

/** A checkout's record: when it was last used and which commit the review was pinned to. */
export interface ReviewLease {
    /** Epoch ms of the most recent `pr_checkout` that used it. */
    at: number;
    /** The head SHA that checkout was pointed at. */
    sha: string;
}

export type ReviewLeases = Record<string, ReviewLease>;

/** The slice of `Storage` this module needs (so tests pass a plain object). */
export interface LeaseStorage {
    getItem(key: string): string | null;
    setItem(key: string, value: string): void;
}

/**
 * Is this path a PR-review checkout, and for which PR? Matches only the exact layout
 * `pr_checkout` creates — `<anything>/.chatoss/worktrees/pr-<n>-review` — on either
 * separator, so a worktree a person named `pr-5-review` somewhere else is NOT claimed.
 */
export function parseReviewCheckoutPath(path: string): { number: number } | null {
    const segments = path.replace(/\\/g, '/').split('/').filter(Boolean);
    if (segments.length < 3) return null;
    const folder = segments[segments.length - 1];
    if (segments[segments.length - 2] !== 'worktrees' || segments[segments.length - 3] !== '.chatoss') return null;
    const match = REVIEW_FOLDER_RE.exec(folder);
    if (!match) return null;
    const number = Number(match[1]);
    return Number.isSafeInteger(number) && number > 0 ? { number } : null;
}

const isLease = (value: unknown): value is ReviewLease =>
    typeof value === 'object' &&
    value !== null &&
    typeof (value as ReviewLease).at === 'number' &&
    Number.isFinite((value as ReviewLease).at) &&
    typeof (value as ReviewLease).sha === 'string';

/** Read every lease. Never throws: a missing, corrupt or unreadable store is "no leases". */
export function readLeases(storage: LeaseStorage | null | undefined): ReviewLeases {
    if (!storage) return {};
    try {
        const raw = storage.getItem(REVIEW_LEASE_STORAGE_KEY);
        if (!raw) return {};
        const parsed: unknown = JSON.parse(raw);
        if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return {};
        const out: ReviewLeases = {};
        for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
            if (isLease(value)) out[key] = { at: value.at, sha: value.sha };
        }
        return out;
    } catch {
        return {};
    }
}

function writeLeases(storage: LeaseStorage, leases: ReviewLeases): void {
    // Over the cap → keep the most recently used (the rest are the ones cleanup would retire anyway).
    const entries = Object.entries(leases);
    const kept = entries.length > MAX_LEASES ? entries.sort((a, b) => b[1].at - a[1].at).slice(0, MAX_LEASES) : entries;
    storage.setItem(REVIEW_LEASE_STORAGE_KEY, JSON.stringify(Object.fromEntries(kept)));
}

/** The lease for a checkout path, if any (keys are `pathKey`s, so spelling/case differences still match). */
export function leaseFor(leases: ReviewLeases, absPath: string): ReviewLease | null {
    return leases[pathKey(absPath)] ?? null;
}

/** Record that a review checkout is in use right now. Never throws. */
export function touchLease(storage: LeaseStorage | null | undefined, absPath: string, sha: string, now: number): void {
    if (!storage) return;
    try {
        const leases = readLeases(storage);
        leases[pathKey(absPath)] = { at: now, sha };
        writeLeases(storage, leases);
    } catch {
        // a hint, not a promise — see the header.
    }
}

/** Forget the leases for checkouts that no longer exist, so the store tracks what is on disk. Never throws. */
export function dropLeasesExcept(storage: LeaseStorage | null | undefined, livePaths: readonly string[]): void {
    if (!storage) return;
    try {
        const leases = readLeases(storage);
        const live = new Set(livePaths.map(pathKey));
        const next: ReviewLeases = {};
        let changed = false;
        for (const [key, lease] of Object.entries(leases)) {
            if (live.has(key)) next[key] = lease;
            else changed = true;
        }
        if (changed) writeLeases(storage, next);
    } catch {
        // see above.
    }
}
