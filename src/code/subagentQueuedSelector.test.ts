// Scoped unit test for the sub-agent queued-message selector
// (`selectSubagentQueued` in subagentQueuedSelector.ts).
//
// Run: npx tsx src/code/subagentQueuedSelector.test.ts
//
// This locks the invariant that backs the "queued message at the bottom of the
// sub-agent conversation view" feature: when the orchestrator relays a note to
// a RUNNING sub-agent via message_subagent, the engine queues it in
// queuedById[subId] (it can't start a second concurrent turn). That queued
// entry is NOT yet a real transcript message — it drains into a user turn once
// the sub-agent's current turn ends. Until then the SubAgentTranscript view
// shows it at the bottom, marked pending, via this selector. The three things
// that MUST hold:
//   1. only THIS sub-agent's queued entries are selected (a sibling sub-agent's
//      queue must NOT bleed into this view),
//   2. multiple queued entries come back in submission order (the engine appends
//      in order and the view renders them top-to-bottom), and
//   3. once the queue is drained — cleared to [] OR the key removed — the
//      selector returns nothing, so the pending card disappears (and the content
//      reappears above as a normal user message). This is the "queued →
//      processed" transition: the same content is never shown twice.

import { strict as assert } from 'node:assert';
import { selectSubagentQueued } from './subagentQueuedSelector';
import type { QueuedMessage } from './codeEngineTypes';

let passed = 0;
const eq = (actual: unknown, expected: unknown, label: string) => {
    assert.deepEqual(actual, expected, label);
    passed++;
};

const msg = (id: string, content: string): QueuedMessage => ({ id, content });

console.log('selectSubagentQueued — only this sub-agent’s queue is selected');
{
    const queuedById: Record<string, QueuedMessage[]> = {
        'sub-a': [msg('q1', 'use the existing helper')],
        'sub-b': [msg('q2', 'a different note for a sibling')],
    };
    // sub-a's view must see ONLY its own queued note, never sub-b's.
    eq(selectSubagentQueued(queuedById, 'sub-a'), [msg('q1', 'use the existing helper')], 'sub-a sees only its own queue');
    eq(selectSubagentQueued(queuedById, 'sub-b'), [msg('q2', 'a different note for a sibling')], 'sub-b sees only its own queue');
    // A sub-agent with no key at all sees nothing — never undefined.
    eq(selectSubagentQueued(queuedById, 'sub-c'), [], 'an unqueued sub-agent selects an empty list, not undefined');
}

console.log('selectSubagentQueued — multiple queued entries come back in order');
{
    // The engine appends queued messages in submission order; the view renders
    // them top-to-bottom, so the selector must preserve that order (no sort,
    // no reverse, no dedupe).
    const queuedById: Record<string, QueuedMessage[]> = {
        'sub-a': [msg('q1', 'first note'), msg('q2', 'second note'), msg('q3', 'third note')],
    };
    const got = selectSubagentQueued(queuedById, 'sub-a');
    eq(
        got.map((m) => m.content),
        ['first note', 'second note', 'third note'],
        'preserves submission order',
    );
}

console.log('selectSubagentQueued — once drained, nothing is selected (queued → processed)');
{
    // The transition the whole feature hinges on: while the sub-agent is
    // running, its queue is non-empty and the pending card shows. The moment
    // the turn's finally drains the queue, the engine sets queuedById[subId]
    // to [] (and may later drop the key entirely). Either way the selector
    // returns nothing — so the pending card disappears, and the same content
    // reappears ABOVE as a normal user message (never twice at once).
    const before: Record<string, QueuedMessage[]> = {
        'sub-a': [msg('q1', 'use the existing helper')],
    };
    eq(selectSubagentQueued(before, 'sub-a').length, 1, 'queued while running → 1 pending');

    const drainedToEmpty: Record<string, QueuedMessage[]> = { 'sub-a': [] };
    eq(selectSubagentQueued(drainedToEmpty, 'sub-a'), [], 'drained to [] → nothing selected');

    const drainedRemoved: Record<string, QueuedMessage[]> = {};
    eq(selectSubagentQueued(drainedRemoved, 'sub-a'), [], 'key removed → nothing selected');
}

console.log('selectSubagentQueued — returns a fresh empty array for a missing key (no shared reference)');
{
    // A subtle but real bug class: if the selector returned a module-level
    // shared `[]`, a caller mutating it would corrupt every other call. The
    // `?? []` idiom yields a fresh array literal each call, so two calls for
    // two different missing keys are independent objects.
    const empty = selectSubagentQueued({}, 'sub-x');
    empty.push(msg('injected', 'should not leak'));
    const again = selectSubagentQueued({}, 'sub-y');
    eq(again, [], 'a mutation on one missing-key result does not leak into another');
}

console.log(`\nsubagentQueuedSelector.test.ts — ${passed} passed`);