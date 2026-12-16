// Run: npx tsx src/lib/terminalDiagnostics.test.ts
//
// The model-facing half of diagnose_terminal (postmortem card 5): the report
// formatting. The report must be EVIDENCE-FIRST — every line names a
// measurement and what it means, so a model diagnosing a frozen terminal
// reasons from the numbers instead of guessing from the screen.

import assert from 'node:assert/strict';
import { formatTerminalDiagnostics } from './terminalDiagnostics';
import type { TerminalSessionStats } from './pty';

const baseStats: TerminalSessionStats = {
    id: 'sess-1',
    live: true,
    kind: 'command',
    chunksReceived: 42,
    totalBytes: 12_345,
    lastChunkAgeMs: 2_000,
    writeAcksPending: 0,
    paintedRows: 34,
    bufferRows: 34,
    renderStatsAgeMs: 1_000,
    activeDecModes: [1049, 2004],
    kill: null,
    exitCode: null,
};

// ── a healthy session reads healthy ───────────────────────────────────────────
{
    const report = formatTerminalDiagnostics(baseStats, []);
    assert.ok(report.includes('TERMINAL DIAGNOSTICS — sess-1'));
    assert.ok(report.includes('live: yes'));
    assert.ok(report.includes('chunks received: 42 (12345 bytes total)'));
    assert.ok(report.includes('last chunk age: 2s ago'));
    assert.ok(report.includes('xterm write-acks pending: 0'));
    assert.ok(report.includes('painted rows: 34 vs buffer rows: 34'));
    assert.ok(report.includes('1049 (alternate screen), 2004 (bracketed paste)'));
    assert.ok(report.includes('kill attribution: not killed by the app'));
    assert.ok(report.includes('RECENT CAPTURED WEBVIEW ERRORS: none'));
    // A healthy session must NOT carry the wedge warning.
    assert.ok(!report.includes('WEDGED'));
    assert.ok(!report.includes('MISMATCH'));
}

// ── the wedged shape from the postmortem is called out ────────────────────────
{
    const report = formatTerminalDiagnostics(
        {
            ...baseStats,
            writeAcksPending: 3,
            paintedRows: 1,
            bufferRows: 34,
        },
        [],
    );
    assert.ok(report.includes('WEDGED'), 'pending acks while chunks arrive must be called out');
    assert.ok(report.includes('MISMATCH'), 'painted != buffer must be called out');
}

// ── kill attribution names WHO, WHY, and WHEN ─────────────────────────────────
{
    const report = formatTerminalDiagnostics(
        {
            ...baseStats,
            live: false,
            exitCode: -1,
            kill: { reason: 'reaper: conversation deleted', caller: 'terminal_kill', atMs: 1_700_000_000_000 },
        },
        [],
    );
    assert.ok(report.includes('kill attribution: reaper: conversation deleted [caller: terminal_kill]'));
    assert.ok(report.includes('exit code: -1'));
}

// ── recent captured errors are folded in, newest first ────────────────────────
{
    const report = formatTerminalDiagnostics(baseStats, [
        {
            id: 2,
            message: 'ReferenceError: r is not defined',
            stack: 'at handler (xterm.js:1:1)\nat write (xterm.js:2:2)',
            source: 'window.onerror',
            appVersion: '1.15.3',
            createdAt: 200,
        },
        {
            id: 1,
            message: 'input bridge wedged: 3 xterm write callbacks unfired',
            stack: null,
            source: 'write-ack-watchdog',
            appVersion: null,
            createdAt: 100,
        },
    ]);
    assert.ok(report.includes('RECENT CAPTURED WEBVIEW ERRORS (2, newest first)'));
    assert.ok(report.includes('ReferenceError: r is not defined [window.onerror]'));
    assert.ok(report.includes('input bridge wedged: 3 xterm write callbacks unfired [write-ack-watchdog]'));
    assert.ok(report.includes('at handler (xterm.js:1:1)'), 'the first stack lines are included');
}

// ── a bad kill timestamp degrades to the raw number, never throws ────────────
// new Date(x).toISOString() THROWS a RangeError for NaN or an out-of-range x;
// one bad timestamp (a Rust 0-as-null, a corrupted row) must not take down the
// WHOLE report.
{
    const report = formatTerminalDiagnostics(
        {
            ...baseStats,
            live: false,
            exitCode: -1,
            kill: { reason: 'reaper: conversation deleted', caller: null, atMs: NaN },
        },
        [],
    );
    assert.ok(
        report.includes('kill attribution: reaper: conversation deleted (at NaN)'),
        'a NaN kill timestamp falls back to the raw value instead of throwing',
    );
}
{
    // 8.7e15 > Date's max representable millis (8.64e15) — a real overflow, not
    // just "far in the future".
    const report = formatTerminalDiagnostics(
        {
            ...baseStats,
            live: false,
            exitCode: -1,
            kill: { reason: 'reaper', caller: 'terminal_kill', atMs: 8.7e15 },
        },
        [],
    );
    assert.ok(
        report.includes('kill attribution: reaper [caller: terminal_kill] (at 8700000000000000)'),
        'an out-of-range kill timestamp falls back to the raw value instead of throwing',
    );
}

// ── no output yet + never-reported render stats read honestly ─────────────────
{
    const report = formatTerminalDiagnostics(
        {
            ...baseStats,
            chunksReceived: 0,
            lastChunkAgeMs: null,
            paintedRows: -1,
            bufferRows: -1,
            renderStatsAgeMs: 0,
            activeDecModes: [],
        },
        [],
    );
    assert.ok(report.includes('last chunk age: no output yet'));
    assert.ok(report.includes('webview report never received'));
    assert.ok(report.includes('active DEC modes: none'));
    // -1 sentinels must not read as a mismatch.
    assert.ok(!report.includes('MISMATCH'));
}

console.log('terminalDiagnostics — evidence-first report: healthy, wedged, kill attribution, errors, sentinels');
