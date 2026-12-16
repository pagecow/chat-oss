// Run: npx tsx src/lib/launchSubmit.test.ts
//
// 🔴 The two pieces that decide whether a terminal agent ACTUALLY GOT ITS TASK,
// and the abort race that decides whether Stop is felt.
//
// Why these exist: a PTY starts in the kernel's COOKED line discipline, so a
// paste sent before the CLI switches the terminal to raw mode is echoed once and
// swallowed — it never reaches the CLI at all. Nothing checked, so a whole batch
// of agents that received no prompt sat quiet at empty input boxes and the status
// machine reported them `idle` = "turn complete". The orchestrator read the green
// cards and told the user the work was done.
//
// The check has to run on the CLI's RENDERED SCREEN, not on the raw byte stream.
// That is not a stylistic preference: verifying against raw bytes was tried
// against a real Claude Code, which interleaves cursor moves between characters,
// and it reported "not received" for a task that had landed perfectly — so the
// task was re-sent twice and RAN THREE TIMES.
//
// Fixtures below are the real shapes, taken from live captures of
// `chatoss launch <cli>` in a 120x34 PTY.

import assert from 'node:assert/strict';
import { ABORTED, flattenScreen, raceAbort, raceTimeout, screenShowsTask, submitMarker, TIMED_OUT } from './launchSubmit';

const TASK = 'Investigate why the commit footer is being added and report back with the file and line.';

// ── submitMarker ─────────────────────────────────────────────────────────────
// Words, not characters, and normalised: a TUI wraps the task into its input box
// at whatever width it likes, so the needle must survive re-wrapping.
assert.equal(submitMarker(TASK), 'investigate why the commit footer is', 'the marker is the first six words, lowercased');
assert.equal(
    submitMarker('  Ragged\n\n  whitespace \t everywhere  now  ok  '),
    'ragged whitespace everywhere now ok',
    'newlines, tabs and runs of spaces all collapse',
);
assert.ok(submitMarker('x'.repeat(300)).length <= 60, 'a single enormous word is capped');
// A task with almost no text has no distinctive marker — the caller must not
// resend on the strength of it (see the < 8 guard in verifySubmit).
assert.ok(submitMarker('go').length < 8, 'a trivially short task yields no usable marker');

// ── flattenScreen ────────────────────────────────────────────────────────────
// The real parked-OpenCode screen: the task is NOT there, only the placeholder.
const openCodeNeverGotIt = [
    '',
    '                        ┃',
    '                        ┃  Ask anything... "Fix broken tests"',
    '                        ┃',
    '                        ┃  Build · glm-5.3-flash:cloud ChatOSS',
    '                        tab agents  ctrl+p commands',
    '   ~/Documents/chat-oss-projects/chat-oss/.chatoss/worktrees/launch-commit-footer-investigation:launch/',
];
assert.ok(
    !flattenScreen(openCodeNeverGotIt).includes(submitMarker(TASK)),
    '🔴 a swallowed task is correctly detected as NOT received',
);

// The same CLI after the task landed — wrapped across lines, which is exactly
// why the comparison is whitespace-insensitive.
const openCodeGotIt = [
    '   ┃',
    '   ┃  Investigate why the commit footer',
    '   ┃  is being added and report back with the file and line.',
    '   ┃',
    '      Looking at the repo now…',
];
assert.ok(
    flattenScreen(openCodeGotIt).includes(submitMarker(TASK)),
    'a task wrapped across two lines is still recognised as received',
);

// Claude Code's shape: the task echoed after its `❯`, then its own transcript.
const claudeGotIt = [
    ' ▐▛███▛█   Claude Code v2.1.252',
    '',
    '❯ Investigate why the commit footer is being added and report back with the file and line.',
    '',
    '⏺ Reading the git history…',
    '────────────────────────────────────────────',
    '❯',
    '  ⏵⏵ accept edits on (shift+tab to cycle) · ← for agents',
];
assert.ok(flattenScreen(claudeGotIt).includes(submitMarker(TASK)), 'Claude Code echoes the task into its transcript');

// Case must not matter — a TUI is free to restyle what it echoes.
assert.ok(
    flattenScreen(['❯ INVESTIGATE WHY THE COMMIT FOOTER IS BEING ADDED']).includes(submitMarker(TASK)),
    'the comparison is case-insensitive',
);
// An empty screen is never a match (and must not throw).
assert.equal(flattenScreen([]), '', 'an empty screen flattens to nothing');
assert.ok(!flattenScreen(['', '   ', '']).includes(submitMarker(TASK)), 'a blank screen is not a match');

// ── raceAbort ────────────────────────────────────────────────────────────────
// For the Rust commands that cannot be cancelled. `git_worktree_add` blocks for
// tens of seconds on a large repo; checking the abort signal on both SIDES of the
// call leaves its whole duration unguarded, which is why Stop did nothing visible
// for minutes on a batch of five.
async function testRaceAbort() {
    // No signal → transparent passthrough.
    assert.equal(await raceAbort(Promise.resolve('done')), 'done', 'with no signal the value passes through');

    // Already aborted → ABORTED immediately, without waiting for the work.
    const preAborted = AbortSignal.abort();
    let slowSettled = false;
    const slow = new Promise<string>((resolve) => {
        setTimeout(() => {
            slowSettled = true;
            resolve('too late');
        }, 50);
    });
    assert.equal(await raceAbort(slow, preAborted), ABORTED, 'an already-aborted signal short-circuits');
    assert.equal(slowSettled, false, '🔴 and it does NOT wait for the uncancellable work to finish');

    // Aborting mid-flight resolves at once, and the work still completes behind us
    // (which is why the caller has to clean up after it).
    const controller = new AbortController();
    let landed = false;
    const inFlight = new Promise<string>((resolve) => {
        setTimeout(() => {
            landed = true;
            resolve('landed');
        }, 60);
    });
    const raced = raceAbort(inFlight, controller.signal);
    controller.abort();
    assert.equal(await raced, ABORTED, 'an abort during the work wins the race');
    assert.equal(landed, false, 'the race resolved before the work did');
    assert.equal(await inFlight, 'landed', 'the uncancellable work still completes — the caller rolls it back');

    // Work that finishes first wins, and a signal that never fires is harmless.
    const quick = new AbortController();
    assert.equal(await raceAbort(Promise.resolve(7), quick.signal), 7, 'work that wins the race returns its value');

    // A rejection propagates rather than being swallowed as an abort — a git
    // failure must surface as a spawn failure, not as "the user cancelled".
    await assert.rejects(
        () => raceAbort(Promise.reject(new Error('BRANCH_EXISTS')), new AbortController().signal),
        /BRANCH_EXISTS/,
        'errors are not disguised as cancellation',
    );
}

await testRaceAbort();

// ── raceTimeout ─────────────────────────────────────────────────────────────
// 🔴 The 2026-09-01 Launch hang: `await session.paste(task)` never resolved in
// the packaged app. With no deadline AND no abort race on that await, the
// spawn — and therefore the turn, and therefore Stop — was wedged for 20
// minutes. Every PTY-affecting await now races BOTH, so a wedged command costs
// one reported failure instead of the whole app.
async function testRaceTimeout(): Promise<void> {
    // Work that finishes first wins.
    const quick = new AbortController();
    assert.equal(await raceTimeout(Promise.resolve('wrote it'), 5_000, quick.signal), 'wrote it', 'work that beats the deadline returns its value');

    // A deadline that fires resolves TIMED_OUT without waiting for the work.
    let settled = false;
    const never = new Promise<string>((resolve) => {
        setTimeout(() => {
            settled = true;
            resolve('too late');
        }, 120);
    });
    assert.equal(await raceTimeout(never, 25), TIMED_OUT, 'a wedged await resolves TIMED_OUT at the deadline');
    assert.equal(settled, false, '🔴 and the caller stops waiting without inventing an outcome for the work');
    assert.equal(await never, 'too late', 'the uncancellable work still completes behind us — the caller may need to clean up after it');

    // Abort wins over both work and deadline, and pre-abort short-circuits.
    const preAborted = AbortSignal.abort();
    assert.equal(await raceTimeout(Promise.resolve('x'), 5_000, preAborted), ABORTED, 'an already-aborted signal wins instantly');
    const controller = new AbortController();
    const midFlight = raceTimeout(new Promise<string>(() => {}), 60_000, controller.signal);
    controller.abort();
    assert.equal(await midFlight, ABORTED, 'Stop beats even a 60s deadline');

    // The two sentinels are distinct: "you pressed Stop" and "the input bridge
    // never completed" must surface as different messages.
    assert.notEqual(ABORTED, TIMED_OUT, 'ABORTED and TIMED_OUT are different outcomes');

    // A rejection still propagates — a real error is never disguised as a
    // timeout (the caller could otherwise "successfully" spawn nothing).
    await assert.rejects(
        () => raceTimeout(Promise.reject(new Error('no such terminal session')), 5_000),
        /no such terminal session/,
        'errors are not disguised as timeouts',
    );
}

await testRaceTimeout();

// ── screenShowsTask — the layered task-on-screen check ──────────────────────
// 🔴 The 2026-09-01 live wedge, verbatim: a real OpenCode card runs at ~80×16,
// and OpenCode draws its message bubble ~19 columns wide — a task brief is
// shredded into ~18-character fragments with WORDS split at the wrap (the real
// capture rendered "for allowlisted" as `fo` + `r allowlisted`). The old
// contiguous-only check could NEVER match there, so a task OpenCode had accepted
// AND STARTED WORKING was re-pasted on every retry — the agent ran the same
// investigation three times for six minutes and the app reported "never received
// its task". The layers below are pinned with the real shapes.
async function testScreenShowsTask(): Promise<void> {
    const task =
        'Investigate where the ChatOSS code engine instructs agents about git commit trailers and report exact file paths.';

    // Layer 'exact': a wide Claude Code style echo — marker contiguous.
    {
        const lines = ['', '│ Investigate where the chatoss code engine instructs', '', '❯ _'];
        assert.equal(screenShowsTask(lines, task), 'exact', 'a verbatim echo matches exactly');
    }

    // Layer 'wrapped': the REAL OpenCode-at-card-size shape — hard wrap split a
    // word across rows with a box border between the fragments. The collapse
    // comparison (whitespace + chrome stripped on BOTH sides) rejoins them.
    {
        const lines = [
            '│ investigate where',
            '│ the chatoss cod',
            '│e engine instructs',
            '❯ _',
        ];
        assert.equal(screenShowsTask(lines, task), 'wrapped', 'a hard-wrapped echo matches after collapse');
    }

    // Layer 'words': most marker words survive whole even when rows are
    // decorated/truncated — ≥70% coverage accepts. Scrambled so no contiguous
    // or collapse-contiguous run exists (the matcher must fall through to here).
    {
        const lines = [
            'engine instructs agents about git',
            'investigate where the chatoss code',
            'commit trailers …',
            '⠦',
        ];
        assert.equal(screenShowsTask(lines, task), 'words', 'partial word coverage still counts as received');
    }

    // 'none': an unrelated screen — the layers must not rubber-stamp, or a task
    // that really never arrived would be reported as accepted.
    {
        const lines = ['Ask anything', 'glm-5.3-flash:cloud · ChatOSS', 'ctrl+p commands'];
        assert.equal(screenShowsTask(lines, task), 'none', 'an unrelated screen is correctly not a match');
    }

    // The chrome-stripping asymmetry guard: a task whose own words contain
    // strip-listed characters (e.g. "grep >file") must still match its own echo
    // — both sides go through the same normalization.
    {
        const weird = 'Grep the launch table in AGENTS.md >report exact numbers.';
        const echo = ['Grep the launch table in agents md report exact', 'numbers'];
        assert.notEqual(screenShowsTask(echo, weird), 'none', 'a task containing chrome chars matches its own echo');
    }

    // Empty task / empty screen degenerate cases.
    assert.equal(screenShowsTask(['anything'], ''), 'none', 'no marker for an empty task');
    assert.equal(screenShowsTask([], task), 'none', 'an empty screen is not a match');
}

await testScreenShowsTask();

console.log('All launchSubmit tests passed.');
