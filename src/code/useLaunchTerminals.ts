// 🚀 The Launch-mode terminal-agent runtime.
//
// Owns every live coding-CLI session a Launch conversation has spawned: the git
// worktree it works in, the PTY it runs on, the xterm the UI renders, the status
// machine that answers "is it still working?", and the merge/cleanup at the end.
//
// 🔴 IT LIVES AT THE APP ROOT (App.tsx), not inside <CodeSection>. Exactly like
// useCodeSession and the chat engines: a section switch UNMOUNTS the Code
// section, and a terminal agent that dies because the user glanced at the Chat
// app is worse than useless. Everything durable is held here in refs; React state
// is only the render mirror.
//
// 🔴 THE XTERM IS OWNED HERE TOO, one per agent, and is NEVER recreated for a
// view. Each agent's xterm opens into an off-screen holder attached to
// document.body (position:fixed, off to the left, with a REAL size — xterm must
// be able to measure, so `display:none` does not work), and PTY output writes
// into it whether or not anything is on screen. A view calls `attach(id, host)`
// to RE-PARENT the mount element in, and the returned detach parks it back.
// This is the same design as useCodeSession's single terminal, for the same
// reason recorded in AGENTS.md: raw PTY bytes are NOT replayable state — replaying
// them into a fresh xterm per mount reproduces every historical prompt redraw and
// resize reflow verbatim and renders as stacked, wrongly-wrapped garbage. The
// live xterm instance IS the terminal state.

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { SPAWN_COLS, SPAWN_ROWS } from '../lib/launchSpawnSize';
import type { Terminal as XtermTerminal } from '@xterm/xterm';
import type { FitAddon as XtermFitAddon } from '@xterm/addon-fit';
import '@xterm/xterm/css/xterm.css';
import {
    gitDeleteBranch,
    gitListBranches,
    gitMergeBranch,
    gitWorktreeAdd,
    gitWorktreeCommit,
    gitWorktreeRemove,
    hasDesktopBridge,
} from '../lib/desktop';
import { spawnTerminalSession, type AppTerminalSession } from '../lib/terminalApi';
import { shouldAutoMerge } from '../lib/launchAutoMerge';
// Per-terminal font-size constants + the direct-aware header-label composition
// (pure, shared with launchCardHeader.test.ts). The DEFAULT is aliased here only
// because the spawn body reads it through that name.
import { LAUNCH_TERM_FONT_BOUNDS, LAUNCH_TERM_FONT_DEFAULT as LAUNCH_TERM_FONT_DEFAULT_EXPORT } from './turn/launchCardHeaderFont';
import { detectPrompt, screenShowsApprovalRequest } from '../lib/terminalPromptDetect';
import {
    buildLaunchCommand,
    formatLaunchCommand,
    launchAgentPermission,
    launchBranchName,
    launchBranchScope,
    launchWorktreeFolder,
    type LaunchPermissionMode,
} from '../lib/launchCommand';
import {
    deriveTerminalStatus,
    detectAgentError,
    detectContextOverflow,
    ERROR_LOOP_THRESHOLD,
    errorStillOnScreen,
    isStalled,
    nextErrorCount,
    MIN_WORK_BYTES,
    STALL_NUDGE_INTERVAL_MS,
    noteScreenFrame,
    quietSince,
    tailLooksLikePrompt,
} from '../lib/launchStatus';
import { ABORTED, canVerifySubmit, raceAbort, raceTimeout, screenShowsTask, TIMED_OUT } from '../lib/launchSubmit';
import {
    advancePaintWatch,
    freshPaintWatch,
    rebuildWouldBlank,
    type PaintRepairStep,
    type PaintWatchState,
} from '../lib/terminalPaint';
import {
    makeFrameLiveness,
    readBufferRows,
    readPaintSample,
    ungateRenderer,
    type FrameLiveness,
} from '../lib/terminalPaintDom';
import {
    advanceWriteAckWatch,
    freshWriteAckWatch,
    type WriteAckWatchState,
} from '../lib/terminalWriteAck';
import { reportWebviewError } from '../lib/errorCapture';
import { reportSleepActivity } from '../lib/sleepBlocker';
import { terminalReportStats } from '../lib/pty';
import { claudeTrustSet } from '../lib/claudeTrust';
import { trustAnswerGateOpen, trustVerdict, freshTrustAnswerGate, looksLikeTrustGateText, type TrustAnswerGate } from '../lib/launchTrust';
import {
    isTerminalAgentSettled,
    launchCliFlavor,
    launchCliInfo,
    TERMINAL_STATUS_BLURB,
    type LaunchCliOption,
    type TerminalAgentRef,
    type TerminalAgentStatus,
} from '../lib/launchTools';
import { validateLaunchModelPin } from '../lib/launchCatalog';
import { TERMINAL_DARK_THEME, TERMINAL_LIGHT_THEME } from './useCodeSession';

// The app identity every Launch PTY is spawned under. `builtIn: true` skips the
// .aip approval prompt — Launch is a built-in surface, and the user already
// approved the action by asking the Launch agent to spawn an agent.
const LAUNCH_APP_ID = 'com.chatoss.launch';
const LAUNCH_APP_NAME = 'Launch';

// ── Per-terminal font size (the card header's A−/A+ buttons) ────────────────
// The constants + the header-label composition live in
// ./turn/launchCardHeaderFont.ts (pure, loadable under bare `npx tsx`); this
// module owns applying them. xterm 6 (@xterm/xterm ^6.0.0) supports setting
// `term.options.fontSize` at runtime (the options setter re-renders + re-measures
// the glyph atlas); the remaining requirement is a RE-FIT, because the cell
// geometry the FitAddon derived from the old font size is stale the moment the
// size changes — see setFontSize below.
/** Persisted so a user's sizes survive quitting and reopening ChatOSS (the
 *  Launch layout choice in LaunchPanel uses the same pattern). Keyed per agent
 *  so each terminal keeps its OWN size. */
const LAUNCH_TERM_FONT_KEY = 'chatoss.code.launchTermFontSize.v1';

const loadLaunchTermFontSizes = (): Record<string, number> => {
    try {
        const raw = localStorage.getItem(LAUNCH_TERM_FONT_KEY);
        if (!raw) return {};
        const parsed: unknown = JSON.parse(raw);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
        const sizes: Record<string, number> = {};
        for (const [id, value] of Object.entries(parsed as Record<string, unknown>)) {
            const px = Number(value);
            if (Number.isFinite(px) && px >= LAUNCH_TERM_FONT_BOUNDS.min && px <= LAUNCH_TERM_FONT_BOUNDS.max) sizes[id] = px;
        }
        return sizes;
    } catch {
        return {};
    }
};

const saveLaunchTermFontSizes = (sizes: Record<string, number>): void => {
    try {
        localStorage.setItem(LAUNCH_TERM_FONT_KEY, JSON.stringify(sizes));
    } catch {
        // non-essential UI state — same treatment as the layout choice
    }
};

/** How long to wait for a freshly-spawned CLI to finish booting before pasting
 *  the task into it. A paste into a CLI that is still animating its splash lands
 *  nowhere (verified against Codex — see AGENTS.md's live-CLI test notes), so the
 *  spawn waits for the child to go QUIET rather than sleeping a fixed amount. */
const BOOT_TIMEOUT_MS = 45_000;
/** Poll interval while waiting for boot / for a status change. */
const POLL_MS = 400;
/** Debounce for the settle-time screen read (see scheduleScreenRead). */
const SCREEN_READ_DEBOUNCE_MS = 1_200;
/** How long after an APP-initiated resize the CLI's reflow redraw is still
 *  arriving, and so must not be mistaken for the agent working. Comfortably
 *  past the debounced screen read (1.2s) that follows it — see appResizeAt. */
const RESIZE_REDRAW_MS = 3_000;
/**
 * How many stall nudges an agent gets before the app stops poking it and simply
 * reports that it is making no progress.
 *
 * 🔴 The nudge is not free: it pastes a question into the CLI, which costs a
 * whole model turn on the user's own quota, and against a genuinely wedged
 * session it buys nothing but another silent turn. Two tries at
 * STALL_NUDGE_INTERVAL_MS apart (~20 minutes of no visible screen change) is
 * generous for a model that is thinking and conclusive for one that is stuck.
 */
const STALL_NUDGE_LIMIT = 2;
/**
 * How long a finished wait will hold for the engine's auto-merge to land before
 * reporting the agent anyway. Committing + merging one worktree is a few git
 * invocations; 30s covers a slow disk and a queue of siblings merging ahead of
 * it, and is short enough that a wedged git cannot pass for a hung agent.
 */
const AUTO_MERGE_GRACE_MS = 30_000;

/**
 * 🔴 Appended to every task an agent is handed — the OUTPUT CONTRACT.
 *
 * A terminal agent's report exists in exactly one place by default: its
 * scrollback, which dies with the session. When the owner had to stop the
 * 2026-09-03 batch, five agents' findings evaporated and had to be mined out of
 * `~/.claude/projects/**.jsonl` by hand; three of them had never written a
 * report at all. Git is the only durable channel out of a worktree, so the
 * contract is a COMMIT: the engine merges the branch automatically, so a
 * committed summary lands in the parent branch's history and survives anything
 * that happens to the terminal.
 *
 * Deliberately NOT a file under .chatoss/reports — `.chatoss/` is gitignored
 * (.gitignore:28), so a report written there would be dropped by the very merge
 * that is supposed to carry it home.
 *
 * Kept to a few lines: this is prepaid on every single spawn, and a long preamble
 * competes with the orchestrator's own instructions for the agent's attention.
 */
const LAUNCH_TASK_FOOTER = `

---
How this session works (from ChatOSS, not from your task author):
- You are in your own git worktree on your own branch, in AUTO MODE. Nobody is watching, so decide and act; do not ask for permission.
- FINISH BY COMMITTING. Your branch is merged into the parent branch automatically when you finish, and your commit message is the only report that outlives this terminal — so make it a real summary of what you changed or found, not "wip". If you changed no files (an investigation), commit your findings anyway with \`git commit --allow-empty\` and put them in the message.
- Do not run \`git push\`, and do not merge anything yourself.`;
/**
 * 🔴 BOOTED MEANS "THE CLI HAS TAKEN THE TTY", AND THE PROOF IS BRACKETED PASTE.
 *
 * This is the single most expensive thing to get wrong in this file, and it was
 * wrong twice. A PTY starts in the kernel's COOKED line discipline: bytes
 * written to it are echoed and buffered by the tty driver, and a `\r` submits the
 * line to whoever reads next. A TUI only stops that by switching the terminal to
 * raw mode — until it does, a pasted task does not reach the CLI AT ALL. It is
 * echoed once as plain text and swallowed. Verified directly: pasting at t=1.0s
 * left OpenCode sitting at an EMPTY input box with its placeholder still showing,
 * having received nothing, while the app reported the agent green and "done".
 *
 * DECSET ?2004 (bracketed paste) is exactly the signal for "raw mode, input
 * handler installed": every CLI here enables it as part of taking over the
 * terminal, the host already sniffs it on the output stream (pty.rs ModeSniffer),
 * and `paste()` REPORTS whether it was able to bracket — so the same fact both
 * gates the send and confirms it afterwards. Measured, `chatoss launch <cli>`:
 *
 *   CLI          ?2004h at   output stops at   tailAtPrompt
 *   opencode        1.1s          3.0s            false
 *   claude          1.0s         11.1s            false
 *   codex           0.3s     (trust dialog)       false
 *
 * 🔴 The mode flip alone is TOO EARLY — all three enable it seconds before they
 * finish drawing, and OpenCode has a ~1.7s gap in the MIDDLE of its first paint
 * that a short settle fires inside. So booted = the mode is on AND the output has
 * settled, and the send is verified afterwards regardless (see verifySubmit): a
 * lost task is silent, so nothing here is trusted without a check.
 */
const BOOT_SETTLE_MS = 2_500;
/**
 * Last-resort boot trigger for a CLI that never enables bracketed paste. Real
 * output must have arrived first — `producedOutput` — so this cannot fire during
 * the dead air before a process has said anything. Deliberately generous:
 * waiting too long only delays a spawn, while firing early loses the task.
 */
const BOOT_QUIET_FALLBACK_MS = 12_000;
/** How long to wait for the submitted task to appear on the CLI's own screen
 *  before concluding the send was swallowed. Covers a slow first repaint. */
const SUBMIT_VERIFY_MS = 6_000;
/** How many times to re-send a task that never showed up on screen. Two: one
 *  retry covers a send that raced the CLI's last paint, and a third would just
 *  be a third chance to type into a CLI that is clearly not listening. */
const SUBMIT_RETRIES = 2;
/** If the process dies this fast, it never really started — almost always a
 *  missing `chatoss` command or a missing CLI binary. */
const INSTANT_DEATH_MS = 4_000;
/**
 * 🔴 BOUND ON EVERY PTY-AFFECTING AWAIT. A Tauri command that never resolves
 * must never be able to hang the turn: the paste that wedged (see raceTimeout's
 * note) sat unresolved for 20 minutes with no deadline and no abort race, and
 * the only recovery was quitting the app. These are deliberately generous —
 * a healthy paste of a few KB completes in milliseconds; 10s covers a slow
 * read-boundary settle (600ms cap) plus a full tty buffer draining, and a
 * healthy getScreen/modes answers in single-digit milliseconds.
 */
const INPUT_WRITE_TIMEOUT_MS = 10_000;
/** getScreen()/modes() — host-side reads that must be near-instant. */
const PTY_READ_TIMEOUT_MS = 5_000;
/** terminal_kill takes a registry lock and signals; it must not need 3s, but a
 *  wedged lock must not turn a teardown (and therefore a spawn-failure path)
 *  into another forever-await. */
const KILL_TIMEOUT_MS = 3_000;
/** The spawn command itself (approval gate + PTY creation). */
const SPAWN_TIMEOUT_MS = 30_000;
/** Seeding Claude Code's folder-trust entry (a read-modify-write of
 *  ~/.claude.json) BEFORE the PTY starts — see lib/claudeTrust.ts. Local file
 *  I/O: generous at 4s, and a timeout is swallowed (the screen-level answer is
 *  still the fallback). */
const CLAUDE_TRUST_SEED_TIMEOUT_MS = 4_000;
/** How long an EMPTY dead card stays on the board before it is reaped. Long
 *  enough that the user sees the agent appear and fail (a card that vanishes
 *  instantly reads as "nothing happened"), short enough that a batch with a bad
 *  CLI doesn't leave a wall of blank terminals. */
const EMPTY_CARD_GRACE_MS = 20_000;

// The spawn grid (SPAWN_COLS × SPAWN_ROWS) lives in lib/launchSpawnSize.ts so
// the packaged-app self-test spawns at the same size this pipeline does. The UI
// resizes the PTY to the real card as soon as a view attaches; the spawn size
// only has to be sane enough for the CLI's first frame.

/**
 * How often an ATTACHED card checks that it is actually showing what its
 * terminal holds — see lib/terminalPaint.ts for why a card can stop painting
 * while its buffer keeps filling, and why OpenCode is the only CLI it ever
 * happened to.
 *
 * One second: two ticks (the streak bar) is a two-second worst case before a
 * frozen card repairs itself, which reads as a blink rather than a bug, and the
 * check is two DOM reads over one card's rows.
 */
const PAINT_WATCH_MS = 1_000;

/**
 * How often the ticker reports the webview's render telemetry up to Rust
 * (terminal_report_stats → terminal_session_stats). Two seconds: the numbers
 * are diagnostics, not a hot path, and the report is one cheap DOM read.
 */
const STATS_REPORT_MS = 2_000;

// ── Types ────────────────────────────────────────────────────────────────────

/** Settings the Launch runtime reads — see launchPolicy. */
export interface LaunchTerminalOptions {
    /** Settings → Launch → "Always trust the agent's worktree". */
    alwaysTrustWorkspace?: boolean;
    /** Settings → Launch → "Auto-approve everything terminal agents ask".
     *  OFF by default: agents run in auto mode (they approve their own file
     *  edits) and still ASK before running commands, and a request that reaches
     *  the app is escalated to the user through the orchestrator. ON puts them
     *  on the CLI's full bypass — see LAUNCH_AGENT_PERMISSION. */
    autoApproveAll?: boolean;
    /** The ids of every model the `chatoss launch` server can serve (the same
     *  catalog exported to launch-models.json). A wrapped spawn's model pin is
     *  validated against this BEFORE the worktree exists, so a pin outside the
     *  catalog fails the spawn with a readable error instead of booting a CLI
     *  that 404s locally in a loop. Empty = unknown (sources not loaded yet),
     *  and validation is skipped. */
    catalogModelIds?: readonly string[];
}

export interface LaunchSpawnSpec {
    /** The Launch conversation this agent belongs to. */
    conversationId: string;
    /** Short kebab-case name → the worktree branch + the card label. */
    name: string;
    /** The full task brief pasted into the CLI. */
    prompt: string;
    cli: LaunchCliOption;
    /** Fully-resolved ChatOSS model id, or null to let the CLI pick. Resolution
     *  (settings → complexity map → the chat's own model) belongs to the caller. */
    model: string | null;
    /** 🔴 Card 11: THIS agent's own reasoning effort ('low'|'medium'|'high'|
     *  'max', or null = the launch server falls back to the model→effort map).
     *  Carried per-launch as `chatoss launch --effort` so two agents on the same
     *  model can think at different depths. Resolution (the tier the model came
     *  from) belongs to the caller, same as `model`. */
    effort?: string | null;
    /** The MAIN project checkout — worktrees are created relative to this. */
    projectRoot: string;
    /** false = run in the main checkout instead of a worktree. */
    worktree: boolean;
    /** Explicit working directory when worktree is false. */
    cwd?: string | null;
    permission?: LaunchPermissionMode;
    /** 🔴 The TURN's abort signal (Stop). A spawn is the longest thing a Launch
     *  turn does — a git worktree checkout of a large repo plus a CLI boot, per
     *  agent, sequentially — so without this, Stop appeared to do nothing for
     *  minutes while the batch ground on. Checked before the worktree, before the
     *  PTY, and throughout the boot wait. */
    signal?: AbortSignal;
}

export interface LaunchSpawnResult {
    ok: boolean;
    agent?: TerminalAgentRef;
    /** Model-facing explanation when ok is false. */
    error?: string;
}

export interface LaunchTerminals {
    /** Render mirror: agents by Launch conversation id, oldest first. */
    agentsByConversation: Record<string, TerminalAgentRef[]>;
    /** 🔴 Per-terminal xterm font size in px (Task: the A−/A+ controls on the
     *  card header). Kept as React state so a change re-renders the owning card
     *  immediately — the ref objects are mutated in place, so a key on the ref
     *  alone could not repaint the button bounds. Read with the per-agent
     *  default: `launch.fontSizes[agent.id] ?? LAUNCH_TERM_FONT_DEFAULT`. */
    fontSizes: Record<string, number>;
    /** Live read — safe inside the turn loop, which is built once per engine and
     *  must never read a captured value (the mount-time-staleness invariant). */
    agentsFor: (conversationId: string) => TerminalAgentRef[];
    agent: (agentId: string) => TerminalAgentRef | undefined;
    /** Resolve a possibly-omitted id to the most recently spawned live agent. */
    resolveAgentId: (conversationId: string, agentId?: string | null) => string | null;
    spawn: (spec: LaunchSpawnSpec) => Promise<LaunchSpawnResult>;
    send: (agentId: string, input: { text?: string; key?: string }) => Promise<{ ok: boolean; error?: string }>;
    read: (agentId: string, opts?: { maxChars?: number; full?: boolean }) => Promise<string>;
    waitFor: (
        agentId: string,
        opts?: { timeoutMs?: number; waitFor?: 'idle' | 'exit'; signal?: AbortSignal },
    ) => Promise<{
        status: TerminalAgentStatus;
        timedOut: boolean;
        /** 🔴 OTHER agents of the same conversation that are blocked on a question.
         *  A wait returns early when any exist — see the note on waitFor's body. */
        blockedSiblings: TerminalAgentRef[];
    }>;
    answerPrompt: (agentId: string, optionIndex: number) => Promise<{ ok: boolean; label?: string; error?: string }>;
    close: (agentId: string, reason?: string) => Promise<{ ok: boolean; error?: string }>;
    merge: (
        agentId: string,
        opts?: { keepWorktree?: boolean },
    ) => Promise<{ ok: boolean; error?: string; conflicts?: string[]; committed?: boolean }>;
    /** The live "every terminal, at a glance" block folded into the orchestrator's
     *  system prompt each turn. */
    snapshot: (conversationId: string) => string;
    /** Agents that are neither settled nor merged — the "should I keep waiting?"
     *  answer for the turn loop. */
    pending: (conversationId: string) => TerminalAgentRef[];
    /**
     * Kill and forget every agent of one conversation. Called when the
     * conversation itself is gone — a deleted Launch chat otherwise leaves its
     * CLIs running forever with no UI that can reach them and no way to stop
     * them short of quitting the app. Their worktree BRANCHES are left alone on
     * purpose: the chat is gone, but the work the agents committed is not, and
     * the Worktrees page is where a user prunes it.
     */
    disposeConversation: (conversationId: string) => void;
    /**
     * UI: remove the card of an agent that has already EXITED. Refused (returns
     * false) for a live agent — this can never kill anything, which is what makes
     * it safe to sit in the card header where a dismiss control belongs (the
     * destructive close ✕ was removed from there for exactly that reason). Its
     * worktree FOLDER is retired with the card (whatever is in it is committed
     * first); the branch is kept whenever it may hold unmerged work.
     */
    dismiss: (agentId: string) => boolean;
    /** UI: re-parent an agent's live xterm into `host`; the returned function
     *  parks it back off-screen. Never disposes. */
    attach: (agentId: string, host: HTMLElement) => () => void;
    /** UI: re-fit an attached xterm to its host and resize the PTY to match. */
    fit: (agentId: string) => void;
    /**
     * UI: set ONE terminal's xterm font size in px (the card's A−/A+ buttons).
     * Applies immediately to the live xterm and re-fits + resizes the PTY to
     * match the new cell size (a fontSize change without a re-fit leaves the
     * grid measured at the old cell box — xterm needs the refit to re-derive
     * cols/rows). Clamped to LAUNCH_TERM_FONT_MIN…MAX by the CALLER's buttons;
     * this applies whatever it is given, so a stored value outlives a clamp
     * constant change without being silently rewritten.
     */
    setFontSize: (agentId: string, px: number) => void;
    focus: (agentId: string) => void;
    /** Bumped whenever any agent's status/summary changes, so a consumer that
     *  reads through `agentsFor` can depend on something. */
    revision: number;
}

// ── Per-agent runtime (refs only — never React state) ────────────────────────

interface TerminalDom {
    holder: HTMLDivElement;
    mount: HTMLDivElement;
    term: XtermTerminal;
    fit: XtermFitAddon;
}

interface AgentRuntime {
    ref: TerminalAgentRef;
    conversationId: string;
    session: AppTerminalSession;
    dom: TerminalDom | null;
    /** The command line that started it, for the card subtitle. */
    commandLine: string;
    projectRoot: string;
    worktreePath: string | null;
    /** Bookkeeping the status machine reads. */
    lastOutputAt: number;
    taskSubmittedAt: number | null;
    bytesSinceTask: number;
    /** Every byte this agent ever printed. `bytesSinceTask` resets on each send,
     *  so it cannot answer "did this card ever show anything worth keeping?" —
     *  the empty-card reaper's question. */
    bytesTotal: number;
    ptyIdle: boolean;
    /** The screen-text idle fallback, recomputed when output settles rather than
     *  per chunk: reading the rendered screen is an async round-trip through the
     *  headless xterm, and the status ticker must stay synchronous. */
    tailAtPromptCached: boolean;
    /**
     * 🔴 When the RENDERED SCREEN last actually changed, and a signature of it.
     *
     * Distinct from `lastOutputAt` (when bytes last arrived) and that distinction
     * is the whole point: a TUI repaints on a timer, so bytes never stop. OpenCode
     * redraws its footer roughly every 10s, which kept a FINISHED agent inside
     * TURN_IDLE_MS forever — `wait_for_terminal_agent` said idle while
     * `merge_terminal_agent` refused with "still working", and in the owner's
     * 2026-09-03 run an OpenCode agent that finished at the 6-minute mark then sat
     * unmerged for 31.6 of its 39 minutes. Identical repaints do not move this
     * clock; a spinner (whose text changes) still does, so a working agent is
     * still working.
     */
    lastScreenChangeAt: number;
    lastScreenSig: string;
    /**
     * 🔴 When the screen was last actually READ. The read is debounced
     * (SCREEN_READ_DEBOUNCE_MS after output settles), so a continuously-producing
     * agent may not have been read for a while — and in that window
     * `lastScreenChangeAt` is STALE, not evidence of quiet. Trusting it there
     * would read a busy agent as finished, the worst failure this file has.
     * The test is exact and needs no tolerance constant: our screen knowledge is
     * current iff we read it AFTER the last chunk arrived.
     */
    lastScreenReadAt: number;
    /**
     * An approval/permission dialog is on screen that `detectPrompt` could not
     * parse into a picker. Treated exactly like a parsed question: blocked, never
     * `idle`. Two agents in the owner's run sat frozen on an unparsed `rg`
     * approval for 46+ minutes while the app reported them as turn-complete.
     */
    approvalOnScreen: boolean;
    degenerate: boolean;
    lastErrorText: string;
    errorCount: number;
    /** When the error-loop counter last COUNTED a sighting — see nextErrorCount
     *  (a repaint of the same line moments later is not a repeat). */
    lastErrorAt: number;
    /**
     * The app owns a modal over this session (the boot/trust handshake).
     *
     * 🔴 NOT A LATCH — it must be CLEARED the moment the agent is unblocked, and
     * it used not to be. A spawn whose CLI booted into a dialog is kept alive
     * with this set true and handed to the orchestrator to answer; once the
     * orchestrator answered it, nothing ever set it back to false. That is fatal
     * downstream, because deriveTerminalStatus reads it TWICE: it disables the
     * `ptyIdle` signal (`parked = tailAtPrompt || (ptyIdle && !blockedOnDialog)`)
     * AND it disables the silence fallback (`!blockedOnDialog && quietFor >=
     * IDLE_WITHOUT_SIGNAL_MS`). With the prompt heuristic also failing on Claude
     * Code's footer, that left `idle` UNREACHABLE — agents that had finished
     * minutes earlier stayed blue and "WORKING", the orchestrator was told they
     * were still working, and the stall nudge typed "are you still working?" at
     * agents that had already answered. readScreenState clears it as soon as the
     * screen no longer shows a dialog.
     */
    blockedOnDialog: boolean;
    lastNudgeAt: number;
    /** The recent rendered frames, for the oscillation check in readScreenState
     *  — a parked CLI cycles between two of them, a working one never does. */
    recentScreenSigs: string[];
    /**
     * When the APP last resized this terminal's grid (a view switch, a card
     * drag, the window resizing) — 0 = never.
     *
     * 🔴 A reflow is OUR output, not the agent's. Resizing the PTY makes the CLI
     * redraw its whole frame at the new width, which arrives as bytes AND as
     * changed screen text — indistinguishable, to the status machine, from the
     * agent doing work. So every switch between the column and square views
     * dragged finished agents back to WORKING and their cards from green to
     * blue, taking the "Auto-merged…" note with them. readScreenState uses this
     * to tell our own redraw from real activity.
     */
    appResizeAt: number;
    active: boolean;
    // ── Engine-driven completion (the Orchestrate parity fix) ──────────────
    // (see AUTO_MERGE_NOTE on autoMergeAgent for why this exists)
    // Launch used to merge NOTHING for itself: the orchestrator had to read each
    // agent's screen, judge it, and call merge_terminal_agent. That put a model
    // round-trip between every finished agent and its branch, and in the owner's
    // 2026-09-03 run 46% of the orchestrator's 112 tool calls were that kind of
    // supervision. Orchestrate solved this years earlier — the engine merges a
    // finished sub-agent's worktree and the orchestrator only reviews the result.
    // These three fields are that machinery.
    /** An auto-merge is in flight — the ticker must not start a second one.
     *  One attempt per transition INTO idle: a repeat idle can only follow the
     *  agent going back to work, which is exactly when a new merge is wanted. */
    autoMergeRunning: boolean;
    /** False once this agent has been auto-merged with nothing sent to it since.
     *  Re-armed by a SEND — see AutoMergeInput.armed for the repeat-merge loop
     *  this closes. */
    autoMergeArmed: boolean;
    /** How many times we have tried to recover this session from a context
     *  overflow (esc + /compact). Bounded: a second failure is the CLI's answer. */
    compactAttempts: number;
    /** Consecutive stall nudges with no rendered-screen change since. Past the
     *  limit the agent is surfaced as making no progress instead of poked again. */
    stallNudges: number;
    /**
     * 🔴 "Something on the ref changed that the STATUS alone does not show." The
     * ticker publishes only when an agent's derived status differs from the one
     * on its ref — so a listener that writes the settled status onto the ref
     * itself (the exit handler) made the ticker see NO difference, and the card
     * stayed blue "working" on a dead process until some other agent happened to
     * change. Same for a question whose TEXT changes while the status stays
     * needs-input. Setting this makes the next tick publish regardless.
     */
    dirty: boolean;
    /** Session listeners (output / exit / state / degenerate). The xterm has its
     *  own lifecycle — see disposeDom — because a finished agent keeps its screen. */
    disposers: Array<() => void>;
    /** Resolvers waiting on a settle, drained by the ticker. */
    waiters: Array<() => void>;
    // ── Write-ack watchdog bookkeeping (postmortem card 5) ──────────────────
    // The xterm write callback is the ONLY proof that a chunk was processed:
    // the postmortem's ReferenceError escaped xterm's write loop, the callback
    // never fired, and every later byte queued behind it for the life of the
    // terminal. These counters feed advanceWriteAckWatch (lib/terminalWriteAck.ts).
    /** xterm write callbacks issued but not yet fired. */
    pendingWriteAcks: number;
    /** nowMs() of the oldest pending write (null = none pending). */
    oldestPendingWriteAt: number | null;
    /** Chunks received since the oldest pending write was issued. */
    chunksSinceOldestPending: number;
    /** The pure watchdog's state (streak + surfaced-once). */
    writeAckWatch: WriteAckWatchState;
    /** Stand-down: teardown/disposal flips this so the watchdog never judges a
     *  session that is being torn down. */
    writeAckStoodDown: boolean;
    /** Throttle for the webview→Rust stats report (terminal_report_stats). */
    lastStatsReportAt: number;
    /**
     * 🔴 ONE trust answer in flight, never two — see lib/launchTrust.ts's
     * TrustAnswerGate for the live bug this closes. Claude Code's cursor-selected
     * trust dialog WRAPS: two `[down, enter]` plans computed from the same
     * pre-move screen send two Downs (cursor back onto "No, exit"), and the
     * followed Enter quits the CLI with code 1. The boot loop reads the screen
     * every ~400ms plus a debounced read per output burst, so without this gate
     * an un-latched fire-per-read duplicated the plan and killed every spawn.
     */
    trustAnswerGate: TrustAnswerGate;
    /**
     * 🔴 This spawn FAILED at boot and its card is being kept as the record —
     * status, exit code, captured output, and the reason. Exempts it from the
     * empty-dead-card reaper (which exists for cards with NOTHING on them; this
     * one carries the evidence of the failure) until the user dismisses it.
     */
    failedSpawn: boolean;
    // ── Per-terminal font size (the card header's A−/A+ buttons) ────────────
    /** THIS terminal's xterm fontSize in px. Clamped to the LAUNCH_TERM_FONT
     *  bounds at the button; stored per agent so each terminal keeps its own
     *  choice and a rebuilt xterm (repair path) comes back at it. */
    fontSize: number;
}

const nowMs = (): number => Date.now();

/** Strip ANSI so a raw-scrollback excerpt handed to a model is text, not escape
 *  soup. Written with explicit \x1b escapes rather than the literal ESC byte: a
 *  control character in source is invisible in every diff and every editor, so a
 *  regex that silently lost one would look correct forever. Covers CSI
 *  (\x1b[ … ) and the two-byte forms (\x1bM, \x1b7, …).
 *  Only used on RAW scrollback — a screen read comes back already rendered. */
// eslint-disable-next-line no-control-regex
const ANSI_CSI = /\x1b\[[0-?]*[ -/]*[@-~]/g;
// eslint-disable-next-line no-control-regex
const ANSI_SHORT = /\x1b[@-Z\\-_]/g;
const stripAnsi = (text: string): string => text.replace(ANSI_CSI, '').replace(ANSI_SHORT, '');

/**
 * The user's Settings → Launch preferences, as the module-level runtime sees
 * them. Read LIVE rather than captured per agent: the moment a user flips
 * "always trust" on because an agent is sitting on the gate, the next screen
 * read should act on it — capturing at spawn would make them restart the agent
 * to apply a setting whose whole purpose is to unblock it.
 *
 * A plain object rather than a ref because `readScreenState` is module-level
 * (see scheduleScreenRead) and must not need a React handle to answer a dialog.
 */
const launchPolicy = {
    /** Auto-answer the folder-trust gate every fresh worktree triggers. Default
     *  ON — see lib/launchTrust.ts for why that is safe here. */
    alwaysTrustWorkspace: true,
    /** Spawn agents on the CLI's full bypass instead of auto mode. Default OFF —
     *  the user asked for "auto", not for --dangerously-skip-permissions. */
    autoApproveAll: false,
    /** The launch catalog's model ids, for fail-fast pin validation at spawn.
     *  Empty = unknown (sources not loaded yet) — validation is skipped. */
    catalogModelIds: [] as readonly string[],
};

export function useLaunchTerminals(options?: LaunchTerminalOptions): LaunchTerminals {
    // Mirror the settings into the module-level policy on every render — see
    // launchPolicy. Assigning during render is safe because it is not React
    // state: nothing re-renders off it, and the only reader is the screen-read
    // timer, which wants the newest value rather than the render's value.
    launchPolicy.alwaysTrustWorkspace = options?.alwaysTrustWorkspace ?? true;
    launchPolicy.autoApproveAll = options?.autoApproveAll === true;
    launchPolicy.catalogModelIds = options?.catalogModelIds ?? [];
    const runtimesRef = useRef<Map<string, AgentRuntime>>(new Map());
    const [agentsByConversation, setAgentsByConversation] = useState<Record<string, TerminalAgentRef[]>>({});
    const [revision, setRevision] = useState(0);
    // Per-terminal font sizes, hydrated from localStorage so the user's sizes
    // survive a restart. Only touched through setFontSize.
    const [fontSizes, setFontSizes] = useState<Record<string, number>>(() => loadLaunchTermFontSizes());
    /** A fresh agent's starting size: the user's stored choice for this agent
     *  id, else the app default. Declared before the spawn body reads it. */
    const sizeFor = useCallback(
        (_conversationId: string, agentId: string): number => fontSizes[agentId] ?? LAUNCH_TERM_FONT_DEFAULT_EXPORT,
        [fontSizes],
    );

    // Publish the ref map into React state. Called after every mutation; cheap
    // (a handful of agents) and keeps the UI a pure function of the registry.
    const publish = useCallback(() => {
        const next: Record<string, TerminalAgentRef[]> = {};
        for (const runtime of runtimesRef.current.values()) {
            (next[runtime.conversationId] ??= []).push({ ...runtime.ref });
        }
        for (const list of Object.values(next)) list.sort((a, b) => a.startedAt - b.startedAt);
        setAgentsByConversation(next);
        setRevision((value) => value + 1);
    }, []);

    // 🔴 The ticker's handle on merge(). The status effect mounts ONCE (deps
    // [publish]) and merge() is declared below it, so a direct call would close
    // over the first render's binding forever — the mount-only-closure bug class
    // this codebase keeps relearning. A ref is read at call time, so the ticker
    // always gets the live callback.
    const mergeRef = useRef<MergeAgentFn | null>(null);

    // ── The status ticker ────────────────────────────────────────────────────
    // Status is partly a function of TIME (quiet-for-N-seconds), so nothing can
    // observe a transition into `idle` from an event alone — there is no event
    // when output STOPS. One shared interval re-derives every agent's status,
    // publishes on a change, and drains the waiters. One timer for all agents,
    // not one per agent: N intervals racing each other is how a registry ends up
    // publishing N times per tick.
    useEffect(() => {
        const timer = setInterval(() => {
            let changed = false;
            const now = nowMs();
            for (const runtime of runtimesRef.current.values()) {
                const next = computeStatus(runtime, now);
                if (next !== runtime.ref.status) {
                    const was = runtime.ref.status;
                    runtime.ref.status = next;
                    if (next === 'exited' && runtime.ref.endedAt === null) runtime.ref.endedAt = now;
                    changed = true;
                    // 🔴 THE COMPLETION HOOK — see AUTO_MERGE_NOTE for why the
                    // engine merges at all, and lib/launchAutoMerge.ts for the
                    // decision itself (pure, and unit-tested, because the real
                    // trigger is a live CLI burning the user's own tokens).
                    if (
                        shouldAutoMerge({
                            status: next,
                            previousStatus: was,
                            branch: runtime.ref.branch,
                            worktreePath: runtime.worktreePath,
                            autoMergeRunning: runtime.autoMergeRunning,
                            taskSubmitted: runtime.taskSubmittedAt !== null,
                            armed: runtime.autoMergeArmed,
                        })
                    ) {
                        autoMergeAgent(runtime, mergeRef.current, publish);
                    }
                    // A screen change means the agent moved: re-arm the stall
                    // counter so an agent that recovered is not reported stuck.
                    if (next === 'working') runtime.stallNudges = 0;
                }
                if (runtime.dirty) {
                    runtime.dirty = false;
                    changed = true;
                }
                // ── Card 5: the write-ack watchdog ─────────────────────────────
                // If an xterm write callback has not fired while chunks are still
                // arriving, the input bridge is wedged (the postmortem's exact
                // failure). Surface it on the card with a reason and record it
                // through the error-capture path — never repair silently, and
                // never judge a backgrounded window (framesAlive proves the
                // webview is actually running).
                // Only LIVE runtimes are watched or reported on: an exited/stood-down
                // card kept for its screen has no bridge left to judge, and the
                // rAF probe + the 2s stats IPC per dead card were pure waste.
                // 🔴 The live-only work is SCOPED to live runtimes — it must not `continue`
                // the loop. It did, and that skipped the waiter drain and the empty-card
                // reaper below for exactly the runtimes they exist for (dead ones): the
                // reaper requires `!runtime.active`, so it could never run at all.
                if (runtime.active) {
                    let ackFrames = writeAckFrames.get(runtime);
                    if (!ackFrames) {
                        ackFrames = makeFrameLiveness();
                        writeAckFrames.set(runtime, ackFrames);
                    }
                    const ackDecision = advanceWriteAckWatch(runtime.writeAckWatch, {
                        chunksSinceOldestPending: runtime.chunksSinceOldestPending,
                        pendingAcks: runtime.pendingWriteAcks,
                        oldestPendingAgeMs:
                            runtime.oldestPendingWriteAt === null ? 0 : now - runtime.oldestPendingWriteAt,
                        framesAlive: ackFrames.alive(),
                        stoodDown: runtime.writeAckStoodDown,
                    });
                    runtime.writeAckWatch = ackDecision.state;
                    if (ackDecision.wedged) {
                        runtime.ref.note = ackDecision.wedged.reason;
                        runtime.ref.summary = ackDecision.wedged.reason;
                        runtime.dirty = true;
                        changed = true;
                        reportWebviewError(ackDecision.wedged.reason, { source: 'write-ack-watchdog' });
                    }
                    // ── Card 5: report render telemetry up to Rust (throttled) ────
                    // Only the webview knows painted rows and pending write-acks;
                    // terminal_session_stats merges this with the host counters.
                    if (now - runtime.lastStatsReportAt >= STATS_REPORT_MS) {
                        runtime.lastStatsReportAt = now;
                        const dom = runtime.dom;
                        let painted = -1;
                        let buffer = -1;
                        if (dom) {
                            try {
                                const sample = readPaintSample(dom.term, dom.mount);
                                if (sample) {
                                    painted = sample.painted.length;
                                    buffer = sample.buffer.length;
                                }
                            } catch {
                                /* best effort — the stats report must never break the ticker */
                            }
                        }
                        void terminalReportStats(runtime.session.id, {
                            paintedRows: painted,
                            bufferRows: buffer,
                            pendingWriteAcks: runtime.pendingWriteAcks,
                        }).catch(() => {
                            /* a report racing the session's exit is dropped by Rust */
                        });
                    }
                    // ── Context-overflow recovery (before the stall nudge) ─────────
                    // 🔴 The one CLI failure that a nudge makes WORSE. Codex overran
                    // its window in the owner's run, and because the proxy dressed the
                    // fatal 400 as a retryable 502 it re-sent a 1,049,269-token prompt
                    // ~71 times in tight bursts (12/min, no backoff — visible in the
                    // Ollama access log). The recovery is the CLI's own compactor, and
                    // it has to be driven in this order: ESC first, because a reconnect
                    // spinner owns the input line and a /compact typed under it is
                    // swallowed. Bounded to one attempt — a second failure is the CLI's
                    // answer, and the orchestrator gets an error-loop status to act on.
                    if (
                        runtime.active &&
                        runtime.compactAttempts === 0 &&
                        detectContextOverflow(runtime.lastErrorText)
                    ) {
                        runtime.compactAttempts += 1;
                        runtime.ref.note =
                            'Ran out of context. Interrupting and compacting it once — if that fails, close it and spawn a fresh agent on the same task.';
                        runtime.dirty = true;
                        changed = true;
                        void raceTimeout(runtime.session.key('escape'), INPUT_WRITE_TIMEOUT_MS)
                            .then(() => raceTimeout(runtime.session.paste('/compact'), INPUT_WRITE_TIMEOUT_MS))
                            .then((pasted) =>
                                pasted === TIMED_OUT ? undefined : raceTimeout(runtime.session.key('enter'), INPUT_WRITE_TIMEOUT_MS),
                            )
                            .catch(() => {
                                /* a dead session cannot be compacted — the exit handler owns that */
                            });
                    }
                    // Nudge a session that has gone silent without parking at a prompt.
                    // Rate-limited per session so a genuinely hung agent is poked once
                    // every STALL_NUDGE_INTERVAL_MS, not once per tick.
                    //
                    // 🔴 Judged on the RENDERED SCREEN, not on byte arrival, for the
                    // same reason the status is: a TUI repainting its footer looks busy
                    // forever, so a truly wedged agent was never nudged at all. And the
                    // nudge STOPS after STALL_NUDGE_LIMIT tries with nothing moving —
                    // pasting "are you still working?" into a wedged CLI costs a model
                    // turn and buys nothing. Past the limit the agent is SURFACED as
                    // making no progress and left alone, which is the honest report.
                    // 🔴 Only an agent that was GIVEN a task can be stalled on it. A CLI
                    // kept alive at boot because it is parked on a dialog or a model
                    // picker has no task yet (it reads `starting` for as long as it
                    // waits), and pasting "are you still working?" + Enter into THAT
                    // screen answers the dialog — whose default row is often "No, exit".
                    if (
                        runtime.active &&
                        runtime.taskSubmittedAt !== null &&
                        isStalled(next, now, screenKnowledgeCurrent(runtime) ? runtime.lastScreenChangeAt : runtime.lastOutputAt) &&
                        now - runtime.lastNudgeAt >= STALL_NUDGE_INTERVAL_MS &&
                        runtime.stallNudges < STALL_NUDGE_LIMIT
                    ) {
                        runtime.lastNudgeAt = now;
                        runtime.stallNudges += 1;
                        if (runtime.stallNudges >= STALL_NUDGE_LIMIT) {
                            const minutes = Math.round(STALL_NUDGE_LIMIT * (STALL_NUDGE_INTERVAL_MS / 60_000));
                            runtime.ref.note = `No visible progress for ~${minutes} min across ${STALL_NUDGE_LIMIT} nudges — it may be wedged. Read its terminal, correct it, or close it and respawn.`;
                            runtime.dirty = true;
                            changed = true;
                        }
                        // 🔴 Bounded, and a timeout counts as nudged: in the live
                        // hang this paste never resolved (no trace of any nudge in
                        // the wedged session's PTY stream), and an unbounded
                        // fire-and-forget per tick would pile one parked promise up
                        // every STALL_NUDGE_INTERVAL_MS.
                        void raceTimeout(runtime.session.paste('Are you still working? If you are done, say so.'), INPUT_WRITE_TIMEOUT_MS)
                            .then((pasted) =>
                                pasted === TIMED_OUT ? undefined : raceTimeout(runtime.session.key('enter'), INPUT_WRITE_TIMEOUT_MS),
                            )
                            .catch(() => {
                                /* a dead session cannot be nudged — the exit handler owns that */
                            });
                    }
                }
                if (isTerminalAgentSettled(next) && runtime.waiters.length) {
                    const waiters = runtime.waiters.splice(0);
                    for (const resolve of waiters) resolve();
                }
                // 🔴 Reap EMPTY dead cards. An agent that exited without ever doing
                // any work — a CLI that wasn't on PATH, a launch that died on its
                // first frame — leaves a card with nothing on it, and those pile up
                // at exactly the moment the board is hardest to read. It is scoped
                // hard so it can NEVER eat a real result: the process must be gone,
                // it must have produced less than a task's worth of output, and it
                // must not have merged anything. An agent that died MID-work has
                // real output and is kept — its card is the only record of what
                // happened. The grace period keeps a card visible long enough for
                // the user to see it appear and fail rather than flicker.
                //
                // 🔴 `failedSpawn` is the other side of that line: a spawn that
                // failed at BOOT keeps its card even with little output — the card
                // carries the failure reason and the CLI's captured output (often
                // the dialog it died on), which is exactly what "a CLI that died
                // on its first frame" needs to stop being invisible. It stays
                // until the user dismisses it.
                // `bytesTotal`, not `bytesSinceTask`: the latter resets on every send,
                // so an agent that printed a whole first-round report and then died
                // right after a follow-up would have read as "never did anything".
                if (
                    !runtime.active &&
                    !runtime.failedSpawn &&
                    !runtime.ref.merged &&
                    runtime.bytesTotal < MIN_WORK_BYTES &&
                    runtime.ref.endedAt !== null &&
                    now - runtime.ref.endedAt >= EMPTY_CARD_GRACE_MS
                ) {
                    void teardown(runtime, { kill: false });
                    // The folder goes with the card (retireWorktree keeps the
                    // branch): a leaked folder makes the next same-name spawn fail
                    // with WORKTREE_PATH_EXISTS.
                    void retireWorktree(runtime);
                    disposeDom(runtime);
                    runtimesRef.current.delete(runtime.ref.id);
                    changed = true;
                }
            }
            if (changed) publish();
        }, POLL_MS);
        return () => clearInterval(timer);
    }, [publish]);

    // 🔴 Kill every live PTY when the hook itself goes away (a real app teardown,
    // not a section switch — this hook lives at the app root). Without it a
    // reloaded dev session leaves orphaned CLIs holding the worktrees open.
    useEffect(
        () => () => {
            for (const runtime of runtimesRef.current.values()) {
                for (const dispose of runtime.disposers) dispose();
                disposeDom(runtime);
                void runtime.session.kill('app teardown').catch(() => {});
            }
            runtimesRef.current.clear();
        },
        [],
    );

    // ── Reads ────────────────────────────────────────────────────────────────

    const agentsFor = useCallback((conversationId: string): TerminalAgentRef[] => {
        const list: TerminalAgentRef[] = [];
        for (const runtime of runtimesRef.current.values()) {
            if (runtime.conversationId === conversationId) list.push(runtime.ref);
        }
        return list.sort((a, b) => a.startedAt - b.startedAt);
    }, []);

    const agent = useCallback((agentId: string) => runtimesRef.current.get(agentId)?.ref, []);

    const resolveAgentId = useCallback(
        (conversationId: string, agentId?: string | null): string | null => {
            const explicit = String(agentId ?? '').trim();
            if (explicit) return runtimesRef.current.has(explicit) ? explicit : null;
            // Default to the most recently STARTED still-live agent; fall back to
            // the most recent of any state so "read the last one" still works after
            // everything has finished.
            const list = agentsFor(conversationId);
            const live = list.filter((a) => a.status !== 'exited');
            const pool = live.length ? live : list;
            return pool.length ? pool[pool.length - 1].id : null;
        },
        [agentsFor],
    );

    const pending = useCallback(
        (conversationId: string): TerminalAgentRef[] =>
            agentsFor(conversationId).filter((a) => !isTerminalAgentSettled(a.status)),
        [agentsFor],
    );

    // ── Spawn ────────────────────────────────────────────────────────────────

    const spawn = useCallback(
        async (spec: LaunchSpawnSpec): Promise<LaunchSpawnResult> => {
            if (!hasDesktopBridge()) {
                return { ok: false, error: 'Terminal agents need the desktop app — they are not available in the browser preview.' };
            }
            const name = String(spec.name ?? '').trim();
            if (!name) return { ok: false, error: 'Every terminal agent needs a name.' };
            if (spec.signal?.aborted) return { ok: false, error: 'Cancelled before this agent was started.' };
            if (agentsFor(spec.conversationId).some((a) => a.name === name && a.status !== 'exited')) {
                return { ok: false, error: `A live terminal agent named "${name}" already exists. Pick another name, or send to that one.` };
            }

            // 0) Fail-fast model-pin validation, BEFORE the worktree exists. A
            //    wrapped spawn's pin is served by the local launch server, which
            //    only knows the models in its catalog — a pin outside it 404s
            //    locally after the CLI has already booted, and the CLI dresses
            //    the 404 up as "the model may not exist or you may not have
            //    access" (the 2026-09-06 Opus-5 session looped on exactly that).
            //    Refusing here costs nothing and names the models that WOULD
            //    work. Direct flavors carry no model and skip this.
            if (!launchCliFlavor(spec.cli).direct && spec.model) {
                const pinError = validateLaunchModelPin(spec.model, launchPolicy.catalogModelIds);
                if (pinError) return { ok: false, error: pinError };
            }

            // 1) The worktree. Isolation is the whole reason two agents can run at
            //    once, so a worktree failure is a SPAWN failure — never a silent
            //    downgrade to "they all share the main checkout", which is the
            //    clobber-each-other bug the isolation exists to prevent.
            const index = agentsFor(spec.conversationId).length;
            const branch = spec.worktree ? launchBranchName(name, index, launchBranchScope(spec.conversationId)) : null;
            let cwd = spec.cwd?.trim() || spec.projectRoot;
            let baseBranch: string | null = null;
            let worktreePath: string | null = null;
            // 🔴 The branch a FAILED spawn may delete: only one THIS spawn created.
            // Spawns reuse an existing branch deliberately (close + respawn on the
            // same task continues from what the first agent committed), and every
            // rollback below used to `git branch -D` whatever branch it was handed
            // — so a respawn that failed to boot, or that the user stopped,
            // destroyed the earlier agent's commits. Unknown (null until the branch
            // list answers, or if it cannot) means "do not delete".
            let createdBranch: string | null = null;
            if (branch) {
                try {
                    const branches = await gitListBranches(spec.projectRoot).catch(() => null);
                    baseBranch = branches?.current ?? null;
                    if (branches && !branches.branches.includes(branch)) createdBranch = branch;
                    // 🔴 RACED AGAINST STOP, not awaited. `git_worktree_add` is a
                    // blocking Rust command with no cancellation, and a checkout
                    // of a large repo takes tens of seconds — times five agents,
                    // sequentially. Awaiting it made Stop look dead for MINUTES:
                    // the signal was checked before and after the call but never
                    // DURING it, which is the whole duration. Racing means Stop
                    // returns at once and the checkout finishes into a rollback
                    // nobody is waiting for.
                    const adding = gitWorktreeAdd({
                        branch,
                        startPoint: baseBranch ?? undefined,
                        // 🔴 reuseBranch:true, and it is load-bearing rather than
                        // lax. Closing an agent deliberately does NOT delete its
                        // branch (its work is committed there), and the prompts
                        // explicitly tell the orchestrator to close a degenerate
                        // agent and start a fresh one ON THE SAME TASK — which
                        // reuses the same `name`, hence the same branch. Without
                        // this the respawn failed with an opaque BRANCH_EXISTS.
                        // Reuse is also the RIGHT semantics: the new CLI checks out
                        // the branch the old one committed to, so it continues from
                        // that work instead of starting over. When the branch does
                        // not exist git_worktree_add creates it from startPoint, so
                        // this flag costs nothing on a first spawn.
                        reuseBranch: true,
                        folder: launchWorktreeFolder(branch),
                        root: spec.projectRoot,
                    });
                    const info = await raceAbort(adding, spec.signal);
                    if (info === ABORTED) {
                        // Don't wait for the checkout — clean up behind it once it
                        // lands, and return NOW so Stop feels instant.
                        void adding
                            .then((made) => rollbackWorktree(spec.projectRoot, made.path, createdBranch))
                            .catch(() => rollbackWorktree(spec.projectRoot, null, createdBranch));
                        return { ok: false, error: 'Cancelled while creating this agent\'s worktree.' };
                    }
                    worktreePath = info.path;
                    cwd = info.path;
                } catch (error) {
                    return { ok: false, error: `Could not create a worktree for "${name}": ${describeError(error)}` };
                }
            }

            if (spec.signal?.aborted) {
                await rollbackWorktree(spec.projectRoot, worktreePath, createdBranch);
                return { ok: false, error: 'Cancelled while creating this agent\'s worktree.' };
            }

            // 1a) CLAUDE'S OWN FOLDER-TRUST ENTRY, SEEDED BEFORE THE CLI STARTS —
            //     see lib/claudeTrust.ts and the Rust section header for the live
            //     failure this closes (every agent gets a FRESH worktree, so every
            //     claude spawn hit the trust dialog; the screen-level answer races
            //     the dialog's redraw, two racing answers send two Downs, the
            //     two-item list wraps back onto "No, exit", and the follow-up
            //     Enter quits the CLI with code 1). The seed makes the dialog
            //     never appear; the screen answer below stays as the fallback.
            //     Best-effort: a file that cannot be written must not fail the
            //     spawn — the fallback still handles the dialog.
            if (launchCliFlavor(spec.cli).base === 'claude') {
                await raceTimeout(claudeTrustSet(cwd, spec.projectRoot, true), CLAUDE_TRUST_SEED_TIMEOUT_MS).catch(
                    () => {},
                );
            }

            // 2) The PTY. `chatoss launch <cli>` is what points the CLI at the
            //    user's own ChatOSS models — see lib/launchCommand.ts.
            const command = buildLaunchCommand({
                cli: spec.cli,
                model: spec.model,
                effort: spec.effort,
                // 🔴 AUTO MODE, and only a BYPASS when the user asked for one.
                // A Launch agent that stops to ask a human is invisible and
                // ruinously expensive, so it approves its own file edits by
                // default — but "auto" is not "--dangerously-skip-permissions",
                // and shipping the latter unconditionally is what the owner
                // objected to. Settings → Launch owns that choice; the whole
                // rationale for both sides is on LAUNCH_AGENT_PERMISSION. An
                // explicit spec.permission still wins.
                permission: spec.permission ?? launchAgentPermission(launchPolicy.autoApproveAll),
            });
            let session: AppTerminalSession | null = null;
            try {
                // 🔴 Bounded: an invoke that never lands (a wedged async command
                // layer, a blocked approval path) must fail the spawn with a
                // reportable error, not park the batch forever.
                const spawned = await raceTimeout(
                    spawnTerminalSession(command.program, {
                        appId: LAUNCH_APP_ID,
                        appName: LAUNCH_APP_NAME,
                        justification: `Run the ${launchCliInfo(spec.cli)?.label ?? spec.cli} coding agent for "${name}".`,
                        builtIn: true,
                        keepOnQuit: false,
                    }, {
                        args: command.args,
                        cwd,
                        cols: SPAWN_COLS,
                        rows: SPAWN_ROWS,
                    }),
                    SPAWN_TIMEOUT_MS,
                    spec.signal,
                );
                if (spawned === ABORTED) {
                    await rollbackWorktree(spec.projectRoot, worktreePath, createdBranch);
                    return { ok: false, error: 'Cancelled while this agent was starting.' };
                }
                if (spawned === TIMED_OUT) {
                    await rollbackWorktree(spec.projectRoot, worktreePath, createdBranch);
                    return {
                        ok: false,
                        error: `Starting ${spec.cli} timed out after ${Math.round(SPAWN_TIMEOUT_MS / 1000)}s — the terminal bridge is not responding. Quitting and reopening ChatOSS usually clears it.`,
                    };
                }
                session = spawned;
            } catch (error) {
                await rollbackWorktree(spec.projectRoot, worktreePath, createdBranch);
                return { ok: false, error: `Could not start ${spec.cli}: ${describeError(error)}` };
            }
            if (!session) {
                await rollbackWorktree(spec.projectRoot, worktreePath, createdBranch);
                return { ok: false, error: `Starting ${spec.cli} was denied.` };
            }

            const startedAt = nowMs();
            const runtime: AgentRuntime = {
                ref: {
                    id: session.id,
                    name,
                    cli: spec.cli,
                    model: spec.model,
                    effort: (spec.effort ?? '').trim() || null,
                    task: String(spec.prompt ?? '').trim(),
                    cwd,
                    branch,
                    baseBranch,
                    status: 'starting',
                    summary: null,
                    note: null,
                    question: null,
                    questionOptions: null,
                    exitCode: null,
                    startedAt,
                    endedAt: null,
                    merged: false,
                },
                conversationId: spec.conversationId,
                session,
                dom: null,
                commandLine: formatLaunchCommand(command),
                projectRoot: spec.projectRoot,
                worktreePath,
                lastOutputAt: startedAt,
                taskSubmittedAt: null,
                bytesSinceTask: 0,
                bytesTotal: 0,
                ptyIdle: false,
                tailAtPromptCached: false,
                lastScreenChangeAt: startedAt,
                lastScreenSig: '',
                lastScreenReadAt: 0,
                approvalOnScreen: false,
                degenerate: false,
                lastErrorText: '',
                errorCount: 0,
                lastErrorAt: 0,
                blockedOnDialog: true, // until the boot handshake finishes
                lastNudgeAt: startedAt,
                recentScreenSigs: [],
                appResizeAt: 0,
                active: true,
                autoMergeRunning: false,
                autoMergeArmed: true,
                compactAttempts: 0,
                stallNudges: 0,
                dirty: false,
                disposers: [],
                waiters: [],
                pendingWriteAcks: 0,
                oldestPendingWriteAt: null,
                chunksSinceOldestPending: 0,
                writeAckWatch: freshWriteAckWatch(),
                writeAckStoodDown: false,
                lastStatsReportAt: startedAt,
                trustAnswerGate: freshTrustAnswerGate(),
                failedSpawn: false,
                // Whatever the user last chose for THIS agent id (they may be respawning
                // a same-named agent — the worktree branch is deliberately reused), else
                // the app default.
                fontSize: sizeFor(spec.conversationId, session.id),
            };
            runtimesRef.current.set(session.id, runtime);
            wireSession(runtime);
            await createXterm(runtime);
            publish();

            // 3) The boot handshake, then the task. A paste into a CLI that is still
            //    animating its splash lands nowhere, so wait for quiet first.
            const boot = await waitForBoot(runtime, spec.signal);
            if (!boot.ok && spec.signal?.aborted) {
                // 🔴 Stop during the boot is a CANCEL — the same clean teardown as
                // Stop during the submit below. It used to fall through to the
                // failed-spawn path, which keeps a red "spawn failed: CLI never
                // booted" card for the user to dismiss by hand: a failure report
                // for something nobody tried to do.
                await teardown(runtime, { kill: true, reason: 'cancelled: Stop during boot' });
                disposeDom(runtime);
                await rollbackWorktree(spec.projectRoot, worktreePath, createdBranch);
                runtimesRef.current.delete(session.id);
                publish();
                return { ok: false, error: boot.error };
            }
            if (!boot.ok) {
                // 🔴 A CLI that is ALIVE and merely blocked on a question is kept,
                // exactly like a failed task delivery is (below). Killing it was
                // the single worst behaviour in this mode: Claude Code's
                // folder-trust gate made every spawn "fail", the app tore the
                // terminal down, and the user watched their agent get closed for
                // asking a question that the orchestrator could have answered in
                // one tool call. Nothing is rolled back either — the worktree is
                // where the agent will work once it is unblocked.
                if (boot.keepAlive && runtime.active) {
                    runtime.blockedOnDialog = true;
                    runtime.ref.summary = boot.error;
                    runtime.ref.note = boot.error;
                    runtime.dirty = true;
                    publish();
                    return { ok: false, agent: { ...runtime.ref }, error: boot.error };
                }
                // 🔴 THE FAILED SPAWN STAYS ON THE BOARD — with its status, exit
                // code, captured output and the reason. This used to tear the
                // terminal down and DELETE the runtime, so a spawn that died at
                // its very first frame (Claude Code quitting at its trust dialog
                // is the live case this was written for) left the Terminals panel
                // saying "No terminal agents yet" while the orchestrator got a
                // one-line error — nothing to look at, nothing to read, no way to
                // see WHAT the CLI said. The card is now the record of the
                // failure: teardown WITHOUT kill (the process is gone; the xterm
                // keeps its last frame), no disposeDom (the output must stay
                // readable), no delete from the registry (that IS the panel), and
                // `failedSpawn` exempts it from the empty-dead-card reaper below
                // until the user dismisses it with the card's ✕.
                runtime.failedSpawn = true;
                runtime.ref.summary = boot.error;
                runtime.ref.note = boot.error;
                runtime.ref.endedAt = runtime.ref.endedAt ?? nowMs();
                runtime.ref.status = 'exited';
                runtime.dirty = true;
                await teardown(runtime, runtime.active ? { kill: true, reason: 'spawn failed: CLI never booted' } : { kill: false });
                await rollbackWorktree(spec.projectRoot, worktreePath, createdBranch);
                publish();
                return { ok: false, agent: { ...runtime.ref }, error: boot.error };
            }
            runtime.blockedOnDialog = false;

            // 4) Hand it the task, and CONFIRM it arrived. An agent that never
            //    received its prompt must be reported as a failed spawn, never
            //    handed back as a live agent — see submitTask / verifySubmit.
            const submitted = await submitTask(runtime, spec.signal);
            if (!submitted.ok) {
                if (spec.signal?.aborted) {
                    // 🔴 Stop during the submit is a CANCEL, exactly like Stop during
                    // the boot: the user withdrew the task, so a CLI that was never
                    // handed it has nothing to do. Leaving it alive (as the genuine
                    // delivery failure below does) parked a blue "starting" card with
                    // no task in it forever — and it could not even be dismissed,
                    // because the process was still running.
                    await teardown(runtime, { kill: true, reason: 'cancelled: Stop during task submit' });
                    disposeDom(runtime);
                    await rollbackWorktree(spec.projectRoot, worktreePath, createdBranch);
                    runtimesRef.current.delete(session.id);
                    publish();
                    return { ok: false, error: submitted.error };
                }
                // A genuine delivery failure keeps the terminal OPEN — the model is
                // told to look at what it is stuck on — and the card says why, so a
                // user does not read a blue dot as "starting up" for the next hour.
                runtime.ref.summary = submitted.error;
                runtime.ref.note = submitted.error;
                publish();
                return { ok: false, agent: { ...runtime.ref }, error: submitted.error };
            }
            runtime.ref.status = 'starting';
            publish();
            return { ok: true, agent: { ...runtime.ref } };
        },
        [agentsFor, publish],
    );

    // ── Drive ────────────────────────────────────────────────────────────────

    const send = useCallback(
        async (agentId: string, input: { text?: string; key?: string }): Promise<{ ok: boolean; error?: string }> => {
            const runtime = runtimesRef.current.get(agentId);
            if (!runtime) return { ok: false, error: `No terminal agent with id ${agentId}.` };
            if (!runtime.active) return { ok: false, error: `Terminal agent "${runtime.ref.name}" has exited.` };
            const text = typeof input.text === 'string' ? input.text : '';
            const key = String(input.key ?? '').trim();
            if (!text && !key) return { ok: false, error: 'Pass text, a key, or both.' };
            // 🔴 A send is the ONE way an agent gets more work, so it is also the
            // one thing that should let the engine merge it again. Re-arming here
            // (rather than on every idle transition) is what stops a status that
            // oscillates from re-merging an already-merged branch on every cycle
            // — see AutoMergeInput.armed.
            runtime.autoMergeArmed = true;
            try {
                // 🔴 paste() for content, key() for the keypress — never
                // write(text + '\r'). Both land in ONE read() and an Ink TUI reads a
                // large single read as a PASTE, so the '\r' becomes a literal newline
                // in the input box and the task is never submitted (AGENTS.md's
                // terminal_key section; it cost a real orchestrator app three
                // releases of workarounds).
                // 🔴 Bounded + raced: this is the tool-facing send, so Stop has to
                // break it and a wedged write has to fail with a real error.
                if (text) {
                    const pasted = await raceTimeout(runtime.session.paste(text), INPUT_WRITE_TIMEOUT_MS);
                    if (pasted === TIMED_OUT) {
                        return { ok: false, error: `Writing to "${runtime.ref.name}" timed out after ${Math.round(INPUT_WRITE_TIMEOUT_MS / 1000)}s — its input bridge is wedged. If its terminal does not respond either, quit and reopen ChatOSS.` };
                    }
                }
                if (key) {
                    const keyed = await raceTimeout(runtime.session.key(key), INPUT_WRITE_TIMEOUT_MS);
                    if (keyed === TIMED_OUT) {
                        return { ok: false, error: `Sending "${key}" to "${runtime.ref.name}" timed out after ${Math.round(INPUT_WRITE_TIMEOUT_MS / 1000)}s — its input bridge is wedged.` };
                    }
                }
            } catch (error) {
                return { ok: false, error: describeError(error) };
            }
            // Sending clears any pending question: whatever it was blocked on, it
            // has now been answered (or overridden), and leaving the flag set makes
            // the agent read as needs-input forever.
            runtime.ref.question = null;
            runtime.ref.questionOptions = null;
            runtime.taskSubmittedAt = runtime.taskSubmittedAt ?? nowMs();
            runtime.bytesSinceTask = 0;
            runtime.lastOutputAt = nowMs();
            runtime.errorCount = 0;
            runtime.lastErrorText = '';
            // 🔴 A send is a correction, so the degenerate LATCH comes off with
            // it. It used to be set once and never cleared — `degenerate`
            // outranks every other status, so an agent the orchestrator corrected
            // (exactly what the prompt tells it to do) could never read anything
            // but DEGENERATE again: never idle, never auto-merged. If the output
            // collapses again the detector simply fires again.
            runtime.degenerate = false;
            runtime.ref.round = (runtime.ref.round ?? 0) + 1;
            runtime.ref.status = 'starting';
            publish();
            return { ok: true };
        },
        [publish],
    );

    const read = useCallback(async (agentId: string, opts?: { maxChars?: number; full?: boolean }): Promise<string> => {
        const runtime = runtimesRef.current.get(agentId);
        if (!runtime) return `Error: no terminal agent with id ${agentId}.`;
        const maxChars = opts?.full ? Number.POSITIVE_INFINITY : Math.max(200, opts?.maxChars ?? 4000);
        let body: string;
        try {
            if (opts?.full) {
                body = stripAnsi(runtime.session.getOutput());
            } else {
                // The rendered SCREEN, not the raw byte stream: a TUI redraws in
                // place, so a tail of raw output is mostly superseded frames.
                // 🔴 Bounded like every PTY read — the read tool must not hang the
                // turn on a wedged invoke either.
                const screen = await raceTimeout(runtime.session.getScreen(), PTY_READ_TIMEOUT_MS);
                body = screen === ABORTED || screen === TIMED_OUT ? '' : screen.lines.join('\n').replace(/\n{3,}/g, '\n\n').trim();
            }
        } catch (error) {
            body = `(could not read the terminal: ${describeError(error)})`;
        }
        if (!body) body = '(the terminal is empty — no output yet)';
        if (body.length > maxChars) {
            body = `…(earlier output trimmed — pass full:true for everything)…\n${body.slice(-maxChars)}`;
        }
        return `${statusHeader(runtime)}\n${'-'.repeat(56)}\n${body}`;
    }, []);

    const waitFor = useCallback(
        async (
            agentId: string,
            opts?: { timeoutMs?: number; waitFor?: 'idle' | 'exit'; signal?: AbortSignal },
        ): Promise<{
            status: TerminalAgentStatus;
            timedOut: boolean;
            blockedSiblings: TerminalAgentRef[];
        }> => {
            const runtime = runtimesRef.current.get(agentId);
            if (!runtime) return { status: 'exited', timedOut: false, blockedSiblings: [] };
            const wantExit = opts?.waitFor === 'exit';
            const deadline = nowMs() + Math.min(Math.max(opts?.timeoutMs ?? 300_000, 5_000), 1_800_000);
            const done = (): boolean => {
                if (wantExit) return runtime.ref.status === 'exited';
                return isTerminalAgentSettled(runtime.ref.status);
            };
            /**
             * 🔴 A wait on ONE agent must not strand the others.
             *
             * The failure this fixes, seen in a real session: the orchestrator
             * called wait_for on agent 1 and sat in it for minutes while agents 3
             * and 4 were parked on permission prompts that only it could answer.
             * Nothing could break that deadlock — the wake effect deliberately does
             * not inject a turn while one is running, so a blocked sibling was
             * invisible for as long as the wait lasted, and the user watched two
             * terminals do nothing.
             *
             * So a blocked SIBLING ends the wait too. It is always actionable and
             * always more urgent than continuing to wait, and the tool result names
             * it, so the orchestrator answers it and waits again. That loop
             * converges: each pass clears one blocked agent.
             */
            const blockedSiblings = (): TerminalAgentRef[] =>
                agentsFor(runtime.conversationId).filter(
                    (other) => other.id !== agentId && other.status === 'needs-input',
                );
            while (!done()) {
                if (opts?.signal?.aborted) return { status: runtime.ref.status, timedOut: false, blockedSiblings: [] };
                if (nowMs() >= deadline) return { status: runtime.ref.status, timedOut: true, blockedSiblings: blockedSiblings() };
                const blocked = blockedSiblings();
                if (blocked.length) return { status: runtime.ref.status, timedOut: false, blockedSiblings: blocked };
                // The ticker resolves these when it observes a settle; the timeout
                // is the backstop so a waiter can never outlive its deadline even if
                // a status transition is missed.
                //
                // 🔴 Whichever side wins REMOVES the waiter. A 10-minute wait polls
                // ~1500 times, and leaving each tick's already-resolved closure in
                // the array made `waiters` grow unboundedly for the whole wait — the
                // ticker then walked a list of 1500 no-ops on every settle, per
                // agent. Harmless-looking, and exactly the kind of per-tick growth
                // that only shows up under the load this feature is FOR.
                await new Promise<void>((resolve) => {
                    const settle = (): void => {
                        clearTimeout(timer);
                        const index = runtime.waiters.indexOf(settle);
                        if (index >= 0) runtime.waiters.splice(index, 1);
                        resolve();
                    };
                    const timer = setTimeout(settle, POLL_MS);
                    runtime.waiters.push(settle);
                });
            }
            // 🔴 "Finished" now MEANS "finished and merged". The auto-merge starts
            // on the same idle transition this wait resolves on, so returning
            // immediately would hand the orchestrator a card whose merge outcome
            // has not been written yet — it would be told the engine merged the
            // work and then find no evidence of it, which is precisely the kind of
            // half-truth that sends a model off reading transcripts. Bounded: a
            // merge that somehow never settles must not turn a completed wait into
            // a hang, so this gives it a short grace and then reports anyway.
            const mergeDeadline = nowMs() + AUTO_MERGE_GRACE_MS;
            while (runtime.autoMergeRunning && nowMs() < mergeDeadline) {
                if (opts?.signal?.aborted) break;
                await new Promise<void>((resolve) => setTimeout(resolve, POLL_MS));
            }
            return { status: runtime.ref.status, timedOut: false, blockedSiblings: blockedSiblings() };
        },
        [agentsFor],
    );

    const answerPrompt = useCallback(
        async (agentId: string, optionIndex: number): Promise<{ ok: boolean; label?: string; error?: string }> => {
            const runtime = runtimesRef.current.get(agentId);
            if (!runtime) return { ok: false, error: `No terminal agent with id ${agentId}.` };
            try {
                // answerPrompt owns the send plan (keypresses only, at most one
                // trailing Enter) — see lib/terminalPromptDetect's buildPromptAnswer.
                // 🔴 Bounded: answering is a string of key writes; a wedged input
                // bridge must surface as a failed answer, not a hung turn.
                const label = await raceTimeout(runtime.session.answerPrompt(optionIndex), INPUT_WRITE_TIMEOUT_MS);
                if (label === TIMED_OUT || label === ABORTED) {
                    return { ok: false, error: `Answering "${runtime.ref.name}" timed out — its input bridge is wedged. Send the answer with send_to_terminal_agent, or check its terminal.` };
                }
                if (label === null) {
                    return { ok: false, error: 'No multiple-choice prompt is on screen right now. Use send_to_terminal_agent for a free-text answer.' };
                }
                runtime.ref.question = null;
                runtime.ref.questionOptions = null;
                runtime.lastOutputAt = nowMs();
                // An answer is input: a new round (so the agent's NEXT question
                // wakes the chat even if its text is the same) and a fresh error
                // count (whatever it was stuck on, it has been told something new).
                runtime.ref.round = (runtime.ref.round ?? 0) + 1;
                runtime.errorCount = 0;
                runtime.lastErrorText = '';
                runtime.autoMergeArmed = true;
                runtime.ref.status = 'working';
                publish();
                return { ok: true, label };
            } catch (error) {
                return { ok: false, error: describeError(error) };
            }
        },
        [publish],
    );

    // ── Close + merge ────────────────────────────────────────────────────────

    const close = useCallback(
        async (agentId: string, reason?: string): Promise<{ ok: boolean; error?: string }> => {
            const runtime = runtimesRef.current.get(agentId);
            if (!runtime) return { ok: false, error: `No terminal agent with id ${agentId}.` };
            // 🔴 KILL FIRST, then commit, then remove the folder. This used to
            // commit first and kill last — so anything the CLI wrote between the
            // commit and the kill was lost, and on Windows the folder removal ran
            // while it was still the LIVE process's working directory (open
            // handles), which fails or half-deletes the folder and then breaks the
            // very close-then-respawn recovery the removal exists for. Kill the PTY
            // but KEEP the xterm: the card's last frame is the only record of what
            // the agent was doing when it was closed.
            const why = reason?.trim() ? `Closed: ${reason.trim()}` : 'Closed by the orchestrator.';
            await teardown(runtime, { kill: true, reason: `close_terminal_agent: ${why}` });
            // 🔴 Commit the worktree before the folder goes. A killed agent's
            // uncommitted edits are otherwise stranded in a folder nothing points at
            // any more — and the whole point of closing a stuck agent is to keep
            // what it DID manage to do.
            if (runtime.worktreePath) {
                try {
                    await gitWorktreeCommit(runtime.worktreePath, `WIP: ${runtime.ref.name} (agent closed)`, runtime.projectRoot);
                } catch {
                    // Non-fatal: an empty or non-repo worktree has nothing to commit.
                }
                // 🔴 …then remove the FOLDER but KEEP THE BRANCH. Once the work is
                // committed the folder holds nothing the branch doesn't, and leaving
                // it breaks the very recovery the prompts recommend: "close the
                // degenerate agent and start a fresh one on the same task" reuses
                // the same name, and git_worktree_add refuses a target folder that
                // already exists (WORKTREE_PATH_EXISTS) — even with reuseBranch. So
                // the respawn would fail with an opaque git error at exactly the
                // moment the orchestrator was told to try it. Dropping the folder
                // lets the new agent check the SAME branch out in a fresh folder and
                // continue from what the closed one committed.
                try {
                    await gitWorktreeRemove(runtime.worktreePath, true, runtime.projectRoot);
                    runtime.worktreePath = null;
                } catch {
                    // Leave the folder if git refuses — better an orphan folder than
                    // a failed close. The respawn will report the real git error.
                }
            }
            runtime.ref.summary = why;
            runtime.ref.note = why;
            publish();
            // merge() still works on a closed agent: it skips the worktree commit
            // when worktreePath is null and merges the branch directly.
            return { ok: true };
        },
        [publish],
    );

    // The merge itself. ONLY ever called from inside runSerializedMerge — through
    // `merge` below, or by the auto-merge, which already holds a queue slot.
    const mergeNow = useCallback(
        async (
            agentId: string,
            opts?: { keepWorktree?: boolean },
        ): Promise<{ ok: boolean; error?: string; conflicts?: string[]; committed?: boolean }> => {
            const runtime = runtimesRef.current.get(agentId);
            if (!runtime) return { ok: false, error: `No terminal agent with id ${agentId}.` };
            const branch = runtime.ref.branch;
            if (!branch) {
                return { ok: false, error: `"${runtime.ref.name}" is running in the main checkout — there is no branch to merge.` };
            }
            // 🔴 Already-merged is only final once the WORKTREE is gone. Auto-merge
            // keeps the worktree so the agent stays drivable, and a follow-up turn
            // in that worktree produces new work that must be able to merge too —
            // refusing on `merged` alone would strand every second round of edits.
            // With a worktree still there, `git commit` reports nothing to commit
            // and `git merge` is a no-op on an up-to-date branch, so a redundant
            // call is harmless rather than wrong.
            if (runtime.ref.merged && !runtime.worktreePath) {
                return { ok: false, error: `"${runtime.ref.name}" has already been merged and its worktree is gone.` };
            }
            const target = runtime.ref.baseBranch ?? (await currentBranch(runtime.projectRoot));
            if (!target) return { ok: false, error: 'Could not work out which branch to merge into.' };
            let committed = false;
            if (runtime.worktreePath) {
                try {
                    const result = await gitWorktreeCommit(
                        runtime.worktreePath,
                        `${runtime.ref.name}: work from the ${launchCliInfo(runtime.ref.cli)?.label ?? runtime.ref.cli} agent`,
                        runtime.projectRoot,
                    );
                    committed = result.committed;
                } catch (error) {
                    return { ok: false, error: `Could not commit the worktree before merging: ${describeError(error)}` };
                }
            }
            let mergeResult;
            try {
                mergeResult = await gitMergeBranch(branch, target, runtime.projectRoot);
            } catch (error) {
                // 🔴 Every outcome is written to the card. The panel's Merge button
                // used to discard this result entirely, so a merge that failed or
                // conflicted looked exactly like one that had done nothing.
                runtime.ref.note = `Merge failed: ${describeError(error)}`;
                publish();
                return { ok: false, error: describeError(error), committed };
            }
            if (!mergeResult.ok) {
                // Leave the worktree in place: the conflict has to be resolved
                // against real files, and removing the folder would strand them.
                const count = mergeResult.conflicts?.length ?? 0;
                runtime.ref.note = `Merge into ${target} conflicted${count ? ` on ${count} file${count === 1 ? '' : 's'}` : ''} — worktree kept for resolving.`;
                publish();
                return { ok: false, conflicts: mergeResult.conflicts, committed, error: `Merging ${branch} into ${target} conflicted.` };
            }
            runtime.ref.merged = true;
            runtime.ref.note = `Merged into ${target}.`;
            if (!opts?.keepWorktree) {
                // Kill the PTY (its folder is about to go) but KEEP the xterm, so the
                // merged card still shows the agent's final report instead of an
                // empty box with "merged" in the header.
                await teardown(runtime, { kill: true, reason: 'merge_terminal_agent: work merged' });
                await rollbackWorktree(runtime.projectRoot, runtime.worktreePath, branch);
                runtime.worktreePath = null;
            }
            publish();
            return { ok: true, committed };
        },
        [publish],
    );

    // 🔴 EVERY merge goes through the same queue — the tool, the panel's Merge
    // button and the engine's auto-merge. Only the auto-merge used to: a manual
    // merge ran `git merge` in the same checkout while another agent's auto-merge
    // was mid-flight, and git serializes nothing itself, so one of them failed on
    // the index lock (the reason the queue exists at all — see AUTO_MERGE_NOTE).
    const merge = useCallback(
        async (
            agentId: string,
            opts?: { keepWorktree?: boolean },
        ): Promise<{ ok: boolean; error?: string; conflicts?: string[]; committed?: boolean }> => {
            const runtime = runtimesRef.current.get(agentId);
            if (runtime) {
                runtime.ref.merging = true;
                publish();
            }
            try {
                return await runSerializedMerge(() => mergeNow(agentId, opts));
            } finally {
                if (runtime) {
                    runtime.ref.merging = false;
                    runtime.dirty = true;
                    publish();
                }
            }
        },
        [mergeNow, publish],
    );

    // Hand the live merge callback to the status ticker (see mergeRef). The
    // UNQUEUED one: the auto-merge already runs inside its own queue slot, and
    // queueing again from inside it would wait on itself forever.
    useEffect(() => {
        mergeRef.current = mergeNow;
    }, [mergeNow]);

    // ── The live snapshot the orchestrator sees every turn ───────────────────

    const snapshot = useCallback(
        (conversationId: string): string => {
            const list = agentsFor(conversationId);
            if (!list.length) return '';
            const lines = list.map((a) => {
                const runtime = runtimesRef.current.get(a.id);
                const head = `• ${a.name} [${a.id}] — ${a.cli}${a.model ? ` · ${a.model}` : ''}${a.effort ? ` · effort ${a.effort}` : ''} — ${a.status.toUpperCase()} (${TERMINAL_STATUS_BLURB[a.status]})`;
                const where = `    dir: ${a.cwd}${a.branch ? `  ·  branch: ${a.branch}` : '  ·  (main checkout)'}${a.merged ? '  ·  MERGED' : ''}`;
                const asked = a.question
                    ? `    ❓ NEEDS INPUT: ${a.question}${
                          a.questionOptions?.length
                              ? `\n       options: ${a.questionOptions.map((o, i) => `${i + 1}) ${o}`).join('  ')}`
                              : ''
                      }`
                    : '';
                const tail = runtime?.ref.summary ? `    last: ${runtime.ref.summary}` : '';
                const note = a.note && a.note !== runtime?.ref.summary ? `    note: ${a.note}` : '';
                return [head, where, asked, tail, note].filter(Boolean).join('\n');
            });
            return `LIVE TERMINAL AGENTS (${list.length}):\n${lines.join('\n')}`;
        },
        [agentsFor],
    );

    const disposeConversation = useCallback(
        (conversationId: string) => {
            let removed = false;
            for (const [id, runtime] of [...runtimesRef.current.entries()]) {
                if (runtime.conversationId !== conversationId) continue;
                // Card 5: the reaper's kill is attributed — during the hunt an ad
                // hoc kill-log instantly exposed the app's own reaper killing
                // live agents; that attribution is now permanent.
                // 🔴 Retire the WORKTREE too. This used to kill the PTY and walk
                // away, so every abandoned agent left a folder in
                // .chatoss/worktrees and a branch behind — the owner's checkout
                // had three leaked worktrees from an earlier Launch batch still
                // registered in `git worktree list`. The work is committed to the
                // branch first and the branch is kept whenever it may hold anything
                // unmerged, so retiring the folder can never be the thing that
                // loses work. SEQUENCED after the kill (it used to run
                // concurrently with it): a CLI still writing while its worktree is
                // committed loses those writes, and on Windows a live process's
                // working directory cannot be removed.
                void teardown(runtime, { kill: true, reason: 'reaper: conversation deleted' }).then(() =>
                    retireWorktree(runtime),
                );
                disposeDom(runtime);
                runtimesRef.current.delete(id);
                removed = true;
            }
            if (removed) publish();
        },
        [publish],
    );

    const dismiss = useCallback(
        (agentId: string): boolean => {
            const runtime = runtimesRef.current.get(agentId);
            // 🔴 Only a DEAD agent can be dismissed. A live one is either working
            // (dismissing it would orphan a running CLI with no card to reach it)
            // or something the orchestrator still has to act on; both stay.
            if (!runtime || runtime.active) return false;
            void teardown(runtime, { kill: false });
            // The FOLDER goes with the card — retireWorktree commits what is in it
            // and keeps the branch whenever it may hold unmerged work. Dismissing
            // used to leave the folder behind, and the next same-name spawn then
            // failed with WORKTREE_PATH_EXISTS.
            void retireWorktree(runtime);
            disposeDom(runtime);
            runtimesRef.current.delete(agentId);
            publish();
            return true;
        },
        [publish],
    );

    // ── UI: xterm attach / fit / focus ───────────────────────────────────────

    const fit = useCallback((agentId: string) => {
        const dom = runtimesRef.current.get(agentId)?.dom;
        // Only fit while a view is hosting it, at a sane size: fitting while parked
        // in the holder (or mid-animation) reflows the PTY to a few columns and the
        // CLI redraws its whole frame wrapped at that width.
        if (!dom || dom.mount.parentElement === dom.holder) return;
        const rect = dom.mount.getBoundingClientRect();
        if (rect.width < 80 || rect.height < 60) return;
        const before = `${dom.term.rows}x${dom.term.cols}`;
        try {
            dom.fit.fit();
            dom.term.refresh(0, dom.term.rows - 1);
        } catch {
            return;
        }
        // 🔴 A REFLOW IS OUR OUTPUT, NOT THE AGENT'S. Resizing the PTY makes the
        // CLI redraw its whole frame at the new width, and that redraw is bytes
        // AND changed screen text — which the status machine read as "the agent
        // is producing output", so every view switch (columns ⇄ squares) dragged
        // finished agents back to WORKING and their cards from green to blue.
        // The user's report was exactly that: "every time i change views the
        // finished terminals switch to saying not finished again". Mark the
        // window so readScreenState can tell OUR redraw from the agent's work.
        if (`${dom.term.rows}x${dom.term.cols}` !== before) {
            const runtime = runtimesRef.current.get(agentId);
            if (runtime) runtime.appResizeAt = nowMs();
        }
        // 🔴 A RESIZE INVALIDATES THE PAINTED GRID BY DEFINITION, so a stale read
        // taken across one is not evidence of anything: the renderer keeps one
        // element per row and legitimately still describes the OLD grid until its
        // next paint lands. The watchdog needs two consecutive stale reads to act,
        // and a user dragging cards around produced exactly that — which is how a
        // healthy terminal got rebuilt (and blanked) mid-resize. Restart the
        // streak whenever the grid actually changed shape.
        if (`${dom.term.rows}x${dom.term.cols}` !== before) {
            const runtime = runtimesRef.current.get(agentId);
            if (runtime) paintWatches.set(runtime, freshPaintWatch());
        }
        // Fire-and-forget, but BOUNDED: a wedged resize command must not leave a
        // parked promise per fit call.
        void raceTimeout(runtimesRef.current.get(agentId)?.session.resize(dom.term.cols, dom.term.rows) ?? Promise.resolve(), PTY_READ_TIMEOUT_MS).catch(() => {});
    }, []);

    // 🔴 Font-size change (the card header's A−/A+ buttons). xterm 6 supports
    // `term.options.fontSize` at runtime, but the FitAddon's derived grid is
    // measured from the OLD cell box, so a re-fit is REQUIRED — the fit call
    // below re-derives cols/rows from the new cell size and the PTY resize keeps
    // the CLI's layout matching the card. Same re-fit the ResizeObserver runs
    // for every other box change, so the reflow-redraw window (appResizeAt) and
    // the paint-watch streak reset get the identical treatment: our redraw, not
    // the agent's work.
    const setFontSize = useCallback((agentId: string, px: number) => {
        const runtime = runtimesRef.current.get(agentId);
        if (!runtime) return;
        const size = Math.round(px);
        if (!Number.isFinite(size)) return;
        runtime.fontSize = size;
        setFontSizes((prev) => {
            const next = { ...prev, [agentId]: size };
            saveLaunchTermFontSizes(next);
            return next;
        });
        const dom = runtime.dom;
        if (dom) {
            try {
                // The runtime setter re-renders and re-measures the glyph atlas;
                // xterm 6 clamps nothing here — our bounds are authoritative.
                dom.term.options.fontSize = size;
            } catch {
                /* a terminal mid-rebuild may refuse the option; the stored size
                   still holds and the next attach/fit re-derives the grid */
            }
            // Re-fit NOW so the change is visible immediately in every view
            // (fit is a no-op while the terminal is parked off-screen — the
            // attach path re-fits on the way back in).
            fit(agentId);
        }
    }, [fit]);

    const attach = useCallback(
        (agentId: string, host: HTMLElement): (() => void) => {
            const runtime = runtimesRef.current.get(agentId);
            const dom = runtime?.dom;
            if (!dom) return () => {};
            if (dom.mount.parentElement !== host) host.appendChild(dom.mount);
            // 🔴 rAF AND a timer, not rAF alone. The whole class of bug this card
            // suffered from is a webview that has stopped running animation
            // frames; scheduling the fit on the very mechanism that can be dead
            // meant the PTY was never resized to the card either, so the CLI kept
            // drawing at the spawn grid. fit() is idempotent (FitAddon only
            // resizes when the dimensions actually changed), so running twice
            // costs nothing.
            requestAnimationFrame(() => fit(agentId));
            const settle = setTimeout(() => {
                fit(agentId);
                // Check as soon as the layout has settled rather than waiting out
                // a full watchdog interval: attaching is exactly when a card that
                // froze while parked off-screen is supposed to come back.
                checkPaint(runtime);
            }, 50);
            // A card that is on screen must keep proving it is showing what its
            // terminal holds — see lib/terminalPaint.ts.
            const watch = setInterval(() => checkPaint(runtime), PAINT_WATCH_MS);
            return () => {
                clearTimeout(settle);
                clearInterval(watch);
                // Park it back off-screen — NEVER dispose. The xterm is the terminal's
                // state; the next attach must find it exactly as it was.
                // Re-read the CURRENT dom: a repair may have rebuilt the xterm
                // since this effect ran, and parking the replaced one would strand
                // the live mount in a host that is going away.
                const current = runtimesRef.current.get(agentId)?.dom;
                if (current && current.mount.parentElement === host) current.holder.appendChild(current.mount);
            };
        },
        [fit],
    );

    const focus = useCallback((agentId: string) => {
        runtimesRef.current.get(agentId)?.dom?.term.focus();
    }, []);

    // ── Keep-awake (Kanban card 8) ───────────────────────────────────────────
    // Hold the OS sleep assertion while any terminal agent is genuinely
    // WORKING. This hook is owned at the app root (App.tsx) precisely so a
    // section switch can't kill a CLI, which makes it the right place to report
    // from — the Code sidebar that renders the toggle unmounts freely.
    //
    // 🔴 The predicate is `!isTerminalAgentSettled(status)` — i.e. only
    // `starting`/`working`. It is NOT process liveness: an `idle` agent is a
    // live CLI parked at its prompt with its turn finished, and holding on that
    // would keep the machine awake for as long as the card exists (the exact
    // confusion lib/launchStatus.ts is a treatise about).
    const launchWorking = useMemo(
        () =>
            Object.values(agentsByConversation).some((agents) =>
                agents.some((a) => !isTerminalAgentSettled(a.status)),
            ),
        [agentsByConversation],
    );
    useEffect(() => {
        reportSleepActivity('launch', launchWorking);
        return () => reportSleepActivity('launch', false);
    }, [launchWorking]);

    return useMemo<LaunchTerminals>(
        () => ({
            agentsByConversation,
            fontSizes,
            agentsFor,
            agent,
            resolveAgentId,
            spawn,
            send,
            read,
            waitFor,
            answerPrompt,
            close,
            merge,
            snapshot,
            disposeConversation,
            dismiss,
            pending,
            attach,
            fit,
            setFontSize,
            focus,
            revision,
        }),
        [
            agentsByConversation,
            fontSizes,
            agentsFor,
            agent,
            resolveAgentId,
            spawn,
            send,
            read,
            waitFor,
            answerPrompt,
            close,
            merge,
            snapshot,
            disposeConversation,
            dismiss,
            pending,
            attach,
            fit,
            setFontSize,
            focus,
            revision,
        ],
    );
}

// ── Module-scope helpers (no React) ──────────────────────────────────────────

const describeError = (error: unknown): string =>
    error instanceof Error ? error.message : String(error ?? 'unknown error');

/**
 * 🔴 AUTO_MERGE_NOTE — why the ENGINE merges a finished Launch agent.
 *
 * Launch used to merge nothing for itself. A finished agent sat on its branch
 * until the orchestrator read its screen, judged the work, and called
 * merge_terminal_agent — a full model round-trip per agent, on the user's own
 * quota, for a decision the engine can make from git. Orchestrate settled this
 * long ago: its engine merges a successful sub-agent's worktree and the
 * orchestrator only reviews the result. Launch copied Orchestrate's doctrine and
 * not its machinery, and the bill came due in the owner's 2026-09-03 run: 46% of
 * the orchestrator's 112 tool calls were supervision, and an OpenCode agent that
 * had finished at the 6-minute mark sat unmerged for 31.6 of its 39 minutes
 * because the merge tool kept reading its footer repaints as "still working".
 *
 * What this does and does NOT decide:
 *   • It merges on the agent's transition into `idle` — the CLI's own "my turn is
 *     complete" signal, and the same completion signal the whole mode is built on.
 *   • It KEEPS the worktree (keepWorktree) so the agent stays alive and drivable:
 *     the orchestrator can send follow-ups and run the suite against the merged
 *     result, which is the owner's stated workflow. A later turn that produces
 *     new work merges again on its own next idle.
 *   • It does NOT judge whether the work is GOOD. A conflict leaves the worktree
 *     in place and says so on the card; reviewing and running tests stays the
 *     orchestrator's job. An agent that stopped mid-edit will merge a half-edit —
 *     accepted deliberately, exactly as in Orchestrate, because the alternative
 *     (a model round-trip gating every merge) is the failure being fixed.
 *
 * Merges are SERIALIZED process-wide through this chain: two agents finishing in
 * the same tick would otherwise run `git merge` in the same checkout at once, and
 * git serializes nothing itself — the loser just fails (the same reason
 * useWorktreeOps queues `git worktree add`).
 */
let mergeChain: Promise<unknown> = Promise.resolve();

/** Run one merge job after every merge queued before it — success or failure
 *  alike: one failed merge must never poison the queue for the next agent. */
function runSerializedMerge<T>(job: () => Promise<T>): Promise<T> {
    const run = mergeChain.then(job, job);
    mergeChain = run.catch(() => undefined);
    return run;
}

type MergeAgentFn = (
    agentId: string,
    opts?: { keepWorktree?: boolean },
) => Promise<{ ok: boolean; error?: string; conflicts?: string[]; committed?: boolean }>;

function autoMergeAgent(runtime: AgentRuntime, mergeAgent: MergeAgentFn | null, publish: () => void): void {
    if (!mergeAgent) return;
    // Nothing to merge from: an agent running in the main checkout has no branch
    // of its own, and one whose worktree is already gone has nothing new in it.
    if (!runtime.ref.branch || !runtime.worktreePath) return;
    if (runtime.autoMergeRunning) return;
    runtime.autoMergeRunning = true;
    // Mirrored onto the ref so the wake can tell "idle, merge outcome pending"
    // from "idle, merged" — see the wake effect in useChat.
    runtime.ref.merging = true;
    // 🔴 Disarm BEFORE the merge, not after it: the status ticker keeps running
    // while this awaits, and an oscillating status would otherwise queue a second
    // merge behind the first. Only new INPUT re-arms it (a send, an answered
    // picker, the user typing) — see AutoMergeInput.armed.
    runtime.autoMergeArmed = false;
    void runSerializedMerge(async () => {
            try {
                const result = await mergeAgent(runtime.ref.id, { keepWorktree: true });
                // merge() already writes the outcome to ref.note; say that it was
                // the engine's doing, so "who merged this?" is never a guess.
                if (result.ok) {
                    runtime.ref.note = `Auto-merged into ${runtime.ref.baseBranch ?? 'the parent branch'} when it finished.`;
                } else if (result.conflicts?.length) {
                    runtime.ref.note = `Auto-merge CONFLICTED on ${result.conflicts.length} file${
                        result.conflicts.length === 1 ? '' : 's'
                    } — worktree kept. Resolve it, or send the agent back in.`;
                } else if (result.error) {
                    runtime.ref.note = `Auto-merge failed: ${result.error}`;
                }
            } catch (error) {
                runtime.ref.note = `Auto-merge failed: ${describeError(error)}`;
            } finally {
                runtime.autoMergeRunning = false;
                runtime.ref.merging = false;
                runtime.dirty = true;
                publish();
            }
        }).catch(() => {
            // A rejection here must never leave the agent looking mid-merge.
            runtime.autoMergeRunning = false;
            runtime.ref.merging = false;
        });
}

/**
 * Is our rendered-screen knowledge current? Only if the screen was read AFTER
 * the last chunk arrived. While output is still flowing the debounced read has
 * not run yet, so `lastScreenChangeAt` describes an older screen and must not be
 * offered as evidence of quiet — a busy agent read as finished is the worst
 * failure this module can produce.
 */
const screenKnowledgeCurrent = (runtime: AgentRuntime): boolean =>
    runtime.lastScreenReadAt > 0 && runtime.lastScreenReadAt >= runtime.lastOutputAt;

function computeStatus(runtime: AgentRuntime, now: number): TerminalAgentStatus {
    return deriveTerminalStatus({
        active: runtime.active,
        now,
        lastOutputAt: runtime.lastOutputAt,
        // Byte arrival keeps a turn alive only while we cannot see the screen;
        // once we can, an IDENTICAL repaint stops counting as activity.
        // 🔴 …but a SETTLED agent judges on the screen clock ALONE. This
        // fallback is what made the whole board thrash: a parked CLI still
        // emits bytes (a spinner frame, a footer redraw, a cursor blink), each
        // one making the debounced screen read stale for ~1.2s, and during that
        // window the byte clock takes over and reads ~0 quiet → WORKING. Then
        // the read lands, the signature is identical, the screen clock returns
        // → IDLE. Over and over: the owner watched nine agents cycle
        // "5 working 4 done" → "8 working 1 done" → "9 working" → "6 working
        // 3 done" in seconds, cards flipping green to blue and the
        // "Auto-merged…" note flashing with them. An agent that has already
        // finished cannot start again on its own — a CLI at its prompt only
        // works when it is given input — so once settled, only a real SCREEN
        // CHANGE (which a send produces immediately) may move it back.
        lastScreenChangeAt: quietSince({
            screenKnowledgeCurrent: screenKnowledgeCurrent(runtime),
            settled: isTerminalAgentSettled(runtime.ref.status),
            lastScreenChangeAt: runtime.lastScreenChangeAt,
            lastOutputAt: runtime.lastOutputAt,
        }),
        taskSubmittedAt: runtime.taskSubmittedAt,
        bytesSinceTask: runtime.bytesSinceTask,
        ptyIdle: runtime.ptyIdle,
        tailAtPrompt: runtime.tailAtPromptCached ?? false,
        awaitingAnswer: Boolean(runtime.ref.question),
        approvalOnScreen: runtime.approvalOnScreen,
        degenerate: runtime.degenerate,
        errorCount: runtime.errorCount,
        blockedOnDialog: runtime.blockedOnDialog,
    });
}

function statusHeader(runtime: AgentRuntime): string {
    const a = runtime.ref;
    const quiet = Math.round((nowMs() - (runtime.lastOutputAt || nowMs())) / 1000);
    const parts = [
        `[AGENT: ${a.name} (${a.id})`,
        `CLI: ${a.cli}`,
        `STATUS: ${a.status.toUpperCase()} — ${TERMINAL_STATUS_BLURB[a.status]}${a.status === 'idle' ? ` (quiet ${quiet}s)` : ''}`,
        `DIR: ${a.cwd}`,
        a.branch ? `BRANCH: ${a.branch}` : 'BRANCH: (main checkout)',
    ];
    if (a.status === 'exited') parts.push(`EXIT CODE: ${a.exitCode ?? 'killed'}`);
    let header = `${parts.join(' | ')}]`;
    if (a.note) header += `\n[NOTE: ${a.note}]`;
    if (a.question) {
        header += `\n[NEEDS INPUT: ${a.question}]`;
        if (a.questionOptions?.length) {
            header += `\n[OPTIONS: ${a.questionOptions.map((o, i) => `${i + 1}) ${o}`).join('  ')} — answer with answer_terminal_prompt({ id, option })]`;
        } else {
            header += `\n[Answer with send_to_terminal_agent({ id, text: "<answer>", key: "enter" }).]`;
        }
    }
    if (runtime.errorCount >= ERROR_LOOP_THRESHOLD) {
        header += `\n[ERROR (seen ${runtime.errorCount}×): ${runtime.lastErrorText || '(see output)'} — correct the RUNNING agent with send_to_terminal_agent; do not replace it.]`;
    }
    return header;
}

/** The branch the main checkout is currently on — the merge target for every
 *  worktree created from it. */
async function currentBranch(root: string): Promise<string | null> {
    try {
        const info = await gitListBranches(root);
        return info.current ?? null;
    } catch {
        return null;
    }
}

/**
 * Subscribe to everything the status machine needs from one session.
 *
 * 🔴 Every listener here writes to REFS, not React state. They fire per output
 * chunk — a working CLI redraws a spinner ~10×/second, times N agents — and a
 * setState per chunk would re-render the whole Code section at that rate. The
 * ticker publishes at most once per POLL_MS instead, and only when something
 * actually changed.
 */
function wireSession(runtime: AgentRuntime): void {
    const { session } = runtime;

    runtime.disposers.push(
        session.onData((chunk) => {
            runtime.lastOutputAt = nowMs();
            runtime.bytesTotal += chunk.length;
            if (runtime.taskSubmittedAt !== null) runtime.bytesSinceTask += chunk.length;
            // 🔴 Guarded, for the same reason every step of the session's own feed
            // is (see wireTerminalDataFeed): this is the CARD's write, and a throw
            // here would take the error detection and the screen read below with
            // it — losing the status machine to a display problem.
            //
            // Card 5: the write carries a CALLBACK, and the callback is the only
            // proof the chunk was processed. The postmortem's ReferenceError
            // escaped xterm's write loop — the callback never fired and every
            // later byte queued behind it. The write-ack watchdog
            // (lib/terminalWriteAck.ts) watches these counters and surfaces
            // "input bridge wedged" on the card instead of freezing silently.
            try {
                const term = runtime.dom?.term;
                if (term) {
                    if (runtime.pendingWriteAcks === 0) {
                        runtime.oldestPendingWriteAt = nowMs();
                        runtime.chunksSinceOldestPending = 0;
                    }
                    runtime.pendingWriteAcks += 1;
                    runtime.chunksSinceOldestPending += 1;
                    term.write(chunk, () => {
                        runtime.pendingWriteAcks = Math.max(0, runtime.pendingWriteAcks - 1);
                        if (runtime.pendingWriteAcks === 0) {
                            runtime.oldestPendingWriteAt = null;
                            runtime.chunksSinceOldestPending = 0;
                        }
                    });
                }
            } catch {
                /* the paint watchdog owns a broken xterm; the status feed goes on */
            }

            // Stuck-error tracking. Counted per DISTINCT error line: the same
            // transport failure repeating is a loop, whereas three different
            // errors is just a rough patch of work.
            // 🔴 A repaint is not a repeat: the same line again within a moment is
            // the TUI redrawing it, so it does not count (nextErrorCount), and a
            // count whose error has left the screen is dropped at the next
            // settle-time read (readScreenState → errorStillOnScreen).
            const error = detectAgentError(stripAnsi(chunk));
            if (error) {
                const seenAt = nowMs();
                const next = nextErrorCount(
                    { count: runtime.errorCount, text: runtime.lastErrorText, at: runtime.lastErrorAt },
                    error,
                    seenAt,
                );
                if (next !== runtime.errorCount || error !== runtime.lastErrorText) runtime.lastErrorAt = seenAt;
                runtime.errorCount = next;
                runtime.lastErrorText = error;
            }

            // Reading the rendered screen is async, so it cannot happen inside the
            // synchronous ticker. Schedule it for when this burst settles: the
            // timer is reset by every chunk, so exactly one read happens per quiet
            // gap rather than one per chunk.
            scheduleScreenRead(runtime);
        }),
    );

    runtime.disposers.push(
        session.onExit((code) => {
            runtime.active = false;
            runtime.ref.exitCode = code;
            runtime.ref.status = 'exited';
            runtime.ref.endedAt = nowMs();
            runtime.ref.note =
                code === null ? 'The process ended.' : code === 0 ? 'The CLI exited.' : `The CLI exited with code ${code}.`;
            // 🔴 Writing 'exited' onto the ref means the ticker's status compare
            // sees NO change — so without this flag a CLI that died on its own was
            // never published: the card stayed blue "working" and the wake never
            // fired until some OTHER agent happened to change state.
            runtime.dirty = true;
            // Wake anything waiting on this agent immediately — an exit is a settle
            // and a waiter should not have to wait out the next tick for it.
            const waiters = runtime.waiters.splice(0);
            for (const resolve of waiters) resolve();
        }),
    );

    runtime.disposers.push(
        session.onStateChange((state) => {
            // 🔴 'unsupported' (Windows: no tcgetpgrp) is NOT idle. Leaving ptyIdle
            // false there makes the screen-text heuristic carry the load, which is
            // exactly what it is for — treating 'unsupported' as idle would report
            // every Windows agent as finished the moment it started.
            runtime.ptyIdle = state.support === 'observed' ? !state.busy : false;
        }),
    );

    runtime.disposers.push(
        session.onDegenerateOutput((info) => {
            runtime.degenerate = true;
            runtime.ref.summary = `Output collapsed into a ${info.kind === 'incoherent' ? 'gibberish' : 'repeated-token'} loop (${info.pattern}, ${info.count}×).`;
            runtime.ref.note = `${runtime.ref.summary} Interrupted with ctrl+c.`;
            // Interrupt it rather than letting it burn the user's quota drawing
            // garbage; the orchestrator decides whether to correct or close it.
            void raceTimeout(session.key('ctrl+c'), INPUT_WRITE_TIMEOUT_MS).catch(() => {});
        }),
    );
}

/** Per-runtime debounce handle for the settle-time screen read. Kept in a
 *  WeakMap rather than on AgentRuntime so the runtime interface stays about the
 *  agent rather than about this module's plumbing. */
const screenReadTimers = new WeakMap<AgentRuntime, ReturnType<typeof setTimeout>>();

function scheduleScreenRead(runtime: AgentRuntime): void {
    const existing = screenReadTimers.get(runtime);
    if (existing) clearTimeout(existing);
    screenReadTimers.set(
        runtime,
        setTimeout(() => {
            screenReadTimers.delete(runtime);
            void readScreenState(runtime);
        }, SCREEN_READ_DEBOUNCE_MS),
    );
}

/**
 * Read the rendered screen once the output has settled and update the three
 * things only the screen can tell us: does it look parked at a prompt, is a
 * multiple-choice question up, and what is the last meaningful line (the card's
 * summary + the snapshot's "last:" line).
 */
async function readScreenState(runtime: AgentRuntime): Promise<void> {
    let lines: string[];
    try {
        // 🔴 Bounded: getScreen awaits the headless terminal's pending write —
        // in the packaged app an unresolved await here (observed live) parked
        // waitForBoot forever, and its 45s deadline can only fire between
        // iterations, never inside one.
        const screen = await raceTimeout(runtime.session.getScreen(), PTY_READ_TIMEOUT_MS);
        if (screen === ABORTED || screen === TIMED_OUT) return;
        lines = screen.lines ?? [];
    } catch {
        return;
    }
    runtime.tailAtPromptCached = tailLooksLikePrompt(lines);
    // An error-loop count only stands while the error is still on screen: an
    // agent that hit a blip and moved on must not read `error-loop` (which
    // outranks idle) until someone happens to send it something.
    if ((runtime.errorCount > 0 || runtime.lastErrorText) && !errorStillOnScreen(lines)) {
        if (runtime.errorCount >= ERROR_LOOP_THRESHOLD) runtime.dirty = true;
        runtime.errorCount = 0;
        runtime.lastErrorText = '';
    }

    // 🔴 Did the RENDERED SCREEN change, or did bytes merely arrive? A TUI that
    // repaints its footer on a timer never stops producing bytes, so byte
    // arrival cannot end a turn — see lastScreenChangeAt for the 31.6-minute
    // merge deadlock this closes. Compared on trailing-trimmed text so a cursor
    // park or trailing-space repaint is not "a change".
    const readAt = nowMs();
    const signature = lines.map((line) => line.trimEnd()).join('\n').trimEnd();
    // 🔴 AN OSCILLATION IS NOT PROGRESS. Comparing against the ONE previous
    // signature says "changed" for a screen that is merely cycling between two
    // frames — and a parked CLI does exactly that. Replaying the owner's own
    // captures: a Claude Code agent that had printed "done 4:34 PM" and was
    // sitting at its `❯` prompt produced samples of 0, 15, 0, 0, 0, 16 changed
    // rows, and the 15/16-row "changes" were the SAME TEXT shifted up one row
    // and then back down again — the viewport scrolling, not one character of
    // content differing. Since getScreen() reads absolute viewport rows, a pure
    // scroll reads as a whole-screen change and advanced the clock, which is the
    // flip the owner watched all session ("4 working / 5 done" → "3 working /
    // 6 done" with nothing running).
    //
    // A ring of the recent frames fixes it without a single tunable threshold: a
    // working agent produces monotonically NEW frames, so it never matches; an
    // oscillating parked one cycles among two or three and always does.
    const frame = noteScreenFrame(runtime.recentScreenSigs, signature);
    runtime.recentScreenSigs = frame.recent;
    if (frame.changed) {
        runtime.lastScreenSig = signature;
        // 🔴 …unless WE caused it. A view switch or a card drag resizes the PTY,
        // the CLI redraws its whole frame at the new width, and the text
        // genuinely differs — different wrapping — so this looked exactly like
        // the agent producing work. It is not: nobody asked it for anything.
        // Record the new signature (so the NEXT read compares against what is
        // actually on screen) but leave the clock where it was, which is what
        // keeps a finished agent finished across a view change.
        if (readAt - runtime.appResizeAt >= RESIZE_REDRAW_MS) runtime.lastScreenChangeAt = readAt;
    }
    runtime.lastScreenReadAt = readAt;

    const prompt = detectPrompt(lines);
    if (prompt) {
        const question = lines
            .slice(Math.max(0, prompt.line - 3), prompt.line)
            .map((line) => line.trim())
            .filter(Boolean)
            .join(' ')
            .slice(0, 400);
        const labels = prompt.options.map((option) => option.label);
        // 🔴 Judged against the WHOLE screen, never a three-line window, and it
        // never guesses an option — see lib/launchTrust.ts. Only before the task
        // is submitted: a trust-shaped question LATER in a session is the agent
        // asking about something else, and must surface.
        const trust =
            runtime.taskSubmittedAt === null
                ? trustVerdict(lines, labels, { allowAutoTrust: launchPolicy.alwaysTrustWorkspace })
                : { isTrustGate: false, answer: null, reason: null };
        if (trust.answer !== null) {
            // 🔴 THE ANSWER GATE — see TrustAnswerGate. One answer at a time, plus
            // a cooldown after a completed attempt. Without it, the boot loop's
            // 400ms screen reads and the debounced reads each fire their own
            // answer while the first is still writing its keys; both plans are
            // `[down, enter]` computed from the same pre-move frame, the second
            // Down wraps the dialog back onto "No, exit", and the Enter quits
            // the CLI (reproduced live: exit code 1 on every racy spawn). An
            // answer that genuinely did not land is still retried after the
            // cooldown — `answerPrompt` re-reads the screen itself, so the retry
            // is always recomputed against what is CURRENTLY on screen.
            const gate = runtime.trustAnswerGate;
            if (trustAnswerGateOpen(gate, nowMs())) {
                gate.answering = true;
                gate.lastAnsweredAt = nowMs();
                void raceTimeout(runtime.session.answerPrompt(trust.answer), INPUT_WRITE_TIMEOUT_MS)
                    .catch(() => {})
                    .finally(() => {
                        gate.answering = false;
                    });
            }
            return;
        }
        // A trust gate we can see but must NOT answer is surfaced with its reason
        // rather than as a bare picker: "why is my agent stuck on this?" is the
        // whole question the user has at that moment.
        const nextQuestion = trust.reason || question || 'The agent is asking a question — see its terminal.';
        // A SECOND question while the status is already needs-input changes no
        // status, so the ticker would not publish it — the card and the wake
        // would keep showing the answered one. The dirty flag covers that.
        if (nextQuestion !== runtime.ref.question) runtime.dirty = true;
        runtime.ref.question = nextQuestion;
        runtime.ref.questionOptions = labels;
        runtime.approvalOnScreen = false;
    } else {
        runtime.ref.question = null;
        runtime.ref.questionOptions = null;
        // 🔴 A dialog we cannot PARSE is still a dialog the agent is BLOCKED on.
        // detectPrompt returning null used to mean "nothing is up", which is how
        // 176 real approval screens (measured, two agents, 2026-09-03) became
        // `idle` — "turn complete" — and how two agents sat frozen for 46+
        // minutes while the orchestrator was told they had finished. With
        // auto-approve ON these should not appear at all; with it OFF (the
        // default) they are EXPECTED — the agent asks, the app surfaces it as
        // needs-input, and the orchestrator escalates it to the user. Either
        // way this is what stops an unparsed dialog reading as "turn complete".
        const approval = screenShowsApprovalRequest(lines);
        if (approval !== runtime.approvalOnScreen) runtime.dirty = true;
        runtime.approvalOnScreen = approval;
        if (approval) {
            runtime.ref.question =
                'An approval dialog is on screen that the app could not parse into options — read its terminal and answer it.';
        }
    }

    // 🔴 CLEAR THE BOOT-DIALOG LATCH. `blockedOnDialog` is set true while the app
    // owns a modal over this session and while a spawn is kept alive parked on a
    // dialog it could not answer — and it used to have NO path back to false, so
    // one such spawn disabled BOTH of deriveTerminalStatus's escape routes (the
    // ptyIdle signal and the silence fallback) for the rest of that agent's life.
    // The screen is the authority on whether a dialog is still up: once the task
    // has been submitted and nothing question-shaped is on it, the agent is not
    // blocked on one, whatever happened at boot.
    if (runtime.blockedOnDialog && runtime.taskSubmittedAt !== null && !runtime.ref.question && !runtime.approvalOnScreen) {
        runtime.blockedOnDialog = false;
        runtime.dirty = true;
    }

    const lastLine = [...lines].reverse().find((line) => line.trim().length > 2);
    if (lastLine) runtime.ref.summary = lastLine.trim().slice(0, 200);
}

/** Has the child put the terminal in raw mode? See BOOT_SETTLE_MS — this is the
 *  readiness signal. A host that cannot answer (an older build, a session type
 *  that does not track modes) reports false, and the quiet fallback carries it.
 *  🔴 Bounded like every other PTY read: a wedged invoke must not park the boot
 *  wait inside an iteration. */
async function bracketedPasteOn(runtime: AgentRuntime): Promise<boolean> {
    try {
        const modes = await raceTimeout(runtime.session.modes(), PTY_READ_TIMEOUT_MS);
        return modes !== ABORTED && modes !== TIMED_OUT && modes.bracketedPaste === true;
    } catch {
        return false;
    }
}

/**
 * 🔴 DID THE TASK ACTUALLY LAND? Nothing used to ask, and that is what let a
 * batch of agents be reported as finished having never received a prompt: the
 * paste vanished into the tty's line discipline, the CLI sat at an empty input
 * box producing nothing, and "quiet" was read as "its turn is complete".
 *
 * A send that worked is VISIBLE — the CLI echoes the task into its input box and
 * then into its transcript. A send that was swallowed leaves the placeholder. So
 * the proof is the CLI's own rendered screen, and it is exact: checked against
 * real captures it said yes for both CLIs that received the task and no for both
 * runs where it was lost.
 */
async function verifySubmit(
    runtime: AgentRuntime,
    signal?: AbortSignal,
): Promise<boolean> {
    // A task too short to have a distinctive marker cannot be verified this way;
    // treat the send as done rather than resending a prompt that may have landed.
    if (!canVerifySubmit(runtime.ref.task)) return true;
    const deadline = nowMs() + SUBMIT_VERIFY_MS;
    while (nowMs() < deadline) {
        if (signal?.aborted || !runtime.active) return false;
        try {
            const screen = await raceTimeout(runtime.session.getScreen(), PTY_READ_TIMEOUT_MS);
            // 🔴 LAYERED, not one contiguous check. A real OpenCode card runs at
            // ~80×16 and OpenCode draws its message bubble ~19 columns wide: a
            // task brief is shredded into ~18-character fragments with WORDS split
            // at the wrap (live capture: "for allowlisted" rendered `fo` +
            // `r allowlisted`). No multi-word marker is ever a contiguous
            // substring there, so a task OpenCode had accepted AND STARTED
            // WORKING was reported missing and re-pasted on every retry — the
            // agent then ran the same investigation three times for six minutes.
            // screenShowsTask walks exact → wrap-collapsed → word-coverage.
            if (screen !== ABORTED && screen !== TIMED_OUT && screenShowsTask(screen.lines ?? [], runtime.ref.task) !== 'none') {
                return true;
            }
        } catch {
            /* a failed read is not evidence either way — try again */
        }
        await sleep(POLL_MS);
    }
    return false;
}

/**
 * Send the task and confirm the CLI got it, re-sending if it did not.
 *
 * Returns the error to report as a SPAWN FAILURE when the task could not be
 * delivered. Reporting failure is the point: an agent holding a worktree and a
 * live CLI that was never told what to do is worse than no agent at all, because
 * it looks exactly like one that is working.
 */
async function submitTask(
    runtime: AgentRuntime,
    signal?: AbortSignal,
): Promise<{ ok: true } | { ok: false; error: string }> {
    const label = launchCliInfo(runtime.ref.cli)?.label ?? runtime.ref.cli;
    for (let attempt = 0; attempt <= SUBMIT_RETRIES; attempt += 1) {
        if (signal?.aborted) return { ok: false, error: 'Cancelled while the task was being submitted.' };
        if (!runtime.active) {
            return { ok: false, error: `${label} exited before its task could be submitted.` };
        }
        let bracketed: boolean;
        try {
            // 🔴 paste() for CONTENT + key() for the keypress, never
            // write(text + '\r') — both land in ONE read() and an Ink TUI reads a
            // large single read as a paste, so the '\r' becomes a literal newline
            // and the task is never submitted.
            //
            // 🔴 Both BOUNDED + abort-raced. This exact paste is the await that
            // wedged live (see raceTimeout's note): with no deadline the spawn
            // hung forever and Stop was inert. On TIMED_OUT the spawn fails with
            // a message that names the wedge — a reported failure the batch can
            // walk past beats a silent forever-hang.
            const pasted = await raceTimeout(
                runtime.session.paste(`${runtime.ref.task}${LAUNCH_TASK_FOOTER}`),
                INPUT_WRITE_TIMEOUT_MS,
                signal,
            );
            if (pasted === ABORTED) return { ok: false, error: 'Cancelled while the task was being submitted.' };
            if (pasted === TIMED_OUT) {
                return {
                    ok: false,
                    error: `${label} did not accept its task — writing to its terminal timed out after ${Math.round(
                        INPUT_WRITE_TIMEOUT_MS / 1000,
                    )}s, so the input bridge is wedged. Its terminal is still open; if nothing responds in it, quit and reopen ChatOSS and start the agent again.`,
                };
            }
            bracketed = pasted;
            const keyed = await raceTimeout(runtime.session.key('enter'), INPUT_WRITE_TIMEOUT_MS, signal);
            if (keyed === ABORTED) return { ok: false, error: 'Cancelled while the task was being submitted.' };
            if (keyed === TIMED_OUT) {
                return {
                    ok: false,
                    error: `${label} received the task but the Enter keypress timed out after ${Math.round(
                        INPUT_WRITE_TIMEOUT_MS / 1000,
                    )}s — the input bridge is wedged. Its terminal is still open; check whether the task is sitting unsubmitted in its input box.`,
                };
            }
        } catch (error) {
            return { ok: false, error: `Could not submit the task: ${describeError(error)}` };
        }
        runtime.taskSubmittedAt = nowMs();
        runtime.bytesSinceTask = 0;
        if (await verifySubmit(runtime, signal)) return { ok: true };
        if (signal?.aborted) return { ok: false, error: 'Cancelled while the task was being submitted.' };
        // 🔴 THE WORK SIGNAL — never re-paste into a CLI that is demonstrably
        // working. OpenCode at card size wraps a task into ~18-character
        // fragments inside a 16-row viewport that scrolls the task off-screen
        // within seconds, so screen verification can legitimately miss a task
        // that WAS accepted — and re-pasting then submits the task AGAIN: the
        // live wedge showed OpenCode running the same investigation three times
        // for six minutes because each retry looked like "it never arrived".
        // MIN_WORK_BYTES of output AFTER the paste (with raw-mode active) means
        // the CLI took the input and started rendering; that is acceptance.
        if (runtime.bytesSinceTask >= MIN_WORK_BYTES) {
            runtime.ref.note =
                'Task accepted — its screen was too wrapped/scrolled to read the prompt back precisely, so verification fell back to its work output.';
            return { ok: true };
        }
        // Not on screen. `bracketed` says WHY, and it is worth keeping in the
        // message: false means the child had not taken the terminal, i.e. the
        // bytes went to the line discipline and the CLI never saw them.
        if (attempt === SUBMIT_RETRIES) {
            runtime.taskSubmittedAt = null;
            return {
                ok: false,
                error:
                    `${label} started, but never accepted its task — the prompt was sent ${
                        attempt + 1
                    } times and never appeared in its input box` +
                    (bracketed
                        ? '. Its terminal is still open: check whether it is stuck on a dialog or a model picker.'
                        : ", and the CLI still had not taken over the terminal (no bracketed-paste mode), so the text was swallowed by the shell's line discipline before it could arrive."),
            };
        }
        // Wait for the CLI to settle again before trying once more, so the retry
        // does not land in the same unfinished repaint the first one did.
        const settleBy = nowMs() + BOOT_SETTLE_MS + POLL_MS;
        while (nowMs() < settleBy) {
            if (signal?.aborted) return { ok: false, error: 'Cancelled while the task was being submitted.' };
            await sleep(POLL_MS);
        }
    }
    /* unreachable — the loop either returns ok or fails on its last attempt */
    return { ok: false, error: 'The task could not be submitted.' };
}

/**
 * Wait for a freshly-spawned CLI to be ready for its task.
 *
 * Two things can go wrong and both must be reported as a SPAWN failure rather
 * than a live-but-broken agent: the process dies immediately (almost always a
 * missing `chatoss` command — the single most common Launch setup problem), or
 * it never settles within the timeout.
 */
async function waitForBoot(
    runtime: AgentRuntime,
    signal?: AbortSignal,
): Promise<{ ok: true } | { ok: false; error: string; keepAlive?: boolean }> {
    const deadline = nowMs() + BOOT_TIMEOUT_MS;
    // When a dialog we are NOT going to answer first appeared. See the blocked
    // branch below: there is no point burning the whole boot deadline waiting for
    // a question to answer itself.
    let questionSince: number | null = null;
    while (nowMs() < deadline) {
        if (signal?.aborted) return { ok: false, error: 'Cancelled while the agent was starting.' };
        if (!runtime.active) {
            const tail = stripAnsi(runtime.session.getOutput()).trim().slice(-400);
            const died = nowMs() - runtime.ref.startedAt < INSTANT_DEATH_MS;
            // 🔴 Flavor-aware: a wrapped launch dies on a missing `chatoss`, a
            // DIRECT launch on the CLI's own binary. Naming the wrong one sends
            // the user to install the wrong thing.
            const flavor = launchCliInfo(runtime.ref.cli);
            const missingChatoss = /command not found|not recognized|no such file/i.test(tail);
            if (died && missingChatoss) {
                return flavor?.directOf
                    ? {
                          ok: false as const,
                          error:
                              `The \`${flavor.directOf}\` command is not installed, so this direct launch could not start. ${flavor.install}` +
                              (tail ? `\n\nTerminal said: ${tail}` : ''),
                      }
                    : {
                          ok: false as const,
                          error:
                              'The `chatoss` command is not installed, so no CLI could be started. Open Settings → Launch and click "Install chatoss command", then try again.' +
                              (tail ? `\n\nTerminal said: ${tail}` : ''),
                      };
            }
            // 🔴 THE ERROR MUST BE THE REAL ONE. This branch used to append the
            // CLI's INSTALL HINT to every immediate death — "Install the claude
            // CLI: npm install -g …" for a claude that WAS installed (native
            // install off PATH's npm, exit code 1 from its own trust dialog),
            // sending the user to reinstall a tool that was already there. The
            // install hint now appears ONLY in the command-not-found branch
            // above, where a missing binary is the one thing the output proves.
            // What the output DOES prove here, if anything, is a trust prompt:
            // Claude Code quits its TUI with code 1 when the prompt's "No, exit"
            // option is taken, and naming that is the difference between "your
            // CLI is broken" and "the folder-trust answer went wrong".
            const label = launchCliInfo(runtime.ref.cli)?.label ?? runtime.ref.cli;
            const exitCode = runtime.ref.exitCode ?? 'unknown';
            const atTrustGate = tail.length > 0 && looksLikeTrustGateText(tail);
            const gateNote = atTrustGate
                ? launchPolicy.alwaysTrustWorkspace
                    ? ' It quit at its folder-trust prompt: the prompt\'s default option ("No, exit") closes the CLI, and the automatic trust answer did not grant trust.'
                    : ' It quit at its folder-trust prompt: "Always trust the agent\'s worktree" is OFF in Settings → Launch, so the prompt was left for a human — and its default option ("No, exit") closes the CLI.'
                : '';
            return {
                ok: false,
                error: `${label} exited immediately (code ${exitCode}).${gateNote}${tail ? `\n\nTerminal said: ${tail}` : ''}`,
            };
        }
        // 🔴 Booted = THE CLI HAS THE TTY IN RAW MODE and has settled — see
        // BOOT_SETTLE_MS. `ptyIdle` is deliberately NOT consulted here: it is a
        // CPU-progress signal, it is true throughout a CLI's cooked-mode startup,
        // and trusting it is what pasted the task into the line discipline where
        // it was silently eaten. readScreenState also auto-answers a trust gate.
        await readScreenState(runtime);
        const producedOutput = runtime.lastOutputAt > runtime.ref.startedAt;
        const quietFor = nowMs() - runtime.lastOutputAt;
        const rawMode = await bracketedPasteOn(runtime);
        const ready = rawMode || runtime.tailAtPromptCached;
        // 🔴 A DIALOG STANDING ON SCREEN IS NOT "BOOTED", and this is the whole
        // reason Claude Code died on every spawn. Its folder-trust gate is a
        // cursor-selected list whose default row is "No, exit"; the app used to
        // call boot done here, then submitTask pasted the task and pressed Enter
        // — which answered the dialog instead of typing into an input box, and
        // the CLI quit. A prompt that readScreenState could auto-answer (the
        // trust gate, when the setting allows it) never reaches this point, so
        // anything still standing here is a question only a human or the
        // orchestrator can answer.
        const question = runtime.ref.question;
        if (question) {
            questionSince ??= nowMs();
            // Settled on the question: hand it back NOW rather than at the
            // deadline. Five agents × 45s of waiting for a dialog to answer
            // itself is four minutes of nothing.
            if (quietFor >= BOOT_SETTLE_MS) return { ok: false, keepAlive: true, error: blockedOnQuestionError(runtime, question) };
        } else {
            questionSince = null;
            if (producedOutput && ((ready && quietFor >= BOOT_SETTLE_MS) || quietFor >= BOOT_QUIET_FALLBACK_MS)) {
                return { ok: true };
            }
        }
        if (signal?.aborted) return { ok: false, error: 'Cancelled while the agent was starting.' };
        await sleep(POLL_MS);
    }
    // 🔴 The deadline with the process STILL ALIVE. The old message here said
    // "its terminal is still open — check what it is showing" while the caller
    // killed it two lines later, so there was never anything left to check. A
    // live CLI is kept and handed to the orchestrator, which can read its screen
    // and answer it; only a dead one is cleaned up.
    if (runtime.active) {
        return {
            ok: false,
            keepAlive: true,
            error: blockedOnQuestionError(runtime, runtime.ref.question),
        };
    }
    return {
        ok: false,
        error: `${launchCliInfo(runtime.ref.cli)?.label ?? runtime.ref.cli} did not finish starting within ${Math.round(
            BOOT_TIMEOUT_MS / 1000,
        )}s and is no longer running.`,
    };
}

/** The model-facing explanation for an agent that is alive but cannot start
 *  until someone answers what is on its screen. Names the tools, because the
 *  orchestrator's next move is to use them rather than to give up on the spawn. */
function blockedOnQuestionError(runtime: AgentRuntime, question: string | null): string {
    const label = launchCliInfo(runtime.ref.cli)?.label ?? runtime.ref.cli;
    const shown = question ? ` It is showing: “${question}”.` : '';
    return (
        `${label} started but is waiting on a question, so its task has NOT been sent yet.${shown} ` +
        `It is still running — read its screen with read_terminal_agent, answer the picker with ` +
        `answer_terminal_prompt (or free text with send_to_terminal_agent), and then send the task ` +
        `with send_to_terminal_agent. Do not close it and do not start a different CLI.`
    );
}

/** Create the agent's own xterm, parked off-screen. Mirrors useCodeSession's
 *  single-terminal setup, including the live theme observer (the instance
 *  outlives every view, so it cannot read the theme at mount time). */
async function createXterm(runtime: AgentRuntime, replayPrefix = ''): Promise<void> {
    // Card 5: a FRESH xterm gets a fresh write-ack watchdog. disposeDom stands
    // the watchdog down (the old terminal's pending callbacks die with it), and
    // the paint ladder's rebuild rung goes disposeDom → createXterm — without
    // this reset the watchdog stayed stood-down for the life of the card after
    // its first repair (off in exactly the scenario it was built for), while
    // the stale pending-ack counters would have judged the healthy rebuilt
    // terminal "wedged" the moment anything re-armed it.
    runtime.pendingWriteAcks = 0;
    runtime.oldestPendingWriteAt = null;
    runtime.chunksSinceOldestPending = 0;
    runtime.writeAckWatch = freshWriteAckWatch();
    runtime.writeAckStoodDown = false;
    const [{ Terminal: Xterm }, { FitAddon }] = await Promise.all([
        import('@xterm/xterm'),
        import('@xterm/addon-fit'),
    ]);
    const holder = document.createElement('div');
    holder.style.cssText =
        // 🔴 PARKED INSIDE THE VIEWPORT, NOT OFF-SCREEN — and it has to be. This used to
        // be `left:-10000px`, which is entirely outside the viewport, so xterm's
        // RenderService IntersectionObserver reported "not intersecting" and set
        // `_isPaused`. A paused renderer does not paint: every write only sets
        // `_needsFullRefresh`, and the un-pause recovery is a SINGLE `refreshRows` after
        // which `_needsFullRefresh` is cleared unconditionally — so if that one refresh
        // lands while the CLI is inside a DEC-2026 synchronized-output frame, it is
        // swallowed and never retried. A CLI that then only touches a cell or two per
        // frame (OpenCode's spinner) never triggers a full repaint again, and the
        // terminal stays frozen on the last thing painted BEFORE it was parked: the
        // `chatoss: launching …` banner, forever, while its buffer holds the real TUI.
        // Opacity and z-index do not affect IntersectionObserver (v1 is purely
        // geometric), so this is invisible to the user and visible to the observer.
        'position:fixed;left:0;top:0;opacity:0;z-index:-1;overflow:hidden;pointer-events:none;width:900px;height:520px;';
    const mount = document.createElement('div');
    mount.style.cssText = 'width:100%;height:100%;';
    holder.appendChild(mount);
    document.body.appendChild(holder);

    const readTheme = () =>
        document.documentElement.getAttribute('data-theme') === 'dark' ? TERMINAL_DARK_THEME : TERMINAL_LIGHT_THEME;
    const term = new Xterm({
        cursorBlink: true,
        fontFamily: '"SF Mono", "JetBrains Mono", "Cascadia Mono", Consolas, Menlo, monospace',
        // 🔴 The agent's OWN size, not a literal. A rebuilt xterm (the paint
        // watchdog's repair path) must come back at the size the user set with
        // the card's A−/A+ buttons, and a freshly spawned one starts at whatever
        // this user last chose for it (stored per agent; see fontSizes).
        fontSize: runtime.fontSize,
        theme: readTheme(),
    });
    const fitAddon = new FitAddon();
    term.loadAddon(fitAddon);
    term.open(mount);
    try {
        fitAddon.fit();
    } catch {
        // Not measurable yet — the attach/fit path corrects it.
    }
    // The user can type straight into any agent's terminal. Raw bytes are exactly
    // right HERE (unlike the orchestrator's send path): a keystroke from a real
    // keyboard already arrives one read at a time. BOUNDED so a wedged input
    // bridge cannot park a promise per keystroke — typing still works locally
    // (the xterm echoes it) even if the write stalls.
    term.onData((data) => {
        void raceTimeout(runtime.session.write(data), PTY_READ_TIMEOUT_MS).catch(() => {});
    });
    // 🔴 A KEY THE USER TYPES IS INPUT, exactly like the orchestrator's send:
    // it can start new work, so it re-arms the auto-merge (and a submitted line
    // opens a new round — see below).
    // Without this a follow-up typed straight into a terminal was never merged
    // (only send() re-armed), and the card kept saying "Auto-merged…" over work
    // that was not. onKey, deliberately not onData: onData also carries xterm's
    // own automatic replies to the CLI's terminal queries (device attributes,
    // DECRQM, focus reports), which are not the user doing anything.
    // Only ENTER opens a new round: a round re-arms the wake, and bumping it per
    // character would let any unrelated publish wake the orchestrator about a
    // question the user is at that very moment typing the answer to. No publish
    // here either: the round only matters at the next settle, which publishes.
    term.onKey(({ domEvent }) => {
        runtime.autoMergeArmed = true;
        if (domEvent.key === 'Enter') runtime.ref.round = (runtime.ref.round ?? 0) + 1;
    });
    const themeObserver = new MutationObserver(() => {
        term.options.theme = readTheme();
    });
    themeObserver.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });

    // Replay what already arrived before the xterm existed (the spawn's first
    // frames). This is the ONE moment replaying raw bytes is correct — the xterm
    // is brand new and has no state to corrupt.
    //
    // 🔴 `replayPrefix` carries terminal MODE the replay can no longer establish
    // on its own. The retained output is the last ~64KB, and a mode is set once,
    // at boot: an OpenCode that has been running for twenty minutes has long
    // since pushed its `?1049h` out of the window, so replaying the tail alone
    // paints an alternate-screen frame into the NORMAL buffer. rebuildXterm reads
    // the modes off the terminal it is replacing and passes them here.
    const backlog = replayPrefix + runtime.session.getOutput();
    if (backlog) term.write(backlog);

    runtime.dom = { holder, mount, term, fit: fitAddon };
    // The xterm outlives the SESSION: a merged or closed agent keeps its last
    // frame on its card (see teardown / disposeDom), so its disposal is separate
    // from the session listeners in `disposers`.
    domDisposers.set(runtime, () => {
        themeObserver.disconnect();
        term.dispose();
    });
}

/** Per-runtime xterm disposer — see createXterm for why it is not in `disposers`. */
const domDisposers = new WeakMap<AgentRuntime, () => void>();

// ── The paint watchdog ───────────────────────────────────────────────────────
// An xterm can stop PAINTING while its buffer keeps filling, permanently and
// silently. lib/terminalPaint.ts has the three gates and why only OpenCode ever
// tripped them; this half does the DOM reads and the repairs.

/** Watchdog bookkeeping, in a WeakMap rather than on AgentRuntime for the same
 *  reason screenReadTimers is: the runtime interface is about the agent. */
const paintWatches = new WeakMap<AgentRuntime, PaintWatchState>();

/** One animation-frame liveness probe per card — see makeFrameLiveness. */
const frameLiveness = new WeakMap<AgentRuntime, FrameLiveness>();

/** A SEPARATE liveness probe for the write-ack watchdog. The paint watchdog
 *  and the write-ack watchdog both call alive() (which schedules one frame per
 *  call and reports whether the previous one ran); sharing one instance would
 *  let the two cadences (1s paint checks vs 400ms ticker) interleave and read
 *  each other's pending frames. Independent probes keep both verdicts clean. */
const writeAckFrames = new WeakMap<AgentRuntime, FrameLiveness>();

/**
 * Throw the xterm away and build a new one from the session's own output.
 *
 * The last rung, and the one that cannot fail for any reason internal to the old
 * terminal, because none of it survives. Same move HeadlessTerminal.replaceWith
 * makes for the screen mirror — rebuild from truth rather than try to talk a
 * wedged object back into working.
 */
async function rebuildXterm(runtime: AgentRuntime): Promise<void> {
    const old = runtime.dom;
    if (!old) return;
    // 🔴 A REPAIR MUST NEVER LEAVE THE CARD WITH LESS THAN IT HAD, and this rung
    // could. It disposes the old terminal FIRST and rebuilds from the session's
    // retained output — so if that output is empty, the card is replaced by a
    // blank one, PERMANENTLY: an empty buffer reads as "not stale"
    // (paintIsStale returns false on an empty buffer), so the watchdog never
    // fires again, and even if it did the ladder is already exhausted. That is
    // exactly the report — a card that was showing its TUI and then went black
    // and stayed black while its siblings kept painting. A stale frame is bad;
    // a blank card that can never recover is worse, so when the replay has
    // nothing in it we keep the terminal we have and stop here. The ladder is
    // spent either way, so this costs no other repair.
    try {
        if (rebuildWouldBlank(runtime.session.getOutput(), readBufferRows(old.term))) return;
    } catch {
        // Cannot read the old buffer: fall through and rebuild — a terminal that
        // will not answer is exactly the case this rung exists for.
    }
    // Where the card had it, so the new one lands in the same place. Parked in
    // the holder is a valid answer: the card will re-attach on its next render.
    const host = old.mount.parentElement === old.holder ? null : old.mount.parentElement;
    // 🔴 Read the MODES off the terminal being replaced. The replay is only the
    // retained tail, which for a long-running CLI no longer contains the boot
    // sequence that put it on the alternate screen — replaying without this
    // paints OpenCode's frame into the normal buffer, which looks like a second,
    // weirder bug.
    let prefix = '';
    try {
        if (old.term.buffer.active.type === 'alternate') prefix += '\x1b[?1049h';
    } catch {
        /* a wedged terminal may not answer; the replay is still better than nothing */
    }
    disposeDom(runtime);
    await createXterm(runtime, prefix);
    const dom = runtime.dom;
    if (dom && host) {
        host.appendChild(dom.mount);
        try {
            dom.fit.fit();
        } catch {
            /* the attach/fit path corrects it on the next render */
        }
    }
}

/** Apply one rung of the ladder. */
function repairPaint(runtime: AgentRuntime, step: PaintRepairStep): void {
    const dom = runtime.dom;
    if (!dom) return;
    if (step === 'rebuild') {
        void rebuildXterm(runtime).catch(() => {
            /* a failed rebuild leaves the old card; the ladder is exhausted anyway */
        });
        return;
    }
    if (step === 'ungate') ungateRenderer(dom.term);
    try {
        dom.term.refresh(0, dom.term.rows - 1);
    } catch {
        /* nothing to do but let the next tick escalate */
    }
}

/**
 * One watchdog tick for one attached card: read what is painted, compare it with
 * what the buffer holds, repair if they have disagreed twice running.
 */
function checkPaint(runtime: AgentRuntime): void {
    // 🔴 A hidden document cannot paint AT ALL — animation frames stop — so every
    // card reads stale and every repair is guaranteed to fail. Without this the
    // ladder would run itself down to `rebuild` behind the user's back, throwing
    // away each agent's scrollback (the replay is only the retained ~64KB) to fix
    // nothing. The check resumes the moment the window is visible, which is the
    // only moment its answer matters.
    if (typeof document !== 'undefined' && document.hidden) return;
    // 🔴 And `document.hidden` is NOT enough. macOS suspends animation frames for
    // a window that is merely NOT FRONTMOST, where `hidden` stays false — so a
    // healthy card reads `painted=0` against a full buffer, measured live inside
    // the app on a terminal that painted correctly the instant the window came
    // forward, with no repair. Judging it there ran the ladder down to `rebuild`
    // every couple of seconds for as long as the window stayed in the background,
    // and each rebuild resets the card to its replayed backlog — a card stuck on
    // its `chatoss: launching …` banner while the CLI behind it worked fine.
    // Nothing has painted because nothing COULD; that is not staleness.
    const frames = frameLiveness.get(runtime) ?? makeFrameLiveness();
    frameLiveness.set(runtime, frames);
    if (!frames.alive()) {
        paintWatches.set(runtime, freshPaintWatch());
        return;
    }
    const dom = runtime.dom;
    if (!dom) return;
    // 🔴 A card with no layout box cannot be judged, and judging it anyway is how
    // a healthy terminal gets rebuilt. Switching the terminals view (grid ⇄ split
    // ⇄ list) and dragging a card's size both put a mount through frames where it
    // measures 0 — the renderer has nowhere to paint, so the read comes back
    // empty against a full buffer, which is indistinguishable from the real
    // failure. Same reasoning as the frame-liveness check above: nothing has
    // painted because nothing COULD.
    const box = dom.mount.getBoundingClientRect();
    if (box.width < 1 || box.height < 1) {
        paintWatches.set(runtime, freshPaintWatch());
        return;
    }
    const sample = readPaintSample(dom.term, dom.mount);
    if (!sample) return;
    const decision = advancePaintWatch(paintWatches.get(runtime) ?? freshPaintWatch(), sample);
    paintWatches.set(runtime, decision.state);
    if (decision.repair) repairPaint(runtime, decision.repair);
}

/**
 * Drop the agent's xterm and its off-screen holder. Called when the CARD goes
 * away (reaped, dismissed, its conversation deleted, the hook unmounted) — never
 * merely because the process did: a finished agent's screen is its report.
 */
function disposeDom(runtime: AgentRuntime): void {
    // Card 5: the xterm is going away — its pending write callbacks die with
    // it, so the watchdog must never judge them wedged.
    runtime.writeAckStoodDown = true;
    const dispose = domDisposers.get(runtime);
    if (dispose) {
        domDisposers.delete(runtime);
        try {
            dispose();
        } catch {
            /* a half-initialised xterm can throw on dispose; the holder goes regardless */
        }
    }
    runtime.dom?.holder.remove();
    runtime.dom = null;
}

/**
 * Stop listening and (optionally) kill the PTY. Leaves the ref in place so the
 * card can still show what the agent did — and leaves the XTERM in place too:
 * a merged or closed agent's last frame is its final report, and a card whose
 * terminal went blank the moment it finished was the single most confusing thing
 * on the board. The screen is dropped only when the card itself goes (disposeDom).
 */
async function teardown(runtime: AgentRuntime, opts: { kill: boolean; reason?: string }): Promise<void> {
    // Card 5: stand the write-ack watchdog down — a session being torn down
    // must never be judged wedged, and its pending acks die with the xterm.
    runtime.writeAckStoodDown = true;
    for (const dispose of runtime.disposers.splice(0)) {
        try {
            dispose();
        } catch {
            /* a disposer that throws must not block the rest */
        }
    }
    const timer = screenReadTimers.get(runtime);
    if (timer) {
        clearTimeout(timer);
        screenReadTimers.delete(runtime);
    }
    if (opts.kill) {
        try {
            // 🔴 Bounded: teardown is the LAST await on several failure paths
            // (a failed boot, a cancelled submit). A wedged kill command must not
            // turn a reported spawn failure into another forever-hang; TIMED_OUT
            // here is treated as "already gone" — the Rust-side group kill (see
            // kill_child_tree) does the real work whether we wait for it or not.
            // Card 5: the reason is the kill attribution — WHO killed the
            // session and WHY, recorded by Rust and reported by
            // terminal_session_stats.
            const killed = await raceTimeout(
                runtime.session.kill(opts.reason ?? 'teardown'),
                KILL_TIMEOUT_MS,
            );
            if (killed === TIMED_OUT || killed === ABORTED) {
                /* proceed with the teardown regardless */
            }
        } catch {
            /* already gone */
        }
    }
    runtime.active = false;
    runtime.ref.status = 'exited';
    runtime.ref.endedAt = runtime.ref.endedAt ?? nowMs();
    const waiters = runtime.waiters.splice(0);
    for (const resolve of waiters) resolve();
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Retire a going-away agent's worktree: commit whatever is in it, remove the
 * FOLDER, and keep the BRANCH unless the work is already merged.
 *
 * 🔴 Deliberately not rollbackWorktree, which also deletes the branch. The two
 * have opposite jobs: rollback undoes a worktree that was never used (a failed
 * spawn), this one retires a worktree that may hold real, unmerged work. Losing
 * an agent's only copy of its edits because its conversation was deleted is not
 * a tradeoff worth making for a tidy `git branch` — the folder is the leak, the
 * branch is cheap.
 */
async function retireWorktree(runtime: AgentRuntime): Promise<void> {
    const path = runtime.worktreePath;
    if (!path) return;
    runtime.worktreePath = null;
    // Unknown until the commit answers — so "could not tell" keeps the branch.
    let committedNewWork = true;
    try {
        const result = await gitWorktreeCommit(path, `${runtime.ref.name}: work kept when the agent was retired`, runtime.projectRoot);
        committedNewWork = result.committed;
    } catch {
        /* best effort — an uncommittable worktree still has to be unregistered */
    }
    try {
        await gitWorktreeRemove(path, true, runtime.projectRoot);
    } catch {
        return; // git refused; better a stray folder than a thrown reaper
    }
    // 🔴 `merged` only says that SOME round of this agent's work merged — the
    // auto-merge keeps the agent alive, so a later round's work can sit on the
    // branch unmerged (a follow-up in progress, a conflicted auto-merge, a
    // follow-up the user typed). Deleting on `merged` alone destroyed exactly
    // those commits when the chat was deleted; `git branch -D` does not ask. The
    // branch goes only when nothing new can be on it: nothing was just
    // committed, and nothing was sent to the agent since its last merge (a merge
    // disarms it, and every kind of new input re-arms it).
    if (runtime.ref.merged && runtime.ref.branch && !committedNewWork && !runtime.autoMergeArmed) {
        try {
            await gitDeleteBranch(runtime.ref.branch, runtime.projectRoot);
        } catch {
            /* a branch that is checked out somewhere else stays */
        }
    }
}

async function rollbackWorktree(root: string, path: string | null, branch: string | null): Promise<void> {
    if (path) {
        try {
            await gitWorktreeRemove(path, true, root);
        } catch {
            /* best effort — a half-created worktree is not worth failing the caller over */
        }
    }
    if (branch) {
        try {
            await gitDeleteBranch(branch, root);
        } catch {
            /* the branch may never have been created */
        }
    }
}
