// Run: npx tsx src/lib/launchStatus.test.ts
//
// The status machine is the single most expensive thing to get wrong in a
// terminal orchestrator, and it is almost impossible to check by hand: every
// interesting case is a TIMING case. Reproducing "the agent went quiet for six
// seconds while a spinner was mid-frame" against a real CLI is luck; here it is a
// literal. That is the whole reason deriveTerminalStatus is a pure function of an
// injected `now` rather than a method reading the clock.

import assert from 'node:assert/strict';
import {
    AGENT_ERROR_PATTERNS,
    ERROR_LOOP_THRESHOLD,
    IDLE_WITHOUT_SIGNAL_MS,
    MIN_WORK_BYTES,
    STALL_MS,
    TURN_IDLE_MS,
    deriveTerminalStatus,
    detectAgentError,
    detectContextOverflow,
    ERROR_REPEAT_MIN_GAP_MS,
    errorStillOnScreen,
    isStalled,
    nextErrorCount,
    noteScreenFrame,
    quietSince,
    tailLooksLikePrompt,
    type TerminalStatusInput,
} from './launchStatus';

const NOW = 1_000_000;

/** A session that is mid-task and actively producing output. */
const working = (over: Partial<TerminalStatusInput> = {}): TerminalStatusInput => ({
    active: true,
    now: NOW,
    lastOutputAt: NOW - 100,
    taskSubmittedAt: NOW - 60_000,
    bytesSinceTask: 10_000,
    ptyIdle: false,
    tailAtPrompt: false,
    awaitingAnswer: false,
    degenerate: false,
    errorCount: 0,
    blockedOnDialog: false,
    ...over,
});

// ── Priority order ───────────────────────────────────────────────────────────
// Ranking is the design, so each rank is asserted against a state that would
// otherwise win.
assert.equal(deriveTerminalStatus(working({ active: false })), 'exited', 'a dead process is exited above all else');
assert.equal(
    deriveTerminalStatus(working({ active: false, degenerate: true, errorCount: 9, awaitingAnswer: true })),
    'exited',
    'exited outranks everything',
);
assert.equal(
    deriveTerminalStatus(working({ degenerate: true, awaitingAnswer: true, errorCount: 9 })),
    'degenerate',
    'degenerate outranks error-loop and needs-input',
);
// 🔴 error-loop above needs-input: a looping agent needs intervention MORE
// urgently than a waiting one, and unlike a waiting one it never reaches idle.
assert.equal(
    deriveTerminalStatus(working({ errorCount: ERROR_LOOP_THRESHOLD, awaitingAnswer: true })),
    'error-loop',
    'error-loop outranks needs-input',
);
assert.equal(
    deriveTerminalStatus(working({ errorCount: ERROR_LOOP_THRESHOLD - 1, awaitingAnswer: true })),
    'needs-input',
    'below the threshold it is just needs-input',
);
// A blocked agent reads as needs-input even while its output is fresh — the
// question is on screen regardless of when the last byte arrived.
assert.equal(deriveTerminalStatus(working({ awaitingAnswer: true })), 'needs-input', 'a live question wins over fresh output');

// 🔴 An approval/permission dialog the app detected but could NOT parse into a
// picker (screenShowsApprovalRequest in terminalPromptDetect.ts) must be
// treated exactly like awaitingAnswer — a dialog the app can't parse is still
// a dialog the AGENT is blocked on. Reporting it as "turn complete" is what
// told the owner TWICE that a frozen agent had actually finished.
assert.equal(
    deriveTerminalStatus(working({ approvalOnScreen: true })),
    'needs-input',
    'an unparsed approval dialog blocks the turn same as a parsed question',
);
assert.equal(
    deriveTerminalStatus(working({ approvalOnScreen: true, lastOutputAt: NOW - IDLE_WITHOUT_SIGNAL_MS * 3 })),
    'needs-input',
    'an unparsed approval dialog wins over any amount of silence — it must never settle to idle',
);
// Same priority slot as awaitingAnswer: below degenerate/error-loop.
assert.equal(
    deriveTerminalStatus(working({ approvalOnScreen: true, degenerate: true })),
    'degenerate',
    'degenerate still outranks an unparsed approval dialog',
);
assert.equal(
    deriveTerminalStatus(working({ approvalOnScreen: true, errorCount: ERROR_LOOP_THRESHOLD })),
    'error-loop',
    'error-loop still outranks an unparsed approval dialog',
);
// Optional field: omitted or false is a no-op, so existing callers are unaffected.
assert.equal(deriveTerminalStatus(working({ approvalOnScreen: false })), 'working', 'approvalOnScreen: false changes nothing');
assert.equal(deriveTerminalStatus(working()), 'working', 'approvalOnScreen omitted entirely changes nothing');

// ── The REPL problem: quiet ≠ finished, alive ≠ working ──────────────────────
assert.equal(deriveTerminalStatus(working()), 'working', 'fresh output means working');
assert.equal(
    deriveTerminalStatus(working({ lastOutputAt: NOW - (TURN_IDLE_MS - 1) })),
    'working',
    'just under the idle threshold is still working',
);
// Quiet, but NEITHER signal says it is parked → still working, for a while. An
// agent waiting on a slow network call is quiet and is not finished.
assert.equal(
    deriveTerminalStatus(working({ lastOutputAt: NOW - TURN_IDLE_MS * 2 })),
    'working',
    'quiet with no parked signal stays working at first',
);
// 🔴 …but silence must EVENTUALLY settle it, or `idle` is unreachable for every
// real CLI: measured against all three, `tailAtPrompt` is false when parked and
// `ptyIdle` cannot separate "at the prompt" from "waiting on HTTP". Without this
// floor every agent read `working` forever and no turn was ever collected.
assert.equal(
    deriveTerminalStatus(working({ lastOutputAt: NOW - IDLE_WITHOUT_SIGNAL_MS })),
    'idle',
    'total silence eventually settles a turn even with no parked signal',
);
assert.ok(
    IDLE_WITHOUT_SIGNAL_MS > TURN_IDLE_MS,
    'the unconfirmed floor is slower than the confirmed path, never faster',
);
// A dialog the APP owns blocks the CLI on a tty read, so that silence is not a
// finished turn — the unconfirmed floor must not fire through it.
assert.equal(
    deriveTerminalStatus(working({ lastOutputAt: NOW - IDLE_WITHOUT_SIGNAL_MS * 2, blockedOnDialog: true })),
    'working',
    'silence behind an app-owned dialog is not a completed turn',
);
// Either signal alone is enough.
assert.equal(
    deriveTerminalStatus(working({ lastOutputAt: NOW - TURN_IDLE_MS * 3, ptyIdle: true })),
    'idle',
    'the PTY foreground signal alone settles it',
);
assert.equal(
    deriveTerminalStatus(working({ lastOutputAt: NOW - TURN_IDLE_MS * 3, tailAtPrompt: true })),
    'idle',
    'the screen-text signal alone settles it',
);
// 🔴 Windows: the host reports 'unsupported', the caller leaves ptyIdle false, and
// the other signals have to carry the load. Modelled here as ptyIdle:false — if
// 'unsupported' were ever treated as idle, this would settle on the FAST path
// (TURN_IDLE_MS) instead of waiting out the unconfirmed floor.
assert.equal(
    deriveTerminalStatus(working({ lastOutputAt: NOW - TURN_IDLE_MS, ptyIdle: false, tailAtPrompt: false })),
    'working',
    'no observable PTY state does NOT settle a turn at the confirmed threshold',
);
assert.equal(
    deriveTerminalStatus(working({ lastOutputAt: NOW - (IDLE_WITHOUT_SIGNAL_MS - 1), ptyIdle: false, tailAtPrompt: false })),
    'working',
    'and not one millisecond before the unconfirmed floor either',
);
// 🔴 The trust/boot dialog blocks the CLI on a tty read, which looks exactly like
// a prompt to the PTY signal. It must not read as turn-complete.
assert.equal(
    deriveTerminalStatus(working({ lastOutputAt: NOW - TURN_IDLE_MS * 3, ptyIdle: true, blockedOnDialog: true })),
    'working',
    'an app-owned dialog suppresses the PTY idle signal',
);
// ...but the TEXT signal still settles it, because a real prompt on screen is a
// real prompt whatever modal state the app thinks it is in.
assert.equal(
    deriveTerminalStatus(working({ lastOutputAt: NOW - TURN_IDLE_MS * 3, tailAtPrompt: true, blockedOnDialog: true })),
    'idle',
    'the screen signal is not suppressed by the dialog flag',
);

// ── Quiet is judged on the rendered screen, not raw byte arrival ────────────
// 🔴 OpenCode repaints its footer roughly every 10s. A FINISHED agent's raw
// `lastOutputAt` therefore never sits still: it keeps resetting to "just now"
// forever, so a status derived from it alone alternates idle/working depending
// on when the poller happens to sample. Measured cost in a real run:
// `wait_for_terminal_agent` reported idle while `merge_terminal_agent` refused
// with "still working" — forever — leaving a FINISHED agent (done at the
// 6-minute mark) unmerged for 31.6 of its 39-minute run. `lastScreenChangeAt`
// fixes this: it only advances when the rendered text actually differs, so a
// cosmetic repaint no longer resets the "how long has it really been quiet"
// clock.
assert.equal(
    deriveTerminalStatus(
        working({
            lastOutputAt: NOW - 100, // a cosmetic repaint just arrived...
            lastScreenChangeAt: NOW - (TURN_IDLE_MS + 1), // ...but the SCREEN has been still since past the confirmed threshold
            tailAtPrompt: true, // parked
        }),
    ),
    'idle',
    'a cosmetic repaint (fresh bytes, stale screen) no longer resets a parked-and-finished agent back to working',
);
// Contrast: the exact same fresh byte arrival, WITHOUT lastScreenChangeAt, is
// exactly today's (buggy, for a repainting TUI) behavior — proving the fix is
// additive and opt-in, not a change to callers that cannot diff frames yet.
assert.equal(
    deriveTerminalStatus(working({ lastOutputAt: NOW - 100, tailAtPrompt: true })),
    'working',
    'without lastScreenChangeAt, fresh bytes alone still read working (unchanged default behavior)',
);
// 🔴 The opposite failure this file already guards against must not regress: an
// ANIMATING spinner ("Cogitated for 3s" ticking up every frame) changes the
// rendered text on every redraw, so its lastScreenChangeAt keeps advancing
// right alongside lastOutputAt, and a genuinely working agent still reads
// working — only BYTE-IDENTICAL repaints fail to advance the screen clock.
assert.equal(
    deriveTerminalStatus(working({ lastOutputAt: NOW - 100, lastScreenChangeAt: NOW - 100 })),
    'working',
    'an animating spinner (the screen itself still changing) reads working, same as before this field existed',
);
// The total-silence floor is also reachable purely via screen stillness, even
// while cosmetic bytes keep trickling in with no parked signal available at all
// (OpenCode's status bar is not a recognised prompt — see IDLE_WITHOUT_SIGNAL_MS).
assert.equal(
    deriveTerminalStatus(working({ lastOutputAt: NOW - 100, lastScreenChangeAt: NOW - IDLE_WITHOUT_SIGNAL_MS })),
    'idle',
    'total screen-silence for the unconfirmed floor settles a turn even while cosmetic bytes keep arriving',
);
// 0 on lastScreenChangeAt means "never yet", same convention as lastOutputAt —
// it must fall back, not be read literally (which would compute a multi-decade
// "quiet for" and falsely settle a turn that just started).
assert.equal(
    deriveTerminalStatus(working({ lastOutputAt: NOW - 100, lastScreenChangeAt: 0 })),
    'working',
    'lastScreenChangeAt: 0 ("never") falls back to lastOutputAt rather than being read literally',
);

// ── Starting ─────────────────────────────────────────────────────────────────
assert.equal(
    deriveTerminalStatus(working({ taskSubmittedAt: null, lastOutputAt: NOW - 100 })),
    'starting',
    'before the task is submitted and still noisy, it is starting',
);
// 🔴 NOT-YET-SUBMITTED IS NEVER `idle`, however long it sits there. `idle` means
// "its turn is COMPLETE", and an agent that was never handed a task has completed
// nothing. This returned 'idle' for "quiet, no task submitted", which is exactly
// how a batch of agents whose prompts were swallowed by the tty came back green
// and was reported to the user as finished work.
for (const quiet of [TURN_IDLE_MS, IDLE_WITHOUT_SIGNAL_MS, STALL_MS]) {
    assert.equal(
        deriveTerminalStatus(working({ taskSubmittedAt: null, lastOutputAt: NOW - quiet })),
        'starting',
        `an agent that never received its task is never idle (quiet ${quiet}ms)`,
    );
}
// …not even with both parked signals shouting, because those only say "the CLI
// is sitting at its input box" — which is precisely the state of a CLI that was
// never told what to do.
assert.equal(
    deriveTerminalStatus(
        working({ taskSubmittedAt: null, lastOutputAt: NOW - STALL_MS, ptyIdle: true, tailAtPrompt: true }),
    ),
    'starting',
    'parked-at-a-prompt with no task is starting, not done',
);
// The echo of the submitted prompt is output but is not work — calling it
// "working" then "idle" a moment later produces a done-before-it-began signal.
assert.equal(
    deriveTerminalStatus(working({ bytesSinceTask: MIN_WORK_BYTES - 1 })),
    'starting',
    'below the work-bytes floor it is still starting',
);
assert.equal(
    deriveTerminalStatus(working({ bytesSinceTask: MIN_WORK_BYTES })),
    'working',
    'at the work-bytes floor it is working',
);
// 🔴 …but a SUBMITTED agent that goes silent for the unconfirmed floor settles
// even below the byte floor. A keypress-only follow-up (`send { key: "enter" }`)
// can redraw fewer than MIN_WORK_BYTES and then stop; without this the agent read
// `starting` forever — the wait timed out, the wake never fired, the card stayed
// blue. The floor is the same IDLE_WITHOUT_SIGNAL_MS silence that settles a
// full-output turn, so this path can never fire FASTER than the normal one.
assert.equal(
    deriveTerminalStatus(working({ bytesSinceTask: MIN_WORK_BYTES - 1, lastOutputAt: NOW - IDLE_WITHOUT_SIGNAL_MS })),
    'idle',
    'below the byte floor, silence for the unconfirmed floor still settles a submitted turn',
);
assert.equal(
    deriveTerminalStatus(working({ bytesSinceTask: MIN_WORK_BYTES - 1, lastOutputAt: NOW - (IDLE_WITHOUT_SIGNAL_MS - 1) })),
    'starting',
    'and not one millisecond before it',
);
assert.equal(
    deriveTerminalStatus(working({ bytesSinceTask: 0, lastOutputAt: NOW - TURN_IDLE_MS * 2, ptyIdle: true })),
    'starting',
    'a parked signal alone does not promote a few-bytes agent before the silence floor',
);
// The no-task guard above still wins: silence with NO submitted task is never idle.
assert.equal(
    deriveTerminalStatus(working({ taskSubmittedAt: null, bytesSinceTask: 0, lastOutputAt: NOW - IDLE_WITHOUT_SIGNAL_MS * 2 })),
    'starting',
    'the silence floor never applies to an agent that was never handed its task',
);

// ── Stall detection ──────────────────────────────────────────────────────────
assert.equal(isStalled('working', NOW, NOW - STALL_MS), true, 'silent for the stall window while working');
assert.equal(isStalled('working', NOW, NOW - STALL_MS + 1), false, 'just under the window is not stalled');
assert.equal(isStalled('starting', NOW, NOW - STALL_MS), true, 'a starting agent can also stall');
// A parked agent is quiet ON PURPOSE — nudging it would restart a finished turn.
assert.equal(isStalled('idle', NOW, NOW - STALL_MS * 5), false, 'an idle agent is never stalled');
assert.equal(isStalled('needs-input', NOW, NOW - STALL_MS * 5), false, 'a blocked agent is never stalled');
assert.equal(isStalled('exited', NOW, NOW - STALL_MS * 5), false, 'a dead agent is never stalled');

// ── Error detection ──────────────────────────────────────────────────────────
// The WHOLE LINE comes back, not the match: "429" alone tells the orchestrator
// nothing about what to correct.
const rateLimited = detectAgentError('  ⚠ API error: 429 Too Many Requests — retrying in 30s\nnext line');
assert.ok(rateLimited.includes('429'), 'a rate limit is detected');
assert.ok(rateLimited.includes('retrying in 30s'), 'the whole line is returned, not just the match');
assert.ok(!rateLimited.includes('next line'), 'only the matching line is returned');

assert.ok(detectAgentError('Error: connect ECONNREFUSED 127.0.0.1:11434'), 'a transport failure is detected');
assert.ok(detectAgentError('401 Unauthorized'), 'an auth failure is detected');
assert.ok(detectAgentError('fetch failed'), 'a bare fetch failure is detected');
assert.ok(detectAgentError('Your usage limit exceeded for this month'), 'a quota failure is detected');

// 🔴 The narrowness matters as much as the coverage: a compile error or a failing
// test is the agent DOING ITS JOB. Matching those would kill healthy sessions.
assert.equal(detectAgentError('TS2322: Type string is not assignable to type number'), '', 'a type error is not an agent error');
assert.equal(detectAgentError('  ✗ 3 tests failed'), '', 'a failing test is not an agent error');
assert.equal(detectAgentError('error[E0382]: borrow of moved value'), '', 'a compiler error is not an agent error');
assert.equal(detectAgentError(''), '', 'empty text yields no error');
assert.ok(AGENT_ERROR_PATTERNS.length > 0, 'there is at least one error pattern');

// 🔴 Real lines from a postmortem of an 8-agent run that burned the owner's
// entire cloud quota in 51 minutes. A fatal context-overflow retry loop read
// as `working` for ~7 minutes because NONE of these matched, while a harmless
// boot warning matched and was reported as a stuck error. All four fatal lines
// below must now be detected; the boot warning after them must not be.
assert.ok(
    detectAgentError('stream error: unexpected status 400 Bad Request: {...prompt too long; exceeded max context length}'),
    'a fatal 400 with "prompt too long" is detected',
);
assert.ok(
    detectAgentError('✗ stream error: exceeded context window: 1049269 tokens > 1048576 max; retrying 1/5'),
    'an "exceeded context window" retry announcement is detected',
);
assert.ok(detectAgentError('Reconnecting 4/5 …'), 'a bare "Reconnecting N/N" retry line is detected');
assert.ok(
    detectAgentError('API Error: 400 {...input length exceeds context window}'),
    'an "input length exceeds context window" 400 is detected',
);
// The two the file already got right must keep working.
assert.ok(detectAgentError('API Error: 429 rate limit exceeded'), 'a 429 API error is still detected');
assert.ok(detectAgentError('API Error: 502 Bad Gateway'), 'a 502 API error is still detected');
// The false positive: every chatoss-l-* model prints this BENIGN boot warning
// at startup, and the untightened `model .* not found` pattern matched it.
assert.equal(
    detectAgentError('Model metadata for chatoss-l-d1362 not found. Defaulting to fallback metadata...'),
    '',
    'the benign model-metadata boot warning is not an agent error',
);
// The tightening must not blind the pattern to a GENUINE fatal model error —
// only the specific "metadata for … not found" boot phrasing is excluded.
assert.ok(
    detectAgentError('Error: model gpt-5-preview-2099 not found'),
    'a genuine "model X not found" API error is still detected',
);

// ── Context-overflow classifier ──────────────────────────────────────────────
// 🔴 Its own predicate (not folded into error-loop): the wiring uses this to
// interrupt + `/compact` instead of waiting for detectAgentError's
// identical-line counter, which a changing retry number ("retrying 1/5" then
// "retrying 2/5" …) would defeat anyway.
assert.ok(
    detectContextOverflow('stream error: unexpected status 400 Bad Request: {...prompt too long; exceeded max context length}'),
    'a "prompt too long" line is a context overflow',
);
assert.ok(
    detectContextOverflow('✗ stream error: exceeded context window: 1049269 tokens > 1048576 max; retrying 1/5'),
    'an "exceeded context window" line is a context overflow',
);
assert.ok(
    detectContextOverflow('API Error: 400 {...input length exceeds context window}'),
    'an "input length exceeds context window" line is a context overflow',
);
// Deliberately narrower than detectAgentError: the bare retry/reconnect chrome
// alone is ambiguous (an ordinary transient reconnect looks identical) and is
// not, by itself, evidence that THIS session needs a context compact.
assert.equal(
    detectContextOverflow('Reconnecting 4/5 …'),
    false,
    'a bare reconnect line alone is not classified as a context overflow',
);
// Must NOT fire for 429 / auth / network — those recover with a plain retry,
// and routing them into "interrupt + /compact" would be actively wrong.
assert.equal(detectContextOverflow('API Error: 429 rate limit exceeded'), false, 'a rate limit is not a context overflow');
assert.equal(detectContextOverflow('401 Unauthorized'), false, 'an auth failure is not a context overflow');
assert.equal(
    detectContextOverflow('Error: connect ECONNREFUSED 127.0.0.1:11434'),
    false,
    'a network failure is not a context overflow',
);
assert.equal(
    detectContextOverflow('Model metadata for chatoss-l-d1362 not found. Defaulting to fallback metadata...'),
    false,
    'the benign model-metadata boot warning is not a context overflow either',
);
assert.equal(detectContextOverflow(''), false, 'empty text is not a context overflow');

// ── Prompt-tail heuristic ────────────────────────────────────────────────────
assert.equal(tailLooksLikePrompt(['some output', '❯ ']), true, 'an Ink chevron prompt is recognised');
assert.equal(tailLooksLikePrompt(['some output', '$ ']), true, 'a shell prompt is recognised');
assert.equal(tailLooksLikePrompt(['output', '│ > hello world      │']), true, 'a boxed input row is recognised');
// Trailing blank lines are the norm — every TUI pads its frame.
assert.equal(tailLooksLikePrompt(['❯ ', '', '', '']), true, 'trailing blanks are skipped');
// 🔴 Anchored, so prose that merely CONTAINS a chevron is not a prompt. An
// over-eager match here reports a working agent as finished.
assert.equal(tailLooksLikePrompt(['Applying patch > src/foo.ts']), false, 'a chevron inside prose is not a prompt');
assert.equal(tailLooksLikePrompt(['  Reading src/index.ts…']), false, 'ordinary output is not a prompt');
assert.equal(tailLooksLikePrompt([]), false, 'an empty screen is not a prompt');

// 🔴 A PROMPT WITH CHROME UNDER IT. The rule used to walk up to the first
// non-empty line and answer from THAT LINE ALONE, on the theory that a TUI pads
// its frame with blanks below the input box. Claude Code draws a border and a
// FOOTER under the box, so the line it tested was the footer and the answer was
// false for every Claude Code agent ever launched — which, with ptyIdle also
// unavailable, made `idle` unreachable and left finished agents blue and
// "WORKING" forever.
//
// These rows are a byte-exact replay of a REAL stuck session (`search-options`,
// which had printed "done 3:07 PM" six minutes before the user reported it as
// still working), rendered through the app's own HeadlessTerminal.
const CLAUDE_PARKED = [
    '✻ Crunched for 1s · done 3:07 PM',
    '     ',
    '─────────────────────────────────────────────────────',
    '❯ ',
    '─────────────────────────────────────────────────────',
    '  ⏵⏵ bypass permissions on (shift+tab to cycle) · …',
    '',
    '',
];
assert.equal(
    tailLooksLikePrompt(CLAUDE_PARKED),
    true,
    'a real parked Claude Code screen is a prompt even with a border + footer under the box',
);
// The same shape one line further down still counts; much further and it does
// not, which is what keeps a chevron in the agent's own output from counting.
assert.equal(
    tailLooksLikePrompt(['❯ ', 'a', 'b', 'c', 'd', 'e']),
    true,
    'a prompt inside the tail window counts',
);
assert.equal(
    tailLooksLikePrompt(['❯ ', 'a', 'b', 'c', 'd', 'e', 'f', 'g']),
    false,
    'a chevron far above the tail is NOT a prompt — it is old output',
);

// ── quietSince: which clock decides "quiet" ─────────────────────────────────
//
// 🔴 The board-thrashing bug. A parked CLI still emits bytes (spinner frame,
// footer redraw, cursor blink). Each chunk made the debounced screen read stale
// for ~1.2s, and in that window the caller fell back to the BYTE clock and read
// ~0 quiet → WORKING; then the read landed, the signature was identical, the
// screen clock returned → IDLE. Nine finished agents cycled
// "5 working 4 done" → "8 working 1 done" → "9 working" → "6 working 3 done"
// in seconds, with the "Auto-merged…" note flashing in and out.
{
    const SCREEN = 1_000; // the screen last actually changed here
    const BYTES = 9_000;  // …but a repaint arrived just now

    // Knowledge current → the screen clock, always. (Unchanged behaviour.)
    assert.equal(
        quietSince({ screenKnowledgeCurrent: true, settled: false, lastScreenChangeAt: SCREEN, lastOutputAt: BYTES }),
        SCREEN,
        'a current screen read is trusted',
    );

    // 🔴 Knowledge stale + NOT settled → the byte clock still wins. This is the
    // case the fallback exists for: we may never have read the screen, and
    // calling a BUSY agent finished is the expensive mistake.
    assert.equal(
        quietSince({ screenKnowledgeCurrent: false, settled: false, lastScreenChangeAt: SCREEN, lastOutputAt: BYTES }),
        BYTES,
        'before it settles, stale knowledge falls back to byte arrival',
    );

    // 🔴 Knowledge stale + SETTLED → the screen clock, so a repaint cannot drag
    // a finished agent back to working. This is the fix.
    assert.equal(
        quietSince({ screenKnowledgeCurrent: false, settled: true, lastScreenChangeAt: SCREEN, lastOutputAt: BYTES }),
        SCREEN,
        'a settled agent is NOT dragged back to working by a repaint',
    );
    assert.equal(
        quietSince({ screenKnowledgeCurrent: true, settled: true, lastScreenChangeAt: SCREEN, lastOutputAt: BYTES }),
        SCREEN,
        'and a settled agent with a current read reads the same either way',
    );
}
{
    // End to end through deriveTerminalStatus: the exact flip the owner saw.
    // A finished agent, parked, whose CLI repaints once a second.
    const now = 100_000;
    const base = {
        active: true,
        now,
        lastOutputAt: now - 50,          // a repaint landed 50ms ago
        lastScreenChangeAt: now - 60_000, // the screen has not changed in a minute
        taskSubmittedAt: now - 600_000,
        bytesSinceTask: 50_000,
        ptyIdle: false,
        tailAtPrompt: true,
        awaitingAnswer: false,
        degenerate: false,
        errorCount: 0,
        blockedOnDialog: false,
    };
    // What it USED to do: stale knowledge → byte clock → quiet ~0 → working.
    assert.equal(
        deriveTerminalStatus({ ...base, lastScreenChangeAt: base.lastOutputAt }),
        'working',
        'the byte clock reports a parked agent as WORKING — this was the flip',
    );
    // What it does now: settled → screen clock → a minute of quiet → idle.
    assert.equal(
        deriveTerminalStatus({
            ...base,
            lastScreenChangeAt: quietSince({
                screenKnowledgeCurrent: false,
                settled: true,
                lastScreenChangeAt: base.lastScreenChangeAt,
                lastOutputAt: base.lastOutputAt,
            }),
        }),
        'idle',
        'the screen clock keeps a finished agent FINISHED across a repaint',
    );
}

// -- noteScreenFrame: an oscillation is not progress -------------------------
//
// The frames below are the shape measured in the owner real captures: a
// finished agent parked at its prompt whose viewport scrolls up one row and back
// again, so every row "differs" while not one character of content does. Three
// sessions produced 6, 26 and 41 spurious "the screen changed" events while
// parked; excluding oscillation collapses all three to 3.
{
    const A = 'frame-A';
    const B = 'frame-B';
    const C = 'frame-C';

    // A genuinely working agent: every frame is new, every one advances.
    let ring: string[] = [];
    for (const f of ['w1', 'w2', 'w3', 'w4', 'w5']) {
        const step = noteScreenFrame(ring, f);
        assert.equal(step.changed, true, `a new frame (${f}) is a real change`);
        ring = step.recent;
    }
    assert.equal(ring.length, 4, 'the ring stays capped');
    assert.deepEqual(ring, ['w2', 'w3', 'w4', 'w5'], 'and evicts oldest-first');

    // A parked agent oscillating A-B-A-B-A: the FIRST two are real (we had not
    // seen them), everything after is the wobble and must be suppressed.
    ring = [];
    const verdicts: boolean[] = [];
    for (const f of [A, B, A, B, A, B, A]) {
        const step = noteScreenFrame(ring, f);
        verdicts.push(step.changed);
        ring = step.recent;
    }
    assert.deepEqual(
        verdicts,
        [true, true, false, false, false, false, false],
        'a two-frame wobble stops advancing the clock after the first pass',
    );

    // A three-frame cycle -- the "13 14 1 13 14 1" pattern from the capture.
    ring = [];
    const three: boolean[] = [];
    for (const f of [A, B, C, A, B, C, A, B, C]) {
        const step = noteScreenFrame(ring, f);
        three.push(step.changed);
        ring = step.recent;
    }
    assert.deepEqual(
        three,
        [true, true, true, false, false, false, false, false, false],
        'a three-frame cycle is suppressed too',
    );

    // ...and real work AFTER an oscillation still registers, so an agent that is
    // sent more work is never stuck reporting finished.
    const resumed = noteScreenFrame(ring, 'brand-new-output');
    assert.equal(resumed.changed, true, 'genuinely new output after a wobble still counts');

    // The caller stores data, not logic: the input ring is never mutated.
    const frozen = ['x', 'y'];
    noteScreenFrame(frozen, 'z');
    assert.deepEqual(frozen, ['x', 'y'], 'noteScreenFrame does not mutate its input');
}

// ── 🔴 Error detection must not fire on an agent doing ordinary work (2026-09-22) ──
// Three repeats of a match put a healthy agent in error-loop, which OUTRANKS idle:
// never done, never auto-merged, and the orchestrator told it "will NOT recover".
// And a bare "context window" drove the ESC + /compact recovery into it mid-task.
{
    // Ordinary output — every one of these matched before.
    for (const line of [
        'src/code/useChat.ts:429:     const x = 1;',
        '    at run (src/app.ts:401:13)',
        'Compiled 403 modules in 2.1s',
        '- Update the README section on rate limits',
        '⏺ Read(AGENTS.md) — "the context window gauge must price the prompt"',
        'grep: 12 matches for "context window"',
        'Found 1 error, 403 warnings',
    ]) {
        assert.equal(detectAgentError(line), '', `ordinary output is not an agent error: ${line}`);
        assert.equal(detectContextOverflow(line), false, `ordinary output is not an overflow: ${line}`);
    }
    // The real failures still register.
    for (const line of [
        '  ⚠ API error: 429 Too Many Requests — retrying in 30s',
        'API Error: 429 {"type":"error"}',
        'HTTP 403 Forbidden',
        'status code 401',
        'Error: you have hit the rate limit for this model',
        'Request was rate limited, retrying',
        'Rate limit exceeded. Please try again later.',
    ]) {
        assert.ok(detectAgentError(line), `a real failure is still detected: ${line}`);
    }
    // Overflow needs the phrase AND an error marker: narration is not an error.
    assert.equal(detectContextOverflow('I fixed the prompt too long case in the parser'), false, 'narration is not an overflow');
    assert.equal(
        detectContextOverflow('✗ stream error: exceeded context window: 1049269 tokens > 1048576 max; retrying 1/5'),
        true,
        'the real overflow still triggers the recovery',
    );
}
{
    // 🔴 A REPAINT IS NOT A REPEAT. Ink CLIs re-render the live region every frame,
    // so the same line arrives again within milliseconds; only a later sighting —
    // a retry on a backoff — counts toward the loop.
    const first = { count: 1, text: 'API Error: 429 Too Many Requests', at: 10_000 };
    assert.equal(nextErrorCount(first, first.text, 10_050), 1, 'a repaint 50ms later does not count');
    assert.equal(nextErrorCount(first, first.text, 10_000 + ERROR_REPEAT_MIN_GAP_MS), 2, 'a retry after the gap does');
    assert.equal(nextErrorCount(first, 'HTTP 403 Forbidden', 10_050), 1, 'a DIFFERENT error starts over at 1');
    // Twenty repaints in a second never reach the threshold.
    let state = { count: 1, text: 'fetch failed', at: 0 };
    for (let t = 50; t <= 1_000; t += 50) {
        const next = nextErrorCount(state, 'fetch failed', t);
        state = { count: next, text: 'fetch failed', at: next !== state.count ? t : state.at };
    }
    assert.ok(state.count < ERROR_LOOP_THRESHOLD, `repaints alone cannot make an error loop (count ${state.count})`);
}
{
    // The count stands only while the error is still ON SCREEN.
    const stuck = ['⏺ Working on it', '', '  ⎿  API Error: 429 Too Many Requests · Retrying in 30s (attempt 4/10)', ''];
    assert.equal(errorStillOnScreen(stuck), true, 'a CLI stuck on the error still shows it');
    const movedOn = [
        '  ⎿  API Error: 429 Too Many Requests',
        ...Array.from({ length: 14 }, (_, i) => `⏺ Edited src/file${i}.ts`),
        '❯',
    ];
    assert.equal(errorStillOnScreen(movedOn), false, 'an error scrolled away by later work does not count');
    assert.equal(errorStillOnScreen([]), false, 'an empty screen shows no error');
}

console.log('All launchStatus tests passed.');
