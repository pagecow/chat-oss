// The SCHEDULE TRIGGER primitives: a trigger shape + the pure functions that
// decide when it next fires, how to describe it, and which occurrence a fire
// belongs to.
//
// 🔴 This file is all that remains of the deleted Auto app (removed 2026-08-21 —
// it broke ChatOSS on a second Mac and the owner pulled it). It survives because
// the `background` capability's scheduler REUSES these primitives verbatim
// rather than reinventing them: `lib/useBackgroundTasks.ts` (computeNextRunAt +
// triggerIntervalMs + scheduleOccurrenceKey), `lib/appManifest.ts` (the
// AutoTrigger a .aip `backgroundTasks` entry declares + its validator) and the
// consent/Activity surfaces (`lib/capabilities.ts`, `apps/AppsSection.tsx` →
// describeTrigger). It is pure and import-free, so there is no runtime cycle.
//
// The `Auto*` names are kept ONLY because those four files import them by name
// and are owned elsewhere; renaming them to `Schedule*` (and moving this module
// under src/lib/) is a mechanical follow-up.

export type AutoTrigger =
    | { type: 'manual' }
    | { type: 'interval'; minutes: number }
    | { type: 'daily'; hour: number; minute: number }
    | { type: 'weekly'; weekday: number; hour: number; minute: number }; // 0 = Sunday

const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

const pad = (n: number): string => String(n).padStart(2, '0');

export const describeTrigger = (trigger: AutoTrigger): string => {
    switch (trigger.type) {
        case 'manual':
            return 'Manual — run it yourself';
        case 'interval':
            return trigger.minutes % 60 === 0 && trigger.minutes >= 60
                ? `Every ${trigger.minutes / 60} hour${trigger.minutes / 60 === 1 ? '' : 's'}`
                : `Every ${trigger.minutes} min`;
        case 'daily':
            return `Daily at ${pad(trigger.hour)}:${pad(trigger.minute)}`;
        case 'weekly':
            return `${WEEKDAYS[trigger.weekday]}s at ${pad(trigger.hour)}:${pad(trigger.minute)}`;
    }
};

/** When should this trigger next fire, computed from `from` (ms epoch)?
 *  null for manual-only triggers. */
export const computeNextRunAt = (trigger: AutoTrigger, from: number): number | null => {
    switch (trigger.type) {
        case 'manual':
            return null;
        case 'interval':
            return from + Math.max(5, trigger.minutes) * 60_000;
        case 'daily': {
            const next = new Date(from);
            next.setHours(trigger.hour, trigger.minute, 0, 0);
            if (next.getTime() <= from) next.setDate(next.getDate() + 1);
            return next.getTime();
        }
        case 'weekly': {
            const next = new Date(from);
            next.setHours(trigger.hour, trigger.minute, 0, 0);
            const delta = (trigger.weekday - next.getDay() + 7) % 7;
            next.setDate(next.getDate() + delta);
            if (next.getTime() <= from) next.setDate(next.getDate() + 7);
            return next.getTime();
        }
    }
};

/** A stable identifier for ONE scheduled occurrence of `trigger`, used as the
 *  cross-window dedupe key (the SQLite claim). Two windows that both see a task
 *  as due fire for the SAME occurrence, so they must race for one claim keyed by
 *  this — only the winner actually fires. The identifier is derived from the
 *  SCHEDULED time (not `now`), so every window computes the same key for the
 *  same occurrence even if it notices the schedule at a slightly different
 *  moment (e.g. after a closed-app missed-fire delay):
 *   • daily/weekly → the local calendar date of the scheduled time (one fire
 *     per calendar day/week per task, regardless of how many windows);
 *   • interval    → the interval period index (floor(scheduledAt / interval));
 *   • manual      → '' (never scheduled → no claim; a manual Run-now is a
 *     deliberate single-window action, not deduped).
 *
 *  🔴 This is the root-cause fix for the "daily task ran 4×" bug: the old gate
 *  (windowRole.isLeaderWindow) misreports freshly-created extra windows as the
 *  leader during early boot (see src/lib/windowState.ts `resolveWindowLabel`),
 *  so every open window ran the scheduler and fired — N windows = N runs. The
 *  claim makes correctness independent of leader detection. */
export const scheduleOccurrenceKey = (trigger: AutoTrigger, scheduledAt: number): string => {
    switch (trigger.type) {
        case 'manual':
            return '';
        case 'daily':
        case 'weekly': {
            const d = new Date(scheduledAt);
            return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
        }
        case 'interval': {
            const ms = Math.max(5, trigger.minutes) * 60_000;
            return `t${Math.floor(scheduledAt / ms)}`;
        }
    }
};

/** One full period of a trigger, in ms — the staleness yardstick: a fire overdue
 *  by MORE than this is skipped rather than fired late. null for manual triggers
 *  (never scheduled). */
export const triggerIntervalMs = (trigger: AutoTrigger): number | null => {
    switch (trigger.type) {
        case 'manual':
            return null;
        case 'interval':
            return Math.max(5, trigger.minutes) * 60_000;
        case 'daily':
            return 24 * 60 * 60_000;
        case 'weekly':
            return 7 * 24 * 60 * 60_000;
    }
};
