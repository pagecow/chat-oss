// Kanban Spaces — browser e2e against the live dev app (Vite, no Tauri bridge,
// so persistence exercises the localStorage fallback path).
// Run (two terminals, repo root; needs `npm install` and `npx playwright install chromium`):
//   PORT=5199 npm run dev
//   node scripts/harness/spaces-e2e.mjs
// Env: APP_URL (default http://localhost:5199), CHROMIUM_BIN (pin a browser executable),
//      SHOTS_DIR (default tmp/scratch/spaces-shots — throwaway screenshots).
import { mkdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const APP = process.env.APP_URL ?? 'http://localhost:5199';
const SHOTS = process.env.SHOTS_DIR ?? join(ROOT, 'tmp/scratch/spaces-shots');
mkdirSync(SHOTS, { recursive: true });

const boards = [
    ['b-chatoss', 'ChatOSS Backlog'],
    ['b-notify', 'NativeNotify Dashboard'],
    ['b-paintpi', 'PaintPi Site'],
].map(([id, name], i) => ({
    id,
    name,
    columns: [
        { id: `${id}-c1`, name: 'To Do', cards: [] },
        { id: `${id}-c2`, name: 'In Progress', cards: [] },
        { id: `${id}-c3`, name: 'In Review', cards: [] },
        { id: `${id}-c4`, name: 'Done', cards: [] },
    ],
    folderId: null,
    createdAt: 1_700_000_000_000 + i,
    updatedAt: 1_700_000_000_000 + i,
    lastClickedAt: 1_700_000_100_000 - i * 1000,
}));

let passed = 0;
const ok = (cond, msg) => {
    if (!cond) throw new Error(`CHECK FAILED: ${msg}`);
    passed += 1;
    console.log(`  ✓ ${msg}`);
};

(async () => {
    const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_BIN, headless: true });
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    page.on('pageerror', (err) => console.log('  [pageerror]', String(err).slice(0, 160)));

    // Fresh profile → seed the three projects via localStorage before FIRST load.
    // addInitScript re-runs on every navigation — gate on a flag so the reload
    // persistence check isn't re-seeded behind the app's back.
    await page.goto('about:blank');
    const ctx = page.context();
    await ctx.addInitScript(([seed]) => {
        if (!localStorage.getItem('spaces-e2e-seeded')) {
            localStorage.setItem('chatoss.kanban.boards.v1', JSON.stringify(seed));
            localStorage.removeItem('chatoss.kanban.spaces.v1');
            localStorage.removeItem('chatoss.kanban.activeSpace.v1');
            localStorage.setItem('spaces-e2e-seeded', '1');
        }
    }, [boards]);

    await page.goto(APP, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('button[role="tab"][aria-label="Kanban"]', { timeout: 20000 });
    await page.click('button[role="tab"][aria-label="Kanban"]');
    await page.waitForSelector('.kanban-library', { timeout: 10000 });

    // Sections after a reload may land on the default section — re-enter Kanban.
    const enterKanban = async () => {
        await page.waitForSelector('button[role="tab"][aria-label="Kanban"]', { timeout: 20000 });
        const sidebar = await page.locator('.kanban-library').count();
        if (!sidebar) {
            await page.click('button[role="tab"][aria-label="Kanban"]');
            await page.waitForSelector('.kanban-library', { timeout: 10000 });
        }
    };

    console.log('— section 1: initial state (no spaces yet)');
    await page.waitForSelector('.kanban-lib-spaces');
    ok(await page.isVisible('.kanban-lib-spaces-title'), 'Spaces section header renders');
    ok((await page.locator('.kanban-space-bubble').count()) === 1, 'exactly one bubble (the ＋) before any space exists');
    ok(!(await page.isVisible('.kanban-space-bubble.is-all')), 'no All pill before any space exists');
    const projectNames = await page.locator('.kanban-lib-project-name').allTextContents();
    ok(projectNames.length === 3, `all 3 projects visible unfiltered (${projectNames.join(', ')})`);

    console.log('— section 2: create a space');
    await page.click('.kanban-space-bubble.is-add');
    await page.waitForSelector('.space-modal');
    ok((await page.locator('.space-swatch').count()) === 12, 'create sheet offers 12 swatches');
    ok(await page.isDisabled('.space-modal .modal-save'), 'Create disabled until named');
    await page.fill('.space-modal .field-input', 'NativeNotify');
    // Check two projects in the membership list.
    await page.locator('.space-project-row', { hasText: 'NativeNotify Dashboard' }).locator('input').check();
    await page.locator('.space-project-row', { hasText: 'PaintPi Site' }).locator('input').check();
    ok(
        (await page.locator('.space-members-count').textContent()).includes('2 of 3'),
        'member count reads 2 of 3',
    );
    await page.click('.space-modal .modal-save');

    console.log('— section 3: filter active');
    await page.waitForSelector('.kanban-space-bubble:not(.is-all):not(.is-add)');
    const bubble = page.locator('.kanban-space-bubble').nth(1); // All, space, +
    ok((await bubble.textContent()).trim() === 'N', 'space bubble shows the first letter');
    ok(await bubble.locator('..').locator('.kanban-space-bubble.is-all').isVisible(), 'All pill appeared once a space exists');
    ok((await page.locator('.kanban-space-bubble.active').count()) === 1, 'exactly one active bubble');
    ok(
        (await bubble.getAttribute('class')).includes('active'),
        'new space AUTO-SELECTED after create (active ring on the space bubble, not All)',
    );
    const filtered = await page.locator('.kanban-lib-project-name').allTextContents();
    ok(
        filtered.length === 2 && filtered.includes('NativeNotify Dashboard') && filtered.includes('PaintPi Site'),
        'project list filtered to the 2 members',
    );
    await page.screenshot({ path: join(SHOTS, '1-space-active.png') });

    console.log('— section 4: All pill + toggle back');
    await page.click('.kanban-space-bubble.is-all');
    ok(
        (await page.locator('.kanban-lib-project-name').allTextContents()).length === 3,
        'All pill restores the full list',
    );
    await page.click('.kanban-space-bubble:not(.is-all):not(.is-add)'); // select again
    ok((await page.locator('.kanban-lib-project-name').count()) === 2, 'clicking the space re-filters');
    await page.click('.kanban-space-bubble:not(.is-all):not(.is-add)'); // click active → toggle off
    ok(
        (await page.locator('.kanban-lib-project-name').count()) === 3,
        'clicking the ALREADY-ACTIVE space bubble toggles back to All',
    );

    console.log('— section 5: auto-join (new project while filtered)');
    await page.click('.kanban-space-bubble:not(.is-all):not(.is-add)');
    await page.click('button.sidebar-menu-row:has-text("New project")');
    const rename = page.locator('.conversation-rename-input');
    await rename.waitFor({ timeout: 5000 });
    await rename.fill('NN Mobile App');
    await rename.press('Enter');
    ok(
        (await page.locator('.kanban-lib-project-name').allTextContents()).includes('NN Mobile App'),
        'a project created while filtered APPEARS (auto-joined the space)',
    );
    const stored = await page.evaluate(() => JSON.parse(localStorage.getItem('chatoss.kanban.spaces.v1') || '[]'));
    ok(
        stored.length === 1 && stored[0].projectIds.length === 3 && stored[0].projectIds.includes('b-notify'),
        'space persisted with 3 members (2 picked + 1 auto-joined)',
    );

    console.log('— section 6: reload — persistence');
    await page.reload({ waitUntil: 'domcontentloaded' });
    await enterKanban();
    await page.waitForSelector('.kanban-lib-spaces');
    await page.waitForSelector('.kanban-space-bubble:not(.is-all):not(.is-add)');
    ok(
        (await page.locator('.kanban-space-bubble:not(.is-all):not(.is-add)').count()) === 1,
        'space survived reload',
    );
    ok(
        (await page.locator('.kanban-lib-project-name').count()) === 3,
        'active space filter survived reload (3 member projects listed)',
    );

    console.log('— section 7: search scoping + escape');
    await page.click('button.sidebar-menu-row:has-text("Search")');
    await page.fill('.conversation-search input', 'ChatOSS');
    await page.waitForSelector('.kanban-search-escape');
    ok(
        (await page.locator('.empty-conversations').textContent()).includes('No matches in “NativeNotify”'),
        'search dead end inside the space names the space',
    );
    await page.click('.kanban-search-escape');
    ok(
        (await page.locator('.kanban-lib-project-name').allTextContents()).includes('ChatOSS Backlog'),
        'the escape link retries the query across ALL projects and finds the non-member',
    );

    console.log('— section 8: edit via right-click');
    await page.click('.conversation-search .search-close');
    await page.click('.kanban-space-bubble.is-all'); // full list, no filter
    const spaceBtn = page.locator('.kanban-space-bubble:not(.is-all):not(.is-add)');
    await spaceBtn.click({ button: 'right' });
    await page.waitForSelector('.space-modal');
    ok(
        (await page.locator('.space-modal .field-input').inputValue()) === 'NativeNotify',
        'edit sheet prefills the name',
    );
    ok(
        (await page.locator('.space-project-row input:checked').count()) === 3,
        'edit sheet prefills the membership (3 checked)',
    );
    await page.fill('.space-modal .field-input', 'NativeNotify HQ');
    await page.click('.space-modal .modal-save');
    await page.waitForSelector('.space-modal', { state: 'detached' });
    ok(
        (await spaceBtn.getAttribute('title')).startsWith('NativeNotify HQ'),
        'rename landed on the bubble tooltip',
    );

    console.log('— section 9: delete (projects untouched)');
    await spaceBtn.click({ button: 'right' });
    await page.waitForSelector('.space-modal');
    await page.click('.space-modal .space-delete');
    await page.waitForSelector('.confirm-modal');
    const confirmText = await page.locator('.confirm-modal').textContent();
    ok(
        /Only the Space is removed — its projects and chats are untouched/.test(confirmText),
        'confirm dialog says projects are untouched',
    );
    await page.click('.confirm-modal .modal-save');
    await page.waitForSelector('.confirm-modal', { state: 'detached' });
    ok(
        (await page.locator('.kanban-space-bubble:not(.is-add)').count()) === 0,
        'space bubble gone; only ＋ remains',
    );
    ok(
        (await page.locator('.kanban-lib-project-name').count()) === 4,
        'all 4 projects listed after the delete (projects untouched)',
    );
    const storedAfter = await page.evaluate(() => JSON.parse(localStorage.getItem('chatoss.kanban.spaces.v1') || '[]'));
    ok(storedAfter.length === 0, 'space row removed from persistence');
    ok(
        (await page.evaluate(() => localStorage.getItem('chatoss.kanban.activeSpace.v1'))) === null,
        'stale activeSpace key cleared after delete',
    );
    await page.screenshot({ path: join(SHOTS, '2-final.png') });

    await browser.close();
    console.log(`\nSPACES E2E — ${passed} checks OK`);
})().catch((err) => {
    console.error(err.message || err);
    process.exit(1);
});