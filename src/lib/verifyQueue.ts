// Heavy-verification gate — bounds how many test / type-check / build commands
// run AT ONCE across every Code chat in the process.
//
// 🔴 Why this exists. Orchestrate spawns N sub-agents, each in its own worktree,
// and each one wants to verify its own work — which is GOOD (a sub-agent that
// cannot test cannot self-correct, and a sub-agent that hands back broken code
// costs a whole respawn with a fresh, contextless model to fix it). The problem
// is only ever CONCURRENCY: `tsc --noEmit` on a project this size holds roughly
// 0.5–1.5 GB and vitest spawns a worker per core by default, so six sub-agents
// verifying simultaneously can exhaust even a large machine, and every one of
// them gets slower while it happens. Unbounded parallel verification is how a
// 16 GB laptop ends up swapping with six type-checkers live.
//
// So: keep the self-correction, cap the simultaneity. Verification requests
// queue and run a few at a time instead of being refused. This is the same
// remedy as `queueWorktreeGit` in useWorktreeOps (which serializes
// `git worktree add` because git takes repo-wide locks) — one shared,
// module-scoped gate so the Code and Create engines, and every sub-agent under
// them, contend for ONE budget against the one machine they all share.
//
// NOT covered here on purpose: `npm run tauri build` and release tooling. Those
// are far heavier than a test run and are orchestrator-level work by design (see
// AGENTS.md golden rule #10) — they should never be racing anything.

// ── How many at once ────────────────────────────────────────────────────────
//
// Derived from CPU count, which is the only reliable cross-platform signal a
// webview has. There is deliberately no native RAM probe: `navigator.
// deviceMemory` is Chromium-only (absent in WKWebView, which is the real
// runtime here — see AGENTS.md on verifying in the packaged app, not Chrome),
// and shelling out to `sysctl hw.memsize` / `/proc/meminfo` / `wmic` would mean
// three platform-specific command paths, exactly the POSIX-only trap golden
// rule #9 forbids. Core count tracks installed RAM closely enough in practice:
// the 16 GB machines this is tuned for are 8-core Apple Silicon or 4–8-core
// Intel, which land on 1–2 slots and stay well inside their memory budget.
//
// If a real memory reading is ever wanted, the clean upgrade is the `sysinfo`
// crate behind a Tauri command (pure Rust, genuinely cross-platform, no shell)
// feeding an override here — this module is the only place that would change.
const MAX_VERIFY_SLOTS = 3;

export function verifySlotLimit(): number {
    let cores = 0;
    try {
        cores = typeof navigator !== 'undefined' ? (navigator.hardwareConcurrency ?? 0) : 0;
    } catch {
        cores = 0;
    }
    // Unknown core count → the conservative floor rather than an optimistic guess.
    if (!cores || !Number.isFinite(cores)) return 1;
    // A quarter of the cores: 4 cores → 1, 8 → 2, 12+ → 3. Leaves the machine
    // responsive (the app itself, the streaming UI, and the agent's own file I/O
    // all need headroom) instead of dedicating every core to test runners.
    const byCores = Math.floor(cores / 4);
    // Where a memory hint IS available (Chromium-family webviews), let a
    // small-RAM machine pull the limit down further. Never lets it go UP.
    let byMemory = MAX_VERIFY_SLOTS;
    try {
        const reported = (navigator as unknown as { deviceMemory?: number }).deviceMemory;
        if (typeof reported === 'number' && reported > 0) {
            byMemory = reported <= 4 ? 1 : reported <= 8 ? 2 : MAX_VERIFY_SLOTS;
        }
    } catch {
        // Absent (the normal case in WKWebView) — cores alone decide.
    }
    return Math.max(1, Math.min(MAX_VERIFY_SLOTS, byCores, byMemory));
}

// ── What counts as heavy ────────────────────────────────────────────────────
//
// Matched on the command STRING, since that is all run_command carries. Kept
// deliberately narrow: gating a command that is actually cheap would serialize
// work for no reason, so only the genuinely expensive, well-known verification
// entry points are listed. Anything unmatched runs immediately, exactly as
// before — this gate can slow work down but must never block it.
const HEAVY_VERIFY_PATTERNS: RegExp[] = [
    // TypeScript type-checking — the single most common one here, and the one
    // most likely to be running in every worktree at once.
    /\btsc\b/,
    // Test runners.
    /\bvitest\b/,
    /\bjest\b/,
    /\bplaywright\b/,
    /\bmocha\b/,
    /\bpytest\b/,
    /\bcargo\s+(test|clippy|check|build)\b/,
    /\bgo\s+test\b/,
    // Package-script entry points that almost always wrap the above. `npm test`
    // and `npm run build|test|typecheck|check|lint|verify|e2e` in any of the
    // common runners.
    /\b(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?(?:test|build|typecheck|type-check|check|lint|verify|e2e)\b/,
    // Direct invocation of this repo's own tsx-based unit tests (AGENTS.md: the
    // `*.test.ts` files run under `npx tsx <file>`).
    /\btsx\s+\S*\.test\.ts\b/,
    // Vite/Next/webpack production builds.
    /\b(?:vite|next|webpack)\s+build\b/,
];

// 🔴 Dependency management is NOT verification, and must be checked FIRST. The
// runner patterns above match a bare tool name anywhere in the string, so
// `npm install --save-dev vitest` or `yarn add jest` would otherwise be gated as
// if they were test runs — queueing installs behind other agents' test suites,
// which is both pointless and a way to stall a sub-agent's very first step.
// (Caught by verifyQueue.test.ts rather than in production.)
const PACKAGE_MANAGEMENT = /\b(?:npm|pnpm|yarn|bun)\s+(?:install|i|ci|add|remove|rm|uninstall|un|update|upgrade|link|unlink|dedupe|audit|prune)\b/;

/** True when this command is an expensive verification run worth serializing. */
export function isHeavyVerifyCommand(command: string): boolean {
    const normalized = command.toLowerCase();
    if (PACKAGE_MANAGEMENT.test(normalized)) return false;
    return HEAVY_VERIFY_PATTERNS.some((pattern) => pattern.test(normalized));
}

// ── The gate ────────────────────────────────────────────────────────────────
//
// A counting semaphore rather than the single serial chain queueWorktreeGit
// uses: git worktree mutation must be strictly one-at-a-time (shared lock
// files), but verification just needs a CEILING, and allowing 2–3 keeps a
// multi-sub-agent run from becoming effectively sequential.

let active = 0;
const waiting: (() => void)[] = [];

// A stuck verification must never wedge the queue forever. If a slot does not
// free within this window the waiter proceeds anyway: over-subscribing the
// machine is bad, but deadlocking every sub-agent behind one hung test run is
// worse, and unrecoverable without a restart.
const MAX_WAIT_MS = 15 * 60 * 1000;

/**
 * Take a verification slot, waiting if the machine is already at its limit.
 * Returns the release function — the caller MUST call it in a `finally`, or the
 * slot leaks and the ceiling ratchets down for the rest of the session.
 */
export async function acquireVerifySlot(): Promise<{ release: () => void; waitedMs: number }> {
    const startedAt = Date.now();
    if (active >= verifySlotLimit()) {
        await new Promise<void>((resolve) => {
            let settled = false;
            const wake = (): void => {
                if (settled) return;
                settled = true;
                clearTimeout(timer);
                resolve();
            };
            const timer = setTimeout(() => {
                if (settled) return;
                settled = true;
                // Drop this waiter from the queue so a later release doesn't wake
                // an already-running caller and over-count `active`.
                const idx = waiting.indexOf(wake);
                if (idx !== -1) waiting.splice(idx, 1);
                console.warn(
                    `[chatoss] verify queue: waited ${MAX_WAIT_MS}ms for a slot and gave up — ` +
                        `running anyway (a previous verification may be hung).`,
                );
                resolve();
            }, MAX_WAIT_MS);
            waiting.push(wake);
        });
    }
    active += 1;
    let released = false;
    return {
        waitedMs: Date.now() - startedAt,
        release: () => {
            // Idempotent: a double release would inflate the ceiling.
            if (released) return;
            released = true;
            active = Math.max(0, active - 1);
            const next = waiting.shift();
            if (next) next();
        },
    };
}

/** Test/diagnostic view of the gate. Not used by the turn loop. */
export function verifyQueueState(): { active: number; waiting: number; limit: number } {
    return { active, waiting: waiting.length, limit: verifySlotLimit() };
}
