// 🧪 Spaces drag-reorder — the click-hold-move-left/right gesture, pinned.
//
// The owner's card: "In Kanban, I want to be able to click, hold down, and move
// left or right to reorder the space." The Spaces bubbles render as a horizontal
// row in the Kanban library sidebar (and board COLUMNS already had their own
// HTML5 drag-reorder), so the missing gesture is reordering the Spaces row. This
// file pins the parts a regression would silently break:
//   1. the pure math — display order (explicit sortOrder + legacy fallback),
//      next-order stamping, the applied reorder (only MOVED rows get a fresh
//      updatedAt), and the pointer→slot drop index (including wrapped rows),
//   2. the round trip that makes a drop believable: the committed state renders
//      in exactly the order the live preview showed,
//   3. the wiring — the store method the drop calls (and its domain saver +
//      cross-window reconcile path), and the sidebar's pointer gesture, live
//      preview, grab affordance, and untouched click/right-click meanings.
//
// Run: npx tsx src/kanban/kanbanSpaceReorder.test.ts

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
    SPACE_DRAG_THRESHOLD_PX,
    SPACE_FLIP_MAX_PX,
    applySpaceReorder,
    moveIdToIndex,
    nextSpaceOrder,
    orderSpacesForDisplay,
    spaceDropIndex,
    spaceOrderKey,
    type SpaceBubbleBox,
} from './kanbanSpaceOrder';
import type { KanbanSpace } from './types';

const HERE = dirname(fileURLToPath(import.meta.url));
const typesTs = readFileSync(join(HERE, 'types.ts'), 'utf8');
const storeTs = readFileSync(join(HERE, 'useKanbanStore.ts'), 'utf8');
const sidebarTsx = readFileSync(join(HERE, 'KanbanLibrarySidebar.tsx'), 'utf8');
const sidebarCss = readFileSync(join(HERE, 'KanbanLibrarySidebar.css'), 'utf8');

let n = 0;
const ok = (cond: unknown, msg: string): void => {
    assert.ok(cond, msg);
    n += 1;
};
const eq = <T,>(actual: T, expected: T, msg: string): void => {
    assert.deepEqual(actual, expected, msg);
    n += 1;
};

/** A Space with just the fields the order math reads. */
const space = (id: string, sortOrder?: number): KanbanSpace => ({
    id,
    name: id.toUpperCase(),
    accent: '#ff0000',
    projectIds: [],
    ...(sortOrder === undefined ? {} : { sortOrder }),
    createdAt: 1000,
    updatedAt: 1000,
});

/** The real bubble geometry: 26px circles, 6px gaps, a 32px row step. */
const box = (id: string, left: number, top: number): SpaceBubbleBox => ({ id, left, top, width: 26, height: 26 });
// Row 1 (top 200): a x=100, b x=132, c x=164. Row 2 (top 232): d x=100, e x=132.
const BOXES: SpaceBubbleBox[] = [
    box('a', 100, 200),
    box('b', 132, 200),
    box('c', 164, 200),
    box('d', 100, 232),
    box('e', 132, 232),
];

// ── 1. Display order: explicit sortOrder, with legacy rows tolerated ────────
{
    eq(
        orderSpacesForDisplay([space('a', 2), space('b', 0), space('c', 1)]).map((s) => s.id),
        ['b', 'c', 'a'],
        'explicit sortOrder drives the row order regardless of array order',
    );

    // Rows persisted BEFORE the field existed keep their array slots and sort
    // ahead of the ordered ones (they are the oldest) — no reshuffle on upgrade.
    eq(
        orderSpacesForDisplay([space('legacy1'), space('legacy2'), space('new', 0)]).map((s) => s.id),
        ['legacy1', 'legacy2', 'new'],
        'legacy rows (no sortOrder) keep their array order, ahead of the ordered ones',
    );

    // Stable for ties (two Spaces created in the same tick share a value).
    eq(
        orderSpacesForDisplay([space('first', 1), space('second', 1)]).map((s) => s.id),
        ['first', 'second'],
        'equal sortOrder keeps array order (stable sort — a same-tick create pair never swaps)',
    );

    // Non-finite values are treated as "no order yet", never as NaN sorting.
    eq(
        orderSpacesForDisplay([space('bad', Number.NaN), space('ok', 0)]).map((s) => s.id),
        ['bad', 'ok'],
        'a non-finite sortOrder is a legacy row, not a NaN sort key',
    );

    const input = [space('a', 1), space('b', 0)];
    const before = JSON.stringify(input);
    orderSpacesForDisplay(input);
    eq(JSON.stringify(input), before, 'the display order never mutates the store rows it reads');

    eq(spaceOrderKey(space('x')), -1, 'a legacy row keys below every explicit order');
}

// ── 2. nextSpaceOrder: a NEW Space lands to the RIGHT of the row ────────────
{
    eq(nextSpaceOrder([]), 0, 'the first Space gets order 0');
    eq(nextSpaceOrder([space('a'), space('b')]), 0, 'with only legacy rows, a new Space still lands after them');
    eq(nextSpaceOrder([space('a', 0), space('b', 1)]), 2, 'a new Space appends after the highest explicit order');
    eq(nextSpaceOrder([space('a', 5), space('b', 1)]), 6, 'gaps are never reused — the max decides');
}

// ── 3. applySpaceReorder: what the drop actually writes ─────────────────────
{
    const spaces = [space('a', 0), space('b', 1), space('c', 2)];
    const moved = applySpaceReorder(spaces, ['c', 'a', 'b'], 7777);

    eq(moved.map((s) => s.sortOrder), [1, 2, 0], "the dragged Space takes its new index as sortOrder; the displaced ones shift");
    eq(moved.map((s) => s.updatedAt), [7777, 7777, 7777], 'every row whose slot changed is stamped (cross-window last-write-wins)');
    eq(
        orderSpacesForDisplay(moved).map((s) => s.id),
        ['c', 'a', 'b'],
        'the new sortOrders render in exactly the dropped order',
    );

    // 🔴 Only MOVED rows are rewritten. A no-op drop must return the SAME object
    // references — the dirty-diff saver skips them, so nothing is written and no
    // other window is woken.
    const unchanged = applySpaceReorder(spaces, ['a', 'b', 'c'], 9999);
    ok(
        unchanged.every((s, i) => s === spaces[i]),
        'a drop that lands where the drag started writes NOTHING (same row references)',
    );

    // One row across, one row back: only the two that actually swapped change.
    // 🔴 The array order itself is NOT rewritten — the field is the order (that is
    // what travels cross-window); the array position is irrelevant by design.
    const swap = applySpaceReorder(spaces, ['b', 'a', 'c'], 4242);
    eq(swap.map((s) => s.id), ['a', 'b', 'c'], 'the helper keeps the array slots and rewrites the sortOrder field');
    ok(swap[0] !== spaces[0] && swap[1] !== spaces[1], 'the two swapped rows are replaced');
    ok(swap[2] === spaces[2], 'the untouched row keeps its object identity');
    eq([swap[0].sortOrder, swap[1].sortOrder], [1, 0], 'swapped rows got their new indices');
    eq(swap[2].updatedAt, 1000, 'an unmoved row keeps its old updatedAt (it is not re-broadcast)');

    // Ids the caller forgot keep their slot (defensive, mirroring reorderColumns).
    const partial = applySpaceReorder(spaces, ['b', 'a'], 5);
    eq(partial.map((s) => s.sortOrder), [1, 0, 2], 'an unnamed Space keeps its slot');

    // A first drag over legacy rows converts the whole row to explicit order.
    const legacy = [space('a'), space('b'), space('c')];
    eq(
        applySpaceReorder(legacy, ['b', 'c', 'a'], 1).map((s) => s.sortOrder),
        [2, 0, 1],
        'the first drag stamps explicit orders onto legacy rows too',
    );
}

// ── 4. spaceDropIndex: pointer → insertion slot (wrapped rows included) ─────
{
    eq(spaceDropIndex(BOXES, 'c', 50, 210), 0, 'left of every bubble → front of the row');
    eq(spaceDropIndex(BOXES, 'a', 400, 210), 2, 'right of every bubble in row 1 → the end of row 1 (row 2 is below, not next)');

    // Past the right edge of the WAPPED row: the row below comes next.
    eq(spaceDropIndex(BOXES, 'c', 400, 240), 4, 'inside row 2, right of its bubbles → the very end');

    // Above / below the entire row.
    eq(spaceDropIndex(BOXES, 'd', 300, 100), 0, 'above the row → front');
    eq(spaceDropIndex(BOXES, 'a', 300, 400), 4, 'below the row → end');

    // Same row: the midpoint decides. b spans 132..158, its midpoint is 145.
    eq(spaceDropIndex(BOXES, 'a', 144, 210), 0, 'before a bubble\'s midpoint → insert before it');
    eq(spaceDropIndex(BOXES, 'a', 145, 210), 1, 'AT the midpoint → insert after it (one consistent boundary)');
    eq(spaceDropIndex(BOXES, 'a', 146, 210), 1, 'past the midpoint → insert after it');

    // The dragged bubble is excluded from its own math: hovering over itself is
    // a no-op, not a one-slot shift.
    eq(spaceDropIndex(BOXES, 'b', 145, 210), 1, 'the dragged bubble never measures against itself');

    // Reading order across a wrap: row 1 comes first, so "left of row 2" is the
    // first slot of row 2 (index 3 after a,b,c), never the front of the whole row.
    eq(spaceDropIndex(BOXES, 'e', 20, 240), 3, 'a row-2 pointer left of its bubbles → the first slot of row 2');
    eq(spaceDropIndex(BOXES, 'a', 20, 210), 0, 'dragging within row 1 ignores row 2 entirely');
}

// ── 5. moveIdToIndex: the live preview's move ───────────────────────────────
{
    eq(moveIdToIndex(['a', 'b', 'c'], 'c', 0), ['c', 'a', 'b'], 'move to the front');
    eq(moveIdToIndex(['a', 'b', 'c'], 'a', 2), ['b', 'c', 'a'], 'move to the end');
    eq(moveIdToIndex(['a', 'b', 'c'], 'b', 0), ['b', 'a', 'c'], 'move one slot left');
    eq(moveIdToIndex(['a', 'b', 'c'], 'b', 1), ['a', 'b', 'c'], 'index in "without the dragged id" terms — its own slot is a no-op');
    eq(moveIdToIndex(['a', 'b', 'c'], 'b', -5), ['b', 'a', 'c'], 'out-of-range indices clamp');
    eq(moveIdToIndex(['a', 'b', 'c'], 'b', 99), ['a', 'c', 'b'], 'out-of-range indices clamp');
}

// ── 6. 🔴 The round trip: the COMMITTED state renders as the PREVIEW showed ─
// The whole gesture is preview (pure move) → drop (store reorder) → render
// (orderSpacesForDisplay). If those disagree the bubble snaps somewhere else on
// release — the one failure a user would call "broken".
{
    const spaces = [space('a', 0), space('b', 1), space('c', 2), space('d', 3), space('e', 4)];
    const order = orderSpacesForDisplay(spaces).map((s) => s.id);
    eq(order, ['a', 'b', 'c', 'd', 'e'], 'the fixture starts in its stored order');

    const pointers: Array<[number, number]> = [
        [50, 210],
        [145, 210],
        [400, 210],
        [144, 240],
        [400, 240],
        [300, 100],
        [300, 400],
        [120, 232],
    ];
    for (const [x, y] of pointers) {
        const preview = moveIdToIndex(order, 'c', spaceDropIndex(BOXES, 'c', x, y));
        const committed = orderSpacesForDisplay(applySpaceReorder(spaces, preview, 12345)).map((s) => s.id);
        eq(committed, preview, `dropping 'c' at (${x},${y}) renders exactly the preview order`);
    }

    // …and the preview is a permutation, never a lost or duplicated bubble.
    for (const [x, y] of pointers) {
        const preview = moveIdToIndex(order, 'c', spaceDropIndex(BOXES, 'c', x, y));
        eq([...preview].sort(), [...order].sort(), `the preview at (${x},${y}) is a permutation of the row`);
    }
}

// ── 7. The data contract: an explicit, optional order field ─────────────────
{
    ok(/sortOrder\?: number/.test(typesTs), 'KanbanSpace carries an optional sortOrder (legacy rows load unchanged)');
    ok(!typesTs.includes('spaceId'), '🔴 still no board-side spaceId — membership stays Space-side');
    ok(SPACE_DRAG_THRESHOLD_PX > 0 && SPACE_DRAG_THRESHOLD_PX <= 8, 'the drag threshold is a small click-vs-drag distance');
    ok(SPACE_FLIP_MAX_PX > 0, 'the FLIP cap exists so a layout jump is never animated as a reorder');
}

// ── 8. Store wiring: the drop's persistence path ────────────────────────────
{
    ok(
        storeTs.includes('reorderSpaces: (orderedSpaceIds: string[]) => void'),
        'the store exposes reorderSpaces',
    );
    ok(
        storeTs.includes('setSpaces((prev) => applySpaceReorder(prev, orderedSpaceIds, stamp));'),
        'reorderSpaces writes through setSpaces + the tested pure helper',
    );
    ok(
        storeTs.includes('sortOrder: nextSpaceOrder(spaces),'),
        'createSpace stamps the explicit order (a new Space appends to the right)',
    );
    ok(storeTs.includes('\n        reorderSpaces,\n'), 'the store object exposes reorderSpaces to callers');
    // 🔴 The method mutates the SAME `spaces` state the domain saver persists and
    // the cross-window reconcile folds into — that is what makes the drop
    // durable and other-window-visible, with no second write path.
    ok(
        storeTs.includes('useDbPersist(DOMAIN_KANBAN_SPACES, spaces, false, saveSpacesLocal)'),
        'spaces (order included) persist through the domain saver',
    );
    ok(
        storeTs.includes('useDomainSync(DOMAIN_KANBAN_SPACES, setSpaces)'),
        'spaces reconcile cross-window; the stamped updatedAt is what the reconcile keys off',
    );
    ok(
        /const reorderSpaces = useCallback\(\(orderedSpaceIds: string\[\]\) => \{\s*const stamp = now\(\);/.test(storeTs),
        'the reorder stamps the moved rows with a fresh timestamp (cross-window last-write-wins)',
    );
}

// ── 9. Sidebar wiring: the pointer gesture, live preview, and untouched
//      click/right-click meanings ────────────────────────────────────────────
{
    ok(sidebarTsx.includes('data-space-id={space.id}'), 'each bubble carries the id the drag math measures');
    ok(
        sidebarTsx.includes('onPointerDown={(event) => startSpaceDrag(space, event)}'),
        'click-and-hold on a bubble arms the pointer drag',
    );
    ok(
        sidebarTsx.includes("document.addEventListener('pointermove', onMove)"),
        'the drag tracks on document pointermove — it survives leaving the 26px bubble (WKWebView-safe, no HTML5 DnD)',
    );
    ok(
        sidebarTsx.includes('setPointerCapture?.(event.pointerId)'),
        'the pointer stream is pinned to the grabbed bubble',
    );
    ok(
        sidebarTsx.includes('spaceDropIndex(current.boxes, current.id, moveEvent.clientX, moveEvent.clientY)'),
        'the insertion slot comes from the tested pointer math, against boxes captured at press time',
    );
    ok(
        sidebarTsx.includes('setSpacePreviewIds(nextIds)'),
        'the row reorders LIVE while dragging (the preview list drives the render)',
    );
    ok(
        sidebarTsx.includes('{displaySpaces.map((space) => {'),
        'the bubbles render the preview order, not the raw store array',
    );
    ok(
        sidebarTsx.includes('kanban.reorderSpaces(current.previewIds)'),
        'the release commits through the store (persisted + reconciled), never to local state only',
    );
    ok(
        sidebarTsx.includes("if (event.button !== 0 || spaceDragRef.current) return;"),
        'only the primary button drags — right-click stays "edit"',
    );
    ok(
        sidebarTsx.includes('if (suppressSpaceClickRef.current === space.id) {'),
        'the drop\'s own click is swallowed so a reorder never also toggles the filter',
    );
    ok(
        sidebarTsx.includes('if (commit && current?.reordered) {') &&
            sidebarTsx.includes('current.reordered = true;'),
        'only a REAL reorder commits + suppresses the click — a shaky press still filters',
    );
    ok(
        sidebarTsx.includes('onClick={() => handleSpaceClick(space)}'),
        'a plain click still filters + auto-opens (the drag threshold preserves it)',
    );
    ok(
        /onContextMenu=\{\(event\) => \{\s*event\.preventDefault\(\);\s*setSpaceModal\(\{ mode: 'edit', spaceId: space\.id \}\)/.test(
            sidebarTsx,
        ),
        'right-click still opens the edit sheet',
    );
    ok(
        sidebarTsx.includes('drag left/right to reorder') || sidebarTsx.includes('move left/right to reorder'),
        'the bubble tooltip advertises the gesture',
    );

    // The gesture is POINTER-based: the bubble must not also be an HTML5
    // `draggable` (that is a second, competing drag system on the same element).
    const bubbleStart = sidebarTsx.indexOf('data-space-id={space.id}');
    const bubbleJsx = sidebarTsx.slice(bubbleStart, bubbleStart + 900);
    ok(!bubbleJsx.includes('draggable'), 'the bubble has no HTML5 draggable attribute — one drag system only');

    // The x-axis FLIP that makes the preview glide (the shared useFlipReorder is
    // y-only and its measurement is pinned by its own test).
    ok(sidebarTsx.includes('el.style.transform = `translateX(${dx}px)`'), 'moved bubbles start at their old x and animate home');
    ok(sidebarTsx.includes('}, [displaySpaces]);'), 'the FLIP re-measures only when the rendered order changes');

    // Grab affordance in the stylesheet.
    ok(/\.kanban-space-bubble \{[\s\S]{0,520}cursor: grab;/.test(sidebarCss), 'the bubble shows a grab cursor');
    ok(/\.kanban-space-bubble\.is-dragging \{[\s\S]{0,200}cursor: grabbing;/.test(sidebarCss), 'the grabbed bubble switches to the grabbing cursor');
    ok(
        /\.kanban-space-bubble\.is-dragging \{[\s\S]{0,240}z-index: 3;/.test(sidebarCss),
        'the grabbed bubble is lifted above its neighbours',
    );
    ok(
        /\.kanban-space-bubble\.is-all,\s*\.kanban-space-bubble\.is-add \{\s*cursor: pointer;\s*\}/.test(sidebarCss),
        'the All pill and the ＋ sentinel stay plain pointers (they are not draggable)',
    );
    ok(sidebarTsx.includes("${draggingSpaceId === space.id ? 'is-dragging' : ''}"), 'the dragged bubble gets its lifted style');
}

console.log(`kanbanSpaceReorder.test — ${n} checks OK`);
