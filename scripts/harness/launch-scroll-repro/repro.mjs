// Launch grid wheel-scroll repro: drives the production wheel handler (v1.19.0, copied VERBATIM
// into index.html) and the unified candidate against REAL xterm cards in the three Launch views.
// Standalone — needs only node_modules (xterm) and Playwright's Chromium; no dev server.
// Run: node scripts/harness/launch-scroll-repro/repro.mjs   (CHROMIUM_BIN pins a browser executable)
import { chromium } from 'playwright';

const pageUrl = new URL('./index.html', import.meta.url).href;
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_BIN });
const page = await browser.newPage({ viewport: { width: 1400, height: 800 } });
page.on('pageerror', (e) => console.log('  [pageerror]', e.message));
page.on('console', (m) => { if (m.type() === 'error') console.log('  [console]', m.text()); });
await page.goto(pageUrl);
await page.waitForTimeout(400);

const run = (view, handler, gesture, snap = true) =>
  page.evaluate(async ([view, handler, gesture, snap]) => {
    const geo = window.prepareRun(view, handler);
    window.setSnap(snap); // AFTER prepareRun — prepareRun resets className
    const r = await window.driveWheel(gesture);
    const label = `${view.padEnd(8)} ${handler.padEnd(10)} ${gesture.padEnd(10)} snap=${snap ? 'y' : 'n'}`;
    return `${label} | grid moved y=${String(r.after.scrollTop - 0).padStart(4)} x=${String(r.after.scrollLeft).padStart(4)} | overflow y=${geo.scrollHeight > geo.clientHeight ? 'Y' : 'n'} x=${geo.scrollWidth > geo.clientWidth ? 'Y' : 'n'} | reachedTerminal=${r.reachedTerminal} xtermAte=${r.xtermAte}`;
  }, [view, handler, gesture, snap]);

console.log('── A. PRODUCTION handler (v1.19.0 verbatim) ──');
for (const c of [['columns','production','swipeX',true],['columns','production','shiftWheel',true],['columns','production','wheelDown',true],
                 ['columns','production','swipeX',false],['columns','production','shiftWheel',false]]) console.log(await run(...c));
console.log('── B. Sanity: no handler on squares/rows (today\u2019s shipped behavior) ──');
for (const c of [['squares','none','wheelDown',true],['rows','none','wheelDown',true],['squares','none','swipeX',true]]) console.log(await run(...c));
console.log('── C. NEW unified handler ──');
for (const c of [['squares','new','wheelDown',true],['squares','new','wheelUp',true],['squares','new','swipeX',true],
                 ['columns','new','swipeX',true],['columns','new','shiftWheel',true],['columns','new','wheelDown',true],['columns','new','diagonal',true],
                 ['rows','new','wheelDown',true],['rows','new','swipeX',true]]) console.log(await run(...c));
console.log('── D. NEW handler edge cases ──');
// 1. single card (no overflow in either axis) → terminal keeps the wheel
await page.evaluate(() => { document.querySelectorAll('.launch-term').forEach((el, i) => { if (i > 0) el.style.display = 'none'; }); });
console.log(await run('squares', 'new', 'wheelDown'));
await page.evaluate(() => { document.querySelectorAll('.launch-term').forEach((el) => { el.style.display = ''; }); });
// 2. grid scrolled to the BOTTOM → further wheelDown passes through to terminal scrollback
const atBottom = await page.evaluate(async () => {
  window.prepareRun('squares', 'new');
  for (let i = 0; i < 40; i++) {
    const g = window.gridMetrics();
    if (g.scrollTop + g.clientHeight >= g.scrollHeight - 1) break;
    await window.driveWheel('wheelDown');
  }
  return window.driveWheel('wheelDown');
});
console.log(`squares   new        wheelDown  snap=y (grid AT BOTTOM) | moved y=${atBottom.after.scrollTop} | reachedTerminal=${atBottom.reachedTerminal} xtermAte=${atBottom.xtermAte}`);
// 3. grid at TOP → wheelUp passes through
await page.evaluate(() => window.prepareRun('squares', 'new'));
const atTop = await page.evaluate(async () => window.driveWheel('wheelUp'));
console.log(`squares   new        wheelUp    snap=y (grid AT TOP)    | moved y=${atTop.after.scrollTop} | reachedTerminal=${atTop.reachedTerminal} xtermAte=${atTop.xtermAte}`);
await browser.close();