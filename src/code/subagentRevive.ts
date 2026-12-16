/* ──────────────────────────────────────────────────────────────────────────
 * subagentRevive — the pure "a running sub-agent is never terminal" rule.
 *
 * 🔴 The bug this exists to prevent (fixed 2026-08-21): the `⏹ Stopped` marker
 * on a sub-agent was STICKY. `stopSubagent` stamps the registry entry
 * `status: 'stopped'` synchronously (so the marker appears the instant the user
 * clicks Stop, without waiting for the aborted turn's `finally` to clear
 * runStatusById). Nothing ever un-stamped it. So the moment the orchestrator
 * re-messaged that sub-agent — `message_subagent`, the `spawn_subagent`
 * continue-an-existing-sub-agent path, or a queued message draining into a new
 * user turn — a genuinely RUNNING sub-agent still rendered "⏹ Stopped", and
 * SubAgentTranscript's `running = status === 'running' && !stopped` gate
 * suppressed the "Working…" spinner for the whole run. The user watched a live
 * sub-agent edit files while the UI insisted it had been stopped.
 *
 * Every one of those paths funnels through `runTurn`, which calls
 * `setRunStatus(conversationId, 'running')` exactly once at turn start — so
 * that is the single place the revive belongs, and this is the pure rule it
 * applies. Extracted as a module (like `subagentQueuedSelector.ts`) purely so
 * the invariant is unit-testable: `useChat.ts` cannot be imported in a bare
 * `tsx` process (React + the Tauri bridge + the DB layer come with it).
 * ──────────────────────────────────────────────────────────────────────── */

import type { SubagentRef, SubagentStatus } from '../lib/orchestratorTools';

/** The registry statuses that mean "this sub-agent has settled". */
const TERMINAL: readonly SubagentStatus[] = ['done', 'failed', 'stopped'];

/** True when `status` is one of the settled statuses. */
export function isTerminalSubagentStatus(status: SubagentStatus): boolean {
    return TERMINAL.includes(status);
}

/**
 * Revive every registry entry for `subId` that is currently in a terminal state
 * (done / failed / stopped) back to `'running'`, because a new turn just STARTED
 * on that conversation.
 *
 * - Scans every orchestrator's list: the caller (`runTurn`) knows only the
 *   conversation id, not which orchestrator owns it, and a defensive duplicate
 *   entry under a second orchestrator must not keep the stale marker alive.
 * - Clears `endedAt` — the run has not ended; a non-null `endedAt` also outranks
 *   a live entry in `dedupeSubagentRegistry`'s recency tie-break.
 * - Leaves `startedAt` and `summary` alone: `startedAt` orders the bar's nodes
 *   (rewriting it would reshuffle them mid-run) and the previous summary is the
 *   best label available until the new turn produces one.
 * - 🔴 Returns the SAME object reference when nothing needed reviving, so it can
 *   be used inside a React state updater on EVERY turn start without forcing a
 *   re-render (React bails out on an identical reference).
 */
export function reviveSubagentRegistry(
    record: Record<string, SubagentRef[]>,
    subId: string,
): Record<string, SubagentRef[]> {
    let changed = false;
    const next: Record<string, SubagentRef[]> = {};
    for (const [orchId, list] of Object.entries(record)) {
        let listChanged = false;
        const updated = list.map((entry) => {
            if (entry.id !== subId || !isTerminalSubagentStatus(entry.status)) return entry;
            listChanged = true;
            // 🔴 Drop `interrupted` too: it only ever accompanies a terminal `stopped`
            // (a turn cut off by a web-view restart — turn/reloadRecovery.ts). A sub-agent
            // that is running again is not interrupted any more, and a surviving flag would
            // make the bar and the finished-signal call a healthy run "interrupted".
            const { interrupted: _interrupted, ...rest } = entry;
            return { ...rest, status: 'running' as SubagentStatus, endedAt: null };
        });
        if (listChanged) changed = true;
        next[orchId] = listChanged ? updated : list;
    }
    return changed ? next : record;
}
