// Pure helpers for the sub-agent spawn dedupe key — the shared identity of a
// piece of delegated work, used by BOTH the session-local dedupe in
// useChat.ts and the persisted cross-session in-flight registry
// (subagentSpawnRegistry.ts).
//
// Why this exists: the dedupe used to compare raw task titles, so
// "Settings → Local Servers: Ollama download link" and
// "Settings Local Servers: Ollama download link" (missing the "→") were seen as
// DIFFERENT tasks and both spawned. Every title comparison now goes through
// normalizeSubagentTaskTitle, and the persisted registry key is built from the
// normalized form, so near-identical re-issues collide no matter which session
// issues them.
//
// Dependency-free on purpose: this module is unit-tested with npx tsx and must
// never pull in React, the Tauri bridge, or the DB layer.

/** How long an in-flight spawn entry stays authoritative. A sub-agent that
 *  outlives this window (its session crashed, its settle-clear was lost) is
 *  treated as gone: the entry is ignored and cleaned up, so a crashed session
 *  can never block a re-spawn forever. */
export const SPAWN_REGISTRY_STALE_MS = 2 * 60 * 60 * 1000; // 2 hours

/**
 * The normalized identity of a task title. Removes non-ASCII characters
 * (arrows like →, emoji, accented letters), lowercases, replaces punctuation
 * with spaces, and collapses internal whitespace:
 *
 *   "Settings → Local Servers: Ollama download link"
 *   → "settings local servers ollama download link"
 *
 * Two titles that normalize to the same string are the SAME task for dedupe
 * purposes.
 */
export function normalizeSubagentTaskTitle(title: string): string {
    return title
        // NFKD decomposes accented letters (é → e + combining accent) and
        // ligatures so the non-ASCII step below keeps the base letter.
        .normalize('NFKD')
        // Every non-ASCII character (arrows, emoji, combining accents, CJK,
        // curly quotes…) becomes a word boundary. Replacing with a space
        // rather than deleting means "FIX—PARSER" and "FIX PARSER" collide,
        // while "Settings → Local Servers" still collapses to the same string
        // as "Settings Local Servers".
        .replace(/[^\u0000-\u007F]/g, ' ')
        .toLowerCase()
        // ASCII punctuation becomes a word separator too (":" in
        // "Servers: Ollama").
        .replace(/[^a-z0-9\s]/g, ' ')
        // Collapse runs of whitespace (including the gaps left by stripped
        // characters) to single spaces.
        .replace(/\s+/g, ' ')
        .trim();
}

/**
 * The persisted-registry key for a spawn. The Kanban card is the strongest
 * identity of a piece of work: when a card id is present it IS the key (a
 * different card is different work even with an identical title). Without a
 * card, the key is the normalized title + the project root, so the same task
 * issued from any session against the same repo collides, while the same
 * title on a different project does not.
 */
export function subagentRegistryKey(opts: {
    cardId?: string | null;
    task: string;
    projectRoot?: string | null;
}): string {
    if (opts.cardId) return `card:${opts.cardId}`;
    const normalized = normalizeSubagentTaskTitle(opts.task);
    const root = (opts.projectRoot ?? '').trim();
    return `task:${normalized}|${root}`;
}

/** True when the entry's startedAt is older than the freshness window — the
 *  entry is ignored (and cleaned up) rather than blocking a new spawn. */
export function isStaleSpawnEntry(entry: { startedAt: number }, now: number = Date.now()): boolean {
    return now - entry.startedAt > SPAWN_REGISTRY_STALE_MS;
}

/** The statuses that mean "this sub-agent is still in flight". A settled
 *  entry (done/failed/stopped) must NEVER block a fresh spawn — that was the
 *  original dedupe bug (a dead sub-agent's id was handed back). */
export function isActiveSpawnStatus(status: string | undefined): boolean {
    return status === 'running' || status === 'awaiting';
}

/**
 * The key to CLEAR at settle for a sub-agent conversation. The key stamped on
 * the conversation at spawn (`inflightRegistryKey`) is authoritative: the
 * settle-time recomputation used to drift from the spawn-time key, and a
 * drifted clear deletes a DIFFERENT row while the real entry survives until
 * it goes stale (~2h) — blocking a legitimate re-spawn. Two observed drifts:
 *
 *   • a card_id passed WITHOUT an @-attached board wrote `card:X` at spawn
 *     (the key is built from the spawn's cardId), but the settle path
 *     recomputed `task:…|root` (the card link is only recorded when a board
 *     is attached), so the `card:X` row was never cleared;
 *   • an orchestrator running in a worktree wrote the worktree path as the
 *     root, while createWorktree corrected the sub-agent's projectRoot to
 *     the main checkout, so the settle recomputation used a different root.
 *
 * The stamped key is computed ONCE at spawn and reused verbatim at settle, so
 * it can never drift. The recomputed fallback keeps legacy conversations
 * (spawned before the stamp existed) clearing as well as they ever did.
 */
export function inflightSettleKey(
    sub: {
        inflightRegistryKey?: string | null;
        orchestratorTask?: string | null;
        title: string;
        projectRoot?: string | null;
    },
    cardId: string | null,
): string {
    if (sub.inflightRegistryKey) return sub.inflightRegistryKey;
    return subagentRegistryKey({
        cardId,
        task: sub.orchestratorTask ?? sub.title ?? '',
        projectRoot: sub.projectRoot ?? null,
    });
}

/**
 * True when the persisted in-flight entry must NOT block this spawn: the
 * orchestrator is deliberately re-spawning the PREVIOUS attempt (resume_of /
 * repair_of points at the entry's own sub-agent). The dead attempt's entry
 * must not hand its id back — that would silently block the resume. An entry
 * for a DIFFERENT sub-agent (another session's fresh spawn of the same task)
 * still blocks, because that sub-agent is genuinely in flight.
 */
export function isRespawnOfEntry(
    entry: { subAgentId: string },
    resumeOf?: string,
    repairOf?: string,
): boolean {
    return Boolean(
        (resumeOf && entry.subAgentId === resumeOf) || (repairOf && entry.subAgentId === repairOf),
    );
}

/**
 * The full registry-block decision for a spawn. An active persisted entry
 * blocks the spawn UNLESS it is the previous attempt being resumed/repaired
 * AND that target is no longer active in the session-local state (it died
 * mid-work — the case the exemption exists for). A resume_of/repair_of of a
 * STILL-RUNNING sub-agent must still block: that sub-agent is in flight, and
 * handing its id back is the correct answer.
 */
export function inflightEntryBlocksSpawn(
    entry: { subAgentId: string },
    opts: { resumeOf?: string; repairOf?: string; resumeTargetActive: boolean },
): boolean {
    if (!isRespawnOfEntry(entry, opts.resumeOf, opts.repairOf)) return true;
    return opts.resumeTargetActive;
}
