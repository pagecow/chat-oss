// scripts/e2e-pr-review-persistence.mjs — parallel PR Review findings must SURVIVE leaving the chat.
//
// Owner report (v1.34.1): "after all 3 parallel agents ran and gave their findings, i left the conversation
// to look at another one and then came back … the 2nd agent findings disappeared and now say 'Starting this
// reviewer…' … and the 3rd agent is still running." Every unit test passed; the bug only shows with the real
// engine, the real saver and a real reload.
//
// The real app mounts in headless Chromium against the BUILT bundle (dist/) with a FAKE desktop bridge: the
// `db_*` commands are answered from an in-memory store over local HTTP (a copy of e2e-composer's), so the
// SQLite saver path runs for real; the models are a fake Ollama (page.route) with three models that answer at
// different speeds. Scenario:
//   1. start a review of one PR with three reviewers; wait until every column shows its findings;
//   2. open another chat, come back — every column still shows its own findings;
//   3. reload the page (what a WebContent restart does) and come back — still there, nothing re-runs.
//
// Usage:  npm run build && node scripts/e2e-pr-review-persistence.mjs [--dist=/other/dist] [--shots=/dir]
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
if (SHOTS) mkdirSync(SHOTS, { recursive: true });
if (!existsSync(join(DIST, 'index.html'))) {
    console.error('e2e-pr-review-persistence: dist/index.html is missing — run `npm run build` first.');
    process.exit(1);
}
const { chromium } = await import('playwright');

const NOW = 1_790_000_000_000;
const PROJECT = '/Users/tester/proj';
const GH_HEAD = 'dac6638e993d895df9a3985496d5255ca043100d';
const GH_BASE = '0ba25b3f4b2c9c4a3a1f6d8f2f0f4f7d8d9d1a77';
// Each reviewer model answers after its own delay, so the three finish at different times.
const SLOW = process.argv.includes('--slow');
const ENDCONV = process.argv.includes('--endconv');
const MODELS = SLOW ? { 'fake-a:latest': 200, 'fake-b:latest': 4000, 'fake-c:latest': 9000 } : { 'fake-a:latest': 200, 'fake-b:latest': 900, 'fake-c:latest': 1600 };
const finding = (model) => `## o/r#1\n**Verdict: comment**\n\n### Non-blocking\n- \`src/app.ts:${model.charCodeAt(5)}\` FINDING-FROM-${model.split(':')[0].toUpperCase()} — a concrete issue.`;

// ── the fake desktop backend: db_* over local HTTP (from e2e-composer.mjs) ──────────────────────────
// The unified parent uses the REAL pr_open handler, so exec_command answers the small
// GitHub CLI surface that loadPr reads. Nothing is mocked inside the engine itself.
const fakeGh = (command) => {
    if (!command.includes('gh ')) return null;
    if (command.includes('gh --version')) return { stdout: 'gh version 2.83.0\n', stderr: '', exit_code: 0, timed_out: false };
    let payload;
    if (command.includes('graphql')) payload = { data: { repository: { pullRequest: { reviewThreads: { nodes: [] } } } } };
    else if (command.includes(`/commits/${GH_HEAD}/check-runs`)) payload = { total_count: 1, check_runs: [{ id: 1, name: 'Tests', status: 'completed', conclusion: 'success', details_url: 'https://github.com/o/r/actions/runs/1', output: { title: null } }] };
    else if (command.includes(`/commits/${GH_HEAD}/status`)) payload = { state: 'success', statuses: [] };
    else if (command.includes('repos/o/r/pulls/1/files')) payload = [{ filename: 'src/app.ts', status: 'modified', additions: 1, deletions: 0, patch: '@@ -1,2 +1,3 @@\n const first = true;\n+const second = true;\n return first;' }];
    else if (command.includes('repos/o/r/pulls/1/commits')) payload = [{ sha: GH_HEAD, commit: { message: 'Add the second flag', author: { name: 'teammate', date: '2026-10-17T10:00:00Z' } }, author: { login: 'teammate' } }];
    else if (command.includes('repos/o/r/pulls/1/reviews') || command.includes('repos/o/r/pulls/1/comments') || command.includes('repos/o/r/issues/1/comments')) payload = [];
    else if (command.includes('repos/o/r/pulls/1')) payload = {
        number: 1,
        title: 'Add the second flag',
        body: 'A small test pull request.',
        state: 'open', draft: false, merged: false, mergeable: true, mergeable_state: 'clean',
        user: { login: 'teammate' },
        head: { sha: GH_HEAD, ref: 'feature/second', repo: { full_name: 'o/r' } },
        base: { sha: GH_BASE, ref: 'main', repo: { full_name: 'o/r' } },
        labels: [], requested_reviewers: [], additions: 1, deletions: 0, changed_files: 1, commits: 1,
        html_url: 'https://github.com/o/r/pull/1', created_at: '2026-10-01T12:00:00Z', updated_at: '2026-10-18T09:30:00Z',
    };
    else if (command.includes("'user'")) payload = { login: 'tester' };
    else return { stdout: '', stderr: `fake gh has no route for: ${command.slice(0, 240)}`, exit_code: 1, timed_out: false };
    return { stdout: JSON.stringify(payload), stderr: '', exit_code: 0, timed_out: false };
};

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
                case 'exec_command': result = fakeGh(args.req?.command ?? args.command ?? ''); break;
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
      if (cmd.startsWith('db_') || cmd === 'exec_command') {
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

// ── the fake Ollama: three models, each answering after its own delay ──────────────────────────────
const posted = [];
const installModels = async (context) => {
    const cors = { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*', 'access-control-allow-methods': '*' };
    const json = (route, body) => route.fulfill({ status: 200, contentType: 'application/json', headers: cors, body: JSON.stringify(body) });
    const caps = ['completion', 'tools', 'thinking'];
    await context.route(/^http:\/\/(localhost|127\.0\.0\.1):11434\//, async (route) => {
        const { pathname } = new URL(route.request().url());
        if (route.request().method() === 'OPTIONS') return route.fulfill({ status: 204, headers: cors });
        if (pathname === '/api/version') return json(route, { version: '0.12.6' });
        if (pathname === '/api/tags') {
            return json(route, { models: Object.keys(MODELS).map((name) => ({ name, model: name, size: 1, details: { family: 'x', parameter_size: '7B' }, capabilities: caps })) });
        }
        if (pathname === '/api/show') return json(route, { capabilities: caps, model_info: { 'general.architecture': 'x', 'x.context_length': 131072 }, details: { family: 'x' } });
        if (pathname === '/api/chat') {
            const request = JSON.parse(route.request().postData() ?? '{}');
            const messages = request.messages ?? [];
            const latestUserIndex = messages.findLastIndex((message) => message.role === 'user');
            const currentTurn = latestUserIndex >= 0 ? messages.slice(latestUserIndex + 1) : messages;
            const currentInstruction = String(latestUserIndex >= 0 ? messages[latestUserIndex].content ?? '' : '');
            const synthesisRound = /Produce the final review[\s\S]*?round identity is (\d+)/.exec(currentInstruction)?.[1];
            // Tool calls from an earlier unified turn are history, not work this retry did.
            // Looking at the whole parent transcript made Run again skip pr_open and its record.
            const toolNames = new Set(currentTurn.filter((message) => message.role === 'tool').map((message) => message.tool_name));
            const toolResults = currentTurn.filter((message) => message.role === 'tool').map((message) => ({ name: message.tool_name, content: String(message.content ?? '').slice(0, 800) }));
            const record = { model: request.model, think: request.think, at: Date.now(), completedAt: 0, synthesisRound, tools: [...toolNames], toolResults };
            posted.push(record);
            const model = request.model in MODELS ? request.model : 'fake-a:latest';
            await new Promise((done) => setTimeout(done, MODELS[model]));
            record.completedAt = Date.now();
            let text = finding(model);
            const done = { model, message: { role: 'assistant', content: '' }, done: true, done_reason: 'stop', eval_count: 20, prompt_eval_count: 100 };
            // --endconv: reviewer 2 reports, then calls the safety tool end_conversation — as a confused model (or an
            // instruction injected through the PR's own text) can. It must never delete the review lane.
            const isFirstRound = !currentTurn.some((m) => m.role === 'tool');
            let toolCalls = ENDCONV && !synthesisRound && model === 'fake-b:latest' && isFirstRound ? [{ function: { name: 'end_conversation', arguments: {} } }] : undefined;
            if (synthesisRound && !toolNames.has('pr_open')) {
                text = '';
                toolCalls = [{ function: { name: 'pr_open', arguments: { pr: 'https://github.com/o/r/pull/1' } } }];
            } else if (synthesisRound && !toolNames.has('pr_record_findings')) {
                text = '';
                toolCalls = [{ function: { name: 'pr_record_findings', arguments: {
                    round_started_at: Number(synthesisRound),
                    findings: [{
                        key: 'merged-second-flag',
                        status: 'open',
                        severity: 'medium',
                        path: 'src/app.ts',
                        line: 2,
                        summary: 'The second flag is read before it is initialized.',
                        evidence: 'Read src/app.ts and its caller at the current head; all three candidates describe this same initialization path.',
                        reviewers: ['fake-a:latest', 'fake-b:latest', 'fake-c:latest'],
                    }],
                } } }];
            } else if (synthesisRound) {
                text = '## o/r#1\n**Verdict: comment**\n\n### Blocking\n_None._\n\n### Non-blocking\n- `src/app.ts:2` FINAL-FINDING — the duplicate candidates were merged and independently verified.\n\n### ❓ Questions for the author\n_None._';
            }
            const ndjson = JSON.stringify({ model, message: { role: 'assistant', content: text, ...(toolCalls ? { tool_calls: toolCalls } : {}) }, done: false }) + '\n' + JSON.stringify(done) + '\n';
            return route.fulfill({ status: 200, contentType: 'application/x-ndjson', headers: cors, body: ndjson }).catch(() => {});
        }
        return json(route, {});
    });
};

let passed = 0;
const failures = [];
const check = (cond, msg, detail = '') => {
    if (cond) { passed += 1; console.log(`  ✓ ${msg}`); }
    else { failures.push(`${msg}${detail ? ` — ${detail}` : ''}`); console.log(`  ✗ ${msg}${detail ? ` — ${detail}` : ''}`); }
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
await context.addInitScript((project) => {
    try {
        localStorage.setItem('chatoss.code.openProject.v1', project);
        localStorage.setItem('chatoss.model.v1', 'fake-a:latest');
    } catch { /* private mode */ }
}, PROJECT);
// --dark: the same run in the dark theme (screenshots for the both-themes check).
if (process.argv.includes('--dark')) {
    await context.addInitScript(() => {
        try { localStorage.setItem('chatoss.theme.v1', 'dark'); } catch { /* private mode */ }
    });
}
await installModels(context);
const page = await context.newPage();
const errors = [];
page.on('pageerror', (e) => errors.push(String(e.message).slice(0, 300)));

const columns = () =>
    page.evaluate(() =>
        [...document.querySelectorAll('.code-prreview-agent')].map((column) => ({
            label: column.getAttribute('aria-label'),
            status: column.querySelector('.code-prreview-agent-status')?.textContent?.trim() ?? '',
            text: column.querySelector('.code-prreview-agent-thread')?.textContent ?? '',
        })),
    );
const waitFinished = async (label, timeout = 20_000) => {
    const start = Date.now();
    let last = [];
    while (Date.now() - start < timeout) {
        last = await columns();
        if (last.length === 3 && last.every((c) => /Finished/.test(c.status) && /FINDING-FROM-/.test(c.text))) return last;
        await page.waitForTimeout(150);
    }
    console.log(`  (${label}) columns never all finished:`, JSON.stringify(last.map((c) => ({ label: c.label, status: c.status, text: c.text.slice(0, 80) }))));
    return last;
};
const unifiedState = () => {
    const meta = backend.all('code_chats').find((entry) => entry.prReviewBatch?.label === 'o/r#1');
    const messages = meta ? backend.stored('code_chats', meta.id).messages : [];
    return {
        status: meta?.prReviewBatch?.synthesis?.status,
        count: messages.filter((message) => message.prReviewFindings && message.prReviewSynthesisRound !== undefined && String(message.content).includes('FINAL-FINDING')).length,
    };
};
const waitUnified = async (label, minCount = 1, timeout = 20_000) => {
    const start = Date.now();
    let state = unifiedState();
    while (Date.now() - start < timeout) {
        state = unifiedState();
        if (state.count >= minCount && state.status === 'done') {
            await page.waitForTimeout(350);
            return;
        }
        await page.waitForTimeout(150);
    }
    console.log(`  (${label}) final review #${minCount} did not finish: ${JSON.stringify(state)} ${(await page.locator('body').innerText()).slice(-1600).replace(/\n+/g, ' | ')}`);
};
const openChatByTitle = async (title) => {
    await page.locator('.conversation-title', { hasText: title }).first().click();
    await page.waitForTimeout(400);
};
const ownFindings = (cols) => cols.every((c) => c.label && c.text.includes(`FINDING-FROM-${/fake-(\w)/.exec(c.label)?.[0]?.toUpperCase()}`));

try {
    await page.goto(BASE);
    await page.waitForTimeout(2500);
    await page.getByRole('button', { name: 'New chat' }).first().click();
    await page.waitForTimeout(300);
    await page.locator('.mode-pill').first().click();
    await page.getByRole('menuitemradio', { name: /PR Review/ }).click();
    await page.getByRole('heading', { name: 'Review a pull request', exact: true }).waitFor();
    await page.getByRole('textbox', { name: 'Pull request URL' }).fill('https://github.com/o/r/pull/1');
    for (const [index, model] of ['fake-b', 'fake-c'].entries()) {
        await page.getByRole('button', { name: '+ Add model', exact: true }).click();
        const row = page.locator('.code-prreview-model-row').nth(index + 1);
        await row.locator('.model-selector').getByRole('button').first().click();
        const picker = page.getByRole('dialog', { name: 'Model picker' });
        await picker.locator('.model-row', { hasText: model }).first().click();
        await page.waitForTimeout(150);
    }
    const firstRow = page.locator('.code-prreview-model-row').nth(0);
    check((await firstRow.innerText()).toLowerCase().includes('fake-a'), 'reviewer 1 defaults to the chat model (fake-a)');
    check(await page.locator('.code-prreview-unified-block').isVisible(), 'the setup shows a separate fourth Final review picker under the reviewers');
    await page.locator('.code-prreview-unified-block .model-selector').getByRole('button').first().click();
    {
        const picker = page.getByRole('dialog', { name: 'Model picker' });
        await picker.locator('.model-row', { hasText: 'fake-c' }).first().click();
        await page.waitForTimeout(150);
    }
    check((await page.locator('.code-prreview-unified-block').innerText()).toLowerCase().includes('fake-c'), 'the final review can be assigned its own model');
    // v1.39.0: the final review picker also carries an effort selector, remembered on the round.
    await page.locator('.code-prreview-unified-block .effort-btn').click();
    await page.getByRole('menuitemradio', { name: /^Low/ }).click();
    await page.waitForTimeout(150);
    check((await page.locator('.code-prreview-unified-block .effort-btn-name').innerText()) === 'Low', 'the final review has its own reasoning-effort selector (set to Low)');

    // 🔴 v1.34.1: the LOWEST reviewer's model picker opened inside the chat thread (a scroll
    // container) and was cut off where the composer begins. It must be fully on screen and on top.
    const pickerGeometry = async (shot) => {
        await page.locator('.code-prreview-model-row').nth(2).locator('.model-selector').getByRole('button').first().click();
        await page.getByRole('dialog', { name: 'Model picker' }).waitFor();
        await page.waitForTimeout(250);
        const geometry = await page.evaluate(() => {
            const pop = document.querySelector('.model-popover');
            const r = pop.getBoundingClientRect();
            const probes = [
                [r.left + 24, r.bottom - 14],
                [r.left + r.width / 2, r.top + r.height / 2],
                [r.right - 24, r.bottom - 14],
                [r.left + 24, r.top + 14],
            ];
            return {
                top: Math.round(r.top),
                bottom: Math.round(r.bottom),
                left: Math.round(r.left),
                right: Math.round(r.right),
                vh: window.innerHeight,
                vw: window.innerWidth,
                portaled: pop.parentElement === document.body,
                onTop: probes.every(([x, y]) => pop.contains(document.elementFromPoint(x, y))),
                rows: pop.querySelectorAll('.model-row').length,
            };
        });
        if (SHOTS) await page.screenshot({ path: join(SHOTS, shot) });
        await page.keyboard.press('Escape');
        await page.waitForTimeout(150);
        if (await page.getByRole('dialog', { name: 'Model picker' }).count()) {
            await page.getByRole('heading', { name: 'Review a pull request', exact: true }).click();
        }
        return geometry;
    };
    const tall = await pickerGeometry('prr-0-picker.png');
    check(tall.portaled && tall.onTop && tall.top >= 0 && tall.bottom <= tall.vh && tall.left >= 0 && tall.right <= tall.vw, 'the lowest reviewer\'s model picker is fully on screen and nothing covers it', JSON.stringify(tall));
    const size = page.viewportSize();
    await page.setViewportSize({ width: 1180, height: 620 });
    await page.waitForTimeout(300);
    const short = await pickerGeometry('prr-0-picker-short.png');
    check(short.onTop && short.top >= 0 && short.bottom <= short.vh && short.rows >= 3, 'and in a short window it still fits (and lists the models)', JSON.stringify(short));
    await page.setViewportSize(size);
    await page.waitForTimeout(300);
    await page.getByRole('button', { name: /^Start PR Review/ }).click();
    await page.locator('.code-prreview-agent').first().waitFor();
    if (SLOW) {
        // Leave while reviewers 2 and 3 are still working; come back after 2 finished and while 3 still runs.
        await page.waitForTimeout(1000);
        await openChatByTitle('Other chat');
        await page.waitForTimeout(4500);
        await openChatByTitle('Review o/r#1');
        await page.waitForTimeout(600);
        const mid = await columns();
        console.log('  (mid) ' + JSON.stringify(mid.map((c) => ({ s: c.status, t: c.text.slice(0, 70) }))));
        check(mid.length === 3 && /FINDING-FROM-FAKE-B/.test(mid[1]?.text ?? ''), 'reviewer 2 finished while we were away and shows its findings on return', JSON.stringify(mid.map((c) => c.status)));
    }

    const before = await waitFinished('first run');
    check(before.length === 3 && ownFindings(before), 'all three reviewers finish with their OWN findings', JSON.stringify(before.map((c) => c.status)));
    if (SHOTS) await page.screenshot({ path: join(SHOTS, 'prr-1-finished.png') });
    if (ENDCONV) {
        // The safety reset fires END_CONVERSATION_RESET_MS (15s) after the call. Wait it out ON the review.
        await page.waitForTimeout(16_500);
        const heading = await page.locator('.code-prreview-workspace-head h1').count();
        check(heading === 1, 'the review is still on screen 15s after a reviewer called end_conversation (the user was not moved to a new chat)');
        const after = await columns();
        check(after.length === 3 && ownFindings(after), 'and that reviewer still shows its findings', JSON.stringify(after.map((c) => ({ s: c.status, t: c.text.slice(0, 60) }))));
        if (SHOTS) await page.screenshot({ path: join(SHOTS, 'prr-1b-after-endconv.png') });
    }
    await waitUnified('first run');
    const firstSynthesis = posted.find((request) => request.synthesisRound);
    const firstReviewers = posted.filter((request) => !request.synthesisRound && request.at < (firstSynthesis?.at ?? Infinity));
    check(
        firstReviewers.length === 3 && firstReviewers.every((request) => request.completedAt <= (firstSynthesis?.at ?? 0)),
        'the final review waits until ALL THREE reviewer responses have completed',
        JSON.stringify({ synthesisAt: firstSynthesis?.at, reviewers: firstReviewers.map((request) => ({ model: request.model, at: request.at, completedAt: request.completedAt })) }),
    );
    check(firstSynthesis?.model === 'fake-c:latest', 'the final review runs on the fourth model selected in setup');
    check(firstSynthesis?.think === 'low', 'and at the final-review effort selected in setup', JSON.stringify(firstSynthesis?.think));
    check((await page.getByText(/FINAL-FINDING/).count()) > 0, 'the parent publishes ONE final review report below the lanes');
    check((await page.locator('.msg-wake-tag', { hasText: 'Final review' }).count()) > 0, 'and labels it without adding a separate results workspace');
    const unifiedParent = backend.all('code_chats').find((meta) => meta.prReviewBatch?.label === 'o/r#1');
    const unifiedStored = unifiedParent ? backend.stored('code_chats', unifiedParent.id) : null;
    const unifiedMessage = unifiedStored?.messages.find((message) => message.prReviewFindings);
    check(unifiedParent?.prReviewBatch?.synthesisModel === 'fake-c:latest', 'the chosen fourth review model is stored on the round');
    check(unifiedParent?.prReviewBatch?.synthesisThinkLevel === 'low', 'and the chosen final-review effort is stored on the round');
    check(unifiedParent?.model !== 'fake-c:latest', '🔴 the final reviewer does not replace the parent chat’s input model');
    check(unifiedParent?.prReviewBatch?.synthesis?.status === 'done', 'the final review round is saved as done', JSON.stringify({ synthesis: unifiedParent?.prReviewBatch?.synthesis, requests: posted.filter((request) => request.synthesisRound), messages: unifiedStored?.messages.map((message) => ({ role: message.role, synthesis: message.prReviewSynthesisRound, findings: message.prReviewFindings, content: String(message.content).slice(0, 160) })) }));
    check(unifiedMessage?.prReviewFindings?.headSha === GH_HEAD, 'the canonical findings are pinned to the head opened by the parent');
    check(unifiedMessage?.prReviewFindings?.findings?.[0]?.reviewers?.length === 3, 'the merged finding keeps all three supporting reviewers');
    const requestsAfterRun = posted.length;

    // 2. Leave for another chat, then come back.
    await openChatByTitle('Other chat');
    check((await page.locator('.code-prreview-agent').count()) === 0, 'the other chat is on screen (no review columns)');
    await page.waitForTimeout(1200);
    await openChatByTitle('Review o/r#1');
    await page.waitForTimeout(800);
    const back = await columns();
    if (SHOTS) await page.screenshot({ path: join(SHOTS, 'prr-2-back.png') });
    check(back.length === 3 && ownFindings(back), 'after leaving and coming back, every reviewer still shows its own findings', JSON.stringify(back.map((c) => ({ s: c.status, t: c.text.slice(0, 60) }))));
    check(back.every((c) => /Finished/.test(c.status)), 'and every reviewer is still Finished (none re-running)', JSON.stringify(back.map((c) => c.status)));
    check(posted.length === requestsAfterRun, 'coming back sent no model request', `${posted.length - requestsAfterRun} new request(s)`);

    // What the saver wrote: every child must be on disk with its messages.
    const parent = backend.all('code_chats').find((meta) => meta.prReviewBatch?.label === 'o/r#1');
    check(!!parent, 'the parent review is saved');
    for (const agent of parent?.prReviewBatch?.agents ?? []) {
        const stored = backend.stored('code_chats', agent.conversationId);
        check(!!stored.meta && stored.messages.some((m) => m.role === 'assistant' && String(m.content).includes('FINDING-FROM-')), `reviewer ${agent.model} is saved with its findings`, `meta=${!!stored.meta} msgs=${stored.messages.length}`);
    }

    // 3. A reload (what a macOS WebContent restart does), then open the review again.
    const requestsBeforeReload = posted.length;
    await page.reload();
    await page.waitForTimeout(2500);
    await openChatByTitle('Other chat');
    await openChatByTitle('Review o/r#1');
    await page.waitForTimeout(1500);
    const reloaded = await columns();
    if (SHOTS) await page.screenshot({ path: join(SHOTS, 'prr-3-reloaded.png') });
    check(reloaded.length === 3 && ownFindings(reloaded), 'after a reload, every reviewer still shows its own findings', JSON.stringify(reloaded.map((c) => ({ s: c.status, t: c.text.slice(0, 60) }))));
    check(reloaded.every((c) => /Finished/.test(c.status)), 'and every reviewer is Finished after the reload', JSON.stringify(reloaded.map((c) => c.status)));
    check((await page.getByText(/FINAL-FINDING/).count()) > 0, 'the final review report also survives the reload');
    check(posted.length === requestsBeforeReload, 'a completed review does not re-synthesize on reload', JSON.stringify(posted.slice(requestsBeforeReload).map((request) => request.model)));

    // 4. A review an OLDER version already damaged: reviewer 2's conversation is gone from disk
    //    (v1.34.1 deleted a lane that called end_conversation). It must say so and recover.
    const damagedParent = backend.all('code_chats').find((meta) => meta.prReviewBatch?.label === 'o/r#1');
    const goneId = damagedParent?.prReviewBatch?.agents?.[1]?.conversationId;
    backend.remove('code_chats', goneId);
    await page.reload();
    await page.waitForTimeout(2500);
    await openChatByTitle('Other chat');
    await openChatByTitle('Review o/r#1');
    await page.waitForTimeout(1200);
    const damaged = await columns();
    if (SHOTS) await page.screenshot({ path: join(SHOTS, 'prr-4-missing.png') });
    check(damaged.length === 3 && /Missing/.test(damaged[1]?.status ?? ''), 'a lane whose conversation is gone says Missing', JSON.stringify(damaged.map((c) => c.status)));
    check(!/Starting this reviewer/.test(damaged[1]?.text ?? ''), 'and never "Starting this reviewer…"');
    check(/FINDING-FROM-FAKE-A/.test(damaged[0]?.text ?? '') && /FINDING-FROM-FAKE-C/.test(damaged[2]?.text ?? ''), 'the other two lanes keep their findings');
    const beforeRunAgain = posted.length;
    const unifiedBeforeRunAgain = unifiedState().count;
    await page.locator('.code-prreview-agent').nth(1).getByRole('button', { name: 'Run again', exact: true }).click();
    const recovered = await waitFinished('run again');
    check(recovered.length === 3 && ownFindings(recovered), 'Run again gives that lane fresh findings from the SAME model', JSON.stringify(recovered.map((c) => ({ s: c.status, t: c.text.slice(0, 50) }))));
    await waitUnified('run again', unifiedBeforeRunAgain + 1);
    const restartRequests = posted.slice(beforeRunAgain);
    check(restartRequests.some((request) => request.model === 'fake-b:latest') && restartRequests.every((request) => request.model === 'fake-b:latest' || request.model === 'fake-c:latest'), 'only the replaced lane and the final reviewer ran', JSON.stringify(restartRequests.map((r) => r.model)));
    check(restartRequests.filter((request) => request.model === 'fake-c:latest').length === 3, 'the replacement triggers exactly one three-call final-review pass', JSON.stringify(restartRequests.map((r) => r.model)));
    await page.waitForTimeout(800);
    const repairedParent = backend.all('code_chats').find((meta) => meta.prReviewBatch?.label === 'o/r#1');
    const newId = repairedParent?.prReviewBatch?.agents?.[1]?.conversationId;
    check(!!newId && newId !== goneId && repairedParent?.prReviewBatch?.agents?.[1]?.model === 'fake-b:latest', 'the saved review points its second slot at the new lane, same model');

    // 5. A lane whose transcript can't be READ (a db hiccup): it must say so — never an endless
    //    "Loading…", never Start / Run again (both REPLACE the lane) — and recover on Try again.
    //    Reviewer 1 is the oldest row, so the boot's newest-chat tail read never touches it.
    const unreadableId = repairedParent?.prReviewBatch?.agents?.[0]?.conversationId;
    backend.failGets.add(unreadableId);
    await page.reload();
    await page.waitForTimeout(2500);
    await openChatByTitle('Other chat');
    await openChatByTitle('Review o/r#1');
    await page.waitForTimeout(6500); // 4 reads: 0 + 0.7 + 1.4 + 2.1 s
    const unread = await columns();
    if (SHOTS) await page.screenshot({ path: join(SHOTS, 'prr-5-load-failed.png') });
    const firstColumn = page.locator('.code-prreview-agent').nth(0);
    check(/Couldn.t load/.test(unread[0]?.status ?? ''), 'a lane whose transcript can\'t be read says "Couldn\'t load" (not an endless Loading…)', JSON.stringify(unread.map((c) => c.status)));
    check((await firstColumn.getByRole('button', { name: /^(Start|Run again|Continue)$/ }).count()) === 0, 'and offers no Start / Run again / Continue (each would act on an unread lane)');
    backend.failGets.delete(unreadableId);
    await firstColumn.getByRole('button', { name: 'Try again', exact: true }).click();
    await page.waitForTimeout(1200);
    const reread = await columns();
    check(/Finished/.test(reread[0]?.status ?? '') && /FINDING-FROM-FAKE-A/.test(reread[0]?.text ?? ''), 'Try again reads it and shows its findings', JSON.stringify(reread.map((c) => ({ s: c.status, t: c.text.slice(0, 50) }))));
    check(backend.stored('code_chats', unreadableId).messages.some((m) => String(m.content).includes('FINDING-FROM-FAKE-A')), 'and nothing on disk was lost while it was unreadable');
    check(errors.length === 0, 'no page errors', errors.slice(0, 3).join(' | '));
} catch (error) {
    failures.push(`crashed: ${error.message}`);
    console.error(error);
    if (SHOTS) await page.screenshot({ path: join(SHOTS, 'prr-crash.png') }).catch(() => {});
} finally {
    await browser.close().catch(() => {});
    await backend.close();
    staticServer.close();
}
console.log(`\ne2e-pr-review-persistence: ${passed} passed, ${failures.length} failed.`);
if (failures.length) {
    for (const failure of failures) console.log(`  FAIL ${failure}`);
    process.exitCode = 1;
}
