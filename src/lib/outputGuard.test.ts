// Run: npx tsx src/lib/outputGuard.test.ts

import {
    cutTrailingStub,
    guardRunawayOutput,
    hasRunawayOutputRepetition,
    hasPriorAnswerRepetition,
    isDegenerateStubReply,
    isVerifyStubReply,
    promisesToolAction,
    requestsToolAction,
    RunawayOutputError,
    STUB_REPLY_NUDGE,
    STUB_REPLY_NOTICE,
    STUB_REPLY_TRIMMED_NOTICE,
    VERIFIED_STUB_TRAIL,
} from './outputGuard';
import type { ChatChunk } from './ollama';

let failures = 0;
const assert = (condition: boolean, message: string) => {
    if (condition) {
        console.log(`  ✓ ${message}`);
    } else {
        failures += 1;
        console.error(`  ✗ ${message}`);
    }
};

const observedLoop =
    'I understand the situation. Let me verify the current state of the repo before doing anything. '.repeat(6);

console.log('runaway repetition');
assert(hasRunawayOutputRepetition(observedLoop), 'detects the observed OpenRouter phrase loop');
assert(
    !hasRunawayOutputRepetition(
        'I inspected the repository and found the model selector in src/components. The cloud path forwards tools, while the local path uses Ollama. The next change should preserve both paths and include a focused regression test.',
    ),
    'does not flag normal prose',
);
assert(!hasRunawayOutputRepetition('short phrase short phrase short phrase'), 'ignores short repeated text');

console.log('context-salience repetition (re-stating a previous answer)');
{
    // A realistic prior answer (a short structured report). The model then
    // regurgitates it almost verbatim on a weak follow-up — the exact failure
    // mode that motivated this detector. Two full copies leave each 7-gram at
    // count ~2, so the phrase-loop detector alone never trips.
    const priorAnswer = [
        '## Backend status',
        '',
        'The service exposes a complete set of endpoints covering every state the UI needs.',
        'They return canned fixture data selectable via a stub query param. The BFF proxies them.',
        '',
        '| Endpoint | Purpose |',
        '| --- | --- |',
        '| GET /paths | recent paths list |',
        '| POST /paths/from-text-input | create a defining path |',
        '| GET /paths/:id | poll a single path |',
        '',
        'The stub dataset covers every UI state in the acceptance criteria.',
        'defining-confident maps to the auto-advance cooldown bar.',
        'defining-clarification surfaces the clarification object on the response.',
        'built-confident returns segments with items for the path display.',
        '',
        'Bottom line: the backend work needed to build the UI is finished.',
    ].join('\n');

    // Near-verbatim regurgitation (a few words tweaked) — must trip.
    const restatement = [
        '## Backend status',
        '',
        'The service exposes a full set of endpoints covering every state the UI needs.',
        'They return canned fixture data selectable via a stub query param. The BFF proxies them.',
        '',
        '| Endpoint | Purpose |',
        '| --- | --- |',
        '| GET /paths | recent paths list |',
        '| POST /paths/from-text-input | create a defining path |',
        '| GET /paths/:id | poll a single path |',
        '',
        'The stub dataset covers every UI state in the acceptance criteria.',
        'defining-confident maps to the auto-advance cooldown bar.',
        'defining-clarification surfaces the clarification object on the response.',
        'built-confident returns segments with items for the path display.',
        '',
        'Bottom line: the backend work needed to build the UI is finished.',
    ].join('\n');

    assert(hasPriorAnswerRepetition(restatement, priorAnswer), 'detects a near-verbatim restatement of the prior answer');
    assert(!hasRunawayOutputRepetition(restatement), 'the phrase-loop detector alone does NOT catch a two-copy restatement');

    // A genuine follow-up that references the prior answer but adds new content
    // — must NOT trip (most shingles are new).
    const genuineFollowUp = [
        'Why does this happen? There are three causes.',
        'First, the request sends no sampling penalties, so the model re-emits salient prose.',
        'Second, the existing watchdog only trips on a 7-gram repeated four times,',
        'but two copies of a long answer keep each n-gram at count two, below the threshold.',
        'Third, the context replays the prior answer back, making it the most salient thing.',
        'To stop it you can tune the guard, add a penalty, or redirect the follow-up.',
    ].join('\n');
    assert(!hasPriorAnswerRepetition(genuineFollowUp, priorAnswer), 'does not flag a genuine follow-up that merely references the prior answer');

    // A short callback ("Right, as I mentioned above…") — must NOT trip.
    assert(!hasPriorAnswerRepetition('Right — as I mentioned above, the stubs are done.', priorAnswer), 'ignores a short callback to the prior answer');

    // No prior answer (first turn) — never trips.
    assert(!hasPriorAnswerRepetition(restatement, ''), 'never trips with no prior answer');
    assert(!hasPriorAnswerRepetition(restatement), 'never trips with undefined prior answer');
}

console.log('assistant promises without acting');
assert(promisesToolAction('Let me inspect the current tree before doing anything.'), 'detects let-me narration');
assert(promisesToolAction("I'll run the tests now."), 'detects future action');
assert(promisesToolAction('First, I need to read the relevant files.'), 'detects first-step narration');
assert(!promisesToolAction('The tests pass and the change is complete.'), 'does not flag a completed report');
assert(!promisesToolAction('Let me know if you want more detail.'), 'does not flag a normal closing offer');

console.log('user action requests');
assert(requestsToolAction('Update the Models section and rebuild the app.'), 'detects an implementation request');
assert(requestsToolAction('Can you investigate why this is broken?'), 'detects an investigation request');
assert(!requestsToolAction('Thanks, that answers my question.'), 'allows conversational replies');

console.log('degenerate stub replies (the "Verified." bug)');
{
    // The exact failure the user reported: after a dedup restart or a
    // self-verification pass, the model ends the turn with a bare "Verified."
    // and the engine accepted it as the whole answer.
    assert(isDegenerateStubReply('Verified.'), 'flags a bare "Verified."');
    assert(isDegenerateStubReply('Verified'), 'flags a bare "Verified" without punctuation');
    assert(isDegenerateStubReply(' verified. '), 'flags "Verified." with surrounding whitespace');
    assert(isDegenerateStubReply('All verified.'), 'flags "All verified."');
    assert(isDegenerateStubReply('Verification complete.'), 'flags "Verification complete."');
    assert(isDegenerateStubReply('Verified — no issues found.'), 'flags "Verified — no issues found."');
    // A verify round whose content is followed only by the engine's own display
    // lines ("⚙ …") is still a stub once the display lines are stripped.
    assert(
        isDegenerateStubReply('Verified.\n\n⚙ `read_file` — src/app.ts'),
        'flags "Verified." even when ⚙ display lines follow it',
    );
    // Degenerate non-word replies ("..." after an interrupted re-stream).
    assert(isDegenerateStubReply('.'), 'flags a lone "."');
    assert(isDegenerateStubReply('...'), 'flags "..."');
    // Real answers must NOT be flagged.
    assert(
        !isDegenerateStubReply('I verified the fix: the guard now trips on a bare confirmation and the tests pass.'),
        'does not flag a real answer that mentions verified',
    );
    assert(!isDegenerateStubReply('Done. The file was updated and type-checks pass.'), 'does not flag a real summary');
    assert(!isDegenerateStubReply('Fixed — the race was in the ref seeding. Tests added in outputGuard.test.ts.'), 'does not flag a terse but real answer');
    assert(!isDegenerateStubReply('Added the card.'), 'does not flag a two-word action report');
    assert(!isDegenerateStubReply('Tests pass.'), 'does not flag a two-word status');
    assert(!isDegenerateStubReply('Which one?'), 'allows a terse question');
    // Plain acknowledgements to yes/no questions are legitimate terse replies.
    assert(!isDegenerateStubReply('ok'), 'allows "ok"');
    assert(!isDegenerateStubReply('Yes.'), 'allows "Yes."');
    assert(!isDegenerateStubReply('No.'), 'allows "No."');
    assert(!isDegenerateStubReply('done.'), 'allows "done."');
    assert(!isDegenerateStubReply('Confirmed.'), 'allows "Confirmed."');
    assert(!isDegenerateStubReply('Thanks!'), 'allows "Thanks!"');
    // Single non-acknowledgement words that DO answer a question are rare in
    // agent work; the engine re-prompts rather than ship a lone token.
    // The corrective nudge must explicitly forbid the stub token.
    assert(STUB_REPLY_NUDGE.includes('Never end your response with only a confirmation word'), 'the corrective nudge forbids a bare confirmation');
    // The DROP decision is stricter: a verification confirmation is always
    // dropped on give-up, but a factual one-word answer is kept.
    assert(isVerifyStubReply('Verified.'), 'drop decision flags "Verified."');
    assert(isVerifyStubReply('Verified — no issues found.'), 'drop decision flags a full confirmation');
    assert(!isVerifyStubReply('Paris.'), 'drop decision keeps a factual one-word answer');
    assert(!isVerifyStubReply('Tests pass.'), 'drop decision keeps a two-word answer');
    // 🔴 The verify-pass hole: "briefly confirm" prompts invited ANY bare
    // acknowledgement after the pass. With verifyPass=true, every one of these
    // must now count as a stub — the model was told to re-word its summary, so a
    // lone "done" / "ok" / "correct" is the same degenerate confirmation as
    // "Verified.". Without the verify-pass context, the same words remain
    // legitimate terse answers to yes/no questions.
    assert(isVerifyStubReply('done.', true), 'drop decision flags a post-verify "done."');
    assert(isVerifyStubReply('Done', true), 'drop decision flags a post-verify "Done"');
    assert(isVerifyStubReply('ok.', true), 'drop decision flags a post-verify "ok."');
    assert(isVerifyStubReply('okay', true), 'drop decision flags a post-verify "okay"');
    assert(isVerifyStubReply('correct.', true), 'drop decision flags a post-verify "correct."');
    assert(isVerifyStubReply('Confirmed.', true), 'drop decision flags a post-verify "Confirmed."');
    assert(isVerifyStubReply('Understood.', true), 'drop decision flags a post-verify "Understood."');
    assert(isVerifyStubReply('noted', true), 'drop decision flags a post-verify "noted"');
    assert(isVerifyStubReply('all done.', true), 'drop decision flags a post-verify "all done."');
    assert(isVerifyStubReply('All correct.', true), 'drop decision flags a post-verify "All correct."');
    assert(isVerifyStubReply('will do', true), 'drop decision flags a post-verify "will do"');
    assert(isVerifyStubReply('gotcha', true), 'drop decision flags a post-verify "gotcha"');
    assert(!isVerifyStubReply('done.', false), 'drop decision keeps "done." without a verify pass');
    assert(!isVerifyStubReply('ok', false), 'drop decision keeps "ok" without a verify pass');
    assert(!isVerifyStubReply('Confirmed.', false), 'drop decision keeps "Confirmed." without a verify pass');
    // The retry decision mirrors it: after a verify pass a bare acknowledgement
    // must be re-streamed, not accepted.
    assert(isDegenerateStubReply('done.', true), 'retry decision flags a post-verify "done."');
    assert(isDegenerateStubReply('ok', true), 'retry decision flags a post-verify "ok"');
    assert(isDegenerateStubReply('noted.', true), 'retry decision flags a post-verify "noted."');
    assert(!isDegenerateStubReply('done.', false), 'retry decision keeps "done." without a verify pass');
    // …and no real answer may be flagged by the broadened matcher.
    assert(!isVerifyStubReply('Fixed the gauge: it now clips at the window and the tests pass.'), 'drop decision keeps a real fix summary');
    assert(!isVerifyStubReply('I verified the fix: the guard now trips on a bare confirmation and the tests pass.'), 'drop decision keeps a real answer mentioning verified');
    assert(!isVerifyStubReply('Done — the board now has the card, the column, and the hint.'), 'drop decision keeps a real "done" summary');
    assert(!isVerifyStubReply('All done — added the card and the hint to the board.', true), 'post-verify drop keeps a real "all done" summary');
    // The transcript cutter drops a trailing bare "verified" line.
    assert(
        '⚙ `edit_file` — done'.replace(VERIFIED_STUB_TRAIL, '') === '⚙ `edit_file` — done',
        'trail regex leaves a real transcript untouched',
    );
    assert(
        '⚙ `edit_file` — done\n\nVerified.'.replace(VERIFIED_STUB_TRAIL, '') === '⚙ `edit_file` — done',
        'trail regex cuts a trailing bare "Verified." line',
    );
    // 🔴 The engine splice (cutTrailingStub) must cut EVERY stub shape the
    // detectors accept — not just a literal "verified" line — and must never
    // eat real answer prose above the stub.
    assert(
        cutTrailingStub('⚙ `edit_file` — done\n\nVerified.', 'Verified.') === '⚙ `edit_file` — done',
        'cutTrailingStub cuts a trailing "Verified." after a tool record',
    );
    assert(
        cutTrailingStub('⚙ `edit_file` — done\n\ndone.', 'done.') === '⚙ `edit_file` — done',
        'cutTrailingStub cuts a trailing post-verify "done."',
    );
    assert(
        cutTrailingStub('⚙ `edit_file` — done\n\nAll correct.', 'All correct.') === '⚙ `edit_file` — done',
        'cutTrailingStub cuts a trailing post-verify "All correct."',
    );
    assert(
        cutTrailingStub('...', '...') === '',
        'cutTrailingStub clears a punctuation-only stub',
    );
    assert(
        cutTrailingStub('The build passes and the fix is deployed.', 'Verified.') === 'The build passes and the fix is deployed.',
        'cutTrailingStub leaves real answer prose untouched when the stub is absent',
    );
    assert(
        cutTrailingStub('The answer above stands.\n\nVerified.', 'Verified.') === 'The answer above stands.',
        'cutTrailingStub cuts only the stub line, keeping the answer above it',
    );
    // The two user-facing outcomes of a dropped stub: with surviving work, an
    // explanation is appended; with nothing left, a clear notice states the
    // drop — never a bare tool trail or an empty turn.
    assert(
        STUB_REPLY_TRIMMED_NOTICE.length > 0 && STUB_REPLY_TRIMMED_NOTICE.includes('dropped'),
        'the trimmed notice explains that the stub was dropped',
    );
    assert(
        STUB_REPLY_NOTICE.length > 0 && STUB_REPLY_NOTICE.includes('Verified'),
        'the empty notice names the dropped "Verified." stub',
    );
}

console.log('stream watchdog');
{
    const runaway = async function* (_signal: AbortSignal): AsyncGenerator<ChatChunk> {
        for (let i = 0; i < 8; i += 1) {
            yield {
                content: 'I understand the situation. Let me verify the current state before doing anything. ',
            };
        }
    };
    let caught: RunawayOutputError | undefined;
    try {
        for await (const _chunk of guardRunawayOutput(runaway, new AbortController().signal)) {
            // Drain until the watchdog throws.
        }
    } catch (error) {
        if (error instanceof RunawayOutputError) caught = error;
    }
    assert(caught instanceof RunawayOutputError, 'aborts a repetitive stream with RunawayOutputError');
    assert(caught?.kind === 'phrase', 'a phrase loop trips with kind "phrase"');
}

{
    const normal = async function* (_signal: AbortSignal): AsyncGenerator<ChatChunk> {
        yield { content: 'I inspected the relevant files. ' };
        yield { content: 'The implementation is correct and the tests pass.' };
    };
    let text = '';
    for await (const chunk of guardRunawayOutput(normal, new AbortController().signal)) {
        text += chunk.content ?? '';
    }
    assert(text.includes('tests pass'), 'passes normal streaming output through unchanged');
}

{
    // The restatement failure, delivered as a stream of chunks that together
    // re-print the prior answer. The guard must trip with kind "restatement".
    const prior = 'The service exposes a complete set of endpoints covering every state the UI needs. ' +
        'They return canned fixture data selectable via a stub query param. The BFF proxies them transparently. ' +
        'The stub dataset covers every UI state in the acceptance criteria we defined earlier. ' +
        'defining-confident maps to the auto-advance cooldown bar in the build surface. ' +
        'defining-clarification surfaces the clarification object on the defining response. ' +
        'built-confident returns segments with items for the path display placeholder view. ' +
        'Bottom line: the backend work needed to build the UI is finished and sufficient.';
    const chunks = (prior + '\n\n' + prior).match(/.{1,40}/gu) ?? [];
    const restatement = async function* (_signal: AbortSignal): AsyncGenerator<ChatChunk> {
        for (const c of chunks) yield { content: c };
    };
    let caught: RunawayOutputError | undefined;
    try {
        for await (const _chunk of guardRunawayOutput(restatement, new AbortController().signal, prior)) {
            // Drain until the watchdog throws.
        }
    } catch (error) {
        if (error instanceof RunawayOutputError) caught = error;
    }
    assert(caught instanceof RunawayOutputError, 'aborts a restatement stream with RunawayOutputError');
    assert(caught?.kind === 'restatement', 'a restatement trips with kind "restatement"');
}

if (failures > 0) throw new Error(`${failures} output-guard assertion(s) failed.`);
console.log('\nAll output guard tests passed.');
