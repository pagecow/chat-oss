// Run: npx tsx src/lib/launchTrust.test.ts
//
// 🔴 The folder-trust gate, and the two ways judging it went wrong.
//
// The fixture is Claude Code 2.1.258's real dialog, transcribed from the screen
// the user photographed. Two things about it broke the old code:
//   • the actual question sits SIX lines above the options, with a "Security
//     guide" link directly above them, so a three-line window read the word
//     "Security guide" and matched nothing;
//   • **"No, exit" is listed FIRST**, and the old affirmative search fell back to
//     `index 0` when its regex found nothing — which does not merely fail to
//     answer, it QUITS THE CLI. Every spawn reported "exited before its task
//     could be submitted".

import assert from 'node:assert/strict';
import {
    affirmativeOption,
    freshTrustAnswerGate,
    looksLikeTrustGate,
    looksLikeTrustGateText,
    TRUST_ANSWER_COOLDOWN_MS,
    trustAnswerGateOpen,
    trustVerdict,
} from './launchTrust';
import { detectPrompt } from './terminalPromptDetect';

const CLAUDE_TRUST = [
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

// The NUMBERED variant, which detectPrompt's numbered branch already handled.
// The wording here is the wording the pre-existing matcher in
// useLaunchTerminals.ts was built around ("do you trust" / "trust the files"),
// which came from real captures of these CLIs — not from guesswork.
const NUMBERED_TRUST = [
    '  You are running in ~/proj/.chatoss/worktrees/launch-a',
    '',
    '  Do you trust the files in this folder?',
    '',
    '❯ 1. Yes, proceed',
    '  2. No, exit',
    '',
];

// ── the dialog is detected at all ────────────────────────────────────────────
{
    const prompt = detectPrompt(CLAUDE_TRUST);
    assert.ok(prompt, "Claude Code's cursor-selected trust dialog is detected");
    assert.equal(prompt.kind, 'select', 'it is a cursor-selected list, not a numbered menu');
    assert.deepEqual(
        prompt.options.map((o) => o.label),
        ['No, exit', 'Yes, I trust this folder'],
        'both rows are read, in screen order',
    );
    // 🔴 The whole reason this must never be answered blind.
    assert.equal(prompt.selected, 0, 'the cursor opens on "No, exit" — a bare Enter QUITS Claude Code');
    assert.deepEqual(prompt.options[0].keys, ['enter'], 'the selected row needs no arrows');
    assert.deepEqual(prompt.options[1].keys, ['down', 'enter'], 'the row below is reached with one Down, then Enter');
}

// A cursor-selected list with no "how to drive it" hint is NOT treated as a
// picker: `❯ npm test` followed by an indented output line has the same shape.
{
    const shellPrompt = ['❯ npm test', '   3 tests passed', ''];
    assert.equal(detectPrompt(shellPrompt), null, 'a shell prompt plus its output is not a picker');
}

// ── the gate is recognised from the WHOLE screen ─────────────────────────────
{
    assert.equal(looksLikeTrustGate(CLAUDE_TRUST, ['No, exit', 'Yes, I trust this folder']), true);
    assert.equal(looksLikeTrustGate(NUMBERED_TRUST, ['1. Yes, proceed', '2. No, exit']), true);
    // Defensive: the "allow <CLI> to work in this folder" phrasing some versions
    // use. Not from a verified capture — covered so a reworded gate still lands.
    assert.equal(
        looksLikeTrustGate(['Do you want to allow Codex to work in this folder?'], ['1. Yes', '2. No']),
        true,
        'the "allow … to work in this folder" phrasing is covered too',
    );
    // The three-line window the old code used saw only this, and matched nothing.
    assert.equal(looksLikeTrustGate(['Security guide'], []), false, 'the old three-line window really did miss it');
    // Not every picker is a trust gate.
    assert.equal(
        looksLikeTrustGate(['Run this command?', '', '❯ 1. Yes', '  2. No'], ['1. Yes', '2. No']),
        false,
        'an ordinary permission picker is not the trust gate and must be surfaced',
    );
}

// ── the affirmative option is IDENTIFIED, never guessed ──────────────────────
{
    assert.equal(affirmativeOption(['No, exit', 'Yes, I trust this folder']), 1, 'picks the yes even when it is second');
    assert.equal(affirmativeOption(['1. Yes, proceed', '2. No, exit']), 0, 'numbered prefixes are fine');
    assert.equal(affirmativeOption(['Yes, proceed', 'No']), 0);
    assert.equal(affirmativeOption(['Allow', 'Deny']), 0);
    // 🔴 A negative option must never read as affirmative, whatever words follow.
    assert.equal(
        affirmativeOption(["No, and don't ask again about trusting folders", 'Cancel']),
        null,
        '"No, …" containing the word "trust" is still a NO',
    );
    assert.equal(affirmativeOption(['Exit', 'Quit']), null, 'nothing affirmative here — do not guess');
    assert.equal(affirmativeOption([]), null, 'no options at all');
}

// ── the verdict ──────────────────────────────────────────────────────────────
{
    const labels = ['No, exit', 'Yes, I trust this folder'];
    const on = trustVerdict(CLAUDE_TRUST, labels, { allowAutoTrust: true });
    assert.equal(on.isTrustGate, true);
    assert.equal(on.answer, 1, 'with the setting on, it answers the row that grants trust');
    assert.equal(on.reason, null, 'nothing to explain when it was handled');

    const off = trustVerdict(CLAUDE_TRUST, labels, { allowAutoTrust: false });
    assert.equal(off.isTrustGate, true);
    assert.equal(off.answer, null, 'with the setting off it answers NOTHING');
    assert.ok(off.reason && /Settings/.test(off.reason), 'and says where the setting is');

    // The dangerous case: we can see it is the gate but cannot tell which option
    // says yes. The old code pressed index 0 here.
    const unclear = trustVerdict(CLAUDE_TRUST, ['Exit', 'Go back'], { allowAutoTrust: true });
    assert.equal(unclear.isTrustGate, true);
    assert.equal(unclear.answer, null, '🔴 no clearly-affirmative option means DO NOT ANSWER');
    assert.ok(unclear.reason && /left for you/.test(unclear.reason), 'and it says why it was left alone');

    // Not the gate at all: no verdict, no reason, surfaced like any question.
    const other = trustVerdict(['Run rm -rf build?', '❯ 1. Yes', '  2. No'], ['1. Yes', '2. No'], { allowAutoTrust: true });
    assert.equal(other.isTrustGate, false);
    assert.equal(other.answer, null, 'only the trust gate is ever auto-answered');
}

// ── end to end: detect → judge → the exact keys that grant trust ─────────────
{
    const prompt = detectPrompt(CLAUDE_TRUST);
    assert.ok(prompt);
    const verdict = trustVerdict(CLAUDE_TRUST, prompt.options.map((o) => o.label), { allowAutoTrust: true });
    assert.equal(verdict.answer, 1);
    assert.deepEqual(
        prompt.options[verdict.answer!].keys,
        ['down', 'enter'],
        'the answer moves OFF "No, exit" before pressing Enter — the fix, in one assertion',
    );
}

// ── the answer gate: one answer in flight, never two ─────────────────────────
//
// 🔴 THE LIVE BUG THIS LOCKS (reproduced against claude 2.1.272 in a fresh
// untrusted dir): the boot loop fires answerPrompt from every screen read, and
// two overlapping calls BOTH compute `[down, enter]` from the pre-move cursor.
// Two Downs wrap the dialog's two-option list back onto "No, exit" and the
// follow-up Enter quits the CLI with code 1. One `[down, enter]` grants trust;
// a duplicated one kills the spawn — so the invariant is structural, not
// probabilistic.
{
    const gate = freshTrustAnswerGate();
    const t0 = 1_000_000;
    assert.equal(trustAnswerGateOpen(gate, t0), true, 'a fresh gate is open');

    // Attempt 1 starts: the gate closes for the whole in-flight window.
    gate.answering = true;
    gate.lastAnsweredAt = t0;
    assert.equal(trustAnswerGateOpen(gate, t0 + 1), false, 'no second answer while one is IN FLIGHT — this is the wrap');
    assert.equal(trustAnswerGateOpen(gate, t0 + TRUST_ANSWER_COOLDOWN_MS * 10), false, 'in-flight blocks regardless of the clock');

    // Attempt 1 resolves: still closed for the cooldown window (the screen
    // mirror may not have ingested the cursor move yet — answering from that
    // stale frame recomputes the SAME plan and reproduces the bug at one
    // remove).
    gate.answering = false;
    assert.equal(trustAnswerGateOpen(gate, t0 + 1), false, 'a just-completed answer holds the cooldown');
    assert.equal(
        trustAnswerGateOpen(gate, t0 + TRUST_ANSWER_COOLDOWN_MS - 1),
        false,
        'the cooldown runs for its full window',
    );

    // Attempt 2 may start once both conditions clear — an answer that truly
    // did not land is still retried, just never concurrently with its own echo.
    assert.equal(trustAnswerGateOpen(gate, t0 + TRUST_ANSWER_COOLDOWN_MS), true, 'retry is allowed after the cooldown');

    // And the concrete failure shape, as a sequence: the reads fire on the
    // boot loop's real cadence (POLL_MS = 400ms) plus the debounced screen
    // read, while ONE answer takes ~700ms of key writes. Across the window the
    // dialog is retried, but no attempt may ever start while another is
    // unresolved — that is the duplication that wraps the cursor.
    const seq = freshTrustAnswerGate();
    let attempts = 0;
    let inFlight = false;
    let overlaps = 0;
    const attempt = (now: number): boolean => {
        if (!trustAnswerGateOpen(seq, now)) return false;
        if (inFlight) overlaps += 1; // the exact bug: a second plan sent mid-answer
        attempts += 1;
        seq.answering = true;
        seq.lastAnsweredAt = now;
        inFlight = true;
        return true;
    };
    const resolve = (): void => {
        seq.answering = false;
        inFlight = false;
    };
    assert.equal(attempt(10_100), true, 'the first read answers');
    assert.equal(attempt(10_500), false, 'the boot-loop poll 400ms later must NOT fire a second answer');
    resolve(); // the answer finished (~700ms of the real key path)
    assert.equal(attempt(10_600), false, 'nor immediately after it resolved — the stale-frame cooldown holds');
    assert.equal(attempt(10_800), true, 'after the cooldown a still-standing gate is retried');
    assert.equal(overlaps, 0, 'never two trust answers in flight — the cursor can never wrap');
    assert.ok(attempts <= 2, 'the fire-per-read storm is gone');
}

// ── raw-capture detection (the spawn-error diagnostic) ───────────────────────
//
// The spawn error names a trust-prompt death from the PTY's SCROLLBACK tail,
// not a rendered screen. Claude Code positions every word with its own cursor
// move, so after stripping escapes the words are glued together — the spaced
// phrases above can never match that text, which is exactly why this variant
// exists: without it the live spawn error would have said "exited immediately"
// and nothing more, no matter what the dialog on screen said.
{
    const glued = 'Securityguide\r\r\n❯No,exit\r\r\nYes,Itrustthisfolder\r\r\nEntertoconfirm·Esctocancel';
    assert.equal(looksLikeTrustGateText(glued), true, 'the glued raw capture (real 2.1.258 bytes) is recognised');
    assert.equal(
        looksLikeTrustGateText("ClaudeCode'llbeabletoread,edit,andexecutefileshere."),
        true,
        'the "able to read, edit and execute" sentence is recognised glued too',
    );
    assert.equal(
        looksLikeTrustGateText('Error: model claude-sonnet-5 not found (HTTP 404)'),
        false,
        'an ordinary startup error is NOT labelled a trust prompt',
    );
}

console.log('All launchTrust tests passed.');
