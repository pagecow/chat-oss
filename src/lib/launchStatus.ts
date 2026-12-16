// "What is this terminal agent actually doing right now?" — the one answer, as a
// pure function, so it can be unit-tested (launchStatus.test.ts) instead of only
// being observable by driving a real CLI by hand.
//
// 🔴 THE PROBLEM THIS SOLVES. A coding CLI is a REPL. Claude Code and Codex do
// NOT exit when they finish a task — they return to their input prompt and sit
// there. So "the process is alive" is worth nothing: an orchestrator that reads
// liveness as busy-ness waits forever, and one that reads any silence as done
// declares victory while the agent is mid-thought. Getting this wrong is the
// single most expensive bug class in a terminal orchestrator.
//
// Two INDEPENDENT signals answer it, and either one suffices:
//
//   1. `ptyIdle` — the PLATFORM's own answer. The host samples the PTY's
//      foreground process group (tcgetpgrp) and reports whether that process is
//      blocked on a tty read, i.e. parked at an input prompt. This is
//      authoritative and CLI-agnostic: it needs no knowledge of any TUI's prompt
//      glyphs. It is unavailable on Windows (no tcgetpgrp) — the host reports
//      'unsupported' there, which is NOT the same as "idle", so the caller must
//      leave ptyIdle false and let signal 2 carry the load.
//   2. `tailAtPrompt` — a text heuristic on the rendered screen. This is the
//      fallback, and it is a fallback precisely because it kept FAILING: OpenCode
//      and Codex draw prompt chrome that matched none of the glyph patterns, so
//      idle was unreachable and those sessions read as "working" forever.
//
// Everything else here exists to stop a false idle. A spinner is output, so a
// working agent is never quiet for long; a freshly-launched CLI is quiet while it
// boots, so `starting` is a distinct state; and a folder-trust dialog blocks the
// CLI on a tty read too, which looks exactly like idle to signal 1 — hence
// `blockedOnDialog`.

import type { TerminalAgentStatus } from './launchTools';

/** How long a session must be quiet before quiet counts as "turn complete".
 *
 *  🔴 Must stay comfortably ABOVE a TUI's spinner frame interval (~100ms) and
 *  BELOW a human's patience. A working agent redraws its spinner constantly, so
 *  any real gap this long means it stopped. Too low and a model's slow first
 *  token reads as done; too high and every finished agent costs the orchestrator
 *  that many seconds of dead waiting, times N agents. */
export const TURN_IDLE_MS = 5_000;

/**
 * 🔴 How long total silence alone means "turn complete", with NO confirming
 * signal. This exists because BOTH confirmations demonstrably fail on real CLIs,
 * and without it `idle` is unreachable and every agent reads `working` forever —
 * the exact bug the two-signal design was supposed to prevent.
 *
 * Measured this session, `chatoss launch <cli>` in a 120x34 PTY:
 *
 *   • `tailAtPrompt` is FALSE for all three parked CLIs. The last non-empty line
 *     is chrome, not a prompt: OpenCode ends on its status bar (the worktree
 *     path), Claude Code on `⏵⏵ accept edits on (shift+tab to cycle)`.
 *   • `ptyIdle` cannot separate the two cases even in principle. It is a CPU
 *     delta, and a CLI *parked at its prompt* and a CLI *waiting on an HTTP
 *     response* both burn almost nothing. The bands overlap: OpenCode parked
 *     used 0.013–0.067 of a core per poll; Claude Code WORKING (blocked on the
 *     model) dipped to 0.012–0.047. No threshold separates them, so none was
 *     invented — see `sample_foreground_state` in pty.rs.
 *
 * What IS reliable is silence. All three CLIs animate an elapsed-seconds counter
 * while they work (`✻ Cogitated for 1s`, `▣ Build · … · 6.1s`), so they redraw at
 * least once a second the whole time they are thinking. Fifteen seconds of total
 * silence from something that repaints every second is conclusive.
 *
 * A confirmed signal still wins when one is available (TURN_IDLE_MS, 3× faster);
 * this is the floor that guarantees `idle` is REACHABLE at all.
 */
export const IDLE_WITHOUT_SIGNAL_MS = 15_000;

/** Bytes of output since the task was submitted before we believe work has
 *  actually STARTED. Below this the agent is `starting`: a CLI echoes the
 *  submitted prompt and redraws its frame immediately, which is output but not
 *  work, and calling that "working" then "idle" a moment later produces a
 *  spurious done-before-it-began signal. */
export const MIN_WORK_BYTES = 400;

/** How long a session may sit in `working` with NO output at all before the
 *  health check treats it as stalled and nudges it. Deliberately much larger
 *  than TURN_IDLE_MS: this is for an agent that is neither producing output nor
 *  parked at its prompt (a hung network call), which the idle rules can't see. */
export const STALL_MS = 10 * 60_000;

/** Minimum gap between two nudges to the same stalled session. */
export const STALL_NUDGE_INTERVAL_MS = 10 * 60_000;

/** How many times the same error line may repeat before the session is judged an
 *  error loop. Two is too twitchy (a retry is normal); three is a pattern. */
export const ERROR_LOOP_THRESHOLD = 3;

/**
 * Error signatures that mean the agent is STUCK rather than working through a
 * problem — the ones that repeat identically forever because nothing about the
 * agent's own behavior can fix them.
 *
 * Deliberately narrow. A compile error or a failing test is the agent doing its
 * job, and matching those would kill healthy sessions; these are transport,
 * auth, quota, and context-overflow failures.
 */
/**
 * 🔴 A context overflow, in the words an ERROR uses — never the bare phrase
 * "context window". That alternative was here and it matched the agent merely
 * TALKING about a context window (a doc line it read, a grep hit, its own
 * narration; the owner's repo mentions it ~100 times), and detectContextOverflow
 * then drove the ESC + `/compact` recovery into a healthy agent mid-task.
 */
const CONTEXT_OVERFLOW_RE =
    /\b(?:prompt too long|exceeded max context|exceeded context window|input length exceeds context window)\b/i;

export const AGENT_ERROR_PATTERNS: readonly RegExp[] = [
    // 🔴 Status codes ONLY in an error context. The bare-number alternatives
    // (`\b429\b`, `\b401\b`, `\b403\b`) matched a line number (`useChat.ts:429`),
    // a stack frame (`app.ts:401:13`), a build count (`Compiled 403 modules`) —
    // and three repeats of any of those put a healthy agent in error-loop, which
    // outranks idle, so it was never done and never auto-merged. Same for a bare
    // "rate limits" (a task about documenting rate limits).
    /\b(?:too many requests|rate[ -]?limited|rate[ -]?limits?\s+(?:exceeded|reached|hit)|(?:exceeded|reached|hit)\s+(?:the\s+|your\s+|a\s+)?rate[ -]?limit)\b/i,
    /\b(?:api error|status(?: code)?|http)\W{0,3}(?:40[13]|429)\b/i,
    /\b(?:unauthorized|forbidden|invalid api key|authentication failed)\b/i,
    /\b(?:5\d\d)\s+(?:internal server error|bad gateway|service unavailable|gateway timeout)\b/i,
    /\b(?:ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENOTFOUND|EAI_AGAIN)\b/,
    /\bfetch failed\b/i,
    /\b(?:usage|quota|credit)\s+(?:limit|exceeded|exhausted)\b/i,
    // 🔴 Confirmed MISSED for ~7 minutes of a real run: a prompt bigger than the
    // model's context window gets a fatal 400, then the CLI retries the SAME
    // oversized prompt forever, announcing each attempt DIFFERENTLY ("retrying
    // 1/5", "Reconnecting 2/5", …) so the identical-line error-loop counter
    // below never fires either — every retry line is technically a new string.
    // detectContextOverflow gives this its own recovery path (interrupt +
    // `/compact`) instead of waiting on that counter.
    CONTEXT_OVERFLOW_RE,
    /\b400\s+bad request\b/i,
    /\b(?:reconnecting|retrying)\s+\d+\/\d+/i,
    // 🔴 Tightened with (?!\s+metadata\b): every chatoss-l-* model prints "Model
    // metadata for <model> not found. Defaulting to fallback metadata…" as a
    // BENIGN boot warning, and the untightened pattern matched it — a healthy
    // launch was reported as a stuck error. A genuine fatal message never has
    // "metadata" directly after "model", so this excludes only that one line.
    /\bmodel(?!\s+metadata\b) .* (?:not found|is overloaded|unavailable)\b/i,
];

/**
 * The first line in `text` matching a stuck-error signature, trimmed for display,
 * or '' when there is none. Returns the WHOLE LINE, not the match: the
 * orchestrator needs to know WHAT failed to write a useful correction, and "429"
 * on its own tells it nothing.
 */
export const detectAgentError = (text: string): string => {
    if (!text) return '';
    for (const pattern of AGENT_ERROR_PATTERNS) {
        const match = text.match(pattern);
        if (!match || match.index === undefined) continue;
        const before = text.slice(0, match.index).split('\n').pop() ?? '';
        const after = text.slice(match.index).split('\n')[0] ?? '';
        const line = `${before}${after}`.trim();
        if (line) return line.slice(0, 240);
    }
    return '';
};

/**
 * Context-window overflow ONLY — the prompt (or the accumulated conversation)
 * is bigger than the model will accept. Deliberately its OWN predicate rather
 * than folded into `detectAgentError`/error-loop: unlike a 429/auth/network
 * blip, retrying the SAME prompt can never fix this, so the wiring uses this to
 * trigger the one thing that DOES — interrupt the turn, then `/compact` —
 * instead of waiting on the (defeatable — see the AGENT_ERROR_PATTERNS comment)
 * identical-line error-loop counter to eventually close the session.
 *
 * Deliberately narrower than the AGENT_ERROR_PATTERNS overflow entry: this does
 * NOT match the bare "400 Bad Request" / "Reconnecting N/N" retry chrome those
 * patterns also cover — that chrome is ambiguous on its own (an ordinary
 * transient reconnect looks identical) and is not safe evidence on its own that
 * THIS session specifically needs a context compact rather than a plain retry.
 */
export const detectContextOverflow = (text: string): boolean =>
    Boolean(text) &&
    CONTEXT_OVERFLOW_RE.test(text) &&
    // 🔴 …AND the line reads as an error. The recovery this drives interrupts the
    // agent (ESC, then `/compact`), so a narration that merely says "the prompt
    // too long case" must never trigger it. Every overflow a CLI prints says it
    // is an error: `stream error: …`, `API Error: 400 …`, `✗ …`.
    /\berror\b|\b400\b|✗|⚠/i.test(text);

/** How far apart two sightings of the SAME error line must be before the
 *  second one counts toward an error loop. A CLI that is really stuck retries
 *  on a backoff (seconds to minutes between attempts); the same line arriving
 *  again within a moment is the TUI REPAINTING it — Ink-based CLIs re-render
 *  the live region on every frame while a message streams — and counting those
 *  put a healthy agent that merely mentioned an error into error-loop within a
 *  second. */
export const ERROR_REPEAT_MIN_GAP_MS = 2_000;

/** The error-loop counter's next value when `error` is seen in a chunk at `now`.
 *  Pure, so the repaint rule is unit-tested rather than trusted. */
export const nextErrorCount = (prev: { count: number; text: string; at: number }, error: string, now: number): number => {
    if (error !== prev.text) return 1;
    return now - prev.at >= ERROR_REPEAT_MIN_GAP_MS ? prev.count + 1 : prev.count;
};

/** How many of the rendered screen's last content rows are checked for a live
 *  error — see errorStillOnScreen. */
export const ERROR_TAIL_ROWS = 12;

/**
 * Is an agent error still VISIBLE near the bottom of the rendered screen? The
 * error-loop count is only meaningful while it is: a CLI stuck on a transport
 * failure keeps the error at the bottom of its screen, while one that hit a
 * blip and moved on scrolls it away. Without this the count latched — only a
 * send reset it — so an agent that recovered on its own stayed `error-loop`
 * (which outranks `idle`) for the rest of its life.
 */
export const errorStillOnScreen = (lines: readonly string[]): boolean => {
    const tail: string[] = [];
    for (let i = lines.length - 1; i >= 0 && tail.length < ERROR_TAIL_ROWS; i -= 1) {
        const line = (lines[i] ?? '').trim();
        if (line) tail.unshift(line);
    }
    return detectAgentError(tail.join('\n')) !== '';
};

/** A line that is nothing but a prompt: a shell prompt ($ / % / #), an Ink input
 *  chevron (> or ❯), or the boxed input row those TUIs draw (│ > … │). Anchored
 *  so a line that merely CONTAINS a chevron (prose, a diff, a tree) never
 *  counts. */
const PROMPT_LINE =
    /^[│|]?\s*(?:[❯>»$%#]|\?\s)\s*(?:[│|]\s*)?$/;
const BOXED_PROMPT_LINE = /^[│|]\s*[❯>]\s.*[│|]$/;

/** How far up from the bottom a prompt may sit and still mean "parked". Claude
 *  Code puts a border row and a footer under its input box; six lines clears
 *  that with room to spare, and staying shallow is what keeps a chevron in the
 *  agent's own output from reading as a prompt. */
const PROMPT_TAIL_WINDOW = 6;

/**
 * Does the tail of the rendered screen look like a CLI sitting at its input
 * prompt? The fallback signal — see the header note on why it can't be the only
 * one.
 *
 * 🔴 SCANS THE TAIL, IT DOES NOT TEST THE LAST LINE. This used to walk up to the
 * first NON-EMPTY line and answer from that one line alone, on the theory that a
 * TUI pads its frame with blanks below the input box. Claude Code does not: it
 * draws a BORDER and a FOOTER under the box. Replaying a real stuck session
 * through the app's own HeadlessTerminal (a `search-options` agent that had
 * finished and printed "done 3:07 PM") renders:
 *
 *     ─────────────────────────────────────
 *     ❯
 *     ─────────────────────────────────────
 *       ⏵⏵ bypass permissions on (shift+tab to cycle) · …
 *
 * The `❯` is right there — but the footer is what the old rule tested, so it
 * answered FALSE for every Claude Code agent that ever lived. With `ptyIdle`
 * also unavailable (see blockedOnDialog), that left `idle` unreachable: finished
 * agents sat blue and "WORKING" for as long as the user kept them, the
 * orchestrator was told they were still working, and the stall nudge typed "are
 * you still working?" at agents that had answered minutes earlier.
 */
export const tailLooksLikePrompt = (lines: readonly string[]): boolean => {
    for (let i = lines.length - 1; i >= 0 && i >= lines.length - PROMPT_TAIL_WINDOW; i -= 1) {
        const line = (lines[i] ?? '').trim();
        if (!line) continue;
        if (PROMPT_LINE.test(line) || BOXED_PROMPT_LINE.test(line)) return true;
    }
    return false;
};

/**
 * WHICH CLOCK decides "how long has this agent been quiet".
 *
 * 🔴 THE BOARD-THRASHING BUG. The caller has two clocks: when bytes last
 * arrived (`lastOutputAt`) and when the RENDERED SCREEN last actually changed
 * (`lastScreenChangeAt`). The screen clock is the right one — a TUI repaints on
 * a timer, so bytes never stop — but reading the screen is debounced, so
 * whenever a fresh chunk arrives our screen knowledge goes stale for a moment
 * and the caller fell back to the byte clock.
 *
 * For a PARKED CLI that is exactly a metronome. A spinner frame, a footer
 * redraw or a cursor blink arrives → knowledge stale → byte clock → ~0 quiet →
 * WORKING. ~1.2s later the read lands, the signature is identical, the screen
 * clock returns → IDLE. Then the next repaint. The owner watched nine finished
 * agents cycle "5 working 4 done" → "8 working 1 done" → "9 working" →
 * "6 working 3 done" within seconds, cards flipping green to blue and the
 * "Auto-merged into main when it finished." note flashing in and out with them.
 *
 * So: once an agent has SETTLED, the byte clock is not consulted at all. A CLI
 * at its prompt cannot start working again on its own — it only works when it
 * is given input, and input produces a real screen change within one read. The
 * fallback still applies before it settles, which is where "we have never read
 * the screen" is a genuine risk and calling a busy agent finished is the
 * expensive mistake.
 */
export const quietSince = (input: {
    /** Was the screen read AFTER the last chunk arrived? */
    screenKnowledgeCurrent: boolean;
    /** Has this agent already reached a settled status (idle, exited, …)? */
    settled: boolean;
    lastScreenChangeAt: number;
    lastOutputAt: number;
}): number =>
    input.screenKnowledgeCurrent || input.settled ? input.lastScreenChangeAt : input.lastOutputAt;

/**
 * Did the rendered screen really CHANGE, or is it just OSCILLATING?
 *
 * 🔴 Comparing against the ONE previous frame calls a screen "changed" when it
 * is merely cycling between two or three frames — and a parked CLI does exactly
 * that. Replaying the owner's own captures, a Claude Code agent that had printed
 * "done 4:34 PM" and was sitting at its `❯` prompt produced samples of 0, 15, 0,
 * 0, 0, 16 changed rows, and those 15/16-row "changes" were the SAME TEXT
 * shifted up one row and then back down: the viewport scrolling, not one
 * character of content differing. `getScreen()` reads absolute viewport rows, so
 * a pure scroll reads as a whole-screen change.
 *
 * Measured over three real sessions, this is what the status board was doing:
 * 6, 26 and 41 "the screen changed" events while parked — collapsing to 3, 3
 * and 3 once oscillation is excluded. That difference is the flashing the owner
 * reported ("4 working / 5 done" → "3 working / 6 done" with nothing running),
 * the "Auto-merged…" note blinking in and out with it, and the mutation gate
 * refusing `run_command` because agents that had merged still read as busy.
 *
 * A ring of recent frames fixes it with no tunable threshold: a working agent
 * produces monotonically NEW frames and never matches; an oscillating parked one
 * always does. Kept SMALL — it only has to span an oscillation, and a longer
 * memory would start suppressing a working agent that revisits an earlier view.
 *
 * Returns the decision AND the next ring, so the caller stores data rather than
 * logic (the same shape as advancePaintWatch).
 */
export const SCREEN_FRAME_RING = 4;

export const noteScreenFrame = (
    recent: readonly string[],
    signature: string,
): { changed: boolean; recent: string[] } => {
    if (recent.includes(signature)) return { changed: false, recent: [...recent] };
    const next = [...recent, signature];
    while (next.length > SCREEN_FRAME_RING) next.shift();
    return { changed: true, recent: next };
};

/** Everything the status rules read. Deliberately plain data — the hook owns the
 *  bookkeeping, this owns the decision, and a test can drive it with a literal. */
export interface TerminalStatusInput {
    /** False once the child process has exited. */
    active: boolean;
    /** Wall-clock now, injected so tests are deterministic. */
    now: number;
    /** When the last output chunk arrived (0 = none yet). */
    lastOutputAt: number;
    /** When the RENDERED SCREEN last actually differed from its previous frame
     *  (0 = never yet). Optional, and falls back to `lastOutputAt` when omitted
     *  OR left at 0 — same "0 means never" convention as `lastOutputAt` — so a
     *  caller that cannot diff frames reproduces today's byte-based behavior
     *  exactly.
     *
     *  🔴 Deliberately a DIFFERENT clock than `lastOutputAt`. A TUI that
     *  repaints on a timer (a footer clock, a cursor blink, a spinner frame
     *  that redraws BYTE-IDENTICAL text) keeps advancing `lastOutputAt`
     *  forever, even long after the agent is done. Measured cost of judging
     *  quiet on bytes alone: OpenCode repaints its footer roughly every 10s, so
     *  a FINISHED session's computed "quiet for" kept resetting near zero and
     *  the status alternated idle/working depending on when the poller
     *  happened to sample — `wait_for_terminal_agent` reported idle while
     *  `merge_terminal_agent` refused with "still working", forever. One real
     *  agent finished at the 6-minute mark and then sat unmerged for 31.6 of
     *  its 39-minute run. An ANIMATING spinner ("Cogitated for 3s" ticking up)
     *  DOES change the rendered text every frame, so it still advances this
     *  clock and still reads as working — only IDENTICAL repaints fail to. */
    lastScreenChangeAt?: number;
    /** When the task prompt was submitted (null = not yet). */
    taskSubmittedAt: number | null;
    /** Output bytes since the task was submitted. */
    bytesSinceTask: number;
    /** The host's foreground-process answer. MUST be false when the platform
     *  reported 'unsupported' — see the header. */
    ptyIdle: boolean;
    /** The screen-text fallback. */
    tailAtPrompt: boolean;
    /** A multiple-choice prompt / question is on screen awaiting an answer. */
    awaitingAnswer: boolean;
    /** A permission/approval question is on screen but its options could NOT be
     *  parsed into a picker (`screenShowsApprovalRequest` in
     *  terminalPromptDetect.ts — taken as an input, not imported, so this file
     *  stays dependency-free per the header note). Treated exactly like
     *  `awaitingAnswer`: a dialog the app can't parse is still a dialog the
     *  AGENT is blocked on, and reporting it as "turn complete" is what told
     *  the owner TWICE that a frozen agent had actually finished. Optional;
     *  omitted or false changes nothing. */
    approvalOnScreen?: boolean;
    /** The output has collapsed into a repeated-token or gibberish loop. */
    degenerate: boolean;
    /** Consecutive repeats of the same stuck-error line. */
    errorCount: number;
    /** A modal the APP owns (the folder-trust flow) is up. The CLI is blocked on
     *  a tty read while it is, so ptyIdle alone must not read as turn-complete. */
    blockedOnDialog: boolean;
}

/**
 * The status, in priority order. Ranking is the whole design:
 *
 *  exited      — nothing else can be true of a dead process.
 *  degenerate  — it is producing output, so every "is it working" rule says yes;
 *                only this catches that the output is garbage.
 *  error-loop  — above needs-input: an agent retrying a failing call needs
 *                intervention MORE urgently than one politely waiting, and unlike
 *                a waiting agent it will never reach idle on its own.
 *  needs-input — blocked; nothing will happen until it is answered. Includes an
 *                approval dialog the app could only detect, not parse — still
 *                blocked either way.
 *  starting / working / idle — the ordinary lifecycle.
 */
export const deriveTerminalStatus = (input: TerminalStatusInput): TerminalAgentStatus => {
    if (!input.active) return 'exited';
    if (input.degenerate) return 'degenerate';
    if (input.errorCount >= ERROR_LOOP_THRESHOLD) return 'error-loop';
    if (input.awaitingAnswer || input.approvalOnScreen) return 'needs-input';

    // 🔴 Quiet is judged against the RENDERED SCREEN, not raw byte arrival — see
    // lastScreenChangeAt's doc on the interface above. Falls back to
    // lastOutputAt (0-means-never, same convention used everywhere in this
    // file) whenever a caller has no frame-diff to offer, so that caller's
    // behavior is byte-for-byte unchanged from before this field existed.
    const screenChangedAt = input.lastScreenChangeAt || input.lastOutputAt || 0;
    const quietFor = input.now - screenChangedAt;
    // 🔴 NOT YET SUBMITTED IS NEVER `idle`. `idle` means "its turn is COMPLETE",
    // and an agent that was never given its task has not completed anything.
    // This returned `idle` for "quiet and no task submitted", which is how a
    // whole batch of agents that never received a prompt was reported to the
    // orchestrator as finished — it read the green cards, believed the work was
    // done, and told the user so. A CLI that is up but has not been handed its
    // task is `starting`, however long it sits there; the spawn's own boot +
    // submit verification is what turns that into either a running agent or a
    // reported spawn FAILURE, and neither of those is silence.
    if (input.taskSubmittedAt === null) return 'starting';
    // Submitted, but the echo/redraw hasn't grown into real work yet.
    //
    // 🔴 …unless it has been SILENT for the unconfirmed floor. A follow-up that
    // is only a keypress (`send { key: "enter" }` to confirm something) can
    // produce a redraw smaller than MIN_WORK_BYTES and then nothing at all, and
    // without this clause that agent read `starting` FOREVER: the wait timed
    // out, the wake never fired, and the card stayed blue. Fifteen seconds of
    // total silence from a CLI that repaints every second while it thinks is
    // conclusive whatever the byte count says, so past the floor the ordinary
    // parked/silence rules below decide.
    if (input.bytesSinceTask < MIN_WORK_BYTES && quietFor < IDLE_WITHOUT_SIGNAL_MS) return 'starting';
    // Still producing output — unambiguously working.
    if (quietFor < TURN_IDLE_MS) return 'working';
    // Quiet. Either signal saying "parked at a prompt" makes it a completed turn
    // straight away.
    const parked = input.tailAtPrompt || (input.ptyIdle && !input.blockedOnDialog);
    if (parked) return 'idle';
    // Neither signal fired. Silence still has to be able to end a turn, or `idle`
    // is unreachable for every CLI whose prompt chrome matches nothing and whose
    // CPU never goes flat — which is all of them (see IDLE_WITHOUT_SIGNAL_MS).
    // A dialog the app owns blocks the CLI on a tty read, so THAT silence is not
    // a finished turn and must keep waiting.
    if (!input.blockedOnDialog && quietFor >= IDLE_WITHOUT_SIGNAL_MS) return 'idle';
    return 'working';
};

/** Has this session been silent long enough to be considered stalled? Only
 *  meaningful while `working` — a parked agent is quiet on purpose. */
export const isStalled = (status: TerminalAgentStatus, now: number, lastOutputAt: number): boolean =>
    (status === 'working' || status === 'starting') && now - (lastOutputAt || now) >= STALL_MS;
