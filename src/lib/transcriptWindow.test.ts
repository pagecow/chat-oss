// The rendering window's arithmetic (lib/transcriptWindow.ts). Pure: no DOM needed.
//
// What these pin, in the order a user hits them:
//   • FIRST PAINT mounts the tail only — a 600-message chat must not mount 600 messages —
//     yet never FEWER than minUnits, and a short conversation is mounted whole.
//   • EVERY "show earlier" step makes progress and terminates at 0, so the scroll-up
//     loop can never spin or stall.
//   • The window FOLLOWS ITS ANCHOR when the list regroups, and re-seeds when the anchor
//     is gone (a rollback), instead of pointing at the wrong turn.
//   • A hidden pane (height 0) never unrolls the history.
//
// Run: npx tsx src/lib/transcriptWindow.test.ts

import assert from 'node:assert/strict';
import {
    IMAGE_WEIGHT,
    MESSAGE_BASE_WEIGHT,
    MESSAGE_WINDOW,
    TURN_WINDOW,
    anchoredScrollTop,
    expandedWindowStart,
    initialWindowStart,
    messageWeight,
    resolveWindowStart,
    turnWeight,
    wantsEarlier,
    type WindowPolicy,
} from './transcriptWindow';

let n = 0;
const ok = (cond: unknown, msg: string): void => {
    assert.ok(cond, msg);
    n += 1;
};
const eq = <T,>(actual: T, expected: T, msg: string): void => {
    assert.deepEqual(actual, expected, msg);
    n += 1;
};

const flat = (count: number, weight: number): number[] => Array.from({ length: count }, () => weight);

// ── messageWeight / turnWeight ───────────────────────────────────────────────
{
    eq(messageWeight({ content: '' }), MESSAGE_BASE_WEIGHT, 'an empty message still costs its frame');
    eq(messageWeight({ content: 'x'.repeat(1000) }), MESSAGE_BASE_WEIGHT + 1000, 'weight grows with the characters markdown must parse');
    eq(
        messageWeight({ content: 'hi', images: ['a', 'b'] }),
        MESSAGE_BASE_WEIGHT + 2 + 2 * IMAGE_WEIGHT,
        'each image adds a flat price',
    );
    eq(messageWeight({}), MESSAGE_BASE_WEIGHT, 'a message with no content/images does not throw');
    eq(
        messageWeight({ content: 'a', images: null }),
        MESSAGE_BASE_WEIGHT + 1,
        'null images are read as none (stored rows carry null as often as undefined)',
    );
    eq(
        turnWeight([{ content: 'aa' }, { content: 'bbb', images: ['i'] }]),
        2 * MESSAGE_BASE_WEIGHT + 5 + IMAGE_WEIGHT,
        'a turn weighs the sum of its messages',
    );
    eq(turnWeight([]), 0, 'an empty turn weighs nothing');
}

// ── initialWindowStart ───────────────────────────────────────────────────────
{
    eq(initialWindowStart([], TURN_WINDOW), 0, 'an empty transcript has nothing to window');
    eq(initialWindowStart([5_000], TURN_WINDOW), 0, 'one unit is mounted whole');
    eq(initialWindowStart(flat(3, 1_000), TURN_WINDOW), 0, 'fewer units than minUnits mount whole');

    // 300 ordinary turns (~2k chars each = 600k chars): only the tail mounts.
    const long = flat(300, 2_000);
    const start = initialWindowStart(long, TURN_WINDOW);
    ok(start > 0, 'a long transcript does not mount from the top');
    const mounted = long.length - start;
    ok(mounted >= TURN_WINDOW.minUnits, 'at least minUnits mount');
    ok(mounted <= TURN_WINDOW.maxInitialUnits, 'never more than maxInitialUnits');
    const weight = long.slice(start).reduce((a, b) => a + b, 0);
    ok(weight >= TURN_WINDOW.initialWeight, 'the mounted tail reaches the weight budget');
    ok(weight - long[start] < TURN_WINDOW.initialWeight, 'and not one unit more than needed (minimal tail)');

    // Heavy units: the weight budget is met by the minimum count (never FEWER than minUnits).
    const heavy = flat(50, 80_000);
    eq(initialWindowStart(heavy, TURN_WINDOW), 50 - TURN_WINDOW.minUnits, 'huge turns still show minUnits of context');

    // Featherweight units: capped so a flood of tiny messages cannot mount everything.
    const tiny = flat(500, 10);
    eq(initialWindowStart(tiny, TURN_WINDOW), 500 - TURN_WINDOW.maxInitialUnits, 'maxInitialUnits caps a flood of tiny units');

    // Mixed: the newest units are the ones that count.
    const mixed = [...flat(100, 100), 40_000];
    eq(initialWindowStart(mixed, TURN_WINDOW), 101 - TURN_WINDOW.minUnits, 'one huge newest unit + minUnits of context');

    // The Kanban (single-message) policy keeps a larger floor.
    const msgs = flat(200, 1_200);
    ok(msgs.length - initialWindowStart(msgs, MESSAGE_WINDOW) >= MESSAGE_WINDOW.minUnits, 'message policy honours its own floor');
}

// ── expandedWindowStart ──────────────────────────────────────────────────────
{
    const w = flat(300, 2_000);
    let start = initialWindowStart(w, TURN_WINDOW);
    let steps = 0;
    while (start > 0) {
        const next = expandedWindowStart(w, start, TURN_WINDOW);
        ok(next < start, `step ${steps + 1} makes progress (${start} → ${next})`);
        ok(start - next <= TURN_WINDOW.maxStepUnits, 'a step never exceeds maxStepUnits');
        start = next;
        steps += 1;
        ok(steps < 300, 'the loop terminates');
    }
    eq(start, 0, 'repeated steps reach the very top');
    eq(expandedWindowStart(w, 0, TURN_WINDOW), 0, 'at the top a step is a no-op');
    eq(expandedWindowStart([], 0, TURN_WINDOW), 0, 'an empty list is a no-op');
    eq(expandedWindowStart(w, 2, TURN_WINDOW), 0, 'a step near the top clamps at 0 (never negative)');
    eq(expandedWindowStart(w, 9_999, TURN_WINDOW), expandedWindowStart(w, 300, TURN_WINDOW), 'an out-of-range start is clamped to the list length');

    // A step through heavy units still moves by at least minStepUnits.
    const heavy = flat(60, 90_000);
    eq(expandedWindowStart(heavy, 60, TURN_WINDOW), 60 - TURN_WINDOW.minStepUnits, 'minStepUnits is the floor for heavy units');
    // …and tiny units are capped by maxStepUnits.
    eq(expandedWindowStart(flat(500, 5), 500, TURN_WINDOW), 500 - TURN_WINDOW.maxStepUnits, 'maxStepUnits is the ceiling for tiny units');
}

// ── a custom policy is honoured (the numbers are not baked in) ───────────────
{
    const tight: WindowPolicy = { ...TURN_WINDOW, initialWeight: 1, minUnits: 1, maxInitialUnits: 2, stepWeight: 1, minStepUnits: 1, maxStepUnits: 1 };
    eq(initialWindowStart(flat(10, 500), tight), 9, 'initial = 1 unit under a 1-unit policy');
    eq(expandedWindowStart(flat(10, 500), 9, tight), 8, 'step = 1 unit under a 1-unit policy');
}

// ── resolveWindowStart ───────────────────────────────────────────────────────
{
    const keys = ['a', 'b', 'c', 'd'];
    eq(resolveWindowStart(keys, 'c'), 2, 'an exact key resolves to its index');
    eq(resolveWindowStart(keys, 'zz'), -1, 'an unknown key reports -1 so the caller re-seeds');
    eq(resolveWindowStart([], 'a'), -1, 'an empty list reports -1');

    // Regrouping: the window began on message "m5", which used to start a turn and now
    // sits inside the previous one (a hidden wake message stopped splitting turns).
    const members: Record<number, string[]> = { 0: ['m1', 'm2'], 1: ['m3', 'm4', 'm5'], 2: ['m6'] };
    const regrouped = ['m1', 'm3', 'm6'];
    eq(resolveWindowStart(regrouped, 'm5', (i) => members[i] ?? []), 1, 'the unit that now CONTAINS the anchor wins');
    eq(resolveWindowStart(regrouped, 'm9', (i) => members[i] ?? []), -1, 'an anchor in no unit is gone');
    eq(resolveWindowStart(regrouped, 'm3', (i) => members[i] ?? []), 1, 'exact match is preferred over member search');
}

// ── wantsEarlier ─────────────────────────────────────────────────────────────
{
    const base = { start: 40, scrollTop: 100, clientHeight: 800, policy: TURN_WINDOW };
    ok(wantsEarlier(base), 'near the top with earlier units → mount another step');
    ok(!wantsEarlier({ ...base, scrollTop: TURN_WINDOW.prefetchPx }), 'at exactly the prefetch distance → not yet');
    ok(!wantsEarlier({ ...base, scrollTop: 50_000 }), 'far from the top → no');
    ok(!wantsEarlier({ ...base, start: 0 }), 'nothing earlier to mount → no');
    ok(!wantsEarlier({ ...base, clientHeight: 0 }), 'a hidden pane (height 0) must never unroll the history');
    ok(!wantsEarlier({ ...base, clientHeight: Number.NaN }), 'an unmeasured pane is treated as hidden');
}

// ── anchoredScrollTop ────────────────────────────────────────────────────────
{
    eq(anchoredScrollTop({ scrollTop: 300, scrollHeight: 5_000 }, 7_200), 2_500, 'content added above pushes scrollTop down by exactly that much');
    eq(anchoredScrollTop({ scrollTop: 0, scrollHeight: 4_000 }, 4_000), 0, 'nothing added → unchanged');
    // The invariant that matters: the distance from the bottom is preserved.
    const before = { scrollTop: 740, scrollHeight: 6_100 };
    const clientHeight = 900;
    const afterHeight = 9_650;
    const after = anchoredScrollTop(before, afterHeight);
    eq(afterHeight - after - clientHeight, before.scrollHeight - before.scrollTop - clientHeight, 'distance from the bottom is invariant');
}

console.log(`transcriptWindow: ${n} assertions passed.`);
