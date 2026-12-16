// scripts/e2e-model-picker-width.mjs — the chat input's model picker fits long model names (v1.36.0).
//
// The owner (2026-12-11): a long name like `deepseek-v4.1-flash:cloud` "bleeds over the right side of the
// selector and so you can scroll left or right in the container. the container width should just grow to fit
// the content. and if it reaches something like 400px or something, then the text should wrap". The cap is
// 440px: the owner's own row, `deepseek-v4.1-flash:cloud · cloud · 1M`, needs 424px on one line.
//
// Checked in the BUILT bundle, in a real browser, at real widths:
//   • a list of short names keeps the 360px popover it always had;
//   • the owner's row fits on ONE line — the whole row, not just the name — the popover grown to fit it;
//   • a name too long for 440px WRAPS inside the row, its details beside its first line, never clipped;
//   • the list never scrolls sideways (scrollWidth = clientWidth), in either case;
//   • typing a filter never changes the width; a list that grows after opening still gets its room.
//
// Harness: the one e2e-pr-review-followup.mjs uses (fake desktop bridge over local HTTP; a fake Ollama via
// page.route whose model list each scenario sets).
//
// Usage:  npm run build && node scripts/e2e-model-picker-width.mjs [--dist=/other/dist] [--shots=/dir] [--dark]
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
    console.error('e2e-model-picker-width: dist/index.html is missing — run `npm run build` first.');
    process.exit(1);
}
const { chromium } = await import('playwright');

const NOW = 1_790_000_000_000;
const PROJECT = '/Users/tester/proj';

// ── the fake desktop backend: db_* over local HTTP (from e2e-composer.mjs) ──────────────────────────
const startBackend = async (dataset) => {
    const domains = new Map();
    // Rows whose full read FAILS (db_get answers null, as loadFullItem does on an IPC/db error)
    // while db_list still lists them with their message count.
    const failGets = new Set();
    for (const [domain, items] of Object.entries(dataset)) {
        const byId = new Map();
        for (const item of items) {
            const { messages = [], ...meta } = structuredClone(item);
            byId.set(item.id, { meta, rows: new Map(messages.map((message, seq) => [seq, { role: message.role, content: JSON.stringify(message) }])) });
        }
        domains.set(domain, byId);
    }
    const seqsOf = (rows) => [...rows.keys()].sort((a, b) => a - b);
    const messagesOf = (domain, id) => {
        const entry = domains.get(domain)?.get(id);
        return entry ? seqsOf(entry.rows).map((seq) => JSON.parse(entry.rows.get(seq).content)) : [];
    };
    const server = http.createServer((req, res) => {
        res.setHeader('Access-Control-Allow-Origin', '*');
        res.setHeader('Access-Control-Allow-Headers', '*');
        if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return; }
        let body = '';
        req.on('data', (c) => (body += c));
        req.on('end', () => {
            const cmd = req.url.replace('/invoke/', '');
            const args = body ? JSON.parse(body) : {};
            if (args.domain && !domains.has(args.domain) && /^db_(upsert|upsert_messages|patch_meta)$/.test(cmd)) domains.set(args.domain, new Map());
            const dom = domains.get(args.domain);
            let result = null;
            switch (cmd) {
                case 'db_get_flag': result = args.key === 'content_migrated' ? '2026-01-01' : null; break;
                case 'db_list':
                    result = dom ? [...dom.values()].sort((a, b) => (b.meta.updatedAt ?? 0) - (a.meta.updatedAt ?? 0)).map((entry) => JSON.stringify({ ...entry.meta, messageCount: entry.rows.size })) : [];
                    break;
                case 'db_get_all': result = dom ? [...dom.values()].map((entry) => JSON.stringify(entry.meta)) : []; break;
                case 'db_get': {
                    if (failGets.has(args.id)) break;
                    const entry = dom?.get(args.id);
                    if (entry) result = JSON.stringify({ ...entry.meta, messages: messagesOf(args.domain, args.id) });
                    break;
                }
                case 'db_get_tail': {
                    const entry = dom?.get(args.id);
                    if (!entry || entry.rows.size === 0) break;
                    const all = seqsOf(entry.rows).map((seq) => ({ seq, message: JSON.parse(entry.rows.get(seq).content) }));
                    let start = Math.max(0, all.length - args.maxMessages);
                    while (start > 0 && all[start].message.role !== 'user') start -= 1;
                    result = JSON.stringify({ total: entry.rows.size, startSeq: all[start]?.seq ?? 0, messages: all.slice(start).map((row) => row.message) });
                    break;
                }
                case 'db_upsert': {
                    const { messages, ...meta } = JSON.parse(args.data);
                    const entry = dom.get(args.id) ?? { meta: {}, rows: new Map() };
                    entry.meta = meta;
                    dom.set(args.id, entry);
                    if (Array.isArray(messages)) {
                        messages.forEach((message, seq) => entry.rows.set(seq, { role: message.role, content: JSON.stringify(message) }));
                        for (const seq of [...entry.rows.keys()]) if (seq >= messages.length) entry.rows.delete(seq);
                    }
                    break;
                }
                case 'db_upsert_messages': {
                    const entry = dom?.get(args.id);
                    if (entry) {
                        const { messages: ignored, ...meta } = JSON.parse(args.item);
                        entry.meta = meta;
                        for (const row of args.messages) entry.rows.set(row.seq, { role: row.role, content: row.content });
                        for (const seq of [...entry.rows.keys()]) if (seq >= args.total) entry.rows.delete(seq);
                    }
                    break;
                }
                case 'db_patch_meta': { const entry = dom?.get(args.id); if (entry) { const { messages: ignored, ...patch } = JSON.parse(args.patch); Object.assign(entry.meta, patch); } break; }
                case 'db_delete': dom?.delete(args.id); break;
                default: break;
            }
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify(result));
        });
    });
    await new Promise((done) => server.listen(0, '127.0.0.1', done));
    return {
        url: `http://127.0.0.1:${server.address().port}`,
        stored: (domain, id) => ({ meta: domains.get(domain)?.get(id)?.meta ?? null, messages: messagesOf(domain, id) }),
        all: (domain) => [...(domains.get(domain)?.values() ?? [])].map((entry) => entry.meta),
        // Delete a row behind the app's back (what v1.34.1's end_conversation reset did to a lane).
        remove: (domain, id) => domains.get(domain)?.delete(id),
        failGets,
        close: () => new Promise((done) => server.close(done)),
    };
};
// `session`: a signed-in cloud session the app reads from cloud-session.json (the paid-user scenario).
const bridgeSource = (serverUrl, session = null) => `(() => {
  const SERVER = ${JSON.stringify(serverUrl)};
  const SESSION = ${JSON.stringify(session ? JSON.stringify(session) : null)};
  window.__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener() {} };
  let cb = 0;
  window.__TAURI_INTERNALS__ = {
    metadata: { currentWindow: { label: 'main' }, currentWebview: { windowLabel: 'main', label: 'main' } },
    transformCallback(fn, once) { const id = ++cb; window['_' + id] = (...a) => { if (once) delete window['_' + id]; return fn && fn(...a); }; return id; },
    unregisterCallback(id) { delete window['_' + id]; },
    convertFileSrc(p) { return p; },
    async invoke(cmd, args) {
      if (cmd.startsWith('db_')) {
        const r = await fetch(SERVER + '/invoke/' + cmd, { method: 'POST', body: JSON.stringify(args ?? {}) });
        return await r.json();
      }
      if (cmd === 'plugin:event|listen') return 1;
      if (cmd === 'read_app_data') return args && args.name === 'cloud-session.json' ? SESSION : null;
      return null;
    },
  };
})();`;

// ── a static server for dist/ ───────────────────────────────────────────────────────────────────────
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.png': 'image/png', '.svg': 'image/svg+xml', '.json': 'application/json', '.woff2': 'font/woff2', '.ttf': 'font/ttf', '.map': 'application/json' };
const staticServer = http.createServer((req, res) => {
    let path = decodeURIComponent((req.url ?? '/').split('?')[0]);
    if (path === '/') path = '/index.html';
    const file = join(DIST, path);
    if (!file.startsWith(DIST) || !existsSync(file) || statSync(file).isDirectory()) { res.writeHead(404); res.end(); return; }
    res.writeHead(200, { 'content-type': TYPES[extname(file)] ?? 'application/octet-stream' });
    res.end(readFileSync(file));
});
await new Promise((done) => staticServer.listen(0, '127.0.0.1', done));
const BASE = `http://127.0.0.1:${staticServer.address().port}/`;

// ── the fake Ollama: the model list is whatever the scenario set ─────────────────────────────────
const CAP = 440; // MODEL_POPOVER_MAX_WIDTH in src/components/ModelSelector.tsx
const OWNER_NAME = 'deepseek-v4.1-flash:cloud';
const TOO_LONG = 'qwen3-coder-next-480b-a35b-instruct-thinking-preview-2026-12:cloud';
let modelNames = ['fake-a:latest', 'llama3.2:3b', 'qwen3:8b'];
const installModels = async (context) => {
    const cors = { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*', 'access-control-allow-methods': '*' };
    const json = (route, body) => route.fulfill({ status: 200, contentType: 'application/json', headers: cors, body: JSON.stringify(body) });
    await context.route(/^http:\/\/(localhost|127\.0\.0\.1):11434\//, async (route) => {
        const { pathname } = new URL(route.request().url());
        if (route.request().method() === 'OPTIONS') return route.fulfill({ status: 204, headers: cors });
        if (pathname === '/api/version') return json(route, { version: '0.12.6' });
        if (pathname === '/api/tags') {
            return json(route, {
                models: modelNames.map((name) => ({ name, model: name, size: 1, details: { family: 'x', parameter_size: '7B' }, capabilities: ['completion', 'tools', 'thinking'] })),
            });
        }
        if (pathname === '/api/show') {
            return json(route, { capabilities: ['completion', 'tools', 'thinking'], model_info: { 'general.architecture': 'x', 'x.context_length': 1048576 }, details: { family: 'x' } });
        }
        return json(route, {});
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

const backend = await startBackend({ code_chats: [] });
const browser = await chromium.launch();
const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
await context.addInitScript(bridgeSource(backend.url));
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
await installModels(context);
const page = await context.newPage();
const errors = [];
page.on('pageerror', (e) => errors.push(String(e.message).slice(0, 300)));
const shot = async (name) => {
    if (SHOTS) await page.screenshot({ path: join(SHOTS, `${name}${THEME}.png`) });
};

// The composer's own picker (not one inside a PR Review card).
const trigger = () => page.locator('.code-composer .model-name-btn, .composer .model-name-btn').first();
const openPicker = async () => {
    await trigger().click();
    await page.locator('.model-popover').first().waitFor();
    await page.waitForTimeout(400); // the re-fetch on open lands
};
const closePicker = async () => {
    await page.keyboard.press('Escape');
    await page.waitForTimeout(200);
};
// Geometry of the open picker: its width, whether its list scrolls sideways, and every row's name box.
const measure = () =>
    page.locator('.model-popover').first().evaluate((popover) => {
        const list = popover.querySelector('.model-list');
        const listBox = list.getBoundingClientRect();
        const rows = [...popover.querySelectorAll('.model-row-name')].map((name) => {
            const box = name.getBoundingClientRect();
            const headEl = name.closest('.model-row-head');
            const head = headEl?.getBoundingClientRect() ?? box;
            const lineHeight = parseFloat(getComputedStyle(name).lineHeight) || 16;
            const dims = headEl ? [...headEl.querySelectorAll('.model-row-dim')].map((dim) => dim.getBoundingClientRect()) : [];
            return {
                text: name.textContent ?? '',
                right: Math.round(box.right),
                headRight: Math.round(head.right),
                lines: Math.round(box.height / lineHeight),
                // The WHOLE row line — name, dots and "cloud · 1M" — not just the name element.
                headLines: Math.round(head.height / lineHeight),
                // Every detail sits on the name's FIRST line, to its right.
                dimsBeside: dims.every((dim) => Math.abs(dim.top - box.top) <= lineHeight * 0.6 && dim.left >= box.left),
                dimsRight: Math.round(Math.max(box.right, ...dims.map((dim) => dim.right))),
                clipped: name.scrollWidth > name.clientWidth + 1,
            };
        });
        return {
            width: Math.round(popover.getBoundingClientRect().width),
            listRight: Math.round(listBox.right),
            scrollsSideways: list.scrollWidth > list.clientWidth + 1,
            scrollWidth: list.scrollWidth,
            clientWidth: list.clientWidth,
            overflowX: getComputedStyle(list).overflowX,
            rows,
        };
    });
const rowOf = (m, text) => m.rows.find((row) => row.text === text);
// Inside the list AND inside the row's own text column: on v1.35 the owner's "1M" ran 63px past its column,
// over the row's cloud icon, a few px short of the list edge — which a list-edge check alone never sees.
const inside = (m) =>
    m.rows.every((row) => row.right <= m.listRight && row.headRight <= m.listRight && row.dimsRight <= m.listRight && row.dimsRight <= row.headRight + 1);

try {
    await page.goto(BASE);
    await page.waitForTimeout(2500);
    await trigger().waitFor({ timeout: 15_000 });

    console.log('short names: the picker keeps its 360px');
    await openPicker();
    let m = await measure();
    check(m.width === 360, 'a list of short names opens at 360px, as before', `width ${m.width}`);
    check(!m.scrollsSideways, 'and nothing scrolls sideways', `${m.scrollWidth} > ${m.clientWidth}`);
    check(m.rows.every((row) => row.headLines === 1), 'every row on one line', JSON.stringify(m.rows));
    await shot('picker-short');
    await closePicker();

    console.log("the owner's name: the picker grows to fit it");
    modelNames = ['fake-a:latest', OWNER_NAME, 'llama3.2:3b'];
    await openPicker();
    m = await measure();
    const owner = rowOf(m, OWNER_NAME);
    check(Boolean(owner), `the ${OWNER_NAME} row is listed (it arrived in the re-fetch on open)`, JSON.stringify(m.rows.map((row) => row.text)));
    check(m.width > 360 && m.width < CAP, `the picker grew past 360px to FIT it (under the ${CAP}px cap)`, `width ${m.width}`);
    check(owner && owner.headLines === 1 && !owner.clipped, 'its whole row is on ONE line', JSON.stringify(owner));
    check(inside(m), 'every name and its "· cloud · 1M" details end inside the list', JSON.stringify(m.rows));
    check(!m.scrollsSideways, 'the list does not scroll sideways', `${m.scrollWidth} > ${m.clientWidth}`);
    await shot('picker-owner-name');

    console.log('typing a filter never changes the width');
    const before = m.width;
    await page.locator('.model-search input').first().fill('llama');
    await page.waitForTimeout(250);
    m = await measure();
    check(m.rows.length >= 1 && m.rows.every((row) => !row.text.includes('deepseek')), 'the filter narrowed the list', JSON.stringify(m.rows.map((row) => row.text)));
    check(m.width === before, 'and the picker kept its width', `${before} → ${m.width}`);
    await page.locator('.model-search input').first().fill('');
    await closePicker();

    console.log(`a name too long for ${CAP}px wraps — fully visible, no sideways scroll`);
    modelNames = ['fake-a:latest', OWNER_NAME, TOO_LONG];
    await openPicker();
    m = await measure();
    const long = rowOf(m, TOO_LONG);
    check(Boolean(long), 'the very long name is listed', JSON.stringify(m.rows.map((row) => row.text)));
    check(m.width === CAP, `the picker stops growing at ${CAP}px`, `width ${m.width}`);
    check(long && long.lines >= 2 && !long.clipped, 'the long name WRAPS onto more lines, nothing clipped', JSON.stringify(long));
    check(long && long.dimsBeside, 'its details stay beside its first line (no stray "· 1M" line)', JSON.stringify(long));
    check(rowOf(m, OWNER_NAME)?.headLines === 1, "and the owner's row beside it is still one line", JSON.stringify(rowOf(m, OWNER_NAME)));
    check(inside(m), 'every row ends inside the list', JSON.stringify(m.rows));
    check(!m.scrollsSideways, 'the list does not scroll sideways', `${m.scrollWidth} > ${m.clientWidth}`);
    check(m.overflowX === 'hidden', 'and it cannot: the list hides sideways overflow', m.overflowX);
    await page.locator('.model-popover .model-row-name', { hasText: TOO_LONG }).first().scrollIntoViewIfNeeded();
    await shot('picker-wrapped-name');
    await closePicker();

    console.log('a narrow window: the picker never runs off the screen');
    await page.setViewportSize({ width: 420, height: 800 });
    await page.waitForTimeout(300);
    if (await trigger().isVisible()) {
        await openPicker();
        const box = await page.locator('.model-popover').first().evaluate((el) => {
            const r = el.getBoundingClientRect();
            return { left: Math.round(r.left), right: Math.round(r.right), vw: window.innerWidth };
        });
        m = await measure();
        check(box.left >= 0 && box.right <= box.vw, 'the picker stays on screen', JSON.stringify(box));
        check(!m.scrollsSideways && inside(m), 'and still wraps instead of scrolling', `${m.scrollWidth} > ${m.clientWidth}`);
        await shot('picker-narrow');
        await closePicker();
    } else {
        check(false, 'the composer picker is visible in a 420px window');
    }

    check(errors.length === 0, 'no page errors', errors.join(' | '));

    // ── the owner's own case: a paid user, so the :cloud row is in the MAIN list as "name · cloud · 1M" ──
    console.log("a paid user's main list: the owner's row, exactly as they saw it");
    const paid = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    // Nothing leaves this machine: chatoss.ai answers from here, every other non-local request is aborted
    // (the session below is a dummy and must never reach a real server).
    await paid.route(/^https?:\/\/(?!127\.0\.0\.1|localhost)/, async (route) => {
        const url = new URL(route.request().url());
        if (url.hostname === 'chatoss.ai' && url.pathname === '/api/me/status') {
            return route.fulfill({
                status: 200,
                contentType: 'application/json',
                body: JSON.stringify({
                    email: null,
                    plan: 'plus',
                    tier: { id: 'plus', name: 'Plus', monthlyUsd: 20, usageCapUsd: 20, cloudModelGate: 'all' },
                    isPro: true,
                    currentPeriodEnd: null,
                    cancelAtPeriodEnd: false,
                    status: 'active',
                    usageSpendUsd: 1,
                    usageCapUsd: 20,
                    usageRemainingUsd: 19,
                }),
            });
        }
        if (url.hostname === 'chatoss.ai') return route.fulfill({ status: 404, contentType: 'application/json', body: '{}' });
        return route.abort();
    });
    await paid.addInitScript(bridgeSource(backend.url, { userId: 'e2e-user', email: null, accessToken: 'e2e-dummy', refreshToken: 'e2e-dummy', expiresAt: Date.now() + 86_400_000 }));
    await paid.addInitScript(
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
    modelNames = ['fake-a:latest', OWNER_NAME, 'llama3.2:3b'];
    await installModels(paid);
    const paidPage = await paid.newPage();
    paidPage.on('pageerror', (e) => errors.push(String(e.message).slice(0, 300)));
    await paidPage.goto(BASE);
    await paidPage.waitForTimeout(2500);
    const paidTrigger = paidPage.locator('.composer .model-name-btn').first();
    await paidTrigger.waitFor({ timeout: 15_000 });
    await paidTrigger.click();
    await paidPage.locator('.model-popover').first().waitFor();
    await paidPage.waitForTimeout(400);
    const ownRow = await paidPage.locator('.model-popover .model-row-name', { hasText: OWNER_NAME }).first().evaluate((name) => {
        const head = name.closest('.model-row-head');
        const row = name.closest('.model-row');
        const list = name.closest('.model-list').getBoundingClientRect();
        const lineHeight = parseFloat(getComputedStyle(name).lineHeight) || 16;
        return {
            locked: Boolean(name.closest('.model-locked-group')),
            headText: (head?.textContent ?? '').replace(/\s+/g, ' ').trim(),
            headRight: Math.round(head.getBoundingClientRect().right),
            rowRight: Math.round(row.getBoundingClientRect().right),
            listRight: Math.round(list.right),
            lines: Math.round(name.getBoundingClientRect().height / lineHeight),
            headLines: Math.round(head.getBoundingClientRect().height / lineHeight),
            // Where the TEXT ends — an overflowing name spills past its own box without moving the row's edge.
            textRight: Math.round(Math.max(name.getBoundingClientRect().left + name.scrollWidth, ...[...head.querySelectorAll('.model-row-dim')].map((dim) => dim.getBoundingClientRect().right))),
            popoverWidth: Math.round(name.closest('.model-popover').getBoundingClientRect().width),
            scrollsSideways: name.closest('.model-list').scrollWidth > name.closest('.model-list').clientWidth + 1,
        };
    });
    check(!ownRow.locked, 'signed in on a paid plan, the cloud row is in the main list (not the locked group)', JSON.stringify(ownRow));
    check(/cloud/.test(ownRow.headText) && /1M/.test(ownRow.headText), `its line reads "${OWNER_NAME} · cloud · 1M"`, ownRow.headText);
    check(ownRow.headLines === 1 && ownRow.lines === 1, 'the whole row on ONE line', JSON.stringify(ownRow));
    check(ownRow.textRight <= ownRow.headRight + 1 && ownRow.headRight <= ownRow.listRight && ownRow.rowRight <= ownRow.listRight, 'every character inside its own column — none under the row\'s cloud icon', JSON.stringify(ownRow));
    check(ownRow.popoverWidth > 360 && ownRow.popoverWidth < CAP, `the picker grew to FIT it (under the ${CAP}px cap)`, `width ${ownRow.popoverWidth}`);
    check(!ownRow.scrollsSideways, 'and nothing scrolls sideways', JSON.stringify(ownRow));
    if (SHOTS) await paidPage.screenshot({ path: join(SHOTS, `picker-paid-owner-row${THEME}.png`) });
    // Control: the line count can FAIL — squeeze the same picker to 380px and the same measurement sees the wrap.
    // (v1.36.0's first version of this e2e counted only the NAME's lines and passed while "· 1M" sat on a line of
    // its own.)
    const squeezed = await paidPage.locator('.model-popover .model-row-name', { hasText: OWNER_NAME }).first().evaluate((name) => {
        const popover = name.closest('.model-popover');
        const was = [popover.style.width, popover.style.maxWidth];
        popover.style.width = '380px';
        popover.style.maxWidth = '380px';
        const lineHeight = parseFloat(getComputedStyle(name).lineHeight) || 16;
        const lines = Math.round(name.closest('.model-row-head').getBoundingClientRect().height / lineHeight);
        const sideways = name.closest('.model-list').scrollWidth > name.closest('.model-list').clientWidth + 1;
        [popover.style.width, popover.style.maxWidth] = was;
        return { lines, sideways };
    });
    check(squeezed.lines >= 2 && !squeezed.sideways, 'control: squeezed to 380px, the same check sees the row wrap — and still no sideways scroll', JSON.stringify(squeezed));
    await paid.close();
} catch (error) {
    failures.push(`crashed: ${error?.stack ?? error}`);
    console.log(`  ✗ crashed: ${error?.stack ?? error}`);
} finally {
    await browser.close();
    staticServer.close();
    backend.close?.();
}

console.log(`\ne2e-model-picker-width${THEME}: ${passed} passed, ${failures.length} failed`);
if (failures.length) {
    for (const failure of failures) console.log(`  - ${failure}`);
    process.exit(1);
}
process.exit(0);
