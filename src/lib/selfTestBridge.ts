// ── The self-test bridge wrappers (postmortem card 2) ───────────────────────
//
// Thin wrappers over the Rust commands src-tauri/src/self_test.rs declares,
// kept in their own module (like lib/pty.ts) so the suite runner
// (lib/selfTest.ts) never invokes Tauri directly. The commands here are SYNC
// metadata commands (argv flag, PATH resolution, two path joins) plus
// self_test_finish, whose spawn_blocking work ends in std::process::exit —
// none of them is the unbounded terminal/PTY IPC await the unraced-invokes
// guard exists for, and none of them can hang a turn.

import { invoke } from '@tauri-apps/api/core';
import { hasDesktopBridge } from './desktop';

/** How long the boot probe may wait for the bridge before the normal app
 *  boots anyway. This await sits on EVERY launch's critical path (main.tsx
 *  runs it before initContentStore), so it must be bounded: a bridge that
 *  never answers must degrade to "not a self-test", never to a blank window. */
export const SELF_TEST_PROBE_TIMEOUT_MS = 3_000;

/** The webview's boot probe: are we in diagnostics mode? Off-desktop (browser
 *  preview) answers false so the normal app boots; so does a bridge error or
 *  a probe that does not answer within SELF_TEST_PROBE_TIMEOUT_MS. */
export const selfTestEnabled = async (): Promise<boolean> => {
    if (!hasDesktopBridge()) return false;
    try {
        const probe = invoke<boolean>('self_test_enabled');
        const timeout = new Promise<boolean>((resolve) => {
            setTimeout(() => resolve(false), SELF_TEST_PROBE_TIMEOUT_MS);
        });
        return (await Promise.race([probe, timeout])) === true;
    } catch {
        return false;
    }
};

/** Is `name` resolvable on the SAME augmented PATH the real spawn uses? */
export const selfTestCliAvailable = async (name: string): Promise<boolean> => {
    if (!hasDesktopBridge()) return false;
    try {
        return await invoke<boolean>('self_test_cli_available', { name });
    } catch {
        return false;
    }
};

/** The isolated scratch dir the live spawns boot in (wiped + recreated). */
export const selfTestScratchDir = async (): Promise<string> => {
    if (!hasDesktopBridge()) throw new Error('The self-test requires the desktop app.');
    return await invoke<string>('self_test_scratch_dir');
};

/** A brand-new, genuinely untrusted directory for the folder-trust check —
 *  see runClaudeTrustCheck and self_test_untrusted_dir (Rust) for why the
 *  scratch dir cannot be used: its path has been trusted in ~/.claude.json
 *  since a previous run answered the dialog there, so it never exercises the
 *  trust path. */
export const selfTestUntrustedDir = async (): Promise<string> => {
    if (!hasDesktopBridge()) throw new Error('The self-test requires the desktop app.');
    return await invoke<string>('self_test_untrusted_dir');
};

/** The absolute path the JSON report will be written to. */
export const selfTestReportPath = async (): Promise<string> => {
    if (!hasDesktopBridge()) throw new Error('The self-test requires the desktop app.');
    return await invoke<string>('self_test_report_path');
};

/** Finish the run: persist the report, print the summary, exit with the
 *  gate's code. This EXITS THE PROCESS — it never resolves in practice. */
export const selfTestFinish = async (req: {
    reportJson: string;
    summaryLines: string[];
    exitCode: number;
}): Promise<void> => {
    if (!hasDesktopBridge()) throw new Error('The self-test requires the desktop app.');
    await invoke<void>('self_test_finish', { req });
};

/** Mirror one progress line to the packaged app's own stdout (self_test_log —
 *  a no-op outside --self-test mode). Fire-and-forget: a progress line is
 *  diagnostics, never a gate, so the caller (SelfTestApp's `log()`) must never
 *  await an IPC round-trip for it or fail a run because it didn't land.
 *  Without this, stdout stayed silent for the WHOLE suite — run-self-test.sh
 *  and CI saw nothing until the 10-minute Rust watchdog fired, with no way to
 *  tell which step (or which CLI) a hang was stuck on. */
export const selfTestLog = (line: string): void => {
    if (!hasDesktopBridge()) return;
    void invoke('self_test_log', { line }).catch(() => {});
};
