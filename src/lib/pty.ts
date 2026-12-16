import { invoke } from '@tauri-apps/api/core';
import { hasDesktopBridge } from './desktop';

// Thin wrappers over the Rust PTY commands (src-tauri/src/pty.rs). Session ids are
// minted by Rust (uuid) and returned by ptySpawn; pass that id to the rest.
// Arg shapes mirror the command signatures: pty_spawn takes { req }, the others
// take flat args.

const requireBridge = () => {
    if (!hasDesktopBridge()) {
        throw new Error('The terminal requires the desktop app.');
    }
};

export interface PtySpawnOptions {
    cwd: string | null;
    cols: number;
    rows: number;
    shell?: string;
    /** Optional human label for the persisted sessions list (e.g. "Agent commands"). */
    label?: string;
}

export const ptySpawn = (options: PtySpawnOptions): Promise<string> => {
    requireBridge();
    return invoke<string>('pty_spawn', { req: options });
};

export const ptyWrite = (id: string, data: string): Promise<void> => invoke('pty_write', { id, data });

export const ptyResize = (id: string, cols: number, rows: number): Promise<void> =>
    invoke('pty_resize', { id, cols, rows });

export const ptyKill = (id: string, reason?: string): Promise<void> =>
    invoke('pty_kill', { id, reason: reason ?? null });

export interface AgentExecResult {
    output: string;
    exitCode: number;
    timedOut: boolean;
    cancelled: boolean;
}

// Run an agent command (captured + bounded by a timeout); when echoToPtyId is set,
// the command and its output also stream into that visible terminal. Pass an execId
// to make the run cancellable: hand the SAME id to agentKill (e.g. from the turn's
// AbortSignal) and Rust kills the child, resolving here with `cancelled: true`.
// The id is minted by the caller because this promise blocks until the command is
// done — there's no return value to mint it from before you'd need to cancel.
export const agentExec = (req: {
    command: string;
    cwd: string | null;
    echoToPtyId?: string | null;
    timeoutMs?: number;
    execId?: string;
}): Promise<AgentExecResult> => {
    requireBridge();
    return invoke<AgentExecResult>('agent_exec', { req });
};

// Request cancellation of an in-flight agentExec by its execId. Best-effort and
// fire-and-forget: it's called from an AbortSignal handler, so it must never throw.
export const agentKill = (execId: string): Promise<void> => {
    if (!hasDesktopBridge()) return Promise.resolve();
    return invoke<void>('agent_kill', { execId }).catch(() => undefined);
};

// ── Background agent commands (run_in_background) ────────────────────────────
// The foreground agentExec BLOCKS the turn until the command finishes — a long
// build stalls the agent for minutes. agentExecBackground spawns the SAME
// command (login shell, own process group, capped output capture) but returns a
// task id IMMEDIATELY; Rust emits `agent-exec-background://done` when the child
// exits, and agentExecBackgroundStatus polls the Rust registry by task id (the
// engine keeps its own in-memory registry updated from the event, and falls
// back to this when a task id is unknown — e.g. after a webview reload).

export interface BackgroundExecDone {
    taskId: string;
    command: string;
    status: 'running' | 'completed' | 'timed_out' | 'cancelled' | 'failed' | 'stalled';
    output: string;
    exitCode: number | null;
    startedAtMs: number;
    /** True once Rust's stall watcher flagged the task (no output for 10m). */
    stalled: boolean;
    /** When the task last produced output (0 = never). */
    lastOutputAtMs: number;
}

export const agentExecBackground = (req: {
    command: string;
    cwd: string | null;
    echoToPtyId?: string | null;
    timeoutMs?: number;
}): Promise<string> => {
    requireBridge();
    return invoke<string>('agent_exec_background', { req });
};

export const agentExecBackgroundStatus = (taskId: string): Promise<BackgroundExecDone | null> => {
    requireBridge();
    return invoke<BackgroundExecDone | null>('agent_exec_background_status', { taskId });
};

// ── App-facing persistent PTY sessions (.aip terminal.spawn) ─────────────────
// Wrappers over the Rust AppPtyRegistry commands (src-tauri/src/pty.rs). Unlike
// ptySpawn (a login shell), terminalSpawn runs the EXACT command + args an app
// asks for, so a .aip can drive a long-running interactive CLI (codex, claude, a
// dev server, …) and stream its output live. Output is emitted as Tauri events:
//   chatoss://terminal-data/<id>   payload: base64 string chunk
//   chatoss://terminal-exit/<id>   payload: i32 exit code (null on signal/kill)
// The host-side terminalApi.spawn wires those events into onData/onExit.

export interface TerminalSpawnOptions {
    cmd: string;
    args?: string[];
    cwd?: string | null;
    cols?: number;
    rows?: number;
    /** The .aip app spawning the session — persisted with the session metadata. */
    appId?: string | null;
    /** True when the spawning app has the `background` capability — the quit
     *  flush skips these sessions (they keep running and re-attach next launch). */
    keepOnQuit?: boolean;
}

// 🔴 `cmd` is a PROGRAM NAME, and `args` are separate argv entries — never a
// shell string. The host resolves the program against an augmented PATH (+ the
// Windows executable extensions, so npm's `.cmd` shims for `npx`/`claude`/
// `codex` are found and run through cmd.exe) and passes each arg through the
// platform's own quoting rules. Do NOT pre-quote an arg here: POSIX
// single-quoting (`shellQuote` in the Code app's WorktreesPage) is meaningless
// on Windows, where cmd.exe treats `'` as an ordinary character — and there is
// no shell in this path at all. See src-tauri/src/pty.rs (spawn_argv) and
// src-tauri/src/process.rs (resolve_program).
export const terminalSpawn = (options: TerminalSpawnOptions): Promise<string> => {
    requireBridge();
    return invoke<string>('terminal_spawn', {
        req: {
            cmd: options.cmd,
            args: options.args ?? [],
            cwd: options.cwd ?? null,
            cols: options.cols ?? 80,
            rows: options.rows ?? 24,
            appId: options.appId ?? null,
            keepOnQuit: options.keepOnQuit ?? false,
        },
    });
};

// ── Coding-agent CLI launcher (terminal.spawnCodingAgent) ────────────────────
// Builds the correct auto-approval permission flags for the claude/codex CLIs
// so a sub-agent session never sits in 'manual mode' waiting for an
// edit-approval prompt. Delegates to terminalSpawn (same session semantics:
// streaming output, write/key/paste, persistence).
//
// 🔴 Cross-platform: the bare `claude` / `codex` program name is resolved by the
// HOST, not here — against an augmented PATH (a packaged GUI app inherits
// launchd's minimal PATH on macOS, so a bare `claude` is NotFound) and against
// the Windows executable extensions (both CLIs install as `.cmd` shims via npm
// there, which PATH-without-PATHEXT never finds and CreateProcessW cannot
// execute directly). Flags stay ARGV entries — never a quoted command string.

export interface CodingAgentSpawnOptions {
    /** The CLI to launch. */
    agent: 'claude' | 'codex';
    /** acceptEdits: auto-approve file edits but still ask for commands
     *  (claude --permission-mode acceptEdits / codex --full-auto).
     *  bypassPermissions: approve EVERYTHING, edits AND commands — only for
     *  trusted sub-agents.
     *  'default': no permission flag (interactive manual mode). */
    permissionMode?: 'acceptEdits' | 'bypassPermissions' | 'default';
    model?: string;
    cwd?: string | null;
    cols?: number;
    rows?: number;
    /** The .aip app spawning the session — persisted with the session metadata. */
    appId?: string | null;
    /** True when the spawning app has the `background` capability — the quit
     *  flush skips these sessions (they keep running and re-attach next launch). */
    keepOnQuit?: boolean;
    /** Extra CLI args appended after the permission/model flags. */
    extraArgs?: string[];
}

export const terminalSpawnCodingAgent = (options: CodingAgentSpawnOptions): Promise<string> => {
    const { agent, permissionMode = 'default', model, extraArgs } = options;
    const args: string[] = [];
    if (agent === 'claude') {
        // --permission-mode acceptEdits auto-approves file edits (the "Do you
        // want to make this edit?" prompts) while still asking for shell
        // commands — the safe default for a coding sub-agent.
        if (permissionMode === 'acceptEdits') args.push('--permission-mode', 'acceptEdits');
        // --dangerously-skip-permissions approves EVERYTHING (edits AND
        // commands) — for trusted sub-agents only.
        else if (permissionMode === 'bypassPermissions') args.push('--dangerously-skip-permissions');
        // 'default': no permission flag — the CLI stays in interactive manual mode.
        if (model) args.push('--model', model);
    } else if (agent === 'codex') {
        // --dangerously-bypass-approvals-and-sandbox approves everything,
        // edits AND commands — for trusted sub-agents only.
        if (permissionMode === 'bypassPermissions') args.push('--dangerously-bypass-approvals-and-sandbox');
        // --full-auto auto-approves file edits (the codex equivalent of
        // claude's acceptEdits) while still asking for commands.
        else if (permissionMode === 'acceptEdits') args.push('--full-auto');
        // 'default' means no flag.
        if (model) args.push('--model', model);
    } else {
        throw new Error('spawnCodingAgent supports "claude" and "codex" only.');
    }
    args.push(...(extraArgs ?? []));
    return terminalSpawn({
        cmd: agent,
        args,
        cwd: options.cwd ?? null,
        cols: options.cols ?? 80,
        rows: options.rows ?? 24,
        appId: options.appId ?? null,
        keepOnQuit: options.keepOnQuit ?? false,
    });
};

export const terminalWrite = (id: string, data: string): Promise<void> =>
    invoke('terminal_write', { id, data });

// ── Input fidelity (see the matching section in src-tauri/src/pty.rs) ────────
// terminalWrite is raw bytes: an app that writes text and then writes "\r" lands
// both in ONE read() by the child, and an Ink TUI (Claude Code, Codex) reads a
// large single chunk as a PASTE — so the \r becomes a literal newline in the
// input box and the task is never submitted. terminalKey guarantees the key
// arrives as its OWN read; terminalPaste brackets the payload when (and only
// when) the child has bracketed-paste mode on. Neither is expressible from app
// code, which can't force a read boundary and can't see the child's mode set.

/** Semantic key names terminalKey accepts. Rust owns the name → bytes mapping
 *  (pty.rs key_bytes); this union is the documented surface. */
export type TerminalKeyName =
    | 'enter'
    | 'up'
    | 'down'
    | 'left'
    | 'right'
    | 'escape'
    | 'tab'
    | 'shift+tab'
    | 'backspace'
    | 'delete'
    | 'home'
    | 'end'
    | 'pageup'
    | 'pagedown'
    | 'space'
    | 'ctrl+c'
    | 'ctrl+d'
    | 'ctrl+u';

export interface TerminalModes {
    /** The child has bracketed-paste mode (DECSET ?2004) enabled. */
    bracketedPaste: boolean;
}

/** Send one semantic keypress, delivered as an isolated read (see above).
 *  Rejects on an unknown key name.
 *
 *  🔴 NAMED keys only. pty.rs's key_bytes maps the TerminalKeyName set and
 *  returns `unknown key name: 3` for a bare character, so answering a numbered
 *  menu cannot go through here for the digit itself — terminalPromptDetect's
 *  sendPromptAnswer falls back to a one-character terminalWrite (which is what a
 *  keypress is on the wire) and still sends the Enter through terminalKey, as its
 *  own isolated read. Never answer a menu with terminalPaste: a bracketed paste
 *  is read as TEXT by an Ink TUI, so the key the menu listens for never arrives. */
export const terminalKey = (id: string, key: TerminalKeyName | string): Promise<void> =>
    invoke('terminal_key', { id, key });

/** Paste text as CONTENT. Resolves true if it was wrapped in bracketed-paste
 *  markers (the child had ?2004 on), false if it was written through as-is. */
export const terminalPaste = (id: string, text: string): Promise<boolean> =>
    invoke<boolean>('terminal_paste', { id, text });

/** The child's currently-observed terminal modes. */
export const terminalModes = (id: string): Promise<TerminalModes> =>
    invoke<TerminalModes>('terminal_modes', { id });

export const terminalResize = (id: string, cols: number, rows: number): Promise<void> =>
    invoke('terminal_resize', { id, cols, rows });

// `reason` is the card-5 kill attribution: WHO is killing the session and why
// (e.g. "reaper: conversation deleted", "close_terminal_agent: stuck"). Rust
// records it in terminal_kills and terminal_session_stats reports it.
export const terminalKill = (id: string, reason?: string): Promise<void> =>
    invoke('terminal_kill', { id, reason: reason ?? null });

// ── Terminal session diagnostics (postmortem card 5) ────────────────────────
// terminal_session_stats answers "what does the terminal think is happening?"
// for any session id: chunks, bytes, write-acks, painted rows, DEC modes, and
// kill attribution. terminal_report_stats is the webview's half — only it owns
// the xterm, so only it knows how many rows painted and how many write
// callbacks are pending.

export interface TerminalKillAttribution {
    reason: string;
    caller: string | null;
    atMs: number;
}

export interface TerminalSessionStats {
    id: string;
    live: boolean;
    kind: string;
    chunksReceived: number;
    totalBytes: number;
    lastChunkAgeMs: number | null;
    writeAcksPending: number;
    paintedRows: number;
    bufferRows: number;
    renderStatsAgeMs: number;
    activeDecModes: number[];
    kill: TerminalKillAttribution | null;
    exitCode: number | null;
}

export const terminalSessionStats = (id: string): Promise<TerminalSessionStats> =>
    invoke<TerminalSessionStats>('terminal_session_stats', { id });

/** Report the webview's render telemetry for one session (throttled by the
 *  caller). Best-effort: a report racing the session's exit is dropped by
 *  Rust, never an error. */
export const terminalReportStats = (
    id: string,
    stats: { paintedRows: number; bufferRows: number; pendingWriteAcks: number },
): Promise<void> =>
    invoke('terminal_report_stats', {
        id,
        paintedRows: stats.paintedRows,
        bufferRows: stats.bufferRows,
        pendingWriteAcks: stats.pendingWriteAcks,
    });

// ── Session state: busy vs waiting for input ─────────────────────────────────
// 🔴 NOT OBSERVABLE ON EVERY PLATFORM. The host reads the PTY's foreground
// process group (tcgetpgrp) and samples that process's CPU time — a unix-only
// primitive. Windows has no cheap equivalent, and the old shape reported
// `{ busy: false }` there, which every caller reads as "idle, the agent's turn
// is done": an orchestrator app polling isWaitingForInput() on Windows would
// conclude each sub-agent finished the moment it started. So the state is a
// DISCRIMINATED UNION on `support` — reading `busy` without narrowing is a type
// error, which is the point. On an unsupported platform, fall back to your own
// heuristic (output silence, a prompt regex) instead of trusting a lie.

/** A session's observed busy/waiting state (unix: the foreground process group). */
export interface ObservedTerminalState {
    support: 'observed';
    busy: boolean;
    /** The foreground process group leader's name ('' when nothing owns it). */
    foregroundProcess: string;
}

/** This platform cannot observe the state (Windows). Carries no busy/idle
 *  information at all — it is NOT "idle". */
export interface UnsupportedTerminalState {
    support: 'unsupported';
}

export type TerminalState = ObservedTerminalState | UnsupportedTerminalState;

/** On-demand read of a session's busy/waiting state (isWaitingForInput). */
export const terminalState = (id: string): Promise<TerminalState> =>
    invoke<TerminalState>('terminal_state', { id });

/**
 * The `isWaitingForInput()` answer for a state: `true` when the session is
 * waiting on input (the turn is done), `false` when it is working, and the
 * literal `'unsupported'` when this platform cannot tell — callers MUST handle
 * that third case rather than treating it as `true`.
 */
export const waitingFromState = (state: TerminalState): boolean | 'unsupported' =>
    state.support === 'unsupported' ? 'unsupported' : !state.busy;

// ── Persistent terminal sessions (survive window close + app restart) ────────
// Every spawned session (ptySpawn's login shell AND terminalSpawn's app command)
// records metadata + output history in SQLite (Rust db.rs terminal_sessions /
// terminal_output), so a session's history survives a full app restart. Window
// close no longer kills PTYs (main.rs), so a session keeps running while the
// app process lives; list/attach/kill let the UI show past sessions and
// re-attach to live ones.

export interface TerminalSessionMeta {
    id: string;
    command: string;
    cwd: string | null;
    appId: string | null;
    /** 'shell' (ptySpawn login shell) or 'command' (terminalSpawn) — which
     *  event channel + write/resize/kill bridge to use on re-attach. */
    kind: 'shell' | 'command';
    label: string | null;
    createdAt: number;
    lastActiveAt: number;
    /** null = no exit recorded (running, or interrupted by a previous run's
     *  teardown); -1 = killed/interrupted. */
    exitCode: number | null;
    /** True when the process is still alive in THIS run. */
    live: boolean;
}

export interface AttachedTerminalSession extends TerminalSessionMeta {
    /** base64 of the full output history (everything so far for live sessions;
     *  the complete persisted log for previous-run sessions). */
    output: string;
}

/** All persisted sessions, newest first — including previous-run sessions. */
export const listTerminalSessions = (): Promise<TerminalSessionMeta[]> => {
    requireBridge();
    return invoke<TerminalSessionMeta[]>('list_terminal_sessions');
};

/** Re-attach to a session by id. Live sessions return their history so far with
 *  `live: true` — subscribe to the session's event channel to keep streaming.
 *  Previous-run sessions return the persisted history with `live: false`. */
export const attachTerminalSession = (id: string): Promise<AttachedTerminalSession> => {
    requireBridge();
    return invoke<AttachedTerminalSession>('attach_terminal_session', { id });
};

/** Explicit cleanup: kill the live process (if any) and delete the persisted
 *  metadata + output log. */
export const killTerminalSession = (id: string): Promise<void> => {
    requireBridge();
    return invoke('kill_terminal_session', { id });
};
