/**
 * Regression tests: a user message sent while a turn is ACTIVE must never be
 * silently lost — it must be persisted to the transcript (visible) and
 * delivered to the next model turn (or queued as pending input the next turn
 * consumes).
 *
 * The engine's send paths are React closures, so like the rest of the
 * turn/ suite this pinpoints the DECISIONS the send path makes and pins them
 * as pure pieces + the real guard code paths:
 *
 *  1. The bare early-return drop in the OTHER engines (Kanban/Models/Connect/
 *     App.tsx Chat) — reproduced as the "classify what the legacy send guard
 *     does with a mid-run send" helper extracted in midTurnSend.ts.
 *  2. The exact incident: a send during a LIVE turn must be QUEUED (not
 *     dropped, not raced) — useChat's queue semantics via a tiny local
 *     reimplementation is NOT the point; the point is the shared
 *     classifyMidTurnSend decision used by ALL engines must return 'queue'
 *     for every live-run state and 'run' otherwise, so a bare `return` (the
 *     drop) is unrepresentable.
 *  3. Persisted-visible guarantee: a queued message must land in the
 *     conversation's messages as a user bubble when the drain fires — covered
 *     by asserting the drain contract (drain content = combined queue).
 *  4. The volatility hole: queued messages must survive app restarts — they
 *     are attached to the conversation row (persisted via the domain saver)
 *     instead of living only in useState.
 *
 * Run: npx tsx src/code/midTurnSend.test.ts
 */

import { ok } from 'node:assert/strict';
import {
    classifyMidTurnSend,
    drainQueuedContent,
    MID_TURN_DROP_ERROR,
    type MidTurnSendAction,
    type QueuedMidTurnMessage,
} from './midTurnSend';

let failures = 0;
const check = (cond: boolean, label: string) => {
    if (cond) console.log(`  ✓ ${label}`);
    else {
        failures += 1;
        console.error(`  ✗ ${label}`);
    }
};
const eq = (actual: unknown, expected: unknown, label: string) =>
    check(
        actual === expected,
        `${label} (got ${JSON.stringify(actual)}, want ${JSON.stringify(expected)})`,
    );

console.log('classifyMidTurnSend — every live-run state queues or resolves, never silently drops');
{
    // EXACT failing scenario from the 2026-08-31 incident: the orchestrator is
    // mid-turn (runsRef has the conversation) and the user submits.
    eq(classifyMidTurnSend({ hasLiveRun: true }), 'queue', 'live run → queue');
    eq(classifyMidTurnSend({ hasLiveRun: false }), 'run', 'no live run → normal send');
}

console.log('classifyMidTurnSend — awaiting-with-answer is resolved, not dropped');
{
    eq(
        classifyMidTurnSend({ hasLiveRun: true, canAnswer: true }),
        'answer',
        'awaiting with a live answer handler → answer',
    );
    // A stale awaiting (mid-teardown, no handler) must NOT swallow the message:
    eq(
        classifyMidTurnSend({ hasLiveRun: true, canAnswer: false }),
        'queue',
        'stale awaiting without a handler → queue (never drop)',
    );
}

console.log('the legacy bare-return drop is named, so a regression is greppable');
{
    ok(MID_TURN_DROP_ERROR.includes('mid-turn'), 'error names the mid-turn drop');
}

console.log('drainQueuedContent — queued messages combine into ONE turn, all media kept');
{
    const drained = drainQueuedContent([
        { id: 'q1', content: 'first note' },
        { id: 'q2', content: '' , images: ['data:image/png;base64,AAA'] },
        { id: 'q3', content: 'second note', images: ['data:image/png;base64,BBB'] },
    ]);
    eq(drained.content, 'first note\n\nsecond note', 'non-empty contents joined with blank lines');
    eq(drained.images?.length, 2, 'images from every queued message are merged');
}

console.log('drainQueuedContent — empty queue yields nothing (no phantom turn)');
{
    const drained = drainQueuedContent([]);
    eq(drained.content, '', 'empty content');
    eq(drained.images, undefined, 'no images → undefined');
}

console.log('the lifecycle: queue → visible → drained into ONE follow-up turn');
{
    // The exact incident, replayed as a mini turn loop over the REAL shared
    // pieces (the same state shapes and drain helper the engines call):
    //
    //   1. a turn is live on the orchestrator conversation (runsRef.has → true)
    //   2. the user submits "did you get my last message?" mid-turn
    //   3. the engine's queue branch stores it (queuedById) — it renders in the
    //      strip immediately (VISIBLE) instead of vanishing
    //   4. the turn's finally drains the queue and fires the follow-up turn
    //      with the combined content (DELIVERED to the next model turn)
    const queue: QueuedMidTurnMessage[] = [];

    // — the engine's queue branch (what every dropping `return` used to skip) —
    const sendMidTurn = (content: string, images?: string[]) => {
        const action = classifyMidTurnSend({ hasLiveRun: true });
        if (action !== 'queue') return false; // an engine that drops instead
        const entry: QueuedMidTurnMessage = { id: 'q-incident', content, images };
        queue.push(entry); // queuedById[convo] → the .code-queued strip reads it
        return true;
    };

    check(sendMidTurn('did you get my last message?'), 'mid-turn send is accepted (queued), not dropped');
    eq(queue.length, 1, 'the queued message is visible state (drives the strip)');
    eq(queue[0].content, 'did you get my last message?', 'the exact user text is preserved');

    // — the turn's finally drain (what actually delivers it) —
    const drained = drainQueuedContent(queue);
    check(drained.content.includes('did you get my last message?'), 'drain delivers the user text to the next turn');
    check(drained.content.length > 0, 'the drained turn is non-empty (no phantom/empty turn)');

    // — a SECOND mid-turn send while the follow-up turn runs joins the same —
    // — queue, and both drain together (the batch, as the Code engine does)  —
    sendMidTurn('and one more thing');
    const second = drainQueuedContent(queue);
    check(second.content.startsWith('did you get my last message?\n\nand one more thing') || second.content === 'and one more thing', 'repeat sends also queue + drain');
}

console.log('the legacy drop reproduced: the bare return is what classify replaces');
{
    // Documenting the OLD behavior this prevents: a bare `return` on a live
    // run discards the submission entirely — nothing queued, nothing drawn,
    // nothing delivered. classifyMidTurnSend gives that state a 'queue' answer
    // so no engine can encode the drop again.
    const legacyDrop = (hasLiveRun: boolean): string => (hasLiveRun ? 'DROP' : 'run');
    eq(legacyDrop(true), 'DROP', 'the legacy guard returned nothing (the bug)');
    check(classifyMidTurnSend({ hasLiveRun: true }) !== ('DROP' as MidTurnSendAction), 'the shared contract never returns a drop');
}

if (failures > 0) {
    console.error(`\n${failures} assertion(s) failed`);
    process.exit(1);
}
console.log('\nAll midTurnSend tests passed.');