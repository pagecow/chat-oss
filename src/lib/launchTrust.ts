// "Is this the folder-trust gate, and which option says yes?"
//
// Pure and dependency-free, like launchSubmit.ts and launchStatus.ts, so
// launchTrust.test.ts can run it under bare `npx tsx`. The runtime (reading the
// screen, sending the keys) lives in code/useLaunchTerminals.ts.
//
// 🔴 WHY THIS IS ITS OWN MODULE NOW. Launch auto-answers exactly one prompt —
// the trust-this-folder gate every CLI shows the first time it runs in a
// directory it has not seen. Every agent gets a FRESH git worktree, so every
// single spawn hits it; surfacing it would turn a batch of five agents into five
// identical interruptions before any work started. It is safe here in a way it
// would not be in general: the directory is a worktree of the project the user
// opened in the Code app and explicitly asked an agent to work in — a human made
// that trust decision one level up.
//
// The judgement got two things dangerously wrong, and both are fixed here:
//
//  1. **It read too little of the screen.** The question was built from the THREE
//     lines immediately above the first option. Claude Code 2.1.x puts its actual
//     question six lines up ("Quick safety check: Is this a project you created
//     or one you trust?") with a "Security guide" link directly above the
//     options — so the extracted "question" was the words `Security guide`, which
//     matches nothing.
//  2. **It guessed when it could not tell.** The affirmative option was found
//     with a regex and, when that found nothing, it fell back to `index 0`.
//     Claude Code's dialog lists **"No, exit" FIRST**. A wrong guess there does
//     not merely fail to answer — it QUITS THE CLI. Never guess: if no option is
//     positively affirmative, this returns null and the caller surfaces the
//     dialog to the orchestrator, which can read it and answer.

/** Phrases that identify the folder-trust gate. Matched against the whole
 *  visible screen, not a three-line window — see note 1 above. */
const TRUST_TEXT_RE =
    /(do you trust|trust the (?:files|contents)|trust this (?:folder|directory|workspace)|yes, (?:i )?trust|quick safety check|is this a project you (?:created|trust)|able to read, edit,? and execute|allow \w+ to work in this folder)/i;

/**
 * The same vocabulary for RAW capture text, where there are no spaces to match
 * on. A PTY scrollback excerpt is not a rendered screen: Claude Code draws every
 * word with its own cursor-move sequence ("Yes,\x1b[9GI\x1b[11Gtrust\x1b[17Gthis…"),
 * so stripping the escapes leaves "Yes,Itrustthisfolder" — the spaced phrases
 * above can never match it. This test erases everything that is not a letter
 * from the haystack and matches the vocabulary compressed the same way, which
 * works on both raw streams and rendered screens. Used only for diagnostics
 * (naming a trust-prompt death in a spawn error), never for answering.
 */
const TRUST_TEXT_COMPACT_RE =
    /(doyoutrust|trustthefiles|trustthecontents|trustthisfolder|trustthisdirectory|trustthisworkspace|yesitrust|quicksafetycheck|isthisaprojectyou|abletoread|allow\w{0,24}toworkinthisfolder)/;

/** Is the folder-trust gate what this raw text (a scrollback excerpt, a tail)
 *  is about? Whitespace-insensitive — see TRUST_TEXT_COMPACT_RE. */
export const looksLikeTrustGateText = (text: string): boolean =>
    TRUST_TEXT_COMPACT_RE.test(text.toLowerCase().replace(/[^a-z]+/g, ''));

/**
 * An option that means "yes, proceed". Anchored at the start so a choice like
 * "No, and don't ask about trusting folders again" cannot match on the word
 * `trust` buried inside it.
 */
const AFFIRMATIVE_RE = /^\s*(?:\d+\.\s*)?(?:yes\b|y\b|proceed\b|continue\b|trust\b|allow\b|accept\b)/i;

/**
 * An option that means "no / get me out of here". Checked SEPARATELY and given
 * precedence: "No, exit" must never be treated as affirmative no matter what
 * else is in its text.
 */
const NEGATIVE_RE = /^\s*(?:\d+\.\s*)?(?:no\b|n\b|exit\b|quit\b|cancel\b|don'?t\b|do not\b|deny\b|reject\b)/i;

/** Is the folder-trust gate what is standing on this screen? */
export const looksLikeTrustGate = (screen: string[], optionLabels: string[]): boolean =>
    TRUST_TEXT_RE.test(screen.join('\n')) || optionLabels.some((label) => TRUST_TEXT_RE.test(label));

/**
 * The index of the option that grants trust, or **null when no option is
 * positively affirmative**.
 *
 * 🔴 Null is a real answer and the caller must honour it. The old code's
 * `?? 0` fallback is what pressed "No, exit" on Claude Code's dialog and made
 * every single spawn report "exited before its task could be submitted".
 */
export const affirmativeOption = (optionLabels: string[]): number | null => {
    for (let index = 0; index < optionLabels.length; index += 1) {
        const label = optionLabels[index] ?? '';
        if (NEGATIVE_RE.test(label)) continue;
        if (AFFIRMATIVE_RE.test(label)) return index;
    }
    return null;
};

/** What one look at a standing prompt should do about trust. */
export interface TrustVerdict {
    /** This is the trust gate. */
    isTrustGate: boolean;
    /** Answer this option index — only ever set when it was positively
     *  identified as affirmative AND auto-answering is turned on. */
    answer: number | null;
    /** Why nothing was answered, for the card and the orchestrator to show. A
     *  gate we can SEE but must not answer is exactly the thing the user should
     *  be told about, rather than watching a spawn fail with no explanation. */
    reason: string | null;
}

/**
 * Decide what to do about a prompt standing on a starting agent's screen.
 *
 * `allowAutoTrust` is the user's Settings → Launch preference. Off means the
 * gate is surfaced like any other question instead of being answered for them.
 */
export function trustVerdict(
    screen: string[],
    optionLabels: string[],
    opts: { allowAutoTrust: boolean },
): TrustVerdict {
    if (!looksLikeTrustGate(screen, optionLabels)) {
        return { isTrustGate: false, answer: null, reason: null };
    }
    if (!opts.allowAutoTrust) {
        return {
            isTrustGate: true,
            answer: null,
            reason: 'Waiting on the folder-trust prompt — “Always trust the agent’s worktree” is off in Settings → Launch, so answer it in the terminal (or turn that on).',
        };
    }
    const answer = affirmativeOption(optionLabels);
    if (answer === null) {
        return {
            isTrustGate: true,
            answer: null,
            reason: `Waiting on the folder-trust prompt — none of its options (${optionLabels
                .map((label) => `“${label}”`)
                .join(', ')}) is clearly the one that grants trust, so it was left for you rather than guessed at.`,
        };
    }
    return { isTrustGate: true, answer, reason: null };
}

// ── The answer gate: ONE answer in flight, never two ─────────────────────────
//
// 🔴 WHY THIS EXISTS (reproduced live, 2026-09-10). The caller fires
// `answerPrompt` from a screen read, and it FIRES IT MORE THAN ONCE for a
// standing dialog: the boot loop reads the screen every ~400ms and every output
// burst schedules another read ~1.2s later, while ONE answer takes hundreds of
// milliseconds (it is two key writes, each waiting for a read boundary — up to
// 600ms apiece). Two overlapping answers both read the screen BEFORE the first
// Down landed, so both compute the same plan — and Claude Code's dialog WRAPS:
//
//     ❯ No, exit                  ← start (the default, and what Enter quits on)
//       Yes, I trust this folder
//     ← one Down:   ❯ Yes, I trust this folder
//     ← TWO Downs:  ❯ No, exit    ← wrapped around
//
// so the second answer's Down walks the cursor back onto "No, exit" and its
// Enter QUITS THE CLI (exit code 1) — the exact live failure: "the cursor
// ending back on No, exit, and claude exiting code 1". A single `[down,
// enter]` grants trust (verified live on 2.1.272); a duplicated one kills the
// spawn. The fix is not a smarter plan — it is never sending two.
//
// The gate is deliberately dumb: one answer in flight at a time, plus a short
// cooldown after a COMPLETED attempt so a stale screen frame can't immediately
// re-arm the same answer (the screen mirror only updates when output arrives,
// and a frame that still shows the pre-move cursor would recompute the same
// `[down, enter]`). A gate that is still standing after the cooldown is
// re-read from scratch by `answerPrompt` itself, so an answer that genuinely
// did not land still gets retried — just never concurrently with its own echo.
export interface TrustAnswerGate {
    /** An answerPrompt call is IN FLIGHT right now. */
    answering: boolean;
    /** When the last answer attempt STARTED (ms, same clock as the caller's nowMs). */
    lastAnsweredAt: number;
}

export const freshTrustAnswerGate = (): TrustAnswerGate => ({ answering: false, lastAnsweredAt: 0 });

/** How long after an attempt starts a new one is refused. Long enough for the
 *  CLI to have processed the previous keys and for the screen mirror to have
 *  ingested the redraw (measured: single-digit ms in the live capture, plus the
 *  answer write itself); short enough that a genuinely-unanswered gate is
 *  retried well within one boot deadline. */
export const TRUST_ANSWER_COOLDOWN_MS = 600;

/** May a NEW trust answer start? False while one is in flight (the duplication
 *  that wraps the cursor) and for the cooldown after the last attempt (the
 *  stale-frame re-arm). */
export const trustAnswerGateOpen = (gate: TrustAnswerGate, now: number): boolean =>
    !gate.answering && now - gate.lastAnsweredAt >= TRUST_ANSWER_COOLDOWN_MS;

