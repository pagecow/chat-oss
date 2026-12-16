// 🎼 The Orchestrate auto-resume/settle DECISION — extracted as a pure,
// dependency-free helper so the "should we resume the orchestrator now?" logic
// can be unit-tested (npx tsx src/code/turn/resumeSettle.test.ts) instead of
// living buried inside the live React effect in useChat.ts.
//
// THE BUG THIS MODULE LOCKS IN A FIX FOR:
// The orchestrator never received the "sub-agents finished" signal. In a live
// session the orchestrator spawned 2 sub-agents and parked; both finished and
// their worktrees were auto-merged into the parent branch (the merge commits
// existed in git log), but the engine never resumed the orchestrator's turn —
// it sat idle for ~1 hour until the user messaged it manually.
//
// Tracing the chain "sub-agent finishes → worktree merged → orchestrator turn
// resumed" exposed TWO places it could break, and the helper below pins both:
//
//   (1) THE DECISION. The auto-resume effect only fired when the orchestrator's
//       turn had ended in the specific "parked" state (pendingSubagentsRef was
//       set by parkOnSubagents). The resume must fire whenever ALL of an
//       orchestrator's sub-agents have settled — regardless of how that
//       orchestrator's previous turn ended. `planOrchestratorResume` is the
//       pure decision: given the watched sub-agents + their live + registry
//       statuses + whether the orchestrator currently has a live run, it
//       returns 'resume' (fire the result-injection turn now), 'intermission'
//       (the orchestrator is mid-turn — defer; its finally re-arms), or 'wait'
//       (still sub-agents running — do nothing). The decision is correct here;
//       this module exists so a regression in it fails a test instead of a
//       user.
//
//   (2) THE GATE BLOCKING THE RESUME. Once the decision says 'resume', the
//       effect runs the post-merge verification gate and THEN injects the
//       "finished" signal. The gate calls execCommand (Rust exec_command →
//       std::process::Command::output()), which BLOCKS UNTIL THE CHILD EXITS
//       WITH NO TIMEOUT. If the verify command (`npm test` / `tsc`) hangs — an
//       interactive test, a never-cleared setInterval, a watcher that never
//       returns — the gate's await never resolves, the result-injection turn
//       never fires, and the orchestrator is parked forever EVEN THOUGH the
//       sub-agent merges already landed (they run before the gate). That is
//       the exact repro. `withTimeout` + `runVerifyGate` cap the gate so a
//       hanging verify can never block the resume: on timeout it reports
//       "timed out" and the resume proceeds.
//
// Keep this module dependency-free (same rationale as spawnGuard.ts /
// pendingSubagents.ts) so the test runs under npx tsx with no desktop bridge.

import type { SubagentStatus } from '../../lib/orchestratorTools';

/** A registry entry's id + status (the only fields the decision reads). */
export interface ResumeRegistryEntry {
    id: string;
    status: SubagentStatus;
}

/** One watched sub-agent's id. */
export interface WatchedSubagent {
    id: string;
}

/**
 * The pure input to the resume decision. Every field is plain data the effect
 * already holds (it reads them off refs + state at call time), so the decision
 * is a pure function of its inputs — no closures, no side effects.
 */
export interface ResumeSettleInput {
    /** The orchestrator conversation ids that still have pending sub-agents. */
    pendingByOrch: Record<string, string[]>;
    /** `runStatusById` — the live per-conversation run status. */
    runStatusById: Readonly<Record<string, string | undefined>>;
    /** `orchestratorSubagents` — the registry, keyed by orchestrator id. */
    registryByOrch: Readonly<Record<string, readonly ResumeRegistryEntry[]>>;
    /** `watchedSubagentStatusRef.current` — the last-seen snapshot per sub-agent. */
    watched: Record<string, SubagentStatus | undefined>;
    /** The set of orchestrator ids with a LIVE run (`runsRef.current.has`). */
    liveRuns: ReadonlySet<string>;
    /** Sub-agents currently being respawned (`subagentStuckRespawningRef`). */
    stuckRespawning: ReadonlySet<string>;
}

/** The decision for one orchestrator. */
export type ResumeAction = 'resume' | 'intermission' | 'wait';

export interface ResumeSettleResult {
    /** What to do for each orchestrator that has pending sub-agents. */
    perOrch: Record<string, ResumeAction>;
    /** The UPDATED watched snapshot (only the entries that actually moved). */
    watchedNext: Record<string, SubagentStatus>;
    /**
     * Whether ANY watched sub-agent's effective status changed since the last
     * scan. False ⇒ the caller may short-circuit (nothing moved); the watched
     * snapshot is still returned unchanged in that case.
     */
    anyWatchedChanged: boolean;
}

/** Registry statuses that count as terminal (the sub-agent is done working). */
const TERMINAL_REGISTRY_STATUSES = new Set<SubagentStatus>(['stopped', 'failed', 'done']);

/**
 * The effective status of one sub-agent, folding the registry into the live
 * run-status. The registry is stamped SYNCHRONOUSLY by stopSubagent /
 * checkSubagent, while runStatusById only clears once the aborted turn's
 * finally runs (async, can lag a full tool-round). So a sub-agent whose
 * registry is already terminal counts as settled even if its run-status still
 * says 'running' — without this, a stopped sub-agent kept the orchestrator
 * parked forever on a sub-agent that was already done.
 */
export function effectiveStatus(
    subId: string,
    orchId: string,
    runStatusById: Readonly<Record<string, string | undefined>>,
    registryByOrch: Readonly<Record<string, readonly ResumeRegistryEntry[]>>,
): SubagentStatus {
    const live = runStatusById[subId];
    if (live !== 'running') return (live as SubagentStatus | undefined) ?? 'done';
    const registry = registryByOrch[orchId] ?? [];
    const regEntry = registry.find((entry) => entry.id === subId);
    if (regEntry && TERMINAL_REGISTRY_STATUSES.has(regEntry.status)) {
        return regEntry.status;
    }
    return 'running';
}

// ── The all-finished NOTICE composer ────────────────────────────────────────
//
// 🔴 THE STALE-'running' HANG FIX (real incident, 2026-09-04). The wake-up notice
// contradicted itself: the header said all 2 sub-agents had finished, but one
// agent's per-line status still read `running`. The orchestrator trusts that line
// (the delegator doctrine has it deliberately NOT re-read sub-agent transcripts,
// so the notice is its ONLY view of reality), announced it was waiting, and
// parked FOREVER — the all-finished notice is the batch's TERMINAL event, so
// nothing ever fired again. Only a user message unblocked it, AFTER all
// sub-agent work and the auto-merge had already succeeded.
//
// The cause was two sources of truth: the completion gate resolves status through
// `effectiveStatus` (registry-aware — the registry is stamped synchronously while
// runStatusById lags), while the notice line went through checkSubagent's own
// registry-BLIND read. checkSubagent now uses `effectiveStatus` too, so the two
// can no longer disagree.
//
// These composers are the belt-and-braces half: they make the self-contradiction
// IMPOSSIBLE TO EXPRESS. The header asserts every agent is terminal, so a
// non-terminal status reaching the line is by construction a stale read — clamp
// it to its terminal value rather than emit text that argues with itself. Pinned
// by finishedSignalStale.test.ts.

/** The all-finished notice's header, with correct singular/plural wording. */
export function composeFinishedSignalHeader(count: number): string {
    return `All ${count} sub-agent${count > 1 ? 's have' : ' has'} finished. Their conversation ids and statuses:`;
}

/**
 * The status word for one sub-agent's line in the all-finished notice.
 *
 * `running` is CLAMPED to 'done'. Callers only compose this notice after the
 * completion gate returned 'resume', which means every sub-agent already
 * resolved as terminal — so a `running` here can only be a lagging read, and
 * printing it strands the run. 'awaiting' is genuinely SETTLED for gating
 * purposes (a sub-agent has no user to answer its question, so it can never
 * progress on its own) and keeps its actionable phrasing.
 */
export function finishedStatusLabel(status: SubagentStatus): string {
    if (status === 'awaiting') {
        return 'awaiting your decision (it asked a question — use message_subagent to answer it)';
    }
    if (status === 'running') return 'done';
    return status;
}

/**
 * What the orchestrator is told about a sub-agent whose turn was CUT OFF (the window
 * reloaded or the app closed under it) — in the finished signal's status line AND as the
 * failure reason. One wording, so the two can never disagree: it neither finished nor
 * failed, its worktree is intact, and the orchestrator owns what happens next.
 */
export function interruptedDetail(subId: string): string {
    return `the window reloaded or ChatOSS was closed while it was working, so its turn was cut off — it did NOT finish and did NOT fail; its worktree is intact. Continue it with message_subagent, or re-delegate with spawn_subagent resume_of: ${subId}`;
}

/** One `- <id>: <task> — <status>` line of the all-finished notice. */
export function composeFinishedStatusLine(entry: {
    subId: string;
    task: string;
    status: SubagentStatus;
    /**
     * The sub-agent's turn was CUT OFF by a web-view restart / app close — it neither
     * finished nor failed (turn/reloadRecovery.ts). Only meaningful with `stopped`: the
     * line then says so, because to the orchestrator a bare "stopped" reads as a user
     * Stop and "done" would be a lie. NOT a positional parameter — callers pass the
     * entry straight to `Array.map`, which would hand an index to a second argument.
     */
    interrupted?: boolean;
}): string {
    if (entry.interrupted && entry.status === 'stopped') {
        return `- ${entry.subId}: ${entry.task} — interrupted (${interruptedDetail(entry.subId)})`;
    }
    return `- ${entry.subId}: ${entry.task} — ${finishedStatusLabel(entry.status)}`;
}

/**
 * The pure resume decision. Mirrors exactly the synchronous part of the
 * auto-resume effect in useChat.ts (the anyWatchedChanged gate, the allDone
 * check, the intermission guard) so it can be driven from a plain object in a
 * test.
 *
 *   - 'resume'      → all of this orchestrator's sub-agents have settled AND
 *                     the orchestrator is not mid-turn. Fire the result turn.
 *   - 'intermission'→ all settled, but the orchestrator has a LIVE run right
 *                     now (the user messaged it mid-wait, or its own auto-verify
 *                     is still running). Do NOT fire a second concurrent turn —
 *                     the turn's finally re-arms the decision. The watched
 *                     snapshot is still updated so the re-arm sees the reset.
 *   - 'wait'        → at least one sub-agent is still running. Do nothing.
 *
 * A sub-agent in 'awaiting' counts as SETTLED — sub-agents have no user to
 * answer a question or approve a command (ask_question / approveCommand
 * auto-answer / auto-deny for them), so an 'awaiting' sub-agent is stuck and
 * must not block the resume forever.
 */
export function planOrchestratorResume(input: ResumeSettleInput): ResumeSettleResult {
    const { pendingByOrch, runStatusById, registryByOrch, watched, liveRuns, stuckRespawning } = input;
    const orchIds = Object.keys(pendingByOrch).filter((id) => pendingByOrch[id].length > 0);

    const watchedNext: Record<string, SubagentStatus> = {};
    let anyWatchedChanged = false;

    // First pass: scan every watched sub-agent and record effective-status
    // changes since the last run. This is the optimization gate — most
    // runStatusById changes are for unrelated conversations and re-iterating
    // every pending sub-agent on each one is wasted work. We only act when a
    // watched sub-agent actually moved.
    for (const orchId of orchIds) {
        for (const subId of pendingByOrch[orchId]) {
            const now = effectiveStatus(subId, orchId, runStatusById, registryByOrch);
            const prev = watched[subId];
            if (prev !== now) {
                anyWatchedChanged = true;
                watchedNext[subId] = now;
            }
        }
    }

    const perOrch: Record<string, ResumeAction> = {};
    if (!anyWatchedChanged) {
        // Nothing we care about moved — short-circuit. The snapshot stays as-is.
        for (const orchId of orchIds) perOrch[orchId] = 'wait';
        return { perOrch, watchedNext, anyWatchedChanged: false };
    }

    // Second pass: for each orchestrator, decide whether to resume. Only do
    // this when a watched status actually changed (the gate above).
    for (const orchId of orchIds) {
        const subIds = pendingByOrch[orchId];
        const allDone = subIds.every((id) => {
            // A sub-agent being respawned is NOT done — counting it would resume
            // the orchestrator before the retry lands.
            if (stuckRespawning.has(id)) return false;
            return effectiveStatus(id, orchId, runStatusById, registryByOrch) !== 'running';
        });
        if (!allDone) {
            perOrch[orchId] = 'wait';
            continue;
        }
        // Intermission guard: if the orchestrator has a LIVE run right now,
        // do NOT fire a second concurrent turn (they would clobber each
        // other's writes). The turn's finally re-arms the decision once it
        // ends (see useChat.ts's resumingSubagents re-arm).
        perOrch[orchId] = liveRuns.has(orchId) ? 'intermission' : 'resume';
    }

    return { perOrch, watchedNext, anyWatchedChanged: true };
}

// ── The finished-signal DELIVERY decision ────────────────────────────────────
//
// 🔴 THE BUG THIS LOCKS IN A FIX FOR (real incident, 2026-08-31). The auto-resume
// effect's decision ('resume') clears pendingSubagentsRef and starts an async
// IIFE that runs for MINUTES before the signal actually lands: per-sub
// checkSubagent (git probes), the worktree merges, and the post-merge
// verification gate (`npm test` — minutes on a big suite). A user message that
// arrives in that window starts a NORMAL turn (pending is already cleared, so
// neither the send-path queue nor the intermission guard protects it). The
// IIFE's runTurn then fired ANYWAY with the history snapshot captured at
// decision time — and runTurn REPLACES the conversation's messages with
// [history, userMessage, assistantMessage], so the user's in-flight turn was
// CLOBBERED: their message vanished from the transcript and the signal turn
// raced it concurrently. The injector must therefore re-decide AT DELIVERY TIME.
//
// Keep this module dependency-free (same rationale as spawnGuard.ts /
// pendingSubagents.ts) so the test runs under npx tsx with no desktop bridge.

/** What the finished-signal injector should do at delivery time. */
export type SignalDeliveryAction = 'inject' | 'queue';

export interface SignalDeliveryInput {
    /**
     * `runsRef.current.has(orchestratorId)` read FRESH, at delivery time — the
     * same intermission-guard input `planOrchestratorResume` reads at DECISION
     * time. Minutes can pass between the two reads (merges + the verify gate).
     */
    hasLiveRun: boolean;
}

/**
 * The pure delivery decision for the "All N sub-agents have finished" signal.
 *
 *   - 'inject' → the orchestrator has no live run: fire the result-injection
 *     turn NOW, with a FRESH history read (never the snapshot captured at
 *     decision time).
 *   - 'queue'  → the orchestrator has a live run (the user messaged it while
 *     the gate ran): do NOT fire a concurrent turn — QUEUE the signal; the live
 *     turn's finally drains it as the next turn once it ends (the drain guard's
 *     waitingOnSubagents / resumingSubagents checks are both false because the
 *     resume already cleared the pending list).
 */
export function planSignalDelivery(input: SignalDeliveryInput): SignalDeliveryAction {
    return input.hasLiveRun ? 'queue' : 'inject';
}

// ── The gate timeout ─────────────────────────────────────────────────────────
//
// The post-merge verification gate runs the project's `npm test` / `tsc` once
// on the parent branch and hands the orchestrator the output. It runs AFTER the
// sub-agent merges and BEFORE the result-injection turn — so a gate that never
// returns blocks the resume forever. execCommand (Rust exec_command →
// std::process::Command::output()) has NO timeout: a hanging verify command
// (an interactive test, a never-cleared setInterval, a watcher) parks the
// orchestrator indefinitely even though the merges already landed. These
// helpers cap the gate so a hang can never strand the resume.

/** Outcome of a verify run with a timeout cap. */
export type TimedVerifyOutcome =
    | { kind: 'ran'; exitCode: number; stdout: string; stderr: string }
    | { kind: 'timedOut'; ms: number }
    | { kind: 'error'; message: string };

/** A hard cap on the gate so a hanging verify command can never block forever. */
export const VERIFY_GATE_TIMEOUT_MS = 180_000; // 3 minutes — generous for real suites, fatal for a true hang.

/**
 * Race a promise against a timeout. Resolves to `{kind:'value', value}` when
 * the promise wins, or `{kind:'timeout'}` when the timeout wins. The promise
 * is NOT cancelled (JS has no general cancellation) — its eventual resolution
 * is simply ignored. Kept dependency-free so the test can exercise it.
 */
export function withTimeout<T>(promise: Promise<T>, ms: number): Promise<{ kind: 'value'; value: T } | { kind: 'timeout' }> {
    return new Promise((resolve) => {
        let settled = false;
        const timer = setTimeout(() => {
            if (settled) return;
            settled = true;
            resolve({ kind: 'timeout' });
        }, ms);
        promise.then(
            (value) => {
                if (settled) return;
                settled = true;
                clearTimeout(timer);
                resolve({ kind: 'value', value });
            },
            () => {
                // A rejection that lost the race still counts as "settled" so the
                // timer can't double-resolve; the caller wraps the promise to turn
                // a rejection into a TimedVerifyOutcome itself.
                if (settled) return;
                settled = true;
                clearTimeout(timer);
                resolve({ kind: 'timeout' });
            },
        );
    });
}

/**
 * Run the verify command (already shell-wrapped by gateShellCommand) capped by
 * `VERIFY_GATE_TIMEOUT_MS`. `run` is injected so this stays pure-ish and
 * testable: the live caller passes the real `execCommand`; the test passes a
 * stub that can resolve, reject, or never settle.
 */
export async function runVerifyGate(
    run: (command: string, cwd: string) => Promise<{ stdout: string; stderr: string; exit_code: number }>,
    shellCommand: string,
    projectRoot: string,
    timeoutMs: number = VERIFY_GATE_TIMEOUT_MS,
): Promise<TimedVerifyOutcome> {
    let outcome: TimedVerifyOutcome;
    const guarded = run(shellCommand, projectRoot).then(
        (result): TimedVerifyOutcome => ({
            kind: 'ran',
            exitCode: result.exit_code,
            stdout: result.stdout ?? '',
            stderr: result.stderr ?? '',
        }),
        (err): TimedVerifyOutcome => ({ kind: 'error', message: err instanceof Error ? err.message : String(err) }),
    );
    const raced = await withTimeout(guarded, timeoutMs);
    if (raced.kind === 'value') {
        outcome = raced.value;
    } else {
        outcome = { kind: 'timedOut', ms: timeoutMs };
    }
    return outcome;
}

/** Render the gate's outcome as the report line injected into the resume signal. */
export function formatVerifyReport(
    outcome: TimedVerifyOutcome,
    logicalCommand: string,
): string {
    switch (outcome.kind) {
        case 'ran': {
            const out = `${outcome.stdout}\n${outcome.stderr}`.trim();
            const tail = out.length > 4000 ? `…(truncated)\n${out.slice(-4000)}` : out;
            return outcome.exitCode === 0
                ? `Post-merge verification PASSED (${logicalCommand}).\n${tail}`
                : `Post-merge verification FAILED (${logicalCommand}, exit ${outcome.exitCode}).\n${tail}`;
        }
        case 'timedOut':
            return `Post-merge verification TIMED OUT (${logicalCommand}, capped at ${outcome.ms}ms) — the command did not return in time, so the orchestrator was resumed without blocking. Re-run ${logicalCommand} yourself to check the real result.`;
        case 'error':
            return `Post-merge verification: could not run (${outcome.message}).`;
    }
}