// scripts/e2e-mode-visibility.mjs — Settings → Agents → "Modes in the mode selector", end to end, against the
// BUILT bundle (dist/) in headless Chromium.
//
// WHY THIS EXISTS: the unit tests render the pieces (SSR) and pin the wiring points in the source, but nothing
// ever clicked a checkbox in the real App and watched the composer change — and "a setting that is saved but
// never read" is exactly the bug class that passes both. The real App mounts in a plain browser (no Tauri
// bridge: the desktop-only commands just fail quietly, settings live in localStorage `chatoss.settings.v1`),
// so this drives the same minified bundle users run:
//   1. a fresh app offers every mode in the composer's mode dropdown;
//   2. Settings → Agents lists one checkbox per mode, all checked, with exactly one row locked (the default);
//   3. unchecking two modes also removes them from the "Default Code mode" control;
//   4. after Save the dropdown and the "/" palette no longer offer them, the stored value is the HIDDEN list;
//   5. a reload keeps the choice; "Show all modes" + Save brings everything back;
//   6. dark mode: the PR Review rules panel (Settings → PR Review since v1.36.0) renders its enforcement badges.
//
// Usage:   npm run build && node scripts/e2e-mode-visibility.mjs            (assumes dist/ exists)
//          node scripts/e2e-mode-visibility.mjs --shots=/some/dir           (also save screenshots there)
// Needs `npm install` (playwright devDependency) and a Chromium (`npx playwright install chromium`).
// Plain Node, no shell, no POSIX-only paths (AGENTS.md golden rule #9). Not part of the release gate — run it
// by hand after touching Settings, the composer's mode controls or loadSettings.

import assert from 'node:assert/strict';
import http from 'node:http';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { extname, join } from 'node:path';

const ROOT = process.cwd();
const DIST = join(ROOT, 'dist');
const shotsArg = process.argv.find((arg) => arg.startsWith('--shots='));
const SHOTS = shotsArg ? shotsArg.slice('--shots='.length) : null;

if (!existsSync(join(DIST, 'index.html'))) {
    console.error('e2e-mode-visibility: dist/index.html is missing — run `npm run build` first.');
    process.exit(1);
}
let chromium;
try {
    ({ chromium } = await import('playwright'));
} catch {
    console.error('e2e-mode-visibility: playwright is not installed — run `npm install` then `npx playwright install chromium`.');
    process.exit(1);
}

const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.png': 'image/png', '.svg': 'image/svg+xml', '.json': 'application/json', '.woff2': 'font/woff2', '.map': 'application/json' };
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

const browser = await chromium.launch();
const page = await (await browser.newContext({ viewport: { width: 1280, height: 900 } })).newPage();
const pageErrors = [];
page.on('pageerror', (error) => pageErrors.push(String(error.message).slice(0, 200)));

let checks = 0;
const ok = (cond, msg) => {
    assert.ok(cond, msg);
    checks += 1;
    console.log(`  ✓ ${msg}`);
};
const eq = (actual, expected, msg) => {
    assert.deepEqual(actual, expected, msg);
    checks += 1;
    console.log(`  ✓ ${msg}`);
};
const shot = async (name) => {
    if (SHOTS) await page.screenshot({ path: join(SHOTS, `e2e-modes-${name}.png`) });
};

const pill = () => page.locator('.mode-pill').first();
const menu = () => page.locator('[role=menu][aria-label="Agent mode"]');
/** Open the composer's mode dropdown, read what it offers, close it again. */
const dropdownModes = async () => {
    await pill().click();
    await menu().waitFor({ timeout: 5000 });
    const names = (await menu().locator('.reasoning-opt-name').allInnerTexts()).map((text) => text.trim());
    await pill().click();
    await menu().waitFor({ state: 'detached', timeout: 5000 });
    return names;
};
const openAgentsTab = async () => {
    await page.getByRole('button', { name: 'Settings', exact: true }).click();
    await page.waitForTimeout(400);
    await page.getByText('Agents', { exact: true }).first().click();
    await page.getByText('Modes in the mode selector').waitFor({ timeout: 5000 });
};
const row = (name) => page.locator('.mode-check-row').filter({ has: page.locator('.mode-check-name', { hasText: new RegExp(`^${name}$`) }) });
const save = async () => {
    await page.getByRole('button', { name: 'Save', exact: true }).click();
    await page.waitForTimeout(600);
};
const storedHidden = () => page.evaluate(() => JSON.parse(localStorage.getItem('chatoss.settings.v1') || '{}').hiddenCodeModes);

try {
    console.log('1. a fresh app offers every mode');
    await page.goto(url);
    await page.waitForTimeout(2500);
    const before = await dropdownModes();
    for (const name of ['Agent', 'Auto', 'Plan', 'Ask', 'PR Review', 'Orchestrate', 'Launch']) ok(before.includes(name), `the dropdown offers ${name}`);
    eq(before.length, 7, 'and nothing else');

    console.log('2. Settings → Agents: one checkbox per mode, all checked, the default is locked');
    await openAgentsTab();
    const boxes = page.locator('.mode-check-row input[type=checkbox]');
    eq(await boxes.count(), 7, 'seven checkboxes');
    let checked = 0;
    const locked = [];
    for (let i = 0; i < 7; i += 1) {
        if (await boxes.nth(i).isChecked()) checked += 1;
        if (await boxes.nth(i).isDisabled()) locked.push((await page.locator('.mode-check-row').nth(i).locator('.mode-check-name').innerText()).trim().split('\n')[0]);
    }
    eq(checked, 7, 'all checked by default');
    eq(locked, [(await pill().locator('.mode-pill-name').innerText()).trim()], 'exactly one row is locked: the default mode every new chat starts in');
    await shot('agents-all');

    console.log('3. unchecking two modes also removes them from the Default Code mode control');
    await row('Orchestrate').locator('input[type=checkbox]').uncheck();
    await row('Launch').locator('input[type=checkbox]').uncheck();
    const defaultOptions = (await page.getByRole('radiogroup', { name: 'Default Code mode' }).getByRole('radio').allInnerTexts()).map((text) => text.trim());
    ok(defaultOptions.length >= 5, 'control: the Default Code mode control was found and has options');
    ok(!defaultOptions.some((option) => /Launch|Orchestrate/.test(option)), 'it no longer lists the hidden modes');
    ok(defaultOptions.some((option) => /PR Review/.test(option)), 'and still lists the visible ones');
    await shot('agents-two-hidden');
    await save();

    console.log('4. after Save: the dropdown and the "/" palette drop them');
    const after = await dropdownModes();
    eq(after, before.filter((name) => name !== 'Launch' && name !== 'Orchestrate'), 'the dropdown offers the other five, in the same order');
    eq([...(await storedHidden())].sort(), ['launch', 'orchestrate'], 'the stored setting is the HIDDEN list');
    const composer = page.locator('textarea').first();
    await composer.click();
    await composer.fill('/');
    await page.waitForTimeout(500);
    const palette = await page.evaluate(() => document.body.innerText);
    ok(palette.includes('/pr-review') || palette.includes('/plan'), 'control: the "/" palette is open and lists commands');
    ok(!palette.includes('/launch') && !palette.includes('/orchestrate'), 'and it no longer offers /launch or /orchestrate');
    await shot('palette');
    await composer.fill('');

    console.log('5. a reload keeps the choice; "Show all modes" brings everything back');
    await page.reload();
    await page.waitForTimeout(2500);
    eq((await dropdownModes()).length, 5, 'still five modes after a reload');
    await openAgentsTab();
    ok(!(await row('Launch').locator('input[type=checkbox]').isChecked()), 'control: Launch is still unchecked when Settings reopens');
    await page.getByText('Show all modes', { exact: true }).click();
    await save();
    eq(await dropdownModes(), before, 'the dropdown is back to all seven, in the original order');
    eq(await storedHidden(), [], 'and the stored hidden list is empty again');

    console.log('6. dark mode: the PR Review rules panel shows its enforcement badges');
    await page.getByRole('button', { name: 'Settings', exact: true }).click();
    await page.waitForTimeout(400);
    await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'dark'));
    // v1.36.0: the rules panel moved to its own Settings → PR Review tab (with the reviewer defaults).
    await page.getByRole('dialog').getByRole('button', { name: 'PR Review', exact: true }).click();
    await page.getByText(/^Read the \d+ rules$/).click();
    const ruleCount = Number((await page.getByText(/^Read the \d+ rules$/).innerText()).match(/\d+/)[0]);
    const badges = await page.evaluate(() => [...document.querySelectorAll('.rules-badge')].map((badge) => badge.textContent.trim()));
    eq(badges.length, ruleCount, 'every rule wears a badge');
    ok(new Set(badges).size >= 3, 'with distinct, honest labels (refused / partly checked / flagged / held by the model)');
    await shot('rules-dark');

    ok(pageErrors.length === 0, `no page errors during the whole run (${pageErrors.length})`);
    console.log(`\ne2e-mode-visibility: ${checks} checks passed against the built bundle.`);
} catch (error) {
    console.error(`\ne2e-mode-visibility: FAIL — ${error.message}`);
    if (pageErrors.length) console.error(`page errors: ${pageErrors.slice(0, 3).join(' | ')}`);
    process.exitCode = 1;
} finally {
    await browser.close().catch(() => {});
    server.close();
}
