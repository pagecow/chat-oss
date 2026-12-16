// The persisted cross-session in-flight spawn registry.
//
// Why this exists: the dedupe in spawnSubagent (useChat.ts) reads
// session-local React refs — conversationsRef and orchestratorSubagentsRef.
// A sub-agent spawned by ANOTHER ChatOSS window (or another session on the
// same machine) is invisible to those refs, so that session freely spawns a
// duplicate of the same work. This registry is the shared, durable record of
// what is currently in flight:
//
//   • WRITE-ON-SPAWN — spawnSubagent records the sub-agent the moment it
//     launches (before its turn fires).
//   • CLEARED-ON-SETTLE — checkSubagent / stopSubagent remove the entry when
//     the sub-agent finishes, fails, or is stopped, so a settled sub-agent
//     never blocks a fresh spawn.
//   • STALE TIMEOUT — an entry older than SPAWN_REGISTRY_STALE_MS (a crashed
//     session whose clear never ran) is ignored and cleaned up on read.
//
// Storage: one row per spawn key in the SQLite `kv` table (the same table the
// content-migration flag lives in), via the db_get_flag / db_set_flag /
// db_delete_flag Tauri commands — the db file is shared by every window of the
// app on this machine, which is exactly the cross-session visibility we need.
// Off-desktop (browser preview) it falls back to localStorage, which is also
// shared across windows of the same origin. One row per key (not one row
// holding the whole map) so a write-on-spawn is a single upsert and a
// clear-on-settle is a single delete — no read-modify-write race between
// sessions.
//
// All I/O is best-effort: a missed write only weakens cross-session dedupe,
// and must never break a spawn.

import { dbDeleteFlag, dbGetFlag, dbSetFlag, hasDesktopBridge } from '../../lib/desktop';
import { isStaleSpawnEntry } from './subagentNameKey';

/** One in-flight spawn record. Written at spawn, deleted at settle. */
export interface InFlightSpawnEntry {
    /** The sub-agent conversation id — what the dedupe hands back. */
    subAgentId: string;
    /** The orchestrator conversation that spawned it (diagnostic). */
    orchestratorConversationId: string;
    /** The raw task title (diagnostic; the KEY is the normalized form). */
    task: string;
    /** Epoch ms of the spawn — the staleness clock. */
    startedAt: number;
    /** 'running' at spawn; a terminal status must never block a fresh spawn. */
    status: 'running' | 'awaiting' | 'done' | 'failed' | 'stopped';
}

/** kv-table key prefix on desktop; localStorage key prefix in the browser. */
export const INFLIGHT_FLAG_PREFIX = 'subagent_inflight:';
export const INFLIGHT_LS_PREFIX = 'chatoss.subagentInflight.v1:';

/**
 * Parse + validate a stored entry. Pure (no I/O) so it is unit-testable.
 * Returns null for anything that is not a well-formed entry — a corrupt row
 * must read as "nothing in flight", never as a block.
 */
export function parseInflightSpawnEntry(raw: string | null): InFlightSpawnEntry | null {
    if (!raw) return null;
    try {
        const parsed = JSON.parse(raw) as Partial<InFlightSpawnEntry> | null;
        if (!parsed || typeof parsed !== 'object') return null;
        if (typeof parsed.subAgentId !== 'string' || !parsed.subAgentId) return null;
        if (typeof parsed.startedAt !== 'number' || !Number.isFinite(parsed.startedAt)) return null;
        return {
            subAgentId: parsed.subAgentId,
            orchestratorConversationId:
                typeof parsed.orchestratorConversationId === 'string' ? parsed.orchestratorConversationId : '',
            task: typeof parsed.task === 'string' ? parsed.task : '',
            startedAt: parsed.startedAt,
            status: parsed.status ?? 'running',
        };
    } catch {
        return null;
    }
}

/**
 * Read the in-flight entry for a spawn key. Returns null when there is none,
 * when it is malformed, or when it is STALE (older than the freshness window —
 * a crashed session) — and opportunistically deletes the stale row so it is
 * cleaned, not just ignored. Never throws: a storage failure reads as "no
 * entry" (dedupe degrades to the session-local checks).
 */
export async function readInflightSpawn(key: string): Promise<InFlightSpawnEntry | null> {
    try {
        const raw = hasDesktopBridge()
            ? await dbGetFlag(INFLIGHT_FLAG_PREFIX + key)
            : typeof localStorage !== 'undefined'
              ? localStorage.getItem(INFLIGHT_LS_PREFIX + key)
              : null;
        const entry = parseInflightSpawnEntry(raw);
        if (entry && isStaleSpawnEntry(entry)) {
            void clearInflightSpawn(key);
            return null;
        }
        return entry;
    } catch {
        return null;
    }
}

/**
 * Record a sub-agent as in flight (write-on-spawn). Best-effort: never throws.
 */
export async function writeInflightSpawn(key: string, entry: InFlightSpawnEntry): Promise<void> {
    try {
        const raw = JSON.stringify(entry);
        if (hasDesktopBridge()) {
            await dbSetFlag(INFLIGHT_FLAG_PREFIX + key, raw);
        } else if (typeof localStorage !== 'undefined') {
            localStorage.setItem(INFLIGHT_LS_PREFIX + key, raw);
        }
    } catch {
        // A missed write only weakens cross-session dedupe — never break a spawn.
    }
}

/**
 * Remove a sub-agent from the registry (clear-on-settle). Idempotent — a
 * missing row is success. Best-effort: never throws.
 */
export async function clearInflightSpawn(key: string): Promise<void> {
    try {
        if (hasDesktopBridge()) {
            await dbDeleteFlag(INFLIGHT_FLAG_PREFIX + key);
        } else if (typeof localStorage !== 'undefined') {
            localStorage.removeItem(INFLIGHT_LS_PREFIX + key);
        }
    } catch {
        // A missed clear only leaves a stale entry the timeout will sweep.
    }
}
