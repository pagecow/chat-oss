// 🔇 Quiet turns — the render-side filter for engine-injected follow-ups.
//
// The invariants that matter: a hidden wake user turn and a quiet ⏳
// acknowledgment are invisible in the transcript, while every real message
// (including a real continuation after a wake) stays visible; the filter is
// order-preserving; and a ⏳ reply that actually ran tools is NOT a quiet ack
// (it did real work and must render).
//
// Run: npx tsx src/code/quietTurns.test.ts

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ChatMessage } from '../components/ChatPanel';
import { isHiddenUserMessage, isInvisibleMessage, isQuietAck, QUIET_ACK, visibleMessages } from './quietTurns';
import { conversationToMarkdown } from './pane/format';

let n = 0;
const ok = (cond: unknown, msg: string): void => {
    assert.ok(cond, msg);
    n += 1;
};
const eq = (actual: unknown, expected: unknown, msg: string): void => {
    assert.deepEqual(actual, expected, msg);
    n += 1;
};

const user = (content: string, hidden = false): ChatMessage => ({
    id: `u-${content}`,
    role: 'user',
    content,
    hidden,
    timestamp: 0,
});
const assistant = (content: string, replayTurns?: ChatMessage['replayTurns']): ChatMessage => ({
    id: `a-${content}`,
    role: 'assistant',
    content,
    replayTurns,
    timestamp: 0,
});

console.log('quietTurns — hidden wake user turns are invisible');
{
    ok(isHiddenUserMessage(user('Background task finished — npm test', true)), 'a hidden user message is a hidden wake');
    ok(!isHiddenUserMessage(user('Background task finished — npm test')), 'the same text WITHOUT the flag is a real user message');
    ok(!isHiddenUserMessage(assistant('Background task finished — npm test')), 'an assistant message is never a hidden wake');
    ok(isInvisibleMessage(user('x', true)), 'hidden wakes are invisible');
    ok(!isInvisibleMessage(user('x')), 'normal user messages are visible');
}

console.log('quietTurns — quiet ⏳ acknowledgments are invisible');
{
    ok(isQuietAck(assistant(QUIET_ACK)), 'exactly ⏳ is a quiet ack');
    ok(isQuietAck(assistant(`  ${QUIET_ACK}  `)), 'surrounding whitespace still counts');
    ok(!isQuietAck(assistant(`${QUIET_ACK} nothing to do`)), '⏳ plus prose is a real reply');
    ok(!isQuietAck(assistant('nothing to do')), 'prose alone is a real reply');
    ok(!isQuietAck(assistant(QUIET_ACK, [{ role: 'tool', content: 'x' }])), 'a ⏳ reply that ran tools did real work — visible');
    ok(!isQuietAck(user(QUIET_ACK)), 'a user message is never a quiet ack');
}

console.log('quietTurns — visibleMessages filters and preserves order');
{
    const transcript: ChatMessage[] = [
        user('do the task'),
        assistant('on it'),
        user('Background task finished — npm test', true),
        assistant(QUIET_ACK),
        assistant('final summary'),
    ];
    const visible = visibleMessages(transcript);
    eq(
        visible.map((m) => m.content),
        ['do the task', 'on it', 'final summary'],
        'the hidden wake and its quiet ack are removed, everything else keeps its order',
    );
    eq(visibleMessages([]), [], 'an empty transcript stays empty');
    eq(
        visibleMessages([user('a', true), assistant(QUIET_ACK)]),
        [],
        'a transcript of only plumbing renders nothing',
    );
}

console.log('quietTurns — 🔴 the history builder skips the same two shapes');
{
    // lib/history.ts cannot import QUIET_ACK (lib/ must not depend on code/),
    // so it carries the literal — this source assertion pins the two together
    // so a rename can never silently drift the model-context filter from the
    // render filter.
    const source = readFileSync(join(process.cwd(), 'src/lib/history.ts'), 'utf8');
    ok(source.includes("message.hidden"), 'buildHistoryTurns skips hidden wake user turns');
    ok(source.includes("'⏳'"), '…and quiet ⏳ acknowledgments, with the SAME literal as QUIET_ACK');
    ok(QUIET_ACK === '⏳', 'control: QUIET_ACK is the literal the history builder pins');
}

console.log('quietTurns — the exported transcript (Copy chat) excludes plumbing too');
{
    const markdown = conversationToMarkdown('t', [
        user('do the task'),
        assistant('on it'),
        user('Background task finished — npm test', true),
        assistant(QUIET_ACK),
        assistant('final summary'),
    ]);
    ok(!markdown.includes('Background task finished'), 'the hidden wake is not in the exported markdown');
    ok(!markdown.includes(QUIET_ACK), 'the quiet ack is not in the exported markdown');
    ok(markdown.includes('do the task') && markdown.includes('final summary'), 'the real conversation is');
}

console.log('quietTurns — 🔴 a wake turn answered with a bare ack ("Verified.") collapses to the hidden quiet ack');
{
    // THE WAKE-STUB BUG (v1.20.2). The wake prompt asks the model to reply with
    // exactly ⏳ when there is nothing to add; models routinely answer with a
    // different bare acknowledgement instead ("Verified.", "done."). The
    // degenerate-stub guard used to treat that as the lost-answer bug: it
    // nudged, got "Verified." again, and painted the visible notice "_The
    // model's final reply was only a bare "Verified." confirmation … it has
    // been dropped._" AFTER the conversation had already ended with the
    // agent's summary. In a hidden wake turn with no tools and no accumulated
    // content, a bare ack IS the quiet acknowledgment — the engine must
    // collapse it to QUIET_ACK (hidden by this module's filter) instead of
    // painting plumbing. These source assertions pin that contract on
    // useChat.ts so a refactor cannot quietly resurrect the notice.
    const source = readFileSync(join(process.cwd(), 'src/code/useChat.ts'), 'utf8');
    const aliasStart = source.indexOf('QUIET-ACK ALIAS');
    ok(aliasStart > 0, 'the quiet-ack alias exists in the stub guard');
    const alias = source.slice(aliasStart, aliasStart + 3500);
    ok(
        alias.includes('run.hiddenWake'),
        'the alias only fires for hidden wake turns — a user-visible turn keeps the notice',
    );
    ok(alias.includes('!run.autoRun'), 'auto-run falls through to its card continuation, never a quiet ack');
    ok(
        alias.includes('toolCalls.length === 0') && alias.includes('toolCallCount === 0'),
        'a wake reply that ran tools did REAL work — it falls through and renders',
    );
    ok(
        alias.includes('stubCleanContent(accWithoutStub).length === 0'),
        'a wake reply with accumulated content falls through too',
    );
    ok(
        alias.includes('isVerifyStubReply(roundContent, true)'),
        'the alias matches bare acknowledgements ("Verified.", "done.", "ok"), not factual terse answers',
    );
    ok(alias.includes('acc = QUIET_ACK'), 'the reply collapses to QUIET_ACK, which isQuietAck hides');
    const aliasBreak = alias.indexOf('break;');
    ok(aliasBreak > 0, 'the turn ends immediately — no nudge retry, no dropped-reply notice');
    ok(
        !alias.slice(0, aliasBreak).includes('stubReplyRetriesLeft'),
        'the alias never burns the nudge budget — a nothing-to-add wake is not scolded',
    );
    ok(
        source.indexOf('QUIET-ACK ALIAS') < source.indexOf('stubReplyRetriesLeft > 0'),
        'the alias runs BEFORE the nudge retry in the stub guard',
    );
}

console.log(`quietTurns: ${n} assertions passed.`);
