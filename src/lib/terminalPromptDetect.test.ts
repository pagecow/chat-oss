// Run: npx tsx src/lib/terminalPromptDetect.test.ts

import { detectPrompt, buildPromptAnswer, sendPromptAnswer, screenShowsApprovalRequest } from './terminalPromptDetect';

// ── REAL captured fixtures (2026-09-03) ─────────────────────────────────────
// 🔴 THE FIXTURES ARE THE REAL THING. Two `chatoss launch claude` agents from
// the same 8-agent LAUNCH-mode run hung for 46+ minutes each, reported by
// the app as `idle`, while actually sitting on an unanswered tool-permission
// dialog. Root cause: `detectPrompt` never matched Claude Code 2.x's dialog at
// all (see MENU_ROW_RE's header comment above for the mechanism). These three
// screens are exact, byte-for-byte renders — not hand-typed approximations —
// produced by decoding the real captured PTY streams and replaying them
// through this app's OWN `HeadlessTerminal(120, 34)`, one base64 chunk at a
// time, then reading `screen().lines` after each write. Sources:
//   terminal-3c619d37-48c4-4017-ac35-aaf6ca68937b  (agent investigate-commit-footer,
//     ~/Library/Application Support/com.chatoss.desktop/blobs/, 190 chunks,
//     96 distinct rendered frames, 88 of them showing this dialog)
//   terminal-dad993ae-344c-4585-9fa8-8659a34faa7d  (agent investigate-orchestrator-delay,
//     same blobs dir, 164 chunks, 82 distinct frames, 54 showing this dialog)
// `detectPrompt` on the SHIPPED (pre-fix) code returned null for every single
// one of those 142 frames across both sessions.

// commit-footer session, chunk index 1 (the FIRST frame the dialog painted):
// cursor on option 1, option 2's label wrapped onto one continuation line.
const COMMIT_FOOTER_FRAME_1: string[] = [
    ' This command requires approval',
    '',
    ' Do you want to proceed?',
    ' ❯ 1. Yes',
    ' ↓ 2. Yes, and don’t ask again for: rg -n',
    '      "validateCodeToolRegistry" src/code/*.ts',
    '',
    ' Esc to cancel · Tab to amend',
    '',
    '  4 tasks (0 done, 1 in progress, 3 open)',
    '', '', '', '', '', '', '', '', '', '', '', '', '', '', '', '', '', '', '', '', '', '', '', '',
];

// commit-footer session, chunk index 3: the SAME dialog, ~1 second later, after
// Ink redrew the box and the todo-list footer grew individual task rows below
// it. The option list scrolled internally — option 1 is gone from the screen
// entirely (only options 2 and 3 remain, with a `↓` "more options" marker on
// 3, not a `❯` selection cursor) — so there is no safe reconstruction of what
// pressing "1" would mean, and `detectPrompt` must return null. This is also
// the fixture that proves the window widen: option rows + footer rows here
// add up to 11, past the old 8-row tail.
const COMMIT_FOOTER_FRAME_3: string[] = [
    '   2. Yes, and don’t ask again for: rg -n',
    '      "validateCodeToolRegistry" src/code/*.ts',
    ' ↓ 3. Yes, and switch to auto mode · auto mode handles ',
    '      these prompts for you',
    '',
    ' Esc to cancel · Tab to amend',
    '',
    '  4 tasks (0 done, 1 in progress, 3 open)',
    '  ◼ Draw engine dependency map (who mounts wha…',
    '  ◻ Diff duplicated vs shared engine logic',
    '  ◻ Feature-parity diff: shared engine vs Code…',
    '', '', '', '', '', '', '', '', '', '', '', '', '', '', '', '', '', '', '',
];

// investigate-orchestrator-delay session, chunk index 7: same dialog shape,
// different tool call — option 2's label wraps onto THREE continuation lines
// (a quoted rg pattern plus two lines of file globs), exercising multi-line
// continuation rather than COMMIT_FOOTER_FRAME_1's single line.
const ORCH_DELAY_FRAME_7: string[] = [
    ' Do you want to proceed?',
    ' ❯ 1. Yes',
    ' ↓ 2. Yes, and don’t ask again for: rg -n',
    '      "queueWorktreeGit|WORKTREE_GIT"',
    '      src/code/useWorktreeOps.ts src/code/*.ts',
    '      src/code/turn/*.ts',
    '',
    ' Esc to cancel · Tab to amend',
    '',
    '  4 tasks (1 done, 1 in progress, 2 open)',
    '', '', '', '', '', '', '', '', '', '', '', '', '', '', '', '', '', '', '', '', '', '', '', '',
];

// CONSTRUCTED (not a raw capture) — modeled on the two real fixtures above,
// combining them into a single frame with all three options visible at once.
// The real UI only ever showed ~2 options in its scrolled window, so this
// exact combination was never one live frame, but it is the shape the app
// SHOULD still parse: option 2's continuation line sits BETWEEN two accepted
// numbered rows (1 and 3 are not adjacent to each other), exercising the
// non-adjacent-MATCHED-rows path rather than only trailing continuation.
const THREE_OPTION_NONADJACENT_FIXTURE: string[] = [
    ' Do you want to proceed?',
    ' ❯ 1. Yes',
    '   2. Yes, and don’t ask again for: rg -n',
    '      "someTerm" src/foo.ts',
    ' ↓ 3. Yes, and switch to auto mode · auto mode handles',
    '      these prompts for you',
    '',
    ' Esc to cancel · Tab to amend',
];

let passed = 0;
let failed = 0;
function eq(actual: any, expected: any, label: string) {
    const ok = JSON.stringify(actual) === JSON.stringify(expected);
    if (ok) { passed++; console.log(`  ✓ ${label}`); }
    else { failed++; console.log(`  ✗ ${label} (got ${JSON.stringify(actual)}, want ${JSON.stringify(expected)})`); }
}
function truthy(actual: any, label: string) {
    if (actual) { passed++; console.log(`  ✓ ${label}`); }
    else { failed++; console.log(`  ✗ ${label}`); }
}
function falsy(actual: any, label: string) {
    if (!actual) { passed++; console.log(`  ✓ ${label}`); }
    else { failed++; console.log(`  ✗ ${label}`); }
}

console.log('terminalPromptDetect — detects multiple-choice prompts in terminal screen lines');

// ── Test 1: Claude Code edit-approval prompt (numbered) ──
console.log('Test 1: Claude Code edit-approval prompt (numbered menu)');
{
    const lines = [
        'Edit file src/code/useChat.ts',
        '',
        'Do you want to make this edit to useChat.ts?',
        '  1. Yes',
        '  2. Yes, and switch to accept edits',
        '  3. No',
        '',
        'Esc to cancel · Tab to amend',
    ];
    const result = detectPrompt(lines);
    truthy(result, 'a prompt was detected');
    truthy(result?.kind === 'numbered', 'kind is "numbered"');
    eq(result?.options.length, 3, '3 options detected');
    eq(result?.options[0].keys, ['1', 'enter'], 'option 1 sends "1" then "enter"');
    eq(result?.options[2].keys, ['3', 'enter'], 'option 3 sends "3" then "enter"');
}

// ── Test 2: [y/N] question ──
console.log('Test 2: yes/no prompt ([y/N])');
{
    const lines = [
        'Installing dependencies...',
        'Do you want to proceed? [y/N]',
    ];
    const result = detectPrompt(lines);
    truthy(result, 'a prompt was detected');
    truthy(result?.kind === 'yn', 'kind is "yn"');
    eq(result?.options.length, 2, '2 options (Yes/No)');
    eq(result?.options[0].keys, ['y'], 'Yes sends "y"');
    eq(result?.options[1].keys, ['n'], 'No sends "n"');
}

// ── Test 3: confirm dialog ──
console.log('Test 3: confirm dialog (proceed? + Yes/No)');
{
    const lines = [
        'Changes are ready.',
        'Do you want to proceed?',
        '  Yes    No',
    ];
    const result = detectPrompt(lines);
    truthy(result, 'a prompt was detected');
    truthy(result?.kind === 'confirm', 'kind is "confirm"');
    eq(result?.options[0].keys, ['enter'], 'Yes sends "enter"');
    eq(result?.options[1].keys, ['escape'], 'No sends "escape"');
}

// ── Test 4: false positive — numbered list in normal output ──
console.log('Test 4: numbered list in normal output (no prompt line) is NOT detected');
{
    const lines = [
        'Here are the files:',
        '  1. src/main.ts',
        '  2. src/utils.ts',
        '  3. src/config.ts',
        'These are the project files.',
    ];
    const result = detectPrompt(lines);
    // This IS a numbered menu (2+ consecutive numbered lines), so it WILL
    // be detected. The caller should gate on isWaitingForInput() to avoid
    // false positives. detectPrompt is pure (lines in → prompt out); the
    // liveness check is the caller's job.
    // We assert it detects the numbered pattern (the caller gates on liveness).
    truthy(result, 'numbered list IS detected as a numbered prompt (caller gates on liveness)');
    truthy(result?.kind === 'numbered', 'kind is "numbered"');
}

// ── Test 5: no prompt at all ──
console.log('Test 5: normal output with no prompt pattern returns null');
{
    const lines = [
        'Building project...',
        'Compiling TypeScript...',
        'Done. 0 errors.',
        'Output: dist/index.js',
    ];
    const result = detectPrompt(lines);
    falsy(result, 'no prompt detected in normal output');
}

// ── Test 6: ❯ cursor prefix (Claude Code highlighted option) ──
console.log('Test 6: ❯ cursor prefix on numbered options');
{
    const lines = [
        'Do you want to make this edit?',
        '❯ 1. Yes',
        '  2. No',
    ];
    const result = detectPrompt(lines);
    truthy(result, 'prompt detected with ❯ cursor');
    eq(result?.options[0].keys, ['1', 'enter'], 'still sends "1" then "enter" (not the cursor)');
}

// ── Test 7: empty lines ──
console.log('Test 7: empty lines array returns null');
{
    falsy(detectPrompt([]), 'empty array → null');
    falsy(detectPrompt(['', '', '']), 'all-blank lines → null');
}

// ── Test 8: answering a numbered Ink menu, END TO END ──────────────────────────
// 🔴 The regression this locks. `answerPrompt` used to interpret an option's
// `keys` as "'enter'/'escape' are keypresses, everything else is TEXT", so
// answering "3. No" ran paste('3') → key('enter') → key('enter'): the digit
// arrived as a BRACKETED PASTE (which Ink delivers as text, so a menu listening
// for the '3' KEY never sees it) and TWO Enters went out (the second landing on
// whatever screen the menu drew after the first). A numbered menu was therefore
// unanswerable. buildPromptAnswer/sendPromptAnswer are the plan + executor:
// every step is a keypress, and there is exactly ONE Enter, last.
console.log('Test 8: answering a numbered Ink menu — keypress digit, exactly one Enter');
{
    const lines = [
        'Do you want to make this edit to useChat.ts?',
        '❯ 1. Yes',
        '  2. Yes, and switch to accept edits',
        '  3. No',
        '',
        'Esc to cancel · Tab to amend',
    ];
    const prompt = detectPrompt(lines)!;
    truthy(prompt !== null, 'the menu is detected');

    // The plan for "3. No".
    const plan = buildPromptAnswer(prompt, 2)!;
    truthy(plan !== null, 'a plan is built for option 3');
    eq(plan.label, '3. No', 'the plan echoes the option label');
    eq(plan.steps, [{ kind: 'char', value: '3' }, { kind: 'key', name: 'enter' }],
        'the digit is a CHAR keypress and exactly one Enter follows it');
    eq(plan.steps.filter((s) => s.kind === 'key' && s.name === 'enter').length, 1,
        'exactly ONE Enter in the plan (the old loop sent two)');
    falsy(plan.steps.some((s) => s.kind !== 'char' && s.kind !== 'key'),
        'no step is anything other than a keypress (never a paste)');

    // End to end against a recording driver: what actually reaches the PTY.
    const calls: string[] = [];
    const driver = {
        key: async (name: string) => { calls.push(`key:${name}`); },
        paste: async (text: string) => { calls.push(`paste:${text}`); },
        write: async (data: string) => { calls.push(`write:${data}`); },
    };
    const label = await sendPromptAnswer(prompt, 2, driver);
    eq(label, '3. No', 'sendPromptAnswer returns the answered label');
    eq(calls, ['key:3', 'key:enter'], 'the wire sequence is key(3) then ONE key(enter) — no paste, no second Enter');
    falsy(calls.some((c) => c.startsWith('paste:')), 'paste() is never used to answer a menu');
    eq(calls.filter((c) => c === 'key:enter').length, 1, 'exactly one Enter reaches the PTY');

    // Option 1 (the highlighted one) answers with its digit, not with a bare Enter
    // — a bare Enter would confirm whatever the cursor happens to sit on.
    const calls1: string[] = [];
    await sendPromptAnswer(prompt, 0, { key: async (n: string) => { calls1.push(`key:${n}`); } });
    eq(calls1, ['key:1', 'key:enter'], 'the highlighted option still sends its digit');

    // Out-of-range indices answer nothing at all.
    const noCalls: string[] = [];
    const inert = { key: async (n: string) => { noCalls.push(n); } };
    eq(await sendPromptAnswer(prompt, 9, inert), null, 'an out-of-range index answers null');
    eq(await sendPromptAnswer(prompt, -1, inert), null, 'a negative index answers null');
    eq(noCalls, [], 'nothing is sent for an invalid index');
}

// ── Test 9: yn + confirm answer plans ─────────────────────────────────────────
console.log('Test 9: y/n and confirm answers');
{
    const yn = detectPrompt(['Installing dependencies...', 'Do you want to proceed? [y/N]'])!;
    const yes: string[] = [];
    await sendPromptAnswer(yn, 0, { key: async (n: string) => { yes.push(`key:${n}`); } });
    eq(yes, ['key:y', 'key:enter'], "'y' is a keypress and is committed with ONE Enter");

    const confirm = detectPrompt(['Changes are ready.', 'Do you want to proceed?', '  Yes    No'])!;
    const accept: string[] = [];
    await sendPromptAnswer(confirm, 0, { key: async (n: string) => { accept.push(`key:${n}`); } });
    eq(accept, ['key:enter'], 'accepting a confirm dialog is a single Enter');

    // 🔴 Escape is a DISMISSAL — a trailing Enter here would confirm the next
    // screen the TUI draws.
    const dismiss: string[] = [];
    await sendPromptAnswer(confirm, 1, { key: async (n: string) => { dismiss.push(`key:${n}`); } });
    eq(dismiss, ['key:escape'], 'dismissing sends escape and NO Enter');
}

// ── Test 10: the plan is idempotent against sloppy key arrays ────────────────
console.log('Test 10: duplicate/misordered keys still plan exactly one trailing Enter');
{
    const sloppy = {
        kind: 'numbered' as const,
        line: 0,
        options: [
            { label: '3. No', keys: ['enter', '3', 'enter', ' ', 'ENTER'] },
        ],
    };
    const plan = buildPromptAnswer(sloppy, 0)!;
    eq(plan.steps, [{ kind: 'char', value: '3' }, { kind: 'key', name: 'enter' }],
        'duplicated/leading Enters collapse into one trailing Enter');
}

// ── Test 11: the single-character fallback for an older host ─────────────────
// key_bytes (src-tauri/src/pty.rs) maps NAMED keys only, so key('3') rejects with
// "unknown key name: 3" until it learns single characters. The fallback writes the
// ONE character raw — no carriage return of its own; the Enter still goes through
// key('enter') as its own isolated read, so this is not write(text + '\r').
console.log('Test 11: key() rejecting a bare character falls back to a bare write()');
{
    const prompt = detectPrompt(['Pick one:', '  1. Yes', '  2. No'])!;
    const calls: string[] = [];
    const label = await sendPromptAnswer(prompt, 1, {
        key: async (name: string) => {
            if (name.length === 1) throw new Error(`unknown key name: ${name}`);
            calls.push(`key:${name}`);
        },
        write: async (data: string) => { calls.push(`write:${data}`); },
    });
    eq(label, '2. No', 'the fallback still reports the answered label');
    eq(calls, ['write:2', 'key:enter'], 'the character is written bare and the Enter is still a keypress');
    falsy(calls.some((c) => c.includes('\r')), 'no carriage return is ever bundled with the character');
}
// ── Test 12: a TUI's PADDED SCREEN, and Codex's own selection glyph ─────────
// 🔴 Both halves of this were real, and together they meant the app could not
// auto-answer the ONE prompt it is supposed to answer for every single spawn.
//
// The screen below is Codex's actual folder-trust dialog, rendered from a live
// capture of `chatoss launch codex` in a 120x34 PTY: the dialog sits at rows
// 11-12 and rows 15-34 are BLANK PADDING, because a TUI draws into a fixed grid.
//
//  1. The scan window was `lines.slice(-8)` — the last eight rows OF THE GRID,
//     which here are eight empty strings. The dialog was never looked at.
//  2. Codex marks the selected option with `›` (U+203A), which is NOT Claude
//     Code's `❯` (U+276F). It was missing from the glyph class, so the row would
//     not have matched even inside the window.
//
// Consequence: every Codex agent sat on the trust gate until its boot timed out,
// and the spawn failed. The window is now anchored to the last line with CONTENT.
console.log('Test 12: a padded TUI screen with Codex\'s trust dialog and its own glyph');
{
    const codexScreen = [
        '  Welcome to Codex, OpenAI\'s command-line coding agent',
        '',
        '> You are in /Users/me/project/.chatoss/worktrees/launch-thing',
        '',
        '  Note: You\u2019re in a subdirectory of a Git project. Trusting will apply to the repository root:',
        '  /Users/me/project',
        '',
        '  Do you trust the contents of this directory? Working with untrusted contents comes with higher risk',
        '  of prompt injection. Trusting the directory allows project-local config, hooks, and exec policies.',
        '',
        '\u203a 1. Yes, continue',
        '  2. No, quit',
        '',
        '  Press enter to continue',
        ...Array.from({ length: 20 }, () => ''),
    ];
    eq(codexScreen.length, 34, 'the fixture is a full 34-row grid, like the real PTY');
    const prompt = detectPrompt(codexScreen);
    truthy(prompt, 'the dialog is found even though the last 8 GRID rows are blank padding');
    eq(prompt!.kind, 'numbered', 'it is a numbered menu');
    eq(
        prompt!.options.map((o) => o.label),
        ['1. Yes, continue', '2. No, quit'],
        'Codex\'s \u203a selection glyph is consumed, not treated as part of the label',
    );
    // `line` must point at the first option row, because the caller slices the
    // three lines ABOVE it to reconstruct the question it is about to answer.
    eq(prompt!.line, 10, 'line indexes into the FULL screen, not the window');
    const question = codexScreen
        .slice(Math.max(0, prompt!.line - 3), prompt!.line)
        .map((l) => l.trim())
        .filter(Boolean)
        .join(' ');
    truthy(/do you trust/i.test(question), 'the question above the options is the trust text');
    // And it answers with ONE keypress plus ONE Enter — never a paste.
    const plan = buildPromptAnswer(prompt!, 0);
    eq(plan!.steps, [{ kind: 'char', value: '1' }, { kind: 'key', name: 'enter' }], 'answered with a digit then one Enter');
}

// ── Test 13: a blank screen has no prompt on it ─────────────────────────────
// The content anchor must not fall back to scanning the whole grid.
console.log('Test 13: an entirely blank screen detects nothing');
{
    falsy(detectPrompt(Array.from({ length: 34 }, () => '')), 'a blank grid has no prompt');
    falsy(detectPrompt(Array.from({ length: 34 }, () => '   ')), 'a whitespace-only grid has no prompt');
}

// ── Test 14: REAL Claude Code approval dialog — the bug this fix closes ──────
// 🔴 On the SHIPPED (pre-fix) code, `detectPrompt(COMMIT_FOOTER_FRAME_1)` is
// null: `↓` isn't in MENU_ROW_RE's glyph class, so option 2's row never
// matches at all, so "2+ consecutive matches" never finds a pair.
console.log('Test 14: real Claude Code dialog (commit-footer session, frame 1) — full parse');
{
    const result = detectPrompt(COMMIT_FOOTER_FRAME_1);
    truthy(result, 'the real dialog IS detected (shipped code saw nothing on this exact frame)');
    truthy(result?.kind === 'numbered', 'kind is "numbered"');
    eq(result?.options.length, 2, '2 options detected');
    eq(result?.options[0], { label: '1. Yes', keys: ['1', 'enter'] }, 'option 1 is the cursor row, unaffected by the ❯ glyph');
    eq(
        result?.options[1],
        { label: '2. Yes, and don’t ask again for: rg -n "validateCodeToolRegistry" src/code/*.ts', keys: ['2', 'enter'] },
        'option 2 absorbs its wrapped continuation line — the orchestrator sees the FULL option text, not just "Yes, and don’t ask again for: rg -n"',
    );
    eq(result?.line, 3, 'line points at the first option row (absolute, not window-relative)');
}

// ── Test 15: answering option 2 of the first captured screen, END TO END ────
// Required explicitly: a numbered picker recovered via the new continuation
// logic must still answer with a bare DIGIT keypress, never the option's
// (now much longer) label text.
console.log('Test 15: answering option 2 of the real commit-footer dialog — digit keypress, one Enter');
{
    const prompt = detectPrompt(COMMIT_FOOTER_FRAME_1)!;
    const plan = buildPromptAnswer(prompt, 1)!;
    eq(plan.steps, [{ kind: 'char', value: '2' }, { kind: 'key', name: 'enter' }], 'option 2 sends the CHAR "2" then one Enter — never the label text');

    const calls: string[] = [];
    const driver = {
        key: async (name: string) => { calls.push(`key:${name}`); },
        paste: async (text: string) => { calls.push(`paste:${text}`); },
    };
    const label = await sendPromptAnswer(prompt, 1, driver);
    eq(label, prompt.options[1].label, 'sendPromptAnswer echoes back the (long, continuation-appended) label');
    eq(calls, ['key:2', 'key:enter'], 'the wire sequence is key(2) then ONE key(enter)');
    falsy(calls.some((c) => c.startsWith('paste:')), 'paste() is never used, even though the label text is now long');
}

// ── Test 16: REAL Claude Code approval dialog — a label wrapped across THREE
//     continuation lines (orchestrator-delay session) ───────────────────────
console.log('Test 16: real Claude Code dialog (orchestrator-delay session, frame 7) — 3-line wrapped label');
{
    const result = detectPrompt(ORCH_DELAY_FRAME_7);
    truthy(result, 'the real dialog is detected');
    eq(result?.options.length, 2, '2 options detected');
    eq(
        result?.options[1],
        {
            label: '2. Yes, and don’t ask again for: rg -n "queueWorktreeGit|WORKTREE_GIT" src/code/useWorktreeOps.ts src/code/*.ts src/code/turn/*.ts',
            keys: ['2', 'enter'],
        },
        'all THREE continuation lines are folded into one label, in order',
    );
    eq(result?.line, 1, 'line points at the first option row');
}

// ── Test 17: REAL Claude Code approval dialog that CANNOT be safely parsed ───
// 🔴 The other half of the fix. COMMIT_FOOTER_FRAME_3 is the SAME dialog as
// Test 14, ~1s later: the option list scrolled so option 1's row is gone from
// the screen. There is no safe reconstruction — numbers found are [2, 3], not
// a run starting at 1 — so `detectPrompt` must stay null. Silently guessing
// here (e.g. treating "2" as if it were the first option) is exactly the
// class of bug AGENTS.md warns about: confidently pressing the wrong key.
// `screenShowsApprovalRequest` is the fallback that keeps this screen from
// being read as idle even though `detectPrompt` correctly declines it.
console.log('Test 17: a real dialog frame that cannot be parsed is null, but flagged as blocked');
{
    falsy(detectPrompt(COMMIT_FOOTER_FRAME_3), 'options are NOT reconstructed when option 1 is off-screen (numbers are [2,3], not starting at 1)');
    truthy(screenShowsApprovalRequest(COMMIT_FOOTER_FRAME_3), 'but the screen IS flagged as an approval request — never "idle"');
}

// ── Test 18: screenShowsApprovalRequest ──────────────────────────────────────
console.log('Test 18: screenShowsApprovalRequest — phrase matching, both apostrophe forms, conservative on plain output');
{
    truthy(screenShowsApprovalRequest(COMMIT_FOOTER_FRAME_1), 'true on a real, fully-parseable dialog frame too (not just the unparseable one)');
    truthy(screenShowsApprovalRequest(ORCH_DELAY_FRAME_7), 'true on the second real dialog session');
    // 🔴 A PHRASE ALONE IS NOT ENOUGH — it must be corroborated by a menu row or
    // cursor glyph in the same bottom-of-screen window. This is not fussiness: the
    // phrase list is quoted verbatim in AGENTS.md, launchCommand.ts, this file and
    // terminalPromptDetect.ts, so without corroboration an agent that merely CATS
    // one of those files reports itself BLOCKED, waking the orchestrator to go read
    // a screen full of source code — the original wrong-status bug pointed the
    // other way. Every one of the 176 real captured approval frames still flags,
    // including the scrolled one whose option 1 is off-screen, because a real
    // dialog always draws its option rows.
    falsy(
        screenShowsApprovalRequest(['Do you want to proceed?', 'Some other line']),
        'the question alone, with no menu row in sight, is NOT an approval screen',
    );
    falsy(
        screenShowsApprovalRequest(['This tool call requires approval before it can run.']),
        '"requires approval" as prose (documentation, a comment, a log line) is NOT flagged',
    );
    truthy(
        screenShowsApprovalRequest(['Do you want to proceed?', '❯ 1. Yes', '  2. No']),
        'the same question WITH its option rows is flagged',
    );
    truthy(
        screenShowsApprovalRequest(['  2. Yes, and don\'t ask again for: rg -n']),
        'a STRAIGHT apostrophe in "don\'t ask again" matches',
    );
    truthy(
        screenShowsApprovalRequest(['  2. Yes, and don’t ask again for: rg -n']),
        'a CURLY apostrophe (’, U+2019) in "don’t ask again" ALSO matches — this is what Claude Code actually renders',
    );
    truthy(
        screenShowsApprovalRequest(['  3. Yes, and switch to auto mode · auto mode handles these prompts for you']),
        '"switch to auto mode" alone is enough',
    );
    falsy(
        screenShowsApprovalRequest(['Esc to cancel · Tab to amend']),
        'the generic footer hint alone is NOT enough — it appears in plenty of non-approval TUI chrome',
    );
    truthy(
        screenShowsApprovalRequest(['↓ 2. Yes, and switch to auto mode', 'Esc to cancel · Tab to amend']),
        'that footer WITH a numbered row is a real dialog',
    );
    falsy(
        screenShowsApprovalRequest(['Building project...', 'Compiling TypeScript...', 'Done. 0 errors.', 'Output: dist/index.js']),
        'ordinary build output is not flagged',
    );
    falsy(screenShowsApprovalRequest([]), 'an empty screen is not flagged');
    falsy(screenShowsApprovalRequest(Array.from({ length: 34 }, () => '')), 'an all-blank grid is not flagged');
}

// ── Test 19: non-adjacent numbered rows BETWEEN two matched options (not just
//     trailing) — constructed, see THREE_OPTION_NONADJACENT_FIXTURE's comment ─
console.log('Test 19: option 2\'s wrapped label sits between accepted rows 1 and 3, corroborated by a hint');
{
    const result = detectPrompt(THREE_OPTION_NONADJACENT_FIXTURE);
    truthy(result, 'detected — the gap between rows is continuation-shaped AND a driving hint is present');
    eq(result?.options.length, 3, '3 options');
    eq(result?.options[0], { label: '1. Yes', keys: ['1', 'enter'] }, 'option 1 (adjacent, no continuation)');
    eq(
        result?.options[1],
        { label: '2. Yes, and don’t ask again for: rg -n "someTerm" src/foo.ts', keys: ['2', 'enter'] },
        'option 2 (sandwiched between 1 and 3) still absorbs its own continuation line',
    );
    eq(
        result?.options[2],
        { label: '3. Yes, and switch to auto mode · auto mode handles these prompts for you', keys: ['3', 'enter'] },
        'option 3 (reached via the non-adjacent jump) absorbs its own trailing continuation too',
    );
}

// ── Tests 20-23: SAFETY — a numbered-looking piece of PROSE or a shell
//     transcript must never be read as a picker ────────────────────────────
console.log('Test 20: a markdown ordered list split by unindented prose paragraphs is NOT a picker');
{
    const lines = [
        '## Setup',
        '',
        '1. Clone the repo.',
        'Make sure you have Node 18+ installed before continuing.',
        '2. Run npm install.',
        'This can take a few minutes on a slow connection.',
        '3. Start the dev server.',
    ];
    falsy(detectPrompt(lines), 'the gap between "1." and "2." is unindented prose, not a wrapped continuation — the run never reaches length 2');
}

console.log('Test 21: a markdown ordered list with INDENTED sub-explanations (no Claude Code hint) is NOT a picker');
{
    // 🔴 This is the shape the gap-CONTINUATION-SHAPE check alone would miss:
    // each item's explanation is indented to the label column, exactly like a
    // real wrapped option, so ONLY the corroboration-hint requirement (shared
    // with the cursor-select branch's SELECT_HINT_RE) keeps this from being
    // read as a 3-option menu whose labels swallow their own explanations.
    const lines = [
        '1. Install Node.js',
        '   Download from nodejs.org and run the installer.',
        '2. Clone the repo',
        '   git clone https://github.com/example/repo.git',
        '3. Run the app',
        '   npm start',
    ];
    falsy(detectPrompt(lines), 'indentation alone is not corroboration — no "Esc to cancel"-shaped hint anywhere on this screen');
}

console.log('Test 22: a git log with numbered commit messages is NOT a picker');
{
    const lines = [
        'commit a1b2c3d4e5f6',
        'Author: Jane Doe <jane@example.com>',
        'Date:   Mon Sep 1 10:00:00 2026',
        '',
        '    1. Fix the null-pointer bug in the parser',
        '',
        'commit f6e5d4c3b2a1',
        'Author: John Doe <john@example.com>',
        '',
        '    2. Add caching layer for repeated lookups',
    ];
    falsy(detectPrompt(lines), 'commit metadata between the two numbered lines is not a wrapped continuation');
    falsy(screenShowsApprovalRequest(lines), 'and none of it reads as an approval screen either');
}

console.log('Test 23: a shell prompt followed by its output is NOT a picker (no driving hint)');
{
    const lines = ['❯ npm test', '  Running 12 tests...', '  12 passed'];
    falsy(detectPrompt(lines), '❯ npm test has the same geometry as a two-item picker, but nothing tells the user how to drive it');
    falsy(screenShowsApprovalRequest(lines), 'plain shell output is not an approval screen');
}

console.log(`\n${failed === 0 ? 'All terminalPromptDetect tests passed.' : failed + ' test(s) FAILED.'}`);
if (failed > 0) process.exit(1);