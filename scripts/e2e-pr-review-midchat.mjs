// scripts/e2e-pr-review-midchat.mjs — a review started MID-conversation must not jump to the top.
//
// Owner report (v1.39.1): "i just tried starting in auto with a message, then switching to pr
// review mode, the initial container started below the conversation like it should have, but
// when the pr review started, the parallel review agents containers moved to the top of the
// screen instead of staying at the bottom part of the conversation — it should have stayed
// being the next part of the conversation".
//
// The bug: CodeChatPane rendered the FIRST round's workspace at the TOP of the transcript,
// unconditionally. That is right for a fresh PR Review chat (the workspace IS the content),
// but wrong when the chat already had messages — the setup form stood at the bottom, and the
// columns teleported above the conversation they were started from.
//
// Real engine, real saver (fake db_* over local HTTP), fake Ollama. Geometry is asserted:
//   chat reply  →  review columns  →  final review message, in that order on screen.
//
// Usage:  npm run build && node scripts/e2e-pr-review-midchat.mjs [--shots=/dir]
// Plain Node, no shell, no POSIX-only paths (AGENTS.md golden rule #9).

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
    console.error('e2e-pr-review-midchat: dist/index.html is missing — run `npm run build` first.');
    process.exit(1);
}
const { chromium } = await import('playwright');

const PROJECT = '/Users/tester/proj';
const GH_HEAD = 'dac6638e993d895df9a3985496d5255ca043100d';
const GH_BASE = '0ba25b3f4b2c9c4a3a1f6d8f2f0f4f7d8d9d1a77';
const MODELS = { 'fake-a:latest': 150, 'fake-b:latest': 700 };
const finding = (model) => `## o/r#1\n**Verdict: comment**\n\n### Non-blocking\n- \`src/app.ts:2\` FINDING-FROM-${model.split(':')[0].toUpperCase()} — a concrete issue.`;

// ── the fake desktop backend: db_* over local HTTP (same harness as e2e-pr-review-persistence) ──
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
        number: 1, title: 'Add the second flag', body: 'A small test pull request.',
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

const startBackend = async () => {
    const domains = new Map([['code_chats', new Map()]]);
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

// ── a static server for dist/ ───────────────────────────────────────────────────────────────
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

// ── the fake Ollama: a chat reply in Auto, findings in the lanes, the final review on the parent ──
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
            const toolNames = new Set(currentTurn.filter((message) => message.role === 'tool').map((message) => message.tool_name));
            const isPrReviewTurn = (request.tools ?? []).some((tool) => tool.function?.name === 'pr_open');
            const record = { model: request.model, synthesisRound, prReview: isPrReviewTurn, at: Date.now() };
            posted.push(record);
            const model = request.model in MODELS ? request.model : 'fake-a:latest';
            await new Promise((done) => setTimeout(done, MODELS[model]));
            let text = 'CHAT-REPLY — the answer that was already in the conversation.';
            let toolCalls;
            if (synthesisRound && !toolNames.has('pr_open')) {
                text = '';
                toolCalls = [{ function: { name: 'pr_open', arguments: { pr: 'https://github.com/o/r/pull/1' } } }];
            } else if (synthesisRound && !toolNames.has('pr_record_findings')) {
                text = '';
                toolCalls = [{ function: { name: 'pr_record_findings', arguments: {
                    round_started_at: Number(synthesisRound),
                    findings: [{ key: 'merged', status: 'open', severity: 'medium', path: 'src/app.ts', line: 2, summary: 'A merged finding.', evidence: 'Read src/app.ts.', reviewers: ['fake-a:latest', 'fake-b:latest'] }],
                } } }];
            } else if (synthesisRound) {
                text = '## o/r#1\n**Verdict: comment**\n\n### Blocking\n_None._\n\n### Non-blocking\n- `src/app.ts:2` FINAL-FINDING — the merged review.';
            } else if (isPrReviewTurn) {
                text = finding(model);
            }
            const done = { model, message: { role: 'assistant', content: '' }, done: true, done_reason: 'stop', eval_count: 20, prompt_eval_count: 100 };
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
// Positions in the SCROLLED CONTENT, so a scroll never fakes an ordering check.
const layout = () =>
    page.evaluate(() => {
        const scroller = document.querySelector('.code-chat-thread');
        const at = (el) => (el ? Math.round(el.getBoundingClientRect().top - scroller.getBoundingClientRect().top + scroller.scrollTop) : null);
        const reply = [...document.querySelectorAll('.code-chat-messages .msg.assistant')].find((el) => el.textContent.includes('CHAT-REPLY'));
        const final = [...document.querySelectorAll('.code-chat-messages .msg.assistant')].find((el) => el.textContent.includes('FINAL-FINDING'));
        const setup = document.querySelector('.code-prreview-setup');
        const workspace = document.querySelector('.code-chat-messages > .code-prreview-workspace');
        return {
            replyTop: at(reply),
            replyBottom: reply ? at(reply) + Math.round(reply.getBoundingClientRect().height) : null,
            setupTop: at(setup),
            workspaceTop: at(workspace),
            finalTop: at(final),
            turns: document.querySelectorAll('.code-chat-messages > .turn').length,
        };
    });

const backend = await startBackend();
const browser = await chromium.launch();
// Tall viewport: the whole conversation + columns fit without scrolling while we measure.
const context = await browser.newContext({ viewport: { width: 1440, height: 1500 } });
await context.addInitScript(bridgeSource(backend.url));
await context.addInitScript((project) => {
    try {
        localStorage.setItem('chatoss.code.openProject.v1', project);
        localStorage.setItem('chatoss.model.v1', 'fake-a:latest');
    } catch { /* private mode */ }
}, PROJECT);
await installModels(context);
const page = await context.newPage();
const errors = [];
page.on('pageerror', (e) => errors.push(String(e.message).slice(0, 300)));

try {
    await page.goto(BASE);
    await page.waitForTimeout(2500);
    await page.getByRole('button', { name: 'New chat' }).first().click();
    await page.waitForTimeout(300);

    // 1. A normal Auto chat turn FIRST, before any review exists.
    await page.locator('.code-chat-composer textarea').fill('Hello before the review');
    await page.locator('.code-chat-composer textarea').press('Enter');
    await page.getByText(/CHAT-REPLY/).first().waitFor({ timeout: 20_000 });
    await page.waitForTimeout(500);
    check(true, 'an Auto reply exists before the review starts');

    // 2. Switch to PR Review: the setup form stands BELOW the conversation (this part worked).
    await page.locator('.mode-pill').first().click();
    await page.getByRole('menuitemradio', { name: /PR Review/ }).click();
    await page.getByRole('heading', { name: 'Review a pull request', exact: true }).waitFor();
    const setupLayout = await layout();
    check(setupLayout.setupTop !== null && setupLayout.replyBottom !== null && setupLayout.setupTop >= setupLayout.replyBottom - 2, 'the setup form opens below the existing conversation', JSON.stringify(setupLayout));

    // 3. Start a two-reviewer review from that setup form.
    await page.getByRole('textbox', { name: 'Pull request URL' }).fill('https://github.com/o/r/pull/1');
    await page.getByRole('button', { name: '+ Add model', exact: true }).click();
    await page.locator('.code-prreview-model-row').nth(1).locator('.model-selector').getByRole('button').first().click();
    await page.getByRole('dialog', { name: 'Model picker' }).locator('.model-row', { hasText: 'fake-b' }).first().click();
    await page.waitForTimeout(200);
    await page.getByRole('button', { name: /^Start PR Review/ }).click();
    await page.locator('.code-prreview-agent').first().waitFor({ timeout: 15_000 });
    await page.waitForTimeout(400);

    // 🔴 THE REGRESSION: the columns must stay where the setup form stood — below the chat.
    const running = await layout();
    check(running.workspaceTop !== null, 'the round workspace renders inside the transcript', JSON.stringify(running));
    check(
        running.workspaceTop !== null && running.replyBottom !== null && running.workspaceTop >= running.replyBottom - 2,
        '🔴 the review columns stay BELOW the conversation they were started from (not at the top of the transcript)',
        JSON.stringify(running),
    );
    if (SHOTS) await page.screenshot({ path: join(SHOTS, 'midchat-running.png'), fullPage: true });

    // 4. The final review lands on the parent: it must come AFTER the columns, not above them
    //    and not inside the pre-review chat turn.
    const start = Date.now();
    let settled = await layout();
    while (Date.now() - start < 30_000) {
        settled = await layout();
        if (settled.finalTop !== null) break;
        await page.waitForTimeout(250);
    }
    await page.waitForTimeout(400);
    settled = await layout();
    check(settled.finalTop !== null, 'the final review message rendered', JSON.stringify(settled));
    check(
        settled.finalTop !== null && settled.workspaceTop !== null && settled.replyBottom !== null &&
            settled.replyBottom <= settled.workspaceTop + 2 && settled.workspaceTop < settled.finalTop,
        'the on-screen order is: chat → review columns → final review',
        JSON.stringify(settled),
    );
    if (SHOTS) await page.screenshot({ path: join(SHOTS, 'midchat-final.png'), fullPage: true });
    {
        const divider = await page.locator('.code-prreview-followup-divider').first().boundingBox();
        const columns = await page.locator('.code-prreview-workspace').first().boundingBox();
        check(
            Boolean(divider && columns && columns.y + columns.height <= divider.y + 2),
            'the "Final review & follow-up" divider sits between the columns and the final review',
            JSON.stringify({ divider, columns }),
        );
    }
    check(errors.length === 0, 'no webview page errors', errors.join(' | '));
} catch (error) {
    failures.push(String(error?.message ?? error));
    console.log('  ✗ threw:', String(error?.message ?? error).slice(0, 400));
    try { console.log((await page.locator('body').innerText()).slice(-2000)); } catch { /* page gone */ }
} finally {
    await browser.close();
    await backend.close();
    staticServer.close();
}

console.log(`\n${passed} passed, ${failures.length} failed`);
if (failures.length) {
    for (const failure of failures) console.log(`  ✗ ${failure}`);
    process.exit(1);
}
