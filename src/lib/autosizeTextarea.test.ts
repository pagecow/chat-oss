// 🧪 The composer's auto-grow textarea (lib/autosizeTextarea.ts) — the logic half of three
// owner-reported bugs (2026-11-13). The real-layout half (scroll position, the collapsed Kanban
// column, the lightbox) lives in scripts/e2e-composer.mjs; this file pins the decisions that
// can be checked without a browser, by driving the function with a faithful model of a
// textarea and recording every style write it makes:
//
//   • the box is NEVER measured when it is too narrow to hold text (a collapsed column);
//   • text that already overflows the box only GROWS it — with no collapse — and at the cap
//     that resolves to a no-op (typing in a maxed-out composer touches nothing);
//   • when a collapse IS needed the wrapper is pinned FIRST and released only AFTER the final
//     height is set, so the composer's footprint never changes mid-measure (the transcript jump);
//   • an EMPTY box is capped at two rows, never the full 200px (the Kanban "starts maxed" bug);
//   • every composer in the app uses this one hook, and none keeps the old inline snippet.
//
// Run: npx tsx src/lib/autosizeTextarea.test.ts

import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, dirname, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
    autosizeTextarea,
    COMPOSER_MAX_HEIGHT,
    EMPTY_MAX_HEIGHT,
    MIN_MEASURABLE_WIDTH,
} from './autosizeTextarea';

let n = 0;
const ok = (cond: unknown, msg: string): void => {
    assert.ok(cond, msg);
    n += 1;
};
const eq = <T,>(actual: T, expected: T, msg: string): void => {
    assert.deepEqual(actual, expected, msg);
    n += 1;
};

// ── A model of a textarea + its wrapper ─────────────────────────────────────
// Sizing rules the real thing follows and the function relies on:
//   • inline `height: Npx` fixes the box at N; '' (CSS, rows=1) and 'auto' give ONE row;
//   • `scrollHeight` is the content's natural height, but never less than the box (`clientHeight`);
//   • the wrapper's height follows the textarea unless `min-height` pins it.
// Every style write is logged in order, which is how the pin/collapse/release sequence is checked.
const ONE_ROW = 27;
interface Fake {
    el: HTMLTextAreaElement;
    log: string[];
    wrapMinHeight: () => string;
    height: () => string;
}
const px = (value: string): number | null => (/^\d+(\.\d+)?px$/.test(value) ? parseFloat(value) : null);
const fake = (opts: { width?: number; value?: string; natural?: number; startHeight?: string; noParent?: boolean }): Fake => {
    const { width = 420, value = 'x', natural = ONE_ROW, startHeight = '', noParent = false } = opts;
    const log: string[] = [];
    let height = startHeight;
    let wrapMin = '';
    const clientHeight = (): number => px(height) ?? ONE_ROW;
    const wrap = {
        style: {
            get minHeight() {
                return wrapMin;
            },
            set minHeight(v: string) {
                log.push(`wrap.minHeight=${v === '' ? '(released)' : v}`);
                wrapMin = v;
            },
        },
        // The wrapper is as tall as its textarea + 14px of composer padding, unless pinned.
        get offsetHeight() {
            const pinned = px(wrapMin);
            return Math.max(clientHeight() + 14, pinned ?? 0);
        },
    };
    const el = {
        value,
        clientWidth: width,
        get clientHeight() {
            return clientHeight();
        },
        get scrollHeight() {
            log.push('read scrollHeight');
            return Math.max(natural, clientHeight());
        },
        style: {
            get height() {
                return height;
            },
            set height(v: string) {
                log.push(`height=${v}`);
                height = v;
            },
        },
        parentElement: noParent ? null : wrap,
    };
    return { el: el as unknown as HTMLTextAreaElement, log, wrapMinHeight: () => wrapMin, height: () => height };
};
const writes = (f: Fake): string[] => f.log.filter((entry) => !entry.startsWith('read '));

// ── 1. Too narrow to hold text → never measured ─────────────────────────────
{
    // A collapsed Kanban column: measured 949px of placeholder wrap at 0 wide, 184 at 60. A
    // collapsed box still reads clientWidth 8 (its padding), NOT 0 — so the guard is a threshold.
    for (const width of [0, 8, MIN_MEASURABLE_WIDTH - 1]) {
        const f = fake({ width, value: '', natural: 949, startHeight: '200px' });
        autosizeTextarea(f.el);
        eq(f.height(), '', `width ${width}: falls back to the CSS one-row height (the stale 200px is cleared)`);
        ok(!f.log.some((entry) => entry.startsWith('read ')), `width ${width}: scrollHeight is never read — nothing was measured`);
        eq(f.wrapMinHeight(), '', `width ${width}: the wrapper is never pinned`);
    }
    const typed = fake({ width: 8, value: 'a draft that exists', natural: 700 });
    autosizeTextarea(typed.el);
    eq(typed.height(), '', '🔴 a NON-empty draft in a collapsed column is not measured either (clientWidth counts padding)');

    const f = fake({ width: MIN_MEASURABLE_WIDTH, value: 'hi', natural: ONE_ROW });
    autosizeTextarea(f.el);
    ok(f.log.some((entry) => entry.startsWith('read ')), 'a box exactly at the threshold IS measured');
}

// ── 2. Overflowing text only grows — no collapse ────────────────────────────
{
    // 3 lines pasted into a one-row box: grows straight to the content height.
    const grow = fake({ value: 'a\nb\nc', natural: 80, startHeight: '' });
    autosizeTextarea(grow.el);
    eq(grow.height(), '80px', 'text that overflows the box grows it to the content height');
    ok(!writes(grow).includes('height=auto'), '🔴 growing never collapses the box to `auto` first');
    eq(writes(grow), ['height=80px'], '…it is a single style write');
    eq(grow.wrapMinHeight(), '', 'and the wrapper is never pinned for it');

    // Past the cap: clamps at 200 and scrolls internally.
    const past = fake({ value: 'x', natural: 900, startHeight: '80px' });
    autosizeTextarea(past.el);
    eq(past.height(), `${COMPOSER_MAX_HEIGHT}px`, 'a huge paste is capped at the composer maximum');

    // THE REPORT: already at the cap, still typing → nothing happens at all.
    const typing = fake({ value: 'x', natural: 900, startHeight: `${COMPOSER_MAX_HEIGHT}px` });
    autosizeTextarea(typing.el);
    eq(writes(typing), [], '🔴 typing in a maxed-out composer makes NO style write — nothing can move');
    eq(typing.height(), `${COMPOSER_MAX_HEIGHT}px`, '…and the box keeps its height');

    // A custom cap is honoured.
    const small = fake({ value: 'x', natural: 400, startHeight: '' });
    autosizeTextarea(small.el, 120);
    eq(small.height(), '120px', 'a caller-supplied maxHeight is the cap');
}

// ── 3. A needed collapse is pinned, measured, set, THEN released ────────────
{
    // The text shrank: 200px box, content now 50px. The only way to know is to collapse + measure.
    const shrink = fake({ value: 'short', natural: 50, startHeight: '200px' });
    autosizeTextarea(shrink.el);
    eq(shrink.height(), '50px', 'a shrunken text shrinks the box to the new content height');
    eq(
        writes(shrink),
        ['wrap.minHeight=214px', 'height=auto', 'height=50px', 'wrap.minHeight=(released)'],
        '🔴 the wrapper is pinned at its CURRENT height, the box collapses and is measured, the final height is set — and only THEN is the pin released',
    );
    eq(shrink.wrapMinHeight(), '', 'the pin never outlives the call');

    // Even when `auto` is in effect the wrapper never gets shorter than it was: nothing for the
    // transcript above it to react to mid-measure.
    const pinnedAtCollapse = fake({ value: 'short', natural: 50, startHeight: '200px' });
    let wrapperHeightWhileCollapsed = -1;
    const original = Object.getOwnPropertyDescriptor(pinnedAtCollapse.el.style, 'height');
    Object.defineProperty(pinnedAtCollapse.el.style, 'height', {
        get: original?.get,
        set(v: string) {
            original?.set?.call(pinnedAtCollapse.el.style, v);
            if (v === 'auto') {
                wrapperHeightWhileCollapsed = pinnedAtCollapse.el.parentElement?.offsetHeight ?? -1;
            }
        },
    });
    autosizeTextarea(pinnedAtCollapse.el);
    ok(wrapperHeightWhileCollapsed >= 214, `while the box is collapsed the wrapper still reports its full height (${wrapperHeightWhileCollapsed}px ≥ 214px)`);

    // Cleared after a send: 200px → one row.
    const cleared = fake({ value: '', natural: ONE_ROW, startHeight: '200px' });
    autosizeTextarea(cleared.el);
    eq(cleared.height(), `${ONE_ROW}px`, 'an emptied composer goes back to one row');
    const clearedWrites = writes(cleared);
    ok(clearedWrites.includes('height=auto') && clearedWrites[clearedWrites.length - 1] === 'wrap.minHeight=(released)', '…through the pinned collapse, released last');

    // No wrapper (a composer whose textarea is a direct child) must not throw.
    const orphan = fake({ value: 'x', natural: 40, startHeight: '200px', noParent: true });
    autosizeTextarea(orphan.el);
    eq(orphan.height(), '40px', 'a textarea with no parent element is still sized');

    // 🔴 The pin is released even if a measurement throws — a pin that outlived it would freeze the composer's
    // height for good (the wrapper's min-height would never come off).
    // The FIRST scrollHeight read is the overflow check (before any pin exists); the SECOND is the measurement
    // inside the pinned region — so that is the one that must throw, or the test never reaches the pin at all.
    const throwing = fake({ value: 'short', natural: 50, startHeight: '200px' });
    let reads = 0;
    Object.defineProperty(throwing.el, 'scrollHeight', {
        get() {
            reads += 1;
            if (reads >= 2) throw new Error('layout blew up');
            return 50;
        },
    });
    assert.throws(() => autosizeTextarea(throwing.el), /layout blew up/);
    n += 1;
    eq(reads, 2, '(the throw happened inside the pinned measurement, not at the first read)');
    eq(throwing.wrapMinHeight(), '', 'a throw mid-measure still releases the wrapper pin (try/finally)');

    // Steady state at one row: a keystroke re-measures but ends where it began.
    const steady = fake({ value: 'hello', natural: ONE_ROW, startHeight: `${ONE_ROW}px` });
    autosizeTextarea(steady.el);
    eq(steady.height(), `${ONE_ROW}px`, 'a one-row composer stays one row');
    eq(steady.wrapMinHeight(), '', '…and unpinned');
}

// ── 4. An EMPTY box is capped at two rows ───────────────────────────────────
{
    ok(EMPTY_MAX_HEIGHT < COMPOSER_MAX_HEIGHT && EMPTY_MAX_HEIGHT >= 2 * ONE_ROW, 'the empty cap is a couple of rows, far below the full cap');

    // The Kanban bug: an empty box whose placeholder wrapped (184px at 60 wide) clamped to 200.
    const wrapped = fake({ width: 60, value: '', natural: 184, startHeight: '' });
    autosizeTextarea(wrapped.el);
    eq(wrapped.height(), `${EMPTY_MAX_HEIGHT}px`, '🔴 an empty box with a runaway placeholder wrap is capped at two rows — never 200px');

    // A placeholder that genuinely wraps to 2 lines at a narrow-but-real width still fits.
    const two = fake({ width: 330, value: '', natural: 49, startHeight: '' });
    autosizeTextarea(two.el);
    eq(two.height(), '49px', 'a placeholder that wraps to two lines at a real width is shown in full');

    // And once the pane has its real width the box returns to one row — even if it was stuck tall.
    const recovered = fake({ width: 440, value: '', natural: ONE_ROW, startHeight: '200px' });
    autosizeTextarea(recovered.el);
    eq(recovered.height(), `${ONE_ROW}px`, '🔴 a box left at 200px recovers to one row once re-measured at a real width');

    // The two-row cap applies only while EMPTY — typed text still goes to the full cap.
    const typed = fake({ width: 440, value: 'lots of text', natural: 150, startHeight: '' });
    autosizeTextarea(typed.el);
    eq(typed.height(), '150px', 'typed text is not held to the empty cap');
}

// ── 5. Every composer uses the ONE hook; none keeps the old snippet ─────────
{
    const HERE = dirname(fileURLToPath(import.meta.url));
    const SRC = join(HERE, '..');
    const walk = (dir: string): string[] =>
        readdirSync(dir).flatMap((name) => {
            const full = join(dir, name);
            return statSync(full).isDirectory() ? (name === 'node_modules' ? [] : walk(full)) : [full];
        });
    const files = walk(SRC).filter((f) => f.endsWith('.tsx'));
    const rel = (f: string): string => relative(SRC, f).split(sep).join('/');

    // The old snippet — `style.height = 'auto'` followed by a scrollHeight-based height — is the
    // transcript-jump bug. The Kanban CARD editor (a description field, not a chat composer, with
    // no transcript above it) is the only legitimate remaining use.
    const ALLOWED_INLINE = new Set(['kanban/CardEditor.tsx']);
    const offenders = files.filter((f) => /style\.height\s*=\s*'auto'/.test(readFileSync(f, 'utf8')) && !ALLOWED_INLINE.has(rel(f)));
    eq(offenders.map(rel), [], '🔴 no chat composer carries its own `style.height = "auto"` autosize snippet');

    const COMPOSERS = [
        'code/pane/Composer.tsx',
        'components/ChatPanel.tsx',
        'kanban/KanbanChatPane.tsx',
        'models/ModelsChatPane.tsx',
        'connect/ConnectChatPane.tsx',
    ];
    for (const composer of COMPOSERS) {
        const source = readFileSync(join(SRC, composer), 'utf8');
        ok(source.includes('useAutosizeTextarea(textareaRef, value);'), `${composer} sizes its textarea through the shared hook`);
        ok(/from '(\.\.\/)+lib\/autosizeTextarea'/.test(source), `${composer} imports it from lib/autosizeTextarea`);
    }

    // 🔴 The JS cap and the CSS `max-height` are two statements of ONE number: if the CSS is lower the box clips
    // the JS-sized height (and the text jumps inside it); if it is higher the JS cap, not the CSS, decides. Every
    // `.composer-input` max-height in the app's stylesheets must equal COMPOSER_MAX_HEIGHT.
    const cssFiles = walk(SRC).filter((f) => f.endsWith('.css'));
    const capRules: Array<{ file: string; value: number }> = [];
    for (const file of cssFiles) {
        const css = readFileSync(file, 'utf8');
        for (const rule of css.matchAll(/([^{}]*\.composer-input[^{}]*)\{([^}]*)\}/g)) {
            if (rule[1].includes('::placeholder')) continue;
            const max = /max-height:\s*(\d+)px/.exec(rule[2]);
            if (max) capRules.push({ file: rel(file), value: Number(max[1]) });
        }
    }
    ok(capRules.length >= 2, `found the composer's max-height rules (${capRules.map((r) => `${r.file}:${r.value}`).join(', ')})`);
    eq(
        capRules.filter((r) => r.value !== COMPOSER_MAX_HEIGHT),
        [],
        `every CSS max-height on .composer-input equals COMPOSER_MAX_HEIGHT (${COMPOSER_MAX_HEIGHT}px)`,
    );

    // The resize observer measures once the width has SETTLED (an empty box's placeholder wraps transiently while a
    // column animates open) — EXCEPT text that now overflows the box, which grows at once (a settle-only observer left a
    // draft clipped for the whole of a window/splitter drag: 70 of 70 frames). Behaviour: e2e scenarios B (settle) and
    // G (drag); this pins that both halves exist.
    const hook = readFileSync(join(SRC, 'lib', 'autosizeTextarea.ts'), 'utf8');
    ok(/export const SETTLE_FRAMES = [2-9];/.test(hook), 'the width observer waits for the width to settle (SETTLE_FRAMES)');
    ok(
        hook.includes("if (element.value !== '' && element.scrollHeight > element.clientHeight + 1) {\n                autosizeTextarea(element, maxHeight);"),
        '🔴 …but a NON-EMPTY box whose text overflows grows immediately, inside the settle loop (no clipped drafts during a drag)',
    );

    const stick = readFileSync(join(SRC, 'lib', 'useStickToBottom.ts'), 'utf8');
    ok(stick.includes('new ResizeObserver('), 'useStickToBottom watches the scroller for height changes (a composer that grows/shrinks)');
    ok(/if \(!stickToBottom\.current\) return;/.test(stick), '…and re-pins ONLY while following — a reader scrolled up is left alone');
    ok(
        stick.includes('element.scrollTop < lastScrollTop.current - 1 && distanceFromBottom > AT_BOTTOM_EPSILON'),
        '🔴 a scrollTop DECREASE that lands at the bottom (a clamp) no longer releases the stick',
    );
    // The margin has a reason: scrollHeight and clientHeight each round by up to 0.5px, so a TRUE bottom can read
    // ±1px. The epsilon must clear that (or a clamp reads as a scroll-up) yet stay a nudge (or a real scroll-up
    // is ignored). Measured 0.8px under 1.25 zoom.
    const epsilon = Number(/const AT_BOTTOM_EPSILON = ([\d.]+);/.exec(stick)?.[1]);
    ok(epsilon > 1 && epsilon <= 3, `AT_BOTTOM_EPSILON (${epsilon}) clears the ±1px rounding of a true bottom but stays a nudge`);
    ok(
        (stick.match(/watched\.current\?\.observer\.disconnect\(\)/g) ?? []).length >= 3,
        '…and the observer is disconnected on unmount, when the scroller goes away, and when the element is replaced',
    );
}

console.log(`autosizeTextarea.test — ${n} checks OK`);
