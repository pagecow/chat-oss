// The engine's in-memory registry of background commands (run_command with
// run_in_background: true). Pure logic — no React, no Tauri bridge — so it is
// unit-testable under `npx tsx`. The engine (useChat.ts) owns one instance
// in a ref, updates it from the Rust `agent-exec-background://done` event, and
// a wake effect delivers completions to the agent that started them (the same
// wake path the Launch runtime uses for settled terminal agents).
//
// Lifecycle: start (running) → update from the done event (completed /
// timed_out / cancelled / failed, with the exit code and captured output) →
// pendingNotifications() surfaces it to the wake effect → markNotified() once
// the wake turn has been injected, so a completion is delivered EXACTLY once.
//
// The one outside call is `reportSleepActivity` (lib/sleepBlocker.ts) from
// `bump()`, so a long background command holds the OS keep-awake assertion even
// though the turn that started it has ended. That import is React/bridge-free by
// design (see the note on `hasBridge` there), so this file stays `npx tsx`-able.

import { reportSleepActivity } from '../lib/sleepBlocker';

export type BackgroundTaskStatus = 'running' | 'completed' | 'timed_out' | 'cancelled' | 'failed' | 'stalled';

export interface BackgroundTask {
    taskId: string;
    /** The conversation whose turn started the task — the wake goes back to it. */
    conversationId: string;
    command: string;
    cwd: string | null;
    status: BackgroundTaskStatus;
    output: string;
    exitCode: number | null;
    startedAtMs: number;
    finishedAtMs: number | null;
    /** Set once the completion has been delivered to the agent (wake fired). */
    notified: boolean;
    /** True once Rust's stall watcher flagged the task (no output for 10m). */
    stalled?: boolean;
    /** When the task last produced output (0 = never). */
    lastOutputAtMs?: number;
}

export interface StartBackgroundTask {
    taskId: string;
    conversationId: string;
    command: string;
    cwd: string | null;
    startedAtMs: number;
}

export class BackgroundTaskRegistry {
    private tasks = new Map<string, BackgroundTask>();
    private rev = 0;
    private listeners = new Set<() => void>();

    /** Bumped on every mutation — the wake effect's re-run trigger. */
    get revision(): number {
        return this.rev;
    }

    /**
     * 🔴 THE REACTIVE HOOK. The engine owns this registry in a `useRef` and
     * mutates it IN PLACE, so for a long time NO UI could react to it — the
     * user stared at an apparently-dead chat while a multi-minute background
     * command ran (the reported bug). A subscription is used instead of
     * "remember to mirror at every call site" precisely because that discipline
     * is what failed: miss one site and a task never appears, or never clears.
     * Every mutator funnels through `bump()`, so a subscriber cannot miss one.
     *
     * Returns the unsubscribe function (React effect cleanup shape).
     */
    subscribe(listener: () => void): () => void {
        this.listeners.add(listener);
        return () => {
            this.listeners.delete(listener);
        };
    }

    /**
     * The ONE mutation funnel: bump the revision AND notify subscribers. Never
     * increment the revision anywhere else — backgroundTasks.test.ts asserts
     * that this source increments it in exactly one place, because a mutator
     * that bumped it directly would re-run the engine's wake effect while
     * leaving the UI mirror stale.
     *
     * A subscriber that throws is swallowed: a broken listener must not abort a
     * mutation half-applied, nor stop the remaining listeners from running.
     */
    private bump(): void {
        this.rev += 1;
        // Keep-awake (Kanban card 8): a background command keeps running after
        // the turn that started it ENDS (the wake effect delivers the result
        // later), so `runStatusById` goes empty while a multi-minute build is
        // still going. Report from the one mutation funnel — the same reason the
        // UI mirror is a subscription and not per-call-site discipline.
        reportSleepActivity('code-background', this.hasRunning());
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

    start(entry: StartBackgroundTask): BackgroundTask {
        const task: BackgroundTask = {
            taskId: entry.taskId,
            conversationId: entry.conversationId,
            command: entry.command,
            cwd: entry.cwd,
            status: 'running',
            output: '',
            exitCode: null,
            startedAtMs: entry.startedAtMs,
            finishedAtMs: null,
            notified: false,
        };
        this.tasks.set(task.taskId, task);
        this.bump();
        return task;
    }

    update(
        taskId: string,
        patch: Partial<Pick<BackgroundTask, 'status' | 'output' | 'exitCode' | 'finishedAtMs' | 'stalled' | 'lastOutputAtMs'>>,
    ): BackgroundTask | undefined {
        const task = this.tasks.get(taskId);
        if (!task) return undefined;
        Object.assign(task, patch);
        this.bump();
        return task;
    }

    get(taskId: string): BackgroundTask | undefined {
        return this.tasks.get(taskId);
    }

    list(): BackgroundTask[] {
        return [...this.tasks.values()];
    }

    listForConversation(conversationId: string): BackgroundTask[] {
        return [...this.tasks.values()].filter((task) => task.conversationId === conversationId);
    }

    /** Finished tasks whose completion has not been delivered to the agent yet. */
    pendingNotifications(): BackgroundTask[] {
        return [...this.tasks.values()].filter((task) => task.status !== 'running' && !task.notified);
    }

    markNotified(taskId: string): void {
        const task = this.tasks.get(taskId);
        if (!task || task.notified) return;
        task.notified = true;
        this.bump();
    }

    remove(taskId: string): void {
        if (this.tasks.delete(taskId)) this.bump();
    }

    hasRunning(): boolean {
        for (const task of this.tasks.values()) {
            if (task.status === 'running') return true;
        }
        return false;
    }

    /** At least one task for this conversation is still running. */
    hasRunningForConversation(conversationId: string): boolean {
        for (const task of this.tasks.values()) {
            if (task.conversationId === conversationId && task.status === 'running') return true;
        }
        return false;
    }
}

/** The injected user turn that wakes the agent when a background task finishes. */
export function backgroundTaskWakeMessage(task: BackgroundTask): string {
    const statusLine =
        task.status === 'completed'
            ? `exit code ${task.exitCode ?? 'unknown'}`
            : task.status === 'timed_out'
              ? 'TIMED OUT (terminated)'
              : task.status === 'cancelled'
                ? 'CANCELLED'
                : task.status === 'stalled'
                  ? 'STALLED (stopped automatically — no output for 30 minutes)'
                  : 'FAILED to run';
    // Carry a capped tail of the output so the wake is self-contained (the
    // agent can read the full output with check_background_task).
    const tail = task.output.trim().slice(-2000);
    return [
        `Background task finished — ${task.command}`,
        '',
        `Task id: ${task.taskId}`,
        `Status: ${statusLine}`,
        tail ? `\nOutput tail:\n${tail}` : '',
        '',
        'Check the full captured output with check_background_task (pass the task id), then act on the result.',
        '',
        '🔇 This follow-up is HIDDEN from the user. If you already reported this result and have nothing to add, reply with exactly ⏳ and nothing else — the engine hides that reply. Otherwise continue your work and give your final summary (that reply IS visible to the user).',
    ]
        .filter(Boolean)
        .join('\n');
}

// ── Duplicate detection + wake context ──────────────────────────────────────
//
// 🔴 The 2026-09-08 release bug: the SAME `npm run tauri build` background task
// was started TWICE in one session (a hidden resumed turn re-ran it) and the
// two builds raced on the same src-tauri/target/ directory; later the notarize
// step was re-run by a hidden resumed turn after the visible turn had already
// completed it. Two halves of the fix live here as pure functions:
//   • findDuplicateBackgroundTask — refuse a second spawn of an identical
//     RUNNING command in the same cwd (the engine wires it into
//     execCommandBackground);
//   • backgroundTaskWakeContext — the wake message carries the conversation's
//     whole background-task state, so a resumed turn SEES what is already
//     running and what already finished instead of re-doing it.

/** Collapse whitespace runs so two spellings of the same command compare equal. */
export function normalizeBackgroundCommand(command: string): string {
    return command.replace(/\s+/g, ' ').trim();
}

/**
 * A RUNNING task that is the same command in the same cwd — the duplicate the
 * engine must refuse to start. Two copies of one command race on the same
 * files (a cargo/tauri build on one target dir, one log file); the second
 * spawn must be refused and the model pointed at the existing task.
 */
export function findDuplicateBackgroundTask(
    registry: BackgroundTaskRegistry,
    command: string,
    cwd: string | null,
): BackgroundTask | undefined {
    const normalized = normalizeBackgroundCommand(command);
    return registry.list().find(
        (task) =>
            task.status === 'running' &&
            normalizeBackgroundCommand(task.command) === normalized &&
            (task.cwd ?? null) === (cwd ?? null),
    );
}

/**
 * The conversation's background-task state, appended to a wake message so the
 * resumed turn knows what is ALREADY running (do not start a duplicate) and
 * what ALREADY finished (do not re-run completed work). Most recent first,
 * capped — the registry is session-scoped, but a long session can still
 * accumulate many entries.
 */
export function backgroundTaskWakeContext(registry: BackgroundTaskRegistry, conversationId: string): string {
    const tasks = registry
        .listForConversation(conversationId)
        .sort((a, b) => b.startedAtMs - a.startedAtMs)
        .slice(0, 10);
    if (tasks.length === 0) return '';
    const lines = tasks.map((task) => {
        const state =
            task.status === 'running'
                ? 'RUNNING'
                : task.status === 'completed'
                  ? `finished (exit ${task.exitCode ?? 'unknown'})`
                  : task.status.toUpperCase();
        return `- ${task.taskId}: ${state} — ${task.command}`;
    });
    return [
        '',
        'Background tasks in this conversation (do NOT start a duplicate of a RUNNING one, and do NOT re-run one that already finished successfully):',
        ...lines,
    ].join('\n');
}

// ── UI surfacing: the top-right "Background work" container ──────────────────
//
// 🔴 WHY THIS LIVES IN THIS MODULE. The reported bug was not a plumbing gap —
// run_in_background, the done event and the wake all worked. It was that NOTHING
// on screen said a multi-minute command was in flight, so a chat that was merely
// waiting looked broken. Every decision the container makes (which tasks earn a
// row, in what order, when the container exists at all, when a finished row
// resolves out, and where the card sits in the crowded top-right corner) lives
// here as a PURE function so it is unit-tested with no React — the container
// itself is then a dumb renderer.

/** True for every status that means "the command is no longer running". */
export const isBackgroundTaskFinished = (status: BackgroundTaskStatus): boolean => status !== 'running';

/**
 * Does this task still earn a row?
 *
 * - running → always. This is the whole point: the user must be able to see that
 *   the chat is waiting on something rather than dead.
 * - finished → only until the completion has been DELIVERED to the agent
 *   (`notified`). At that moment the agent is reporting the result in the
 *   transcript itself, so the row has done its job. That is why nothing here
 *   needs a timer or a sweeper to stop finished tasks accumulating forever: the
 *   wake path already stamps exactly the flag we need, and a task that finishes
 *   while a turn is running (when the wake is deferred) correctly KEEPS its row
 *   — which is precisely when the user most wants to see it.
 */
export const isBackgroundTaskVisible = (task: BackgroundTask): boolean =>
    task.status === 'running' || !task.notified;

/** How a row's status reads, and which of the three colour tones it uses. */
export type BackgroundTaskTone = 'running' | 'ok' | 'error';

export interface BackgroundTaskCard {
    taskId: string;
    /** Short, recognisable one-line form of the command (the collapsed row). */
    label: string;
    /** The full command, for the expanded detail. */
    command: string;
    cwd: string | null;
    status: BackgroundTaskStatus;
    /** Human status: "running" / "done" / "exit 2" / "timed out" / … */
    statusLabel: string;
    tone: BackgroundTaskTone;
    exitCode: number | null;
    running: boolean;
    elapsedMs: number;
    /** "42s", "3m 05s", "1h 04m". */
    elapsedLabel: string;
    output: string;
    /** True once Rust's stall watcher flagged the task (no output for 10m). */
    stalled: boolean;
    /** How long since the task last produced output ("12m 30s"), or null. */
    stallElapsedLabel: string | null;
}

export interface BackgroundTaskPanel {
    cards: BackgroundTaskCard[];
    runningCount: number;
    /**
     * 🔴 The container renders ONLY when this is true. It must never occupy
     * space or paint an empty shell while idle — it floats over the transcript.
     */
    visible: boolean;
}

/**
 * Elapsed time, at the granularity a human reads at a glance. Deliberately not
 * `Intl.RelativeTimeFormat`: this ticks every second next to a spinner, so it
 * must be stable, short, and monotonic ("59s" → "1m 00s", never "a minute ago").
 */
export function formatBackgroundElapsed(ms: number): string {
    const total = Math.max(0, Math.floor(ms / 1000));
    if (total < 60) return `${total}s`;
    const minutes = Math.floor(total / 60);
    if (minutes < 60) return `${minutes}m ${String(total % 60).padStart(2, '0')}s`;
    const hours = Math.floor(minutes / 60);
    return `${hours}h ${String(minutes % 60).padStart(2, '0')}m`;
}

/**
 * A recognisable one-line label for a shell command. Collapses newlines and runs
 * of whitespace (a heredoc or a `\`-continued command would otherwise blow the
 * row height apart) and truncates with an ellipsis. The FULL command is always
 * available in the expanded detail, so truncating here loses nothing.
 */
export function backgroundTaskLabel(command: string, maxChars = 40): string {
    const flat = command.replace(/\s+/g, ' ').trim();
    if (flat.length <= maxChars) return flat;
    return `${flat.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`;
}

/** The status text + tone for one task. `completed` is NOT the same as success. */
export function backgroundTaskStatusLabel(task: BackgroundTask): { statusLabel: string; tone: BackgroundTaskTone } {
    switch (task.status) {
        case 'running':
            // A running task the stall watcher has flagged: the row must say
            // it instead of spinning silently — the user must not have to ask
            // what is going on.
            return task.stalled
                ? { statusLabel: 'possibly stalled', tone: 'error' }
                : { statusLabel: 'running', tone: 'running' };
        case 'completed':
            // A non-zero exit is still "completed" in the registry — the exit
            // code is what says whether the command actually worked, so the row
            // must not claim "done" for a build that failed.
            return task.exitCode === 0
                ? { statusLabel: 'done', tone: 'ok' }
                : { statusLabel: `exit ${task.exitCode ?? '?'}`, tone: 'error' };
        case 'timed_out':
            return { statusLabel: 'timed out', tone: 'error' };
        case 'cancelled':
            return { statusLabel: 'cancelled', tone: 'error' };
        case 'stalled':
            return { statusLabel: 'stopped — stalled', tone: 'error' };
        case 'failed':
        default:
            return { statusLabel: 'failed to start', tone: 'error' };
    }
}

/**
 * The whole container's content, from a snapshot of the registry.
 *
 * `conversationId` scopes the panel to ONE chat (the corner it is rendered in):
 * a task belonging to a different conversation appearing over this chat's
 * transcript would be a brand-new confusion, and it is this chat's apparent
 * deadness the container exists to explain. Pass `null` to include every task.
 *
 * Ordering is by start time ascending (tie-broken by id) so rows never jump
 * around as tasks finish — a list that reorders under the cursor is worse than
 * no list.
 *
 * 🔴 NO ROW CAP. Every visible task earns a row; the card's max-height clamps
 * the card and the list inside SCROLLS (the bar pins to the newest row — see
 * BackgroundTasksBar). A "+N more" line hid tasks the user could not reach,
 * which is exactly the "what is going on" failure this container exists to
 * prevent.
 */
export function selectBackgroundTaskPanel(
    tasks: readonly BackgroundTask[],
    options: { conversationId?: string | null; nowMs: number },
): BackgroundTaskPanel {
    const scope = options.conversationId ?? null;
    const visible = tasks
        .filter((task) => (scope === null || task.conversationId === scope) && isBackgroundTaskVisible(task))
        .sort((a, b) => a.startedAtMs - b.startedAtMs || (a.taskId < b.taskId ? -1 : a.taskId > b.taskId ? 1 : 0));
    const cards = visible.map<BackgroundTaskCard>((task) => {
        const { statusLabel, tone } = backgroundTaskStatusLabel(task);
        // A finished task's clock stops at finishedAtMs; a running one ticks
        // against nowMs. Math.max guards a clock that jumped backwards.
        const elapsedMs = Math.max(0, (task.finishedAtMs ?? options.nowMs) - task.startedAtMs);
        const stalled = task.stalled === true;
        const stallElapsedLabel =
            stalled && typeof task.lastOutputAtMs === 'number' && task.lastOutputAtMs > 0
                ? formatBackgroundElapsed(Math.max(0, (task.finishedAtMs ?? options.nowMs) - task.lastOutputAtMs))
                : null;
        return {
            taskId: task.taskId,
            label: backgroundTaskLabel(task.command),
            command: task.command,
            cwd: task.cwd,
            status: task.status,
            statusLabel,
            tone,
            exitCode: task.exitCode,
            running: task.status === 'running',
            elapsedMs,
            elapsedLabel: formatBackgroundElapsed(elapsedMs),
            output: task.output,
            stalled,
            stallElapsedLabel,
        };
    });
    return {
        cards,
        runningCount: visible.filter((task) => task.status === 'running').length,
        visible: visible.length > 0,
    };
}

/** How many rows the container WOULD show — the render gate, without a clock. */
export function countVisibleBackgroundTasks(
    tasks: readonly BackgroundTask[],
    conversationId?: string | null,
): number {
    const scope = conversationId ?? null;
    let count = 0;
    for (const task of tasks) {
        if (scope !== null && task.conversationId !== scope) continue;
        if (isBackgroundTaskVisible(task)) count += 1;
    }
    return count;
}

// ── The top-right corner stack ────────────────────────────────────────────────
//
// Three floating cards want the same corner: the agent's proposed-task chips
// (top: 40px in CSS), this background container, and — in Orchestrate mode —
// the OrchestratorBar. The owner's rule is that background work stacks strictly
// ABOVE the orchestrator's sub-agents, so the order top→bottom is
// chips → background → orchestrator, and each card's top is the one above it's
// bottom edge plus a gap.
//
// This is the SAME mechanism CodeSection already used to keep the orchestrator
// bar off the chips (it fed it an `orchTopOffset`); it is only generalised to
// three layers, and pulled out here so the no-overlap property is a tested
// property rather than arithmetic buried in a 2,000-line component.

/** Gap between two stacked corner cards. */
export const CORNER_STACK_GAP = 8;
/** `.code-task-chips { top: 40px }` in code.css. */
export const CORNER_CHIPS_TOP = 40;

export interface CornerStackTops {
    /** Explicit `top` for the background container (always computed). */
    backgroundTop: number;
    /**
     * `top` for the OrchestratorBar, or `undefined` to leave it at its CSS
     * default corner position (which is what happens when neither the chips nor
     * the background container are present — the pre-existing behaviour).
     */
    orchTop: number | undefined;
}

export function cornerStackTops(input: {
    /** The corner's first free y: 44px normally, 56px with the sidebar collapsed. */
    baseTop: number;
    /** Measured height of the proposed-task chips container; 0 when absent. */
    chipsHeight: number;
    /** Measured height of the background container; 0 when it is not rendered. */
    backgroundHeight: number;
    gap?: number;
    chipsTop?: number;
}): CornerStackTops {
    const gap = input.gap ?? CORNER_STACK_GAP;
    const chipsTop = input.chipsTop ?? CORNER_CHIPS_TOP;
    // A card is "present" only at a POSITIVE measured height. That single guard
    // also handles the degenerate cases: a height of 0 (not rendered) and a
    // negative one (a detached node) both read as absent, so nothing can be
    // pushed off the top of the window. Deliberately no `Math.max(0, …)` on top
    // of it — a clamp behind this guard is unreachable, and unreachable
    // defensive code reads like a check while being unable to fail.
    const { chipsHeight, backgroundHeight } = input;
    const belowChips = chipsHeight > 0 ? chipsTop + chipsHeight + gap : input.baseTop;
    const backgroundTop = belowChips;
    const orchTop =
        backgroundHeight > 0
            ? backgroundTop + backgroundHeight + gap
            : chipsHeight > 0
              ? belowChips
              : undefined;
    return { backgroundTop, orchTop };
}
