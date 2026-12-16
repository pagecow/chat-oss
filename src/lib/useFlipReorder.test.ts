// 🔴 THE SCROLL-IS-NOT-A-REORDER RULE.
//
// The owner reported, twice: "conversations still flash up and down while an ai
// agent is working if i scroll up or down in that section." The cause was in
// useFlipReorder: it stored `getBoundingClientRect().top` — a VIEWPORT
// coordinate — as each row's FLIP baseline. Scrolling shifts every row's
// viewport top by the scroll delta while nothing moves in the layout, so the
// next re-render measured that delta as a move and animated every row back from
// `translateY(delta)`. While an agent works there is a re-render every few
// hundred ms (status dots, token counts), so every scroll during a run flashed
// the whole list. Idle scrolling looked fine only because nothing re-rendered
// to trigger a measurement.
//
// The assertions below are the two halves of the rule:
//   • a PURE SCROLL must produce ZERO animated rows, and
//   • a REAL reorder must still animate.
// The first one fails against the old viewport-based measurement, which is what
// makes this a regression test rather than a restatement of the code.
//
// Run: npx tsx src/lib/useFlipReorder.test.ts

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { findScrollContainer, flipMoves, layoutTopOf, MAX_FLIP_DY, MIN_FLIP_DY } from './useFlipReorder';

let n = 0;
const ok = (cond: unknown, msg: string): void => {
    assert.ok(cond, msg);
    n += 1;
};
const eq = <T,>(actual: T, expected: T, msg: string): void => {
    assert.equal(actual, expected, msg);
    n += 1;
};

/** A sidebar of `count` 44px rows inside a scroll container whose box sits at
 *  viewport y=120. Returns the layout-space map the hook would store. */
const measure = (count: number, scrollTop: number, order?: string[]): Map<string, number> => {
    const containerTop = 120;
    const ids = order ?? Array.from({ length: count }, (_, i) => `c${i}`);
    const map = new Map<string, number>();
    ids.forEach((id, index) => {
        // What the DOM would report: layout slot, shifted up by the scroll, and
        // offset by where the container happens to sit in the viewport.
        const rowTop = containerTop + index * 44 - scrollTop;
        map.set(id, layoutTopOf(rowTop, containerTop, scrollTop));
    });
    return map;
};

// ── 1. 🔴 A PURE SCROLL ANIMATES NOTHING ───────────────────────────────────
// Same order, only the scroll position changed. This is the reported bug.
{
    const before = measure(12, 0);
    for (const scrollTop of [1, 40, 97, 150, 399, 1200]) {
        const after = measure(12, scrollTop);
        const moves = flipMoves(before, after);
        eq(
            moves.length,
            0,
            `scrolling by ${scrollTop}px must animate NOTHING — got ${moves.length} moved rows ` +
                `(dy=${moves.map((m) => m.dy).join(',')}). This is the "flashes up and down while ` +
                'an agent works if I scroll" bug: viewport-relative measurement reads a scroll as ' +
                'a reorder.',
        );
    }
}

// The layout position of a given row is genuinely scroll-invariant.
{
    const atTop = measure(6, 0);
    const scrolled = measure(6, 220);
    for (const id of atTop.keys()) {
        eq(scrolled.get(id), atTop.get(id), `row ${id}'s layout top must not change when scrolling`);
    }
}

// ── 2. A REAL REORDER STILL ANIMATES ───────────────────────────────────────
// Without this the fix could "pass" by animating nothing, ever.
{
    const before = measure(4, 0, ['a', 'b', 'c', 'd']);
    const after = measure(4, 0, ['b', 'a', 'c', 'd']); // a and b swap
    const moves = flipMoves(before, after);
    const byId = new Map(moves.map((m) => [m.id, m.dy]));
    eq(moves.length, 2, 'swapping two adjacent rows must animate exactly those two');
    eq(byId.get('a'), -44, 'row a moved down one slot, so it starts 44px above its new home');
    eq(byId.get('b'), 44, 'row b moved up one slot, so it starts 44px below its new home');
}

// A reorder that happens WHILE scrolling still animates only the real move —
// the two effects must not cancel or compound.
{
    const before = measure(4, 0, ['a', 'b', 'c', 'd']);
    const after = measure(4, 260, ['b', 'a', 'c', 'd']);
    const moves = flipMoves(before, after);
    const byId = new Map(moves.map((m) => [m.id, m.dy]));
    eq(moves.length, 2, 'a reorder during a scroll must still animate exactly the moved rows');
    eq(byId.get('a'), -44, 'the scroll must not be added to the real dy');
    eq(byId.get('b'), 44, 'the scroll must not be added to the real dy');
}

// ── 3. Thresholds ──────────────────────────────────────────────────────────
{
    const prev = new Map([['x', 0]]);
    eq(flipMoves(prev, new Map([['x', -0.4]])).length, 0, 'sub-pixel drift is not a move');
    eq(flipMoves(prev, new Map([['x', -MIN_FLIP_DY]])).length, 1, 'a 1px move animates');
    eq(flipMoves(prev, new Map([['x', -MAX_FLIP_DY]])).length, 1, 'a move at the cap animates');
    eq(
        flipMoves(prev, new Map([['x', -(MAX_FLIP_DY + 1)]])).length,
        0,
        'a move past the cap snaps instead of flying',
    );
}

// A row seen for the first time must not animate (nothing to animate from).
eq(flipMoves(new Map(), measure(3, 0)).length, 0, 'first sighting of a row animates nothing');

// A row that disappeared must not be reported.
{
    const before = measure(3, 0, ['a', 'b', 'c']);
    const after = measure(2, 0, ['a', 'c']);
    ok(
        flipMoves(before, after).every((m) => m.id !== 'b'),
        'a removed row must never appear in the move list',
    );
}

// ── 4. 🔴 The source must not regress to viewport coordinates ──────────────
// The pure functions above cannot catch someone re-introducing a raw
// `rect.top` baseline in the hook, which is precisely how this bug shipped.
{
    const src = readFileSync(join(dirname(fileURLToPath(import.meta.url)), 'useFlipReorder.ts'), 'utf8');
    ok(
        src.includes('layoutTopOf('),
        'the hook must route every measurement through layoutTopOf() — a raw ' +
            'getBoundingClientRect().top baseline is the scroll-flash bug.',
    );
    // 🔴 Must assert the hook reads the CONTAINER's scrollTop, not merely that
    // the identifier appears: a mutation testing this guard replaced the read
    // with `const scrollTop = 0`, which a bare /scrollTop/ match happily
    // accepted while restoring the exact bug.
    ok(
        /container\.scrollTop/.test(src),
        "the hook must read the scroll container's live scrollTop to normalize positions — " +
            'a constant (e.g. `const scrollTop = 0`) silently restores viewport-relative ' +
            'measurement and with it the scroll-flash bug.',
    );
    ok(
        /getBoundingClientRect\(\)\.top, containerTop, scrollTop/.test(src),
        'each row must be measured as layoutTopOf(rect.top, containerTop, scrollTop)',
    );
    // The old code stored DOMRects; positions are plain numbers now. A Map of
    // DOMRect is the shape that invited storing viewport coordinates.
    ok(
        !/useRef<Map<string,\s*DOMRect>>/.test(src),
        'positions must be stored as scroll-invariant numbers, not DOMRects',
    );
}

// ── 5. 🔴 PER-ROW scroll-container resolution (the pinned-section trap) ────
// The Code sidebar renders rows in TWO scroll contexts: the Pinned section
// sits OUTSIDE nav.code-projects (the scroller), project rows sit INSIDE it.
// Resolving ONE container from the FIRST row — a pinned row whenever any chat
// is pinned — made every project row measure against the window fallback, so
// scrolling the nav read as a reorder of the whole list. The owner has pinned
// chats, which is why the layoutTopOf fix never fixed their flash.
{
    // A fake element tree mirroring the real DOM: aside.code-sidebar and body
    // are overflow:hidden; nav.code-projects is overflow-y:auto.
    type FakeEl = { overflowY: string; parentElement: FakeEl | null };
    const nav: FakeEl = { overflowY: 'auto', parentElement: null };
    const sidebar: FakeEl = { overflowY: 'hidden', parentElement: null };
    const pinnedList: FakeEl = { overflowY: 'visible', parentElement: sidebar };
    const chats: FakeEl = { overflowY: 'visible', parentElement: nav };
    const pinnedRow: FakeEl = { overflowY: 'visible', parentElement: pinnedList };
    const projectRow: FakeEl = { overflowY: 'visible', parentElement: chats };
    const overflowOf = (el: unknown): string => (el as FakeEl).overflowY;
    const asEl = (el: FakeEl): HTMLElement => el as unknown as HTMLElement;

    eq(
        findScrollContainer(asEl(pinnedRow), overflowOf),
        null,
        'a pinned row (outside the scroller, overflow:hidden ancestors) resolves to the window fallback',
    );
    eq(
        findScrollContainer(asEl(projectRow), overflowOf),
        asEl(nav),
        'a project row inside nav.code-projects resolves to the nav',
    );

    // Measure the two rows against their OWN containers, then scroll the nav
    // by 120px: the project row's viewport top drops by 120 while the nav's
    // own rect stays put and its scrollTop rises by 120 — the layout position
    // must not move. The pinned row doesn't move at all.
    const before = new Map<string, number>([
        ['p1', layoutTopOf(100, 0, 0)], // pinned: window fallback
        ['c0', layoutTopOf(200, 150, 0)], // project: inside the nav
    ]);
    const after = new Map<string, number>([
        ['p1', layoutTopOf(100, 0, 0)],
        ['c0', layoutTopOf(80, 150, 120)],
    ]);
    eq(
        flipMoves(before, after).length,
        0,
        'scrolling the inner container must animate NOTHING when each row is measured against its OWN container',
    );

    // The OLD single-container behavior, for contrast: measuring the project
    // row with the FIRST row's (window) fallback turns the same scroll into a
    // 120px move for every project row — the reported flash.
    const oldWay = new Map<string, number>([
        ['p1', layoutTopOf(100, 0, 0)],
        ['c0', layoutTopOf(80, 0, 0)], // measured with scrollTop=0
    ]);
    eq(
        flipMoves(before, oldWay).length,
        1,
        'sanity: the single-container measurement DOES read the scroll as a move — that is the bug',
    );
}

// ── 6. 🔴 The source must resolve the container PER ROW ─────────────────────
// The pure functions above cannot catch someone re-introducing a
// first-row-only container resolution in the hook, which is precisely how the
// bug survived the layoutTopOf fix.
{
    const src = readFileSync(join(dirname(fileURLToPath(import.meta.url)), 'useFlipReorder.ts'), 'utf8');
    ok(
        !/firstRow/.test(src),
        'the hook must not resolve one scroll container from the first row — with pinned chats the ' +
            'first row is OUTSIDE the scroller and poisons every measurement with the window fallback.',
    );
    ok(
        /findScrollContainer\(row,/.test(src),
        'the hook must resolve the scroll container PER ROW (findScrollContainer(row, …)) inside the ' +
            'measurement loop — a single container for all rows is the scroll-flash bug.',
    );
}

console.log(`useFlipReorder: ${n} assertions passed.`);
