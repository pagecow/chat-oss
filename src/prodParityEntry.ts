// The prod-parity test entry — built into the SAME production bundle as the
// app (vite.config.ts rollupOptions.input) so the harness executes the REAL
// minified, ES-lowered chunks, not the dev server's unminified ESM.
//
// WHY THIS EXISTS: the opencode-terminal-freeze hunt (docs/opencode-terminal-
// freeze-postmortem.md) proved that dev and prod are DIFFERENT PROGRAMS. The
// esbuild dead-store defect lived only in the production bundle — every
// harness that ran source TS via tsx or imported bare specifiers through the
// Vite dev server was structurally incapable of seeing it. This entry is the
// built-bundle half of the fix: scripts/prod-parity-repro.mjs serves the
// built dist/ via `vite preview`, opens THIS page in a headless browser, and
// replays every committed CLI boot-stream fixture through the same xterm
// chunks the app's terminals run.
//
// The page arms window.onerror in an inline <head> script BEFORE this module
// loads (prod-parity.html) — that ordering is what named the bug in one probe
// run, and the harness fails on any captured error.
//
// Per fixture this module:
//   1. Creates a DOM xterm (the same chunk the app's Launch/Code terminals
//      use) mounted in-viewport, and feeds the fixture byte-exact at the
//      original PTY chunk boundaries (streaming TextDecoder — chunks split
//      mid-UTF-8).
//   2. Creates a headless xterm (the same deep import src/lib/headlessTerminal.ts
//      uses) and feeds the same stream, counting DECRQM mode reports on onData.
//   3. Reports painted rows (read with the app's own readPaintedRows), reply
//      counts, and the page's captured window errors.

import { Terminal as DomTerminal } from '@xterm/xterm';
import '@xterm/xterm/css/xterm.css';
// The published @xterm/headless tarball has broken ESM resolution for bare
// imports (pinned the hard way — see src/lib/headlessTerminal.ts), so import
// the real ESM file by path, exactly as the app does.
import { Terminal as HeadlessTerminalCtor } from '@xterm/headless/lib-headless/xterm-headless.mjs';
import { readPaintedRows } from './lib/terminalPaintDom';
import { buildFingerprint } from './lib/buildFingerprint';

interface FixtureChunk {
    b64: string;
    tMs: number;
}
interface Fixture {
    cli: string;
    cliVersion: string;
    variant: string;
    cols: number;
    rows: number;
    chunks: FixtureChunk[];
}

interface FixtureResult {
    cli: string;
    variant: string;
    painted: number;
    decrqmQueries: number;
    domReplies: number;
    headlessReplies: number;
    windowErrors: Array<{ message: string; source: string; lineno: number; colno: number }>;
}

declare global {
    interface Window {
        __PROD_PARITY_ERRORS__: Array<{ message: string; source: string; lineno: number; colno: number }>;
        __PROD_PARITY_READY__: boolean;
        __PROD_PARITY_FINGERPRINT__: ReturnType<typeof buildFingerprint>;
        __runProdParityFixture: (fixture: Fixture) => Promise<FixtureResult>;
    }
}

const DECRQM_QUERY = /\x1b\[\?[0-9;]+\$p/g;
const DECRQM_REPLY = /\x1b\[\?[0-9;]+;[0-9]+\$y/;

// A wedged write never settles (the hunt's exact failure mode) — bound every
// await so the harness fails instead of hanging.
const WRITE_TIMEOUT_MS = 2000;
const bounded = <T>(p: Promise<T>, what: string): Promise<T> =>
    Promise.race([
        p,
        new Promise<never>((_, reject) => {
            setTimeout(() => reject(new Error(`write never settled (${what}) — the write queue is wedged`)), WRITE_TIMEOUT_MS);
        }),
    ]);

const nextFrame = (): Promise<void> =>
    new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));

const decodeChunks = (chunks: FixtureChunk[]): string[] => {
    const decoder = new TextDecoder('utf-8');
    return chunks.map((c) => decoder.decode(Uint8Array.from(atob(c.b64), (ch) => ch.charCodeAt(0)), { stream: true }));
};

const runFixture = async (fixture: Fixture): Promise<FixtureResult> => {
    const decoded = decodeChunks(fixture.chunks);
    const stream = decoded.join('');
    const decrqmQueries = (stream.match(DECRQM_QUERY) ?? []).length;

    // ── The DOM terminal: the same chunk the app's Launch/Code terminals run.
    const mount = document.getElementById('prod-parity-mount');
    if (!mount) throw new Error('prod-parity mount element missing');
    mount.innerHTML = '';
    const dom = new DomTerminal({
        cols: fixture.cols,
        rows: fixture.rows,
        cursorBlink: true,
        fontFamily: '"SF Mono", "JetBrains Mono", "Cascadia Mono", Consolas, Menlo, monospace',
        fontSize: 12,
    });
    let domReplies = 0;
    dom.onData((data) => {
        if (DECRQM_REPLY.test(data)) domReplies += 1;
    });
    dom.open(mount);

    // ── The headless terminal: the same deep import the app's HeadlessTerminal
    //    uses (the mirror that also went blind in the hunt).
    const headless = new HeadlessTerminalCtor({ cols: fixture.cols, rows: fixture.rows, allowProposedApi: true });
    let headlessReplies = 0;
    headless.onData((data) => {
        if (DECRQM_REPLY.test(data)) headlessReplies += 1;
    });

    let painted = 0;
    try {
        for (let i = 0; i < decoded.length; i += 1) {
            // The DOM terminal's write() takes no callback — its wedge is
            // caught by the paint assertion (nothing ever paints) and the
            // window-error capture (the exception escapes xterm's write loop).
            dom.write(decoded[i]);
            await bounded(
                new Promise<void>((resolve) => headless.write(decoded[i], resolve)),
                `headless chunk ${i}`,
            );
            await nextFrame();
            const rows = readPaintedRows(mount);
            const nonBlank = (rows ?? []).filter((row) => row.trim().length > 0).length;
            if (nonBlank > painted) painted = nonBlank;
        }
        // One more frame so the final paint lands before the report.
        await nextFrame();
        const rows = readPaintedRows(mount);
        const nonBlank = (rows ?? []).filter((row) => row.trim().length > 0).length;
        if (nonBlank > painted) painted = nonBlank;
    } finally {
        dom.dispose();
        headless.dispose();
    }

    return {
        cli: fixture.cli,
        variant: fixture.variant,
        painted,
        decrqmQueries,
        domReplies,
        headlessReplies,
        windowErrors: window.__PROD_PARITY_ERRORS__.slice(),
    };
};

window.__runProdParityFixture = runFixture;
window.__PROD_PARITY_FINGERPRINT__ = buildFingerprint();
window.__PROD_PARITY_READY__ = true;
