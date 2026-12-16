// The render-phase half of useTranscriptWindow, exercised through react-dom/server (effects do not
// run there, which is exactly what is wanted: what the FIRST paint mounts is a pure function of
// the inputs). The scroll-driven half — stepping up, anchoring, the bottom — needs a real layout
// engine and is covered by scripts/e2e-long-conversation.mjs against the built bundle.
//
// What matters here, in the order a user meets it:
//   • a LONG transcript mounts only its tail, and says how much it is holding back;
//   • a SHORT one mounts whole and never offers "earlier messages";
//   • the window is a SUFFIX — the newest unit is always mounted, in order;
//   • the choice depends on the weights, not just the count.
//
// Run: npx tsx src/lib/useTranscriptWindow.test.ts

import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { useTranscriptWindow } from './useTranscriptWindow';
import { MESSAGE_WINDOW, TURN_WINDOW, type WindowPolicy } from './transcriptWindow';

let n = 0;
const ok = (cond: unknown, msg: string): void => {
    assert.ok(cond, msg);
    n += 1;
};
const eq = <T,>(actual: T, expected: T, msg: string): void => {
    assert.deepEqual(actual, expected, msg);
    n += 1;
};

interface Unit {
    id: string;
    weight: number;
}
const units = (count: number, weight: number): Unit[] => Array.from({ length: count }, (_, i) => ({ id: `u${i}`, weight }));

/** Render a probe through SSR and read back what the hook decided. */
const probe = (list: Unit[], policy: WindowPolicy, resetKey: string | null = 'conv-1') => {
    let seen: { ids: string[]; hidden: number } | null = null;
    const Probe = () => {
        const w = useTranscriptWindow<Unit>({
            units: list,
            keyOf: (u) => u.id,
            weightOf: (u) => u.weight,
            resetKey,
            scrollRef: { current: null },
            policy,
        });
        seen = { ids: w.visible.map((u) => u.id), hidden: w.hiddenCount };
        return createElement('div', null, w.visible.map((u) => createElement('i', { key: u.id }, u.id)));
    };
    const html = renderToStaticMarkup(createElement(Probe));
    return { ...seen!, html };
};

// A long transcript mounts only its tail.
{
    const list = units(300, 2_000);
    const { ids, hidden, html } = probe(list, TURN_WINDOW);
    ok(ids.length < 30, `300 turns → only the tail mounts (${ids.length})`);
    eq(hidden, 300 - ids.length, 'hiddenCount is exactly what is held back');
    eq(ids[ids.length - 1], 'u299', 'the NEWEST unit is always mounted');
    eq(ids, list.slice(300 - ids.length).map((u) => u.id), 'the window is a contiguous SUFFIX, in order');
    ok(!html.includes('>u0<') && html.includes('>u299<'), 'the markup contains the tail and not the head');
}

// A short transcript mounts whole.
{
    const { ids, hidden } = probe(units(3, 1_000), TURN_WINDOW);
    eq(ids, ['u0', 'u1', 'u2'], 'a short transcript is mounted whole');
    eq(hidden, 0, '…and nothing is held back');
    eq(probe([], TURN_WINDOW), { ids: [], hidden: 0, html: '<div></div>' }, 'an empty transcript is fine');
}

// The weight budget, not just the count, decides.
{
    const heavy = probe(units(40, 60_000), TURN_WINDOW);
    eq(heavy.ids.length, TURN_WINDOW.minUnits, 'huge turns: only minUnits mount (their weight alone fills the budget)');
    const light = probe(units(20, 50), TURN_WINDOW);
    eq(light.ids.length, 20, '20 featherweight turns fit under both the weight budget and the unit cap → mounted whole');
    const lighter = probe(units(500, 10), TURN_WINDOW);
    eq(lighter.ids.length, TURN_WINDOW.maxInitialUnits, 'a flood of tiny units is capped at maxInitialUnits');
}

// The per-surface policies.
{
    const turns = probe(units(200, 1_500), TURN_WINDOW);
    const messages = probe(units(200, 1_500), MESSAGE_WINDOW);
    ok(messages.ids.length >= MESSAGE_WINDOW.minUnits, 'Kanban (message units) honours its own floor');
    ok(turns.ids.length > 0 && messages.ids.length > 0, 'both policies mount something');
}

// Strict-mode / re-render stability: the same inputs choose the same window.
{
    const list = units(120, 2_500);
    eq(probe(list, TURN_WINDOW).ids, probe(list, TURN_WINDOW).ids, 'the first-paint window is deterministic');
}

console.log(`useTranscriptWindow: ${n} assertions passed.`);
