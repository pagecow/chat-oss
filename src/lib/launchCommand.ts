// How Launch mode actually starts a coding CLI: the argv for
// `chatoss launch <target> [--model <id>] [auto-approval flags…]`.
//
// Pure and dependency-free so launchCommand.test.ts can run it under bare `npx
// tsx`. The spawn path (useLaunchTerminals) does the PTY work; this decides WHAT
// to run, which is the part that has to be right on three platforms and three
// CLIs and is the part a test can actually pin down.
//
// 🔴 WHY `chatoss launch` AND NOT THE CLI DIRECTLY. The host already has
// `terminalSpawnCodingAgent`, which runs `claude` / `codex` straight off PATH.
// Launch mode deliberately does NOT use it: going through `chatoss launch` is
// what points each CLI at the user's OWN ChatOSS models (the local redirect
// server in src-tauri/src/launch.rs writes each CLI's provider config and sets
// its base-URL env vars). Spawning `claude` directly would run it against the
// user's Anthropic subscription instead — a different account, a different bill,
// and no ChatOSS model selection. It is also the only path that supports
// OpenCode at all. The one cost is that `chatoss` must be installed
// (Settings → Launch → "Install chatoss command"), which is why the spawn
// handler checks for it first and says exactly that when it is missing.
//
// 🔴 Cross-platform: this returns a program + an ARGV ARRAY, never a quoted
// command string. `chatoss` is a symlink on macOS/Linux and a `.cmd` shim on
// Windows; the host's spawn path resolves the name against PATH + PATHEXT and
// handles the shim (see pty.rs `is_windows_shim` / `spawn_argv`). Building a
// string here would break on any path containing a space.

import type { LaunchCli, LaunchCliOption } from './launchTools';
import { launchCliFlavor } from './launchTools';

/** The program name the CLI shim installs as. Resolved by the host against PATH
 *  (+ PATHEXT on Windows), never spelled as an absolute path here. */
export const CHATOSS_CLI = 'chatoss';

/**
 * How much the spawned CLI is allowed to do without stopping to ask.
 *
 * 'accept-edits' approves the CLI's own file edits but still asks before running
 * shell commands. It reads like the cautious choice and it is a TRAP for an
 * unattended agent — see LAUNCH_AGENT_PERMISSION below. Kept for the self-test
 * (which only needs the CLI to boot) and for a caller that deliberately wants a
 * half-open agent.
 *
 * 'bypass' approves commands too, and is what a real Launch sub-agent gets.
 *
 * 'manual' passes no flag: the CLI stays fully interactive and the orchestrator
 * (or the user) answers every prompt through the terminal.
 */
export type LaunchPermissionMode = 'accept-edits' | 'bypass' | 'manual';

/**
 * 🔴 THE PERMISSION MODE EVERY LAUNCH SUB-AGENT GETS. One source of truth, so
 * the doctrine lives next to the flags it produces rather than in a `??` at the
 * spawn site.
 *
 * A Launch sub-agent must NEVER block waiting for a human. That is not a
 * convenience preference — it is what keeps the mode honest, and it was learned
 * from a measured failure (owner's run, 2026-09-03, 8 agents / 51 minutes /
 * an entire cloud quota):
 *
 *   • 'accept-edits' auto-approves edits but NOT shell commands, and a read-only
 *     investigation is nothing BUT shell commands. Two agents' transcripts end
 *     with a dangling tool call at T+56s and T+184s and never resume: they sat
 *     frozen on an unanswered `rg` approval for the remaining 46 and 49 minutes.
 *   • A blocked agent is INVISIBLE. The app derives "is it waiting" from parsing
 *     the dialog off the screen, and when that parse fails the agent reads as
 *     `idle` — "turn complete" — so the orchestrator was told twice that a
 *     frozen agent had finished. Detection was fixed too, but detection is a
 *     mitigation; not stopping in the first place is the fix.
 *   • Answering costs more than the work. One approval on
 *     `investigate-sidebar-flash` cost 21.1 minutes of that agent's 32-minute
 *     life (`rg` issued 15:30:33, its 3-character result back at 15:51:38), and
 *     46% of the orchestrator's 112 tool calls that session were nothing but
 *     picker-wrangling — a full model round-trip each, on the user's own quota.
 *
 * The risk this accepts is real and is bounded by WHERE the agent runs: every
 * Launch sub-agent gets its own throwaway git worktree on its own branch, and
 * the orchestrator reviews the merge. That isolation is the reason a bypass is
 * defensible here and would not be in the user's main checkout.
 *
 * 🔴 BUT IT IS THE USER'S CALL, NOT OURS — so it is a SETTING, and the default
 * is the SAFE one. Shipping bypass unconditionally put every agent on
 * `--dangerously-skip-permissions` without anyone asking for it; the owner's
 * words on seeing it were "i didn't want to bypass permissions, i just wanted
 * the terminals set to auto." So: `accept-edits` by default (the CLI approves
 * its own FILE EDITS — the thing that would otherwise stall it with nobody
 * watching — and still asks before running commands), and Settings → Launch →
 * "Auto-approve everything terminal agents ask" opts into the bypass above with
 * the costs spelled out. A request that DOES reach the app is surfaced: the
 * agent goes `needs-input`, the wake reaches the orchestrator, and the
 * orchestrator escalates it to the user with `ask_question` and relays the
 * answer back into the terminal.
 */
export const LAUNCH_AGENT_PERMISSION: LaunchPermissionMode = 'accept-edits';

/** What Settings → Launch → "Auto-approve everything terminal agents ask"
 *  selects when it is ON. Named separately from the default so the two can never
 *  be confused at a call site. */
export const LAUNCH_AGENT_PERMISSION_AUTO_APPROVE: LaunchPermissionMode = 'bypass';

/** The permission mode a spawned terminal agent runs under, given the user's
 *  Settings choice. One place, so the argv, the tests and the prompt can never
 *  disagree about what "auto" means. */
export const launchAgentPermission = (autoApproveAll: boolean): LaunchPermissionMode =>
    autoApproveAll ? LAUNCH_AGENT_PERMISSION_AUTO_APPROVE : LAUNCH_AGENT_PERMISSION;

export interface LaunchSpawnCommand {
    /** The program to spawn. */
    program: string;
    /** Its argv, already split — never join these into a string. */
    args: string[];
}

// ── Reasoning effort ─────────────────────────────────────────────────────────

/** ChatOSS's four reasoning levels — the ThinkLevel vocabulary Settings, the
 *  effort selectors and `chatoss launch --effort` all speak. */
export type LaunchEffortLevel = 'low' | 'medium' | 'high' | 'max';

const LAUNCH_EFFORT_LEVELS: readonly LaunchEffortLevel[] = ['low', 'medium', 'high', 'max'];

/** A stored/typed effort onto a real level, or null for blank or unknown. */
export const normalizeLaunchEffort = (raw: unknown): LaunchEffortLevel | null => {
    const level = String(raw ?? '')
        .trim()
        .toLowerCase();
    return (LAUNCH_EFFORT_LEVELS as readonly string[]).includes(level) ? (level as LaunchEffortLevel) : null;
};

/**
 * The CLI's OWN reasoning-effort flag, for a DIRECT flavor — which has no
 * `chatoss` wrapper and no launch server to apply the effort for it, so the only
 * way the user's effort reaches it is the CLI's own switch. Session-scoped: it
 * overrides the CLI's config for this launch and never edits that config.
 *
 * Each flag was verified against the INSTALLED binary (2026-09-22), never docs —
 * a flag is a fact about a version (see permissionFlags):
 *   • claude 2.1.272: `--effort <level>` "(low, medium, high, xhigh, max)". All
 *     four ChatOSS levels pass through unchanged, and Claude Code CLAMPS a level
 *     above what the model or the org allows instead of failing.
 *   • codex-cli 0.153.4: `-c model_reasoning_effort="<level>"`. Codex does NOT
 *     validate the value (`"bogus"` boots and reports "reasoning effort: bogus")
 *     — it goes to the API as-is, so a level the model lacks fails the FIRST
 *     TURN. Its built-in catalog lists low/medium/high/xhigh for every model and
 *     `max` for only some, so ChatOSS `max` becomes `xhigh`: the highest level
 *     every Codex model accepts. (Codex's own default for its default model is
 *     `low` — which is what a direct Codex agent ran at before this.)
 *   • OpenCode 1.18.32: no effort flag at all (its effort is a per-model
 *     "variant" chosen inside the TUI). Nothing is passed; the card hides the
 *     control rather than offer a setting that would do nothing.
 */
export const directEffortFlags = (cli: LaunchCli, effort: unknown): string[] => {
    const level = normalizeLaunchEffort(effort);
    if (!level) return [];
    if (cli === 'claude') return ['--effort', level];
    if (cli === 'codex') return ['-c', `model_reasoning_effort="${level === 'max' ? 'xhigh' : level}"`];
    return [];
};

/** Can a spawn of this flavor carry a reasoning effort at all? Every wrapped
 *  flavor can (the launch server applies it to the model request); a direct one
 *  only where the CLI itself has a flag — see directEffortFlags. The spawn setup
 *  and the card read this so neither offers an effort that cannot apply. */
export const launchCliCarriesEffort = (cli: LaunchCliOption): boolean => {
    const { base, direct } = launchCliFlavor(cli);
    return !direct || base === 'claude' || base === 'codex';
};

/**
 * The auto-approval flags for one CLI, appended after `--model` as pass-through
 * "extra args" (chatoss launch forwards anything it doesn't recognise; see
 * `parse_cli_args` in launch.rs).
 *
 * 🔴 OpenCode gets NONE, on purpose. Claude Code and Codex document these flags;
 * OpenCode has no equivalent this repo has verified, and inventing one produces
 * an unknown-flag error that kills the session at startup — a silent "the second
 * agent died instantly" bug. If OpenCode gains one, add it here WITH a note
 * saying it was verified against a real CLI, not inferred from docs.
 */
export const permissionFlags = (cli: LaunchCli, mode: LaunchPermissionMode): string[] => {
    if (mode === 'manual') return [];
    if (cli === 'claude') {
        // acceptEdits auto-approves file edits but still asks for shell commands;
        // --dangerously-skip-permissions approves everything.
        return mode === 'bypass' ? ['--dangerously-skip-permissions'] : ['--permission-mode', 'acceptEdits'];
    }
    if (cli === 'codex') {
        // 🔴 NOT `--full-auto`. Codex REMOVED that flag (gone in codex-cli
        // 0.149.1, the version this was verified against), and an unknown flag
        // does not degrade — clap exits 2 before the TUI ever starts:
        //     error: unexpected argument '--full-auto' found
        // So every Codex agent Launch spawned died instantly, which is precisely
        // the failure this file's OpenCode note warns about. Verified by spawning
        // the real CLI through `chatoss launch codex` in a PTY, not from docs.
        //
        // The current spelling of "edit freely, ask before escalating" is the
        // sandbox + approval pair: `workspace-write` lets it edit and run inside
        // the worktree, `on-request` makes it ask when it wants out of that box.
        // `--dangerously-bypass-approvals-and-sandbox` still exists and is still
        // the bypass.
        return mode === 'bypass'
            ? ['--dangerously-bypass-approvals-and-sandbox']
            : ['--sandbox', 'workspace-write', '--ask-for-approval', 'on-request'];
    }
    return [];
};

/**
 * Build the spawn command for one terminal agent.
 *
 * `model` is the ChatOSS model id exactly as the picker stores it (a local
 * Ollama tag, an OpenRouter id, or a `userkey::…` id) — passed straight through
 * as `--model`, which is what makes the CLI skip its own interactive model
 * picker. Omit it and the CLI opens that picker, which for an agent nobody is
 * watching means a session parked on a menu forever; the spawn path therefore
 * always resolves SOME model before calling this.
 *
 * `effort` (card 11) is THIS agent's own reasoning effort
 * ('low' | 'medium' | 'high' | 'max'), passed as `chatoss launch --effort` so
 * the agent carries it per-launch instead of inheriting the model→effort map
 * (Settings → Launch tiers) — two agents on the same model can think at
 * different depths. Null/blank omits the flag and the map stays the default.
 * On the wrapped path the value is NOT validated here on purpose: an unknown
 * level fails loudly at the `chatoss` CLI ("is not a reasoning effort"), which
 * is the honest outcome for a corrupted setting — silently dropping it would be
 * a choice nobody made. A DIRECT flavor gets the CLI's own flag instead (see
 * directEffortFlags), where an unknown level is dropped: there is no wrapper to
 * fail loudly, and the CLI itself would refuse to start.
 */
export const buildLaunchCommand = (opts: {
    cli: LaunchCliOption;
    model?: string | null;
    effort?: string | null;
    permission?: LaunchPermissionMode;
    /** Extra args appended last, for a caller that needs a CLI-specific flag. */
    extraArgs?: readonly string[];
}): LaunchSpawnCommand => {
    // 🔴 DIRECT FLAVORS skip the wrapper entirely: the program is the CLI's own
    // binary (id == binary — the same invariant Rust's target_binary pins), run
    // straight off PATH with its own sign-in. No `launch` subcommand and no
    // --model: the CLI's own model picker and account decide, which is the point
    // (a Claude membership, a ChatGPT plan — not a ChatOSS model). Ignoring
    // `model` here (rather than rejecting) keeps the spawn path dumb; the card
    // hides the model picker for direct flavors so a model is never pinned by
    // accident. The EFFORT does travel — through the CLI's own flag, since there
    // is no launch server to apply it (directEffortFlags) — because an agent the
    // user expects at their Settings effort must not silently run at whatever
    // the CLI's config defaults to. Permission flags that belong to the CLI
    // itself still apply; `--auto-approve-all` does NOT (it is a `chatoss` flag —
    // see the wrapped branch below), so a direct OpenCode simply runs with its
    // own configured permissions, like a person starting it themselves.
    const { base, direct } = launchCliFlavor(opts.cli);
    if (direct) {
        return {
            program: base,
            args: [...permissionFlags(base, opts.permission ?? 'accept-edits'), ...directEffortFlags(base, opts.effort)],
        };
    }
    const args = ['launch', opts.cli];
    const model = (opts.model ?? '').trim();
    if (model) args.push('--model', model);
    const effort = (opts.effort ?? '').trim();
    if (effort) args.push('--effort', effort);
    const permission = opts.permission ?? 'accept-edits';
    args.push(...permissionFlags(base, permission));
    // 🔴 OpenCode's permissions are not a CLI flag — it has none, and inventing
    // one exits the process before its TUI starts. They live in the config
    // `chatoss launch` generates, so the LAUNCHER needs to be told: this flag is
    // consumed by `chatoss` and never reaches opencode. Only for a real bypass;
    // in auto mode the generated config asks before running commands, which is
    // the default and what a person at their own terminal wants.
    if (base === 'opencode' && permission === 'bypass') args.push('--auto-approve-all');
    args.push(...(opts.extraArgs ?? []));
    return { program: CHATOSS_CLI, args };
};

/** The command as a human would type it — for the terminal card's subtitle and
 *  for tool results, so the orchestrator and the user see the same thing that
 *  actually ran. Quoting is display-only; the real spawn uses the argv array. */
export const formatLaunchCommand = (command: LaunchSpawnCommand): string =>
    [command.program, ...command.args].map((part) => (/\s/.test(part) ? JSON.stringify(part) : part)).join(' ');

// ── Worktree naming ──────────────────────────────────────────────────────────

/**
 * The git branch (and worktree folder) name for a terminal agent.
 *
 * Prefixed so a Launch session's branches are recognisable in `git branch` and
 * never collide with the user's own, and slugged because the orchestrator writes
 * these names freely and git rejects a branch with a space, a `~`, a `..`, or a
 * trailing `.lock`. Falls back to a stable placeholder rather than producing an
 * empty ref that git would reject with an opaque error.
 */
export const LAUNCH_BRANCH_PREFIX = 'launch/';

/**
 * A short, stable tag for one Launch conversation, appended to its agents'
 * branch names (see launchBranchName).
 *
 * 🔴 WHY BRANCHES ARE SCOPED TO THE CHAT. Spawns reuse an existing branch on
 * purpose (close an agent, respawn it on the same task, and it continues from
 * what the first one committed). But names are the orchestrator's free choice
 * — "fix-tests", "add-docs" — so a NEW chat days later spawning its own
 * "fix-tests" silently checked out the OLD chat's branch, at its old tip,
 * ignoring the current base: the agent worked on stale code and the engine then
 * auto-merged the result. Scoping keeps reuse inside the chat that made the
 * branch. The tail of the conversation id is enough — ids end in random hex.
 */
export const launchBranchScope = (conversationId: string): string =>
    String(conversationId ?? '')
        .toLowerCase()
        .replace(/[^a-z0-9]/g, '')
        .slice(-6);

export const launchBranchName = (rawName: string, index = 0, scope = ''): string => {
    const slug = String(rawName ?? '')
        .trim()
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .replace(/\.lock$/, 'lock')
        .slice(0, 48);
    const base = `${LAUNCH_BRANCH_PREFIX}${slug || `agent-${index + 1}`}`;
    const tag = String(scope ?? '')
        .toLowerCase()
        .replace(/[^a-z0-9]/g, '');
    return tag ? `${base}-${tag}` : base;
};

/** The worktree FOLDER name for a branch — git can't take a `/` in a folder
 *  name, so the prefix separator is flattened. */
export const launchWorktreeFolder = (branch: string): string => branch.replace(/[\\/]+/g, '-');
