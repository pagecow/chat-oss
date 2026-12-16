// scripts/e2e-pr-review-followup.mjs — v1.36.0's PR Review additions, end to end in the real app.
//
// Four owner requests (2026-12-11), each checked against the BUILT bundle with the real engine, the real
// saver and a real reload — the parts no unit test can see (what the user clicks, what reaches the model,
// what is on disk afterwards):
//   1. Settings → PR Review: how many reviewers a new review starts with (1–3) and each one's model and
//      effort. The setup in the chat opens with them.
//   2. Each reviewer has its OWN reasoning effort: chosen on its card, sent to its model (`think`), shown
//      on its column, saved on its lane.
//   3. A follow-up review asked for in the chat below: the agent calls offer_follow_up_review, a box with
//      the SAME reviewers and efforts appears, NOTHING runs until the user starts it; it then becomes
//      Round 2, inline; an older box closes once a newer round ran; the agent reads every round; all of
//      it survives a reload with no re-run.
//   4. Every reviewer column stays at its newest output unless the user scrolls up; the ↓ button
//      brings them back and turns following on again; coming back to the chat opens each at its end.
//   5. (independent review, 2026-12-11) A started round whose offering message is gone — an edit-and-resend
//      cut the history above it — still shows its columns, after the last message, and nothing re-runs.
//
// Harness: the one e2e-pr-review-persistence.mjs uses (fake desktop bridge over local HTTP, the db_*
// store in memory; a fake Ollama via page.route with three models — two that think, one that doesn't).
//
// Usage:  npm run build && node scripts/e2e-pr-review-followup.mjs [--dist=/other/dist] [--shots=/dir] [--dark]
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
    console.error('e2e-pr-review-followup: dist/index.html is missing — run `npm run build` first.');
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
        // Keep a chat's first `keep` messages and drop the rest — what an edit-and-resend (or a regenerate)
        // leaves on disk before its new reply. Returns how many were dropped.
        truncate: (domain, id, keep) => {
            const entry = domains.get(domain)?.get(id);
            if (!entry) return 0;
            const cut = seqsOf(entry.rows).slice(keep);
            for (const seq of cut) entry.rows.delete(seq);
            return cut.length;
        },
        failGets,
        close: () => new Promise((done) => server.close(done)),
    };
};
const bridgeSource = (serverUrl) => `(() => {
  const SERVER = ${JSON.stringify(serverUrl)};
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

// ── the fake Ollama ─────────────────────────────────────────────────────────────────────────────────
// fake-a and fake-b think (the full low…max ladder), fake-c does not. Lanes answer with a long finding
// tagged by model AND round (R1/R2/R3, read off the focus each round's instructions carry), so every
// column overflows and every check can tell whose output it is looking at. The parent (the chat below
// the review — the only request that carries offer_follow_up_review) answers ASK-FOLLOWUP-n by calling
// that tool, then acknowledges; anything else gets PARENT-ANSWER.
const MODELS = {
    'fake-a:latest': { delay: 250, thinking: true },
    'fake-b:latest': { delay: 700, thinking: true },
    'fake-c:latest': { delay: 1100, thinking: false },
};
const FOCUS = { 1: 'FOCUS-ONE: look hard at the tests.', 2: 'FOCUS-C: an offer nobody starts.', 3: 'FOCUS-D: check the error paths.' };
// fake-a's round-1 SECOND turn waits this long — the window the "scrolled up, new output arrives" checks run in.
const SECOND_TURN_DELAY = 4500;
const lines = (tag, count) =>
    Array.from({ length: count }, (_, at) => `- ${tag} line ${at + 1}: a sentence long enough to wrap inside a narrow reviewer column.`).join('\n');
const finding = (model, round) => {
    const tag = `FINDING-FROM-${model.split(':')[0].toUpperCase()}-${round}`;
    return `## o/r#1\n**Verdict: comment**\n\n### Non-blocking\n${lines(tag, 24)}\n- \`src/app.ts:${model.charCodeAt(5)}\` ${tag} — a concrete issue.\n\nEND-OF-${tag}`;
};

const posted = [];
const installModels = async (context) => {
    const cors = { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*', 'access-control-allow-methods': '*' };
    const json = (route, body) => route.fulfill({ status: 200, contentType: 'application/json', headers: cors, body: JSON.stringify(body) });
    const capsOf = (name) => ['completion', 'tools', ...(MODELS[name]?.thinking ? ['thinking'] : [])];
    await context.route(/^http:\/\/(localhost|127\.0\.0\.1):11434\//, async (route) => {
        const { pathname } = new URL(route.request().url());
        if (route.request().method() === 'OPTIONS') return route.fulfill({ status: 204, headers: cors });
        if (pathname === '/api/version') return json(route, { version: '0.12.6' });
        if (pathname === '/api/tags') {
            return json(route, { models: Object.keys(MODELS).map((name) => ({ name, model: name, size: 1, details: { family: 'x', parameter_size: '7B' }, capabilities: capsOf(name) })) });
        }
        if (pathname === '/api/show') {
            const body = JSON.parse(route.request().postData() ?? '{}');
            const name = body.model ?? body.name;
            return json(route, { capabilities: capsOf(name), model_info: { 'general.architecture': 'x', 'x.context_length': 131072 }, details: { family: 'x' } });
        }
        if (pathname === '/api/chat') {
            const request = JSON.parse(route.request().postData() ?? '{}');
            const messages = request.messages ?? [];
            const text = (message) => (typeof message?.content === 'string' ? message.content : JSON.stringify(message?.content ?? ''));
            const all = messages.map(text).join('\n');
            const model = request.model in MODELS ? request.model : 'fake-a:latest';
            const tools = (request.tools ?? []).map((tool) => tool.function?.name);
            let lastUser = -1;
            messages.forEach((message, at) => {
                if (message.role === 'user') lastUser = at;
            });
            const toolSinceUser = messages.slice(lastUser + 1).some((message) => message.role === 'tool');
            const kind = tools.includes('offer_follow_up_review') ? 'parent' : tools.length > 0 ? 'lane' : 'other';
            const round = all.includes('FOCUS-D') ? 'R3' : all.includes('FOCUS-ONE') ? 'R2' : 'R1';
            posted.push({ model, kind, round: kind === 'lane' ? round : null, think: request.think, all, at: Date.now() });
            let content = '';
            let toolCalls;
            let delay = MODELS[model].delay;
            if (kind === 'parent') {
                delay = 150;
                const ask = /ASK-FOLLOWUP-(\d)/.exec(text(messages[lastUser]));
                if (ask && !toolSinceUser) toolCalls = [{ function: { name: 'offer_follow_up_review', arguments: { focus: FOCUS[Number(ask[1])] } } }];
                else content = ask ? `OFFER-ACK-${ask[1]}: the box is below; start it when you are ready.` : 'PARENT-ANSWER';
            } else if (kind === 'lane' && model === 'fake-a:latest' && round === 'R1' && !messages.some((message) => message.role === 'tool')) {
                // Round 1, fake-a: a long first turn, then a plan update (an in-engine tool), so a SECOND turn
                // arrives SECOND_TURN_DELAY later — new output while the user may be reading above.
                content = `Reading the change first.\n\n${lines('LONG-FIRST-TURN', 40)}\n\nEND-OF-FIRST-TURN`;
                toolCalls = [{ function: { name: 'update_plan', arguments: { steps: [{ step: 'Read the diff', status: 'completed' }, { step: 'Write the findings', status: 'in_progress' }] } } }];
            } else if (kind === 'lane') {
                if (model === 'fake-a:latest' && round === 'R1') delay = SECOND_TURN_DELAY;
                content = finding(model, round);
            } else {
                content = 'A title';
            }
            await new Promise((done) => setTimeout(done, delay));
            const message = { role: 'assistant', content, ...(toolCalls ? { tool_calls: toolCalls } : {}) };
            const done = { model, message: { role: 'assistant', content: '' }, done: true, done_reason: 'stop', eval_count: 20, prompt_eval_count: 100 };
            const ndjson = JSON.stringify({ model, message, done: false }) + '\n' + JSON.stringify(done) + '\n';
            return route.fulfill({ status: 200, contentType: 'application/x-ndjson', headers: cors, body: ndjson }).catch(() => {});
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

const otherChat = {
    id: 'conv-other',
    title: 'Other chat',
    createdAt: NOW - 120_000,
    updatedAt: NOW - 60_000,
    model: 'fake-a:latest',
    projectRoot: PROJECT,
    messages: [
        { id: 'u0', role: 'user', content: 'An unrelated question', timestamp: NOW - 100_000 },
        { id: 'a0', role: 'assistant', content: 'An unrelated answer.', model: 'fake-a:latest', timestamp: NOW - 99_000 },
    ],
};

const backend = await startBackend({ code_chats: [otherChat] });
const browser = await chromium.launch();
const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
await context.addInitScript(bridgeSource(backend.url));
await context.addInitScript(
    ({ project, dark }) => {
        try {
            // Only on the FIRST load: a reload must keep what the run saved (the Settings defaults).
            if (sessionStorage.getItem('e2e-seeded')) return;
            sessionStorage.setItem('e2e-seeded', '1');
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

const openChatByTitle = async (title) => {
    await page.locator('.conversation-title', { hasText: title }).first().click();
    await page.waitForTimeout(400);
};
const round = (n) => page.locator(`section[aria-label="${n === 1 ? 'Parallel review of o/r#1' : `Round ${n} of the review of o/r#1`}"]`);
const columnsOf = (section) =>
    section.locator('.code-prreview-agent').evaluateAll((cols) =>
        cols.map((column) => ({
            label: column.getAttribute('aria-label') ?? '',
            status: column.querySelector('.code-prreview-agent-status')?.textContent?.trim() ?? '',
            effort: column.querySelector('.code-prreview-agent-effort')?.textContent?.trim() ?? '',
            text: column.querySelector('.code-prreview-agent-thread')?.textContent ?? '',
        })),
    );
const ownFindings = (cols, tag) =>
    cols.length === 3 &&
    cols.every((column) => {
        const letter = /fake-(\w)/i.exec(column.label)?.[1]?.toUpperCase();
        return Boolean(letter) && column.text.includes(`END-OF-FINDING-FROM-FAKE-${letter}-${tag}`);
    });
const waitRound = async (n, tag, timeout = 25_000) => {
    const start = Date.now();
    let last = [];
    while (Date.now() - start < timeout) {
        last = await columnsOf(round(n));
        if (ownFindings(last, tag) && last.every((column) => /Finished/.test(column.status))) return last;
        await page.waitForTimeout(150);
    }
    console.log(`  (round ${n}) never all finished:`, JSON.stringify(last.map((c) => ({ l: c.label, s: c.status, t: c.text.slice(-60) }))));
    return last;
};
// Where each column's scroller sits: `gap` = px between what is visible and the end.
const scrollState = (section) =>
    section.locator('.code-prreview-agent-thread').evaluateAll((els) =>
        els.map((el) => ({
            top: Math.round(el.scrollTop),
            gap: Math.round(el.scrollHeight - el.scrollTop - el.clientHeight),
            overflows: el.scrollHeight > el.clientHeight + 40,
        })),
    );
const cardsOf = (scope) =>
    scope.locator('.code-prreview-model-row').evaluateAll((cards) =>
        cards.map((card) => {
            const r = card.getBoundingClientRect();
            return {
                text: card.textContent ?? '',
                effort: (card.querySelector('.effort-btn-name') ?? card.querySelector('.code-prreview-effort-none'))?.textContent?.trim() ?? '',
                x: Math.round(r.x),
                y: Math.round(r.y),
                w: Math.round(r.width),
            };
        }),
    );
const laneRequests = () => posted.filter((request) => request.kind === 'lane');
/** The automatic final-review turns: hidden parent turns carrying the final-review instruction. */
const synthesisRequests = () => posted.filter((request) => request.all.includes('Produce the final review'));
const waitSynthesisCount = async (count, timeout = 15_000) => {
    const start = Date.now();
    while (Date.now() - start < timeout) {
        if (synthesisRequests().length >= count) return synthesisRequests()[count - 1];
        await page.waitForTimeout(150);
    }
    return synthesisRequests()[count - 1];
};

try {
    await page.goto(BASE);
    await page.waitForTimeout(2500);

    // ── 1. Settings → PR Review ────────────────────────────────────────────────────────────────────
    await page.getByRole('button', { name: 'Settings', exact: true }).first().click();
    const settings = page.getByRole('dialog', { name: 'Settings' });
    await settings.waitFor();
    await settings.getByRole('button', { name: 'Agents', exact: true }).click();
    check((await settings.locator('.rules-details').count()) === 0, 'the PR Review rules are no longer on the Agents tab');
    await settings.getByRole('button', { name: 'PR Review', exact: true }).click();
    await settings.getByRole('heading', { name: 'PR Review', exact: true }).waitFor();
    check((await settings.locator('.rules-details').count()) === 1, 'they live on the new PR Review tab');
    check((await settings.locator('.settings-prreview-card').count()) === 1, 'with nothing set, the tab shows one reviewer — what a new review starts with');
    await settings.getByRole('radio', { name: '2 reviewers' }).click();
    check((await settings.locator('.settings-prreview-card').count()) === 2, 'choosing "2 reviewers" shows two cards');
    await settings.getByLabel('Reviewer 1 model').selectOption('fake-b:latest');
    await settings.getByLabel('Reviewer 1 effort').selectOption('high');
    await settings.getByLabel('Reviewer 2 model').selectOption('fake-a:latest');
    await settings.getByLabel('Reviewer 2 effort').selectOption('low');
    // v1.39.0: the final reviewer's own default model and effort, on the same tab.
    await settings.getByLabel('Final review model').selectOption('fake-b:latest');
    await settings.getByLabel('Final review effort').selectOption('high');
    const settingsCards = await settings.locator('.settings-prreview-card').evaluateAll((cards) =>
        cards.map((card) => ({ x: Math.round(card.getBoundingClientRect().x), y: Math.round(card.getBoundingClientRect().y) })),
    );
    check(settingsCards[1].x > settingsCards[0].x && settingsCards[1].y === settingsCards[0].y, 'the reviewer cards sit side by side', JSON.stringify(settingsCards));
    const settingsFinal = await settings.locator('.settings-prreview-final').evaluateAll((els) =>
        els.map((el) => ({ x: Math.round(el.getBoundingClientRect().x), y: Math.round(el.getBoundingClientRect().y), w: Math.round(el.getBoundingClientRect().width) })),
    );
    check(settingsFinal.length === 1 && settingsFinal[0].y > settingsCards[0].y, 'the final reviewer’s model and effort sit beneath the reviewer cards', JSON.stringify(settingsFinal));
    await shot('fu-0-settings');
    await settings.getByRole('button', { name: 'Save', exact: true }).click();
    await page.waitForTimeout(300);
    const savedDefaults = await page.evaluate(() => JSON.parse(localStorage.getItem('chatoss.settings.v1') ?? '{}').prReviewDefaultReviewers);
    check(
        JSON.stringify(savedDefaults) === JSON.stringify([{ model: 'fake-b:latest', thinkLevel: 'high' }, { model: 'fake-a:latest', thinkLevel: 'low' }]),
        'Save stores the count, the models and the efforts',
        JSON.stringify(savedDefaults),
    );
    const savedSynthesis = await page.evaluate(() => JSON.parse(localStorage.getItem('chatoss.settings.v1') ?? '{}').prReviewDefaultSynthesis);
    check(
        JSON.stringify(savedSynthesis) === JSON.stringify({ model: 'fake-b:latest', thinkLevel: 'high' }),
        'and stores the final reviewer’s default model and effort',
        JSON.stringify(savedSynthesis),
    );

    // ── 2. A new review starts from them; each card has its own effort ─────────────────────────────
    await page.getByRole('button', { name: 'New chat' }).first().click();
    await page.waitForTimeout(300);
    await page.locator('.mode-pill').first().click();
    await page.getByRole('menuitemradio', { name: /PR Review/ }).click();
    await page.getByRole('heading', { name: 'Review a pull request', exact: true }).waitFor();
    let cards = await cardsOf(page);
    check(cards.length === 2, 'a new review opens with the 2 reviewers from Settings', JSON.stringify(cards));
    check(/fake-b/i.test(cards[0]?.text) && cards[0]?.effort === 'High' && /fake-a/i.test(cards[1]?.text) && cards[1]?.effort === 'Low', 'with their models and efforts (fake-b High, fake-a Low)', JSON.stringify(cards.map((c) => [c.text.slice(0, 40), c.effort])));
    const finalBlock = page.locator('.code-prreview-unified-block');
    check(
        /fake-b/i.test(await finalBlock.locator('.code-prreview-unified-picker').innerText()) && (await finalBlock.locator('.effort-btn-name').innerText()) === 'High',
        'the final review opens with the Settings default model and effort (fake-b High)',
        (await finalBlock.innerText()).replace(/\s+/g, ' ').slice(0, 140),
    );
    // Settings saved while the setup is on screen: an untouched lineup follows it at once; one the user changed
    // is left alone (checked below, after the user adds a reviewer).
    const saveReviewer2Effort = async (effort) => {
        await page.getByRole('button', { name: 'Settings', exact: true }).first().click();
        await settings.waitFor();
        await settings.getByRole('button', { name: 'PR Review', exact: true }).click();
        await settings.getByLabel('Reviewer 2 effort').selectOption(effort);
        await settings.getByRole('button', { name: 'Save', exact: true }).click();
        await settings.waitFor({ state: 'hidden' });
        await page.waitForTimeout(300);
    };
    await saveReviewer2Effort('medium');
    cards = await cardsOf(page);
    check(cards.length === 2 && cards[1]?.effort === 'Medium', 'a setup the user has not touched follows a Settings change at once', JSON.stringify(cards.map((c) => c.effort)));
    await saveReviewer2Effort('low');
    cards = await cardsOf(page);
    check(cards.length === 2 && cards[1]?.effort === 'Low', 'and follows it back', JSON.stringify(cards.map((c) => c.effort)));
    await page.getByRole('button', { name: '+ Add model', exact: true }).click();
    await page.locator('.code-prreview-model-row').nth(2).locator('.model-selector').getByRole('button').first().click();
    await page.getByRole('dialog', { name: 'Model picker' }).locator('.model-row', { hasText: 'fake-c' }).first().click();
    await page.waitForTimeout(200);
    await page.locator('.code-prreview-model-row').nth(0).locator('.effort-btn').click();
    await page.getByRole('menuitemradio', { name: /^Max/ }).click();
    await page.waitForTimeout(150);
    cards = await cardsOf(page);
    check(cards.length === 3 && /fake-c/i.test(cards[2].text) && cards[2].effort === 'Not adjustable', 'a model with no effort setting says so on its card', JSON.stringify(cards.map((c) => c.effort)));
    check(cards[0].effort === 'Max', 'a card\'s effort can be changed (fake-b → Max)');
    check(cards.every((c) => c.y === cards[0].y) && cards[0].x < cards[1].x && cards[1].x < cards[2].x && cards.every((c) => c.w >= 150), 'the three reviewers sit side by side, in column order', JSON.stringify(cards.map((c) => [c.x, c.y, c.w])));
    check((await page.getByRole('button', { name: '+ Add model', exact: true }).count()) === 0, 'and three is the cap');
    await saveReviewer2Effort('medium');
    cards = await cardsOf(page);
    check(cards.length === 3 && cards[0].effort === 'Max' && cards[1].effort === 'Low', 'once the user changed the lineup, a Settings change leaves it alone', JSON.stringify(cards.map((c) => c.effort)));
    await saveReviewer2Effort('low');
    // v1.39.0: the final review's own effort selector in the setup card.
    await finalBlock.locator('.effort-btn').click();
    await page.getByRole('menuitemradio', { name: /^Max/ }).click();
    await page.waitForTimeout(150);
    check((await finalBlock.locator('.effort-btn-name').innerText()) === 'Max', 'the final review effort can be changed in the setup (→ Max)');
    await page.getByRole('textbox', { name: 'Pull request URL' }).fill('https://github.com/o/r/pull/1');
    await shot('fu-1-setup');
    await page.getByRole('button', { name: /^Start PR Review/ }).click();
    await round(1).waitFor();

    // ── v1.36.4: the input model stays the user's own — never reviewer 1's model ──────────────────
    // The chat's input model was fake-a (chatoss.model.v1); the reviewers are fake-b, fake-a,
    // fake-c. Starting the review used to stamp reviewer 1's model (fake-b) onto the parent and
    // visibly switch the composer's model to it.
    await page.waitForTimeout(400);
    const modelParent = backend.all('code_chats').find((meta) => meta.prReviewBatch?.label === 'o/r#1' && !meta.prReviewParentId);
    check(
        modelParent && modelParent.model !== 'fake-b:latest',
        'starting a PR Review does not switch the chat’s input model to reviewer 1’s model',
        JSON.stringify(modelParent?.model),
    );
    const composerModelText = await page.locator('.code-chat-composer .model-selector').innerText();
    check(
        /fake-a/i.test(composerModelText) && !/fake-b/i.test(composerModelText),
        'the composer still shows the input model the user had (fake-a), not reviewer 1 (fake-b)',
        composerModelText.replace(/\s+/g, ' ').slice(0, 120),
    );

    // ── 4a. The column follows its output; scrolling up stops that; ↓ resumes it ──────────────────
    const columnA = round(1).locator('.code-prreview-agent').nth(1);
    const threadA = columnA.locator('.code-prreview-agent-thread');
    await columnA.locator('.code-prreview-agent-thread', { hasText: 'END-OF-FIRST-TURN' }).waitFor({ timeout: 15_000 });
    await page.waitForTimeout(250);
    let a = (await scrollState(round(1)))[1];
    check(a.overflows && a.gap <= 2, 'a reviewer column sits at its newest output, not the top', JSON.stringify(a));
    const box = await threadA.boundingBox();
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.wheel(0, -500);
    await page.waitForTimeout(350);
    a = (await scrollState(round(1)))[1];
    const jumpA = columnA.locator('.scroll-to-bottom-btn');
    const jumpShown = () => jumpA.evaluate((el) => el.classList.contains('is-visible'));
    check(a.gap > 120 && (await jumpShown()), 'scrolling up in a column stops the following and shows the ↓ button', JSON.stringify(a));
    const heldTop = a.top;
    await columnA.locator('.code-prreview-agent-thread', { hasText: 'END-OF-FINDING-FROM-FAKE-A-R1' }).waitFor({ timeout: 15_000 });
    await page.waitForTimeout(300);
    a = (await scrollState(round(1)))[1];
    check(Math.abs(a.top - heldTop) <= 2 && a.gap > 120 && (await jumpShown()), 'new output does not pull a reader who scrolled up back down', JSON.stringify({ heldTop, ...a }));
    await shot('fu-2-scrolled-up');
    await jumpA.click();
    await page.waitForTimeout(300);
    a = (await scrollState(round(1)))[1];
    check(a.gap <= 2 && !(await jumpShown()), 'the ↓ button jumps to the end and hides', JSON.stringify(a));

    const r1 = await waitRound(1, 'R1');
    check(ownFindings(r1, 'R1'), 'round 1: all three reviewers finish with their own findings', JSON.stringify(r1.map((c) => c.status)));
    check(r1[0]?.effort === 'Max' && r1[1]?.effort === 'Low' && r1[2]?.effort === '', 'each column shows the effort it runs at (none for fake-c)', JSON.stringify(r1.map((c) => c.effort)));
    const r1Requests = laneRequests().filter((request) => request.round === 'R1');
    const thinkOf = (requests, model) => [...new Set(requests.filter((request) => request.model === model).map((request) => String(request.think)))];
    check(thinkOf(r1Requests, 'fake-b:latest').join() === 'max' && thinkOf(r1Requests, 'fake-a:latest').join() === 'low', 'each reviewer\'s model is asked at ITS effort (fake-b max, fake-a low)', JSON.stringify({ b: thinkOf(r1Requests, 'fake-b:latest'), a: thinkOf(r1Requests, 'fake-a:latest') }));
    check(!['low', 'medium', 'high', 'max'].includes(thinkOf(r1Requests, 'fake-c:latest')[0]), 'and the model that cannot think is sent no effort', JSON.stringify(thinkOf(r1Requests, 'fake-c:latest')));
    // v1.39.0: the automatic final review runs on the setup's final-review model at its chosen effort.
    const synthesis1 = await waitSynthesisCount(1);
    check(
        synthesis1?.model === 'fake-b:latest' && synthesis1?.think === 'max',
        'the final review runs on the final-review model at the effort chosen in the setup (fake-b max)',
        JSON.stringify({ model: synthesis1?.model, think: synthesis1?.think }),
    );
    await page.waitForTimeout(500);
    const reviewParent = backend.all('code_chats').find((meta) => meta.prReviewBatch?.label === 'o/r#1' && !meta.prReviewParentId);
    check(
        reviewParent?.prReviewBatch?.synthesisModel === 'fake-b:latest' && reviewParent?.prReviewBatch?.synthesisThinkLevel === 'max',
        'the round stores its final-review model and effort',
        JSON.stringify({ model: reviewParent?.prReviewBatch?.synthesisModel, think: reviewParent?.prReviewBatch?.synthesisThinkLevel }),
    );
    await shot('fu-3-round1');

    // ── 4b. Coming back opens every column at its end ──────────────────────────────────────────────
    await openChatByTitle('Other chat');
    await page.waitForTimeout(600);
    await openChatByTitle('Review o/r#1');
    await page.waitForTimeout(1200);
    let scrolls = await scrollState(round(1));
    check(scrolls.length === 3 && scrolls.every((s) => s.overflows && s.gap <= 2), 'back in the chat, every column opens at its newest output', JSON.stringify(scrolls));

    // ── 3. The follow-up offer: the agent offers, nothing runs until the user starts it ────────────
    const composer = page.getByPlaceholder(/ask for a follow-up review/);
    await composer.fill('Please run a follow-up review of this PR. ASK-FOLLOWUP-1');
    await composer.press('Enter');
    const boxes = page.locator('form[aria-label="Follow-up review of o/r#1"]');
    await boxes.first().waitFor({ timeout: 15_000 });
    await page.getByText('OFFER-ACK-1').first().waitFor({ timeout: 15_000 });
    await page.waitForTimeout(400);
    // 🔴 v1.39.1: once the agent's reply has ended the box must be startable — it may not
    // keep saying "Waiting for the reply to finish…" (the final review runs ON the parent
    // conversation, and the box's parent-first ladder blamed a reply for the whole review).
    check(
        !(await boxes.first().locator('.code-prreview-setup-note').innerText()).includes('Waiting for the reply'),
        'once the agent’s reply has finished the box no longer says it is waiting for the reply',
    );
    check(await boxes.first().getByRole('button', { name: 'Start follow-up review' }).isEnabled(), 'and its Start button is enabled');
    check(
        (await page.locator('.conversation-title', { hasText: 'Review o/r#1' }).count()) === 1 && (await page.locator('.conversation-title', { hasText: 'Please run a follow-up' }).count()) === 0,
        'asking under the review keeps its name in the sidebar ("Review o/r#1", not the question)',
    );
    const lanesBeforeStart = laneRequests().length;
    await page.waitForTimeout(1500);
    check(laneRequests().length === lanesBeforeStart, 'the offer starts nothing on its own');
    let boxCards = await cardsOf(boxes.first());
    check(boxCards.length === 3, 'the box holds all three reviewers that ran', JSON.stringify(boxCards.map((c) => c.text.slice(0, 30))));
    check(
        /fake-b/i.test(boxCards[0]?.text) && boxCards[0]?.effort === 'Max' && /fake-a/i.test(boxCards[1]?.text) && boxCards[1]?.effort === 'Low' && /fake-c/i.test(boxCards[2]?.text) && boxCards[2]?.effort === 'Not adjustable',
        'each at the effort it ran at (Max, Low, none) — what ran, not the Settings defaults',
        JSON.stringify(boxCards.map((c) => [c.text.slice(0, 20), c.effort])),
    );
    check((await boxes.first().getByLabel('Follow-up review focus').inputValue()) === FOCUS[1], 'the focus the agent proposed is filled in');
    await boxes.first().scrollIntoViewIfNeeded();
    await shot('fu-4-offer');
    await boxes.first().getByRole('button', { name: 'Start follow-up review' }).click();
    await round(2).waitFor({ timeout: 10_000 });
    check((await boxes.count()) === 0, 'starting it turns the box into Round 2, in place');
    const r2 = await waitRound(2, 'R2');
    check(ownFindings(r2, 'R2'), 'round 2: all three reviewers finish with their own findings', JSON.stringify(r2.map((c) => c.status)));
    const r2Requests = laneRequests().filter((request) => request.round === 'R2');
    check(thinkOf(r2Requests, 'fake-b:latest').join() === 'max' && thinkOf(r2Requests, 'fake-a:latest').join() === 'low', 'round 2 runs each reviewer at the same effort', JSON.stringify({ b: thinkOf(r2Requests, 'fake-b:latest'), a: thinkOf(r2Requests, 'fake-a:latest') }));
    check(r2Requests.length >= 3 && r2Requests.every((request) => request.all.includes('follow-up review of the same pull request') && request.all.includes(FOCUS[1])), 'and every round-2 reviewer is told it is a follow-up, with the focus');
    const synthesis2 = await waitSynthesisCount(2);
    check(
        synthesis2?.model === 'fake-b:latest' && synthesis2?.think === 'max',
        'round 2’s final review inherits the final-review model and effort',
        JSON.stringify({ model: synthesis2?.model, think: synthesis2?.think }),
    );
    const r1After = await columnsOf(round(1));
    check(ownFindings(r1After, 'R1'), 'round 1 still shows its own findings above');
    await shot('fu-5-round2');

    // The agent below reads every round.
    await composer.fill('What changed between the rounds?');
    await composer.press('Enter');
    await page.getByText('PARENT-ANSWER').first().waitFor({ timeout: 15_000 });
    const parentAsk = posted.filter((request) => request.kind === 'parent').at(-1);
    check(
        /## Round 1\b/.test(parentAsk?.all ?? '') && /## Round 2 \(latest\)/.test(parentAsk?.all ?? '') && parentAsk.all.includes('FINDING-FROM-FAKE-B-R1') && parentAsk.all.includes('FINDING-FROM-FAKE-B-R2'),
        'the agent below is given both rounds, round 2 marked latest',
    );

    // ── 3b. Two offers; the newer one starts; the older one closes ─────────────────────────────────
    await composer.fill('Another follow-up review, please. ASK-FOLLOWUP-2');
    await composer.press('Enter');
    await page.getByText('OFFER-ACK-2').first().waitFor({ timeout: 15_000 });
    await composer.fill('No — a different follow-up review. ASK-FOLLOWUP-3');
    await composer.press('Enter');
    await page.getByText('OFFER-ACK-3').first().waitFor({ timeout: 15_000 });
    check((await boxes.count()) === 2, 'two offers, two open boxes');
    check((await boxes.nth(0).getByLabel('Follow-up review focus').inputValue()) === FOCUS[2] && (await boxes.nth(1).getByLabel('Follow-up review focus').inputValue()) === FOCUS[3], 'each with its own focus');
    await boxes.nth(1).getByRole('button', { name: 'Start follow-up review' }).click();
    await round(3).waitFor({ timeout: 10_000 });
    await page.locator('.code-prreview-followup-stale').first().waitFor({ timeout: 5_000 });
    check((await boxes.count()) === 0 && (await page.locator('.code-prreview-followup-stale').count()) === 1, 'once the newer one started, the older box is closed (it says why)');
    const r3 = await waitRound(3, 'R3');
    check(ownFindings(r3, 'R3'), 'round 3: all three reviewers finish with their own findings');
    check(laneRequests().every((request) => !request.all.includes('FOCUS-C')), 'the closed box never ran');
    await page.waitForTimeout(800);
    await shot('fu-6-round3');

    // ── 3c. Everything survives a reload, and nothing re-runs ──────────────────────────────────────
    const requestsBeforeReload = posted.length;
    await page.reload();
    await page.waitForTimeout(2500);
    await openChatByTitle('Other chat');
    await openChatByTitle('Review o/r#1');
    await page.waitForTimeout(2000);
    const after = [await columnsOf(round(1)), await columnsOf(round(2)), await columnsOf(round(3))];
    check(ownFindings(after[0], 'R1') && ownFindings(after[1], 'R2') && ownFindings(after[2], 'R3'), 'after a reload, all three rounds are back, each with its own findings', JSON.stringify(after.map((cols) => cols.length)));
    check(after.flat().every((column) => /Finished/.test(column.status)), 'every reviewer is Finished', JSON.stringify(after.map((cols) => cols.map((c) => c.status))));
    check((await page.locator('.code-prreview-followup-stale').count()) === 1 && (await boxes.count()) === 0, 'the closed box is still closed');
    check(posted.length === requestsBeforeReload, 'the reload sent no model request', `${posted.length - requestsBeforeReload} new`);
    scrolls = [...(await scrollState(round(1))), ...(await scrollState(round(2))), ...(await scrollState(round(3)))];
    check(scrolls.length === 9 && scrolls.every((s) => s.gap <= 2), 'and every column opens at its newest output', JSON.stringify(scrolls.map((s) => s.gap)));
    const parentMeta = backend.all('code_chats').find((meta) => meta.prReviewBatch?.label === 'o/r#1' && !meta.prReviewParentId);
    const rounds = [parentMeta?.prReviewBatch, ...(parentMeta?.prReviewFollowUps ?? [])];
    check(rounds.length === 3 && rounds[1]?.focus === FOCUS[1] && rounds[2]?.focus === FOCUS[3] && Boolean(rounds[1]?.offerMessageId) && Boolean(rounds[2]?.offerMessageId), 'the saved review records all three rounds (focus + the box that started each)', JSON.stringify(rounds.map((r) => r && { focus: r.focus, offer: Boolean(r.offerMessageId), n: r.agents?.length })));
    const efforts = rounds.map((r) => (r?.agents ?? []).map((agent) => `${agent.model.split(':')[0]}=${agent.thinkLevel ?? '-'}`).join(' '));
    check(efforts.every((line) => line === 'fake-b=max fake-a=low fake-c=-'), 'and each lane its model and effort', JSON.stringify(efforts));
    const laneEfforts = rounds.flatMap((r) => (r?.agents ?? []).map((agent) => backend.stored('code_chats', agent.conversationId).meta?.thinkLevel ?? '-'));
    check(laneEfforts.join() === 'max,low,-,max,low,-,max,low,-', 'every lane conversation is saved with its effort', laneEfforts.join());

    // ── 5. A round whose offering message is gone still shows ──────────────────────────────────────
    // A regenerate of the reply that offered round 2 drops that reply and everything after it — both
    // offering messages — and keeps the ask (an edit-and-resend drops the ask too: the same rescue). The
    // rounds' lanes live on; their columns must not vanish with the messages.
    await page.goto('about:blank'); // the app saves on unload: nothing may write after the cut
    await page.waitForTimeout(800);
    const parentId = parentMeta.id;
    const history = backend.stored('code_chats', parentId).messages;
    let askAt = history.findIndex((message) => message.id === rounds[1]?.offerMessageId);
    while (askAt > 0 && history[askAt].role !== 'user') askAt -= 1;
    const dropped = askAt >= 0 && history[askAt]?.role === 'user' ? backend.truncate('code_chats', parentId, askAt + 1) : 0;
    const kept = backend.stored('code_chats', parentId).messages;
    check(
        askAt >= 0 && dropped > 0 && kept.length === askAt + 1 && kept[askAt].role === 'user' && !kept.some((message) => message.prReviewOffer),
        'control: the reply that offered round 2 and everything after it are cut from the saved chat; the ask stays',
        JSON.stringify({ askAt, dropped, kept: kept.length, total: history.length }),
    );
    const requestsBeforeCut = posted.length;
    await page.goto(BASE);
    await page.waitForTimeout(2500);
    await openChatByTitle('Review o/r#1');
    await page.waitForTimeout(2000);
    const orphans = [await columnsOf(round(2)), await columnsOf(round(3))];
    check(ownFindings(orphans[0], 'R2') && ownFindings(orphans[1], 'R3'), 'rounds 2 and 3 still show, each with its own findings, though the messages that offered them are gone', JSON.stringify(orphans.map((cols) => cols.length)));
    check(ownFindings(await columnsOf(round(1)), 'R1'), 'round 1 is still at the top');
    const placement = await page.evaluate(() => {
        const sections = ['Round 2 of the review of o/r#1', 'Round 3 of the review of o/r#1'].map((label) => document.querySelector(`section[aria-label="${label}"]`));
        const turns = [...document.querySelectorAll('.code-chat-messages .turn')];
        const after = (a, b) => Boolean(a && b && a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING);
        return {
            found: sections.every(Boolean),
            afterTurns: turns.every((turn) => sections.every((section) => after(turn, section))),
            inOrder: after(sections[0], sections[1]),
            turns: turns.length,
        };
    });
    check(placement.found && placement.turns >= 1 && placement.afterTurns && placement.inOrder, 'they stand after the last message, in round order', JSON.stringify(placement));
    check((await boxes.count()) === 0 && (await page.locator('.code-prreview-followup-stale').count()) === 0, 'no box or closed note is left (they went with their messages)');
    check(posted.length === requestsBeforeCut, 'and nothing re-ran', `${posted.length - requestsBeforeCut} new`);
    await shot('fu-7-orphaned-rounds');
    check(errors.length === 0, 'no page errors', errors.slice(0, 3).join(' | '));
} catch (error) {
    failures.push(`crashed: ${error.message}`);
    console.error(error);
    await shot('fu-crash').catch(() => {});
} finally {
    await browser.close().catch(() => {});
    await backend.close();
    staticServer.close();
}
console.log(`\ne2e-pr-review-followup${THEME}: ${passed} passed, ${failures.length} failed.`);
if (failures.length) {
    for (const failure of failures) console.log(`  FAIL ${failure}`);
    process.exitCode = 1;
}
