// Run: npx tsx src/lib/selfTest.test.ts
//
// The webview half of the packaged-app self-test (postmortem card 2) — the
// decisions, not the bridge. The suite runner (runSelfTestSuite) takes its
// bridge as an INJECTED option precisely so these tests can drive every
// verdict path with fakes: no live CLIs, no Tauri, deterministic budgets in
// the tens of milliseconds.
//
// 🔴 The suite no longer replays the golden CLI boot fixtures (2026-09-02): a
// real gate run proved a background-launched WKWebView throttles the timers
// the replay's only progress signal (xterm's timer-gated write callbacks)
// depends on, and the run starved on the first fixture past the 10-minute
// watchdog. `runFixtureCheck` and `decodeFixtureChunks` stay exported and are
// still tested directly here (section 5 below) and by cliBootFixtures.test.ts
// — both run under bare `npx tsx`, where timers are never throttled — but
// `runSelfTestSuite` itself never calls `opts.loadFixtures` any more, and
// `report.fixtures` is always `[]`. The golden-fixture regression net for the
// BUILT bundle is scripts/prod-parity-repro.mjs (release.yml +
// windows-check.yml).
//
// 🔴 A reviewer proved every check below used to be vacuous: live CLIs
// "passed" on the launcher's own banner, "task delivered" could be the tty
// echoing a paste in cooked mode or a boot-frame redraw, the fixture replay
// (back when the suite still ran it) passed with zero fixtures bundled, the
// DECRQM assertion accepted 1 reply out of 6 queries, and "zero captured
// errors" had no positive control. Every section below pins the specific fix.
//
// What is pinned:
//   1. The reaper exemption predicate (isSelfTestSessionId) — the useChat
//      reaper must never dispose `chatoss-self-test:` identities.
//   2. suiteExitCode — the webview mirror of Rust's gate_exit_code (keep both
//      in sync; self_test.rs's inline tests pin the Rust half), including the
//      `checks` section. There is no zero-pass-in-fixtures rule anymore — an
//      empty (or skip-only) `fixtures` section must NOT fail the gate, but a
//      fixture entry that IS present and failed still does.
//   3. contentRowCount — the launcher's own `chatoss: launching …` banner
//      never counts as the CLI's paint.
//   4. decodeFixtureChunks — the streaming decoder across chunk boundaries.
//   5. The fixture replay (`runFixtureCheck`, exercised directly — the suite
//      itself no longer calls it): every committed fixture passes, replying
//      to EVERY DECRQM query the stream carries (not just one of them — the
//      opencode-wedged-session capture carries exactly 6), and a paint-less
//      stream fails.
//   6. The live CLI check: pass, no-paint, banner-only, cooked-mode, a
//      blocked prompt, the trust gate auto-answered, a REDRAWING (but
//      identical) standing prompt that must still trip within a bounded
//      number of polls rather than the full paint deadline, a trust dialog
//      that never dismisses even after 2 answer attempts, spawn timeout,
//      spawn denied, early exit (via onExit AND via stats when onExit never
//      fires), no-task, the work signal NO LONGER passing, the zero-errors
//      assertion (including a timed-out post-check error read counting as
//      zero, never a fail, but still noted), and both skip paths.
//   7. The error-capture canary — the suite's positive control for every
//      "zero captured errors" verdict below it.
//   8. The full suite: report shape (including `checks`) + the finish
//      request's exit code across every failure class, including a per-CLI
//      check that hangs on an await NOT internally raced — the structural
//      perCliMs cap must still let the suite finish and write a report.

import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import {
    SELF_TEST_SESSION_PREFIX,
    SELF_TEST_TASK,
    isSelfTestSessionId,
    suiteExitCode,
    paintedRowCount,
    contentRowCount,
    decodeFixtureChunks,
    runFixtureCheck,
    runLiveCliCheck,
    runClaudeTrustCheck,
    runSelfTestSuite,
    selfTestTaskVerifiable,
    type SelfTestReport,
    type SelfTestVerdict,
    type SelfTestSessionHandle,
    type SelfTestSuiteBridge,
    type SelfTestFixture,
} from './selfTest';

const FIXTURES_DIR = fileURLToPath(new URL('../../fixtures/cli-boot-streams', import.meta.url));

// Tiny budgets so the timeout paths run in milliseconds, not minutes.
const FAST_BUDGETS = {
    spawnMs: 60,
    paintMs: 60,
    taskMs: 60,
    inputMs: 30,
    screenMs: 30,
    statsMs: 30,
    killMs: 30,
    fixtureWriteMs: 500,
    pollMs: 10,
    settleMs: 10,
    holdMs: 5,
    canaryMs: 60,
    perCliMs: 500,
};

// ── 1. The reaper exemption ─────────────────────────────────────────────────

{
    assert.equal(isSelfTestSessionId(`${SELF_TEST_SESSION_PREFIX}opencode-probe`), true);
    assert.equal(isSelfTestSessionId('chatoss-self-test:'), true);
    assert.equal(isSelfTestSessionId('chatoss-self-test'), false, 'the colon is part of the identity');
    assert.equal(isSelfTestSessionId('launch/agent-1'), false, 'user conversations are never exempt');
    assert.equal(isSelfTestSessionId(''), false);
    assert.equal(isSelfTestSessionId('ChatOSS-SELF-TEST:x'), false, 'case-sensitive');
    console.log('ok  reaper exemption — only the exact chatoss-self-test: identity is exempt');
}

// ── 2. suiteExitCode — the webview mirror of Rust's gate_exit_code ──────────

const report = (
    clis: Array<[string, string]>,
    fixtures: Array<[string, string]>,
    checks: Array<[string, string]> = [],
): SelfTestReport => ({
    schema: 'chatoss-self-test-report-v1',
    startedAt: 0,
    finishedAt: 1,
    checks: checks.map(([check, verdict]) => ({ check, verdict: verdict as SelfTestVerdict, note: '' })),
    clis: clis.map(([cli, verdict]) => ({ cli, verdict: verdict as SelfTestVerdict, note: '' })),
    fixtures: fixtures.map(([fixture, verdict]) => ({ fixture, verdict: verdict as SelfTestVerdict, note: '' })),
});

{
    // All live CLIs pass + fixtures pass → the requested code stands.
    assert.equal(suiteExitCode(report([['opencode', 'pass'], ['claude', 'pass']], [['wedged', 'pass']]), 0), 0);
    // A skip is not a failure, but it is not a pass either.
    assert.equal(suiteExitCode(report([['opencode', 'skip'], ['claude', 'pass']], [['wedged', 'pass']]), 0), 0, 'one live pass keeps the gate green');
    // Any fail or timeout verdict → nonzero.
    assert.equal(suiteExitCode(report([['opencode', 'fail']], [['wedged', 'pass']]), 0), 1);
    assert.equal(suiteExitCode(report([['opencode', 'timeout']], [['wedged', 'pass']]), 0), 1, 'a timeout is a failure, never a wait-forever');
    assert.equal(suiteExitCode(report([['opencode', 'pass']], [['opencode-wedged-session', 'fail']]), 0), 1, 'a failed fixture fails the run even when every live CLI passed');
    // Zero live passes → nonzero, even when every fixture passed.
    assert.equal(suiteExitCode(report([['opencode', 'skip'], ['claude', 'skip'], ['codex', 'skip']], [['wedged', 'pass']]), 0), 1);
    assert.equal(suiteExitCode(report([], [['wedged', 'pass']]), 0), 1, 'an empty live phase is the same sin');
    // Fixtures are no longer required at all: the in-app fixture replay was
    // removed from the suite (delegated to prod-parity — see suiteExitCode's
    // doc comment), so `report.fixtures` is always `[]` in a real run now. An
    // empty fixtures array must NOT fail the gate by itself — but a fixture
    // entry that IS present and failed still counts (pinned above as
    // 'a failed fixture fails the run even when every live CLI passed').
    assert.equal(suiteExitCode(report([['opencode', 'pass']], []), 0), 0, 'an empty fixture phase is no longer a failure — fixtures are delegated to prod-parity');
    assert.equal(
        suiteExitCode(report([['opencode', 'pass']], [['bundled-fixtures', 'fail']]), 0),
        1,
        'a present-but-failing fixture entry still fails the run, even though an empty fixtures array would not',
    );
    // A failed CHECK (the error-capture canary) fails the run even when
    // every CLI and fixture passed — checks are the suite's positive
    // controls, and a dead one makes every other verdict meaningless.
    assert.equal(
        suiteExitCode(report([['opencode', 'pass']], [['wedged', 'pass']], [['error-capture', 'fail']]), 0),
        1,
        'a failed check fails the run even when every CLI and fixture passed',
    );
    console.log('ok  suiteExitCode — mirrors gate_exit_code on every verdict combination, including checks + the no-longer-required fixture section');
}

// ── 3. paintedRowCount + contentRowCount + the task marker ──────────────────

{
    assert.equal(paintedRowCount({ lines: ['', '  ', 'OpenCode', '', 'input'] }), 2);
    assert.equal(paintedRowCount({ lines: [] }), 0);
    // contentRowCount is paintedRowCount MINUS the launcher's own banner —
    // the exact gap a reviewer found: two banner rows used to count as "the
    // CLI painted its TUI".
    assert.equal(
        contentRowCount(['chatoss: launching opencode through ChatOSS …', 'OpenCode', '']),
        1,
        'the launcher banner never counts as painted content',
    );
    assert.equal(contentRowCount(['', '  ', '']), 0);
    assert.equal(contentRowCount(['  chatoss: something indented', 'real row']), 1, 'the banner match is indent-tolerant');
    assert.equal(selfTestTaskVerifiable(), true, 'the self-test task must be verifiable by submitMarker (≥8 chars)');
    console.log('ok  paintedRowCount + contentRowCount (banner excluded) + the self-test task is verifiable by construction');
}

// ── 4. decodeFixtureChunks — the streaming decoder across chunk boundaries ──

{
    // 'é' is 0xC3 0xA9 — split across two chunks, exactly the PTY-read-boundary
    // shape the streaming decoder exists for.
    const chunks = [
        { b64: Buffer.from([0xc3]).toString('base64'), tMs: 0 },
        { b64: Buffer.from([0xa9]).toString('base64'), tMs: 1 },
    ];
    assert.deepEqual(decodeFixtureChunks(chunks), ['', 'é']);
    console.log('ok  decodeFixtureChunks — multi-byte UTF-8 split across chunks decodes whole');
}

// ── 5. The fixture replay — real committed fixtures, real renderer ──────────

const loadCommittedFixtures = (): SelfTestFixture[] => {
    const files = readdirSync(FIXTURES_DIR)
        .filter((name) => name.endsWith('.json'))
        .sort();
    assert.ok(files.length > 0, `no fixtures found in ${FIXTURES_DIR}`);
    return files.map((name) => JSON.parse(readFileSync(join(FIXTURES_DIR, name), 'utf8')) as SelfTestFixture);
};

const runFixtureTests = async () => {
    const fixtures = loadCommittedFixtures();
    for (const fixture of fixtures) {
        const result = await runFixtureCheck(fixture);
        assert.equal(
            result.verdict,
            'pass',
            `${fixture.cli}-${fixture.variant}: ${result.note}`,
        );
        assert.ok((result.paintedRows ?? 0) > 0, `${fixture.cli}-${fixture.variant}: painted rows recorded`);
    }

    // The hunt's exact capture: BOTH counts are pinned, not just "some
    // replies came back" — a renderer answering 1 of 6 queries used to pass.
    const wedged = fixtures.find((fixture) => fixture.variant === 'wedged-session');
    assert.ok(wedged, 'the opencode-wedged-session fixture is bundled');
    const wedgedResult = await runFixtureCheck(wedged!);
    assert.equal(wedgedResult.verdict, 'pass', wedgedResult.note);
    assert.equal(wedgedResult.decrqmQueries, 6, 'the wedged-session capture carries exactly 6 DECRQM queries');
    assert.ok((wedgedResult.decrqmReplies ?? 0) >= 6, "the renderer answers every DECRQM query on the hunt's exact capture");

    // A paint-less stream is a FAIL — the wedged write queue's signature.
    const blank: SelfTestFixture = {
        cli: 'synthetic',
        cliVersion: 'test',
        variant: 'blank',
        cols: 80,
        rows: 24,
        chunks: [{ b64: '', tMs: 0 }],
    };
    const blankResult = await runFixtureCheck(blank);
    assert.equal(blankResult.verdict, 'fail', 'a stream that paints nothing must fail');
    assert.match(blankResult.note, /painted nothing/);

    console.log(`ok  fixture replay — all ${fixtures.length} committed fixtures pass (wedged-session: 6/6 DECRQM), a paint-less stream fails`);
};

// ── 6. The live CLI check — every verdict path with fakes ──────────────────

// The default fake TUI: a real box with the task already visible in its
// input area (so deliverTask's marker match succeeds trivially once boot
// passes control to it) — at least SELF_TEST_MIN_TUI_ROWS non-banner rows,
// and crucially NOT a shape detectPrompt recognises (no digits, no cursor
// glyph + "enter to confirm" hint, no [y/n], no "proceed?"), so the default
// case boots cleanly instead of getting stuck waiting for an answer.
const DEFAULT_TUI_SCREEN = ['┌─ fake tui ─┐', '│ > ' + SELF_TEST_TASK, '│ input box', '└──┘'];

// Claude Code 2.1.x's REAL trust dialog shape (launchTrust.test.ts / the live
// 2.1.272 capture), whose cursor opens on "No, exit". Module-scope because
// both the live-CLI check's trust-gate fake and the folder-trust check's
// fake session (below) show it.
const CLAUDE_TRUST_SCREEN = [
    '',
    ' Quick safety check: Is this a project you created or one you trust? (Like your',
    ' own code, a well-known open source project, or work from your team). If not,',
    " take a moment to review what's in this folder first.",
    '',
    " Claude Code'll be able to read, edit, and execute files here.",
    '',
    ' Security guide',
    '',
    ' ❯ No, exit',
    '   Yes, I trust this folder',
    '',
    ' Enter to confirm · Esc to cancel',
];

const fakeSession = (overrides?: Partial<SelfTestSessionHandle>): SelfTestSessionHandle => ({
    id: 'fake-session',
    getScreen: async () => ({
        lines: DEFAULT_TUI_SCREEN,
        cursor: { x: 0, y: 0 },
        cols: 80,
        rows: 24,
    }),
    paste: async () => true,
    key: async () => undefined,
    modes: async () => ({ bracketedPaste: true }),
    answerPrompt: async () => null,
    kill: async () => undefined,
    getOutput: () => '',
    onExit: () => () => undefined,
    stats: async () => ({ paintedRows: 5, bufferRows: 24, live: true, exitCode: null }),
    reportStats: async () => undefined,
    ...overrides,
});

/** The fake for a spawn into a genuinely UNTRUSTED minted dir: the REAL trust
 *  dialog until it is answered, then the normal TUI — what a real claude does
 *  (verified against claude 2.1.272: the dialog appears, one `[down, enter]`
 *  grants trust, the TUI boots). Used by fakeBridge's default spawnSession for
 *  `/tmp/self-test-untrusted-*` cwds, so the folder-trust check exercises both
 *  of its phases against plausible fake state. */
const fakeClaudeTrustSession = (): SelfTestSessionHandle => {
    let answered = false;
    return fakeSession({
        getScreen: async () => ({
            lines: answered ? DEFAULT_TUI_SCREEN : CLAUDE_TRUST_SCREEN,
            cursor: { x: 0, y: 0 },
            cols: 80,
            rows: 24,
        }),
        answerPrompt: async (_optionIndex: number) => {
            answered = true;
            return 'Yes, I trust this folder';
        },
    });
};

const fakeBridge = (overrides?: Partial<SelfTestSuiteBridge>): SelfTestSuiteBridge => {
    // Stateful default: reportError records the message, and listErrors
    // returns it back with id > 0 — so the error-capture canary passes by
    // default. Tests that count NEW errors during a live check must keep
    // their injected error ids above this (id: 1).
    let canaryMessage: string | null = null;
    // Folder-trust check state: claudeTrustSet records which minted dirs are
    // trusted, and the default spawnSession shows the trust dialog in a
    // minted dir that is NOT — exactly like a real claude. Other cwds (every
    // other check's '/tmp/scratch') keep the plain fake, so this changes
    // nothing for them.
    const trustedDirs = new Set<string>();
    let mintedDirs = 0;
    return {
        cliAvailable: async () => true,
        scratchDir: async () => '/tmp/self-test-scratch',
        untrustedDir: async () => `/tmp/self-test-untrusted-${++mintedDirs}`,
        claudeTrustSet: async (cwd, _root, accepted) => {
            if (accepted) trustedDirs.add(cwd);
            else trustedDirs.delete(cwd);
            return 1;
        },
        reportPath: async () => '/tmp/self-test-report.json',
        finish: async () => undefined,
        spawnSession: async (_command, cwd) =>
            cwd.includes('self-test-untrusted') && !trustedDirs.has(cwd) ? fakeClaudeTrustSession() : fakeSession(),
        listErrors: async () => (canaryMessage ? [{ id: 1, message: canaryMessage }] : []),
        reportError: (message) => {
            canaryMessage = message;
        },
        ...overrides,
    };
};

const runLiveCliTests = async () => {
    // Pass: boot (real content + raw mode + settled) + task delivered (exact
    // marker match) + zero errors.
    const pass = await runLiveCliCheck('opencode', '/tmp/scratch', true, fakeBridge(), FAST_BUDGETS);
    assert.equal(pass.verdict, 'pass', pass.note);
    assert.equal(pass.taskDelivered, true);
    assert.equal(pass.errors, 0);
    assert.equal(pass.bracketedPaste, true);
    assert.ok((pass.paintedRows ?? 0) > 0);
    assert.match(pass.note, /raw mode on/);

    // Fail: the TUI never paints (all blank — nothing but the old flawed
    // stats.paintedRows metric says otherwise, and that must not matter).
    const noPaint = await runLiveCliCheck(
        'opencode',
        '/tmp/scratch',
        true,
        fakeBridge({
            spawnSession: async () =>
                fakeSession({
                    getScreen: async () => ({ lines: ['', ''], cursor: { x: 0, y: 0 }, cols: 80, rows: 24 }),
                    stats: async () => ({ paintedRows: 5, bufferRows: 24, live: true, exitCode: null }),
                }),
        }),
        FAST_BUDGETS,
    );
    assert.equal(noPaint.verdict, 'fail', noPaint.note);
    assert.match(noPaint.note, /never painted/);

    // Fail: the screen shows ONLY the launcher's own banner — the exact
    // vacuous-pass a reviewer found (paintedRows: 2 from stats, wrapped
    // banner text, zero real content).
    const bannerOnly = await runLiveCliCheck(
        'opencode',
        '/tmp/scratch',
        true,
        fakeBridge({
            spawnSession: async () =>
                fakeSession({
                    getScreen: async () => ({
                        lines: ['chatoss: launching opencode through ChatOSS …', ''],
                        cursor: { x: 0, y: 0 },
                        cols: 80,
                        rows: 24,
                    }),
                    stats: async () => ({ paintedRows: 2, bufferRows: 24, live: true, exitCode: null }),
                }),
        }),
        FAST_BUDGETS,
    );
    assert.equal(bannerOnly.verdict, 'fail', bannerOnly.note);
    assert.match(bannerOnly.note, /never painted/);
    assert.match(bannerOnly.note, /banner/);

    // Fail: real content paints, but the tty never takes bracketed-paste
    // (raw) mode — the paste would have landed in the line discipline, and
    // the old check never asked.
    const cookedMode = await runLiveCliCheck(
        'opencode',
        '/tmp/scratch',
        true,
        fakeBridge({
            spawnSession: async () => fakeSession({ modes: async () => ({ bracketedPaste: false }) }),
        }),
        FAST_BUDGETS,
    );
    assert.equal(cookedMode.verdict, 'fail', cookedMode.note);
    assert.match(cookedMode.note, /raw mode/);

    // Skip (never a pass): a prompt detectPrompt recognises, that is NOT the
    // folder-trust gate — e.g. codex's "Update now (runs curl | sh)" banner.
    // The gate must never guess a menu answer.
    const promptScreen = ['1. Update now', '2. Skip', 'Press enter to continue'];
    let promptAnswerCalls = 0;
    const promptStanding = await runLiveCliCheck(
        'codex',
        '/tmp/scratch',
        true,
        fakeBridge({
            spawnSession: async () =>
                fakeSession({
                    getScreen: async () => ({ lines: promptScreen, cursor: { x: 0, y: 0 }, cols: 80, rows: 24 }),
                    answerPrompt: async () => {
                        promptAnswerCalls += 1;
                        return null;
                    },
                }),
        }),
        FAST_BUDGETS,
    );
    assert.equal(promptStanding.verdict, 'skip', promptStanding.note);
    assert.match(promptStanding.note, /will not answer/);
    assert.equal(promptAnswerCalls, 0, 'a non-trust prompt is never auto-answered');

    // Pass: the folder-trust gate IS auto-answered (the scratch dir is
    // app-owned) — Claude Code 2.1.x's real dialog shape (launchTrust.test.ts),
    // whose cursor opens on "No, exit". The fake screen switches to the
    // normal TUI once answered, so boot then task delivery both succeed.
    let trustAnswered = false;
    const trustAnswerCalls: number[] = [];
    const trustGate = await runLiveCliCheck(
        'claude',
        '/tmp/scratch',
        true,
        fakeBridge({
            spawnSession: async () =>
                fakeSession({
                    getScreen: async () => ({
                        lines: trustAnswered ? DEFAULT_TUI_SCREEN : CLAUDE_TRUST_SCREEN,
                        cursor: { x: 0, y: 0 },
                        cols: 80,
                        rows: 24,
                    }),
                    answerPrompt: async (optionIndex: number) => {
                        trustAnswerCalls.push(optionIndex);
                        trustAnswered = true;
                        return 'Yes, I trust this folder';
                    },
                }),
        }),
        FAST_BUDGETS,
    );
    assert.equal(trustGate.verdict, 'pass', trustGate.note);
    assert.deepEqual(trustAnswerCalls, [1], 'answerPrompt is called once, with the row that grants trust — never "No, exit" (index 0)');

    // Skip (bounded, NOT a 45s deadline fail): a standing NON-trust prompt
    // that keeps REDRAWING — an unrelated line changes every poll (a
    // blinking cursor or spinner would do this on a real screen) so the
    // whole-screen `linesKey` is never the same twice in a row, but the
    // prompt's own line + labels never change. The OLD lastChangeAt-based
    // exit reset on every redraw and would loop to the full paint deadline;
    // the identity-based promptSince must still trip within a handful of
    // polls. Uses a wider paintMs/settleMs gap than FAST_BUDGETS so the two
    // behaviours (bounded vs. deadline-bound) are actually distinguishable.
    let redrawTick = 0;
    const redrawPolls: number[] = [];
    const redrawingPrompt = await runLiveCliCheck(
        'codex',
        '/tmp/scratch',
        true,
        fakeBridge({
            spawnSession: async () =>
                fakeSession({
                    getScreen: async () => {
                        redrawTick += 1;
                        redrawPolls.push(redrawTick);
                        return {
                            lines: [`tick ${redrawTick}`, '1. Update now', '2. Skip', 'Press enter to continue'],
                            cursor: { x: 0, y: 0 },
                            cols: 80,
                            rows: 24,
                        };
                    },
                    answerPrompt: async () => null,
                }),
        }),
        { ...FAST_BUDGETS, paintMs: 2_000, settleMs: 20, pollMs: 10 },
    );
    assert.equal(redrawingPrompt.verdict, 'skip', redrawingPrompt.note);
    assert.match(redrawingPrompt.note, /will not answer/);
    assert.ok(
        redrawPolls.length < 20,
        `a redrawing-but-identical prompt must trip within a bounded number of polls (got ${redrawPolls.length}), never the full 2000ms/10ms=200-poll deadline`,
    );

    // Skip (blocked): a trust dialog that keeps answering "yes" but NEVER
    // actually dismisses (the hunt's own capture: the cursor visibly moves to
    // "Yes, I trust this folder" but the dialog redraws anyway). Exactly 2
    // answer attempts, then fall through to blocked — never an unbounded
    // retry loop.
    let trustAnswerAttempts = 0;
    const neverDismissedTrust = await runLiveCliCheck(
        'claude',
        '/tmp/scratch',
        true,
        fakeBridge({
            spawnSession: async () =>
                fakeSession({
                    getScreen: async () => ({
                        lines: CLAUDE_TRUST_SCREEN,
                        cursor: { x: 0, y: 0 },
                        cols: 80,
                        rows: 24,
                    }),
                    answerPrompt: async () => {
                        trustAnswerAttempts += 1;
                        return 'Yes, I trust this folder';
                    },
                }),
        }),
        { ...FAST_BUDGETS, paintMs: 2_000, settleMs: 20, pollMs: 10 },
    );
    assert.equal(neverDismissedTrust.verdict, 'skip', neverDismissedTrust.note);
    assert.match(neverDismissedTrust.note, /will not answer/);
    assert.equal(trustAnswerAttempts, 2, 'the trust gate gets exactly 2 answer attempts before giving up, never an unbounded retry');

    console.log(
        'ok  waitForBoot prompt identity — a redrawing-but-unchanged prompt trips within a bounded number of polls, ' +
            'and a trust dialog that never dismisses gives up after exactly 2 answers',
    );

    // Timeout: the spawn never resolves — a hang is a FAIL, never a wait-forever.
    const hung = await runLiveCliCheck(
        'opencode',
        '/tmp/scratch',
        true,
        fakeBridge({ spawnSession: () => new Promise(() => undefined) }),
        FAST_BUDGETS,
    );
    assert.equal(hung.verdict, 'timeout', hung.note);

    // Fail: the spawn was denied (null session).
    const denied = await runLiveCliCheck(
        'opencode',
        '/tmp/scratch',
        true,
        fakeBridge({ spawnSession: async () => null }),
        FAST_BUDGETS,
    );
    assert.equal(denied.verdict, 'fail', denied.note);

    // Fail: the CLI exits before its TUI paints (onExit fires) — fails fast
    // with the output tail.
    const earlyExit = await runLiveCliCheck(
        'opencode',
        '/tmp/scratch',
        true,
        fakeBridge({
            spawnSession: async () =>
                fakeSession({
                    getOutput: () => 'sh: chatoss: command not found',
                    onExit: (cb) => {
                        cb(127);
                        return () => undefined;
                    },
                }),
        }),
        FAST_BUDGETS,
    );
    assert.equal(earlyExit.verdict, 'fail', earlyExit.note);
    assert.match(earlyExit.note, /command not found/);

    // Fail: the CLI died, but onExit never fired for it (registered
    // asynchronously in the real terminalApi.ts and can miss an instant
    // death) — the stats row is authoritative.
    const earlyExitViaStats = await runLiveCliCheck(
        'opencode',
        '/tmp/scratch',
        true,
        fakeBridge({
            spawnSession: async () =>
                fakeSession({
                    stats: async () => ({ paintedRows: 0, bufferRows: 24, live: false, exitCode: 1 }),
                }),
        }),
        FAST_BUDGETS,
    );
    assert.equal(earlyExitViaStats.verdict, 'fail', earlyExitViaStats.note);
    assert.match(earlyExitViaStats.note, /exited before its TUI settled/);

    // Fail: the task never lands (no marker, no work output) — the TUI boots
    // fine, but the input box never shows the task.
    const noTask = await runLiveCliCheck(
        'opencode',
        '/tmp/scratch',
        true,
        fakeBridge({
            spawnSession: async () =>
                fakeSession({
                    getScreen: async () => ({ lines: ['menu', 'pick a model', 'more text'], cursor: { x: 0, y: 0 }, cols: 80, rows: 24 }),
                }),
        }),
        FAST_BUDGETS,
    );
    assert.equal(noTask.verdict, 'fail', noTask.note);
    assert.equal(noTask.taskDelivered, false);
    assert.match(noTask.note, /never appeared/);

    // Fail (NEW — the work signal is NEVER a pass here): real output follows
    // the paste, but the marker never appears on screen. A reviewer found
    // this exact shape ("something redrew") passing before.
    let workSignalOutput = '';
    const workSignalNowFails = await runLiveCliCheck(
        'opencode',
        '/tmp/scratch',
        true,
        fakeBridge({
            spawnSession: async () =>
                fakeSession({
                    getScreen: async () => ({ lines: ['working…', 'line 2', 'line 3'], cursor: { x: 0, y: 0 }, cols: 80, rows: 24 }),
                    paste: async () => {
                        // Output arrives AFTER the paste resolves, well past
                        // MIN_WORK_BYTES — the signal a redraw produces.
                        setTimeout(() => {
                            workSignalOutput = 'x'.repeat(500);
                        }, 2);
                        return true;
                    },
                    getOutput: () => workSignalOutput,
                }),
        }),
        FAST_BUDGETS,
    );
    assert.equal(workSignalNowFails.verdict, 'fail', workSignalNowFails.note);
    assert.match(workSignalNowFails.note, /redraw is not delivery/);

    // Fail: a webview error captured DURING the check fails the run. The
    // canary id (1) must stay below this injected error's id.
    let errorListed = false;
    const captured = await runLiveCliCheck(
        'opencode',
        '/tmp/scratch',
        true,
        fakeBridge({
            listErrors: async () => (errorListed ? [{ id: 5, message: 'ReferenceError: r is not defined' }] : []),
            spawnSession: async () => {
                errorListed = true;
                return fakeSession();
            },
        }),
        FAST_BUDGETS,
    );
    assert.equal(captured.verdict, 'fail', captured.note);
    assert.equal(captured.errors, 1);
    assert.match(captured.note, /ReferenceError/);

    // Pass (NEW): the POST-check error read itself times out. Lost evidence
    // is not evidence of a bug — this must NOT fail the CLI solely because
    // the read never came back — but it must be called out explicitly rather
    // than silently reported as an unqualified "zero captured errors". The
    // FIRST listErrors call (the pre-check "before" read) answers normally;
    // only the SECOND (the post-check read) hangs past budgets.statsMs.
    let listErrorsCalls = 0;
    const errorReadTimeout = await runLiveCliCheck(
        'opencode',
        '/tmp/scratch',
        true,
        fakeBridge({
            listErrors: () => {
                listErrorsCalls += 1;
                return listErrorsCalls === 1
                    ? Promise.resolve<Array<{ id: number; message: string }>>([])
                    : new Promise<Array<{ id: number; message: string }>>(() => undefined);
            },
        }),
        FAST_BUDGETS,
    );
    assert.equal(errorReadTimeout.verdict, 'pass', errorReadTimeout.note);
    assert.equal(errorReadTimeout.errors, 0, 'a timed-out post-check read counts as zero errors, never a fail by itself');
    assert.match(errorReadTimeout.note, /captured-error read timed out — treated as zero/);

    // Skip: the CLI is not installed.
    const missingCli = await runLiveCliCheck(
        'codex',
        '/tmp/scratch',
        true,
        fakeBridge({ cliAvailable: async (name) => name !== 'codex' }),
        FAST_BUDGETS,
    );
    assert.equal(missingCli.verdict, 'skip', missingCli.note);

    // The availability probe asks for the BINARY name, not a stale id: the
    // launch id IS the binary name since card 14 (target_binary), and the
    // legacy alias still resolves to the real `claude` binary.
    const probed: string[] = [];
    await runLiveCliCheck(
        'claude',
        '/tmp/scratch',
        true,
        fakeBridge({
            cliAvailable: async (name) => {
                probed.push(name);
                return true;
            },
        }),
        FAST_BUDGETS,
    );
    assert.deepEqual(probed, ['claude'], 'the probe must ask for the real binary name');

    // Skip: the `chatoss` launcher itself is missing — nothing was spawned.
    const missingChatoss = await runLiveCliCheck('opencode', '/tmp/scratch', false, fakeBridge(), FAST_BUDGETS);
    assert.equal(missingChatoss.verdict, 'skip', missingChatoss.note);
    assert.match(missingChatoss.note, /chatoss/);

    console.log(
        'ok  live CLI check — pass, no-paint, banner-only, cooked-mode, blocked-prompt, trust-gate, spawn-timeout, denied, ' +
            'early-exit (onExit + stats), no-task, work-signal-now-fails, captured-error, timed-out-error-read, and both skip paths',
    );
};

// ── 7b. The folder-trust check — a genuinely untrusted dir, both directions ──
//
// 🔴 The live bug this check exists for: every Launch agent gets a fresh
// worktree, every claude spawn hit the trust dialog, and the app's screen
// answer raced the dialog's redraw — two concurrent answers send two Downs,
// the two-item list wraps back onto "No, exit", and the follow-up Enter quits
// the CLI with code 1 (reproduced live on 2.1.272). The fix: seed the CLI's
// own config so the dialog never appears (deterministic), keep the screen
// answer as fallback. The check drives BOTH halves; these tests pin that each
// half can actually FAIL (a vacuous pass is worse than a fail — the suite's
// own doctrine).
const runTrustCheckTests = async () => {
    // Pass: the seeded dir boots with NO gate; the untrusted dir shows the
    // real dialog, gets it answered, and boots. Also pins the call shape:
    // seed(accepted=true) for the first dir, clear(accepted=false) for the
    // second, and exactly ONE answerPrompt in the untrusted phase. Delegates
    // to one INNER bridge so the default stateful fakes (trustedDirs +
    // dialog-when-untrusted) stay wired together.
    const trustCalls: Array<{ cwd: string; accepted: boolean }> = [];
    let answerCalls = 0;
    const inner = fakeBridge();
    const passBridge = fakeBridge({
        claudeTrustSet: async (cwd, root, accepted) => {
            trustCalls.push({ cwd, accepted });
            return inner.claudeTrustSet(cwd, root, accepted);
        },
        spawnSession: async (command, cwd) => {
            const session = await inner.spawnSession(command, cwd);
            if (session && cwd.includes('untrusted-2')) {
                const original = session.answerPrompt.bind(session);
                session.answerPrompt = async (index) => {
                    answerCalls += 1;
                    return original(index);
                };
            }
            return session;
        },
    });
    const pass = await runClaudeTrustCheck(passBridge, FAST_BUDGETS);
    assert.equal(pass.verdict, 'pass', pass.note);
    assert.ok(pass.note.includes('seeded dir: booted with no trust dialog'), 'names the seeded half');
    assert.ok(pass.note.includes('dialog answered on screen'), 'names the fallback half');
    assert.deepEqual(
        trustCalls,
        [
            { cwd: '/tmp/self-test-untrusted-1', accepted: true },
            { cwd: '/tmp/self-test-untrusted-2', accepted: false },
        ],
        'phase A seeds the first minted dir; phase B clears the second',
    );
    assert.equal(answerCalls, 1, 'the untrusted phase answers the gate exactly once, sequentially');

    // Fail: the seeded dir shows the gate ANYWAY — the pre-seed did not take.
    // The check must FAIL, never pass vacuously on "the agent started anyway".
    const seedDidNotTake = await runClaudeTrustCheck(
        fakeBridge({
            // Seeding is a no-op (returns 0, records nothing) and every dir
            // still shows the dialog: the exact "seed silently didn't apply"
            // shape.
            claudeTrustSet: async () => 0,
            spawnSession: async () => fakeClaudeTrustSession(),
        }),
        FAST_BUDGETS,
    );
    assert.equal(seedDidNotTake.verdict, 'fail', seedDidNotTake.note);
    assert.match(seedDidNotTake.note, /appeared ANYWAY/);

    // Fail: the UNTRUSTED dir never shows the gate — the check would be
    // vacuous (it never exercised the trust path). The old suite's exact
    // failure mode (its scratch path sat in ~/.claude.json as trusted).
    const neverShowed = await runClaudeTrustCheck(
        fakeBridge({ spawnSession: async () => fakeSession() }),
        FAST_BUDGETS,
    );
    assert.equal(neverShowed.verdict, 'fail', neverShowed.note);
    assert.match(neverShowed.note, /NEVER appeared/);

    // Fail: the CLI QUITS at the dialog (the live bug's exact outcome — the
    // answer landed on "No, exit") instead of booting after it is answered.
    // Only the UNTRUSTED phase dies; the seeded phase stays healthy so the
    // failure lands where the bug lives.
    const diedAtDialog = await runClaudeTrustCheck(
        fakeBridge({
            spawnSession: async (_command, cwd) => {
                if (!cwd.includes('untrusted-2')) return fakeSession();
                return fakeSession({
                    getScreen: async () => ({ lines: CLAUDE_TRUST_SCREEN, cursor: { x: 0, y: 0 }, cols: 80, rows: 24 }),
                    onExit: (callback) => {
                        const timer = setTimeout(() => callback(1), 30);
                        return () => clearTimeout(timer);
                    },
                });
            },
        }),
        { ...FAST_BUDGETS, paintMs: 500 },
    );
    assert.equal(diedAtDialog.verdict, 'fail', diedAtDialog.note);
    assert.match(diedAtDialog.note, /did not survive/);

    // Skip: claude is not installed — nothing to verify against.
    const noClaude = await runClaudeTrustCheck(
        fakeBridge({ cliAvailable: async (name) => name !== 'claude' }),
        FAST_BUDGETS,
    );
    assert.equal(noClaude.verdict, 'skip', noClaude.note);

    console.log('ok  folder-trust check — seeded pass + untrusted pass, seed-did-not-take fails, no-gate fails, death-at-dialog fails, missing CLI skips');
};

// ── 7. The full suite — report shape + the finish request's exit code ───────

/** A fixture that passes cleanly (real content, no DECRQM) — used wherever a
 *  scenario needs the FIXTURE phase to be a non-issue so it isolates
 *  whatever it's actually testing. */
const passingFixture = (variant: string): SelfTestFixture => ({
    cli: 'opencode',
    cliVersion: 'test',
    variant,
    cols: 80,
    rows: 24,
    chunks: [{ b64: Buffer.from('hello world, a real TUI painted here').toString('base64'), tMs: 0 }],
});

const runSuiteTests = async () => {
    // (a) Everything passes → exit 0; report carries `checks` (the canary
    // FIRST, then the folder-trust check — see section 7b) alongside `clis`.
    // `fixtures` is ALWAYS empty now — the in-app fixture replay was removed
    // from the suite (delegated to prod-parity; see selfTest.ts's module doc
    // comment) — even though the injected loader below still returns one:
    // `opts.loadFixtures` is simply never called, so a stray fixture from a
    // stale caller can never sneak into the report either. The suite instead
    // logs an advisory line naming where the fixture coverage now lives.
    const captured: { req: { reportJson: string; summaryLines: string[]; exitCode: number } | null } = { req: null };
    const logs: string[] = [];
    await runSelfTestSuite({
        bridge: fakeBridge({
            finish: async (req) => {
                captured.req = req;
            },
        }),
        loadFixtures: () => [passingFixture('wedged-session')],
        log: (line) => logs.push(line),
        budgets: FAST_BUDGETS,
    });
    assert.ok(captured.req, 'the suite must call finish');
    assert.equal(captured.req.exitCode, 0);
    const parsed = JSON.parse(captured.req.reportJson) as SelfTestReport;
    assert.equal(parsed.schema, 'chatoss-self-test-report-v1');
    assert.equal(parsed.checks.length, 2);
    assert.equal(parsed.checks[0].check, 'error-capture');
    assert.equal(parsed.checks[0].verdict, 'pass');
    assert.equal(parsed.checks[1].check, 'claude-folder-trust');
    assert.equal(parsed.checks[1].verdict, 'pass');
    assert.equal(parsed.clis.length, 3);
    assert.ok(parsed.clis.every((entry) => entry.verdict === 'pass'));
    assert.equal(parsed.fixtures.length, 0, 'the fixture replay is delegated to prod-parity — the suite never populates this section');
    assert.ok(captured.req.summaryLines.length > 0);
    assert.ok(logs.some((line) => line.includes('[check] error-capture: pass')));
    assert.ok(logs.some((line) => line.includes('[check] claude-folder-trust: pass')));
    assert.ok(logs.some((line) => line.includes('[cli] opencode: pass')));
    assert.ok(
        logs.some((line) => line.startsWith('[fixtures] delegated')),
        'the suite logs an advisory line explaining where the fixture coverage now lives',
    );

    // (b) Zero live passes (nothing installed) → exit 1, even with a passing
    // fixture and a healthy canary — never a green gate "having tested
    // nothing".
    const zeroLivePasses: { req: { exitCode: number } | null } = { req: null };
    await runSelfTestSuite({
        bridge: fakeBridge({
            cliAvailable: async () => false,
            finish: async (req) => {
                zeroLivePasses.req = req;
            },
        }),
        loadFixtures: () => [passingFixture('wedged-session')],
        log: () => undefined,
        budgets: FAST_BUDGETS,
    });
    assert.ok(zeroLivePasses.req, 'the suite must call finish even when everything is skipped');
    assert.equal(zeroLivePasses.req.exitCode, 1, 'zero live passes must fail the gate');

    // (c) The error-capture canary is dead (reported errors never appear) →
    // exit 1, with the error-capture check itself failing — every "zero
    // captured errors" verdict elsewhere would otherwise be meaningless.
    const canaryDead: { req: { reportJson: string; exitCode: number } | null } = { req: null };
    await runSelfTestSuite({
        bridge: fakeBridge({
            reportError: () => undefined,
            listErrors: async () => [],
            finish: async (req) => {
                canaryDead.req = req;
            },
        }),
        loadFixtures: () => [passingFixture('wedged-session')],
        log: () => undefined,
        budgets: FAST_BUDGETS,
    });
    assert.ok(canaryDead.req);
    assert.equal(canaryDead.req.exitCode, 1, 'a dead error-capture canary must fail the gate');
    const canaryReport = JSON.parse(canaryDead.req.reportJson) as SelfTestReport;
    assert.equal(canaryReport.checks[0].check, 'error-capture');
    assert.equal(canaryReport.checks[0].verdict, 'fail');
    assert.match(canaryReport.checks[0].note, /every "zero captured errors" verdict/);

    // (d) A per-CLI check hangs on an await that is NOT (and by design is
    // NEVER) raced internally: `cliAvailable` is documented as a fast sync
    // metadata call, so runLiveCliCheck never bounds it with its own
    // raceTimeout. The per-CLI cap in runSelfTestSuite is the structural
    // backstop for exactly this shape of bug — a mis-bounded (or
    // wrongly-assumed-fast) await inside the check must cost at most one
    // CLI's slot, never hang the whole gate. `chatoss` itself must still
    // answer so the suite reaches the per-CLI loop at all; only the
    // per-binary probes inside it hang. Exercises FAST_BUDGETS.perCliMs.
    const hangingCheck: { req: { reportJson: string; exitCode: number } | null } = { req: null };
    await runSelfTestSuite({
        bridge: fakeBridge({
            cliAvailable: (name) => (name === 'chatoss' ? Promise.resolve(true) : new Promise<boolean>(() => undefined)),
            finish: async (req) => {
                hangingCheck.req = req;
            },
        }),
        loadFixtures: () => [passingFixture('wedged-session')],
        log: () => undefined,
        budgets: FAST_BUDGETS,
    });
    assert.ok(hangingCheck.req, 'the suite must call finish even when every CLI check hangs internally');
    const hangingReport = JSON.parse(hangingCheck.req.reportJson) as SelfTestReport;
    assert.equal(hangingReport.clis.length, 3, 'every CLI still gets a result, even an abandoned one');
    assert.ok(
        hangingReport.clis.every((entry) => entry.verdict === 'timeout'),
        'a hung check is reported as a timeout, never left unresolved',
    );
    assert.ok(
        hangingReport.clis.every((entry) => /per-CLI cap/.test(entry.note)),
        "the note names the structural per-CLI cap, not the check's own (never-fired) internal timeout wording",
    );
    assert.equal(hangingCheck.req.exitCode, 1, 'zero live passes (every CLI abandoned) must still fail the gate');

    console.log('ok  full suite — report shape (checks + clis + fixtures, fixtures always empty) and exit codes across every failure class (a)-(d)');
};

const run = async () => {
    await runFixtureTests();
    await runLiveCliTests();
    await runTrustCheckTests();
    await runSuiteTests();
    console.log('\nselfTest.test.ts: all assertions passed');
};
run().catch((err) => {
    console.error(`\nselfTest FAILED: ${err instanceof Error ? err.stack ?? err.message : String(err)}`);
    process.exit(1);
});
