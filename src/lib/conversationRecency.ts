import { useEffect, useRef, useState } from 'react';

// Shared sidebar recency key. Recent sorting is driven SOLELY by user clicks:
// each conversation stores `lastClickedAt`, stamped when the user clicks it in
// the sidebar (never by agent activity — not on turn start, not per tool call,
// not per stream chunk). This keeps the order stable for the whole life of an
// agent run, so rows never flash or leapfrog while agents work. Conversations
// created before this field existed (or never clicked) fall back to `createdAt`,
// which never changes after creation, so the order stays stable until clicked.

export interface RecencyConversation {
    updatedAt: number;
    createdAt: number;
    lastToolRunAt?: number;
    lastClickedAt?: number;
}

export function recencyKey(conversation: RecencyConversation, _running: boolean): number {
    // The ONLY input to Recent sorting is the last time the USER clicked this
    // conversation. Agent activity (lastToolRunAt / updatedAt churn) is ignored
    // entirely — that's what stops the sidebar from flickering during runs.
    // Conversations never clicked fall back to `createdAt` (never `updatedAt`),
    // so they stay in creation order until the user clicks them.
    // `_running` is kept in the signature for backward compat but no longer used.
    return conversation.lastClickedAt ?? conversation.createdAt;
}

/**
 * 🔴 ALWAYS a real, total comparator. Do NOT add an `if (isWorking) return 0`
 * shortcut here or in any caller. `return 0` does not mean "keep the order the
 * user is looking at" — with a stable sort it means "fall back to the RAW ARRAY
 * ORDER", and that array is churned by cross-window content sync
 * (`reconcileDomainChange` prepends remotely-saved rows) and by every engine
 * that re-creates its conversation array. That fallback IS the flash the
 * position gate exists to prevent. Stability comes from
 * `useFrozenOrderWhileRunning` below, never from a comparator special-case.
 * (`conversationRecency.test.ts` scans the sidebar sources for the shortcut.)
 */
export function compareByRecency(
    a: RecencyConversation,
    b: RecencyConversation,
    runningA: boolean,
    runningB: boolean,
): number {
    return recencyKey(b, runningB) - recencyKey(a, runningA);
}

/**
 * Pure replay of a frozen order against the current item list. Exported so it
 * can be unit-tested without a React environment — `useFrozenOrderWhileRunning`
 * is a thin wrapper that decides WHEN to snapshot and WHEN to release; the
 * actual order math (freeze the snapshot, drop items that left, prepend
 * brand-new items) lives here.
 *
 * - `items`: the live list for this render (current references).
 * - `snapshot`: the order captured when the freeze began (may reference stale
 *   item objects — they're only used for their keys).
 * - `keyFn`: stable identity for an item.
 * - `prependNew`: when true, items present in `items` but NOT in the snapshot
 *   go to the front (a brand-new chat appears at the top of its group). When
 *   false, items not in the snapshot are dropped (they weren't there when the
 *   freeze started, so they don't belong in the frozen view).
 */
export function replayFrozenOrder<T>(
    items: T[],
    snapshot: T[] | null,
    keyFn: (item: T) => string,
    prependNew: boolean,
): T[] {
    if (snapshot == null) return items;
    const itemByKey = new Map(items.map((item) => [keyFn(item), item]));
    const frozenKeys = new Set(snapshot.map(keyFn));
    const newItems = prependNew ? items.filter((item) => !frozenKeys.has(keyFn(item))) : [];
    const frozenItems = snapshot
        .map((item) => itemByKey.get(keyFn(item)))
        .filter((item): item is T => item !== undefined);
    return [...newItems, ...frozenItems];
}

/**
 * 🔴 THE POSITION GATE. How long sidebar POSITIONS stay pinned after the LAST
 * agent stops: 3 minutes. Dictated by the owner after this bug regressed
 * repeatedly ("the left sidebar conversations flash up and down over and over
 * while an AI agent is running"):
 *
 *   "Conversation and/or project position is only allowed to change position if
 *    there has been no AI agents running for at least 3 minutes."
 *
 * POSITION ONLY. Status dots, spinners, badges, unread counts, titles and
 * search/filter results all stay live — `replayFrozenOrder` re-keys the frozen
 * order onto the CURRENT item objects, so every row renders fresh data in a
 * fixed slot. A search query changing the visible SET is not a position change:
 * the callers filter AFTER the gate, so the gate only decides how the surviving
 * rows are sequenced.
 */
export const ORDER_HOLD_MS = 180_000;

/** State of the position gate. `active` = positions are pinned right now. */
export interface FreezeGateState {
    /** True while positions are pinned — a run is live, or the hold is counting down. */
    active: boolean;
    /** Epoch ms when the post-run hold expires. 0 = no countdown armed. */
    releaseAt: number;
}

/** Gate at rest: nothing running, nothing held, positions free to reflow. */
export const IDLE_FREEZE_GATE: FreezeGateState = { active: false, releaseAt: 0 };

/**
 * Pure transition for the position gate. Exported so the 3-minute rule can be
 * unit-tested with NO React environment (`conversationRecency.test.ts`) — the
 * hook below is a thin wrapper that supplies `Date.now()` and a real timer.
 *
 * Transitions:
 *  - anything running  → gate shut, countdown CLEARED. Clearing is what makes
 *    the 3 minutes RE-ARM from the LAST agent rather than the first: an agent
 *    starting 10s into the wait throws the old deadline away, and a fresh
 *    `holdMs` is armed when work stops again.
 *  - work just stopped → arm the countdown (`releaseAt = now + holdMs`), gate
 *    stays shut. `holdMs <= 0` releases immediately (used by tests / opt-out).
 *  - counting down     → gate stays shut until the FULL `holdMs` has elapsed
 *    with nothing running, then opens.
 *
 * Returns `prev` unchanged when nothing moved, so callers can cheaply detect a
 * real transition.
 */
export function nextFreezeGate(
    prev: FreezeGateState,
    isWorking: boolean,
    now: number,
    holdMs: number = ORDER_HOLD_MS,
): FreezeGateState {
    if (isWorking) {
        if (prev.active && prev.releaseAt === 0) return prev;
        return { active: true, releaseAt: 0 };
    }
    if (!prev.active) return prev.releaseAt === 0 ? prev : IDLE_FREEZE_GATE;
    if (prev.releaseAt === 0) {
        return holdMs > 0 ? { active: true, releaseAt: now + holdMs } : IDLE_FREEZE_GATE;
    }
    return now >= prev.releaseAt ? IDLE_FREEZE_GATE : prev;
}

export function useFrozenOrderWhileRunning<T>(
    items: T[],
    isWorking: boolean,
    keyFn: (item: T) => string,
    holdMs = ORDER_HOLD_MS,
    opts?: { prependNew?: boolean },
): T[] {
    const frozenRef = useRef<T[] | null>(null);
    // The gate lives in a REF, not state, because it is advanced during render
    // (see below) and read by a timer callback. A value captured in a mount-only
    // closure would be permanently stale — the engine gotcha that produced this
    // bug class in the first place; the release timer reads `releaseAt` off the
    // effect's own dep, never off a mount-time capture.
    const gateRef = useRef<FreezeGateState>(IDLE_FREEZE_GATE);
    const [tick, setTick] = useState(0);

    // `prependNew` defaults TRUE: with it false, `replayFrozenOrder` DROPS rows
    // that aren't in the snapshot, which would silently delete legitimate rows
    // (a brand-new chat, or a row that a widened search query just matched).
    // An addition is not a "move", so admitting it at the front is always safe.
    const prependNew = opts?.prependNew ?? true;

    // Advance the gate DURING RENDER, before the `return items` below. Doing
    // this only in an effect (which runs after paint) meant the very first frame
    // after work started returned the LIVE, re-sorted order — one visible flash
    // per false→true transition, and with ~10 agents doing turns back-to-back
    // the gaps between turns produced a flash per turn ("jumps up and down
    // continuously"). Seeding here makes the FIRST working frame already frozen.
    const gate = nextFreezeGate(gateRef.current, isWorking, Date.now(), holdMs);
    gateRef.current = gate;

    if (gate.active) {
        // Capture the order at the moment the gate shut — including a mid-run
        // (re)mount: <CodeSidebar> and the section sidebars are conditionally
        // rendered, so they remount when you navigate back while agents run,
        // and the snapshot has to come from whatever order they first painted.
        if (frozenRef.current == null) frozenRef.current = items;
    } else if (frozenRef.current != null) {
        // Gate open: drop the snapshot so the NEXT run captures the live order.
        // (Keeping a stale snapshot meant a conversation the user clicked while
        // idle got yanked back to its old slot as soon as an agent started.)
        frozenRef.current = null;
    }

    // The release timer is keyed on the DEADLINE, not on `items`. Keying it on
    // `items` (which is a fresh array every render) meant every re-render during
    // the hold cleaned up the pending timeout without rescheduling it, so the
    // hold never released and the order stayed frozen forever. `tick` is in the
    // deps so a timer that fires a hair early reschedules itself instead of
    // stranding the gate.
    const { releaseAt } = gate;
    useEffect(() => {
        if (releaseAt === 0) return;
        const timer = window.setTimeout(
            () => setTick((n) => n + 1),
            Math.max(0, releaseAt - Date.now()) + 16,
        );
        return () => window.clearTimeout(timer);
    }, [releaseAt, tick]);

    if (!gate.active || frozenRef.current == null) return items;

    // Positions are pinned. `replayFrozenOrder` maps the frozen KEYS back onto
    // the CURRENT item objects, so status dots / titles / badges stay live.
    return replayFrozenOrder(items, frozenRef.current, keyFn, prependNew);
}
