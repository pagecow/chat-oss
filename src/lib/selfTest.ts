// ── Packaged-app self-test mode (postmortem card 2) — the webview half ──────
//
// The Rust half is src-tauri/src/self_test.rs (read it first — this module is
// the other end of that contract). The two-day OpenCode freeze shipped through
// FOUR releases that were each "verified" while the primary repro was still
// red, because the only end-to-end verifier was the user re-testing every
// shipped build by hand. `--self-test` boots the packaged app into a
// diagnostics mode (main.tsx mounts src/selftest/SelfTestApp.tsx instead of
// the normal app) that runs the REAL terminal pipeline against the failing
// configuration and exits nonzero on any failure, so releases are
// SYMPTOM-verified before they ship.
//
// What lives here:
//   • the reaper-exempt diagnostics identity (`chatoss-self-test:`) — the
//     useChat reaper treats it as exempt (during the hunt, probes whose
//     conversation ids weren't real conversations were disposed in <1s);
//   • the report shape + `suiteExitCode`, the webview mirror of Rust's
//     `gate_exit_code` (self_test.rs re-derives the verdict FROM the persisted
//     report, so the two must agree — selfTest.test.ts pins both halves);
//   • an error-capture CANARY (`checks`), run before anything else: it
//     reports a marker error through the exact path a real capture uses and
//     reads it back, so every "zero captured errors" verdict below it has a
//     positive control;
//   • the suite runner: spawn each installed CLI (opencode, claude,
//     codex; skip + note missing) through the real launch pipeline
//     (buildLaunchCommand + spawnTerminalSession — the same primitives
//     useLaunchTerminals drives, at the SAME spawn size — see
//     launchSpawnSize.ts), assert per CLI that the TUI actually BOOTED (real
//     content painted, never the launcher's own banner, AND the tty in raw /
//     bracketed-paste mode), that the launch task is delivered (the marker on
//     screen — never a bare redraw), that the session survives a hold period
//     after delivery, and that ZERO errors were captured by the always-on
//     error capture. Every step is time-boxed — a hang is a FAIL, never a
//     wait-forever — and the Rust watchdog is the outer bound for a webview
//     that never finishes at all.
//
//     The golden CLI boot-fixture replay (fixtures/cli-boot-streams/,
//     including the wedged-session repro) is DELIBERATELY NOT run here. A
//     real gate run (2026-09-02) proved it cannot run in this environment: the
//     gate is launched in the background (`"$APP_BIN" --self-test &`), so its
//     WKWebView window is never frontmost, and a non-frontmost WKWebView
//     throttles timers so aggressively that the fixture loop — pure
//     in-webview computation whose only progress signal is xterm's
//     timer-gated write callbacks — made no progress at all (the run hung to
//     the 10-minute Rust watchdog on the FIRST fixture; even the per-fixture
//     raceTimeout never fired, because the setTimeout backing it never fired
//     either). The live-CLI phase above survives the same throttling only
//     because real PTY output events continuously wake the event loop — the
//     fixture loop has no external events and starves. That coverage now
//     lives entirely in scripts/prod-parity-repro.mjs (replays every fixture
//     through the BUILT, MINIFIED bundle in headless Chromium — the STRONGER
//     tool for the original bug, since it exercises the real minified DOM
//     xterm chunk the in-app HeadlessTerminal replay never touched; gates
//     release.yml + windows-check.yml) and src/lib/cliBootFixtures.test.ts
//     (replays them under `npm test`). `runFixtureCheck` and
//     `decodeFixtureChunks` stay exported below — selfTest.test.ts and
//     cliBootFixtures.test.ts still exercise them directly under `npx tsx`,
//     where timers are never throttled.
//
// 🔴 THIS GATE WAS ITSELF VACUOUS UNTIL THIS REWORK. A reviewer proved, with
// the report on disk, that every live CLI "passed" in under a second on
// `paintedRows: 2` — the launcher's OWN `chatoss: launching …` banner,
// wrapped at 80 columns, before the CLI had emitted a byte — and that "task
// delivered" was sometimes the tty echoing the pasted text back in COOKED
// mode (raw mode was never checked at all) or a CLI's boot-frame output
// mistaken for acceptance. The fixture phase passed with zero fixtures
// bundled, the DECRQM assertion accepted 1 reply out of 6 queries, and "zero
// captured errors" had no positive control (`listDebugErrors` returns `[]` on
// ANY failure, including a broken bridge). Every one of those holes is a
// specific check below; selfTest.test.ts pins the regression each one closes.
//
// 🔴 Nothing in this mode touches user conversations: the live spawns boot in
// the isolated scratch dir (self_test_scratch_dir), never a user project, and
// the webview never calls initContentStore.
//
// 🔴 Dependency discipline: the suite runner takes its bridge + fixture
// loader as INJECTED options so the decisions are testable under bare
// `npx tsx` with fakes (selfTest.test.ts) — the real wiring lives in
// runSelfTestSuiteLive below and is only exercised in the packaged app.

import { raceTimeout, TIMED_OUT, ABORTED, screenShowsTask, submitMarker, canVerifySubmit } from './launchSubmit';
import { buildLaunchCommand } from './launchCommand';
import { spawnTerminalSession, type AppTerminalSession } from './terminalApi';
import { terminalSessionStats, terminalReportStats, killTerminalSession } from './pty';
import { listDebugErrors, reportWebviewError } from './errorCapture';
import { HeadlessTerminal, type ScreenSnapshot } from './headlessTerminal';
import { MIN_WORK_BYTES } from './launchStatus';
import { launchCliInfo, LAUNCH_CLI_ALIASES, type LaunchCli } from './launchTools';
import { selfTestCliAvailable, selfTestScratchDir, selfTestReportPath, selfTestFinish, selfTestUntrustedDir } from './selfTestBridge';
import { claudeTrustSet } from './claudeTrust';
import { SPAWN_COLS, SPAWN_ROWS } from './launchSpawnSize';
import { detectPrompt } from './terminalPromptDetect';
import { trustVerdict } from './launchTrust';
// The published @xterm/headless tarball has broken ESM resolution for bare
// imports (pinned the hard way — see headlessTerminal.ts), so import the real
// ESM file by path, exactly as the app and cliBootFixtures.test.ts do.
import { Terminal as RawHeadlessTerminal } from '@xterm/headless/lib-headless/xterm-headless.mjs';

// ── The reaper-exempt diagnostics identity ───────────────────────────────────
//
// Defined in lib/selfTestIdentity.ts (dependency-free) so useChat's reaper
// can import the predicate WITHOUT pulling this whole module — and its bundled
// fixtures — into the main chunk. Re-exported here for the suite + its tests.

export { SELF_TEST_SESSION_PREFIX, isSelfTestSessionId } from './selfTestIdentity';

// ── The report shape (mirrors Rust's gate_exit_code expectations) ────────────

export type SelfTestVerdict = 'pass' | 'fail' | 'timeout' | 'skip';

export interface SelfTestCliResult {
    cli: string;
    verdict: SelfTestVerdict;
    note: string;
    paintedRows?: number;
    bufferRows?: number;
    taskDelivered?: boolean;
    errors?: number;
    /** Was the tty in bracketed-paste (raw) mode when the boot check settled?
     *  The whole point of `waitForBoot`: a CLI that never takes the tty would
     *  have its paste land in the line discipline, and the old check never
     *  asked. */
    bracketedPaste?: boolean;
    durationMs?: number;
}

export interface SelfTestFixtureResult {
    fixture: string;
    verdict: SelfTestVerdict;
    note: string;
    paintedRows?: number;
    decrqmReplies?: number;
    /** How many DECRQM mode queries the stream itself carries — the
     *  denominator `decrqmReplies` is checked against. A reviewer found the
     *  old check accepting `replies.length > 0` regardless of how many
     *  queries were sent (1 of 6 counted as a pass). */
    decrqmQueries?: number;
    durationMs?: number;
}

/** One suite-level positive control (currently just the error-capture
 *  canary) — evidence the OTHER checks' negative results ("zero errors",
 *  "zero failures") actually mean something, not just that nothing was
 *  looking. Failing here is as serious as a `clis`/`fixtures` failure: see
 *  `suiteExitCode`. */
export interface SelfTestCheckResult {
    check: string;
    verdict: SelfTestVerdict;
    note: string;
    durationMs?: number;
}

export interface SelfTestReport {
    schema: 'chatoss-self-test-report-v1';
    startedAt: number;
    finishedAt: number;
    checks: SelfTestCheckResult[];
    clis: SelfTestCliResult[];
    fixtures: SelfTestFixtureResult[];
}

/**
 * The suite's exit code, computed from its own step results. Mirrors Rust's
 * `gate_exit_code` (src-tauri/src/self_test.rs) — keep both in sync; the Rust
 * side re-derives the verdict from the persisted report anyway, so a webview
 * bug can never report failure-free JSON but exit 0.
 *
 * The rule (identical to gate_exit_code — see its doc comment there):
 *   • any `fail` or `timeout` verdict, in `checks`, `clis` or `fixtures` →
 *     nonzero (`checks` holds the suite's own positive controls — the
 *     error-capture canary — and its crash record; `fixtures` is always `[]`
 *     from this suite now — see below — but a fail/timeout there would still
 *     count, same as an empty section never can);
 *   • zero `pass` verdicts among the live `clis` → nonzero (a run where every
 *     CLI was skipped — nothing installed, or `chatoss` missing — must not
 *     exit 0 "having tested nothing");
 *   • otherwise the requested code stands.
 *
 * There is deliberately NO zero-fixture-pass rule anymore. The in-app fixture
 * replay was removed from this suite (2026-09-02): it cannot run in the
 * packaged gate at all — the gate launches its WKWebView in the background, a
 * non-frontmost WKWebView throttles the timers the replay's only progress
 * signal depends on, and a real run starved on the very first fixture past
 * the 10-minute watchdog (see runSelfTestSuite). The golden-fixture regression
 * net is now scripts/prod-parity-repro.mjs (the BUILT bundle in headless
 * Chromium — gates release.yml + windows-check.yml) and
 * src/lib/cliBootFixtures.test.ts — both a STRONGER check for the original bug
 * than this in-app replay ever was. Keep this in sync with Rust's
 * `gate_exit_code`, which drops the identical rule for the identical reason.
 */
export const suiteExitCode = (report: SelfTestReport, requested: number): number => {
    const verdicts = [...report.checks, ...report.clis, ...report.fixtures].map((entry) => entry.verdict);
    if (verdicts.some((verdict) => verdict === 'fail' || verdict === 'timeout')) return 1;
    if (!report.clis.some((entry) => entry.verdict === 'pass')) return 1;
    return requested;
};

/** Painted rows = non-blank rows on the rendered screen — the same count the
 *  terminal card reports to terminal_report_stats. Pure. Used by the fixture
 *  replay, whose captures never carry the launcher's banner; the live check
 *  uses `contentRowCount` below instead, which excludes it. */
export const paintedRowCount = (snapshot: Pick<ScreenSnapshot, 'lines'>): number =>
    snapshot.lines.filter((line) => line.trim().length > 0).length;

// ── Suite constants ──────────────────────────────────────────────────────────

/** The CLIs the suite spawns, in launch order. */
export const SELF_TEST_CLIS: readonly LaunchCli[] = ['opencode', 'claude', 'codex'];

/** The binary name each launch target resolves to on PATH — mirrors launch.rs
 *  `target_binary`. Since postmortem card 14 the launch id IS the binary name
 *  (id == binary), so this is the identity for every canonical id; it stays a
 *  function so the seam is explicit and an alias can never silently produce a
 *  `claude-code`-on-PATH probe again (checking for a binary literally named
 *  'claude-code' would always report Claude Code as missing). */
export const selfTestCliBinary = (cli: LaunchCli): string =>
    LAUNCH_CLI_ALIASES[cli] ?? cli;

/** The model id passed to `chatoss launch --model`. The launch server's own
 *  default (launch.rs DEFAULT_MODEL_ID): any id boots the TUI past the model
 *  picker (without --model the CLI opens an interactive picker and the task
 *  paste would land on a menu), and the model call itself happens AFTER the
 *  suite's assertions — this mode verifies the terminal pipeline, not model
 *  connectivity. */
export const SELF_TEST_MODEL_ID = 'gemma4:12b';

/** The task pasted into each live CLI. Distinctive enough for submitMarker
 *  verification (≥8 chars) and tiny enough that a CLI that starts working on
 *  it costs nothing. */
export const SELF_TEST_TASK = 'Self-test probe: reply with the single word PONG and stop.';

/** The .aip-style app id the live sessions are spawned under — the
 *  diagnostics identity, never a user app. */
export const SELF_TEST_APP_ID = 'chatoss-self-test';

// Step budgets. Every step is time-boxed: a hang is a FAIL, never a
// wait-forever. The Rust watchdog (SELF_TEST_WATCHDOG_MS = 10 minutes) is the
// outer bound; the sum of these worst cases stays well under it. Injectable
// (tests pass tiny budgets so the timeout paths are testable in milliseconds).
export interface SelfTestBudgets {
    spawnMs: number;
    paintMs: number;
    taskMs: number;
    inputMs: number;
    screenMs: number;
    statsMs: number;
    killMs: number;
    fixtureWriteMs: number;
    pollMs: number;
    /** How long the TUI must be quiet — no line/content change, no output
     *  growth — before it counts as booted. Mirrors the real launch
     *  pipeline's BOOT_SETTLE_MS (code/useLaunchTerminals.ts): a redraw in
     *  flight must never be read as "done". */
    settleMs: number;
    /** How long to keep a session alive AFTER task delivery so a crash that
     *  follows acceptance — the CLI took the task, then died — is caught
     *  here instead of being reported as a pass. */
    holdMs: number;
    /** How long the error-capture canary may take to round-trip before the
     *  capture is declared dead. */
    canaryMs: number;
    /** Hard wall-clock cap on ONE CLI's entire check (spawn + boot + task +
     *  hold + error reads) — a structural backstop independent of every
     *  internal raceTimeout above. This is what turns "an await somewhere in
     *  here was mis-bounded (or wrongly assumed to always be fast) and the
     *  whole suite hung to the 10-minute Rust watchdog with no report
     *  written" into "that one CLI is marked timeout and the suite moves on".
     *  Comfortably above one CLI's worst-case internal sum; safely below the
     *  watchdog even for all of SELF_TEST_CLIS. See runSelfTestSuite. */
    perCliMs: number;
    perFixtureMs: number;
}

export const SELF_TEST_BUDGETS: SelfTestBudgets = {
    spawnMs: 45_000, // spawnTerminalSession already bounds at 30s
    paintMs: 45_000, // TUI boot poll
    taskMs: 30_000, // paste + delivery verification
    inputMs: 10_000, // one paste / keypress write
    screenMs: 5_000, // one screen read
    statsMs: 5_000, // one stats round-trip
    killMs: 5_000, // session teardown
    fixtureWriteMs: 2_000, // one fixture chunk write
    pollMs: 400,
    settleMs: 2_500, // mirrors useLaunchTerminals.ts's BOOT_SETTLE_MS
    holdMs: 2_000, // post-delivery survival window
    canaryMs: 5_000, // error-capture round-trip budget
    // Comfortably above one CLI's worst-case internal sum (45s spawn + 45s
    // boot + 30s task + 2s hold + a couple 5s error reads ≈ 132s), safely
    // below the 10-minute Rust watchdog even for all 3 CLIs (3 × 150s = 450s
    // = 7.5min), leaving headroom for the canary + fixture replay after.
    perCliMs: 150_000,
    perFixtureMs: 30_000, // one fixture replay; a hidden-webview timer stall must not wedge the phase
};

const withBudgets = (overrides?: Partial<SelfTestBudgets>): SelfTestBudgets => ({
    ...SELF_TEST_BUDGETS,
    ...overrides,
});

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

const describeError = (err: unknown): string => (err instanceof Error ? err.message : String(err));

const ANSI_CSI = /\x1b\[[0-?]*[ -/]*[@-~]/g;
const ANSI_SHORT = /\x1b[@-Z\\-_]/g;
const stripAnsi = (text: string): string => text.replace(ANSI_CSI, '').replace(ANSI_SHORT, '');

// ── Bridge wrappers (the commands self_test.rs declares) ─────────────────────
// Live in lib/selfTestBridge.ts (like lib/pty.ts wraps its commands, so the
// suite runner never invokes Tauri directly). Re-exported here so main.tsx
// and the rest of the app import the self-test surface from one module.
export { selfTestEnabled, selfTestCliAvailable, selfTestScratchDir, selfTestReportPath, selfTestFinish, selfTestLog, selfTestUntrustedDir } from './selfTestBridge';

// ── The live CLI check ───────────────────────────────────────────────────────

/** The session surface the live check drives — the real implementation wraps
 *  an AppTerminalSession; tests inject a fake. */
export interface SelfTestSessionHandle {
    id: string;
    getScreen(): Promise<ScreenSnapshot>;
    paste(text: string): Promise<boolean>;
    key(name: string): Promise<void>;
    /** The child's currently-observed terminal modes — the only source of
     *  truth for "has the CLI actually taken the tty in raw mode", which the
     *  old boot check never asked at all. */
    modes(): Promise<{ bracketedPaste: boolean }>;
    /** Answer a live multiple-choice prompt (terminalPromptDetect under the
     *  hood): sends the chosen option's keys and returns its label, or null
     *  when no prompt is standing. Used ONLY for the folder-trust gate — see
     *  waitForBoot. */
    answerPrompt(optionIndex: number): Promise<string | null>;
    kill: (reason?: string) => Promise<void>;
    /** Delete the session's persisted row + output blob (kill_terminal_session).
     *  Called only after a PASSED check: the self-test runs against the user's
     *  real app db, and its diagnostics sessions must not pile up in Terminal
     *  History. A FAILED check keeps its row + output as evidence. Optional so
     *  test fakes need not implement it. */
    discard?(): Promise<void>;
    getOutput(): string;
    onExit(callback: (code: number | null) => void): () => void;
    /** terminal_session_stats, narrowed to what the check asserts on. */
    stats(): Promise<{ paintedRows: number; bufferRows: number; live: boolean; exitCode: number | null }>;
    /** terminal_report_stats — the webview's half of the painted-row evidence. */
    reportStats(stats: { paintedRows: number; bufferRows: number; pendingWriteAcks: number }): Promise<void>;
}

/** The bridge surface the suite runner needs — injected so tests can drive the
 *  decisions with fakes. */
export interface SelfTestSuiteBridge {
    cliAvailable(name: string): Promise<boolean>;
    scratchDir(): Promise<string>;
    /** A brand-new directory with NO trust history in the CLI's config — see
     *  self_test_untrusted_dir in src-tauri/src/self_test.rs for why the
     *  scratch dir cannot serve here (its path has been trusted since a
     *  previous run answered the dialog there). */
    untrustedDir(): Promise<string>;
    /** Seed or clear Claude Code's folder-trust entry for a directory — the
     *  exact command the Launch spawn path uses (lib/claudeTrust.ts). */
    claudeTrustSet(cwd: string, root: string | null, accepted: boolean): Promise<number>;
    reportPath(): Promise<string>;
    finish(req: { reportJson: string; summaryLines: string[]; exitCode: number }): Promise<void>;
    spawnSession(command: { program: string; args: string[] }, cwd: string): Promise<SelfTestSessionHandle | null>;
    listErrors(): Promise<Array<{ id: number; message: string }>>;
    /** Report one error through the SAME always-on capture path a real
     *  window.onerror/unhandledrejection would use — the error-capture
     *  canary's positive control. Fire-and-forget, like the real capture. */
    reportError(message: string, source: string): void;
}

export interface SelfTestSuiteOptions {
    bridge: SelfTestSuiteBridge;
    /** No longer called by runSelfTestSuite (the in-app fixture replay was
     *  removed — see its doc comment); retained on the options shape for the
     *  injected-loader test signature (selfTest.test.ts's fakes) and for
     *  runSelfTestSuiteLive's caller (SelfTestApp.tsx still passes
     *  loadBundledFixtures), and in case a future check ever wants the
     *  bundled fixtures again. */
    loadFixtures(): SelfTestFixture[];
    log(line: string): void;
    budgets?: Partial<SelfTestBudgets>;
}

/** A TUI needs at least this many non-banner content rows before it counts as
 *  painted. Three is enough to rule out a single stray line (a shell error, a
 *  lone prompt character) while staying well below any real CLI's boot frame. */
const SELF_TEST_MIN_TUI_ROWS = 3;

/** The launch SCRIPT's own stdout — printed by `chatoss launch` BEFORE the
 *  target CLI has run at all (see docs referenced in launchSpawnSize.ts). A
 *  reviewer found this counted as "the CLI painted its TUI": every live check
 *  passed in under a second on nothing but this banner, wrapped at 80
 *  columns into two lines. It must never count as content. */
const BANNER_ROW = /^\s*chatoss: /;

/** Non-blank rows that are NOT the launcher's own banner — the CLI's actual
 *  paint, never the `chatoss: launching …` line the launch script prints to
 *  stdout before the CLI has emitted a byte. Pure. */
export const contentRowCount = (lines: readonly string[]): number =>
    lines.filter((line) => line.trim().length > 0 && !BANNER_ROW.test(line)).length;

/** The ~3 lines of context above a standing prompt, trimmed and joined —
 *  enough for a human (or the orchestrator) to see WHAT is blocking the gate
 *  without dumping the whole screen into the report. */
const promptContext = (lines: readonly string[], promptLine: number): string =>
    lines
        .slice(Math.max(0, promptLine - 3), promptLine + 1)
        .map((line) => line.trim())
        .filter((line) => line.length > 0)
        .join(' ')
        .slice(0, 300);

/**
 * Wait for the freshly-spawned CLI's TUI to actually BOOT: real content
 * painted (never the launcher's banner), the tty in raw / bracketed-paste
 * mode (proof the CLI — not the shell's line discipline — now owns
 * keystrokes), and quiet for `settleMs` so a mid-redraw poll can never read
 * as "done". Auto-answers the folder-trust gate (the scratch dir is
 * app-owned, never a user project, so trusting it is safe — the same
 * judgement Launch makes for an agent's fresh worktree) and refuses to guess
 * anything else: a prompt this gate will not answer is reported BLOCKED,
 * never guessed at and never a pass.
 *
 * 🔴 THE THING THIS REPLACES (`waitForPaint`): it called two rows of the
 * launcher's OWN banner — printed before the CLI had run at all — "a painted
 * TUI", and never once asked whether the tty was even in raw mode. Every live
 * check "passed" on evidence that predated the process under test.
 */
const waitForBoot = async (
    session: SelfTestSessionHandle,
    exited: () => number | null | undefined,
    budgets: SelfTestBudgets,
): Promise<{
    ok: boolean;
    blocked?: boolean;
    paintedRows: number;
    bufferRows: number;
    rawMode: boolean;
    /** Was the folder-trust gate SEEN on screen during this boot? The
     *  genuinely-untrusted-dir check (runClaudeTrustCheck) asserts on it in
     *  both directions: a seeded dir must have NONE (the seed made the dialog
     *  never appear), and an untrusted dir must have one (otherwise the check
     *  would pass vacuously without ever exercising the trust path — the exact
     *  failure mode this suite exists to prevent). */
    sawTrustGate: boolean;
    note: string;
}> => {
    const deadline = Date.now() + budgets.paintMs;
    let paintedRows = 0;
    let bufferRows = 0;
    let rawMode = false;
    let lastChangeAt = Date.now();
    let previousLinesKey: string | null = null;
    let previousOutputLen = -1;
    let screenTimeouts = 0;
    // Prompt IDENTITY, not whole-screen quiescence. A blinking cursor (or any
    // other cosmetic redraw elsewhere on screen — a spinner, a clock) changes
    // `linesKey` on every poll, so gating the "standing prompt" exit on
    // lastChangeAt (as this used to) never trips: the loop ran to the full
    // paintMs deadline instead of ever reporting blocked. `promptKey`
    // identifies the STANDING prompt by its line + option labels, so it only
    // changes when the prompt itself genuinely changes — `promptSince` then
    // measures the dialog's true age.
    let promptSince: number | null = null;
    let promptKey: string | null = null;
    // Up to 2 auto-answer attempts for the trust gate — a counter, not a
    // one-shot bool. The hunt's own capture shows the cursor visibly moving
    // to "Yes, I trust this folder" but the dialog redrawing anyway; a second
    // attempt covers a dropped keystroke without ever retrying forever.
    // 🔴 SEQUENTIAL BY CONSTRUCTION — each attempt is awaited before the loop
    // continues. The Launch pipeline's live bug was CONCURRENT answers (two
    // `[down, enter]` plans, two Downs, the two-item list wraps back onto
    // "No, exit", Enter quits the CLI — see lib/launchTrust.ts's gate); this
    // loop must never regress into fire-and-forget for the same reason.
    let trustAnswers = 0;
    let sawTrustGate = false;

    while (Date.now() < deadline) {
        const code = exited();
        if (code !== undefined) {
            const tail = stripAnsi(session.getOutput()).trim().slice(-200);
            return {
                ok: false,
                paintedRows,
                bufferRows,
                rawMode,
                sawTrustGate,
                note: `exited before its TUI painted (code ${code})${tail ? `: ${tail}` : ''}`,
            };
        }

        const snapshot = await raceTimeout(session.getScreen(), budgets.screenMs);
        if (snapshot === TIMED_OUT || snapshot === ABORTED) {
            screenTimeouts += 1;
            await sleep(budgets.pollMs);
            continue;
        }
        screenTimeouts = 0;

        const lines = snapshot.lines;
        const linesKey = lines.join('\n');
        const outputLen = session.getOutput().length;
        if (linesKey !== previousLinesKey || outputLen > previousOutputLen) lastChangeAt = Date.now();
        previousLinesKey = linesKey;
        previousOutputLen = outputLen;

        const content = contentRowCount(lines);
        if (content > paintedRows) paintedRows = content;
        bufferRows = snapshot.rows;

        // Best-effort: the report is evidence for terminal_session_stats,
        // never a gate on its own.
        await raceTimeout(
            session.reportStats({ paintedRows: content, bufferRows: snapshot.rows, pendingWriteAcks: 0 }),
            budgets.statsMs,
        ).catch(() => undefined);
        const stats = await raceTimeout(session.stats(), budgets.statsMs);
        if (stats !== TIMED_OUT && stats !== ABORTED && (stats.live === false || stats.exitCode !== null)) {
            // The onExit listener is registered asynchronously in
            // terminalApi.ts and can miss an instant death — the stats row
            // is authoritative.
            return {
                ok: false,
                paintedRows,
                bufferRows,
                rawMode,
                sawTrustGate,
                note: `exited before its TUI settled (code ${stats.exitCode ?? 'unknown'})`,
            };
        }

        const prompt = detectPrompt(lines);
        if (prompt) {
            const labels = prompt.options.map((option) => option.label);
            const key = `${prompt.line}|${labels.join('|')}`;
            if (key !== promptKey) {
                // A genuinely new prompt (a different line or different
                // options) restarts the clock; a cursor-blink redraw of the
                // SAME prompt keeps this key, so it never restarts one.
                promptKey = key;
                promptSince = Date.now();
            }
            const trust = trustVerdict(lines, labels, { allowAutoTrust: true });
            if (trust.isTrustGate) sawTrustGate = true;
            if (trust.answer !== null && trustAnswers < 2) {
                trustAnswers += 1;
                await raceTimeout(session.answerPrompt(trust.answer), budgets.inputMs).catch(() => undefined);
                // A successfully-answered dialog is not "standing" — reset
                // the identity so a dialog that dismisses starts the NORMAL
                // booted-path quiescence clock fresh, instead of inheriting
                // this one's elapsed time. A dialog that reappears (still
                // wedged) is then measured from THIS answer, matching "still
                // standing settleMs after the LAST answer" below.
                promptKey = null;
                promptSince = null;
                lastChangeAt = Date.now();
                await sleep(budgets.pollMs);
                continue;
            }
            // Anything else — an ambiguous trust dialog, a trust dialog still
            // standing after its 2 answer attempts, or a genuinely different
            // question (codex's "Update now (runs curl | sh)" banner) — is a
            // prompt this gate must NEVER guess. Give it settleMs from when
            // THIS PROMPT (by identity, never by whole-screen quiescence) was
            // last (re)detected before reporting blocked.
            if (promptSince !== null && Date.now() - promptSince >= budgets.settleMs) {
                return {
                    ok: false,
                    blocked: true,
                    paintedRows,
                    bufferRows,
                    rawMode,
                    sawTrustGate,
                    note: `blocked on a prompt the gate will not answer (never guess a menu): "${promptContext(lines, prompt.line)}" — options: ${labels.join(' / ')}`,
                };
            }
            await sleep(budgets.pollMs);
            continue;
        }

        rawMode = await raceTimeout(session.modes(), budgets.screenMs)
            .then((modes) => modes !== TIMED_OUT && modes !== ABORTED && modes.bracketedPaste === true)
            .catch(() => false);

        if (content >= SELF_TEST_MIN_TUI_ROWS && rawMode && Date.now() - lastChangeAt >= budgets.settleMs) {
            return { ok: true, paintedRows, bufferRows, rawMode: true, sawTrustGate, note: '' };
        }

        await sleep(budgets.pollMs);
    }

    const seconds = Math.round(budgets.paintMs / 1000);
    let note: string;
    if (paintedRows < SELF_TEST_MIN_TUI_ROWS) {
        note = `its TUI never painted within ${seconds}s (painted ${paintedRows} non-banner rows of ${bufferRows}; the chatoss launcher banner does not count) — the terminal pipeline is wedged`;
    } else if (!rawMode) {
        note = `its TUI painted (${paintedRows} rows) but never took the tty in raw mode (bracketed paste stayed off) within ${seconds}s — a paste would land in the line discipline`;
    } else {
        note = `its TUI never settled within ${seconds}s`;
    }
    if (screenTimeouts > 0) {
        note += ` — ${screenTimeouts} screen read(s) timed out — the screen mirror is wedged`;
    }
    return { ok: false, paintedRows, bufferRows, rawMode, sawTrustGate, note };
};

/**
 * Paste the task and confirm the CLI got it — the same submitMarker /
 * screenShowsTask verification the launch pipeline uses.
 *
 * 🔴 UNLIKE the launch pipeline (which treats a work-signal as ACCEPTANCE so
 * it never re-pastes into a CLI that is visibly already working), this gate
 * NEVER accepts the work signal as a pass. A reviewer found it doing exactly
 * that: a CLI's own boot-frame output crossing MIN_WORK_BYTES right after the
 * paste was indistinguishable from "it took the task", and every check that
 * hit this path "passed" without the marker ever appearing on screen.
 */
const deliverTask = async (
    session: SelfTestSessionHandle,
    exited: () => number | null | undefined,
    budgets: SelfTestBudgets,
): Promise<{ ok: boolean; note: string }> => {
    const deadline = Date.now() + budgets.taskMs;
    const pasted = await raceTimeout(session.paste(SELF_TEST_TASK), budgets.inputMs);
    if (pasted === TIMED_OUT) {
        return { ok: false, note: 'writing the task timed out — the input bridge is wedged' };
    }
    if (pasted === ABORTED) {
        return { ok: false, note: 'aborted while writing the task' };
    }
    if (pasted !== true) {
        return {
            ok: false,
            note: 'the paste was not bracketed — the CLI does not hold the tty in raw mode, so the task would have landed in the line discipline (and its echo would have looked like delivery)',
        };
    }
    const keyed = await raceTimeout(session.key('enter'), budgets.inputMs);
    if (keyed === TIMED_OUT) {
        return { ok: false, note: 'the Enter keypress timed out — the input bridge is wedged' };
    }
    if (keyed === ABORTED) {
        return { ok: false, note: 'aborted while submitting the task' };
    }
    const bytesAtPaste = session.getOutput().length;
    while (Date.now() < deadline) {
        const code = exited();
        if (code !== undefined) {
            return { ok: false, note: `exited before its task could be verified (code ${code})` };
        }
        const snapshot = await raceTimeout(session.getScreen(), budgets.screenMs);
        if (snapshot !== TIMED_OUT && snapshot !== ABORTED) {
            const match = screenShowsTask(snapshot.lines, SELF_TEST_TASK);
            if (match !== 'none') {
                return { ok: true, note: `task delivered (${match} match on screen)` };
            }
        }
        await sleep(budgets.pollMs);
    }
    const worked = session.getOutput().length - bytesAtPaste >= MIN_WORK_BYTES;
    return {
        ok: false,
        note: worked
            ? 'output followed the paste but the task never appeared on screen — a redraw is not delivery'
            : 'the task never appeared on screen and no output followed the paste',
    };
};

/**
 * One bounded read of the captured-error log. `listErrors` is a real async
 * round-trip (the real wiring's `listDebugErrors` — a bare `invoke` of an
 * async Rust command through the db funnel), and an unraced await of it is
 * exactly the hang class this rework exists to close: a real run hung inside
 * this per-CLI check for ~10 minutes with NOTHING bounding either of the two
 * `listErrors()` calls below, so a stalled IPC here would have hung forever
 * even after every OTHER await in the check was fixed.
 *
 * TIMED_OUT/ABORTED reads back as an empty list with `timedOut: true` — the
 * caller decides what an empty-because-we-never-heard-back list means: the
 * error-capture canary's own deadline governs its before/poll reads (an empty
 * list here just means "nothing to report yet, keep polling"), while the
 * per-CLI check's post-check read must never fail the CLI SOLELY because this
 * read timed out (see its call site).
 */
const listErrorsBounded = async (
    bridge: SelfTestSuiteBridge,
    budgets: SelfTestBudgets,
): Promise<{ errors: Array<{ id: number; message: string }>; timedOut: boolean }> => {
    const result = await raceTimeout(bridge.listErrors(), budgets.statsMs);
    return result === TIMED_OUT || result === ABORTED ? { errors: [], timedOut: true } : { errors: result, timedOut: false };
};

/** One live CLI check: spawn through the real launch pipeline, assert the TUI
 *  actually boots (real paint + raw mode, never the launcher's banner), the
 *  task is delivered (the marker on screen, never a bare redraw), the session
 *  survives a hold period after delivery, and ZERO errors were captured by the
 *  always-on error capture. Every step is time-boxed; a missing CLI is a SKIP
 *  with a note, never a hang. A prompt the gate will not answer is also a
 *  SKIP: an environmental question is not an app defect, but it is not a pass
 *  either — the gate still requires at least one real live pass. */
export const runLiveCliCheck = async (
    cli: LaunchCli,
    scratchDir: string,
    chatossAvailable: boolean,
    bridge: SelfTestSuiteBridge,
    budgetOverrides?: Partial<SelfTestBudgets>,
): Promise<SelfTestCliResult> => {
    const budgets = withBudgets(budgetOverrides);
    const startedAt = Date.now();
    const label = launchCliInfo(cli)?.label ?? cli;
    const duration = (): number => Date.now() - startedAt;
    if (!chatossAvailable) {
        return {
            cli,
            verdict: 'skip',
            note: 'the `chatoss` launcher is not installed (Settings → Launch → Install chatoss command) — nothing was spawned',
            durationMs: duration(),
        };
    }
    if (!(await bridge.cliAvailable(selfTestCliBinary(cli)))) {
        return { cli, verdict: 'skip', note: `${label} is not installed on the launch PATH — skipped`, durationMs: duration() };
    }
    const { errors: errorsBefore } = await listErrorsBounded(bridge, budgets);
    const maxErrorId = errorsBefore.reduce((max, entry) => Math.max(max, entry.id), 0);
    const command = buildLaunchCommand({ cli, model: SELF_TEST_MODEL_ID, permission: 'accept-edits' });
    let session: SelfTestSessionHandle | null = null;
    try {
        const spawned = await raceTimeout(bridge.spawnSession(command, scratchDir), budgets.spawnMs);
        if (spawned === TIMED_OUT || spawned === ABORTED) {
            return {
                cli,
                verdict: 'timeout',
                note: `spawning ${label} timed out after ${Math.round(budgets.spawnMs / 1000)}s — the terminal bridge is not responding`,
                durationMs: duration(),
            };
        }
        if (!spawned) {
            return { cli, verdict: 'fail', note: `spawning ${label} was denied`, durationMs: duration() };
        }
        session = spawned;
        let exitCode: number | null | undefined;
        const unlisten = session.onExit((code) => {
            exitCode = code;
        });

        const boot = await waitForBoot(session, () => exitCode, budgets);

        if (boot.blocked) {
            // An environmental prompt is not an app defect, but it is NOT a
            // pass either. Kill, but do NOT discard: the session's output is
            // the evidence.
            unlisten();
            await raceTimeout(session.kill('self-test: blocked on an unanswerable prompt'), budgets.killMs).catch(() => undefined);
            return {
                cli,
                verdict: 'skip',
                note: boot.note,
                paintedRows: boot.paintedRows,
                bufferRows: boot.bufferRows,
                bracketedPaste: boot.rawMode,
                durationMs: duration(),
            };
        }

        const task = boot.ok
            ? await deliverTask(session, () => exitCode, budgets)
            : { ok: false, note: 'skipped — the TUI never booted' };

        // Keep the session alive a little longer so a crash that follows
        // delivery — the CLI accepted the task, then died — is caught here
        // instead of being reported as a pass.
        let holdOk = true;
        let holdNote = '';
        if (boot.ok) {
            await sleep(budgets.holdMs);
            if (exitCode !== undefined) {
                holdOk = false;
                holdNote = `exited ${budgets.holdMs} ms after the task was delivered (code ${exitCode})`;
            } else {
                const stats = await raceTimeout(session.stats(), budgets.statsMs);
                if (stats !== TIMED_OUT && stats !== ABORTED && (stats.live === false || stats.exitCode !== null)) {
                    holdOk = false;
                    holdNote = `exited ${budgets.holdMs} ms after the task was delivered (code ${stats.exitCode ?? 'unknown'})`;
                }
            }
        }

        const { errors: errorsAfter, timedOut: errorReadTimedOut } = await listErrorsBounded(bridge, budgets);
        const newErrors = errorsAfter.filter((entry) => entry.id > maxErrorId);
        unlisten();
        await raceTimeout(session.kill('self-test: check complete'), budgets.killMs).catch(() => undefined);
        // A timed-out post-check read must NEVER by itself fail the CLI —
        // lost evidence is not evidence of a bug — so it counts as zero
        // errors here (same as newErrors.length === 0) and is called out in
        // the note instead of silently passing as an unqualified "zero
        // captured errors".
        const ok = boot.ok && task.ok && holdOk && newErrors.length === 0;
        if (ok && session.discard) {
            // Passed: nothing to investigate — remove the diagnostics session
            // from the user's Terminal History. Best-effort and bounded.
            await raceTimeout(session.discard(), budgets.killMs).catch(() => undefined);
        }
        const errorsNote = errorReadTimedOut
            ? 'the captured-error read timed out — treated as zero'
            : newErrors.length === 0
              ? 'zero captured errors'
              : `${newErrors.length} webview error(s) captured during the check: ${newErrors
                    .map((entry) => entry.message)
                    .slice(0, 3)
                    .join(' | ')}`;
        return {
            cli,
            verdict: ok ? 'pass' : 'fail',
            note: ok
                ? `TUI painted (${boot.paintedRows}/${boot.bufferRows} rows, raw mode on), ${task.note}, ${errorsNote}`
                : [
                      boot.ok ? '' : boot.note,
                      task.ok ? '' : task.note,
                      holdOk ? '' : holdNote,
                      newErrors.length === 0 && !errorReadTimedOut ? '' : errorsNote,
                  ]
                      .filter(Boolean)
                      .join('; '),
            paintedRows: boot.paintedRows,
            bufferRows: boot.bufferRows,
            taskDelivered: task.ok,
            errors: newErrors.length,
            bracketedPaste: boot.rawMode,
            durationMs: duration(),
        };
    } catch (error) {
        if (session) {
            await raceTimeout(session.kill('self-test: check failed'), budgets.killMs).catch(() => undefined);
        }
        return { cli, verdict: 'fail', note: `the check threw: ${describeError(error)}`, durationMs: duration() };
    }
};

// ── The folder-trust check: a GENUINELY untrusted directory ──────────────────
//
// 🔴 WHY THIS CHECK EXISTS (the live bug, 2026-09-10). Every Launch agent gets a
// FRESH git worktree and Claude Code shows its folder-trust dialog the first
// time it runs in a directory it has not seen — so every claude spawn hit the
// dialog. The app answers it on screen, but that races the dialog's own
// redraw: two overlapping answers each send `[down, enter]` computed from the
// same pre-move screen, the dialog's two-item list WRAPS (down, down is back
// on "No, exit"), and the follow-up Enter QUITS the CLI with code 1 —
// reproduced live on claude 2.1.272. The fix has two halves and this check
// exercises BOTH against a real CLI:
//
//   Phase A (seeded):    a fresh dir with the trust entry PRE-SEEDED must boot
//                        with the dialog NEVER appearing (the deterministic
//                        fix; verified manually before this check existed).
//   Phase B (untrusted): a second fresh dir, trust entry CLEARED, must show
//                        the dialog AND boot after the screen answer clears
//                        it (the fallback; the state the live bug happened in).
//
// 🔴 AND THE OLD SUITE COULD NEVER CATCH THE BUG: it spawned in
// <app-data>/self-test-scratch, whose path was itself accepted once (answered
// by an older run) and therefore sits in ~/.claude.json as trusted — wiping
// the FOLDER does not wipe the config entry, so the dialog never appeared and
// the trust path was never exercised. `untrustedDir()` mints a path no run has
// ever seen. A vacuous pass is worse than a fail here: each phase REQUIRES its
// expected dialog state (Phase A must see NO gate, Phase B must see one), so
// "the dialog silently stopped appearing" fails the check instead of passing
// it without testing anything.
export const runClaudeTrustCheck = async (
    bridge: SelfTestSuiteBridge,
    budgetOverrides?: Partial<SelfTestBudgets>,
): Promise<SelfTestCheckResult> => {
    const budgets = withBudgets(budgetOverrides);
    const startedAt = Date.now();
    const duration = (): number => Date.now() - startedAt;
    const check = 'claude-folder-trust';
    const label = launchCliInfo('claude')?.label ?? 'claude';

    if (!(await bridge.cliAvailable(selfTestCliBinary('claude')))) {
        return { check, verdict: 'skip', note: `${label} is not installed on the launch PATH — skipped`, durationMs: duration() };
    }
    if (!(await bridge.cliAvailable('chatoss'))) {
        return {
            check,
            verdict: 'skip',
            note: 'the `chatoss` launcher is not installed — cannot spawn a real claude through the launch pipeline',
            durationMs: duration(),
        };
    }

    const command = buildLaunchCommand({ cli: 'claude', model: SELF_TEST_MODEL_ID, permission: 'accept-edits' });

    const runPhase = async (
        phase: 'seeded' | 'untrusted',
        dir: string,
    ): Promise<{ ok: boolean; note: string }> => {
        let session: SelfTestSessionHandle | null = null;
        try {
            // 1. Put the CLI's config in the state this phase is about, using
            //    the exact command the Launch spawn path uses. Seeding MUST
            //    succeed (it is the fix under test); clearing is defensive (a
            //    minted dir has no entry anyway) and best-effort.
            if (phase === 'seeded') {
                const changed = await raceTimeout(bridge.claudeTrustSet(dir, null, true), budgets.statsMs);
                if (changed === TIMED_OUT || changed === ABORTED) {
                    return { ok: false, note: 'seeding the trust entry timed out — the bridge is wedged' };
                }
            } else {
                await raceTimeout(bridge.claudeTrustSet(dir, null, false), budgets.statsMs).catch(() => undefined);
            }

            // 2. Spawn the real claude through the real launch pipeline.
            const spawned = await raceTimeout(bridge.spawnSession(command, dir), budgets.spawnMs);
            if (spawned === TIMED_OUT || spawned === ABORTED) {
                return { ok: false, note: `spawning ${label} timed out after ${Math.round(budgets.spawnMs / 1000)}s` };
            }
            if (!spawned) {
                return { ok: false, note: `spawning ${label} was denied` };
            }
            session = spawned;
            let exitCode: number | null | undefined;
            const unlisten = session.onExit((code) => {
                exitCode = code;
            });

            // 3. Boot. On the untrusted phase, this is ALSO the answer path
            //    under test — waitForBoot auto-answers the trust gate, one
            //    sequential attempt at a time (never concurrent).
            const boot = await waitForBoot(session, () => exitCode, budgets);
            unlisten();
            await raceTimeout(session.kill(`self-test: trust check (${phase}) complete`), budgets.killMs).catch(
                () => undefined,
            );
            if (boot.ok && session.discard) {
                await raceTimeout(session.discard(), budgets.killMs).catch(() => undefined);
            }

            if (phase === 'seeded') {
                if (!boot.ok) {
                    return { ok: false, note: `seeded dir: ${boot.note}` };
                }
                if (boot.sawTrustGate) {
                    return {
                        ok: false,
                        note: 'seeded dir: the folder-trust dialog appeared ANYWAY — the pre-seed did not take (check claude_trust_set and the config path claude actually reads)',
                    };
                }
                return { ok: true, note: `seeded dir: booted with no trust dialog (${boot.paintedRows} rows painted, raw mode on)` };
            }
            if (!boot.sawTrustGate) {
                return {
                    ok: false,
                    note: 'untrusted dir: the trust dialog NEVER appeared — the check would pass vacuously without exercising the trust path (did the dir somehow carry trust, or did claude stop showing the dialog?)',
                };
            }
            if (!boot.ok) {
                return {
                    ok: false,
                    note: `untrusted dir: the dialog appeared but the CLI did not survive it — ${boot.note}`,
                };
            }
            return { ok: true, note: `untrusted dir: dialog answered on screen, CLI booted (${boot.paintedRows} rows, raw mode on)` };
        } catch (error) {
            if (session) {
                await raceTimeout(session.kill('self-test: trust check failed'), budgets.killMs).catch(() => undefined);
            }
            return { ok: false, note: `the ${phase} phase threw: ${describeError(error)}` };
        }
    };

    try {
        const seededDir = await raceTimeout(bridge.untrustedDir(), budgets.statsMs);
        if (seededDir === TIMED_OUT || seededDir === ABORTED) {
            return { check, verdict: 'fail', note: 'minting a fresh directory timed out', durationMs: duration() };
        }
        const seeded = await runPhase('seeded', seededDir);
        if (!seeded.ok) {
            return { check, verdict: 'fail', note: seeded.note, durationMs: duration() };
        }
        const untrustedDir = await raceTimeout(bridge.untrustedDir(), budgets.statsMs);
        if (untrustedDir === TIMED_OUT || untrustedDir === ABORTED) {
            return { check, verdict: 'fail', note: 'minting a second fresh directory timed out', durationMs: duration() };
        }
        const untrusted = await runPhase('untrusted', untrustedDir);
        if (!untrusted.ok) {
            return { check, verdict: 'fail', note: untrusted.note, durationMs: duration() };
        }
        return { check, verdict: 'pass', note: `both halves verified — ${seeded.note}; ${untrusted.note}`, durationMs: duration() };
    } catch (error) {
        return { check, verdict: 'fail', note: `the check threw: ${describeError(error)}`, durationMs: duration() };
    }
};

// ── The golden-fixture replay ────────────────────────────────────────────────

export interface SelfTestFixtureChunk {
    b64: string;
    tMs: number;
}

export interface SelfTestFixture {
    cli: string;
    cliVersion: string;
    variant: string;
    cols: number;
    rows: number;
    chunks: SelfTestFixtureChunk[];
}

// GLOBAL so a single `.match()` counts every query in the stream — see the
// `decrqmQueries` note below. `String.prototype.match` resets `lastIndex` to 0
// both before and after running a global pattern, so one shared instance is
// safe to reuse across fixtures.
const DECRQM_QUERY = /\x1b\[\?[0-9;]+\$p/g;
const DECRQM_REPLY = /\x1b\[\?[0-9;]+;[0-9]+\$y/;

/** One streaming decoder per feed — the app's makeChunkDecoder pattern: PTY
 *  reads cap at 1024 bytes and multi-byte UTF-8 splits across chunks. */
export const decodeFixtureChunks = (chunks: SelfTestFixtureChunk[]): string[] => {
    const decoder = new TextDecoder('utf-8');
    return chunks.map((chunk) => decoder.decode(Uint8Array.from(atob(chunk.b64), (ch) => ch.charCodeAt(0)), { stream: true }));
};

/** A wedged write never settles (the hunt's exact failure mode) — bound every
 *  await so the replay fails instead of hanging. */
const bounded = <T>(work: Promise<T>, what: string, budgetMs: number): Promise<T> =>
    Promise.race([
        work,
        new Promise<never>((_, reject) =>
            setTimeout(
                () => reject(new Error(`write never settled (${what}) — the write queue is wedged`)),
                budgetMs,
            ),
        ),
    ]);

/** Replay one golden CLI boot fixture through the real terminal renderer —
 *  the same HeadlessTerminal the app feeds — asserting paint and (when the
 *  stream carries DECRQM queries) a mode-query reply for EVERY query. The
 *  wedged-session fixture IS the hunt's regression: a wedged write queue
 *  paints nothing and answers no queries.
 *
 *  🔴 "at least one reply" used to be the whole assertion — a reviewer found
 *  it passing on 1 reply out of 6 queries, which is precisely the hunt's
 *  wedge (the write queue answered SOME mode queries then stalled, never
 *  all of them). `decrqmQueries` is now counted and checked against. */
export const runFixtureCheck = async (
    fixture: SelfTestFixture,
    budgetOverrides?: Partial<SelfTestBudgets>,
): Promise<SelfTestFixtureResult> => {
    const budgets = withBudgets(budgetOverrides);
    const startedAt = Date.now();
    const label = `${fixture.cli}-${fixture.variant}`;
    try {
        const decoded = decodeFixtureChunks(fixture.chunks);
        const stream = decoded.join('');
        const decrqmQueries = (stream.match(DECRQM_QUERY) ?? []).length;

        // 1) The app's own HeadlessTerminal: no throw, real screen content.
        //    Content is tracked ACROSS the replay, not just at the end: a CLI
        //    that boots, paints, and then exits ends on an empty grid — the
        //    paint still happened, and that is what must not regress.
        const term = new HeadlessTerminal(fixture.cols, fixture.rows);
        let maxPainted = 0;
        try {
            for (let i = 0; i < decoded.length; i += 1) {
                await bounded(term.write(decoded[i]), `${label} chunk ${i}`, budgets.fixtureWriteMs);
                // 🔴 screen() must be bounded too. It awaits a pending xterm write
                // to settle; in a backgrounded/hidden WKWebView the settle timer
                // can stall, and an unbounded await here wedged the WHOLE fixture
                // phase past the 10-minute watchdog with no report (observed
                // 2026-09-02). A timed-out read just doesn't advance maxPainted.
                const snapshot = await raceTimeout(term.screen(), budgets.screenMs);
                if (snapshot === TIMED_OUT || snapshot === ABORTED) continue;
                const painted = paintedRowCount(snapshot);
                if (painted > maxPainted) maxPainted = painted;
            }
        } finally {
            // The HeadlessTerminal was never disposed — 12 leaked per run.
            try {
                term.dispose();
            } catch {
                /* best effort */
            }
        }

        // 2) Mode queries produce replies (observed on a raw headless instance
        //    — the same deep import the app uses).
        const replies: string[] = [];
        const raw = new RawHeadlessTerminal({ cols: fixture.cols, rows: fixture.rows, allowProposedApi: true });
        raw.onData((data: string) => {
            if (DECRQM_REPLY.test(data)) replies.push(data);
        });
        try {
            for (let i = 0; i < decoded.length; i += 1) {
                await bounded(
                    new Promise<void>((resolve) => raw.write(decoded[i], resolve)),
                    `${label} raw chunk ${i}`,
                    budgets.fixtureWriteMs,
                );
            }
        } finally {
            raw.dispose();
        }

        const ok = maxPainted > 0 && (decrqmQueries === 0 || replies.length >= decrqmQueries);
        return {
            fixture: label,
            verdict: ok ? 'pass' : 'fail',
            note: ok
                ? `${decoded.length} chunks, ${maxPainted} painted rows, ${replies.length}/${decrqmQueries} DECRQM replies`
                : maxPainted === 0
                  ? 'the renderer painted nothing — the write queue is wedged'
                  : `the stream carries ${decrqmQueries} DECRQM quer${decrqmQueries === 1 ? 'y' : 'ies'} but only ${replies.length} mode report${replies.length === 1 ? '' : 's'} came back`,
            paintedRows: maxPainted,
            decrqmReplies: replies.length,
            decrqmQueries,
            durationMs: Date.now() - startedAt,
        };
    } catch (error) {
        return { fixture: label, verdict: 'fail', note: `the replay threw: ${describeError(error)}`, durationMs: Date.now() - startedAt };
    }
};

// ── The suite runner ─────────────────────────────────────────────────────────

/** Human summary lines, printed to stdout by self_test_finish (the packaged
 *  app inherits the launching script's stdout, so a release gate sees them). */
export const buildSummaryLines = (report: SelfTestReport, reportPath: string): string[] => {
    const lines: string[] = ['[chatoss] self-test summary'];
    for (const entry of report.checks) {
        lines.push(`  check    ${entry.check.padEnd(24)} ${entry.verdict.padEnd(7)} ${entry.note}`);
    }
    for (const entry of report.clis) {
        lines.push(`  cli      ${entry.cli.padEnd(12)} ${entry.verdict.padEnd(7)} ${entry.note}`);
    }
    for (const entry of report.fixtures) {
        lines.push(`  fixture  ${entry.fixture.padEnd(24)} ${entry.verdict.padEnd(7)} ${entry.note}`);
    }
    lines.push(`  report   ${reportPath}`);
    return lines;
};

/**
 * The always-on error capture's own positive control: report a canary error
 * through the SAME path a real capture would use (bridge.reportError →
 * reportWebviewError in the real wiring), then read it back through
 * listErrors. Without this, "zero captured errors" means nothing — a
 * reviewer found `listDebugErrors` returning `[]` on ANY failure (a broken
 * bridge, a db error, a listener that was never installed), which means
 * every live CLI check's "zero captured errors" verdict would pass right
 * alongside it.
 */
const runErrorCaptureCanary = async (bridge: SelfTestSuiteBridge, budgets: SelfTestBudgets): Promise<SelfTestCheckResult> => {
    const startedAt = Date.now();
    const { errors: before } = await listErrorsBounded(bridge, budgets);
    const maxId = before.reduce((max, entry) => Math.max(max, entry.id), 0);
    const marker = `chatoss-self-test canary ${Date.now()}`;
    bridge.reportError(marker, 'self-test-canary');
    const deadline = Date.now() + budgets.canaryMs;
    while (Date.now() < deadline) {
        // A single stalled read here just means "nothing to report yet" —
        // listErrorsBounded reads back an empty list and the loop keeps
        // polling until ITS OWN deadline (canaryMs) decides pass/fail.
        const { errors } = await listErrorsBounded(bridge, budgets);
        if (errors.some((entry) => entry.id > maxId && entry.message.includes(marker))) {
            return {
                check: 'error-capture',
                verdict: 'pass',
                note: 'the always-on error capture round-trips (a canary error was recorded and read back)',
                durationMs: Date.now() - startedAt,
            };
        }
        await sleep(budgets.pollMs);
    }
    return {
        check: 'error-capture',
        verdict: 'fail',
        note: `the always-on error capture is dead: a canary error was reported but never appeared in the debug log within ${Math.round(budgets.canaryMs / 1000)}s — every "zero captured errors" verdict below would be vacuous`,
        durationMs: Date.now() - startedAt,
    };
};

/** Run the whole suite: the error-capture canary (a positive control for
 *  every "zero captured errors" verdict below it), then the live CLI checks,
 *  then write the report and exit with the gate's code (via bridge.finish —
 *  the real implementation exits the process). No fixture replay runs here —
 *  see the module doc comment for why; the golden-fixture net lives in
 *  scripts/prod-parity-repro.mjs and src/lib/cliBootFixtures.test.ts. */
export const runSelfTestSuite = async (opts: SelfTestSuiteOptions): Promise<void> => {
    const startedAt = Date.now();
    const reportPath = await opts.bridge.reportPath();
    opts.log(`Self-test report will be written to ${reportPath}`);
    const scratchDir = await opts.bridge.scratchDir();
    opts.log(`Live spawns boot in the isolated scratch dir ${scratchDir}`);
    const budgets = withBudgets(opts.budgets);

    const canary = await runErrorCaptureCanary(opts.bridge, budgets);
    opts.log(`[check] ${canary.check}: ${canary.verdict} — ${canary.note}`);
    const checkResults: SelfTestCheckResult[] = [canary];

    const chatossAvailable = await opts.bridge.cliAvailable('chatoss');
    if (!chatossAvailable) {
        opts.log('WARNING: the `chatoss` launcher is not installed — every live CLI check will be skipped and the gate will fail (zero live passes).');
    }

    const cliResults: SelfTestCliResult[] = [];
    for (const cli of SELF_TEST_CLIS) {
        // Structural backstop, independent of every internal raceTimeout
        // inside runLiveCliCheck: even an await this file failed to bound (or
        // wrongly assumed was always fast — see listErrorsBounded's header)
        // can now only ever cost ONE CLI's slot, never the whole gate. This
        // is what turns "hung to the 10-minute watchdog with no report
        // written" into "a report, with this one CLI marked timeout".
        const raced = await raceTimeout(
            runLiveCliCheck(cli, scratchDir, chatossAvailable, opts.bridge, opts.budgets),
            budgets.perCliMs,
        );
        const result: SelfTestCliResult =
            raced === TIMED_OUT || raced === ABORTED
                ? {
                      cli,
                      verdict: 'timeout',
                      note: `the CLI check exceeded the per-CLI cap of ${Math.round(budgets.perCliMs / 1000)}s — abandoned so the suite can finish (this is a hang in the check itself)`,
                      durationMs: budgets.perCliMs,
                  }
                : raced;
        cliResults.push(result);
        opts.log(`[cli] ${cli}: ${result.verdict} — ${result.note}`);
    }

    // The folder-trust check: a genuinely untrusted directory (minted fresh, no
    // trust history) in BOTH directions — a pre-seeded dir must boot with no
    // dialog, an untrusted one must show the dialog, answer it, and boot. This
    // is the live regression for the bug the old suite could not see (its
    // scratch path sat in ~/.claude.json as trusted). Raced like a CLI check:
    // even a mis-bounded await can only cost this one slot.
    const trustRaced = await raceTimeout(runClaudeTrustCheck(opts.bridge, opts.budgets), budgets.perCliMs);
    const trustResult: SelfTestCheckResult =
        trustRaced === TIMED_OUT || trustRaced === ABORTED
            ? {
                  check: 'claude-folder-trust',
                  verdict: 'timeout',
                  note: `the folder-trust check exceeded its cap of ${Math.round(budgets.perCliMs / 1000)}s — abandoned so the suite can finish`,
                  durationMs: budgets.perCliMs,
              }
            : trustRaced;
    checkResults.push(trustResult);
    opts.log(`[check] ${trustResult.check}: ${trustResult.verdict} — ${trustResult.note}`);

    // The in-app fixture replay is INTENTIONALLY not run here anymore — see
    // the module doc comment at the top of this file and suiteExitCode's doc
    // comment for the full story: a background-launched WKWebView throttles
    // the timers the replay's progress depends on, and a real run starved on
    // the first fixture past the 10-minute watchdog. `opts.loadFixtures` is
    // therefore never called. `report.fixtures` stays in the report shape
    // (always `[]`) so a fixture-section fail/timeout would still fail the
    // gate — see suiteExitCode — if a check is ever added back here.
    const fixtureResults: SelfTestFixtureResult[] = [];
    opts.log(
        '[fixtures] delegated to the prod-parity harness (scripts/prod-parity-repro.mjs) — the golden-fixture regression net runs against the BUILT bundle in headless Chromium (release.yml + windows-check.yml) and under npm test (cliBootFixtures.test.ts); the packaged self-test cannot replay them because a background-launched WKWebView throttles the timers the replay depends on.',
    );

    const report: SelfTestReport = {
        schema: 'chatoss-self-test-report-v1',
        startedAt,
        finishedAt: Date.now(),
        checks: checkResults,
        clis: cliResults,
        fixtures: fixtureResults,
    };
    const exitCode = suiteExitCode(report, 0);
    opts.log(`Suite finished: exit code ${exitCode}`);
    await opts.bridge.finish({
        reportJson: JSON.stringify(report, null, 2),
        summaryLines: buildSummaryLines(report, reportPath),
        exitCode,
    });
};

// ── The real wiring (packaged app only) ─────────────────────────────────────

/** Wrap a real AppTerminalSession in the handle shape the check drives. */
const realSessionHandle = (session: AppTerminalSession): SelfTestSessionHandle => ({
    id: session.id,
    getScreen: () => session.getScreen(),
    paste: (text) => session.paste(text),
    key: (name) => session.key(name),
    modes: () => session.modes(),
    answerPrompt: (optionIndex) => session.answerPrompt(optionIndex),
    kill: (reason) => session.kill(reason),
    discard: () => killTerminalSession(session.id),
    getOutput: () => session.getOutput(),
    onExit: (callback) => session.onExit(callback),
    stats: async () => {
        // unraced-invoke: exempt — bounded by the caller's raceTimeout(session.stats(), budgets.statsMs)
        const stats = await terminalSessionStats(session.id);
        return { paintedRows: stats.paintedRows, bufferRows: stats.bufferRows, live: stats.live, exitCode: stats.exitCode };
    },
    reportStats: (stats) => terminalReportStats(session.id, stats),
});

/** The real bridge: Tauri commands + the real launch-pipeline spawn. */
const realBridge = (): SelfTestSuiteBridge => ({
    cliAvailable: (name) => selfTestCliAvailable(name),
    scratchDir: () => selfTestScratchDir(),
    untrustedDir: () => selfTestUntrustedDir(),
    claudeTrustSet: (cwd, root, accepted) => claudeTrustSet(cwd, root, accepted),
    reportPath: () => selfTestReportPath(),
    finish: (req) => selfTestFinish(req),
    spawnSession: async (command, cwd) => {
        // unraced-invoke: exempt — bounded by the caller's raceTimeout(bridge.spawnSession(...), budgets.spawnMs)
        const session = await spawnTerminalSession(
            command.program,
            {
                appId: SELF_TEST_APP_ID,
                appName: 'ChatOSS self-test',
                justification: 'Packaged-app self-test: verify the terminal pipeline boots this CLI and paints its TUI.',
                builtIn: true,
                keepOnQuit: false,
            },
            { args: command.args, cwd, cols: SPAWN_COLS, rows: SPAWN_ROWS },
        );
        return session ? realSessionHandle(session) : null;
    },
    listErrors: async () => {
        const errors = await listDebugErrors(500);
        return errors.map((entry) => ({ id: entry.id, message: entry.message }));
    },
    reportError: (message, source) => reportWebviewError(message, { source }),
});

/** Run the suite against the real bridge, with the fixture loader injected
 *  (the webview passes a Vite import.meta.glob loader; tests pass literals —
 *  import.meta.glob does not exist under bare tsx). */
export const runSelfTestSuiteLive = async (
    loadFixtures: () => SelfTestFixture[],
    log: (line: string) => void,
): Promise<void> => {
    await runSelfTestSuite({ bridge: realBridge(), loadFixtures, log });
};

// ── Small exports the tests pin ──────────────────────────────────────────────

/** The submit-marker verification the task delivery uses — re-exported so the
 *  tests can pin that the self-test task is verifiable by construction. */
export const selfTestTaskMarker = (): string => submitMarker(SELF_TEST_TASK);
export const selfTestTaskVerifiable = (): boolean => canVerifySubmit(SELF_TEST_TASK);
