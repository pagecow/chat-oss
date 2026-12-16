// run_command — the agent's shell, and the approval gate in front of it.
//
// Two pieces, deliberately in one module: `approveCommand` decides whether a
// command may run at all, and `handleRunCommand` runs it and reports back. They
// are only ever used together, and keeping them adjacent is what makes the gate
// readable as a single policy rather than a scatter of early returns.
//
// The policy, in the order it is applied:
//
//   full-auto ................. everything runs (not currently user-reachable)
//   on the user's allowlist ... runs, no card (Settings → always-allowed commands)
//   autonomous sub-agent ...... runs the sub-agent default allowlist (read-only
//                              inspection + project tooling) unless risky/mutative;
//                              anything else is AUTO-DENIED, never paused — nobody
//                              can approve it
//   auto mode ................. runs unless the command is on the risky blocklist
//   agent mode ................ runs if read-only; pauses if mutating OR risky
//   anything else ............. pauses
//
// 🔴 The mode is re-read here, not taken from the turn, so a user who switches
// Agent → Auto while a card is up has the NEXT command judged by the new mode.
//
// The card + answer-parsing tail (patch the card, pause, clear BOTH the card and
// askUser's amber-card fields, restore 'running', then read the answer as
// allowlist-pattern / approval / free-text instruction) was written out twice —
// once for Agent mode and once for everything else, differing only in the prompt
// wording. It is one `askApproval` now: that tail has four separate ways to go
// wrong quietly, and having two copies meant fixing each of them twice.
//
// Extracted from the ~1,100-line if/else in useChat.ts.

import { trimCommandOutput } from '../codeTurnHelpers';
import { isCommandAllowed, isSubagentBuildAllowed, isSubagentCommandAllowed, parseAllowlistAnswer } from '../../lib/commandAllowlist';
import { mutativeCommandReason, riskyCommandReason } from '../../lib/commandSafety';
import { detectPlatform } from '../../lib/desktop';
import { isPrReviewReadOnly, policyMessage, prReviewCommandPolicy } from '../../lib/prReviewPolicy';
import { acquireVerifySlot, isHeavyVerifyCommand, verifySlotLimit } from '../../lib/verifyQueue';
import { isPrReviewMode, type CodeAutonomy, type CodeMode } from '../codeEngineTypes';
import type { ToolOutcome, TurnToolContext } from './toolContext';

/** What `agent_exec` reports back about a finished (or killed) command. */
export interface CommandExecResult {
    output: string;
    exitCode: number;
    /** The command overran its command-aware timeout and was terminated. */
    timedOut?: boolean;
    /** The user pressed Stop and the child was killed. */
    cancelled?: boolean;
}

/**
 * The gate's verdict. `instruction` is free text the user typed into the composer
 * instead of pressing a button — that's them redirecting the agent, so it both
 * declines the command AND must reach the model verbatim. It used to be swallowed
 * as a bare "declined", silently losing what they said.
 */
export interface CommandApproval {
    approved: boolean;
    instruction?: string;
    /**
     * Set when the command was refused by POLICY rather than declined by a person
     * (PR Review mode's hard stop on GitHub and repo writes — lib/prReviewPolicy.ts).
     * It is the whole tool result: nobody typed it, so it must never be framed as
     * "the user declined and said…", which is what `instruction` becomes.
     */
    policyDenial?: string;
}

export interface ShellToolContext extends TurnToolContext {
    /** The engine's autonomy default, read live. */
    autonomy(): CodeAutonomy;
    /** The user's always-allowed patterns (Settings), read live. */
    allowedCommands(): readonly string[];
    /** Persist a new always-allowed pattern from the card's "Always allow …". */
    addAllowedCommand(pattern: string): void;
    /**
     * The conversation's CURRENT mode — not the turn's. See the 🔴 note above.
     */
    currentMode(): CodeMode;
    /**
     * Resolve this call's effective cwd: the project root, unless the model
     * passed a "cwd" arg naming another KNOWN project (the user has opened it
     * in this app). Returns `{ cwd, label }` or an error string for the model.
     */
    currentCwd(rawCwd: unknown): { cwd: string | null; label: string } | { error: string };
    /**
     * Run the command in the given cwd: captured, timeout-bounded
     * (command-aware), echoed into the agent's own hidden terminal, and
     * killable by this turn's Stop.
     */
    execCommand(command: string, cwd: string | null): Promise<CommandExecResult>;
    /**
     * Start the command in the BACKGROUND (run_in_background: true): spawns it
     * and returns a task id IMMEDIATELY — the turn is not blocked. The engine
     * notifies the agent when the task completes; check_background_task reads
     * its status/output. Optional on the context so a harness that never wired
     * it (e.g. a test fake) degrades to a readable refusal instead of a crash.
     */
    execCommandBackground?(command: string, cwd: string | null): Promise<string>;
    /**
     * A command may have changed git state, added or removed files, or even
     * removed this chat's worktree out of band — nudge the pickers, the file tree
     * and the worktree reconciliation.
     */
    notifyCommandRan(): void;
}

/** Did the user's answer mean yes? The Approve chip, or an obvious synonym. */
function isApproval(answer: string | null): boolean {
    return answer !== null && /^(approve|yes|allow|ok|run)/i.test(answer.trim());
}

/**
 * Show the approval card, wait, and read the answer.
 *
 * The four things this must get right, all of which were duplicated before:
 * clear `pendingCommand`/`pendingCommandRisk` AND askUser's
 * `pendingQuestion`/`questionOptions` (leaving the latter set makes the render
 * fall through to the amber card, which then sticks open); restore 'running' or
 * the chat stays at 'awaiting'; honour an "Always allow …" answer by persisting
 * the pattern before approving; and treat anything that is neither an approval
 * nor the Deny chip as the user's own words.
 */
async function askApproval(
    ctx: ShellToolContext,
    command: string,
    prompt: string,
    risk: string | undefined,
    /** `persistAllow: false` — an "Always allow …" answer approves THIS run only and is not
     *  saved (PR Review mode: an allowlist built for the user's own projects must never
     *  start waving through a stranger's PR scripts). */
    options: { persistAllow?: boolean } = {},
): Promise<CommandApproval> {
    ctx.patch({ pendingCommand: command, pendingCommandRisk: risk });
    const answer = await ctx.askUser(prompt, ['Approve', 'Deny']);
    ctx.patch({
        pendingQuestion: undefined,
        questionOptions: undefined,
        pendingCommand: undefined,
        pendingCommandRisk: undefined,
    });
    ctx.setRunning();
    // "Always allow git commands" (or a narrower `git diff*`) — persist the
    // pattern, then run the pending command in the same click.
    const allowPattern = parseAllowlistAnswer(answer ?? '');
    if (allowPattern) {
        const already = ctx
            .allowedCommands()
            .some((p) => p.trim().toLowerCase() === allowPattern.toLowerCase());
        if (!already && options.persistAllow !== false) ctx.addAllowedCommand(allowPattern);
        return { approved: true };
    }
    if (isApproval(answer)) return { approved: true };
    const instruction = answer && answer.trim() && answer.trim() !== 'Deny' ? answer.trim() : undefined;
    return { approved: false, instruction };
}

/** Decide whether a command may run — see the policy table at the top. */
export async function approveCommand(ctx: ShellToolContext, command: string): Promise<CommandApproval> {
    // 🔎 PR Review mode is decided HERE, before full-auto and before the user's allowlist —
    // neither of which says anything about a stranger's pull request.
    //   1. HARD STOP: the default allowlist ships `git *` and `gh *`, so without this
    //      `gh pr review --approve` and `git push` would run unasked — the exact way an
    //      agent publishes in the user's name without the user ever seeing it. Not an
    //      approval question: the sanctioned way to post is pr_post_review and its
    //      exact-text card.
    //   2. DEFAULT-DENY: only a PROVABLE plain read runs without a card. An install, a
    //      build, `npm test`, a program nobody has heard of — all of it asks, because in
    //      a review checkout it is the PR AUTHOR's code on the user's machine, with the
    //      user's `gh` login in reach. (The same card the user already knows, and an
    //      "Always allow" click approves this run without being remembered.)
    // lib/prReviewPolicy.ts has the rules and the why.
    if (isPrReviewMode(ctx.currentMode())) {
        const verdict = prReviewCommandPolicy(command);
        if (!verdict.allowed) return { approved: false, policyDenial: policyMessage(verdict) };
        if (isPrReviewReadOnly(command, detectPlatform() === 'windows' ? 'windows' : 'posix')) return { approved: true };
        if (ctx.isSubagent()) {
            return {
                approved: false,
                instruction:
                    'Running as an autonomous sub-agent in PR Review mode — only plain reads run without the user, and this command is not one. Read with pr_diff / pr_read_file instead.',
            };
        }
        const why = riskyCommandReason(command) ?? mutativeCommandReason(command) ?? 'it is not a plain read';
        return askApproval(
            ctx,
            command,
            `PR Review mode asks before running anything that is not a plain read (${why}). In a review checkout this is the PR author's code running on your machine — run it?\n\n\`${command}\``,
            why,
            { persistAllow: false },
        );
    }
    if (ctx.autonomy() === 'full-auto') return { approved: true };
    if (isCommandAllowed(command, ctx.allowedCommands())) return { approved: true };
    // 🎼 A sub-agent runs in the background with nobody to approve anything.
    // Auto-deny rather than pause: a pause sticks it at 'awaiting' forever and
    // blocks its orchestrator's auto-resume. The denial comes back as a real tool
    // result, so it can skip the command or find an allowed alternative.
    if (ctx.isSubagent()) {
        // A blanket deny is too strict for ordinary dev work — a sub-agent
        // that tried `ls`, `grep`, `npm test`, etc. (nothing the user listed in
        // Settings) was blocked. So first give it a broader default allowlist of
        // safe read-only inspection commands plus common project tooling, plus
        // the project's own repo-tracked `scripts/*.sh` (notably `bash
        // scripts/build-doctor.sh`, AGENTS.md's golden-rules toolchain check).
        // The risky/mutative gates (rm, sudo, npm install, make …) remain the FINAL
        // word, so `grep` runs but `grep foo && rm -rf /` and `npm install` do not.
        // 🔴 The RISKY gate runs FIRST, before the allowlist — every denial a model
        // receives must name its actual cause (the same lesson as `search`'s
        // "path is not a directory" error). `rm -rf build` and `sudo ls` aren't on
        // the default allowlist, so they used to fall through to the generic "not on
        // the allowlist" message, which reads as a configuration problem and invites
        // the model to retry variations of a command that is refused on SAFETY
        // grounds. Ordering the specific reason first costs nothing — risky is a
        // denial either way — and makes every refusal actionable.
        const subRisk = riskyCommandReason(command);
        if (subRisk) {
            return {
                approved: false,
                instruction: `Running as an autonomous sub-agent — this command is flagged as risky (${subRisk}) and there is no user to approve it. Skip it or use an allowed alternative (git, gh, npx tsc).`,
            };
        }
        if (isSubagentCommandAllowed(command)) {
            const subMutative = mutativeCommandReason(command);
            // A direct toolchain COMPILE is the one mutative command a sub-agent may
            // run: it is told to verify its own work, and for a Rust or Go project
            // verification IS compiling. Denying it meant sub-agents could not check
            // whether what they had just written even builds, so they reported
            // success on code they never ran. Deliberately narrow — see
            // isSubagentBuildAllowed: generic runners (make, npm run, npx) execute
            // whatever the project defines and stay refused, as does every other
            // mutative class (installs, repo mutations, in-place edits).
            if (subMutative && !isSubagentBuildAllowed(command)) {
                return {
                    approved: false,
                    instruction: `Running as an autonomous sub-agent — this command ${subMutative} and there is no user to approve it. Skip it or use an allowed alternative (git, gh, npx tsc).`,
                };
            }
            return { approved: true };
        }
        return {
            approved: false,
            instruction:
                'Running as an autonomous sub-agent — this command is not on the allowlist and there is no user to approve it. Skip it or use an allowed alternative (git, gh, npx tsc).',
        };
    }
    // 🔴 EXHAUSTIVE switch, deliberately — every CodeMode must name its policy.
    // This was an if/else chain testing `mode === 'auto'` then `mode === 'agent'`
    // with a catch-all `askApproval` at the end, and ORCHESTRATE matched neither:
    // it fell through and asked the user to approve EVERY command, including plain
    // `grep` and `find`. Orchestrate was added as a full-tools mode and the
    // approval policy was never taught about it — the same class of mistake
    // AGENTS.md warns about for tool advertising ("never `mode !== 'agent'`"),
    // inverted. With no `default:` here, adding a sixth CodeMode is a COMPILE
    // ERROR (not all code paths return a value) instead of a silent regression to
    // the strictest policy.
    switch (ctx.currentMode()) {
        // Auto, Orchestrate and Launch share one policy: ordinary mutations run
        // unasked; only the risky blocklist (rm, force-push, sudo, …) pauses —
        // with the matched reason shown, so the user can see why THIS one
        // interrupted them. The two delegating modes belong here because an
        // orchestrator supervising background workers must not be stopped for a
        // read; Orchestrate's sub-agents already run in Auto and Launch's terminal
        // CLIs run with their own auto-approval flags, so this also makes the
        // parent and its children behave alike.
        case 'auto':
        case 'orchestrate':
        case 'launch': {
            const autoRisk = riskyCommandReason(command);
            if (!autoRisk) return { approved: true };
            return askApproval(
                ctx,
                command,
                `This command was flagged as risky (${autoRisk}) — run it?\n\n\`${command}\``,
                autoRisk,
            );
        }
        // Agent mode: read-only commands (grep, ls, git status, …) run unasked — a
        // bit more cautious than Auto, which also auto-runs ordinary mutations.
        // Agent pauses before anything that makes changes or is flagged risky.
        case 'agent': {
            const agentRisk = riskyCommandReason(command);
            const agentMutative = agentRisk ? null : mutativeCommandReason(command);
            if (!agentRisk && !agentMutative) return { approved: true };
            const reason = agentRisk ?? agentMutative!;
            const making = agentMutative ? 'makes changes' : 'flagged as risky';
            return askApproval(
                ctx,
                command,
                `This command ${making} (${reason}) — run it?\n\n\`${command}\``,
                reason,
            );
        }
        // 🔎 PR Review is decided at the top of this function (hard stop, then default-deny).
        // It never reaches here — but if it ever did, the safe answer is "ask", never
        // Agent's "reads run unasked" (which does not know `bash -ec '…'` from a read).
        case 'pr-review':
            return askApproval(ctx, command, `PR Review mode: run this command?\n\n\`${command}\``, undefined, { persistAllow: false });
        // Plan/Ask never reach this function: run_command isn't advertised in a
        // read-only mode and the dispatcher hard-blocks it before approval. Ask
        // rather than allow, so a future advertising bug fails safe.
        case 'plan':
        case 'ask':
            return askApproval(ctx, command, `Run this command in the project?\n\n\`${command}\``, undefined);
    }
}

/** `run_command` — the agent's shell, behind the approval gate. */
export async function handleRunCommand(ctx: ShellToolContext): Promise<ToolOutcome> {
    // Plan/Ask have no shell. PR Review is "read-only" for the project but KEEPS the
    // shell — its commands are judged by the policy inside approveCommand.
    if (ctx.readOnly && !isPrReviewMode(ctx.mode)) {
        ctx.blockReadOnly();
        ctx.toolResult('Read-only mode (Plan/Ask): commands cannot be run here. (run_command was not run.)');
        return 'endTurn';
    }
    const command = String(ctx.args.command ?? '').trim();
    if (!command) {
        ctx.toolResult('Error: run_command needs a "command".');
        return 'next';
    }
    // An optional "cwd" arg targets another KNOWN project folder (name or full
    // path from the "Other known folders" list) — the cross-repo debug move the
    // agent could only fake before. Never an arbitrary path: resolveRecentProject
    // accepts only folders the user has themselves opened in this app.
    const cwdArg = ctx.args.cwd;
    const cwdResolution = ctx.currentCwd(cwdArg);
    if ('error' in cwdResolution) {
        ctx.toolResult(cwdResolution.error);
        return 'next';
    }
    const execCwd = cwdResolution.cwd;
    const cwdLabel = cwdResolution.label;
    const approval = await approveCommand(ctx, command);
    if (!approval.approved && approval.policyDenial) {
        ctx.gear('run_command', 'blocked in PR Review mode', command);
        ctx.toolResult(approval.policyDenial);
        return 'next';
    }
    if (!approval.approved) {
        // Show the user's own words in the transcript (same quoting as the stall
        // guard's Q&A) and hand them to the model as its next instruction, so they
        // are never silently swallowed. Carry any context they @-attached while the
        // card was up too — the system prompt predates it.
        ctx.gear(
            'run_command',
            `declined by user${approval.instruction ? `\n\n> **You:** ${approval.instruction}` : ''}`,
        );
        const attachedContext = approval.instruction ? await ctx.currentAttachedContext() : '';
        ctx.toolResult(
            approval.instruction
                ? `The user declined to run this command and typed this instead — treat it as their next instruction and follow it now:\n"""\n${approval.instruction}\n"""\nDo not retry the declined command.${
                      attachedContext ? `\n\n${attachedContext}` : ''
                  }`
                : 'The user declined to run this command. Do not retry it; continue without it or ask what to do instead.',
        );
        return 'next';
    }
    // ⏳ run_in_background: start the command WITHOUT blocking the turn. The
    // approval gate above still applies (a background command is still a
    // command); the engine spawns it, returns a task id immediately, and wakes
    // the agent when it completes. Long builds must no longer stall a turn.
    if (ctx.args.run_in_background === true || ctx.args.run_in_background === 'true') {
        if (!ctx.execCommandBackground) {
            ctx.toolResult('Error: background commands are not available here.');
            return 'next';
        }
        try {
            const taskId = await ctx.execCommandBackground(command, execCwd);
            ctx.toolResult(
                `Started in background — task id ${taskId} (cwd: ${cwdLabel}). Your turn continues; you will be notified when it completes. Check its status and captured output with check_background_task.`,
            );
            ctx.gear('run_command', 'background', command);
        } catch (err) {
            const message = err instanceof Error ? err.message : String(err);
            ctx.toolResult(`Error: command failed to start in background: ${message}`);
            ctx.gear('run_command', 'background failed');
        }
        ctx.notifyCommandRan();
        return 'next';
    }
    // 🔴 Bound how many heavy verification runs happen AT ONCE. Sub-agents are
    // encouraged to test their own work (a sub-agent that can't verify can't
    // self-correct), but Orchestrate runs several at a time and each one wants its
    // own `tsc`/vitest — enough to exhaust a 16 GB machine and slow every one of
    // them down. The gate queues rather than refuses, so nothing is lost; see
    // lib/verifyQueue for the slot count and what qualifies as heavy. Acquired
    // BEFORE withRunningTool so the "⚙ running…" spinner reflects real execution
    // rather than time spent waiting in line.
    const heavy = isHeavyVerifyCommand(command);
    const slot = heavy ? await acquireVerifySlot() : null;
    // Tell the model when it actually queued, so a long wall-clock time on a
    // routine type-check doesn't read to it as a hang or a broken toolchain.
    const queueNote =
        slot && slot.waitedMs > 1500
            ? `\n(queued ${Math.round(slot.waitedMs / 1000)}s — other agents were running tests; at most ${verifySlotLimit()} run at once)`
            : '';
    try {
        const result = await ctx.withRunningTool('run_command', command, () => ctx.execCommand(command, execCwd));
        const out = result.output.trim();
        // HEAD+TAIL trim: keep what ran (head) and the pass/fail/error tail,
        // eliding the repetitive progress noise in the middle.
        const trimmed = trimCommandOutput(out);
        const status = result.cancelled
            ? 'cancelled (stopped by user)'
            : result.timedOut
              ? 'timed out (terminated)'
              : `exit code ${result.exitCode}`;
        ctx.toolResult(
            `${status} (cwd: ${cwdLabel})${queueNote}${trimmed ? `\n${trimmed}` : ' (no output)'}`,
        );
        ctx.gear(
            'run_command',
            result.cancelled ? 'cancelled' : result.timedOut ? 'timed out' : `exit ${result.exitCode}`,
            command,
        );
    } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        ctx.toolResult(`Error: command failed to run: ${message}`);
        ctx.gear('run_command', 'failed');
    } finally {
        // Release the verification slot however the command ended (success, error,
        // cancel, timeout). A leaked slot permanently lowers the ceiling for the
        // rest of the session, so this must be in the finally.
        slot?.release();
        ctx.notifyCommandRan();
    }
    return 'next';
}
