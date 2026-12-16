// backgroundApi — the host helper that RUNS one background task headless.
//
// The scheduler (lib/useBackgroundTasks) decides WHEN a task is due; this module
// EXECUTES a single fire: mount the installed app in an offscreen headless iframe
// (appRuntime.launchApp({ headless: true })), wait for it to register its
// window.chatoss.background.onTask handler, invoke that handler with the task id,
// enforce a hard time budget, then dispose the session — win, lose, or timeout.
//
// UI-only capabilities no-op headless (there's no window): webview embed/open,
// fileDrop. data/scopedData, http, notifications, chat.runTurn, clipboardWrite
// work — enough to fetch, store, and notify. capOff + the per-app Permissions
// toggles still apply (the bridge is built from the app's manifest as usual).
//
// Nothing here schedules or persists — that's useBackgroundTasks. This is a pure
// "run once, bounded, then clean up" primitive so the scheduler stays simple.

import { appFolderFor, type ExternalAppRecord } from './externalApps';
import { launchApp, type AppFolder } from './appRuntime';

/** Default per-run time budget. Over this the headless instance is force-disposed
 *  (Phase 3 §6). Conservative — background work should be SHORT and idempotent. */
export const DEFAULT_BACKGROUND_BUDGET_MS = 60_000;

export type BackgroundRunStatus = 'success' | 'failed' | 'timeout';

export interface BackgroundRunOutcome {
    status: BackgroundRunStatus;
    /** One-line human summary (or error text) for the runs history. */
    summary?: string;
}

// A distinct sentinel so a task that legitimately resolves undefined isn't
// mistaken for the budget firing.
const TIMEOUT = Symbol('background-run-timeout');

const errText = (err: unknown): string => {
    const msg = err instanceof Error ? err.message : String(err);
    return msg.replace(/\s+/g, ' ').trim().slice(0, 200) || 'Unknown error.';
};

/**
 * Run ONE background task to completion (or its budget), headless. ALWAYS disposes
 * the session before resolving. Never rejects — the outcome is returned so the
 * scheduler can record it in the runs history.
 */
export const runHeadlessBackgroundTask = async (
    record: ExternalAppRecord,
    taskId: string,
    opts?: { budgetMs?: number },
): Promise<BackgroundRunOutcome> => {
    const budgetMs = Math.max(1_000, opts?.budgetMs ?? DEFAULT_BACKGROUND_BUDGET_MS);

    let folder: AppFolder;
    try {
        folder = appFolderFor(record);
    } catch (err) {
        return { status: 'failed', summary: `Could not load the app: ${errText(err)}` };
    }

    // Mount headless. document.body is just the DOM host — launchApp parks the
    // iframe offscreen at 1×1 (never shown) when headless.
    const session = launchApp(document.body, folder, { headless: true });

    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
        const budget = new Promise<typeof TIMEOUT>((resolve) => {
            timer = setTimeout(() => resolve(TIMEOUT), budgetMs);
        });
        const result = await Promise.race([
            session.bridge.runBackgroundTask(taskId).then(() => 'ok' as const),
            budget,
        ]);
        if (result === TIMEOUT) {
            return {
                status: 'timeout',
                summary: `Timed out after ${Math.round(budgetMs / 1000)}s (force-stopped).`,
            };
        }
        return { status: 'success' };
    } catch (err) {
        return { status: 'failed', summary: errText(err) };
    } finally {
        if (timer !== undefined) clearTimeout(timer);
        // Force-dispose — win, lose, or timeout. Removes the iframe, tears down
        // subscriptions/embedded views, and unregisters the app's tool executors.
        try {
            session.close();
        } catch {
            // best-effort cleanup
        }
    }
};
