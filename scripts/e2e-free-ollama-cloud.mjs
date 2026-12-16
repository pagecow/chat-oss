// scripts/e2e-free-ollama-cloud.mjs — Ollama Cloud models + your own API keys are FREE (v1.38.0).
//
// The open-source release removed the paywall in front of both. This drives the BUILT bundle in a real
// browser (fake desktop bridge + a fake Ollama daemon; nothing leaves the machine) and checks what a user
// actually sees, as three people:
//   A. signed out, no ChatOSS account:
//        • an Ollama `:cloud` model sits in the picker's MAIN list — not in the locked "Cloud models" group,
//          not dimmed, no "Upgrade" — and clicking it selects it;
//        • Settings → API keys opens with the Ollama key field and the OpenAI-compatible provider section
//          (no "paid feature" / sign-in lock screen).
//   B. a free ChatOSS account (plan free, gate none): the same two things, and Settings → Usage says Free.
//   C. a legacy holder of the RETIRED BYOK plan (the web app still reports plan "byok" + a device-limit
//      payload): the app shows a plain Free account — no "BYOK", "lifetime", "device limit" or renewal date
//      in Settings → Usage or the account block — and everything in A still works.
// Control: against the v1.37.0 bundle (`--dist=` a build of the commit before this change) every scenario
// FAILS these checks (the :cloud row is locked + the API-keys tab is a lock screen) — see the commit message.
//
// Usage:  npm run build && node scripts/e2e-free-ollama-cloud.mjs [--dist=/other/dist] [--shots=/dir] [--dark]
// Plain Node, no shell, no POSIX-only paths (AGENTS.md golden rule #9). Not part of the release gate.

import http from 'node:http';
import { existsSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import { extname, join, resolve } from 'node:path';

const ROOT = process.cwd();
const arg = (name, fallback) => {
    const hit = process.argv.find((a) => a.startsWith(`--${name}=`));
    return hit ? hit.slice(name.length + 3) : fallback;
};
const DIST = resolve(arg('dist', join(ROOT, 'dist')));
const SHOTS = arg('shots', null);
const DARK = process.argv.includes('--dark');
const THEME = DARK ? '-dark' : '';
if (SHOTS) mkdirSync(SHOTS, { recursive: true });
if (!existsSync(join(DIST, 'index.html'))) {
    console.error('e2e-free-ollama-cloud: dist/index.html is missing — run `npm run build` first.');
    process.exit(1);
}
const { chromium } = await import('playwright');

const PROJECT = '/Users/tester/proj';
const CLOUD_MODEL = 'glm-5.2:cloud';
const SESSION = { userId: 'e2e-user', email: 'e2e@example.com', accessToken: 'e2e-dummy', refreshToken: 'e2e-dummy', expiresAt: Date.now() + 86_400_000 };

// The fake desktop bridge: every db_* call is answered inline (an empty store), cloud-session.json is the
// scenario's session (or null = signed out).
const bridgeSource = (session) => `(() => {
  const SESSION = ${JSON.stringify(session ? JSON.stringify(session) : null)};
  window.__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener() {} };
  let cb = 0;
  window.__TAURI_INTERNALS__ = {
    metadata: { currentWindow: { label: 'main' }, currentWebview: { windowLabel: 'main', label: 'main' } },
    transformCallback(fn, once) { const id = ++cb; window['_' + id] = (...a) => { if (once) delete window['_' + id]; return fn && fn(...a); }; return id; },
    unregisterCallback(id) { delete window['_' + id]; },
    convertFileSrc(p) { return p; },
    async invoke(cmd, args) {
      if (cmd === 'db_get_flag') return args && args.key === 'content_migrated' ? '2026-01-01' : null;
      if (cmd === 'db_list' || cmd === 'db_get_all') return [];
      if (cmd.startsWith('db_')) return null;
      if (cmd === 'plugin:event|listen') return 1;
      if (cmd === 'read_app_data') return args && args.name === 'cloud-session.json' ? SESSION : null;
      return null;
    },
  };
})();`;

// ── a static server for dist/ ────────────────────────────────────────────────────────────────────
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.png': 'image/png', '.svg': 'image/svg+xml', '.json': 'application/json', '.woff2': 'font/woff2', '.ttf': 'font/ttf', '.map': 'application/json' };
const staticServer = http.createServer((req, res) => {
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
await new Promise((done) => staticServer.listen(0, '127.0.0.1', done));
const BASE = `http://127.0.0.1:${staticServer.address().port}/`;

// ── the fake Ollama + the (only) allowed ChatOSS endpoint ────────────────────────────────────────
const installNetwork = async (context, meStatus) => {
    const cors = { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*', 'access-control-allow-methods': '*' };
    const json = (route, body) => route.fulfill({ status: 200, contentType: 'application/json', headers: cors, body: JSON.stringify(body) });
    await context.route(/^http:\/\/(localhost|127\.0\.0\.1):11434\//, async (route) => {
        const { pathname } = new URL(route.request().url());
        if (route.request().method() === 'OPTIONS') return route.fulfill({ status: 204, headers: cors });
        if (pathname === '/api/version') return json(route, { version: '0.12.6' });
        if (pathname === '/api/tags') {
            return json(route, {
                models: ['fake-a:latest', CLOUD_MODEL].map((name) => ({ name, model: name, size: 1, details: { family: 'x', parameter_size: '7B' }, capabilities: ['completion', 'tools', 'thinking'] })),
            });
        }
        if (pathname === '/api/show') return json(route, { capabilities: ['completion', 'tools', 'thinking'], model_info: { 'general.architecture': 'x', 'x.context_length': 131072 }, details: { family: 'x' } });
        return json(route, {});
    });
    // Nothing leaves this machine: chatoss.ai answers from here, every other non-local request is aborted.
    await context.route(/^https?:\/\/(?!127\.0\.0\.1|localhost)/, async (route) => {
        const url = new URL(route.request().url());
        if (url.hostname === 'chatoss.ai' && url.pathname === '/api/me/status' && meStatus) {
            return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(meStatus) });
        }
        if (url.hostname === 'chatoss.ai') return route.fulfill({ status: 404, contentType: 'application/json', body: '{}' });
        return route.abort();
    });
};

let passed = 0;
const failures = [];
const check = (cond, msg, detail = '') => {
    if (cond) {
        passed += 1;
        console.log(`  ✓ ${msg}`);
    } else {
        failures.push(`${msg}${detail ? ` — ${detail}` : ''}`);
        console.log(`  ✗ ${msg}${detail ? ` — ${detail}` : ''}`);
    }
};

const browser = await chromium.launch();
const errors = [];

const scenario = async (label, { session, meStatus, signedInChecks }) => {
    console.log(label);
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    await context.addInitScript(bridgeSource(session));
    await context.addInitScript(
        ({ project, dark }) => {
            try {
                localStorage.setItem('chatoss.code.openProject.v1', project);
                localStorage.setItem('chatoss.model.v1', 'fake-a:latest');
                if (dark) localStorage.setItem('chatoss.theme.v1', 'dark');
            } catch {
                /* private mode */
            }
        },
        { project: PROJECT, dark: DARK },
    );
    await installNetwork(context, meStatus);
    const page = await context.newPage();
    page.on('pageerror', (e) => errors.push(`${label}: ${String(e.message).slice(0, 300)}`));
    const shot = async (name) => {
        if (SHOTS) await page.screenshot({ path: join(SHOTS, `${name}${THEME}.png`) });
    };
    await page.goto(BASE);
    await page.waitForTimeout(2500);

    // ── the picker: the Ollama Cloud row is a normal, selectable row ────────────────────────────
    const trigger = page.locator('.composer .model-name-btn').first();
    await trigger.waitFor({ timeout: 15_000 });
    await trigger.click();
    await page.locator('.model-popover').first().waitFor();
    await page.waitForTimeout(500);
    const row = await page.locator('.model-popover .model-row-name', { hasText: CLOUD_MODEL }).first().evaluate((name) => {
        const el = name.closest('.model-row');
        return {
            tag: el?.tagName ?? '',
            locked: Boolean(name.closest('.model-locked-group')),
            disabled: el?.classList.contains('disabled') ?? true,
            ariaDisabled: el?.getAttribute('aria-disabled') === 'true',
            hasUpgrade: /upgrade/i.test(el?.textContent ?? ''),
            title: el?.getAttribute('title') ?? '',
        };
    });
    check(row.tag === 'BUTTON', `${CLOUD_MODEL} is a real button row (selectable)`, JSON.stringify(row));
    check(!row.locked, `${CLOUD_MODEL} is NOT in the locked "Cloud models" group`, JSON.stringify(row));
    check(!row.disabled && !row.ariaDisabled, `${CLOUD_MODEL} is not dimmed or aria-disabled`, JSON.stringify(row));
    check(!row.hasUpgrade && !/upgrade/i.test(row.title), `${CLOUD_MODEL} offers no "Upgrade" affordance`, JSON.stringify(row));
    const popoverText = (await page.locator('.model-popover').first().innerText()).replace(/\s+/g, ' ');
    check(!/paid ChatOSS plan|Upgrade your plan/i.test(popoverText), 'the picker never says a paid ChatOSS plan is needed for it', popoverText.slice(0, 200));
    await shot(`free-ollama-cloud-picker-${label.split(':')[0].trim().toLowerCase()}`);
    await page.locator('.model-popover .model-row-name', { hasText: CLOUD_MODEL }).first().click();
    await page.waitForTimeout(500);
    // The composer shows a prettified display name ("Glm-5.2"), so assert on that AND on the persisted choice.
    const chosen = ((await trigger.innerText()) ?? '').replace(/\s+/g, ' ');
    const persisted = await page.evaluate(() => localStorage.getItem('chatoss.model.v1'));
    check(
        /glm-5\.2/i.test(chosen) && persisted === CLOUD_MODEL,
        `clicking it selects it (the composer shows it and ${CLOUD_MODEL} is the saved model)`,
        `shown "${chosen}", saved "${persisted}"`,
    );
    check((await page.locator('.model-popover').count()) === 0, 'and the picker closes');

    // ── Settings → API keys: open to everyone ───────────────────────────────────────────────────
    await page.getByRole('button', { name: 'Settings', exact: true }).click();
    await page.locator('.settings-modal').waitFor();
    await page.locator('.settings-nav-item', { hasText: 'API keys' }).click();
    await page.waitForTimeout(300);
    const panel = (await page.locator('.settings-panel').innerText()).replace(/\s+/g, ' ');
    check(/Ollama API key/.test(panel), 'Settings → API keys shows the Ollama API key field', panel.slice(0, 160));
    check(/OpenAI-Compatible API Keys/.test(panel), 'and the OpenAI-compatible provider section', panel.slice(0, 160));
    check(!/paid feature|paid plan|Upgrade|Sign in/i.test(panel), 'with no "paid feature" / upgrade / sign-in lock screen', panel.slice(0, 240));
    check(/free to use/i.test(panel), 'and says Ollama Cloud is free to use');
    const ollamaKeyField = page.locator('.settings-panel input').first();
    check(await ollamaKeyField.isEnabled(), 'the first key field is enabled (not a disabled preview)');
    await shot(`free-api-keys-${label.split(':')[0].trim().toLowerCase()}`);

    if (signedInChecks) await signedInChecks(page, shot);
    await context.close();
};

await scenario('A: signed out', { session: null, meStatus: null });

await scenario('B: free ChatOSS account', {
    session: SESSION,
    meStatus: {
        email: 'e2e@example.com',
        plan: 'free',
        tier: { id: 'free', name: 'Free', monthlyUsd: 0, usageCapUsd: null, cloudModelGate: 'none' },
        isPro: false,
        currentPeriodEnd: null,
        cancelAtPeriodEnd: false,
        status: null,
        usageSpendUsd: 0,
        usageCapUsd: null,
        usageRemainingUsd: null,
    },
    signedInChecks: async (page) => {
        await page.locator('.settings-nav-item', { hasText: 'Usage' }).click();
        await page.waitForTimeout(300);
        const usage = (await page.locator('.settings-panel').innerText()).replace(/\s+/g, ' ');
        check(/Plan\s*Free/.test(usage), 'Settings → Usage shows the Free plan', usage.slice(0, 200));
    },
});

await scenario('C: legacy holder of the retired BYOK plan', {
    session: SESSION,
    // What the web app STILL sends a legacy lifetime holder whose 4th device is over the old limit
    // (and a yearly subscriber: a period end date). The desktop must show a plain Free account.
    meStatus: {
        email: 'e2e@example.com',
        plan: 'byok',
        tier: { id: 'byok', name: 'BYOK', monthlyUsd: 3.25, usageCapUsd: null, cloudModelGate: 'none' },
        isPro: true,
        currentPeriodEnd: '2027-06-01T00:00:00.000Z',
        cancelAtPeriodEnd: false,
        status: 'active',
        usageSpendUsd: 0,
        usageCapUsd: null,
        usageRemainingUsd: null,
        byok: { source: 'lifetime', deviceLimit: 3, overLimit: true, deviceCount: 3 },
    },
    signedInChecks: async (page, shot) => {
        const account = (await page.locator('.settings-nav-account').innerText()).replace(/\s+/g, ' ');
        check(/Free plan/.test(account), 'the account block says "Free plan"', account);
        check(!/byok|lifetime|device limit/i.test(account), 'and never mentions BYOK / lifetime / a device limit', account);
        await page.locator('.settings-nav-item', { hasText: 'Usage' }).click();
        await page.waitForTimeout(300);
        const usage = (await page.locator('.settings-panel').innerText()).replace(/\s+/g, ' ');
        check(/Plan\s*Free/.test(usage), 'Settings → Usage shows the Free plan', usage.slice(0, 200));
        check(!/byok|lifetime|device limit|Manage devices|Renews/i.test(usage), 'with no BYOK / lifetime / device-limit / renewal text', usage.slice(0, 300));
        await shot('free-usage-retired-byok');
    },
});

check(errors.length === 0, 'no page errors', errors.join(' | '));
await browser.close();
staticServer.close();

if (failures.length) {
    console.error(`\n${failures.length} check(s) FAILED:\n- ${failures.join('\n- ')}`);
    process.exit(1);
}
console.log(`\nAll ${passed} free Ollama Cloud / API-keys checks passed.`);
