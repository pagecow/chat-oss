// The approval prompt system — the shared machinery behind every capability
// request from external .aip apps.
//
// The Global Data Store, Global Tools Store, Terminal API, and File API all
// route their "does this app have permission?" checks through requestApproval().
// Built-in apps short-circuit to 'always' WITHOUT a prompt. External apps get a
// modal showing the app name, the capability, the what/why from the manifest,
// and Allow once / Allow always / Deny.
//
// Architecture: a module-level singleton holds pending requests + persisted
// grants. A React component (ApprovalModal, mounted once in the app shell)
// subscribes via useSyncExternalStore and renders the active prompt. This lets
// non-React code (the stores are module-level singletons) surface a prompt and
// await the user's decision — same pattern as mcpRuntime.ts / useUpdateCheck.
//
// See docs/architecture.md §4.

import { useSyncExternalStore } from 'react';
import { dbUpsert, hasDesktopBridge } from './desktop';
import type { DisclosureLine } from './capabilities';
import { broadcastSingleton, onSingletonChanged } from './singletonSync';

// ── Grant types ──────────────────────────────────────────────────────────────

export type GrantDecision = 'always' | 'session' | 'once' | 'denied';

/** A persisted grant for one app × capability × optional key/tool scope. */
interface PersistedGrant {
    appId: string;
    capability: string;
    /** Optional scope: a data-store key or a tool name. Absent = whole capability. */
    scope?: string;
    decision: GrantDecision;
    grantedAt: number;
}

// ── Pending request (the modal renders this) ─────────────────────────────────

export interface ApprovalRequest {
    id: string;
    appId: string;
    appName: string;
    capability: string;
    /** The grant's scope, when narrower than the whole capability (a data key,
     *  a tool name, or a terminal command prefix). Shown in the modal. */
    scope?: string;
    /** Human label for what the app wants to do (e.g. "write to the Global Data Store key myapp.notes"). */
    what: string;
    /** The why from the manifest (the justification the app declared). */
    why: string;
    /** What kind of prompt this is. 'capability' (default) = a single-capability
     *  grant. 'install' = the pre-install disclosure screen listing everything an
     *  external app requests, with an Install/Cancel decision. */
    kind?: 'capability' | 'install';
    /** For kind='install': the plain-language disclosure lines (one per requested
     *  capability / allowlist / shared-data key / published tool). */
    details?: DisclosureLine[];
    /** When the request was enqueued (ms epoch). Exposed to .aip apps as the
     *  `since` field of listPendingApprovals(). */
    createdAt: number;
    /** Resolves with the user's decision. 'denied' rejects the calling operation. */
    resolve: (decision: GrantDecision) => void;
}

// ── SQLite persistence ───────────────────────────────────────────────────────
// Domain: app_grants. Row id = `${appId}::${capability}::${scope ?? '*'}`.
// The grant JSON is a PersistedGrant. 'session' grants are in-memory only
// (they don't survive a restart), so they're NOT written to SQLite — only
// 'always' and 'denied' are persisted.

const DOMAIN = 'app_grants';

const grantId = (appId: string, capability: string, scope?: string): string =>
    `${appId}::${capability}::${scope ?? '*'}`;

// In-memory cache of persisted grants (loaded lazily, then kept in sync).
const grantCache = new Map<string, PersistedGrant>();
// Session grants (in-memory only, cleared on restart).
const sessionGrants = new Map<string, GrantDecision>();
let cacheLoaded = false;

const loadGrants = async (): Promise<void> => {
    if (cacheLoaded || !hasDesktopBridge()) {
        cacheLoaded = true;
        return;
    }
    try {
        const { dbGetAll } = await import('./desktop');
        const rows = await dbGetAll(DOMAIN);
        for (const row of rows) {
            try {
                const grant = JSON.parse(row) as PersistedGrant;
                if (grant && grant.appId && grant.capability) {
                    grantCache.set(grantId(grant.appId, grant.capability, grant.scope), grant);
                }
            } catch {
                // skip malformed
            }
        }
    } catch {
        // desktop bridge may be unavailable in browser preview
    }
    cacheLoaded = true;
    // Persisted grants just became readable — let derived UIs (which may have
    // rendered during the brief fail-open startup window) re-derive.
    notifyGrants();
};

/** Force-reload the persisted grant cache from SQLite (cross-window sync — another
 *  window changed a grant). Unlike loadGrants this ignores the cacheLoaded guard:
 *  it awaits the rows first, then swaps the cache synchronously (never leaving it
 *  empty — isCapabilityEnabled reads it synchronously), and notifies. Session
 *  grants live in a separate map and are untouched. */
export const reloadGrants = async (): Promise<void> => {
    if (!hasDesktopBridge()) return;
    try {
        const { dbGetAll } = await import('./desktop');
        const rows = await dbGetAll(DOMAIN);
        grantCache.clear();
        for (const row of rows) {
            try {
                const grant = JSON.parse(row) as PersistedGrant;
                if (grant && grant.appId && grant.capability) {
                    grantCache.set(grantId(grant.appId, grant.capability, grant.scope), grant);
                }
            } catch {
                // skip malformed
            }
        }
        cacheLoaded = true;
    } catch {
        // leave the last-known cache in place on a read error
    }
    notifyGrants();
};

const persistGrant = async (grant: PersistedGrant): Promise<void> => {
    if (!hasDesktopBridge()) return;
    // Only 'always' and 'denied' are persisted; 'session' and 'once' are ephemeral.
    if (grant.decision === 'session' || grant.decision === 'once') return;
    try {
        // RC-6: carry updatedAt so the row's updated_at is never 0.
        await dbUpsert(
            DOMAIN,
            grantId(grant.appId, grant.capability, grant.scope),
            JSON.stringify({ ...grant, updatedAt: Date.now() }),
        );
    } catch {
        // non-fatal — the in-memory cache still works for this session
    }
};

// ── Grant-change subscription (UI liveness) ─────────────────────────────────
// isCapabilityEnabled is a sync read, so UIs that DERIVE from it (the Apps
// app's Background-activity view) can't know when a grant changes. Every write
// path below bumps this version + notifies, so a useSyncExternalStore consumer
// re-derives immediately — e.g. flipping Background off in the Permissions
// modal updates the Activity view's status/Run-now the same instant it stops
// the scheduler.

let grantsVersion = 0;
const grantsListeners = new Set<() => void>();

const notifyGrants = (): void => {
    grantsVersion += 1;
    for (const listener of grantsListeners) listener();
};

export const subscribeCapabilityGrants = (listener: () => void): (() => void) => {
    grantsListeners.add(listener);
    return () => grantsListeners.delete(listener);
};

export const getCapabilityGrantsVersion = (): number => grantsVersion;

// ── The singleton ────────────────────────────────────────────────────────────
// A FIFO of pending requests. Prompts used to be rare and user-initiated, so v1
// resolved any existing prompt as 'denied' when a new one arrived — but 'denied'
// PERSISTS, and background-task fires now create prompts asynchronously, so a
// new prompt could silently deny a DIFFERENT pending one the user never saw.
// Now requests queue; the modal shows the head; resolving it reveals the next.

let pendingQueue: ApprovalRequest[] = [];
const listeners = new Set<() => void>();

const headRequest = (): ApprovalRequest | null => pendingQueue[0] ?? null;

const notify = (): void => {
    for (const listener of listeners) listener();
    // App-scoped listeners fan out separately: each fires only when ITS OWN
    // app's filtered snapshot changed (see notifyAppApprovalListeners below).
    // Declared later in the file — reached only at call time, so no TDZ issue.
    notifyAppApprovalListeners();
};

const subscribe = (listener: () => void): (() => void) => {
    listeners.add(listener);
    return () => listeners.delete(listener);
};

/** React hook: the approval request at the head of the queue (or null). */
export const usePendingApproval = (): ApprovalRequest | null =>
    useSyncExternalStore(subscribe, headRequest, headRequest);

/** The shape of a pending approval as exposed to .aip apps — the resolve
 *  function is STRIPPED (an app must never settle a prompt) and `since` is the
 *  enqueue timestamp. */
export type PendingApprovalInfo = {
    id: string;
    appId: string;
    appName: string;
    capability: string;
    scope?: string;
    what: string;
    why: string;
    since: number;
};

/** Snapshot of the pending-approval queue, safe to hand to apps: each entry is
 *  a fresh plain object (id, appId, appName, capability, scope, what, why,
 *  since) with the resolve function stripped. Read-only observability — the
 *  caller can see that a prompt is waiting but cannot settle it. */
export const listPendingApprovals = (): PendingApprovalInfo[] =>
    pendingQueue.map((entry) => ({
        id: entry.id,
        appId: entry.appId,
        appName: entry.appName,
        capability: entry.capability,
        scope: entry.scope,
        what: entry.what,
        why: entry.why,
        since: entry.createdAt,
    }));

/**
 * 🔴 TEST/HOST ESCAPE HATCH — settle a queued prompt the way the modal does.
 * The queue snapshot handed to apps strips `resolve` (an app must never settle
 * a prompt), so host code that needs to settle a specific request
 * programmatically — a test driving the user's answer, a host-side auto-deny —
 * goes through here by id. Returns true when a pending request with that id was
 * found and resolved. */
export const resolvePendingApprovalById = (id: string, decision: GrantDecision): boolean => {
    const request = pendingQueue.find((entry) => entry.id === id && entry.kind !== 'install');
    if (!request) return false;
    request.resolve(decision);
    return true;
};

/** Subscribe to pending-queue changes (a prompt was enqueued or resolved).
 *  Same notify() machinery as usePendingApproval. Returns an unsubscribe.
 *
 *  🔴 HOST-ONLY. This fires on EVERY app's queue activity and hands back an
 *  unsubscribe the caller must hold. Do NOT wire it straight to an .aip app's
 *  `approvals.onPending` — use `subscribeAppPendingApprovals` below, which is
 *  app-scoped and disposable by owner. See the comment there for why. */
export const subscribePendingApprovals = (listener: () => void): (() => void) => subscribe(listener);

/** Keep only the prompts belonging to one app. The bridge filters with this so
 *  an app can only ever see ITS OWN pending approvals. Pure — testable in
 *  isolation. */
export const filterApprovalsForApp = (
    list: ReturnType<typeof listPendingApprovals>,
    appId: string,
): ReturnType<typeof listPendingApprovals> => list.filter((a) => a.appId === appId);

// ── App-scoped pending-approval listeners (owned, disposable, bounded) ───────
//
// 🔴 The leak this replaces: the bridge exposed `approvals.onPending(cb)` as a
// bare `subscribePendingApprovals(cb)`. That returns an unsubscribe — but the
// value crosses the iframe boundary through postMessage, so a FUNCTION cannot
// come back; appBridgeProxy.js openly returns a no-op unsubscribe instead. The
// handle was therefore discarded on both sides and NOTHING ever tore the
// listener down: one host-side closure per onPending() call, per app session,
// retained for the life of the process. Every one of them also kept firing into
// a disposed iframe's callback channel after the app was closed, and fired on
// OTHER apps' prompt activity — a timing side channel telling app A exactly when
// app B got a permission prompt, even though `pending()` correctly filters the
// contents.
//
// The replacement fixes all three:
//  1. **Owned.** Every listener is registered under an `ownerKey` (the app
//     RUNTIME SESSION id, not the app id — a relaunch is a new owner) so the
//     host can drop a whole session's listeners in one call at dispose time,
//     without needing to marshal an unsubscribe function back across the frame.
//  2. **App-scoped.** A listener only fires when the FILTERED snapshot for its
//     own appId changes, so another app's prompts are invisible in timing as
//     well as in content.
//  3. **Bounded.** Even if the host never releases (or an app calls onPending in
//     a loop), the per-owner and total caps below keep the retained set finite:
//     the oldest registration is evicted rather than accumulating forever.

/** Max listeners one app session may hold. An app needs one; a handful is a
 *  bug, and past that the oldest is evicted rather than retained forever. */
const MAX_APP_APPROVAL_LISTENERS_PER_OWNER = 8;
/** Global backstop for a host that never calls releaseAppApprovalListeners:
 *  registering past this evicts the OLDEST owner entirely (Map iteration is
 *  insertion-ordered), so the retained set can never grow without bound. */
const MAX_APP_APPROVAL_OWNERS = 64;

interface AppApprovalListener {
    appId: string;
    listener: () => void;
    /** The last filtered snapshot signature this listener was notified for.
     *  Comparing signatures is what makes the subscription app-scoped: an
     *  unchanged signature means nothing about THIS app's prompts moved. */
    signature: string;
}

/** ownerKey → its listeners. Insertion-ordered, so the oldest owner is the
 *  first entry when the global cap evicts. */
const appApprovalListeners = new Map<string, Set<AppApprovalListener>>();

/** The filtered-queue signature for one app: the ordered ids of ITS prompts.
 *  Cheap — the queue is a handful of user-facing prompts, never a stream. */
const appPendingSignature = (appId: string): string => {
    let signature = '';
    for (const entry of pendingQueue) {
        if (entry.appId !== appId) continue;
        signature += entry.id + '|';
    }
    return signature;
};

/**
 * Register a pending-approval listener owned by ONE app session.
 *
 * `ownerKey` identifies the app RUNTIME SESSION (not the app id): the host must
 * call `releaseAppApprovalListeners(ownerKey)` when it disposes that session.
 * The returned unsubscribe is for callers that can actually hold a function
 * (host-side code); the .aip bridge cannot, which is exactly why the owner-key
 * teardown exists.
 *
 * The listener fires only when the app's OWN filtered prompt list changes.
 */
export const subscribeAppPendingApprovals = (
    ownerKey: string,
    appId: string,
    listener: () => void,
): (() => void) => {
    // Global cap: evict the oldest owner outright. A host that forgot to release
    // is a bug, but it must not turn into unbounded retention.
    while (appApprovalListeners.size >= MAX_APP_APPROVAL_OWNERS && !appApprovalListeners.has(ownerKey)) {
        const oldest = appApprovalListeners.keys().next();
        if (oldest.done) break;
        appApprovalListeners.delete(oldest.value);
    }
    let set = appApprovalListeners.get(ownerKey);
    if (!set) {
        set = new Set<AppApprovalListener>();
        appApprovalListeners.set(ownerKey, set);
    }
    // Per-owner cap: drop the oldest registration for this session.
    while (set.size >= MAX_APP_APPROVAL_LISTENERS_PER_OWNER) {
        const oldest = set.values().next();
        if (oldest.done) break;
        set.delete(oldest.value);
    }
    const entry: AppApprovalListener = { appId, listener, signature: appPendingSignature(appId) };
    set.add(entry);
    return () => {
        const current = appApprovalListeners.get(ownerKey);
        if (!current) return;
        current.delete(entry);
        if (current.size === 0) appApprovalListeners.delete(ownerKey);
    };
};

/** Tear down every pending-approval listener registered under `ownerKey`.
 *  🔴 The host runtime MUST call this when an app session is disposed — the
 *  bridge cannot return an unsubscribe across the iframe boundary, so this is
 *  the only teardown path for an app's onPending subscription. Idempotent;
 *  returns how many listeners were dropped (0 for an unknown owner). */
export const releaseAppApprovalListeners = (ownerKey: string): number => {
    const set = appApprovalListeners.get(ownerKey);
    if (!set) return 0;
    const count = set.size;
    appApprovalListeners.delete(ownerKey);
    return count;
};

/** Diagnostics/tests: how many app-scoped listeners are currently retained
 *  (optionally for one owner). A number that only ever grows across app
 *  open/close cycles is the leak this API exists to prevent. */
export const countAppApprovalListeners = (ownerKey?: string): number => {
    if (ownerKey !== undefined) return appApprovalListeners.get(ownerKey)?.size ?? 0;
    let total = 0;
    for (const set of appApprovalListeners.values()) total += set.size;
    return total;
};

/** Fan the queue change out to app-scoped listeners, each gated on ITS OWN
 *  filtered snapshot changing. Signatures are computed once per appId per
 *  notification, so the cost is O(queue × distinct appIds), not O(listeners ×
 *  queue). Called from notify() — see the wiring there. */
const notifyAppApprovalListeners = (): void => {
    if (appApprovalListeners.size === 0) return;
    const signatures = new Map<string, string>();
    for (const set of appApprovalListeners.values()) {
        for (const entry of set) {
            let signature = signatures.get(entry.appId);
            if (signature === undefined) {
                signature = appPendingSignature(entry.appId);
                signatures.set(entry.appId, signature);
            }
            if (signature === entry.signature) continue; // nothing of THIS app's moved
            entry.signature = signature;
            // One app's throwing listener must not stop the others (or the host
            // notify below it) — a disposed iframe's callback channel can throw.
            try {
                entry.listener();
            } catch {
                /* ignore — an app's callback must never break the host fan-out */
            }
        }
    }
};

let idCounter = 0;

/**
 * Request user approval for a capability. Returns a promise that resolves with
 * the user's decision.
 *
 * - Built-in apps (builtIn === true) short-circuit to 'always' WITHOUT a prompt.
 * - External apps check for a prior grant first; if one exists (always/session),
 *   it's reused. Otherwise a modal is shown.
 * - 'denied' means the user explicitly refused; the caller should abort.
 * - SETTLE GUARANTEE: an unanswered prompt resolves 'denied' after `timeoutMs`
 *   (default 5 minutes) WITHOUT persisting the denial — the caller's promise
 *   always settles, so a tool call can never hang forever on a prompt nobody
 *   saw (the "running 6m 05s" bug). The user can retry and get a fresh prompt.
 */
export const requestApproval = async (params: {
    appId: string;
    appName: string;
    capability: string;
    what: string;
    why: string;
    /** Optional scope: a data-store key or tool name (for per-key/tool grants). */
    scope?: string;
    /** true = built-in app → pre-approved, no prompt. */
    builtIn?: boolean;
    /** How long an unanswered prompt stays up before it settles as 'denied'
     *  (unpersisted). Default 5 minutes. */
    timeoutMs?: number;
    /** 🔴 Called SYNCHRONOUSLY with the prompt's id the moment the request is
     *  enqueued (`approval-N`, the same id approvals.pending() exposes). This is
     *  how a caller can CORRELATE its gated operation with the prompt: the
     *  terminal spawn wake-up contract (data key `terminal.sessionCreated`)
     *  carries this id, and a caller may subscribe to that key BEFORE its own
     *  await times out, matching payloads on approvalId. Never invoked when the
     *  request short-circuits (built-in / prior grant / trusted app) — there is
     *  no prompt, so no id exists. */
    onEnqueue?: (approvalId: string) => void;
}): Promise<GrantDecision> => {
    const { appId, appName, capability, what, why, scope, builtIn, timeoutMs = 5 * 60_000, onEnqueue } = params;

    // Built-in apps are pre-trusted.
    if (builtIn) return 'always';

    await loadGrants();

    // Check for a prior grant.
    const key = grantId(appId, capability, scope);
    const cached = grantCache.get(key);
    if (cached) {
        if (cached.decision === 'always') return 'always';
        if (cached.decision === 'denied') return 'denied';
    }
    const session = sessionGrants.get(key);
    if (session === 'always') return 'always';
    if (session === 'denied') return 'denied';

    // Trusted-app short-circuit (Phase 0 trust model §1). A trusted external app
    // auto-allows its DECLARED capabilities without prompting — the bridge already
    // refused anything the manifest didn't declare, so reaching here means it's a
    // declared, install-disclosed capability. Two hard carve-outs:
    //  • `terminal` — full machine access keeps its per-command consent even when
    //    trusted; blanket shell access is too sharp an edge to dissolve.
    //  • the escalation gates (`app-update`/`app-install`) — new/undisclosed power
    //    ALWAYS re-prompts; trust never waves a future escalation through.
    // Pure live-flag: nothing is persisted, so un-trusting instantly restores
    // prompting. Explicit user grants above still win (deny stays denied).
    await loadTrust();
    if (!TRUST_EXCLUDED.has(capability) && trustedApps.has(appId)) return 'always';

    // No prior grant → enqueue a prompt and await the user.
    return new Promise<GrantDecision>((resolve) => {
        idCounter += 1;
        let settled = false;
        const request: ApprovalRequest = {
            id: `approval-${idCounter}`,
            appId,
            appName,
            capability,
            scope,
            what,
            why,
            createdAt: Date.now(),
            resolve: (decision: GrantDecision) => {
                if (settled) return;
                settled = true;
                pendingQueue = pendingQueue.filter((entry) => entry !== request);

                // Record the grant.
                if (decision === 'always' || decision === 'denied') {
                    const grant: PersistedGrant = {
                        appId,
                        capability,
                        scope,
                        decision,
                        grantedAt: Date.now(),
                    };
                    grantCache.set(key, grant);
                    // Persist, THEN tell other windows to reload (so they read the
                    // settled row). 'session'/'once' stay in-memory/per-window.
                    void persistGrant(grant).then(() => broadcastSingleton('approvals'));
                } else if (decision === 'session') {
                    sessionGrants.set(key, decision);
                }
                // 'once' is not stored at all — it applies only to this single call.
                if (decision !== 'once') notifyGrants();

                notify();
                resolve(decision);

                // A sticky decision also answers any QUEUED request for the same
                // app × capability × scope (e.g. two background fires queued the
                // same prompt) — don't re-ask what the user just settled.
                if (decision !== 'once') {
                    const duplicates = pendingQueue.filter(
                        (entry) =>
                            entry.kind !== 'install' &&
                            entry.appId === appId &&
                            entry.capability === capability &&
                            entry.scope === scope,
                    );
                    for (const duplicate of duplicates) duplicate.resolve(decision);
                }
            },
        };
        pendingQueue = [...pendingQueue, request];
        // Correlate BEFORE awaiting: the caller holds the id for the whole wait
        // (including past its own give-up timeout — see the wake-up contract).
        try {
            onEnqueue?.(request.id);
        } catch {
            /* a broken id callback must never break the prompt itself */
        }
        notify();

        // SETTLE GUARANTEE: an unanswered prompt must never hang the caller's
        // promise forever. After the timeout the request is withdrawn and the
        // caller gets 'denied' — but the denial is NOT persisted (the user never
        // said no), so a retry prompts again. The modal simply moves on to the
        // next queued request.
        setTimeout(() => {
            if (!settled) {
                settled = true;
                pendingQueue = pendingQueue.filter((entry) => entry !== request);
                notify();
                resolve('denied');
            }
        }, timeoutMs);
    });
};

/** Quick check: does this app already have an 'always' grant? (No prompt.) */
export const hasAlwaysGrant = async (appId: string, capability: string, scope?: string): Promise<boolean> => {
    if (hasDesktopBridge()) await loadGrants();
    const key = grantId(appId, capability, scope);
    const cached = grantCache.get(key);
    return cached?.decision === 'always';
};

// ── Grant inspection (the Apps manager's Permissions panel) ─────────────────

export interface GrantInfo {
    capability: string;
    /** A data key, tool name, or terminal command prefix — absent = the whole capability. */
    scope?: string;
    decision: GrantDecision;
    grantedAt: number;
}

/** Everything the user has decided for one app — persisted 'always'/'denied'
 *  grants plus live session grants. */
export const listGrants = async (appId: string): Promise<GrantInfo[]> => {
    await loadGrants();
    const out: GrantInfo[] = [];
    for (const grant of grantCache.values()) {
        if (grant.appId === appId) {
            out.push({
                capability: grant.capability,
                scope: grant.scope,
                decision: grant.decision,
                grantedAt: grant.grantedAt,
            });
        }
    }
    for (const [key, decision] of sessionGrants) {
        if (!key.startsWith(`${appId}::`)) continue;
        const [, capability, scope] = key.split('::');
        out.push({ capability, scope: scope === '*' ? undefined : scope, decision, grantedAt: 0 });
    }
    return out.sort((a, b) => a.capability.localeCompare(b.capability) || (a.scope ?? '').localeCompare(b.scope ?? ''));
};

/** Revoke all grants for an app (the Apps manager's Reset + uninstall). */
export const revokeAllGrants = async (appId: string): Promise<void> => {
    // Clear the in-memory caches regardless of persistence (the browser
    // preview keeps grants in memory only).
    for (const key of [...grantCache.keys()]) {
        if (key.startsWith(`${appId}::`)) grantCache.delete(key);
    }
    for (const key of [...sessionGrants.keys()]) {
        if (key.startsWith(`${appId}::`)) sessionGrants.delete(key);
    }
    notifyGrants();
    if (!hasDesktopBridge()) return;
    try {
        const { dbGetAll, dbDelete } = await import('./desktop');
        const rows = await dbGetAll(DOMAIN);
        for (const row of rows) {
            try {
                const grant = JSON.parse(row) as PersistedGrant;
                if (grant.appId === appId) {
                    await dbDelete(DOMAIN, grantId(grant.appId, grant.capability, grant.scope));
                }
            } catch {
                // skip malformed
            }
        }
    } catch {
        // non-fatal
    }
    broadcastSingleton('approvals');
};

// ── Per-app capability enable/disable (the Apps-manager Permissions modal) ───
// The user can turn any DECLARED capability of an installed app off (and back on)
// any time from the gear → Permissions modal. "Off" is stored as a persisted
// 'denied' grant at the whole-capability scope — the SAME mechanism as clicking
// "Deny" at a prompt — so the bridge's per-call check (appBridge `capOff`) refuses
// it, and a prompt-gated capability also stops prompting. "On" clears that grant,
// restoring the capability (prompt-gated ones go back to asking on next use).

/** Is a declared capability currently ENABLED for an app? Enabled unless the user
 *  turned it off (a 'denied' whole-capability grant). SYNCHRONOUS best-effort read
 *  of the caches: the grant cache is warmed at module load and setCapabilityEnabled
 *  updates it synchronously, so a live toggle takes effect on the app's next call.
 *  Defaults to enabled if the cache hasn't loaded yet (fail-open on the brief
 *  startup window — the persisted grant is applied as soon as it loads). */
export const isCapabilityEnabled = (appId: string, capability: string): boolean => {
    const key = grantId(appId, capability);
    if (grantCache.get(key)?.decision === 'denied') return false;
    if (sessionGrants.get(key) === 'denied') return false;
    return true;
};

/** Turn a capability on/off for an app (per-app Permissions modal). OFF persists a
 *  'denied' whole-capability grant; ON clears it (cache + session + SQLite). */
export const setCapabilityEnabled = async (
    appId: string,
    capability: string,
    enabled: boolean,
): Promise<void> => {
    const key = grantId(appId, capability);
    if (enabled) {
        grantCache.delete(key);
        sessionGrants.delete(key);
        notifyGrants();
        if (!hasDesktopBridge()) return;
        try {
            const { dbDelete } = await import('./desktop');
            await dbDelete(DOMAIN, key);
        } catch {
            // non-fatal — the in-memory clear still holds for this session
        }
    } else {
        const grant: PersistedGrant = { appId, capability, decision: 'denied', grantedAt: Date.now() };
        grantCache.set(key, grant);
        sessionGrants.delete(key);
        notifyGrants();
        await persistGrant(grant);
    }
    // 🔴 Security-relevant: a capability turned OFF here must reach other windows'
    // isCapabilityEnabled checks. Broadcast AFTER the SQLite write settles.
    broadcastSingleton('approvals');
};

/** Load the on/off state of each given capability for an app (awaits the grant
 *  cache, then reads synchronously). Backs the per-app Permissions modal. */
export const getCapabilityStates = async (
    appId: string,
    capabilities: string[],
): Promise<Record<string, boolean>> => {
    await loadGrants();
    const states: Record<string, boolean> = {};
    for (const capability of capabilities) states[capability] = isCapabilityEnabled(appId, capability);
    return states;
};

// Warm the grant cache at startup so the SYNCHRONOUS isCapabilityEnabled() the
// bridge calls is reliable by the time an app is launched (idempotent; a no-op in
// the browser preview where there's no desktop bridge).
void loadGrants();

// ── Trusted-app tier (Phase 0 trust model §1) ───────────────────────────────
// A user can promote an installed external app to "trusted" from the Apps
// manager. Trust auto-allows the app's DECLARED capabilities without prompting
// (see the short-circuit in requestApproval), reducing friction for apps the
// user vouches for — WITHOUT widening power: trust never enables an undeclared
// capability (the bridge blocks those upstream) and never widens a Rust-enforced
// allowlist/SSRF boundary (those capabilities don't route through here at all).
//
// Two hard carve-outs are NEVER auto-allowed even for a trusted app: `terminal`
// (keeps its per-command consent) and the escalation gates `app-update` /
// `app-install` (new/undisclosed power always re-prompts).
export const TRUST_EXCLUDED = new Set<string>(['terminal', 'app-update', 'app-install', 'appInstall']);

const TRUST_DOMAIN = 'app_trust';
const trustedApps = new Set<string>();
let trustLoaded = false;
// Bumped on every trust change so version-subscribed components re-render even
// though `trustedApps` keeps a stable identity (a mutated Set is ===-equal).
let trustVersion = 0;
const trustListeners = new Set<() => void>();

const notifyTrust = (): void => {
    trustVersion += 1;
    for (const listener of trustListeners) listener();
};

const subscribeTrust = (listener: () => void): (() => void) => {
    void loadTrust();
    trustListeners.add(listener);
    return () => trustListeners.delete(listener);
};

const loadTrust = async (): Promise<void> => {
    if (trustLoaded || !hasDesktopBridge()) {
        trustLoaded = true;
        return;
    }
    try {
        const { dbGetAll } = await import('./desktop');
        const rows = await dbGetAll(TRUST_DOMAIN);
        for (const row of rows) {
            try {
                const t = JSON.parse(row) as { appId?: string; trusted?: boolean };
                if (t && t.appId && t.trusted) trustedApps.add(t.appId);
            } catch {
                // skip malformed
            }
        }
    } catch {
        // desktop bridge may be unavailable in browser preview
    }
    trustLoaded = true;
    notifyTrust();
};

/** Force-reload the trusted-apps set from SQLite (cross-window sync — another
 *  window promoted/demoted an app). Awaits the rows, then swaps the set
 *  synchronously, and notifies. */
export const reloadTrust = async (): Promise<void> => {
    if (!hasDesktopBridge()) return;
    try {
        const { dbGetAll } = await import('./desktop');
        const rows = await dbGetAll(TRUST_DOMAIN);
        trustedApps.clear();
        for (const row of rows) {
            try {
                const t = JSON.parse(row) as { appId?: string; trusted?: boolean };
                if (t && t.appId && t.trusted) trustedApps.add(t.appId);
            } catch {
                // skip malformed
            }
        }
        trustLoaded = true;
    } catch {
        // leave the last-known set in place on a read error
    }
    notifyTrust();
};

// Reload BOTH caches when another window changes a grant or trust flag. The
// broadcast carries no detail, so reload both (cheap) — a capability toggled OFF
// in window A thus takes effect in this window's isCapabilityEnabled on its next
// call, and a trust change re-derives the trusted-app short-circuit.
onSingletonChanged('approvals', () => {
    void reloadGrants();
    void reloadTrust();
});

/** Is this app currently trusted? Synchronous best-effort read of the cache
 *  (call after the cache has loaded — requestApproval awaits loadTrust first). */
export const isAppTrusted = (appId: string): boolean => trustedApps.has(appId);

/** Promote or demote an external app's trust. Persisted (SQLite domain
 *  `app_trust`). Trust is a pure live flag — demoting instantly restores
 *  prompting; there are no persisted auto-grants to sweep. */
export const setAppTrusted = async (appId: string, trusted: boolean): Promise<void> => {
    await loadTrust();
    if (trusted) trustedApps.add(appId);
    else trustedApps.delete(appId);
    notifyTrust();
    if (!hasDesktopBridge()) {
        broadcastSingleton('approvals');
        return;
    }
    try {
        if (trusted) {
            // RC-6: carry updatedAt so the row's updated_at is never 0.
            await dbUpsert(
                TRUST_DOMAIN,
                appId,
                JSON.stringify({ appId, trusted: true, grantedAt: Date.now(), updatedAt: Date.now() }),
            );
        } else {
            const { dbDelete } = await import('./desktop');
            await dbDelete(TRUST_DOMAIN, appId);
        }
    } catch {
        // non-fatal — the in-memory flag still holds for this session
    }
    broadcastSingleton('approvals');
};

/** React hook: is this app trusted? Kicks the cache load on first subscribe. */
export const useAppTrusted = (appId: string): boolean =>
    useSyncExternalStore(subscribeTrust, () => trustedApps.has(appId), () => trustedApps.has(appId));

/** React hook for callers that check many apps at once (e.g. the Apps grid):
 *  subscribes to the version counter (so a change re-renders) and returns the
 *  live trusted set to membership-test. Avoids a per-row hook in a `.map()`. */
export const useTrustedApps = (): ReadonlySet<string> => {
    useSyncExternalStore(subscribeTrust, () => trustVersion, () => trustVersion);
    return trustedApps;
};

// ── Install-disclosure consent (Phase 0 trust model §2) ──────────────────────
// Shown ONCE before a FRESH external .aip is added to the dock: a plain-language
// list of everything the app requests, with Install / Cancel. Reuses the modal
// singleton but records NO grant (installing the app IS the record of consent;
// the in-context prompts still fire afterward unless the app is trusted).

/** Prompt the user with an install-disclosure screen. Resolves true = install,
 *  false = cancel. Built-in apps never call this. */
export const requestInstallConsent = (params: {
    appId: string;
    appName: string;
    lines: DisclosureLine[];
}): Promise<boolean> => {
    const { appId, appName, lines } = params;
    return new Promise<boolean>((resolve) => {
        idCounter += 1;
        const request: ApprovalRequest = {
            id: `install-${idCounter}`,
            appId,
            appName,
            kind: 'install',
            capability: 'app-install',
            details: lines,
            what: `${appName} wants to install`,
            why: '',
            createdAt: Date.now(),
            resolve: (decision: GrantDecision) => {
                pendingQueue = pendingQueue.filter((entry) => entry !== request);
                notify();
                resolve(decision !== 'denied');
            },
        };
        pendingQueue = [...pendingQueue, request];
        notify();
    });
};