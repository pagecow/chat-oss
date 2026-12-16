// ── Always-on webview error capture (postmortem card 1) ─────────────────────
//
// The two-day OpenCode freeze hunt ended the moment a production build had
// `window.addEventListener('error')` armed: the ReferenceError that wedged
// every terminal was named in ONE probe run. Before that, nothing surfaced it
// — xterm swallows write callbacks that never fire, and the webview's console
// never reaches `tauri dev` stdout.
//
// This module is the collector: installed once at webview startup (main.tsx),
// it listens for BOTH `error` and `unhandledrejection`, formats each event
// (message, stack, timestamp, app version, source channel), and persists it
// through the Rust `record_debug_error` command into the app's SQLite
// (debug_errors, ring-buffered to ~500 rows). From there it is queryable by
// any agent: GET /debug/errors on the local launch server, `chatoss debug
// errors`, Settings → Diagnostics, and the diagnose_terminal tool.
//
// 🔴 THE COLLECTOR MUST NEVER CRASH THE APP ITSELF. Every listener body is
// wrapped; the invoke is fire-and-forget with a catch; and the install is
// guarded by a WINDOW FLAG that is never cleared — React StrictMode
// double-mounts effects in dev, and a probe guard that clears its timer on
// cleanup never runs (the hunt's probes died exactly this way). The listeners
// are registered once and never removed for the life of the webview.
//
// 🔴 Dependency-free on purpose: RootErrorBoundary imports captureWebviewError
// too, and the boundary must keep working when everything else is broken.

import { hasDesktopBridge } from './desktop';

/** The window flag that makes install idempotent across StrictMode remounts. */
const INSTALLED_FLAG = '__chatossErrorCaptureInstalled';

/** One captured error, exactly the shape Rust's record_debug_error expects. */
export interface CapturedErrorRecord {
    message: string;
    stack?: string;
    /** The capture channel: window.onerror / unhandledrejection /
     *  error-boundary / a named internal reporter (e.g. write-ack-watchdog). */
    source: string;
    appVersion?: string;
    /** Wall-clock millis (Date.now()) — the Rust side stamps its own too. */
    timestamp: number;
}

/** The app version, resolved lazily and cached (the Tauri app API is async). */
let cachedVersion: string | null = null;
let versionRequested = false;

const resolveAppVersion = (): string | null => {
    if (versionRequested) return cachedVersion;
    versionRequested = true;
    if (!hasDesktopBridge()) return null;
    void import('@tauri-apps/api/app')
        .then(({ getVersion }) => getVersion())
        .then((version) => {
            cachedVersion = version;
        })
        .catch(() => {
            /* version is nice-to-have; the error itself is the payload */
        });
    return null;
};

/**
 * Build the persisted record for one error. Pure and exported so the
 * formatting is unit-testable (errorCapture.test.ts).
 */
export const buildErrorRecord = (
    message: string,
    stack: string | undefined,
    source: string,
    appVersion: string | null,
    now: number,
): CapturedErrorRecord => {
    const record: CapturedErrorRecord = {
        message: String(message ?? '').slice(0, 2000) || '(no message)',
        source,
        timestamp: now,
    };
    if (stack) record.stack = String(stack).slice(0, 8000);
    if (appVersion) record.appVersion = appVersion;
    return record;
};

// ── Dedupe + rate limiting (an error storm must not become an IPC storm) ────
//
// 🔴 THE PROBLEM: captureWebviewError used to fire one invoke('record_debug_
// error') per event with NO dedupe or limit. One misbehaving component can
// throw once per PTY chunk — dozens of times a second — and every identical
// throw was a full IPC round-trip plus a new db row, for information the
// FIRST one already gave. Two independent guards, checked in this order:
//   (a) DEDUPE — an identical (message + source) repeat within 1s of the last
//       call is dropped, but counted; the count rides along on the next
//       DISTINCT record's message (" (+12 identical suppressed)") so the
//       information is collapsed, never silently lost.
//   (b) RATE CAP — at most 20 records per rolling second, regardless of
//       content (a storm of DIFFERENT messages — one per chunk, each naming a
//       different line — would sail straight through the dedupe check).
//       Calls past the cap are dropped and counted; the tally is flushed as
//       ONE synthetic summary record the moment the next window's first call
//       arrives — there is no timer here, so "the next call" is the only
//       occasion this module ever gets to say anything.
//
// shouldRecordError is the pure decision — no IPC, no Date.now(), no module
// state, just (key, now, state) -> (actions, nextState) — so
// errorCapture.test.ts can drive it with literal timestamps under bare `npx
// tsx`. captureWebviewError below is the only thing that reads the real clock
// and touches the module-level state variable.

/** One thing to actually persist for an incoming error. An array because a
 *  window rollover can hand back BOTH the previous window's rate-limit
 *  summary AND this call's own outcome — a real error must never be dropped
 *  just to make room for the summary that explains OTHER drops. */
export type ErrorRecordAction =
    | { kind: 'record'; suppressedDuplicates: number }
    | { kind: 'rate-limit-summary'; suppressedCount: number };

export interface ErrorLimiterState {
    /** The `message + source` key of the most recent call (recorded OR
     *  suppressed), and when it happened — what dedupe compares against. */
    lastKey: string | null;
    lastAtMs: number;
    /** Identical-key calls suppressed since the last DISTINCT key, waiting to
     *  be folded into whichever record is next actually emitted. Carried
     *  forward across a rate-limited gap (not reset there) so a fold-in count
     *  is never dropped just because the next couple of calls got capped. */
    duplicatesSuppressed: number;
    /** The current rate-limit window: when it started, how many calls it has
     *  let through, and how many it has dropped for being over the cap. */
    windowStartMs: number;
    windowCount: number;
    windowRateLimited: number;
}

export const INITIAL_ERROR_LIMITER_STATE: ErrorLimiterState = {
    lastKey: null,
    lastAtMs: -Infinity,
    duplicatesSuppressed: 0,
    windowStartMs: -Infinity,
    windowCount: 0,
    windowRateLimited: 0,
};

const DUPLICATE_WINDOW_MS = 1_000;
const RATE_LIMIT_WINDOW_MS = 1_000;
const RATE_LIMIT_MAX_PER_WINDOW = 20;

/**
 * Decide what an incoming error (identified by `key`, arriving at `nowMs`)
 * should do to the persisted log, given the limiter's prior `state`. Pure —
 * every input is a parameter, every output is a return value — so a test can
 * drive it with literal timestamps instead of the real clock.
 */
export function shouldRecordError(
    key: string,
    nowMs: number,
    state: ErrorLimiterState,
): { actions: ErrorRecordAction[]; nextState: ErrorLimiterState } {
    // (a) Dedupe wins first: an identical repeat never even touches the rate
    // budget below — the exact case this exists for (one exception per PTY
    // chunk) is ONE key repeated, not twenty different ones.
    if (state.lastKey === key && nowMs - state.lastAtMs < DUPLICATE_WINDOW_MS) {
        return {
            actions: [],
            nextState: { ...state, lastAtMs: nowMs, duplicatesSuppressed: state.duplicatesSuppressed + 1 },
        };
    }

    // Roll the rate-limit window over once it has elapsed (true on the very
    // first call too, since windowStartMs starts at -Infinity). Whatever it
    // suppressed is flushed as a summary action NOW — the only chance it
    // gets, since nothing here runs on a timer.
    const actions: ErrorRecordAction[] = [];
    let { windowStartMs, windowCount, windowRateLimited } = state;
    if (nowMs - windowStartMs >= RATE_LIMIT_WINDOW_MS) {
        if (windowRateLimited > 0) actions.push({ kind: 'rate-limit-summary', suppressedCount: windowRateLimited });
        windowStartMs = nowMs;
        windowCount = 0;
        windowRateLimited = 0;
    }

    // (b) Rate cap: a fresh, DIFFERENT message every time still floods the
    // channel, so this bounds volume regardless of content.
    if (windowCount >= RATE_LIMIT_MAX_PER_WINDOW) {
        return {
            actions,
            nextState: {
                lastKey: key,
                lastAtMs: nowMs,
                duplicatesSuppressed: state.duplicatesSuppressed,
                windowStartMs,
                windowCount,
                windowRateLimited: windowRateLimited + 1,
            },
        };
    }

    actions.push({ kind: 'record', suppressedDuplicates: state.duplicatesSuppressed });
    return {
        actions,
        nextState: {
            lastKey: key,
            lastAtMs: nowMs,
            duplicatesSuppressed: 0,
            windowStartMs,
            windowCount: windowCount + 1,
            windowRateLimited,
        },
    };
}

/** Mutable limiter state for the real collector — the only state this module
 *  keeps outside a function argument. Module-scoped like INSTALLED_FLAG
 *  above, for the same reason: one collector for the life of the webview. */
let limiterState: ErrorLimiterState = INITIAL_ERROR_LIMITER_STATE;

/** " (+N identical suppressed)" — the fold-in note a distinct record carries
 *  when one or more identical repeats were dropped right before it. */
const withSuppressedNote = (message: string, suppressedDuplicates: number): string =>
    suppressedDuplicates > 0 ? `${message} (+${suppressedDuplicates} identical suppressed)` : message;

/**
 * The actual IPC write. Split out of captureWebviewError so both a normal
 * record and a synthetic rate-limit summary go through the same
 * fire-and-forget, fully guarded path.
 */
const persistErrorRecord = (record: CapturedErrorRecord): void => {
    try {
        if (!hasDesktopBridge()) return;
        void import('@tauri-apps/api/core')
            .then(({ invoke }) =>
                invoke('record_debug_error', {
                    req: {
                        message: record.message,
                        stack: record.stack ?? null,
                        source: record.source,
                        appVersion: record.appVersion ?? null,
                    },
                }),
            )
            .catch(() => {
                /* the debug log must never be able to take the app down */
            });
    } catch {
        /* never throw from the error reporter */
    }
};

/**
 * Persist one captured error through the Rust command. Fire-and-forget and
 * fully guarded: a broken bridge or db must never turn the error reporter
 * into a second error.
 *
 * Every record runs through the dedupe + rate limiter above before it ever
 * reaches an invoke — see the block comment above shouldRecordError for why.
 */
export const captureWebviewError = (record: CapturedErrorRecord): void => {
    try {
        const { actions, nextState } = shouldRecordError(record.message + record.source, record.timestamp, limiterState);
        limiterState = nextState;
        for (const action of actions) {
            if (action.kind === 'record') {
                persistErrorRecord({ ...record, message: withSuppressedNote(record.message, action.suppressedDuplicates) });
            } else {
                persistErrorRecord({
                    message: `${action.suppressedCount} webview errors suppressed by the rate limit in the last second`,
                    source: 'error-rate-limiter',
                    timestamp: record.timestamp,
                });
            }
        }
    } catch {
        /* never throw from the error reporter */
    }
};

/** Capture + persist in one call — the entry point for internal reporters
 *  (the write-ack watchdog, RootErrorBoundary). */
export const reportWebviewError = (
    message: string,
    opts: { stack?: string; source: string },
): void => {
    try {
        captureWebviewError(
            buildErrorRecord(message, opts.stack, opts.source, resolveAppVersion(), Date.now()),
        );
    } catch {
        /* never throw from the error reporter */
    }
};

// ── Reading the log back (Settings → Diagnostics, diagnose_terminal) ────────

/** One stored error, as list_debug_errors returns it. */
export interface StoredDebugError {
    id: number;
    message: string;
    stack: string | null;
    source: string | null;
    appVersion: string | null;
    createdAt: number;
}

/** Recent captured errors, newest first. Off-desktop answers an empty list. */
export const listDebugErrors = async (limit = 100): Promise<StoredDebugError[]> => {
    if (!hasDesktopBridge()) return [];
    try {
        const { invoke } = await import('@tauri-apps/api/core');
        return await invoke<StoredDebugError[]>('list_debug_errors', { limit });
    } catch {
        return [];
    }
};

/** Clear the whole debug error log. Off-desktop no-ops. */
export const clearDebugErrors = async (): Promise<void> => {
    if (!hasDesktopBridge()) return;
    try {
        const { invoke } = await import('@tauri-apps/api/core');
        await invoke('clear_debug_errors');
    } catch {
        /* best effort */
    }
};

/**
 * Install the always-on global listeners. Idempotent via a window flag that is
 * NEVER cleared — StrictMode's dev double-mount must not re-arm or disarm the
 * collector, and no cleanup path removes the listeners.
 */
export const installErrorCapture = (): void => {
    try {
        if (typeof window === 'undefined') return;
        const flag = window as unknown as Record<string, unknown>;
        if (flag[INSTALLED_FLAG]) return;
        flag[INSTALLED_FLAG] = true;

        window.addEventListener('error', (event) => {
            try {
                const message =
                    event.message ||
                    (event.error instanceof Error ? event.error.message : 'Unknown error');
                const stack = event.error instanceof Error ? event.error.stack : undefined;
                reportWebviewError(message, { stack, source: 'window.onerror' });
            } catch {
                /* the collector must never crash the app */
            }
        });

        window.addEventListener('unhandledrejection', (event) => {
            try {
                const reason = event.reason;
                const message =
                    reason instanceof Error
                        ? reason.message
                        : typeof reason === 'string'
                          ? reason
                          : `Unhandled promise rejection: ${String(reason ?? 'unknown reason')}`;
                const stack = reason instanceof Error ? reason.stack : undefined;
                reportWebviewError(message, { stack, source: 'unhandledrejection' });
            } catch {
                /* the collector must never crash the app */
            }
        });
    } catch {
        /* never throw from the installer */
    }
};
