// How much of a long transcript is MOUNTED at once — the pure half (no React, no DOM).
//
// 🔴 WHY THIS EXISTS. Opening a long conversation used to mount EVERY message: on a
// 600-message chat that is ~21k DOM nodes and ~3.7s of main-thread time (measured in a
// production bundle: markdown parsing + the layout the mount forces), during which the
// whole window is frozen. Reading the rows from SQLite was ~0.25s of the same open.
// The transcript now mounts only the TAIL — the last few turns, scrolled to the bottom,
// which is what the user came to see — and mounts more as they scroll up.
//
// 🔴 THIS IS A RENDERING WINDOW, NOT A DATA WINDOW. `conversation.messages` is untouched:
// the engine still holds the whole transcript, the context gauge still prices it, and the
// request the model receives is built from it exactly as before. Nothing here is ever
// consulted when a turn is assembled or a row is persisted.
//
// Units are the things the pane lays out in order: TURNS (a user prompt + its replies) in
// Chat and Code, single MESSAGES in Kanban. A unit is never split, so the sticky-prompt
// layout (`.turn .msg.user { position: sticky }`) keeps working.

/** Tuning for one pane. Weights are in "characters of rendered text" (see messageWeight). */
export interface WindowPolicy {
    /** First paint mounts units from the END until their summed weight reaches this… */
    initialWeight: number;
    /** …but never fewer than this many units (when that many exist)… */
    minUnits: number;
    /** …and never more than this many, however light they are. */
    maxInitialUnits: number;
    /** One "show earlier" step mounts about this much more weight… */
    stepWeight: number;
    minStepUnits: number;
    maxStepUnits: number;
    /** The next step is mounted once the user is within this many px of the top. */
    prefetchPx: number;
}

/** Chat + Code: units are turns. ~30k chars ≈ 7–8k tokens of text on the first screen. */
export const TURN_WINDOW: WindowPolicy = {
    initialWeight: 30_000,
    minUnits: 3,
    maxInitialUnits: 24,
    stepWeight: 30_000,
    minStepUnits: 4,
    maxStepUnits: 24,
    prefetchPx: 1600,
};

/** Kanban: units are single messages (its transcript has no turn grouping). */
export const MESSAGE_WINDOW: WindowPolicy = {
    initialWeight: 30_000,
    minUnits: 6,
    maxInitialUnits: 40,
    stepWeight: 30_000,
    minStepUnits: 8,
    maxStepUnits: 40,
    prefetchPx: 1600,
};

/** Every message costs some DOM even when it is empty (frame, role line, actions). */
export const MESSAGE_BASE_WEIGHT = 400;
/** A pasted screenshot is a decoded bitmap + an <img>: priced like a couple of paragraphs. */
export const IMAGE_WEIGHT = 2_500;

/** The slice of a message that predicts what it costs to mount. All reads are O(1). */
export interface WeighableMessage {
    content?: string | null;
    images?: readonly unknown[] | null;
}

/**
 * A cheap proxy for the mount cost of one message: the characters the markdown parser has
 * to chew through (the dominant cost in the profile) plus a flat price per image.
 * `thinking` is deliberately NOT counted — a finished reasoning trace mounts collapsed.
 */
export const messageWeight = (message: WeighableMessage): number =>
    MESSAGE_BASE_WEIGHT + (message.content?.length ?? 0) + IMAGE_WEIGHT * (message.images?.length ?? 0);

/** Weight of a turn: the sum of its messages. */
export const turnWeight = (turn: readonly WeighableMessage[]): number => {
    let total = 0;
    for (const message of turn) total += messageWeight(message);
    return total;
};

/**
 * The index of the first unit to mount on first paint: walk up from the newest unit until
 * the weight budget is met (but keep `minUnits`, and stop at `maxInitialUnits`).
 * Returns 0 when everything fits — the pane then mounts the whole transcript, as before.
 */
export function initialWindowStart(weights: readonly number[], policy: WindowPolicy): number {
    let start = weights.length;
    let total = 0;
    let count = 0;
    while (start > 0 && count < policy.maxInitialUnits) {
        if (count >= policy.minUnits && total >= policy.initialWeight) break;
        start -= 1;
        total += weights[start];
        count += 1;
    }
    return start;
}

/**
 * The new first-unit index after one "show earlier" step above `start`. Always makes
 * progress while `start > 0` (at least one unit), and never goes below 0.
 */
export function expandedWindowStart(weights: readonly number[], start: number, policy: WindowPolicy): number {
    let next = Math.min(Math.max(start, 0), weights.length);
    let total = 0;
    let count = 0;
    while (next > 0 && count < policy.maxStepUnits) {
        if (count >= policy.minStepUnits && total >= policy.stepWeight) break;
        next -= 1;
        total += weights[next];
        count += 1;
    }
    return next;
}

/**
 * Where the window starts for a list that may have changed since the window was placed.
 * `anchorKey` is the key of the first unit that was mounted. An exact key match wins;
 * otherwise `memberKeys` (every message id inside each unit) finds the unit that now
 * CONTAINS the anchor — the transcript can regroup (a hidden wake message used to start a
 * turn and no longer does), and the anchor message must stay on screen when it does.
 * Returns -1 when the anchor is gone (a rollback / edit removed it): the caller re-seeds.
 */
export function resolveWindowStart(
    keys: readonly string[],
    anchorKey: string,
    memberKeys?: (unitIndex: number) => readonly string[],
): number {
    const exact = keys.indexOf(anchorKey);
    if (exact >= 0) return exact;
    if (!memberKeys) return -1;
    for (let index = 0; index < keys.length; index += 1) {
        if (memberKeys(index).includes(anchorKey)) return index;
    }
    return -1;
}

/**
 * Should the pane mount another step now? True while earlier units exist and the user is
 * within `prefetchPx` of the top of the scroller. A scroller with no height (a hidden
 * pane — every engine's pane is mounted at the app root) never asks: an unmeasured box
 * reads scrollTop 0 and would otherwise unroll the whole history off-screen.
 */
export function wantsEarlier(args: { start: number; scrollTop: number; clientHeight: number; policy: WindowPolicy }): boolean {
    if (args.start <= 0) return false;
    if (!(args.clientHeight > 0)) return false;
    return args.scrollTop < args.policy.prefetchPx;
}

/**
 * The scrollTop that keeps the same content under the user's eyes after units were
 * mounted ABOVE the viewport: the distance from the bottom is invariant. WebKit has no
 * native scroll anchoring and Chromium has its own, so callers apply this only when the
 * browser did not already land on it (see useTranscriptWindow).
 */
export const anchoredScrollTop = (before: { scrollTop: number; scrollHeight: number }, scrollHeightAfter: number): number =>
    before.scrollTop + (scrollHeightAfter - before.scrollHeight);
