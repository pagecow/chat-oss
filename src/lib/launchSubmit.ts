// "Did the terminal agent actually GET its task?" — and "can Stop interrupt a
// Rust command that has no cancellation?"
//
// Pure and dependency-free, like launchStatus.ts and launchCommand.ts, so
// launchSubmit.test.ts can run it under bare `npx tsx`. The runtime work (the
// PTY, the screen reads, the retries) lives in code/useLaunchTerminals.ts; the
// decisions live here, where a test can drive them with a literal.
//
// 🔴 THE PROBLEM THIS SOLVES. A PTY starts in the kernel's COOKED line
// discipline: bytes written to it are echoed and buffered by the tty driver, and
// a `\r` submits the line to whoever reads next. A TUI only stops that when it
// switches the terminal to raw mode. So a task pasted before the CLI takes over
// does not "arrive late" — it never reaches the CLI AT ALL. Verified directly
// against OpenCode: pasting at t=1.0s left it sitting at an EMPTY input box with
// its placeholder still showing, having received nothing.
//
// Nothing checked for this, and the failure is silent by construction: a CLI that
// was never given a task produces no output, and quiet was read as "its turn is
// complete". A batch of agents that received nothing came back green and the
// orchestrator reported the work as done.

/**
 * Screen chrome that sits BETWEEN the words of a wrapped task: box-drawing
 * borders (U+2500–U+257F), block elements (U+2580–U+259F), and the prompt glyphs
 * TUIs prefix a line with.
 *
 * 🔴 Stripping these is load-bearing, not tidiness. A real task brief is long, so
 * it wraps — and OpenCode draws its input box as a `┃` at the START OF EVERY
 * LINE. The flattened screen then reads `…the commit footer ┃ is being added…`,
 * so a marker spanning the wrap point matches nothing and a task that arrived
 * perfectly is reported missing and submitted a second time.
 */
const SCREEN_CHROME_RE = /[─-▟❯›»>|]/g;

/** 🔴 ONE normalisation, applied to BOTH sides of the comparison. The needle and
 *  the haystack drifting apart is the whole failure mode here: strip chrome from
 *  the screen but not from the task, and a task whose own words contain a `>`
 *  stops matching its own echo. */
const normalize = (text: string): string =>
    text.replace(SCREEN_CHROME_RE, ' ').replace(/\s+/g, ' ').trim().toLowerCase();

/**
 * The distinctive slice of a task we expect the CLI to echo back once it has
 * actually received it.
 *
 * WORDS, not characters, lowercased and whitespace-collapsed: a TUI re-wraps the
 * task into its input box at whatever width it likes, and the needle has to
 * survive that. Six words is enough to be unique to this task and short enough to
 * fit on one wrapped line.
 */
export const submitMarker = (task: string): string =>
    normalize(task).split(' ').filter(Boolean).slice(0, 6).join(' ').slice(0, 60);

/**
 * Normalised screen text, for `submitMarker` lookups.
 *
 * 🔴 The RENDERED screen, never the raw byte stream. Searching raw output was
 * tried against a real Claude Code, which interleaves cursor moves between
 * characters: the marker was not a contiguous substring, so a task that had
 * landed perfectly was reported missing, re-sent twice, and RAN THREE TIMES.
 */
export const flattenScreen = (lines: readonly string[]): string => normalize(lines.join(' '));

/**
 * Is a task too short to verify this way? Below this there is no slice
 * distinctive enough to tell "the CLI echoed my task" from "those words happened
 * to be on screen", and a false negative costs a duplicate submission — so an
 * unverifiable task is treated as sent rather than re-sent.
 */
export const MIN_VERIFIABLE_MARKER = 8;

export const canVerifySubmit = (task: string): boolean => submitMarker(task).length >= MIN_VERIFIABLE_MARKER;

/**
 * How a screen shows a received task, strongest signal first. `verifySubmit`
 * walks these in order; the RUNTIME decides separately whether to re-paste (the
 * weaker the match, the more it leans on the work-signal check in submitTask).
 *
 * 🔴 WHY LAYERS, NOT ONE CONTIGUOUS CHECK. A real OpenCode card runs at ~80×16,
 * and OpenCode draws its message bubble ~19 columns wide inside that: a task
 * brief is shredded into ~18-character fragments, with WORDS split at the wrap
 * (a live capture shows "for allowlisted" rendered as `fo` + `r allowlisted`).
 * At that width no multi-word marker is ever a contiguous substring of the
 * screen, so a task that OpenCode had accepted AND STARTED WORKING was reported
 * missing, re-pasted on every retry, and the agent ran the same investigation
 * three times for six minutes. The layers:
 *   - 'exact':  the marker is on screen verbatim (Claude Code / Codex, and
 *               OpenCode's draft-echo moment at a wide-enough box).
 *   - 'wrapped': the screen still shows the marker's characters, but hard wrap
 *               split it across rows — so collapse EVERY separator on both
 *               sides and compare again. Rejoins `fo`+`r allowlisted` → `for
 *               allowlisted`. Chrome is already stripped by flattenScreen; the
 *               row breaks themselves are what this layer removes.
 *   - 'words':  ≥70% of the marker's 4+-character words are somewhere on the
 *               screen whole. Wrapping only splits the words crossing a row
 *               boundary — most survive. Covers partially-scrolled and
 *               decorated renders.
 *   - 'none':  nothing matched; the runtime falls back to the work signal.
 */
export type TaskScreenMatch = 'exact' | 'wrapped' | 'words' | 'none';

const WORD_COVERAGE = 0.7;

/** Collapse to bare alphanumerics — the `wrapped` layer's comparison form. */
const collapse = (text: string): string => text.replace(/[^a-z0-9]/g, '');

export const screenShowsTask = (lines: readonly string[], task: string): TaskScreenMatch => {
    const marker = submitMarker(task);
    if (!marker) return 'none';
    const flat = flattenScreen(lines);
    if (flat.includes(marker)) return 'exact';
    if (collapse(flat).includes(collapse(marker))) return 'wrapped';
    const words = marker.split(' ').filter((word) => word.length >= 4);
    if (words.length > 0) {
        const hits = words.filter((word) => flat.includes(word)).length;
        if (hits / words.length >= WORD_COVERAGE) return 'words';
    }
    return 'none';
};

/** Sentinel for a promise that Stop out-ran. A unique object rather than null so
 *  it can never collide with a legitimate resolved value. */
export const ABORTED = Symbol('aborted');

/**
 * Resolve as soon as EITHER `work` finishes or `signal` aborts.
 *
 * 🔴 For the host commands that cannot be cancelled. `git_worktree_add` is a
 * blocking Rust command that takes tens of seconds on a large repo, and a batch
 * runs them one agent at a time. Checking the abort signal on both SIDES of that
 * call — which is what this replaced — leaves its entire duration unguarded, so
 * Stop did nothing visible for minutes.
 *
 * The work still runs to completion; the caller simply stops waiting for it, and
 * is responsible for cleaning up after it lands. A REJECTION still propagates: a
 * git failure has to surface as a spawn failure, not be disguised as "the user
 * cancelled".
 */
export function raceAbort<T>(work: Promise<T>, signal?: AbortSignal): Promise<T | typeof ABORTED> {
    if (!signal) return work;
    if (signal.aborted) return Promise.resolve(ABORTED);
    return new Promise<T | typeof ABORTED>((resolve, reject) => {
        const onAbort = () => resolve(ABORTED);
        signal.addEventListener('abort', onAbort, { once: true });
        work.then(
            (value) => {
                signal.removeEventListener('abort', onAbort);
                resolve(value);
            },
            (error) => {
                signal.removeEventListener('abort', onAbort);
                reject(error);
            },
        );
    });
}

/**
 * Sentinel for a bounded await that ran out of time. Distinct from ABORTED so a
 * caller can report "the terminal input never completed" (the PTY bridge is
 * wedged) instead of "you pressed Stop" — the two need completely different
 * messages, and only one of them should tell the user to restart the app.
 */
export const TIMED_OUT = Symbol('timed-out');

/**
 * Resolve as soon as `work` finishes, `signal` aborts, or the deadline passes —
 * whichever comes FIRST.
 *
 * 🔴 THE PROBLEM THIS SOLVES (reproduced live, 2026-09-01): a Launch spawn hung
 * forever on `await session.paste(task)`. The Tauri command never resolved in
 * the packaged app — the SYNC `terminal_write` answer path kept working (the
 * captured stream shows OpenCode reacting to the card xterm's device-query
 * answers), but the ASYNC paste never delivered from EITHER call site: the
 * spawn's submitTask and the status ticker's 10-minute stall nudge both left
 * no trace in the PTY byte stream. The turn sat on "starting opencode" for 20
 * minutes, the card froze, and Stop was inert — because NOTHING raced the
 * await. An await with neither an abort race NOR a deadline is an unbounded
 * await, and every unbounded await in a turn is a hang the user can only fix
 * by quitting the app.
 *
 * Like raceAbort, the work still runs to completion; the caller stops waiting.
 * A REJECTION still propagates — a real error is never disguised as a timeout.
 */
export function raceTimeout<T>(
    work: Promise<T>,
    ms: number,
    signal?: AbortSignal,
): Promise<T | typeof ABORTED | typeof TIMED_OUT> {
    return new Promise<T | typeof ABORTED | typeof TIMED_OUT>((resolve, reject) => {
        let done = false;
        const settle = (value: T | typeof ABORTED | typeof TIMED_OUT): void => {
            if (done) return;
            done = true;
            clearTimeout(timer);
            signal?.removeEventListener('abort', onAbort);
            resolve(value);
        };
        const timer = setTimeout(() => settle(TIMED_OUT), ms);
        const onAbort = () => settle(ABORTED);
        if (signal) {
            if (signal.aborted) return settle(ABORTED);
            signal.addEventListener('abort', onAbort, { once: true });
        }
        work.then(
            (value) => settle(value),
            (error) => {
                if (done) return;
                done = true;
                clearTimeout(timer);
                signal?.removeEventListener('abort', onAbort);
                reject(error);
            },
        );
    });
}
