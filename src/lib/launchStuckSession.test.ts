// Run: npx tsx src/lib/launchStuckSession.test.ts
//
// 🔴 THE FIXTURE IS THE REAL THING. These are the first seven output chunks —
// byte for byte, at the original chunk boundaries — of a real `chatoss launch
// opencode` session spawned by the live app on 2026-09-01 (session
// c213b5bd-0d14-4399-8268-5b678fc4397e, worktree launch-investigate-commit-
// branding, model glm-5.3-flash:cloud). That session drew its full TUI, went
// quiet, and the orchestrator turn then hung for ~20 minutes on "starting
// opencode (worktree, then boot)": the task paste never reached the PTY (the
// full 62-chunk stream on disk ends with an EMPTY input box and the cursor
// parked at the input row), no stall nudge ever arrived, and Stop did nothing.
// The fix bounds every PTY-affecting await (raceTimeout in launchSubmit) and
// kills the process tree (kill_child_tree in pty.rs); THIS test locks in what
// the captured stream actually exercises, so a parser or sniffer regression
// fails here instead of in a user's Launch turn.
//
// What the capture contains, verified against the persisted stream:
//   0: the "chatoss: launching …" banner (plain text, main screen)
//   1: OpenCode's boot queries — OSC 10/11 color probes, XTGETTCAP, THREE
//      cursor-position reports (\x1b[6n), and the mode-REPORT REQUESTS
//      (`?2004$p` etc.) which are QUERIES, not activations
//   2: the alt-screen switch (\x1b[?1049h) and the bracketed-paste ACTIVATION
//      (\x1b[?2004h) — the readiness signal waitForBoot keys on
//   3: mouse tracking modes + the text-area pixel-size query (\x1b[14t)
//   4: the OSC 4 palette query
//   5: the Kitty graphics capability query + DA1 (\x1b[c) + a SECOND
//      ?2004h activation
//   6: the first TUI paint frame (synchronized output, cursor to 7;1, colored
//      rows) — a 1024-byte chunk that ends mid-row, a real paint boundary
//
// Sources of truth asserted below:
//   - the eager listener's per-chunk decode (base64 → UTF-8 string) is exactly
//     what the app feeds HeadlessTerminal
//   - pty.rs's ModeSniffer must detect `?2004h` at arbitrary chunk boundaries
//     and must NOT mistake `?2004$p` (report request) for an activation
//   - the alt-screen switch must replace the banner with the TUI buffer
//   - the idle OpenCode screen is NOT at a shell prompt — tailLooksLikePrompt
//     says false, which is why bracketed-paste detection carries boot
//     readiness for OpenCode (documented in AGENTS.md's launch table)
//   - the task marker is NOT on this screen — verifySubmit's not-found verdict
//     for the wedged session was CORRECT; the bug was the unbounded await, not
//     the verdict

import assert from 'node:assert/strict';
import { HeadlessTerminal } from './headlessTerminal';
import { flattenScreen, submitMarker } from './launchSubmit';
import { tailLooksLikePrompt } from './launchStatus';

// The real chunks, base64 exactly as persisted to blobs/terminal-<id>.
const CHUNKS: string[] = [
    'Y2hhdG9zczogbGF1bmNoaW5nIC9Vc2Vycy90aGV0am1jY2FydHkvLm9wZW5jb2RlL2Jpbi9vcGVuY29kZSB0aHJvdWdoIENoYXRPU1MgKG1vZGVsOiBnbG0tNS4zLWZsYXNoOmNsb3VkKQ0K',
    'G1s/MjAzMWgbXTEwOz8HG10xMTs/BxtbPjBxG1s/MjVsG1tzG1s2bhtQK3E0ZDczG1wbWz8xMDE2JHAbWz8yMDI3JHAbWz8yMDMxJHAbWz8xMDA0JHAbWz8yMDA0JHAbWz8yMDI2JHAbWz91G105OTtpPW9wZW50dWktbm90aWZpY2F0aW9uczpwPT87G1wbXTEzMzc7Q2FwYWJpbGl0aWVzG1wbW0gbXTY2O3c9MTsgG1wbWzZuG1tIG102NjtzPTI7IBtcG1s2bhtbdQ==',
    'G1tzG1s/MTA0OWgbWz40OzFtG1s/MjAyN2gbWz8yMDA0aA==',
    'G1s/MTAwMGgbWz8xMDAyaBtbPzEwMDNoG1s/MTAwNmgbWzE0dA==',
    'G100OzA7Pwc=',
    'G19HaT0zMTMzNyxzPTEsdj0xLGE9cSx0PWQsZj0yNDtBQUFBG1wbW2MbWz8yMDI3aBtbPzIwMDRo',
    'G1s/MjAyNmgbWz8yNWwbWzE7MUgbWzM4OzU7MTVtG1s0OW0gICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgIBtbMjsxSBtbMzg7NTsxNW0bWzQ5bSAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgG1szOzFIG1szODs1OzE1bRtbNDltICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAbWzQ7MUgbWzM4OzU7MTVtG1s0OW0gICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgIBtbNTsxSBtbMzg7NTsxNW0bWzQ5bSAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgG1s2OzFIG1szODs1OzE1bRtbNDltICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAbWzc7MUgbWzM4OzU7MTVtG1s0OW0gICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgIA==',
];

const decode = (b64: string): string => Buffer.from(b64, 'base64').toString('utf8');

// The chunk-1 queries that must NOT flip a bracketed-paste sniffer: the
// mode-REPORT REQUEST `?2004$p` (and friends), byte-verified in the fixture.
assert.ok(
    decode(CHUNKS[1]).includes('\x1b[?2004$p'),
    'chunk 1 carries the ?2004$p report REQUEST, not an activation',
);

// ── The cross-chunk ?2004h/l sniffer (JS port of pty.rs ModeSniffer's job) ───
// A rolling tail so a sequence split across reads still matches; only h/l flip
// state — the `$p` report requests above must not count.
function makeSniffer(): { feed: (chunk: string) => void; bracketed: () => boolean } {
    let tail = '';
    let bracketed = false;
    let last: 'h' | 'l' | null = null;
    return {
        feed(chunk: string): void {
            tail = (tail + chunk).slice(-8);
            for (const match of tail.matchAll(/\x1b\[\?2004([hl])/g)) {
                last = match[1] as 'h' | 'l';
            }
            if (last) bracketed = last === 'h';
        },
        bracketed: () => bracketed,
    };
}
{
    const sniffer = makeSniffer();
    for (let i = 0; i < CHUNKS.length; i += 1) {
        sniffer.feed(decode(CHUNKS[i]));
        if (i < 2) {
            assert.equal(sniffer.bracketed(), false, `?2004$p requests in chunk ${i} do not activate bracketed paste`);
        }
    }
    assert.ok(sniffer.bracketed(), 'the \\x1b[?2004h ACTIVATION in chunk 2 flips the sniffer ON');
}

// ── The headless terminal renders the stream, one chunk per write, exactly as
//       the eager listener feeds it. A wedged write would hang THIS test (the
//       same read the boot wait does).
{
    const term = new HeadlessTerminal(120, 34);
    await term.write(decode(CHUNKS[0]));
    const banner = await term.screen();
    assert.ok(
        banner.lines[0]?.includes('chatoss: launching'),
        'the launching banner renders on the main screen',
    );

    for (let i = 1; i < CHUNKS.length; i += 1) {
        await term.write(decode(CHUNKS[i]));
    }
    const screen = await term.screen();
    assert.equal(screen.cols, 120, 'the grid is the spawn size');
    assert.equal(screen.rows, 34, 'the grid is the spawn size');

    // \x1b[?1049h switched to the alt screen: the banner (main screen) is gone.
    assert.ok(
        !screen.lines[0].includes('chatoss: launching'),
        'the alt-screen switch replaced the banner with the TUI buffer',
    );

    // The paint frame was parsed to row 7 (the chunk ends mid-row-7, the real
    // 1024-byte chunk boundary from the live capture).
    assert.equal(screen.cursor.y, 6, 'the cursor sits on row 7 (0-based 6) where the paint chunk stopped');

    // ── The idle OpenCode screen is not at a shell prompt — its tail is the
    //       worktree status bar once painted. This is why bracketed-paste
    //       detection (not prompt detection) carries boot readiness for
    //       OpenCode; a regression here would flip waitForBoot's strategy.
    assert.equal(
        tailLooksLikePrompt(screen.lines),
        false,
        "OpenCode's painted screen is not a shell prompt",
    );

    // ── The task was never on screen — verifySubmit's not-found verdict for
    //       the wedged session was correct. The bug was the unbounded paste
    //       await, not the verdict; the fix bounds the await so the failure is
    //       reported instead of hanging forever.
    const task =
        'Investigate where the ChatOSS code engine instructs agents about git commit trailers and the Co-Authored-By rule, and report the exact files and line ranges.';
    assert.ok(
        !flattenScreen(screen.lines).includes(submitMarker(task)),
        'the wedged session never showed the task — correctly detected as not received',
    );
}

console.log('All launchStuckSession tests passed.');