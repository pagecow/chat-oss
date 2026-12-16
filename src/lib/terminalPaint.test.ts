// Run: npx tsx src/lib/terminalPaint.test.ts
//
// 🔴 The watchdog that decides whether a terminal CARD is lying to the user.
//
// Every fixture here is the real shape from the live capture that produced the
// bug: session 4b861b55 (`chatoss launch opencode --model glm-5.3:cloud`), whose
// card showed the `chatoss: launching …` banner and nothing else for twenty
// minutes while OpenCode's own log recorded a 94-step investigation running to
// completion in that terminal. The banner is stdout from `chatoss launch`, so it
// lands in the NORMAL buffer before OpenCode switches to the alternate one —
// which is why the frozen frame is exactly one line long.

import assert from 'node:assert/strict';
import {
    advancePaintWatch,
    freshPaintWatch,
    nextRepairStep,
    normalizePaintRow,
    normalizePaintRows,
    paintIsStale,
    rebuildWouldBlank,
    PAINT_STALE_STREAK,
} from './terminalPaint';

const BANNER = 'chatoss: launching /Users/example-user/.opencode/bin/opencode through ChatOSS (model: glm-5.3:cloud)';

// The alternate-buffer frame OpenCode was actually showing, as rendered from the
// persisted stream through the app's own HeadlessTerminal.
const OPENCODE_FRAME = [
    '    genuine "giant blob" problem is one .aip app\'s private database (Term',
    '    Coder, 1.7 GB of unpruned tool-call results), which needs retention',
    '    rules, not schema surgery; plus three smaller OS-side hygiene items (',
    '    freelist bloat, the unenforced messages-split invariant, and unbounded',
    '    bg_ran kv rows).',
    '',
    '    ▣  Build · glm-5.3:cloud · 10m 25s',
    '',
    ' ┃',
    ' ┃  Build · glm-5.3:cloud ChatOSS',
    ' ╹▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀',
    '  /Users/example-user/Documents/chat-oss-projects/chat-  230.6Kctrl+p',
    '  oss/.chatoss/worktrees/launch-launch-sqlite-blob-audit       commands',
];

// ── normalisation ────────────────────────────────────────────────────────────
// Both sides must speak the same alphabet, or every healthy terminal reads stale.
{
    assert.equal(
        normalizePaintRow('hello  '),
        'hello',
        'the DOM renderer pads blank cells with NO-BREAK SPACE; it must not read as content',
    );
    assert.equal(
        normalizePaintRow('a b'),
        'a b',
        'an INTERIOR no-break space is a real blank cell, not a trim — it stays, as a plain space',
    );
    assert.equal(normalizePaintRow('kept   '), 'kept', 'trailing spaces are the renderer stopping early, not a difference');
    assert.deepEqual(
        normalizePaintRows(['a', '', '  ', ' ']),
        ['a'],
        'trailing blank rows are dropped — the two sides need not agree on how much emptiness to describe',
    );
    assert.deepEqual(
        normalizePaintRows(['a', '', 'b']),
        ['a', '', 'b'],
        'an INTERIOR blank row is content and survives',
    );
}

// ── paintIsStale ─────────────────────────────────────────────────────────────
{
    // The bug, exactly: painted holds the frozen banner, the buffer holds the
    // alternate-screen frame OpenCode had been drawing for twenty minutes.
    assert.equal(
        paintIsStale({ painted: [BANNER], buffer: OPENCODE_FRAME }),
        true,
        'a card frozen on the launch banner while the buffer holds the TUI is stale',
    );

    // A healthy terminal, both sides describing the same viewport.
    assert.equal(
        paintIsStale({ painted: [...OPENCODE_FRAME], buffer: [...OPENCODE_FRAME] }),
        false,
        'a card showing exactly what its buffer holds is not stale',
    );

    // The renderer padded its rows and the buffer trimmed them: same screen.
    assert.equal(
        paintIsStale({
            painted: OPENCODE_FRAME.map((row) => `${row}   `),
            buffer: [...OPENCODE_FRAME],
        }),
        false,
        'renderer padding vs buffer trimming is the SAME screen, not a stale paint',
    );

    // 🔴 Nothing to show yet. A spawn whose CLI has not written a byte must not be
    // "repaired" on its first watchdog tick — that would rebuild every terminal
    // in the first second of its life.
    assert.equal(paintIsStale({ painted: [], buffer: [] }), false, 'an empty terminal is correctly showing nothing');
    assert.equal(
        paintIsStale({ painted: [], buffer: ['', '   ', ' '] }),
        false,
        'a buffer of nothing but blanks is still nothing to show',
    );

    // Blank card, full buffer — the same wedge with the banner already scrolled off.
    assert.equal(
        paintIsStale({ painted: [], buffer: OPENCODE_FRAME }),
        true,
        'a completely blank card over a full buffer is stale',
    );

    // Painted MORE than the buffer holds: the alternate-buffer swap leaves the
    // renderer showing the normal buffer's taller content.
    assert.equal(
        paintIsStale({ painted: [BANNER, 'stale second line'], buffer: [BANNER] }),
        true,
        'a card painting rows the buffer no longer holds is stale',
    );

    // One row differing mid-screen is enough — a partially repainted frame.
    {
        const buffer = [...OPENCODE_FRAME];
        const painted = [...OPENCODE_FRAME];
        painted[6] = '    ▣  Build · glm-5.3:cloud · 3m 02s';
        assert.equal(paintIsStale({ painted, buffer }), true, 'one row left behind by a partial repaint is stale');
    }
}

// ── the repair ladder ────────────────────────────────────────────────────────
{
    assert.equal(nextRepairStep(null), 'refresh', 'the first attempt is the cheap one');
    assert.equal(nextRepairStep('refresh'), 'ungate', 'a refresh that did not take escalates to clearing the gates by hand');
    assert.equal(nextRepairStep('ungate'), 'rebuild', 'gates cleared and still stale means the terminal is unrecoverable in place');
    assert.equal(nextRepairStep('rebuild'), null, 'the ladder ends — a rebuild loop would destroy scrollback every tick');
}

// ── advancePaintWatch ────────────────────────────────────────────────────────
{
    const stale = { painted: [BANNER], buffer: OPENCODE_FRAME };
    const healthy = { painted: [...OPENCODE_FRAME], buffer: [...OPENCODE_FRAME] };

    // 🔴 One stale read never repairs: it can be a healthy terminal caught between
    // a write and its scheduled paint.
    let watch = freshPaintWatch();
    let step = advancePaintWatch(watch, stale);
    assert.equal(step.repair, null, 'the first stale read only arms the watchdog');
    assert.equal(step.state.streak, 1, 'and counts');
    assert.equal(PAINT_STALE_STREAK, 2, 'two consecutive stale reads is the bar');

    // The second one acts.
    step = advancePaintWatch(step.state, stale);
    assert.equal(step.repair, 'refresh', 'a second consecutive stale read repairs');

    // Still stale after the refresh → escalate, not retry.
    step = advancePaintWatch(step.state, stale);
    assert.equal(step.repair, null, 'the streak restarts after a repair, so it waits one tick to see if it took');
    step = advancePaintWatch(step.state, stale);
    assert.equal(step.repair, 'ungate', 'a refresh that did not take escalates');

    step = advancePaintWatch(step.state, stale);
    step = advancePaintWatch(step.state, stale);
    assert.equal(step.repair, 'rebuild', 'and then rebuilds');

    // Ladder exhausted: keep watching, stop acting.
    step = advancePaintWatch(step.state, stale);
    step = advancePaintWatch(step.state, stale);
    assert.equal(step.repair, null, 'nothing left to try — it must not rebuild in a loop');

    // A recovery resets the ladder, so a LATER freeze starts cheap again.
    const recovered = advancePaintWatch(step.state, healthy);
    assert.equal(recovered.repair, null, 'a healthy read repairs nothing');
    assert.equal(recovered.state.streak, 0, 'and clears the streak');
    assert.equal(recovered.state.lastRepair, null, 'and the ladder, so a later freeze starts at `refresh` again');

    // A single stale blip between healthy reads never repairs.
    let blip = freshPaintWatch();
    blip = advancePaintWatch(blip, stale).state;
    blip = advancePaintWatch(blip, healthy).state;
    assert.equal(advancePaintWatch(blip, stale).repair, null, 'a stale blip that clears is not a wedge');
}

// ── The frame-liveness guard ────────────────────────────────────────────────
//
// 🔴 The watchdog's most dangerous failure was judging a terminal that had not
// had the CHANCE to paint. macOS suspends animation frames for a window that is
// not frontmost while `document.hidden` stays false, so a healthy card reads
// `painted=0` against a full buffer — measured live inside the app on a terminal
// that painted correctly the moment the window came forward, with no repair. The
// ladder then ran itself down to `rebuild` every couple of seconds, and each
// rebuild resets the card to its replayed backlog: a Launch card frozen on its
// `chatoss: launching …` banner while the CLI behind it worked perfectly.
{
    const { makeFrameLiveness } = await import('./terminalPaintDom');

    // A host with NO requestAnimationFrame at all must never claim the paint is
    // trustworthy — there is no renderer to be stale.
    const noRaf = globalThis.requestAnimationFrame;
    // @ts-expect-error — deleting a global for the duration of one assertion
    delete globalThis.requestAnimationFrame;
    const blind = makeFrameLiveness();
    assert.equal(blind.alive(), false, 'no requestAnimationFrame at all: never judge the paint');
    globalThis.requestAnimationFrame = noRaf;

    // A SUSPENDED queue: frames are scheduled but never run.
    const suspended: Array<() => void> = [];
    globalThis.requestAnimationFrame = ((cb: FrameRequestCallback) => {
        suspended.push(() => cb(0));
        return 1;
    }) as typeof globalThis.requestAnimationFrame;
    const frozen = makeFrameLiveness();
    assert.equal(frozen.alive(), true, 'the very first tick has nothing to disprove yet');
    assert.equal(frozen.alive(), false, 'once a scheduled frame has not run, the paint is NOT judgeable');
    assert.equal(frozen.alive(), false, 'and it stays unjudgeable while the queue is suspended');

    // The queue resumes: the backlog runs, and judging becomes safe again.
    suspended.splice(0).forEach((run) => run());
    assert.equal(frozen.alive(), true, 'once frames run again the paint can be judged');

    // A LIVE queue (frames run immediately) is always judgeable.
    globalThis.requestAnimationFrame = ((cb: FrameRequestCallback) => {
        cb(0);
        return 1;
    }) as typeof globalThis.requestAnimationFrame;
    const live = makeFrameLiveness();
    assert.equal(live.alive(), true, 'a live queue is judgeable');
    assert.equal(live.alive(), true, 'and stays judgeable tick after tick');
    globalThis.requestAnimationFrame = noRaf;
}

// ── rebuildWouldBlank: the last rung must not destroy the card ───────────────
//
// 🔴 The reported failure: a card that was painting its TUI went black while the
// user resized cards and switched views, and STAYED black while its siblings
// kept painting. `rebuild` disposes the terminal first and replays the session's
// retained output — so an empty backlog swaps a working card for an empty one,
// permanently (an empty buffer reads "not stale", so the watchdog never fires
// again, and the ladder is exhausted regardless).
{
    const tui = ['$ npm test', '  ok  src/lib/web.test.ts', ''];
    assert.equal(
        rebuildWouldBlank('', tui),
        true,
        'an empty backlog over a terminal that HAS content would blank the card',
    );
    assert.equal(
        rebuildWouldBlank('   \n\t \n', tui),
        true,
        'a whitespace-only backlog is an empty one',
    );
    // Not every empty backlog is a refusal: a terminal with nothing on it has
    // nothing to lose, and the rebuild is the honest way to reset it.
    assert.equal(rebuildWouldBlank('', ['', '   ', '']), false, 'a blank terminal may still be rebuilt');
    assert.equal(rebuildWouldBlank('', []), false, 'so may one with no rows at all');
    // And a real backlog always rebuilds — that is the rung doing its job.
    assert.equal(rebuildWouldBlank('[?1049h$ npm test\r\n', tui), false, 'a real backlog rebuilds');
    assert.equal(
        rebuildWouldBlank('$ npm test', ['', '']),
        false,
        'content arriving into a blank terminal rebuilds',
    );
}

console.log('All terminalPaint tests passed.');
