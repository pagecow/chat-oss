// The headless half of every terminal session: an @xterm/headless instance that
// keeps the same virtual screen the real (DOM) terminal shows, so the runtime
// can read text off the screen without a renderer.
//
// Pure logic only — no Tauri, no React — so it is unit-testable under bare
// `npx tsx` (headlessTerminal.test.ts) and safe for launch's status machine to
// poll constantly. The app wires exactly one of these per session inside
// spawnTerminalSession (src/lib/terminalApi.ts); every screen read — the boot
// wait, submit verification, the read tool — goes through screen().
//
// 🔴 WHY screen() IS BEST-EFFORT. xterm settles a write by calling its
// completion callback asynchronously (write-buffer slices), and screen() waits
// for the LAST write's callback before reporting. In the packaged WKWebView
// runtime that callback can stall — observed live, twice: an OpenCode agent
// had accepted its task and was actively working (the Rust-side persisted
// stream held the whole TUI), while every app-side read came back as an empty
// screen because the pending promise never settled. The buffer itself is
// already updated by then, so a short grace period (not an infinite await) is
// strictly better: callers get real content a slice early instead of nothing
// forever. The session-level getScreen (terminalApi.ts) adds a
// rebuild-from-Rust-truth fallback on top of this.
// The published @xterm/headless tarball has broken ESM resolution for bare
// imports (this was pinned the hard way — see the original note), so import the
// real ESM file by path.
import { Terminal } from '@xterm/headless/lib-headless/xterm-headless.mjs';

export interface HeadlessScreen {
    /** Rendered rows, trailing blanks trimmed. */
    lines: string[];
    cursor: { x: number; y: number };
    cols: number;
    rows: number;
}

/** The historical public name for {@link HeadlessScreen} (terminalApi, appBridge,
 *  platformApi all re-export `ScreenSnapshot`). */
export type ScreenSnapshot = HeadlessScreen;

/** How long screen() waits for a pending write to settle before reporting the
 *  buffer as-is. Generous for a single 12ms write slice; short enough that a
 *  wedged callback costs a quarter second, not a timeout. */
const SCREEN_GRACE_MS = 250;

export class HeadlessTerminal {
    private term: Terminal;
    private cols: number;
    private rows: number;
    /** Settles when the most recent write has been fully processed. */
    private pending: Promise<void> = Promise.resolve();
    private pendingResolve: (() => void) | null = null;

    constructor(cols: number, rows: number) {
        this.cols = cols;
        this.rows = rows;
        this.term = new Terminal({ cols, rows, scrollback: 50, allowProposedApi: true });
    }

    write(chunk: string): Promise<void> {
        this.pending = new Promise<void>((resolve) => {
            this.pendingResolve = resolve;
            this.term.write(chunk, resolve);
        });
        return this.pending;
    }

    /**
     * The rendered screen. Waits up to SCREEN_GRACE_MS for the last write to
     * settle, then reports whatever the buffer holds: real (possibly a slice
     * early) beats wedged-empty when the write callback stalls in WKWebView.
     */
    async screen(): Promise<ScreenSnapshot> {
        await Promise.race([this.pending, new Promise((r) => setTimeout(r, SCREEN_GRACE_MS))]);
        this.pendingResolve?.();
        const lines: string[] = [];
        for (let i = 0; i < this.term.buffer.active.length; i += 1) {
            const line = this.term.buffer.active.getLine(i);
            lines.push(line?.translateToString(true) ?? '');
        }
        return {
            lines,
            cursor: { x: this.term.buffer.active.cursorX, y: this.term.buffer.active.cursorY },
            cols: this.term.cols,
            rows: this.term.rows,
        };
    }

    /** Just the cursor position (0-based x/y within the grid) — same
     *  best-effort settle as screen(), for the same reason. */
    async cursor(): Promise<{ x: number; y: number }> {
        await Promise.race([this.pending, new Promise((r) => setTimeout(r, SCREEN_GRACE_MS))]);
        this.pendingResolve?.();
        return { x: this.term.buffer.active.cursorX, y: this.term.buffer.active.cursorY };
    }

    /** Resize the grid (tracked so replaceWith rebuilds at the LIVE size, not
     *  the spawn size). */
    resize(cols: number, rows: number): void {
        this.cols = cols;
        this.rows = rows;
        this.term.resize(cols, rows);
    }

    /**
     * Replace the entire emulated state with `output` (the FULL raw stream,
     * Rust-side truth). For the self-heal path in terminalApi.ts: when the
     * live JS mirror has gone wedged or stale, this rebuilds the screen from
     * the persisted stream so screen reads stay truthful — the same bytes the
     * reader thread logged to disk, so the rebuilt screen matches what the
     * process actually rendered. Returns when the rebuild has fully landed.
     */
    async replaceWith(output: string): Promise<void> {
        this.term.dispose();
        this.term = new Terminal({ cols: this.cols, rows: this.rows, scrollback: 50, allowProposedApi: true });
        // The pending promise is replaced by the rebuild's own completion; a
        // wedged old callback can never leak into the new state.
        this.pending = Promise.resolve();
        this.pendingResolve?.();
        await this.write(output);
    }

    /** Dispose the inner xterm and release its buffers. The self-test's fixture
     *  replay creates one HeadlessTerminal per fixture; without this each one
     *  leaked its xterm for the life of the run. Idempotent enough for a
     *  best-effort caller — a double dispose is swallowed by xterm. */
    dispose(): void {
        this.term.dispose();
    }
}