// Drives the FLIP scroll-flash repro page (scripts/harness/sidebar-bugs/flip-repro/)
// through the Vite dev server. Scroll + re-render 20× and assert NO row ever
// gets a FLIP transform — a pure scroll must animate nothing.
//
// Usage: `npm run dev` (the page imports the REAL TS hook through Vite, so it needs the dev server), then
//   node scripts/harness/sidebar-bugs/repro-flip.mjs [--url=http://localhost:5173/scripts/harness/sidebar-bugs/flip-repro/index.html]
// (needs `npm install` and `npx playwright install chromium`; CHROMIUM_BIN pins a browser executable)
import { chromium } from 'playwright';

const url = process.argv.find((a) => a.startsWith('--url='))?.split('=')[1] ?? 'http://localhost:5173/scripts/harness/sidebar-bugs/flip-repro/index.html';

// CHROMIUM_BIN pins a browser executable when Playwright's own download does not match the package.
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_BIN });
const page = await browser.newPage();
const errors = [];
page.on('pageerror', (err) => errors.push(String(err)));

await page.goto(url, { waitUntil: 'networkidle' });
await page.waitForSelector('.conversation-row');

const transformed = [];
for (let i = 0; i < 20; i += 1) {
    await page.click('#scroll');
    await page.click('#rerender');
    // Let the layout effect + rAF settle.
    await page.waitForTimeout(60);
    const rows = await page.evaluate(() => {
        const out = [];
        document.querySelectorAll('.conversation-row').forEach((row) => {
            const el = /** @type {HTMLElement} */ (row);
            // The hook sets style.transform, then a rAF swaps it to a 200ms
            // transition back to ''. The VISIBLE flash is the mid-flight
            // computed transform — catch both the pre-rAF transform and the
            // lingering transition property.
            const computed = getComputedStyle(el).transform;
            const displaced = computed && computed !== 'none' && computed !== 'matrix(1, 0, 0, 1, 0, 0)';
            if (el.style.transform || el.style.transition || displaced) {
                out.push({
                    id: el.dataset.conversationId,
                    styleTransform: el.style.transform,
                    styleTransition: el.style.transition,
                    computed,
                });
            }
        });
        return out;
    });
    if (rows.length > 0) transformed.push({ cycle: i, rows });
}

await browser.close();

if (errors.length > 0) {
    console.error('PAGE ERRORS:', errors);
    process.exit(1);
}
if (transformed.length > 0) {
    console.error('FAIL — a pure scroll animated rows (the flash):');
    for (const t of transformed) console.error(`  cycle ${t.cycle}:`, JSON.stringify(t.rows));
    process.exit(1);
}
console.log('PASS — 20 scroll+re-render cycles animated nothing.');
