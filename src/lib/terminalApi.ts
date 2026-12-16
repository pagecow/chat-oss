// The Global Terminal API — request user-approved access to the local PC
// terminal. Reuses the existing PTY bridge (lib/pty.ts).
//
// terminalApi.requestSession({ appId, justification }) → approval prompt
// (built-ins pre-approved; external apps prompted citing capability 'terminal').
// On approval, returns a session handle with write/resize/kill + onOutput.
//
// terminalApi.exec(command, opts) — one-shot captured run (wraps agentExec).
//
// Terminal = FULL MACHINE ACCESS. The approval prompt says so. The companion
// File API (lib/fileApi.ts) covers structured file read/write/save; terminal
// stays focused on running things.
//
// See docs/architecture.md §2.4.

import {
    ptySpawn,
    ptyWrite,
    ptyResize,
    ptyKill,
    agentExec,
    agentKill,
    terminalSpawn,
    terminalSpawnCodingAgent,
    terminalWrite,
    terminalKey,
    terminalPaste,
    terminalModes,
    terminalResize,
    terminalKill,
    terminalState,
    waitingFromState,
    listTerminalSessions as listTerminalSessionsBridge,
    attachTerminalSession as attachTerminalSessionBridge,
    killTerminalSession as killTerminalSessionBridge,
    type AgentExecResult,
    type AttachedTerminalSession,
    type TerminalKeyName,
    type TerminalModes,
    type TerminalSessionMeta,
    type TerminalState,
} from './pty';
import { requestApproval, hasAlwaysGrant } from './approvals';
import { globalDataPublish } from './globalDataStore';
import { listen } from '@tauri-apps/api/event';
import { HeadlessTerminal, type ScreenSnapshot } from './headlessTerminal';
import { detectDegenerateOutput, detectIncoherentOutput } from './degenerateDetect';
import { detectPrompt, sendPromptAnswer, type PromptAnswerDriver } from './terminalPromptDetect';
import { ABORTED, raceTimeout, TIMED_OUT } from './launchSubmit';

// Re-export the persisted-session types so consumers of the terminal API can
// import everything from one place.
export type { AttachedTerminalSession, TerminalSessionMeta } from './pty';
export type { ScreenSnapshot } from './headlessTerminal';
export type { TerminalState } from './pty';

// ── The late-approval wake-up contract (`terminal.sessionCreated`) ──────────
//
// A spawn whose caller gave up must never strand its session. The scenario:
// an orchestrator calls terminal.spawn / spawnCodingAgent, the approval prompt
// stays up, the CALLER's own await times out (its call budget is much shorter
// than the user's 5-minute answer window), the caller concludes the spawn
// failed and moves on — and then the user approves. The spawn still runs (the
// user explicitly said yes), but the only handle to the new session was the
// reply to an already-abandoned await: a live agent nobody can monitor, reattach
// to, or kill.
//
// The recovery is the same push channel the engine service uses for progress
// (`engine.progress` — globalDataPublish, ephemeral, THIS window): whenever a
// spawn that went through an approval prompt creates its session, publish a
// wake-up event on the shared data key `terminal.sessionCreated`. A caller
// subscribes with data.onChanged('terminal.sessionCreated', cb) BEFORE spawning
// and matches payloads on `approvalId` (the id approvals.pending() exposes for
// the prompt it saw). Event shape:
//
//   { approvalId, sessionId, appId, command, cwd, createdAt }
//
// Delivery is best-effort — a failed publish must never break the spawn.
//
// 🔴 The NORMAL path is unchanged: a caller still awaiting its spawn promise
// resolves with the session id exactly as before, and the event is a harmless
// duplicate for it. Polling recovery also works with no subscription: the
// session is persisted under the spawning app's id, so listSessions() /
// attachSession() / reattachSession() list it from the moment it exists.
const TERMINAL_SESSION_CREATED_KEY = 'terminal.sessionCreated';

interface SessionCreatedEvent {
    approvalId: string;
    sessionId: string;
    appId: string;
    command: string;
    cwd: string | null;
    createdAt: number;
}

/** Publish one wake-up event. Called only for spawns that actually showed (or
 *  were queued behind) an approval prompt — `approvalId` absent means the spawn
 *  short-circuited a pre-granted path, where the caller is definitionally still
 *  awaiting and the event would be pure noise. */
const publishSessionCreated = (event: SessionCreatedEvent): void => {
    try {
        globalDataPublish(TERMINAL_SESSION_CREATED_KEY, event, event.appId);
    } catch {
        // The event is a recovery aid, not a guarantee path: listSessions()
        // polling is the always-available fallback, so a failed publish is
        // non-fatal by design.
    }
};

// ── Await budgets (see scripts/check-unraced-invokes.mjs + docs/lint-guards.md) ─
// Every spawn on this surface is a Tauri IPC await, and an IPC await that never
// lands is the v1.14.3 hang class (docs/opencode-terminal-freeze-postmortem.md:
// the async paste never delivered while sync commands kept answering — nothing
// raced the await, so the turn parked forever). These budgets bound every spawn
// at the API boundary so EVERY caller is safe (Launch, TerminalHistory, .aip
// apps) — useLaunchTerminals keeps its own outer race as well, which is
// harmless: whichever deadline fires first wins.
const SPAWN_TIMEOUT_MS = 30_000;
// Bounding a prompt answer: a wedged key write must surface as "the answer
// never landed" (null) instead of parking the calling turn. Matches the
// Launch path's INPUT_WRITE_TIMEOUT_MS budget for answerPrompt.
const PROMPT_ANSWER_TIMEOUT_MS = 10_000;
// Bounding attachTerminalSessionBridge at its two OTHER call sites in this
// file (the self-healing screen rebuild and reattachTerminalSession, below):
// both are reachable straight from .aip apps via appBridge.ts's
// terminal.getScreen / terminal.reattachSession, which call straight into the
// session handle with no race of their own — so, like SPAWN_TIMEOUT_MS above,
// the bound has to live at THIS boundary for every caller to be safe, not
// just the ones (useLaunchTerminals) that happen to race it themselves too.
const ATTACH_TIMEOUT_MS = 5_000;

// ── Answering a detected prompt ──────────────────────────────────────────────
// 🔴 EVERY step of an answer is a KEYPRESS, and there is exactly ONE Enter.
// answerPrompt used to interpret an option's `keys` as "'enter'/'escape' are
// keypresses, everything else is TEXT" and ran, for a numbered Ink menu,
// `paste('3')` + `key('enter')` + `key('enter')`. A bracketed paste
// (ESC[200~3ESC[201~) is read by Ink's useInput as text, so the menu listening
// for the '3' KEY never saw it, and the second Enter landed on whatever screen
// the TUI drew after the first — confirming a prompt the user never saw. The
// send plan now lives in terminalPromptDetect.ts (buildPromptAnswer /
// sendPromptAnswer) so it is one rule with one test, and the call sites below
// only supply the driver.

/** The PromptAnswerDriver for one live terminal session.
 *  `write` is the single-CHARACTER fallback only: pty.rs's key_bytes maps named
 *  keys and rejects a bare digit, and a one-char write with no CR of its own IS
 *  a keypress on the wire (not the forbidden `write(text + '\r')` — the Enter
 *  still goes through key('enter') as its own isolated read). */
const promptAnswerDriver = (id: string): PromptAnswerDriver => ({
    key: (name: string) => terminalKey(id, name),
    write: (data: string) => terminalWrite(id, data),
});

// ── Degenerate-output accumulator for PTY streams ───────────────────────────
// Reuses the chat stream's degenerate detector (detectDegenerateOutput +
// detectIncoherentOutput) on a rolling buffer of terminal output, so an
// orchestrator app can detect a CLI sub-agent that degenerated into repeated
// tokens or incoherent gibberish and kill it instead of burning quota.
const CHECK_EVERY_CHUNKS = 20;
const ROLLING_BUFFER_SIZE = 2000;

function createDegenerateAccumulator() {
    let buffer = '';
    let chunkCount = 0;
    let lastEpisode: { pattern: string; count: number; kind: 'repetition' | 'incoherent' } | null = null;
    const listeners: Array<(info: { pattern: string; count: number; kind: 'repetition' | 'incoherent' }) => void> = [];

    function feed(chunk: string) {
        buffer += chunk;
        if (buffer.length > ROLLING_BUFFER_SIZE) {
            buffer = buffer.slice(-ROLLING_BUFFER_SIZE);
        }
        chunkCount += 1;
        if (chunkCount % CHECK_EVERY_CHUNKS !== 0) return;

        // Check both heuristics on the tail of the buffer.
        const rep = detectDegenerateOutput(buffer);
        if (rep) {
            const info = { pattern: rep.pattern, count: rep.count, kind: 'repetition' as const };
            lastEpisode = info;
            listeners.forEach((cb) => cb(info));
            buffer = '';
            return;
        }
        const inc = detectIncoherentOutput(buffer);
        if (inc) {
            const info = { pattern: 'incoherent', count: inc.switches, kind: 'incoherent' as const };
            lastEpisode = info;
            listeners.forEach((cb) => cb(info));
            buffer = '';
        }
    }

    function subscribe(cb: (info: { pattern: string; count: number; kind: 'repetition' | 'incoherent' }) => void): () => void {
        listeners.push(cb);
        return () => {
            const idx = listeners.indexOf(cb);
            if (idx >= 0) listeners.splice(idx, 1);
        };
    }

    function getInfo(): { pattern: string; count: number; kind: 'repetition' | 'incoherent' } | null {
        return lastEpisode;
    }

    return { feed, subscribe, getInfo };
}

// ── Types ────────────────────────────────────────────────────────────────────

export interface TerminalSession {
    id: string;
    /** Write data to the terminal's stdin. */
    write: (data: string) => Promise<void>;
    /** Resize the terminal PTY. */
    resize: (cols: number, rows: number) => Promise<void>;
    /** Kill the terminal session. `reason` is the card-5 kill attribution. */
    kill: (reason?: string) => Promise<void>;
    /** Subscribe to output events. Returns an unsubscribe function. */
    onOutput: (callback: (data: string) => void) => () => void;
}

/**
 * A persistent PTY session for a .aip app (terminal.spawn). Unlike the
 * one-shot exec, this stays alive for minutes/hours: spawn an arbitrary
 * command (codex, claude, npm run dev, …) attached to a PTY, stream its
 * output live via onData, feed it stdin via write, resize/kill it, and run
 * several concurrently. The PTY master + child live in Rust (AppPtyRegistry);
 * this is the host-side handle the bridge returns.
 */
export interface AppTerminalSession {
    /** The Rust-minted session id (uuid). */
    id: string;
    /** Write data to the session's stdin (the PTY master). RAW: the bytes go out
     *  immediately with no read-boundary handling. To drive an interactive TUI,
     *  prefer paste() for text and key() for keystrokes (see below). */
    write: (data: string) => Promise<void>;
    /** Send ONE semantic keypress ('enter', 'up', 'ctrl+c', …), guaranteed to
     *  reach the child as its own read() rather than folded into the text written
     *  before it. THE BUG THIS FIXES: write(text) + write('\r') arrive in one
     *  read(); an Ink TUI (Claude Code, Codex) treats a large single read as a
     *  PASTE, so that '\r' becomes a literal newline in the input box and the
     *  task is never submitted. Rejects on an unknown key name. */
    key: (name: TerminalKeyName | string) => Promise<void>;
    /** Paste text as CONTENT rather than keystrokes. Wrapped in bracketed-paste
     *  markers when — and only when — the child has DECSET ?2004 on; resolves
     *  true if it was bracketed. Only the host can see that mode, so only the
     *  host can decide (bracketing a child that has it off types literal
     *  "[200~" into the input box). Inside brackets, newlines stay literal, so a
     *  multi-line prompt arrives whole instead of submitting line by line. */
    paste: (text: string) => Promise<boolean>;
    /** The child's currently-observed terminal modes — mostly a window into what
     *  paste() will do when driving an unfamiliar CLI. */
    modes: () => Promise<TerminalModes>;
    /** Resize the session's PTY. */
    resize: (cols: number, rows: number) => Promise<void>;
    /** Kill the session and clean up. `reason` is the card-5 kill attribution
     *  (who is killing it and why) — recorded by Rust and reported by
     *  terminal_session_stats. */
    kill: (reason?: string) => Promise<void>;
    /** Subscribe to OUTPUT chunks (base64-decoded to a string) as they arrive.
     *  Returns an unsubscribe function. The PTY emits base64 so multi-byte
     *  UTF-8 / box-drawing bytes that straddle a read boundary aren't corrupted.
     *  The callback's second arg is a monotonically increasing sequence number
     *  for this chunk — pass it to getOutput({ since }) to read only what
     *  arrived after that point. */
    onData: (callback: (chunk: string, seq: number) => void) => () => void;
    /** Subscribe to the EXIT event. Fires once with the exit code (null when the
     *  child was killed by a signal or its status couldn't be determined).
     *  Returns an unsubscribe function. */
    onExit: (callback: (code: number | null) => void) => () => void;
    /** Get the accumulated output so far (everything the PTY has emitted since
     *  spawn, up to the last ~64KB — older content is trimmed from the front).
     *  Pass { since: seq } (a sequence number from onData) to get only the
     *  output that arrived after that chunk. Lets an AI agent read the current
     *  terminal state at any time without having to subscribe to onData from
     *  the very first chunk. */
    getOutput: (opts?: { since?: number }) => string;
    /** The current VISIBLE screen (what a user would see right now), rendered
     *  by a headless xterm the host feeds every output chunk through — ANSI
     *  cursor moves, clears, and colors are interpreted, so an orchestrator app
     *  reads the real screen instead of scraping raw escape sequences. */
    getScreen: () => Promise<ScreenSnapshot>;
    /** Just the cursor position (0-based x/y within the grid). */
    getCursor: () => Promise<{ x: number; y: number }>;
    /** Is the session's foreground process waiting for input (the shell at the
     *  prompt, or a REPL blocked on a tty read)? The "is the agent's turn done"
     *  signal — observed from the PTY's foreground process group, not guessed
     *  from silence timers.
     *
     *  🔴 Resolves to the literal `'unsupported'` on a platform where the host
     *  cannot observe the foreground process group (Windows — there is no
     *  tcgetpgrp). That is NOT "idle": a caller must branch on it and fall back
     *  to its own heuristic, which is why the type is not plain `boolean`. */
    isWaitingForInput: () => Promise<boolean | 'unsupported'>;
    /** Subscribe to busy/waiting state CHANGES. Fires with the discriminated
     *  TerminalState ({ support: 'observed', busy, foregroundProcess } or
     *  { support: 'unsupported' }) whenever the host's poller observes a
     *  transition. Returns an unsubscribe function. */
    onStateChange: (callback: (state: TerminalState) => void) => () => void;
    /** 🔴 Fires when the session's output degenerates into repeated-token or
     *  incoherent-gibberish loops (the same detector as the chat stream, applied
     *  to the terminal's PTY output). Fires ONCE per degenerate episode (the
     *  accumulator resets after firing so a second episode can fire again).
     *  An orchestrator app should kill the session when this fires instead of
     *  letting it burn quota streaming garbage. Returns an unsubscribe function. */
    onDegenerateOutput: (callback: (info: { pattern: string; count: number; kind: 'repetition' | 'incoherent' }) => void) => () => void;
    /** 🔴 Returns the last detected degenerate episode, or null if none detected.
     *  One-shot read — does not subscribe. */
    getDegenerateInfo: () => { pattern: string; count: number; kind: 'repetition' | 'incoherent' } | null;
    /** 🔴 Answer a live multiple-choice prompt: reads the current screen, detects
     *  a prompt (terminalPromptDetect), sends the chosen option's keys, and
     *  returns the option label or null when no prompt is live. */
    answerPrompt: (optionIndex: number) => Promise<string | null>;
}

/**
 * The late-approval wake-up event, published by the HOST on the shared data key
 * `terminal.sessionCreated` whenever an approval-gated spawn creates its session
 * (see TERMINAL_SESSION_CREATED_KEY above). A caller recovers a spawn it already
 * stopped awaiting by matching payloads on `approvalId` — the id
 * `approvals.pending()` exposes for the prompt it saw — then
 * `reattachSession(sessionId)` for a live handle. Ephemeral, this-window-only:
 * subscribe BEFORE spawning (the engine.progress rule). The normal path is
 * unchanged — a still-awaiting caller gets the id from its promise and can
 * ignore the redundant event.
 */
export interface TerminalSessionCreatedEvent {
    approvalId: string;
    sessionId: string;
    appId: string;
    command: string;
    cwd: string | null;
    createdAt: number;
}

export interface ExecOptions {
    /** Working directory. null = home dir. */
    cwd?: string | null;
    /** Timeout in ms. Default: 30000. */
    timeoutMs?: number;
    /** AbortSignal to cancel the run. */
    signal?: AbortSignal;
}

// ── Session management ───────────────────────────────────────────────────────

/** Track execIds for cancellation. */
const execIdCounter = { current: 0 };

/**
 * Request a terminal session. External apps get an approval prompt; built-ins
 * are pre-approved. Returns a session handle or null if denied.
 */
export const requestTerminalSession = async (params: {
    appId: string;
    appName: string;
    justification: string;
    builtIn?: boolean;
    cwd?: string | null;
    cols?: number;
    rows?: number;
}): Promise<TerminalSession | null> => {
    const { appId, appName, justification, builtIn, cwd = null, cols = 80, rows = 24 } = params;

    // Approval gate (built-ins short-circuit).
    if (!builtIn) {
        const alreadyGranted = await hasAlwaysGrant(appId, 'terminal');
        if (!alreadyGranted) {
            const decision = await requestApproval({
                appId,
                appName,
                capability: 'terminal',
                what: 'Run commands on your computer terminal',
                why: justification,
            });
            if (decision === 'denied') return null;
        }
    }

    // Bounded (the v1.14.3 hang class: an unraced spawn invoke can park the
    // calling app forever — see the SPAWN_TIMEOUT_MS note above).
    const id = await raceTimeout(ptySpawn({ cwd, cols, rows }), SPAWN_TIMEOUT_MS);
    if (id === ABORTED || id === TIMED_OUT) {
        throw new Error(
            `Starting a terminal timed out after ${Math.round(SPAWN_TIMEOUT_MS / 1000)}s — the terminal bridge is not responding. Quitting and reopening ChatOSS usually clears it.`,
        );
    }

    return {
        id,
        write: (data: string) => ptyWrite(id, data),
        resize: (c: number, r: number) => ptyResize(id, c, r),
        kill: () => ptyKill(id),
        onOutput: (callback: (data: string) => void) => {
            // The Rust side emits 'pty-output' events tagged with the session id.
            let unlisten: (() => void) | undefined;
            void (async () => {
                unlisten = await listen<{ id: string; data: string }>('pty-output', (event) => {
                    if (event.payload.id === id) {
                        callback(event.payload.data);
                    }
                });
            })();
            return () => {
                unlisten?.();
            };
        },
    };
};

/**
 * Run a one-shot captured command. External apps get an approval prompt;
 * built-ins are pre-approved. Returns the output, exit code, and timeout flag.
 */
export const execCommand = async (
    command: string,
    params: {
        appId: string;
        appName: string;
        justification: string;
        builtIn?: boolean;
        /** Command prefixes the app declared in its manifest and the user
         *  approved at install/update — these run WITHOUT a runtime prompt.
         *  Undeclared prefixes prompt (scoped to the first token). */
        preApprovedPrefixes?: string[];
    },
    opts?: ExecOptions,
): Promise<AgentExecResult | null> => {
    const { appId, appName, justification, builtIn, preApprovedPrefixes } = params;

    // Approval gate — scoped to the command's FIRST TOKEN ("git", "node", …),
    // so "Allow always" grants that program to this app, not the whole shell.
    // An app running "git status" forever never gets a silent "rm" pass.
    // Manifest-declared prefixes were already disclosed + approved at install,
    // so they skip the runtime prompt entirely (the complete-version flow:
    // install consent covers the declared set, runtime consent covers the rest).
    if (!builtIn) {
        const prefix = command.trim().split(/\s+/)[0] || 'command';
        const declared = (preApprovedPrefixes ?? []).includes(prefix);
        if (!declared) {
            const alreadyGranted = await hasAlwaysGrant(appId, 'terminal', prefix);
            if (!alreadyGranted) {
                const decision = await requestApproval({
                    appId,
                    appName,
                    capability: 'terminal',
                    scope: prefix,
                    what: `Run command: ${command.slice(0, 80)}${command.length > 80 ? '…' : ''}`,
                    why: justification,
                });
                if (decision === 'denied') return null;
            }
        }
    }

    execIdCounter.current += 1;
    const execId = `appexec-${execIdCounter.current}`;

    // Wire up cancellation.
    if (opts?.signal) {
        opts.signal.addEventListener(
            'abort',
            () => {
                void agentKill(execId);
            },
            { once: true },
        );
    }

    return agentExec({
        command,
        cwd: opts?.cwd ?? null,
        timeoutMs: opts?.timeoutMs ?? 30_000,
        execId,
    });
};

// ── Shared per-session wiring (used by all three session builders) ──────────

/**
 * The guarded chunk feed. One Tauri event listener per session drives EVERYTHING
 * JS-side about that session — the output buffer, the headless screen, the
 * degenerate detector, and the subscribers — so an exception anywhere in that
 * callback kills the feed for the session's whole life while the Rust reader
 * keeps persisting the real stream to disk. That is precisely the live wedge
 * observed on OpenCode agents: the CLI accepted its task and worked (the
 * persisted stream held the whole TUI), while every app-side screen read came
 * back empty. Each step is therefore guarded: a bad chunk costs one skipped
 * step, never the feed.
 */
const wireTerminalDataFeed = (
    dataEvent: string,
    id: string,
    bufferAppend: (chunk: string) => number,
    screenWrite: (chunk: string) => void,
    degenFeed: ((chunk: string) => void) | undefined,
    dataCallbacks: Set<(chunk: string, seq: number) => void>,
): void => {
    // One decoder for the LIFE OF THE FEED — see makeChunkDecoder. Created out
    // here, not per event, because that is the entire point: it carries the
    // partial bytes of a character split across two PTY reads into the next one.
    const decodeChunk = makeChunkDecoder();
    void (async () => {
        try {
            await listen<string>(dataEvent, (event) => {
                let chunk: string;
                let seq: number;
                try {
                    chunk = decodeChunk(event.payload);
                    seq = bufferAppend(chunk);
                } catch {
                    return;
                }
                try {
                    screenWrite(chunk);
                } catch {
                    /* one unparseable chunk must not stop the feed */
                }
                if (degenFeed) {
                    try {
                        degenFeed(chunk);
                    } catch {
                        /* the detector is advisory */
                    }
                }
                for (const callback of dataCallbacks) {
                    try {
                        callback(chunk, seq);
                    } catch {
                        /* one throwing subscriber must not stop the others, or the buffer */
                    }
                }
            });
        } catch (error) {
            console.warn('[chatoss] terminal output stream unavailable for', id, error);
        }
    })();
};

/**
 * Minimum buffered output (chars) before a BLANK screen is treated as a wedged
 * mirror worth a truth rebuild. Small enough that a real post-banner TUI always
 * qualifies; large enough that a banner-only or genuinely-empty session never
 * pays for the rebuild.
 */
const BLANK_MIRROR_RESYNC_THRESHOLD = 200;

/**
 * A self-healing screen read for live session handles. Order:
 *   1. best-effort screen() (HeadlessTerminal bounds its own write-settle wait)
 *   2. if the mirror is COMPLETELY blank while the buffer holds real output —
 *      the wedged-mirror signature — rebuild the headless terminal from the
 *      RUST-side persisted stream (the same bytes the reader thread logged,
 *      i.e. ground truth) and read that.
 * 🔴 This is the recovery for the WKWebView-only mirror wedge that no Node
 * probe reproduces: launch's boot wait, submit verification, and the read tool
 * all keep seeing what the process actually rendered, instead of an empty
 * screen, an agent falsely reported as never-having-received-its-task, and a
 * triple submission of work it had already started.
 */
const makeSelfHealingScreen = (id: string, screen: HeadlessTerminal, getOutput: () => string) => async (): Promise<ScreenSnapshot> => {
    const snap = await screen.screen();
    const blank = (snap.lines ?? []).every((line) => line.trim().length === 0);
    if (blank && getOutput().length >= BLANK_MIRROR_RESYNC_THRESHOLD) {
        try {
            // Bounded: getScreen() is exposed straight through to .aip apps
            // (appBridge.ts's terminal.getScreen calls session.getScreen()
            // with no race of its own), so this rebuild fetch — not just the
            // outer callers (useLaunchTerminals) that separately race the
            // whole call — has to be the thing that stops a wedged bridge
            // from hanging every caller. A timeout is exactly like "truth
            // unavailable": keep the mirror as-is instead of hanging.
            const truth = await raceTimeout(attachTerminalSessionBridge(id), ATTACH_TIMEOUT_MS);
            if (truth !== TIMED_OUT && truth !== ABORTED && truth?.output) {
                await screen.replaceWith(decodeWholeStream(truth.output));
            }
        } catch {
            /* truth unavailable — keep the mirror as-is */
        }
        return screen.screen();
    }
    return snap;
};

/**
 * Spawn a persistent PTY session for a .aip app (terminal.spawn). External apps
 * get an approval prompt (scoped to the command's FIRST TOKEN, like exec);
 * built-ins are pre-approved. Returns a session handle or null if denied.
 *
 * Unlike execCommand (a one-shot captured run), this keeps the process alive
 * for as long as the app wants: output streams live via onData, stdin flows in
 * via write, and the app can resize/kill it at will. Multiple sessions can run
 * concurrently (each gets its own Rust-side PTY + reader thread).
 */
export const spawnTerminalSession = async (
    command: string,
    params: {
        appId: string;
        appName: string;
        justification: string;
        builtIn?: boolean;
        /** Command prefixes the app declared in its manifest and the user
         *  approved at install/update — these run WITHOUT a runtime prompt. */
        preApprovedPrefixes?: string[];
        /** True when the app has the `background` capability — the quit flush
         *  skips these sessions (they keep running and re-attach next launch). */
        keepOnQuit?: boolean;
        /** 🔴 TEST-ONLY escape hatch (not in the .aip bridge surface): the settle
         *  timeout forwarded to requestApproval, so a unit test can bound the
         *  caller's give-up window without waiting the real 5 minutes. */
        approvalTimeoutMsForTest?: number;
    },
    opts?: {
        args?: string[];
        cwd?: string | null;
        cols?: number;
        rows?: number;
    },
): Promise<AppTerminalSession | null> => {
    const { appId, appName, justification, builtIn, preApprovedPrefixes } = params;

    // Approval gate — scoped to the command's FIRST TOKEN, same as execCommand,
    // so "Allow always" for `codex` never silently covers `rm`. Manifest-declared
    // prefixes were disclosed + approved at install and skip the runtime prompt.
    // 🔴 Captured BEFORE awaiting so a caller that gives up mid-wait still has
    // the prompt id in scope for the wake-up publish below (the late-approval
    // contract — see TERMINAL_SESSION_CREATED_KEY).
    let approvalId: string | undefined;
    if (!builtIn) {
        const prefix = command.trim().split(/\s+/)[0] || 'command';
        const declared = (preApprovedPrefixes ?? []).includes(prefix);
        if (!declared) {
            const alreadyGranted = await hasAlwaysGrant(appId, 'terminal', prefix);
            if (!alreadyGranted) {
                const decision = await requestApproval({
                    appId,
                    appName,
                    capability: 'terminal',
                    scope: prefix,
                    what: `Run command: ${command.slice(0, 80)}${command.length > 80 ? '…' : ''}`,
                    why: justification,
                    // The prompt's id — the wake-up event's correlation key.
                    onEnqueue: (promptId) => {
                        approvalId = promptId;
                    },
                    // Test-only settle bound (never set by the .aip bridge).
                    ...(params.approvalTimeoutMsForTest
                        ? { timeoutMs: params.approvalTimeoutMsForTest }
                        : {}),
                });
                if (decision === 'denied') return null;
            }
        }
    }

    // Bounded (see SPAWN_TIMEOUT_MS above — the v1.14.3 hang class).
    const id = await raceTimeout(
        terminalSpawn({
            cmd: command,
            args: opts?.args,
            cwd: opts?.cwd ?? null,
            cols: opts?.cols ?? 80,
            rows: opts?.rows ?? 24,
            appId,
            keepOnQuit: params.keepOnQuit ?? false,
        }),
        SPAWN_TIMEOUT_MS,
    );
    if (id === ABORTED || id === TIMED_OUT) {
        throw new Error(
            `Starting "${command}" timed out after ${Math.round(SPAWN_TIMEOUT_MS / 1000)}s — the terminal bridge is not responding. Quitting and reopening ChatOSS usually clears it.`,
        );
    }

    // 🔴 Late-approval wake-up (see TERMINAL_SESSION_CREATED_KEY above): the
    // caller may have stopped awaiting while the prompt was up. Published for
    // EVERY approval-gated spawn — a caller still awaiting gets its id from the
    // normal promise path and can ignore the redundant event.
    if (approvalId !== undefined) {
        publishSessionCreated({
            approvalId,
            sessionId: id,
            appId,
            command: [command, ...(opts?.args ?? [])].join(' ').trim(),
            cwd: opts?.cwd ?? null,
            createdAt: Date.now(),
        });
    }

    // Accumulate output so getOutput() can return the current terminal state
    // at any time (not just via streaming onData). Capped at ~64KB so a
    // long-running session doesn't hold an unbounded string. Each chunk also
    // gets a monotonically increasing sequence number so getOutput({ since })
    // can return only what arrived after a point the app already saw.
    const chunks: Array<{ seq: number; text: string }> = [];
    let seqCounter = 0;
    let totalLen = 0;
    const MAX_BUFFER = 65536;
    const appendToBuffer = (chunk: string): number => {
        seqCounter += 1;
        chunks.push({ seq: seqCounter, text: chunk });
        totalLen += chunk.length;
        while (totalLen > MAX_BUFFER && chunks.length > 1) {
            const dropped = chunks.shift();
            if (dropped) totalLen -= dropped.text.length;
        }
        return seqCounter;
    };
    const getOutput = (opts?: { since?: number }): string => {
        if (opts?.since === undefined) return chunks.map((c) => c.text).join('');
        // Only chunks that arrived AFTER the seq the app already saw. Chunks
        // trimmed from the front are gone — the app gets what's retained.
        const since = opts.since;
        return chunks
            .filter((c) => c.seq > since)
            .map((c) => c.text)
            .join('');
    };

    // The headless xterm the host feeds every chunk through, so getScreen() /
    // getCursor() can report the REAL visible screen (ANSI interpreted) instead
    // of raw escape sequences. Sized to the spawn and resized with the PTY.
    const screen = new HeadlessTerminal(opts?.cols ?? 80, opts?.rows ?? 24);

    // 🔴 Degenerate-output accumulator — feeds every output chunk through the
    // same degenerate detector the chat stream uses, so an orchestrator app can
    // detect a CLI sub-agent that degenerated into repeated tokens / gibberish.
    const degen = createDegenerateAccumulator();

    // onData/onExit wire the per-session Tauri events into app callbacks. The
    // Rust reader thread emits base64 chunks on chatoss://terminal-data/<id>
    // and the exit code (i32 | null) on chatoss://terminal-exit/<id>. The
    // returned unsubscribe functions stop listening; the session itself is
    // cleaned up by kill() or when the child exits (the reader thread removes
    // its own registry entry on EOF).
    // 🔴 ONE listener, registered EAGERLY, owning the buffer / screen / detector;
    // `onData` subscribers are fan-out only.
    //
    // The buffering used to live INSIDE each subscriber's listener, which had two
    // failure modes. (1) Registration is async, so everything the child emitted
    // before that subscription resolved was never buffered at all — and the output
    // that matters most arrives first: a CLI that dies instantly (a missing
    // `chatoss`, an unknown flag like the `codex --full-auto` that no longer
    // exists) writes its whole error and exits inside that window, so `getOutput()`
    // came back EMPTY for exactly the failure whose report is built from it, and
    // the user was told "exited immediately (code 2)" with no reason. (2) Two
    // subscribers meant every chunk was appended and written to the emulated
    // screen TWICE — duplicated text in getScreen(), and a doubled stream fed to
    // the degenerate detector.
    const dataCallbacks = new Set<(chunk: string, seq: number) => void>();
    // 🔴 Guarded, because this now runs at CONSTRUCTION rather than when an app
    // subscribes. `listen` needs the Tauri event bridge; on a host that cannot
    // provide it this used to fail only for a caller that had asked for output,
    // whereas an unguarded eager call rejects with nobody awaiting it — an
    // unhandled rejection thrown from a constructor. The session stays usable:
    // write/key/paste still work, getOutput() is simply empty. Every per-chunk
    // step is guarded too (wireTerminalDataFeed): one bad chunk must cost one
    // skipped step, never the whole feed — a killed feed is the "app reads an
    // empty screen while the CLI visibly works" wedge.
    wireTerminalDataFeed(
        `chatoss://terminal-data/${id}`,
        id,
        appendToBuffer,
        (chunk) => void screen.write(chunk),
        degen.feed,
        dataCallbacks,
    );
    const onData = (callback: (chunk: string, seq: number) => void): (() => void) => {
        dataCallbacks.add(callback);
        return () => {
            dataCallbacks.delete(callback);
        };
    };

    // 🔴 The EXIT is listened for EAGERLY too, for the same reason as the data
    // feed above. It used to register per subscriber, asynchronously, only when
    // an app called onExit — and a Tauri event is not buffered, so a child that
    // exited inside that window (a CLI that dies at once on a bad flag or a
    // missing binary) was never marked exited: its Launch card sat on `starting`,
    // could not be dismissed, and the boot wait ran to its deadline and then
    // reported it as "waiting on a question". The exit is recorded once, and a
    // late subscriber is told immediately.
    const exitCallbacks = new Set<(code: number | null) => void>();
    let exitRecord: { code: number | null } | null = null;
    let stopExitListen: (() => void) | undefined;
    void (async () => {
        try {
            stopExitListen = await listen<number | null>(`chatoss://terminal-exit/${id}`, (event) => {
                if (exitRecord) return;
                exitRecord = { code: event.payload };
                for (const callback of [...exitCallbacks]) {
                    try {
                        callback(event.payload);
                    } catch {
                        /* one subscriber's throw must not starve the others */
                    }
                }
                stopExitListen?.();
            });
            // The exit may have landed before `listen` handed back its unlisten.
            if (exitRecord) stopExitListen?.();
        } catch {
            /* no event bridge (tests / browser preview): onExit never fires, as before */
        }
    })();
    const onExit = (callback: (code: number | null) => void): (() => void) => {
        if (exitRecord) {
            const { code } = exitRecord;
            queueMicrotask(() => callback(code));
            return () => {};
        }
        exitCallbacks.add(callback);
        return () => {
            exitCallbacks.delete(callback);
        };
    };

    // Busy/waiting state (plan doc Phase 3): the Rust poller emits
    // chatoss://terminal-state/<id> on every transition; isWaitingForInput
    // reads the poller's cache on demand.
    const onStateChange = (callback: (state: TerminalState) => void): (() => void) => {
        let unlisten: (() => void) | undefined;
        void (async () => {
            unlisten = await listen<TerminalState>(`chatoss://terminal-state/${id}`, (event) => {
                callback(event.payload);
            });
        })();
        return () => {
            unlisten?.();
        };
    };

    return {
        id,
        write: (data: string) => terminalWrite(id, data),
        key: (name: TerminalKeyName | string) => terminalKey(id, name),
        paste: (text: string) => terminalPaste(id, text),
        modes: () => terminalModes(id),
        resize: (cols: number, rows: number) => {
            screen.resize(cols, rows);
            return terminalResize(id, cols, rows);
        },
        kill: (reason?: string) => terminalKill(id, reason),
        onData,
        onExit,
        getOutput,
        // 🔴 Self-healing: a wedged JS-side mirror must never again make a
        // working CLI read as a blank screen (the OpenCode agents that "never
        // received their task" — they had, and were mid-investigation).
        getScreen: makeSelfHealingScreen(id, screen, getOutput),
        getCursor: () => screen.cursor(),
        isWaitingForInput: () => terminalState(id).then(waitingFromState),
        onStateChange,
        onDegenerateOutput: degen.subscribe,
        getDegenerateInfo: degen.getInfo,
        answerPrompt: async (optionIndex: number): Promise<string | null> => {
            const snap = await screen.screen();
            const prompt = detectPrompt(snap.lines ?? []);
            if (!prompt) return null;
            // sendPromptAnswer owns the send plan (keypresses only, one trailing
            // Enter) and returns null for an out-of-range index. Bounded here so
            // a wedged key write resolves null ("the answer never landed")
            // instead of parking the calling turn — this boundary race is what
            // the driver awaits inside sendPromptAnswer are exempted against.
            const answered = await raceTimeout(
                sendPromptAnswer(prompt, Number(optionIndex), promptAnswerDriver(id)),
                PROMPT_ANSWER_TIMEOUT_MS,
            );
            return answered === ABORTED || answered === TIMED_OUT ? null : answered;
        },
    };
};

/**
 * Spawn a coding-agent CLI (claude / codex) for a .aip app
 * (terminal.spawnCodingAgent). Identical to spawnTerminalSession — same
 * approval gate (scoped to the command's FIRST TOKEN, which for a coding agent
 * is the agent binary itself: 'claude' or 'codex'), same live session handle —
 * except the spawn goes through terminalSpawnCodingAgent, which builds the
 * CLI's auto-approval permission flags (claude --permission-mode acceptEdits /
 * codex --full-auto, or the bypass-everything variants) so a sub-agent CLI
 * never stalls in 'manual mode' waiting for an edit-approval prompt. Returns a
 * session handle or null if denied.
 */
export const spawnCodingAgentSession = async (
    params: {
        agent: 'claude' | 'codex';
        appId: string;
        appName: string;
        justification: string;
        builtIn?: boolean;
        /** Command prefixes the app declared in its manifest and the user
         *  approved at install/update — these run WITHOUT a runtime prompt. */
        preApprovedPrefixes?: string[];
        /** True when the app has the `background` capability — the quit flush
         *  skips these sessions (they keep running and re-attach next launch). */
        keepOnQuit?: boolean;
    },
    opts?: {
        permissionMode?: 'acceptEdits' | 'bypassPermissions' | 'default';
        model?: string;
        cwd?: string | null;
        cols?: number;
        rows?: number;
        extraArgs?: string[];
    },
): Promise<AppTerminalSession | null> => {
    const { agent, appId, appName, justification, builtIn, preApprovedPrefixes } = params;

    // Approval gate — scoped to the command's FIRST TOKEN, same as
    // spawnTerminalSession; for a coding agent the first token IS the agent
    // binary ('claude' | 'codex'), so "Allow always" for `claude` never
    // silently covers `rm`. Manifest-declared prefixes were disclosed +
    // approved at install and skip the runtime prompt.
    // 🔴 Same wake-up correlation as spawnTerminalSession above.
    let approvalId: string | undefined;
    if (!builtIn) {
        const prefix = agent;
        const declared = (preApprovedPrefixes ?? []).includes(prefix);
        if (!declared) {
            const alreadyGranted = await hasAlwaysGrant(appId, 'terminal', prefix);
            if (!alreadyGranted) {
                const decision = await requestApproval({
                    appId,
                    appName,
                    capability: 'terminal',
                    scope: prefix,
                    what: `Run command: ${agent} (coding agent)`,
                    why: justification,
                    // The prompt's id — the wake-up event's correlation key.
                    onEnqueue: (promptId) => {
                        approvalId = promptId;
                    },
                });
                if (decision === 'denied') return null;
            }
        }
    }

    // Bounded (see SPAWN_TIMEOUT_MS above — the v1.14.3 hang class).
    const id = await raceTimeout(
        terminalSpawnCodingAgent({
            agent,
            permissionMode: opts?.permissionMode,
            model: opts?.model,
            cwd: opts?.cwd ?? null,
            cols: opts?.cols ?? 80,
            rows: opts?.rows ?? 24,
            appId,
            keepOnQuit: params.keepOnQuit ?? false,
            extraArgs: opts?.extraArgs,
        }),
        SPAWN_TIMEOUT_MS,
    );
    if (id === ABORTED || id === TIMED_OUT) {
        throw new Error(
            `Starting ${agent} timed out after ${Math.round(SPAWN_TIMEOUT_MS / 1000)}s — the terminal bridge is not responding. Quitting and reopening ChatOSS usually clears it.`,
        );
    }

    // 🔴 Late-approval wake-up (same contract as spawnTerminalSession above).
    if (approvalId !== undefined) {
        publishSessionCreated({
            approvalId,
            sessionId: id,
            appId,
            command: [agent, ...(opts?.extraArgs ?? [])].join(' ').trim(),
            cwd: opts?.cwd ?? null,
            createdAt: Date.now(),
        });
    }

    // ── Session handle — mirrors spawnTerminalSession exactly ──────────────
    // Accumulate output so getOutput() can return the current terminal state
    // at any time (not just via streaming onData). Capped at ~64KB so a
    // long-running session doesn't hold an unbounded string. Each chunk also
    // gets a monotonically increasing sequence number so getOutput({ since })
    // can return only what arrived after a point the app already saw.
    const chunks: Array<{ seq: number; text: string }> = [];
    let seqCounter = 0;
    let totalLen = 0;
    const MAX_BUFFER = 65536;
    const appendToBuffer = (chunk: string): number => {
        seqCounter += 1;
        chunks.push({ seq: seqCounter, text: chunk });
        totalLen += chunk.length;
        while (totalLen > MAX_BUFFER && chunks.length > 1) {
            const dropped = chunks.shift();
            if (dropped) totalLen -= dropped.text.length;
        }
        return seqCounter;
    };
    const getOutput = (opts?: { since?: number }): string => {
        if (opts?.since === undefined) return chunks.map((c) => c.text).join('');
        // Only chunks that arrived AFTER the seq the app already saw. Chunks
        // trimmed from the front are gone — the app gets what's retained.
        const since = opts.since;
        return chunks
            .filter((c) => c.seq > since)
            .map((c) => c.text)
            .join('');
    };

    // The headless xterm the host feeds every chunk through, so getScreen() /
    // getCursor() can report the REAL visible screen (ANSI interpreted) instead
    // of raw escape sequences. Sized to the spawn and resized with the PTY.
    const screen = new HeadlessTerminal(opts?.cols ?? 80, opts?.rows ?? 24);

    // 🔴 Degenerate-output accumulator (same as spawnTerminalSession).
    const degen = createDegenerateAccumulator();

    // onData/onExit wire the per-session Tauri events into app callbacks. The
    // Rust reader thread emits base64 chunks on chatoss://terminal-data/<id>
    // and the exit code (i32 | null) on chatoss://terminal-exit/<id>. The
    // returned unsubscribe functions stop listening; the session itself is
    // cleaned up by kill() or when the child exits (the reader thread removes
    // its own registry entry on EOF).
    // 🔴 ONE listener, registered EAGERLY, owning the buffer / screen / detector;
    // `onData` subscribers are fan-out only.
    //
    // The buffering used to live INSIDE each subscriber's listener, which had two
    // failure modes. (1) Registration is async, so everything the child emitted
    // before that subscription resolved was never buffered at all — and the output
    // that matters most arrives first: a CLI that dies instantly (a missing
    // `chatoss`, an unknown flag like the `codex --full-auto` that no longer
    // exists) writes its whole error and exits inside that window, so `getOutput()`
    // came back EMPTY for exactly the failure whose report is built from it, and
    // the user was told "exited immediately (code 2)" with no reason. (2) Two
    // subscribers meant every chunk was appended and written to the emulated
    // screen TWICE — duplicated text in getScreen(), and a doubled stream fed to
    // the degenerate detector.
    const dataCallbacks = new Set<(chunk: string, seq: number) => void>();
    // 🔴 Guarded, because this now runs at CONSTRUCTION rather than when an app
    // subscribes. `listen` needs the Tauri event bridge; on a host that cannot
    // provide it this used to fail only for a caller that had asked for output,
    // whereas an unguarded eager call rejects with nobody awaiting it — an
    // unhandled rejection thrown from a constructor. The session stays usable:
    // write/key/paste still work, getOutput() is simply empty. Every per-chunk
    // step is guarded too (wireTerminalDataFeed): one bad chunk must cost one
    // skipped step, never the whole feed.
    wireTerminalDataFeed(
        `chatoss://terminal-data/${id}`,
        id,
        appendToBuffer,
        (chunk) => void screen.write(chunk),
        degen.feed,
        dataCallbacks,
    );
    const onData = (callback: (chunk: string, seq: number) => void): (() => void) => {
        dataCallbacks.add(callback);
        return () => {
            dataCallbacks.delete(callback);
        };
    };

    const onExit = (callback: (code: number | null) => void): (() => void) => {
        let unlisten: (() => void) | undefined;
        void (async () => {
            unlisten = await listen<number | null>(`chatoss://terminal-exit/${id}`, (event) => {
                callback(event.payload);
            });
        })();
        return () => {
            unlisten?.();
        };
    };

    // Busy/waiting state (plan doc Phase 3): the Rust poller emits
    // chatoss://terminal-state/<id> on every transition; isWaitingForInput
    // reads the poller's cache on demand.
    const onStateChange = (callback: (state: TerminalState) => void): (() => void) => {
        let unlisten: (() => void) | undefined;
        void (async () => {
            unlisten = await listen<TerminalState>(`chatoss://terminal-state/${id}`, (event) => {
                callback(event.payload);
            });
        })();
        return () => {
            unlisten?.();
        };
    };

    return {
        id,
        write: (data: string) => terminalWrite(id, data),
        key: (name: TerminalKeyName | string) => terminalKey(id, name),
        paste: (text: string) => terminalPaste(id, text),
        modes: () => terminalModes(id),
        resize: (cols: number, rows: number) => {
            screen.resize(cols, rows);
            return terminalResize(id, cols, rows);
        },
        kill: (reason?: string) => terminalKill(id, reason),
        onData,
        onExit,
        getOutput,
        // 🔴 Self-healing: a wedged JS-side mirror must never again make a
        // working CLI read as a blank screen (the OpenCode agents that "never
        // received their task" — they had, and were mid-investigation).
        getScreen: makeSelfHealingScreen(id, screen, getOutput),
        getCursor: () => screen.cursor(),
        isWaitingForInput: () => terminalState(id).then(waitingFromState),
        onStateChange,
        onDegenerateOutput: degen.subscribe,
        getDegenerateInfo: degen.getInfo,
        answerPrompt: async (optionIndex: number): Promise<string | null> => {
            const snap = await screen.screen();
            const prompt = detectPrompt(snap.lines ?? []);
            if (!prompt) return null;
            // sendPromptAnswer owns the send plan (keypresses only, one trailing
            // Enter) and returns null for an out-of-range index. Bounded here so
            // a wedged key write resolves null ("the answer never landed")
            // instead of parking the calling turn — this boundary race is what
            // the driver awaits inside sendPromptAnswer are exempted against.
            const answered = await raceTimeout(
                sendPromptAnswer(prompt, Number(optionIndex), promptAnswerDriver(id)),
                PROMPT_ANSWER_TIMEOUT_MS,
            );
            return answered === ABORTED || answered === TIMED_OUT ? null : answered;
        },
    };
};

// ── Persistent sessions: list / re-attach / kill ────────────────────────────
// Sessions survive window close (the app process keeps running on macOS) AND a
// full app restart (metadata + output history are persisted in SQLite by the
// Rust side). listTerminalSessions shows every session — live ones from this
// run and dead ones from previous runs; reattachTerminalSession turns an id
// back into a session handle.

/** All persisted terminal sessions, newest first (live + previous-run). */
export const listTerminalSessions = (): Promise<TerminalSessionMeta[]> => listTerminalSessionsBridge();

/** Re-attach to a persisted session by id and get its metadata + full output
 *  history (base64). `live: true` means the process is still running in this
 *  app run — use reattachTerminalSession to keep streaming it. */
export const attachTerminalSession = (id: string): Promise<AttachedTerminalSession> =>
    attachTerminalSessionBridge(id);

/** Explicit cleanup: kill the live process (if any) and delete the persisted
 *  metadata + output log. */
export const killTerminalSession = (id: string): Promise<void> => killTerminalSessionBridge(id);

/**
 * Re-attach to a persisted session by id and get a session handle back.
 *
 * LIVE sessions (still running in this app run) behave exactly like a freshly
 * spawned one: onData/onExit stream from the session's event channel, and
 * write/key/paste/resize/kill drive the live process. The history emitted
 * BEFORE the attach is replayed first (from the persisted log), so the caller
 * sees the whole session, not just what happens after attach.
 *
 * PREVIOUS-RUN sessions are read-only: onData replays the persisted history
 * once, onExit fires immediately with the recorded exit code, and the input
 * methods reject. kill() still works — it deletes the persisted record.
 */
export const reattachTerminalSession = async (id: string): Promise<AppTerminalSession> => {
    // Bounded: this is exposed straight through to .aip apps as
    // window.chatoss.terminal.reattachSession (appBridge.ts), which awaits it
    // with no race of its own — a single app call into a wedged bridge must
    // surface as a rejected promise, not a hang nothing else here bounds.
    const attached = await raceTimeout(attachTerminalSessionBridge(id), ATTACH_TIMEOUT_MS);
    if (attached === TIMED_OUT || attached === ABORTED) {
        throw new Error(
            `Re-attaching to terminal session ${id} timed out after ${ATTACH_TIMEOUT_MS / 1000}s — the terminal bridge is not responding.`,
        );
    }
    const isShell = attached.kind === 'shell';

    // The event channels differ per registry: ptySpawn sessions emit
    // pty://output/<id> / pty://exit/<id>; terminalSpawn sessions emit
    // chatoss://terminal-data/<id> / chatoss://terminal-exit/<id>.
    const dataEvent = isShell ? `pty://output/${id}` : `chatoss://terminal-data/${id}`;
    const exitEvent = isShell ? `pty://exit/${id}` : `chatoss://terminal-exit/${id}`;

    const history = decodeWholeStream(attached.output);
    const chunks: Array<{ seq: number; text: string }> = [];
    let seqCounter = 0;
    let totalLen = 0;
    const MAX_BUFFER = 65536;
    const appendToBuffer = (chunk: string): number => {
        seqCounter += 1;
        chunks.push({ seq: seqCounter, text: chunk });
        totalLen += chunk.length;
        while (totalLen > MAX_BUFFER && chunks.length > 1) {
            const dropped = chunks.shift();
            if (dropped) totalLen -= dropped.text.length;
        }
        return seqCounter;
    };
    const getOutput = (opts?: { since?: number }): string => {
        if (opts?.since === undefined) return chunks.map((c) => c.text).join('');
        const since = opts.since;
        return chunks
            .filter((c) => c.seq > since)
            .map((c) => c.text)
            .join('');
    };
    // The replayed history is one chunk (seq 1) so getOutput({ since: 0 })
    // returns it; live chunks continue from seq 2.
    if (history) appendToBuffer(history);

    // The headless xterm for getScreen()/getCursor(). The persisted metadata
    // doesn't record the grid size, so default to 80x24 (the spawn default);
    // the history is replayed through it so the screen state reflects the
    // whole session, not just what arrives after attach.
    const screen = new HeadlessTerminal(80, 24);
    if (history) screen.write(history);

    // 🔴 ONE listener owning the buffer + screen; subscribers are fan-out only —
    // the same fix as the two spawn builders, for the same reason. Buffering
    // inside each subscriber's listener meant that with TWO subscribers every
    // live chunk was appended to the output buffer and written to the emulated
    // screen TWICE: duplicated text out of getOutput()/getScreen(), and a doubled
    // stream into anything reading them.
    //
    // Two things this path must NOT lose, which is why it is not a copy of the
    // spawn version. The persisted `history` is already fed to the buffer and the
    // screen ABOVE, before any subscription, so it must not be fed again here.
    // And a NON-LIVE session (from a previous app run) still replays that history
    // to each new subscriber exactly once and never listens — there is no live
    // PTY behind it.
    const dataCallbacks = new Set<(chunk: string, seq: number) => void>();
    if (attached.live) {
        // Guarded for the same reason as the spawn builders: this runs at
        // construction now, so an unguarded failure is an unhandled rejection
        // thrown from a constructor rather than an error a subscriber sees.
        wireTerminalDataFeed(
            dataEvent,
            id,
            appendToBuffer,
            (chunk) => void screen.write(chunk),
            undefined,
            dataCallbacks,
        );
    }
    const onData = (callback: (chunk: string, seq: number) => void): (() => void) => {
        if (!attached.live) {
            // Previous-run session: replay the persisted history once, then stop.
            if (history) callback(history, 1);
            return () => undefined;
        }
        dataCallbacks.add(callback);
        return () => {
            dataCallbacks.delete(callback);
        };
    };

    const onExit = (callback: (code: number | null) => void): (() => void) => {
        if (!attached.live) {
            callback(attached.exitCode);
            return () => undefined;
        }
        let unlisten: (() => void) | undefined;
        void (async () => {
            unlisten = await listen<number | null>(exitEvent, (event) => {
                callback(event.payload);
            });
        })();
        return () => {
            unlisten?.();
        };
    };

    const notLive = (what: string) => (): Promise<never> =>
        Promise.reject(
            new Error(`Cannot ${what}: this terminal session is from a previous app run and is no longer live.`),
        );

    return {
        id,
        write: attached.live
            ? (data: string) => (isShell ? ptyWrite(id, data) : terminalWrite(id, data))
            : notLive('write'),
        // key/paste/modes only exist for terminal.spawn sessions (the Rust
        // AppPtyRegistry tracks bracketed-paste there); shell sessions use write().
        key: attached.live && !isShell ? (name: TerminalKeyName | string) => terminalKey(id, name) : notLive('send keys'),
        paste: attached.live && !isShell ? (text: string) => terminalPaste(id, text) : notLive('paste'),
        modes: attached.live && !isShell
            ? () => terminalModes(id)
            : () => Promise.reject(new Error('Terminal modes are only tracked for terminal.spawn sessions.')),
        resize: attached.live
            ? (cols: number, rows: number) => {
                  screen.resize(cols, rows);
                  return isShell ? ptyResize(id, cols, rows) : terminalResize(id, cols, rows);
              }
            : notLive('resize'),
        kill: () => killTerminalSessionBridge(id),
        onData,
        onExit,
        getOutput,
        // 🔴 Self-healing (same as the spawn builders): a wedged mirror must read
        // as the persisted truth, not a blank screen. For non-live (previous-run)
        // sessions the rebuild source is the same persisted log the constructor
        // already replayed — no behavior change there; this matters for re-attachs
        // of LIVE sessions mid-flight.
        getScreen: makeSelfHealingScreen(id, screen, getOutput),
        getCursor: () => screen.cursor(),
        isWaitingForInput: () => terminalState(id).then(waitingFromState),
        onStateChange: (callback: (state: TerminalState) => void): (() => void) => {
            let unlisten: (() => void) | undefined;
            void (async () => {
                unlisten = await listen<TerminalState>(`chatoss://terminal-state/${id}`, (event) => {
                    callback(event.payload);
                });
            })();
            return () => {
                unlisten?.();
            };
        },
        onDegenerateOutput: (_cb: (info: { pattern: string; count: number; kind: 'repetition' | 'incoherent' }) => void): (() => void) => {
            // Reattached sessions don't support degenerate detection (the
            // accumulator only runs for newly-spawned sessions). No-op stub.
            return () => {};
        },
        getDegenerateInfo: () => null,
        // Gated exactly like key/paste above: answering a prompt is a sequence
        // of keypresses, and the Rust key/write commands only reach a
        // terminal.spawn session's PTY (a reattached SHELL session drives stdin
        // through ptyWrite). The screen the prompt is detected from starts as the
        // replayed history and stays current for as long as the app holds an
        // onData subscription (that is where screen.write is fed).
        answerPrompt:
            attached.live && !isShell
                ? async (optionIndex: number): Promise<string | null> => {
                      const snap = await screen.screen();
                      const prompt = detectPrompt(snap.lines ?? []);
                      if (!prompt) return null;
                      // Bounded at this boundary like every answerPrompt above —
                      // a wedged key write resolves null instead of parking.
                      const answered = await raceTimeout(
                          sendPromptAnswer(prompt, Number(optionIndex), promptAnswerDriver(id)),
                          PROMPT_ANSWER_TIMEOUT_MS,
                      );
                      return answered === ABORTED || answered === TIMED_OUT ? null : answered;
                  }
                : () => Promise.resolve(null),
    };
};

// Decode a base64 string to a UTF-8 string (the PTY emits base64 so multi-byte
// sequences that straddle a read boundary aren't corrupted before xterm decodes).
const base64ToBytes = (b64: string): Uint8Array => {
    const binary = atob(b64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
    return bytes;
};

/**
 * Decode one chunk of a session's byte stream.
 *
 * 🔴 STREAMING, and one decoder PER SESSION. A PTY read boundary falls at an
 * arbitrary byte offset — on macOS the tty hands out at most 1024 bytes per read
 * — so a multi-byte UTF-8 character is regularly split across two chunks. Rust
 * base64-encodes each read precisely so the transport cannot corrupt that split
 * (see the reader thread in pty.rs), and then this function used to throw that
 * away again: a fresh, NON-streaming `new TextDecoder()` per chunk turns the
 * leading half of a split character into U+FFFD and DROPS it. Coding CLIs draw
 * their whole UI out of box-drawing and block glyphs, so the corruption lands
 * squarely on the parts that matter. `{ stream: true }` on a decoder that lives
 * as long as the session holds the partial bytes back until the rest arrives.
 */
/** Decode a COMPLETE base64 stream in one go (a replayed history, the persisted
 *  truth). Not a chunk, so a non-streaming decode is correct here. */
const decodeWholeStream = (b64: string): string => {
    try {
        return new TextDecoder('utf-8').decode(base64ToBytes(b64));
    } catch {
        return '';
    }
};

const makeChunkDecoder = (): ((b64: string) => string) => {
    const decoder = new TextDecoder('utf-8');
    return (b64: string): string => {
        try {
            return decoder.decode(base64ToBytes(b64), { stream: true });
        } catch {
            return '';
        }
    };
};