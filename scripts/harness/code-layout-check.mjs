// scripts/harness/code-layout-check.mjs — layout verification harness for the Code
// shell redesign (Claude-style toolbar + in-flow sidebar + centered chat).
//
// Serves dist/ and drives the REAL bundle in headless Chromium:
//   1. the sidebar is IN FLOW: its right edge never crosses the chat pane's left
//      edge (the reported overlap);
//   2. the chat's centered content sits on the window's center line while the
//      right panel is closed (the "centered over the dock" rule);
//   3. the four view icons open their view and the SAME icon closes it again;
//   4. ⌘J toggles the terminal view in both directions;
//   5. at a narrow window the chat keeps its minimum and the sidebar shrinks.
//
// Usage (needs `npm install` and a Chromium: `npx playwright install chromium`):
//   npm run build && node scripts/harness/code-layout-check.mjs [--shots=DIR]
// Screenshots are throwaway output: they default to tmp/scratch/shots (gitignored, expires).

import assert from 'node:assert/strict';
import http from 'node:http';
import { existsSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// The repo root comes from THIS file, not the cwd, so the harness serves the right
// dist/ however it is invoked.
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const DIST = join(ROOT, 'dist');
if (!existsSync(join(DIST, 'index.html'))) {
    console.error('code-layout-check: dist/ is missing — run `npm run build` first.');
    process.exit(2);
}
const shotsArg = process.argv.find((arg) => arg.startsWith('--shots='));
const SHOTS = shotsArg ? shotsArg.slice('--shots='.length) : join(ROOT, 'tmp/scratch/shots');
mkdirSync(SHOTS, { recursive: true });

const TYPES = {
    '.html': 'text/html',
    '.js': 'text/javascript',
    '.css': 'text/css',
    '.png': 'image/png',
    '.svg': 'image/svg+xml',
    '.json': 'application/json',
    '.woff2': 'font/woff2',
    '.map': 'application/json',
};
const server = http.createServer((req, res) => {
    let path = decodeURIComponent((req.url ?? '/').split('?')[0]);
    if (path === '/') path = '/index.html';
    const file = join(DIST, path);
    if (!file.startsWith(DIST) || !existsSync(file) || statSync(file).isDirectory()) {
        res.writeHead(404);
        res.end();
        return;
    }
    res.writeHead(200, { 'content-type': TYPES[extname(file)] ?? 'application/octet-stream' });
    res.end(readFileSync(file));
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const url = `http://127.0.0.1:${server.address().port}/`;

const { chromium } = await import('playwright');
const browser = await chromium.launch();
const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, deviceScaleFactor: 1 });
const page = await context.newPage();
const errors = [];
page.on('pageerror', (error) => errors.push(String(error.message).slice(0, 200)));

let checks = 0;
const ok = (cond, msg) => {
    assert.ok(cond, msg);
    checks += 1;
    console.log(`  ✓ ${msg}`);
};
const shot = async (name) => {
    await page.screenshot({ path: join(SHOTS, `${name}.png`) });
    console.log(`    (shot ${name}.png)`);
};
const box = async (selector) => {
    const el = page.locator(selector).first();
    if (!(await el.count())) return null;
    return el.boundingBox();
};

try {
    console.log('0. boot + Code section');
    await page.goto(url);
    await page.waitForTimeout(2500);
    await page.getByRole('tablist', { name: 'Section' }).getByRole('tab', { name: 'Code', exact: true }).click();
    await page.waitForTimeout(1200);
    ok((await page.locator('.code-shell').count()) === 1, 'the Code shell mounted');

    // The sidebar renders only with a project/chat list; give it data by opening
    // the folder picker? No: the browser has no bridge. Instead assert on the
    // shell's grid tracks, which is what the layout rule is about.
    const shell = await box('.code-shell');
    const chat = await box('.code-chat-pane');
    const sidebarW = await page.evaluate(() =>
        getComputedStyle(document.querySelector('.code-shell')).getPropertyValue('--code-sidebar-w').trim(),
    );
    const balanceW = await page.evaluate(() =>
        getComputedStyle(document.querySelector('.code-shell')).getPropertyValue('--code-balance-w').trim(),
    );
    console.log(`    shell ${shell.width}px, chat ${chat.width}px, sidebar ${sidebarW}, balance ${balanceW}`);
    ok(parseInt(sidebarW, 10) === 300, 'the sidebar gets a real 300px track by default');
    ok(parseInt(balanceW, 10) === 300, 'the right balance gutter mirrors it while the drawer is closed');

    const chatCenter = chat.x + chat.width / 2;
    ok(
        Math.abs(chatCenter - (shell.x + shell.width / 2)) < 2,
        `the chat column is centered on the window (chat centre ${chatCenter}, window centre ${shell.x + shell.width / 2})`,
    );
    await shot('01-code-default');

    console.log('1. the four view icons');
    const icons = page.locator('.code-tool-btn');
    ok((await icons.count()) === 4, 'four view icons render in the top-right cluster');
    const titles = await icons.evaluateAll((els) => els.map((el) => el.getAttribute('title')));
    console.log(`    ${titles.join(' | ')}`);
    ok(titles[0].includes('⌘J'), 'Terminal advertises ⌘J');
    ok(titles[1].includes('⇧⌘D'), 'Changes advertises ⇧⌘D');
    ok(titles[2].includes('⇧⌘F'), 'Files advertises ⇧⌘F');

    console.log('2. an icon opens its view, the same icon closes it');
    await icons.nth(0).click();
    await page.waitForTimeout(500);
    ok(await page.locator('.code-shell--right-open').count(), 'clicking Terminal opens the right panel');
    ok((await page.locator('.code-tab.active').innerText()).trim() === 'Terminal', 'and selects the Terminal view');
    ok((await icons.nth(0).getAttribute('aria-pressed')) === 'true', 'the Terminal icon reads as pressed');
    await shot('02-terminal-open');
    await icons.nth(0).click();
    await page.waitForTimeout(500);
    ok((await page.locator('.code-shell--right-open').count()) === 0, 'clicking it AGAIN closes the panel');

    console.log('3. ⌘J toggles the terminal in both directions');
    await page.keyboard.press('Meta+j');
    await page.waitForTimeout(500);
    ok(await page.locator('.code-shell--right-open').count(), '⌘J opens the panel');
    await page.keyboard.press('Meta+j');
    await page.waitForTimeout(500);
    ok((await page.locator('.code-shell--right-open').count()) === 0, '⌘J closes the panel it opened (the reported bug)');

    console.log('4. ⇧⌘D / ⇧⌘F');
    await page.keyboard.press('Meta+Shift+d');
    await page.waitForTimeout(400);
    ok((await page.locator('.code-tab.active').innerText()).trim() === 'Diff', '⇧⌘D opens Changes');
    await page.keyboard.press('Meta+Shift+d');
    await page.waitForTimeout(400);
    ok((await page.locator('.code-shell--right-open').count()) === 0, '⇧⌘D closes it again');
    await page.keyboard.press('Meta+Shift+f');
    await page.waitForTimeout(400);
    ok((await page.locator('.code-tab.active').innerText()).trim() === 'Editor', '⇧⌘F opens Files');
    await shot('03-files-open');

    console.log('5. drawer open: the chat is no longer centered, the drawer takes the right');
    const chatOpen = await box('.code-chat-pane');
    const panel = await box('.code-rightpanel');
    ok(Math.abs(chatOpen.x + chatOpen.width - panel.x) < 2, 'the chat column ends exactly where the drawer begins');
    await page.keyboard.press('Meta+Shift+f');
    await page.waitForTimeout(400);

    console.log('6. narrow window: the chat keeps its minimum, the sidebar shrinks');
    await page.setViewportSize({ width: 900, height: 820 });
    await page.waitForTimeout(600);
    const narrowSidebar = await page.evaluate(() =>
        getComputedStyle(document.querySelector('.code-shell')).getPropertyValue('--code-sidebar-w').trim(),
    );
    const narrowChat = await box('.code-chat-pane');
    const narrowShell = await box('.code-shell');
    console.log(`    sidebar ${narrowSidebar}, chat ${narrowChat.width}px`);
    ok(parseInt(narrowSidebar, 10) === 230, 'the sidebar and its mirror shrink together at 900px');
    ok(narrowChat.width >= 439, 'the chat keeps its 440px minimum');
    ok(
        Math.abs(narrowChat.x + narrowChat.width / 2 - (narrowShell.x + narrowShell.width / 2)) < 2,
        'the chat is still centered on the window',
    );
    await shot('04-narrow');

    console.log('7. sidebar toggle (⌘B) keeps no overlap');
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.waitForTimeout(400);
    await page.keyboard.press('Meta+b');
    await page.waitForTimeout(500);
    const collapsed = await page.evaluate(() =>
        getComputedStyle(document.querySelector('.code-shell')).getPropertyValue('--code-sidebar-w').trim(),
    );
    ok(parseInt(collapsed, 10) === 0, '⌘B collapses the sidebar track to 0');
    await shot('05-sidebar-collapsed');
    await page.keyboard.press('Meta+b');
    await page.waitForTimeout(500);

    console.log('8. geometry audit: nothing overlaps the chat or the drawer header');
    const audit = await page.evaluate(() => {
        const rect = (el) => {
            if (!el) return null;
            const r = el.getBoundingClientRect();
            return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height };
        };
        const q = (sel) => document.querySelector(sel);
        const buttons = [...document.querySelectorAll('.code-tool-btn')].map(rect);
        return {
            cluster: rect(q('.code-window-controls-right')),
            newTask: rect(q('.new-task-trigger')),
            sidebar: rect(q('.code-sidebar')),
            chat: rect(q('.code-chat-pane')),
            titlebar: rect(q('.code-chat-titlebar')),
            copyChat: rect(q('.code-copy-chat')),
            buttons,
        };
    });
    ok(audit.cluster.right > 1260 && audit.cluster.right <= 1270, `the toolbar cluster hugs the window's right edge (${audit.cluster.right})`);
    ok(audit.cluster.top === 5, 'the toolbar sits in the 5px corner band');
    ok(
        audit.buttons.every((b) => b.width === 28 && b.height === 26),
        'every icon is a 28×26 button',
    );
    ok(audit.newTask && audit.newTask.right <= audit.buttons[0].left, '"+ New task" sits LEFT of the icons, no overlap');
    ok(
        audit.buttons.every((b, i) => i === 0 || b.left >= audit.buttons[i - 1].right),
        'the icons never overlap each other',
    );
    ok(Math.abs(audit.sidebar.right - audit.chat.left) < 1, 'the sidebar ends exactly where the chat begins (no overlay)');
    ok(
        !audit.copyChat || audit.copyChat.right <= audit.cluster.left,
        'the titlebar\'s Copy chat button stays left of the toolbar cluster',
    );
    ok(audit.titlebar.right > audit.chat.right - 1, 'the titlebar spans its column');

    // With the drawer open the icons must not overlap the drawer's own controls.
    await page.keyboard.press('Meta+j');
    await page.waitForTimeout(500);
    const openAudit = await page.evaluate(() => {
        const rect = (el) => {
            if (!el) return null;
            const r = el.getBoundingClientRect();
            return { left: r.left, right: r.right, top: r.top, bottom: r.bottom };
        };
        return {
            fullscreen: rect(document.querySelector('.code-fullscreen-toggle')),
            cluster: rect(document.querySelector('.code-window-controls-right')),
            tabs: [...document.querySelectorAll('.code-tab')].map((el) => rect(el)),
        };
    });
    ok(
        openAudit.tabs.every((tab) => tab.right <= openAudit.fullscreen.left),
        'the drawer\'s tabs stay left of its full-screen toggle',
    );
    ok(
        openAudit.fullscreen.right <= openAudit.cluster.left,
        'the drawer\'s full-screen toggle stays left of the view icons (no mis-aimed click)',
    );

    ok(errors.length === 0, `no page errors (${errors.join(' | ') || 'none'})`);
    console.log(`\n${checks} checks passed`);
} finally {
    await browser.close();
    server.close();
}
