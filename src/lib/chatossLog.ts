// Rolling log file (RC-8) — there was NO ChatOSS log to read after a failure.
//
// chatossLog() appends one line to <app-data-dir>/Logs/chatoss.log via the
// Rust append_log command (rotates past ~1MB). Off-desktop it falls back to
// console.log. Update/install failures route through here so a failed update
// always leaves a diagnosable trace on disk.

import { hasDesktopBridge } from './desktop';

export const chatossLog = (line: string): void => {
    try {
        console.log(`[chatoss] ${line}`);
    } catch {
        // ignore
    }
    if (!hasDesktopBridge()) return;
    void import('@tauri-apps/api/core')
        .then(({ invoke }) => invoke('append_log', { line }))
        .catch(() => {
            // best-effort — the console copy above still exists
        });
};
