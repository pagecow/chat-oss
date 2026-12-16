// Unit tests for the degenerate-output detector (lib/degenerateDetect.ts).
//
// The detector exists to stop a sub-agent that gets stuck streaming repeated
// garbage tokens ("thr thr thr…" hundreds of times) from burning the user's
// Ollama/cloud quota until the usage limit — a failure mode the Code engine's
// stuck-tool-call detector can't see (it's pure output, not tool calls).
//
// Run directly:  npx tsx src/lib/degenerateDetect.test.ts
import assert from 'node:assert/strict';
import {
    detectDegenerateOutput,
    detectIncoherentOutput,
    isModelOverloadedMessage,
    withDegenerateDetection,
    StreamDegeneratedError,
    classifyRepeatUnit,
    appendDegenerateTail,
    DEGENERATE_TAIL_WINDOW,
} from './degenerateDetect';
import type { ChatChunk } from './ollama';

let passed = 0;
const ok = (cond: boolean, label: string): void => {
    assert.ok(cond, label);
    passed += 1;
};
const eq = <T>(actual: T, expected: T, label: string): void => {
    assert.equal(actual, expected, label);
    passed += 1;
};

// ── detectDegenerateOutput ───────────────────────────────────────────────────

// The exact bug signature: "thr" repeated 20× with no separators. Must trigger.
{
    const hit = detectDegenerateOutput('thr'.repeat(20));
    ok(hit !== null, 'thr×20 is detected as degenerate');
    eq(hit!.pattern, 'thr', "thr×20 pattern is 'thr'");
    ok(hit!.count >= 15, `thr×20 count ≥15 (got ${hit!.count})`);
}

// "thr " (with the trailing space, as it would arrive tokenized) repeated 20×.
// The repeating unit surfaces as " thr" (leading space) — still detected.
{
    const hit = detectDegenerateOutput('thr '.repeat(20).trimEnd());
    ok(hit !== null, "'thr '×20 (trimmed tail) is detected");
    ok(hit!.count >= 15, `'thr '×20 count ≥15 (got ${hit!.count})`);
}

// Normal prose never ends with a 1–10 char unit ×15+. Must NOT trigger.
{
    const normal =
        'To stream chat completions, we read newline-delimited JSON from the ' +
        'response body and yield one parsed chunk per line. The model emits ' +
        'tokens as it generates them, and we accumulate the content.';
    eq(detectDegenerateOutput(normal), null, 'normal prose is not degenerate');
}

// A long string built from a >10-char sentence unit repeated many times. The
// repeating unit is too long (45 chars > 10) for the capture, and it has no
// 1–10 char sub-period, so it must NOT trigger.
{
    const long = 'the quick brown fox jumps over the lazy dog. '.repeat(50);
    eq(detectDegenerateOutput(long), null, 'repeated long sentences are not degenerate');
}

// 14 reps is just UNDER the 15 threshold — must NOT trigger.
{
    eq(detectDegenerateOutput('ab'.repeat(14)), null, '14 reps (below threshold) is not degenerate');
}

// 15 reps is the threshold — must trigger.
{
    const hit = detectDegenerateOutput('ab'.repeat(15));
    ok(hit !== null, '15 reps (threshold) is detected');
    eq(hit!.pattern, 'ab', "ab×15 pattern is 'ab'");
    eq(hit!.count, 15, 'ab×15 count is 15');
}

// Only the TAIL matters: a degenerate run after a normal prefix still triggers.
{
    const mixed = 'Here is some normal preamble text. ' + 'thr'.repeat(20);
    const hit = detectDegenerateOutput(mixed);
    ok(hit !== null, 'degenerate tail after a normal prefix is detected');
    eq(hit!.pattern, 'thr', "mixed-tail pattern is 'thr'");
}

// A degenerate run that falls OUTSIDE the last 500 chars is NOT seen — proves
// only the tail is scanned (so a long-ago stutter doesn't false-positive).
{
    const degenerateHead = 'thr'.repeat(200); // 600 chars, well past the 500-char tail
    const normalTail = 'the quick brown fox jumps over the lazy dog. '.repeat(12); // ~540 varied chars
    eq(detectDegenerateOutput(degenerateHead + normalTail), null, 'degenerate head outside the 500-char tail is not flagged');
}

// A run of blank lines is a LETTERLESS ("filler") unit, so it needs
// FILLER_MIN_CHARS of run, not 15 repeats. 🔴 This used to fire at 20 — and the
// detector also runs over raw PTY output, where a scrolling pane emits dozens of
// consecutive newlines and the app-developer docs then tell the app to KILL the
// session.
{
    eq(
        detectDegenerateOutput('Some text\n' + '\n'.repeat(20)),
        null,
        '20 blank lines is ordinary output, not degeneration',
    );
    eq(
        detectDegenerateOutput('Some text\n' + '\n'.repeat(120)),
        null,
        '120 blank lines is still below the filler threshold',
    );
    // Nothing but newlines filling the whole tail IS a loop. 🔴 The greedy
    // capture reports this as a 10-newline unit ×30, not a 1-newline unit ×300 —
    // which is exactly why the filler threshold counts CHARACTERS, not repeats.
    const hit = detectDegenerateOutput('Some text\n' + '\n'.repeat(300));
    ok(hit !== null, 'a tail of nothing but newlines is still detected');
    ok(/^\n+$/.test(hit!.pattern), `newline-loop pattern is all newlines (got ${JSON.stringify(hit!.pattern)})`);
    ok(hit!.count * hit!.pattern.length >= 200, `newline-loop run ≥200 chars (got ${hit!.count * hit!.pattern.length})`);
}

// Short content below the smallest possible match is safe.
{
    eq(detectDegenerateOutput('short'), null, 'tiny content is not degenerate');
}

// ── 🔴 REAL TUI OUTPUT MUST NOT FIRE ────────────────────────────────────────
// This detector also runs over raw PTY output (lib/terminalApi.ts's
// createDegenerateAccumulator feeds every chunk through it), and the
// app-developer docs tell an app to KILL the session when it fires. Every sample
// below is ordinary terminal furniture that used to trip the flat 15-repeat rule
// — i.e. every one of these was a "kill the user's live coding session" bug.
{
    // Box-drawing borders and rules — the repeating glyph runs far past 15, and
    // a border that ends the buffer mid-draw is anchored at the tail.
    eq(detectDegenerateOutput('┌' + '─'.repeat(60)), null, 'a box top border is not degenerate');
    eq(detectDegenerateOutput('┌' + '─'.repeat(60) + '┐'), null, 'a closed box border is not degenerate');
    eq(detectDegenerateOutput('├' + '─'.repeat(78) + '┤'), null, 'a box separator row is not degenerate');
    eq(detectDegenerateOutput('═'.repeat(200)), null, 'a heavy horizontal rule is not degenerate');
    eq(detectDegenerateOutput('│ status │ ' + '·'.repeat(40)), null, 'a table row with dot leaders is not degenerate');

    // Progress bars, ASCII and block-element.
    eq(detectDegenerateOutput('Building [' + '#'.repeat(40) + '    ] 40%'), null, 'an ASCII progress bar is not degenerate');
    eq(detectDegenerateOutput('Building [' + '#'.repeat(40)), null, 'a mid-draw ASCII bar (bar at the tail) is not degenerate');
    eq(detectDegenerateOutput('Fetching ' + '█'.repeat(30) + '░'.repeat(30)), null, 'a block-element progress bar is not degenerate');
    eq(detectDegenerateOutput('Fetching ' + '='.repeat(60) + '>'), null, 'an `====>` bar is not degenerate');

    // A braille spinner cycling for many frames — this is what a coding CLI
    // draws while it thinks, so firing here kills the session mid-task.
    eq(detectDegenerateOutput('⠋⠙⠹⠸'.repeat(30)), null, 'a braille spinner cycle is not degenerate');
    eq(detectDegenerateOutput('⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏'.repeat(20)), null, 'a 10-frame braille spinner is not degenerate');
    eq(detectDegenerateOutput('Thinking ' + '⠋'.repeat(60)), null, 'a stalled spinner glyph is not degenerate');

    // Repeated identical redraw frames: a TUI erasing its line and repainting.
    // These carry CR / ESC, so the unit is chrome whatever its length.
    eq(detectDegenerateOutput('\r\x1b[K'.repeat(40)), null, 'repeated erase-line redraws are not degenerate');
    eq(detectDegenerateOutput('\x1b[H\x1b[2J'.repeat(30)), null, 'repeated clear-screen frames are not degenerate');
    eq(detectDegenerateOutput('\r99% done'.repeat(20)), null, 'an in-place percentage repaint is not degenerate');

    // And the classifier itself, so the thresholds above are readable.
    eq(classifyRepeatUnit('─'), 'chrome', 'box drawing is chrome');
    eq(classifyRepeatUnit('█'), 'chrome', 'block elements are chrome');
    eq(classifyRepeatUnit('⠙'), 'chrome', 'braille spinner frames are chrome');
    eq(classifyRepeatUnit('→'), 'chrome', 'arrows are chrome');
    eq(classifyRepeatUnit('\r\x1b[K'), 'chrome', 'a unit carrying CR/ESC is chrome');
    eq(classifyRepeatUnit('\x1b[2K'), 'chrome', 'a bare ANSI escape sequence is chrome');
    eq(classifyRepeatUnit('\rok'), 'chrome', 'a letter-bearing repaint is still chrome (it carries CR)');
    eq(classifyRepeatUnit('#'), 'filler', 'ASCII bar characters are filler');
    eq(classifyRepeatUnit('\n'), 'filler', 'a newline is filler');
    eq(classifyRepeatUnit('  '), 'filler', 'whitespace is filler');
    eq(classifyRepeatUnit('-=-'), 'filler', 'ASCII punctuation runs are filler');
    eq(classifyRepeatUnit('thr'), 'semantic', 'a letter-bearing unit is semantic');
    eq(classifyRepeatUnit(' the'), 'semantic', 'a word with a separator is semantic');

    // 🔴 …and the real degenerate signature still fires. Suppressing TUI chrome
    // must not have disarmed the detector — that would trade one silent failure
    // for another.
    ok(detectDegenerateOutput('thr'.repeat(20)) !== null, 'a real token loop still fires after the TUI fixes');
    ok(detectDegenerateOutput('the the '.repeat(20)) !== null, "'the the '×20 still fires");
    ok(
        detectDegenerateOutput('┌───┐ done\n' + 'thr'.repeat(20)) !== null,
        'a token loop after TUI chrome still fires (chrome is not in the repeating unit)',
    );
}

// ── appendDegenerateTail: the per-chunk path stays O(1) ─────────────────────
// 🔴 AGENTS.md: a per-chunk path must never be O(history). Both detectors read
// only a few hundred trailing characters, but their callers used to hand them the
// ENTIRE stream so far — retaining hundreds of KB of a long coding turn to slice
// 500 chars off it.
{
    eq(appendDegenerateTail('', 'abc'), 'abc', 'an empty buffer takes the chunk');
    eq(appendDegenerateTail('abc', ''), 'abc', 'an empty chunk is a no-op');
    eq(appendDegenerateTail('abc', 'de', 10), 'abcde', 'under the cap it just concatenates');
    eq(appendDegenerateTail('abcdefghij', 'KL', 10), 'cdefghijKL', 'over the cap it keeps the TAIL');
    eq(appendDegenerateTail('abc', 'XYZWVUTSRQP', 5), 'TSRQP', 'a chunk larger than the cap is sliced alone');
    eq(appendDegenerateTail('abcde', 'fghij', 5), 'fghij', 'a chunk exactly the cap replaces the buffer');

    // Bounded across a long stream, and the verdict is unchanged vs the full
    // string — which is the whole justification for dropping the history.
    let bounded = '';
    let full = '';
    for (let i = 0; i < 5000; i++) {
        bounded = appendDegenerateTail(bounded, 'lorem ipsum dolor ');
        full += 'lorem ipsum dolor ';
    }
    ok(bounded.length <= DEGENERATE_TAIL_WINDOW, `bounded tail stays ≤ the window (got ${bounded.length})`);
    ok(full.length > 80_000, 'the unbounded equivalent really is huge (control)');
    eq(detectDegenerateOutput(bounded), detectDegenerateOutput(full), 'bounded and full agree on normal text');

    let loop = '';
    for (let i = 0; i < 5000; i++) loop = appendDegenerateTail(loop, 'thr');
    ok(loop.length <= DEGENERATE_TAIL_WINDOW, 'a degenerate stream keeps the tail bounded too');
    ok(detectDegenerateOutput(loop) !== null, 'a bounded tail still detects the loop');

    let tui = '';
    for (let i = 0; i < 5000; i++) tui = appendDegenerateTail(tui, '⠋⠙⠹⠸');
    eq(detectDegenerateOutput(tui), null, 'a bounded tail of pure spinner still never fires');
}

// ── detectIncoherentOutput (multilingual-gibberish heuristic) ────────────────

// The real failure mode this is built for: an overloaded model streams a
// character salad mixing many Unicode scripts (German/Latin, Russian/Cyrillic,
// Arabic, Japanese hiragana, …) plus stray symbols, switching scripts every few
// characters. There is no repeating fragment, so the repetition regex above
// never matches — this heuristic must. Built from short fragments that switch
// scripts constantly, well over both the script-diversity and switch-frequency
// floors. (Mirrors the garbage a sub-agent produced today on an Ollama 503.)
{
    const garbage = [
        'Hallo мир, das ist سلام and こんにちは world. ',
        'мир سلام こんにちは Hallo das ist мир سلام ☃★ ',
        'こんにちは мир سلام Hallo das ist мир سلام こんにちは ',
        'Hallo мир das ist سلام and こんにちは world мир سلام ★→ ',
        'мир سلام こんにちは Hallo das ist мир سلام こんにちは ☃ ',
        'Hallo мир das ist سلام and こんにちは world мир سلام こんにちは ',
        'das ist мир سلام こんにちは Hallo мир سلام こんにちは ★→ ',
        'Hallo мир das ist سلام and こんにちは world мир سلام こんにちは ☃★ ',
        'мир سلام こんにちは Hallo das ist мир سلام こんにちは Hallo ',
        'das ist мир سلام こんにちは Hallo мир سلام こんにちは ★→☃ ',
    ].join('');
    const hit = detectIncoherentOutput(garbage);
    ok(hit !== null, 'multilingual character salad is detected as incoherent');
    ok(hit!.scripts >= 4, `salad has ≥4 scripts (got ${hit!.scripts})`);
    ok(hit!.switches >= 25, `salad has ≥25 switches (got ${hit!.switches})`);
}

// Normal English prose — one script, ~zero switches — must NOT trigger.
{
    const prose =
        'To stream chat completions, we read newline-delimited JSON from the ' +
        'response body and yield one parsed chunk per line. The model emits ' +
        'tokens as it generates them, and we accumulate the content into a ' +
        'single assistant message. This is the happy path the detector must ' +
        'never false-positive on, even for long technical answers like this.';
    eq(detectIncoherentOutput(prose), null, 'normal English prose is not incoherent');
}

// Legitimate multilingual prose — many scripts but each in its OWN sentence, so
// script switches happen only at sentence boundaries (a handful of times). This
// is the false-positive trap: 4+ scripts is easy in real content, but the SWITCH
// floor is what keeps it from firing. A polyglot sentence-per-language block
// holds 6 scripts yet switches ~10 times — far under the 25-switch floor.
{
    const multilingual =
        'Here is an English sentence about programming. ' +
        'Вот русское предложение о программировании. ' +
        'これはプログラミングに関する日本語の文です. ' +
        'هذه جملة عربية عن البرمجة. ' +
        'Αυτή είναι μια ελληνική πρόταση για προγραμματισμό.';
    const hit = detectIncoherentOutput(multilingual);
    eq(hit, null, 'multilingual prose (scripts in separate sentences) is not incoherent');
}

// Code with a unicode-string map (4 languages as values) — 4 scripts, but each
// string is its own block so switches are few. Must NOT trigger: this is the
// shape of a real translation/i18n file and must never be flagged as salad.
{
    const code =
        'const greetings = {\n' +
        '  en: "Hello",\n' +
        '  ru: "Привет",\n' +
        '  ar: "مرحبا",\n' +
        '  ja: "こんにちは"\n' +
        '};';
    const hit = detectIncoherentOutput(code);
    eq(hit, null, 'code with unicode string values (4 scripts, few switches) is not incoherent');
}

// A single non-Latin script (pure Russian prose) — 1 script, 0 switches — must
// NOT trigger. Proves non-Latin text alone is not "incoherent".
{
    eq(detectIncoherentOutput(
        'Привет мир. Это предложение на русском языке о программировании. ' +
        'Модель генерирует токены по мере их создания, и мы накапливаем ' +
        'содержимое в одно сообщение ассистента на протяжении всего потока.',
    ), null, 'pure single-script (Russian) prose is not incoherent');
}

// Only the TAIL matters: incoherent garbage after a normal preamble still
// triggers (the window examines the last INCOHERENT_WINDOW chars).
{
    const preamble = 'Here is a normal preamble about streaming chat completions. '.repeat(6);
    const garbage = 'мир سلام こんにちは Hallo das ist мир سلام こんにちは ☃★ '.repeat(6);
    const hit = detectIncoherentOutput(preamble + garbage);
    ok(hit !== null, 'incoherent tail after a normal preamble is detected');
    ok(hit!.scripts >= 4, `tail-mix has ≥4 scripts (got ${hit!.scripts})`);
}

// A short string is never flagged — script diversity is meaningless on a few
// chars (a 10-char string can trivially hold 4 scripts without being salad).
{
    eq(detectIncoherentOutput('мирسلامHelloこんにちは'), null, 'short multilingual fragment is not incoherent');
}

// ── isModelOverloadedMessage (503 / overloaded signature) ───────────────────

// The real Ollama 503 body (hit for real during development, per AGENTS.md) and
// the HTTP status literal / reason phrase must all be recognized.
{
    ok(isModelOverloadedMessage('model glm-5.2 is temporarily overloaded, please retry shortly'), 'real Ollama 503 body is overloaded');
    ok(isModelOverloadedMessage('503'), 'bare 503 status is overloaded');
    ok(isModelOverloadedMessage('HTTP 503 Service Unavailable'), '503 reason phrase is overloaded');
    ok(isModelOverloadedMessage('server is at capacity, try again later'), 'capacity message is overloaded');
    ok(isModelOverloadedMessage('Model is overloaded'), 'overloaded (capital) is overloaded');
    ok(isModelOverloadedMessage('all ports are busy'), 'all-ports-busy is overloaded');
}

// Non-overload failures must NOT trip it — they need their own handling, not the
// "stopped to preserve quota" hard-fail.
{
    eq(isModelOverloadedMessage(''), false, 'empty is not overloaded');
    eq(isModelOverloadedMessage('context length exceeded'), false, 'context-length is not overloaded');
    eq(isModelOverloadedMessage('model not found, try pulling it first'), false, 'model-not-found is not overloaded');
    eq(isModelOverloadedMessage('invalid api key'), false, 'bad-key is not overloaded');
    eq(isModelOverloadedMessage('Ollama returned 404'), false, '404 is not overloaded (503-only)');
    eq(isModelOverloadedMessage('connection refused'), false, 'connection-refused is not overloaded');
}

// ── withDegenerateDetection (stream wrapper) ─────────────────────────────────

// Helper: build an async generator that yields the given strings as separate
// ChatChunks, mimicking how streamChat yields one chunk per token group.
async function* chunks(parts: string[]): AsyncGenerator<ChatChunk> {
    for (const p of parts) yield { content: p };
}

// A degenerate stream ("thr" emitted across many chunks) aborts with
// StreamDegeneratedError once the tail crosses the threshold (checked every 20th
// content chunk). Partial content flows through before the abort.
{
    const parts: string[] = [];
    for (let i = 0; i < 60; i++) parts.push('thr');
    let thrown: unknown = null;
    let yielded = 0;
    try {
        for await (const _c of withDegenerateDetection(chunks(parts))) yielded += 1;
    } catch (err) {
        thrown = err;
    }
    ok(thrown instanceof StreamDegeneratedError, 'degenerate stream throws StreamDegeneratedError');
    eq((thrown as StreamDegeneratedError).pattern, 'thr', "degenerate stream pattern is 'thr'");
    ok((thrown as StreamDegeneratedError).count >= 15, `degenerate stream count ≥15 (got ${(thrown as StreamDegeneratedError).count})`);
    ok(yielded > 0, 'degenerate stream yields partial content before aborting');
}

// An incoherent stream (multilingual character salad emitted across many chunks)
// aborts with StreamDegeneratedError carrying the 'incoherent' pattern label,
// once the tail crosses both the script-diversity and switch-frequency floors
// (checked every 20th content chunk). Partial content flows through first. Each
// chunk is a 4-script fragment (Cyrillic→Arabic→Latin→Hiragana) with a symbol,
// varied so the repetition regex can't match — only the incoherent heuristic
// fires.
{
    const frags = [
        'мирسلامHalloこんにちは ☃ ',
        'мирسلامdasこんにちは ★ ',
        'سلامмирHalloこんにちは → ',
    ];
    const parts: string[] = [];
    for (let i = 0; i < 60; i++) parts.push(frags[i % frags.length]);
    let thrown: unknown = null;
    let yielded = 0;
    try {
        for await (const _c of withDegenerateDetection(chunks(parts))) yielded += 1;
    } catch (err) {
        thrown = err;
    }
    ok(thrown instanceof StreamDegeneratedError, 'incoherent stream throws StreamDegeneratedError');
    eq((thrown as StreamDegeneratedError).pattern, 'incoherent', "incoherent stream pattern is 'incoherent'");
    ok((thrown as StreamDegeneratedError).count >= 25, `incoherent stream switch count ≥25 (got ${(thrown as StreamDegeneratedError).count})`);
    ok((thrown as StreamDegeneratedError).message.includes('incoherent multilingual gibberish'), 'incoherent error names the pattern');
    ok(yielded > 0, 'incoherent stream yields partial content before aborting');
}

// A normal stream passes through every chunk untouched and does not throw.
{
    const parts = ['Hello, ', 'world. ', 'This is a normal ', 'stream of tokens.'];
    const out: string[] = [];
    for await (const c of withDegenerateDetection(chunks(parts))) out.push(c.content ?? '');
    eq(out.join(''), parts.join(''), 'normal stream passes through verbatim');
}

// Chunks without content (tool calls, reasoning, done markers) are yielded
// unchanged and do NOT advance the degenerate check.
{
    async function* mixed(): AsyncGenerator<ChatChunk> {
        yield { content: 'thr' };
        yield { toolCalls: [{ type: 'function', function: { name: 'x', arguments: {} } }] };
        yield { thinking: 'reasoning here' };
        yield { done: true };
    }
    const out: ChatChunk[] = [];
    for await (const c of withDegenerateDetection(mixed())) out.push(c);
    eq(out.length, 4, 'non-content chunks pass through unchanged');
    ok(out[1].toolCalls?.length === 1, 'tool-call chunk preserved');
    ok(out[3].done === true, 'done chunk preserved');
}

// Throwing inside the wrapper closes the wrapped generator (its finally runs).
// We verify by observing a release flag set in the inner generator's cleanup.
{
    let released = false;
    async function* withCleanup(): AsyncGenerator<ChatChunk> {
        try {
            for (let i = 0; i < 60; i++) yield { content: 'thr' };
        } finally {
            released = true;
        }
    }
    try {
        for await (const _c of withDegenerateDetection(withCleanup())) {
            // drain until abort
        }
    } catch {
        // expected StreamDegeneratedError
    }
    ok(released, 'wrapped generator cleanup (finally) runs on degenerate abort');
}

console.log(`degenerateDetect.test.ts: ${passed} assertions passed`);