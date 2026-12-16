// Claude Code's folder-trust entry (~/.claude.json), seeded BEFORE a Launch
// spawn's CLI starts.
//
// 🔴 WHY THIS EXISTS — see the section header in src-tauri/src/launch.rs
// ("Claude Code folder-trust seeding"). Every Launch agent gets a FRESH git
// worktree, so every claude spawn would hit the folder-trust dialog; the
// screen-level answer (lib/launchTrust.ts) races the CLI's own redraw, and the
// lost race QUITS the CLI: two concurrent answers send two Downs, the dialog's
// two-item list WRAPS back onto "No, exit", and the Enter that follows exits
// with code 1 (reproduced live on claude 2.1.272 — one `[down, enter]` grants
// trust, a duplicated one kills the spawn). Seeding the CLI's own config before
// it starts skips the dialog deterministically; the screen answer stays as the
// fallback for everything seeding cannot cover.
//
// Thin wrapper over the Rust command, like lib/pty.ts wraps its commands. The
// caller (the launch spawn path / the packaged self-test) races the await — the
// command is a read-modify-write of a file, so it is bounded like any I/O.

import { invoke } from '@tauri-apps/api/core';
import { hasDesktopBridge } from './desktop';

/**
 * Set (`accepted: true`) or clear (`false`) Claude Code's folder-trust
 * acceptance for `cwd` (plus its ancestors up to `root` when seeding; clearing
 * is surgical — the exact directory only). Returns how many project entries
 * changed; 0 = the config already said this, and the file was NOT rewritten.
 *
 * Best-effort by contract: the caller swallows errors (the screen-level trust
 * answer remains the fallback) and should surface a failure only as a note,
 * never as a spawn failure.
 */
export const claudeTrustSet = (cwd: string, root: string | null, accepted: boolean): Promise<number> => {
    if (!hasDesktopBridge()) return Promise.resolve(0);
    return invoke<number>('claude_trust_set', { cwd, root: root ?? null, accepted });
};
