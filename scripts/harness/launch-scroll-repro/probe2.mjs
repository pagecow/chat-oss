// Wheel-event path probe for the launch-scroll-repro page. Run: node scripts/harness/launch-scroll-repro/probe2.mjs
import { chromium } from 'playwright';

const pageUrl = new URL('./index.html', import.meta.url).href;
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_BIN });
const page = await browser.newPage({ viewport: { width: 1400, height: 800 } });
page.on('pageerror', (e) => console.log('  [pageerror]', e.message));
page.on('console', (m) => { if (m.type() === 'error') console.log('  [console]', m.text()); });
await page.goto(pageUrl);
await page.waitForTimeout(400);

// Where do synthetic wheel events die?
const path = await page.evaluate(async () => {
  window.setLaunchView('squares');
  window.__events = [];
  for (const stage of ['window', 'document', 'grid', 'card', 'mount', 'xterm-viewport', 'xterm-screen']) {
    const el = stage === 'window' ? window
      : stage === 'document' ? document
      : stage === 'grid' ? document.getElementById('grid')
      : stage === 'card' ? document.querySelector('.launch-term')
      : stage === 'mount' ? document.querySelector('.launch-term-mount')
      : stage === 'xterm-viewport' ? document.querySelector('.xterm-viewport')
      : document.querySelector('.xterm-screen');
    el.addEventListener('wheel', (e) => window.__events.push(stage), { capture: stage !== 'xterm-screen' });
  }
  const r = document.querySelector('.launch-term-mount').getBoundingClientRect();
  const ev = new WheelEvent('wheel', { deltaY: 120, deltaMode: 0, bubbles: true, cancelable: true, clientX: r.x + 50, clientY: r.y + 50 });
  document.querySelector('.xterm-screen').dispatchEvent(ev);
  return { path: window.__events, targetClass: document.elementFromPoint(r.x + 50, r.y + 50)?.className, mountRect: { w: r.width, h: r.height } };
});
console.log('event path (capture→target order):', JSON.stringify(path));

// Squares geometry from a REAL driver against the live grid node.
const squares = await page.evaluate(async () => {
  const g = document.getElementById('grid');
  const r = document.querySelector('.launch-term-mount').getBoundingClientRect();
  const out = { geometry: { sh: g.scrollHeight, ch: g.clientHeight, sw: g.scrollWidth, cw: g.clientWidth } };
  // dispatch 5 wheelDown over card 0 with NO app handler attached
  for (let i = 0; i < 5; i++) {
    document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)
      .dispatchEvent(new WheelEvent('wheel', { deltaY: 120, deltaMode: 0, bubbles: true, cancelable: true, clientX: r.x + r.width / 2, clientY: r.y + r.height / 2 }));
  }
  out.after = { scrollTop: g.scrollTop };
  // now the same with the app handler absent but a BUBBLE-phase spy on the mount
  return out;
});
console.log('squares geometry + naive dispatch:', JSON.stringify(squares));
await browser.close();