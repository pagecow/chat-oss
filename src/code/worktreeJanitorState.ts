// What the worktree janitor remembers between runs: when it last STARTED for a project (so the
// background sweep is throttled), and a short summary of what the last run did (so the Worktrees
// page can say "Last cleanup: removed 3 worktrees (2.1 GB)" instead of the user wondering why disk
// space moved).
//
// Pure: storage is injected (localStorage in the app, a Map in tests) and every function swallows
// a storage failure — losing this state only means the sweep runs once more than it needed to.

import { pathKey } from '../lib/paths';
import type { JanitorReport, RemovalKind } from './worktreeJanitor';

export const JANITOR_STATE_KEY = 'chatoss.worktreeJanitor.v1';

/** The background sweep runs at most this often per project (opening a project is cheap; scanning one is not). */
export const JANITOR_MIN_INTERVAL_MS = 6 * 3_600_000;

/**
 * How often an app that STAYS open asks whether the sweep is due. The throttle above decides whether it actually
 * runs (the check is one localStorage read), so this only has to be no slower than that interval — without it the
 * sweep ran only when a project was opened, and a desktop app left running for weeks never ran it at all.
 */
export const JANITOR_RECHECK_MS = 3_600_000;

/** Never remember more than this many projects. */
const MAX_PROJECTS = 40;
const MAX_LISTED = 20;

export interface StorageLike {
    getItem(key: string): string | null;
    setItem(key: string, value: string): void;
}

export interface StoredJanitorRun {
    at: number;
    mode: 'auto' | 'manual';
    removed: { name: string; kind: RemovalKind; bytes: number | null; reason: string }[];
    removedCount: number;
    freedBytes: number;
    /** `sha` is the tip the branch had — `git branch <branch> <sha>` brings it back. */
    deletedBranches: { branch: string; sha: string | null }[];
    deletedBranchCount: number;
    keptCount: number;
    foreignCount: number;
    errors: string[];
}

interface ProjectState {
    startedAt: number;
    run?: StoredJanitorRun;
}

type State = Record<string, ProjectState>;

const isNumber = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);

function readState(storage: StorageLike | null | undefined): State {
    if (!storage) return {};
    try {
        const raw = storage.getItem(JANITOR_STATE_KEY);
        if (!raw) return {};
        const parsed: unknown = JSON.parse(raw);
        if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return {};
        const out: State = {};
        for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
            if (typeof value !== 'object' || value === null) continue;
            const entry = value as { startedAt?: unknown; run?: unknown };
            if (!isNumber(entry.startedAt)) continue;
            out[key] = { startedAt: entry.startedAt, run: isStoredRun(entry.run) ? entry.run : undefined };
        }
        return out;
    } catch {
        return {};
    }
}

const isStoredRun = (value: unknown): value is StoredJanitorRun =>
    typeof value === 'object' &&
    value !== null &&
    isNumber((value as StoredJanitorRun).at) &&
    Array.isArray((value as StoredJanitorRun).removed) &&
    isNumber((value as StoredJanitorRun).removedCount) &&
    Array.isArray((value as StoredJanitorRun).deletedBranches);

function writeState(storage: StorageLike, state: State): void {
    const entries = Object.entries(state);
    const kept = entries.length > MAX_PROJECTS ? entries.sort((a, b) => b[1].startedAt - a[1].startedAt).slice(0, MAX_PROJECTS) : entries;
    storage.setItem(JANITOR_STATE_KEY, JSON.stringify(Object.fromEntries(kept)));
}

/** Has the background sweep not run for this project within the interval? */
export function shouldRunAuto(storage: StorageLike | null | undefined, root: string, now: number, intervalMs = JANITOR_MIN_INTERVAL_MS): boolean {
    const entry = readState(storage)[pathKey(root)];
    return !entry || now - entry.startedAt >= intervalMs || entry.startedAt > now; // a clock that went backwards must not stall the sweep
}

/**
 * Claim the slot BEFORE scanning. Two engines (Code and Create) each mount a worktree hook, and both
 * see "no recent run" until one of them writes — claiming first means only one of them scans.
 */
export function markStarted(storage: StorageLike | null | undefined, root: string, now: number): void {
    if (!storage) return;
    try {
        const state = readState(storage);
        const key = pathKey(root);
        state[key] = { ...state[key], startedAt: now };
        writeState(storage, state);
    } catch {
        // see the header.
    }
}

/** A report, reduced to what the UI shows (capped, so the stored state stays small). */
export function toStoredRun(report: JanitorReport, mode: 'auto' | 'manual'): StoredJanitorRun {
    return {
        at: report.at,
        mode,
        removed: report.removed.slice(0, MAX_LISTED).map((r) => ({ name: r.name, kind: r.kind, bytes: r.bytes, reason: r.reason })),
        removedCount: report.removed.length,
        freedBytes: report.removed.reduce((sum, r) => sum + (r.bytes ?? 0), 0),
        deletedBranches: report.deletedBranches.slice(0, MAX_LISTED).map((b) => ({ branch: b.branch, sha: b.sha })),
        deletedBranchCount: report.deletedBranches.length,
        keptCount: report.kept.length,
        foreignCount: report.foreignCount,
        errors: report.errors.slice(0, 5),
    };
}

export function saveRun(storage: StorageLike | null | undefined, root: string, report: JanitorReport, mode: 'auto' | 'manual'): void {
    if (!storage) return;
    try {
        const state = readState(storage);
        const key = pathKey(root);
        state[key] = { startedAt: state[key]?.startedAt ?? report.at, run: toStoredRun(report, mode) };
        writeState(storage, state);
    } catch {
        // see the header.
    }
}

/** The most recent run for a project, or null. */
export function lastRun(storage: StorageLike | null | undefined, root: string): StoredJanitorRun | null {
    return readState(storage)[pathKey(root)]?.run ?? null;
}
