// The background-task scheduler — the host side of the `background` capability.
//
// Modeled on the Auto app's scheduler (src/auto/useAutomations.ts), NOT reinvented:
// a ~30s interval + a window-focus listener + a startup pass fire due tasks while
// ChatOSS is open (a closed app WINDOW is fine; a full ⌘Q is not — Phase 3 scope
// 3a). It reuses the Auto trigger + computeNextRunAt verbatim, and floors the
// interval at 5 min the same way.
//
// The task DECLARATIONS come from installed apps' manifests (backgroundTasks); this
// hook owns only the SCHEDULING STATE (nextRunAt + a capped runs history) per
// app×task, persisted in SQLite (eager domain `background_tasks`). When a task is
// due it hands off to backgroundApi.runHeadlessBackgroundTask, which mounts the app
// headless, invokes its background.onTask handler, enforces a time budget, and
// disposes it. Runs are SERIALIZED (one at a time, globally) — the simplest safe
// concurrency cap, and it means the first-use consent prompt never races itself.
//
// Consent: firing a task is gated on isCapabilityEnabled(appId,'background') (the
// per-app Permissions toggle; off → the task never fires) AND, for a non-trusted
// external app, a first-use requestApproval('background') prompt (a trusted app
// auto-allows; "Deny" persists a 'denied' grant → the toggle flips off → it stops).

import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { computeNextRunAt, triggerIntervalMs } from '../auto/types';
import type { BackgroundTaskDecl } from './appManifest';
import {
    getCapabilityGrantsVersion,
    isCapabilityEnabled,
    requestApproval,
    subscribeCapabilityGrants,
} from './approvals';
import { DEFAULT_BACKGROUND_BUDGET_MS, runHeadlessBackgroundTask } from './backgroundApi';
import { dbBackup, dbClaimFlag, dbLastBackup } from './desktop';
import { DOMAIN_BACKGROUND_TASKS, getPreloadedContent } from './db';
import { getExternalApp, isExternalAppsReady, useExternalApps, type ExternalAppRecord } from './externalApps';
import { registerQuitHandler } from './quitHandlers';
import { reportSleepActivity } from './sleepBlocker';
import { useDbPersist } from './useDbPersist';
import { useDomainSync } from './useDomainSync';
import { isLeaderWindow } from './windowRole';
import { scheduleOccurrenceKey } from '../auto/types';

const createId = (): string => `${Date.now()}-${Math.random().toString(16).slice(2)}`;

const BACKGROUND_TASKS_LS_KEY = 'chatoss.background.tasks.v1';

// RC-3: catch-up fires are staggered by a random 0–2s so a relaunch never
// fires every overdue task in the same instant (the global run chain already
// caps concurrency at one).
const CATCH_UP_JITTER_MS = 2_000;

/** Runs kept per task (newest-first), like Auto's MAX_RUNS_KEPT. */
export const MAX_BACKGROUND_RUNS_KEPT = 50;

export type BackgroundRunStatus =
    | 'running'
    | 'success'
    | 'failed'
    | 'timeout'
    | 'denied'
    | 'interrupted' // the app quit/crashed while the run was in flight (RC-2)
    | 'skipped'; // overdue by more than one interval — deliberately not fired (RC-3)

export interface BackgroundRun {
    id: string;
    startedAt: number;
    finishedAt?: number;
    status: BackgroundRunStatus;
    /** One-line outcome/error for the Activity view. */
    summary?: string;
    /** 'schedule' (the timer) or 'manual' (Run now). */
    firedBy: 'schedule' | 'manual';
}

/** Per app×task scheduling state, persisted across restarts.
 *  `id` = `${appId}::${taskId}` (the SQLite dirty-diff keys on it). */
export interface BackgroundTaskState {
    id: string;
    appId: string;
    taskId: string;
    /** Next scheduled fire (ms epoch). Absent for manual tasks / when disabled. */
    nextRunAt?: number;
    lastRunAt?: number;
    /** Newest-first, capped at MAX_BACKGROUND_RUNS_KEPT. */
    runs: BackgroundRun[];
}

/** A declared task joined with its live state — for the Activity view. */
export interface LiveBackgroundTask {
    key: string;
    appId: string;
    appName: string;
    task: BackgroundTaskDecl;
    /** isCapabilityEnabled(appId,'background') — off = the task won't fire. */
    enabled: boolean;
    state: BackgroundTaskState;
    running: boolean;
}

export interface BackgroundStore {
    /** Every installed app's declared tasks, joined with state (for an Activity view). */
    tasks: LiveBackgroundTask[];
    /** Fire a task immediately (manual). No-op if it's already running or the
     *  capability is off. */
    runNow: (appId: string, taskId: string) => void;
    /** Keys (`${appId}::${taskId}`) currently queued or running. */
    runningKeys: ReadonlySet<string>;
}

const loadStates = (): BackgroundTaskState[] => {
    const preloaded = getPreloadedContent(DOMAIN_BACKGROUND_TASKS);
    if (preloaded) return preloaded as BackgroundTaskState[];
    try {
        const stored = localStorage.getItem(BACKGROUND_TASKS_LS_KEY);
        const parsed = stored ? (JSON.parse(stored) as BackgroundTaskState[]) : [];
        return Array.isArray(parsed) ? parsed : [];
    } catch {
        return [];
    }
};

const saveStatesLocal = (states: readonly BackgroundTaskState[]): void => {
    try {
        localStorage.setItem(BACKGROUND_TASKS_LS_KEY, JSON.stringify(states));
    } catch {
        // browser-preview fallback only; desktop persists via SQLite
    }
};

const keyOf = (appId: string, taskId: string): string => `${appId}::${taskId}`;

/** The next fire time for a trigger, treating a NEW interval task specially: it
 *  runs shortly after it's enabled (fire on the next tick) rather than waiting a
 *  full interval, so the first sync/poll isn't delayed. Subsequent fires use
 *  computeNextRunAt (which floors the interval at 5 min). daily/weekly compute
 *  their next occurrence normally; manual has no schedule. */
const initialNextRunAt = (trigger: BackgroundTaskDecl['trigger'], now: number): number | undefined => {
    if (trigger.type === 'manual') return undefined;
    if (trigger.type === 'interval') return now; // fire soon, then on the interval
    return computeNextRunAt(trigger, now) ?? undefined;
};

export function useBackgroundTasks(): BackgroundStore {
    const records = useExternalApps();
    const [states, setStates] = useState<BackgroundTaskState[]>(loadStates);
    const [runningKeys, setRunningKeys] = useState<ReadonlySet<string>>(new Set<string>());

    useDbPersist(DOMAIN_BACKGROUND_TASKS, states, false, saveStatesLocal);
    // Receive cross-window writes (Phase 4 ②): the leader fires headless tasks and
    // records run history; secondaries fold those changes in here (their Activity
    // view is read-only). Reseeded baselines stop a secondary's persist from
    // clobbering the leader's run history (the increment-① last-writer-wins hazard).
    useDomainSync(DOMAIN_BACKGROUND_TASKS, setStates);

    // Refs so the interval-driven scheduler reads current data without re-subscribing.
    const statesRef = useRef(states);
    useEffect(() => {
        statesRef.current = states;
    }, [states]);
    const recordsRef = useRef(records);
    useEffect(() => {
        recordsRef.current = records;
    }, [records]);

    // Keys currently queued/running (one run at a time per task).
    const runningRef = useRef<Set<string>>(new Set());
    // A serial execution chain: every fire runs after the previous finishes, so
    // runs never overlap and two first-use prompts can't race.
    const runChainRef = useRef<Promise<void>>(Promise.resolve());

    const syncRunningKeys = useCallback(() => {
        setRunningKeys(new Set(runningRef.current));
        // Keep-awake (Kanban card 8): a headless background run must be able to
        // finish, so hold the OS sleep assertion while any is queued/running.
        // This is the scheduler's single publish point, and the hook is mounted
        // exactly once at the app root — see lib/sleepBlocker.ts.
        reportSleepActivity('app-background', runningRef.current.size > 0);
    }, []);

    // ── State updates ──────────────────────────────────────────────────────────
    const upsertState = useCallback(
        (appId: string, taskId: string, updater: (state: BackgroundTaskState) => BackgroundTaskState) => {
            setStates((prev) => {
                const id = keyOf(appId, taskId);
                const idx = prev.findIndex((s) => s.id === id);
                const base: BackgroundTaskState = idx >= 0 ? prev[idx] : { id, appId, taskId, runs: [] };
                const next = updater(base);
                if (idx >= 0) {
                    const copy = prev.slice();
                    copy[idx] = next;
                    return copy;
                }
                return [next, ...prev];
            });
        },
        [],
    );

    const patchRun = useCallback(
        (appId: string, taskId: string, runId: string, patch: Partial<BackgroundRun>) => {
            upsertState(appId, taskId, (state) => ({
                ...state,
                runs: state.runs.map((run) => (run.id === runId ? { ...run, ...patch } : run)),
            }));
        },
        [upsertState],
    );

    // ── Firing a run ─────────────────────────────────────────────────────────────
    const fire = useCallback(
        async (record: ExternalAppRecord, task: BackgroundTaskDecl, firedBy: 'schedule' | 'manual'): Promise<void> => {
            const now = Date.now();
            // Advance the schedule from NOW first, so a slow run/prompt can't stack fires.
            if (task.trigger.type !== 'manual') {
                upsertState(record.id, task.id, (state) => ({
                    ...state,
                    nextRunAt: computeNextRunAt(task.trigger, now) ?? undefined,
                }));
            }

            // First-use consent for external apps (a trusted app / prior 'always'
            // returns immediately without a prompt). A persisted 'denied' can't reach
            // here — checkDue/runNow gate on isCapabilityEnabled first.
            if (!record.manifest.builtIn) {
                const decision = await requestApproval({
                    appId: record.id,
                    appName: record.manifest.name,
                    capability: 'background',
                    what: `Run the background task "${task.name || task.id}"`,
                    why: 'This app runs a scheduled task in the background, even while its window is closed.',
                });
                if (decision === 'denied') {
                    const deniedRun: BackgroundRun = {
                        id: createId(),
                        startedAt: now,
                        finishedAt: Date.now(),
                        status: 'denied',
                        summary: 'Permission denied.',
                        firedBy,
                    };
                    upsertState(record.id, task.id, (state) => ({
                        ...state,
                        lastRunAt: now,
                        runs: [deniedRun, ...state.runs].slice(0, MAX_BACKGROUND_RUNS_KEPT),
                    }));
                    return;
                }
            }

            // Record a 'running' entry, then execute headless.
            const runId = createId();
            const startedAt = Date.now();
            const runningRun: BackgroundRun = { id: runId, startedAt, status: 'running', firedBy };
            upsertState(record.id, task.id, (state) => ({
                ...state,
                lastRunAt: startedAt,
                runs: [runningRun, ...state.runs].slice(0, MAX_BACKGROUND_RUNS_KEPT),
            }));

            const outcome = await runHeadlessBackgroundTask(record, task.id, {
                budgetMs: DEFAULT_BACKGROUND_BUDGET_MS,
            });
            patchRun(record.id, task.id, runId, {
                status: outcome.status,
                finishedAt: Date.now(),
                summary: outcome.summary,
            });
        },
        [upsertState, patchRun],
    );

    // Queue a fire on the serial chain. One at a time per task (a second request
    // while queued/running is dropped); globally serialized via runChainRef.
    const enqueueFire = useCallback(
        (record: ExternalAppRecord, task: BackgroundTaskDecl, firedBy: 'schedule' | 'manual') => {
            const key = keyOf(record.id, task.id);
            if (runningRef.current.has(key)) return;
            runningRef.current.add(key);
            syncRunningKeys();
            runChainRef.current = runChainRef.current
                .then(() => fire(record, task, firedBy))
                .catch(() => {
                    // fire() already records failures; never let one break the chain
                })
                .finally(() => {
                    runningRef.current.delete(key);
                    syncRunningKeys();
                });
        },
        [fire, syncRunningKeys],
    );

    // ── Scheduler ──────────────────────────────────────────────────────────────
    // 🔴 Cross-window dedupe (same root cause as the Auto app's "daily task ran
    // 4×" bug): `isLeaderWindow()` misreports freshly-created extra windows as
    // the leader during early boot (src/lib/windowState.ts `resolveWindowLabel`),
    // so every open window ran this loop and fired. The atomic SQLite claim below
    // makes exactly one window win per (appId, taskId, occurrence); the losers
    // skip. Correctness no longer depends on leader detection. See useAutomations.
    //
    // RC-3 additions on top of the claim: a trigger overdue by MORE than its own
    // interval is skipped and recorded as 'skipped' (never fired late), the
    // schedule advances at claim time (a claimed occurrence can't wedge), and
    // catch-up fires are staggered with jitter (the global run chain already
    // caps concurrency at one).
    const checkDue = useCallback(async () => {
        const now = Date.now();
        for (const record of recordsRef.current) {
            if (!isCapabilityEnabled(record.id, 'background')) continue;
            for (const task of record.manifest.backgroundTasks ?? []) {
                if (task.trigger.type === 'manual') continue;
                const state = statesRef.current.find((s) => s.id === keyOf(record.id, task.id));
                if (!state || state.nextRunAt === undefined || state.nextRunAt > now) continue;
                // RC-3 staleness: overdue by more than one full interval → skip.
                const intervalMs = triggerIntervalMs(task.trigger);
                const overdueMs = now - state.nextRunAt;
                if (intervalMs !== null && overdueMs > intervalMs) {
                    const skipped: BackgroundRun = {
                        id: createId(),
                        startedAt: state.nextRunAt,
                        finishedAt: now,
                        status: 'skipped',
                        summary: `Skipped — overdue by ${Math.round(overdueMs / 60_000)} min (more than one interval).`,
                        firedBy: 'schedule',
                    };
                    upsertState(record.id, task.id, (current) => ({
                        ...current,
                        nextRunAt: computeNextRunAt(task.trigger, now) ?? undefined,
                        runs: [skipped, ...current.runs].slice(0, MAX_BACKGROUND_RUNS_KEPT),
                    }));
                    continue;
                }
                // Claim this scheduled occurrence across all windows before firing.
                const occKey = scheduleOccurrenceKey(task.trigger, state.nextRunAt);
                if (occKey) {
                    const claimed = await dbClaimFlag(`bg_ran::${record.id}::${task.id}::${occKey}`, String(now));
                    if (!claimed) continue; // another window already fired this occurrence
                }
                // Advance the schedule at claim time so a claimed occurrence
                // can never wedge the next tick.
                upsertState(record.id, task.id, (current) => ({
                    ...current,
                    nextRunAt: computeNextRunAt(task.trigger, now) ?? undefined,
                }));
                // RC-3: stagger catch-up fires with jitter.
                const delay = Math.random() * CATCH_UP_JITTER_MS;
                window.setTimeout(() => enqueueFire(record, task, 'schedule'), delay);
            }
        }
    }, [enqueueFire, upsertState]);

    useEffect(() => {
        // Leader-only scheduling (Phase 4 increment ①): only the 'main' window
        // runs the interval/focus/startup ticks. This is an OPTIMIZATION that
        // keeps idle secondaries from spamming the claim — NOT the dedupe guard.
        // The real cross-window guard is the atomic SQLite claim in `checkDue`
        // (see its comment): a window that wrongly believes it is the leader
        // (isLeaderWindow misreports freshly-created extra windows during early
        // boot) still can't double-fire — the claim makes exactly one window win
        // per scheduled occurrence. Reconcile + persistence stay active in every
        // window. See lib/windowRole.ts + the §A4 design doc.
        if (!isLeaderWindow()) return;
        const interval = window.setInterval(checkDue, 30_000);
        const onFocus = () => checkDue();
        window.addEventListener('focus', onFocus);
        // One startup pass (missed schedules + new interval tasks fire on launch).
        const startup = window.setTimeout(checkDue, 4_000);
        return () => {
            window.clearInterval(interval);
            window.removeEventListener('focus', onFocus);
            window.clearTimeout(startup);
        };
    }, [checkDue]);

    // ── Reconcile declared tasks ↔ persisted state ──────────────────────────────
    // Add state for newly-declared tasks (seed their first fire time) and prune
    // state for tasks/apps that no longer exist (uninstalled or manifest-changed).
    useEffect(() => {
        // Leader-only (Phase 4 increment ①): a secondary window's stale `states`
        // must never persist over the leader's run history (last-writer-wins
        // clobber). Cross-window state sync is increment ②. See lib/windowRole.ts.
        if (!isLeaderWindow()) return;
        // 🔴 Wait until the installed-apps store has actually LOADED. On desktop
        // it loads async while our states preload eagerly — reconciling against
        // the still-empty list would read every installed app as "uninstalled",
        // prune ALL persisted state (wiping runs history), and re-seed interval
        // tasks with nextRunAt=now on every launch. initExternalApps() ends with
        // notify(), which changes `records` identity, so this effect re-runs the
        // moment the store is ready — including for a genuinely-zero-app store.
        if (!isExternalAppsReady()) return;
        const declared = new Map<string, { appId: string; task: BackgroundTaskDecl }>();
        for (const record of records) {
            for (const task of record.manifest.backgroundTasks ?? []) {
                declared.set(keyOf(record.id, task.id), { appId: record.id, task });
            }
        }
        setStates((prev) => {
            const now = Date.now();
            const byKey = new Map(prev.map((s) => [s.id, s]));
            let changed = false;
            for (const [key, { appId, task }] of declared) {
                const existing = byKey.get(key);
                if (!existing) {
                    byKey.set(key, {
                        id: key,
                        appId,
                        taskId: task.id,
                        nextRunAt: initialNextRunAt(task.trigger, now),
                        runs: [],
                    });
                    changed = true;
                } else if (task.trigger.type !== 'manual' && existing.nextRunAt === undefined) {
                    // A previously-manual task became scheduled (manifest update).
                    byKey.set(key, { ...existing, nextRunAt: initialNextRunAt(task.trigger, now) });
                    changed = true;
                }
            }
            for (const key of [...byKey.keys()]) {
                if (!declared.has(key)) {
                    byKey.delete(key);
                    changed = true;
                }
            }
            return changed ? [...byKey.values()] : prev;
        });
    }, [records]);

    // ── Startup reconcile (RC-2) ───────────────────────────────────────────────
    // Any run persisted as 'running' by a PREVIOUS session has no live process
    // now — mark it interrupted so the history is honest instead of showing a
    // phantom success.
    useEffect(() => {
        setStates((prev) => {
            let changed = false;
            const next = prev.map((state) => {
                let runsChanged = false;
                const runs = state.runs.map((run) => {
                    if (run.status === 'running') {
                        runsChanged = true;
                        return {
                            ...run,
                            status: 'interrupted' as const,
                            finishedAt: Date.now(),
                            summary: run.summary ?? 'Interrupted — the app quit while this run was in flight.',
                        };
                    }
                    return run;
                });
                if (!runsChanged) return state;
                changed = true;
                return { ...state, runs };
            });
            return changed ? next : prev;
        });
    }, []);

    // ── Quit handler (RC-4) ─────────────────────────────────────────────────────
    // Mark any in-flight run interrupted BEFORE the quit flush, so the
    // persisted status is honest.
    useEffect(() => {
        return registerQuitHandler(() => {
            const now = Date.now();
            setStates((prev) => {
                let changed = false;
                const next = prev.map((state) => {
                    let runsChanged = false;
                    const runs = state.runs.map((run) => {
                        if (run.status === 'running') {
                            runsChanged = true;
                            return {
                                ...run,
                                status: 'interrupted' as const,
                                finishedAt: now,
                                summary: 'Interrupted — the app quit while this run was in flight.',
                            };
                        }
                        return run;
                    });
                    if (!runsChanged) return state;
                    changed = true;
                    return { ...state, runs };
                });
                return changed ? next : prev;
            });
        });
    }, []);

    // ── Nightly backup (RC-5) ──────────────────────────────────────────────────
    // The host's own durability schedule, riding the same hook the background
    // task scheduler lives in: every 30 min, check whether the last VACUUM
    // INTO backup is older than a day; if so (or never), run one. The backup
    // is ONE self-contained file — never a copy of chatoss.db alone, which
    // would be WAL-unsafe. Leader-only so N windows don't race the backup.
    useEffect(() => {
        if (!isLeaderWindow()) return;
        const BACKUP_INTERVAL_MS = 24 * 60 * 60_000;
        const CHECK_INTERVAL_MS = 30 * 60_000;
        const maybeBackup = async (): Promise<void> => {
            try {
                const last = await dbLastBackup();
                if (last !== null && Date.now() - last < BACKUP_INTERVAL_MS) return;
                await dbBackup();
                console.info('[chatoss] nightly backup complete');
            } catch (err) {
                console.error('[chatoss] nightly backup failed:', err);
            }
        };
        const interval = window.setInterval(() => void maybeBackup(), CHECK_INTERVAL_MS);
        // First check shortly after launch (a machine that was off overnight
        // gets its backup on the next boot).
        const startup = window.setTimeout(() => void maybeBackup(), 30_000);
        return () => {
            window.clearInterval(interval);
            window.clearTimeout(startup);
        };
    }, []);

    // ── Manual run ───────────────────────────────────────────────────────────────
    const runNow = useCallback(
        (appId: string, taskId: string) => {
            // Leader-only (Phase 4 increment ①): a secondary window firing a headless
            // run would race the leader's globally-serialized run chain. See
            // lib/windowRole.ts + the design doc §A4.
            if (!isLeaderWindow()) {
                console.warn('[chatoss] background runNow ignored in a non-leader window (Phase 4 §A4).');
                return;
            }
            if (!isCapabilityEnabled(appId, 'background')) return;
            const record = getExternalApp(appId);
            const task = record?.manifest.backgroundTasks?.find((t) => t.id === taskId);
            if (!record || !task) return;
            enqueueFire(record, task, 'manual');
        },
        [enqueueFire],
    );

    // ── Live view (declared tasks joined with state) ────────────────────────────
    // Grant changes (the Permissions modal toggling `background`, a prompt being
    // answered) don't change records/states, so subscribe to the approvals store's
    // grant version — `enabled` below re-derives the instant a grant flips.
    const grantsVersion = useSyncExternalStore(
        subscribeCapabilityGrants,
        getCapabilityGrantsVersion,
        getCapabilityGrantsVersion,
    );
    const tasks = useMemo<LiveBackgroundTask[]>(() => {
        void grantsVersion; // dependency: re-derive `enabled` when any grant changes
        const byKey = new Map(states.map((s) => [s.id, s]));
        const out: LiveBackgroundTask[] = [];
        for (const record of records) {
            const enabled = isCapabilityEnabled(record.id, 'background');
            for (const task of record.manifest.backgroundTasks ?? []) {
                const key = keyOf(record.id, task.id);
                out.push({
                    key,
                    appId: record.id,
                    appName: record.manifest.name,
                    task,
                    enabled,
                    state: byKey.get(key) ?? { id: key, appId: record.id, taskId: task.id, runs: [] },
                    running: runningKeys.has(key),
                });
            }
        }
        return out;
    }, [records, states, runningKeys, grantsVersion]);

    return useMemo(() => ({ tasks, runNow, runningKeys }), [tasks, runNow, runningKeys]);
}
