// ── Terminal diagnostics formatting (postmortem card 5) ─────────────────────
//
// The model-facing half of diagnose_terminal: turns the raw
// TerminalSessionStats (lib/pty.ts) + captured webview errors into the report
// the agent reads. Pure and dependency-free so terminalDiagnostics.test.ts can
// run it under bare `npx tsx`.
//
// The report is deliberately EVIDENCE-FIRST: every line names a measurement
// and what it means, so a model diagnosing a frozen terminal reasons from the
// numbers (chunks still arriving? acks pending? painted == buffer?) instead of
// guessing from the screen — the exact failure mode the postmortem describes.

import type { TerminalSessionStats } from './pty';

/** One captured webview error, as list_debug_errors returns it. */
export interface DebugErrorEntry {
    id: number;
    message: string;
    stack: string | null;
    source: string | null;
    appVersion: string | null;
    createdAt: number;
}

/** The DEC modes worth naming in the report (the ones the postmortem's hunt
 *  turned on: alternate screen, bracketed paste, synchronized output). */
const NAMED_DEC_MODES: Record<number, string> = {
    1049: 'alternate screen',
    2004: 'bracketed paste',
    2026: 'synchronized output',
    25: 'cursor visible',
    1: 'application cursor keys',
    47: 'alternate screen (47)',
    1047: 'alternate screen (1047)',
    1048: 'alternate screen (1048)',
};

const describeDecModes = (modes: number[]): string => {
    if (!modes.length) return 'none';
    return modes
        .map((mode) => (NAMED_DEC_MODES[mode] ? `${mode} (${NAMED_DEC_MODES[mode]})` : String(mode)))
        .join(', ');
};

/** The largest |millis| `Date` can represent (ECMA-262 §21.4.1.1); past it
 *  toISOString() throws instead of returning a string. */
const MAX_DATE_MS = 8.64e15;

/**
 * The kill timestamp as ISO text, or the raw number when it cannot be a date.
 *
 * `new Date(x).toISOString()` THROWS a RangeError for a NaN or out-of-range
 * `x`, and the diagnose_terminal caller catches that — so one bad timestamp
 * (a Rust side that stamped 0-as-null, a corrupted row) degraded the WHOLE
 * report to an error. The raw number is still evidence; never let formatting
 * it cost the rest of the lines.
 */
const formatKillTime = (atMs: number): string =>
    Number.isFinite(atMs) && Math.abs(atMs) <= MAX_DATE_MS ? new Date(atMs).toISOString() : String(atMs);

const describeKill = (stats: TerminalSessionStats): string => {
    if (!stats.kill) return 'not killed by the app';
    const caller = stats.kill.caller ? ` [caller: ${stats.kill.caller}]` : '';
    return `${stats.kill.reason}${caller} (at ${formatKillTime(stats.kill.atMs)})`;
};

/**
 * Build the model-facing diagnostic report for one session. `errors` are the
 * app's recent captured webview errors (newest first) — the same log the
 * write-ack watchdog and the global listeners write to.
 */
export const formatTerminalDiagnostics = (
    stats: TerminalSessionStats,
    errors: DebugErrorEntry[],
): string => {
    const lines = [
        `TERMINAL DIAGNOSTICS — ${stats.id}`,
        `  live: ${stats.live ? 'yes' : 'no'} (kind: ${stats.kind})`,
        `  chunks received: ${stats.chunksReceived} (${stats.totalBytes} bytes total)`,
        `  last chunk age: ${
            stats.lastChunkAgeMs === null ? 'no output yet' : `${Math.round(stats.lastChunkAgeMs / 1000)}s ago`
        }`,
        `  xterm write-acks pending: ${stats.writeAcksPending}${
            stats.writeAcksPending > 0
                ? ' — the input bridge may be WEDGED (chunks arriving but never processed)'
                : ''
        }`,
        `  painted rows: ${stats.paintedRows} vs buffer rows: ${stats.bufferRows}${
            stats.paintedRows >= 0 && stats.bufferRows >= 0 && stats.paintedRows !== stats.bufferRows
                ? ' — MISMATCH: the renderer is not showing what the buffer holds'
                : ''
        } (webview report ${stats.renderStatsAgeMs === 0 ? 'never received' : `${Math.round(stats.renderStatsAgeMs / 1000)}s ago`})`,
        `  active DEC modes: ${describeDecModes(stats.activeDecModes)}`,
        `  kill attribution: ${describeKill(stats)}`,
        `  exit code: ${stats.exitCode === null ? 'still running / not recorded' : stats.exitCode}`,
    ];
    if (errors.length) {
        lines.push(`RECENT CAPTURED WEBVIEW ERRORS (${errors.length}, newest first):`);
        for (const error of errors.slice(0, 10)) {
            const source = error.source ? ` [${error.source}]` : '';
            lines.push(`  • ${error.message}${source}`);
            if (error.stack) {
                const first = error.stack.split('\n').slice(0, 3).join('\n    ');
                lines.push(`    ${first}`);
            }
        }
    } else {
        lines.push('RECENT CAPTURED WEBVIEW ERRORS: none');
    }
    return lines.join('\n');
};
