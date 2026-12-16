import { useEffect } from 'react';
import { driveBackupRun, driveBackupStatus } from './driveBackupApi';
import { hasDesktopBridge } from './desktop';
import { isLeaderWindowAsync } from './windowState';

// Automatic Drive backup.
//
// The user turns this on once in Drive → Backup, and from then on files reach
// their bucket without opening anything. So the trigger CANNOT live in the Drive
// section — that would only run while the app happened to be on screen. It lives
// here, mounted once by App.tsx.
//
// 🔴 LEADER-WINDOW ONLY. Multiple ChatOSS windows each mounting this would each
// drain the same queue and upload every file N times. This repo has been bitten
// by exactly that (the Auto app fired a daily task 4× because every window
// believed it was the leader), so the gate is the async leader check, not the
// synchronous one — the sync global is not populated during early boot for a
// freshly-created window.
//
// The cadence is deliberately unhurried: a debounce after a change, plus a slow
// safety-net interval. A backup is not latency-sensitive, and hammering someone's
// S3 bill on every keystroke of an agent writing a file would be rude.

/** Wait this long after the last Drive change before uploading. */
const DEBOUNCE_MS = 30_000;
/** Safety net: catch anything the change signal missed (another window's write,
 *  a failed earlier run) without polling hard. */
const SWEEP_MS = 10 * 60_000;

export const useDriveAutoBackup = (): void => {
    useEffect(() => {
        if (!hasDesktopBridge()) return undefined;

        let disposed = false;
        let debounce: ReturnType<typeof setTimeout> | null = null;
        let running = false;

        const maybeRun = async (): Promise<void> => {
            if (disposed || running) return;
            try {
                if (!(await isLeaderWindowAsync())) return;
                const status = await driveBackupStatus();
                // Not configured, switched off, or nothing to do — cheapest exit.
                if (!status.configured || !status.automatic || status.pending === 0) return;
                running = true;
                const result = await driveBackupRun();
                if (result.failed > 0) {
                    // Left on the row as backup_error; log once so a persistent
                    // failure is discoverable without opening the Drive app.
                    console.warn(
                        `[drive-backup] ${result.failed} file(s) failed: ${result.errors[0] ?? 'unknown error'}`,
                    );
                }
            } catch (err) {
                // Never throw from a background sweep — a transient network error
                // must not surface as an unhandled rejection.
                console.warn('[drive-backup] automatic backup skipped:', err);
            } finally {
                running = false;
            }
        };

        const schedule = (): void => {
            if (debounce) clearTimeout(debounce);
            debounce = setTimeout(() => {
                debounce = null;
                void maybeRun();
            }, DEBOUNCE_MS);
        };

        // Drive change notifications are per-container, and this needs ALL of
        // them, so subscribe to the module-level signal rather than one container.
        let unsubscribe: (() => void) | undefined;
        void import('./driveApi').then(({ subscribeDriveChangedAny }) => {
            if (disposed) return;
            unsubscribe = subscribeDriveChangedAny?.(schedule);
        });

        const sweep = setInterval(() => void maybeRun(), SWEEP_MS);
        // One run shortly after launch, so a machine that was off while files
        // changed catches up without waiting for the first sweep.
        const initial = setTimeout(() => void maybeRun(), 20_000);

        return () => {
            disposed = true;
            if (debounce) clearTimeout(debounce);
            clearTimeout(initial);
            clearInterval(sweep);
            unsubscribe?.();
        };
    }, []);
};
