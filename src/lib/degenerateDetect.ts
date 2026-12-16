// Degenerate-output detection for the streaming chat layer.
//
// A model can get stuck in a repeated-token loop — emitting the same short
// substring ("thr", "the the the", a single character…) over and over, hundreds
// of times — without ever making a tool call, so the Code engine's
// stuck-tool-call detector can't see it. The stream then runs until the
// token/usage limit, burning the user's Ollama/cloud quota for nothing. This
// module detects that signature in the TAIL of the accumulated content and
// aborts the stream.
//
// Kept dependency-free (only a TYPE-only import of ChatChunk, erased at compile
// time) so it can be unit-tested in isolation and imported by lib/ollama.ts
// without pulling the cloud / custom-chat / Ollama-cloud modules into the test
// graph — the same "type-only import → no runtime cycle" pattern cloud.ts uses.
import type { ChatChunk } from './ollama';

// Thrown by withDegenerateDetection when the accumulated content trips EITHER
// degenerate-output heuristic — a short substring repeated many times in a row,
// OR incoherent multilingual gibberish (many Unicode scripts switching rapidly).
// Distinct from StreamInterruptedError on purpose: the stream did NOT drop and
// Ollama is NOT down — we DELIBERATELY aborted it — so callers must NOT retry
// (the same model would degenerate again and burn more quota) and must NOT
// advise starting `ollama serve`. The message is user-facing verbatim.
export class StreamDegeneratedError extends Error {
    constructor(
        message: string,
        // For the repetition heuristic: the repeated unit (1–10 chars), e.g.
        // "thr". For the incoherent heuristic: the literal label "incoherent",
        // so callers/tests can tell which heuristic fired.
        public readonly pattern: string,
        // For the repetition heuristic: how many times the unit recurred
        // consecutively at the tail (≥15). For the incoherent heuristic: how
        // many script switches were counted in the tail window.
        public readonly count: number,
    ) {
        super(message);
        this.name = 'StreamDegeneratedError';
    }
}

// ── What a repeated run is MADE OF decides whether it means anything ─────────
//
// 🔴 This detector is shared by two very different streams: the model's own
// content (lib/ollama.ts) and RAW PTY OUTPUT (lib/terminalApi.ts's
// createDegenerateAccumulator). And the app-developer docs tell an app to KILL
// the session when it fires — so a false positive doesn't just abort a stream,
// it kills a user's live coding-CLI session mid-task. Ordinary TUI output is
// FULL of short substrings repeated far more than 15 times in a row:
//   • box-drawing borders and rules — `┌──────────────────────┐`, `├────┤`
//   • progress bars — `[####      ] 40%`, `████████░░░░░░`
//   • spinners — a braille cycle `⠋⠙⠹⠸⠼⠴…` repainting every ~100ms
//   • redraw frames — the same `\r\x1b[K…` sequence emitted every tick
//   • runs of blank lines while a pane scrolls
// None of those is a model stuck in a token loop; every one of them used to trip
// the 15-repeat rule. So the unit is CLASSIFIED before its count is judged:
//
//   'chrome'   — contains a decorative glyph (box-drawing, block elements,
//                braille, geometric shapes, arrows, dingbats, Powerline/Nerd
//                Font private-use glyphs) or an ANSI/control byte (ESC, CR, …).
//                This is terminal furniture, never evidence about a model.
//                NEVER fires, at any count.
//   'filler'   — no letters at all: whitespace, digits, ASCII punctuation
//                (`----`, `....`, `====`, `>>>>`, blank lines). Legitimate at
//                small counts (separators, indentation, a scrolling pane), so it
//                needs FILLER_MIN_REPEATS rather than 15.
//   'semantic' — contains a letter ("thr thr thr…", "the the the…"). This is the
//                actual degenerate-token signature; unchanged 15-repeat rule.
//
// Erring toward silence is deliberate: a missed loop costs some quota and is
// still caught by the usage cap, the incoherent heuristic, and the Code engine's
// stuck-loop detector — a false positive kills work in progress.

/** Decorative code points: terminal chrome, never a token-loop signature.
 *  U+2190–21FF arrows · U+2200–22FF math operators · U+2500–257F box drawing ·
 *  U+2580–259F block elements (progress bars) · U+25A0–25FF geometric shapes ·
 *  U+2600–27BF misc symbols + dingbats · U+2800–28FF braille (spinners) ·
 *  U+2B00–2BFF misc symbols/arrows · U+E000–F8FF private use (Powerline / Nerd
 *  Font glyphs, which real shell prompts are full of). */
const DECORATIVE_RE =
    /[\u2190-\u21FF\u2200-\u22FF\u2500-\u257F\u2580-\u259F\u25A0-\u25FF\u2600-\u27BF\u2800-\u28FF\u2B00-\u2BFF\uE000-\uF8FF]/u;
/** C0 controls and DEL, EXCEPT tab (09) and newline (0A) — so ESC (1B, every
 *  ANSI sequence) and CR (0D, every in-place repaint) mark a unit as chrome.
 *  Written with \u escapes on purpose: literal control bytes in a source file
 *  are invisible in every editor and do not survive a copy/paste. */
// eslint-disable-next-line no-control-regex
const CONTROL_RE = /[\u0000-\u0008\u000B-\u001F\u007F]/;
/** Any Unicode letter — the thing that makes a repeated run meaningful. */
const LETTER_RE = /\p{L}/u;

/** How the repeated unit is classified — see the block comment above. */
export type RepeatUnitKind = 'chrome' | 'filler' | 'semantic';

/** Classify a repeated unit. Pure + exported so the thresholds below are
 *  testable directly against real TUI samples. */
export function classifyRepeatUnit(unit: string): RepeatUnitKind {
    if (DECORATIVE_RE.test(unit) || CONTROL_RE.test(unit)) return 'chrome';
    if (!LETTER_RE.test(unit)) return 'filler';
    return 'semantic';
}

/** Repeats a letter-bearing unit needs before the tail counts as degenerate. */
const SEMANTIC_MIN_REPEATS = 15;
/** How many CHARACTERS a letterless (whitespace / digit / ASCII-punctuation) run
 *  must cover before the tail counts as degenerate. Deliberately far past the
 *  15-repeat rule: `------------`, `............`, `[####    ]` and a blank-line
 *  run while a pane scrolls are all normal at small sizes. At 200 characters the
 *  run has to fill most of the 500-char tail with nothing else, which is a real
 *  loop.
 *  🔴 Measured in characters, not repeats, because the greedy capture picks the
 *  LONGEST unit ≤10: a 300-newline run surfaces as a 10-newline unit repeated 30
 *  times, so a repeat-count threshold would silently let it through. */
const FILLER_MIN_CHARS = 200;
/** How much of the tail the repetition regex examines. Bounded so the check is
 *  O(1) per call no matter how long the stream has run. */
const REPETITION_WINDOW = 500;

// Inspect the TAIL of the accumulated content for a repeated-token pattern.
// Returns the repeated unit and how many times it recurs, or null when the tail
// looks normal. A "degenerate" tail is a short substring (1–10 chars) repeated
// enough times consecutively at the very end — the signature of a model stuck in
// a token loop. Only the last REPETITION_WINDOW characters are examined so this
// stays cheap to run on every check; a full-string scan every chunk would slow
// streaming.
//
// `[\s\S]` (not `.`) is used so a repeating unit that includes a newline — e.g.
// a model spamming blank lines ("\n\n\n…") — is still considered. `.` would skip
// newline-bearing units and miss that degenerate mode.
export function detectDegenerateOutput(content: string): { pattern: string; count: number } | null {
    // Need at least 15 chars for the smallest possible match (a 1-char unit ×15).
    if (content.length < SEMANTIC_MIN_REPEATS) return null;
    const tail = content.slice(-REPETITION_WINDOW);
    // Greedy 1–10 char capture, then that EXACT unit 14+ more times (15+ total),
    // anchored at the end of the tail. Backtracking finds the longest repeating
    // unit ≤10 chars, so "thr thr thr…" surfaces as " thr" and "thrthr…" as "thr".
    const match = /([\s\S]{1,10})\1{14,}$/.exec(tail);
    if (!match) return null;
    const pattern = match[1];
    const count = Math.round(match[0].length / pattern.length);
    // 🔴 Classify BEFORE believing the count — see the block comment above.
    const kind = classifyRepeatUnit(pattern);
    if (kind === 'chrome') return null; // terminal furniture, at any count
    if (kind === 'filler' && match[0].length < FILLER_MIN_CHARS) return null;
    return { pattern, count };
}

// ── Incoherent-multilingual-gibberish heuristic ─────────────────────────────
//
// The repetition heuristic above catches a model stuck on ONE token ("thr thr
// thr…"). A DIFFERENT degenerate mode — observed when an Ollama model is
// overloaded (a 503 "temporarily overloaded" that nevertheless starts
// streaming) — is INCOHERENT MULTILINGUAL GIBBERISH: a character salad mixing
// many Unicode scripts (German/Latin, Russian/Cyrillic, Arabic, Japanese
// hiragana/kanji, …) plus stray symbols, switching scripts every few
// characters. There is no single repeating fragment, so the repetition regex
// never matches. This heuristic catches that signature.
//
// Signal: in the last INCOHERENT_WINDOW characters we count (a) the distinct
// Unicode letter-scripts present and (b) how many times the running script
// CHANGES between non-common characters. Real content — even genuinely
// multilingual prose, or code with unicode strings — uses 1–3 scripts and
// switches only at word/sentence boundaries (a handful of times). The gibberish
// pattern is unmistakable: 4+ distinct scripts AND dozens of script switches in
// a short span, which never occurs in legitimate output. Requiring BOTH high
// diversity AND high switch-frequency is what keeps a polyglot translation file
// (many scripts, but each in its own block → few switches) from false-positive.

// Classify one code point into a letter-script group, "common" (whitespace,
// digits, punctuation — skipped when counting switches), or "Symbol" (misc/
// math symbols, counted as their own group so symbol-salad registers diversity).
// Uses Unicode property escapes (\p{Script=…}, \p{General_Category=…}) with the
// `u` flag — supported in Node ≥10 and every modern WKWebView/Chromium that
// ChatOSS runs in. `for…of` over a string iterates by CODE POINT, so a surrogate
// pair (emoji, rare CJK) is one element and \p{Script=…} matches the full point.
const SCRIPT_GROUPS: ReadonlyArray<readonly [string, RegExp]> = [
    ['Latin', /\p{Script=Latin}/u],
    ['Cyrillic', /\p{Script=Cyrillic}/u],
    ['Greek', /\p{Script=Greek}/u],
    ['Arabic', /\p{Script=Arabic}/u],
    ['Hebrew', /\p{Script=Hebrew}/u],
    ['Devanagari', /\p{Script=Devanagari}/u],
    ['Bengali', /\p{Script=Bengali}/u],
    ['Thai', /\p{Script=Thai}/u],
    ['Hangul', /\p{Script=Hangul}/u],
    ['Han', /\p{Script=Han}/u],
    ['Hiragana', /\p{Script=Hiragana}/u],
    ['Katakana', /\p{Script=Katakana}/u],
    ['Armenian', /\p{Script=Armenian}/u],
    ['Georgian', /\p{Script=Georgian}/u],
];
const SYMBOL_RE = /\p{General_Category=So}|\p{General_Category=Sm}/u;
const NUMBER_PUNCT_RE = /\p{General_Category=N}|\p{General_Category=P}/u;

function scriptOf(ch: string): string {
    // Whitespace and control chars are "common" — never a script, and skipped
    // when counting switches so Latin→space→Cyrillic counts as ONE switch.
    if (/\s/.test(ch) || ch.charCodeAt(0) < 0x20) return 'common';
    // 🔴 Terminal chrome is "common" too, for the same reason it can never make a
    // repeated run degenerate (see classifyRepeatUnit): box-drawing, block
    // elements, braille spinners and dingbats are STRUCTURE, not script
    // evidence. Counting them as their own 'Symbol' group made every dense TUI
    // table (`│ name │ 42 │ ✓ │`) rack up a script switch per cell — 25+ switches
    // in 400 characters is trivial for a table — so a table whose CONTENT
    // happened to mix three real scripts was one glyph away from being reported
    // as gibberish and killing the session. Checked BEFORE the script groups
    // because some of these ranges overlap \p{Script=Common} symbol categories.
    if (DECORATIVE_RE.test(ch)) return 'common';
    for (const [name, re] of SCRIPT_GROUPS) {
        if (re.test(ch)) return name;
    }
    if (SYMBOL_RE.test(ch)) return 'Symbol';
    // Digits and punctuation that aren't symbols → common (don't count as a
    // script and don't break a switch run).
    if (NUMBER_PUNCT_RE.test(ch)) return 'common';
    return 'other';
}

// Size of the tail window examined for script-salad. Same order as the
// repetition check's 500-char tail; kept a touch smaller so a short burst of
// gibberish is caught as soon as it fills the window.
const INCOHERENT_WINDOW = 400;
// Fire when the window holds at least this many DISTINCT letter-scripts …
const MIN_SCRIPTS = 4;
// … AND at least this many script switches. The switch floor is the key
// discriminator: a polyglot document can hold 4+ scripts but switches only at
// sentence boundaries (a few times), while character salad switches on most
// character boundaries (dozens of times in 400 chars).
const MIN_SWITCHES = 25;

// Inspect the TAIL of the accumulated content for incoherent multilingual
// gibberish. Returns the distinct-script count and the script-switch count when
// the tail looks like character salad, or null when it looks like real text.
// Only the last INCOHERENT_WINDOW characters are examined so this stays cheap to
// run on every check (alongside the repetition regex).
export function detectIncoherentOutput(content: string): { scripts: number; switches: number } | null {
    // Need a reasonable amount of text before script diversity is meaningful — a
    // 10-char string can trivially hold 4 scripts without being salad.
    if (content.length < 20) return null;
    const tail = content.slice(-INCOHERENT_WINDOW);
    const scripts = new Set<string>();
    let switches = 0;
    let prev = 'common';
    for (const ch of tail) {
        const g = scriptOf(ch);
        if (g === 'common') continue; // whitespace/digits/punct don't count
        scripts.add(g);
        if (prev !== 'common' && g !== prev) switches += 1;
        prev = g;
    }
    if (scripts.size >= MIN_SCRIPTS && switches >= MIN_SWITCHES) {
        return { scripts: scripts.size, switches };
    }
    return null;
}

// ── 503 / model-overloaded detection (companion to the streaming layer) ──────
//
// When an Ollama model is overloaded the daemon answers with HTTP 503 and a body
// like {"error":"model X is temporarily overloaded, please retry shortly"} —
// sometimes as a pre-stream error status, sometimes as a mid-stream
// {"error":…} event. This pure helper recognizes that signature in an error
// string (case-insensitive) so the streaming layer (lib/ollama.ts) can turn it
// into a HARD failure (ModelOverloadedError) instead of retrying (which hits the
// same 503) or letting the overloaded model stream incoherent tokens. Kept here,
// dependency-free, so it unit-tests in isolation alongside the degenerate
// detector without pulling the cloud / custom-chat module graph.
const OVERLOADED_PATTERNS: readonly RegExp[] = [
    /\b503\b/,
    /\boverloaded\b/i,
    /service unavailable/i,
    /server is at capacity/i,
    /all ports are busy/i,
    /no available model instances/i,
];

// True when an error string is a model-overloaded / 503 signature. Recognizes
// the real Ollama 503 body ("…temporarily overloaded, please retry shortly"),
// the HTTP status literal, and the 503 reason phrase. Deliberately narrow so a
// non-overload failure (context length, bad key, model not found) does NOT trip
// it and get the wrong "stopped to preserve quota" treatment.
export function isModelOverloadedMessage(text: string): boolean {
    if (!text) return false;
    return OVERLOADED_PATTERNS.some((re) => re.test(text));
}

// How often (in content-bearing chunks) the tail is checked. Checking every
// chunk would be fine performance-wise (the regex runs on ≤500 chars), but every
// 20th content chunk is frequent enough to catch a degenerate loop well before
// the usage limit while keeping the happy path untouched.
const CHECK_EVERY_CHUNKS = 20;

// ── Bounded rolling tail (the per-chunk path must stay O(1)) ─────────────────
//
// 🔴 Both detectors look at a TAIL — 500 chars for the repetition regex, 400 for
// the script-salad window — but their callers used to hand them the ENTIRE
// stream so far. `accumulated += chunk.content` on every content chunk retained
// the full assistant reply (hundreds of KB on a long coding turn) purely to slice
// the last 500 characters off it, and `lib/terminalApi.ts`'s PTY accumulator does
// `buffer += chunk` before trimming, so a burst chunk is copied twice. Per
// AGENTS.md, a per-chunk path must be O(1) in history — so hold a fixed-size tail
// and never let it grow.
/** Enough for both windows (500 repetition / 400 incoherent) with headroom, so a
 *  bounded tail is indistinguishable from the full stream to either detector. */
export const DEGENERATE_TAIL_WINDOW = 1024;

/**
 * Append `chunk` to a rolling tail, keeping at most `max` characters.
 *
 * 🔴 O(max + chunk.length) per call — never O(stream). Use this anywhere PTY or
 * model output is accumulated for `detectDegenerateOutput` /
 * `detectIncoherentOutput`; both only ever read the tail, so a bounded buffer
 * changes no verdict. A giant single chunk is sliced without first concatenating
 * it onto the existing buffer.
 */
export function appendDegenerateTail(
    buffer: string,
    chunk: string,
    max: number = DEGENERATE_TAIL_WINDOW,
): string {
    if (!chunk) return buffer;
    if (chunk.length >= max) return chunk.slice(-max);
    if (buffer.length + chunk.length <= max) return buffer + chunk;
    // Drop the front first so the concatenation itself stays bounded by `max`.
    return buffer.slice(buffer.length + chunk.length - max) + chunk;
}

// Wraps any ChatChunk stream (local Ollama, the cloud proxy, a user's own API
// key, Ollama Cloud) so repeated-token degeneration aborts the stream instead of
// running to the usage limit. Accumulates only the content text (tool calls and
// reasoning are not "output" for this purpose), and checks the tail every
// CHECK_EVERY_CHUNKS content chunks. Yields every chunk through unchanged, so
// callers see the exact same stream they would without the wrapper — the only
// observable difference is the StreamDegeneratedError abort.
//
// When it throws, the `for await` closes the wrapped generator (calling its
// `.return()`), so any reader locks / stream cleanup in the underlying parser
// (e.g. streamNdjson's `finally { reader.releaseLock() }`) still run.
export async function* withDegenerateDetection(
    gen: AsyncGenerator<ChatChunk>,
): AsyncGenerator<ChatChunk> {
    // 🔴 A BOUNDED tail, not the whole reply — see appendDegenerateTail. Both
    // detectors read only the last few hundred characters, so retaining the full
    // stream bought nothing and cost a copy of every token on a long turn.
    let tail = '';
    let contentChunks = 0;
    for await (const chunk of gen) {
        if (chunk.content) {
            tail = appendDegenerateTail(tail, chunk.content);
            contentChunks += 1;
            if (contentChunks % CHECK_EVERY_CHUNKS === 0) {
                // Heuristic 1 — repeated substring ("thr thr thr…").
                const rep = detectDegenerateOutput(tail);
                if (rep) {
                    throw new StreamDegeneratedError(
                        `Degenerate output detected: the model repeated '${rep.pattern}' ${rep.count} times. Aborting to preserve quota.`,
                        rep.pattern,
                        rep.count,
                    );
                }
                // Heuristic 2 — incoherent multilingual gibberish (many
                // Unicode scripts switching rapidly). Runs AFTER the repetition
                // check; if EITHER fires the stream is aborted.
                const incoh = detectIncoherentOutput(tail);
                if (incoh) {
                    throw new StreamDegeneratedError(
                        `Degenerate output detected: incoherent multilingual gibberish (${incoh.scripts} Unicode scripts, ${incoh.switches} script switches in the last ${INCOHERENT_WINDOW} characters). Aborting to preserve quota.`,
                        'incoherent',
                        incoh.switches,
                    );
                }
            }
        }
        yield chunk;
    }
}