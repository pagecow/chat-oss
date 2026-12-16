// The real half of PR Review's injected ports: the desktop shell, the app-data
// folder and the git worktree commands. Kept out of turn/prReviewHandlers.ts so
// the handlers (and their tests) never import the Tauri bridge — the same split as
// lib/remix.ts (pure) and lib/remixApp.ts (the wiring).
//
// Import this ONLY from the engine (useChat.ts), never from a test.

import { appDataDir, detectPlatform, execCommand, gitListWorktrees, gitWorktreeAdd, writeAppData } from '../lib/desktop';
import { quoteArg, withToolPath } from '../lib/prReviewGh';
import { touchLease } from '../lib/reviewCheckouts';
import type { PrReviewPorts } from './turn/prReviewHandlers';

/** A command that already carries the tool-PATH prefix (ghApiCommand adds it). */
const hasToolPath = (command: string): boolean => command.startsWith('export PATH=');

export const makePrReviewPorts = (): PrReviewPorts => {
    const platform = detectPlatform();
    return {
        platform,
        // exec_command keeps stdout and stderr apart — `gh api` prints JSON on one and
        // its diagnostics on the other, and the agent's own run_command merges them.
        // The Homebrew PATH prefix is added to every command that lacks it: a GUI app's
        // PATH is minimal on macOS, so a bare `git` from a Homebrew install (or `gh`)
        // would otherwise be invisible.
        exec: (command, cwd, timeoutMs) =>
            execCommand(hasToolPath(command) ? command : withToolPath(command, platform), cwd ?? null, timeoutMs ?? null),
        // The review body travels to `gh api --input` as a FILE: multi-line JSON with
        // quotes survives that on every shell, where quoting it into a command line
        // would not (cmd.exe cannot carry a newline at all).
        writeTemp: async (name, content) => {
            const dir = await appDataDir();
            if (!dir) throw new Error('The ChatOSS data folder is not available, so the review cannot be written for GitHub.');
            await writeAppData(`pr-review/${name}`, content);
            const sep = dir.includes('\\') && !dir.includes('/') ? '\\' : '/';
            return `${dir}${sep}pr-review${sep}${name}`;
        },
        removeTemp: async (absPath) => {
            const command = platform === 'windows' ? `del /q ${quoteArg(absPath, platform)}` : `rm -f ${quoteArg(absPath, platform)}`;
            await execCommand(command, null, 10_000);
        },
        listWorktrees: (root) => gitListWorktrees(root),
        // `reuseBranch`: a leftover pr-<n>-review branch from an earlier checkout is
        // adopted rather than failing with BRANCH_EXISTS; the handler then detaches it
        // at the exact head SHA either way.
        addWorktree: async ({ root, branch, startPoint, folder }) => {
            const info = await gitWorktreeAdd({ branch, startPoint, folder, reuseBranch: true, excludeOnly: true, root });
            return { path: info.path };
        },
        // The lease the worktree janitor reads (lib/reviewCheckouts.ts). localStorage can be
        // absent or throw (private mode, a test runtime); touchLease swallows both.
        noteCheckout: (absPath, sha) => {
            let storage: Storage | null = null;
            try {
                storage = typeof localStorage === 'undefined' ? null : localStorage;
            } catch {
                storage = null;
            }
            touchLease(storage, absPath, sha, Date.now());
        },
        now: () => Date.now(),
    };
};
