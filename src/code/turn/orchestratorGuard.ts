// 🎼 The orchestrator's TOOL GATE — two pure decisions, one module.
//
//   1. isOrchestratorMutatingCall — would this call CHANGE something? Powers the
//      FIRST-ACTION gate: an orchestrator that has delegated NOTHING must not
//      start doing the job itself (its whole purpose is delegation), while its
//      read-only scoping pass must stay open — scoping is how it writes usable
//      sub-agent instructions.
//   2. orchestratorCallAllowedWhilePending — may the orchestrator run this call
//      WHILE one of its sub-agents is still working? This is the "keep working
//      while sub-agents run" allowance (Card: "Orchestrator stops doing work
//      while sub-agents run"). The old guard bounced EVERYTHING not in
//      ORCHESTRATOR_ALLOWED_TOOLS while any sub-agent was pending — including
//      read_file / list_dir / search / read-only commands — even though the
//      Orchestrate prompt PROMISES "You may use the full Code toolset for
//      READ-ONLY use". The incident orchestrator was bounced mid-review
//      ("You have 1 sub-agent still running") with nothing left it was allowed
//      to do, and its turn degenerated into a one-line park note. Read-only
//      calls cannot clash with a sub-agent's edits — sub-agents work in
//      isolated worktrees and only MUTATING work (writes, edits, destructive
//      or repo-changing shell commands) can race the engine's auto-merge — so
//      the isolation model is preserved by keeping exactly the mutating half
//      blocked.
//
// Extracted from useChat.ts so both decisions are unit-testable under
// `npx tsx` (the live hook cannot load outside the desktop bridge), the same
// rationale as pendingSubagents.ts / resumeSettle.ts.

import { mutativeCommandReason, riskyCommandReason } from '../../lib/commandSafety';
import { commandSegments } from '../../lib/commandAllowlist';
import { AGENTS_INDEX_NAME, READ_AGENTS_SECTION_NAME } from '../../lib/agentsIndex';
import { REPO_OUTLINE_NAME, FIND_FILES_NAME, SEARCH_FILES_NAME } from './searchHandlers';

/**
 * Tools an orchestrator may not use until it has delegated something (the
 * first-action gate). Deliberately a MUTATION list, not a tool-name blocklist:
 * read-only investigation must stay open, because scoping the work read-only
 * is how the orchestrator writes usable sub-agent instructions.
 */
export const ORCHESTRATOR_GATED_TOOLS = new Set([
    'write_file',
    'edit_file',
    // publish_app / merge_worktree / leave_worktree names are injected by
    // useChat at the dispatch site via the tool-constant imports there;
    // they are passed to isOrchestratorMutatingCall through this set by the
    // caller adding them (see useChat's construction of the gate). Kept
    // here as plain strings because the tool constants live in modules that
    // drag in Tauri-bridge-adjacent code.
    'publish_app',
    'publish_to_store',
    'merge_worktree',
    'leave_worktree',
]);

/**
 * True when this call would CHANGE something, so the un-delegated orchestrator
 * gate should stop it. `run_command` is judged on the command itself rather
 * than blanket-blocked — `grep`/`find`/`git status` are exactly the recon the
 * orchestrator needs, while `sed -i` or `git commit` would be it doing the job.
 * Reuses the same classifiers as the approval gate (lib/commandSafety), so the
 * two can't drift apart.
 */
export const isOrchestratorMutatingCall = (toolName: string, args: Record<string, unknown>): boolean => {
    if (ORCHESTRATOR_GATED_TOOLS.has(toolName)) return true;
    if (toolName !== 'run_command') return false;
    const command = String(args.command ?? '').trim();
    if (!command) return false;
    // 🔴 Git plumbing is the ORCHESTRATOR's own job, NOT a sub-agent's: the
    // orchestration prompts tell it to pull main and create the working branch
    // ITSELF with run_command BEFORE spawning any sub-agent. So the first-action
    // gate must NOT block git/gh commands — `git pull`, `git checkout -b <branch>`,
    // `git init`, `git add`, `git commit`, `git push`, `gh repo create`, creating
    // branches, etc. are exactly what the orchestrator should be doing pre-spawn.
    // Only genuinely destructive git (force-push, reset --hard, branch -D, clean,
    // …) stays blocked via riskyCommandReason.
    if (/^git\b/i.test(command) || /^gh\b/i.test(command)) {
        return Boolean(riskyCommandReason(command));
    }
    return Boolean(riskyCommandReason(command) ?? mutativeCommandReason(command));
};

/**
 * The READ-ONLY file/investigation tools an orchestrator may keep using while
 * its sub-agents run. None of them write: they read the parent checkout, which
 * a running sub-agent never touches (it works in its own worktree until the
 * engine merges it). agents_index / read_agents_section are the repo-rules
 * reader the scoping pass needs mid-wait too.
 */
export const ORCHESTRATOR_READ_ONLY_TOOLS = new Set<string>([
    'read_file',
    'file_info',
    'list_dir',
    'search',
    AGENTS_INDEX_NAME,
    READ_AGENTS_SECTION_NAME,
    // Kanban card 7 — repo_outline / find_files / search_files: computed fresh
    // from the parent checkout on every call, same as the tools above, so they
    // cannot race a sub-agent's edits (each works in its own worktree) any more
    // than read_file/search already can.
    REPO_OUTLINE_NAME,
    FIND_FILES_NAME,
    SEARCH_FILES_NAME,
    // ⏳ Durable-execution reads: checking a background task's status and arming
    // a monitor both only OBSERVE (the monitor polls conditions; it never
    // writes), so neither can race a sub-agent's edits.
    'check_background_task',
    'monitor',
]);

/**
 * Git surface that CHANGES repo/working-tree state but that commandSafety's
 * mutative rule deliberately does not cover (it whitelists ordinary git for
 * the Agent-mode approval gate): `git pull` rewrites the working tree,
 * `git stash` removes the changes from it, `git branch <name>` /
 * `git worktree add` create refs and folders the engine's auto-merge then has
 * to reconcile, and `gh pr checkout` switches branches. While a batch is
 * mid-auto-merge these are exactly the clashes the guard exists to prevent.
 */
const GIT_STATE_CHANGING = /^(?:git)\s+(?:pull|stash|branch|worktree|reset|clean|init|clone)\b/i;

/** True when this shell command must stay BLOCKED while sub-agents run. */
function isCommandBlockedWhilePending(command: string): boolean {
    const cmd = command.trim();
    if (!cmd) return false;
    // Destructive first (rm, sudo, force-push, reset --hard, branch -D, …),
    // then commandSafety's mutative rule (writes, redirects, sed -i, installs,
    // builds, `git add|commit|push|merge|checkout|switch|rebase|…`).
    if (riskyCommandReason(cmd)) return true;
    if (mutativeCommandReason(cmd)) return true;
    // Then the git-state verbs the mutative rule intentionally lets through.
    for (const segment of commandSegments(cmd)) {
        if (GIT_STATE_CHANGING.test(segment)) return true;
        if (/\bgh\s+pr\s+checkout\b/i.test(segment)) return true;
    }
    return false;
}

/**
 * May the orchestrator run this call while one of its sub-agents is still
 * working? The engine's isolation rule is "an orchestrator never does FILE or
 * SYSTEM work while a sub-agent it owns is running" — narrowed to its mutating
 * half: a read cannot race a sub-agent's writes, and a bored orchestrator that
 * is bounced off every tool degenerates into "checked the list then went
 * silent" (the incident turn). Allowed while pending:
 *
 *   - everything in ORCHESTRATOR_ALLOWED_TOOLS (sub-agent management, board,
 *     ask_question, propose_task, web tools — passed in by the caller since it
 *     is built from the Kanban tool-constant imports);
 *   - the read-only file/investigation tools above;
 *   - a run_command that classifies as read-only for THIS gate: the command
 *     must clear riskyCommandReason, mutativeCommandReason, AND the
 *     git-state-changing rule above (`grep`, `find`, `git status`,
 *     `git log`, `npx tsc --noEmit` pass; `git commit`, `git pull`,
 *     `sed -i`, installs, builds stay blocked — a parent-branch change while
 *     the engine is mid-auto-merge is exactly the clash the guard prevents).
 *
 * 🔴 Deliberately NOT isOrchestratorMutatingCall: that classifier whitelists
 * ALL git/gh because branch setup is the orchestrator's own job BEFORE it
 * spawns (the first-action gate). After spawning, the same `git commit` would
 * race the auto-merge — the two gates have different jobs on purpose.
 */
export function orchestratorCallAllowedWhilePending(
    toolName: string,
    args: Record<string, unknown>,
    allowedTools: ReadonlySet<string>,
): boolean {
    if (allowedTools.has(toolName)) return true;
    if (ORCHESTRATOR_READ_ONLY_TOOLS.has(toolName)) return true;
    if (toolName === 'run_command') {
        return !isCommandBlockedWhilePending(String(args.command ?? ''));
    }
    return false;
}

// ── 3. The SCOPING BUDGET ────────────────────────────────────────────────────
//
// 🔴 THE HOLE THE FIRST TWO GATES LEAVE OPEN. Both of the decisions above are
// about MUTATION, deliberately: read-only investigation must stay available,
// because naming the right files in a sub-agent's prompt is the single
// highest-value thing an orchestrator does. But that means a task with NO
// mutation in it — review this PR, investigate this bug, answer this question
// about the code — passes every gate, and the orchestrator can do the whole
// job itself without one byte of it registering as a violation.
//
// It did. Asked in Launch mode to review a pull request, the orchestrator ran
// `gh pr view`, `gh pr diff`, a dozen read_file/search calls and `gh pr checks`,
// wrote the review itself, and spawned NOTHING — 16 tool calls, zero agents.
// Its own postmortem named the mechanism exactly: *"each tool call felt like the
// next bounded step; the sum was the complete review… there's no bright line
// between scoping to name files and doing the task. I crossed it incrementally
// and no tripwire fired."*
//
// This is that tripwire. It counts the un-delegated orchestrator's own
// investigation calls and cuts them off at a budget, so "bounded scoping pass"
// is bounded by something other than the model's own judgement about when it
// has read enough. It applies ONLY before the first delegation: afterwards,
// reading is how the orchestrator reviews the evidence its agents produced, and
// the pending-work gate above is what governs that.

/**
 * How many read-only investigation calls an orchestrator may spend before it has
 * delegated anything.
 *
 * Enough for a real scoping pass — read AGENTS.md, list a directory, a couple of
 * searches, open the two or three files a task touches — and far too few to
 * carry out an investigation. The incident turn used 16 and was still going.
 * 🔴 Tune this DOWN, never up: the cost of tripping early is one less-precise
 * prompt (the agent investigates anyway, which is the point), and the cost of
 * tripping late is the orchestrator doing the whole job on the parent context.
 */
export const SCOPING_CALL_BUDGET = 10;

/**
 * Does this call spend scoping budget?
 *
 * The investigation tools, and read-only shell. Deliberately EXCLUDES
 * `agents_index` / `read_agents_section`: reading the repo's own rules is not
 * investigating the task, it is the thing every orchestrator should do first,
 * and charging for it would push models away from it. Also excludes everything
 * that is not investigation at all — spawning, the board, ask_question,
 * update_plan, the web tools — none of which is the orchestrator doing an
 * agent's job.
 */
export const isScopingCall = (toolName: string, args: Record<string, unknown>): boolean => {
    if (toolName === AGENTS_INDEX_NAME || toolName === READ_AGENTS_SECTION_NAME) return false;
    if (
        toolName === 'read_file' ||
        toolName === 'search' ||
        toolName === 'list_dir' ||
        toolName === 'file_info' ||
        // Kanban card 7 — same investigation-budget accounting as search/list_dir:
        // without this an orchestrator could dodge the whole scoping-budget
        // tripwire by using these instead, which is exactly the hole this gate
        // exists to close (see the module header's incident writeup).
        toolName === REPO_OUTLINE_NAME ||
        toolName === FIND_FILES_NAME ||
        toolName === SEARCH_FILES_NAME
    ) {
        return true;
    }
    if (toolName !== 'run_command') return false;
    // Only READ-ONLY commands count. A mutating one is already the first-action
    // gate's business, and double-charging it would report the wrong reason.
    //
    // 🔴 Judged with isCommandBlockedWhilePending, NOT isOrchestratorMutatingCall.
    // The latter whitelists ALL git/gh on purpose — branch setup is the
    // orchestrator's own job before it spawns — so it would call `git commit`
    // read-only and bill it as investigation. The former is the strict
    // read-only classifier, and it is the one that correctly separates
    // `gh pr view` (reads the PR; this is how the incident began) from
    // `git commit` (writes; the other gate's problem).
    const command = String(args.command ?? '').trim();
    if (!command) return false;
    return !isCommandBlockedWhilePending(command);
};

/**
 * Has an un-delegated orchestrator used up its scoping budget?
 *
 * `used` counts scoping calls made THIS TURN while nothing had been delegated;
 * `delegated` is whether it has spawned anything at all. The gate is off the
 * moment it has.
 */
export const scopingBudgetSpent = (used: number, delegated: boolean): boolean =>
    !delegated && used >= SCOPING_CALL_BUDGET;