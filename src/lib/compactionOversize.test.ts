// 🧪 Compaction of ONE oversize message — the owner's report (2026-11-13): "i just
// started a conversation that had 700k of message text from a single paste and i
// stopped it and tried to compact, but it said it was not long enough… newest
// chats are always in full, but there needs to be an exception if the message is
// above 200k tokens, it should be able to be summarized or trimmed."
//
// Before this, pickCompactionTarget always kept the last KEEP_RECENT_MESSAGES
// verbatim and wanted ≥ 4 new messages, so a chat whose ONLY big thing was its
// newest message answered "too short for a summary" — and the paste was replayed
// in full on every later turn. Pinned here:
//   1. what counts as oversize (≥ 200k estimated tokens; display content + images,
//      NOT the stored tool exchange, whose replay is bounded elsewhere);
//   2. the picker's exception — the owner's exact stopped-paste chat is now
//      compactable, while every ordinary chat behaves exactly as before;
//   3. where the anchor lands (on the assistant that answers the paste, so the
//      replay still opens on a user turn; never on an unanswered user message);
//   4. the summarization request — the paste gets a big head+tail slice with a
//      counted marker, and is never the chunk the oldest-first length cap drops;
//   5. the source-level contract (notice copy, AGENTS.md) so the rule can't rot.
//
// Run: npx tsx src/lib/compactionOversize.test.ts

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
    buildCompactionRequest,
    estimateMessageTokens,
    isOversizeMessage,
    KEEP_RECENT_MESSAGES,
    OVERSIZE_MESSAGE_TOKENS,
    pickCompactionTarget,
    type CompactionMessage,
} from './compaction';
import type { ChatTurn } from './ollama';

const HERE = dirname(fileURLToPath(import.meta.url));
const useChatTs = readFileSync(join(HERE, '..', 'code', 'useChat.ts'), 'utf8');
const gaugeTsx = readFileSync(join(HERE, '..', 'code', 'pane', 'ContextGauge.tsx'), 'utf8');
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
// A paste with recognizable ends and a bulky, recognizable middle — so "head and
// tail survive, middle is clipped" is provable rather than assumed.
const PASTE_HEAD = 'PASTE-HEAD: here is the whole log';
const PASTE_MIDDLE = 'PASTE-MIDDLE-SHOULD-BE-CLIPPED';
const PASTE_TAIL = 'PASTE-TAIL: and the actual question is at the very end';
const paste = (chars: number): string => `${PASTE_HEAD}\n${'p'.repeat(chars / 2)}\n${PASTE_MIDDLE}\n${'p'.repeat(chars / 2)}\n${PASTE_TAIL}`;
// ~800k chars ≈ 228k estimated tokens: comfortably past the 200k line.
const HUGE = paste(800_000);
// ~100k chars ≈ 29k tokens: big, but nowhere near oversize.
const BIG = paste(100_000);

type Msg = CompactionMessage & { content: string };
const m = (id: string, role: 'user' | 'assistant', content = 'short'): Msg => ({ id, role, content });

// u1,a1,u2,a2,… — `count` messages, with `overrides[index]` replacing the content.
const chat = (count: number, overrides: Record<number, string> = {}): Msg[] =>
    Array.from({ length: count }, (_, i) =>
        m(`${i % 2 === 0 ? 'u' : 'a'}${Math.floor(i / 2) + 1}`, i % 2 === 0 ? 'user' : 'assistant', overrides[i] ?? `message ${i}`),
    );

// ── 1. What counts as oversize ──────────────────────────────────────────────
{
    eq(OVERSIZE_MESSAGE_TOKENS, 200_000, 'the line the owner asked for: 200k tokens');
    ok(KEEP_RECENT_MESSAGES === 6, 'the recent-window size is unchanged (the exception is NOT a bigger window)');

    ok(isOversizeMessage({ content: HUGE }), 'an 800k-char paste is oversize');
    ok(!isOversizeMessage({ content: BIG }), 'a 100k-char message is not');
    ok(!isOversizeMessage({ content: '' }), 'an empty message is not');
    ok(!isOversizeMessage({}), 'a message with no content at all is not (and does not throw)');

    // The boundary is "at or past" 200k estimated tokens. Find the first length that
    // crosses it by search, so this pins the comparison (>=) without hard-coding the
    // estimator's chars-per-token constant.
    const at = (len: number) => ({ content: 'x'.repeat(len) });
    let lo = 0;
    let hi = 2_000_000;
    while (lo < hi) {
        const mid = Math.floor((lo + hi) / 2);
        if (isOversizeMessage(at(mid))) hi = mid;
        else lo = mid + 1;
    }
    ok(estimateMessageTokens(at(lo)) >= OVERSIZE_MESSAGE_TOKENS, 'the first oversize length is at/over the line');
    ok(estimateMessageTokens(at(lo - 1)) < OVERSIZE_MESSAGE_TOKENS, 'one character shorter is under it');
    ok(!isOversizeMessage(at(lo - 1)) && isOversizeMessage(at(lo)), 'so the threshold flips at exactly one place');

    // Images are priced like the request prices them (a fixed cost each).
    ok(isOversizeMessage({ content: 'look', images: new Array(300).fill('data:image/png;base64,AAAA') }), '300 images alone cross the line');
    ok(!isOversizeMessage({ content: 'look', images: ['data:image/png;base64,AAAA'] }), 'one image does not');

    // 🔴 The STORED tool exchange is not priced: a request replays it through
    // boundReplayToolResults, so a long agentic turn is cheap even when its stored
    // copy is enormous. Pricing it would flag every busy turn as "oversize".
    const agentic = {
        content: '⚙ `read_file` — ok',
        replayTurns: [{ role: 'tool', tool_name: 'read_file', content: 'r'.repeat(900_000) }] as ChatTurn[],
    };
    ok(!isOversizeMessage(agentic), 'a short message with a huge STORED tool exchange is not oversize');
}

// ── 2. The picker: the owner's scenario + the unchanged regular rule ────────
{
    // THE REPORT: a paste, the user hits Stop (the engine keeps the reply as
    // "_Stopped._"), then Compact. Two messages — nowhere near the old minimum.
    const stopped = [m('u1', 'user', HUGE), m('a1', 'assistant', '_Stopped._')];
    eq(pickCompactionTarget(stopped, null), { upToIndex: 1 }, '🔴 a stopped 800k-char paste IS compactable now');

    // …and the same two messages with an ordinary paste still say "nothing" — the
    // exception is for oversize messages only.
    const ordinary = [m('u1', 'user', BIG), m('a1', 'assistant', '_Stopped._')];
    eq(pickCompactionTarget(ordinary, null), null, 'a 100k-char message in a short chat is still "nothing to compact"');
    eq(pickCompactionTarget([], null), null, 'an empty chat is still nothing');
    eq(pickCompactionTarget([m('u1', 'user')], null), null, 'a one-message chat is still nothing');

    // The regular rule, untouched: 12 short messages → upTo = 12 - 1 - 6 = 5.
    eq(pickCompactionTarget(chat(12), null), { upToIndex: 5 }, 'the ordinary 12-message target is unchanged');
    eq(pickCompactionTarget(chat(8), null), null, 'and an 8-message chat is still too short');

    // INSIDE the protected window of a longer chat: 10 messages, the paste is #6
    // (a user turn in the newest 6). Regular rule alone → 3; the exception reaches
    // past it to the assistant that answered the paste.
    const recent = chat(10, { 6: HUGE });
    eq(pickCompactionTarget(chat(10), null), { upToIndex: 3 }, 'sanity: without the paste the 10-message target is 3');
    eq(
        pickCompactionTarget(recent, null),
        { upToIndex: 7 },
        '🔴 a paste inside the newest-6 window is covered, through the assistant that answered it',
    );

    // When the regular rule already reaches past the paste, it wins (never SHORTER
    // than the ordinary pass would have been).
    eq(pickCompactionTarget(chat(12, { 2: HUGE }), null), { upToIndex: 5 }, 'an older paste is covered by the ordinary target');

    // Several oversize messages → the NEWEST one decides, so all of them are covered.
    eq(
        pickCompactionTarget(chat(10, { 2: HUGE, 6: HUGE }), null),
        { upToIndex: 7 },
        'two pastes → the anchor sits after the newest',
    );
}

// ── 3. Where the anchor may land ────────────────────────────────────────────
{
    // An unanswered trailing USER paste has no assistant boundary to cut on —
    // anchoring on it would leave the replay opening with an assistant turn.
    eq(
        pickCompactionTarget([m('u1', 'user'), m('a1', 'assistant'), m('u2', 'user', HUGE)], null),
        null,
        '🔴 a trailing oversize user message nobody answered is never an anchor',
    );

    // An oversize ASSISTANT message is its own anchor.
    eq(
        pickCompactionTarget([m('u1', 'user'), m('a1', 'assistant', HUGE)], null),
        { upToIndex: 1 },
        'an oversize assistant message (a huge reply) is its own anchor',
    );

    // The reply may be followed by engine notice cards (assistant-role): take the
    // whole run so the replay after the anchor still opens on a user turn.
    const withNotices = [
        m('u1', 'user', HUGE),
        m('a1', 'assistant', '_Stopped._'),
        m('n1', 'assistant', ''),
        m('u2', 'user', 'carry on'),
        m('a2', 'assistant', 'ok'),
    ];
    eq(pickCompactionTarget(withNotices, null), { upToIndex: 2 }, 'the anchor is the END of the assistant run after the paste');
    ok(withNotices[(pickCompactionTarget(withNotices, null)?.upToIndex ?? 0) + 1].role === 'user', 'so the replay opens on a user turn');

    // A prior compaction: messages it covers are ignored, new ones after it count.
    const covered = chat(4, { 0: HUGE });
    const prior = { summary: 'S', upToMessageId: 'a1', messagesCompacted: 2, createdAt: 1 };
    eq(pickCompactionTarget(covered, prior), null, 'a paste the existing summary already covers is not compacted again');
    const fresh = chat(6, { 4: HUGE });
    eq(pickCompactionTarget(fresh, prior), { upToIndex: 5 }, 'a NEW paste after the existing anchor is compactable');
    eq(
        pickCompactionTarget(chat(6, { 4: HUGE }), { ...prior, upToMessageId: 'gone' }),
        { upToIndex: 5 },
        'an unresolvable anchor (edit/rewind) is ignored and the paste is still found',
    );

    // Compacting the paste does not trap the chat in a loop: once the anchor is past
    // it, an ordinary short chat is back to "nothing".
    const after = { summary: 'S', upToMessageId: 'a1', messagesCompacted: 2, createdAt: 2 };
    eq(pickCompactionTarget([m('u1', 'user', HUGE), m('a1', 'assistant'), m('u2', 'user'), m('a2', 'assistant')], after), null, 'after the pass there is nothing left to compact');
}

// ── 4. The summarization request ────────────────────────────────────────────
{
    const messages = [m('u1', 'user', HUGE), m('a1', 'assistant', '_Stopped._')];
    const request = buildCompactionRequest(messages, null, 0, 1);
    const transcript = request[1].content;

    ok(transcript.includes(PASTE_HEAD), 'the paste HEAD reaches the summarizer');
    ok(transcript.includes(PASTE_TAIL), '🔴 the paste TAIL reaches it too — the question is usually at the end');
    ok(!transcript.includes(PASTE_MIDDLE), 'the bulky middle is clipped away');
    ok(transcript.includes('characters omitted]'), 'the cut states how much was left out (counted marker)');
    ok(
        transcript.includes(`of ${HUGE.length} characters omitted`),
        "and the marker carries the message's true size, so the summary can say how big it was",
    );
    ok(transcript.includes('### User (a very long message'), 'the transcript labels the paste as a very long message');
    ok(transcript.includes('### Assistant\n_Stopped._'), 'ordinary messages keep their plain label');
    // Far more than the ordinary 4k clip, still bounded.
    ok(transcript.length > 20_000, `the paste gets a large slice (${transcript.length} chars), not the 4k ordinary clip`);
    ok(transcript.length < 70_000, `…but a bounded one (${transcript.length} chars) — this is summary input, not a replay`);
    ok(request[0].content.includes('middle truncated'), 'the compactor is told what a truncation marker means (and not to guess the middle)');

    // Ordinary messages are unchanged: still the 4k clip and the UNcounted marker.
    const plain = buildCompactionRequest([m('u1', 'user', BIG), m('a1', 'assistant', 'ok')], null, 0, 1)[1].content;
    ok(plain.includes('…[middle truncated]…'), 'an ordinary long message keeps the original marker');
    ok(!plain.includes('characters omitted'), '…and is not mistaken for an oversize one');
    ok(!plain.includes('a very long message'), '…and gets no oversize label');
    ok(plain.length < 8_000, `…and is still clipped to ~4k (${plain.length} chars)`);

    // A small summarizing model (4k window) must still get a request it can read.
    const tiny = buildCompactionRequest(messages, null, 0, 1, 4096)[1].content;
    ok(tiny.length < 9_000, `a 4k-window summarizer gets a small request (${tiny.length} chars)`);
    ok(tiny.includes(PASTE_HEAD) && tiny.includes(PASTE_TAIL), '…that still carries the paste head and tail');

    // 🔴 The length cap drops the OLDEST chunks first — and the paste is the oldest
    // thing here. It must not be the one that goes: it is why the pass exists.
    const toolTurns: ChatTurn[] = [{ role: 'tool', tool_name: 'read_file', content: 'z'.repeat(2_000) }];
    const busy: Array<{ role: 'user' | 'assistant'; content: string; replayTurns?: ChatTurn[] }> = [
        { role: 'user', content: HUGE },
        { role: 'assistant', content: '_Stopped._' },
    ];
    for (let i = 0; i < 40; i += 1) {
        busy.push({ role: 'user', content: `later question ${i} ${'q'.repeat(3_000)}` });
        busy.push({ role: 'assistant', content: `later answer ${i} ${'a'.repeat(3_000)}`, replayTurns: toolTurns });
    }
    const crowded = buildCompactionRequest(busy, null, 0, busy.length - 1, 30_000)[1].content;
    ok(crowded.includes(PASTE_HEAD) && crowded.includes(PASTE_TAIL), '🔴 the paste survives the oldest-first drop');
    ok(crowded.includes('were omitted for length'), 'and the ordinary messages were the ones dropped (and acknowledged)');
    ok(!/earliest \d+ messages/.test(crowded), '…without claiming they were the EARLIEST (the paste, older than all of them, was kept)');

    // Exactly one dropped message reads as a sentence, not "1 messages were". Two 3.9k-char messages against a
    // 2.5k-token window (4.4k chars of room) force exactly one drop.
    const oneOver = buildCompactionRequest(
        [{ role: 'user', content: 'a'.repeat(3_900) }, { role: 'assistant', content: 'b'.repeat(3_900) }],
        null,
        0,
        1,
        2_500,
    )[1].content;
    ok(/\(1 message was omitted for length\)/.test(oneOver), 'exactly one dropped message reads "1 message was omitted for length"');
    ok(/\(\d+ messages were omitted for length\)/.test(crowded), '…and many read "N messages were omitted for length"');

    // The "only its beginning and end are shown" claim is made only when something WAS cut: a message that is
    // oversize on its IMAGES alone shows its short text in full.
    const imageOnly = buildCompactionRequest(
        [
            { role: 'user', content: 'what is wrong in these screenshots?', images: new Array(300).fill('data:image/png;base64,AAAA') },
            { role: 'assistant', content: 'ok' },
        ],
        null,
        0,
        1,
    )[1].content;
    ok(imageOnly.includes('### User (a very long message'), 'an image-heavy message is still labelled as a very long one');
    ok(!imageOnly.includes('only its beginning and end are shown'), '…but is not claimed to be cut when its text was shown in full');
    ok(imageOnly.includes('what is wrong in these screenshots?'), '…and its text is intact');
    ok(transcript.includes('only its beginning and end are shown'), 'a text-driven oversize message that WAS cut says so');
    ok(crowded.length <= 30_000 * 0.5 * 3.5 + 6_000, `the whole request still honours the summarizer's window (${crowded.length} chars)`);

    // The prior summary is still chained in for a paste that arrives later.
    const chained = buildCompactionRequest(
        [m('u1', 'user'), m('a1', 'assistant'), m('u2', 'user', HUGE), m('a2', 'assistant')],
        { summary: 'EARLIER-FACT', upToMessageId: 'a1', messagesCompacted: 2, createdAt: 1 },
        2,
        3,
    )[1].content;
    ok(chained.includes('EARLIER-FACT') && chained.includes(PASTE_HEAD), 'cumulative: prior summary + the new paste in one request');
}

// ── 5. Source-level contract ────────────────────────────────────────────────
{
    ok(useChatTs.includes('OVERSIZE_MESSAGE_TOKENS'), 'useChat imports the line (the notice copy derives from it)');
    ok(useChatTs.includes('too short for a summary'), 'the notice still explains the ordinary refusal');
    ok(
        /exception is a single message over \$\{Math\.round\(OVERSIZE_MESSAGE_TOKENS \/ 1000\)\}k tokens/.test(useChatTs),
        'and now names the exception, so "too short" is never the whole story',
    );
    ok(gaugeTsx.includes('or one very large message'), 'the gauge hint says a single large message can be compacted');
    ok(
        useChatTs.includes('!pickCompactionTarget(convo.messages, convo.compaction)'),
        'manual compaction still decides "nothing" through the ONE shared picker, before any model call',
    );
    ok(agentsMd.includes('OVERSIZE_MESSAGE_TOKENS'), 'AGENTS.md documents the oversize-message exception');
    ok(agentsMd.includes('compactionOversize.test.ts'), 'and points at this guard');
}

console.log(`compactionOversize.test — ${n} checks OK`);
