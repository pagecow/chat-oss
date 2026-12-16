// Run: npx tsx src/lib/headlessTerminal.test.ts
//
// Locks the screen/cursor extraction of HeadlessTerminal (the host-side
// headless xterm that backs terminal.getScreen()/getCursor() for .aip apps).
// The module under test imports only @xterm/headless, so this file loads
// cleanly under tsx with no Vite/Tauri baggage.
//
// The regression this guards: an orchestrator app reading getScreen() must see
// what a USER sees — ANSI cursor moves, clears, and line wraps interpreted —
// not raw escape sequences. If the extraction ever regresses to dumping raw
// bytes, these assertions fail.

import assert from 'node:assert/strict';
import { HeadlessTerminal } from './headlessTerminal';

let failures = 0;
const ok = (cond: unknown, msg: string) => {
    try {
        assert.ok(cond, msg);
    } catch (err) {
        failures += 1;
        console.error(`  ✗ ${msg}`);
        console.error('    ' + (err as Error).message);
    }
};
const eq = (actual: unknown, expected: unknown, msg: string) => {
    try {
        assert.deepEqual(actual, expected, msg);
    } catch (err) {
        failures += 1;
        console.error(`  ✗ ${msg}`);
        console.error('    ' + (err as Error).message);
    }
};

const run = async () => {
    console.log('HeadlessTerminal — plain output lands on the screen');
    {
        const term = new HeadlessTerminal(80, 24);
        await term.write('hello world\r\n');
        const screen = await term.screen();
        eq(screen.lines[0], 'hello world', 'line 0 holds the text');
        eq(screen.lines[1], '', 'line 1 is empty');
        eq(screen.cursor, { x: 0, y: 1 }, 'cursor moved to the next line');
    }

    console.log('HeadlessTerminal — ANSI cursor moves are interpreted, not dumped');
    {
        const term = new HeadlessTerminal(80, 24);
        // Move to column 5 (1-based → index 4), print "X", move back to column
        // 1, print "Y".
        await term.write('\x1b[5GX\x1b[1GY');
        const screen = await term.screen();
        eq(screen.lines[0], 'Y   X', 'the screen shows the final visible state');
        ok(!screen.lines[0].includes('\x1b'), 'no raw escape sequences leak into the screen');
    }

    console.log('HeadlessTerminal — clear-screen wipes the buffer');
    {
        const term = new HeadlessTerminal(80, 24);
        await term.write('first line\r\nsecond line\r\n');
        await term.write('\x1b[2J\x1b[H');
        await term.write('fresh');
        const screen = await term.screen();
        eq(screen.lines[0], 'fresh', 'only the post-clear content remains');
        eq(screen.lines[1], '', 'the old second line is gone');
    }

    console.log('HeadlessTerminal — cursor position tracks after writes');
    {
        const term = new HeadlessTerminal(80, 24);
        await term.write('abc');
        eq(await term.cursor(), { x: 3, y: 0 }, 'cursor sits after the text');
        await term.write('\r\n');
        eq(await term.cursor(), { x: 0, y: 1 }, 'newline moves to the next row');
    }

    console.log('HeadlessTerminal — resize changes the grid');
    {
        const term = new HeadlessTerminal(80, 24);
        term.resize(40, 10);
        const screen = await term.screen();
        eq(screen.cols, 40, 'cols follow the resize');
        eq(screen.rows, 10, 'rows follow the resize');
        eq(screen.lines.length, 10, 'the screen has 10 rows');
    }

    console.log('HeadlessTerminal — trailing blanks are trimmed per line');
    {
        const term = new HeadlessTerminal(80, 24);
        await term.write('x');
        const screen = await term.screen();
        eq(screen.lines[0], 'x', 'no trailing spaces on the line');
    }

    console.log('HeadlessTerminal — a read right after a write sees the write');
    {
        const term = new HeadlessTerminal(80, 24);
        // Fire-and-forget write (the host's onData path), then read immediately.
        void term.write('immediate');
        const screen = await term.screen();
        eq(screen.lines[0], 'immediate', 'the snapshot awaits the in-flight write');
    }

    if (failures > 0) {
        console.error(`\n${failures} assertion(s) failed.`);
        process.exit(1);
    }
    console.log('\nAll HeadlessTerminal tests passed.');
};

void run();
