// The display-only tail's parser (lib/tailPreview.ts). It sits between SQLite and the pane's
// first paint, so it must be strict: a tail that is only half valid is rejected whole rather than
// painted, and "nothing to preview" must read as "no preview", never as an empty chat.
//
// Run: npx tsx src/lib/tailPreview.test.ts

import assert from 'node:assert/strict';
import { TAIL_MAX_BYTES, TAIL_MAX_MESSAGES, earlierCount, parseTailSnapshot } from './tailPreview';

let n = 0;
const ok = (cond: unknown, msg: string): void => {
    assert.ok(cond, msg);
    n += 1;
};
const eq = <T,>(actual: T, expected: T, msg: string): void => {
    assert.deepEqual(actual, expected, msg);
    n += 1;
};

const msg = (id: string, role: 'user' | 'assistant' = 'user', extra: Record<string, unknown> = {}) => ({ id, role, content: `body ${id}`, ...extra });
const payload = (value: unknown): string => JSON.stringify(value);

// ── a well-formed payload (exactly what db_get_tail returns) ─────────────────
{
    const tail = parseTailSnapshot(payload({ total: 40, startSeq: 38, messages: [msg('a'), msg('b', 'assistant')] }));
    ok(tail !== null, 'a valid payload parses');
    eq(tail!.total, 40, 'total is the whole conversation\'s message count');
    eq(tail!.messages.length, 2, 'the tail keeps its messages, in order');
    eq((tail!.messages[1] as { id: string }).id, 'b', 'oldest first, newest last');
    eq(earlierCount(tail!), 38, 'earlierCount is what the full read will still add above the tail');
}
{
    // The real shape carries far more than id/role/content — all of it must survive untouched.
    const rich = msg('x', 'assistant', { thinking: 't', turnSummary: { toolCalls: 3 }, images: ['data:image/png;base64,AA=='], plan: { steps: [] } });
    const tail = parseTailSnapshot(payload({ total: 1, startSeq: 0, messages: [rich] }));
    eq(tail!.messages[0], rich, 'every field of a message survives the parse');
}
{
    const whole = parseTailSnapshot(payload({ total: 2, startSeq: 0, messages: [msg('a'), msg('b', 'assistant')] }));
    eq(earlierCount(whole!), 0, 'a tail that is the whole conversation has nothing above it');
}

// ── "no preview" cases: all null, never a throw ──────────────────────────────
{
    eq(parseTailSnapshot(null), null, 'null (missing row) → no preview');
    eq(parseTailSnapshot(undefined), null, 'undefined → no preview');
    eq(parseTailSnapshot(''), null, 'empty string → no preview');
    eq(parseTailSnapshot('not json {'), null, 'malformed JSON → no preview');
    eq(parseTailSnapshot('[]'), null, 'an array is not a tail');
    eq(parseTailSnapshot('"text"'), null, 'a bare string is not a tail');
    eq(parseTailSnapshot(payload({ total: 0, startSeq: 0, messages: [] })), null, 'an EMPTY tail is "no preview", not "an empty chat" (old-format rows have no message rows)');
    eq(parseTailSnapshot(payload({ startSeq: 0, messages: [msg('a')] })), null, 'missing total → rejected');
    eq(parseTailSnapshot(payload({ total: 'many', messages: [msg('a')] })), null, 'non-numeric total → rejected');
    eq(parseTailSnapshot(payload({ total: Number.NaN, messages: [msg('a')] })), null, 'NaN total serialises to null → rejected');
    eq(parseTailSnapshot(payload({ total: 1, messages: 'nope' })), null, 'messages must be an array');
    eq(parseTailSnapshot(payload({ total: 1 })), null, 'missing messages → rejected');
}

// ── one bad message poisons the WHOLE tail (never paint half of it) ──────────
{
    eq(parseTailSnapshot(payload({ total: 3, messages: [msg('a'), 7, msg('b')] })), null, 'a non-object entry rejects the tail');
    eq(parseTailSnapshot(payload({ total: 3, messages: [msg('a'), null] })), null, 'a null entry rejects the tail');
    eq(parseTailSnapshot(payload({ total: 3, messages: [msg('a'), [msg('b')]] })), null, 'a nested array entry rejects the tail');
    eq(parseTailSnapshot(payload({ total: 2, messages: [msg('a'), { id: 'b', role: 'system', content: 'x' }] })), null, 'a role outside user/assistant rejects the tail');
    eq(parseTailSnapshot(payload({ total: 2, messages: [msg('a'), { role: 'assistant', content: 'x' }] })), null, 'a message with no id rejects the tail (the pane keys on it)');
    eq(parseTailSnapshot(payload({ total: 2, messages: [msg('a'), { id: '', role: 'assistant', content: 'x' }] })), null, 'an empty id rejects the tail');
    eq(parseTailSnapshot(payload({ total: 2, messages: [msg('a'), { id: 5, role: 'assistant', content: 'x' }] })), null, 'a non-string id rejects the tail');
}

// ── total must be consistent with what was sent ──────────────────────────────
{
    eq(parseTailSnapshot(payload({ total: 1, messages: [msg('a'), msg('b')] })), null, 'total < messages.length is a lie → rejected');
    ok(parseTailSnapshot(payload({ total: 2, messages: [msg('a'), msg('b')] })) !== null, 'total == messages.length is fine');
    eq(earlierCount({ messages: [1, 2, 3], total: 2 }), 0, 'earlierCount never goes negative');
}

// ── the budgets stay "first paint" sized ─────────────────────────────────────
{
    ok(TAIL_MAX_MESSAGES >= 6 && TAIL_MAX_MESSAGES <= 40, `the tail asks for a screen of context, not a transcript (${TAIL_MAX_MESSAGES} messages)`);
    ok(TAIL_MAX_BYTES >= 100_000 && TAIL_MAX_BYTES <= 2_000_000, `…and a bounded payload (${TAIL_MAX_BYTES} bytes) — it is the thing that must be instant`);
}

console.log(`tailPreview: ${n} assertions passed.`);
