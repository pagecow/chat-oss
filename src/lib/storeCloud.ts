// App Store cloud catalog — the shared, cross-device listing.
//
// Before this module existed, a published app lived only in app-store.json on
// the publisher's machine (lib/desktop.ts readAppData/writeAppData), so an app
// approved on machine A never appeared on machine B. The `store_apps` table in
// the ChatOSS Supabase project is now the single source of truth for the
// APPROVED catalog: everyone reads it (public, even signed-out), signed-in
// users publish to it. This module is the desktop's client for that table.
//
// Four operations, all against the Supabase REST API (PostgREST):
//   • fetchApprovedStoreApps()  — GET /rest/v1/store_apps?review_decision=eq.approved
//     Public read (anon key only). Returns [] on any failure so the store
//     degrades to its local file + seed instead of erroring.
//   • publishStoreApp(app)      — POST /rest/v1/store_apps (Bearer = the cached
//     session's access token). The RLS insert policy requires authentication
//     AND decision='approved', so this is only ever called after a passing
//     DeepSeek review. Returns { ok, error? }.
//   • bumpStoreClick(id)        — POST /rest/v1/rpc/increment_store_click.
//     Best-effort; never throws. The RPC is SECURITY DEFINER (bypasses RLS) and
//     only increments an approved row by id, so anon can't inflate arbitrary
//     rows.
//   • deleteStoreApp(id)        — DELETE /rest/v1/store_apps?id=eq.<id> (Bearer =
//     the session's access token). The RLS delete policy
//     (`store_apps_author_delete`) allows only the row's publisher
//     (author_id = auth.uid()); anyone else's delete affects zero rows, which
//     this module reports as { error: 'not-author' } instead of a success.
//     Fetched rows carry author_id → StoreApp.authorId, the client-side
//     ownership check the store UI uses to show Delete only to the publisher.
//
// All four read the same hardcoded Supabase URL + PUBLISHABLE key as cloud.ts
// (public values; RLS protects the data). The publishable key (not the legacy
// anon JWT) is required by PostgREST — see getSupabasePublishableKey in
// cloud.ts. Re-imported from cloud.ts so there is one source of truth — do not
// duplicate the project URL/key here.

import { getSupabaseUrl, getSupabasePublishableKey, getCachedSession, type CloudSession } from './cloud';
import type { StoreApp, ReviewResult } from '../apps/appStoreData';

// ── Wire types (snake_case, as stored in Supabase) ────────────────────────────

interface StoreAppRow {
    id: string;
    name: string;
    description: string;
    category: string;
    repo_url: string;
    published_at: number;
    clicks: number;
    review_decision: ReviewResult['decision'];
    review_verdict: string;
    review_notes: string[]; // jsonb → JS array
    review_model: string | null;
    review_reviewed_at: number;
    // Author columns (set at publish time from the session; readable on every
    // approved row). `author_id` is what makes the publisher's Delete button
    // work — the RLS delete policy matches it against auth.uid().
    author_id?: string | null;
    author_email?: string | null;
}

// ── Mapping ───────────────────────────────────────────────────────────────────
//
// Kept pure + exported so the round-trip is unit-tested headless (no fetch):
// `rowToApp` / `appToRow` are the only places camelCase ↔ snake_case meet.

export const rowToApp = (row: StoreAppRow): StoreApp => ({
    id: row.id,
    name: row.name,
    description: row.description,
    category: row.category,
    repoUrl: row.repo_url,
    publishedAt: row.published_at,
    clicks: row.clicks,
    review: {
        decision: row.review_decision,
        verdict: row.review_verdict ?? '',
        notes: Array.isArray(row.review_notes) ? row.review_notes : [],
        model: row.review_model ?? undefined,
        reviewedAt: row.review_reviewed_at,
    },
    // Only present on rows fetched from the shared catalog (publishing attaches
    // it server-side from the session). undefined = local-only record.
    authorId: row.author_id ?? undefined,
});

export const appToRow = (app: StoreApp): StoreAppRow => ({
    id: app.id,
    name: app.name,
    description: app.description,
    category: app.category,
    repo_url: app.repoUrl,
    published_at: app.publishedAt,
    clicks: app.clicks,
    review_decision: app.review.decision,
    review_verdict: app.review.verdict,
    review_notes: app.review.notes,
    review_model: app.review.model ?? null,
    review_reviewed_at: app.review.reviewedAt,
});

// The author fields live on the row but not on StoreApp (StoreApp is the local
// shape the UI renders); publishStoreApp attaches them from the session.
interface AuthorRow extends StoreAppRow {
    author_id?: string;
    author_email?: string | null;
}

// ── REST helpers ──────────────────────────────────────────────────────────────

const restUrl = (): string => `${getSupabaseUrl()}/rest/v1/store_apps`;

const anonHeaders = (): Record<string, string> => ({
    apikey: getSupabasePublishableKey(),
    'Content-Type': 'application/json',
});

/** Fetch every APPROVED listing (the public catalog). Best-effort: [] on failure. */
export const fetchApprovedStoreApps = async (): Promise<StoreApp[]> => {
    try {
        // RLS lets anon select only rows where review_decision = 'approved'. Order
        // by published_at desc so the newest-apps strip is correct out of the box.
        const url = `${restUrl()}?review_decision=eq.approved&order=published_at.desc`;
        const response = await fetch(url, { headers: anonHeaders() });
        if (!response.ok) return [];
        const rows = (await response.json()) as StoreAppRow[];
        if (!Array.isArray(rows)) return [];
        return rows.map(rowToApp);
    } catch {
        return [];
    }
};

export interface PublishResult {
    ok: boolean;
    /** Set when ok=false. 'signed-out' means no session — the caller shows the
     *  sign-in prompt; anything else is a network/RLS error to surface inline. */
    error?: 'signed-out' | 'network' | 'conflict' | string;
}

/**
 * Publish an APPROVED app to the shared catalog. Requires a signed-in session
 * (the RLS insert policy is `to authenticated with check (decision='approved')`).
 * Uses upsert-on-conflict so re-publishing the same id updates the row instead
 * of 409-ing.
 */
export const publishStoreApp = async (app: StoreApp): Promise<PublishResult> => {
    const session = getCachedSession();
    if (!session?.accessToken) return { ok: false, error: 'signed-out' };
    try {
        const row: AuthorRow = {
            ...appToRow(app),
            author_id: session.userId,
            author_email: session.email ?? null,
        };
        const response = await fetch(restUrl(), {
            method: 'POST',
            headers: {
                ...anonHeaders(),
                Authorization: `Bearer ${session.accessToken}`,
                // Upsert so a re-publish of the same id replaces the row rather
                // than failing with 409; resolution targets the pk (id).
                Prefer: 'resolution=merge-duplicates',
            },
            body: JSON.stringify(row),
        });
        if (response.ok) return { ok: true };
        if (response.status === 409) return { ok: false, error: 'conflict' };
        return { ok: false, error: `network` };
    } catch {
        return { ok: false, error: 'network' };
    }
};

/** Record a Get-it-on-GitHub click on the shared counter. Best-effort; never throws. */
export const bumpStoreClick = async (appId: string): Promise<void> => {
    try {
        await fetch(`${getSupabaseUrl()}/rest/v1/rpc/increment_store_click`, {
            method: 'POST',
            headers: anonHeaders(),
            body: JSON.stringify({ p_id: appId }),
        });
    } catch {
        // analytics-grade: a failed stat write must not break the click
    }
};

// ── Deleting a listing (publisher only) ──────────────────────────────────────

export interface DeleteResult {
    ok: boolean;
    /** Set when ok=false. 'signed-out' → show the sign-in prompt; 'not-author'
     *  → the row belongs to another publisher (RLS refused the delete);
     *  'network' → unreachable, try again. */
    error?: 'signed-out' | 'not-author' | 'network';
}

/** Test seam — production callers pass nothing and get the real session +
 *  global fetch (mirrors the { fetchFn } option on lib/aipUpdateCheck). */
export interface DeleteStoreDeps {
    fetchFn?: typeof fetch;
    session?: CloudSession | null;
}

/** Does an APPROVED row with this id still exist? (the public read lets anon
 *  see approved rows). Used only to tell "already deleted" apart from "RLS
 *  refused it"; a failed check counts as gone so a delete stays idempotent. */
const storeAppExists = async (appId: string, fetchFn: typeof fetch): Promise<boolean> => {
    try {
        const response = await fetchFn(`${restUrl()}?id=eq.${encodeURIComponent(appId)}&select=id`, {
            headers: anonHeaders(),
        });
        if (!response.ok) return false;
        const rows = (await response.json()) as unknown;
        return Array.isArray(rows) && rows.length > 0;
    } catch {
        return false;
    }
};

/**
 * Delete a listing from the shared catalog. Requires a signed-in session; the
 * RLS delete policy (`store_apps_author_delete`) only lets the row's publisher
 * (author_id = auth.uid()) remove it — another account's delete affects zero
 * rows and comes back as { error: 'not-author' }. `Prefer: return=representation`
 * gets the deleted row back so a zero-row delete is never reported as success
 * unless a follow-up read confirms the row is really gone (already deleted =
 * ok, idempotent).
 */
export const deleteStoreApp = async (appId: string, deps: DeleteStoreDeps = {}): Promise<DeleteResult> => {
    const session = deps.session !== undefined ? deps.session : getCachedSession();
    const fetchFn = deps.fetchFn ?? fetch;
    if (!session?.accessToken) return { ok: false, error: 'signed-out' };
    try {
        const response = await fetchFn(`${restUrl()}?id=eq.${encodeURIComponent(appId)}`, {
            method: 'DELETE',
            headers: {
                ...anonHeaders(),
                Authorization: `Bearer ${session.accessToken}`,
                Prefer: 'return=representation',
            },
        });
        if (response.status === 401) return { ok: false, error: 'signed-out' };
        if (!response.ok) return { ok: false, error: 'network' };
        const rows = (await response.json().catch(() => [])) as unknown;
        if (Array.isArray(rows) && rows.length > 0) return { ok: true };
        return (await storeAppExists(appId, fetchFn)) ? { ok: false, error: 'not-author' } : { ok: true };
    } catch {
        return { ok: false, error: 'network' };
    }
};
