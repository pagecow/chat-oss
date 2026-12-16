// Guards a streaming answer against runaway prose repetition — a cloud-model
// failure mode where the model emits the same sentence ("I understand… let me
// check…") dozens of times without ever calling a tool or finishing.
//
// Kept dependency-light so the detector is directly testable with `npx tsx`.

import type { ChatChunk } from './ollama';

// Which detector tripped, so the engine can pick the corrective nudge. The
// phrase-loop failure is "stop narrating, call a tool"; the restatement failure
// is "answer the new question, don't re-print the old answer".
export type RunawayKind = 'phrase' | 'restatement';

export class RunawayOutputError extends Error {
    readonly kind: RunawayKind;
    constructor(kind: RunawayKind = 'phrase') {
        super(kind === 'restatement' ? 'Model re-stated its previous answer.' : 'Model output became repetitious without making progress.');
        this.name = 'RunawayOutputError';
        this.kind = kind;
    }
}

export const RUNAWAY_OUTPUT_NUDGE =
    'Your previous response became repetitious and made no progress. Do not narrate what you are about to do. Call an appropriate tool NOW and continue the task from its result. Your next response must be a tool call, not prose.';

// Used when the model re-stated its own immediately-preceding answer instead of
// responding to the user's latest message. The fix is to answer the NEW message,
// not to call a tool (the turn may be conversational).
export const RUNAWAY_RESTATEMENT_NUDGE =
    'Your previous response re-stated your earlier answer instead of answering the user\'s latest message. Do not repeat or rephrase your prior answer. Re-read the user\'s most recent message and reply ONLY to what it actually asks — if it asks nothing new, reply briefly and ask how you can help further. Never re-print a previous answer in full.';

export const RUNAWAY_OUTPUT_NOTICE = 'Stopped repetitive output and retried with a required tool call.';

export const RUNAWAY_OUTPUT_GIVEUP =
    '_The cloud model repeated itself instead of acting, even after a corrective retry. Try again or choose a different model._';

export const PROMISED_ACTION_NUDGE =
    'You said you were about to inspect or change the project, but you ended the response without calling a tool. Do not narrate future actions. Call the appropriate tool NOW; your next response must be a tool call.';

// Two detectors share one trip path (RunawayOutputError). They target different
// repetition failure modes:
//
// 1. Phrase-loop repetition (hasRunawayOutputRepetition): the model emits the
//    SAME sentence a handful of times — "I understand… let me check…" x6 — and
//    never calls a tool. Caught by counting repeated 7-word phrases (>=4 each).
//
// 2. Context-salience repetition (hasPriorAnswerRepetition): the model
//    regurgitates its OWN immediately-preceding answer verbatim/near-verbatim —
//    e.g. re-prints an entire structured report (tables and all) it just gave,
//    because that prior answer is the most salient thing in context and a weak
//    user follow-up didn't redirect it. Two copies of a long answer only give
//    each 7-gram a count of ~2, so the phrase-loop detector never trips. This
//    detector compares the streaming content against the prior assistant message
//    via token-shingle Jaccard overlap and trips when the new text is mostly a
//    re-statement of the old one.
//
// Both throw RunawayOutputError, which the engine catches and retries once with
// a nudge to stop narrating/restating and answer (or call a tool) instead.

// Four repeats of the same seven-word phrase is far outside normal prose, while
// staying conservative around ordinary emphasis, headings, and short refrains.
const MIN_WORDS = 48;
const NGRAM_WORDS = 7;
const MAX_NGRAM_REPEATS = 4;

const wordsOf = (text: string): string[] =>
    text
        .toLocaleLowerCase()
        .match(/[\p{L}\p{N}_'-]+/gu) ?? [];

export const hasRunawayOutputRepetition = (text: string): boolean => {
    const words = wordsOf(text);
    if (words.length < MIN_WORDS) return false;

    const counts = new Map<string, number>();
    for (let i = 0; i <= words.length - NGRAM_WORDS; i += 1) {
        const phrase = words.slice(i, i + NGRAM_WORDS).join(' ');
        const count = (counts.get(phrase) ?? 0) + 1;
        if (count >= MAX_NGRAM_REPEATS) return true;
        counts.set(phrase, count);
    }
    return false;
};

// --- Context-salience repetition (re-stating a previous answer) -------------
//
// Shingle size 4 words: small enough to catch near-verbatim regurgitation even
// when the model tweaks a word or two per sentence, large enough to stay above
// generic connector-phrase collisions ("I will now look at the…"). We compare
// the SET of shingles (Jaccard), so a clean re-print of the prior answer scores
// ~1.0 regardless of sentence order.
const SHINGLE_WORDS = 4;
// Trip when >= 60% of the new content's shingles already appeared in the prior
// answer. A genuine follow-up that quotes a couple of prior lines ("…as I said
// about the stubs…") stays well under this because most of its shingles are new.
const PRIOR_REPEAT_OVERLAP = 0.6;
// Only judge substantial replies: a short "Right, as I mentioned…" is a normal
// callback, not a regurgitation. Require at least this many shingles in the new
// text before overlap can trip, so short acknowledgements never get cut off.
const PRIOR_REPEAT_MIN_SHINGLES = 60;

const shinglesOf = (words: string[], n: number): Set<string> => {
    const set = new Set<string>();
    for (let i = 0; i <= words.length - n; i += 1) set.add(words.slice(i, i + n).join(' '));
    return set;
};

// Returns true when `text` is mostly a re-statement of `prior` (the immediately
// preceding assistant message). `prior` may be empty/undefined (first turn, or
// no prior assistant message) — in that case there is nothing to re-state, so
// the detector never trips.
export const hasPriorAnswerRepetition = (text: string, prior?: string): boolean => {
    if (!prior || prior.trim().length === 0) return false;
    const newWords = wordsOf(text);
    if (newWords.length < SHINGLE_WORDS) return false;
    const newShingles = shinglesOf(newWords, SHINGLE_WORDS);
    if (newShingles.size < PRIOR_REPEAT_MIN_SHINGLES) return false;
    const priorShingles = shinglesOf(wordsOf(prior), SHINGLE_WORDS);
    if (priorShingles.size === 0) return false;
    let shared = 0;
    for (const s of newShingles) if (priorShingles.has(s)) shared += 1;
    const overlap = shared / newShingles.size;
    return overlap >= PRIOR_REPEAT_OVERLAP;
};

// Detect a reply that promises to use tools but ends without one. This is not a
// generic "action request" classifier; it only recognizes explicit future-tense
// narration from the assistant, avoiding false positives on ordinary answers.
const PROMISED_TOOL_ACTION_RE =
    /\b(?:let me|i(?:'ll| will| need to| am going to)|first,?\s+(?:let me|i(?:'ll| will| need to))|next,?\s+(?:let me|i(?:'ll| will)))\s+(?:actually\s+)?(?:assess|check|confirm|do|edit|examine|finish|fix|implement|inspect|investigate|look|open|read|review|run|search|start|update|verify|write)\b/i;

export const promisesToolAction = (text: string): boolean => PROMISED_TOOL_ACTION_RE.test(text);

// ── Degenerate final-reply guard (the "Verified." bug) ─────────────────────────
//
// After a dedup restart, an aborted re-stream, or a self-verification pass, some
// models end the turn with a bare confirmation token — just "Verified." — instead
// of a real answer. Because the engine reset its accumulator to the round start
// before the corrective re-stream, the REAL answer is gone from the transcript
// and the stub becomes the entire final assistant message; the user then has to
// tell the agent "you didn't say anything." The old verify prompts even INVITED
// this: they told the model it could end with the word "Verified." — a stub the
// turn loop had no notion was special (any non-empty string counted as a complete
// final answer). Both engines use this detector to refuse that stub.
//
// What counts as a stub: the explicit verification confirmations above, pure
// punctuation, or a SINGLE word. A reply of two or more words ("Tests pass.",
// "Added the card.") carries verb+subject structure and is treated as a real
// answer; only a lone token can be the degenerate confirmation the verify pass
// invited. Bare acknowledgements ("ok", "yes", "no", "done", "confirmed") — which
// a user might genuinely receive to a yes/no question — are NOT stubs in
// general, but ARE stubs after a self-verification pass (its prompt forbids
// them), so both detectors take a `verifyPass` flag.

const STUB_ACKNOWLEDGEMENTS = new Set([
    'ok',
    'okay',
    'ok.',
    'k',
    'yes',
    'yes.',
    'no',
    'no.',
    'yep',
    'nope',
    'done',
    'done.',
    'all done',
    'all done.',
    'confirmed',
    'confirmed.',
    'correct',
    'correct.',
    'all correct',
    'all correct.',
    'sure',
    'sure.',
    'agreed',
    'agreed.',
    'thanks',
    'thanks.',
    'thank you',
    'thank you.',
    'understood',
    'understood.',
    'noted',
    'noted.',
    'gotcha',
    'will do',
    'will do.',
    'anytime',
    'anytime.',
    'welcome',
    'welcome.',
]);

// The verification-pass stub word and its variants. "Verified" alone never makes
// a real answer; a genuinely contentful reply that USES the word ("I verified the
// fix works and the tests pass") has far more than one word and never matches.
const VERIFY_STUB_PHRASES = [
    /^\s*verified[.\s!]*$/i,
    /^\s*all verified[.\s!]*$/i,
    /^\s*verification complete[.\s!]*$/i,
    /^\s*verification confirmed[.\s!]*$/i,
    /^\s*verification successful[.\s!]*$/i,
    /^\s*verified\s*[—–-]\s*no issues found[.\s!]*$/i,
];

// Strip the engine's display-only "⚙ …" lines and surrounding whitespace before
// judging a reply. Exported for the engines (the wake-turn quiet-ack alias
// checks that a turn accumulated no REAL content).
export const stubCleanContent = (content: string): string =>
    content
        .split('\n')
        .filter((line) => !line.trimStart().startsWith('⚙'))
        .join('\n')
        .trim();

const stubNormalizedWord = (clean: string): string =>
    clean.toLowerCase().replace(/[.!?]+$/, '');

// Is this a bare acknowledgement word ("ok", "done", "yes", …)? These are
// legitimate terse answers to a yes/no question in general — but after a
// self-verification pass that explicitly told the model to re-word its summary
// and never end with a bare confirmation, ANY of them is the degenerate stub
// the verify prompt forbade (the reported "it just said Verified" bug extended
// to the other confirmation words the old prompts invited).
const isBareAcknowledgement = (clean: string): boolean =>
    STUB_ACKNOWLEDGEMENTS.has(stubNormalizedWord(clean));

/**
 * The RETRY decision: should a no-tool round be re-streamed with a corrective
 * nudge instead of accepted as the final answer?
 *
 * `verifyPass` should be true when a self-verification pass ran earlier in the
 * turn (its prompt forbids bare confirmations, so a bare acknowledgement after
 * it is a stub too, not a legitimate terse answer).
 */
export const isDegenerateStubReply = (content: string, verifyPass = false): boolean => {
    const clean = stubCleanContent(content);
    if (clean.length === 0) return true;
    if (VERIFY_STUB_PHRASES.some((re) => re.test(clean))) return true;
    // Pure punctuation ("...", "." after an interrupted re-stream) is degenerate.
    const words = clean.match(/[\p{L}\p{N}]+/gu) ?? [];
    if (words.length === 0) return true;
    // A bare acknowledgement is a stub only when a verify pass forbade it (its
    // prompt said "never end with a bare confirmation word") — checked before
    // the word count so "all done." counts too.
    if (verifyPass && isBareAcknowledgement(clean)) return true;
    // More than one word carries structure — a real (if terse) answer.
    if (words.length > 1) return false;
    // Exactly one word: a real answer needs more than a single token, except a
    // bare yes/no/ok acknowledgement.
    return !isBareAcknowledgement(clean);
};

/**
 * The DROP decision, stricter than the retry decision: when the model keeps
 * answering with a single word, the engines keep a real terse answer (a factual
 * "Paris." is an answer) but always drop a verification confirmation — that is
 * never an answer to anything the user asked. After a verify pass, every bare
 * acknowledgement is a confirmation the prompt forbade and is dropped too.
 */
export const isVerifyStubReply = (content: string, verifyPass = false): boolean => {
    const clean = stubCleanContent(content);
    if (clean.length === 0) return true;
    if (VERIFY_STUB_PHRASES.some((re) => re.test(clean))) return true;
    const words = clean.match(/[\p{L}\p{N}]+/gu) ?? [];
    if (words.length === 0) return true;
    // After a verify pass, ANY bare acknowledgement ("done.", "all done.",
    // "correct.") is the confirmation the prompt forbade — drop it like
    // "Verified." itself. Outside that context the words are legitimate terse
    // answers and the factual single word falls through to the caller.
    return verifyPass && isBareAcknowledgement(clean);
};

// Used by the engines to cut a stub that couldn't be matched verbatim out of the
// accumulated transcript: everything from the last line that is only a
// "verified" confirmation onward.
export const VERIFIED_STUB_TRAIL = /\n+\s*verified[.\s!]*$/i;

/**
 * Cut a degenerate stub reply out of the end of the accumulated transcript.
 *
 * The engine streams `stubContent` into `acc` in chunks, so the stub may sit at
 * the very end (the common case) or be followed by whitespace/display lines. Any
 * form of the stub at the tail is cut; everything BEFORE it survives. This must
 * handle every stub shape the detectors accept ("Verified.", "done.", "…"), not
 * just the literal "verified" line the VERIFIED_STUB_TRAIL fallback covers.
 */
export const cutTrailingStub = (acc: string, stubContent: string): string => {
    const tail = stubCleanContent(stubContent).toLowerCase();
    if (!tail) return acc.replace(/\s+$/, '');
    if (acc.endsWith(stubContent)) {
        return acc.slice(0, acc.length - stubContent.length).replace(/\s+$/, '');
    }
    // The stub may have been streamed with different internal whitespace than the
    // round accumulator's copy. Cut from the LAST line that matches the stub's
    // cleaned text, walking up so a genuine answer line never gets mistaken.
    const lines = acc.split('\n');
    for (let i = lines.length - 1; i >= 0; i -= 1) {
        if (stubCleanContent(lines[i]).toLowerCase() === tail) {
            return lines.slice(0, i).join('\n').replace(/\s+$/, '');
        }
    }
    // Last resort: a trailing bare "verified" confirmation line.
    return acc.replace(VERIFIED_STUB_TRAIL, '').replace(/\s+$/, '');
};

// The corrective nudge sent when a round ends in a stub after work was done.
export const STUB_REPLY_NUDGE =
    'Your previous response contained no real answer — just a bare confirmation token. ' +
    'Give the user the actual result of the work you did this turn (what you read, what you changed, and what the outcome was). ' +
    'If you have not finished the task, call a tool NOW. Never end your response with only a confirmation word like "Verified".';

// The user-facing notice painted when the stub can be cut out of the transcript.
export const STUB_REPLY_NOTICE =
    '_The model\'s final reply was only a bare "Verified." confirmation with no answer — it has been dropped._';

// The user-facing notice appended when a stub was cut but the turn's real tool
// record stays on screen: it ends the transcript with an explanation instead of
// a bare tool trail. (When nothing at all remains, engines use STUB_REPLY_NOTICE.)
export const STUB_REPLY_TRIMMED_NOTICE =
    '_The model\'s final reply was only a bare "Verified." confirmation with no answer — it has been dropped, and the work above stands as the result._';

// Action-like user requests in Code Agent/Auto mode should begin with a real
// tool call on OpenRouter. Pure conversational turns ("thanks", general Q&A)
// remain free to answer directly.
const USER_ACTION_REQUEST_RE =
    /\b(?:add|build|change|check|commit|continue|create|debug|delete|deploy|edit|finish|fix|implement|inspect|install|investigate|merge|modify|move|open|pull|push|read|rebuild|refactor|remove|rename|replace|resume|review|run|search|test|update|verify|write)\b/i;

export const requestsToolAction = (text: string): boolean => USER_ACTION_REQUEST_RE.test(text);

// Wrap a stream with a repetition watchdog. It owns an internal AbortController
// so tripping cancels the provider request but leaves the user's controller alive
// for the engine's corrective retry.
//
// `priorAssistant` is the immediately-preceding assistant message's text (if any)
// and feeds the context-salience detector (hasPriorAnswerRepetition): a model that
// regurgitates its own previous answer trips the same retry path as a phrase loop.
// Omit it for the first turn, or when the engine knows there was no prior answer.
export async function* guardRunawayOutput(
    makeStream: (signal: AbortSignal) => AsyncGenerator<ChatChunk>,
    userSignal: AbortSignal,
    priorAssistant?: string,
): AsyncGenerator<ChatChunk> {
    const internal = new AbortController();
    const relayAbort = () => internal.abort();
    if (userSignal.aborted) internal.abort();
    else userSignal.addEventListener('abort', relayAbort, { once: true });

    let content = '';
    let sawToolCall = false;
    try {
        for await (const chunk of makeStream(internal.signal)) {
            if (chunk.toolCalls?.length) sawToolCall = true;
            if (chunk.content) {
                content += chunk.content;
                if (!sawToolCall) {
                    if (hasRunawayOutputRepetition(content)) {
                        internal.abort();
                        throw new RunawayOutputError('phrase');
                    }
                    if (hasPriorAnswerRepetition(content, priorAssistant)) {
                        internal.abort();
                        throw new RunawayOutputError('restatement');
                    }
                }
            }
            yield chunk;
        }
    } finally {
        userSignal.removeEventListener('abort', relayAbort);
    }
}
