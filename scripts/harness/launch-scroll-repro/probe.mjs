// Geometry probe for the launch-scroll-repro page (grid/card/xterm sizes). Run: node scripts/harness/launch-scroll-repro/probe.mjs
import { chromium } from 'playwright';
const pageUrl = new URL('./index.html', import.meta.url).href;
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_BIN });
const page = await browser.newPage({ viewport: { width: 1400, height: 800 } });
await page.goto(pageUrl);
await page.waitForTimeout(400);
const info = await page.evaluate(() => {
  const grid = document.getElementById('grid');
  const card = document.querySelector('.launch-term');
  const mount = document.querySelector('.launch-term-mount');
  const viewport = document.querySelector('.xterm-viewport');
  const cb = card.getBoundingClientRect(), mb = mount.getBoundingClientRect();
  return {
    grid: { w: grid.clientWidth, h: grid.clientHeight, sh: grid.scrollHeight, sw: grid.scrollWidth, cls: grid.className },
    card: { x: cb.x, y: cb.y, w: cb.width, h: cb.height },
    mount: { x: mb.x, y: mb.y, w: mb.width, h: mb.height },
    xtermViewport: viewport ? { w: viewport.clientWidth, h: viewport.clientHeight, scrollTop: viewport.scrollTop, scrollHeight: viewport.scrollHeight } : null,
    elementFromPoint: (() => { const r = document.elementFromPoint(mb.x + mb.width/2, mb.y + mb.height/2); return r ? r.className || r.tagName : 'none'; })(),
  };
});
console.log(JSON.stringify(info, null, 2));
await browser.close();
