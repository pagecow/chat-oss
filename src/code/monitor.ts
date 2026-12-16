// The monitor primitive — a NON-BLOCKING, time-boxed, fire-once watch.
//
// The agent calls `monitor` with a condition, an interval and a timeout; the
// engine registers it here and returns a monitor id IMMEDIATELY (the turn is
// never blocked on a wait loop). A poller in the engine calls `monitorTick`
// every second; when the condition matches — or the timeout expires — the
// monitor finishes and the engine's wake effect injects a turn telling the
// agent what happened. Fire-once: a finished monitor is never polled again
// (no zombie timers), and each result is delivered exactly once.
//
// Pure logic — no React, no Tauri bridge — so it is unit-testable under
// `npx tsx`. The condition CHECKER (file reads, pgrep) is injected by the
// engine, exactly like the handler groups inject their I/O.
//
// The one outside call is `reportSleepActivity` (lib/sleepBlocker.ts) from
// `bump()`, so a running monitor holds the OS keep-awake assertion — the turn
// that armed it has already ended, and the machine sleeping would stall the
// wake. That import is React/bridge-free by design (see the note on `hasBridge`
// there), so this file stays `npx tsx`-able.

import { reportSleepActivity } from '../lib/sleepBlocker';

export type MonitorCondition =
    | { kind: 'file_exists'; path: string }
    | { kind: 'file_contains'; path: string; pattern: string }
    | { kind: 'process_alive'; name: string }
    | { kind: 'process_gone'; name: string };

export type MonitorStatus = 'running' | 'matched' | 'timed_out' | 'error';

export interface MonitorSpec {
    id: string;
    conversationId: string;
    /** The project root the condition is checked against (the conversation's
     *  own root — a worktree chat's root differs from the open project). */
    projectRoot: string | null;
    condition: MonitorCondition;
    intervalMs: number;
    timeoutMs: number;
    startedAtMs: number;
    lastPollAtMs: number;
    status: MonitorStatus;
    /** What matched, or the error text — carried into the wake message. */
    detail: string | null;
    /** Set once the result has been delivered to the agent (wake fired). */
    notified: boolean;
}

export interface StartMonitor {
    id: string;
    conversationId: string;
    projectRoot: string | null;
    condition: MonitorCondition;
    intervalMs: number;
    timeoutMs: number;
    startedAtMs: number;
}

export const MONITOR_DEFAULT_INTERVAL_MS = 2_000;
export const MONITOR_DEFAULT_TIMEOUT_MS = 300_000;
export const MONITOR_MIN_INTERVAL_MS = 500;
export const MONITOR_MAX_TIMEOUT_MS = 2 * 60 * 60 * 1000;

/**
 * Parse the agent's `condition` string into a typed condition.
 *
 *   file_exists:<path>            — a file appears (path relative to the root)
 *   file_contains:<path>:<pat>    — a file contains a pattern
 *   process_alive:<name>          — a process matching <name> is running
 *   process_gone:<name>           — a process matching <name> has exited
 *
 * The pattern is matched against the LAST segment of the string, so a path or
 * pattern containing ':' still parses (split from the right).
 */
export function parseMonitorCondition(raw: string): MonitorCondition | { error: string } {
    const text = raw.trim();
    if (!text) return { error: 'monitor needs a "condition" string.' };
    const colon = text.indexOf(':');
    if (colon <= 0) {
        return {
            error:
                'Unknown monitor condition — use one of: file_exists:<path>, file_contains:<path>:<pattern>, process_alive:<name>, process_gone:<name>.',
        };
    }
    const kind = text.slice(0, colon);
    const rest = text.slice(colon + 1);
    switch (kind) {
        case 'file_exists': {
            const path = rest.trim();
            if (!path) return { error: 'file_exists needs a path, e.g. file_exists:tmp/scratch/build.log' };
            return { kind: 'file_exists', path };
        }
        case 'file_contains': {
            const sep = rest.lastIndexOf(':');
            if (sep <= 0) return { error: 'file_contains needs a path AND a pattern, e.g. file_contains:tmp/scratch/build.log:error' };
            const path = rest.slice(0, sep).trim();
            const pattern = rest.slice(sep + 1);
            if (!path || !pattern) return { error: 'file_contains needs a path AND a pattern, e.g. file_contains:tmp/scratch/build.log:error' };
            return { kind: 'file_contains', path, pattern };
        }
        case 'process_alive':
        case 'process_gone': {
            const name = rest.trim();
            if (!name) return { error: `${kind} needs a process name, e.g. ${kind}:opencode` };
            return { kind, name };
        }
        default:
            return {
                error:
                    'Unknown monitor condition — use one of: file_exists:<path>, file_contains:<path>:<pattern>, process_alive:<name>, process_gone:<name>.',
            };
    }
}

export class MonitorRegistry {
    private monitors = new Map<string, MonitorSpec>();
    private rev = 0;
    private listeners = new Set<() => void>();

    /** Bumped on every mutation — the wake effect's re-run trigger. */
    get revision(): number {
        return this.rev;
    }

    /**
     * 🔴 THE REACTIVE HOOK — the exact twin of BackgroundTaskRegistry.subscribe.
     * The engine owns this registry in a `useRef` and mutates it IN PLACE, so
     * without a subscription NO UI could ever react to a monitor arming,
     * firing, timing out or being cancelled — the "bare Working… spinner for
     * 10+ minutes" bug was exactly that invisibility. Every mutator funnels
     * through `bump()`, so a subscriber cannot miss one (monitor.test.ts
     * asserts the funnel). Returns the unsubscribe (React cleanup shape).
     */
    subscribe(listener: () => void): () => void {
        this.listeners.add(listener);
        return () => {
            this.listeners.delete(listener);
        };
    }

    /**
     * The ONE mutation funnel (mirrors BackgroundTaskRegistry.bump): bump the
     * revision AND report keep-awake activity AND notify subscribers. Never
     * touch `this.rev` anywhere else — a mutator that bumped it directly would
     * wake the engine's wake effect while leaving the sleep assertion stale,
     * which is precisely the per-call-site discipline that has failed here
     * before. A subscriber that throws is swallowed: a broken listener must
     * not abort a mutation half-applied, nor stop the remaining listeners.
     */
    private bump(): void {
        this.rev += 1;
        reportSleepActivity('code-monitor', this.hasRunning());
        // Iterate a copy — a listener may unsubscribe itself (React cleanup
        // racing a notify), which would otherwise mutate the set mid-iteration.
        for (const listener of [...this.listeners]) {
            try {
                listener();
            } catch {
                /* ignore — see above */
            }
        }
    }

    start(entry: StartMonitor): MonitorSpec {
        const monitor: MonitorSpec = {
            id: entry.id,
            conversationId: entry.conversationId,
            projectRoot: entry.projectRoot,
            condition: entry.condition,
            intervalMs: entry.intervalMs,
            timeoutMs: entry.timeoutMs,
            startedAtMs: entry.startedAtMs,
            lastPollAtMs: entry.startedAtMs,
            status: 'running',
            detail: null,
            notified: false,
        };
        this.monitors.set(monitor.id, monitor);
        this.bump();
        return monitor;
    }

    get(id: string): MonitorSpec | undefined {
        return this.monitors.get(id);
    }

    list(): MonitorSpec[] {
        return [...this.monitors.values()];
    }

    listForConversation(conversationId: string): MonitorSpec[] {
        return [...this.monitors.values()].filter((monitor) => monitor.conversationId === conversationId);
    }

    listRunning(): MonitorSpec[] {
        return [...this.monitors.values()].filter((monitor) => monitor.status === 'running');
    }

    hasRunning(): boolean {
        for (const monitor of this.monitors.values()) {
            if (monitor.status === 'running') return true;
        }
        return false;
    }

    /** At least one monitor for this conversation is still running. */
    hasRunningForConversation(conversationId: string): boolean {
        for (const monitor of this.monitors.values()) {
            if (monitor.conversationId === conversationId && monitor.status === 'running') return true;
        }
        return false;
    }

    /** Record a poll attempt (so the interval gate measures from the last poll). */
    touchPoll(id: string, now: number): void {
        const monitor = this.monitors.get(id);
        if (!monitor) return;
        monitor.lastPollAtMs = now;
        this.bump();
    }

    /** Finish a monitor (matched / timed_out / error). Fire-once: no-op if done. */
    finish(id: string, status: MonitorStatus, detail: string | null): MonitorSpec | undefined {
        const monitor = this.monitors.get(id);
        if (!monitor || monitor.status !== 'running') return undefined;
        monitor.status = status;
        monitor.detail = detail;
        this.bump();
        return monitor;
    }

    /** Finished monitors whose result has not been delivered to the agent yet. */
    pendingNotifications(): MonitorSpec[] {
        return [...this.monitors.values()].filter((monitor) => monitor.status !== 'running' && !monitor.notified);
    }

    markNotified(id: string): void {
        const monitor = this.monitors.get(id);
        if (!monitor || monitor.notified) return;
        monitor.notified = true;
        this.bump();
    }

    remove(id: string): void {
        if (this.monitors.delete(id)) this.bump();
    }
}

export interface MonitorCheckResult {
    matched: boolean;
    detail: string | null;
}

/**
 * One poller pass over every running monitor. The engine calls this on a 1s
 * interval while any monitor is running; `check` is the engine's injected
 * condition checker (file reads, pgrep). Returns the monitors that finished in
 * THIS pass, so the engine can bump its wake trigger.
 *
 * Fire-once semantics: a monitor that finished in an earlier pass is never
 * re-checked (listRunning excludes it), and the timeout check runs BEFORE the
 * condition check so an expired monitor is never polled again.
 */
export async function monitorTick(
    registry: MonitorRegistry,
    now: number,
    check: (condition: MonitorCondition, monitor: MonitorSpec) => Promise<MonitorCheckResult>,
): Promise<MonitorSpec[]> {
    const fired: MonitorSpec[] = [];
    for (const monitor of registry.listRunning()) {
        if (now >= monitor.startedAtMs + monitor.timeoutMs) {
            const finished = registry.finish(
                monitor.id,
                'timed_out',
                `no match within ${monitor.timeoutMs}ms (condition: ${describeCondition(monitor.condition)})`,
            );
            if (finished) fired.push(finished);
            continue;
        }
        if (now - monitor.lastPollAtMs < monitor.intervalMs) continue;
        registry.touchPoll(monitor.id, now);
        const result = await check(monitor.condition, monitor);
        if (result.matched) {
            const finished = registry.finish(monitor.id, 'matched', result.detail);
            if (finished) fired.push(finished);
        }
    }
    return fired;
}

export function describeCondition(condition: MonitorCondition): string {
    switch (condition.kind) {
        case 'file_exists':
            return `file_exists:${condition.path}`;
        case 'file_contains':
            return `file_contains:${condition.path}:${condition.pattern}`;
        case 'process_alive':
            return `process_alive:${condition.name}`;
        case 'process_gone':
            return `process_gone:${condition.name}`;
    }
}

/** Compact remaining-time text for the wait row: "6m 40s", "40s", "<1s". */
export function formatRemainingMs(ms: number): string {
    const clamped = Math.max(0, ms);
    const seconds = Math.floor(clamped / 1000);
    if (seconds < 1) return '<1s';
    const minutes = Math.floor(seconds / 60);
    const rest = seconds % 60;
    if (minutes < 1) return `${rest}s`;
    return `${minutes}m ${rest.toString().padStart(2, '0')}s`;
}

/**
 * The "Waiting on monitor…" row's label — what the transcript shows INSTEAD
 * of the bare "Working…" spinner when a turn has ended and only monitors are
 * holding the conversation (the reported bug: an armed-but-unfirable monitor
 * left the pane spinning for its whole timeout with nothing naming WHY).
 * Names the condition when there is exactly one, and the nearest deadline
 * (the tightest budget is the one the user is actually waiting on).
 * Pure so monitor.test.ts can pin the wording.
 */
export function monitorWaitLabel(monitors: MonitorSpec[], now: number): string {
    if (monitors.length === 0) return '';
    const leftMs = Math.min(...monitors.map((monitor) => Math.max(0, monitor.startedAtMs + monitor.timeoutMs - now)));
    const left = formatRemainingMs(leftMs);
    if (monitors.length === 1) {
        return `Waiting on monitor: ${describeCondition(monitors[0].condition)} (${left} left)`;
    }
    return `Waiting on ${monitors.length} monitors — next check-in in ${left}`;
}

/** The injected user turn that wakes the agent when a monitor finishes. */
export function monitorWakeMessage(monitor: MonitorSpec): string {
    const quietNote = [
        '',
        '🔇 This follow-up is HIDDEN from the user. If you already reported this result and have nothing to add, reply with exactly ⏳ and nothing else — the engine hides that reply. Otherwise continue your work and give your final summary (that reply IS visible to the user).',
    ].join('\n');
    if (monitor.status === 'matched') {
        return [
            `Monitor matched — ${describeCondition(monitor.condition)}`,
            '',
            `Monitor id: ${monitor.id}`,
            monitor.detail ? `Detail: ${monitor.detail}` : '',
            '',
            'Act on the condition you were waiting for, then tell the user what happened.',
            quietNote,
        ]
            .filter(Boolean)
            .join('\n');
    }
    if (monitor.status === 'timed_out') {
        return [
            `Monitor timed out — ${describeCondition(monitor.condition)}`,
            '',
            `Monitor id: ${monitor.id}`,
            monitor.detail ? `Detail: ${monitor.detail}` : '',
            '',
            'The condition never matched within the timeout. Decide whether to re-arm the monitor, investigate why, or move on — then tell the user.',
            quietNote,
        ]
            .filter(Boolean)
            .join('\n');
    }
    return [
        `Monitor failed — ${describeCondition(monitor.condition)}`,
        '',
        `Monitor id: ${monitor.id}`,
        monitor.detail ? `Detail: ${monitor.detail}` : '',
        quietNote,
    ]
        .filter(Boolean)
        .join('\n');
}
