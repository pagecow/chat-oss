// 🧪 Manual conversation compaction — the owner's card: "Add a 'compact'
// feature inside of the token estimator or that can be run by typing '/compact'
// that summarizes the previous conversation including the tool results to
// compress the context to what is necessary."
//
// Pinned here, in the order the card reads:
//   1. the summarization transcript INCLUDES the covered turns' real tool calls
//      and tool results (describeToolExchange + buildCompactionRequest), still
//      bounded so a huge agentic turn cannot blow up the request it shrinks;
//   2. '/compact' is a WHOLE-INPUT command — intercepted before any send and
//      consumed (the pane clears the input and returns; the composer's slash
//      palette runs the same action without a message);
//   3. BOTH entry points share ONE code path — the gauge's Compact button and
//      '/compact' both call engine.compactNow(), which reuses the automatic
//      pass's compactConversation() (same target pick, same builder, same
//      persistence) and decides "nothing to compact" BEFORE any model call;
//   4. running-state safety: a live turn / an in-flight compaction refuses the
//      manual pass up front, and every non-success is reported to the user
//      (noticeInConversation), never a silently-vanished command.
//
// Run: npx tsx src/code/manualCompaction.test.ts

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
    buildCompactionRequest,
    describeToolExchange,
    MAX_TOOL_EXCHANGE_CHARS,
    pickCompactionTarget,
} from '../lib/compaction';
import type { ChatTurn } from '../lib/ollama';

const HERE = dirname(fileURLToPath(import.meta.url));
const paneTsx = readFileSync(join(HERE, 'CodeChatPane.tsx'), 'utf8');
const composerTsx = readFileSync(join(HERE, 'pane', 'Composer.tsx'), 'utf8');
const gaugeTsx = readFileSync(join(HERE, 'pane', 'ContextGauge.tsx'), 'utf8');
const footerTsx = readFileSync(join(HERE, 'pane', 'PaneFooter.tsx'), 'utf8');
const engineTypesTs = readFileSync(join(HERE, 'codeEngineTypes.ts'), 'utf8');
const useChatTs = readFileSync(join(HERE, 'useChat.ts'), 'utf8');
const agentsMd = readFileSync(join(HERE, '..', '..', 'AGENTS.md'), 'utf8');

let n = 0;
const ok = (cond: unknown, msg: string): void => {
    assert.ok(cond, msg);
    n += 1;
};
const eq = <T,>(actual: T, expected: T, msg: string): void => {
    assert.deepEqual(actual, expected, msg);
    n += 1;
};

// ── Fixtures ────────────────────────────────────────────────────────────────
// A realistic tool result: bigger than TOOL_RESULT_CHARS, with markers at the
// head, the middle and the tail — so "clipped head+tail" is provable, not
// assumed (`⚙` one-liners alone would show none of these).
const TEST_OUTPUT_HEAD = 'HEAD-MARKER: npm test output begins';
const TEST_OUTPUT_MIDDLE = 'MIDDLE-MARKER-SHOULD-BE-CLIPPED';
const TEST_OUTPUT_TAIL = 'TAIL-MARKER: 42 assertions passed';
const LONG_TEST_OUTPUT = `${TEST_OUTPUT_HEAD}\n${'x'.repeat(1500)}\n${TEST_OUTPUT_MIDDLE}\n${'y'.repeat(1500)}\n${TEST_OUTPUT_TAIL}`;

// What useChat stores on an assistant turn that called tools: the real
// exchange — the call it made, the result it received, its closing prose.
const TOOL_EXCHANGE: ChatTurn[] = [
    {
        role: 'assistant',
        content: '',
        tool_calls: [{ function: { name: 'run_command', arguments: { command: 'npm test' } } }],
    },
    { role: 'tool', tool_name: 'run_command', content: LONG_TEST_OUTPUT },
    { role: 'assistant', content: 'All green.' },
];

interface FixtureMessage {
    id: string;
    role: 'user' | 'assistant';
    content: string;
    replayTurns?: ChatTurn[];
}

// 12 messages: long enough for pickCompactionTarget (upTo = length-1-6, on an
// assistant boundary, ≥ 4 covered). The covered turn at index 5 is the one that
// ran tools — that is what the summarizer must actually see.
const conversation = (): FixtureMessage[] => [
    { id: 'u1', role: 'user', content: 'Please run the suite and fix what fails.' },
    { id: 'a1', role: 'assistant', content: 'On it.' },
    { id: 'u2', role: 'user', content: 'Also check the build.' },
    { id: 'a2', role: 'assistant', content: 'Build is fine.' },
    { id: 'u3', role: 'user', content: 'Now run the full test suite.' },
    {
        id: 'a3',
        role: 'assistant',
        content: '⚙ `run_command` `npm test` — exit 0',
        replayTurns: TOOL_EXCHANGE,
    },
    { id: 'u4', role: 'user', content: 'great' },
    { id: 'a4', role: 'assistant', content: 'ok' },
    { id: 'u5', role: 'user', content: 'one' },
    { id: 'a5', role: 'assistant', content: 'two' },
    { id: 'u6', role: 'user', content: 'three' },
    { id: 'a6', role: 'assistant', content: 'four' },
];

// ── 1. describeToolExchange: the real calls + result bodies ─────────────────
{
    eq(describeToolExchange([]), null, 'no turns → no digest');
    eq(
        describeToolExchange([{ role: 'assistant', content: 'just prose' }]),
        null,
        'a prose-only turn has no exchange section',
    );
    eq(
        describeToolExchange([{ role: 'tool', tool_name: 'read_file', content: '   \n  ' }]),
        null,
        'an empty result is not an exchange',
    );

    const digest = describeToolExchange(TOOL_EXCHANGE);
    ok(digest !== null, 'a turn with calls + results produces a digest');
    const d = digest ?? '';
    ok(d.includes('called `run_command` with {"command":"npm test"}'), 'the call name + its arguments are quoted');
    ok(d.includes('`run_command` returned'), 'the result names the tool that produced it');
    ok(d.includes('chars)'), 'the result states its real size (a summary can say how big it was)');
    ok(d.includes(TEST_OUTPUT_HEAD), 'the result HEAD reaches the summarizer');
    ok(d.includes(TEST_OUTPUT_TAIL), '🔴 the result TAIL reaches it too (head+tail, not a head-only trim)');
    ok(!d.includes(TEST_OUTPUT_MIDDLE), 'the bulky middle is clipped away — this is summary input, not a replay');
    ok(d.length <= MAX_TOOL_EXCHANGE_CHARS, `the per-turn digest respects its cap (${d.length} ≤ ${MAX_TOOL_EXCHANGE_CHARS})`);

    // A single agentic turn can make 70+ calls; the digest must not scale with
    // them, or the "shrink the context" request becomes the biggest one in the app.
    const manyResults: ChatTurn[] = [];
    for (let i = 0; i < 40; i += 1) {
        manyResults.push({ role: 'tool', tool_name: 'read_file', content: `${'r'.repeat(900)}#${i}` });
    }
    const capped = describeToolExchange(manyResults);
    ok(capped !== null, '40 results still yield a digest');
    ok(
        (capped ?? '').length <= MAX_TOOL_EXCHANGE_CHARS,
        '🔴 a 40-result turn cannot grow the digest past its cap',
    );

    // The digest never mutates the stored exchange it reads.
    const before = JSON.stringify(TOOL_EXCHANGE);
    describeToolExchange(TOOL_EXCHANGE);
    eq(JSON.stringify(TOOL_EXCHANGE), before, 'the digest reads replayTurns without mutating them');
}

// ── 2. buildCompactionRequest: the transcript the summarizer receives ───────
{
    const messages = conversation();
    const target = pickCompactionTarget(messages, null);
    ok(target !== null, 'the fixture is long enough to have a compaction target');
    eq(target?.upToIndex, 5, 'the target stops 6 messages before the end, on an assistant boundary');

    const request = buildCompactionRequest(messages, null, 0, target?.upToIndex ?? 0);
    eq(request.length, 2, 'the request is [system, user transcript] — one model turn');
    const transcript = request[1].content;
    ok(
        transcript.includes('**Tool calls & results from this turn:**'),
        'the covered turn carries its tool-exchange section',
    );
    ok(transcript.includes('called `run_command` with {"command":"npm test"}'), 'the real call is quoted');
    ok(
        transcript.includes(TEST_OUTPUT_HEAD) && transcript.includes(TEST_OUTPUT_TAIL),
        '🔴 the tool RESULT (head and tail) reaches the summarizer — the card requires tool results',
    );
    ok(!transcript.includes(TEST_OUTPUT_MIDDLE), 'the bulky middle of the result is clipped away');
    ok(transcript.includes('### User\nPlease run the suite'), 'the ordinary display transcript is unchanged');
    ok(request[0].role === 'system', 'the compactor instructions stay in the system turn');

    // A turn with no recorded exchange invents nothing.
    const plain = buildCompactionRequest([{ role: 'user', content: 'hi' }], null, 0, 0);
    ok(!plain[1].content.includes('Tool calls'), 'a turn with no replayTurns gets no exchange section');

    // The manual path shares the builder, so it shares the cumulative memory.
    const prior = { summary: 'EARLIER-SUMMARY-FACT', upToMessageId: 'a1', messagesCompacted: 2, createdAt: 1 };
    const chained = buildCompactionRequest(messages, prior, 2, 5);
    ok(chained[1].content.includes('EARLIER-SUMMARY-FACT'), 'the prior summary is chained into the new one');
    ok(!chained[1].content.includes('Please run the suite'), 'messages the summary already covers are not re-sent');

    // The request itself stays bounded even with exchanges attached — a small
    // summarizing model gets a request it can actually read.
    const tiny = buildCompactionRequest(messages, null, 0, 5, 200);
    ok(
        tiny[1].content.includes('were omitted for length'),
        'a small summarizing window drops oldest chunks instead of overflowing',
    );
    ok(tiny[1].content.includes(TEST_OUTPUT_TAIL), 'the newest covered turn (with its tool results) survives the drop');
}

// ── 3. '/compact' is a whole-input command, never a message ─────────────────
{
    ok(
        engineTypesTs.includes("export const COMPACT_SLASH_COMMAND = '/compact';"),
        'the command string lives in ONE place (codeEngineTypes)',
    );
    ok(
        paneTsx.includes('const COMPACT_COMMAND = COMPACT_SLASH_COMMAND;'),
        'the pane derives its whole-input check from that one constant',
    );

    const blockStart = paneTsx.indexOf('if (cmd === COMPACT_COMMAND) {');
    ok(blockStart > 0, 'handleSend intercepts the whole-input /compact command');
    const block = paneTsx.slice(blockStart, paneTsx.indexOf('const imgs = attachments.map', blockStart));
    ok(block.includes('void engine.compactNow();'), "the command drives the engine's manual-compaction entry point");
    ok(block.includes("setInput('');"), 'the command text is consumed');
    ok(block.includes('clearPersistedDraft(draftKey);'), 'and the persisted draft is cleared, like the mode commands');
    ok(!block.includes('engine.send'), '🔴 /compact is never sent as a message');
    ok(block.includes('return;'), 'the handler returns before the send path');

    const modeBlock = paneTsx.indexOf('if (SLASH_MODE_COMMANDS.has(cmd)) {');
    ok(modeBlock > 0 && modeBlock < blockStart, 'the compact check sits with the other whole-input commands');
    ok(
        blockStart < paneTsx.indexOf('void engine.send(text', blockStart),
        'and precedes the message send',
    );

    ok(paneTsx.includes('onCompact={handleCompact}'), 'the composer receives the compact action (the palette row)');
    const cbStart = paneTsx.indexOf('const handleCompact = useCallback');
    ok(cbStart > 0, 'the pane exposes it as a stable callback (React.memo composer)');
    ok(
        paneTsx.slice(cbStart, cbStart + 240).includes('void engine.compactNow();'),
        'which calls the same engine entry point as the typed command',
    );
}

// ── 4. The slash palette lists '/compact' ───────────────────────────────────
{
    ok(
        composerTsx.includes("import { COMPACT_SLASH_COMMAND } from '../codeEngineTypes';"),
        'the palette imports the shared constant',
    );
    ok(
        composerTsx.includes('COMPACT_SLASH_COMMAND.slice(1).startsWith(slashQuery)'),
        "'/compact' is filtered into the palette exactly like a mode command",
    );
    ok(composerTsx.includes('run: onCompact,'), 'the palette row runs the compact action');
    ok(composerTsx.includes('isCommand: true'), 'the row is marked as a command');
    ok(composerTsx.includes("'Command · Enter to run'"), 'the palette header switches to the command verb');
    ok(composerTsx.includes('const applySlash = (item: SlashItem) => {'), 'applySlash takes a palette item');

    const applyStart = composerTsx.indexOf('const applySlash = (item: SlashItem) => {');
    const applyBody = composerTsx.slice(applyStart, composerTsx.indexOf('useLayoutEffect', applyStart));
    ok(applyBody.includes('item.run();'), 'applying a row runs its action');
    ok(!applyBody.includes('onSubmit'), '🔴 applying a row never sends a message');
    ok(applyBody.includes('setSlashToken(null);'), 'and the "/word" token is removed afterwards');
}

// ── 5. ONE shared engine path: compactNow reuses compactConversation ────────
{
    ok(
        engineTypesTs.includes('compactNow: () => Promise<ManualCompactionOutcome>;'),
        'the engine contract exposes compactNow',
    );
    ok(engineTypesTs.includes('export type ManualCompactionOutcome'), 'and the outcome type both entry points report');
    ok(
        engineTypesTs.includes("'compacted' | 'nothing' | 'running' | 'busy' | 'failed'"),
        'the outcome covers success, nothing-to-do, running, busy and failure',
    );

    const nowStart = useChatTs.indexOf('const compactNow = useCallback');
    ok(nowStart > 0, 'useChat implements the manual entry point');
    const nowBody = useChatTs.slice(nowStart, useChatTs.indexOf('const selectConversation = useCallback', nowStart));

    const targetCheck = nowBody.indexOf('!pickCompactionTarget(convo.messages, convo.compaction)');
    const passCall = nowBody.indexOf('await compactConversation(conversationId, model)');
    ok(targetCheck > 0 && passCall > targetCheck, '🔴 "nothing to compact" is decided BEFORE the model call');
    ok(nowBody.includes('runsRef.current.has(conversationId)'), 'a live turn refuses the manual pass (running-state safety)');
    ok(
        nowBody.includes('compactingRef.current.has(conversationId)'),
        'an in-flight compaction is deduped through the SAME guard as the automatic pass',
    );
    ok(nowBody.includes('noticeInConversation(conversationId, MANUAL_COMPACT_NOTICE'), 'every non-success is reported, never silent');
    ok(nowBody.includes("return 'compacted';") && nowBody.includes("return 'nothing';"), 'the outcome is returned, not just logged');

    // The automatic trigger and the manual entry call the SAME compactConversation().
    const pressure = useChatTs.indexOf('onContextPressure: () => {');
    ok(
        useChatTs.slice(pressure, pressure + 220).includes('void compactConversation(conversationId, model)'),
        'the automatic background trigger uses compactConversation',
    );
    ok(
        useChatTs.includes('const compacted = await compactConversation(conversationId, model, history, controller.signal);'),
        'the pre-send guard uses compactConversation too — with the TURN signal, so Stop can cancel the blocking summarization',
    );
    ok(nowBody.includes('await compactConversation(conversationId, model)'), '…and the manual pass is the same function');

    ok(useChatTs.includes('compactNow,'), 'the engine returns compactNow to both consumers');
    ok(
        useChatTs.includes('const summaryTokens = resolved ? estimateCompactionTokens(compaction) : 0;'),
        'the gauge still prices the compaction summary (the context invariant is untouched)',
    );
}

// ── 6. The gauge entry point + the transcript feedback ──────────────────────
{
    ok(gaugeTsx.includes('onCompact?: () => void;'), 'the popover takes a compact action');
    ok(gaugeTsx.includes('disabled={compacting}'), 'the Compact button is disabled while a compaction runs');
    ok(gaugeTsx.includes('onClick={() => onCompact()}'), 'and runs the action');
    ok(gaugeTsx.includes("'Compact now'") && gaugeTsx.includes("'Compacting…'"), 'with a clear label for both states');
    ok(
        footerTsx.includes('onCompact={() => void engine.compactNow()}'),
        '🔴 the gauge entry point calls the ONE engine path (compactNow)',
    );

    ok(
        useChatTs.includes('MANUAL_COMPACT_NOTICE: Record<Exclude<ManualCompactionOutcome, \'compacted\'>, string>'),
        'the notice copy is typed to every non-success outcome',
    );
    ok(useChatTs.includes('too short for a summary'), 'the nothing-to-compact notice explains itself');
    ok(useChatTs.includes('Can’t compact while this turn is running'), 'the running-turn notice explains itself');
}

// ── 7. The AGENTS.md contract stays current ─────────────────────────────────
{
    ok(
        agentsMd.includes('MANUAL compaction (`compactNow` in `useChat.ts`) is the SAME pass, user-started'),
        'AGENTS.md documents manual compaction in the context-architecture section',
    );
    ok(
        agentsMd.includes('describeToolExchange') && agentsMd.includes('MAX_TOOL_EXCHANGE_CHARS'),
        'and documents that the summarization transcript includes tool calls and results',
    );
}

console.log(`manualCompaction.test — ${n} checks OK`);
