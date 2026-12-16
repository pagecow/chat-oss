// Run: npx tsx src/lib/terminalPromptDetect.test.ts
//
// Detects multiple-choice prompts in terminal screen output so the terminal
// mount can render clickable answer buttons. Pure, dependency-free.

export interface DetectedPrompt {
    kind: 'numbered' | 'yn' | 'confirm' | 'select';
    /** Each answer's label plus the keys that answer it, in order.
     *  🔴 `keys` is a list of KEY NAMES — things you press, not text you type.
     *  `'enter'` / `'escape'` are the named keys; anything else is a single
     *  literal character (a menu digit `'3'`, `'y'`, `'n'`). NEVER send one of
     *  these through `session.paste()`: see buildPromptAnswer below. */
    options: Array<{ label: string; keys: string[] }>;
    line: number;
    /** For `kind: 'select'` — which option the CLI's cursor is sitting on right
     *  now. The arrow steps in each option's `keys` are already computed relative
     *  to it; this is exposed so a caller can SEE what pressing Enter alone would
     *  do. That matters: Claude Code's folder-trust dialog opens with "No, exit"
     *  selected, so a bare Enter quits the CLI. */
    selected?: number;
}

/**
 * Scan the last ~16 screen lines for a multiple-choice prompt.
 * Returns null when no prompt is detected.
 *
 * Detects:
 *  (a) numbered menus: 2+ lines like "  1. Yes" / "  2. No", forming the strict
 *      sequence 1, 2, 3, … in screen order — adjacent, or separated only by that
 *      option's own wrapped continuation lines (see MENU_ROW_RE / the numbered
 *      branch below)
 *  (b) yes/no: a line containing [y/N] or (y/n)
 *  (c) confirm dialogs: a line with "proceed?" / "continue?" / "approve?" / "confirm?"
 *      followed by a visible Yes/No pair
 */
/**
 * A numbered menu row, e.g. `  1. Yes` or Codex's selected `› 1. Yes, continue`.
 *
 * 🔴 The glyph class must cover EVERY TUI's selection marker. Codex marks the
 * highlighted option with `›` (U+203A) — a different character from Claude
 * Code's `❯` (U+276F) — and with `›` missing, the `^\s*[❯>]?\s*` prefix could not
 * consume it, so Codex's trust dialog matched NOTHING and the app could not
 * auto-answer the one prompt it is supposed to answer for every single spawn.
 *
 * 🔴 ROUND TWO (2026-09-03): Claude Code 2.x's tool-permission menu also marks
 * whichever row is at the EDGE of a scrolled option list with `↓` / `↑`
 * ("more options below/above") — a scroll affordance, not a selection cursor,
 * and it was missing from the glyph class exactly like `›` was. Replaying the
 * real PTY bytes of two stuck 8-agent-run spawns (session ids
 * terminal-3c619d37-…-8937b and terminal-dad993ae-…-a77d, captured
 * 2026-09-01/02 — see the fixtures inlined in the test file) through this
 * app's own `HeadlessTerminal` and running `detectPrompt` on every rendered
 * frame found the approval dialog on screen for 88 and 54 distinct frames
 * respectively — `detectPrompt` matched ZERO of them, because a row like
 * `↓ 2. Yes, and don't ask again for: …` failed this regex outright (`↓` isn't
 * a digit and isn't in the glyph class, so even the optional glyph group
 * couldn't consume it before `(\d+)`). Two agents sat on an unanswered dialog
 * for 46+ minutes each while `useLaunchTerminals.ts` reported them `idle`. A
 * leading box border (`│` or a plain `|`, from a bordered dialog) is also
 * consumed now — it isn't a selection glyph either, just decoration, and
 * previously fell through to `\s*` (which cannot match a non-space character)
 * and broke the match the same way.
 */
const MENU_ROW_RE = /^[\s│|]*[❯›»>↓↑▶→]?\s*(\d+)\.\s+(.+)$/;

/**
 * A cursor-selected list row with NO number — the shape Claude Code 2.1.x uses
 * for its folder-trust gate:
 *
 *     ❯ No, exit
 *       Yes, I trust this folder
 *
 *     Enter to confirm · Esc to cancel
 *
 * 🔴 This detector exists because that dialog was INVISIBLE to every branch
 * below. It has no digits (so the numbered menu missed it), no `[y/N]` (so the
 * yes/no branch missed it), and no `proceed?`/`continue?`/`confirm?` question
 * mark (so the confirm branch missed it) — `detectPrompt` returned null, the app
 * never knew a gate was standing, and `submitTask` then pasted the task and
 * pressed Enter into a dialog whose selected option was **"No, exit"**. Claude
 * Code exited cleanly, every single spawn, and the app reported it as "exited
 * before its task could be submitted".
 *
 * Answering one of these is arrow keys, not a digit: move the cursor from
 * `selected` to the target row, then Enter.
 */
// Deliberately NOT `>` or `*`: both are ordinary prose/bullet characters, and
// `❯` alone is also a popular SHELL PROMPT glyph (starship, pure), which is why
// a corroborating hint is required below rather than the cursor alone.
const SELECT_CURSOR_RE = /^(\s*)([❯›»▶→])(\s+)(\S.*)$/;
/** A line whose leading whitespace is the only thing before its text. */
const SELECT_PLAIN_RE = /^(\s+)(\S.*)$/;
/**
 * 🔴 The corroboration that makes the cursor form safe to act on. `❯ npm test`
 * followed by an indented output line is a SHELL PROMPT plus its output, and it
 * has the exact same geometry as a two-item picker. A real picker tells the user
 * how to drive it; a shell prompt does not. Requiring this line means the worst
 * case for an unrecognised picker is the status quo (surfaced to the
 * orchestrator, which can read the screen and answer it) rather than the app
 * confidently pressing the wrong key.
 *
 * 🔴 Also used by the numbered-menu branch's OWN corroboration check (below) —
 * same discipline, extended to a second inference. `detectPrompt` now tolerates
 * a numbered menu whose rows are NOT adjacent (a wrapped option label sits
 * between two digits) or whose label was extended with continuation lines; both
 * are inferences, exactly like trusting an unlabelled cursor row, so they are
 * gated on this same hint set rather than getting a free pass. Without that
 * gate, a markdown ordered list whose items are separated by explanatory
 * paragraphs (indented enough to look like a wrapped continuation) would read
 * as a picker. The phrases below are Claude Code's own — `requires approval` /
 * `don't ask again` / `switch to auto mode` are its permission-dialog wording,
 * observed verbatim in the fixtures inlined in the test file (with a CURLY
 * apostrophe, ’, in the live output — matched alongside the straight one).
 */
const SELECT_HINT_RE =
    /(enter to (?:confirm|select|continue|choose)|esc(?:ape)? to (?:cancel|exit|quit|go back)|tab to (?:amend|edit)|(?:↑|↓|arrow keys?|use arrows) to|requires approval|do you want to proceed\?|don['’]t ask again|switch to auto mode)/i;

/** Column at which a row's TEXT begins — the cursor glyph counts as indent, so a
 *  selected row and its unselected siblings line up here. */
const labelColumn = (indent: string, glyph: string, gap: string): number => indent.length + glyph.length + gap.length;

export function detectPrompt(lines: string[]): DetectedPrompt | null {
    if (!lines || lines.length === 0) return null;

    // 🔴 The window is anchored to the last line with CONTENT, not to the end of
    // the grid. A TUI draws into a fixed-size screen and pads the rest with blank
    // rows, so `lines.slice(-8)` on a 34-row grid whose content ends at row 14
    // returns eight EMPTY lines and finds nothing. That is not a corner case: it
    // is Codex's folder-trust dialog, which sits at rows 11–12 of a 34-row screen
    // and so was invisible to this function — every Codex agent hung on a gate the
    // app believed it had auto-answered, timed out its boot, and failed to spawn.
    //
    // 🔴 16 rows, not 8 (2026-09-03). Claude Code's tool-permission dialog has a
    // todo-list footer BELOW the option list — a task-count line plus a growing
    // list of individual tasks as they complete — and that footer alone is 4-5
    // rows in the real captures behind this fix. An 8-row tail anchored at the
    // last content row lost the option rows entirely once the footer grew: see
    // COMMIT_FOOTER_FRAME_3 in the test file, where the footer's 5 rows plus the
    // option rows add up to 11, already past the old window.
    let lastContent = -1;
    for (let i = lines.length - 1; i >= 0; i -= 1) {
        if (lines[i] && lines[i].trim()) {
            lastContent = i;
            break;
        }
    }
    if (lastContent < 0) return null; // a blank screen has no prompt on it
    const startLine = Math.max(0, lastContent - 15);
    const tail = lines.slice(startLine, lastContent + 1);

    // (a) numbered menus.
    //
    // 🔴 Rows don't have to be ADJACENT (2026-09-03). Claude Code wraps a long
    // option (a quoted rg pattern, a list of file globs) onto further lines
    // indented to that option's own label column, and that wrapped text sits
    // BETWEEN two numbered rows — e.g. real captured output:
    //     ❯ 1. Yes
    //     ↓ 2. Yes, and don't ask again for: rg -n
    //          "queueWorktreeGit|WORKTREE_GIT"
    //          src/code/useWorktreeOps.ts src/code/*.ts
    // — so "2+ CONSECUTIVE rows" never found option 2 at all once its label
    // wrapped. This collects every row in the window that matches MENU_ROW_RE,
    // then looks for the longest run whose numbers are the strict sequence
    // 1, 2, 3, … in screen order: that is what a real menu always is, checked
    // in order because a coincidental digit in prose (a `git log`, a shell
    // transcript) does not reliably start at 1 and count up with no skips.
    type MenuMatch = { tailIndex: number; num: number; label: string; labelCol: number };
    const menuMatches: MenuMatch[] = [];
    for (let i = 0; i < tail.length; i += 1) {
        const m = tail[i].match(MENU_ROW_RE);
        if (!m) continue;
        const label = m[2]; // NOT trimmed: labelCol below needs its original length.
        menuMatches.push({ tailIndex: i, num: Number(m[1]), label, labelCol: tail[i].length - label.length });
    }
    let bestRun: MenuMatch[] | null = null;
    let bestRunLeansOnGap = false;
    for (let s = 0; s < menuMatches.length; s += 1) {
        if (menuMatches[s].num !== 1) continue; // a real picker always has an option 1
        const run: MenuMatch[] = [menuMatches[s]];
        let expected = 2;
        let leansOnGap = false;
        for (let j = s + 1; j < menuMatches.length; j += 1) {
            const candidate = menuMatches[j];
            if (candidate.num !== expected) {
                if (candidate.num > expected) break; // a skipped number: not this list
                continue; // a repeat / out-of-order number: ignore, keep scanning
            }
            const prev = run[run.length - 1];
            // 🔴 SAFETY: every line strictly between the previous accepted row and
            // this one must be blank or indented at/past the previous row's label
            // column — i.e. shaped like ITS wrapped continuation, not unrelated
            // content. Without this, a markdown doc with "1. …" / explanation
            // paragraph / "2. …" would read as a two-option picker.
            let gapIsContinuationShaped = true;
            for (let g = prev.tailIndex + 1; g < candidate.tailIndex; g += 1) {
                const line = tail[g];
                if (line && line.trim() && line.length - line.trimStart().length < prev.labelCol) {
                    gapIsContinuationShaped = false;
                    break;
                }
            }
            if (!gapIsContinuationShaped) break;
            if (candidate.tailIndex > prev.tailIndex + 1) leansOnGap = true;
            run.push(candidate);
            expected += 1;
        }
        if (run.length >= 2 && (!bestRun || run.length > bestRun.length)) {
            bestRun = run;
            bestRunLeansOnGap = leansOnGap;
        }
    }
    if (bestRun) {
        const options: Array<{ label: string; keys: string[] }> = [];
        let usedContinuation = false;
        for (let k = 0; k < bestRun.length; k += 1) {
            const row = bestRun[k];
            const stopAt = k + 1 < bestRun.length ? bestRun[k + 1].tailIndex : tail.length;
            let label = row.label.trim();
            // Fold in indented continuation lines that sit between this option and
            // the next one (or the end of the window) — real Claude Code output
            // wraps a long option onto further lines at/past its own label column;
            // see the fixtures inlined in the test file. A blank line, or a line
            // that doesn't reach the label column, ends the option's text.
            for (let j = row.tailIndex + 1; j < stopAt; j += 1) {
                const line = tail[j];
                if (!line || !line.trim()) break;
                if (line.length - line.trimStart().length < row.labelCol) break;
                label += ` ${line.trim()}`;
                usedContinuation = true;
            }
            // The ❯/›/↓/↑ prefix means this row is selected or a scroll boundary,
            // but the number to send is still the digit.
            options.push({ label: `${row.num}. ${label}`, keys: [String(row.num), 'enter'] });
        }
        // 🔴 SAFETY: the same corroboration discipline as the cursor-select branch
        // below (SELECT_HINT_RE) — a run stitched together from non-adjacent rows,
        // or one whose label leaned on continuation lines, is an INFERENCE, not a
        // direct read of 2+ rows sitting right next to each other. Require a
        // driving hint before trusting it; a fully adjacent run with no
        // continuation (the common case, and every numbered-menu test that
        // predates this fix) still needs no corroboration at all.
        const needsCorroboration = bestRunLeansOnGap || usedContinuation;
        if (!needsCorroboration || SELECT_HINT_RE.test(tail.join('\n'))) {
            return { kind: 'numbered', options, line: startLine + bestRun[0].tailIndex };
        }
    }

    // (a2) cursor-selected list with NO numbers — see SELECT_CURSOR_RE. Runs
    // AFTER the numbered branch on purpose: Claude Code's permission pickers are
    // `❯ 1. Yes` / `  2. No`, and those must keep answering with their DIGIT.
    if (SELECT_HINT_RE.test(tail.join('\n'))) {
        for (let i = 0; i < tail.length; i++) {
            const cursor = tail[i].match(SELECT_CURSOR_RE);
            if (!cursor) continue;
            const col = labelColumn(cursor[1], cursor[2], cursor[3]);
            // Siblings are rows whose TEXT starts at the same column with no
            // cursor of their own. Exactly one cursor row per group: a list where
            // every row has the glyph is a bullet list, not a picker.
            const rowAt = (index: number): string | null => {
                const line = tail[index];
                if (line === undefined || !line.trim()) return null;
                if (SELECT_CURSOR_RE.test(line)) return null;
                const plain = line.match(SELECT_PLAIN_RE);
                if (!plain || plain[1].length !== col) return null;
                return plain[2].trim();
            };
            const before: string[] = [];
            for (let j = i - 1; j >= 0; j -= 1) {
                const row = rowAt(j);
                if (row === null) break;
                before.unshift(row);
            }
            const after: string[] = [];
            for (let j = i + 1; j < tail.length; j += 1) {
                const row = rowAt(j);
                if (row === null) break;
                after.push(row);
            }
            const labels = [...before, cursor[4].trim(), ...after];
            const selected = before.length;
            // A picker is a short list of short choices. Wider than this and we
            // are looking at prose that happens to be indented consistently.
            if (labels.length < 2 || labels.length > 10) continue;
            if (labels.some((label) => label.length > 120)) continue;
            const options = labels.map((label, index) => {
                const distance = index - selected;
                const arrow = distance === 0 ? [] : Array.from({ length: Math.abs(distance) }, () => (distance > 0 ? 'down' : 'up'));
                return { label, keys: [...arrow, 'enter'] };
            });
            return { kind: 'select', options, selected, line: startLine + i - before.length };
        }
    }

    // (b) yes/no: a line containing [y/N] or [Y/n] or (y/n)
    for (let i = 0; i < tail.length; i++) {
        const m = tail[i].match(/\[(y|Y)\/(n|N)\]|\(y\/n\)/i);
        if (m) {
            return {
                kind: 'yn',
                options: [
                    { label: 'Yes', keys: ['y'] },
                    { label: 'No', keys: ['n'] },
                ],
                line: startLine + i,
            };
        }
    }

    // (c) confirm dialogs: "proceed?" / "continue?" / "approve?" / "confirm?"
    // with a visible Yes/No pair nearby
    for (let i = 0; i < tail.length; i++) {
        if (/(proceed|continue|approve|confirm)\?/i.test(tail[i])) {
            // Look for Yes/No in the surrounding lines
            const nearby = tail.slice(Math.max(0, i - 1), i + 3).join(' ');
            if (/yes/i.test(nearby) && /no/i.test(nearby)) {
                return {
                    kind: 'confirm',
                    options: [
                        { label: 'Yes', keys: ['enter'] },
                        { label: 'No', keys: ['escape'] },
                    ],
                    line: startLine + i,
                };
            }
        }
    }

    return null;
}

/**
 * A screen phrase Claude Code 2.x's tool-permission dialog actually uses.
 * Matched on the RAW rendered text — no window, no row shape — because the
 * point of this predicate is to catch exactly the screens `detectPrompt`
 * above declines to parse (e.g. a numbered run that doesn't start at option 1
 * because the earlier options scrolled out of the picker's own internal
 * window; see COMMIT_FOOTER_FRAME_3 in the test file). `don't ask again` is
 * matched with BOTH a straight and a curly apostrophe (’, U+2019) — the real
 * captured output uses the curly one.
 */
const APPROVAL_SCREEN_RE = /requires approval|do you want to proceed\?|don['’]t ask again|switch to auto mode|esc to cancel/i;

/**
 * True when the screen is showing SOME form of Claude Code's tool-approval /
 * permission question, whether or not `detectPrompt` above could parse its
 * options into a `DetectedPrompt`.
 *
 * 🔴 Why this exists as its own predicate, separate from `detectPrompt`
 * returning non-null. Replayed live captures (see MENU_ROW_RE's header comment
 * and the test file's fixtures) showed real frames where the option rows
 * genuinely CANNOT be reconstructed — e.g. the dialog scrolled so only options
 * 2 and 3 are visible, with option 1's row gone from the screen entirely, so
 * there is no safe way to know what pressing "1" would even mean. `detectPrompt`
 * correctly returns null there rather than guess. But null from `detectPrompt`
 * is ALSO what an ordinary idle screen returns, and conflating the two is the
 * exact bug this fix responds to: `useLaunchTerminals.ts` derives its
 * `awaitingAnswer` status from prompt detection, so "can't parse" and "nothing
 * is happening" both collapsed to `idle`, and two agents sat on an unanswered
 * dialog for 46+ minutes while the app reported them finished. A caller should
 * treat `detectPrompt(lines)` returning null AND `screenShowsApprovalRequest(lines)`
 * returning true as "blocked, needs a human or an orchestrator to read the
 * screen" — never as idle. Deliberately conservative in the false-positive
 * direction (a broad, generic phrase like "esc to cancel" is included) because
 * the cost of the two outcomes is asymmetric: a screen wrongly flagged as
 * blocked is merely re-checked next tick, but a blocked screen wrongly read as
 * idle is the 46-minute hang.
 */
export function screenShowsApprovalRequest(lines: string[]): boolean {
    if (!lines || lines.length === 0) return false;
    // 🔴 CORROBORATION, added after the phrase list was written. A bare phrase
    // match over the whole screen has a self-inflicted false positive in THIS
    // repo: the strings above now appear verbatim in AGENTS.md, launchCommand.ts,
    // this file and its test, so an agent that merely CATS one of them would be
    // reported as blocked on a dialog — the same wrong-status bug as the original,
    // pointed the other way, and it would wake the orchestrator to go read a
    // screen showing source code. Two cheap conditions kill that without weakening
    // the real case:
    //   1. the phrase must be in the last 16 CONTENT rows. A dialog is drawn at
    //      the input end of the screen, always; prose being read scrolls past.
    //   2. that window must also look like a MENU — a numbered row or a cursor
    //      glyph. Every real approval frame has one (even the scrolled frame where
    //      option 1 is gone still shows rows "2." and "3."); a paragraph of
    //      documentation does not.
    const content = lines.filter((line) => line.trim());
    if (!content.length) return false;
    const window = content.slice(-16);
    if (!window.some((line) => APPROVAL_SCREEN_RE.test(line))) return false;
    return window.some((line) => MENU_ROW_RE.test(line) || SELECT_CURSOR_RE.test(line));
}

// ── Answering a detected prompt ──────────────────────────────────────────────
//
// 🔴 The bug this exists to fix: `terminalApi.answerPrompt` interpreted an
// option's `keys` as "'enter'/'escape' are keypresses, EVERYTHING ELSE is text",
// so answering a numbered Ink menu ran
//
//     for (const k of ['3', 'enter'])
//         k === 'enter' ? key('enter')
//                       : (paste(k), key('enter'));   // ← for '3'
//
// which sent the digit as a BRACKETED PASTE and then TWO Enters. Both halves are
// wrong, and together they make a numbered menu unanswerable:
//
//  • A bracketed paste arrives as `ESC[200~3ESC[201~`. Ink's `useInput` treats a
//    paste as text, not as a keypress, so a menu that is listening for the '3'
//    KEY never sees it — the digit lands in whatever text field is focused, or is
//    dropped entirely.
//  • The second Enter is delivered as its own isolated read, so it hits the
//    screen the menu drew AFTER the first Enter — confirming a following prompt
//    the user never saw, or re-submitting an empty input box.
//
// AGENTS.md's rule is `paste()` + `key('enter')` for TEXT (a 700-char prompt in
// an input box). A menu answer is not text; it is one keypress, then one Enter.
//
// So the send plan is built here, as a pure function, with the two invariants the
// old loop violated: every step is a KEYPRESS, and there is AT MOST ONE Enter,
// always last.

/** One step of an answer plan.
 *  - `kind: 'key'`  — a named key (`enter`, `escape`, `up`, `ctrl-c`, …), sent
 *    with `session.key(name)`.
 *  - `kind: 'char'` — one literal character (a menu digit, `y`, `n`). Also a
 *    keypress; `sendPromptAnswer` prefers `session.key(value)` and falls back to
 *    a bare `session.write(value)` on a host whose `key_bytes` doesn't accept
 *    single characters (see the fallback note on sendPromptAnswer). NEVER
 *    `paste()`. */
export type PromptAnswerStep =
    | { kind: 'key'; name: string }
    | { kind: 'char'; value: string };

export interface PromptAnswerPlan {
    /** The option's label, echoed back to the caller for its transcript. */
    label: string;
    steps: PromptAnswerStep[];
}

/**
 * Build the exact send plan that answers `optionIndex` of `prompt`, or null when
 * the index is out of range (the caller should treat that as "not answered").
 *
 * Guarantees — both are the fix, and both are asserted in the test:
 *  1. **Every step is a keypress.** A menu digit is a `char` step, never a paste.
 *  2. **At most one Enter, always last.** A declared `'enter'` and the implicit
 *     submit after a character collapse into ONE trailing Enter, and an `escape`
 *     answer (dismiss) gets none at all — a stray Enter there would confirm the
 *     next prompt the TUI draws.
 * Idempotent against sloppy `keys` arrays: `['3', 'enter', 'enter']` and
 * `['enter', '3']` both plan `char '3'` → `key 'enter'`.
 */
export function buildPromptAnswer(prompt: DetectedPrompt, optionIndex: number): PromptAnswerPlan | null {
    if (!prompt || !Array.isArray(prompt.options)) return null;
    if (!Number.isInteger(optionIndex) || optionIndex < 0 || optionIndex >= prompt.options.length) return null;
    const option = prompt.options[optionIndex];
    if (!option) return null;

    const steps: PromptAnswerStep[] = [];
    let submit = false; // does this answer end with Enter?
    let dismissed = false; // an escape answer is a dismissal — never submit after it
    for (const raw of option.keys ?? []) {
        const key = String(raw ?? '').trim();
        if (!key) continue;
        const lowered = key.toLowerCase();
        if (lowered === 'enter' || lowered === 'return' || lowered === 'cr') {
            // Deferred to the end so it can never be duplicated or land first.
            submit = true;
            continue;
        }
        if (lowered === 'escape' || lowered === 'esc') {
            steps.push({ kind: 'key', name: 'escape' });
            dismissed = true;
            continue;
        }
        if ([...key].length === 1) {
            // A menu digit / y / n. One character = one keypress, and a
            // character answer is committed with Enter (a shell `read -p "[y/N]"`
            // needs it; a TUI that acts on the bare keypress has already moved on
            // and ignores the extra CR).
            steps.push({ kind: 'char', value: key });
            submit = true;
            continue;
        }
        // Any other name is a named key (arrows, tab, ctrl-c…): pass it through.
        steps.push({ kind: 'key', name: key });
    }
    if (submit && !dismissed) steps.push({ kind: 'key', name: 'enter' });
    return { label: option.label, steps };
}

/** The subset of a terminal session `sendPromptAnswer` needs. Structural, so it
 *  accepts a real `TerminalSession` without this module importing the Tauri
 *  bridge (it must stay dependency-free — see the header). */
export interface PromptAnswerDriver {
    key: (name: string) => Promise<unknown>;
    /** Optional raw write, used ONLY as the single-character fallback below. */
    write?: (data: string) => Promise<unknown>;
}

/**
 * Execute the plan for `optionIndex` against a live session. Returns the
 * answered option's label, or null when the index is out of range.
 *
 * 🔴 The `char` fallback. `key_bytes` in src-tauri/src/pty.rs maps NAMED keys
 * only (`enter`, `up`, `ctrl-c`, …) and returns `unknown key name: 3` for a bare
 * character, so `key('3')` rejects on a host that hasn't been taught single
 * characters yet. When that happens we fall back to `write(value)` — a bare
 * one-character write with NO carriage return, which is what a keypress is on the
 * wire. That is NOT the `write(text + '\r')` anti-pattern AGENTS.md forbids: the
 * Enter is still sent separately, through `key('enter')`, so it arrives as its
 * own isolated read. `paste()` is never used for a menu answer at all.
 */
export async function sendPromptAnswer(
    prompt: DetectedPrompt,
    optionIndex: number,
    driver: PromptAnswerDriver,
): Promise<string | null> {
    const plan = buildPromptAnswer(prompt, optionIndex);
    if (!plan) return null;
    for (const step of plan.steps) {
        if (step.kind === 'key') {
            // The terminalApi.answerPrompt boundary races this whole helper with
            // raceTimeout (PROMPT_ANSWER_TIMEOUT_MS), so a wedged key write
            // surfaces as the caller's timeout, never a hang; this module must
            // stay dependency-free (see the header), so the race lives at the
            // boundary that can import launchSubmit. See docs/lint-guards.md.
            // unraced-invoke: exempt — bounded by the answerPrompt boundary race.
            await driver.key(step.name);
            continue;
        }
        try {
            // unraced-invoke: exempt — bounded by the answerPrompt boundary race (above).
            await driver.key(step.value);
        } catch {
            // Older host: key_bytes doesn't know single characters. Write the one
            // character raw — still a keypress, still no CR of its own.
            if (!driver.write) throw new Error(`cannot send character '${step.value}': no write() on this session`);
            // unraced-invoke: exempt — bounded by the answerPrompt boundary race (above).
            await driver.write(step.value);
        }
    }
    return plan.label;
}
