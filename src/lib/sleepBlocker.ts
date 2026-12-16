// Keep the machine awake while agents work (Kanban card 8) — the frontend half.
//
// The OS-level assertion lives in Rust (`src-tauri/src/power.rs`): IOKit's
// `IOPMAssertionCreateWithName("PreventUserIdleSystemSleep")` on macOS (the
// `caffeinate -i` equivalent — system sleep blocked, DISPLAY sleep untouched),
// `SetThreadExecutionState(ES_CONTINUOUS | ES_SYSTEM_REQUIRED)` on Windows,
// honestly unsupported on Linux. 🔴 It is deliberately NOT a `caffeinate` child:
// an in-process assertion is released by the OS on ANY exit — ⌘Q, force-quit,
// crash, SIGKILL — so it cannot leak and leave the Mac permanently awake. Read
// power.rs's header before changing anything here.
//
// This module owns the DECISION: should the assertion be held right now?
//   • ONLY while the user's toggle is ON, and
//   • only while real work is in flight (plus a one-minute settle window after
//     the last piece of work ends).
//
// 🔴 v1.20.0 redesign, at the owner's request: the assertion is NEVER engaged
// by activity alone. With the toggle OFF the machine is free to sleep at any
// time — even mid-run. Flipping the toggle ON arms the automatic behaviour
// ("Computer on during work"): hold while agents work, release when they
// stop. The old manual pin ("keep on regardless", with its optional
// 30 min / 1 h / 2 h / 4 h auto-off timers) was removed with it — there is one
// mode, and the toggle selects it.
//
// ── Shape (and why it is a module singleton, not a hook) ────────────────────
//
// There is no React context anywhere in this app (verified: zero
// `React.createContext`); cross-cutting state is module-level singletons read
// through `useSyncExternalStore`, exactly like `runStatusSync.ts` and
// `useUpdateCheck.ts`. That matters MORE than usual here: `<CodeSidebar>` — where
// the toggle lives — is conditionally rendered (`{s === 'code' && …}` in
// App.tsx) and UNMOUNTS on a section switch. If the driver lived in the sidebar,
// switching to Chat mid-run would drop the assertion and the Mac would sleep
// under a working agent. The singleton is fed by mount-stable app-root owners
// (see `reportSleepActivity`'s callers) and merely READ by the sidebar.
//
// ── Cross-window truth (v1.22.1) ─────────────────────────────────────────────
//
// The singleton is per-WINDOW (each webview has its own JS context), but the
// assertion it drives is per-PROCESS: any window holding it keeps the whole
// machine awake. Until v1.22.1 each row rendered only its OWN gate, so with an
// agent running in window B, window A said "Auto — sleep allowed" while the OS
// held the assertion — the windows visibly disagreed about the same machine.
// Now every `power_set_hold` (any window) broadcasts the process-global
// `PowerStatus` on `chatoss://power-status`, and this module mirrors it:
// the row's `hold`/`reason` are the composite of the local gate and the global
// mirror (`effectiveSleepReason`), so every window shows what the OS is
// actually doing. The ARMED preference syncs too — via the `storage` event
// (shared localStorage) and a re-read on focus/visibilitychange — so flipping
// the toggle in one window disarms the others' gates, not just their switches.
//
// 🔴 No top-level side effects: nothing here touches `window`, `localStorage` or
// the Tauri bridge at import time, so the pure half is importable under
// `npx tsx` (see sleepBlocker.test.ts).

import { useSyncExternalStore } from 'react';
import { registerQuitHandler } from './quitHandlers';
import { windowLabel } from './windowRole';

/**
 * Same check as `desktop.ts`'s `hasDesktopBridge`, read directly rather than
 * imported — exactly as `windowRole.ts` reads the window label directly, and for
 * the same reason. Importing `./desktop` would pull `@tauri-apps/api/core` into
 * every module that merely REPORTS activity (code/backgroundTasks.ts and
 * code/monitor.ts are documented as bridge-free so they stay trivially
 * `npx tsx`-able). The `invoke` this module does need is imported dynamically.
 */
const hasBridge = (): boolean =>
    typeof window !== 'undefined' &&
    Boolean((window as unknown as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__);

// ════════════════════════════════════════════════════════════════════════════
// The pure decision core — no React, no bridge, no clock. Unit-tested.
// ════════════════════════════════════════════════════════════════════════════

/** Why the assertion is (or isn't) held. Rendered verbatim by the toggle, so it
 *  can never tell the user something different from what the OS is doing. */
export type SleepHoldReason =
    /** Agents are working right now. */
    | 'working'
    /** Work just finished; we're inside the debounce before releasing. */
    | 'linger'
    /** The toggle is on but nothing wants the assertion — the machine may
     *  idle-sleep until the next agent starts. Distinct from `idle` so the row
     *  can show that the automatic mode is armed while being honest that sleep
     *  is allowed right now. */
    | 'armed'
    /** The toggle is off — nothing will ever engage the assertion. */
    | 'idle';

/**
 * The gate's whole state. A pure value: `nextSleepGate` maps
 * (previous gate, anything-running, manual override, now) onto the next one, so
 * the "should the assertion be held right now?" question is answerable — and
 * testable — with a plain object and no environment at all.
 */
export interface SleepGate {
    /** Whether work was in flight at the last tick. This is what makes the
     *  linger arm on the falling edge rather than on every idle tick. */
    working: boolean;
    /** ms epoch at which the post-work linger expires; 0 = none pending. */
    lingerUntil: number;
    /** The answer: hold the OS assertion? */
    hold: boolean;
    reason: SleepHoldReason;
}

/** Nothing running, nothing pinned, nothing pending. */
export const IDLE_SLEEP_GATE: SleepGate = {
    working: false,
    lingerUntil: 0,
    hold: false,
    reason: 'idle',
};

/**
 * How long the assertion lingers after the last work finishes.
 *
 * Purely an anti-thrash measure: agent turns come in bursts (a turn ends, the
 * orchestrator spawns the next one ~a second later), and dropping + retaking an
 * IOKit assertion between every pair of turns is pointless churn — and on a
 * marginal timing it could let the idle timer start counting mid-run. A minute
 * is long enough to bridge back-to-back turns and far too short to matter if the
 * user really is done.
 */
export const SLEEP_LINGER_MS = 60_000;

export interface SleepGateInput {
    /** Is any real work in flight? (agent turn / Launch terminal / background task) */
    working: boolean;
    /** The user's toggle — arms the automatic hold while `working`. */
    armed: boolean;
    now: number;
    /** Overridable so the tests don't have to wait a minute. */
    lingerMs?: number;
}

/**
 * Advance the gate one tick. Pure.
 *
 * The hold exists ONLY when the toggle is armed AND work wants it:
 * `hold = armed && (working || lingering)`. With the toggle off, `working`
 * ticks still update the linger bookkeeping but never engage the assertion —
 * the machine is free to sleep mid-run, exactly as the owner asked.
 *
 * The linger deliberately **re-arms from the LAST piece of work, not the
 * first**: any `working` tick CLEARS the pending deadline, so a burst of turns
 * can't expire the countdown started by the first one. (Same shape as
 * `nextFreezeGate` in conversationRecency.ts, for the same reason.)
 */
export function nextSleepGate(prev: SleepGate, input: SleepGateInput): SleepGate {
    const { working, armed, now } = input;
    const lingerMs = Math.max(0, input.lingerMs ?? SLEEP_LINGER_MS);

    let lingerUntil = prev.lingerUntil;
    if (working) {
        // Work is live: no countdown may be pending. This is the re-arm.
        lingerUntil = 0;
    } else if (prev.working) {
        // Falling edge — work just stopped. Start (or restart) the countdown.
        lingerUntil = now + lingerMs;
    }
    // 🔴 Canonicalize: a deadline that is not in the FUTURE is not pending.
    // Without this, an expired (or zero-length) deadline lingers in the state as
    // a non-zero number that reads as "release pending" to every consumer —
    // including `scheduleLingerRelease`, which would keep re-arming a timer for
    // a moment that has already passed.
    if (lingerUntil <= now) lingerUntil = 0;

    const lingering = lingerUntil > now;
    const hold = armed && (working || lingering);
    // 🔴 The reason derives from HOLD first, or the row lies: with the toggle
    // OFF and agents running the machine is NOT being kept awake, so reporting
    // "working" (green "Awake — agents working") there would claim a hold that
    // does not exist. Only a real hold says so; armed-but-idle and fully-off
    // each get their own honest reason.
    const reason: SleepHoldReason = hold
        ? working
            ? 'working'
            : 'linger'
        : armed
          ? 'armed'
          : 'idle';

    return { working, lingerUntil, hold, reason };
}

// ── One mode ────────────────────────────────────────────────────────────────
//
// There is no manual pin and no auto-off timer any more (v1.20.0): the toggle
// arms the automatic hold, and that is the whole feature. A pin that kept the
// machine awake regardless of activity was removed at the owner's request —
// "keep on regardless" is exactly the behaviour they did NOT want sitting one
// mis-click away.

/**
 * The shape Rust reports for the PROCESS-GLOBAL assertion state
 * (`power_status` / `power_set_hold` responses + the
 * `chatoss://power-status` broadcast). The assertion is one per PROCESS —
 * any window holding it blocks sleep for the whole machine — so this is the
 * state the toggle row renders, not this window's own gate alone (v1.22.1).
 */
export interface PowerStatusPayload {
    supported: boolean;
    held: boolean;
    /** Holder keys (one per window) currently asking for the assertion. */
    holders: string[];
    primitive: string;
    /** Aggregate why: 'working' | 'linger' (see power.rs `Tracker::reason`). */
    reason: string;
}

/**
 * The toggle's status-line reason, derived from BOTH truths:
 *
 * - this window's own gate (instant — no IPC round-trip on the turn start),
 * - and the process-global mirror (what the OS is actually doing, which
 *   includes every OTHER window).
 *
 * 🔴 The OS assertion is process-global, so the row must never say "sleep
 * allowed" while another window holds it — that divergence ("Awake" in one
 * window, "Auto — sleep allowed" in another, while the machine never slept)
 * is the v1.22.1 bug this composite exists to fix. The LOCAL gate wins only
 * when it holds, so a turn starting in THIS window paints "working"
 * immediately instead of flashing "sleep allowed" for the IPC round-trip.
 * Pure, so the precedence is unit-testable.
 */
export function effectiveSleepReason(
    localHold: boolean,
    localReason: SleepHoldReason,
    globalHeld: boolean,
    globalReason: SleepHoldReason,
): SleepHoldReason {
    if (localHold) return localReason;
    if (globalHeld) return globalReason;
    return localReason;
}

/** Sanitize a reason from Rust into the closed frontend union — an unknown
 * string must never invent a label (it renders verbatim in the row). */
export function parseHoldReason(raw: unknown): SleepHoldReason {
    return raw === 'linger' ? 'linger' : 'working';
}

/** One-line label for the toggle's status row. Kept next to the reason type so
 *  a new reason can't be added without a label. */
export function sleepReasonLabel(reason: SleepHoldReason): string {
    switch (reason) {
        case 'working':
            return 'Awake — agents working';
        case 'linger':
            return 'Awake — settling';
        case 'armed':
            return 'Auto — sleep allowed';
        case 'idle':
            return 'Sleep allowed';
    }
}

// ════════════════════════════════════════════════════════════════════════════
// The singleton store: activity registry → gate → the Rust assertion.
// ════════════════════════════════════════════════════════════════════════════

/**
 * Who can report work. Kept as a closed union so a typo can't invent a source
 * that then never clears (a stuck source would keep the Mac awake forever).
 *
 * Each value is one MOUNT-STABLE owner at the app root:
 *   • `chat` / `kanban` / `code` / `apps` / `models` / `connect` / `auto` — the
 *     chat engines' `runStatusById` (one per `RunSection`), reported from
 *     `useRunStatusBroadcast` (runStatusSync.ts), which App.tsx calls once per
 *     engine.
 *   • `launch` — Launch-mode terminal agents (useLaunchTerminals.ts), any agent
 *     whose status is not settled.
 *   • `code-background` / `code-monitor` — the Code engine's background
 *     `run_command`s and output monitors (code/backgroundTasks.ts, code/monitor.ts).
 *   • `app-background` — the .aip background-task scheduler (useBackgroundTasks.ts).
 */
export type SleepActivitySource =
    | 'chat'
    | 'kanban'
    | 'code'
    | 'apps'
    | 'remix'
    | 'models'
    | 'connect'
    | 'auto'
    | 'launch'
    | 'code-background'
    | 'code-monitor'
    | 'app-background';

/** Human names for the tooltip ("Keeping awake for: Code, Launch"). */
const SOURCE_LABELS: Record<SleepActivitySource, string> = {
    chat: 'Chat',
    kanban: 'Kanban',
    code: 'Code',
    apps: 'Create',
    remix: 'Remix',
    models: 'Models',
    connect: 'Connect',
    auto: 'Auto',
    launch: 'Launch',
    'code-background': 'Background commands',
    'code-monitor': 'Monitors',
    'app-background': 'App tasks',
};

/** What the UI renders. */
export interface SleepBlockerView {
    /** False ⇒ no assertion primitive on this platform (Linux); hide the toggle. */
    supported: boolean;
    /** The toggle's position: ON = the automatic hold is armed. */
    armed: boolean;
    /** Is the OS assertion held right now? 🔴 PROCESS-GLOBAL (v1.22.1): true
     *  when ANY window holds it — this row reports what the OS is doing, not
     *  what this window alone decided. */
    hold: boolean;
    /** The reason the machine is (or isn't) being kept awake, for the status
     *  line. 🔴 Process-global when held: another window's working/linger
     *  state renders here, so the row can never say "sleep allowed" while the
     *  OS holds the assertion (v1.22.1). */
    reason: SleepHoldReason;
    /** Which OS primitive is in play, for the tooltip / diagnostics. */
    primitive: string;
    /** Display names of everything currently reporting work (this window). */
    sources: string[];
    /** Holder keys OTHER than this window that are keeping the machine awake
     *  right now — for the tooltip's "Working now:" line when this window has
     *  no sources of its own (v1.22.1). */
    foreignHolders: string[];
}

// 🔴 The persisted toggle key is UNCHANGED from the v1.19.x pin
// (`chatoss.power.keepAwake.v1`) so an existing user's choice survives the
// upgrade: someone who had "Keep your computer on" pinned ON gets the new
// automatic mode armed, which is the closest reading of what they asked for.
const ARMED_LS_KEY = 'chatoss.power.keepAwake.v1';

const active = new Set<SleepActivitySource>();
const subscribers = new Set<() => void>();

let armedState: boolean | null = null;
let gate: SleepGate = IDLE_SLEEP_GATE;
let supported = true;
let primitive = 'unknown';
let probed = false;
/** The last `hold` value actually pushed to Rust — the edge detector. */
let pushed: boolean | null = null;
let lingerTimer: ReturnType<typeof setTimeout> | null = null;
/** Which deadline `lingerTimer` was scheduled for. 🔴 The timer is keyed on
 *  THIS, never on a re-render: keying a release timer on a value that changes
 *  every render is how the recency gate's hold once got cancelled-and-never-
 *  rescheduled, so it never released (see conversationRecency.ts). */
let lingerTimerFor = 0;
let quitHandlerRegistered = false;
/** The PROCESS-GLOBAL mirror: what Rust says the OS is doing (any window's
 *  hold, with the aggregate reason). Seeded by the `power_status` probe and
 *  kept fresh by the `chatoss://power-status` broadcast (v1.22.1). */
let globalStatus: { held: boolean; reason: SleepHoldReason; holders: string[] } = {
    held: false,
    reason: 'working',
    holders: [],
};
let globalListenerRegistered = false;
let armedSyncRegistered = false;

let snapshot: SleepBlockerView = {
    supported: true,
    armed: false,
    hold: false,
    reason: 'idle',
    primitive: 'unknown',
    sources: [],
    foreignHolders: [],
};

const readArmed = (): boolean => {
    if (armedState !== null) return armedState;
    let stored = false;
    try {
        stored = typeof localStorage !== 'undefined' && localStorage.getItem(ARMED_LS_KEY) === '1';
    } catch {
        stored = false;
    }
    armedState = stored;
    return stored;
};

const saveArmed = (on: boolean): void => {
    try {
        if (typeof localStorage === 'undefined') return;
        if (on) localStorage.setItem(ARMED_LS_KEY, '1');
        else localStorage.removeItem(ARMED_LS_KEY);
    } catch {
        // A blocked localStorage only costs the preference across relaunches.
    }
};

const rebuildSnapshot = (): void => {
    const armedNow = readArmed();
    const foreign = globalStatus.holders.filter((h) => h !== windowLabel());
    // 🔴 THE v1.22.1 FIX, in one place: the row reports the PROCESS-GLOBAL
    // truth. `hold` is what ANY window has asked the OS for (never a local
    // claim), and the reason is the composite of local gate + global mirror
    // — so a window with nothing running reads "Awake — agents working" the
    // moment another window starts an agent, instead of lying "sleep
    // allowed" while the machine demonstrably never sleeps.
    const localHold = supported && gate.hold;
    const hold = supported && (localHold || globalStatus.held);
    snapshot = {
        supported,
        armed: armedNow,
        // 🔴 Never claim a hold the platform can't take — on Linux the gate
        // still runs (harmlessly) but the OS has nothing, so reporting
        // `hold: true` there would be a lie in the one place that must not lie.
        hold,
        reason: supported
            ? effectiveSleepReason(
                  localHold,
                  gate.reason,
                  globalStatus.held,
                  globalStatus.reason,
              )
            : 'idle',
        primitive,
        sources: [...active].map((s) => SOURCE_LABELS[s]).sort(),
        foreignHolders: hold ? foreign : [],
    };
};

const notify = (): void => {
    rebuildSnapshot();
    for (const fn of [...subscribers]) fn();
};

/** Fold a Rust-side status into the process-global mirror. Idempotent; only
 *  notifies when something actually changed (the probe and every broadcast
 *  both land here, and a no-op broadcast must not churn renders). */
const applyGlobalStatus = (status: PowerStatusPayload): void => {
    const reason = parseHoldReason(status?.reason);
    const held = !!status?.held;
    const holders = Array.isArray(status?.holders) ? status.holders.filter((h) => typeof h === 'string') : [];
    if (held === globalStatus.held && reason === globalStatus.reason && holders.join('\u0000') === globalStatus.holders.join('\u0000')) {
        return;
    }
    globalStatus = { held, reason, holders };
    notify();
};

/**
 * Listen for Rust's `chatoss://power-status` broadcast (v1.22.1). Every
 * `power_set_hold` — from ANY window — emits the new global state, so this
 * window's row can say "Awake — agents working" while the agents run in a
 * different window. Without this, each window rendered only its own gate and
 * the windows visibly disagreed.
 */
const ensureGlobalListener = (): void => {
    if (globalListenerRegistered) return;
    globalListenerRegistered = true;
    if (!hasBridge()) return;
    void import('@tauri-apps/api/event')
        .then(({ listen }) =>
            listen<PowerStatusPayload>('chatoss://power-status', (event) => {
                applyGlobalStatus(event.payload);
            }),
        )
        .catch((err) => {
            // Best-effort sync — the assertion itself still works; only the
            // cross-window LABEL lag would. Reset so a later probe retries.
            globalListenerRegistered = false;
            console.warn('[chatoss] keep-awake: power-status listener failed', err);
        });
};

/**
 * Keep the ARMED preference honest across windows (v1.22.1). Each window
 * caches `armedState` after its first read, so a flip in window A would
 * otherwise never reach window B's switch — and worse, B's gate would keep
 * holding against a preference the user just turned OFF. Two nets:
 *   • the `storage` event — localStorage is shared across this app's
 *     same-origin windows, so B hears A's write immediately;
 *   • focus / visibilitychange — re-read localStorage when the user actually
 *     comes back to this window, covering platforms where the storage event
 *     doesn't cross webviews.
 */
const ensureArmedSync = (): void => {
    if (armedSyncRegistered) return;
    armedSyncRegistered = true;
    if (typeof window === 'undefined') return;
    window.addEventListener('storage', (e) => {
        if (e.key !== null && e.key !== ARMED_LS_KEY) return;
        armedState = e.newValue === '1';
        recompute();
    });
    const resync = (): void => {
        // Drop the cache so `readArmed` goes back to localStorage; if the
        // value didn't change, the gate is a fixed point and nothing happens.
        armedState = null;
        recompute();
    };
    window.addEventListener('focus', resync);
    document.addEventListener('visibilitychange', resync);
};

/** Push the decision to Rust, on the edge only. Rust is idempotent per key, so
 *  a duplicate is harmless — this just keeps the IPC quiet. */
const pushToOs = (hold: boolean): void => {
    if (!hasBridge()) return;
    if (pushed === hold) return;
    pushed = hold;
    void import('@tauri-apps/api/core')
        .then(({ invoke }) =>
            // One holder key PER WINDOW: each window has its own JS module
            // state, and window B going idle must not cancel window A's hold.
            // Rust refcounts the keys (power.rs `Tracker`). The REASON rides
            // along so every window can render WHY the process holds (v1.22.1)
            // — Rust sanitizes it to working|linger.
            invoke<PowerStatusPayload>('power_set_hold', {
                key: windowLabel(),
                hold,
                reason: gate.reason,
            }),
        )
        .then((status) => {
            if (!status) return;
            // The response IS the global state: our own push just became part
            // of it (and Rust broadcast it to every other window too).
            applyGlobalStatus(status);
            if (status.supported !== supported || status.primitive !== primitive) {
                supported = status.supported;
                primitive = status.primitive;
                notify();
            }
        })
        .catch((err) => {
            // Best-effort: a failed assertion must never break the app. Reset
            // the edge so the next transition retries.
            pushed = null;
            console.warn('[chatoss] keep-awake: power_set_hold failed', err);
        });
};

const scheduleLingerRelease = (): void => {
    const target = gate.lingerUntil;
    if (target === 0) {
        if (lingerTimer !== null) {
            clearTimeout(lingerTimer);
            lingerTimer = null;
            lingerTimerFor = 0;
        }
        return;
    }
    if (lingerTimer !== null && lingerTimerFor === target) return; // already armed
    if (lingerTimer !== null) clearTimeout(lingerTimer);
    lingerTimerFor = target;
    // +50ms so `now >= lingerUntil` is unambiguously true when it fires.
    lingerTimer = setTimeout(() => {
        lingerTimer = null;
        lingerTimerFor = 0;
        recompute();
    }, Math.max(0, target - Date.now()) + 50);
};

/** Re-run the gate and reconcile. The single funnel — every entry point below
 *  changes an input and calls this. */
const recompute = (): void => {
    const working = active.size > 0;
    const armedNow = readArmed();

    gate = nextSleepGate(gate, { working, armed: armedNow, now: Date.now() });

    scheduleLingerRelease();
    pushToOs(supported && gate.hold);
    // Always notify: `sources` (the tooltip) can change while the DECISION
    // doesn't — Code stops while Launch keeps going — and the snapshot has to
    // reflect that.
    notify();
};

/** Ask Rust once whether this platform has an assertion at all — and SEED the
 * global mirror: another window may already be holding when this one mounts,
 * and the row must not say "sleep allowed" for even that first paint (v1.22.1). */
const probeSupport = (): void => {
    if (probed) return;
    probed = true;
    ensureGlobalListener();
    ensureArmedSync();
    if (!hasBridge()) {
        // Browser preview: no bridge, so nothing can be held. Report
        // unsupported so the toggle hides rather than pretending.
        supported = false;
        primitive = 'no desktop bridge';
        notify();
        return;
    }
    void import('@tauri-apps/api/core')
        .then(({ invoke }) => invoke<PowerStatusPayload>('power_status'))
        .then((status) => {
            supported = !!status?.supported;
            primitive = status?.primitive ?? 'unknown';
            applyGlobalStatus(status);
            notify();
        })
        .catch((err) => {
            supported = false;
            primitive = 'unavailable';
            console.warn('[chatoss] keep-awake: power_status failed', err);
            notify();
        });
};

/** Register the belt-and-braces release. The OS drops the assertion on process
 *  exit regardless (that's the whole design) — this only makes it prompt. */
const ensureQuitRelease = (): void => {
    if (quitHandlerRegistered) return;
    quitHandlerRegistered = true;
    registerQuitHandler(() => {
        active.clear();
        pushToOs(false);
    });
    if (typeof window !== 'undefined') {
        // A CLOSED WINDOW IS NOT A QUIT on macOS — the process (and every PTY)
        // keeps running. But this window's holder key must go, or a closed
        // window would keep the machine awake with nothing to release it. The
        // assertion is refcounted per window in Rust, so the remaining windows'
        // keys keep it held for as long as THEY need it.
        const drop = (): void => {
            active.clear();
            pushed = null;
            pushToOs(false);
        };
        window.addEventListener('beforeunload', drop);
        window.addEventListener('pagehide', drop);
    }
};

// ── Public API ──────────────────────────────────────────────────────────────

/**
 * Report whether one source currently has real work in flight. Idempotent —
 * call it on every change; repeats are free.
 *
 * 🔴 Report only ACTIVE WORK, never process liveness. An idle Launch CLI parked
 * at its prompt, or an open terminal session, is not work: holding on those
 * would keep the machine awake forever (see the treatise in lib/launchStatus.ts
 * about exactly this confusion).
 */
export function reportSleepActivity(source: SleepActivitySource, working: boolean): void {
    const had = active.has(source);
    if (working === had) return;
    if (working) active.add(source);
    else active.delete(source);
    probeSupport();
    ensureQuitRelease();
    recompute();
}

/** The toggle: ON arms the automatic hold (assertion engaged while agents work,
 *  released — after the settle window — when they stop); OFF never engages it.
 *  There is no other mode and no timer (v1.20.0). */
export function setKeepAwakeArmed(on: boolean): void {
    if (readArmed() === on) return;
    armedState = on;
    saveArmed(on);
    probeSupport();
    ensureQuitRelease();
    recompute();
}

/** Read the toggle without subscribing (used by the toggle's onClick). */
export function isKeepAwakeArmed(): boolean {
    return readArmed();
}

/** Current state, for non-React callers / diagnostics. */
export function sleepBlockerSnapshot(): SleepBlockerView {
    return snapshot;
}

const subscribe = (fn: () => void): (() => void) => {
    // Re-run the funnel BEFORE the first getSnapshot: the toggle position
    // restored from localStorage (or defaulted to off) lands in the snapshot
    // before anything reads it. (probeSupport is async on desktop, so waiting
    // for its notify would flash the switch off for a frame.) recompute()
    // notifies, but nothing is subscribed yet — the caller's first
    // getSnapshot sees the reconciled state.
    recompute();
    rebuildSnapshot();
    probeSupport();
    ensureQuitRelease();
    subscribers.add(fn);
    return () => {
        subscribers.delete(fn);
    };
};

/** Subscribe a component to the effective keep-awake state. */
export function useSleepBlocker(): SleepBlockerView {
    return useSyncExternalStore(
        subscribe,
        () => snapshot,
        () => snapshot,
    );
}

/** Test-only: inject a Rust-side global status, as the
 * `chatoss://power-status` broadcast would. Not used by the app. */
export function __applyGlobalStatusForTests(status: PowerStatusPayload): void {
    applyGlobalStatus(status);
}

/** Test-only: reset the singleton between cases. Not used by the app. */
export function __resetSleepBlockerForTests(): void {
    active.clear();
    subscribers.clear();
    armedState = null;
    gate = IDLE_SLEEP_GATE;
    supported = true;
    primitive = 'unknown';
    probed = false;
    pushed = null;
    globalStatus = { held: false, reason: 'working', holders: [] };
    globalListenerRegistered = false;
    armedSyncRegistered = false;
    if (lingerTimer !== null) clearTimeout(lingerTimer);
    lingerTimer = null;
    lingerTimerFor = 0;
    rebuildSnapshot();
}
