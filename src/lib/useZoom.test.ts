// Run: npx tsx src/lib/useZoom.test.ts
//
// 🔴 App-wide zoom (⌘+ / ⌘− / ⌘0 and View → Zoom In / Zoom Out / Actual Size)
// died silently once already: a merge dropped `useZoom()` from App.tsx and left
// the hook module ORPHANED. Nothing threw, nothing failed to compile, `tsc` was
// green — the menu items and the shortcuts just stopped doing anything, because
// this hook is the ONLY listener for main.rs's `zoom-in` / `zoom-out` /
// `zoom-reset` events. That failure mode is invisible to any test of the hook
// itself, so this file locks the WIRING as well as the arithmetic.
//
// It imports the SHIPPED src/lib/useZoom.ts (never a re-implementation) for the
// zoom math, and reads the SHIPPED src/App.tsx + src/lib/useZoom.ts sources for
// the parts only a structural assertion can see: the mount, the indicator
// render, and the three native-event subscriptions.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { clampZoom, stepZoom, MIN_ZOOM, MAX_ZOOM, ZOOM_STEP, ZOOM_KEY } from './useZoom';

// ── 1. The wiring: App.tsx must actually mount the hook ──────────────────────

const app = readFileSync(join(process.cwd(), 'src/App.tsx'), 'utf8');

assert.ok(
    /import \{[^}]*\buseZoom\b[^}]*\} from '\.\/lib\/useZoom'/.test(app),
    'App.tsx must import useZoom from ./lib/useZoom',
);

// The mount. An imported-but-uncalled hook IS the original bug — the import
// alone keeps tsc and any lint rule happy while every zoom control stays dead.
const mount = /const\s+(\w+)\s*=\s*useZoom\(\)\s*;/.exec(app);
assert.ok(mount, 'App.tsx must CALL useZoom() — an orphaned hook listens to nothing');
const zoomVar = mount![1];

// It must be mounted in the App component itself, not in a nested component that
// can be conditionally rendered — a zoom listener that exists only on some
// screens is the same bug with extra steps.
const appComponent = app.indexOf('const App: React.FC = () => {');
assert.ok(appComponent > 0, 'App.tsx no longer declares `const App: React.FC` — re-point this test');
assert.ok(app.indexOf(mount![0]) > appComponent, 'useZoom() must be mounted inside the App component');

// And its output must be rendered: the percentage pill is the only feedback the
// user gets that a zoom press landed at all.
assert.ok(
    app.includes(`${zoomVar}.indicatorVisible`),
    'App.tsx must render the indicator visibility from the hook',
);
assert.ok(app.includes(`${zoomVar}.percent`), 'App.tsx must render the hook percentage');
assert.ok(app.includes('zoom-indicator'), 'the pill must carry the .zoom-indicator class (App.css styles it)');

// ── 2. The hook's own contract: all three native menu events, gated ──────────
// main.rs's View submenu emits these three and nothing else listens for them.
// Losing one arm is a partial regression that reads exactly like the full one
// ("⌘0 does nothing"), so name all three explicitly.

const hook = readFileSync(join(process.cwd(), 'src/lib/useZoom.ts'), 'utf8');
for (const event of ['zoom-in', 'zoom-out', 'zoom-reset']) {
    assert.ok(
        hook.includes(`listen<{ target: string }>('${event}'`),
        `useZoom must subscribe to the native '${event}' event (emitted by main.rs)`,
    );
}
// Multi-window gate: the payload carries the focused shell window's label, and
// acting without checking it zooms every open window at once.
assert.ok(
    hook.includes('const gate = (target: string) => target === windowLabel()'),
    'the native-event listeners must gate on the focused window label',
);
// The browser-only keydown fallback must stay gated OFF on the desktop — in the
// packaged app the native menu owns the accelerators, and a JS handler that also
// fires would double-step every press.
assert.ok(
    /if \(hasDesktopBridge\(\)\) return;[\s\S]{0,400}?onKeyDown/.test(hook),
    'the ⌘+/⌘−/⌘0 keydown fallback must be gated to !hasDesktopBridge()',
);
assert.ok(hook.includes('.setZoom('), 'the desktop path must apply the NATIVE webview zoom');

// ── 3. The arithmetic, against the shipped implementation ────────────────────

assert.equal(ZOOM_KEY, 'chatoss.zoom.v1', 'the persistence key is part of the contract (restored on launch)');

assert.equal(stepZoom(1, 1), 1.1, '⌘+ steps up 10%');
assert.equal(stepZoom(1, -1), 0.9, '⌘− steps down 10%');
assert.equal(stepZoom(1, 1) - ZOOM_STEP, 1, 'one step is exactly ZOOM_STEP');

// 🔴 No float drift: three ⌘− presses from 100% must read exactly 70%, not
// 69.99999999999999 — the pill's percentage and the native setZoom factor are
// derived from this same number.
let value = 1;
for (let i = 0; i < 3; i++) value = stepZoom(value, -1);
assert.equal(value, 0.7, 'repeated steps stay on whole percents');
assert.equal(Math.round(value * 100), 70);

// Clamping: holding either key parks at the limit instead of inverting the UI
// (a negative or zero factor blanks the whole webview).
let low = 1;
for (let i = 0; i < 40; i++) low = stepZoom(low, -1);
assert.equal(low, MIN_ZOOM, 'clamps at the 50% floor');
let high = 1;
for (let i = 0; i < 80; i++) high = stepZoom(high, 1);
assert.equal(high, MAX_ZOOM, 'clamps at the 300% ceiling');

assert.equal(clampZoom(0), MIN_ZOOM, 'zero is clamped away — it would blank the webview');
assert.equal(clampZoom(-5), MIN_ZOOM, 'a negative factor is clamped away');
assert.equal(clampZoom(999), MAX_ZOOM);
assert.equal(clampZoom(1.234), 1.23, 'rounded to whole percents');

console.log('useZoom.test.ts — all assertions passed');
