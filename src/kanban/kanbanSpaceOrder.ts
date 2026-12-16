// Spaces row order — the pure math behind the sidebar's click-hold-drag
// reorder, kept out of the React component and the store so it is testable
// without a DOM (see kanbanSpaceReorder.test.ts).
//
// 🔴 Why an explicit FIELD (`KanbanSpace.sortOrder`) instead of array position:
// the spaces domain persists ONE ROW PER SPACE and its cross-window reconcile
// merges rows by id IN PLACE (db.ts reconcileDomainChange replaces an item at
// its existing index, or prepends it when it is new). An order encoded only in
// the array would therefore never travel to another window. A per-row field
// rides with the row, and the updatedAt stamped on every MOVED row is what the
// cross-window last-write-wins pass keys off.
//
// Legacy tolerance: Spaces persisted before the field existed have no
// sortOrder. They keep their array slots and sort ahead of the ordered ones
// (they are the oldest rows), which is exactly the order they already render
// in — no migration pass, no visible reshuffle on upgrade.

import type { KanbanSpace } from './types';

/** How far a bubble must move before a press becomes a drag (px). Below it the
 *  gesture stays a plain click, so clicking a bubble still filters. */
export const SPACE_DRAG_THRESHOLD_PX = 4;

/** Jumps larger than this snap instead of animating — the same guard the FLIP
 *  hook uses (MAX_FLIP_DY in lib/useFlipReorder), so a layout change (resize,
 *  or a wrap re-flow) is never animated as if it were a reorder. */
export const SPACE_FLIP_MAX_PX = 200;

/** A bubble's box in the Spaces row, captured once at drag start. */
export interface SpaceBubbleBox {
    id: string;
    left: number;
    top: number;
    width: number;
    height: number;
}

/** The order key of a Space: its explicit sortOrder, or -1 for a legacy row
 *  with none (which keeps it ahead of the ordered ones, in array order). */
export const spaceOrderKey = (space: KanbanSpace): number =>
    typeof space.sortOrder === 'number' && Number.isFinite(space.sortOrder) ? space.sortOrder : -1;

/** The next explicit order to stamp on a NEW Space: one past every existing
 *  value, so it appends to the right of the row (where the array append already
 *  put it). A store of only legacy rows yields 0 — still after them. */
export function nextSpaceOrder(spaces: readonly KanbanSpace[]): number {
    let max = -1;
    for (const space of spaces) {
        const key = spaceOrderKey(space);
        if (key > max) max = key;
    }
    return max + 1;
}

/** Spaces in display order (left → right). Stable: equal keys keep their array
 *  order, so legacy rows hold their existing slots and two Spaces created in
 *  the same tick can't swap. */
export function orderSpacesForDisplay(spaces: readonly KanbanSpace[]): KanbanSpace[] {
    return spaces
        .map((space, index) => ({ space, index }))
        .sort((a, b) => spaceOrderKey(a.space) - spaceOrderKey(b.space) || a.index - b.index)
        .map((entry) => entry.space);
}

/** Apply a drag's final order: every named Space gets its index as the new
 *  sortOrder and a fresh updatedAt — but ONLY when its slot actually changed,
 *  so a drop that ends where it started writes nothing (the dirty-diff saver
 *  skips untouched rows, and no other window is woken for a no-op). Ids not
 *  named keep their slot, mirroring reorderColumns' defensive default. */
export function applySpaceReorder(
    spaces: readonly KanbanSpace[],
    orderedIds: readonly string[],
    stamp: number,
): KanbanSpace[] {
    const indexById = new Map(orderedIds.map((id, index) => [id, index]));
    return spaces.map((space) => {
        const next = indexById.get(space.id);
        if (next === undefined || next === space.sortOrder) return space;
        return { ...space, sortOrder: next, updatedAt: stamp };
    });
}

/** Where the dragged bubble would drop, as an index into the list WITHOUT it —
 *  computed against the boxes captured at DRAG START. Re-measuring live rects
 *  would feed the re-rendered preview back into the pointer math (the bubble's
 *  own slot moves under the pointer → oscillation); static boxes keep the
 *  motion monotonic. Reading order: a bubble on a row above the pointer counts
 *  as "before", a row below counts as "after", and within the pointer's own row
 *  the bubble's horizontal midpoint decides. */
export function spaceDropIndex(
    boxes: readonly SpaceBubbleBox[],
    draggingId: string,
    pointerX: number,
    pointerY: number,
): number {
    const others = boxes
        .filter((box) => box.id !== draggingId)
        .slice()
        .sort((a, b) => a.top - b.top || a.left - b.left);
    let index = 0;
    for (const box of others) {
        const before =
            pointerY > box.top + box.height
                ? true // pointer is below this bubble's row
                : pointerY < box.top
                  ? false // pointer is above it
                  : pointerX >= box.left + box.width / 2; // same row: the midpoint decides
        if (!before) break;
        index += 1;
    }
    return index;
}

/** Move `id` to `toIndex` in a copy of `ids` (the live preview's pure math).
 *  `toIndex` indexes the list WITHOUT the moved id — the same terms
 *  spaceDropIndex returns in, so the two compose without off-by-one drift. */
export function moveIdToIndex(ids: readonly string[], id: string, toIndex: number): string[] {
    const without = ids.filter((entry) => entry !== id);
    const clamped = Math.max(0, Math.min(without.length, toIndex));
    without.splice(clamped, 0, id);
    return without;
}
