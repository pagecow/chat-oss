// The app-side half of the scratch expiry: the real Tauri bridge (pathSize / scratchPrune) and localStorage for
// the throttle. Kept out of scratchpad.ts so its logic and tests never import the bridge — the same split as
// worktreeJanitorApp.ts / worktreeJanitor.ts — and out of useChat.ts, so the engine's call site stays one line
// that prReviewMode.test.ts can pin to the read-only gate.
//
// Import this ONLY from the engine, never from a test.

import { execCommand, pathSize, scratchPrune } from '../lib/desktop';
import { SCRATCH_DIR, pruneScratchIfDue, scratchOwnedByProject, type ScratchRun } from './scratchpad';

/** localStorage can be absent or throw (private mode, a test runtime); the throttle then just checks more often. */
const storage = (): Storage | null => {
    try {
        return typeof localStorage === 'undefined' ? null : localStorage;
    } catch {
        return null;
    }
};

/**
 * Expire old entries in `<root>/tmp/scratch` (21 days; 3 once the folder passes ~2 GB), at most once per project
 * per 6 hours. Never throws. The caller gates it on `!blocksProjectWrites(mode)`: deleting is a write, and a
 * Plan / Ask / PR Review turn must not touch the user's project.
 */
export function pruneScratchForProject(root: string | null): Promise<ScratchRun | null> {
    return pruneScratchIfDue(root, { pathSize, scratchPrune, projectOwnsScratch, storage: storage(), now: Date.now });
}

/** Is tmp/scratch the project's own (committed there, or not gitignored)? The decision lives in `scratchOwnedByProject`. */
async function projectOwnsScratch(root: string): Promise<boolean> {
    const tracked = await execCommand(`git ls-files -- ${SCRATCH_DIR}`, root, 20_000);
    // `-q`: the answer is the exit code. Only asked when nothing is tracked.
    const ignored = tracked.exit_code === 0 && !tracked.timed_out && tracked.stdout.trim().length === 0 ? await execCommand(`git check-ignore -q -- ${SCRATCH_DIR}`, root, 20_000) : null;
    return scratchOwnedByProject(tracked, ignored);
}
