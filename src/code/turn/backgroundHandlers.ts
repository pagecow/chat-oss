// The durable-execution handlers: check_background_task, monitor, append_memory.
//
// These three tools are the engine-side half of the postmortem's gap-4
// affordances (durable investigation state). They share one context type
// because they share one dependency shape: the engine's in-memory registries
// (background tasks, monitors) and the injected MEMORY.md file I/O — all
// functions, never snapshots, per the toolContext invariants.
//
//   check_background_task — read a background command's status/output by task id
//   monitor               — arm a non-blocking, time-boxed, fire-once watch
//   append_memory         — append a timestamped section to MEMORY.md
//
// The handlers only REGISTER and READ; the engine's wake effect delivers
// completions (the same wake path the Launch runtime uses for settled terminal
// agents), so a handler never blocks the turn on a wait.

import { trimCommandOutput } from '../codeTurnHelpers';
import { BackgroundTaskRegistry, type BackgroundTask } from '../backgroundTasks';
import {
    MONITOR_DEFAULT_INTERVAL_MS,
    MONITOR_DEFAULT_TIMEOUT_MS,
    MONITOR_MAX_TIMEOUT_MS,
    MONITOR_MIN_INTERVAL_MS,
    MonitorRegistry,
    describeCondition,
    parseMonitorCondition,
    type MonitorCondition,
    type MonitorSpec,
} from '../monitor';
import { MEMORY_CONTEXT_MAX_CHARS, describeMemoryFile, formatMemoryAppend } from '../memoryNotes';
import type { BackgroundExecDone } from '../../lib/pty';
import type { ToolOutcome, TurnToolContext } from './toolContext';
import { isPrReviewMode } from '../codeEngineTypes';
import {
    POLL_STOPPED_RESULT,
    STILL_RUNNING_HINT,
    pollStoppedNote,
    type BackgroundPollGuard,
} from './backgroundPollGuard';

export interface BackgroundToolContext extends TurnToolContext {
    /** The engine's background-task registry, read LIVE. */
    backgroundTasks(): BackgroundTaskRegistry;
    /** The engine's monitor registry, read LIVE. */
    monitors(): MonitorRegistry;
    /** Arm a monitor — the engine polls it and wakes the agent on match/timeout. */
    startMonitor(spec: {
        conversationId: string;
        condition: MonitorCondition;
        intervalMs: number;
        timeoutMs: number;
    }): MonitorSpec;
    /**
     * Cancel a background command AND remove its registry entry (so it never
     * wakes the conversation). Provided by the engine because the kill needs
     * the bridge; mirrors the Background work container's Stop button
     * (`agent_kill`, the same registry foreground commands use).
     */
    cancelBackgroundTask?(taskId: string): void;
    /**
     * Fall back to the Rust registry for a task id this session doesn't know
     * (e.g. the webview reloaded while the task ran). Optional so a harness
     * that never wired it degrades to the plain "unknown task" refusal.
     */
    backgroundTaskStatusFromRust?(taskId: string): Promise<BackgroundExecDone | null>;
    /** Read MEMORY.md at the project root (null when it does not exist). */
    readMemory(): Promise<string | null>;
    /** Write MEMORY.md at the project root (and invalidate the context cache). */
    writeMemory(content: string): Promise<void>;
    /** This turn's polling guard (see backgroundPollGuard.ts). Optional for harnesses. */
    pollGuard?: BackgroundPollGuard;
}

const clampInt = (value: unknown, fallback: number, min: number, max: number): number => {
    const num = typeof value === 'number' && Number.isFinite(value) ? Math.floor(value) : fallback;
    return Math.min(max, Math.max(min, num));
};

/** `check_background_task` — status + captured output of a background command. */
export async function handleCheckBackgroundTask(ctx: BackgroundToolContext): Promise<ToolOutcome> {
    const taskId = String(ctx.args.task_id ?? '').trim();
    if (!taskId) {
        ctx.toolResult('Error: check_background_task needs a "task_id" (the id returned when the background command was started).');
        return 'next';
    }
    // Every answer goes through here: a visible ⚙ line (this tool used to paint NOTHING, so a
    // polling agent looked like it was just repeating itself), and the polling guard.
    const answer = (task: BackgroundTask | undefined, text: string): ToolOutcome => {
        const stillRunning = task?.status === 'running';
        ctx.gear(CHECK_BACKGROUND_TASK, task ? `${shortCommand(task.command)} — ${checkStatusWord(task)}` : `${taskId} — unknown`);
        const verdict = ctx.pollGuard?.recordCheck(stillRunning) ?? null;
        if (verdict === 'endTurn' && task) {
            ctx.toolResult(`${text}\n\n${POLL_STOPPED_RESULT}`);
            ctx.note(pollStoppedNote(task.command));
            return 'endTurn';
        }
        ctx.toolResult(verdict === 'hint' ? `${text}\n\n${STILL_RUNNING_HINT}` : text);
        return 'next';
    };
    const task = ctx.backgroundTasks().get(taskId);
    if (!task) {
        // The webview may have reloaded while the task ran — the Rust registry
        // still knows it. Re-register it under THIS conversation so the done
        // event (and the wake) can deliver its completion here.
        if (ctx.backgroundTaskStatusFromRust) {
            const rust = await ctx.backgroundTaskStatusFromRust(taskId);
            if (rust) {
                ctx.backgroundTasks().start({
                    taskId,
                    conversationId: ctx.conversationId,
                    command: rust.command,
                    cwd: null,
                    startedAtMs: Date.now(),
                });
                ctx.backgroundTasks().update(taskId, {
                    status: rust.status,
                    output: rust.output,
                    exitCode: rust.exitCode,
                    finishedAtMs: rust.status === 'running' ? null : Date.now(),
                });
                // A terminal status handed to the model RIGHT NOW is delivered:
                // leaving it unnotified made the wake effect inject a second
                // "Background task finished" turn for a result the model already
                // had. Only a still-running task stays unnotified, so the done
                // event can wake the conversation when it finishes.
                if (rust.status !== 'running') ctx.backgroundTasks().markNotified(taskId);
                const recovered = ctx.backgroundTasks().get(taskId) as BackgroundTask;
                return answer(recovered, formatBackgroundTaskResult(recovered));
            }
        }
        return answer(
            undefined,
            `No background task with id ${taskId} is known to this session. It may belong to another conversation, or the app was reloaded since it started. If you still have the id, the command may still be running — but its output is no longer reachable from here.`,
        );
    }
    if (task.status === 'running' && ctx.backgroundTaskStatusFromRust) {
        // The JS entry can lag Rust: the done event is dropped when it fires
        // before the registry entry exists (an instant-exit command), and a
        // wedged event channel never delivers at all. Rust is the authority —
        // reconcile before answering so a finished task is never reported as
        // running forever.
        const rust = await ctx.backgroundTaskStatusFromRust(taskId);
        if (rust && rust.status !== 'running') {
            ctx.backgroundTasks().update(taskId, {
                status: rust.status,
                output: rust.output,
                exitCode: rust.exitCode,
                finishedAtMs: Date.now(),
            });
            ctx.backgroundTasks().markNotified(taskId);
            const settled = ctx.backgroundTasks().get(taskId) as BackgroundTask;
            return answer(settled, formatBackgroundTaskResult(settled));
        }
    }
    return answer(task, formatBackgroundTaskResult(task));
}

const CHECK_BACKGROUND_TASK = 'check_background_task';

const shortCommand = (command: string): string => {
    const oneLine = command.replace(/\s+/g, ' ').trim();
    return oneLine.length > 60 ? `${oneLine.slice(0, 57)}…` : oneLine;
};

const checkStatusWord = (task: BackgroundTask): string =>
    task.status === 'running'
        ? 'still running'
        : task.status === 'completed'
          ? `finished (exit ${task.exitCode ?? '?'})`
          : task.status === 'timed_out'
            ? 'timed out'
            : task.status;

export function formatBackgroundTaskResult(task: BackgroundTask): string {
    const status =
        task.status === 'running'
            ? 'running'
            : task.status === 'completed'
              ? `completed — exit code ${task.exitCode ?? 'unknown'}`
              : task.status === 'timed_out'
                ? 'timed out (terminated)'
                : task.status === 'cancelled'
                  ? 'cancelled'
                  : task.status === 'stalled'
                    ? 'stalled (stopped automatically — no output for 30 minutes)'
                    : 'failed to run';
    const trimmed = trimCommandOutput(task.output.trim());
    return [
        `Background task ${task.taskId} — ${status}`,
        `Command: ${task.command}`,
        task.cwd ? `cwd: ${task.cwd}` : '',
        trimmed ? `\nOutput:\n${trimmed}` : task.status === 'running' ? '\n(no output captured yet)' : '\n(no output)',
    ]
        .filter(Boolean)
        .join('\n');
}

/** `monitor` — arm a non-blocking, time-boxed, fire-once watch. */
export function handleMonitor(ctx: BackgroundToolContext): ToolOutcome {
    // 🔎 PR Review is read-only for the PROJECT but keeps background tasks and monitors
    // (a long test run in the review checkout needs them); only Plan/Ask refuse here.
    if (ctx.readOnly && !isPrReviewMode(ctx.mode)) {
        ctx.blockReadOnly();
        ctx.toolResult('Read-only mode (Plan/Ask): monitors cannot be started here. (monitor was not started.)');
        return 'endTurn';
    }
    const rawCondition = String(ctx.args.condition ?? '').trim();
    const parsed = parseMonitorCondition(rawCondition);
    if ('error' in parsed) {
        ctx.toolResult(`Error: ${parsed.error}`);
        return 'next';
    }
    const intervalMs = clampInt(ctx.args.interval_ms, MONITOR_DEFAULT_INTERVAL_MS, MONITOR_MIN_INTERVAL_MS, MONITOR_MAX_TIMEOUT_MS);
    const timeoutMs = clampInt(ctx.args.timeout_ms, MONITOR_DEFAULT_TIMEOUT_MS, MONITOR_MIN_INTERVAL_MS, MONITOR_MAX_TIMEOUT_MS);
    const monitor = ctx.startMonitor({
        conversationId: ctx.conversationId,
        condition: parsed,
        intervalMs,
        timeoutMs,
    });
    ctx.toolResult(
        `Monitor started — id ${monitor.id}. Polling every ${intervalMs}ms for up to ${timeoutMs}ms. Your turn continues; you will be notified when the condition matches or the timeout expires (fire-once — the monitor then stops).`,
    );
    ctx.gear('monitor', rawCondition);
    return 'next';
}

/**
 * `cancel_background_task` — kill a background command and remove its registry
 * entry so it never wakes the conversation. The registry entry is removed
 * even when the kill IPC cannot be issued (no bridge — e.g. running under a
 * test harness or browser preview), because removing it is what silences the
 * wait: the wake effect and the wait-for-background hold both read the
 * registry, not Rust. Returns the last captured output so the model can
 * still use whatever the command managed to produce.
 */
export function handleCancelBackgroundTask(ctx: BackgroundToolContext): ToolOutcome {
    // 🔎 PR Review is read-only for the PROJECT but keeps background tasks and monitors
    // (a long test run in the review checkout needs them); only Plan/Ask refuse here.
    if (ctx.readOnly && !isPrReviewMode(ctx.mode)) {
        ctx.blockReadOnly();
        ctx.toolResult('Read-only mode (Plan/Ask): background tasks cannot be cancelled here. (cancel_background_task was not run.)');
        return 'endTurn';
    }
    const taskId = String(ctx.args.task_id ?? '').trim();
    if (!taskId) {
        ctx.toolResult('Error: cancel_background_task needs a "task_id" (the id returned when the background command was started).');
        return 'next';
    }
    const task = ctx.backgroundTasks().get(taskId);
    if (!task) {
        // Unknown id: not an error — the task may already be gone (finished,
        // removed, or from before a reload). Say so plainly so the model can
        // move on instead of retrying.
        ctx.toolResult(`No background task with id ${taskId} is known to this session — nothing to cancel (it may have finished or been removed already).`);
        return 'next';
    }
    const output = task.output;
    const wasRunning = task.status === 'running';
    ctx.backgroundTasks().remove(taskId);
    ctx.cancelBackgroundTask?.(taskId);
    ctx.toolResult(
        wasRunning
            ? `Cancelled background task ${taskId} (${task.command}) — the process was killed and the wake disarmed. Output captured so far:\n${trimCommandOutput(output.trim()) || '(none)'}`
            : `Removed background task ${taskId} (${task.command}) — it had already finished with status ${task.status}, and can no longer wake this conversation.`,
    );
    ctx.gear('cancel_background_task', taskId);
    return 'next';
}

/**
 * `cancel_monitor` — remove a monitor (or every running monitor of this
 * conversation) so it never fires or times out. Removal is the whole
 * mechanism: the poller only iterates the registry, and a removed monitor
 * can neither fire its wake nor hold the conversation's wait state.
 */
export function handleCancelMonitor(ctx: BackgroundToolContext): ToolOutcome {
    // 🔎 PR Review is read-only for the PROJECT but keeps background tasks and monitors
    // (a long test run in the review checkout needs them); only Plan/Ask refuse here.
    if (ctx.readOnly && !isPrReviewMode(ctx.mode)) {
        ctx.blockReadOnly();
        ctx.toolResult('Read-only mode (Plan/Ask): monitors cannot be cancelled here. (cancel_monitor was not run.)');
        return 'endTurn';
    }
    const registry = ctx.monitors();
    const id = String(ctx.args.monitor_id ?? '').trim();
    if (!id) {
        // No id: cancel ALL of this conversation's running monitors — the
        // "clean up stray waits before summarizing" affordance.
        const running = registry.listForConversation(ctx.conversationId).filter((monitor) => monitor.status === 'running');
        if (running.length === 0) {
            ctx.toolResult(`No running monitors for this conversation — nothing to cancel.`);
            return 'next';
        }
        for (const monitor of running) registry.remove(monitor.id);
        const described = running.map((monitor) => `- ${monitor.id} — ${describeCondition(monitor.condition)}`).join('\n');
        ctx.toolResult(`Cancelled ${running.length} monitor${running.length === 1 ? '' : 's'} for this conversation:\n${described}`);
        ctx.gear('cancel_monitor', `${running.length} monitors`);
        return 'next';
    }
    const monitor = registry.get(id);
    if (!monitor) {
        ctx.toolResult(`No monitor with id ${id} is known — nothing to cancel (it may have already fired, timed out, or been removed).`);
        return 'next';
    }
    registry.remove(id);
    ctx.toolResult(
        `Cancelled monitor ${id} — ${describeCondition(monitor.condition)} (was ${monitor.status === 'running' ? `running, ${monitor.timeoutMs}ms budget` : monitor.status}). It can no longer fire or hold this conversation's wait state.`,
    );
    ctx.gear('cancel_monitor', id);
    return 'next';
}

/** `append_memory` — append a timestamped section to MEMORY.md. */
export async function handleAppendMemory(ctx: BackgroundToolContext): Promise<ToolOutcome> {
    if (ctx.readOnly) {
        ctx.blockReadOnly();
        ctx.toolResult('This mode never changes the project (Plan, Ask, PR Review): MEMORY.md cannot be changed here. (append_memory was not run.)');
        return 'endTurn';
    }
    const content = String(ctx.args.content ?? '').trim();
    if (!content) {
        ctx.toolResult('Error: append_memory needs "content" — the markdown to append to MEMORY.md.');
        return 'next';
    }
    if (!ctx.projectRoot) {
        ctx.toolResult('Error: no project folder is open, so there is no MEMORY.md to append to. Open a project first.');
        return 'next';
    }
    try {
        const existing = (await ctx.readMemory()) ?? '';
        const next = formatMemoryAppend(existing, content, new Date());
        await ctx.writeMemory(next);
        // Say what the next session ACTUALLY sees. Once the file outgrows the context
        // budget only its newest entries reach the prompt, so "the next session will
        // see this note" is true for the note just written (it is the newest) but the
        // agent should know older ones are read from the file, not from its context.
        const file = describeMemoryFile(next);
        ctx.toolResult(
            file.shownInContext
                ? 'Appended to MEMORY.md. The next session will see this note in its project context.'
                : `Appended to MEMORY.md (${file.entries} entries, ${Math.round(file.chars / 1024)} KB). The next session's project context shows the header plus the newest entries that fit in about ${Math.round(MEMORY_CONTEXT_MAX_CHARS / 1024)} KB — this note is the newest, so it will be there; older entries stay in the file (read_file MEMORY.md) and are not shown automatically. Keep entries short.`,
        );
        ctx.gear('append_memory', 'appended');
    } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        ctx.toolResult(`Error: could not append to MEMORY.md: ${message}`);
        ctx.gear('append_memory', 'failed');
    }
    return 'next';
}
